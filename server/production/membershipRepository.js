import {PERSISTENCE_CODES as C,persistenceFail,recordChecksum} from '../persistence/contract.js';
import {inGroup,recordedColumns,recordedFields} from './partyGroup.js';
import {membershipAccess} from '../../shared/membershipStatus.js';

const denied=()=>persistenceFail(C.ISOLATION,'Program membership access is unavailable.');
const missing=()=>persistenceFail(C.NOT_FOUND,'The plan, enrollment or CRM record was not found.');
const size=25;
const pageRows=(rows,page,key,map)=>({[key]:rows.slice(0,size).map(map),page,hasMore:rows.length>size});

export function createMembershipAccess({tenantPool,moduleService,auditService}){
 return async function access(auth,operation,run){
  // A 'report' is a read that writes nothing, so it takes no write lock and holds up nobody's saves.
  const role=auth?.membership?.role,unlocked=operation==='report',mode=operation==='read'||unlocked?'read':'write',personal=operation==='self';
  if(!auth?.tenantId||!auth.identityId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||
     (personal?role!=='helper':!['owner','admin','staff'].includes(role))||(operation==='manage'&&role==='staff'))denied();
  const {tenantId,identityId:actor}=auth;
  return tenantPool.withTransaction(tenantId,async db=>{
   if(!unlocked)await db.query('SELECT public.wimblo_crm_write_gate()');
   for(const namespace of unlocked?[]:['membership','module']){
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('wimblo:' || $2::text || ':' || $1::text,0))",[tenantId,namespace]);
   }
   await auditService.assertActor(db,tenantId,actor,auth);
   // The database guards and service use the same instant, including when
   // a transaction straddles midnight UTC. A client clock is never trusted.
   const verify=personal?'wimblo_platform.membership_role($1,$2) AS role,public.wimblo_crm_event_helper_version($2) AS membership_version':
    'public.wimblo_crm_customization_role($2::uuid) AS role';
   const {rows:[current]}=await db.query(`/*membership:actor*/ SELECT ${verify},
    date_trunc('milliseconds',transaction_timestamp()) AS at
    FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='membership'
    AND (state='enabled' OR ($3='read' AND state IN ('suspended','retiring')))${unlocked?'':' FOR SHARE'}`,[tenantId,actor,mode]);
   if(current?.role!==role||(personal&&(!current.membership_version||current.membership_version!==auth.membership.version)))denied();
   if(!(await moduleService.authorize({tenantId,code:'core',action:'write'},db))?.allowed||
      !(await moduleService.authorize({tenantId,code:'membership',action:mode},db))?.allowed)denied();
   const at=new Date(current.at).toISOString();
   const audit=(transactionKey,action,targetType,targetId,details)=>auditService.recordInTransaction(db,{
    tenantId,actorIdentityId:actor,auditSession:auth,transactionKey,action,targetType,targetId,details
   });
   return run({db,tenantId,actor,role,membershipVersion:current.membership_version,at,asOf:at.slice(0,10),audit});
  },{readOnlySnapshot:unlocked});
 };
}

export async function insertMembership(db,sql,args){
 if((await db.query(sql,args)).rowCount!==1)persistenceFail(C.UNAVAILABLE,'The program membership change could not be saved.');
}

export async function membershipOnce(ctx,input,work){
 const {db,tenantId,actor,at}=ctx,{requestId}=input.body;
 const hash=recordChecksum(input);
 const {rows:[prior]}=await db.query(`/*membership:request*/ SELECT actor_identity_id,request_sha256,result
  FROM membership_requests WHERE tenant_id=$1 AND request_id=$2`,[tenantId,requestId]);
 if(prior){
  if(prior.actor_identity_id!==actor||prior.request_sha256!==hash)persistenceFail(C.CONFLICT,'That request ID was already used.');
  return {...prior.result,replayed:true};
 }
 const result={requestId,...await work(),replayed:false};
 await insertMembership(db,`/*membership:remember*/ INSERT INTO membership_requests
  (tenant_id,request_id,actor_identity_id,request_sha256,result,at) VALUES ($1,$2,$3,$4,$5::jsonb,$6::timestamptz)`,
 [tenantId,requestId,actor,hash,JSON.stringify(result),at]);
 return result;
}

const latestPlans=`SELECT DISTINCT ON (plan_id) plan_id,name,description,active,grace_days,version,at
 FROM membership_plans WHERE tenant_id=$1 ORDER BY plan_id,version DESC`;
const planView=r=>({planId:r.plan_id,name:r.name,description:r.description,active:r.active,graceDays:r.grace_days,version:r.version});

