import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createControlRepository} from '../../server/production/controlRepository.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';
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

const plans='/api/membership/plans',enrollments='/api/membership/enrollments';
const entry=id=>enrollments+'/'+id;
const key=()=>({requestId:randomUUID()});
const fields={name:'Local program',description:'Internal program description',active:true,graceDays:0};
const plan=(expectedVersion=0,changes={})=>({...key(),expectedVersion,...fields,...changes});
const reason='Private program evidence';
const cancel=expectedVersion=>({...key(),expectedVersion,reason});
const pair=(results,expected)=>{
 assert.deepEqual(results.find(r=>!r.replayed),expected);
 assert.deepEqual(results.find(r=>r.replayed),{...expected,replayed:true});
};

const portal='/api/member-self/enrollments',access=id=>entry(id)+'/access';
const pending=id=>entry(id)+'/renewal-request',requestPath=id=>portal+'/'+id+'/renewal-request';
const ask=(expectedRequestVersion=0,requested=true,expectedTermVersion=1,assignmentVersion=1)=>({
 ...key(),assignmentVersion,expectedTermVersion,expectedRequestVersion,requested
});
const result=(enrollmentId,body)=>({enrollmentId,requestId:body.requestId,requested:body.requested,
 requestVersion:body.expectedRequestVersion+1,replayed:false});

