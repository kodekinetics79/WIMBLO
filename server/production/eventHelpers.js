import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES as C,persistenceFail,recordChecksum} from '../persistence/contract.js';
import {recordedColumns} from './partyGroup.js';

const denied=()=>persistenceFail(C.ISOLATION,'Event check-in access is unavailable.');
const missing=()=>persistenceFail(C.NOT_FOUND,'The requested event or participant is not available.');
const stale=()=>persistenceFail(C.CONFLICT,'Event access or attendance has changed. Reload to review it.');
const eventView=(event,assignmentVersion)=>({eventId:event.event_id,name:event.name,location:event.location,
 startsAt:new Date(event.starts_at).toISOString(),endsAt:new Date(event.ends_at).toISOString(),assignmentVersion});

async function write(db,sql,args){
 const result=await db.query(sql,args);
 if(result.rowCount!==1)stale();
}

async function lockEvent({db,tenantId},eventId,writeAccess){
 const {rows:[event]}=await db.query(`/*helper:event*/ SELECT event_id,name,location,starts_at,ends_at,status
  FROM event_sessions WHERE tenant_id=$1 AND event_id=$2 ${writeAccess?'FOR UPDATE':'FOR SHARE'}`,[tenantId,eventId]);
 if(!event)missing();
 return event;
}

// An old assignment never revives when a membership is suspended then restored.
// Keep the last version visible to administrators for an explicit reassignment.
async function directory({db,tenantId},eventId,ids){
 if(!ids.length)return [];
 const {rows}=await db.query(`/*helper:directory*/ SELECT m.identity_id,
  wimblo_platform.membership_role($1,m.identity_id) AS role,
  public.wimblo_crm_event_helper_version(m.identity_id) AS current_version,
  a.assigned,a.version,a.membership_version
  FROM unnest($3::uuid[]) AS m(identity_id) LEFT JOIN LATERAL (
   SELECT assigned,version,membership_version FROM event_helper_access
   WHERE tenant_id=$1 AND event_id=$2 AND identity_id=m.identity_id ORDER BY version DESC LIMIT 1
  ) a ON true`,[tenantId,eventId,ids]);
 return rows.filter(r=>r.role==='helper'&&Number.isInteger(r.current_version)&&r.current_version>0).map(r=>({
  identityId:r.identity_id,assigned:r.assigned===true&&r.membership_version===r.current_version,
  version:r.version??0,membershipVersion:r.current_version
 }));
}

async function assignedEvent(ctx,eventId,version,writeAccess){
 const {db,tenantId,actor,membershipVersion}=ctx;
 const event=await lockEvent(ctx,eventId,writeAccess);
 if(event.status!=='open')missing();
 const {rows:[grant]}=await db.query(`/*helper:grant*/ SELECT version,assigned,membership_version FROM event_helper_access
  WHERE tenant_id=$1 AND event_id=$2 AND identity_id=$3 ORDER BY version DESC LIMIT 1`,[tenantId,eventId,actor]);
 if(!grant?.assigned||grant.membership_version!==membershipVersion)missing();
 if(grant.version!==version)stale();
 return eventView(event,grant.version);
}

async function attendees({db,tenantId},eventId,registrationId=null){
 const {rows}=await db.query(`/*helper:attendees*/ SELECT r.registration_id,p.display_name,t.name AS ticket_name,r.status,r.version,${recordedColumns('r')}
  FROM event_registrations r JOIN event_ticket_types t
   ON t.tenant_id=r.tenant_id AND t.event_id=r.event_id AND t.ticket_type_id=r.ticket_type_id
  JOIN parties p ON p.tenant_id=r.tenant_id AND p.party_id=(public.wimblo_crm_party_group(r.party_id))[1]
  JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
  WHERE r.tenant_id=$1 AND r.event_id=$2 AND ($3::uuid IS NULL OR r.registration_id=$3)
   AND r.status IN ('confirmed','checked_in') AND p.party_type='person' AND p.status='active'
   AND p.import_retired_at IS NULL AND person.is_deceased=false
  ORDER BY p.display_name,r.registration_id ${registrationId?'FOR UPDATE OF r FOR SHARE OF p,person':''}`,
 [tenantId,eventId,registrationId]);
 return rows.map(r=>({registrationId:r.registration_id,displayName:r.display_name,ticketName:r.ticket_name,status:r.status,version:r.version,...(r.recorded_name?{recordedName:r.recorded_name}:{})}));
}

