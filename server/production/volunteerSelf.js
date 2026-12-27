import {PERSISTENCE_CODES as C,persistenceFail,recordChecksum} from '../persistence/contract.js';
import {executeVolunteerSelf} from './volunteerRepository.js';
import {inGroup,requireUnmerged} from './partyGroup.js';

const denied=()=>persistenceFail(C.ISOLATION,'Volunteer self-service is unavailable.');
const missing=()=>persistenceFail(C.NOT_FOUND,'The requested volunteer record is unavailable.');
const stale=()=>persistenceFail(C.CONFLICT,'Volunteer access or availability changed. Reload before continuing.');
const active="p.party_type='person' AND p.status='active' AND p.import_retired_at IS NULL AND NOT person.is_deceased";
const view=(row,assignmentVersion)=>({opportunityId:row.opportunity_id,name:row.name,location:row.location,assignmentVersion});

async function opportunity({db,tenantId},id,write){
 const {rows:[row]}=await db.query(`/*volunteer-self:opportunity*/ SELECT opportunity_id,name,location,status
  FROM volunteer_opportunities WHERE tenant_id=$1 AND opportunity_id=$2 ${write?'FOR UPDATE':'FOR SHARE'}`,[tenantId,id]);
 if(!row)missing();
 return row;
}

async function directory({db,tenantId},id,ids){
 if(!ids.length)return [];
 const {rows}=await db.query(`/*volunteer-self:directory*/ SELECT m.identity_id,
  public.wimblo_crm_event_helper_version(m.identity_id) AS current_version,
  a.assigned,a.version,a.membership_version,a.party_id,p.display_name AS party_name
  FROM unnest($3::uuid[]) AS m(identity_id) LEFT JOIN LATERAL (
   SELECT assigned,version,membership_version,party_id FROM volunteer_self_access
   WHERE tenant_id=$1 AND opportunity_id=$2 AND identity_id=m.identity_id ORDER BY version DESC LIMIT 1
  ) a ON true LEFT JOIN parties p ON p.tenant_id=$1 AND p.party_id=a.party_id`,[tenantId,id,ids]);
 return rows.filter(r=>Number.isInteger(r.current_version)&&r.current_version>0).map(r=>{
  // Preserve the version for a fresh administrative grant. A change in
  // membership never exposes the last person's name to a new assignment.
  const assigned=r.assigned===true&&r.membership_version===r.current_version;
  return {identityId:r.identity_id,membershipVersion:r.current_version,version:r.version??0,assigned,
   partyId:assigned?r.party_id:null,partyName:assigned?r.party_name:null};
 });
}

async function checkPerson({db,tenantId},opportunityId,partyId){
 await requireUnmerged(db,tenantId,partyId);
 const {rows:[person]}=await db.query(`/*volunteer-self:party*/ SELECT (${active}) AS eligible
  FROM parties p LEFT JOIN people person USING(tenant_id,party_id)
  WHERE p.tenant_id=$1 AND p.party_id=$2 FOR SHARE OF p`,[tenantId,partyId]);
 if(!person)missing();
 if(!person.eligible)stale();
 // Select latest grants before filtering by person, because a helper may
 // have been revoked and assigned to a different person.
 const {rows:[held]}=await db.query(`/*volunteer-self:occupied*/ WITH latest AS (
   SELECT DISTINCT ON (identity_id) identity_id,assigned,membership_version,party_id FROM volunteer_self_access
   WHERE tenant_id=$1 AND opportunity_id=$2 ORDER BY identity_id,version DESC
  ) SELECT assigned FROM latest WHERE assigned AND ${inGroup('party_id',3)}
   AND membership_version=public.wimblo_crm_event_helper_version(identity_id) LIMIT 1`,[tenantId,opportunityId,partyId]);
 if(held)stale();
}

async function assigned(ctx,opportunityId,version,write){
 const {db,tenantId,actor,membershipVersion}=ctx;
 const row=await opportunity(ctx,opportunityId,write);
 if(row.status!=='open')missing();
 const {rows:[grant]}=await db.query(`/*volunteer-self:grant*/ SELECT a.version,a.assigned,a.membership_version,a.party_id,
  (${active}) AS eligible FROM (
   SELECT version,assigned,membership_version,party_id FROM volunteer_self_access
   WHERE tenant_id=$1 AND opportunity_id=$2 AND identity_id=$3 ORDER BY version DESC LIMIT 1
  ) a JOIN parties p ON p.tenant_id=$1 AND p.party_id=a.party_id
  JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id FOR SHARE OF p,person`,
 [tenantId,opportunityId,actor]);
 if(!grant?.assigned||!grant.eligible||grant.membership_version!==membershipVersion)missing();
 if(grant.version!==version)stale();
 return {opportunity:row,selfPartyId:grant.party_id};
}

