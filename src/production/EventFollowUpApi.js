import {validInstant} from './taskDateTime.js';

export const followUpStatuses={open:'Open',in_progress:'In progress',completed:'Completed',cancelled:'Cancelled'};
const id=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const text=value=>typeof value==='string'&&Boolean(value.trim());
const eligible=member=>['owner','admin','staff'].includes(member.role)&&(!('status' in member)||member.status==='active');
function check(valid,message='Could not verify follow-up data.'){
 if(!valid)throw new Error(message);
}

export function followUpCommand({eventId},{registrationId,version,status},members,draft){
 check(id(eventId)&&id(registrationId)&&status==='checked_in'&&Number.isSafeInteger(version)&&version>0);
 const {ownerIdentityId}=draft;
 const title=draft.title.trim();
 check(title&&title.length<=200&&!/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(title),'Enter a task title of 1 to 200 characters on one line.');
 check(id(ownerIdentityId)&&members.some(m=>m.identityId===ownerIdentityId&&eligible(m)),'Choose an active owner, administrator or staff member.');
 const due=new Date(draft.dueAt+':00Z');
 check(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}$/.test(draft.dueAt)&&!draft.dueAt.startsWith('0000')&&
  Number.isFinite(due.getTime())&&due.toISOString().slice(0,16)===draft.dueAt,'Enter a valid due date and time in UTC.');
 return {eventId,registrationId,path:'/events/'+eventId+'/registrations/'+registrationId+'/follow-up',
  body:{requestId:crypto.randomUUID(),expectedVersion:version,title,ownerIdentityId,dueAt:due.toISOString()}};
}

export function createFollowUpApi(client){
 return {
  async members(signal){
   const {members}=await client.request('/crm/members',{signal});
   check(Array.isArray(members)&&members.every(m=>id(m.identityId)&&text(m.displayName)&&text(m.role))&&
    new Set(members.map(m=>m.identityId)).size===members.length);
   return members.filter(eligible).map(({identityId,displayName,role})=>({identityId,displayName,role}));
  },
  async list({eventId},rows,signal){
   check(id(eventId));
   const {followUps,ineligibleRegistrationIds}=await client.request('/events/'+eventId+'/follow-ups',{signal});
   check(Array.isArray(followUps));
   const registrations=new Set(rows.filter(row=>row.status==='checked_in').map(row=>row.registrationId));
   check(Array.isArray(ineligibleRegistrationIds)&&ineligibleRegistrationIds.every(key=>id(key)&&registrations.has(key)));
   const ineligible=new Set(ineligibleRegistrationIds);
   check(ineligible.size===ineligibleRegistrationIds.length);
   const tasks=new Map(),taskIds=new Set();
   for(const task of followUps){
    check(registrations.has(task.registrationId)&&!tasks.has(task.registrationId));
    check(id(task.taskId)&&!taskIds.has(task.taskId)&&id(task.ownerIdentityId));
    check(text(task.title)&&task.title.length<=300&&validInstant(task.dueAt)&&text(task.status)&&Object.hasOwn(followUpStatuses,task.status));
    tasks.set(task.registrationId,task);taskIds.add(task.taskId);
   }
   return {tasks,ineligible};
  },
  async save({eventId,registrationId,path,body},signal){
   const result=await client.request(path,{method:'POST',body,signal});
   check(result.requestId===body.requestId&&result.eventId===eventId&&result.registrationId===registrationId&&
    id(result.taskId)&&typeof result.replayed==='boolean');
   return result;
  }
 };
}
