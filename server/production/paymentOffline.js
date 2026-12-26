// Money a person received by hand (cash, cheque or bank transfer) for one membership term. It is not a provider
// payment: nothing is simulated, settled or posted. Every change adds a full snapshot. Migration 88's trigger is the
// backstop for the rules here; this service checks them first so that the person gets a sentence.
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {formatSalesAmount} from '../../shared/salesMoney.js';
import {createPaymentAccess,insertPayment,paymentOnce,paymentSourceInUse} from './paymentRepository.js';
import {refuse} from './fundraisingRules.js';

const invalid=()=>persistenceFail(C.INVALID,'Check the payment details.');
const missing=()=>persistenceFail(C.NOT_FOUND,'The membership term or payment was not found.');
const denied=()=>persistenceFail(C.ISOLATION,'Payment access is unavailable.');

export const paymentId=z.string().uuid().transform(value=>value.toLowerCase());
export const termVersion=z.number().int().min(1).max(999999999);
const expectedVersion=z.number().int().min(1).max(2147483646);
const amountMinor=z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const day=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value=>{
 const parsed=new Date(`${value}T00:00:00Z`);
 return value>='2000-01-01'&&!Number.isNaN(parsed.getTime())&&parsed.toISOString().startsWith(value);
});
// One line of typed text, with the character rule membership_dues.reason uses.
const line=(min,max)=>z.string().refine(value=>value.isWellFormed()).regex(/^[^\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]*$/u)
 .trim().refine(value=>[...value].length>=min&&[...value].length<=max);
const method=z.enum(['cash','cheque','transfer']);
const reference=z.union([line(1,80),z.null()]);
const reason=line(3,500);
const traceable=row=>row.method==='cash'||row.reference!==null;

export const paymentCommands=Object.freeze({
 record:z.object({requestId:paymentId,kind:z.literal('dues'),sourceId:paymentId,termVersion,duesVersion:expectedVersion,amountMinor,
  currency:z.string().regex(/^[A-Z]{3}$/),currencyScale:z.number().int().min(0).max(3),method,reference,receivedOn:day,
  confirmDuplicate:z.boolean()}).strict().refine(traceable),
 correct:z.object({requestId:paymentId,expectedVersion,amountMinor,method,reference,receivedOn:day,reason,
  confirmDuplicate:z.boolean()}).strict().refine(traceable),
 returnMoney:z.object({requestId:paymentId,expectedVersion,amountMinor,returnedOn:day,reason}).strict(),
 voidPayment:z.object({requestId:paymentId,expectedVersion,reason}).strict()
});

const money=(currency,minor)=>`${currency} ${formatSalesAmount(minor,currency)}`;
const methodWords={cash:'cash payment',cheque:'cheque',transfer:'bank transfer'};
const columns=`payment_id,version,action,status,kind,enrollment_id,term_version,dues_version,amount_minor,returned_minor,
 currency,currency_scale,method,reference,received_on::text AS received_on,returned_on::text AS returned_on,reason,actor_identity_id,at`;
// The newest version of each payment is its current state: one sorted pass over the rows `where` selects, fenced so that
// the plan holds at any size. Filters on the current state belong outside it.
const latest=(where,select=columns)=>`(SELECT DISTINCT ON (payment_id) ${select} FROM payment_offline_events
 WHERE ${where} ORDER BY payment_id,version DESC OFFSET 0)`;
const state=row=>({version:Number(row.version),status:row.status,amountMinor:Number(row.amount_minor),returnedMinor:Number(row.returned_minor),
 currency:row.currency,currencyScale:Number(row.currency_scale),method:row.method,reference:row.reference,
 receivedOn:row.received_on,returnedOn:row.returned_on??null});
const time=value=>new Date(value).toISOString();