export async function membershipPlans({db,tenantId},page){
 const {rows}=await db.query(`/*membership:plans*/ SELECT * FROM (${latestPlans}) latest
  ORDER BY at DESC,plan_id LIMIT 26 OFFSET $2`,[tenantId,(page-1)*size]);
 return pageRows(rows,page,'plans',planView);
}

export async function currentMembershipPlan({db,tenantId},id){
 const {rows:[row]}=await db.query(`/*membership:plan*/ SELECT plan_id,name,description,active,grace_days,version
  FROM membership_plans WHERE tenant_id=$1 AND plan_id=$2 ORDER BY version DESC LIMIT 1`,[tenantId,id]);
 if(!row)missing();
 return planView(row);
}

export async function checkPlanName({db,tenantId},id,name){
 const {rows:[row]}=await db.query(`/*membership:name*/ SELECT 1 FROM (${latestPlans}) latest
  WHERE active AND plan_id<>$2 AND lower(name)=lower($3::text) LIMIT 1`,[tenantId,id,name]);
 if(row)persistenceFail(C.CONFLICT,'An active plan already uses this name.');
}

const active=`(p.status='active' AND p.import_retired_at IS NULL AND
 ((p.party_type='person' AND person.is_deceased=false) OR (p.party_type='organization' AND org.party_id IS NOT NULL))) IS TRUE`;
const subtypes=`LEFT JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
 LEFT JOIN organizations org ON org.tenant_id=p.tenant_id AND org.party_id=p.party_id`;

export async function requireMembershipParty({db,tenantId},id,version){
 const {rows:[row]}=await db.query(`/*membership:party*/ SELECT own.version,${active} AS active FROM parties own
  JOIN parties p ON p.tenant_id=own.tenant_id AND p.party_id=(public.wimblo_crm_party_group(own.party_id))[1]
  ${subtypes} WHERE own.tenant_id=$1 AND own.party_id=$2 FOR SHARE OF p,own`,[tenantId,id]);
 if(!row)missing();
 if(!row.active||row.version!==version)persistenceFail(C.CONFLICT,'Choose a current, active CRM record.');
}

// A term revision and an access revision each begin a new request history.
// Select the latest request before testing its value so a withdrawal stays final.
export const membershipRequestJoin=`LEFT JOIN LATERAL (
 SELECT r.version,r.requested FROM membership_renewal_requests r
 WHERE r.tenant_id=t.tenant_id AND r.enrollment_id=t.enrollment_id AND r.identity_id=a.identity_id
  AND r.assignment_version=a.version AND r.term_version=t.version ORDER BY r.version DESC LIMIT 1
) req ON true`;

// A retained enrollment spans the first term through the last inclusive end.
// The original term dates remain available even when a later plan is retired.
// The one status rule, on UTC days, over the latest term t, its plan version plan and the first term first_term of an
// enrollment. shared/membershipStatus.js states the same rule for the browser.
const today=`(transaction_timestamp() AT TIME ZONE 'UTC')::date`;
export const MEMBERSHIP_STATUS_SQL=`CASE WHEN t.action='cancel' THEN 'cancelled' WHEN first_term.starts_on>${today} THEN 'scheduled'
 WHEN t.ends_on>=${today} THEN 'active' WHEN ${today}-t.ends_on<=plan.grace_days THEN 'grace' ELSE 'lapsed' END`;

