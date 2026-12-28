import {PERSISTENCE_CODES} from '../persistence/contract.js';

// Background job handlers for the fundraising pack (plan section 4). One kind: a posted, unacknowledged gift becomes an
// acknowledgement task for the person who recorded it. The task id IS the job id, so a retried job finds its own task.
export const ACKNOWLEDGEMENT_TASK_KIND='fundraising.acknowledgement_task';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isUuid=value=>typeof value==='string'&&UUID.test(value);
const invalid=message=>{const error=new Error(message);error.code=PERSISTENCE_CODES.INVALID;return error;};

// Integer minor units to a decimal string without floating point (amounts may arrive as bigint text).
export function formatMinorUnits(value,currency){
 const text=String(value);
 if(!/^\d+$/.test(text))throw invalid('Gift amount is invalid.');
 if(typeof currency!=='string'||!/^[A-Z]{3}$/.test(currency))throw invalid('Gift currency is invalid.');
 const cents=BigInt(text);
 return `${currency} ${cents/100n}.${String(cents%100n).padStart(2,'0')}`;
}
function formatDate(value){
 const text=value instanceof Date?value.toISOString().slice(0,10):String(value??'').slice(0,10);
 if(!/^\d{4}-\d{2}-\d{2}$/.test(text))throw invalid('Gift date is invalid.');
 return text;
}

export function createFundraisingJobHandlers({fundraisingRepository,crmRepository,moduleService}={}){
 if(!fundraisingRepository||typeof fundraisingRepository.getGiftForJob!=='function')throw new TypeError('A fundraising repository with job gift lookup is required.');
 if(!crmRepository||typeof crmRepository.createTask!=='function'||typeof crmRepository.getTask!=='function')throw new TypeError('A CRM repository with task lookup and creation is required.');
 if(!moduleService||typeof moduleService.authorize!=='function')throw new TypeError('A module service is required so suspended modules can deny background jobs.');

 // The task for this job, or null. Only "not found" means absent; any other failure must reach the worker for a retry.
 async function existingTask(tenantId,taskId){
  try{return await crmRepository.getTask(tenantId,taskId);}
  catch(error){if(error?.code===PERSISTENCE_CODES.NOT_FOUND)return null;throw error;}
 }
 const replayed=(task,jobId,giftId)=>({outcome:'delivered',replayed:true,taskId:jobId,giftId,subjectId:task.subjectId});

 return Object.freeze({
  [ACKNOWLEDGEMENT_TASK_KIND]:async job=>{
   const {tenantId,jobId}=job,giftId=job.payload?.giftId,suppressed=reason=>({outcome:'suppressed',reason,giftId});
   // Authorization comes first: a suspended pack must neither read nor write on its behalf (the worker turns this outcome into a retry).
   for(const code of ['fundraising','core']){
    const access=await moduleService.authorize({tenantId,code,action:'job'});
    if(!access.allowed)return suppressed('module_suspended');
   }
   if(!isUuid(giftId)||!isUuid(job.payload?.partyId))return suppressed('invalid_payload');
   // A retry after the task was created (job completion lost) is a success, whatever the gift looks like now.
   const prior=await existingTask(tenantId,jobId);
   if(prior)return replayed(prior,jobId,giftId);
   const gift=await fundraisingRepository.getGiftForJob(tenantId,giftId);
   if(!gift)return suppressed('missing_gift');
   if(gift.status!=='posted')return suppressed('gift_not_posted');
   if(gift.acknowledged)return suppressed('already_acknowledged');
   if(!isUuid(gift.recordedByIdentityId))return suppressed('recorder_inactive');
   const title=`Acknowledge gift of ${formatMinorUnits(gift.amountCents,gift.currency)} received ${formatDate(gift.giftDate)}`;
   try{
    await crmRepository.createTask({tenantId,taskId:jobId,subjectId:gift.personPartyId??gift.partyId,ownerIdentityId:gift.recordedByIdentityId,actorIdentityId:gift.recordedByIdentityId,title});
   }catch(error){
    // Suppress only confirmed business ineligibility; database/audit failures must retry.
    if(error?.code===PERSISTENCE_CODES.ISOLATION&&['inactive_membership','worker_actor_ineligible'].includes(error.detail?.reason))return suppressed('recorder_inactive');
    if(error?.code===PERSISTENCE_CODES.NOT_FOUND)return suppressed('missing_party');
    // Lost a race with another attempt of the same job: the task now exists, which is a replay.
    if(error?.code===PERSISTENCE_CODES.CONFLICT&&error.detail?.pgCode==='23505'){const task=await existingTask(tenantId,jobId);if(task)return replayed(task,jobId,giftId);}
    throw error;
   }
   return {outcome:'delivered',replayed:false,taskId:jobId,giftId,subjectId:gift.personPartyId??gift.partyId};
  }
 });
}