async function term({db,tenantId},enrollmentId,version){
 const {rows:[row]}=await db.query(`/*offline:term*/ SELECT party_id FROM membership_terms
  WHERE tenant_id=$1 AND enrollment_id=$2 AND version=$3`,[tenantId,enrollmentId,version]);
 if(!row)missing();
 return row;
}
// Never assessed returns nothing; a voided or cancelled term returns zero.
async function owed({db},enrollmentId,version){
 const {rows:[row]}=await db.query(`/*offline:due*/ SELECT due_minor,currency,currency_scale,source_version
  FROM public.wimblo_crm_payment_due('dues',$1::uuid,$2::text)`,[enrollmentId,String(version)]);
 return row?{dueMinor:Number(row.due_minor),currency:row.currency,currencyScale:Number(row.currency_scale),duesVersion:Number(row.source_version)}
  :{dueMinor:0,currency:null,currencyScale:null,duesVersion:null};
}
async function today({db}){
 return (await db.query('/*offline:today*/ SELECT public.wimblo_crm_workspace_today()::text AS today')).rows[0].today;
}
// What the term's other payments still hold.
async function held({db,tenantId},enrollmentId,version,except=null){
 const {rows}=await db.query(`/*offline:held*/ SELECT p.currency,p.currency_scale,p.amount_minor,p.returned_minor
  FROM ${latest('tenant_id=$1 AND enrollment_id=$2 AND term_version=$3')} p
  WHERE p.payment_id IS DISTINCT FROM $4::uuid AND p.status='received' AND p.amount_minor>p.returned_minor`,
  [tenantId,enrollmentId,version,except]);
 return rows.map(row=>({currency:row.currency,currencyScale:Number(row.currency_scale),minor:Number(row.amount_minor)-Number(row.returned_minor)}));
}
const assessed=(row,due)=>row.currency===due.currency&&row.currencyScale===due.currencyScale;
const sumOf=(rows,due)=>rows.filter(row=>assessed(row,due)).reduce((sum,row)=>sum+row.minor,0);
// What is held in a currency the term is no longer assessed in, one total for each.
function elsewhere(rows,due){
 const totals=new Map();
 for(const {currency,currencyScale,minor} of rows.filter(row=>!assessed(row,due))){
  const key=`${currency} ${currencyScale}`;
  totals.set(key,{currency,currencyScale,heldMinor:(totals.get(key)?.heldMinor??0)+minor});
 }
 return [...totals.keys()].sort().map(key=>totals.get(key));
}

// May `amount` more (of the term's total) be held? Refuses with the sentence the person can act on.
function room(due,others,currency,amount){
 if(due.dueMinor<=0)refuse('Nothing is owed for this term.');
 const other=others.find(row=>row.currency!==currency);
 if(other)refuse(`Earlier payments for this term are in ${other.currency}. Before recording ${currency}, record that money as returned, or void it if it was entered by mistake.`);
 const left=due.dueMinor-sumOf(others,due);
 if(left<=0)refuse('This term is already paid in full.');
 if(amount>left)refuse(`Only ${money(currency,left)} is still owed for this term.`);
}

