import {pageQuery,readPage} from './VolunteerApi.js';
const id=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
export const validLead=value=>Number.isInteger(value)&&value>=1&&value<=10080;
function check(value,message='Could not verify shift reminders.'){if(!value)throw new Error(message);}
function path({opportunityId}){check(id(opportunityId));return '/volunteer/opportunities/'+opportunityId;}
export function readPreference({version,enabled}){
 check(Number.isSafeInteger(version)&&version>=0&&typeof enabled==='boolean'&&(version>0||!enabled));
 return {version,enabled};
}
function readRule({shiftId,version,enabled,leadMinutes}){
 readPreference({version,enabled});
 check(id(shiftId)&&(version===0?leadMinutes===null:validLead(leadMinutes)));
 return {shiftId,version,enabled,leadMinutes};
}
export function ruleCommand({opportunity,shift,access,rule,disable},value){
 check(access.write&&opportunity.status==='open'&&Date.parse(shift.startsAt)>Date.now(),'Only upcoming shifts in open opportunities can be changed.');
 const {shiftId,version}=readRule(rule);
 check(shiftId===shift.shiftId&&(!disable||rule.enabled));
 const leadMinutes=disable?rule.leadMinutes:/^\d{1,5}$/.test(value)?Number(value):null;
 check(validLead(leadMinutes),'Enter 1 to 10080 whole minutes.');
 check(disable||!rule.enabled||rule.leadMinutes!==leadMinutes,'Choose a different interval or go back.');
 return {kind:'rule',shiftId,path:path(opportunity)+'/shifts/'+shiftId+'/reminders',
  body:{requestId:crypto.randomUUID(),expectedVersion:version,enabled:!disable,leadMinutes}};
}
export function preferenceCommand({opportunityId,assignmentVersion},preference){
 const {version,enabled}=readPreference(preference);
 check(id(opportunityId)&&Number.isSafeInteger(assignmentVersion)&&assignmentVersion>0);
 return {kind:'preference',opportunityId,path:'/volunteer-self/opportunities/'+opportunityId+'/reminders',
  body:{requestId:crypto.randomUUID(),assignmentVersion,expectedVersion:version,enabled:!enabled}};
}
export function createReminderApi(client){
 return {
  async list(opportunity,{cursor,shiftId}={},signal){
   const data=await client.request(path(opportunity)+'/reminders'+pageQuery({cursor,shiftId}),{signal});
   const page=readPage({items:data.items,nextCursor:data.nextCursor},'shiftId',row=>{
    readRule(row);
    check(typeof row.name==='string'&&Boolean(row.name.trim())&&Number.isFinite(Date.parse(row.startsAt))&&
     (!shiftId||row.shiftId===shiftId));
   });
   // Keep only what the screen uses, whatever else the reply carries.
   return {...page,items:page.items.map(row=>({...readRule(row),name:row.name,startsAt:row.startsAt}))};
  },
  async save({kind,path,body,shiftId},signal){
   const result=await client.request(path,{method:'POST',body,signal});
   check(result.requestId===body.requestId&&result.enabled===body.enabled&&result.version===body.expectedVersion+1&&typeof result.replayed==='boolean');
   if(kind==='rule')check(result.shiftId===shiftId&&result.leadMinutes===body.leadMinutes);
   return result;
  }
 };
}
export function verifyReminder(data,command,result){
 const personal=command.kind==='preference';
 if(personal)check(data.opportunity.opportunityId===command.opportunityId&&data.opportunity.assignmentVersion===command.body.assignmentVersion);
 const row=personal?data.preference:data.find(rule=>rule.shiftId===command.shiftId);
 check(row&&row.version>=result.version);
 if(row.version===result.version)check(row.enabled===result.enabled&&(personal||row.leadMinutes===command.body.leadMinutes));
 const subject=personal?'Your in-app reminders are ':'The shift reminder is ';
 return subject+(row.enabled?'on.':'off.');
}
