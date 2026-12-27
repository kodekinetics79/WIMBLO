import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {
 createMembershipAccess,currentMembershipTerm,insertMembership,membershipOnce,membershipRecord,membershipRequestJoin
} from './membershipRepository.js';

const missing=()=>persistenceFail(C.NOT_FOUND,'Membership access is unavailable.');
const stale=()=>persistenceFail(C.CONFLICT,'Membership access or the request changed. Reload before continuing.');
const canAssign=row=>row.party_type==='person'&&membershipRecord(row).access;

async function directory({db,tenantId,actor},enrollmentId,ids,command=null){
 // Global suspension hides a helper from the active directory but does not
 // change membership version. Retain the grant until explicitly revoked.
 const {rows}=await db.query(`/*membership:directory*/ WITH latest AS (
   SELECT DISTINCT ON (identity_id) identity_id,assigned,version,membership_version,term_version,actor_identity_id,request_id
   FROM membership_access_events WHERE tenant_id=$1 AND enrollment_id=$2
   ORDER BY identity_id,version DESC
  ), candidates AS (
   SELECT unnest($3::uuid[]) AS identity_id UNION SELECT identity_id FROM latest WHERE $4::boolean AND assigned
  ) SELECT m.identity_id,public.wimblo_crm_event_helper_version(m.identity_id) AS current_version,
   CASE WHEN a.assigned THEN public.wimblo_crm_membership_assigned_version($2,m.identity_id) END AS persisted_version,
   a.assigned,a.version,a.membership_version,a.term_version,a.actor_identity_id,a.request_id
  FROM candidates m LEFT JOIN latest a USING(identity_id)
  ORDER BY array_position($3::uuid[],m.identity_id),m.identity_id`,[tenantId,enrollmentId,ids,!command]);
 const targets=[];
 for(const row of rows){
  const available=Number.isInteger(row.current_version)&&row.current_version>0;
  const assigned=row.assigned===true&&row.membership_version===row.persisted_version;
  // Recover only an administrator's own exact latest revocation after a
  // hidden helper disappears. The receipt must still match the full body.
  const revoked=command?.assigned===false&&row.assigned===false&&row.identity_id===command.identityId&&
   row.actor_identity_id===actor&&row.request_id===command.requestId&&row.term_version===command.expectedTermVersion&&
   row.version===command.expectedVersion+1;
  if(!available&&!assigned&&!revoked)continue;
  targets.push({identityId:row.identity_id,assigned,available,version:row.version??0,
   membershipVersion:available?row.current_version:row.membership_version});
 }
 return targets;
}

async function requireAvailable(ctx,term,identityId){
 // An expired enrollment can still have an unrevoked administrative grant.
 // It must be released before assigning the identity to another individual.
 const {rows:[held]}=await ctx.db.query(`/*membership:held*/ WITH latest AS (
   SELECT DISTINCT ON (enrollment_id,identity_id) enrollment_id,identity_id,membership_version,assigned
   FROM membership_access_events WHERE tenant_id=$1 AND (enrollment_id=$2 OR identity_id=$3)
   ORDER BY enrollment_id,identity_id,version DESC
  ) SELECT 1 FROM latest a JOIN membership_terms t ON t.tenant_id=$1 AND t.enrollment_id=a.enrollment_id AND t.version=1
  WHERE a.assigned AND a.membership_version=public.wimblo_crm_membership_assigned_version(a.enrollment_id,a.identity_id)
   AND (a.enrollment_id=$2 OR NOT public.wimblo_crm_same_person(t.party_id,$4)) LIMIT 1`,[ctx.tenantId,term.enrollment_id,identityId,term.party_id]);
 if(held)persistenceFail(C.CONFLICT,'Revoke the existing assignment before changing who has access.');
}

async function mine({db,tenantId,actor,membershipVersion,asOf},enrollmentId=null){
 // Apply assignment and coverage checks before returning any member data
 // or looking up an old request receipt. Never fall back to a former grant.
 const {rows}=await db.query(`/*membership:mine*/ WITH latest AS (
   SELECT DISTINCT ON (enrollment_id) enrollment_id,identity_id,version,assigned,membership_version
   FROM membership_access_events WHERE tenant_id=$1 AND identity_id=$2 AND ($4::uuid IS NULL OR enrollment_id=$4)
   ORDER BY enrollment_id,version DESC
  ) SELECT a.enrollment_id,a.version AS assignment_version,t.version,plan.name AS plan_name,
    to_char(first_term.starts_on,'YYYY-MM-DD') AS initial_start,to_char(t.ends_on,'YYYY-MM-DD') AS ends_on,plan.grace_days,
    (current_plan.active AND t.ends_on<DATE '9999-12-31') AS renewable,
    coalesce(req.requested,false) AS requested,coalesce(req.version,0) AS request_version
  FROM latest a JOIN LATERAL (
   SELECT tenant_id,enrollment_id,party_id,plan_id,plan_version,version,ends_on,action FROM membership_terms
   WHERE tenant_id=$1 AND enrollment_id=a.enrollment_id ORDER BY version DESC LIMIT 1
  ) t ON true
  JOIN membership_terms first_term ON first_term.tenant_id=t.tenant_id AND first_term.enrollment_id=t.enrollment_id AND first_term.version=1
  JOIN membership_plans plan ON plan.tenant_id=t.tenant_id AND plan.plan_id=t.plan_id AND plan.version=t.plan_version
  JOIN LATERAL (SELECT active FROM membership_plans
   WHERE tenant_id=t.tenant_id AND plan_id=t.plan_id ORDER BY version DESC LIMIT 1) current_plan ON true
  JOIN parties p ON p.tenant_id=t.tenant_id AND p.party_id=(public.wimblo_crm_party_group(t.party_id))[1]
  JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
  ${membershipRequestJoin}
  WHERE a.assigned AND a.membership_version=$3 AND t.action<>'cancel'
   AND first_term.starts_on<=$5::date AND $5::date-t.ends_on<=plan.grace_days AND p.party_type='person'
   AND p.status='active' AND p.import_retired_at IS NULL AND NOT person.is_deceased
  ORDER BY t.ends_on,t.enrollment_id FOR SHARE OF p,person`,[tenantId,actor,membershipVersion,enrollmentId,asOf]);
 return rows.map(r=>({enrollmentId:r.enrollment_id,assignmentVersion:r.assignment_version,version:r.version,
  planName:r.plan_name,startsOn:r.initial_start,endsOn:r.ends_on,graceDays:r.grace_days,renewable:r.renewable,
  requested:r.requested,requestVersion:r.request_version}));
}

