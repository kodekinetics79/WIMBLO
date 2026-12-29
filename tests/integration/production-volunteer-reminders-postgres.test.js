import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';
import {fullRules} from '../e2e/volunteer-reads.mjs';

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

const base='/api/volunteer/opportunities',self='/api/volunteer-self/opportunities';
const key=()=>({requestId:randomUUID()});
const rule=(expectedVersion,leadMinutes,enabled=true)=>({...key(),expectedVersion,enabled,leadMinutes});
const choice=(expectedVersion=0,enabled=true,assignmentVersion=1)=>({...key(),expectedVersion,enabled,assignmentVersion});
const pair=(results,expected)=>{
 assert.deepEqual(results.find(r=>!r.replayed),{...expected,replayed:false});
 assert.deepEqual(results.find(r=>r.replayed),{...expected,replayed:true});
};

test('Volunteer in-app reminders over authenticated HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool,grantMembership,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeVolunteer:true,includeStaff:true,includeHelper:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a,{identityId}=a.helper;
 const [owner,staff,viewer,helper,foreign]=await Promise.all([a.owner,a.staff,a.viewer,a.helper,b.helper].map(user=>login(t,origin,user)));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const snapshot=async()=>({
  rules:await rows('SELECT * FROM volunteer_reminder_rules WHERE tenant_id=$1 ORDER BY shift_id,version'),
  preferences:await rows('SELECT * FROM volunteer_reminder_preferences WHERE tenant_id=$1 ORDER BY identity_id,assignment_version,version'),
  requests:await rows('SELECT * FROM volunteer_requests WHERE tenant_id=$1 ORDER BY request_id'),
  audit:await rows("SELECT transaction_key,actor_identity_id,action,target_type,target_id,details FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action LIKE 'volunteer.reminder_%' ORDER BY audit_id")
 });
 const effects=()=>rows(`SELECT
  (SELECT count(*) FROM wimblo_platform.durable_jobs WHERE tenant_id=$1) AS jobs,
  (SELECT count(*) FROM crm_notices WHERE tenant_id=$1) AS notices,
  (SELECT count(*) FROM crm_tasks WHERE tenant_id=$1) AS tasks,
  (SELECT count(*) FROM volunteer_hour_events WHERE tenant_id=$1) AS hours`);
 const create=async name=>(await staff(base,{...key(),name,location:'Local hall',description:'Private staff instructions'},201)).opportunityId;
 const opportunityId=await create('Packing day'),other=await create('Other service');
 const path=base+'/'+opportunityId,selfPath=self+'/'+opportunityId,manage=path+'/access',rules=path+'/reminders',pref=selfPath+'/reminders';
 const shifts=path+'/shifts/',configure=id=>shifts+id+'/reminders',view=v=>selfPath+'?assignmentVersion='+v;
 const start=Math.floor(Date.now()/60000)*60000;
 const instant=minutes=>new Date(start+minutes*60000).toISOString();
 const shift=async(name,minutes,route=path)=>{
  const fields={name,startsAt:instant(minutes),endsAt:instant(minutes+60),capacity:1};
  const {shiftId}=await staff(route+'/shifts',{...key(),...fields},201);
  return {shiftId,...fields};
 };
 const past=await shift('Past',-120),early=await shift('Setup',2880),late=await shift('Packing',5760),later=await shift('Collection',11520);
 const wrong=await shift('Separate',2880,base+'/'+other);
 const schedule=[past,early,late,later],first=configure(early.shiftId),second=configure(late.shiftId);
 const person=async name=>(await owner('/api/crm/people',{firstName:name,lastName:'Local',displayName:name+' Local',status:'active'},201)).party.partyId;
 const ada=await person('Ada'),bea=await person('Bea');
 const email='private-volunteer@example.invalid';
 await owner('/api/crm/parties/'+ada+'/contacts',{type:'email',value:email},201);
 const enroll=({shiftId},partyId)=>staff(shifts+shiftId+'/signups',{...key(),partyId},201);
 const cancel=({shiftId},{signupId})=>staff(shifts+shiftId+'/signups/'+signupId+'/cancel',
  {...key(),expectedVersion:1,reason:'Private change of plans'});
 await enroll(past,ada);
 const firstSeat=await enroll(early,ada),blocker=await enroll(late,bea),waiting=await enroll(late,ada);
 await enroll(later,ada);
 assert.equal(waiting.status,'waitlisted');
 const grant=(expectedVersion,assigned,partyId=ada,id=identityId)=>owner(manage,
  {...key(),expectedVersion,assigned,partyId,identityId:id,reason:'Private access reason'});
 const initial=rule(0,4320),optIn=choice();
 const baseline=await effects();
 const expectedRules=changes=>({rules:schedule.map(({shiftId})=>({shiftId,version:0,enabled:false,leadMinutes:null,...changes[shiftId]}))});
 const verify=async(actor,assignmentVersion,version,enabled,due,lead)=>{
  const list=await actor(self);
  assert.deepEqual(list,{opportunities:[{opportunityId,assignmentVersion,name:'Packing day',location:'Local hall',
   reminderCount:due.length,nextReminderAt:due[0]?.startsAt??null}]});
  const detail=await actor(view(assignmentVersion));
  assert.deepEqual(detail.preference,{version,enabled});
  assert.deepEqual(detail.shifts.map(s=>[s.shiftId,s.reminderDue,s.leadMinutes]),
   [early,late,later].map((s,i)=>[s.shiftId,due.includes(s),lead[i]]));
  for(const secret of [ada,bea,email,identityId,b.helper.identityId,'Private staff instructions','Private access reason']){
   assert.equal(JSON.stringify(detail).includes(secret),false);
  }
  return detail;
 };

 await t.test('private preferences require an assignment, and scheduling roles cannot consent for someone else',async()=>{
  const before=await snapshot();
  assert.deepEqual(await fullRules(staff,rules),expectedRules({}));
  assert.deepEqual(await fullRules(owner,rules),expectedRules({}));
  await helper(pref,optIn,404);
  await foreign(pref,optIn,404);
  for(const actor of [viewer,helper]){
   await actor(rules,undefined,403);
   await actor(first,initial,403);
  }
  for(const actor of [owner,staff,viewer])await actor(pref,optIn,403);
  await owner(configure(past.shiftId),initial,409);
  await staff(configure(wrong.shiftId),initial,404);
  await owner(base+'/'+other+'/shifts/'+early.shiftId+'/reminders',initial,404);
  await staff(first,initial,403,'POST',{'X-CSRF-Token':'invalid'});
  for(const lead of [0,-1,1.5,10081,'60',null])await staff(first,rule(0,lead),400);
  await staff(first,{...initial,partyId:ada},400);
  await staff(first,rule(0,60,false),409);
  assert.deepEqual(await snapshot(),before);
 });
 await grant(0,true);
 await t.test('concurrent configuration writes one revision, covers both legal limits and defaults to no reminders',async()=>{
  pair(await Promise.all([staff(first,initial),staff(first,initial)]),
   {requestId:initial.requestId,shiftId:early.shiftId,version:1,enabled:true,leadMinutes:4320});
  await owner(first,initial,409);
  await staff(first,{...initial,leadMinutes:1440},409);
  await staff(second,initial,409);
  await staff(first,rule(1,4320),409);
  await owner(first,rule(0,120),409);
  await staff(second,rule(0,1));
  await owner(configure(later.shiftId),rule(0,10080));
  assert.deepEqual(await fullRules(staff,rules),expectedRules({
   [early.shiftId]:{version:1,enabled:true,leadMinutes:4320},
   [late.shiftId]:{version:1,enabled:true,leadMinutes:1},
   [later.shiftId]:{version:1,enabled:true,leadMinutes:10080}
  }));
  await verify(helper,1,0,false,[],[4320,1,10080]);
  await helper(pref,optIn,403,'POST',{'X-CSRF-Token':'invalid'});
  for(const extra of [{partyId:bea},{identityId:b.helper.identityId},{leadMinutes:120}])await helper(pref,{...optIn,...extra},400);
  await helper(pref,choice(0,false),409);
  await helper(pref,choice(1),409);
  await helper(pref,choice(0,true,2),409);
  await foreign(pref,optIn,404);
  await helper(self+'/'+other+'/reminders',optIn,404);
 });

 await t.test('audit failure rolls back rule changes and consent without leaving a receipt or visible reminder',async()=>{
  const before=await snapshot();
  const local=localDatabaseUrl();local.pathname='/'+database;
  const db=createPostgresPool({connectionString:local.toString(),max:1,acquireAttempts:1});
  const sql=query=>db.withAdminSession(s=>s.query(query));
  try{
   await sql(`CREATE FUNCTION fail_reminder_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action IN ('volunteer.reminder_configured','volunteer.reminder_preference')
     THEN RAISE EXCEPTION 'Synthetic audit outage'; END IF; RETURN NEW; END $$`);
   await sql('CREATE TRIGGER fail_reminder_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION fail_reminder_audit()');
   for(const [actor,url,data] of [[staff,first,rule(1,120)],[helper,pref,optIn]]){
    const response=await actor(url,data,null);
    assert.ok([500,503].includes(response.status),JSON.stringify(response));
    assert.deepEqual(await snapshot(),before);
    await verify(helper,1,0,false,[],[4320,1,10080]);
   }
  }finally{
   try{
    await sql('DROP TRIGGER IF EXISTS fail_reminder_audit ON wimblo_platform.sensitive_audit');
    await sql('DROP FUNCTION IF EXISTS fail_reminder_audit()');
   }finally{await db.end();}
  }
 });

 const {membershipId}=await grantMembership({tenantId,identityId:b.helper.identityId,role:'helper'});
 await foreign('/api/auth/tenant',{membershipId});
 const colleague=foreign;
 await grant(0,true,bea,b.helper.identityId);
 const enabled={requestId:optIn.requestId,version:1,enabled:true};
 await t.test('concurrent opt-in is private, actor-bound and independent of a second confirmed person',async()=>{
  const staffView=await fullRules(staff,rules);
  pair(await Promise.all([helper(pref,optIn),helper(pref,optIn)]),enabled);
  const auditView=await owner('/api/operator/audit?limit=100');
  assert.ok(auditView.entries.some(row=>row.action==='volunteer.reminder_configured'&&row.transactionKey===initial.requestId));
  assert.equal(JSON.stringify(auditView).includes('volunteer.reminder_preference'),false);
  assert.equal(JSON.stringify(auditView).includes(optIn.requestId),false);
  const activity=await owner('/api/crm/audit?limit=100');
  assert.ok(activity.events.some(row=>row.action==='volunteer.reminder_configured'));
  assert.equal(activity.events.some(row=>row.action==='volunteer.reminder_preference'),false);
  await helper(pref,{...optIn,enabled:false},409);
  await helper(pref,choice(1,true),409);
  await helper(pref,choice(0,false),409);
  await colleague(pref,optIn,409);
  await verify(helper,1,1,true,[early],[4320,1,10080]);
  await verify(colleague,1,0,false,[],[4320,1,10080]);
  assert.deepEqual(await fullRules(staff,rules),staffView);
  const live=await snapshot();
  await verify(helper,1,1,true,[early],[4320,1,10080]);
  assert.deepEqual(await snapshot(),live);
  assert.deepEqual(await effects(),baseline);
 });

 const visible=actor=>tenantPool.withTransaction(tenantId,async db=>{
  await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
  return (await db.query('SELECT identity_id FROM volunteer_reminder_preferences WHERE tenant_id=$1',[tenantId])).rows;
 });
 await t.test('PostgreSQL limits personal reads to the acting helper and preserves immutable revisions',async()=>{
  assert.deepEqual(await visible(identityId),[{identity_id:identityId}]);
  for(const user of [a.owner,a.staff,b.helper])assert.deepEqual(await visible(user.identityId),[]);
  for(const table of ['volunteer_reminder_rules','volunteer_reminder_preferences']){
   const hidden=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT tenant_id FROM '+table));
   assert.deepEqual(hidden.rows,[]);
   for(const command of ['DELETE FROM '+table,'UPDATE '+table+' SET enabled=false']){
    await assert.rejects(()=>rows(command+' WHERE tenant_id=$1'),e=>e.detail?.pgCode==='42501');
   }
  }
 });

 const windows=[4320,10080,10080];
 await t.test('only opted-in confirmed signups in the configured interval count, and promotion changes both views',async()=>{
  await owner(second,rule(1,10080));
  const detail=await verify(helper,1,1,true,[early],windows);
  assert.equal(detail.shifts[1].signup.status,'waitlisted');
  await verify(colleague,1,0,false,[],windows);
  await colleague(pref,choice());
  await verify(colleague,1,1,true,[late],windows);
  const result=await cancel(late,blocker);
  assert.equal(result.promotedSignupId,waiting.signupId);
  await verify(colleague,1,1,true,[],windows);
  const after=await verify(helper,1,1,true,[early,late],windows);
  assert.equal(after.shifts[1].signup.status,'confirmed');
  assert.equal(after.shifts[2].signup.status,'confirmed');
  assert.equal(after.shifts[2].reminderDue,false);
  await cancel(early,firstSeat);
  await verify(helper,1,1,true,[late],windows);
 });

 await t.test('withdrawal, lead-time changes and disabling are effective immediately, without mutating another preference',async()=>{
  const disable=choice(1,false);
  assert.deepEqual(await helper(pref,disable),{requestId:disable.requestId,version:2,enabled:false,replayed:false});
  assert.deepEqual(await helper(pref,optIn),{...enabled,replayed:true});
  await verify(helper,1,2,false,[],windows);
  await verify(colleague,1,1,true,[],windows);
  await helper(pref,choice(2));
  await verify(helper,1,3,true,[late],windows);
  const race=await Promise.all([staff(second,rule(2,120),null),owner(second,rule(2,60),null)]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  const winner=race.find(r=>r.status===200).body;
  assert.equal(winner.version,3);
  await verify(helper,1,3,true,[],[4320,winner.leadMinutes,10080]);
  await owner(second,rule(3,10080));
  await verify(helper,1,3,true,[late],windows);
  await staff(second,rule(4,10080,false));
  await verify(helper,1,3,true,[],[4320,null,10080]);
  await owner(second,rule(5,10080));
  await verify(helper,1,3,true,[late],windows);
 });

 const again=choice(0,true,3);
 await t.test('revoking and restoring the same assignment requires fresh consent and invalidates prior requests',async()=>{
  await grant(1,false);
  assert.deepEqual(await helper(self),{opportunities:[]});
  await helper(view(1),undefined,404);
  await helper(pref,optIn,404);
  await grant(2,true);
  await helper(pref,optIn,409);
  await helper(pref,{...optIn,assignmentVersion:3},409);
  await helper(view(1),undefined,409);
  await verify(helper,3,0,false,[],windows);
  await helper(pref,again);
  await verify(helper,3,1,true,[late],windows);
 });

 await t.test('suspension removes access to rules and reminders including retries, restoration preserves consent',async()=>{
  const modules=createModuleService({tenantPool}),previous=(await modules.list(tenantId)).find(m=>m.code==='volunteer');
  const before=await snapshot();
  const paused=await modules.suspend({tenantId,code:'volunteer',expectedVersion:previous.version,reason:'Synthetic suspension'});
  await helper(self,undefined,403);
  await helper(view(3),undefined,403);
  await helper(pref,again,403);
  await owner(rules,undefined,403);
  await staff(first,initial,403);
  assert.deepEqual(await snapshot(),before);
  await modules.enable({tenantId,code:'volunteer',expectedVersion:paused.version,actorIdentityId:a.owner.identityId,reason:'Synthetic restoration'});
  await verify(helper,3,1,true,[late],windows);
 });

 await t.test('inactive people and closed opportunities cannot trigger reminders or replay consent',async()=>{
  const party='/api/crm/parties/'+ada;
  await owner(party,{expectedVersion:1,status:'inactive'},200,'PATCH');
  assert.deepEqual(await helper(self),{opportunities:[]});
  await helper(view(3),undefined,404);
  await helper(pref,again,404);
  await owner(party,{expectedVersion:2,status:'active'},200,'PATCH');
  await verify(helper,3,1,true,[late],windows);
  const before=await fullRules(staff,rules);
  await owner(path+'/close',{...key(),expectedVersion:1});
  assert.deepEqual(await helper(self),{opportunities:[]});
  await helper(view(3),undefined,404);
  await helper(pref,again,404);
  await staff(first,initial,409);
  await staff(first,rule(1,60),409);
  assert.deepEqual(await fullRules(staff,rules),before);
 });

 await t.test('every revision has an actor-bound receipt and minimal audit, with no tasks or delivery jobs',async()=>{
  const data=await snapshot();
  assert.equal(data.rules.length,8);
  assert.equal(data.preferences.length,5);
  assert.equal(data.audit.length,data.rules.length+data.preferences.length);
  for(const row of [...data.rules,...data.preferences]){
   const actor=row.actor_identity_id??row.identity_id;
   const request=data.requests.find(r=>r.request_id===row.request_id);
   assert.equal(request.actor_identity_id,actor);
   assert.equal(request.result.opportunityId,opportunityId);
   const {version,enabled}=row;
   const audit=data.audit.find(r=>r.transaction_key===row.request_id);
   assert.deepEqual(audit,{actor_identity_id:actor,transaction_key:row.request_id,
    ...(row.shift_id?{action:'volunteer.reminder_configured',target_type:'volunteer_shift',target_id:row.shift_id,
      details:{opportunityId,version,enabled,leadMinutes:row.lead_minutes}}:
     {action:'volunteer.reminder_preference',target_type:'volunteer_opportunity',target_id:opportunityId,
      details:{assignmentVersion:row.assignment_version,version,enabled}})});
  }
  assert.deepEqual(await effects(),baseline);
 });
});
