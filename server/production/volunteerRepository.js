import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES as C,persistenceFail,recordChecksum} from '../persistence/contract.js';
import {currentName,recordedColumns,recordedFields,requireUnmerged} from './partyGroup.js';
import {cursorScope,decodeCursor,pageOf,readPage} from './volunteerPages.js';

const denied=()=>persistenceFail(C.ISOLATION,'Volunteer access is unavailable.');
const missing=()=>persistenceFail(C.NOT_FOUND,'The opportunity, shift, signup or person was not found.');
const conflict=message=>persistenceFail(C.CONFLICT,message);
const stale=()=>conflict('The volunteer schedule changed. Reload before trying again.');
const iso=value=>new Date(value).toISOString();
const counts=row=>({confirmedCount:Number(row.confirmed_count),waitlistedCount:Number(row.waitlisted_count)});
const totals=`count(*) FILTER (WHERE v.status='confirmed') AS confirmed_count,
 count(*) FILTER (WHERE v.status='waitlisted') AS waitlisted_count`;
const active=`p.party_type='person' AND p.status='active' AND p.import_retired_at IS NULL AND NOT person.is_deceased`;

// Sort keys keep full database precision, so rows sharing a millisecond are not skipped.
const pageAt=column=>`to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS page_at`;

function paged({list,tenantId,opportunityId=null,shiftId=null,query,allowed=[],kinds}){
 const {limit,cursor,filters}=readPage(query,allowed);
 const scope=cursorScope(list,tenantId,opportunityId,shiftId,filters);
 return {limit,filters,after:decodeCursor(cursor,scope,kinds)??kinds.map(()=>null),
  page:(rows,keyOf,item)=>pageOf(rows,limit,scope,keyOf,item)};
}

const summary=o=>({opportunityId:o.opportunity_id,name:o.name,description:o.description,location:o.location,status:o.status,
 version:o.version,shiftCount:Number(o.shift_count),...counts(o)});

async function summaries(db,tenantId,opportunityId,[at,id],limit){
 const {rows}=await db.query(`/*volunteer:summary*/ SELECT o.*,c.*,${pageAt('o.created_at')}
  FROM (SELECT tenant_id,opportunity_id,name,description,location,status,version,created_at FROM volunteer_opportunities
   WHERE tenant_id=$1 AND ($2::uuid IS NULL OR opportunity_id=$2)
    AND ($3::timestamptz IS NULL OR (created_at<=$3 AND (created_at<$3 OR opportunity_id>$4::uuid)))
   ORDER BY created_at DESC,opportunity_id LIMIT $5) o
  CROSS JOIN LATERAL (SELECT count(DISTINCT s.shift_id) AS shift_count,${totals}
   FROM volunteer_shifts s LEFT JOIN volunteer_signups v
    ON v.tenant_id=s.tenant_id AND v.opportunity_id=s.opportunity_id AND v.shift_id=s.shift_id
   WHERE s.tenant_id=o.tenant_id AND s.opportunity_id=o.opportunity_id) c
  ORDER BY o.created_at DESC,o.opportunity_id`,[tenantId,opportunityId,at,id,limit]);
 return rows;
}

async function opportunities(db,tenantId,query){
 const {limit,after,page}=paged({list:'opportunities',tenantId,query,kinds:['time','id']});
 return page(await summaries(db,tenantId,null,after,limit+1),o=>[o.page_at,o.opportunity_id],summary);
}

async function detail(db,tenantId,opportunityId){
 const [opportunity]=await summaries(db,tenantId,opportunityId,[null,null],1);
 if(!opportunity)missing();
 return {opportunity:summary(opportunity)};
}

async function requireOpportunity(db,tenantId,opportunityId){
 const {rows}=await db.query(`/*volunteer:opportunity-exists*/ SELECT 1 FROM volunteer_opportunities
  WHERE tenant_id=$1 AND opportunity_id=$2`,[tenantId,opportunityId]);
 if(!rows.length)missing();
}

