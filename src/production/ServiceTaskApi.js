import {accessFor} from './ServiceApi.js';
import {parseDeadline} from './ServiceAttention.js';
import {lower,resolveTerms} from '../../shared/organizationWording.js';

export const taskStates={open:'Open',in_progress:'In progress',completed:'Completed',cancelled:'Cancelled'};
const id=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const version=n=>Number.isSafeInteger(n)&&n>0&&n<=2147483647;
const text=v=>typeof v==='string'&&Boolean(v.trim());
const line=(v,min,max)=>typeof v==='string'&&v.isWellFormed()&&!/[\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u.test(v)&&
 [...v.trim()].length>=min&&v.trim().length<=max;
const eligible=v=>v&&id(v.identityId)&&text(v.displayName)&&['owner','admin','staff'].includes(v.role)&&(!('status' in v)||v.status==='active');
function check(ok,message='Could not verify service data.'){if(!ok)throw new Error(message);}

function path(row){
 check(id(row.caseId)&&version(row.version));return '/service/cases/'+row.caseId+'/task';
}
export function canCreateTask(access,row){
 return Boolean(accessFor(access).write&&row.partyActive&&['open','waiting'].includes(row.status));
}
export function taskCommand(access,row,members,fields,terms=resolveTerms()){
 check(canCreateTask(access,row),`Refresh this ${lower(terms.case.singular)} and check access before creating a follow-up.`);
 check(line(fields.title,1,120),'Enter a task title of 1 to 120 characters on one line.');
 const {ownerIdentityId}=fields;
 check(id(ownerIdentityId)&&members.some(m=>m.identityId===ownerIdentityId&&eligible(m)),'Choose an active owner, administrator or staff member.');
 const dueAt=parseDeadline(fields.dueAt);
 return {path:path(row),caseId:row.caseId,body:{requestId:crypto.randomUUID(),expectedVersion:row.version,
  title:fields.title.trim(),ownerIdentityId,dueAt}};
}
export function createServiceTaskApi(client){
 return {
  async read(row,signal,saved){
   const {caseId,task}=await client.request(path(row),{signal});
   check(caseId===row.caseId);
   if(saved)check(saved.caseId===caseId&&saved.taskId===task?.taskId);
   if(task===null)return null;
   const {taskId,title,status,dueAt,ownerIdentityId}=task;
   check(id(taskId)&&text(title)&&title.length<=300&&typeof status==='string'&&Object.hasOwn(taskStates,status)&&id(ownerIdentityId));
   check(dueAt===null||(text(dueAt)&&dueAt.endsWith('Z')&&Number.isFinite(Date.parse(dueAt))&&new Date(dueAt).toISOString()===dueAt));
   return {taskId,title,status,dueAt,ownerIdentityId};
  },
  async save({caseId,path,body},signal){
   const result=await client.request(path,{method:'POST',body,signal});
   check(result.caseId===caseId&&result.requestId===body.requestId&&result.version===body.expectedVersion&&
    id(result.taskId)&&typeof result.replayed==='boolean');
   return result;
  }
 };
}
