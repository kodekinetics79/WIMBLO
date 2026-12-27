// Credits on one event registration. Every reply is checked before it is shown.
import {parseSalesAmount,salesScale} from '../../shared/salesMoney.js';
import {check,id,line,positive} from './MembershipDuesApi.js';

const FAILED='Could not verify credits.';
const count=n=>Number.isSafeInteger(n)&&n>=0;
const stamp=value=>typeof value==='string'&&value.endsWith('Z')&&Number.isFinite(Date.parse(value));
const path=(eventId,registrationId)=>'/events/'+eventId+'/registrations/'+registrationId+'/credits';

function entry(row){
 check(positive(row.version)&&positive(row.amountMinor)&&typeof row.reversed==='boolean'&&line(row.reason,3,500)&&id(row.actorIdentityId)&&stamp(row.at),FAILED);
 check(row.action==='credit'?row.reversesVersion===null:row.action==='reverse'&&positive(row.reversesVersion)&&row.reversesVersion<row.version,FAILED);
}

export function createChargesApi(client){
 return {
  async list(eventId,registrationId,page,signal){
   const data=await client.request(path(eventId,registrationId)+'?page='+page,{signal});
   check(data.eventId===eventId&&data.registrationId===registrationId&&data.page===page,FAILED);
   check(positive(data.priceMinor)&&salesScale(data.currency)!==null&&salesScale(data.currency)===data.currencyScale,FAILED);
   check(count(data.creditMinor)&&data.creditMinor<=data.priceMinor&&count(data.creditVersion),FAILED);
   check(data.dueMinor===0||data.dueMinor===data.priceMinor-data.creditMinor,FAILED);
   check(typeof data.canCredit==='boolean'&&typeof data.hasMore==='boolean'&&Array.isArray(data.credits)&&data.credits.length<=25,FAILED);
   data.credits.forEach(entry);
   return data;
  },
  async save({action,path,eventId,registrationId,body},signal){
   const result=await client.request(path,{method:'POST',body,signal});
   check(result.requestId===body.requestId&&result.eventId===eventId&&result.registrationId===registrationId,FAILED);
   check(result.version===body.expectedVersion+1&&result.action===action&&typeof result.replayed==='boolean',FAILED);
   return result;
  }
 };
}

// Builds the request once. A retry sends this same object.
export function creditCommand(action,{list,credit},fields){
 const {eventId,registrationId,currency,creditVersion}=list;
 const body={requestId:crypto.randomUUID(),expectedVersion:creditVersion};
 if(action==='credit'){
  const scale=salesScale(currency),amountMinor=parseSalesAmount(fields.amount,currency);
  check(positive(amountMinor),'Enter a positive '+currency+' amount '+(scale?'with up to '+scale+' decimal places.':'in whole units.'));
  body.amountMinor=amountMinor;
 }
 check(line(fields.reason,3,500),'Enter a reason of 3 to 500 characters on one line.');
 body.reason=fields.reason.trim();
 return {action,eventId,registrationId,body,path:path(eventId,registrationId)+(action==='reverse'?'/'+credit.version+'/reverse':'')};
}
