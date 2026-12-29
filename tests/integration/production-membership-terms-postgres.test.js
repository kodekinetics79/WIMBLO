import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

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
const outcome=(body,enrollmentId,version,action)=>({requestId:body.requestId,enrollmentId,version,action,replayed:false});
const pair=(results,expected)=>{
 assert.deepEqual(results.find(r=>!r.replayed),expected);
 assert.deepEqual(results.find(r=>r.replayed),{...expected,replayed:true});
};

test('Internal program plans and effective terms through authenticated HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool,grantMembership,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeMembership:true,includeStaff:true,includeHelper:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,helper,foreign]=await Promise.all([a.owner,a.staff,a.viewer,a.helper,b.owner].map(user=>login(t,origin,user)));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const local=localDatabaseUrl();local.pathname='/'+database;
 const fixture=createPostgresPool({connectionString:local.toString(),max:1,acquireAttempts:1});
 t.after(()=>fixture.end());
 const privileged=(sql,...args)=>fixture.withAdminSession(db=>db.query(sql,args));
 const ledger=async()=>({
  plans:await rows('SELECT * FROM membership_plans WHERE tenant_id=$1 ORDER BY plan_id,version'),
  terms:await rows('SELECT * FROM membership_terms WHERE tenant_id=$1 ORDER BY enrollment_id,version'),
  requests:await rows('SELECT * FROM membership_requests WHERE tenant_id=$1 ORDER BY request_id'),
  audit:await rows(`SELECT transaction_key,actor_identity_id,action,target_type,target_id,details FROM wimblo_platform.sensitive_audit
   WHERE tenant_id=$1 AND target_type IN ('membership_plan','membership_enrollment') ORDER BY audit_id`)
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
 const today=new Date().toISOString().slice(0,10);
 const day=n=>new Date(Date.parse(today+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
 const person=async(firstName,changes={},actor=owner)=>(await actor('/api/crm/people',
  {firstName,lastName:'Local',displayName:firstName+' Local',status:'active',...changes},201)).party.partyId;
 const ada=await person('Ada'),bea=await person('Bea'),cal=await person('Cal'),dia=await person('Dia');
 const inactive=await person('Inactive',{status:'inactive'}),deceased=await person('Deceased',{isDeceased:true});
 const outside=await person('Other',{},foreign);
 const {party:{partyId:org}}=await owner('/api/crm/organizations',{legalName:'Local group',displayName:'Local group'},201);
 const first=plan();

 await t.test('no viewer or helper access, and only administrators may maintain plans',async()=>{
  assert.deepEqual(await staff(plans),{plans:[],page:1,hasMore:false});
  assert.deepEqual(await staff(enrollments),{enrollments:[],asOf:today,page:1,hasMore:false});
  for(const actor of [viewer,helper]){
   await actor(plans,undefined,403);
   await actor(enrollments,undefined,403);
   await actor(plans,first,403);
  }
  await staff(plans,first,403);
  await owner(plans,first,403,'POST',{'X-CSRF-Token':'invalid'});
  for(const fields of [{name:' '},{active:false},{description:'x'.repeat(501)},{price:0},{months:3},{expectedVersion:1}]){
   await owner(plans,{...first,...fields},400);
  }
  await staff(plans+'?page=0',undefined,400);
  await staff(enrollments+'?access=true',undefined,400);
  assert.deepEqual(await ledger(),{plans:[],terms:[],requests:[],audit:[]});
 });

 const creations=await Promise.all([owner(plans,first),owner(plans,first)]);
 const {planId}=creations[0],planPath=plans+'/'+planId;
 const enroll=(partyId,start,end,changes={})=>({...key(),partyId,partyVersion:1,planId,planVersion:1,startsOn:day(start),endsOn:day(end),reason,...changes});
 const renew=(expectedVersion,end,planVersion=1,partyVersion=1)=>({...key(),expectedVersion,planVersion,partyVersion,endsOn:day(end),reason});
 const input=enroll(ada,-10,0);
 await t.test('active plan names are unique ignoring case, receipt edits fail, and party or plan references stay local',async()=>{
  pair(creations,{requestId:first.requestId,planId,version:1,active:true,replayed:false});
  await owner(plans,plan(0,{name:fields.name.toUpperCase()}),409);
  await owner(plans,{...first,name:'Another'},409);
  await owner(planPath,plan(1),409);
  await owner(planPath,plan(2,{name:'Stale version'}),409);
  await owner(enrollments,{...input,requestId:first.requestId},409);
  await foreign(planPath,plan(1),404);
  await foreign(enrollments,{...input,partyId:outside},404);
  await owner(enrollments,{...input,partyId:outside},404);
  await staff(enrollments,{...input,planId:randomUUID()},404);
  for(const partyId of [inactive,deceased])await staff(enrollments,{...input,partyId},409);
  for(const changes of [{partyVersion:2},{planVersion:2}])await staff(enrollments,{...input,...changes},409);
  for(const changes of [{startsOn:'2025-02-29'},{startsOn:'0000-01-01'},{startsOn:day(1)},{endsOn:'2025-04-31'},
   {reason:' '},{reason:'Two\nlines'},{amountCents:500},{automaticRenewal:true},{access:true}]){
   await staff(enrollments,{...input,...changes},400);
  }
  for(const actor of [viewer,helper])await actor(enrollments,input,403);
  await staff(enrollments,input,403,'POST',{'X-CSRF-Token':'invalid'});
  assert.deepEqual((await ledger()).terms,[]);
 });
 const enrolled=await Promise.all([staff(enrollments,input),staff(enrollments,input)]);
 const {enrollmentId}=enrolled[0],path=entry(enrollmentId),extend=path+'/renew',stop=path+'/cancel';
 const state=async(id,status,access,version)=>{
  const data=await staff(entry(id));
  assert.equal(data.asOf,today);
  const r=data.enrollment;
  assert.deepEqual([r.enrollmentId,r.status,r.access,r.version],[id,status,access,version]);
  return data;
 };
 await t.test('inclusive end grants access today, exact retries do not duplicate and foreign sessions cannot inspect or change terms',async()=>{
  pair(enrolled,outcome(input,enrollmentId,1,'enroll'));
  const result=await state(enrollmentId,'active',true,1);
  assert.deepEqual(result.enrollment,{planId,planVersion:1,planName:fields.name,partyId:ada,partyName:'Ada Local',
   partyVersion:1,partyActive:true,renewalRequested:false,enrollmentId,startsOn:day(-10),endsOn:today,cancelledOn:null,version:1,status:'active',access:true,graceDays:0,dueOn:null});
  assert.deepEqual(result.events,[{version:1,action:'enroll',planVersion:1,planName:fields.name,startsOn:day(-10),
   endsOn:today,reason,actorIdentityId:a.staff.identityId,at:new Date(result.events[0].at).toISOString()}]);
  await foreign(path,undefined,404);
  await foreign(extend,renew(1,10),404);
  await foreign(stop,cancel(1),404);
  assert.deepEqual((await foreign(enrollments)).enrollments,[]);
  for(const actor of [viewer,helper]){
   await actor(path,undefined,403);
   await actor(extend,renew(1,10),403);
   await actor(stop,cancel(1),403);
  }
  await owner(enrollments,input,409);
  await staff(enrollments,{...input,reason:'New reference'},409);
  await staff(enrollments,enroll(ada,0,10),409);
  await staff(extend,renew(1,0),409);
  await staff(extend,{...renew(1,5),startsOn:day(2)},400);
  await staff(extend,renew(2,5),409);
  await staff(stop,cancel(2),409);
 });
 const {membershipId}=await grantMembership({tenantId,identityId:b.owner.identityId,role:'admin'});
 await foreign('/api/auth/tenant',{membershipId});
 const admin=foreign,baseline=await effects();
 const revised={...fields,name:'Updated program'};
 const edit=plan(1,revised);
 const renewal=renew(1,15,2);
 await t.test('plan edits retain original terms, and renewal requires the current plan and party versions',async()=>{
  await admin(plans,first,409);
  await staff(planPath,edit,403);
  assert.deepEqual(await admin(planPath,edit),{requestId:edit.requestId,planId,version:2,active:true,replayed:false});
  assert.deepEqual((await staff(plans)).plans,[{planId,version:2,...revised}]);
  const result=await state(enrollmentId,'active',true,1);
  assert.equal(result.enrollment.planName,fields.name);
  await staff(extend,renew(1,15,1),409);
  await staff(extend,renew(1,15,2,2),409);
  await staff(enrollments,enroll(bea,0,0),409);
 });
 await t.test('failed audit leaves the existing term untouched and the exact request can be retried',async()=>{
  const before=await ledger(),current=await staff(path);
  try{
   await privileged(`CREATE FUNCTION fail_term_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action='membership.renewed' THEN RAISE EXCEPTION 'Synthetic audit outage'; END IF; RETURN NEW; END $$`);
   await privileged('CREATE TRIGGER fail_term_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION fail_term_audit()');
   const failure=await staff(extend,renewal,null);
   assert.ok([500,503].includes(failure.status),JSON.stringify(failure));
   assert.deepEqual(await ledger(),before);
   assert.deepEqual(await staff(path),current);
  }finally{
   await privileged('DROP TRIGGER IF EXISTS fail_term_audit ON wimblo_platform.sensitive_audit');
   await privileged('DROP FUNCTION IF EXISTS fail_term_audit()');
  }
 });
 const receipt=outcome(renewal,enrollmentId,2,'renew');
 await t.test('renewal starts tomorrow and extends continuous coverage without revising the original plan name',async()=>{
  assert.deepEqual(await staff(extend,renewal),receipt);
  assert.deepEqual(await staff(extend,renewal),{...receipt,replayed:true});
  const {enrollment,events}=await state(enrollmentId,'active',true,2);
  assert.equal(enrollment.startsOn,day(-10));
  assert.equal(enrollment.endsOn,day(15));
  assert.equal(enrollment.planName,revised.name);
  assert.deepEqual(events.map(e=>[e.action,e.startsOn,e.endsOn,e.planVersion,e.planName]),
   [['renew',day(1),day(15),2,revised.name],['enroll',day(-10),today,1,fields.name]]);
  await staff(extend,renew(1,20,2),409);
  await staff(enrollments,enroll(ada,15,20,{planVersion:2}),409);
  assert.deepEqual(await staff(enrollments,input),{...outcome(input,enrollmentId,1,'enroll'),replayed:true});
 });

 const enrollAt=(partyId,start,end,planVersion=2)=>enroll(partyId,start,end,{planVersion});
 await t.test('independent enrollments racing on the same inclusive day produce one term, and adjacent coverage remains possible',async()=>{
  const competing=[enrollAt(bea,0,0),enrollAt(bea,0,0)];
  const race=await Promise.all([owner(enrollments,competing[0],null),staff(enrollments,competing[1],null)]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  const winner=race.find(r=>r.status===200).body;
  await state(winner.enrollmentId,'active',true,1);
  const following=await staff(enrollments,enrollAt(bea,1,5));
  await state(following.enrollmentId,'scheduled',false,1);
  await owner(entry(winner.enrollmentId)+'/renew',renew(1,2,2),409);
  const before=await owner(entry(following.enrollmentId)+'/cancel',cancel(1));
  assert.equal(before.action,'cancel');
  const {enrollment:cancelled}=await state(following.enrollmentId,'cancelled',false,2);
  assert.equal(cancelled.cancelledOn,today);
  const replacement=await admin(enrollments,enrollAt(bea,1,5));
  await state(replacement.enrollmentId,'scheduled',false,1);
  assert.notEqual(replacement.enrollmentId,following.enrollmentId);
 });

 await t.test('expired service cannot be cancelled or renewed across a gap, but renewal on the next UTC day is contiguous',async()=>{
  const expired=await staff(enrollments,enrollAt(cal,-15,-2)),expiredPath=entry(expired.enrollmentId);
  await state(expired.enrollmentId,'lapsed',false,1);
  await staff(expiredPath+'/cancel',cancel(1),409);
  await owner(expiredPath+'/renew',renew(1,10,2),409);
  await staff(enrollments,enrollAt(cal,-2,10),409);
  const next=await owner(enrollments,enrollAt(cal,0,10));
  await state(next.enrollmentId,'active',true,1);
  const previous=await owner(enrollments,enrollAt(dia,-5,-1));
  await state(previous.enrollmentId,'lapsed',false,1);
  await staff(entry(previous.enrollmentId)+'/renew',renew(1,0,2));
  const {events}=await state(previous.enrollmentId,'active',true,2);
  assert.deepEqual([events[0].startsOn,events[0].endsOn],[today,today]);
 });

 await t.test('database gates deny viewers, direct overlaps, stale plan references and edits to historical rows',async()=>{
  const prior=await ledger();
  const denied=(op,code='42501')=>assert.rejects(op,e=>e.detail?.pgCode===code);
  for(const table of ['membership_plans','membership_terms','membership_requests']){
   const hidden=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT tenant_id FROM '+table));
   assert.deepEqual(hidden.rows,[]);
   await denied(()=>rows('DELETE FROM '+table+' WHERE tenant_id=$1'));
   await denied(()=>rows('UPDATE '+table+' SET request_id=request_id WHERE tenant_id=$1'));
  }
  const insert=(actor,partyId,planVersion)=>tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT public.wimblo_crm_write_gate(),set_config('wimblo.actor_identity_id',$1,true)",[actor]);
   await db.query(`INSERT INTO membership_terms(tenant_id,enrollment_id,version,action,plan_id,plan_version,party_id,party_version,
    starts_on,ends_on,reason,actor_identity_id,request_id,at)
    VALUES($1,$2,1,'enroll',$3,$4,$5,1,$6::date,$6::date,'Synthetic enrollment',$7,$8,now())`,
    [tenantId,randomUUID(),planId,planVersion,partyId,today,actor,randomUUID()]);
   assert.fail('Invalid direct term was accepted');
  });
  await denied(()=>insert(a.viewer.identityId,org,2));
  await denied(()=>insert(a.owner.identityId,ada,2),'23514');
  await denied(()=>insert(a.owner.identityId,org,1),'23514');
  assert.deepEqual(await ledger(),prior);
 });

 const group=await admin(enrollments,enrollAt(org,-1,30)),groupPath=entry(group.enrollmentId);
 const retired=plan(2,{...revised,active:false});
 await t.test('retiring a plan keeps existing terms accessible but blocks new enrollments and extensions',async()=>{
  await state(group.enrollmentId,'active',true,1);
  const result=await owner(planPath,retired);
  assert.equal(result.active,false);
  assert.equal(result.version,3);
  await owner(enrollments,enrollAt(org,31,45,3),409);
  await staff(extend,renew(2,20,3),409);
  const active=await state(enrollmentId,'active',true,2);
  assert.deepEqual([active.enrollment.planVersion,active.enrollment.planName],[2,revised.name]);
  await state(group.enrollmentId,'active',true,1);
 });

 const removal=cancel(2);
 await t.test('loss of party eligibility immediately removes access and staff can still cancel on the retired plan',async()=>{
  await owner('/api/crm/parties/'+ada,{expectedVersion:1,status:'inactive'},200,'PATCH');
  const paused=await state(enrollmentId,'active',false,2);
  assert.deepEqual([paused.enrollment.partyActive,paused.enrollment.partyVersion],[false,2]);
  const result=await staff(stop,removal);
  assert.deepEqual(result,outcome(removal,enrollmentId,3,'cancel'));
  assert.deepEqual(await staff(stop,removal),{...result,replayed:true});
  const {enrollment,events}=await state(enrollmentId,'cancelled',false,3);
  assert.equal(enrollment.cancelledOn,today);
  assert.deepEqual(events.map(e=>[e.action,e.version,e.startsOn,e.endsOn,e.planVersion]),[
   ['cancel',3,day(1),day(15),2],['renew',2,day(1),day(15),2],['enroll',1,day(-10),today,1]
  ]);
  await staff(stop,cancel(3),409);
  await staff(extend,renew(3,20,3,2),409);
  assert.deepEqual(await staff(extend,renewal),{...receipt,replayed:true});
  await admin(groupPath+'/cancel',cancel(1));
  await state(group.enrollmentId,'cancelled',false,2);
 });

 const reopen=plan(3,revised);
 await t.test('reopening a plan does not restore cancelled access or allow a new record to claim previously served dates',async()=>{
  await admin(planPath,reopen);
  await staff(enrollments,enroll(ada,0,2,{planVersion:4,partyVersion:2}),409);
  await owner('/api/crm/parties/'+ada,{expectedVersion:2,status:'active'},200,'PATCH');
  await state(enrollmentId,'cancelled',false,3);
  await staff(enrollments,enroll(ada,-1,4,{planVersion:4,partyVersion:3}),409);
  await owner(enrollments,enroll(ada,-10,-5,{planVersion:4,partyVersion:3}),409);
  const replacement=await owner(enrollments,enroll(ada,0,4,{planVersion:4,partyVersion:3}));
  assert.notEqual(replacement.enrollmentId,enrollmentId);
  await state(replacement.enrollmentId,'active',true,1);
  const matches=await staff(enrollments+'?q=ADA%20LoCal');
  assert.deepEqual(new Set(matches.enrollments.map(r=>r.enrollmentId)),new Set([replacement.enrollmentId,enrollmentId]));
  assert.deepEqual((await staff(enrollments+'?q=%25')).enrollments,[]);
  assert.deepEqual((await staff(enrollments+'?q=_')).enrollments,[]);
  assert.ok((await staff(enrollments+'?q=UPDATED%20pro')).enrollments.length>=2);
 });

 await t.test('an imported person retains membership history after cancellation and cannot be reversed by an older review',async()=>{
  const csv='external_key,display_name,first_name,last_name\nmember,Imported Local,Imported,Local\n';
  const headers={'Content-Type':'text/csv','X-Entity-Type':'people','X-Source-System':'member-fixture','Idempotency-Key':randomUUID()};
  const {batch}=await owner('/api/crm/imports/preview',csv,201,'POST',headers);
  const imported='/api/crm/imports/'+batch.batchId;
  await owner(imported+'/commit',csv,200,'POST',{...headers,'If-Match':String(batch.version),'X-Source-SHA256':batch.sourceSha256});
  const {review}=await owner(imported+'/reversal/review',{});
  assert.ok(review.reviewedToken);
  const [{target_subject_id:partyId}]=await rows(`SELECT target_subject_id FROM crm_import_source_mappings
   WHERE tenant_id=$1 AND last_batch_id=$2 AND entity_type='people'`,batch.batchId);
  const enrolled=await staff(enrollments,enrollAt(partyId,-1,1,4));
  await staff(entry(enrolled.enrollmentId)+'/cancel',cancel(1));
  const before=await state(enrolled.enrollmentId,'cancelled',false,2);
  await owner(imported+'/reversal/review',{},409);
  await owner(imported+'/reversal/apply',{reviewedToken:review.reviewedToken,reason:'Synthetic batch review'},409,'POST',{'Idempotency-Key':randomUUID()});
  assert.deepEqual(await staff(entry(enrolled.enrollmentId)),before);
  assert.deepEqual(await rows('SELECT status,import_retired_at FROM parties WHERE tenant_id=$1 AND party_id=$2',partyId),
   [{status:'active',import_retired_at:null}]);
 });

 await t.test('plan and member directories page independently with no repeated enrollments or inferred expiry',async()=>{
  const ids=new Set();
  for(let i=1;i<=25;i++){
   const extra=await owner(plans,plan(0,{name:'Series '+i,description:''}));
   const result=await staff(enrollments,enroll(org,0,0,{planId:extra.planId}));
   ids.add(result.enrollmentId);
  }
  const first=await staff(plans),second=await staff(plans+'?page=2');
  assert.deepEqual([first.hasMore,first.plans.length,second.page,second.hasMore,second.plans.length],[true,25,2,false,1]);
  assert.equal(new Set([...first.plans,...second.plans].map(r=>r.planId)).size,26);
  const one=await staff(enrollments+'?q=Local%20group'),two=await staff(enrollments+'?page=2&q=Local%20group');
  assert.deepEqual([one.enrollments.length,one.hasMore,two.enrollments.length,two.hasMore],[25,true,1,false]);
  assert.deepEqual(new Set([...one.enrollments,...two.enrollments].map(r=>r.enrollmentId)),new Set([...ids,group.enrollmentId]));
  assert.deepEqual(await admin(enrollments+'?q=Local%20group'),one);
 });

 await t.test('minimal audits and receipts preserve decisions without granting tenant roles, collecting funds or sending notices',async()=>{
  const data=await ledger(),events=[...data.plans,...data.terms];
  assert.equal(data.requests.length,events.length);
  assert.equal(data.audit.length,events.length);
  const actions={enroll:'membership.enrolled',renew:'membership.renewed',cancel:'membership.cancelled'};
  for(const row of events){
   const request=data.requests.find(r=>r.request_id===row.request_id);
   assert.equal(request.actor_identity_id,row.actor_identity_id);
   const planEvent=!row.enrollment_id;
   const expected=planEvent?{planId:row.plan_id,active:row.active}:{enrollmentId:row.enrollment_id,action:row.action};
   assert.deepEqual(request.result,{requestId:row.request_id,...expected,version:row.version,replayed:false});
   const audit=data.audit.find(r=>r.transaction_key===row.request_id);
   assert.deepEqual(audit,{actor_identity_id:row.actor_identity_id,transaction_key:row.request_id,
    action:planEvent?'membership.plan_saved':actions[row.action],target_type:planEvent?'membership_plan':'membership_enrollment',
    target_id:row.enrollment_id??row.plan_id,details:planEvent?{version:row.version,active:row.active}:
     {version:row.version,planId:row.plan_id,planVersion:row.plan_version}});
  }
  const evidence=JSON.stringify([data.requests,data.audit]);
  for(const privateText of [reason,fields.description,fields.name,revised.name,'Ada Local'])assert.equal(evidence.includes(privateText),false);
  assert.deepEqual(await effects(),baseline);
 });

 await t.test('suspension allows authorized reads but never a mutation or replay',async()=>{
  const modules=createModuleService({tenantPool}),current=(await modules.list(tenantId)).find(m=>m.code==='membership');
  const before=await ledger(),history=await staff(path),listing=await owner(plans);
  await modules.suspend({tenantId,code:'membership',expectedVersion:current.version,reason:'Synthetic suspension'});
  const suspended={status:403,body:{error:'Capability is unavailable for this action.',code:'MODULE_UNAVAILABLE',module:'membership',state:'suspended'}};
  await staff(stop,removal,suspended);
  await admin(planPath,reopen,suspended);
  await staff(enrollments,enrollAt(org,0,1,4),suspended);
  assert.deepEqual(await owner(path),history);
  assert.deepEqual(await staff(plans),listing);
  assert.deepEqual(await ledger(),before);
 });
});
