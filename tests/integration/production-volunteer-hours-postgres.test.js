import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';
import {fullHours} from '../e2e/volunteer-reads.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
async function login(t,origin,{email,password,secret}){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
 assert.equal(verified.status(),200);
 let {csrfToken}=await verified.json();
 return async(url,data,expected=200,method=data?'POST':'GET',extraHeaders={})=>{
  const response=await client.fetch(url,{method,data,headers:{'X-CSRF-Token':csrfToken,...extraHeaders}});
  const status=response.status(),body=await response.json();
  if(expected?.status)return assert.deepEqual({status,body},expected);
  if(expected!==null)assert.equal(status,expected,method+' '+url+' '+JSON.stringify(body));
  if(status>=400&&status<500)assert.deepEqual(body,{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'});
  if(url==='/api/auth/tenant'&&status===200)csrfToken=body.csrfToken;
  return expected===null?{status,body}:body;
 };
}

const base='/api/volunteer/opportunities';
const key=()=>({requestId:randomUUID()});
const current={startsAt:'2025-07-01T23:15:00.000Z',endsAt:'2025-07-02T00:28:00.000Z'};
const corrected={...current,endsAt:'2025-07-02T00:26:00.000Z'};
const firstHour={startsAt:'2025-07-01T22:00:00.000Z',endsAt:'2025-07-01T22:45:00.000Z'};
const receipt=(signupId,body,version,status)=>({signupId,requestId:body.requestId,version,status,replayed:false});

test('Volunteer service records, independent review and retained history via authenticated HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool,grantMembership,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeVolunteer:true,includeStaff:true,includeHelper:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,helper,other]=await Promise.all([a.owner,a.staff,a.viewer,a.helper,b.owner].map(user=>login(t,origin,user)));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const create=async name=>(await staff(base,{...key(),name,description:'Sort donations',location:'Local hall'},201)).opportunityId;
 const opportunityId=await create('Evening service'),path=base+'/'+opportunityId,hours=path+'/hours';
 const second=base+'/'+await create('Future service');
 const historical={startsAt:'2025-07-01T22:00:00.000Z',endsAt:'2025-07-02T01:00:00.000Z'};
 const future={startsAt:'2099-07-01T22:00:00.000Z',endsAt:'2099-07-02T01:00:00.000Z'};
 const addShift=async(url,times)=>(await staff(url+'/shifts',{...key(),name:'Evening shift',capacity:4,...times},201)).shiftId;
 const shiftId=await addShift(path,historical),futureShift=await addShift(second,future);
 const enroll=async(name,url=path,id=shiftId)=>{
  const {party:{partyId}}=await owner('/api/crm/people',{displayName:name+' Local',firstName:name,lastName:'Local',status:'active'},201);
  const roster=url+'/shifts/'+id+'/signups';
  const {signupId,status}=await staff(roster,{...key(),partyId},201);
  return {partyId,signupId,status,record:url+'/hours/'+signupId,cancel:roster+'/'+signupId+'/cancel'};
 };
 const cancel=(entry,expected=200)=>staff(entry.cancel,{...key(),expectedVersion:1,reason:'Synthetic schedule change'},expected);
 const cancelled=await enroll('Former');
 await cancel(cancelled);
 const ada=await enroll('Ada'),bea=await enroll('Bea'),cal=await enroll('Cal'),dia=await enroll('Dia'),waiting=await enroll('Waiting');
 const later=await enroll('Later',second,futureShift);
 assert.equal(waiting.status,'waitlisted');
 const deactivate=entry=>owner('/api/crm/parties/'+entry.partyId,{status:'inactive',expectedVersion:1},200,'PATCH');
 await deactivate(dia);
 const change=(expectedVersion,extra={})=>({...key(),shiftId,signupVersion:1,expectedVersion,...extra});
 const submit=(expectedVersion=0,interval=current)=>change(expectedVersion,interval);
 const reason='Correct the service interval';
 const review=version=>change(version,{reason});
 const totals=async(approvedMinutes,pendingMinutes)=>{
  const result=await fullHours(staff,hours);
  assert.deepEqual([result.approvedMinutes,result.pendingMinutes],[approvedMinutes,pendingMinutes]);
  assert.equal(result.records.filter(r=>r.status==='approved').reduce((sum,r)=>sum+r.minutes,0),approvedMinutes);
  assert.equal(result.records.filter(r=>r.status==='pending').reduce((sum,r)=>sum+r.minutes,0),pendingMinutes);
  return result.records;
 };
 const logs=async()=>({
  events:await rows('SELECT * FROM volunteer_hour_events WHERE tenant_id=$1 ORDER BY signup_id,version'),
  requests:await rows('SELECT * FROM volunteer_requests WHERE tenant_id=$1 ORDER BY request_id'),
  audit:await rows("SELECT transaction_key,actor_identity_id,action,target_type,target_id,details FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action LIKE 'volunteer.hours_%' ORDER BY audit_id")
 });
 const effects=()=>rows(`SELECT
  (SELECT count(*) FROM wimblo_platform.durable_jobs WHERE tenant_id=$1) AS jobs,
  (SELECT count(*) FROM crm_notices WHERE tenant_id=$1) AS notices,
  (SELECT count(*) FROM crm_tasks WHERE tenant_id=$1) AS tasks,
  (SELECT count(*) FROM fundraising_gifts WHERE tenant_id=$1) AS gifts`);
 const baseline=await effects();
 const first=submit(),record=ada.record+'/submit';
 const empty={approvedMinutes:0,pendingMinutes:0,records:[]};

 await t.test('rosters never imply service, and hour records are private to staff in this tenant',async()=>{
  assert.deepEqual(await fullHours(staff,hours),empty);
  assert.deepEqual(await fullHours(owner,second+'/hours'),empty);
  const prior=await logs();
  for(const denied of [viewer,helper]){
   await denied(hours,undefined,403);
   await denied(record,first,403);
  }
  await other(hours,undefined,404);
  await other(record,first,404);
  await owner(second+'/hours/'+ada.signupId+'/submit',first,404);
  await owner(record,{...first,shiftId:futureShift},404);
  await staff(record,first,403,'POST',{'X-CSRF-Token':'invalid'});
  for(const entry of [cancelled,waiting,dia])await owner(entry.record+'/submit',submit(),409);
  await owner(record,{...submit(),signupVersion:2},409);
  await owner(record,submit(1),409);
  assert.deepEqual(await logs(),prior);
 });

 await t.test('timestamps must be minute-aligned, complete and within the shift, including across UTC midnight',async()=>{
  for(const fields of [{minutes:73},{startsAt:'2025-07-01T23:15:01Z'},{endsAt:'2025-07-02T00:28:00.001Z'},
   {endsAt:current.startsAt},{startsAt:current.endsAt,endsAt:current.startsAt}]){
   await staff(record,{...submit(),...fields},400);
  }
  await staff(record,{...submit(),startsAt:'2025-07-01T21:59:00.000Z'},409);
  await staff(record,{...submit(),endsAt:'2025-07-02T01:01:00.000Z'},409);
  await staff(later.record+'/submit',{...submit(0,future),shiftId:futureShift},409);
  assert.deepEqual(await fullHours(owner,hours),empty);
 });

 const {membershipId}=await grantMembership({tenantId,identityId:b.owner.identityId,role:'admin'});
 await other('/api/auth/tenant',{membershipId});
 const admin=other;
 await owner(path+'/close',{...key(),expectedVersion:1});
 const original=await staff(record,first);
 assert.deepEqual(original,receipt(ada.signupId,first,1,'pending'));
 await t.test('historical work can be submitted after closure, but only one pending claim can exist',async()=>{
  const [item]=await totals(0,73);
  assert.deepEqual({...item,history:[]},{signupId:ada.signupId,shiftId,...current,version:1,status:'pending',minutes:73,
   submittedByIdentityId:a.staff.identityId,history:[]});
  assert.equal(item.history.length,1);
  assert.deepEqual(await staff(record,first),{...original,replayed:true});
  await staff(record,{...first,...corrected},409);
  await owner(record,first,409);
  await staff(bea.record+'/submit',first,409);
  await staff(record,submit(1),409);
  await staff(ada.record+'/approve',change(1),403);
  await owner(ada.record+'/reject',change(1),400);
  await owner(ada.record+'/reverse',review(1),409);
  await owner(ada.record+'/approve',change(2),409);
  await cancel(ada,409);
  assert.deepEqual(await fullHours(owner,second+'/hours'),empty);
  const redacted=await viewer(path);
  for(const secret of ['approvedMinutes','pendingMinutes','submittedByIdentityId',first.requestId])assert.equal(JSON.stringify(redacted).includes(secret),false);
  const hidden=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT * FROM volunteer_hour_events'));
  assert.deepEqual(hidden.rows,[]);
 });

 const raw=(entry,actor,version,action,interval,minutes)=>tenantPool.withTransaction(tenantId,async db=>{
  await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
  await db.query(`INSERT INTO volunteer_hour_events
   (tenant_id,opportunity_id,shift_id,signup_id,version,action,starts_at,ends_at,minutes,actor_identity_id,request_id,at)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now())`,
   [tenantId,opportunityId,shiftId,entry.signupId,version,action,interval.startsAt,interval.endsAt,minutes,actor,randomUUID()]);
  await db.query('SET CONSTRAINTS ALL IMMEDIATE');
 });
 const rawCancel=entry=>tenantPool.withTransaction(tenantId,async db=>{
  await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[a.staff.identityId]);
  await db.query(`UPDATE volunteer_signups SET status='cancelled',version=version+1,cancelled_at=now(),cancellation_reason='Synthetic cancellation'
   WHERE tenant_id=$1 AND signup_id=$2`,[tenantId,entry.signupId]);
  await db.query('SET CONSTRAINTS ALL IMMEDIATE');
 });
 const refused=(fn,code)=>assert.rejects(fn,e=>e.detail?.pgCode===code);
 await t.test('tenant SQL guards immutable records, exact duration, unchanged reviews and pending cancellation',async()=>{
  const before=await logs();
  await refused(()=>rows('DELETE FROM volunteer_hour_events WHERE tenant_id=$1'),'42501');
  await refused(()=>rows('UPDATE volunteer_hour_events SET minutes=1 WHERE tenant_id=$1'),'42501');
  await refused(()=>raw(cal,a.staff.identityId,1,'submitted',current,74),'23514');
  await refused(()=>raw(ada,a.owner.identityId,2,'approved',corrected,71),'23514');
  await refused(()=>rawCancel(ada),'23514');
  assert.deepEqual(await logs(),before);
 });

 const rejection=review(1);
 await t.test('failure to write the audit rolls back the decision, totals and receipt',async()=>{
  const before=await logs(),pending=await totals(0,73);
  const local=localDatabaseUrl();local.pathname='/'+database;
  const db=createPostgresPool({connectionString:local.toString(),max:1,acquireAttempts:1});
  try{
   await db.withAdminSession(async session=>{
    await session.query(`CREATE FUNCTION fail_hours_audit() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN IF NEW.action='volunteer.hours_rejected' THEN RAISE EXCEPTION 'Synthetic audit outage'; END IF; RETURN NEW; END $$`);
    await session.query('CREATE TRIGGER fail_hours_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION fail_hours_audit()');
   });
   const failure=await owner(ada.record+'/reject',rejection,null);
   assert.ok([500,503].includes(failure.status),JSON.stringify(failure));
   assert.deepEqual(await totals(0,73),pending);
   assert.deepEqual(await logs(),before);
  }finally{
   try{await db.withAdminSession(async session=>{
    await session.query('DROP TRIGGER IF EXISTS fail_hours_audit ON wimblo_platform.sensitive_audit');
    await session.query('DROP FUNCTION IF EXISTS fail_hours_audit()');
   });}finally{await db.end();}
  }
 });

 await t.test('rejection allows correction and concurrent approvals count the new duration once',async()=>{
  const rejected=await owner(ada.record+'/reject',rejection);
  assert.deepEqual(rejected,receipt(ada.signupId,rejection,2,'rejected'));
  const [item]=await totals(0,0);
  assert.equal(item.history[1].reason,reason);
  await staff(record,submit(1,corrected),409);
  const amendment=submit(2,corrected);
  assert.deepEqual(await staff(record,amendment),receipt(ada.signupId,amendment,3,'pending'));
  await totals(0,71);
  const attempts=await Promise.all([owner,admin].map(actor=>actor(ada.record+'/approve',change(3),null)));
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409]);
  const winner=attempts.find(r=>r.status===200).body;
  assert.deepEqual(winner,receipt(ada.signupId,winner,4,'approved'));
  await staff(record,submit(4),409);
  await cancel(ada,409);
  await refused(()=>rawCancel(ada),'23514');
  assert.deepEqual(await owner(ada.record+'/reject',rejection),{...rejected,replayed:true});
  assert.deepEqual(await staff(record,first),{...original,replayed:true});
  const [approved]=await totals(71,0);
  assert.equal(approved.status,'approved');
  assert.equal(approved.history[3].actorIdentityId,attempts[0].status===200?a.owner.identityId:b.owner.identityId);
 });

 await t.test('no self review, even for an owner, and inactivation preserves earlier work for independent review',async()=>{
  const entry=submit(0,firstHour);
  assert.deepEqual(await owner(bea.record+'/submit',entry),receipt(bea.signupId,entry,1,'pending'));
  await totals(71,45);
  await owner(bea.record+'/approve',change(1),403);
  await owner(bea.record+'/reject',review(1),403);
  await refused(()=>raw(bea,a.owner.identityId,2,'approved',firstHour,45),'42501');
  await deactivate(bea);
  const decision=change(1);
  assert.deepEqual(await admin(bea.record+'/approve',decision),receipt(bea.signupId,decision,2,'approved'));
  await owner(bea.record+'/reverse',review(2),403);
  await totals(116,0);
 });

 await t.test('reversal releases totals, preserves history and permits resubmission by a new actor',async()=>{
  await owner(ada.record+'/reverse',change(4),400);
  const undo=review(4);
  assert.deepEqual(await owner(ada.record+'/reverse',undo),receipt(ada.signupId,undo,5,'reversed'));
  const adaRecord=records=>records.find(item=>item.signupId===ada.signupId);
  const history=adaRecord(await totals(45,0)).history;
  assert.deepEqual(history.map(h=>[h.version,h.action,h.minutes,h.reason]),[
   [1,'submitted',73,null],[2,'rejected',73,reason],[3,'submitted',71,null],[4,'approved',71,null],[5,'reversed',71,reason]
  ]);
  for(const [i,item] of history.entries()){
   const interval=i<2?current:corrected;
   assert.deepEqual([item.startsAt,item.endsAt],[interval.startsAt,interval.endsAt]);
   assert.equal(item.at,new Date(item.at).toISOString());
  }
  const replacement=submit(5,{startsAt:historical.startsAt,endsAt:'2025-07-01T22:01:00.000Z'});
  assert.deepEqual(await owner(record,replacement),receipt(ada.signupId,replacement,6,'pending'));
  assert.equal(adaRecord(await totals(45,1)).submittedByIdentityId,a.owner.identityId);
  await owner(ada.record+'/approve',change(6),403);
  await admin(ada.record+'/approve',change(6));
  await totals(46,0);
  await admin(ada.record+'/reverse',review(7));
  const retained=adaRecord(await totals(45,0));
  assert.equal(retained.history.length,8);
  await cancel(ada);
  await staff(record,{...submit(8),signupVersion:2},409);
  assert.deepEqual(await staff(record,first),{...original,replayed:true});
  assert.deepEqual(adaRecord(await totals(45,0)),retained);
 });

 await t.test('simultaneous retries create one pending record and leave approved minutes separate',async()=>{
  const input=submit(0,historical);
  const results=await Promise.all([1,2].map(()=>staff(cal.record+'/submit',input)));
  assert.deepEqual(results.map(r=>r.replayed).sort(),[false,true]);
  for(const result of results)assert.deepEqual({...result,replayed:false},receipt(cal.signupId,input,1,'pending'));
  const records=await totals(45,180);
  assert.equal(records.length,3);
  assert.deepEqual(await fullHours(admin,second+'/hours'),empty);
 });

 await t.test('one receipt and one private audit entry per revision, without messages or other side effects',async()=>{
  const {events,requests,audit}=await logs();
  assert.equal(events.length,11);
  assert.equal(audit.length,events.length);
  for(const event of events){
   const {actor_identity_id:actor,signup_id:id,request_id:requestId,action,version,minutes}=event;
   const request=requests.find(r=>r.request_id===requestId);
   assert.equal(request.actor_identity_id,actor);
   const status=action==='submitted'?'pending':action;
   assert.deepEqual(request.result,{opportunityId,...receipt(id,{requestId},version,status)});
   assert.deepEqual(audit.find(item=>item.transaction_key===requestId),{
    transaction_key:requestId,actor_identity_id:actor,action:'volunteer.hours_'+action,target_type:'volunteer_signup',
    target_id:id,details:{opportunityId,shiftId,version,minutes}
   });
  }
  assert.deepEqual(await effects(),baseline);
 });

 await t.test('module suspension blocks reads, decisions and even a previously successful retry',async()=>{
  const modules=createModuleService({tenantPool});
  const module=(await modules.list(tenantId)).find(m=>m.code==='volunteer');
  const before=await logs();
  await modules.suspend({tenantId,code:'volunteer',expectedVersion:module.version,reason:'Synthetic suspension'});
  await staff(hours,undefined,403);
  await staff(record,first,403);
  await owner(cal.record+'/approve',change(1),403);
  assert.deepEqual(await logs(),before);
 });
});