async function once(ctx,requestId,input,run){
 const {db,tenantId,actor}=ctx;
 const hash=recordChecksum(input);
 const {rows:[prior]}=await db.query(`/*helper:request*/ SELECT actor_identity_id,request_sha256,result
  FROM event_requests WHERE tenant_id=$1 AND request_id=$2`,[tenantId,requestId]);
 if(prior){
  if(prior.actor_identity_id!==actor||prior.request_sha256!==hash)stale();
  return {...prior.result,replayed:true};
 }
 const result={requestId,...await run(),replayed:false};
 await write(db,`/*helper:remember*/ INSERT INTO event_requests
  (tenant_id,request_id,actor_identity_id,request_sha256,result,created_at)
  VALUES ($1,$2,$3,$4,$5::jsonb,$6::timestamptz)`,[tenantId,requestId,actor,hash,JSON.stringify(result),ctx.at]);
 return result;
}

export function createEventHelperService({tenantPool,moduleService,auditService,controlRepository,clock=()=>new Date()}){
 async function access(auth,manage,work){
  const role=auth?.membership?.role;
  if(!auth?.tenantId||!auth.identityId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||
     (manage?!['owner','admin'].includes(role):role!=='helper'))denied();
  const {tenantId,identityId:actor}=auth;
  return tenantPool.withTransaction(tenantId,async db=>{
   await db.query('SELECT public.wimblo_crm_write_gate()');
   for(const namespace of ['membership','module']){
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('wimblo:' || $2::text || ':' || $1::text,0))",[tenantId,namespace]);
   }
   await auditService.assertActor(db,tenantId,actor,auth);
   const verify=manage?'public.wimblo_crm_customization_role($2) AS verified_role':'public.wimblo_crm_event_helper_version($2) AS membership_version';
   const {rows:[current]}=await db.query(`/*helper:actor*/ SELECT wimblo_platform.membership_role($1,$2) AS role,${verify},
     (SELECT config->>'displayTimezone' FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='core') AS display_timezone
    FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='events' AND state='enabled' FOR SHARE`,[tenantId,actor]);
   if(current?.role!==role)denied();
   if(manage){if(current.verified_role!==role)denied();}
   else if(!current.membership_version||current.membership_version!==auth.membership.version)denied();
   // A suspended module may still allow ordinary reads. Even the restricted
   // check-in list and assignment directory require both packs to be enabled.
   for(const code of ['core','events']){
    if(!(await moduleService.authorize({tenantId,code,action:'write'},db))?.allowed)denied();
   }
   const audit=(transactionKey,action,targetType,targetId,details)=>auditService.recordInTransaction(db,{
    tenantId,actorIdentityId:actor,auditSession:auth,transactionKey,action,targetType,targetId,details
   });
   return work({db,tenantId,actor,zoned:current.display_timezone?{timeZone:current.display_timezone}:{},membershipVersion:current.membership_version,audit,at:new Date(clock()).toISOString()});
  });
 }

 function helpers({auth,eventId}){
  return access(auth,true,async ctx=>{
   await lockEvent(ctx,eventId,false);
   const members=await controlRepository.listAssignmentMembers(ctx.tenantId);
   const names=new Map(members.filter(m=>m.role==='helper').map(m=>[m.identityId,m.displayName]));
   const records=await directory(ctx,eventId,[...names.keys()]);
   return {helpers:records.map(({identityId,assigned,version})=>({identityId,displayName:names.get(identityId),assigned,version}))};
  });
 }

 function assign({auth,eventId,body}){
  return access(auth,true,async ctx=>{
   const {db,tenantId,actor,at,audit}=ctx;
   const {requestId,identityId,assigned,expectedVersion,reason}=body;
   const event=await lockEvent(ctx,eventId,true);
   const [target]=await directory(ctx,eventId,[identityId]);
   if(!target)missing();
   return once(ctx,requestId,{action:'event-helper-access',eventId,body,membershipVersion:target.membershipVersion},async()=>{
    if(target.version!==expectedVersion||assigned===target.assigned||(assigned&&event.status!=='open'))stale();
    const version=target.version+1;
    await write(db,`/*helper:assign*/ INSERT INTO event_helper_access
     (tenant_id,event_id,identity_id,version,assigned,reason,actor_identity_id,request_id,at,membership_version)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz,$10)`,
    [tenantId,eventId,identityId,version,assigned,reason,actor,requestId,at,target.membershipVersion]);
    await audit(requestId,assigned?'events.helper_assigned':'events.helper_revoked','event_helper',identityId,{eventId,version});
    return {identityId,assigned,version};
   });
  });
 }

 function list({auth}){
  return access(auth,false,async({db,tenantId,actor,membershipVersion,zoned})=>{
   const {rows}=await db.query(`/*helper:events*/ WITH latest AS (
     SELECT DISTINCT ON (event_id) event_id,version,assigned,membership_version FROM event_helper_access
     WHERE tenant_id=$1 AND identity_id=$2 ORDER BY event_id,version DESC
    ) SELECT e.event_id,e.name,e.location,e.starts_at,e.ends_at,a.version AS assignment_version
    FROM latest a JOIN event_sessions e ON e.tenant_id=$1 AND e.event_id=a.event_id
    WHERE a.assigned AND a.membership_version=$3 AND e.status='open' ORDER BY e.starts_at,e.event_id`,[tenantId,actor,membershipVersion]);
   return {events:rows.map(r=>({...eventView(r,r.assignment_version),...zoned}))};
  });
 }

 function roster({auth,eventId,assignmentVersion}){
  return access(auth,false,async ctx=>{
   const event=await assignedEvent(ctx,eventId,assignmentVersion,false);
   return {event:{...event,...ctx.zoned},attendees:await attendees(ctx,eventId)};
  });
 }

 function checkIn({auth,eventId,registrationId,body}){
  return access(auth,false,async ctx=>{
   const {db,tenantId,actor,at,audit}=ctx;
   const {requestId,assignmentVersion,expectedVersion}=body;
   // Recheck the current grant and attendee even on a retry. Never disclose
   // an old receipt after revocation, reassignment, ineligibility or closure.
   await assignedEvent(ctx,eventId,assignmentVersion,true);
   await db.query("SELECT set_config('wimblo.event_assignment_version',$1,true)",[String(assignmentVersion)]);
   const [entry]=await attendees(ctx,eventId,registrationId);
   if(!entry)missing();
   return once(ctx,requestId,{action:'event-helper-check-in',eventId,registrationId,body},async()=>{
    if(entry.status==='checked_in'&&expectedVersion<=entry.version)return {eventId,registrationId,alreadyCheckedIn:true};
    if(entry.status!=='confirmed'||entry.version!==expectedVersion)stale();
    await write(db,`/*helper:check-in*/ UPDATE event_registrations SET status='checked_in',version=version+1,checked_in_at=$5::timestamptz
     WHERE tenant_id=$1 AND event_id=$2 AND registration_id=$3 AND version=$4 AND status='confirmed'`,
    [tenantId,eventId,registrationId,expectedVersion,at]);
    const activityId=randomUUID();
    await write(db,`/*helper:activity*/ INSERT INTO event_activities
     (tenant_id,event_id,activity_id,registration_id,action,actor_identity_id,at)
     VALUES ($1,$2,$3,$4,'checked_in',$5,$6::timestamptz)`,[tenantId,eventId,activityId,registrationId,actor,at]);
    await audit(requestId,'events.checked_in','event_registration',registrationId,{eventId,activityId});
    return {eventId,registrationId,alreadyCheckedIn:false};
   });
  });
 }

 return Object.freeze({helpers,assign,list,roster,checkIn});
}