async function shifts(db,tenantId,opportunityId,query){
 const {limit,filters,after:[at,id],page}=paged({list:'shifts',tenantId,opportunityId,query,allowed:['shiftId'],kinds:['time','id']});
 await requireOpportunity(db,tenantId,opportunityId);
 const {rows}=await db.query(`/*volunteer:shifts*/ SELECT s.*,c.*,${pageAt('s.starts_at')}
  FROM (SELECT tenant_id,opportunity_id,shift_id,name,starts_at,ends_at,capacity FROM volunteer_shifts
   WHERE tenant_id=$1 AND opportunity_id=$2 AND ($3::uuid IS NULL OR shift_id=$3)
    AND ($4::timestamptz IS NULL OR (starts_at>=$4 AND (starts_at>$4 OR shift_id>$5::uuid)))
   ORDER BY starts_at,shift_id LIMIT $6) s
  CROSS JOIN LATERAL (SELECT ${totals} FROM volunteer_signups v
   WHERE v.tenant_id=s.tenant_id AND v.opportunity_id=s.opportunity_id AND v.shift_id=s.shift_id) c
  ORDER BY s.starts_at,s.shift_id`,[tenantId,opportunityId,filters.shiftId??null,at,id,limit+1]);
 return page(rows,s=>[s.page_at,s.shift_id],
  s=>({shiftId:s.shift_id,name:s.name,startsAt:iso(s.starts_at),endsAt:iso(s.ends_at),capacity:s.capacity,...counts(s)}));
}

// hoursVisible: whether pending or approved service blocks cancellation is staff-only.
async function signups(db,tenantId,opportunityId,shiftId,query,hoursVisible){
 const {limit,filters,after:[queue],page}=paged({list:'signups',tenantId,opportunityId,shiftId,query,allowed:['status','q'],kinds:['number']});
 const {rows:found}=await db.query(`/*volunteer:shift-exists*/ SELECT 1 FROM volunteer_shifts
  WHERE tenant_id=$1 AND opportunity_id=$2 AND shift_id=$3`,[tenantId,opportunityId,shiftId]);
 if(!found.length)missing();
 const {rows}=await db.query(`/*volunteer:signups*/ SELECT v.signup_id,v.shift_id,v.party_id,p.display_name,v.status,v.version,v.created_at,
  v.queue_number::text AS queue_number,(${active}) IS TRUE AS eligible,${recordedColumns('v')},
  (SELECT ${qualified('v.party_id','v.opportunity_id','s.starts_at','s.ends_at')} FROM volunteer_shifts s
    WHERE s.tenant_id=v.tenant_id AND s.opportunity_id=v.opportunity_id AND s.shift_id=v.shift_id) AS qualified,
  $7::boolean AND coalesce((SELECT e.action IN ('submitted','approved') FROM volunteer_hour_events e
   WHERE e.tenant_id=v.tenant_id AND e.opportunity_id=v.opportunity_id AND e.shift_id=v.shift_id AND e.signup_id=v.signup_id
   ORDER BY e.version DESC LIMIT 1),false) AS hours_locked
  FROM volunteer_signups v JOIN parties p ON p.tenant_id=v.tenant_id AND p.party_id=(public.wimblo_crm_party_group(v.party_id))[1]
  LEFT JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
  WHERE v.tenant_id=$1 AND v.opportunity_id=$2 AND v.shift_id=$3 AND ($4::text IS NULL OR v.status=$4)
   AND ($5::text IS NULL OR strpos(lower(p.display_name),lower($5))>0 OR v.party_id::text=lower($5) OR p.party_id::text=lower($5) OR v.signup_id::text=lower($5))
   AND ($6::bigint IS NULL OR v.queue_number>$6::bigint)
  ORDER BY v.queue_number LIMIT $8`,
 [tenantId,opportunityId,shiftId,filters.status??null,filters.q??null,queue,hoursVisible,limit+1]);
 return page(rows,v=>[v.queue_number],v=>({signupId:v.signup_id,shiftId:v.shift_id,partyId:v.party_id,displayName:v.display_name,
  status:v.status,eligible:v.eligible,...(hoursVisible&&v.qualified===false&&v.status!=='cancelled'?{qualificationNeeded:true}:{}),version:v.version,createdAt:iso(v.created_at),hoursLocked:v.hours_locked,...recordedFields(v)}));
}

