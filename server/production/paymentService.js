import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {canonicalJson,PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {isSalesCurrency} from '../../shared/salesMoney.js';
import {NO_PAYMENT_PROVIDER} from '../../shared/providerNotices.js';
import {disabledPaymentProvider,verifyPaymentEvent} from './providers/paymentProvider.js';
import {createPaymentAccess,paymentOnce,requirePaymentParty,paymentIntent,paymentEvents,listPaymentIntents,
 savePayment,storedPaymentEvent,paymentBalances,paymentTestEnabled,linkedSettlement,paymentAdjustmentLocked} from './paymentRepository.js';
import {recordedFields,requireUnmerged} from './partyGroup.js';

const invalid=()=>persistenceFail(C.ISOLATION,'Unrecognized payment simulation evidence.');
const conflict=()=>persistenceFail(C.CONFLICT,'Review the current payment intent before continuing.');
const id=z.string().uuid().transform(value=>value.toLowerCase());
const version=z.number().int().min(1).max(2147483646);
const amount=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const update=z.object({requestId:id,expectedVersion:version}).strict();
const prepare=z.object({
 requestId:id,partyId:id,partyVersion:version,amountMinor:amount,
 currency:z.string().regex(/^[A-Z]{3}$/),currencyScale:z.union([z.literal(0),z.literal(2),z.literal(3)])
}).strict().refine(row=>isSalesCurrency(row.currency,row.currencyScale));
const command=z.union([
 z.object({action:z.literal('prepare'),intentId:z.null(),body:prepare}),
 z.object({action:z.enum(['cancel','simulate','release','loss']),intentId:id,body:update}),
 z.object({action:z.enum(['refund','dispute']),intentId:id,body:update.extend({amountMinor:amount})})
]);
const iso=stamp=>new Date(stamp).toISOString();
const money=row=>({amountMinor:Number(row.amount_minor),currency:row.currency,currencyScale:row.currency_scale});
const present=row=>({
 intentId:row.intent_id,partyId:row.party_id,partyName:row.party_name,partyActive:row.party_active,
 partyVersionCurrent:row.current_party_version===row.party_version,
 version:row.version,...money(row),status:row.status,createdAt:iso(row.created_at),updatedAt:iso(row.at),...recordedFields(row)
});
const eventView=row=>({eventId:row.event_id,type:row.type,...money(row),at:iso(row.at)});

export function createPaymentService(options){
 const {tenantPool,provider=disabledPaymentProvider}=options;
 const access=createPaymentAccess(options);
 const mode=paymentTestEnabled(provider)?'test':'disabled';

 function list({auth,q='',page=1}){
  return access(auth,'read',async ctx=>{
   const rows=await listPaymentIntents(ctx,q,page);
   return {provider:mode,intents:rows.slice(0,25).map(present),page,hasMore:rows.length>25};
  });
 }
 function get({auth,intentId,page=1}){
  return access(auth,'read',async ctx=>{
   const intent=present(await paymentIntent(ctx,intentId));
   const balances=await paymentBalances(ctx,intent);
   const events=await paymentEvents(ctx,intentId,page);
   const settlement=await linkedSettlement(ctx,intentId);
   return {provider:mode,intent,balances,settlement,events:events.slice(0,25).map(eventView),page,hasMore:events.length>25};
  });
 }

 async function simulate(input){
  if(mode!=='test')conflict();
  const envelope=await provider.simulate({...input});
  const event=await verifyPaymentEvent(provider,envelope);
  if(event.type!==(input.type??'capture')||!Object.entries(input).every(([field,value])=>event[field]===value))invalid();
  return event;
 }

 async function adjust(ctx,current,action,body){
  if(mode!=='test'||current.status!=='simulated'||await paymentAdjustmentLocked(ctx,current.intent_id,current.version))conflict();
  const intent=present(current);
  const {availableMinor,disputedMinor}=await paymentBalances(ctx,intent);
  const resolving=action==='release'||action==='loss';
  if(resolving){
   if(disputedMinor===0)conflict();
  }else if(body.amountMinor>availableMinor||(action==='dispute'&&disputedMinor!==0))conflict();
  return simulate({tenantId:ctx.tenantId,intentId:intent.intentId,requestId:body.requestId,
   type:action,expectedVersion:body.expectedVersion,currency:intent.currency,currencyScale:intent.currencyScale,
   amountMinor:resolving?disputedMinor:body.amountMinor});
 }

 async function apply(ctx,{action,intentId,body}){
  const {requestId}=body;
  let intent,event;
  if(action==='prepare'){
   if(mode!=='test')persistenceFail(C.CONFLICT,NO_PAYMENT_PROVIDER,{refusal:NO_PAYMENT_PROVIDER});
   await requireUnmerged(ctx.db,ctx.tenantId,body.partyId);
   await requirePaymentParty(ctx,body.partyId,body.partyVersion);
   intent={...body,intentId:randomUUID(),version:1,status:'prepared'};
  }else{
   const current=await paymentIntent(ctx,intentId);
   if(current.version!==body.expectedVersion||iso(current.at)>ctx.at)conflict();
   const partyId=current.party_id,partyVersion=current.party_version;
   if(action==='simulate'||action==='cancel'){
    if(current.status!=='prepared')conflict();
    if(action==='simulate'){
     await requirePaymentParty(ctx,partyId,partyVersion);
     event=await simulate({tenantId:ctx.tenantId,intentId,requestId,...money(current)});
    }
   }else event=await adjust(ctx,current,action,body);
   intent={requestId,intentId,partyId,partyVersion,...money(current),version:current.version+1,status:event?'simulated':'cancelled'};
  }
  await savePayment(ctx,intent,event);
  const details={version:intent.version,status:intent.status};
  const auditAction=intent.version>2?action:intent.status;
  await ctx.audit(requestId,'payments.intent_'+auditAction,'payment_intent',intent.intentId,details);
  return {intentId:intent.intentId,...details};
 }

 async function mutate({auth,action,intentId=null,body}){
  const input=command.safeParse({action,intentId,body});
  if(!input.success)persistenceFail(C.INVALID,'Invalid payment intent request.');
  return access(auth,'write',ctx=>paymentOnce(ctx,input.data,()=>apply(ctx,input.data)));
 }

 // Test harness only. An opaque signature can prove an already committed
 // event, never initiate a transition or restore rolled-back work.
 async function ingest(envelope){
  if(mode!=='test')invalid();
  const event=await verifyPaymentEvent(provider,envelope);
  return tenantPool.withTransaction(event.tenantId,async db=>{
   const row=await storedPaymentEvent(db,event);
   if(!row||row.intent_version!==(event.type==='capture'?2:event.expectedVersion+1))invalid();
   const stored={tenantId:row.tenant_id,intentId:row.intent_id,requestId:row.request_id,...eventView(row)};
   if(row.type!=='capture')stored.expectedVersion=row.intent_version-1;
   if(canonicalJson(stored)!==canonicalJson(event))invalid();
   return {eventId:event.eventId,intentId:event.intentId,replayed:true};
  });
 }
 return Object.freeze({list,get,mutate,ingest});
}