const effectiveRows=one=>`SELECT t.enrollment_id,t.version,t.action,t.plan_id,t.plan_version,plan.name AS plan_name,
 t.party_id,t.party_version,p.party_type,p.display_name AS party_name,own.version AS current_party_version,${recordedColumns('t')},${active} AS party_active,
 EXISTS(SELECT 1 FROM membership_access_events a ${membershipRequestJoin}
  WHERE a.tenant_id=t.tenant_id AND a.enrollment_id=t.enrollment_id AND a.assigned AND req.requested
   AND NOT EXISTS(SELECT 1 FROM membership_access_events later
    WHERE later.tenant_id=a.tenant_id AND later.enrollment_id=a.enrollment_id AND later.identity_id=a.identity_id AND later.version>a.version)
   AND a.membership_version=public.wimblo_crm_event_helper_version(a.identity_id)) AS renewal_requested,
 to_char(first_term.starts_on,'YYYY-MM-DD') AS initial_start,to_char(t.starts_on,'YYYY-MM-DD') AS starts_on,
 to_char(t.ends_on,'YYYY-MM-DD') AS ends_on,
 CASE WHEN t.action='cancel' THEN to_char(t.at AT TIME ZONE 'UTC','YYYY-MM-DD') END AS cancelled_on,t.at,
 plan.grace_days,p.party_id AS subject_id,
 -- Dues are readable by administrators only; row security leaves this empty for everyone else.
 (SELECT to_char(dues.due_on,'YYYY-MM-DD') FROM (SELECT status,due_on FROM membership_dues
   WHERE tenant_id=t.tenant_id AND enrollment_id=t.enrollment_id
    AND term_version=CASE WHEN t.action='cancel' THEN t.version-1 ELSE t.version END
   ORDER BY version DESC LIMIT 1) dues WHERE dues.status='assessed') AS due_on,
 ${MEMBERSHIP_STATUS_SQL} AS status
 FROM (SELECT DISTINCT ON (enrollment_id) * FROM membership_terms
  WHERE tenant_id=$1 ${one?'AND enrollment_id=$2':''} ORDER BY enrollment_id,version DESC) t
 JOIN membership_terms first_term ON first_term.tenant_id=t.tenant_id AND first_term.enrollment_id=t.enrollment_id AND first_term.version=1
 JOIN membership_plans plan ON plan.tenant_id=t.tenant_id AND plan.plan_id=t.plan_id AND plan.version=t.plan_version
 JOIN parties own ON own.tenant_id=t.tenant_id AND own.party_id=t.party_id
 JOIN parties p ON p.tenant_id=t.tenant_id AND p.party_id=(public.wimblo_crm_party_group(t.party_id))[1] ${subtypes}`;

export function membershipRecord(row){
 const {status}=row;
 const access=membershipAccess(status)&&row.party_active;
 const renewalRequested=access&&row.party_type==='person'&&row.renewal_requested===true;
 return {enrollmentId:row.enrollment_id,version:row.version,planId:row.plan_id,planVersion:row.plan_version,planName:row.plan_name,
  partyId:row.party_id,partyName:row.party_name,partyVersion:row.current_party_version,partyActive:row.party_active,
  startsOn:row.initial_start,endsOn:row.ends_on,cancelledOn:row.cancelled_on,graceDays:row.grace_days,dueOn:row.due_on??null,status,access,renewalRequested,...recordedFields(row)};
}

export async function membershipEnrollments({db,tenantId,asOf},q,page){
 const {rows}=await db.query(`/*membership:list*/ ${effectiveRows(false)}
  WHERE strpos(lower(p.display_name),lower($2::text))>0 OR strpos(lower(plan.name),lower($2::text))>0
  ORDER BY t.at DESC,t.enrollment_id LIMIT 26 OFFSET $3`,[tenantId,q,(page-1)*size]);
 return {asOf,...pageRows(rows,page,'enrollments',membershipRecord)};
}

// What needs someone's attention. A term already followed by a later enrollment of the same person in the same plan
// is left out: they have joined again. Unpaid dues are reported only; they never change status or access.
const endingDays=30;
const replaced=`EXISTS(SELECT 1 FROM membership_terms n WHERE n.tenant_id=$1 AND n.plan_id=m.plan_id
  AND n.enrollment_id<>m.enrollment_id AND n.party_id=ANY((SELECT public.wimblo_crm_party_group(m.party_id))::uuid[])
  AND n.ends_on>m.ends_on::date AND n.action<>'cancel'
  AND NOT EXISTS(SELECT 1 FROM membership_terms c WHERE c.tenant_id=$1 AND c.enrollment_id=n.enrollment_id AND c.version>n.version))`;
const attentionViews={
 ending:{where:`m.status='active' AND m.ends_on::date-${today}<=${endingDays} AND NOT ${replaced}`,order:'m.ends_on'},
 grace:{where:`m.status='grace' AND NOT ${replaced}`,order:'m.ends_on'},
 lapsed:{where:`m.status='lapsed' AND NOT ${replaced}`,order:'m.ends_on DESC'},
 // The latest decision of each term, its due day passed, and Payments not saying it is settled.
 overdue:{join:'JOIN owed ON owed.enrollment_id=m.enrollment_id',where:`m.status<>'cancelled'`,order:'owed.overdue_since'}
};
// The status function takes at most 100 terms at a time, so past-due terms are asked about in batches.
const owedTerms=`WITH past AS (
  SELECT enrollment_id,term_version,due_on,(row_number() OVER (ORDER BY enrollment_id,term_version)-1)/100 AS batch
   FROM (SELECT DISTINCT ON (enrollment_id,term_version) enrollment_id,term_version,status,due_on FROM membership_dues
    WHERE tenant_id=$1 ORDER BY enrollment_id,term_version,version DESC) d
   WHERE d.status='assessed' AND d.due_on<${today}
 ), owed AS (
  SELECT past.enrollment_id,to_char(min(past.due_on),'YYYY-MM-DD') AS overdue_since
   FROM (SELECT array_agg(enrollment_id ORDER BY enrollment_id,term_version) AS ids,
     array_agg(term_version::text ORDER BY enrollment_id,term_version) AS parts FROM past GROUP BY batch) batch
   CROSS JOIN LATERAL public.wimblo_crm_payment_status('dues',batch.ids,batch.parts) paid
   JOIN past ON past.enrollment_id=paid.id AND past.term_version::text=paid.part
   WHERE paid.status NOT IN ('paid','settled_zero','nothing_due','refund_due','unavailable')
   GROUP BY past.enrollment_id
 )`;