// Consent always belongs to one specific version of one helper grant.
async function currentPreference({db,tenantId,actor},opportunityId,assignmentVersion){
 const {rows:[row]}=await db.query(`/*volunteer-self:preference*/ SELECT enabled,version FROM volunteer_reminder_preferences
  WHERE tenant_id=$1 AND opportunity_id=$2 AND identity_id=$3 AND assignment_version=$4 ORDER BY version DESC LIMIT 1`,
 [tenantId,opportunityId,actor,assignmentVersion]);
 return {enabled:row?.enabled??false,version:row?.version??0};
}

// Apply enabled only after selecting the latest rule. A withdrawn rule
// must not expose an older window on the list or the shift detail.
const latestRule=`LEFT JOIN LATERAL (
 SELECT enabled,lead_minutes FROM volunteer_reminder_rules
 WHERE tenant_id=s.tenant_id AND opportunity_id=s.opportunity_id AND shift_id=s.shift_id
 ORDER BY version DESC LIMIT 1
) rule ON true`;

async function once(ctx,input,work){
 const {db,tenantId,actor,at}=ctx,{requestId}=input.body;
 const hash=recordChecksum(input);
 const {rows:[prior]}=await db.query(`/*volunteer-self:request*/ SELECT actor_identity_id,request_sha256,result
  FROM volunteer_requests WHERE tenant_id=$1 AND request_id=$2`,[tenantId,requestId]);
 if(prior){
  if(prior.actor_identity_id!==actor||prior.request_sha256!==hash)stale();
  return {...prior.result,replayed:true};
 }
 const result={requestId,opportunityId:input.opportunityId,...await work(),replayed:false};
 const receipt=await db.query(`/*volunteer-self:remember*/ INSERT INTO volunteer_requests
  (tenant_id,request_id,actor_identity_id,request_sha256,result,created_at)
  VALUES ($1,$2,$3,$4,$5::jsonb,$6::timestamptz)`,[tenantId,requestId,actor,hash,JSON.stringify(result),at]);
 if(receipt.rowCount!==1)stale();
 return result;
}

