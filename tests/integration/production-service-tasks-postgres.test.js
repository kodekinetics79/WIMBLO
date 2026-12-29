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
const item=id=>cases+'/'+id;
const duplicate=(responses,expected)=>{
 assert.deepEqual(responses.find(r=>!r.replayed),expected);
 assert.deepEqual(responses.find(r=>r.replayed),{...expected,replayed:true});
};

const taskLink=id=>item(id)+'/task';
const taskPath=id=>'/api/crm/tasks/'+id;
const taskList=id=>'/api/crm/subjects/'+id+'/tasks';

test('Service primary task linkage and separate Core visibility through authenticated HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool,grantMembership,database,restartWeb}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeService:true,includeStaff:true,includeHelper:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,helper,foreign]=await Promise.all([a.owner,a.staff,a.viewer,a.helper,b.owner].map(user=>login(t,origin,user)));
 await grantMembership({tenantId,identityId:b.staff.identityId,role:'admin'});
 await grantMembership({tenantId,identityId:b.viewer.identityId,role:'staff',status:'suspended'});
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const local=localDatabaseUrl();local.pathname='/'+database;
 const fixture=createPostgresPool({connectionString:local.toString(),max:1,acquireAttempts:1});
 t.after(()=>fixture.end());
 const privileged=(sql,...args)=>fixture.withAdminSession(db=>db.query(sql,args));
 const ledger=async()=>({
  tasks:await rows('SELECT * FROM crm_tasks WHERE tenant_id=$1 ORDER BY task_id'),
  history:await rows('SELECT * FROM crm_task_events WHERE tenant_id=$1 ORDER BY event_id'),
  links:await rows('SELECT * FROM service_case_tasks WHERE tenant_id=$1 ORDER BY case_id'),
  requests:await rows("SELECT * FROM service_requests WHERE tenant_id=$1 AND result ? 'taskId' ORDER BY request_id"),
  audit:await rows(`SELECT transaction_key,actor_identity_id,action,target_type,target_id,details FROM wimblo_platform.sensitive_audit
   WHERE tenant_id=$1 AND action IN ('service.case_task_created','crm.task.created') ORDER BY audit_id`)
 });
 const work=()=>rows(`SELECT
  (SELECT count(*) FROM wimblo_platform.durable_jobs WHERE tenant_id=$1) AS jobs,
  (SELECT count(*) FROM crm_notices WHERE tenant_id=$1) AS notices`);
 const person=async name=>(await owner('/api/crm/people',{firstName:name,lastName:'Local',displayName:name+' Local',status:'active'},201)).party.partyId;
 const ada=await person('Ada'),bea=await person('Bea'),cal=await person('Cal');
 const {party:{partyId:org}}=await owner('/api/crm/organizations',{legalName:'Local group',displayName:'Local group'},201);
 const {queueId}=await owner(queues,queue());
 const create=async partyId=>(await staff(cases,{...key(),partyId,partyVersion:1,queueId,queueVersion:1,subject,reason})).caseId;
 const caseId=await create(ada),open=await create(bea),inactive=await create(cal),closed=await create(bea),group=await create(org);
 const path=item(caseId),link=taskLink(caseId),caseDue='2028-06-14T17:00:00.125Z';
 const deactivate=partyId=>owner('/api/crm/parties/'+partyId,{expectedVersion:1,status:'inactive'},200,'PATCH');
 await staff(item(closed)+'/close',update(1));
 await deactivate(cal);
 await owner(path+'/assign',assign(1,a.staff.identityId));
 await staff(path+'/deadline',update(2,{dueAt:caseDue}));
 await staff(path+'/wait',update(3));
 const original=await staff(path),baseline=await work();
 const input=(expectedVersion=4,fields={})=>({...key(),expectedVersion,title:'Review the requested materials',
  ownerIdentityId:a.owner.identityId,dueAt:'2028-06-12T18:30:00.350Z',...fields});
 const command=input();
 const privateText=[reason,subject,queueFields.name,queueFields.description,caseDue];
 const noPrivateText=value=>{
  const document=JSON.stringify(value);
  for(const secret of privateText)assert.equal(document.includes(secret),false);
 };

 await t.test('only an authorized writer can link a current nonclosed case to a named active Core writer',async()=>{
  assert.deepEqual(await staff(link),{caseId,task:null});
  for(const actor of [viewer,helper]){
   await actor(link,undefined,403);
   await actor(link,command,403);
  }
  await foreign(link,undefined,404);
  await foreign(link,command,404);
  await staff(taskLink(randomUUID()),input(1),404);
  await staff(link,command,403,'POST',{'X-CSRF-Token':'invalid'});
  await staff(taskLink(closed),input(2),409);
  await owner(taskLink(inactive),input(1),409);
  await owner(link,input(3),409);
  for(const identity of [a.viewer,a.helper,b.owner,b.viewer]){
   await staff(link,input(4,{ownerIdentityId:identity.identityId}),409);
  }
  for(const fields of [{title:' '},{title:'x'.repeat(121)},{title:'Two\nlines'},{ownerIdentityId:null},
   {dueAt:null},{dueAt:'2027-02-29T00:00:00.000Z'},{dueAt:'2027-02-28T00:00:00+02:00'},
   {dueAt:'2027-02-28T00:00:00.1234Z'},{subjectId:bea},{reminderAt:caseDue},{details:subject}]){
   await staff(link,{...command,...fields},400);
  }
  assert.deepEqual(await ledger(),{tasks:[],history:[],links:[],requests:[],audit:[]});
  assert.deepEqual(await staff(path),original);
 });

 await t.test('a Service audit failure undoes the Core task, Core audit, task history, link and replay record together',async()=>{
  const before=await ledger();
  try{
   await privileged(`CREATE FUNCTION fail_case_task_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action='service.case_task_created' THEN RAISE EXCEPTION 'Synthetic audit outage'; END IF; RETURN NEW; END $$`);
   await privileged('CREATE TRIGGER fail_case_task_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION fail_case_task_audit()');
   const failure=await staff(link,command,null);
   assert.ok([500,503].includes(failure.status),JSON.stringify(failure));
   assert.deepEqual(await ledger(),before);
   assert.deepEqual(await staff(link),{caseId,task:null});
   assert.deepEqual(await staff(path),original);
   assert.deepEqual(await work(),baseline);
  }finally{
   await privileged('DROP TRIGGER IF EXISTS fail_case_task_audit ON wimblo_platform.sensitive_audit');
   await privileged('DROP FUNCTION IF EXISTS fail_case_task_audit()');
  }
 });

 const results=await Promise.all([staff(link,command),staff(link,command)]);
 const {taskId}=results[0],core=taskPath(taskId);
 const saved={requestId:command.requestId,caseId,taskId,version:4,replayed:false};
 const linked={taskId,title:command.title,status:'open',ownerIdentityId:command.ownerIdentityId,dueAt:command.dueAt};
 await t.test('simultaneous retries create one task for the correct party without altering case ownership, status or deadline',async()=>{
  duplicate(results,saved);
  await owner(link,command,409);
  await staff(link,{...command,title:'Other title'},409);
  await staff(taskLink(open),{...command,expectedVersion:1},409);
  await staff(link,input(),409);
  assert.deepEqual(await staff(link),{caseId,task:linked});
  assert.deepEqual(await owner(path),original);
  const data=await ledger(),[record]=data.links,[event]=data.history;
  assert.deepEqual([data.tasks.length,data.history.length,data.links.length,data.requests.length,data.audit.length],[1,1,1,1,2]);
  assert.deepEqual([record.case_id,record.case_version,record.task_id,record.actor_identity_id,record.request_id],
   [caseId,4,taskId,a.staff.identityId,command.requestId]);
  assert.deepEqual([event.task_id,event.subject_id,event.action,event.actor_identity_id],[taskId,ada,'created',a.staff.identityId]);
  assert.deepEqual(data.requests[0].result,saved);
  assert.deepEqual(data.audit.find(row=>row.action==='service.case_task_created'),{
   transaction_key:command.requestId,actor_identity_id:a.staff.identityId,action:'service.case_task_created',
   target_type:'service_case',target_id:caseId,details:{version:4,taskId}
  });
  const audit=data.audit.find(row=>row.action==='crm.task.created');
  assert.deepEqual([audit.target_type,audit.target_id,audit.actor_identity_id],['task',taskId,a.staff.identityId]);
  noPrivateText(data);
  assert.equal(JSON.stringify([data.audit,data.requests]).includes(command.title),false);
  assert.deepEqual(await work(),baseline);
 });

 await t.test('ordinary Core viewers can see the explicitly supplied task but no private case text or Service history',async()=>{
  const {task}=await viewer(core);
  assert.equal(task.subjectId,ada);
  assert.equal(task.requiresWriterOwner,true);
  assert.equal(task.title,command.title);
  assert.equal(task.details,null);
  assert.equal(task.reminderAt,null);
  assert.equal(task.dueAt,command.dueAt);
  assert.equal(task.ownerIdentityId,a.owner.identityId);
  const listing=await viewer(taskList(ada));
  assert.deepEqual(listing.tasks.map(r=>r.taskId),[taskId]);
  assert.deepEqual((await viewer(taskList(bea))).tasks,[]);
  noPrivateText([task,listing]);
  for(const value of [caseId,queueId])assert.equal(JSON.stringify([task,listing]).includes(value),false);
  await viewer(link,undefined,403);
  await viewer(path,undefined,403);
  await foreign(core,undefined,404);
  const hidden=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT task_id FROM service_case_tasks'));
  assert.deepEqual(hidden.rows,[]);
 });

 await t.test('a fresh HTTPS listener and runtime pools recover the same Core task, Service link and request receipt',async()=>{
  const before=await ledger(),coreView=await viewer(core);
  await restartWeb();
  assert.deepEqual(await staff(link,command),{...saved,replayed:true});
  assert.deepEqual(await staff(link),{caseId,task:linked});
  assert.deepEqual(await viewer(core),coreView);
  assert.deepEqual(await ledger(),before);
 });

 await t.test('database guards reject altered history, mismatched CRM subjects, closed cases and invalid task owners',async()=>{
  const before=await ledger();
  const denied=(op,code='42501')=>assert.rejects(op,e=>e.detail?.pgCode===code);
  await denied(()=>rows('DELETE FROM service_case_tasks WHERE tenant_id=$1'));
  await denied(()=>rows('UPDATE service_case_tasks SET at=now() WHERE tenant_id=$1'));
  const raw=(caseId,version,partyId,assignee,actor=a.staff.identityId)=>tenantPool.withTransaction(tenantId,async db=>{
   const newId=randomUUID();
   await db.query("SELECT public.wimblo_crm_write_gate(),set_config('wimblo.actor_identity_id',$1,true)",[actor]);
   await db.query(`INSERT INTO crm_tasks(tenant_id,task_id,subject_id,title,owner_identity_id,due_at)
    VALUES($1,$2,$3,'Synthetic task',$4,$5)`,[tenantId,newId,partyId,assignee,command.dueAt]);
   await db.query(`INSERT INTO crm_task_events(tenant_id,event_id,task_id,subject_id,action,actor_identity_id,occurred_at)
    VALUES($1,$2,$3,$4,'created',$5,now())`,[tenantId,randomUUID(),newId,partyId,actor]);
   await db.query(`INSERT INTO service_case_tasks(tenant_id,case_id,case_version,task_id,actor_identity_id,request_id,at)
    VALUES($1,$2,$3,$4,$5,$6,date_trunc('milliseconds',transaction_timestamp()))`,
    [tenantId,caseId,version,newId,actor,randomUUID()]);
   assert.fail('A mismatched Core task bypassed the link guard');
  });
  await denied(()=>raw(open,1,bea,a.owner.identityId,a.viewer.identityId));
  await denied(()=>raw(open,1,ada,a.owner.identityId),'23514');
  await denied(()=>raw(open,2,bea,a.owner.identityId),'23514');
  await denied(()=>raw(open,1,bea,a.viewer.identityId),'23514');
  await denied(()=>raw(closed,2,bea,a.owner.identityId),'23514');
  await denied(()=>raw(inactive,1,cal,a.owner.identityId),'23514');
  for(const {identityId} of [a.viewer,a.helper,b.viewer]){
   await denied(()=>rows('UPDATE crm_tasks SET owner_identity_id=$3,version=version+1 WHERE tenant_id=$1 AND task_id=$2',
    taskId,identityId),'23514');
  }
  assert.deepEqual(await ledger(),before);
 });

 await t.test('reassignment, edits and completion in Core are visible in Service without editing the case',async()=>{
  const {task}=await owner(core);
  for(const actor of [a.viewer,a.helper])await owner(core,{expectedVersion:task.version,ownerIdentityId:actor.identityId},409,'PATCH');
  const changes={title:'Updated materials review',ownerIdentityId:b.staff.identityId,status:'in_progress',dueAt:null};
  const {task:updated}=await owner(core,{expectedVersion:task.version,...changes},200,'PATCH');
  assert.equal(updated.requiresWriterOwner,true);
  assert.deepEqual(await staff(link),{caseId,task:{...linked,...changes}});
  assert.deepEqual(await staff(path),original);
  await staff(path+'/close',update(4));
  assert.deepEqual(await owner(link),{caseId,task:{...linked,...changes}});
  assert.equal((await viewer(core)).task.status,'in_progress');
  await owner(core,{expectedVersion:updated.version,status:'completed'},200,'PATCH');
  await deactivate(ada);
  assert.deepEqual(await staff(link),{caseId,task:{...linked,...changes,status:'completed'}});
  assert.deepEqual(await staff(link,command),{...saved,replayed:true});
  await owner(link,input(5),409);
  const current=await owner(path);
  assert.equal(current.case.status,'closed');
  assert.equal(current.case.partyActive,false);
  assert.equal(current.case.version,5);
  assert.equal((await ledger()).tasks.length,1);
  noPrivateText(await viewer(core));
 });

 await t.test('two writers with different request keys can create just one primary task, also for an organization',async()=>{
  const route=taskLink(group);
  const attempts=[input(1,{title:'Review group materials'}),input(1,{title:'Prepare next meeting'})];
  const race=await Promise.all([owner(route,attempts[0],null),staff(route,attempts[1],null)]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  const i=race.findIndex(r=>r.status===200),winner=race[i].body;
  assert.deepEqual(winner,{requestId:attempts[i].requestId,caseId:group,version:1,taskId:winner.taskId,replayed:false});
  assert.deepEqual(await [owner,staff][i](route,attempts[i]),{...winner,replayed:true});
  const data=await staff(route);
  assert.equal(data.task.title,attempts[i].title);
  assert.equal(data.task.taskId,winner.taskId);
  assert.deepEqual((await viewer(taskList(org))).tasks.map(r=>r.taskId),[winner.taskId]);
  assert.equal((await owner(item(group))).case.version,1);
  const current=await ledger();
  assert.deepEqual([current.tasks.length,current.links.length,current.requests.length,current.audit.length],[2,2,2,4]);
  assert.deepEqual(await work(),baseline);
 });

 await t.test('a normal Core task for the same subject is independent of the Service assignment rule',async()=>{
  const {task}=await owner(taskList(org),{title:'Separate Core review',ownerIdentityId:a.staff.identityId},201);
  const normal=taskPath(task.taskId);
  assert.equal((await owner(normal)).task.requiresWriterOwner,undefined);
  const {task:updated}=await owner(normal,{expectedVersion:task.version,ownerIdentityId:a.viewer.identityId},200,'PATCH');
  assert.equal(updated.ownerIdentityId,a.viewer.identityId);
  assert.equal(updated.requiresWriterOwner,undefined);
  assert.notEqual((await staff(taskLink(group))).task.taskId,task.taskId);
  assert.equal((await ledger()).links.length,2);
 });

 await t.test('suspending Service keeps authorized reads and separate Core task access, but prevents creation and replay',async()=>{
  const modules=createModuleService({tenantPool}),current=(await modules.list(tenantId)).find(m=>m.code==='service');
  const before=await ledger(),detail=await staff(link),task=await viewer(core);
  await modules.suspend({tenantId,code:'service',expectedVersion:current.version,reason:'Synthetic suspension'});
  const suspended={status:403,body:{error:'Capability is unavailable for this action.',code:'MODULE_UNAVAILABLE',module:'service',state:'suspended'}};
  await staff(link,command,suspended);
  await owner(taskLink(open),input(1),suspended);
  assert.deepEqual(await staff(link),detail);
  assert.deepEqual(await viewer(core),task);
  await viewer(link,undefined,403);
  assert.deepEqual(await ledger(),before);
 });
});
