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

const overview='/api/service/overview';
const deadline=(version,dueAt)=>update(version,{dueAt});
const zero={open:0,waiting:0,closed:0,unassigned:0,overdue:0,escalated:0,mine:0};
const counts=changes=>({...zero,...changes});
const plusDay=stamp=>new Date(Date.parse(stamp)+86400000).toISOString();

test('Explicit UTC service deadlines, manual escalations and live queue counts through HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool,database,restartWeb}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeService:true,includeStaff:true,includeHelper:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,helper,foreign]=await Promise.all([a.owner,a.staff,a.viewer,a.helper,b.owner].map(user=>login(t,origin,user)));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const local=localDatabaseUrl();local.pathname='/'+database;
 const fixture=createPostgresPool({connectionString:local.toString(),max:1,acquireAttempts:1});
 t.after(()=>fixture.end());
 const privileged=(sql,...args)=>fixture.withAdminSession(db=>db.query(sql,args));
 const ledger=async()=>({
  cases:await rows('SELECT * FROM service_cases WHERE tenant_id=$1 ORDER BY case_id,version'),
  requests:await rows("SELECT * FROM service_requests WHERE tenant_id=$1 AND result ? 'caseId' ORDER BY request_id"),
  audit:await rows(`SELECT transaction_key,actor_identity_id,action,target_type,target_id,details FROM wimblo_platform.sensitive_audit
   WHERE tenant_id=$1 AND target_type='service_case' ORDER BY audit_id`)
 });
 const effects=()=>rows(`SELECT
  (SELECT count(*) FROM wimblo_platform.durable_jobs WHERE tenant_id=$1) AS jobs,
  (SELECT count(*) FROM crm_notices WHERE tenant_id=$1) AS notices,
  (SELECT count(*) FROM crm_tasks WHERE tenant_id=$1) AS tasks`);
 const dashboard=async(actor=staff)=>{
  const {asOf,totals,queues}=await actor(overview);
  assert.equal(new Date(asOf).toISOString(),asOf);
  const sum={...zero};
  for(const row of queues)for(const k of Object.keys(sum))sum[k]+=row[k];
  assert.deepEqual(totals,sum);
  return {asOf,totals,queues};
 };
 const queueBy=(view,id)=>view.queues.find(r=>r.queueId===id);
 const filter=async(query,actor=staff)=>(await actor(cases+'?'+query)).cases.map(r=>r.caseId).sort();
 const firstClock=await dashboard();
 assert.deepEqual(firstClock.totals,zero);
 assert.deepEqual(firstClock.queues,[]);
 const past='2020-05-15T12:00:00.001Z',future=plusDay(firstClock.asOf);
 const q=async name=>(await owner(queues,queue(0,{name}))).queueId;
 const first=await q('Intake'),next=await q('Second desk'),empty=await q('Empty queue'),retired=await q('Retired empty');
 await owner(queues+'/'+retired,queue(1,{name:'Retired empty',active:false}));
 const {party:{partyId}}=await owner('/api/crm/people',{firstName:'Ada',lastName:'Local',displayName:'Ada Local'},201);
 const create=async(queueId,label=subject)=>(await staff(cases,{...key(),queueId,queueVersion:1,partyId,partyVersion:1,subject:label,reason})).caseId;
 const id=await create(first),path=item(id);
 const change=(action,body,expected=200,actor=staff)=>actor(path+'/'+action,body,expected);
 const state=async(version,status,dueAt,escalated,overdue,ownerIdentityId=a.staff.identityId)=>{
  const detail=await staff(path),record=detail.case;
  assert.deepEqual([record.version,record.status,record.dueAt,record.escalated,record.overdue,record.ownerIdentityId],
   [version,status,dueAt,escalated,overdue,ownerIdentityId]);
  assert.deepEqual([detail.events[0].dueAt,detail.events[0].escalated],[dueAt,escalated]);
  assert.equal(record.subject,subject);
  assert.equal(record.partyId,partyId);
  return detail;
 };
 const baseline=await effects(),initial=deadline(2,firstClock.asOf);
 await t.test('cases start without deadlines or escalation and private operational views include active empty queues',async()=>{
  await state(1,'open',null,false,false,null);
  const data=await dashboard();
  assert.deepEqual(data.totals,counts({open:1,unassigned:1}));
  assert.equal(data.queues.length,3);
  assert.deepEqual(queueBy(data,empty),{queueId:empty,queueName:'Empty queue',queueActive:true,...zero});
  assert.equal(queueBy(data,retired),undefined);
  assert.deepEqual((await dashboard(foreign)).queues,[]);
  await foreign(path+'/deadline',deadline(1,past),404);
  for(const actor of [viewer,helper]){
   await actor(overview,undefined,403);
   await actor(cases+'?attention=overdue',undefined,403);
   await actor(path+'/deadline',deadline(1,past),403);
   await actor(path+'/escalate',update(1),403);
   await actor(path+'/resolve-escalation',update(1),403);
  }
  await staff(cases+'?attention=late',undefined,400);
  await staff(path+'/deadline',deadline(1,past),403,'POST',{'X-CSRF-Token':'invalid'});
  for(const value of ['2025-02-29T00:00:00.000Z','2025-01-01','2025-01-01T00:00:00.000+04:00',
   '2025-01-01T00:00:00.0001Z','0000-01-01T00:00:00.000Z',5,undefined])await change('deadline',deadline(1,value),400);
  await change('deadline',deadline(1,null),409);
  await change('escalate',update(1,{reason:' '}),400);
  await change('escalate',update(1,{ownerIdentityId:a.staff.identityId}),400);
  await change('resolve-escalation',update(1),409);
  await change('assign',assign(1,a.staff.identityId));
 });

 await t.test('a deadline on the server clock is immediately overdue without automatic escalation, including waiting time',async()=>{
  const results=await Promise.all([change('deadline',initial),change('deadline',initial)]);
  duplicate(results,receipt(id,initial,'deadline'));
  await state(3,'open',firstClock.asOf,false,true);
  await change('deadline',deadline(3,firstClock.asOf),409);
  await change('deadline',deadline(2,future),409);
  await change('deadline',{...initial,dueAt:future},409);
  await change('deadline',initial,409,owner);
  await change('wait',update(3));
  await state(4,'waiting',firstClock.asOf,false,true);
  assert.deepEqual((await dashboard()).totals,counts({waiting:1,mine:1,overdue:1}));
  assert.deepEqual((await dashboard(owner)).totals,counts({waiting:1,overdue:1}));
  assert.deepEqual(await filter('attention=overdue&owner=mine&status=waiting&queueId='+first+'&q=ada'),[id]);
  assert.deepEqual(await filter('attention=overdue&status=open'),[]);
  assert.deepEqual(await filter('attention=escalated'),[]);
 });

 const escalate=update(4);
 await t.test('an escalation audit failure rolls back the case, dashboard counts and request receipt',async()=>{
  const before=await ledger(),data=await staff(path),start=await dashboard();
  try{
   await privileged(`CREATE FUNCTION fail_escalation_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action='service.case_escalated' THEN RAISE EXCEPTION 'Synthetic audit outage'; END IF; RETURN NEW; END $$`);
   await privileged('CREATE TRIGGER fail_escalation_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION fail_escalation_audit()');
   const failure=await change('escalate',escalate,null);
   assert.ok([500,503].includes(failure.status),JSON.stringify(failure));
   assert.deepEqual(await ledger(),before);
   assert.deepEqual(await owner(path),data);
   assert.deepEqual((await dashboard()).totals,start.totals);
  }finally{
   await privileged('DROP TRIGGER IF EXISTS fail_escalation_audit ON wimblo_platform.sensitive_audit');
   await privileged('DROP FUNCTION IF EXISTS fail_escalation_audit()');
  }
 });

 await t.test('manual escalation preserves routing and exact retry after HTTPS restart does not duplicate activity',async()=>{
  const expected=receipt(id,escalate,'escalate');
  assert.deepEqual(await change('escalate',escalate),expected);
  const detail=await state(5,'waiting',firstClock.asOf,true,true),before=await ledger();
  await restartWeb();
  assert.deepEqual(await staff(path),detail);
  assert.deepEqual(await change('escalate',escalate),{...expected,replayed:true});
  assert.deepEqual(await change('deadline',initial),{...receipt(id,initial,'deadline'),replayed:true});
  await change('escalate',update(5),409);
  await viewer(overview,undefined,403);
  assert.deepEqual(await ledger(),before);
  await change('move',move(5,next));
  await change('resume',update(6));
  const moved=await state(7,'open',firstClock.asOf,true,true);
  assert.equal(moved.case.queueId,next);
  assert.deepEqual(await filter('status=unresolved&attention=escalated&owner=mine&queueId='+next),[id]);
  assert.deepEqual(await filter('attention=overdue&queueId='+first),[]);
 });

 await t.test('direct SQL cannot change escalation while editing the deadline or silently drop deadlines on other actions',async()=>{
  const before=await ledger();
  const raw=(action,dueAt,escalated,status='open')=>tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT public.wimblo_crm_write_gate(),set_config('wimblo.actor_identity_id',$1,true)",[a.staff.identityId]);
   await db.query(`INSERT INTO service_cases(tenant_id,case_id,version,action,queue_id,queue_version,party_id,party_version,
    subject,status,owner_identity_id,reason,actor_identity_id,request_id,due_at,escalated,at)
    VALUES ($1,$2,8,$3,$4,1,$5,1,$6,$7,$8,$9,$8,$10,$11::timestamptz,$12,date_trunc('milliseconds',transaction_timestamp()))`,
    [tenantId,id,action,next,partyId,subject,status,a.staff.identityId,reason,randomUUID(),dueAt,escalated]);
   assert.fail('The SQL guard accepted an unrelated deadline or escalation change');
  });
  for(const args of [['deadline',future,false],['resolve-escalation',future,false],['wait',null,true,'waiting'],
   ['close',firstClock.asOf,true,'closed'],['deadline',firstClock.asOf,true]]){
   await assert.rejects(()=>raw(...args),err=>err.detail?.pgCode==='23514');
  }
  await assert.rejects(()=>rows('UPDATE service_cases SET due_at=null WHERE tenant_id=$1'),err=>err.detail?.pgCode==='42501');
  assert.deepEqual(await ledger(),before);
 });

 await t.test('two competing future deadlines produce one winner, independent escalation and explicit removal',async()=>{
  const attempts=[deadline(7,future),deadline(7,plusDay(future))];
  const race=await Promise.all([change('deadline',attempts[0],null),change('deadline',attempts[1],null,owner)]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  const i=race.findIndex(r=>r.status===200),selected=attempts[i];
  assert.deepEqual(race[i].body,receipt(id,selected,'deadline'));
  await state(8,'open',selected.dueAt,true,false);
  assert.deepEqual((await dashboard()).totals,counts({open:1,mine:1,escalated:1}));
  const resolve=update(8);
  assert.deepEqual(await change('resolve-escalation',resolve),receipt(id,resolve,'resolve-escalation'));
  await state(9,'open',selected.dueAt,false,false);
  await change('resolve-escalation',update(9),409);
  await change('deadline',deadline(9,null));
  await state(10,'open',null,false,false);
  await change('deadline',deadline(10,null),409);
  await change('deadline',deadline(10,past));
  await change('escalate',update(11));
  await state(12,'open',past,true,true);
  assert.deepEqual(await change('resolve-escalation',resolve),{...receipt(id,resolve,'resolve-escalation'),replayed:true});
  assert.deepEqual((await dashboard()).totals,counts({open:1,mine:1,escalated:1,overdue:1}));
 });

 await t.test('closure retains the last due time but clears attention counts and reopening starts without either flag',async()=>{
  await change('close',update(12));
  const frozen=await state(13,'closed',past,false,false);
  for(const [action,body] of [['deadline',deadline(13,future)],['escalate',update(13)],['resolve-escalation',update(13)]]){
   await change(action,body,409);
  }
  for(const query of ['attention=overdue','attention=escalated','status=closed&attention=overdue',
   'status=closed&attention=escalated','owner=mine&status=unresolved'])assert.deepEqual(await filter(query),[]);
  assert.deepEqual(await filter('owner=mine&status=closed'),[id]);
  await owner(queues+'/'+next,queue(1,{name:'Second desk',active:false}));
  const closed=await dashboard();
  assert.deepEqual(closed.totals,counts({closed:1}));
  assert.deepEqual(queueBy(closed,next),{queueId:next,queueName:'Second desk',queueActive:false,...counts({closed:1})});
  await change('reopen',update(13));
  const reopened=await state(14,'open',null,false,false);
  assert.deepEqual(reopened.events.slice(1),frozen.events);
  assert.deepEqual(reopened.events.slice(0,5).map(e=>[e.action,e.dueAt,e.escalated]),[
   ['reopen',null,false],['close',past,false],['escalate',past,true],['deadline',past,false],['deadline',null,false]
  ]);
  assert.deepEqual((await dashboard()).totals,counts({open:1,mine:1}));
  await change('deadline',deadline(14,past));
  await change('wait',update(15));
  await change('escalate',update(16));
  await state(17,'waiting',past,true,true);
 });

 await t.test('overview aggregates every page and links to matching unresolved, overdue and escalated work',async()=>{
  const visible=new Set();
  for(let i=0;i<26;i++){
   const caseId=await create(first,'Backlog '+i);
   await staff(item(caseId)+'/deadline',deadline(1,past));
   visible.add(caseId);
  }
  const resolved=await create(first,'Retained unassigned');
  await staff(item(resolved)+'/deadline',deadline(1,past));
  await staff(item(resolved)+'/escalate',update(2));
  await staff(item(resolved)+'/close',update(3));
  const data=await dashboard();
  assert.deepEqual(data.totals,counts({open:26,waiting:1,closed:1,mine:1,unassigned:26,overdue:27,escalated:1}));
  assert.deepEqual(queueBy(data,first),{queueId:first,queueName:'Intake',queueActive:true,
   ...counts({open:26,closed:1,unassigned:26,overdue:26})});
  assert.deepEqual(queueBy(data,next),{queueId:next,queueName:'Second desk',queueActive:false,
   ...counts({waiting:1,mine:1,overdue:1,escalated:1})});
  assert.equal((await dashboard(owner)).totals.mine,0);
  assert.equal((await dashboard(foreign)).queues.length,0);
  const paged=async(query,expected)=>{
   const one=await staff(cases+'?'+query),two=await staff(cases+'?'+query+'&page=2');
   assert.deepEqual([one.hasMore,one.cases.length,two.hasMore,two.cases.length],[true,25,false,expected.size-25]);
   assert.deepEqual(new Set([...one.cases,...two.cases].map(r=>r.caseId)),expected);
  };
  await paged('owner=unassigned&status=unresolved',visible);
  await paged('attention=overdue&queueId='+first,visible);
  await paged('attention=overdue',new Set([...visible,id]));
  assert.deepEqual(await filter('attention=escalated'),[id]);
  assert.deepEqual(await filter('attention=escalated&status=open'),[]);
  assert.deepEqual(await filter('attention=escalated&owner=mine&status=unresolved'),[id]);
  assert.deepEqual(await filter('status=closed&owner=unassigned'),[resolved]);
  assert.deepEqual(await filter('status=closed&attention=overdue'),[]);
  assert.deepEqual(await filter('status=closed&attention=escalated'),[]);
  assert.deepEqual(await filter('attention=overdue&owner=mine',owner),[]);
 });

 await t.test('a dashboard blocked on the CRM gate samples its UTC clock after the deadline passes',async()=>{
  const clockQueue=await q('Clock boundary'),clockCase=await create(clockQueue,'Clock boundary case');
  // Anchor the deadline and release to PostgreSQL time, independent of the machine running the client.
  const {rows:[clock]}=await privileged("SELECT date_trunc('milliseconds',statement_timestamp())+interval '3 seconds' AS due");
  const dueAt=clock.due.toISOString();
  await staff(item(clockCase)+'/deadline',deadline(1,dueAt));
  const before=await dashboard();
  assert.ok(before.asOf<dueAt);
  assert.equal(queueBy(before,clockQueue).overdue,0);
  let pending,blocked;
  try{
   await tenantPool.withTransaction(tenantId,async db=>{
    // This fixture holds the real per-tenant transaction lock until commit.
    const {rows:[holder]}=await db.query('SELECT pg_backend_pid() AS pid,public.wimblo_crm_write_gate()');
    pending=dashboard();
    pending.catch(()=>{}); // Handled below after the transaction releases its gate.
    await db.query("SELECT pg_sleep_until($1::timestamptz+interval '20 milliseconds')",[dueAt]);
    // A real pre-deadline waiter is required. A slow or nonblocking request cannot give a false pass.
    const {rows:[observation]}=await privileged(`SELECT EXISTS(
     SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND state='active'
      AND $1::int=ANY(pg_blocking_pids(pid)) AND query_start<$2::timestamptz
      AND position('wimblo_crm_write_gate' in query)>0
    ) AS waited, date_trunc('milliseconds',statement_timestamp()) AS checked_at`,holder.pid,dueAt);
    blocked=observation;
   });
  }finally{
   if(pending)await Promise.allSettled([pending]);
  }
  const after=await pending;
  assert.equal(blocked.waited,true,'Expected the overview query to wait on this fixture before the deadline');
  assert.ok(after.asOf>=blocked.checked_at.toISOString());
  assert.ok(after.asOf>dueAt);
  assert.equal(queueBy(after,clockQueue).overdue,1);
  assert.equal(after.totals.overdue,before.totals.overdue+1);
  assert.deepEqual(await filter('attention=overdue&queueId='+clockQueue),[clockCase]);
 });

 await t.test('a queue response target sets the deadline on create and reopen, in the application and the guard',async()=>{
  const fields={name:'Targeted'},target=async(path,version,targetHours,expected=200)=>
   owner(path,queue(version,{...fields,targetHours}),expected);
  const {queueId}=await target(queues,0,24),queuePath=queues+'/'+queueId;
  const caseId=await create(queueId),casePath=item(caseId);
  const read=async()=>(await staff(casePath)).case;
  const after=(record,hours)=>new Date(Date.parse(record.updatedAt)+hours*3600000).toISOString();
  const created=await read();
  assert.equal(created.dueAt,after(created,24));
  await target(queuePath,1,2);
  await target(queuePath,2,2,409);
  assert.equal((await read()).dueAt,created.dueAt);
  await staff(casePath+'/close',update(1));
  const raw=dueAt=>tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT public.wimblo_crm_write_gate(),set_config('wimblo.actor_identity_id',$1,true)",[a.staff.identityId]);
   await db.query(`INSERT INTO service_cases(tenant_id,case_id,version,action,queue_id,queue_version,party_id,party_version,
    subject,status,owner_identity_id,reason,actor_identity_id,request_id,due_at,escalated,at)
    VALUES ($1,$2,3,'reopen',$3,2,$4,1,$5,'open',null,$6,$7,$8,$9::timestamptz,false,date_trunc('milliseconds',transaction_timestamp()))`,
    [tenantId,caseId,queueId,partyId,subject,reason,a.staff.identityId,randomUUID(),dueAt]);
   assert.fail('The SQL guard accepted a due time that is not the queue target');
  });
  for(const dueAt of [null,created.dueAt,future])await assert.rejects(()=>raw(dueAt),err=>err.detail?.pgCode==='23514');
  await staff(casePath+'/reopen',update(2));
  const reopened=await read();
  assert.equal(reopened.dueAt,after(reopened,2));
 });

 await t.test('all time and escalation changes have one private receipt and one audit without tasks, notices or jobs',async()=>{
  const data=await ledger();
  assert.equal(data.audit.length,data.cases.length);
  assert.equal(data.requests.length,data.cases.length);
  const names={deadline:'service.case_deadline',escalate:'service.case_escalated','resolve-escalation':'service.case_escalation_resolved'};
  const actions=data.cases.filter(r=>Object.hasOwn(names,r.action));
  assert.deepEqual(new Set(actions.map(r=>r.action)),new Set(Object.keys(names)));
  for(const row of actions){
   const saved=data.requests.find(r=>r.request_id===row.request_id);
   assert.deepEqual(saved.result,{requestId:row.request_id,version:row.version,caseId:row.case_id,action:row.action,replayed:false});
   const audit=data.audit.find(r=>r.transaction_key===row.request_id);
   assert.deepEqual(audit,{actor_identity_id:row.actor_identity_id,transaction_key:row.request_id,action:names[row.action],
    target_type:'service_case',target_id:row.case_id,details:{version:row.version,queueId:row.queue_id,
     queueVersion:row.queue_version,status:row.status}});
  }
  const evidence=JSON.stringify([data.audit,data.requests]);
  for(const secret of [reason,subject,partyId,'Ada Local',past])assert.equal(evidence.includes(secret),false);
  assert.deepEqual(await effects(),baseline);
 });

 await t.test('suspended service retains read-only operational counts and rejects exact replays',async()=>{
  const modules=createModuleService({tenantPool}),current=(await modules.list(tenantId)).find(m=>m.code==='service');
  const before=await ledger(),data=await dashboard();
  await modules.suspend({tenantId,code:'service',expectedVersion:current.version,reason:'Synthetic suspension'});
  const suspended={status:403,body:{error:'Capability is unavailable for this action.',code:'MODULE_UNAVAILABLE',module:'service',state:'suspended'}};
  await change('deadline',initial,suspended);
  await change('escalate',escalate,suspended);
  await change('resolve-escalation',update(17),suspended);
  const currentView=await dashboard();
  assert.deepEqual(currentView.totals,data.totals);
  assert.deepEqual(currentView.queues,data.queues);
  assert.deepEqual(await ledger(),before);
 });
});