async function activity(db,tenantId,opportunityId,query){
 const {limit,after:[at,id],page}=paged({list:'history',tenantId,opportunityId,query,kinds:['time','id']});
 await requireOpportunity(db,tenantId,opportunityId);
 const {rows}=await db.query(`/*volunteer:history*/ SELECT a.*,s.name AS shift_name,${currentName('v.party_id','display_name')},${recordedColumns('v')},${pageAt('a.at')}
  FROM (SELECT tenant_id,opportunity_id,activity_id,action,shift_id,signup_id,actor_identity_id,at FROM volunteer_activities
   WHERE tenant_id=$1 AND opportunity_id=$2 AND ($3::timestamptz IS NULL OR (at<=$3 AND (at<$3 OR activity_id>$4::uuid)))
   ORDER BY at DESC,activity_id LIMIT $5) a
  LEFT JOIN volunteer_shifts s ON s.tenant_id=a.tenant_id AND s.opportunity_id=a.opportunity_id AND s.shift_id=a.shift_id
  LEFT JOIN volunteer_signups v ON v.tenant_id=a.tenant_id AND v.opportunity_id=a.opportunity_id AND v.shift_id=a.shift_id AND v.signup_id=a.signup_id
  ORDER BY a.at DESC,a.activity_id`,[tenantId,opportunityId,at,id,limit+1]);
 return page(rows,h=>[h.page_at,h.activity_id],h=>({activityId:h.activity_id,action:h.action,shiftId:h.shift_id,signupId:h.signup_id,
  shiftName:h.shift_name??null,displayName:h.display_name??null,actorIdentityId:h.actor_identity_id,at:iso(h.at),...recordedFields(h)}));
}

async function write(db,sql,args){
 const result=await db.query(sql,args);
 if(result.rowCount!==1)stale();
}

async function record(ctx,action,shiftId=null,signupId=null){
 const {db,tenantId,opportunityId,actor,at}=ctx;
 await write(db,`/*volunteer:activity*/ INSERT INTO volunteer_activities
  (tenant_id,opportunity_id,activity_id,shift_id,signup_id,actor_identity_id,action,at)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8::timestamptz)`,[tenantId,opportunityId,randomUUID(),shiftId,signupId,actor,action,at]);
}

// A reservation blocks the person across all opportunities, including closed
// ones. Strict inequalities allow back-to-back shifts. Cancellation frees it.
const overlap=`EXISTS (
 SELECT 1 FROM volunteer_signups existing JOIN volunteer_shifts other
  ON other.tenant_id=existing.tenant_id AND other.opportunity_id=existing.opportunity_id AND other.shift_id=existing.shift_id
 WHERE existing.tenant_id=p.tenant_id AND existing.party_id=ANY(public.wimblo_crm_party_group(p.party_id)) AND existing.status IN ('confirmed','waitlisted')`;

// The same database function the signup guard uses; `opportunity` and the shift times are SQL.
const qualified=(party,opportunity,starts,ends)=>`public.wimblo_crm_volunteer_qualified(${party},${opportunity},${starts}::timestamptz,${ends}::timestamptz)`;

async function requireAvailable(ctx,partyId,shift){
 const {rows:[party]}=await ctx.db.query(`/*volunteer:person*/ SELECT (${active}) AS eligible,
  ${overlap} AND other.starts_at<$4::timestamptz AND other.ends_at>$3::timestamptz) AS overlap,
  ${qualified('$2','$5','$3','$4')} AS qualified
  FROM parties p LEFT JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
  WHERE p.tenant_id=$1 AND p.party_id=$2 FOR SHARE OF p`,[ctx.tenantId,partyId,shift.starts_at,shift.ends_at,ctx.opportunityId]);
 if(!party)missing();
 if(!party.eligible)conflict('Choose an active person for this shift.');
 if(party.overlap)conflict('This volunteer already has a confirmed or waitlisted signup during that time.');
 if(party.qualified===false)conflict('A required qualification is missing or not current for this shift.');
}

