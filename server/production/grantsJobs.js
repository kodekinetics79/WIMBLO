import {createHash} from 'node:crypto';
import {WORKER_TASK_GUARD} from './crmRepository.js';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';

// Background job handlers for the grants pack (plan section 6). One kind: an open milestone with a reminder window becomes a CRM task for
// the milestone owner, attached to the funder party. The task id IS the job id, so a retried job finds its own task.
export const MILESTONE_REMINDER_KIND='grants.milestone_reminder';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isUuid=value=>typeof value==='string'&&UUID.test(value);
const ELIGIBLE_OWNER_ROLES=new Set(['owner','admin','staff']);
const MAX_TITLE=300,MAX_GRANT_NAME_IN_TITLE=100;
const invalid=message=>{const error=new Error(message);error.code=PERSISTENCE_CODES.INVALID;return error;};

function formatDate(value){
 const text=value instanceof Date?value.toISOString().slice(0,10):String(value??'').slice(0,10);
 if(!/^\d{4}-\d{2}-\d{2}$/.test(text))throw invalid('Milestone due date is invalid.');
 return text;
}
// CRM tasks are visible to non-admin CRM users, so an admin-only milestone must reveal neither its name nor its grant.
function titleFor(milestone,dueDate){
 const base=`Grant milestone due ${dueDate}`;
 if(milestone.adminOnly===true)return base;
 const grantName=String(milestone.grantName??'').slice(0,MAX_GRANT_NAME_IN_TITLE),prefix=`${base}: `,budget=MAX_TITLE-prefix.length-grantName.length-3;
 const name=String(milestone.name??''),fitted=name.length>budget?`${name.slice(0,Math.max(0,budget-1))}…`:name;
 return `${prefix}${fitted} (${grantName})`;
}

// Bind delivery to a single immutable creation event without storing grant metadata in CRM.
// UUIDv8 leaves room for a namespaced digest of the exact job payload and tenant.
function creationId(tenantId,jobId,grantId,milestoneId,version){
 const key=JSON.stringify([MILESTONE_REMINDER_KIND,tenantId,jobId,grantId,milestoneId,version]);
 const bytes=createHash('sha256').update(key).digest();
 bytes[6]=(bytes[6]&15)|128;bytes[8]=(bytes[8]&63)|128;
 const hex=bytes.toString('hex',0,16);
 return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}

function ineligible(row,{grantId,milestoneId,milestoneVersion}){
 if(!row)return 'missing_milestone';
 if(row.moduleSuspended)return 'module_suspended';
 if(row.grantId!==grantId||row.milestoneId!==milestoneId)return 'invalid_payload';
 if(Number(row.version)!==milestoneVersion)return 'stale_version';
 if(row.status!=='open'||['declined','closed'].includes(row.grantStage))return 'not_open';
 if(row.reminderDaysBefore===null)return 'reminder_disabled';
 if(!ELIGIBLE_OWNER_ROLES.has(row.ownerRole)||(row.adminOnly&&row.ownerRole==='staff'))return 'owner_ineligible';
 return null;
}

