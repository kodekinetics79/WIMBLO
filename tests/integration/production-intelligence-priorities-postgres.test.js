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
  if(expected!==null)assert.equal(status,expected,method+' '+url.split('?')[0]);
  if(status>=400&&status<500)assert.deepEqual(body,{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'});
  if(url==='/api/auth/tenant'&&status===200)csrfToken=body.csrfToken;
  return expected===null?{status,body}:body;
 };
}

const policy='/api/intelligence/policy',list='/api/intelligence/priorities';
const off={version:0,enabled:false,changedAt:null,provider:'disabled'};
const decision=(expectedVersion,enabled)=>({expectedVersion,enabled,requestId:randomUUID()});
const saved=({requestId,expectedVersion,enabled},replayed=false)=>({requestId,version:expectedVersion+1,enabled,replayed});
const iso=value=>new Date(value).toISOString();
const query=(page,item,patch={},taskId=item.taskId)=>list+'/'+taskId+'?'+new URLSearchParams({
 taskVersion:item.taskVersion,policyVersion:page.policyVersion,proof:item.proof,asOf:page.asOf,...patch
});
function evidence(item,task,at){
 const overdue=task.dueAt<at;
 assert.match(item.proof,/^[0-9a-f]{64}$/);
 assert.deepEqual(item,{taskId:task.taskId,taskVersion:task.version,title:task.title,dueAt:task.dueAt,
  priority:overdue?'overdue':'today',basis:overdue?'past_due':'due_today',proof:item.proof});
}
async function verify(actor,page,task){
 const row=page.items.find(r=>r.taskId===task.taskId);
 assert.ok(row);
 const result=await actor(query(page,row));
 const {verifiedAt,item}=result;
 assert.equal(verifiedAt,iso(verifiedAt));
 assert.ok(verifiedAt>=page.asOf);
 assert.deepEqual(result,{verifiedAt,item,policyVersion:page.policyVersion});
 evidence(item,task,verifiedAt);
 if(verifiedAt!==page.asOf)assert.notEqual(item.proof,row.proof);
 await actor(query({policyVersion:page.policyVersion,asOf:verifiedAt},item));
}