async function remainingSeats(ctx,shift){
 const {rows:[occupied]}=await ctx.db.query(`/*volunteer:taken*/ SELECT count(*) AS taken
  FROM volunteer_signups WHERE tenant_id=$1 AND opportunity_id=$2 AND shift_id=$3 AND status='confirmed'`,
 [ctx.tenantId,ctx.opportunityId,shift.shift_id]);
 return shift.capacity-Number(occupied.taken);
}

async function promote(ctx,shift,limit){
 if(limit<=0)return [];
 const {db,tenantId,opportunityId}=ctx,shiftId=shift.shift_id;
 const {rows}=await db.query(`/*volunteer:waiting*/ SELECT v.signup_id,v.version
  FROM volunteer_signups v JOIN parties p ON p.tenant_id=v.tenant_id AND p.party_id=(public.wimblo_crm_party_group(v.party_id))[1]
  JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
  WHERE v.tenant_id=$1 AND v.opportunity_id=$2 AND v.shift_id=$3 AND v.status='waitlisted' AND ${active}
   AND ${qualified('v.party_id','v.opportunity_id','$5','$6')}
   AND NOT ${overlap} AND (existing.opportunity_id,existing.shift_id)<>(v.opportunity_id,v.shift_id)
    AND other.starts_at<$6::timestamptz AND other.ends_at>$5::timestamptz)
  ORDER BY v.queue_number LIMIT $4 FOR UPDATE OF v FOR SHARE OF p,person`,
 [tenantId,opportunityId,shiftId,limit,shift.starts_at,shift.ends_at]);
 for(const row of rows){
  await write(db,`/*volunteer:promote*/ UPDATE volunteer_signups SET status='confirmed',version=version+1
   WHERE tenant_id=$1 AND opportunity_id=$2 AND shift_id=$3 AND signup_id=$4 AND version=$5 AND status='waitlisted'`,
  [tenantId,opportunityId,shiftId,row.signup_id,row.version]);
  await record(ctx,'promoted',shiftId,row.signup_id);
 }
 return rows.map(row=>row.signup_id);
}

async function allocate(ctx,shift,partyId){
 const {db,tenantId,opportunityId,actor,at}=ctx,shiftId=shift.shift_id;
 await requireUnmerged(db,tenantId,partyId,{reveal:!ctx.selfPartyId});
 await requireAvailable(ctx,partyId,shift);
 const seats=await remainingSeats(ctx,shift);
 // Previously skipped waiters may have become eligible again. Assign their
 // places before allocating a new arrival. The database assigns queue order.
 const promoted=await promote(ctx,shift,seats);
 const signupId=randomUUID(),status=promoted.length<seats?'confirmed':'waitlisted';
 await write(db,`/*volunteer:signup*/ INSERT INTO volunteer_signups
  (tenant_id,opportunity_id,shift_id,signup_id,party_id,status,version,created_by_identity_id,created_at)
  VALUES ($1,$2,$3,$4,$5,$6,1,$7,$8::timestamptz)`,[tenantId,opportunityId,shiftId,signupId,partyId,status,actor,at]);
 await record(ctx,status,shiftId,signupId);
 await ctx.audit('signed_up','volunteer_signup',signupId,{shiftId,status,promotedSignupId:promoted[0]??null,promotedCount:promoted.length});
 return {shiftId,signupId,status};
}

async function cancel(ctx,shift,signupId,body){
 const {db,tenantId,opportunityId,opportunity,at}=ctx,shiftId=shift.shift_id;
 const scope=[tenantId,opportunityId,shiftId,signupId];
 const {rows:[entry]}=await db.query(`/*volunteer:entry*/ SELECT status,version FROM volunteer_signups
  WHERE tenant_id=$1 AND opportunity_id=$2 AND shift_id=$3 AND signup_id=$4 AND ($5::uuid IS NULL OR public.wimblo_crm_same_person(party_id,$5)) FOR UPDATE`,[...scope,ctx.selfPartyId??null]);
 if(!entry)missing();
 if(entry.version!==body.expectedVersion||!['confirmed','waitlisted'].includes(entry.status))stale();
 await write(db,`/*volunteer:cancel*/ UPDATE volunteer_signups SET status='cancelled',version=version+1,cancelled_at=$6::timestamptz,cancellation_reason=$7
  WHERE tenant_id=$1 AND opportunity_id=$2 AND shift_id=$3 AND signup_id=$4 AND version=$5 AND status IN ('confirmed','waitlisted')`,
 [...scope,body.expectedVersion,at,body.reason]);
 await record(ctx,'cancelled',shiftId,signupId);
 const promoted=opportunity.status==='open'?await promote(ctx,shift,await remainingSeats(ctx,shift)):[];
 const promotedSignupId=promoted[0]??null;
 await ctx.audit('cancelled','volunteer_signup',signupId,{shiftId,promotedSignupId,promotedCount:promoted.length});
 return {shiftId,signupId,promotedSignupId};
}