async function unlikeEarlier(ctx,moduleService,{self,enrollmentId,version,partyId,method:how,reference:ref,amount,receivedOn}){
 const {db,tenantId}=ctx,warn=message=>persistenceFail(C.CONFLICT,message,{paymentDuplicate:message});
 const same=`(p.method=$3 AND lower(regexp_replace(p.reference,'\\s','','g'))=lower(regexp_replace($4::text,'\\s','','g')))`;
 const {rows:[prior]}=await db.query(`/*offline:duplicate*/ SELECT p.method,p.reference,p.received_on::text AS received_on,p.amount_minor,p.currency
  FROM ${latest('tenant_id=$1')} p WHERE p.payment_id<>$2 AND p.status='received'
   AND (${same} OR (p.enrollment_id=$5 AND p.term_version=$6 AND p.amount_minor=$7 AND p.received_on=$8))
  ORDER BY ${same} DESC NULLS LAST,p.at DESC,p.payment_id LIMIT 1`,[tenantId,self,how,ref,enrollmentId,version,amount,receivedOn]);
 if(prior)warn(`A ${methodWords[prior.method]}${prior.reference?` with reference ${prior.reference}`:''} was already recorded on ${prior.received_on} for ${money(prior.currency,Number(prior.amount_minor))}. Check that this is not the same payment.`);
 if(!ref||!(await moduleService.authorize({tenantId,code:'fundraising',action:'read'},db))?.allowed)return;
 // Dues are sometimes entered as a "Fee payment" gift as well.
 const {rows}=await db.query(`/*offline:duplicate-gift*/ SELECT 1 FROM unnest((SELECT public.wimblo_crm_party_group($2::uuid))) AS member(party_id)
  CROSS JOIN LATERAL (SELECT 1 FROM fundraising_gifts g WHERE g.tenant_id=$1 AND g.party_id=member.party_id AND g.status='posted'
   AND lower(regexp_replace(g.external_ref,'\\s','','g'))=lower(regexp_replace($3::text,'\\s','','g')) OFFSET 0) gift LIMIT 1`,[tenantId,partyId,ref]);
 if(rows.length)warn(`A gift from this person already has reference ${ref}. Check that this money was not entered as a gift.`);
}

async function save(ctx,requestId,row){
 await insertPayment(ctx.db,`/*offline:insert*/ INSERT INTO payment_offline_events
  (tenant_id,payment_id,version,action,status,kind,enrollment_id,term_version,dues_version,amount_minor,returned_minor,
   currency,currency_scale,method,reference,received_on,returned_on,reason,actor_identity_id,request_id,at)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::date,$17::date,$18,$19,$20,$21::timestamptz)`,
 [ctx.tenantId,row.payment_id,row.version,row.action,row.status,row.kind,row.enrollment_id,row.term_version,row.dues_version,
  row.amount_minor,row.returned_minor,row.currency,row.currency_scale,row.method,row.reference,row.received_on,row.returned_on,
  row.reason,ctx.actor,requestId,ctx.at]);
 const past={record:'recorded',correct:'corrected',return:'returned',void:'voided'}[row.action];
 // The reference and reason stay in the row; the audit names only what happened.
 await ctx.audit(requestId,`payments.offline_${past}`,'offline_payment',row.payment_id,{version:row.version,kind:row.kind,
  enrollmentId:row.enrollment_id,termVersion:row.term_version,amountMinor:row.amount_minor,currency:row.currency,method:row.method,
  ...(row.action==='return'?{returnedMinor:row.returned_minor}:{})});
 return {paymentId:row.payment_id,version:row.version,status:row.status};
}

// The stored state of a payment that may still change.
async function open(ctx,id,expected){
 const {rows:[row]}=await ctx.db.query(`/*offline:current*/ SELECT ${columns} FROM payment_offline_events
  WHERE tenant_id=$1 AND payment_id=$2 ORDER BY version DESC LIMIT 1`,[ctx.tenantId,id]);
 if(!row)missing();
 if(row.status==='void')refuse('This payment was already voided.');
 if(Number(row.version)!==expected)refuse('This payment changed. Refresh and check it before continuing.');
 return {...row,version:Number(row.version),term_version:Number(row.term_version),dues_version:Number(row.dues_version),
  amount_minor:Number(row.amount_minor),returned_minor:Number(row.returned_minor),currency_scale:Number(row.currency_scale),
  returned_on:row.returned_on??null};
}