export function createVolunteerSelfService({tenantPool,moduleService,auditService,clock=()=>new Date(),controlRepository}){
 async function access(auth,manage,run){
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
   const {rows:[current]}=await db.query(`/*volunteer-self:actor*/ SELECT wimblo_platform.membership_role($1,$2) AS role,${verify},
     (SELECT config->>'displayTimezone' FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='core') AS display_timezone
    FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='volunteer' AND state='enabled' FOR SHARE`,[tenantId,actor]);
   if(current?.role!==role)denied();
   if(manage){if(current.verified_role!==role)denied();}
   else if(!current.membership_version||current.membership_version!==auth.membership.version)denied();
   for(const code of ['core','volunteer']){
    if(!(await moduleService.authorize({tenantId,code,action:'write'},db))?.allowed)denied();
   }
   const audit=(transactionKey,action,targetType,targetId,details)=>auditService.recordInTransaction(db,{
    tenantId,actorIdentityId:actor,auditSession:auth,transactionKey,action:'volunteer.'+action,targetType,targetId,details
   });
   return run({db,tenantId,actor,zoned:current.display_timezone?{timeZone:current.display_timezone}:{},membershipVersion:current.membership_version,audit,at:new Date(clock()).toISOString()});
  });
 }

 function helpers({auth,opportunityId}){
  return access(auth,true,async ctx=>{
   await opportunity(ctx,opportunityId,false);
   const members=await controlRepository.listAssignmentMembers(ctx.tenantId);
   const names=new Map(members.filter(m=>m.role==='helper').map(m=>[m.identityId,m.displayName]));
   const records=await directory(ctx,opportunityId,[...names.keys()]);
   return {helpers:records.map(({identityId,version,assigned,partyId,partyName})=>({
    identityId,displayName:names.get(identityId),version,assigned,partyId,partyName
   }))};
  });
 }

 function assign({auth,opportunityId,body}){
  return access(auth,true,async ctx=>{
   const {db,tenantId,actor,at,audit}=ctx;
   const {requestId,identityId,expectedVersion,assigned,partyId,reason}=body;
   const row=await opportunity(ctx,opportunityId,true);
   const [target]=await directory(ctx,opportunityId,[identityId]);
   if(!target)missing();
   const {membershipVersion}=target;
   return once(ctx,{action:'volunteer-self-access',opportunityId,body,membershipVersion},async()=>{
    if(target.version!==expectedVersion||target.assigned===assigned)stale();
    if(assigned){
     if(row.status!=='open')stale();
     await checkPerson(ctx,opportunityId,partyId);
    }else if(target.partyId!==partyId)stale();
    const version=target.version+1;
    const saved=await db.query(`/*volunteer-self:assign*/ INSERT INTO volunteer_self_access
     (tenant_id,opportunity_id,identity_id,party_id,version,membership_version,assigned,reason,actor_identity_id,request_id,at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::timestamptz)`,
    [tenantId,opportunityId,identityId,partyId,version,membershipVersion,assigned,reason,actor,requestId,at]);
    if(saved.rowCount!==1)stale();
    await audit(requestId,assigned?'self_assigned':'self_revoked','volunteer_helper',identityId,{opportunityId,version});
    return {identityId,assigned,version};
   });
  });
 }

 function list({auth}){
  return access(auth,false,async({db,tenantId,actor,membershipVersion,at,zoned})=>{
   const {rows}=await db.query(`/*volunteer-self:list*/ WITH latest AS (
     SELECT DISTINCT ON (opportunity_id) opportunity_id,version,assigned,membership_version,party_id FROM volunteer_self_access
     WHERE tenant_id=$1 AND identity_id=$2 ORDER BY opportunity_id,version DESC
    ) SELECT o.opportunity_id,o.name,o.location,a.version AS assignment_version,due.reminder_count,due.next_reminder_at
    FROM latest a JOIN volunteer_opportunities o ON o.tenant_id=$1 AND o.opportunity_id=a.opportunity_id
    JOIN parties p ON p.tenant_id=o.tenant_id AND p.party_id=a.party_id
    JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
    LEFT JOIN LATERAL (
     SELECT enabled FROM volunteer_reminder_preferences
     WHERE tenant_id=o.tenant_id AND opportunity_id=o.opportunity_id AND identity_id=$2 AND assignment_version=a.version
     ORDER BY version DESC LIMIT 1
    ) pref ON true
    LEFT JOIN LATERAL (
     SELECT count(*) AS reminder_count,min(s.starts_at) AS next_reminder_at
     FROM volunteer_signups m JOIN volunteer_shifts s USING(tenant_id,opportunity_id,shift_id)
     ${latestRule}
     WHERE pref.enabled AND m.tenant_id=o.tenant_id AND m.opportunity_id=o.opportunity_id AND m.party_id=ANY(public.wimblo_crm_party_group(a.party_id))
      AND m.status='confirmed' AND rule.enabled AND s.starts_at>$4::timestamptz
      AND s.starts_at<=$4::timestamptz+rule.lead_minutes*interval '1 minute'
    ) due ON true
    WHERE a.assigned AND a.membership_version=$3 AND o.status='open' AND ${active}
    ORDER BY o.name,o.opportunity_id`,[tenantId,actor,membershipVersion,at]);
   return {opportunities:rows.map(r=>({...view(r,r.assignment_version),...zoned,reminderCount:Number(r.reminder_count??0),
    nextReminderAt:r.next_reminder_at?new Date(r.next_reminder_at).toISOString():null}))};
  });
 }

 function get({auth,opportunityId,assignmentVersion}){
  return access(auth,false,async ctx=>{
   const {opportunity,selfPartyId}=await assigned(ctx,opportunityId,assignmentVersion,false);
   const preference=await currentPreference(ctx,opportunityId,assignmentVersion);
   const {rows}=await ctx.db.query(`/*volunteer-self:shifts*/ SELECT s.shift_id,s.name,s.starts_at,s.ends_at,s.capacity,
    s.capacity-(SELECT count(*) FROM volunteer_signups v WHERE v.tenant_id=s.tenant_id AND v.opportunity_id=s.opportunity_id
     AND v.shift_id=s.shift_id AND v.status='confirmed') AS available,m.signup_id,m.status,m.version,
    CASE WHEN rule.enabled THEN rule.lead_minutes END AS lead_minutes
    FROM volunteer_shifts s LEFT JOIN volunteer_signups m ON m.tenant_id=s.tenant_id AND m.opportunity_id=s.opportunity_id
     AND m.shift_id=s.shift_id AND ${inGroup('m.party_id',3)} AND m.status IN ('confirmed','waitlisted')
    ${latestRule}
    WHERE s.tenant_id=$1 AND s.opportunity_id=$2 AND s.starts_at>$4::timestamptz ORDER BY s.starts_at,s.shift_id`,
   [ctx.tenantId,opportunityId,selfPartyId,ctx.at]);
   return {opportunity:{...view(opportunity,assignmentVersion),...ctx.zoned},preference,shifts:rows.map(r=>({
    shiftId:r.shift_id,name:r.name,startsAt:new Date(r.starts_at).toISOString(),endsAt:new Date(r.ends_at).toISOString(),
    leadMinutes:r.lead_minutes??null,reminderDue:preference.enabled&&!!r.signup_id&&r.status==='confirmed'&&
     r.lead_minutes!=null&&new Date(r.starts_at).getTime()<=Date.parse(ctx.at)+r.lead_minutes*60000,
    capacity:r.capacity,available:Number(r.available),signup:r.signup_id?{signupId:r.signup_id,status:r.status,version:r.version}:null
   }))};
  });
 }

 function preference({auth,opportunityId,body}){
  return access(auth,false,async ctx=>{
   const {db,tenantId,actor,at}=ctx;
   const {requestId,enabled,expectedVersion,assignmentVersion}=body;
   const grant=await assigned(ctx,opportunityId,assignmentVersion,true);
   const result=await once(ctx,{action:'volunteer-reminder-preference',opportunityId,body,
    partyId:grant.selfPartyId,membershipVersion:ctx.membershipVersion},async()=>{
    const current=await currentPreference(ctx,opportunityId,assignmentVersion);
    if(current.version!==expectedVersion||current.enabled===enabled)stale();
    const version=expectedVersion+1;
    await db.query("SELECT set_config('wimblo.volunteer_assignment_version',$1,true), set_config('wimblo.volunteer_request_id',$2,true)",
     [String(assignmentVersion),requestId]);
    const saved=await db.query(`/*volunteer-self:opt*/ INSERT INTO volunteer_reminder_preferences
     (tenant_id,opportunity_id,identity_id,assignment_version,version,enabled,request_id,at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::timestamptz)`,
    [tenantId,opportunityId,actor,assignmentVersion,version,enabled,requestId,at]);
    if(saved.rowCount!==1)stale();
    await ctx.audit(requestId,'reminder_preference','volunteer_opportunity',opportunityId,{assignmentVersion,version,enabled});
    return {version,enabled};
   });
   return {requestId,version:result.version,enabled:result.enabled,replayed:result.replayed};
  });
 }

 function mutate({auth,opportunityId,shiftId,signupId=null,action,body}){
  return access(auth,false,async ctx=>{
   if(!['signup','cancel'].includes(action))denied();
   const {db,tenantId}=ctx,{assignmentVersion,requestId}=body;
   // Scope every attempt, including retries. The cancelled row stays in
   // history so a lost response can be recovered by its original holder.
   const grant=await assigned(ctx,opportunityId,assignmentVersion,true);
   const {rows:[shift]}=await db.query(`/*volunteer-self:slot*/ SELECT shift_id,starts_at,ends_at,capacity
    FROM volunteer_shifts WHERE tenant_id=$1 AND opportunity_id=$2 AND shift_id=$3`,[tenantId,opportunityId,shiftId]);
   if(!shift)missing();
   if(action==='cancel'){
    const {rows:[entry]}=await db.query(`/*volunteer-self:own*/ SELECT signup_id FROM volunteer_signups
     WHERE tenant_id=$1 AND opportunity_id=$2 AND shift_id=$3 AND signup_id=$4 AND ${inGroup('party_id',5)} FOR UPDATE`,
    [tenantId,opportunityId,shiftId,signupId,grant.selfPartyId]);
    if(!entry)missing();
   }
   if(new Date(shift.starts_at)<=new Date(ctx.at))stale();
   const result=await once(ctx,{action:'volunteer-self-'+action,opportunityId,shiftId,signupId,body,
    partyId:grant.selfPartyId,membershipVersion:ctx.membershipVersion},async()=>{
    await db.query("SELECT set_config('wimblo.volunteer_assignment_version',$1,true), set_config('wimblo.volunteer_request_id',$2,true)",
     [String(assignmentVersion),requestId]);
    const audit=(name,type,id,details)=>ctx.audit(requestId,'self_'+name,type,id,{opportunityId,...details});
    return executeVolunteerSelf({...ctx,...grant,opportunityId,audit},{action,shift,signupId,body});
   });
   return {requestId,opportunityId,shiftId,signupId:result.signupId,status:result.status,replayed:result.replayed};
  });
 }

 return Object.freeze({helpers,assign,list,get,mutate,preference});
}