// Only for the verified personal-access transaction. The party is derived
// from the grant. No caller-supplied party or queue details cross this boundary.
export async function executeVolunteerSelf(ctx,{action,shift,signupId,body}){
 if(!ctx.selfPartyId||ctx.opportunity.status!=='open'||new Date(shift.starts_at)<=new Date(ctx.at))denied();
 if(action==='signup'){
  const result=await allocate(ctx,shift,ctx.selfPartyId);
  return {shiftId:shift.shift_id,signupId:result.signupId,status:result.status};
 }
 if(action!=='cancel')denied();
 await cancel(ctx,shift,signupId,body);
 return {shiftId:shift.shift_id,signupId,status:'cancelled'};
}

async function execute(ctx,{action,body,shiftId,signupId}){
 const {db,tenantId,opportunityId,opportunity,actor,at,audit}=ctx;
 if(action==='create'){
  await write(db,`/*volunteer:create*/ INSERT INTO volunteer_opportunities
   (tenant_id,opportunity_id,name,description,location,status,version,created_by_identity_id,created_at)
   VALUES ($1,$2,$3,$4,$5,'open',1,$6,$7::timestamptz)`,
  [tenantId,opportunityId,body.name,body.description,body.location,actor,at]);
  await record(ctx,'created');
  await audit('created','volunteer_opportunity',opportunityId);
  return {};
 }
 if(action==='close'){
  if(opportunity.status!=='open'||opportunity.version!==body.expectedVersion)stale();
  await write(db,`/*volunteer:close*/ UPDATE volunteer_opportunities SET status='closed',version=version+1,closed_at=$4::timestamptz
   WHERE tenant_id=$1 AND opportunity_id=$2 AND version=$3 AND status='open'`,[tenantId,opportunityId,body.expectedVersion,at]);
  await record(ctx,'closed');
  await audit('closed','volunteer_opportunity',opportunityId);
  return {};
 }
 if(action==='shift'){
  if(opportunity.status!=='open')conflict('The opportunity is closed.');
  const id=randomUUID();
  await write(db,`/*volunteer:add-shift*/ INSERT INTO volunteer_shifts
   (tenant_id,opportunity_id,shift_id,name,starts_at,ends_at,capacity,created_by_identity_id,created_at)
   VALUES ($1,$2,$3,$4,$5::timestamptz,$6::timestamptz,$7,$8,$9::timestamptz)`,
  [tenantId,opportunityId,id,body.name,body.startsAt,body.endsAt,body.capacity,actor,at]);
  await record(ctx,'shift_added',id);
  await audit('shift_added','volunteer_shift',id,{shiftId:id});
  return {shiftId:id};
 }
 const {rows:[shift]}=await db.query(`/*volunteer:shift*/ SELECT shift_id,starts_at,ends_at,capacity FROM volunteer_shifts
  WHERE tenant_id=$1 AND opportunity_id=$2 AND shift_id=$3`,[tenantId,opportunityId,shiftId]);
 if(!shift)missing();
 if(action==='cancel')return cancel(ctx,shift,signupId,body);
 if(opportunity.status!=='open')conflict('The opportunity is closed.');
 return allocate(ctx,shift,body.partyId);
}

