import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {createServiceAccess,currentServiceCase,requireServiceOwner,serviceOnce,insertService} from './serviceRepository.js';
import {inGroup} from './partyGroup.js';

const conflict=()=>persistenceFail(C.CONFLICT,'This case cannot accept a new follow-up task. Reload before continuing.');

async function linkedTask({db,tenantId},row){
 // Use the live Core record, even after closure or participant inactivation.
 // A link never grants access to a task on a different CRM subject.
 const {rows:[task]}=await db.query(`/*service:task*/ SELECT t.task_id,t.title,t.status,t.due_at,t.owner_identity_id
  FROM service_case_tasks link JOIN crm_tasks t ON t.tenant_id=link.tenant_id AND t.task_id=link.task_id
  JOIN crm_subjects s ON s.tenant_id=t.tenant_id AND s.subject_id=t.subject_id AND s.subject_type='party'
  WHERE link.tenant_id=$1 AND link.case_id=$2 AND s.party_id=s.subject_id AND ${inGroup('s.subject_id',3)}`,
 [tenantId,row.case_id,row.party_id]);
 if(!task)return null;
 return {taskId:task.task_id,title:task.title,status:task.status,ownerIdentityId:task.owner_identity_id,
  dueAt:task.due_at==null?null:new Date(task.due_at).toISOString()};
}

export function createServiceTaskService(options){
 const access=createServiceAccess(options);
 const {crmRepository}=options;

 function get({auth,caseId}){
  return access(auth,'read',async ctx=>{
   const row=await currentServiceCase(ctx,caseId);
   return {caseId,task:await linkedTask(ctx,row)};
  });
 }

 function assign({auth,caseId,body}){
  return access(auth,'write',ctx=>serviceOnce(ctx,{operation:'service-task',caseId,body},async()=>{
   const {requestId,expectedVersion,title,ownerIdentityId,dueAt}=body;
   const {db,tenantId,actor,at}=ctx;
   const row=await currentServiceCase(ctx,caseId);
   if(row.version!==expectedVersion||row.status==='closed'||!row.party_active||new Date(row.at)>new Date(at))conflict();
   if(await linkedTask(ctx,row))conflict();
   await requireServiceOwner(ctx,ownerIdentityId);
   // Core has broader visibility. Only copy the explicitly provided task
   // fields, never the case subject, private notes, assignment or deadline.
   const {taskId}=await crmRepository.createTaskInTransaction(db,{
    tenantId,actorIdentityId:actor,subjectId:row.person_id,title,ownerIdentityId,dueAt
   });
   const version=row.version;
   await insertService(db,`/*service:link*/ INSERT INTO service_case_tasks
    (tenant_id,case_id,case_version,task_id,actor_identity_id,request_id,at)
    VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz)`,[tenantId,caseId,version,taskId,actor,requestId,at]);
   await ctx.audit(requestId,'service.case_task_created','service_case',caseId,{version,taskId});
   return {caseId,taskId,version};
  }));
 }

 return Object.freeze({get,assign});
}