export const ATTENTION_VIEWS=Object.freeze(Object.keys(attentionViews));

export async function membershipAttention({db,tenantId,asOf},view,page){
 const {join='',where,order}=attentionViews[view];
 // Without Payments nothing says whether dues were paid, so none are called unpaid.
 if(join&&!(await db.query(`/*membership:payments-on*/ SELECT 1 FROM wimblo_platform.tenant_modules
   WHERE tenant_id=$1 AND module_key='payments' AND state='enabled'`,[tenantId])).rows.length)
  return {view,asOf,paymentsKnown:false,enrollments:[],page,hasMore:false};
 const {rows}=await db.query(`/*membership:attention*/ ${join?owedTerms:''} SELECT m.*${join?',owed.overdue_since':''}
  FROM (${effectiveRows(false)}) m ${join}
  WHERE ${where} ORDER BY ${order},m.enrollment_id LIMIT 26 OFFSET $2`,[tenantId,(page-1)*size]);
 return {view,asOf,...(join?{paymentsKnown:true}:{}),...pageRows(rows,page,'enrollments',
  row=>({...membershipRecord(row),...(join?{overdueSince:row.overdue_since}:{})}))};
}

export async function currentMembershipTerm({db,tenantId},id){
 const {rows:[row]}=await db.query(`/*membership:enrollment*/ ${effectiveRows(true)}`,[tenantId,id]);
 if(!row)missing();
 return row;
}

export async function membershipHistory(ctx,id,page){
 const enrollment=membershipRecord(await currentMembershipTerm(ctx,id));
 const {rows}=await ctx.db.query(`/*membership:history*/ SELECT t.action,t.version,t.plan_version,plan.name AS plan_name,
  to_char(t.starts_on,'YYYY-MM-DD') AS starts_on,to_char(t.ends_on,'YYYY-MM-DD') AS ends_on,t.reason,t.actor_identity_id,t.at
  FROM membership_terms t JOIN membership_plans plan
   ON plan.tenant_id=t.tenant_id AND plan.plan_id=t.plan_id AND plan.version=t.plan_version
  WHERE t.tenant_id=$1 AND t.enrollment_id=$2 ORDER BY t.version DESC LIMIT 26 OFFSET $3`,
 [ctx.tenantId,id,(page-1)*size]);
 return {enrollment,asOf:ctx.asOf,...pageRows(rows,page,'events',r=>({version:r.version,action:r.action,
  planVersion:r.plan_version,planName:r.plan_name,startsOn:r.starts_on,endsOn:r.ends_on,reason:r.reason,
  actorIdentityId:r.actor_identity_id,at:new Date(r.at).toISOString()}))};
}

export async function checkMembershipOverlap({db,tenantId},planId,partyId,exclude,startsOn,endsOn){
 // Cancellation removes the cancellation date itself. A scheduled record
 // cancelled before it begins has no coverage and blocks no future interval.
 const {rows:[hit]}=await db.query(`/*membership:overlap*/ SELECT 1 FROM (
   SELECT DISTINCT ON (enrollment_id) tenant_id,enrollment_id,action,ends_on,(at AT TIME ZONE 'UTC')::date AS decision_day
   FROM membership_terms WHERE tenant_id=$1 AND plan_id=$2 AND ${inGroup('party_id',3)} AND enrollment_id IS DISTINCT FROM $4::uuid
   ORDER BY enrollment_id,version DESC
  ) t JOIN membership_terms initial ON initial.tenant_id=t.tenant_id AND initial.enrollment_id=t.enrollment_id AND initial.version=1
  WHERE initial.starts_on<=$6::date AND t.ends_on>=$5::date
   AND (t.action<>'cancel' OR (initial.starts_on<t.decision_day AND $5::date<t.decision_day)) LIMIT 1`,
 [tenantId,planId,partyId,exclude,startsOn,endsOn]);
 if(hit)persistenceFail(C.CONFLICT,'This plan already covers one or more of those days.');
}