test('Revocable member access and private renewal requests through authenticated HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool,grantMembership,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeMembership:true,includeStaff:true,includeHelper:true,includeVolunteer:true,includeEvents:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a,{identityId}=a.helper,otherId=b.helper.identityId;
 const [owner,staff,helper,foreign,viewer]=await Promise.all([a.owner,a.staff,a.helper,b.helper,b.viewer].map(user=>login(t,origin,user)));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const local=localDatabaseUrl();local.pathname='/'+database;
 const fixture=createPostgresPool({connectionString:local.toString(),max:1,acquireAttempts:1});
 t.after(()=>fixture.end());
 const privileged=(sql,...args)=>fixture.withAdminSession(db=>db.query(sql,args));
 const terms=()=>rows('SELECT * FROM membership_terms WHERE tenant_id=$1 ORDER BY enrollment_id,version');
 const ledger=async()=>({
  access:await rows('SELECT * FROM membership_access_events WHERE tenant_id=$1 ORDER BY enrollment_id,identity_id,version'),
  requests:await rows('SELECT * FROM membership_renewal_requests WHERE tenant_id=$1 ORDER BY enrollment_id,identity_id,assignment_version,term_version,version'),
  receipts:await rows("SELECT * FROM membership_requests WHERE tenant_id=$1 AND (result ? 'identityId' OR result ? 'requested') ORDER BY request_id"),
  audit:await rows(`SELECT transaction_key,actor_identity_id,action,target_type,target_id,details FROM wimblo_platform.sensitive_audit
   WHERE tenant_id=$1 AND action IN ('membership.access_granted','membership.access_revoked','membership.renewal_requested',
   'membership.renewal_withdrawn') ORDER BY audit_id`)
 });
 const effects=async()=>({
  members:(await privileged('SELECT identity_id,role,status,version FROM wimblo_platform.memberships WHERE tenant_id=$1 ORDER BY identity_id',tenantId)).rows,
  activity:await rows(`SELECT
   (SELECT count(*) FROM wimblo_platform.durable_jobs WHERE tenant_id=$1) AS jobs,
   (SELECT count(*) FROM crm_notices WHERE tenant_id=$1) AS notices,
   (SELECT count(*) FROM crm_tasks WHERE tenant_id=$1) AS tasks,
   (SELECT count(*) FROM fundraising_gifts WHERE tenant_id=$1) AS gifts,
   (SELECT count(*) FROM fundraising_pledges WHERE tenant_id=$1) AS pledges`)
 });
 const day=n=>new Date(Date.parse(today+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
 const today=new Date().toISOString().slice(0,10),empty={asOf:today,enrollments:[]};
 const person=async name=>(await owner('/api/crm/people',{firstName:name,lastName:'Local',displayName:name+' Local',status:'active'},201)).party.partyId;
 const ada=await person('Ada'),bea=await person('Bea'),cal=await person('Cal');
 const {party:{partyId:org}}=await owner('/api/crm/organizations',{legalName:'Local group',displayName:'Local group'},201);
 const email='private-member@example.invalid';
 await owner('/api/crm/parties/'+ada+'/contacts',{type:'email',value:email},201);
 const {planId}=await owner(plans,plan());
 const {planId:additional}=await owner(plans,plan(0,{name:'Additional program'}));
 const enroll=async(partyId,start,end,id=planId)=>(await staff(enrollments,{...key(),partyId,partyVersion:1,planId:id,planVersion:1,
  startsOn:day(start),endsOn:day(end),reason})).enrollmentId;
 const id=await enroll(ada,-2,0),current=await enroll(bea,-2,30),unrelated=await enroll(cal,-1,7);
 const past=await enroll(ada,-10,-4),future=await enroll(bea,31,40),organization=await enroll(org,-1,10);
 const another=await enroll(ada,-1,14,additional);
 const manage=access(id),submit=requestPath(id);
 const grant=(expectedVersion=0,assigned=true,expectedTermVersion=1,target=identityId)=>({
  ...key(),expectedVersion,expectedTermVersion,identityId:target,assigned,reason:'Private access decision'
 });
 const initial=grant(),attempt=ask();
 const row=(changes={})=>({enrollmentId:id,assignmentVersion:1,version:1,planName:fields.name,
  startsOn:day(-2),endsOn:today,graceDays:0,renewable:true,requested:false,requestVersion:0,...changes});
 const personal=async(expected,actor=helper)=>{
  const data=await actor(portal);
  assert.deepEqual(data,{asOf:today,enrollments:[expected]});
  for(const secret of [email,ada,bea,cal,'Ada Local',identityId,otherId,planId,reason,initial.reason,fields.description]){
   assert.equal(JSON.stringify(data).includes(secret),false);
  }
 };
 const checkStaff=async(enrollmentId,version,requested)=>{
  assert.deepEqual(await staff(pending(enrollmentId)),{requested,version});
  assert.equal((await owner(entry(enrollmentId))).enrollment.renewalRequested,requested);
  const listing=(await staff(enrollments)).enrollments.find(r=>r.enrollmentId===enrollmentId);
  assert.equal(listing.renewalRequested,requested);
 };
 const denied=(operation,code='42501')=>assert.rejects(operation,e=>e.detail?.pgCode===code);

 await t.test('the helper has no implicit access and ordinary staff or CRM routes stay separate',async()=>{
  assert.deepEqual(await helper(portal),empty);
  assert.deepEqual(await owner(manage),{canAssign:true,helpers:[{identityId,displayName:'Browser helper',assigned:false,version:0}]});
  await helper(submit,attempt,404);
  for(const route of [plans,enrollments,entry(id),pending(id),'/api/crm/parties/'+ada,'/api/events','/api/volunteer/opportunities']){
   await helper(route,undefined,403);
  }
  for(const actor of [owner,staff,viewer]){
   await actor(portal,undefined,403);
   await actor(submit,attempt,403);
  }
  for(const actor of [staff,viewer,helper]){
   await actor(manage,undefined,403);
   await actor(manage,initial,403);
  }
  await viewer(pending(id),undefined,403);
  for(const target of [otherId,a.staff.identityId,randomUUID()])await owner(manage,grant(0,true,1,target),404);
  for(const enrollment of [past,future,organization]){
   assert.equal((await owner(access(enrollment))).canAssign,false);
   await owner(access(enrollment),grant(),409);
  }
  await owner(manage,grant(0,true,2),409);
  await owner(manage,{...initial,reason:' '},400);
  await owner(manage,{...initial,partyId:ada},400);
  await owner(manage,initial,403,'POST',{'X-CSRF-Token':'invalid'});
  await checkStaff(id,1,false);
  assert.deepEqual(await ledger(),{access:[],requests:[],receipts:[],audit:[]});
 });

 const switchTo=async(actor,account,role)=>{
  const {membershipId}=await grantMembership({tenantId,identityId:account.identityId,role});
  await actor('/api/auth/tenant',{membershipId});
  return actor;
 };
 const admin=await switchTo(viewer,b.viewer,'admin');
 await t.test('one exact grant survives concurrent retry without transferring access across tenants or people',async()=>{
  const results=await Promise.all([owner(manage,initial),owner(manage,initial)]);
  pair(results,{requestId:initial.requestId,identityId,enrollmentId:id,assigned:true,version:1,replayed:false});
  await admin(manage,initial,409);
  await owner(manage,{...initial,reason:'Other evidence'},409);
  await owner(manage,grant(1),409);
  await owner(access(current),grant(),409);
  await personal(row());
  assert.deepEqual(await foreign(portal),empty);
  await foreign(submit,attempt,404);
  await helper(requestPath(current),ask(),404);
  assert.deepEqual(await helper('/api/event-checkin/events'),{events:[]});
  assert.deepEqual(await helper('/api/volunteer-self/opportunities'),{opportunities:[]});
  await helper(entry(id)+'/cancel',cancel(1),403);
  await helper(entry(id)+'/renew',{...cancel(1),planVersion:1,partyVersion:1,endsOn:day(14)},403);
  await helper(submit,attempt,403,'POST',{'X-CSRF-Token':'wrong'});
  for(const extra of [{identityId},{partyId:ada},{reason},{endsOn:day(30)},{approve:true}])await helper(submit,{...attempt,...extra},400);
  await helper(submit,ask(0,false),409);
  await helper(submit,ask(0,true,2),409);
  await helper(submit,ask(0,true,1,2),409);
 });

 const other=await switchTo(foreign,b.helper,'helper');
 await admin(manage,grant(0,true,1,otherId),409);
 await owner(access(current),grant(0,true,1,otherId));
 const baseline=await effects(),original=await terms();
 const otherRow=row({enrollmentId:current,endsOn:day(30)});
 await personal(otherRow,other);
 await other(submit,attempt,404);

 await t.test('recent authentication is required for confidential reads and even an otherwise valid request',async()=>{
  const {rows:[prior]}=await privileged(`SELECT recent_authenticated_at::text stamp FROM wimblo_platform.opaque_sessions
   WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL`,tenantId,identityId);
  const set=at=>privileged(`UPDATE wimblo_platform.opaque_sessions SET recent_authenticated_at=$3::timestamptz
   WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL`,tenantId,identityId,at);
  await set(new Date(Date.now()-3600000).toISOString());
  try{await helper(portal,undefined,signInAgain);await helper(submit,attempt,signInAgain);}finally{await set(prior.stamp);}
 });

 await t.test('audit failure leaves no request, receipt, pending indicator or extended term',async()=>{
  const before=await ledger();
  try{
   await privileged(`CREATE FUNCTION fail_member_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action='membership.renewal_requested' THEN RAISE EXCEPTION 'Synthetic audit outage'; END IF; RETURN NEW; END $$`);
   await privileged('CREATE TRIGGER fail_member_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION fail_member_audit()');
   const failure=await helper(submit,attempt,null);
   assert.ok([500,503].includes(failure.status),JSON.stringify(failure));
   await checkStaff(id,1,false);
   assert.deepEqual(await ledger(),before);
   assert.deepEqual(await terms(),original);
  }finally{
   await privileged('DROP TRIGGER IF EXISTS fail_member_audit ON wimblo_platform.sensitive_audit');
   await privileged('DROP FUNCTION IF EXISTS fail_member_audit()');
  }
 });

 await t.test('duplicate requests create one private staff indicator, without processing a renewal or another member',async()=>{
  pair(await Promise.all([helper(submit,attempt),helper(submit,attempt)]),result(id,attempt));
  await helper(submit,{...attempt,requested:false},409);
  await helper(submit,ask(1,true),409);
  await helper(submit,ask(0,false),409);
  await personal(row({requested:true,requestVersion:1}));
  await personal(otherRow,other);
  await checkStaff(id,1,true);
  await checkStaff(current,1,false);
  await checkStaff(unrelated,1,false);
  const data=await ledger();
  assert.equal(data.requests.length,1);
  assert.deepEqual(await terms(),original);
  assert.deepEqual(await effects(),baseline);
 });

 await t.test('tenant SQL protects immutable evidence, actor identity, assignment and staff-only term authority',async()=>{
  const before=await ledger();
  for(const table of ['membership_access_events','membership_renewal_requests']){
   const hidden=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT tenant_id FROM '+table));
   assert.deepEqual(hidden.rows,[]);
   await denied(()=>rows('UPDATE '+table+' SET request_id=request_id WHERE tenant_id=$1'));
   await denied(()=>rows('DELETE FROM '+table+' WHERE tenant_id=$1'));
  }
  const raw=(actor,version,term)=>tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT public.wimblo_crm_write_gate(),set_config('wimblo.actor_identity_id',$1,true)",[actor]);
   await db.query(`INSERT INTO membership_renewal_requests
    (tenant_id,enrollment_id,identity_id,assignment_version,term_version,version,requested,request_id,at)
    VALUES($1,$2,$3,$4,$5,2,false,$6,now())`,[tenantId,id,identityId,version,term,randomUUID()]);
   assert.fail('Invalid request bypassed current helper checks');
  });
  await denied(()=>raw(a.owner.identityId,1,1));
  await denied(()=>raw(otherId,1,1));
  await denied(()=>raw(identityId,1,2),'23514');
  await denied(()=>tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT public.wimblo_crm_write_gate(),set_config('wimblo.actor_identity_id',$1,true)",[identityId]);
   await db.query(`INSERT INTO membership_terms(tenant_id,enrollment_id,version,action,plan_id,plan_version,party_id,party_version,
    starts_on,ends_on,reason,actor_identity_id,request_id,at)
    VALUES($1,$2,2,'renew',$3,1,$4,1,$5,$6,'Synthetic review',$7,$8,now())`,
    [tenantId,id,planId,ada,day(1),day(14),identityId,randomUUID()]);
   assert.fail('Helper bypassed staff-only term controls');
  }));
  assert.deepEqual(await terms(),original);
  assert.deepEqual(await ledger(),before);
 });

 const withdraw=ask(1,false),again=ask(2);
 await t.test('withdrawal is explicit and an earlier positive receipt cannot restore a request',async()=>{
  assert.deepEqual(await helper(submit,withdraw),result(id,withdraw));
  assert.deepEqual(await helper(submit,withdraw),{...result(id,withdraw),replayed:true});
  await helper(submit,attempt,409);
  await personal(row({requestVersion:2}));
  await checkStaff(id,1,false);
  assert.deepEqual(await helper(submit,again),result(id,again));
  await checkStaff(id,1,true);
 });

 await t.test('retiring a plan prevents new requests and positive retries but allows withdrawal',async()=>{
  await admin(plans+'/'+planId,plan(1,{active:false}));
  await personal(row({requestVersion:3,requested:true,renewable:false}));
  await checkStaff(id,1,true);
  await helper(submit,again,409);
  await other(requestPath(current),ask(),409);
  await helper(submit,ask(3,false));
  await checkStaff(id,1,false);
  await helper(submit,ask(4),409);
  await owner(plans+'/'+planId,plan(2));
  await personal(row({requestVersion:4}));
  assert.deepEqual(await terms(),original);
 });

 const termTwo=row({version:2,endsOn:day(14)}),beforeRenewal=ask(4),later=ask(0,true,2);
 await t.test('staff renewal clears the previous term request and the same identity must explicitly request again',async()=>{
  await helper(submit,beforeRenewal);
  await checkStaff(id,1,true);
  await staff(entry(id)+'/renew',{...cancel(1),planVersion:3,partyVersion:1,endsOn:day(14)});
  await checkStaff(id,2,false);
  await personal(termTwo);
  await helper(submit,beforeRenewal,409);
  await helper(submit,ask(5,false),409);
  await owner(manage,grant(1,false,1),409);
  const race=await Promise.all([helper(submit,later,null),helper(submit,ask(0,true,2),null)]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  await checkStaff(id,2,true);
  await personal({...termTwo,requested:true,requestVersion:1});
  assert.equal((await terms()).length,original.length+1);
 });

 const fresh=ask(0,true,2,3);
 await t.test('revoke blocks requests, reassignment cannot transfer them and a second plan must name the same individual',async()=>{
  const old=(await ledger()).requests.find(r=>r.enrollment_id===id&&r.term_version===2);
  const oldBody={...later,requestId:old.request_id};
  await admin(manage,grant(1,false,2));
  assert.deepEqual(await helper(portal),empty);
  await helper(submit,oldBody,404);
  await checkStaff(id,2,false);
  await owner(manage,grant(2,true,2));
  await helper(submit,oldBody,409);
  await helper(submit,{...oldBody,assignmentVersion:3},409);
  await personal({...termTwo,assignmentVersion:3});
  await checkStaff(id,2,false);
  await admin(access(another),grant());
  const {enrollments:own}=await helper(portal);
  assert.deepEqual(own.map(r=>r.enrollmentId).sort(),[id,another].sort());
  await owner(access(unrelated),grant(),409);
  await owner(access(another),grant(1,false));
  await helper(submit,fresh);
  await checkStaff(id,2,true);
  await checkStaff(another,1,false);
  await checkStaff(current,1,false);
 });

 await t.test('module suspension blocks helper reads and requests even on retry',async()=>{
  const modules=createModuleService({tenantPool}),current=(await modules.list(tenantId)).find(m=>m.code==='membership');
  const before=await ledger();
  const paused=await modules.suspend({tenantId,code:'membership',expectedVersion:current.version,reason:'Synthetic suspension'});
  await helper(portal,undefined,403);
  await helper(submit,fresh,403);
  assert.deepEqual(await ledger(),before);
  await modules.enable({tenantId,code:'membership',expectedVersion:paused.version,actorIdentityId:a.owner.identityId,reason:'Synthetic restoration'});
  assert.deepEqual(await helper(submit,fresh),{...result(id,fresh),replayed:true});
 });

 await t.test('inactive CRM people lose access and pending flags, and administrators can still revoke',async()=>{
  await owner('/api/crm/parties/'+ada,{expectedVersion:1,status:'inactive'},200,'PATCH');
  assert.deepEqual(await helper(portal),empty);
  await helper(submit,fresh,404);
  await checkStaff(id,2,false);
  assert.equal((await owner(manage)).canAssign,false);
  await admin(manage,grant(3,false,2));
  await owner(manage,grant(4,true,2),409);
  await owner('/api/crm/parties/'+ada,{expectedVersion:2,status:'active'},200,'PATCH');
  assert.deepEqual(await helper(portal),empty);
  await checkStaff(id,2,false);
 });

 await t.test('cancellation removes effective access immediately, including earlier successful request keys',async()=>{
  await admin(manage,grant(4,true,2));
  const command=ask(0,true,2,5);
  await helper(submit,command);
  await checkStaff(id,2,true);
  await staff(entry(id)+'/cancel',cancel(2));
  await checkStaff(id,3,false);
  assert.deepEqual(await helper(portal),empty);
  await helper(submit,command,404);
  await helper(submit,ask(1,false,3,5),404);
  assert.equal((await owner(manage)).canAssign,false);
  await admin(manage,grant(5,false,3));
  await admin(manage,grant(6,true,3),409);
  await personal(otherRow,other);
  assert.deepEqual(await effects(),baseline);
 });

 await t.test('changing a platform role invalidates the old session, grant and pending flag even when the role returns',async()=>{
  const command=ask(),path=requestPath(current);
  await other(path,command);
  await checkStaff(current,1,true);
  const change=async role=>{
   const updated=await privileged('UPDATE wimblo_platform.memberships SET role=$3,version=version+1 WHERE tenant_id=$1 AND identity_id=$2',tenantId,otherId,role);
   assert.equal(updated.rowCount,1);
  };
  await change('viewer');
  await other(path,command,401);
  await checkStaff(current,1,false);
  assert.equal((await owner(access(current))).helpers.some(r=>r.identityId===otherId),false);
  await change('helper');
  const helperState=async()=>(await owner(access(current))).helpers.find(r=>r.identityId===otherId);
  assert.equal((await helperState()).assigned,false);
  assert.equal((await helperState()).version,1);
  await checkStaff(current,1,false);
  await owner(access(current),grant(1,true,1,otherId));
  assert.equal((await helperState()).assigned,true);
  await checkStaff(current,1,false);
 });

 await t.test('immutable access and request history each have one private audit and receipt, with no notices or funds',async()=>{
  const data=await ledger(),events=[...data.access,...data.requests];
  assert.equal(data.audit.length,events.length);
  assert.equal(data.receipts.length,events.length);
  for(const event of events){
   const grantEvent=typeof event.assigned==='boolean',actor=grantEvent?event.actor_identity_id:event.identity_id;
   const stored=data.receipts.find(r=>r.request_id===event.request_id);
   assert.equal(stored.actor_identity_id,actor);
   const {enrollment_id:enrollmentId,term_version:termVersion,version}=event;
   assert.deepEqual(stored.result,{requestId:event.request_id,enrollmentId,replayed:false,
    ...(grantEvent?{identityId:event.identity_id,assigned:event.assigned,version}:{requested:event.requested,requestVersion:version})});
   const action=grantEvent?(event.assigned?'access_granted':'access_revoked'):(event.requested?'renewal_requested':'renewal_withdrawn');
   const audit=data.audit.find(r=>r.transaction_key===event.request_id);
   assert.deepEqual(audit,{transaction_key:event.request_id,actor_identity_id:actor,target_type:'membership_enrollment',
    target_id:enrollmentId,action:'membership.'+action,details:grantEvent?{termVersion,version}:
     {termVersion,assignmentVersion:event.assignment_version,requestVersion:version}});
  }
  const evidence=JSON.stringify([data.receipts,data.audit]);
  for(const secret of [email,reason,initial.reason,'Ada Local',ada,bea])assert.equal(evidence.includes(secret),false);
  assert.deepEqual((await effects()).activity,baseline.activity);
 });
});

