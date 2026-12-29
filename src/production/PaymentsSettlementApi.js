import {parseSalesAmount,salesScale} from '../../shared/salesMoney.js';
import {accessFor} from './PaymentsApi.js';

const base='/payments/settlements';
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
const version=n=>Number.isSafeInteger(n)&&n>=1&&n<=2147483647;
const stamp=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const integer=n=>Number.isSafeInteger(n)&&n>=0;
const results={create:'unmatched',match:'matched',unmatch:'unmatched',post:'posted'};
export const amountLabels={gross:'Gross',fee:'Fee',refund:'Refunds',loss:'Losses',net:'Net'};
function check(ok,message='Unable to check this practice payout.'){if(!ok)throw new Error(message);}
function amounts({currency,currencyScale,grossMinor,feeMinor,refundMinor,lossMinor,netMinor}){
 check([0,2,3].includes(currencyScale)&&salesScale(currency)===currencyScale,'Choose a supported currency.');
 check([grossMinor,feeMinor,refundMinor,lossMinor,netMinor].every(integer)&&grossMinor>0,
  'Enter a positive gross amount and a nonnegative amount in every other field. Enter zero where applicable.');
 check(BigInt(grossMinor)-BigInt(feeMinor)-BigInt(refundMinor)-BigInt(lossMinor)===BigInt(netMinor),
  'Net must equal gross minus the fee, refunds and losses.');
 return {currency,currencyScale,grossMinor,feeMinor,refundMinor,lossMinor,netMinor};
}
export function buildSettlement(fields){
 const currency=fields.currency,currencyScale=salesScale(currency);
 check(currencyScale!==null,'Choose a supported currency.');
 const values={currency,currencyScale};
 for(const [name,label] of Object.entries(amountLabels)){
  const n=parseSalesAmount(fields[name],currency);
  check(integer(n),label+' must be a nonnegative '+currency+' amount '+(currencyScale?'with up to '+currencyScale+' decimal places.':'in whole units.'));
  values[name+'Minor']=n;
 }
 return amounts(values);
}
const untouched=Object.freeze({refundedMinor:0,lostMinor:0,disputedMinor:0});
// The server's rule: captured less every refund and loss. An open dispute is still held.
export const stillHeld=(row,after=untouched)=>row.grossMinor-row.refundMinor-row.lossMinor-after.refundedMinor-after.lostMinor;
// Money taken back since the posting, sent with a posted settlement only.
function sincePosting(row,value){
 check(value&&[value.refundedMinor,value.lostMinor,value.disputedMinor].every(integer));
 const {refundedMinor,lostMinor,disputedMinor}=value;
 check(BigInt(refundedMinor)+BigInt(lostMinor)+BigInt(disputedMinor)<=BigInt(stillHeld(row)));
 return {refundedMinor,lostMinor,disputedMinor};
}
function record(raw){
 const {settlementId,postingId,version:v,status,intentId,intentVersion,createdAt,updatedAt}=raw;
 check(uuid(settlementId)&&version(v)&&stamp(createdAt)&&stamp(updatedAt)&&createdAt<=updatedAt);
 const posted=status==='posted';
 check(posted?v>=3&&v%2===1&&uuid(postingId):postingId===null&&status===(v%2?'unmatched':'matched'));
 check(status==='unmatched'?intentId===null&&intentVersion===null:uuid(intentId)&&version(intentVersion)&&intentVersion>=2);
 return {settlementId,postingId,version:v,status,intentId,intentVersion,createdAt,updatedAt,...amounts(raw)};
}
function history(row,{events,page,hasMore}){
 const remaining=row.version-(page-1)*25;
 check(remaining>0&&hasMore===(remaining>25)&&Array.isArray(events)&&events.length===Math.min(25,remaining));
 return events.map(({action,actorIdentityId,version:v,at,intentId,intentVersion},i)=>{
  const expected=v===1?'create':v%2===0?'match':v===row.version&&row.status==='posted'?'post':'unmatch';
  check(v===remaining-i&&action===expected&&uuid(actorIdentityId)&&stamp(at));
  check(action==='post'||action==='match'?uuid(intentId)&&version(intentVersion)&&intentVersion>=2:intentId===null&&intentVersion===null);
  if(v===row.version||row.status==='posted'&&v===row.version-1)check(intentId===row.intentId&&intentVersion===row.intentVersion);
  return {action,actorIdentityId,version:v,at,intentId,intentVersion};
 });
}
export function checkMatch(row,detail,after){
 const {intent,balances,settlement}=detail,posted=row.status==='posted';
 // Once posted, the capture also carries what was refunded, lost or disputed since.
 const {refundedMinor,lostMinor,disputedMinor}=posted&&after||untouched;
 check(intent.status==='simulated'&&balances.disputedMinor===disputedMinor,'Choose a practice payment with no open dispute.');
 check(intent.currency===row.currency&&intent.currencyScale===row.currencyScale&&intent.amountMinor===row.grossMinor&&
  balances.capturedMinor===row.grossMinor&&balances.refundedMinor===row.refundMinor+refundedMinor&&
  balances.lostMinor===row.lossMinor+lostMinor,
  'The practice payment must match the currency, gross, refunds and losses exactly.');
 if(row.status==='unmatched')check(settlement===null,'This practice payment is already matched to a payout.');
 else check(row.intentId===intent.intentId&&(posted?intent.version>=row.intentVersion:row.intentVersion===intent.version)&&
  settlement?.settlementId===row.settlementId&&
  settlement.status===row.status&&settlement.version===row.version,'The match changed. Reload the practice payout.');
}
export function settlementCommand(access,provider,action,row,detail,fields){
 check(accessFor(access).write&&provider==='test'&&Object.hasOwn(results,action),'Check your access to practice payments.');
 const requestId=crypto.randomUUID();
 if(action==='create'){
  check(!row);
  return {action,path:base,body:{requestId,...buildSettlement(fields)}};
 }
 const current=record(row);
 check(action==='match'?current.status==='unmatched':current.status==='matched');
 check(detail.provider==='test');checkMatch(current,detail);
 const body={requestId,expectedVersion:current.version};
 if(action==='match')body.intentId=detail.intent.intentId;
 if(action!=='unmatch')body.intentVersion=detail.intent.version;
 return {action,row:current,path:base+'/'+current.settlementId+'/'+action,body};
}
export function createSettlementsApi(client){
 return {
  async list(page,signal){
   check(version(page)&&page<=9999999);
   const result=await client.request(base+'?page='+page,{signal});
   const {settlements,hasMore}=result;
   check(result.page===page&&typeof hasMore==='boolean'&&Array.isArray(settlements)&&settlements.length<=25&&(!hasMore||settlements.length===25));
   check(new Set(settlements.map(r=>r.settlementId)).size===settlements.length);
   return {page,hasMore,settlements:settlements.map(record)};
  },
  async detail(settlementId,page,signal){
   check(uuid(settlementId)&&version(page)&&page<=9999999);
   const result=await client.request(base+'/'+settlementId+'?page='+page,{signal});
   const settlement=record(result.settlement);
   check(result.page===page&&settlement.settlementId===settlementId);
   return {settlement,events:history(settlement,result),page,hasMore:result.hasMore,
    ...(settlement.status==='posted'?{afterPosting:sincePosting(settlement,result.afterPosting)}:{})};
  },
  async save({action,row,path,body},signal){
   const result=await client.request(path,{method:'POST',body,signal});
   check(result.requestId===body.requestId&&uuid(result.settlementId)&&(!row||result.settlementId===row.settlementId));
   check(result.status===results[action]&&result.version===(body.expectedVersion||0)+1&&typeof result.replayed==='boolean');
   check(action==='post'?uuid(result.postingId):result.postingId===null);
   return result;
  }
 };
}
export function verifyReceipt({settlement,events},{command,result}){
 const original=amounts(command.row||command.body);
 check(settlement.settlementId===result.settlementId&&Object.entries(original).every(([key,n])=>settlement[key]===n));
 const offset=settlement.version-result.version;
 check(offset>=0);
 if(offset>=events.length)return 'The earlier change is outside this page. Check older payout history.';
 const event=events[offset];
 check(event.action===command.action&&event.version===result.version);
 if(command.action==='match')check(event.intentId===command.body.intentId&&event.intentVersion===command.body.intentVersion);
 if(command.action==='post')check(event.intentId===command.row.intentId&&event.intentVersion===command.body.intentVersion);
 if(offset)return 'Practice change saved. A newer version is shown.';
 check(settlement.status===result.status&&settlement.postingId===result.postingId);
 return {create:'Practice payout recorded.',match:'Practice payout matched.',unmatch:'Match removed.',post:'Practice payout marked final.'}[command.action];
}
