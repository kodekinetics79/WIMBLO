// Money a person received by hand (cash, cheque or bank transfer) for one membership term or one event registration.
// It is not a provider payment: nothing is simulated, settled or posted. Every change adds a full snapshot. The trigger
// of migrations 88 and 89 is the backstop for the rules here; this service checks them first so that the person gets a
// sentence. A source is {kind,id,part}, as wimblo_crm_payment_due takes it: an enrollment and its term, or an event and
// its registration.
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {formatSalesAmount} from '../../shared/salesMoney.js';
import {createPaymentAccess,insertPayment,paymentOnce,paymentSourceInUse} from './paymentRepository.js';
import {refuse} from './fundraisingRules.js';

const invalid=()=>persistenceFail(C.INVALID,'Check the payment details.');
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
const taken={amountMinor,currency:z.string().regex(/^[A-Z]{3}$/),currencyScale:z.number().int().min(0).max(3),method,reference,
 receivedOn:day,confirmDuplicate:z.boolean()};

export const paymentCommands=Object.freeze({
 record:z.discriminatedUnion('kind',[
  z.object({requestId:paymentId,kind:z.literal('dues'),sourceId:paymentId,termVersion,duesVersion:expectedVersion,...taken}).strict(),
  z.object({requestId:paymentId,kind:z.literal('registration'),eventId:paymentId,registrationId:paymentId,...taken}).strict()
 ]).refine(traceable),
 correct:z.object({requestId:paymentId,expectedVersion,amountMinor,method,reference,receivedOn:day,reason,
  confirmDuplicate:z.boolean()}).strict().refine(traceable),
 returnMoney:z.object({requestId:paymentId,expectedVersion,amountMinor,returnedOn:day,reason}).strict(),
 voidPayment:z.object({requestId:paymentId,expectedVersion,reason}).strict()
});

const money=(currency,minor)=>`${currency} ${formatSalesAmount(minor,currency)}`;
const methodWords={cash:'cash payment',cheque:'cheque',transfer:'bank transfer'};
// Statements for dues never name the two registration columns of migration 89, so dues run the SQL they ran before it.
const columns=`payment_id,version,action,status,kind,enrollment_id,term_version,dues_version,amount_minor,returned_minor,
 currency,currency_scale,method,reference,received_on::text AS received_on,returned_on::text AS returned_on,reason,actor_identity_id,at`;
// Read by payment ID, before the kind is known.
const anyKind=`${columns},to_jsonb(payment_offline_events)->>'event_id' AS event_id,
 to_jsonb(payment_offline_events)->>'registration_id' AS registration_id`;
// The newest version of each payment is its current state: one sorted pass over the rows `where` selects, fenced so that
// the plan holds at any size. Filters on the current state belong outside it.
const latest=(where,select=columns)=>`(SELECT DISTINCT ON (payment_id) ${select} FROM payment_offline_events
 WHERE ${where} ORDER BY payment_id,version DESC OFFSET 0)`;
const state=row=>({version:Number(row.version),status:row.status,amountMinor:Number(row.amount_minor),returnedMinor:Number(row.returned_minor),
 currency:row.currency,currencyScale:Number(row.currency_scale),method:row.method,reference:row.reference,
 receivedOn:row.received_on,returnedOn:row.returned_on??null});
const time=value=>new Date(value).toISOString();