test('Tenant opt-in permits current, personal, read-only Core priorities with time-limited evidence',async t=>{
 const options={includeIntelligence:true,includeSales:true,includeStaff:true,includeHelper:true};
 const {origin,accounts,tenantPool,grantMembership,database,restartWeb}=await createProductionHarness(root,cleanup=>t.after(cleanup),options);
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,helper,foreign]=await Promise.all([a.owner,a.staff,a.viewer,a.helper,b.owner].map(user=>login(t,origin,user)));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const local=localDatabaseUrl();local.pathname='/'+database;
 const pool=createPostgresPool({connectionString:local.toString(),max:1,acquireAttempts:1});
 t.after(()=>pool.end());
 const privileged=(sql,...params)=>pool.withAdminSession(db=>db.query(sql,params));
 const clock=async()=>iso((await privileged("SELECT date_trunc('milliseconds',statement_timestamp()) AS at")).rows[0].at);
 const ledger=async()=>({
  events:await rows('SELECT * FROM intelligence_policy_events WHERE tenant_id=$1 ORDER BY version'),
  requests:await rows('SELECT * FROM intelligence_requests WHERE tenant_id=$1 ORDER BY request_id'),
  audit:await rows(`SELECT transaction_key,actor_identity_id,action,target_id,target_type,details FROM wimblo_platform.sensitive_audit
   WHERE tenant_id=$1 AND action='intelligence.policy_changed' ORDER BY audit_id`)
 });
 const business=async()=>({
  tasks:await rows('SELECT * FROM crm_tasks WHERE tenant_id=$1 ORDER BY task_id'),
  history:await rows('SELECT * FROM crm_task_events WHERE tenant_id=$1 ORDER BY event_id'),
  parties:await rows('SELECT * FROM parties WHERE tenant_id=$1 ORDER BY party_id'),
  contacts:await rows('SELECT * FROM contact_points WHERE tenant_id=$1 ORDER BY contact_id'),
  counts:await rows(`SELECT
   (SELECT count(*) FROM wimblo_platform.durable_jobs WHERE tenant_id=$1) AS jobs,
   (SELECT count(*) FROM crm_notices WHERE tenant_id=$1) AS notices,
   (SELECT count(*) FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action<>'intelligence.policy_changed') AS audits`)
 });
 const person=async actor=>(await actor('/api/crm/people',{firstName:'Private',lastName:'Local',displayName:'Private Local',status:'active'},201)).party.partyId;
 const ada=await person(owner),outside=await person(foreign);
 const create=async(title,dueAt,assignee=a.owner,taskId=randomUUID(),actor=owner,subject=ada)=>
  (await actor('/api/crm/subjects/'+subject+'/tasks',{taskId,title,dueAt,ownerIdentityId:assignee.identityId,details:'Private case evidence'},201)).task;
 const edit=async(task,changes)=>(await owner('/api/crm/tasks/'+task.taskId,{expectedVersion:task.version,...changes},200,'PATCH')).task;
 const now=await clock(),today=now.slice(0,10);
 const past=iso(Date.parse(now)-86400000),later=iso(Date.parse(now)+172800000);
 const late=await create('Review outstanding request',past);
 const active=await edit(await create('Check documents',past),{status:'in_progress'});
 const sameDay=await create('Before midnight',today+'T23:59:59.999Z');
 const staffTask=await create('Staff review',past,a.staff);
 const unowned=await create('Pending assignment',past,a.viewer);
 await create('Undated work',null);
 await create('Later request',later);
 for(const status of ['completed','cancelled'])await edit(await create('Finalized work',past),{status});
 const first=decision(0,true);
 const original=await business();
 await t.test('opt-in defaults off and rejects unauthorized, absent-CSRF, malformed, stale and no-op requests',async()=>{
  for(const actor of [owner,staff,foreign]){
   assert.deepEqual(await actor(policy),off);
   await actor(list,undefined,403);
  }
  for(const actor of [viewer,helper]){
   await actor(policy,undefined,403);
   await actor(list,undefined,403);
  }
  for(const actor of [staff,viewer,helper])await actor(policy,first,403);
  await owner(policy,first,403,'POST',{'X-CSRF-Token':'invalid'});
  for(const patch of [{enabled:1},{enabled:'true'},{enabled:undefined},{expectedVersion:-1},{requestId:'unknown'},
   {provider:'test'},{reason:'extra'},{model:'extra'},{ownerIdentityId:a.staff.identityId}]){
   await owner(policy,{...first,...patch},400);
  }
  await owner(policy+'?enable=true',first,400);
  await owner(policy+'?page=1',undefined,400);
  await owner(policy,decision(0,false),409);
  await owner(policy,decision(1,true),409);
  assert.deepEqual(await ledger(),{events:[],requests:[],audit:[]});
  assert.deepEqual(await business(),original);
 });

 await t.test('audit failure rolls back the decision and same-key retries commit one immutable version',async()=>{
  try{
   await privileged(`CREATE FUNCTION fail_policy_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action='intelligence.policy_changed' THEN RAISE EXCEPTION 'Synthetic audit outage'; END IF; RETURN NEW; END $$`);
   await privileged('CREATE TRIGGER fail_policy_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION fail_policy_audit()');
   const response=await owner(policy,first,null);
   assert.ok([500,503].includes(response.status));
   assert.deepEqual(await ledger(),{events:[],requests:[],audit:[]});
   assert.deepEqual(await owner(policy),off);
  }finally{
   await privileged('DROP TRIGGER IF EXISTS fail_policy_audit ON wimblo_platform.sensitive_audit');
   await privileged('DROP FUNCTION IF EXISTS fail_policy_audit()');
  }
  const replies=await Promise.all([owner(policy,first),owner(policy,first)]);
  assert.deepEqual(replies.find(r=>!r.replayed),saved(first));
  assert.deepEqual(replies.find(r=>r.replayed),saved(first,true));
  const {events,requests,audit}=await ledger();
  assert.deepEqual([events.length,requests.length,audit.length],[1,1,1]);
  const state={version:1,enabled:true,changedAt:iso(events[0].at),provider:'disabled'};
  assert.deepEqual(await staff(policy),state);
  assert.deepEqual(await owner(policy),state);
  assert.deepEqual(await foreign(policy),off);
  await owner(policy,decision(1,true),409);
  await owner(policy,{...first,enabled:false,expectedVersion:1},409);
  assert.deepEqual(await business(),original);
 });

 const initial=await owner(list),mine=initial.items.find(r=>r.taskId===late.taskId);
 const personal=await staff(list),staffProof=personal.items[0];
 await t.test('only the assigned user sees each live deadline, with stable ordering and no extra task or contact data',async()=>{
  const before=await ledger();
  const ordered=[late,active].sort((x,y)=>x.taskId.localeCompare(y.taskId)).concat(sameDay);
  assert.equal(iso(initial.asOf),initial.asOf);
  assert.deepEqual(initial,{asOf:initial.asOf,policyVersion:1,page:1,hasMore:false,items:initial.items});
  assert.deepEqual(initial.items.map(row=>row.taskId),ordered.map(task=>task.taskId));
  assert.deepEqual(personal.items.map(row=>row.taskId),[staffTask.taskId]);
  for(const [index,task] of ordered.entries())evidence(initial.items[index],task,initial.asOf);
  evidence(staffProof,staffTask,personal.asOf);
  await verify(owner,initial,late);
  await verify(staff,personal,staffTask);
  await owner(query(personal,staffProof),undefined,404);
  await staff(query(initial,mine),undefined,404);
  await owner(query(initial,mine,{},unowned.taskId),undefined,404);
  for(const call of [viewer,helper])await call(query(initial,mine),undefined,403);
  assert.deepEqual(await business(),original);
  assert.deepEqual(await ledger(),before);
 });

 await t.test('revalidation rejects malformed evidence, changed observation times and substitution of another owned task',async()=>{
  for(const suffix of ['?page=0','?page=1&page=2','?ownerIdentityId='+a.staff.identityId])await owner(list+suffix,undefined,400);
  await owner(list+'/'+mine.taskId,undefined,400);
  for(const fields of [{proof:'x'},{proof:'A'.repeat(64)},{taskVersion:0},{policyVersion:-1},
   {asOf:initial.asOf.replace('Z','+00:00')},{asOf:'2026-02-30T00:00:00.000Z'},{title:mine.title}]){
   await owner(query(initial,mine,fields),undefined,400);
  }
  for(const fields of [{proof:'0'.repeat(64)},{taskVersion:2},{policyVersion:2},{asOf:later},{asOf:past},
   {asOf:iso(Date.parse(initial.asOf)-1)},{proof:staffProof.proof}]){
   await owner(query(initial,mine,fields),undefined,409);
  }
  await owner(query(initial,mine,{taskVersion:active.version},active.taskId),undefined,409);
  await owner(query(initial,mine,{},randomUUID()),undefined,404);
  assert.deepEqual(await business(),original);
 });

 // The same user owns an identically named task with the same UUID and version
 // in each tenant. Swapping the observation must still fail after a tenant switch.
 const shared=randomUUID();
 const foreignTask=await create('Shared review',past,b.owner,shared,foreign,outside);
 await foreign(policy,first);
 const external=await foreign(list),externalItem=external.items[0];
 const {membershipId}=await grantMembership({tenantId,identityId:b.owner.identityId,role:'admin'});
 await foreign('/api/auth/tenant',{membershipId});
 const admin=foreign;
 const localTask=await create('Shared review',past,b.owner,shared);
 await t.test('an identical task key, actor, version and policy do not authorize another tenant’s evidence',async()=>{
  assert.equal(foreignTask.taskId,localTask.taskId);
  assert.equal(foreignTask.version,localTask.version);
  assert.equal(externalItem.taskId,shared);
  const page=await admin(list);
  assert.deepEqual(page.items.map(r=>r.taskId),[shared]);
  await verify(admin,page,localTask);
  await admin(query(external,externalItem),undefined,409);
  await admin(query(initial,mine),undefined,404);
  await admin(policy,first,409);
 });

 await t.test('a title or status edit invalidates proof, and assignment changes immediately remove the old owner’s access',async()=>{
  const revised=await edit(late,{title:'Check revised request'});
  await owner(query(initial,mine),undefined,409);
  const refreshed=await owner(list),revision=refreshed.items.find(row=>row.taskId===late.taskId);
  await verify(owner,refreshed,revised);
  const transferred=await edit(revised,{ownerIdentityId:a.staff.identityId});
  await owner(query(refreshed,revision),undefined,404);
  assert.equal((await owner(list)).items.some(r=>r.taskId===late.taskId),false);
  const incoming=await staff(list),assigned=incoming.items.find(row=>row.taskId===late.taskId);
  await verify(staff,incoming,transferred);
  await staff(query(refreshed,revision,{taskVersion:assigned.taskVersion}),undefined,409);
  await edit(transferred,{status:'completed'});
  await staff(query(incoming,assigned),undefined,409);
  assert.deepEqual((await staff(list)).items.map(row=>row.taskId),[staffTask.taskId]);
  await edit(sameDay,{dueAt:null});
  await owner(query(initial,initial.items.find(r=>r.taskId===sameDay.taskId)),undefined,409);
 });

 const modules=createModuleService({tenantPool});
 const transition=async(code,method)=>{
  const prior=(await modules.list(tenantId)).find(row=>row.code===code);
  return modules[method]({tenantId,code,expectedVersion:prior.version,reason:'Synthetic access review',dependencyReview:true,exportReview:true});
 };
 await t.test('Sales task facts are omitted and existing proof becomes inaccessible when the source module is disabled',async()=>{
  const pipelineId=randomUUID(),leadId=randomUUID();
  const stages=['Discovery','Won','Lost'].map((name,i)=>({name,stageId:randomUUID(),position:i+1,
   kind:['open','won','lost'][i],probability:[50,100,0][i]}));
  await owner('/api/crm/pipelines/default',{pipelineId,name:'Local pipeline',stages},201);
  await owner('/api/crm/leads',{leadId,partyId:ada,pipelineId,stageId:stages[0].stageId,source:'Referral',
   ownerIdentityId:a.staff.identityId,expectedValueCents:1250,currency:'USD',probability:50,expectedCloseDate:later.slice(0,10)},201);
  const leadTask=await create('Review Sales request',past,a.staff,randomUUID(),owner,leadId);
  const allowed=await staff(list),entry=allowed.items.find(r=>r.taskId===leadTask.taskId);
  await verify(staff,allowed,leadTask);
  await transition('sales','beginRetirement');
  await transition('sales','disable');
  const before=await business();
  const redacted=await staff(list);
  assert.deepEqual(redacted.items.map(r=>r.taskId),[staffTask.taskId]);
  await staff(query(allowed,entry),undefined,404);
  await verify(staff,redacted,staffTask);
  assert.deepEqual(await business(),before);
 });

 await t.test('a verification waiting for the CRM lock rechecks the calendar basis after the deadline',async()=>{
  const start=await clock(),dueAt=iso(Date.parse(start)+3000);
  // At the UTC day boundary a three second deadline can still belong to tomorrow.
  if(start.slice(0,10)!==dueAt.slice(0,10))await privileged("SELECT pg_sleep_until($1::timestamptz)",dueAt);
  const due=start.slice(0,10)===dueAt.slice(0,10)?dueAt:iso(Date.parse(await clock())+3000);
  const task=await create('Time boundary',due),page=await owner(list);
  const row=page.items.find(entry=>entry.taskId===task.taskId);
  assert.equal(row.basis,'due_today');
  let pending,waited;
  try{
   await tenantPool.withTransaction(tenantId,async db=>{
    const {rows:[holder]}=await db.query('SELECT pg_backend_pid() AS pid,public.wimblo_crm_write_gate()');
    pending=owner(query(page,row),undefined,409);
    pending.catch(()=>{});
    await db.query("SELECT pg_sleep_until($1::timestamptz+interval '25 milliseconds')",[due]);
    const {rows:[status]}=await privileged(`SELECT EXISTS(
     SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND state='active'
      AND $1::int=ANY(pg_blocking_pids(pid)) AND query_start<$2::timestamptz
      AND position('wimblo_crm_write_gate' in query)>0
    ) AS waited`,holder.pid,due);
    waited=status.waited;
   });
  }finally{
   if(pending)await Promise.allSettled([pending]);
  }
  await pending;
  assert.equal(waited,true,'The verifier must have been waiting on the fixture before the deadline');
  const current=await owner(list);
  assert.equal(current.items.find(r=>r.taskId===task.taskId).basis,'past_due');
  await verify(owner,current,task);
 });

 await t.test('paginated priorities are sorted by deadline then task UUID, with no persisted suggestions or per-task audit',async()=>{
  const tasks=[staffTask];
  for(let i=0;i<26;i++)tasks.push(await create('Schedule review '+i,iso(Date.parse(past)-(i%3)*60000),a.staff));
  const before=await business(),prior=await ledger();
  const firstPage=await staff(list+'?page=1'),secondPage=await staff(list+'?page=2');
  assert.deepEqual([firstPage.page,firstPage.hasMore,firstPage.items.length,secondPage.page,secondPage.hasMore,secondPage.items.length],
   [1,true,25,2,false,2]);
  const found=[...firstPage.items,...secondPage.items];
  tasks.sort((x,y)=>x.dueAt.localeCompare(y.dueAt)||x.taskId.localeCompare(y.taskId));
  assert.deepEqual(found.map(row=>row.taskId),tasks.map(task=>task.taskId));
  assert.equal(new Set(found.map(row=>row.proof)).size,tasks.length);
  await verify(staff,secondPage,tasks.at(-1));
  assert.deepEqual(await ledger(),prior);
  assert.deepEqual(await business(),before);
 });

 const disable=decision(1,false),enable=decision(2,true);
 await t.test('opt-out immediately revokes list and verification, and replay cannot resurrect policy or earlier evidence',async()=>{
  const page=await owner(list),record=page.items[0],old=query(page,record);
  const before=await business();
  const results=await Promise.all([admin(policy,disable),admin(policy,disable)]);
  assert.deepEqual(results.find(r=>!r.replayed),saved(disable));
  assert.deepEqual(results.find(r=>r.replayed),saved(disable,true));
  await owner(list,undefined,403);
  await staff(list,undefined,403);
  await owner(old,undefined,403);
  assert.deepEqual(await owner(policy,first),saved(first,true));
  assert.equal((await owner(policy)).enabled,false);
  await owner(policy,decision(1,true),409);
  await owner(list,undefined,403);
  assert.deepEqual(await owner(policy,enable),saved(enable));
  await owner(old,undefined,409);
  await owner(query(page,record,{policyVersion:3}),undefined,409);
  assert.deepEqual(await admin(policy,disable),saved(disable,true));
  assert.equal((await owner(policy)).enabled,true);
  const current=await owner(list);
  assert.equal(current.policyVersion,3);
  await verify(owner,current,active);
  assert.deepEqual(await business(),before);
 });

 await t.test('only policy changes are durable and their receipts and audits survive a restart',async()=>{
  const before=await ledger(),state=await owner(policy);
  await restartWeb();
  assert.deepEqual(await owner(policy),state);
  assert.deepEqual(await owner(policy,enable),saved(enable,true));
  await verify(owner,await owner(list),active);
  assert.deepEqual(await ledger(),before);
  assert.deepEqual([before.events.length,before.requests.length,before.audit.length],[3,3,3]);
  assert.deepEqual(before.events.map(e=>e.request_id),[first,disable,enable].map(cmd=>cmd.requestId));
  for(const row of before.events){
   const {version,enabled}=row;
   const request=before.requests.find(r=>r.request_id===row.request_id);
   assert.equal(row.actor_identity_id,version===2?b.owner.identityId:a.owner.identityId);
   assert.equal(request.actor_identity_id,row.actor_identity_id);
   assert.deepEqual(request.result,{requestId:row.request_id,version,enabled,replayed:false});
   assert.deepEqual(before.audit.find(event=>event.transaction_key===row.request_id),{
    transaction_key:row.request_id,action:'intelligence.policy_changed',actor_identity_id:row.actor_identity_id,
    target_type:'intelligence_policy',target_id:tenantId,details:{version,enabled}
   });
  }
  assert.doesNotMatch(JSON.stringify(before),/Private case|Review outstanding|proof|taskId|dueAt|basis/);
 });

 await t.test('runtime SQL guards isolate decision metadata and reject unauthorized, stale or no-op writes',async()=>{
  const before=await ledger();
  const restricted=(call,code='42501')=>assert.rejects(call,e=>e.detail?.pgCode===code);
  const visible=(table,actor)=>tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
   return (await db.query('SELECT tenant_id FROM '+table)).rows;
  });
  for(const table of ['intelligence_policy_events','intelligence_requests']){
   const other=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT tenant_id FROM '+table));
   assert.deepEqual(other.rows,[{tenant_id:b.tenantId}]);
   assert.equal((await visible(table,a.owner.identityId)).length,3);
   assert.equal((await visible(table,b.owner.identityId)).length,3);
   assert.equal((await visible(table,a.staff.identityId)).length,table==='intelligence_policy_events'?3:0);
   for(const user of [a.helper,a.viewer])assert.deepEqual(await visible(table,user.identityId),[]);
   await restricted(()=>rows('UPDATE '+table+' SET request_id=request_id WHERE tenant_id=$1'));
   await restricted(()=>rows('DELETE FROM '+table+' WHERE tenant_id=$1'));
  }
  const write=(actor,version,enabled)=>tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT public.wimblo_crm_write_gate(),set_config('wimblo.actor_identity_id',$1,true)",[actor]);
   await db.query(`INSERT INTO intelligence_policy_events(tenant_id,version,enabled,actor_identity_id,request_id,at)
    VALUES($1,$2,$3,$4,$5,date_trunc('milliseconds',now()))`,[tenantId,version,enabled,actor,randomUUID()]);
   assert.fail('Invalid policy write was allowed');
  });
  await restricted(()=>write(a.staff.identityId,4,false));
  await restricted(()=>write(a.owner.identityId,5,false),'23514');
  await restricted(()=>write(a.owner.identityId,4,true),'23514');
  assert.deepEqual(await ledger(),before);
 });

 await t.test('a suspended assignee loses access to old evidence without transferring their tasks to the administrator',async()=>{
  const page=await admin(list);
  assert.deepEqual(page.items.map(r=>r.taskId),[localTask.taskId]);
  const changed=await privileged(`UPDATE wimblo_platform.memberships SET status='suspended',version=version+1
   WHERE tenant_id=$1 AND identity_id=$2`,tenantId,b.owner.identityId);
  assert.equal(changed.rowCount,1);
  await admin(query(page,page.items[0]),undefined,401);
  await admin(policy,disable,401);
  assert.equal((await owner(list)).items.some(row=>row.taskId===localTask.taskId),false);
 });

 await t.test('module suspension denies fresh reads, verification and even a prior successful mutation',async()=>{
  const page=await owner(list),before=await ledger();
  await transition('intelligence','suspend');
  for(const actor of [owner,staff]){
   await actor(policy,undefined,403);
   await actor(list,undefined,403);
  }
  await owner(query(page,page.items[0]),undefined,403);
  await owner(policy,enable,{status:403,body:{error:'Capability is unavailable for this action.',code:'MODULE_UNAVAILABLE',
   module:'intelligence',state:'suspended'}});
  assert.deepEqual(await ledger(),before);
 });
});