// The one way into volunteer data: serialized with CRM, membership and module changes, with current access re-read.
export function createVolunteerTransaction({tenantPool,moduleService,auditService}){
 return async function run(auth,action,fn){
  const role=auth?.membership?.role,mode=action==='read'?'read':'write';
  if(!auth?.tenantId||!auth.identityId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||
     !['owner','admin','staff','viewer'].includes(role)||(role==='viewer'&&mode==='write')||(action==='close'&&role==='staff'))denied();
  const {tenantId,identityId}=auth;
  return tenantPool.withTransaction(tenantId,async db=>{
   // Serialize reservations across opportunities and coordinate with changes
   // to CRM people, tenant memberships and module availability.
   await db.query('SELECT public.wimblo_crm_write_gate()');
   for(const namespace of ['membership','module']){
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('wimblo:' || $2::text || ':' || $1::text,0))",[tenantId,namespace]);
   }
   await auditService.assertActor(db,tenantId,identityId,auth);
   const {rows:[current]}=await db.query(`/*volunteer:actor*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role
    FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='volunteer'
    AND (state='enabled' OR ($3='read' AND state IN ('suspended','retiring'))) FOR SHARE`,[tenantId,identityId,mode]);
   if(current?.role!==role)denied();
   if(!(await moduleService.authorize({tenantId,code:'core',action:'write'},db))?.allowed||
      !(await moduleService.authorize({tenantId,code:'volunteer',action:mode},db))?.allowed)denied();
   return fn(db,tenantId,identityId);
  });
 };
}

export function createVolunteerRepository({tenantPool,moduleService,auditService,clock=()=>new Date()}){
 const run=createVolunteerTransaction({tenantPool,moduleService,auditService});

 async function mutate(input){
  const {auth,body,action,opportunityId=null,shiftId=null,signupId=null}=input;
  if(!['create','shift','signup','cancel','close'].includes(action))persistenceFail(C.INVALID,'Unknown volunteer action.');
  return run(auth,action,async(db,tenantId,actor)=>{
   const {requestId}=body;
   const hash=recordChecksum({action,opportunityId,shiftId,signupId,body});
   const {rows:[prior]}=await db.query(`/*volunteer:request*/ SELECT actor_identity_id,request_sha256,result
    FROM volunteer_requests WHERE tenant_id=$1 AND request_id=$2`,[tenantId,requestId]);
   if(prior){
    if(prior.actor_identity_id!==actor||prior.request_sha256!==hash)conflict('The request ID has already been used.');
    return {...prior.result,replayed:true};
   }
   const id=action==='create'?randomUUID():opportunityId;
   let opportunity;
   if(action!=='create'){
    const {rows}=await db.query(`/*volunteer:lock*/ SELECT status,version FROM volunteer_opportunities
     WHERE tenant_id=$1 AND opportunity_id=$2 FOR UPDATE`,[tenantId,id]);
    opportunity=rows[0];
    if(!opportunity)missing();
   }
   const at=new Date(clock()).toISOString();
   const audit=(name,targetType,targetId,details={})=>auditService.recordInTransaction(db,{
    tenantId,actorIdentityId:actor,auditSession:auth,transactionKey:requestId,action:'volunteer.'+name,targetType,targetId,
    details:{opportunityId:id,...details}
   });
   const fields=await execute({db,tenantId,actor,opportunityId:id,opportunity,at,audit},input);
   const result={requestId,opportunityId:id,...fields,replayed:false};
   await write(db,`/*volunteer:remember*/ INSERT INTO volunteer_requests
    (tenant_id,request_id,actor_identity_id,request_sha256,result,created_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6::timestamptz)`,
   [tenantId,requestId,actor,hash,JSON.stringify(result),at]);
   return result;
  });
 }

 return Object.freeze({
  list:({auth,query={}})=>run(auth,'read',(db,tenantId)=>opportunities(db,tenantId,query)),
  get:({auth,opportunityId})=>run(auth,'read',(db,tenantId)=>detail(db,tenantId,opportunityId)),
  shifts:({auth,opportunityId,query={}})=>run(auth,'read',(db,tenantId)=>shifts(db,tenantId,opportunityId,query)),
  signups:({auth,opportunityId,shiftId,query={}})=>run(auth,'read',
   (db,tenantId)=>signups(db,tenantId,opportunityId,shiftId,query,auth.membership.role!=='viewer')),
  activity:({auth,opportunityId,query={}})=>run(auth,'read',(db,tenantId)=>activity(db,tenantId,opportunityId,query)),
  mutate
 });
}
