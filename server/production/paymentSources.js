import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {createPaymentAccess,paymentOnce,paymentTestEnabled,currentSettlement,paymentIntent,currentPaymentSource,
 paymentCandidates,paymentSourceFacts,paymentSourceInUse,savePaymentSource,paymentBalances} from './paymentRepository.js';

const conflict=()=>persistenceFail(C.CONFLICT,'Review the current settlement and source before continuing.');
const denied=()=>persistenceFail(C.ISOLATION,'The source module is unavailable.');
const invalid=()=>persistenceFail(C.INVALID,'Check the source and its version.');
const id=z.string().uuid().transform(value=>value.toLowerCase());
const version=z.number().int().min(1).max(2147483646);
const kinds=z.enum(['dues','gift']);
const command=z.object({
 requestId:id,expectedVersion:z.number().int().min(0).max(2147483646),kind:kinds,
 sourceId:id,termVersion:version.nullable(),sourceVersion:version,linked:z.boolean()
}).strict().refine(row=>(row.kind==='dues')===(row.termVersion!==null));

async function review(ctx,settlementId){
 const row=await currentSettlement(ctx,settlementId);
 if(row.status!=='posted'||!row.posting_id)conflict();
 const intent=await paymentIntent(ctx,row.intent_id);
 // Refunds, disputes and losses after posting add payment versions to the posted one.
 if(intent.status!=='simulated'||row.intent_version>intent.version||row.currency!==intent.currency||
    row.currency_scale!==intent.currency_scale||row.gross_minor!==intent.amount_minor)conflict();
 const balances=await paymentBalances(ctx,{intentId:row.intent_id,version:intent.version,status:intent.status,
  amountMinor:Number(intent.amount_minor)});
 const heldMinor=balances.capturedMinor-balances.refundedMinor-balances.lostMinor;
 const last=await currentPaymentSource(ctx,settlementId);
 const link=last?.linked?{kind:last.kind,sourceId:last.source_id,termVersion:last.term_version,
  sourceVersion:last.source_version,version:last.version}:null;
 return {version:last?.version??0,link,
  at:new Date(Math.max(new Date(last?.at??row.at),new Date(intent.at))).toISOString(),
  payment:{partyId:intent.party_id,currency:row.currency,currencyScale:row.currency_scale,heldMinor,intentVersion:intent.version},
  eligible:intent.party_linkable&&balances.disputedMinor===0&&heldMinor>0};
}

async function apply(ctx,settlementId,body){
 const {expectedVersion,requestId,kind,linked}=body;
 const prior=await review(ctx,settlementId);
 if(prior.version!==expectedVersion||prior.at>ctx.at||Boolean(prior.link)===linked)conflict();
 if(linked){
  if(!prior.eligible)conflict();
  const source=await paymentSourceFacts(ctx,prior.payment,body,true);
  if(!source)persistenceFail(C.NOT_FOUND,'The source record was not found.');
  if(!source.eligible||source.source_version!==body.sourceVersion||await paymentSourceInUse(ctx,body))conflict();
 }else{
  // A voided gift or cancelled term can still be released. Compare against
  // the original reviewed snapshot, never a newly edited source version.
  const link=prior.link;
  if(link.kind!==kind||link.sourceId!==body.sourceId||link.termVersion!==body.termVersion||
     link.sourceVersion!==body.sourceVersion)conflict();
 }
 const version=expectedVersion+1;
 await savePaymentSource(ctx,settlementId,version,body,prior.payment);
 await ctx.audit(requestId,linked?'payments.source_linked':'payments.source_unlinked',
  'payment_settlement',settlementId,{version,kind,linked});
 return {settlementId,version,linked};
}

export function createPaymentSourceService(options){
 const access=createPaymentAccess(options);
 // The write capability here means the source module is enabled. Suspended
 // modules may permit their own history but not cross-module comparisons.
 async function available({tenantId,db},kind){
  const code=kind==='dues'?'membership':'fundraising';
  return (await options.moduleService.authorize({tenantId,code,action:'write'},db))?.allowed===true;
 }
 function get({auth,settlementId}){
  return access(auth,'read',async ctx=>{
   const {link,version,payment,eligible}=await review(ctx,settlementId);
   const result={settlementId,eligible:false,link:null,version};
   if(!link){
    result.eligible=eligible&&(await available(ctx,'dues')||await available(ctx,'gift'));
    return result;
   }
   // With the source module off or paused, only the stored reference is shown: enough to remove the comparison.
   if(!await available(ctx,link.kind))return {...result,link:{...link,current:false}};
   const source=eligible?await paymentSourceFacts(ctx,payment,link):null;
   const current=source?.eligible===true&&source.source_version===link.sourceVersion;
   return {settlementId,eligible,version,link:{...link,current}};
  });
 }
 function candidates({auth,settlementId,kind,page=1}){
  return access(auth,'read',async ctx=>{
   if(!kinds.safeParse(kind).success)invalid();
   if(!await available(ctx,kind))denied();
   const {payment,eligible,link}=await review(ctx,settlementId);
   const rows=eligible&&!link?await paymentCandidates(ctx,payment,kind,page):[];
   return {candidates:rows.slice(0,25).map(row=>({
    kind,sourceId:row.source_id,termVersion:row.term_version,sourceVersion:row.source_version,
    label:row.label,amountMinor:Number(row.amount_minor),currency:row.currency,currencyScale:row.currency_scale
   })),page,hasMore:rows.length>25};
  });
 }
 async function record({auth,settlementId,body}){
  const parsed=command.safeParse(body);
  if(!parsed.success)invalid();
  return access(auth,'write',async ctx=>{
   // A paused source module takes no new link, but an existing one can still be released.
   if(parsed.data.linked&&!await available(ctx,parsed.data.kind))denied();
   return paymentOnce(ctx,{action:'source',settlementId,body:parsed.data},async()=>{
    if(!paymentTestEnabled(options.provider))persistenceFail(C.CONFLICT,'Payment simulation is disabled.');
    return apply(ctx,settlementId,parsed.data);
   });
  });
 }
 return Object.freeze({get,candidates,record});
}
