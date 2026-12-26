import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {isSalesCurrency} from '../../shared/salesMoney.js';
import {createPaymentAccess,paymentOnce,paymentTestEnabled,paymentIntent,paymentBalances,linkedSettlement,
 currentSettlement,settlementPage,settlementHistory,saveSettlement,paymentAfterPosting} from './paymentRepository.js';

const conflict=()=>persistenceFail(C.CONFLICT,'Review the current simulated settlement and capture before continuing.');
const id=z.string().uuid().transform(value=>value.toLowerCase());
const version=z.number().int().min(1).max(2147483646);
const minor=z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const intake=z.object({
 requestId:id,currency:z.string().regex(/^[A-Z]{3}$/),currencyScale:z.union([z.literal(0),z.literal(2),z.literal(3)]),
 grossMinor:minor.positive(),feeMinor:minor,refundMinor:minor,lossMinor:minor,netMinor:minor
}).strict().refine(row=>isSalesCurrency(row.currency,row.currencyScale))
 .refine(row=>[row.grossMinor,row.feeMinor,row.refundMinor,row.lossMinor,row.netMinor].every(Number.isSafeInteger)&&
  BigInt(row.grossMinor)===BigInt(row.feeMinor)+BigInt(row.refundMinor)+BigInt(row.lossMinor)+BigInt(row.netMinor));
const update=z.object({requestId:id,expectedVersion:version}).strict();
const command=z.union([
 z.object({action:z.literal('create'),settlementId:z.null(),body:intake}),
 z.object({action:z.literal('match'),settlementId:id,body:update.extend({intentId:id,intentVersion:version})}),
 z.object({action:z.literal('unmatch'),settlementId:id,body:update}),
 z.object({action:z.literal('post'),settlementId:id,body:update.extend({intentVersion:version})})
]);
const iso=value=>new Date(value).toISOString();
const present=row=>({
 settlementId:row.settlement_id,postingId:row.posting_id,version:row.version,intentId:row.intent_id,
 intentVersion:row.intent_version,currency:row.currency,currencyScale:row.currency_scale,
 grossMinor:Number(row.gross_minor),feeMinor:Number(row.fee_minor),refundMinor:Number(row.refund_minor),
 lossMinor:Number(row.loss_minor),netMinor:Number(row.net_minor),status:row.status,
 createdAt:iso(row.created_at),updatedAt:iso(row.at)
});
const event=row=>({action:row.action,actorIdentityId:row.actor_identity_id,version:row.version,at:iso(row.at),
 intentId:row.intent_id,intentVersion:row.intent_version});

// A posting must still agree with the immutable capture and every subsequent
// refund and loss. The fee is entered explicitly and never inferred.
async function requireMatch(ctx,settlement,intentId,intentVersion){
 const intent=await paymentIntent(ctx,intentId);
 if(intent.status!=='simulated'||intent.version!==intentVersion||iso(intent.at)>ctx.at||
    intent.currency!==settlement.currency||intent.currency_scale!==settlement.currencyScale)conflict();
 const balances=await paymentBalances(ctx,{intentId,version:intent.version,status:intent.status,amountMinor:Number(intent.amount_minor)});
 if(balances.disputedMinor!==0||balances.capturedMinor!==settlement.grossMinor||
    balances.refundedMinor!==settlement.refundMinor||balances.lostMinor!==settlement.lossMinor)conflict();
 const link=await linkedSettlement(ctx,intentId);
 if(settlement.status==='unmatched'){
  if(link)conflict();
 }else if(link?.settlementId!==settlement.settlementId||link.version!==settlement.version||link.status!=='matched')conflict();
}

async function revise(ctx,{settlementId,action,body}){
 if(action==='create'){
  return {...body,settlementId:randomUUID(),version:1,status:'unmatched',intentId:null,intentVersion:null,postingId:null};
 }
 const prior=present(await currentSettlement(ctx,settlementId));
 if(prior.version!==body.expectedVersion||prior.updatedAt>ctx.at)conflict();
 const next={...prior,version:prior.version+1};
 if(action==='match'){
  if(prior.status!=='unmatched')conflict();
  await requireMatch(ctx,prior,body.intentId,body.intentVersion);
  return {...next,status:'matched',intentId:body.intentId,intentVersion:body.intentVersion};
 }
 if(prior.status!=='matched')conflict();
 if(action==='unmatch')return {...next,status:'unmatched',intentId:null,intentVersion:null};
 if(prior.intentVersion!==body.intentVersion)conflict();
 await requireMatch(ctx,prior,prior.intentId,prior.intentVersion);
 return {...next,status:'posted',postingId:randomUUID()};
}

export function createPaymentSettlementService(options){
 const access=createPaymentAccess(options);
 function list({auth,page=1}){
  return access(auth,'read',async ctx=>{
   const rows=await settlementPage(ctx,page);
   return {settlements:rows.slice(0,25).map(present),page,hasMore:rows.length>25};
  });
 }
 function get({auth,settlementId,page=1}){
  return access(auth,'read',async ctx=>{
   const settlement=present(await currentSettlement(ctx,settlementId));
   const history=await settlementHistory(ctx,settlementId,page);
   const result={settlement,events:history.slice(0,25).map(event),page,hasMore:history.length>25};
   if(settlement.status==='posted')result.afterPosting=await paymentAfterPosting(ctx,settlement.intentId,settlement.intentVersion);
   return result;
  });
 }
 async function mutate({auth,action,settlementId=null,body}){
  const input=command.safeParse({action,settlementId,body});
  if(!input.success)persistenceFail(C.INVALID,'Invalid simulated settlement.');
  return access(auth,'write',ctx=>paymentOnce(ctx,input.data,async()=>{
   if(!paymentTestEnabled(options.provider))persistenceFail(C.CONFLICT,'Payment simulation is disabled.');
   const row=await revise(ctx,input.data);
   const {requestId}=input.data.body;
   await saveSettlement(ctx,row,action,requestId);
   const details={version:row.version,status:row.status,postingId:row.postingId};
   const verb=action==='create'?'created':row.status;
   await ctx.audit(requestId,'payments.settlement_'+verb,'payment_settlement',row.settlementId,details);
   return {settlementId:row.settlementId,...details};
  }));
 }
 return Object.freeze({list,get,mutate});
}
