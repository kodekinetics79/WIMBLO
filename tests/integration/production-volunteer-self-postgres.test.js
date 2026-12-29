import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';
import {fullDetail} from '../e2e/volunteer-reads.mjs';
import {SIGN_IN_AGAIN_MESSAGE} from '../../shared/signInAgain.js';

// The answer to an old sign-in, whole: it is not the answer to a missing role.
const signInAgain={status:403,body:{error:SIGN_IN_AGAIN_MESSAGE,code:'SIGN_IN_AGAIN'}};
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

const base='/api/volunteer/opportunities',self='/api/volunteer-self/opportunities',desk='/api/event-checkin/events';
const key=()=>({requestId:randomUUID()});
const reserve=(assignmentVersion=1)=>({...key(),assignmentVersion});
const leave=(assignmentVersion=1,expectedVersion=1)=>({...reserve(assignmentVersion),expectedVersion,reason:'Private schedule conflict'});
const expectedPair=(results,expected)=>{
 assert.equal(results.length,2);
 assert.deepEqual(results.find(r=>!r.replayed),{...expected,replayed:false});
 assert.deepEqual(results.find(r=>r.replayed),{...expected,replayed:true});
};

test('Scoped volunteer self-service through MFA, HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool,grantMembership,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeVolunteer:true,includeEvents:true,includeStaff:true,includeHelper:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a,{identityId}=a.helper;
 const [owner,staff,helper,foreign,viewer]=await Promise.all([a.owner,a.staff,a.helper,b.helper,b.viewer].map(user=>login(t,origin,user)));
 const url=localDatabaseUrl();url.pathname='/'+database;
 const fixture=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
 t.after(()=>fixture.end());
 const privileged=(sql,...args)=>fixture.withAdminSession(db=>db.query(sql,args));
 const rows=async(sql,...args)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...args]))).rows;
 const snapshot=async()=>({
  grants:await rows('SELECT * FROM volunteer_self_access WHERE tenant_id=$1 ORDER BY opportunity_id,identity_id,version'),
  requests:await rows('SELECT * FROM volunteer_requests WHERE tenant_id=$1 ORDER BY request_id'),
  activity:await rows('SELECT * FROM volunteer_activities WHERE tenant_id=$1 ORDER BY activity_id'),
  audit:await rows("SELECT action,transaction_key,actor_identity_id,target_type,target_id,details FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action LIKE 'volunteer.%' ORDER BY audit_id")
 });
 const effects=()=>rows(`SELECT
  (SELECT count(*) FROM wimblo_platform.durable_jobs WHERE tenant_id=$1) AS jobs,
  (SELECT count(*) FROM crm_notices WHERE tenant_id=$1) AS notices,
  (SELECT count(*) FROM crm_tasks WHERE tenant_id=$1) AS tasks,
  (SELECT count(*) FROM volunteer_hour_events WHERE tenant_id=$1) AS hours`);
 const opportunity={name:'Packing day',location:'Community hall'};
 const create=async name=>(await owner(base,{...key(),name,location:opportunity.location,description:'Staff-only instructions'},201)).opportunityId;
 const opportunityId=await create(opportunity.name),second=await create('Different day');
 const path=base+'/'+opportunityId,manage=path+'/access',otherPath=base+'/'+second;
 const portal=self+'/'+opportunityId,view=(version=1)=>portal+'?assignmentVersion='+version;
 const card=assignmentVersion=>({opportunityId,...opportunity,assignmentVersion});
 const makeShift=async(name,start,end,year=2099,route=path)=>{
  const time=h=>year+'-08-12T'+String(h).padStart(2,'0')+':00:00.000Z';
  const fields={name,startsAt:time(start),endsAt:time(end),capacity:1};
  return {shiftId:(await owner(route+'/shifts',{...key(),...fields},201)).shiftId,...fields};
 };
 const past=await makeShift('Already finished',7,8,2025),early=await makeShift('Setup',9,11);
 const overlap=await makeShift('Greeting',10,12),late=await makeShift('Cleanup',12,13);
 const otherShift=await makeShift('Other room',9,11,2099,otherPath);
 const shifts=[early,overlap,late];
 const person=async(name,fields={})=>(await owner('/api/crm/people',{firstName:name,lastName:'Local',displayName:name+' Local',status:'active',...fields},201)).party.partyId;
 const ada=await person('Ada'),bea=await person('Bea'),cal=await person('Cal'),dia=await person('Dia');
 const inactive=await person('Inactive',{status:'inactive'}),deceased=await person('Deceased',{isDeceased:true});
 const {party:org}=await owner('/api/crm/organizations',{legalName:'Local group',displayName:'Local group'},201);
 const email='private-volunteer@example.invalid';
 await owner('/api/crm/parties/'+ada+'/contacts',{type:'email',value:email},201);
 const signup=({shiftId})=>portal+'/shifts/'+shiftId+'/signup';
 const cancel=({shiftId},id)=>portal+'/shifts/'+shiftId+'/signups/'+id+'/cancel';
 const enroll=({shiftId},partyId)=>staff(path+'/shifts/'+shiftId+'/signups',{...key(),partyId},201);
 const pastBooking=await enroll(past,ada);
 const assignment=(expectedVersion=0,assigned=true,partyId=ada,id=identityId)=>({...key(),identityId:id,partyId,expectedVersion,assigned,reason:'Private access decision'});
 const first=assignment(),attempt=reserve(),primary=signup(early);
 const empty={opportunities:[]};
 const assigned=async(id=identityId)=>(await owner(manage)).helpers.find(item=>item.identityId===id);
 const refused=op=>assert.rejects(op,e=>e.detail?.pgCode==='42501');
 const rawCancel=(id,version,actor=identityId)=>tenantPool.withTransaction(tenantId,async db=>{
  await db.query(`SELECT set_config('wimblo.actor_identity_id',$1,true),
   set_config('wimblo.volunteer_assignment_version',$2,true),set_config('wimblo.volunteer_request_id',$3,true)`,[actor,String(version),randomUUID()]);
  const changed=await db.query(`UPDATE volunteer_signups SET status='cancelled',version=version+1,cancelled_at=now(),
   cancellation_reason='Synthetic cancellation' WHERE tenant_id=$1 AND signup_id=$2`,[tenantId,id]);
  assert.fail('Unprivileged helper changed '+changed.rowCount+' signups');
 });

 await t.test('sessions have no ambient access, and a helper cannot use ordinary scheduling, CRM or hours routes',async()=>{
  assert.deepEqual(await assigned(),{identityId,displayName:'Browser helper',assigned:false,version:0,partyId:null,partyName:null});
  assert.deepEqual(await helper(self),empty);
  await helper(view(),undefined,404);
  await helper(primary,attempt,404);
  for(const route of [base,path,path+'/hours','/api/crm/parties/'+ada,'/api/events','/api/fundraising/gifts'])await helper(route,undefined,403);
  await helper(path+'/shifts/'+early.shiftId+'/signups',{...key(),partyId:ada},403);
  for(const actor of [staff,helper,viewer]){
   await actor(manage,undefined,403);
   await actor(manage,first,403);
  }
  for(const actor of [owner,staff,viewer]){
   await actor(self,undefined,403);
   await actor(view(),undefined,403);
   await actor(primary,attempt,403);
  }
  await owner(manage,{...first,identityId:a.staff.identityId},404);
  await owner(manage,{...first,identityId:b.helper.identityId},404);
  await owner(manage,{...first,partyId:randomUUID()},404);
  for(const id of [inactive,deceased,org.partyId])await owner(manage,assignment(0,true,id),409);
  await owner(manage,{...first,reason:' '},400);
  await owner(manage,first,403,'POST',{'X-CSRF-Token':'invalid'});
  assert.deepEqual((await snapshot()).grants,[]);
 });

 const switchRole=async(actor,account,role)=>{
  const {membershipId}=await grantMembership({tenantId,identityId:account.identityId,role});
  await actor('/api/auth/tenant',{membershipId});
  return actor;
 };
 const admin=await switchRole(viewer,b.viewer,'admin');
 const baseline=await effects();
 await t.test('concurrent assignment binds actor, person, opportunity and version, with no Events or foreign tenant access',async()=>{
  const pair=await Promise.all([owner(manage,first),owner(manage,first)]);
  expectedPair(pair,{requestId:first.requestId,identityId,opportunityId,version:1,assigned:true});
  assert.deepEqual(await assigned(),{identityId,displayName:'Browser helper',assigned:true,version:1,partyId:ada,partyName:'Ada Local'});
  await admin(manage,first,409);
  await owner(manage,{...first,partyId:bea},409);
  await owner(manage,assignment(1,true,bea),409);
  await owner(manage,assignment(1,false,bea),409);
  await admin(self,undefined,403);
  assert.deepEqual(await helper(self),{opportunities:[{...card(1),reminderCount:0,nextReminderAt:null}]});
  assert.deepEqual(await helper(desk),{events:[]});
  assert.deepEqual(await foreign(self),empty);
  await foreign(view(),undefined,404);
  await foreign(primary,attempt,404);
  const hidden=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT tenant_id FROM volunteer_self_access'));
  assert.deepEqual(hidden.rows,[]);
  await refused(()=>rows('UPDATE volunteer_self_access SET assigned=false WHERE tenant_id=$1'));
  await refused(()=>rows('DELETE FROM volunteer_self_access WHERE tenant_id=$1'));
 });

 const secondHelper=await switchRole(foreign,b.helper,'helper'),secondId=b.helper.identityId;
 await t.test('a check-in assignment confers no volunteer rights and a person cannot have two current helpers',async()=>{
  const {eventId}=await owner('/api/events',{...key(),name:'Local workshop',location:'North hall',startsAt:early.startsAt,
   endsAt:early.endsAt,capacity:2,ticketTypes:[{name:'General',capacity:2}]},201);
  await owner('/api/events/'+eventId+'/helpers',{...key(),identityId:secondId,assigned:true,expectedVersion:0,reason:'Check-in only'});
  assert.deepEqual((await secondHelper(desk)).events.map(item=>item.eventId),[eventId]);
  assert.deepEqual(await helper(desk),{events:[]});
  assert.deepEqual(await secondHelper(self),empty);
  await secondHelper(primary,attempt,404);
  await owner(manage,assignment(0,true,ada,secondId),409);
  assert.equal((await assigned(secondId)).assigned,false);
 });

 await t.test('only future shifts and the signed-in person are visible, without descriptions, CRM identifiers or history',async()=>{
  const detail=await helper(view());
  assert.deepEqual(detail,{opportunity:card(1),preference:{version:0,enabled:false},shifts:shifts.map(shift=>({...shift,reminderDue:false,leadMinutes:null,available:1,signup:null}))});
  await helper(portal,undefined,400);
  await helper(view(2),undefined,409);
  await helper(self+'/'+second+'?assignmentVersion=1',undefined,404);
  await helper(signup(otherShift),reserve(),404);
  await helper(signup(past),reserve(),409);
  await helper(cancel(past,pastBooking.signupId),leave(),409);
  for(const extra of [{partyId:bea},{identityId:secondId},{reason:'unwanted'}])await helper(primary,{...attempt,...extra},400);
  await helper(primary,attempt,403,'POST',{'X-CSRF-Token':'invalid'});
  assert.deepEqual(await helper(view()),detail);
 });

 await t.test('stale authentication bars the helper and manager even with valid CSRF',async()=>{
  const age=async(actor,exercise)=>{
   const {rows:[original]}=await privileged(`SELECT recent_authenticated_at::text stamp FROM wimblo_platform.opaque_sessions
    WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL`,tenantId,actor);
   const set=at=>privileged(`UPDATE wimblo_platform.opaque_sessions SET recent_authenticated_at=$3::timestamptz
    WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL`,tenantId,actor,at);
   await set(new Date(Date.now()-3600000).toISOString());
   try{await exercise();}finally{await set(original.stamp);}
  };
  await age(a.owner.identityId,async()=>{await owner(manage,undefined,signInAgain);await owner(manage,assignment(1,false),signInAgain);});
  await age(identityId,async()=>{await helper(self,undefined,signInAgain);await helper(view(),undefined,signInAgain);await helper(primary,attempt,signInAgain);});
  assert.equal((await assigned()).assigned,true);
 });

 const booking=(shift,input,signupId,status)=>({requestId:input.requestId,opportunityId,shiftId:shift.shiftId,signupId,status});
 const bookings=await Promise.all([helper(primary,attempt),helper(primary,attempt)]);
 const id=bookings[0].signupId,release=cancel(early,id),removal=leave();
 const queued=await enroll(early,bea),next=await enroll(early,cal);
 const find=(detail,id)=>detail.signups.find(item=>item.signupId===id);
 await t.test('racing exact retries reserve once and staff see the derived person, while the helper cannot target another signup',async()=>{
  expectedPair(bookings,booking(early,attempt,id,'confirmed'));
  const staffView=await fullDetail(staff,path);
  assert.equal(find(staffView,id).partyId,ada);
  assert.equal(find(staffView,queued.signupId).status,'waitlisted');
  assert.equal(find(staffView,next.signupId).status,'waitlisted');
  assert.equal(staffView.history.filter(h=>h.signupId===id&&h.actorIdentityId===identityId).length,1);
  const detail=await helper(view());
  assert.deepEqual(detail.shifts[0],{...early,reminderDue:false,leadMinutes:null,available:0,signup:{signupId:id,status:'confirmed',version:1}});
  for(const secret of [email,ada,bea,cal,identityId,queued.signupId,next.signupId,first.reason,first.requestId,'Staff-only instructions']){
   assert.equal(JSON.stringify(detail).includes(secret),false);
  }
  await helper(primary,reserve(),409);
  await helper(signup(overlap),reserve(),409);
  await helper(signup(late),attempt,409);
  await helper(cancel(early,queued.signupId),leave(),404);
  await helper(cancel(late,id),leave(),404);
  await helper(release,leave(1,2),409);
  await helper(release,{...removal,reason:' '},400);
  await refused(()=>rawCancel(id,2));
  await refused(()=>rawCancel(queued.signupId,1));
  await refused(()=>rawCancel(id,1,secondId));
  assert.deepEqual(await fullDetail(staff,path),staffView);
 });

 await t.test('a failed cancellation audit leaves booking, queue, activities, grants and receipts intact',async()=>{
  const before=await snapshot(),roster=await fullDetail(staff,path);
  try{
   await privileged(`CREATE FUNCTION fail_self_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action='volunteer.self_cancelled' THEN RAISE EXCEPTION 'Synthetic audit outage'; END IF; RETURN NEW; END $$`);
   await privileged('CREATE TRIGGER fail_self_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION fail_self_audit()');
   const result=await helper(release,removal,null);
   assert.ok([500,503].includes(result.status),JSON.stringify(result));
   assert.deepEqual(await snapshot(),before);
   assert.deepEqual(await fullDetail(staff,path),roster);
  }finally{
   await privileged('DROP TRIGGER IF EXISTS fail_self_audit ON wimblo_platform.sensitive_audit');
   await privileged('DROP FUNCTION IF EXISTS fail_self_audit()');
  }
 });

 await t.test('cancellation promotes the first waiter exactly once without exposing their identity on replay',async()=>{
  const pair=await Promise.all([helper(release,removal),helper(release,removal)]);
  expectedPair(pair,booking(early,removal,id,'cancelled'));
  await helper(release,{...removal,reason:'Changed mind'},409);
  const roster=await fullDetail(staff,path);
  assert.equal(find(roster,id).status,'cancelled');
  assert.equal(find(roster,queued.signupId).status,'confirmed');
  assert.equal(find(roster,next.signupId).status,'waitlisted');
  assert.deepEqual(roster.history.filter(h=>h.action==='promoted').map(h=>[h.signupId,h.actorIdentityId]),[[queued.signupId,identityId]]);
  assert.deepEqual((await helper(view())).shifts[0],{...early,reminderDue:false,leadMinutes:null,available:0,signup:null});
  const wait=reserve(),result=await helper(primary,wait);
  assert.deepEqual(result,{...booking(early,wait,result.signupId,'waitlisted'),replayed:false});
  assert.deepEqual((await helper(view())).shifts[0].signup,{signupId:result.signupId,status:'waitlisted',version:1});
  await helper(signup(overlap),reserve(),409);
  await helper(cancel(early,result.signupId),leave());
  assert.equal((await fullDetail(staff,path)).history.filter(h=>h.action==='promoted').length,1);
 });

 const lateAttempt=reserve(),lastPlace=signup(late);
 const [personal,ordinary]=await Promise.all([helper(lastPlace,lateAttempt),enroll(late,dia)]);
 await t.test('a staff and helper race for one place never exceeds capacity or discloses the competing signup',async()=>{
  assert.deepEqual([personal.status,ordinary.status].sort(),['confirmed','waitlisted']);
  const detail=(await helper(view())).shifts.find(s=>s.shiftId===late.shiftId);
  assert.deepEqual(detail,{...late,reminderDue:false,leadMinutes:null,available:0,signup:{signupId:personal.signupId,status:personal.status,version:1}});
  assert.equal(find(await fullDetail(staff,path),personal.signupId).partyId,ada);
  await helper(cancel(late,ordinary.signupId),leave(),404);
  assert.deepEqual(await helper(lastPlace,lateAttempt),{...personal,replayed:true});
 });

 await t.test('revocation blocks existing sessions and retries, while reassigning a different person cannot inherit prior bookings',async()=>{
  const revoke=assignment(1,false);
  assert.deepEqual(await admin(manage,revoke),{requestId:revoke.requestId,opportunityId,identityId,assigned:false,version:2,replayed:false});
  assert.deepEqual(await helper(self),empty);
  await helper(view(),undefined,404);
  await helper(lastPlace,lateAttempt,404);
  await helper(release,removal,404);
  await refused(()=>rawCancel(personal.signupId,1));
  await owner(manage,assignment(1,true,cal),409);
  await owner(manage,assignment(2,true,cal));
  await helper(view(),undefined,409);
  await helper(lastPlace,lateAttempt,409);
  await helper(lastPlace,{...lateAttempt,assignmentVersion:3},409);
  await helper(cancel(late,personal.signupId),leave(3),404);
  const current=await helper(view(3));
  assert.deepEqual(current.opportunity,card(3));
  assert.equal(current.shifts.find(s=>s.shiftId===late.shiftId).signup,null);
  assert.equal(current.shifts[0].signup.signupId,next.signupId);
  assert.equal(JSON.stringify(current).includes(personal.signupId),false);
 });

 await t.test('inactivation immediately hides service and still allows administrative revocation',async()=>{
  await owner('/api/crm/parties/'+cal,{expectedVersion:1,status:'inactive'},200,'PATCH');
  assert.deepEqual(await helper(self),empty);
  await helper(view(3),undefined,404);
  await helper(lastPlace,reserve(3),404);
  await admin(manage,assignment(3,false,cal));
  await owner(manage,assignment(4,true,ada));
  assert.equal((await helper(view(5))).shifts.find(s=>s.shiftId===late.shiftId).signup.signupId,personal.signupId);
 });

 await t.test('closure hides shifts, denies cancellation and preserves management revocation',async()=>{
  await owner(path+'/close',{...key(),expectedVersion:1});
  assert.deepEqual(await helper(self),empty);
  await helper(view(5),undefined,404);
  await helper(cancel(late,personal.signupId),leave(5),404);
  await owner(manage,assignment(5,false));
  await admin(manage,assignment(6),409);
  assert.equal((await assigned()).version,6);
  assert.equal(find(await fullDetail(staff,path),personal.signupId).status,personal.status);
 });

 const nextAccess=otherPath+'/access',nextView=self+'/'+second+'?assignmentVersion=1';
 const nextSignup=self+'/'+second+'/shifts/'+otherShift.shiftId+'/signup',input=reserve();
 await owner(nextAccess,assignment());
 const last=await helper(nextSignup,input);
 await t.test('suspending Volunteer blocks helper reads, replay and management while unrelated Events access remains',async()=>{
  const modules=createModuleService({tenantPool}),previous=(await modules.list(tenantId)).find(m=>m.code==='volunteer');
  const before=await snapshot();
  const paused=await modules.suspend({tenantId,code:'volunteer',expectedVersion:previous.version,reason:'Synthetic suspension'});
  await helper(self,undefined,403);
  await helper(nextView,undefined,403);
  await helper(nextSignup,input,403);
  await owner(nextAccess,undefined,403);
  await owner(nextAccess,assignment(1,false),403);
  assert.equal((await secondHelper(desk)).events.length,1);
  assert.deepEqual(await snapshot(),before);
  await modules.enable({tenantId,code:'volunteer',expectedVersion:paused.version,actorIdentityId:a.owner.identityId,reason:'Synthetic restoration'});
  assert.deepEqual(await helper(nextSignup,input),{...last,replayed:true});
 });

 await t.test('membership role changes invalidate the session and old grant even after the original role returns',async()=>{
  const change=async role=>{
   const result=await privileged('UPDATE wimblo_platform.memberships SET role=$3,version=version+1 WHERE tenant_id=$1 AND identity_id=$2',tenantId,identityId,role);
   assert.equal(result.rowCount,1);
  };
  await change('viewer');
  await helper(nextSignup,input,401);
  assert.equal((await owner(nextAccess)).helpers.some(h=>h.identityId===identityId),false);
  await owner(nextAccess,assignment(1),404);
  await change('helper');
  const entry=async()=>(await owner(nextAccess)).helpers.find(h=>h.identityId===identityId);
  assert.equal((await entry()).assigned,false);
  assert.equal((await entry()).version,1);
  await refused(()=>rawCancel(last.signupId,1));
  await admin(nextAccess,assignment(1));
  assert.equal((await entry()).assigned,true);
  assert.equal((await entry()).version,2);
 });

 await t.test('one private audit and request per grant or self action, without messages, hours or tasks',async()=>{
  const {grants,requests,audit}=await snapshot();
  const changes=audit.filter(item=>['volunteer.self_assigned','volunteer.self_revoked'].includes(item.action));
  assert.equal(changes.length,grants.length);
  for(const row of grants){
   const item=changes.find(r=>r.transaction_key===row.request_id);
   assert.equal(item.action,row.assigned?'volunteer.self_assigned':'volunteer.self_revoked');
   assert.deepEqual([item.actor_identity_id,item.target_type,item.target_id],[row.actor_identity_id,'volunteer_helper',row.identity_id]);
   assert.deepEqual(item.details,{opportunityId:row.opportunity_id,version:row.version});
  }
  const actions=audit.filter(r=>r.actor_identity_id===identityId);
  assert.deepEqual(actions.map(r=>r.action).sort(),[...Array(2).fill('volunteer.self_cancelled'),...Array(4).fill('volunteer.self_signed_up')]);
  for(const item of actions){
   const receipt=requests.find(row=>row.request_id===item.transaction_key);
   assert.equal(receipt.actor_identity_id,identityId);
   assert.equal(item.target_type,'volunteer_signup');
   assert.equal(item.target_id,receipt.result.signupId);
  }
  assert.equal(actions.find(r=>r.transaction_key===removal.requestId).details.promotedSignupId,queued.signupId);
  for(const secret of [email,first.reason,removal.reason])assert.equal(JSON.stringify(audit).includes(secret),false);
  assert.deepEqual(await effects(),baseline);
 });
});
