// Payments a person received by hand for one membership term or event registration. Every reply is checked before it is shown.
import {parseSalesAmount,salesScale} from '../../shared/salesMoney.js';
import {PAYMENT_STATUS_CODES} from '../../shared/paymentStatus.js';
import {check,date,id,line,positive} from './MembershipDuesApi.js';
import {registrationLabels} from './EventsApi.js';

export const METHODS=Object.freeze({cash:'Cash',cheque:'Cheque',transfer:'Bank transfer'});
export const ACTIONS=Object.freeze({record:'Recorded',correct:'Corrected',return:'Money returned',void:'Voided'});
export const referenceLabel=method=>method==='cheque'?'Cheque number':method==='transfer'?'Transfer reference':'Reference (optional)';
const PATH='/payments/offline',FAILED='Could not verify payments.';

const count=n=>Number.isSafeInteger(n)&&n>=0;
const day=value=>date(value)&&value>='2000-01-01';
const listed=(object,key)=>Object.prototype.hasOwnProperty.call(object,key);
const stamp=value=>typeof value==='string'&&value.endsWith('Z')&&Number.isFinite(Date.parse(value));
function snapshot(row){
 check(positive(row.version)&&(row.status==='received'||row.status==='void')&&listed(METHODS,row.method),FAILED);
 check(positive(row.amountMinor)&&count(row.returnedMinor)&&row.returnedMinor<=row.amountMinor,FAILED);
 check(salesScale(row.currency)===row.currencyScale&&day(row.receivedOn)&&(row.returnedOn===null||day(row.returnedOn)),FAILED);
 check(row.reference===null||line(row.reference,1,80),FAILED);
}

export function createOfflinePaymentsApi(client){
 return {
  // One call for all the terms on a dues page.
  async statuses(enrollmentId,versions,signal){
   const rows=await client.request('/payment-status?kind=dues&ids='+versions.map(v=>enrollmentId+':'+v).join(','),{signal});
   const asked=new Set(versions.map(String)),codes={};
   check(Array.isArray(rows),FAILED);
   for(const row of rows){
    check(row.id===enrollmentId&&asked.has(row.part)&&PAYMENT_STATUS_CODES.includes(row.status),FAILED);
    codes[row.part]=row.status;
   }
   return codes;
  },
  // A paused Payments module shows "unavailable" but may still be read; one that is off refuses every request.
  async readable(signal){
   const {modules}=await client.request('/modules',{signal});
   return modules.some(item=>item.code==='payments'&&['enabled','suspended','retiring'].includes(item.state));
  },
  async list(source,page,signal){
   const dues=source.kind==='dues',of=dues?'&sourceId='+source.enrollmentId+'&termVersion='+source.termVersion:
    '&eventId='+source.eventId+'&registrationId='+source.registrationId;
   const data=await client.request(PATH+'?kind='+source.kind+of+'&page='+page,{signal});
   check(dues?data.sourceId===source.enrollmentId&&data.termVersion===source.termVersion:
    data.eventId===source.eventId&&data.registrationId===source.registrationId&&listed(registrationLabels,data.registrationStatus),FAILED);
   check(data.page===page&&day(data.today),FAILED);
   check(PAYMENT_STATUS_CODES.includes(data.status)&&typeof data.canRecord==='boolean'&&typeof data.hasMore==='boolean',FAILED);
   check(count(data.dueMinor)&&count(data.heldMinor)&&(data.currency===null||salesScale(data.currency)===data.currencyScale),FAILED);
   // Money still held in a currency the dues are no longer assessed in. It is reported apart and never summed.
   check(Array.isArray(data.heldOther)&&data.heldOther.every(other=>positive(other.heldMinor)&&other.currency!==data.currency&&
    salesScale(other.currency)===other.currencyScale)&&new Set(data.heldOther.map(other=>other.currency)).size===data.heldOther.length,FAILED);
   check(Array.isArray(data.payments)&&data.payments.length<=25,FAILED);
   for(const row of data.payments){snapshot(row);check(id(row.paymentId),FAILED);}
   return data;
  },
  async history(paymentId,page,signal){
   const data=await client.request(PATH+'/'+paymentId+'?page='+page,{signal});
   check(data.paymentId===paymentId&&data.page===page&&Array.isArray(data.events)&&data.events.length<=25,FAILED);
   for(const row of data.events){snapshot(row);check(listed(ACTIONS,row.action)&&id(row.actorIdentityId)&&stamp(row.at),FAILED);}
   return data;
  },
  async save({action,path,paymentId,body},signal){
   const result=await client.request(path,{method:'POST',body,signal});
   check(result.requestId===body.requestId&&id(result.paymentId)&&(action==='record'||result.paymentId===paymentId),FAILED);
   check(result.version===(body.expectedVersion??0)+1&&result.status===(action==='void'?'void':'received')&&
    typeof result.replayed==='boolean',FAILED);
   return result;
  }
 };
}

function money(text,currency){
 const scale=salesScale(currency),minor=parseSalesAmount(text,currency);
 check(positive(minor),'Enter a positive '+currency+' amount '+(scale?'with up to '+scale+' decimal places.':'in whole units.'));
 return minor;
}
function typed({method,reference,receivedOn},today){
 check(listed(METHODS,method),'Choose how the money was paid.');
 const text=reference.trim();
 if(method!=='cash')check(text!=='',method==='cheque'?'Enter the cheque number.':'Enter the transfer reference.');
 check(text===''||line(reference,1,80),'Use 1 to 80 characters on one line for the reference.');
 check(day(receivedOn),'Enter the date the money was received.');
 check(receivedOn<=today,'The received date cannot be after today.');
 return {method,reference:text===''?null:text,receivedOn};
}

// Builds the request once. A retry sends this same object; a changed answer (such as "Record anyway") builds a new one.
export function paymentCommand(action,{source,list,payment},fields,confirmDuplicate=false){
 const requestId=crypto.randomUUID();
 if(action==='record'){
  const {currency,currencyScale,duesVersion}=list,{kind,enrollmentId,termVersion,eventId,registrationId}=source;
  const of=kind==='dues'?{sourceId:enrollmentId,termVersion,duesVersion}:{eventId,registrationId};
  return {action,path:PATH,body:{requestId,kind,...of,
   amountMinor:money(fields.amount,currency),currency,currencyScale,...typed(fields,list.today),confirmDuplicate}};
 }
 const body={requestId,expectedVersion:payment.version};
 if(action==='correct')Object.assign(body,{amountMinor:money(fields.amount,payment.currency),...typed(fields,list.today)});
 if(action==='return'){
  body.amountMinor=money(fields.amount,payment.currency);
  const {returnedOn}=fields,from=payment.returnedOn||payment.receivedOn;
  check(day(returnedOn)&&returnedOn>=from&&returnedOn<=list.today,'The return date must be between the received date and today.');
  body.returnedOn=returnedOn;
 }
 check(line(fields.reason,3,500),'Enter a reason of 3 to 500 characters on one line.');
 body.reason=fields.reason.trim();
 if(action==='correct')body.confirmDuplicate=confirmDuplicate;
 return {action,path:PATH+'/'+payment.paymentId+'/'+action,paymentId:payment.paymentId,body};
}