export function createOfflinePaymentService(options){
 const access=createPaymentAccess(options),{moduleService}=options;
 // Owner and admin only (the payment access), and the Membership module must be readable for every call.
 const run=(auth,operation,work)=>access(auth,operation,async ctx=>{
  if(!(await moduleService.authorize({tenantId:ctx.tenantId,code:'membership',action:'read'},ctx.db))?.allowed)denied();
  return work(ctx);
 });
 const membershipWrite=async ctx=>(await moduleService.authorize({tenantId:ctx.tenantId,code:'membership',action:'write'},ctx.db))?.allowed===true;
 const parse=(schema,body)=>{const result=schema.safeParse(body);if(!result.success)invalid();return result.data;};

 function record({auth,body}){
  const input=parse(paymentCommands.record,body);
  return run(auth,'write',ctx=>paymentOnce(ctx,{action:'offline_record',body:input},async()=>{
   const {sourceId,termVersion:version,amountMinor:amount,currency}=input;
   const {party_id:partyId}=await term(ctx,sourceId,version);
   if(!await membershipWrite(ctx))refuse('Membership is paused. Turn it on to record a payment.');
   if(await paymentSourceInUse(ctx,{kind:'dues',sourceId,termVersion:version}))refuse('A provider payment is linked to this term. Unlink it in Payments first.');
   const due=await owed(ctx,sourceId,version);
   if(due.dueMinor<=0)refuse('Nothing is owed for this term.');
   if(due.duesVersion!==input.duesVersion||due.currency!==currency||due.currencyScale!==input.currencyScale)
    refuse('The dues for this term changed. Refresh and check the amount.');
   room(due,await held(ctx,sourceId,version),currency,amount);
   if(input.receivedOn>await today(ctx))refuse('The received date cannot be after today.');
   const id=randomUUID();
   if(!input.confirmDuplicate)await unlikeEarlier(ctx,moduleService,{self:id,enrollmentId:sourceId,version,partyId,method:input.method,
    reference:input.reference,amount,receivedOn:input.receivedOn});
   return save(ctx,input.requestId,{payment_id:id,version:1,action:'record',status:'received',kind:'dues',enrollment_id:sourceId,
    term_version:version,dues_version:due.duesVersion,amount_minor:amount,returned_minor:0,currency,currency_scale:due.currencyScale,
    method:input.method,reference:input.reference,received_on:input.receivedOn,returned_on:null,reason:null});
  }));
 }

 // Correct, return and void: replay first, then the current payment, then the rules for that action.
 function change(action,auth,id,body,next){
  const target=parse(paymentId,id),input=parse(paymentCommands[action],body);
  return run(auth,'write',ctx=>paymentOnce(ctx,{action:`offline_${action}`,paymentId:target,body:input},async()=>{
   const prior=await open(ctx,target,input.expectedVersion);
   return save(ctx,input.requestId,{...prior,version:prior.version+1,reason:input.reason,...await next(ctx,prior,input)});
  }));
 }
 const correct=({auth,paymentId:id,body})=>change('correct',auth,id,body,async(ctx,prior,input)=>{
  const {amountMinor:amount,receivedOn}=input;
  if(prior.returned_minor>0)refuse('Money was already returned from this payment. Void it and record it again.');
  if(amount===prior.amount_minor&&input.method===prior.method&&input.reference===prior.reference&&receivedOn===prior.received_on)
   refuse('Change at least one detail before saving.');
  if(receivedOn>await today(ctx))refuse('The received date cannot be after today.');
  // What is owed matters only when the amount rises, so a typo can still be fixed after the dues fell.
  if(amount>prior.amount_minor){
   const due=await owed(ctx,prior.enrollment_id,prior.term_version);
   if(due.dueMinor>0&&(due.currency!==prior.currency||due.currencyScale!==prior.currency_scale))
    refuse('The dues for this term changed. Refresh and check the amount.');
   room(due,await held(ctx,prior.enrollment_id,prior.term_version,prior.payment_id),prior.currency,amount);
  }
  if(!input.confirmDuplicate){
   const {party_id:partyId}=await term(ctx,prior.enrollment_id,prior.term_version);
   await unlikeEarlier(ctx,moduleService,{self:prior.payment_id,enrollmentId:prior.enrollment_id,version:prior.term_version,partyId,
    method:input.method,reference:input.reference,amount,receivedOn});
  }
  return {action:'correct',amount_minor:amount,method:input.method,reference:input.reference,received_on:receivedOn};
 });
 const returnMoney=({auth,paymentId:id,body})=>change('returnMoney',auth,id,body,async(ctx,prior,input)=>{
  const left=prior.amount_minor-prior.returned_minor;
  if(input.amountMinor>left)refuse(`Only ${money(prior.currency,left)} of this payment is left to return.`);
  if(input.returnedOn<prior.received_on||(prior.returned_on&&input.returnedOn<prior.returned_on)||input.returnedOn>await today(ctx))
   refuse('The return date must be between the received date and today.');
  return {action:'return',returned_minor:prior.returned_minor+input.amountMinor,returned_on:input.returnedOn};
 });
 const voidPayment=({auth,paymentId:id,body})=>change('voidPayment',auth,id,body,async()=>({action:'void',status:'void'}));

 function list({auth,sourceId,termVersion:version,page=1}){
  return run(auth,'read',async ctx=>{
   await term(ctx,sourceId,version);
   const due=await owed(ctx,sourceId,version),others=await held(ctx,sourceId,version);
   const {rows:[status]}=await ctx.db.query(`/*offline:status*/ SELECT status FROM public.wimblo_crm_payment_status('dues',$1::uuid[],$2::text[])`,
    [[sourceId],[String(version)]]);
   // Times never go back within a payment, so its earliest is when it was recorded.
   const {rows}=await ctx.db.query(`/*offline:list*/ SELECT * FROM ${latest('tenant_id=$1 AND enrollment_id=$2 AND term_version=$3',
     `${columns},min(at) OVER (PARTITION BY payment_id) AS recorded_at`)} p
    ORDER BY recorded_at DESC,payment_id DESC LIMIT 26 OFFSET $4`,[ctx.tenantId,sourceId,version,(page-1)*25]);
   const paymentsOn=(await moduleService.authorize({tenantId:ctx.tenantId,code:'payments',action:'write'},ctx.db))?.allowed===true;
   const canRecord=paymentsOn&&await membershipWrite(ctx)&&due.dueMinor>0&&others.every(row=>row.currency===due.currency)
    &&sumOf(others,due)<due.dueMinor&&!await paymentSourceInUse(ctx,{kind:'dues',sourceId,termVersion:version});
   return {kind:'dues',sourceId,termVersion:version,today:await today(ctx),
    // The status function leaves out a term that was never assessed.
    status:status?.status??(paymentsOn?'nothing_due':'unavailable'),dueMinor:due.dueMinor,heldMinor:sumOf(others,due),heldOther:elsewhere(others,due),
    currency:due.currency,currencyScale:due.currencyScale,duesVersion:due.duesVersion,canRecord,
    payments:rows.slice(0,25).map(row=>({paymentId:row.payment_id,...state(row),recordedAt:time(row.recorded_at),changedAt:time(row.at)})),
    page,hasMore:rows.length>25};
  });
 }
 function history({auth,paymentId:id,page=1}){
  return run(auth,'read',async ctx=>{
   const {rows}=await ctx.db.query(`/*offline:events*/ SELECT ${columns} FROM payment_offline_events
    WHERE tenant_id=$1 AND payment_id=$2 ORDER BY version DESC LIMIT 26 OFFSET $3`,[ctx.tenantId,id,(page-1)*25]);
   if(!rows.length&&page===1)missing();
   return {paymentId:id,events:rows.slice(0,25).map(row=>({...state(row),action:row.action,kind:row.kind,sourceId:row.enrollment_id,
    termVersion:Number(row.term_version),duesVersion:Number(row.dues_version),reason:row.reason,
    actorIdentityId:row.actor_identity_id,at:time(row.at)})),page,hasMore:rows.length>25};
  });
 }
 return Object.freeze({list,history,record,correct,returnMoney,voidPayment});
}
