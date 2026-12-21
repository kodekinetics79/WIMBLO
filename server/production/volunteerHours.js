import {PERSISTENCE_CODES as C,persistenceFail,recordChecksum} from '../persistence/contract.js';

const denied=()=>persistenceFail(C.ISOLATION,'Volunteer hours require authorized staff access.');
const missing=()=>persistenceFail(C.NOT_FOUND,'The volunteer opportunity or signup was not found.');
const conflict=message=>persistenceFail(C.CONFLICT,message);
const iso=value=>new Date(value).toISOString();
const actions={submit:'submitted',approve:'approved',reject:'rejected',reverse:'reversed'};
const status=action=>action==='submitted'?'pending':action;

async function insert(db,sql,args){
 if((await db.query(sql,args)).rowCount!==1)persistenceFail(C.UNAVAILABLE,'Volunteer hours could not be saved.');
}

async function history(db,tenantId,opportunityId){
 // Read every revision from one snapshot. Neither a later cancellation nor
 // a change to the volunteer's CRM record hides an earlier decision.
 const {rows}=await db.query(`/*volunteer-hours:list*/ SELECT shift_id,signup_id,version,action,starts_at,ends_at,
  minutes,actor_identity_id,reason,at FROM volunteer_hour_events
  WHERE tenant_id=$1 AND opportunity_id=$2 ORDER BY shift_id,signup_id,version`,[tenantId,opportunityId]);
 const bySignup=new Map();
 for(const row of rows){
  const key=row.shift_id+':'+row.signup_id;
  const record=bySignup.get(key)??{shiftId:row.shift_id,signupId:row.signup_id,history:[]};
  const period={version:row.version,startsAt:iso(row.starts_at),endsAt:iso(row.ends_at),minutes:row.minutes};
  Object.assign(record,period,{status:status(row.action)});
  if(row.action==='submitted')record.submittedByIdentityId=row.actor_identity_id;
  record.history.push({...period,action:row.action,actorIdentityId:row.actor_identity_id,reason:row.reason,at:iso(row.at)});
  bySignup.set(key,record);
 }
 const records=[...bySignup.values()];
 let approvedMinutes=0,pendingMinutes=0;
 for(const record of records){
  if(record.status==='approved')approvedMinutes+=record.minutes;
  if(record.status==='pending')pendingMinutes+=record.minutes;
 }
 return {approvedMinutes,pendingMinutes,records};
}

function servicePeriod({entry,latest,actor,action,body,at}){
 if(entry.version!==body.signupVersion||entry.status!=='confirmed')conflict('Choose a current confirmed signup.');
 if((latest?.version??0)!==body.expectedVersion)conflict('The volunteer hours changed. Reload before continuing.');
 if(action!=='submit'){
  const required=action==='reverse'?'approved':'submitted';
  if(latest?.action!==required)conflict('This decision is no longer available.');
  if(latest.submitted_by===actor)persistenceFail(C.ISOLATION,'Another administrator must review hours you submitted.');
  return {startsAt:iso(latest.starts_at),endsAt:iso(latest.ends_at),minutes:latest.minutes};
 }
 if(!entry.eligible)conflict('New hours require an active volunteer.');
 if(latest&&!['rejected','reversed'].includes(latest.action))conflict('There is already a pending or approved record for this signup.');
 const {startsAt,endsAt}=body,start=Date.parse(startsAt),end=Date.parse(endsAt);
 const minutes=(end-start)/60000;
 if(!Number.isInteger(minutes)||minutes<1||minutes>2147483647||start%60000||end%60000||
    start<new Date(entry.starts_at).getTime()||end>new Date(entry.ends_at).getTime()||end>Date.parse(at)){
  conflict('Use whole minutes within the shift and only record completed service.');
 }
 return {startsAt,endsAt,minutes};
}