// What differs between the two kinds. `where` finds a source's payments by its own key; `same` matches one in the
// duplicate check.
const kinds=Object.freeze({
 dues:{
  module:'membership',noun:'term',paused:'Membership is paused. Turn it on to record a payment.',
  missing:'The membership term or payment was not found.',columns,
  where:'tenant_id=$1 AND enrollment_id=$2 AND term_version=$3',same:'p.enrollment_id=$5 AND p.term_version=$6',
  source:row=>({kind:'dues',id:row.enrollment_id,part:Number(row.term_version)}),
  find:`/*offline:term*/ SELECT party_id FROM membership_terms WHERE tenant_id=$1 AND enrollment_id=$2 AND version=$3`
 },
 registration:{
  module:'events',noun:'registration',paused:'Events is paused. Turn it on to record a payment.',
  missing:'The registration or payment was not found.',columns:`${columns},event_id,registration_id`,
  where:"tenant_id=$1 AND kind='registration' AND event_id=$2 AND registration_id=$3",same:'p.event_id=$5 AND p.registration_id=$6',
  source:row=>({kind:'registration',id:row.event_id,part:row.registration_id}),
  find:`/*offline:registration*/ SELECT party_id,status FROM event_registrations
   WHERE tenant_id=$1 AND event_id=$2 AND registration_id=$3`
 }
});
const missing=kind=>persistenceFail(C.NOT_FOUND,kinds[kind].missing);
// The person written on the term or booking. It may since have been merged; wimblo_crm_party_group finds the whole person.
async function find({db,tenantId},{kind,id,part}){
 const {rows:[row]}=await db.query(kinds[kind].find,[tenantId,id,part]);
 if(!row)missing(kind);
 return row;
}
// Never assessed, or a free ticket, returns nothing. A voided or cancelled term, or a cancelled or waitlisted
// registration, returns zero. `duesVersion` means something for dues only.
async function owed({db},{kind,id,part}){
 const {rows:[row]}=await db.query(`/*offline:due*/ SELECT due_minor,currency,currency_scale,source_version
  FROM public.wimblo_crm_payment_due($1::text,$2::uuid,$3::text)`,[kind,id,String(part)]);
 return row?{dueMinor:Number(row.due_minor),currency:row.currency,currencyScale:Number(row.currency_scale),duesVersion:Number(row.source_version)}
  :{dueMinor:0,currency:null,currencyScale:null,duesVersion:null};
}
async function today({db}){
 return (await db.query('/*offline:today*/ SELECT public.wimblo_crm_workspace_today()::text AS today')).rows[0].today;
}
// What the source's other payments still hold.
async function held({db,tenantId},{kind,id,part},except=null){
 const {rows}=await db.query(`/*offline:held*/ SELECT p.currency,p.currency_scale,p.amount_minor,p.returned_minor
  FROM ${latest(kinds[kind].where,kinds[kind].columns)} p
  WHERE p.payment_id IS DISTINCT FROM $4::uuid AND p.status='received' AND p.amount_minor>p.returned_minor`,
  [tenantId,id,part,except]);
 return rows.map(row=>({currency:row.currency,currencyScale:Number(row.currency_scale),minor:Number(row.amount_minor)-Number(row.returned_minor)}));
}
const assessed=(row,due)=>row.currency===due.currency&&row.currencyScale===due.currencyScale;
const sumOf=(rows,due)=>rows.filter(row=>assessed(row,due)).reduce((sum,row)=>sum+row.minor,0);
// What is held in a currency the source is no longer owed in, one total for each.
function elsewhere(rows,due){
 const totals=new Map();
 for(const {currency,currencyScale,minor} of rows.filter(row=>!assessed(row,due))){
  const key=`${currency} ${currencyScale}`;
  totals.set(key,{currency,currencyScale,heldMinor:(totals.get(key)?.heldMinor??0)+minor});
 }
 return [...totals.keys()].sort().map(key=>totals.get(key));
}

const nothingOwed=kind=>`Nothing is owed for this ${kinds[kind].noun}.`;
// May `amount` more (of the source's total) be held? Refuses with the sentence the person can act on.
function room(kind,due,others,currency,amount){
 if(due.dueMinor<=0)refuse(nothingOwed(kind));
 const {noun}=kinds[kind],other=others.find(row=>row.currency!==currency);
 if(other)refuse(`Earlier payments for this ${noun} are in ${other.currency}. Before recording ${currency}, record that money as returned, or void it if it was entered by mistake.`);
 const left=due.dueMinor-sumOf(others,due);
 if(left<=0)refuse(`This ${noun} is already paid in full.`);
 if(amount>left)refuse(`Only ${money(currency,left)} is still owed for this ${noun}.`);
}