export function createGrantsJobHandlers({grantsRepository,crmRepository,moduleService}={}){
 if(!grantsRepository||typeof grantsRepository.getMilestoneForJob!=='function')throw new TypeError('A grants repository with job milestone lookup is required.');
 if(!crmRepository||typeof crmRepository.createTask!=='function'||typeof crmRepository.getTask!=='function')throw new TypeError('A CRM repository with task lookup and creation is required.');
 if(!moduleService||typeof moduleService.authorize!=='function')throw new TypeError('A module service is required so suspended modules can deny background jobs.');

 return Object.freeze({
  [MILESTONE_REMINDER_KIND]:async job=>{
   const {tenantId,jobId}=job,milestoneId=job.payload?.milestoneId,expectedVersion=job.payload?.milestoneVersion,suppressed=reason=>({outcome:'suppressed',reason,milestoneId});
   // Authorization comes first: a suspended pack must neither read nor write on its behalf (the worker turns this outcome into a retry).
   for(const code of ['grants','core']){
    const access=await moduleService.authorize({tenantId,code,action:'job'});
    if(!access.allowed)return suppressed('module_suspended');
   }
   if(!isUuid(milestoneId)||!isUuid(job.payload?.grantId)||!Number.isSafeInteger(expectedVersion)||expectedVersion<1)return suppressed('invalid_payload');
   const grantId=job.payload.grantId,eventId=creationId(tenantId,jobId,grantId,milestoneId,expectedVersion);
   // Completion can be lost after commit. Match the original creation even if the task
   // was edited or the milestone moved on. An unrelated task ID cannot prove delivery.
   async function replay(){
    try{
     const task=await crmRepository.getTask(tenantId,jobId,{creationEventId:eventId});
     return {outcome:'delivered',replayed:true,taskId:jobId,milestoneId,subjectId:task.subjectId};
    }catch(error){
     if(error?.code===PERSISTENCE_CODES.NOT_FOUND)return null;
     if(error?.code===PERSISTENCE_CODES.CONFLICT&&error.detail?.reason==='task_identity_conflict')return suppressed('task_identity_conflict');
     throw error;
    }
   }
   const prior=await replay();
   if(prior)return prior;
   const milestone=await grantsRepository.getMilestoneForJob(tenantId,milestoneId);
   const reason=ineligible(milestone,job.payload);
   if(reason)return suppressed(reason);
   const title=titleFor(milestone,formatDate(milestone.dueDate));
   async function guard(session){
    const current=await grantsRepository.getMilestoneForJob(tenantId,milestoneId,{session,grantId,ownerIdentityId:milestone.ownerIdentityId});
    const refusal=ineligible(current,job.payload);
    // Grant edits do not advance the milestone or enqueue a replacement. Roll back and
    // let this job retry with a fresh title and subject unless the milestone itself is stale.
    if(!refusal&&(current.grantName!==milestone.grantName||current.funderPartyId!==milestone.funderPartyId||current.funderPersonId!==milestone.funderPersonId)){
     persistenceFail(PERSISTENCE_CODES.CONFLICT,'Grant changed during reminder delivery.',{reason:'grant_changed'});
    }
    if(refusal||current.ownerIdentityId!==milestone.ownerIdentityId||
       current.adminOnly!==milestone.adminOnly||current.reminderDaysBefore!==milestone.reminderDaysBefore||
       titleFor(current,formatDate(current.dueDate))!==title){
     persistenceFail(PERSISTENCE_CODES.CONFLICT,'Grant reminder no longer applies.',{reminderSuppression:refusal||'stale_version'});
    }
    return eventId;
   }
   try{
    // dueAt stays null: a date-only value would shift across time zones, so the due date lives in the title.
    await crmRepository.createTask({tenantId,taskId:jobId,subjectId:milestone.funderPersonId??milestone.funderPartyId,ownerIdentityId:milestone.ownerIdentityId,
     actorIdentityId:milestone.ownerIdentityId,title,[WORKER_TASK_GUARD]:guard});
   }catch(error){
    if(error?.code===PERSISTENCE_CODES.CONFLICT&&error.detail?.reminderSuppression)return suppressed(error.detail.reminderSuppression);
    // Suppress only confirmed business ineligibility; database/audit failures must retry.
    if(error?.code===PERSISTENCE_CODES.ISOLATION&&['inactive_membership','worker_actor_ineligible'].includes(error.detail?.reason))return suppressed('owner_ineligible');
    if(error?.code===PERSISTENCE_CODES.NOT_FOUND)return suppressed('missing_party');
    // Lost a race with another attempt of the same job: the task now exists, which is a replay.
    if(error?.code===PERSISTENCE_CODES.CONFLICT&&error.detail?.pgCode==='23505'){const delivered=await replay();if(delivered)return delivered;}
    throw error;
   }
   return {outcome:'delivered',replayed:false,taskId:jobId,milestoneId,subjectId:milestone.funderPersonId??milestone.funderPartyId};
  }
 });
}