export function createVolunteerHoursService({tenantPool,moduleService,auditService,clock=()=>new Date()}){
 async function access(auth,opportunityId,action,run){
  const role=auth?.membership?.role;
  if(!auth?.tenantId||!auth.identityId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||
    !['owner','admin','staff'].includes(role)||(role==='staff'&&!['list','submit'].includes(action)))denied();
  const {tenantId,identityId:actor}=auth;
  return tenantPool.withTransaction(tenantId,async db=>{
   // Match the scheduling transaction order so cancellation and approval
   // cannot race, including across role, person and module changes.
   await db.query('SELECT public.wimblo_crm_write_gate()');
   for(const namespace of ['membership','module']){
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('wimblo:' || $2::text || ':' || $1::text,0))",[tenantId,namespace]);
   }
   await auditService.assertActor(db,tenantId,actor,auth);
   const {rows:[current]}=await db.query(`/*volunteer-hours:actor*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role
    FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='volunteer' AND state='enabled' FOR SHARE`,[tenantId,actor]);
   if(current?.role!==role)denied();
   for(const code of ['core','volunteer']){
    if(!(await moduleService.authorize({tenantId,code,action:'write'},db))?.allowed)denied();
   }
   const {rows:[opportunity]}=await db.query(`/*volunteer-hours:opportunity*/ SELECT status FROM volunteer_opportunities
    WHERE tenant_id=$1 AND opportunity_id=$2 ${action==='list'?'FOR SHARE':'FOR UPDATE'}`,[tenantId,opportunityId]);
   if(!opportunity)missing();
   return run(db,tenantId,actor);
  });
 }

 function list({auth,opportunityId}){
  return access(auth,opportunityId,'list',(db,tenantId)=>history(db,tenantId,opportunityId));
 }

 async function mutate({auth,opportunityId,signupId,action,body}){
  if(!Object.hasOwn(actions,action))persistenceFail(C.INVALID,'Unknown volunteer hours action.');
  return access(auth,opportunityId,action,async(db,tenantId,actor)=>{
   const {requestId,shiftId}=body;
   const hash=recordChecksum({action:'volunteer.hours.'+action,opportunityId,signupId,body});
   const {rows:[prior]}=await db.query(`/*volunteer-hours:request*/ SELECT actor_identity_id,request_sha256,result
    FROM volunteer_requests WHERE tenant_id=$1 AND request_id=$2`,[tenantId,requestId]);
   if(prior){
    if(prior.actor_identity_id!==actor||prior.request_sha256!==hash)conflict('The volunteer request ID was already used.');
    return {requestId,signupId,version:prior.result.version,status:prior.result.status,replayed:true};
   }
   const scope=[tenantId,opportunityId,shiftId,signupId];
   const {rows:[entry]}=await db.query(`/*volunteer-hours:signup*/ SELECT v.status,v.version,s.starts_at,s.ends_at,
    (p.party_type='person' AND p.status='active' AND p.import_retired_at IS NULL AND NOT person.is_deceased) AS eligible
    FROM volunteer_signups v JOIN volunteer_shifts s USING(tenant_id,opportunity_id,shift_id)
    JOIN parties p ON p.tenant_id=v.tenant_id AND p.party_id=v.party_id
    JOIN people person ON person.tenant_id=v.tenant_id AND person.party_id=v.party_id
    WHERE v.tenant_id=$1 AND v.opportunity_id=$2 AND v.shift_id=$3 AND v.signup_id=$4 FOR UPDATE OF v FOR SHARE OF p,person`,scope);
   if(!entry)missing();
   // Resubmission can change the submitter. Match the actor of the latest
   // submission, even when the last event was a different person's approval.
   const {rows:[latest]}=await db.query(`/*volunteer-hours:latest*/ SELECT version,action,starts_at,ends_at,minutes,
    (SELECT actor_identity_id FROM volunteer_hour_events
     WHERE tenant_id=$1 AND opportunity_id=$2 AND shift_id=$3 AND signup_id=$4 AND action='submitted'
     ORDER BY version DESC LIMIT 1) AS submitted_by
    FROM volunteer_hour_events WHERE tenant_id=$1 AND opportunity_id=$2 AND shift_id=$3 AND signup_id=$4
    ORDER BY version DESC LIMIT 1`,scope);
   const at=iso(clock()),event=actions[action],version=body.expectedVersion+1;
   const {startsAt,endsAt,minutes}=servicePeriod({entry,latest,actor,action,body,at});
   await insert(db,`/*volunteer-hours:record*/ INSERT INTO volunteer_hour_events
    (tenant_id,opportunity_id,shift_id,signup_id,version,action,starts_at,ends_at,minutes,actor_identity_id,reason,request_id,at)
    VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz,$8::timestamptz,$9,$10,$11,$12,$13::timestamptz)`,
   [...scope,version,event,startsAt,endsAt,minutes,actor,body.reason??null,requestId,at]);
   await auditService.recordInTransaction(db,{tenantId,actorIdentityId:actor,auditSession:auth,transactionKey:requestId,
    action:'volunteer.hours_'+event,targetType:'volunteer_signup',targetId:signupId,details:{opportunityId,shiftId,version,minutes}});
   const result={requestId,signupId,version,status:status(event),replayed:false};
   await insert(db,`/*volunteer-hours:remember*/ INSERT INTO volunteer_requests
    (tenant_id,request_id,actor_identity_id,request_sha256,result,created_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6::timestamptz)`,
   [tenantId,requestId,actor,hash,JSON.stringify({opportunityId,...result}),at]);
   return result;
  });
 }

 return Object.freeze({list,mutate});
}
