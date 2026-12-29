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

const queues='/api/service/queues',cases='/api/service/cases';
const key=()=>({requestId:randomUUID()});
const queueFields={name:'Local intake',description:'Private routing notes',active:true};
const queue=(expectedVersion=0,changes={})=>({...key(),expectedVersion,...queueFields,...changes});
const reason='Private handling reference',subject='Delivery question_18%';
const update=(expectedVersion,fields={})=>({...key(),expectedVersion,reason,...fields});
const assign=(expectedVersion,ownerIdentityId)=>update(expectedVersion,{ownerIdentityId});
const move=(expectedVersion,queueId,queueVersion=1)=>update(expectedVersion,{queueId,queueVersion});
const item=id=>cases+'/'+id;
const receipt=(caseId,body,action)=>({caseId,version:(body.expectedVersion??0)+1,action,requestId:body.requestId,replayed:false});
const duplicate=(responses,expected)=>{
 assert.deepEqual(responses.find(r=>!r.replayed),expected);
 assert.deepEqual(responses.find(r=>r.replayed),{...expected,replayed:true});
};

test('Service queues, CRM case intake and retained routing history through HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool,grantMembership,database,restartWeb}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeService:true,includeStaff:true,includeHelper:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,helper,foreign]=await Promise.all([a.owner,a.staff,a.viewer,a.helper,b.owner].map(user=>login(t,origin,user)));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const local=localDatabaseUrl();local.pathname='/'+database;
 const fixture=createPostgresPool({connectionString:local.toString(),max:1,acquireAttempts:1});
 t.after(()=>fixture.end());
 const privileged=(sql,...args)=>fixture.withAdminSession(db=>db.query(sql,args));
 const ledger=async()=>({
  queues:await rows('SELECT * FROM service_queues WHERE tenant_id=$1 ORDER BY queue_id,version'),
  cases:await rows('SELECT * FROM service_cases WHERE tenant_id=$1 ORDER BY case_id,version'),
  requests:await rows('SELECT * FROM service_requests WHERE tenant_id=$1 ORDER BY request_id'),
  audit:await rows(`SELECT transaction_key,actor_identity_id,action,target_type,target_id,details FROM wimblo_platform.sensitive_audit
   WHERE tenant_id=$1 AND target_type IN ('service_queue','service_case') ORDER BY audit_id`)
 });
 const effects=()=>rows(`SELECT
  (SELECT count(*) FROM wimblo_platform.durable_jobs WHERE tenant_id=$1) AS jobs,
  (SELECT count(*) FROM crm_notices WHERE tenant_id=$1) AS notices,
  (SELECT count(*) FROM crm_tasks WHERE tenant_id=$1) AS tasks,
  (SELECT count(*) FROM fundraising_gifts WHERE tenant_id=$1) AS gifts`);
 const person=async(name,fields={},actor=owner)=>(await actor('/api/crm/people',
  {firstName:name,lastName:'Local',displayName:name+' Local',status:'active',...fields},201)).party.partyId;
 const ada=await person('Ada'),bea=await person('Bea'),inactive=await person('Dormant',{status:'inactive'});
 const deceased=await person('Deceased',{isDeceased:true}),outside=await person('Other',{},foreign);
 const {party:{partyId:org}}=await owner('/api/crm/organizations',{legalName:'Local group',displayName:'Local group'},201);
 const baseline=await effects(),first=queue();
 await t.test('viewer and helper sessions have no service access, staff can read but cannot administer queues',async()=>{
  assert.deepEqual(await staff(queues),{queues:[],page:1,hasMore:false});
  assert.deepEqual(await staff(cases),{cases:[],page:1,hasMore:false});
  for(const actor of [viewer,helper]){
   await actor(queues,undefined,403);
   await actor(cases,undefined,403);
   await actor(queues,first,403);
  }
  await staff(queues,first,403);
  await owner(queues,first,403,'POST',{'X-CSRF-Token':'invalid'});
  for(const bad of [{name:' '},{active:false},{name:'x'.repeat(121)},{description:'x'.repeat(501)},{priority:true}]){
   await owner(queues,{...first,...bad},400);
  }
  for(const query of ['owner=all','status=pending','queueId=invalid','page=0','unknown=1'])await staff(cases+'?'+query,undefined,400);
  assert.deepEqual(await ledger(),{queues:[],cases:[],requests:[],audit:[]});
 });

 const initialQueues=await Promise.all([owner(queues,first),owner(queues,first)]);
 const {queueId}=initialQueues[0],queuePath=queues+'/'+queueId;
 const destination='Local resolution',otherQueue=await owner(queues,queue(0,{name:destination}));
 const next=otherQueue.queueId;
 const create=(partyId,fields={})=>({...key(),partyId,partyVersion:1,queueId,queueVersion:1,subject,reason,...fields});
 const input=create(ada);
 await t.test('duplicate queues, invalid parties, stale sources, forged ownership and foreign references fail atomically',async()=>{
  duplicate(initialQueues,{requestId:first.requestId,queueId,version:1,active:true,replayed:false});
  await owner(queues,queue(0,{name:queueFields.name.toUpperCase()}),409);
  await owner(queuePath,queue(1),409);
  await owner(queuePath,queue(2,{name:'Stale'}),409);
  await staff(queuePath,queue(1,{active:false}),403);
  await foreign(queuePath,queue(1,{active:false}),404);
  await foreign(cases,create(outside),404);
  await staff(cases,create(outside),404);
  await owner(cases,create(ada,{queueId:randomUUID()}),404);
  for(const id of [inactive,deceased])await staff(cases,create(id),409);
  await staff(cases,create(ada,{queueVersion:2}),409);
  await staff(cases,create(ada,{partyVersion:2}),409);
  await staff(cases,input,403,'POST',{'X-CSRF-Token':'invalid'});
  for(const bad of [{subject:''},{subject:'x'.repeat(161)},{reason:' '},{reason:'two\nlines'},
   {ownerIdentityId:a.staff.identityId},{status:'closed'},{send:true}]){
   await staff(cases,{...input,...bad},400);
  }
  for(const actor of [viewer,helper])await actor(cases,input,403);
  assert.deepEqual((await ledger()).cases,[]);
 });

 const opened=await Promise.all([staff(cases,input),staff(cases,input)]);
 const {caseId}=opened[0],path=item(caseId);
 const change=(action,body,expected=200,actor=staff)=>actor(path+'/'+action,body,expected);
 const state=async(version,status,ownerIdentityId,queue,active=true)=>{
  const data=await staff(path),record=data.case;
  assert.deepEqual([record.caseId,record.version,record.status,record.ownerIdentityId,record.queueId,record.queueActive],
   [caseId,version,status,ownerIdentityId,queue,active]);
  assert.equal(data.events[0].version,version);
  assert.equal(record.updatedAt,data.events[0].at);
  assert.equal(record.updatedAt,new Date(record.updatedAt).toISOString());
  return data;
 };
 const filter=async(query,actor=staff)=>(await actor(cases+'?'+query)).cases.map(r=>r.caseId);
 await t.test('intake is open and unassigned with a private actor-bound receipt and one immutable event',async()=>{
  duplicate(opened,receipt(caseId,input,'create'));
  const result=await state(1,'open',null,queueId);
  const {updatedAt}=result.case;
  assert.deepEqual(result.case,{caseId,subject,version:1,partyId:ada,partyName:'Ada Local',partyActive:true,queueId,queueName:queueFields.name,
   queueVersion:1,queueActive:true,status:'open',ownerIdentityId:null,ownerActive:false,updatedAt,dueAt:null,escalated:false,overdue:false});
  assert.deepEqual(result.events,[{version:1,action:'create',queueId,queueVersion:1,queueName:queueFields.name,
   status:'open',ownerIdentityId:null,dueAt:null,escalated:false,reason,actorIdentityId:a.staff.identityId,at:updatedAt}]);
  await owner(cases,input,409);
  await staff(cases,{...input,subject:'Different'},409);
  await foreign(path,undefined,404);
  await foreign(path+'/close',update(1),404);
  for(const actor of [helper,viewer]){
   await actor(path,undefined,403);
   await actor(path+'/wait',update(1),403);
  }
  assert.deepEqual(await filter('q=ada%20LOCAL&owner=unassigned&status=open&queueId='+queueId),[caseId]);
  assert.deepEqual(await filter('owner=mine'),[]);
  assert.deepEqual(await filter('queueId='+next),[]);
  for(const id of [a.viewer.identityId,a.helper.identityId,b.owner.identityId,randomUUID()])await change('assign',assign(1,id),409);
  await change('assign',assign(1,null),409);
  await change('move',move(1,queueId),409);
  await change('move',move(1,next,2),409);
  await change('move',move(1,randomUUID()),404);
  await change('resume',update(1),409);
  await change('reopen',update(1),409);
  await change('close',update(2),409);
 });
 const {membershipId}=await grantMembership({tenantId,identityId:b.owner.identityId,role:'admin'});
 await foreign('/api/auth/tenant',{membershipId});
 const admin=foreign;
 const assignment=assign(1,a.staff.identityId);
 await t.test('audit failure rolls back assignment, case history and receipt before exact retry',async()=>{
  const before=await ledger(),old=await owner(path);
  try{
   await privileged(`CREATE FUNCTION fail_service_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action='service.case_assigned' THEN RAISE EXCEPTION 'Synthetic audit outage'; END IF; RETURN NEW; END $$`);
   await privileged('CREATE TRIGGER fail_service_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION fail_service_audit()');
   const failure=await change('assign',assignment,null);
   assert.ok([500,503].includes(failure.status),JSON.stringify(failure));
   assert.deepEqual(await ledger(),before);
   assert.deepEqual(await owner(path),old);
  }finally{
   await privileged('DROP TRIGGER IF EXISTS fail_service_audit ON wimblo_platform.sensitive_audit');
   await privileged('DROP FUNCTION IF EXISTS fail_service_audit()');
  }
 });
 const assigned=receipt(caseId,assignment,'assign');
 await t.test('recreating the HTTPS listener and pools preserves sessions, history and exact receipts after a lost reply',async()=>{
  assert.deepEqual(await change('assign',assignment),assigned);
  const stored=await state(2,'open',a.staff.identityId,queueId),before=await ledger();
  assert.equal(stored.case.ownerActive,true);
  await restartWeb();
  assert.deepEqual(await staff(path),stored);
  assert.deepEqual(await admin(path),stored);
  assert.deepEqual(await staff(cases,input),{...receipt(caseId,input,'create'),replayed:true});
  assert.deepEqual(await change('assign',assignment),{...assigned,replayed:true});
  await change('assign',assignment,409,owner);
  await viewer(path,undefined,403);
  await helper(path,undefined,403);
  assert.deepEqual(await ledger(),before);
  assert.deepEqual(await filter('owner=mine'),[caseId]);
  assert.deepEqual(await filter('owner=mine',owner),[]);
  await change('assign',assign(2,a.staff.identityId),409);
  await change('wait',update(2));
  await state(3,'waiting',a.staff.identityId,queueId);
  assert.deepEqual(await filter('status=waiting&owner=mine'),[caseId]);
  await change('wait',update(3),409);
 });

 const rename='New intake name';
 await t.test('a retired queue keeps historical names and existing cases can still be managed and moved out',async()=>{
  await admin(queuePath,queue(1,{name:rename}));
  await owner(queuePath,queue(2,{name:rename,active:false}));
  const data=await state(3,'waiting',a.staff.identityId,queueId,false);
  assert.deepEqual([data.case.queueName,data.case.queueVersion],[rename,3]);
  assert.deepEqual(data.events.map(e=>e.queueName),Array(3).fill(queueFields.name));
  await staff(cases,create(bea,{queueVersion:3}),409);
  await change('assign',assign(3,null));
  await change('close',update(4));
  await state(5,'closed',null,queueId,false);
  for(const [action,body] of [['assign',assign(5,a.staff.identityId)],['move',move(5,next)],['wait',update(5)],['resume',update(5)],['close',update(5)]]){
   await change(action,body,409);
  }
  await change('reopen',update(5));
  await change('move',move(6,next));
  const moved=await state(7,'open',null,next);
  assert.deepEqual(moved.events.map(e=>[e.version,e.queueName,e.queueVersion]),
   [[7,destination,1],[6,rename,3],[5,rename,3],[4,rename,3],[3,queueFields.name,1],[2,queueFields.name,1],[1,queueFields.name,1]]);
  await change('move',move(7,queueId,3),409);
  await owner(queuePath,queue(3,{name:rename}));
  await change('move',move(7,queueId,3),409);
  await change('move',move(7,queueId,4));
  await state(8,'open',null,queueId);
 });

 await t.test('competing changes on the same case cannot overwrite the winner or duplicate an event',async()=>{
  const choices=[assign(8,a.owner.identityId),assign(8,b.owner.identityId)];
  const outcomes=await Promise.all([owner(path+'/assign',choices[0],null),staff(path+'/assign',choices[1],null)]);
  assert.deepEqual(outcomes.map(r=>r.status).sort(),[200,409]);
  const i=outcomes.findIndex(r=>r.status===200),winner=choices[i];
  assert.deepEqual(outcomes[i].body,receipt(caseId,winner,'assign'));
  const history=await state(9,'open',winner.ownerIdentityId,queueId);
  assert.equal(history.events.length,9);
  if(i===0)await change('assign',assign(9,b.owner.identityId));
  assert.deepEqual(await filter('owner=mine',admin),[caseId]);
 });

 await t.test('role changes never transfer a case, hide stale ownership or authorize a new assignment to an ineligible person',async()=>{
  const version=(await staff(path)).case.version;
  const changed=await privileged(`UPDATE wimblo_platform.memberships SET role='viewer',version=version+1
   WHERE tenant_id=$1 AND identity_id=$2`,tenantId,b.owner.identityId);
  assert.equal(changed.rowCount,1);
  await admin(path,undefined,401);
  const data=await state(version,'open',b.owner.identityId,queueId);
  assert.equal(data.case.ownerActive,false);
  await change('assign',assign(version,b.owner.identityId),409);
  await change('assign',assign(version,null));
  await change('assign',assign(version+1,b.owner.identityId),409);
  await change('wait',update(version+1));
  await change('resume',update(version+2));
  await change('assign',assign(version+3,a.staff.identityId));
  await state(version+4,'open',a.staff.identityId,queueId);
  assert.deepEqual(await change('assign',assignment),{...assigned,replayed:true});
 });

 await t.test('tenant SQL rejects immutable edits, role bypass, invalid transitions and stale routing',async()=>{
  const before=await ledger(),current=(await owner(path)).case;
  const denied=(op,code='42501')=>assert.rejects(op,e=>e.detail?.pgCode===code);
  for(const table of ['service_queues','service_cases','service_requests']){
   const hidden=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT tenant_id FROM '+table));
   assert.deepEqual(hidden.rows,[]);
   await denied(()=>rows('DELETE FROM '+table+' WHERE tenant_id=$1'));
   await denied(()=>rows('UPDATE '+table+' SET request_id=request_id WHERE tenant_id=$1'));
  }
  const raw=(actor,action,ownerId,queueVersion=4)=>tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT public.wimblo_crm_write_gate(),set_config('wimblo.actor_identity_id',$1,true)",[actor]);
   await db.query(`INSERT INTO service_cases
    (tenant_id,case_id,version,action,queue_id,queue_version,party_id,party_version,subject,status,owner_identity_id,reason,actor_identity_id,request_id,at)
    VALUES($1,$2,$3,$4,$5,$6,$7,1,$8,'open',$9,$10,$11,$12,date_trunc('milliseconds',transaction_timestamp()))`,
    [tenantId,caseId,current.version+1,action,queueId,queueVersion,ada,subject,ownerId,reason,actor,randomUUID()]);
   assert.fail('Direct case mutation bypassed the service transition guard');
  });
  await denied(()=>raw(a.viewer.identityId,'assign',null));
  await denied(()=>raw(a.staff.identityId,'assign',a.helper.identityId),'23514');
  await denied(()=>raw(a.staff.identityId,'assign',null,2),'23514');
  await denied(()=>raw(a.staff.identityId,'reopen',a.staff.identityId),'23514');
  assert.deepEqual(await ledger(),before);
 });

 await t.test('long histories retain all events and inactive CRM records can be closed without being reopened',async()=>{
  let version=(await staff(path)).case.version;
  for(let i=0;i<8;i++){
   await change('wait',update(version++));
   await change('resume',update(version++));
  }
  await owner('/api/crm/parties/'+ada,{status:'inactive',expectedVersion:1},200,'PATCH');
  assert.equal((await staff(path)).case.partyActive,false);
  await change('close',update(version++));
  await change('reopen',update(version),409);
  const latest=await state(version,'closed',a.staff.identityId,queueId),oldest=await owner(path+'?page=2');
  assert.deepEqual([latest.events.length,latest.hasMore,oldest.page,oldest.hasMore],[25,true,2,false]);
  assert.deepEqual([...latest.events,...oldest.events].map(e=>e.version),Array.from({length:version},(_,i)=>version-i));
  assert.deepEqual(await filter('q=%25&status=closed&owner=mine'),[caseId]);
  assert.deepEqual(await staff(cases,input),{...receipt(caseId,input,'create'),replayed:true});
 });

 const newCase=(partyId,subject)=>staff(cases,create(partyId,{subject,queueVersion:4}));
 await t.test('service history never holds a merge back, and a review made before the case was opened still stands',async()=>{
  const left=await person('Duplicate'),right=await person('Duplicate');
  const inspect=(sourcePartyId,targetPartyId)=>owner('/api/crm/merges/preview',{sourcePartyId,targetPartyId,sourceVersion:1,targetVersion:1});
  const prior=await inspect(left,right);
  assert.equal(prior.eligible,true);
  const created=await newCase(left,'Linked to a CRM record');
  await staff(item(created.caseId)+'/close',update(1));
  for(const review of [await inspect(left,right),await inspect(right,left)]){
   assert.equal(review.eligible,true);
   assert.ok(!JSON.stringify(review).includes(created.caseId),'the merge review never reveals a case');
  }
  const kept=await staff(item(created.caseId));
  assert.deepEqual([kept.case.partyId,kept.case.personPartyId,kept.case.status],[left,undefined,'closed']);
  await owner('/api/crm/merges',{reviewedToken:prior.reviewedToken,reason:'Review synthetic duplicate pair'},200,'POST',{'Idempotency-Key':randomUUID()});
  // The case keeps the record it was opened on and is shown under the person who was kept.
  const after=await staff(item(created.caseId));
  assert.deepEqual([after.case.partyId,after.case.personPartyId,after.case.status],[left,right,'closed']);
 });

 await t.test('an imported party remains protected from reversal after case closure',async()=>{
  const csv='external_key,display_name,first_name,last_name\nservice,Imported Local,Imported,Local\n';
  const headers={'Content-Type':'text/csv','X-Entity-Type':'people','X-Source-System':'service-fixture','Idempotency-Key':randomUUID()};
  const {batch}=await owner('/api/crm/imports/preview',csv,201,'POST',headers);
  const imported='/api/crm/imports/'+batch.batchId;
  await owner(imported+'/commit',csv,200,'POST',{...headers,'If-Match':String(batch.version),'X-Source-SHA256':batch.sourceSha256});
  const {review}=await owner(imported+'/reversal/review',{});
  assert.ok(review.reviewedToken);
  const [{target_subject_id:partyId}]=await rows(`SELECT target_subject_id FROM crm_import_source_mappings
   WHERE tenant_id=$1 AND last_batch_id=$2 AND entity_type='people'`,batch.batchId);
  const created=await newCase(partyId,'Imported case');
  await staff(item(created.caseId)+'/close',update(1));
  const before=await staff(item(created.caseId));
  await owner(imported+'/reversal/review',{},409);
  await owner(imported+'/reversal/apply',{reviewedToken:review.reviewedToken,reason:'Synthetic batch review'},409,'POST',{'Idempotency-Key':randomUUID()});
  assert.deepEqual(await staff(item(created.caseId)),before);
  assert.deepEqual(await rows('SELECT status,import_retired_at FROM parties WHERE tenant_id=$1 AND party_id=$2',partyId),
   [{status:'active',import_retired_at:null}]);
 });

 await t.test('organization and person case filters are literal, combined and stable across pages',async()=>{
  const ids=new Set();
  for(let i=0;i<26;i++)ids.add((await newCase(org,'Group reference '+i)).caseId);
  const query='?q=local%20GROUP&queueId='+queueId+'&status=open&owner=unassigned';
  const first=await staff(cases+query),second=await staff(cases+query+'&page=2');
  assert.deepEqual([first.page,first.hasMore,first.cases.length,second.page,second.hasMore,second.cases.length],[1,true,25,2,false,1]);
  assert.deepEqual(new Set([...first.cases,...second.cases].map(r=>r.caseId)),ids);
  assert.deepEqual(await owner(cases+query),first);
  assert.deepEqual(await filter('q=%25'),[caseId]);
  assert.deepEqual(await filter('q=_'),[caseId]);
  assert.deepEqual(await filter('status=waiting'),[]);
  assert.deepEqual(await filter('q=GROUP&owner=mine'),[]);
  for(let i=1;i<=24;i++)await owner(queues,queue(0,{name:'Extra queue '+i,description:''}));
  const one=await staff(queues),two=await staff(queues+'?page=2');
  assert.deepEqual([one.queues.length,one.hasMore,two.queues.length,two.hasMore],[25,true,1,false]);
  assert.equal(new Set([...one.queues,...two.queues].map(r=>r.queueId)).size,26);
 });

 await t.test('each queue or case revision carries a single private receipt and audit without outbound work',async()=>{
  const data=await ledger(),events=[...data.queues,...data.cases];
  assert.equal(data.requests.length,events.length);
  assert.equal(data.audit.length,events.length);
  const actions={create:'created',assign:'assigned',move:'moved',wait:'waiting',resume:'resumed',close:'closed',reopen:'reopened'};
  for(const row of events){
   const request=data.requests.find(r=>r.request_id===row.request_id),queueEvent=!row.case_id;
   assert.equal(request.actor_identity_id,row.actor_identity_id);
   const fields=queueEvent?{queueId:row.queue_id,active:row.active}:{caseId:row.case_id,action:row.action};
   assert.deepEqual(request.result,{requestId:row.request_id,...fields,version:row.version,replayed:false});
   const audit=data.audit.find(r=>r.transaction_key===row.request_id);
   assert.deepEqual(audit,{actor_identity_id:row.actor_identity_id,transaction_key:row.request_id,
    action:queueEvent?'service.queue_saved':'service.case_'+actions[row.action],target_type:queueEvent?'service_queue':'service_case',
    target_id:row.case_id??row.queue_id,details:queueEvent?{version:row.version,active:row.active}:
     {version:row.version,queueId:row.queue_id,queueVersion:row.queue_version,status:row.status}});
  }
  const evidence=JSON.stringify([data.requests,data.audit]);
  for(const secret of [reason,subject,ada,'Ada Local',queueFields.name,queueFields.description])assert.equal(evidence.includes(secret),false);
  assert.deepEqual(await effects(),baseline);
 });

 await t.test('suspension keeps authorized history visible but blocks fresh actions and old successful commands',async()=>{
  const modules=createModuleService({tenantPool}),current=(await modules.list(tenantId)).find(m=>m.code==='service');
  const before=await ledger(),history=await staff(path),listing=await staff(cases);
  await modules.suspend({tenantId,code:'service',expectedVersion:current.version,reason:'Synthetic suspension'});
  const suspended={status:403,body:{error:'Capability is unavailable for this action.',code:'MODULE_UNAVAILABLE',module:'service',state:'suspended'}};
  await staff(cases,input,suspended);
  await owner(queues,first,suspended);
  await change('assign',assignment,suspended);
  await staff(cases,create(bea,{queueVersion:4}),suspended);
  assert.deepEqual(await owner(path),history);
  assert.deepEqual(await staff(cases),listing);
  assert.deepEqual(await ledger(),before);
 });
});
