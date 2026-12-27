import {PERSISTENCE_CODES as C,persistenceFail,recordChecksum} from '../persistence/contract.js';

const writers=['owner','admin','staff'];
const activePerson="p.party_type='person' AND p.status='active' AND p.import_retired_at IS NULL AND NOT person.is_deceased";
const denied=()=>persistenceFail(C.ISOLATION,'Event follow-ups require current staff access.');
const missing=()=>persistenceFail(C.NOT_FOUND,'The event or registration was not found.');
const conflict=message=>persistenceFail(C.CONFLICT,message);

async function insert(db,sql,args){
 const result=await db.query(sql,args);
 if(result.rowCount!==1)persistenceFail(C.UNAVAILABLE,'The event follow-up could not be saved.');
}

export function createEventFollowUpService({tenantPool,moduleService,auditService,crmRepository,clock=()=>new Date()}){
 async function access(auth,eventId,write,run){
  const role=auth?.membership?.role;
  if(!auth?.tenantId||!auth.identityId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||!writers.includes(role))denied();
  const {tenantId,identityId:actor}=auth;
  return tenantPool.withTransaction(tenantId,async db=>{
   // Use the same lock order as event attendance and Core membership changes.
   await db.query('SELECT public.wimblo_crm_write_gate()');
   for(const namespace of ['membership','module']){
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('wimblo:' || $2::text || ':' || $1::text,0))",[tenantId,namespace]);
   }
   await auditService.assertActor(db,tenantId,actor,auth);
   const {rows:[current]}=await db.query(`/*event-follow-up:actor*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role
    FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='events' AND state='enabled' FOR SHARE`,[tenantId,actor]);
   if(current?.role!==role)denied();
   for(const code of ['core','events']){
    if(!(await moduleService.authorize({tenantId,code,action:'write'},db))?.allowed)denied();
   }
   // A closed event can still generate follow-up work for attendees.
   const {rows:[event]}=await db.query(`/*event-follow-up:event*/ SELECT name FROM event_sessions
    WHERE tenant_id=$1 AND event_id=$2 ${write?'FOR UPDATE':'FOR SHARE'}`,[tenantId,eventId]);
   if(!event)missing();
   return run({db,tenantId,actor,event});
  });
 }

 function list({auth,eventId}){
  return access(auth,eventId,false,async({db,tenantId})=>{
   // Evaluate eligibility independently of the task. A later inactivation
   // must not hide a task or remove it from the attendee's history.
   const {rows}=await db.query(`/*event-follow-up:list*/ SELECT r.registration_id,t.task_id,t.title,t.status,t.owner_identity_id,t.due_at,
     (${activePerson} AND s.subject_id IS NOT NULL) IS NOT TRUE AS ineligible
    FROM event_registrations r
    LEFT JOIN parties p ON p.tenant_id=r.tenant_id AND p.party_id=(public.wimblo_crm_party_group(r.party_id))[1]
    LEFT JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
    LEFT JOIN crm_subjects s ON s.tenant_id=p.tenant_id AND s.subject_id=p.party_id AND s.subject_type='party' AND s.party_id=p.party_id
    LEFT JOIN event_follow_ups f ON f.tenant_id=r.tenant_id AND f.event_id=r.event_id AND f.registration_id=r.registration_id
    LEFT JOIN crm_tasks t ON t.tenant_id=f.tenant_id AND t.task_id=f.task_id AND t.subject_id=ANY(public.wimblo_crm_party_group(r.party_id))
    WHERE r.tenant_id=$1 AND r.event_id=$2 AND r.status='checked_in' ORDER BY r.queue_number`,[tenantId,eventId]);
   return {
    followUps:rows.filter(r=>r.task_id).map(r=>({registrationId:r.registration_id,taskId:r.task_id,title:r.title,status:r.status,
     ownerIdentityId:r.owner_identity_id,dueAt:r.due_at==null?null:new Date(r.due_at).toISOString()})),
    ineligibleRegistrationIds:rows.filter(r=>r.ineligible).map(r=>r.registration_id)
   };
  });
 }

 function assign({auth,eventId,registrationId,body}){
  return access(auth,eventId,true,async({db,tenantId,actor,event})=>{
   const {requestId,expectedVersion,ownerIdentityId,title,dueAt}=body;
   const hash=recordChecksum({action:'event-follow-up',eventId,registrationId,body});
   // Resolve an interrupted response before applying eligibility rules for a
   // new assignment. Never rewrite a task that has since changed in Core.
   const {rows:[prior]}=await db.query(`/*event-follow-up:request*/ SELECT actor_identity_id,request_sha256,result
    FROM event_requests WHERE tenant_id=$1 AND request_id=$2`,[tenantId,requestId]);
   if(prior){
    if(prior.actor_identity_id!==actor||prior.request_sha256!==hash)conflict('The event request ID was already used.');
    return {...prior.result,replayed:true};
   }

   const {rows:[entry]}=await db.query(`/*event-follow-up:registration*/ SELECT p.party_id,r.status,r.version,
    (${activePerson}) AS eligible,
    EXISTS (SELECT 1 FROM event_follow_ups f WHERE f.tenant_id=r.tenant_id AND f.event_id=r.event_id AND f.registration_id=r.registration_id) AS linked
    FROM event_registrations r JOIN parties p ON p.tenant_id=r.tenant_id AND p.party_id=(public.wimblo_crm_party_group(r.party_id))[1]
    JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
    JOIN crm_subjects s ON s.tenant_id=p.tenant_id AND s.subject_id=p.party_id AND s.subject_type='party' AND s.party_id=p.party_id
    WHERE r.tenant_id=$1 AND r.event_id=$2 AND r.registration_id=$3 FOR UPDATE OF r FOR SHARE OF p,person`,
   [tenantId,eventId,registrationId]);
   if(!entry)missing();
   if(entry.version!==expectedVersion)conflict('Registration changed. Reload the event before continuing.');
   if(entry.status!=='checked_in'||!entry.eligible)conflict('Follow-ups require an active person who checked in.');
   if(entry.linked)conflict('This registration already has a follow-up task.');
   const {rows:[owner]}=await db.query(`/*event-follow-up:owner*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role
    WHERE public.wimblo_current_tenant()=$1::uuid`,[tenantId,ownerIdentityId]);
   if(!writers.includes(owner?.role))conflict('Choose an active owner, admin or staff member.');

   const {taskId}=await crmRepository.createTaskInTransaction(db,{tenantId,actorIdentityId:actor,subjectId:entry.party_id,
    title,details:'Follow-up from '+event.name,ownerIdentityId,dueAt});
   const at=new Date(clock()).toISOString();
   await insert(db,`/*event-follow-up:link*/ INSERT INTO event_follow_ups
    (tenant_id,event_id,registration_id,task_id,actor_identity_id,request_id,at) VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz)`,
   [tenantId,eventId,registrationId,taskId,actor,requestId,at]);
   await auditService.recordInTransaction(db,{tenantId,actorIdentityId:actor,auditSession:auth,transactionKey:requestId,
    action:'events.follow_up_created',targetType:'event_registration',targetId:registrationId,details:{eventId,taskId}});
   const result={requestId,eventId,registrationId,taskId,replayed:false};
   await insert(db,`/*event-follow-up:remember*/ INSERT INTO event_requests
    (tenant_id,request_id,actor_identity_id,request_sha256,result,created_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6::timestamptz)`,
   [tenantId,requestId,actor,hash,JSON.stringify(result),at]);
   return result;
  });
 }
 return Object.freeze({list,assign});
}