test('Global identity suspension retains exclusive member assignment until administrative revocation',async t=>{
 const {origin,accounts,database,grantMembership}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeMembership:true,includeStaff:true,includeHelper:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a,{identityId}=a.helper;
 const local=localDatabaseUrl();local.pathname='/'+database;
 const pool=createPostgresPool({connectionString:local.toString(),max:1,acquireAttempts:1});
 t.after(()=>pool.end());
 const repository=createControlRepository({pool});
 const [owner,replacement]=await Promise.all([a.owner,b.helper].map(account=>login(t,origin,account)));
 const {membershipId}=await grantMembership({tenantId,identityId:b.helper.identityId,role:'helper'});
 await replacement('/api/auth/tenant',{membershipId});
 const {party:{partyId}}=await owner('/api/crm/people',{firstName:'Avery',lastName:'Local',displayName:'Avery Local'},201);
 const {planId}=await owner(plans,plan());
 const today=new Date().toISOString().slice(0,10);
 const {enrollmentId}=await owner(enrollments,{...key(),planId,planVersion:1,partyId,partyVersion:1,startsOn:today,endsOn:today,reason});
 const manage=access(enrollmentId);
 const grant=(target,expectedVersion,assigned)=>({...key(),identityId:target,expectedVersion,assigned,expectedTermVersion:1,reason});
 const directory=async()=> (await owner(manage)).helpers;
 const membership=async()=> (await repository.listMemberships(identityId)).find(m=>m.tenantId===tenantId);
 const original=await membership();
 assert.equal(original.role,'helper');
 assert.equal(original.status,'active');
 const change=async status=>{
  const {securityVersion}=await repository.getIdentity(identityId);
  const changed=await repository.changeIdentity({identityId,status,expectedSecurityVersion:securityVersion});
  assert.equal(changed.status,status);
  assert.equal((await membership()).version,original.version);
 };

 await owner(manage,grant(identityId,0,true));
 await change('suspended');
 const unavailable=(await directory()).find(r=>r.identityId===identityId);
 assert.deepEqual(unavailable,{identityId,displayName:'Unavailable helper',version:1,assigned:true});
 const next=grant(b.helper.identityId,0,true);
 await owner(manage,next,409);
 assert.deepEqual(await replacement(portal),{asOf:today,enrollments:[]});
 // Suspension alone cannot release the slot or invalidate the retained grant.
 await change('active');
 const restored=(await directory()).filter(r=>r.assigned);
 assert.deepEqual(restored,[{identityId,displayName:'Browser helper',assigned:true,version:1}]);
 await change('suspended');
 const revoke=grant(identityId,1,false);
 const revoked=await owner(manage,revoke);
 assert.deepEqual(await owner(manage,revoke),{...revoked,replayed:true});
 assert.deepEqual([revoked.version,revoked.assigned],[2,false]);
 await owner(manage,grant(identityId,2,true),404);
 const granted=await owner(manage,next);
 assert.deepEqual([granted.identityId,granted.version,granted.assigned],[b.helper.identityId,1,true]);

 await change('active');
 // Use a fresh MFA session so an expired session cannot mask a leaked grant.
 const reactivated=await login(t,origin,a.helper);
 assert.deepEqual(await reactivated(portal),{asOf:today,enrollments:[]});
 await reactivated(requestPath(enrollmentId),ask(),404);
 const final=await directory();
 assert.deepEqual(final.filter(r=>r.assigned).map(r=>r.identityId),[b.helper.identityId]);
 assert.deepEqual(final.find(r=>r.identityId===identityId),{identityId,displayName:'Browser helper',assigned:false,version:2});
 assert.deepEqual((await replacement(portal)).enrollments.map(r=>r.enrollmentId),[enrollmentId]);
 const command=ask();
 assert.deepEqual(await replacement(requestPath(enrollmentId),command),result(enrollmentId,command));
 assert.deepEqual(await owner(pending(enrollmentId)),{requested:true,version:1});
});
