import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {
 createServiceAccess,serviceOnce,insertService,serviceQueues,currentServiceQueue,checkQueueName,
 requireServiceParty,requireServiceOwner,serviceCases,currentServiceCase,serviceHistory,serviceDeadline,serviceOverview
} from './serviceRepository.js';
import {requireUnmerged} from './partyGroup.js';

const stale=()=>persistenceFail(C.CONFLICT,'The case or queue changed. Reload before continuing.');
const events={create:'created',assign:'assigned',move:'moved',wait:'waiting',resume:'resumed',close:'closed',reopen:'reopened',
 deadline:'deadline',escalate:'escalated','resolve-escalation':'escalation_resolved'};

const targetDue=(at,hours)=>hours==null?null:new Date(Date.parse(at)+hours*3600000).toISOString();

async function writeQueue(ctx,queueId,body){
 const {requestId,expectedVersion,name,description,active}=body;
 const prior=queueId?await currentServiceQueue(ctx,queueId):null;
 // An omitted target keeps the current one; null clears it.
 const targetHours=body.targetHours===undefined?prior?.target_hours??null:body.targetHours;
 if(prior){
  if(prior.version!==expectedVersion||new Date(prior.at)>new Date(ctx.at)||
    (prior.name===name&&prior.description===description&&prior.active===active&&(prior.target_hours??null)===targetHours))stale();
 }else if(expectedVersion!==0||!active)stale();
 const id=queueId??randomUUID(),version=expectedVersion+1;
 if(active)await checkQueueName(ctx,id,name);
 await insertService(ctx.db,`/*service:save-queue*/ INSERT INTO service_queues
  (tenant_id,queue_id,version,name,description,active,target_hours,actor_identity_id,request_id,at)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz)`,
 [ctx.tenantId,id,version,name,description,active,targetHours,ctx.actor,requestId,ctx.at]);
 await ctx.audit(requestId,'service.queue_saved','service_queue',id,{version,active});
 return {queueId:id,version,active};
}

async function destination(ctx,{queueId,queueVersion}){
 const row=await currentServiceQueue(ctx,queueId);
 if(!row.active||row.version!==queueVersion||new Date(row.at)>new Date(ctx.at))stale();
 return {queueId,queueVersion,targetHours:row.target_hours};
}

async function intake(ctx,body){
 const {partyId,partyVersion,subject}=body;
 await requireUnmerged(ctx.db,ctx.tenantId,partyId);
 await requireServiceParty(ctx,partyId,partyVersion);
 const {targetHours,...queue}=await destination(ctx,body);
 return {partyId,partyVersion,subject,...queue,version:1,status:'open',ownerIdentityId:null,dueAt:targetDue(ctx.at,targetHours),escalated:false};
}

async function revise(ctx,caseId,action,body){
 const row=await currentServiceCase(ctx,caseId);
 if(row.version!==body.expectedVersion||new Date(row.at)>new Date(ctx.at))stale();
 if((row.status==='closed')!==(action==='reopen'))stale();
 // Inactive CRM records and retired queues do not strand existing work.
 // Each revision records the source revisions current at decision time.
 const next={version:row.version+1,partyId:row.party_id,partyVersion:row.party_version,subject:row.subject,
  queueId:row.queue_id,queueVersion:row.queue_version,ownerIdentityId:row.owner_identity_id,status:row.status,
  dueAt:serviceDeadline(row.due_at),escalated:row.escalated};
 switch(action){
  case 'deadline':
   if(next.dueAt===body.dueAt)stale();
   next.dueAt=body.dueAt;
   break;
  case 'escalate':
  case 'resolve-escalation':
   if(next.escalated===(action==='escalate'))stale();
   next.escalated=action==='escalate';
   break;
  case 'assign':
   if(row.owner_identity_id===body.ownerIdentityId)stale();
   if(body.ownerIdentityId!==null)await requireServiceOwner(ctx,body.ownerIdentityId);
   next.ownerIdentityId=body.ownerIdentityId;
   break;
  case 'move':
   if(row.queue_id===body.queueId)stale();
   Object.assign(next,await destination(ctx,body));
   break;
  case 'wait':
   if(row.status!=='open')stale();
   next.status='waiting';
   break;
  case 'resume':
   if(row.status!=='waiting')stale();
   next.status='open';
   break;
  case 'close':
   next.status='closed';
   next.escalated=false;
   break;
  case 'reopen':
   if(!row.party_active)persistenceFail(C.CONFLICT,'A case can only reopen for an active CRM record.');
   next.status='open';
   next.escalated=false;
   next.dueAt=targetDue(ctx.at,row.queue_target_hours);
   break;
 }
 return next;
}

async function writeCase(ctx,caseId,action,body){
 if(!Object.hasOwn(events,action)||(action==='create')!==(caseId===null))persistenceFail(C.INVALID,'Unknown service case action.');
 const change=action==='create'?await intake(ctx,body):await revise(ctx,caseId,action,body);
 const {version,queueId,queueVersion,partyId,partyVersion,subject,status,ownerIdentityId}=change;
 const id=caseId??randomUUID();
 await insertService(ctx.db,`/*service:record*/ INSERT INTO service_cases
  (tenant_id,case_id,version,action,queue_id,queue_version,party_id,party_version,subject,status,owner_identity_id,
   reason,actor_identity_id,request_id,at,due_at,escalated)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::timestamptz,$16::timestamptz,$17)`,
 [ctx.tenantId,id,version,action,queueId,queueVersion,partyId,partyVersion,subject,status,ownerIdentityId,
  body.reason,ctx.actor,body.requestId,ctx.at,change.dueAt,change.escalated]);
 await ctx.audit(body.requestId,'service.case_'+events[action],'service_case',id,{version,queueId,queueVersion,status});
 return {caseId:id,version,action};
}

export function createServiceDesk(options){
 const access=createServiceAccess(options);
 return Object.freeze({
  overview:({auth})=>access(auth,'read',serviceOverview),
  queues:({auth,page=1})=>access(auth,'read',ctx=>serviceQueues(ctx,page)),
  saveQueue:({auth,queueId=null,body})=>access(auth,'manage',ctx=>serviceOnce(ctx,
   {operation:'service-queue',queueId,body},()=>writeQueue(ctx,queueId,body))),
  list:({auth,...filters})=>access(auth,'read',ctx=>serviceCases(ctx,filters)),
  get:({auth,caseId,page=1})=>access(auth,'read',ctx=>serviceHistory(ctx,caseId,page)),
  mutate:({auth,caseId=null,action,body})=>access(auth,'write',ctx=>serviceOnce(ctx,
   {operation:'service-case',caseId,action,body},()=>writeCase(ctx,caseId,action,body)))
 });
}
