import {salesScale,parseSalesAmount,formatSalesAmount} from '../../shared/salesMoney.js';
import {accessFor} from './MembershipApi.js';

export const id=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
export const date=s=>typeof s==='string'&&/^\d{4}-\d\d-\d\d$/.test(s)&&!s.startsWith('0000')&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString().slice(0,10)===s;
export const positive=n=>Number.isSafeInteger(n)&&n>0;
export const line=(value,min,max)=>typeof value==='string'&&value.isWellFormed()&&[...value.trim()].length>=min&&value.trim().length<=max&&
 !/[\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u.test(value);
export function check(ok,message='Could not verify dues.'){if(!ok)throw new Error(message);}
function currencyValid({currency,currencyScale}){
 check(typeof currency==='string'&&[0,2,3].includes(currencyScale)&&salesScale(currency)===currencyScale);
}
export const formatDues=formatSalesAmount;
export const currencies=Intl.supportedValuesOf('currency').filter(code=>salesScale(code)!==null);
function decision(row){
 currencyValid(row);
 check(positive(row.version)&&positive(row.amountMinor)&&row.status===(row.version%2?'assessed':'void')&&date(row.dueOn));
 check(line(row.reason,3,500)&&id(row.actorIdentityId)&&typeof row.at==='string'&&row.at.endsWith('Z')&&Number.isFinite(Date.parse(row.at)));
}
const sourceCount=row=>row.version-(row.status==='cancelled'?1:0);
function path(row){
 check(id(row.enrollmentId)&&positive(row.version));return '/membership/enrollments/'+row.enrollmentId+'/dues';
}
function validTerm(row,term){
 check(positive(term.termVersion)&&term.termVersion<=sourceCount(row)&&line(term.planName,1,120));
 check(date(term.startsOn)&&date(term.endsOn)&&term.startsOn<=term.endsOn&&term.startsOn>=row.startsOn&&term.endsOn<=row.endsOn);
 if(term.termVersion===1)check(term.startsOn===row.startsOn);
 if(term.termVersion===sourceCount(row))check(term.endsOn===row.endsOn&&term.planName===row.planName);
 if(term.assessment!==null)decision(term.assessment);
}
function verifySummary(row,data,page){
 check(data.enrollmentId===row.enrollmentId&&data.page===page);
 if(data.enrollmentVersion!==row.version||data.cancelled!==(row.status==='cancelled')){
  throw Object.assign(new Error('Enrollment changed.'),{status:409});
 }
 const top=sourceCount(row)-25*(page-1);
 check(top>0&&Array.isArray(data.terms)&&data.terms.length===Math.min(top,25)&&data.hasMore===(top>25)&&Array.isArray(data.totals));
 const sums=new Map();
 for(const [i,term] of data.terms.entries()){
  validTerm(row,term);check(term.termVersion===top-i);
  const a=term.assessment;
  if(a?.status==='assessed')sums.set(a.currency,(sums.get(a.currency)||0n)+BigInt(a.amountMinor));
 }
 const all=sourceCount(row)<=25;
 let previous='';
 for(const total of data.totals){
  currencyValid(total);
  const {currency,assessedMinor}=total;
  check(typeof assessedMinor==='string'&&/^[1-9]\d{0,24}$/.test(assessedMinor)&&currency>previous);
  const shown=sums.get(currency)||0n,whole=BigInt(assessedMinor);
  check(all?shown===whole:shown<=whole);sums.delete(currency);previous=currency;
 }
 check(!sums.size);
 return data;
}
function sameAmount(a,b){return a.currency===b.currency&&a.currencyScale===b.currencyScale&&a.amountMinor===b.amountMinor;}
function verifyHistory(row,term,data,page){
 const top=term.assessment.version-25*(page-1);
 check(data.enrollmentId===row.enrollmentId&&data.termVersion===term.termVersion&&data.page===page&&top>0);
 check(Array.isArray(data.events)&&data.events.length===Math.min(top,25)&&data.hasMore===(top>25));
 for(const [index,item] of data.events.entries()){
  decision(item);check(item.version===top-index);
  if(item.version===term.assessment.version)check(sameAmount(item,term.assessment)&&item.reason===term.assessment.reason&&
   item.actorIdentityId===term.assessment.actorIdentityId&&item.at===term.assessment.at);
  if(item.status==='void'&&data.events[index+1])check(sameAmount(item,data.events[index+1]));
 }
 return data;
}
export function duesCommand(access,row,term,action,fields){
 check(accessFor(access).plans,'Only administrators can record dues.');
 validTerm(row,term);
 const current=term.assessment;
 check(action==='assess'||action==='void');
 const voiding=action==='void';
 check(voiding===(current?.status==='assessed'),'Refresh the latest decision before continuing.');
 check(voiding||(row.status!=='cancelled'&&row.partyActive),'This enrollment cannot receive new assessments.');
 const currency=voiding?current.currency:fields.currency,currencyScale=salesScale(currency);
 check(currencyScale!==null,'Choose a supported currency.');
 const amountMinor=voiding?current.amountMinor:parseSalesAmount(fields.amount,currency);
 check(positive(amountMinor),'Enter a positive '+currency+' amount '+(currencyScale?'with up to '+currencyScale+' decimal places.':'in whole units.'));
 check(line(fields.reason,3,500),'Enter a reason of 3 to 500 characters on one line.');
 // Left out, the server takes the term start. A void keeps the assessed date.
 const dueOn=voiding?'':fields.dueOn||'';
 check(!dueOn||date(dueOn),'Choose a real due date.');
 return {path:path(row)+'/'+term.termVersion,enrollmentId:row.enrollmentId,termVersion:term.termVersion,
  body:{requestId:crypto.randomUUID(),expectedTermVersion:row.version,expectedVersion:current?.version||0,action,
   amountMinor,currency,currencyScale,reason:fields.reason.trim(),...(dueOn?{dueOn}:{})}};
}
export function createDuesApi(client){
 return {
  async list(row,page,signal){
   check(positive(page)&&page<=9999999);
   return verifySummary(row,await client.request(path(row)+'?page='+page,{signal}),page);
  },
  async history(row,term,page,signal){
   check(positive(page)&&page<=9999999);validTerm(row,term);
   return verifyHistory(row,term,await client.request(path(row)+'/'+term.termVersion+'?page='+page,{signal}),page);
  },
  async save({path,enrollmentId,termVersion,body},signal){
   const result=await client.request(path,{method:'POST',body,signal});
   check(result.enrollmentId===enrollmentId&&result.requestId===body.requestId&&result.termVersion===termVersion);
   check(result.version===body.expectedVersion+1&&result.status===(body.action==='assess'?'assessed':'void')&&typeof result.replayed==='boolean');
   return result;
  }
 };
}
export function verifyDuesSaved(data,{command,result}){
 const current=data.terms.find(term=>term.termVersion===result.termVersion)?.assessment;
 check(current&&current.version>=result.version);
 if(current.version>result.version)return 'Decision saved. A newer dues decision is shown.';
 check(current.status===result.status&&sameAmount(current,command.body)&&current.reason===command.body.reason&&
  (!command.body.dueOn||current.dueOn===command.body.dueOn));
 return current.status==='assessed'?'Assessment recorded.':'Assessment voided.';
}