export function createMemberSelfService(options){
 const access=createMembershipAccess(options);
 function helpers({auth,enrollmentId}){
  return access(auth,'manage',async ctx=>{
   const term=await currentMembershipTerm(ctx,enrollmentId);
   const members=await options.controlRepository.listAssignmentMembers(ctx.tenantId);
   const names=new Map(members.filter(m=>m.role==='helper').map(m=>[m.identityId,m.displayName]));
   const targets=await directory(ctx,enrollmentId,[...names.keys()]);
   return {helpers:targets.map(({identityId,version,assigned,available})=>({
    identityId,displayName:available&&names.has(identityId)?names.get(identityId):'Unavailable helper',version,assigned
   })),
    canAssign:canAssign(term)};
  });
 }

 function assign({auth,enrollmentId,body}){
  return access(auth,'manage',async ctx=>{
   const {requestId,identityId,expectedVersion,expectedTermVersion,assigned,reason}=body;
   const term=await currentMembershipTerm(ctx,enrollmentId);
   const [target]=await directory(ctx,enrollmentId,[identityId],body);
   if(!target)missing();
   if(term.version!==expectedTermVersion||(assigned&&(!target.available||!canAssign(term))))stale();
   const {membershipVersion}=target;
   const result=await membershipOnce(ctx,{operation:'membership-access',enrollmentId,membershipVersion,body},async()=>{
    if(target.version!==expectedVersion||target.assigned===assigned)stale();
    if(assigned)await requireAvailable(ctx,term,identityId);
    const version=target.version+1;
    await insertMembership(ctx.db,`/*membership:assign*/ INSERT INTO membership_access_events
     (tenant_id,enrollment_id,identity_id,version,membership_version,term_version,assigned,reason,actor_identity_id,request_id,at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::timestamptz)`,
    [ctx.tenantId,enrollmentId,identityId,version,membershipVersion,term.version,assigned,reason,ctx.actor,requestId,ctx.at]);
    await ctx.audit(requestId,assigned?'membership.access_granted':'membership.access_revoked',
     'membership_enrollment',enrollmentId,{version,termVersion:term.version});
    return {enrollmentId,identityId,assigned,version};
   });
   if(result.replayed&&(target.version!==result.version||target.assigned!==assigned))stale();
   return result;
  });
 }

 function request({auth,enrollmentId,body}){
  return access(auth,'self',async ctx=>{
   const {requestId,assignmentVersion,expectedTermVersion,expectedRequestVersion,requested}=body;
   const [current]=await mine(ctx,enrollmentId);
   if(!current)missing();
   if(current.version!==expectedTermVersion||current.assignmentVersion!==assignmentVersion||(requested&&!current.renewable))stale();
   const result=await membershipOnce(ctx,{operation:'membership-renewal-request',enrollmentId,membershipVersion:ctx.membershipVersion,body},async()=>{
    if(current.requestVersion!==expectedRequestVersion||current.requested===requested)stale();
    const requestVersion=current.requestVersion+1;
    await insertMembership(ctx.db,`/*membership:petition*/ INSERT INTO membership_renewal_requests
     (tenant_id,enrollment_id,identity_id,assignment_version,term_version,version,requested,request_id,at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz)`,
    [ctx.tenantId,enrollmentId,ctx.actor,assignmentVersion,current.version,requestVersion,requested,requestId,ctx.at]);
    await ctx.audit(requestId,requested?'membership.renewal_requested':'membership.renewal_withdrawn',
     'membership_enrollment',enrollmentId,{termVersion:current.version,assignmentVersion,requestVersion});
    return {enrollmentId,requested,requestVersion};
   });
   if(result.replayed&&(current.requestVersion!==result.requestVersion||current.requested!==requested))stale();
   return result;
  });
 }

 return Object.freeze({
  helpers,assign,request,
  list:({auth})=>access(auth,'self',async ctx=>({asOf:ctx.asOf,enrollments:await mine(ctx)})),
  pending:({auth,enrollmentId})=>access(auth,'read',async ctx=>{
   const record=membershipRecord(await currentMembershipTerm(ctx,enrollmentId));
   return {requested:record.renewalRequested,version:record.version};
  })
 });
}
