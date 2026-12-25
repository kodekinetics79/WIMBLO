import {PERSISTENCE_CODES as C,persistenceFail,recordChecksum} from '../persistence/contract.js';
import {cursorScope,decodeCursor,pageOf,readPage} from './volunteerPages.js';

const denied=()=>persistenceFail(C.ISOLATION,'Volunteer reminder access is unavailable.');
const missing=()=>persistenceFail(C.NOT_FOUND,'The opportunity or shift was not found.');
const stale=()=>persistenceFail(C.CONFLICT,'This shift or its reminder changed. Reload before continuing.');
const latest=`LEFT JOIN LATERAL (
 SELECT version,enabled,lead_minutes FROM volunteer_reminder_rules
 WHERE tenant_id=s.tenant_id AND opportunity_id=s.opportunity_id AND shift_id=s.shift_id
 ORDER BY version DESC LIMIT 1
) r ON true`;

export function createVolunteerReminderService({tenantPool,moduleService,auditService,clock=()=>new Date()}){
 async function access(auth,opportunityId,write,work){
  const role=auth?.membership?.role;
  if(!auth?.tenantId||!auth.identityId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||
     !['owner','admin','staff'].includes(role))denied();
  const {tenantId,identityId:actor}=auth;
  return tenantPool.withTransaction(tenantId,async db=>{
   await db.query('SELECT public.wimblo_crm_write_gate()');
   for(const namespace of ['membership','module']){
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('wimblo:' || $2::text || ':' || $1::text,0))",[tenantId,namespace]);
   }
   await auditService.assertActor(db,tenantId,actor,auth);
   const {rows:[current]}=await db.query(`/*volunteer-reminder:actor*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role
    FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='volunteer' AND state='enabled' FOR SHARE`,[tenantId,actor]);
   if(current?.role!==role)denied();
   for(const code of ['core','volunteer']){
    if(!(await moduleService.authorize({tenantId,code,action:'write'},db))?.allowed)denied();
   }
   const {rows:[opportunity]}=await db.query(`/*volunteer-reminder:opportunity*/ SELECT status FROM volunteer_opportunities
    WHERE tenant_id=$1 AND opportunity_id=$2 ${write?'FOR UPDATE':'FOR SHARE'}`,[tenantId,opportunityId]);
   if(!opportunity)missing();
   return work({db,tenantId,actor,opportunity});
  });
 }

 function list({auth,opportunityId,query={}}){
  return access(auth,opportunityId,false,async({db,tenantId})=>{
   const {limit,cursor,filters}=readPage(query,['shiftId']);
   const scope=cursorScope('reminders',tenantId,opportunityId,null,filters);
   const [at,id]=decodeCursor(cursor,scope,['time','id'])??[null,null];
   const {rows}=await db.query(`/*volunteer-reminder:rules*/ SELECT s.shift_id,s.name,s.starts_at,r.version,r.enabled,r.lead_minutes,
     to_char(s.starts_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS page_at
    FROM volunteer_shifts s ${latest} WHERE s.tenant_id=$1 AND s.opportunity_id=$2 AND ($3::uuid IS NULL OR s.shift_id=$3)
     AND ($4::timestamptz IS NULL OR (s.starts_at>=$4 AND (s.starts_at>$4 OR s.shift_id>$5::uuid)))
    ORDER BY s.starts_at,s.shift_id LIMIT $6`,[tenantId,opportunityId,filters.shiftId??null,at,id,limit+1]);
   return pageOf(rows,limit,scope,r=>[r.page_at,r.shift_id],r=>({shiftId:r.shift_id,name:r.name,
    startsAt:new Date(r.starts_at).toISOString(),version:r.version??0,enabled:r.enabled??false,leadMinutes:r.lead_minutes??null}));
  });
 }

 function configure({auth,opportunityId,shiftId,body}){
  return access(auth,opportunityId,true,async({db,tenantId,actor,opportunity})=>{
   const {requestId,expectedVersion,enabled,leadMinutes}=body;
   const {rows:[shift]}=await db.query(`/*volunteer-reminder:rule*/ SELECT s.starts_at,r.version,r.enabled,r.lead_minutes
    FROM volunteer_shifts s ${latest} WHERE s.tenant_id=$1 AND s.opportunity_id=$2 AND s.shift_id=$3`,
   [tenantId,opportunityId,shiftId]);
   if(!shift)missing();
   const at=new Date(clock()).toISOString();
   if(opportunity.status!=='open'||new Date(shift.starts_at)<=new Date(at))stale();
   const hash=recordChecksum({action:'volunteer-reminder-rule',opportunityId,shiftId,body});
   const {rows:[prior]}=await db.query(`/*volunteer-reminder:request*/ SELECT actor_identity_id,request_sha256,result
    FROM volunteer_requests WHERE tenant_id=$1 AND request_id=$2`,[tenantId,requestId]);
   if(prior){
    if(prior.actor_identity_id!==actor||prior.request_sha256!==hash)stale();
    return {requestId,shiftId,version:prior.result.version,enabled,leadMinutes,replayed:true};
   }
   if((shift.version??0)!==expectedVersion||((shift.enabled??false)===enabled&&(!enabled||shift.lead_minutes===leadMinutes)))stale();
   const version=expectedVersion+1;
   const saved=await db.query(`/*volunteer-reminder:configure*/ INSERT INTO volunteer_reminder_rules
    (tenant_id,opportunity_id,shift_id,version,enabled,lead_minutes,actor_identity_id,request_id,at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz)`,
   [tenantId,opportunityId,shiftId,version,enabled,leadMinutes,actor,requestId,at]);
   if(saved.rowCount!==1)stale();
   await auditService.recordInTransaction(db,{tenantId,actorIdentityId:actor,auditSession:auth,transactionKey:requestId,
    action:'volunteer.reminder_configured',targetType:'volunteer_shift',targetId:shiftId,details:{opportunityId,version,enabled,leadMinutes}});
   const result={requestId,shiftId,version,enabled,leadMinutes,replayed:false};
   const receipt=await db.query(`/*volunteer-reminder:remember*/ INSERT INTO volunteer_requests
    (tenant_id,request_id,actor_identity_id,request_sha256,result,created_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6::timestamptz)`,
   [tenantId,requestId,actor,hash,JSON.stringify({opportunityId,...result}),at]);
   if(receipt.rowCount!==1)stale();
   return result;
  });
 }

 return Object.freeze({list,configure});
}