async function unlikeEarlier(ctx,moduleService,{self,source:{kind,id,part},partyId,method:how,reference:ref,amount,receivedOn}){
 const {db,tenantId}=ctx,warn=message=>persistenceFail(C.CONFLICT,message,{paymentDuplicate:message});
 const same=`(p.method=$3 AND lower(regexp_replace(p.reference,'\\s','','g'))=lower(regexp_replace($4::text,'\\s','','g')))`;
 const {rows:[prior]}=await db.query(`/*offline:duplicate*/ SELECT p.method,p.reference,p.received_on::text AS received_on,p.amount_minor,p.currency
  FROM ${latest('tenant_id=$1',kinds[kind].columns)} p WHERE p.payment_id<>$2 AND p.status='received'
   AND (${same} OR (${kinds[kind].same} AND p.amount_minor=$7 AND p.received_on=$8))
  ORDER BY ${same} DESC NULLS LAST,p.at DESC,p.payment_id LIMIT 1`,[tenantId,self,how,ref,id,part,amount,receivedOn]);
 if(prior)warn(`A ${methodWords[prior.method]}${prior.reference?` with reference ${prior.reference}`:''} was already recorded on ${prior.received_on} for ${money(prior.currency,Number(prior.amount_minor))}. Check that this is not the same payment.`);
 if(!ref||!(await moduleService.authorize({tenantId,code:'fundraising',action:'read'},db))?.allowed)return;
 // Dues and tickets are sometimes entered as a "Fee payment" gift as well.
 const {rows}=await db.query(`/*offline:duplicate-gift*/ SELECT 1 FROM unnest((SELECT public.wimblo_crm_party_group($2::uuid))) AS member(party_id)
  CROSS JOIN LATERAL (SELECT 1 FROM fundraising_gifts g WHERE g.tenant_id=$1 AND g.party_id=member.party_id AND g.status='posted'
   AND lower(regexp_replace(g.external_ref,'\\s','','g'))=lower(regexp_replace($3::text,'\\s','','g')) OFFSET 0) gift LIMIT 1`,[tenantId,partyId,ref]);
 if(rows.length)warn(`A gift from this person already has reference ${ref}. Check that this money was not entered as a gift.`);
}

async function save(ctx,requestId,row){
 const ticket=row.kind==='registration';
 await insertPayment(ctx.db,`/*offline:insert*/ INSERT INTO payment_offline_events
  (tenant_id,payment_id,version,action,status,kind,enrollment_id,term_version,dues_version,amount_minor,returned_minor,
   currency,currency_scale,method,reference,received_on,returned_on,reason,actor_identity_id,request_id,at${ticket?',event_id,registration_id':''})
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::date,$17::date,$18,$19,$20,$21::timestamptz${ticket?',$22,$23':''})`,
 [ctx.tenantId,row.payment_id,row.version,row.action,row.status,row.kind,row.enrollment_id,row.term_version,row.dues_version,
  row.amount_minor,row.returned_minor,row.currency,row.currency_scale,row.method,row.reference,row.received_on,row.returned_on,
  row.reason,ctx.actor,requestId,ctx.at,...(ticket?[row.event_id,row.registration_id]:[])]);
 const past={record:'recorded',correct:'corrected',return:'returned',void:'voided'}[row.action];
 // The reference and reason stay in the row; the audit names only what happened.
 await ctx.audit(requestId,`payments.offline_${past}`,'offline_payment',row.payment_id,{version:row.version,kind:row.kind,
  ...(ticket?{eventId:row.event_id,registrationId:row.registration_id}
   :{enrollmentId:row.enrollment_id,termVersion:row.term_version}),amountMinor:row.amount_minor,currency:row.currency,method:row.method,
  ...(row.action==='return'?{returnedMinor:row.returned_minor}:{})});
 return {paymentId:row.payment_id,version:row.version,status:row.status};
}

// The newest version of a payment, if there is one. Its kind never changes.
async function current({db,tenantId},id){
 return (await db.query(`/*offline:current*/ SELECT ${anyKind} FROM payment_offline_events
  WHERE tenant_id=$1 AND payment_id=$2 ORDER BY version DESC LIMIT 1`,[tenantId,id])).rows[0];
}
const count=value=>value===null?null:Number(value);
// The stored state of a payment that may still change.
function open(row,kind,expected){
 if(!row)missing(kind);
 if(row.status==='void')refuse('This payment was already voided.');
 if(Number(row.version)!==expected)refuse('This payment changed. Refresh and check it before continuing.');
 return {...row,version:Number(row.version),term_version:count(row.term_version),dues_version:count(row.dues_version),
  amount_minor:Number(row.amount_minor),returned_minor:Number(row.returned_minor),currency_scale:Number(row.currency_scale),
  returned_on:row.returned_on??null};
}

export function createOfflinePaymentService(options){
 const access=createPaymentAccess(options),{moduleService}=options;
 // Owner and admin only (the payment access). Each call also needs the module of its kind to be readable: Membership for
 // dues, Events for a registration.
 const allows=async(ctx,code,action)=>(await moduleService.authorize({tenantId:ctx.tenantId,code,action},ctx.db))?.allowed===true;
 // An unknown payment has no kind. It is answered for the first kind this workspace can read, dues first.
 async function readableKind(ctx,kind){
  for(const candidate of kind?[kind]:Object.keys(kinds))if(await allows(ctx,kinds[candidate].module,'read'))return candidate;
  denied();
 }
 const moduleWrite=(ctx,kind)=>allows(ctx,kinds[kind].module,'write');
 const parse=(schema,body)=>{const result=schema.safeParse(body);if(!result.success)invalid();return result.data;};

 function record({auth,body}){
  const input=parse(paymentCommands.record,body),{kind,amountMinor:amount,currency}=input;
  const source=kind==='dues'?{kind,id:input.sourceId,part:input.termVersion}:{kind,id:input.eventId,part:input.registrationId};
  return access(auth,'write',async ctx=>{
   await readableKind(ctx,kind);
   return paymentOnce(ctx,{action:'offline_record',body:input},async()=>{
    const {party_id:partyId}=await find(ctx,source);
    if(!await moduleWrite(ctx,kind))refuse(kinds[kind].paused);
    // No provider payment links to a registration.
    if(kind==='dues'&&await paymentSourceInUse(ctx,{kind,sourceId:source.id,termVersion:source.part}))
     refuse('A provider payment is linked to this term. Unlink it in Payments first.');
    const due=await owed(ctx,source);
    if(due.dueMinor<=0)refuse(nothingOwed(kind));
    const moved=due.currency!==currency||due.currencyScale!==input.currencyScale;
    if(kind==='dues'&&(moved||due.duesVersion!==input.duesVersion))refuse('The dues for this term changed. Refresh and check the amount.');
    // A registration has no version to compare: a check-in while the form is open changes nothing owed.
    if(moved)refuse('The ticket price does not match. Refresh and check the amount.');
    room(kind,due,await held(ctx,source),currency,amount);
    if(input.receivedOn>await today(ctx))refuse('The received date cannot be after today.');
    const id=randomUUID(),dues=kind==='dues';
    if(!input.confirmDuplicate)await unlikeEarlier(ctx,moduleService,{self:id,source,partyId,method:input.method,
     reference:input.reference,amount,receivedOn:input.receivedOn});
    return save(ctx,input.requestId,{payment_id:id,version:1,action:'record',status:'received',kind,
     enrollment_id:dues?source.id:null,term_version:dues?source.part:null,dues_version:dues?due.duesVersion:null,
     event_id:dues?null:source.id,registration_id:dues?null:source.part,amount_minor:amount,returned_minor:0,currency,
     currency_scale:due.currencyScale,method:input.method,reference:input.reference,received_on:input.receivedOn,returned_on:null,reason:null});
   });
  });
 }

 // Correct, return and void: replay first, then the current payment, then the rules for that action.
 function change(action,auth,id,body,next){
  const target=parse(paymentId,id),input=parse(paymentCommands[action],body);
  return access(auth,'write',async ctx=>{
   const row=await current(ctx,target),kind=await readableKind(ctx,row?.kind);
   return paymentOnce(ctx,{action:`offline_${action}`,paymentId:target,body:input},async()=>{
    const prior=open(row,kind,input.expectedVersion);
    return save(ctx,input.requestId,{...prior,version:prior.version+1,reason:input.reason,...await next(ctx,prior,input)});
   });
  });
 }
 const correct=({auth,paymentId:id,body})=>change('correct',auth,id,body,async(ctx,prior,input)=>{
  const {amountMinor:amount,receivedOn}=input;
  if(prior.returned_minor>0)refuse('Money was already returned from this payment. Void it and record it again.');
  if(amount===prior.amount_minor&&input.method===prior.method&&input.reference===prior.reference&&receivedOn===prior.received_on)
   refuse('Change at least one detail before saving.');
  if(receivedOn>await today(ctx))refuse('The received date cannot be after today.');
  const source=kinds[prior.kind].source(prior);
  // What is owed matters only when the amount rises, so a typo can still be fixed after the amount owed fell.
  if(amount>prior.amount_minor){
   const due=await owed(ctx,source);
   // A ticket's currency is frozen, so only dues can have moved to another one.
   if(due.dueMinor>0&&(due.currency!==prior.currency||due.currencyScale!==prior.currency_scale))
    refuse('The dues for this term changed. Refresh and check the amount.');
   room(prior.kind,due,await held(ctx,source,prior.payment_id),prior.currency,amount);
  }
  if(!input.confirmDuplicate){
   const {party_id:partyId}=await find(ctx,source);
   await unlikeEarlier(ctx,moduleService,{self:prior.payment_id,source,partyId,method:input.method,reference:input.reference,amount,receivedOn});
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

 function list({auth,kind='dues',sourceId,termVersion:version,eventId,registrationId,page=1}){
  const dues=kind==='dues';
  const source=dues?{kind,id:sourceId,part:version}:{kind,id:eventId,part:registrationId};
  return access(auth,'read',async ctx=>{
   await readableKind(ctx,kind);
   const found=await find(ctx,source);
   const due=await owed(ctx,source),others=await held(ctx,source);
   const {rows:[status]}=await ctx.db.query(`/*offline:status*/ SELECT status FROM public.wimblo_crm_payment_status($1::text,$2::uuid[],$3::text[])`,
    [kind,[source.id],[String(source.part)]]);
   // Times never go back within a payment, so its earliest is when it was recorded.
   const {rows}=await ctx.db.query(`/*offline:list*/ SELECT * FROM ${latest(kinds[kind].where,
     `${kinds[kind].columns},min(at) OVER (PARTITION BY payment_id) AS recorded_at`)} p
    ORDER BY recorded_at DESC,payment_id DESC LIMIT 26 OFFSET $4`,[ctx.tenantId,source.id,source.part,(page-1)*25]);
   const paymentsOn=await allows(ctx,'payments','write');
   const canRecord=paymentsOn&&await moduleWrite(ctx,kind)&&due.dueMinor>0&&others.every(row=>row.currency===due.currency)
    &&sumOf(others,due)<due.dueMinor&&!(dues&&await paymentSourceInUse(ctx,{kind,sourceId:source.id,termVersion:source.part}));
   return {kind,...(dues?{sourceId,termVersion:version}:{eventId,registrationId,registrationStatus:found.status}),today:await today(ctx),
    // The status function leaves out a term that was never assessed, and a free ticket.
    status:status?.status??(paymentsOn?'nothing_due':'unavailable'),dueMinor:due.dueMinor,heldMinor:sumOf(others,due),heldOther:elsewhere(others,due),
    currency:due.currency,currencyScale:due.currencyScale,...(dues?{duesVersion:due.duesVersion}:{}),canRecord,
    payments:rows.slice(0,25).map(row=>({paymentId:row.payment_id,...state(row),recordedAt:time(row.recorded_at),changedAt:time(row.at)})),
    page,hasMore:rows.length>25};
  });
 }
 function history({auth,paymentId:id,page=1}){
  return access(auth,'read',async ctx=>{
   const {rows}=await ctx.db.query(`/*offline:events*/ SELECT ${anyKind} FROM payment_offline_events
    WHERE tenant_id=$1 AND payment_id=$2 ORDER BY version DESC LIMIT 26 OFFSET $3`,[ctx.tenantId,id,(page-1)*25]);
   const kind=await readableKind(ctx,rows[0]?.kind);
   if(!rows.length&&page===1)missing(kind);
   return {paymentId:id,events:rows.slice(0,25).map(row=>({...state(row),action:row.action,kind:row.kind,
    ...(row.kind==='dues'?{sourceId:row.enrollment_id,termVersion:Number(row.term_version),duesVersion:Number(row.dues_version)}
     :{eventId:row.event_id,registrationId:row.registration_id}),
    reason:row.reason,actorIdentityId:row.actor_identity_id,at:time(row.at)})),page,hasMore:rows.length>25};
  });
 }
 return Object.freeze({list,history,record,correct,returnMoney,voidPayment});
}
