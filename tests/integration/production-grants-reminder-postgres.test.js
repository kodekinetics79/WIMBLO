import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createCrmRepository} from '../../server/production/crmRepository.js';
import {createWorkerTaskRepository} from '../../server/production/workerTaskRepository.js';
import {createJobRepository} from '../../server/production/jobRepository.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createSensitiveAuditService} from '../../server/production/sensitiveAuditService.js';
import {createProductionJobHandlers,loadGrantsRepository,runWorker} from '../../server/production/worker.js';
import {MILESTONE_REMINDER_KIND as kind} from '../../server/production/grantsJobs.js';
import {createProductionHarness} from '../e2e/production-harness.mjs';

async function login(t,origin,{email,password,secret}){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,maxRedirects:0,extraHTTPHeaders:{Origin:origin}});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
 assert.equal(verified.status(),200);
 const {csrfToken}=await verified.json();
 return async(path,data,expected=data?201:200,method=data?'POST':'GET')=>{
  const response=await client.fetch(path,{data,method,headers:{'X-CSRF-Token':csrfToken}});
  assert.equal(response.status(),expected,method+' '+path+' returned '+response.status());
  return response.json();
 };
}

test('Grants reminders use the real queue, worker, CRM task API and tenant audit',async t=>{
 const root=fileURLToPath(new URL('../../',import.meta.url));
 const {tenantPool,origin,accounts}=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeFundraising:true,includeGrants:true,includeStaff:true});
 const {tenantId,owner,staff,viewer}=accounts.desktop;
 const [write,read,foreign]=await Promise.all([owner,viewer,accounts.mobile.owner].map(user=>login(t,origin,user)));
 const {party}=await write('/api/crm/organizations',{displayName:'Local foundation',legalName:'Local foundation'});
 const {grant}=await write('/api/grants',{funderPartyId:party.partyId,name:'Synthetic award',currency:'USD',requestedCents:10000,applicationDeadline:'2026-01-31'});
 const path='/api/grants/'+grant.grantId,expectedGrantVersion=grant.version,dueDate='2026-06-30';
 const add=async(name,ownerIdentityId=staff.identityId)=>(await write(path+'/milestones',{
  name,expectedGrantVersion,ownerIdentityId,kind:'report',dueDate,reminderDaysBefore:7
 })).milestone.milestoneId;
 const route=id=>'/api/grants/milestones/'+id;
 const edit=id=>write(route(id),{expectedGrantVersion,expectedVersion:1,ownerIdentityId:owner.identityId,name:'Updated plan'},200,'PATCH');
 const rows=async(sql,...args)=>(await tenantPool.withTenantSession(tenantId,s=>s.query(sql,[tenantId,...args]))).rows;
 const jobs=id=>rows(`SELECT j.job_id,j.state,j.attempts,t.title,t.owner_identity_id
  FROM wimblo_platform.durable_jobs j LEFT JOIN crm_tasks t ON t.tenant_id=j.tenant_id AND t.task_id=j.job_id
  WHERE j.tenant_id=$1 AND j.kind=$2 AND j.payload->>'milestoneId'=$3
  ORDER BY (j.payload->>'milestoneVersion')::int`,kind,id);
 const tasks=async()=> (await read('/api/crm/subjects/'+party.partyId+'/tasks')).tasks;
 const noDelivery={state:'completed',title:null,owner_identity_id:null};
 const checkSuppressed=job=>{
  const {state,title,owner_identity_id}=job;
  assert.deepEqual({state,title,owner_identity_id},noDelivery);
 };

 let advance=0;
 const repository=createJobRepository({tenantPool,clock:()=>new Date(Date.now()+advance)});
 const auditService=createSensitiveAuditService({tenantPool});
 const baseCrm=createCrmRepository({tenantPool,jobRepository:repository,auditService});
 const crm=createWorkerTaskRepository({tenantPool,crmRepository:baseCrm});
 const grantsRepository=await loadGrantsRepository({tenantPool,jobRepository:repository});
 const moduleService=createModuleService({tenantPool});
 const handlersFor=crmRepository=>createProductionJobHandlers({moduleService,grantsRepository,crmRepository});
 const handlers=handlersFor(crm);
 // Stop after one claim. runWorker still waits for the in-flight handler and lease settlement.
 // `logged` is the whole expected log: empty, or the one entry a deferred pass writes.
 async function step(active=handlers,logged=[]){
  const controller=new AbortController(),errors=[],before=repository.getMetrics().claims;
  await runWorker({repository,handlers:active,signal:controller.signal,tenantIds:[tenantId],concurrency:1,
   sleepFn:async()=>controller.abort(),log:error=>errors.push(error)});
  assert.deepEqual(errors,logged);
  assert.equal(repository.getMetrics().claims,before+1);
 }

 await t.test('a lost completion reclaims the lease and never duplicates the task, event or audit',async()=>{
  const id=await add('Progress report');
  const [job]=await repository.claim({tenantId,kinds:[kind],workerId:'lost-completion'});
  assert.deepEqual(job.payload,{milestoneId:id,milestoneVersion:1,grantId:grant.grantId});
  assert.equal((await handlers[kind](job)).replayed,false);
  advance+=31_000;
  await step();
  const [saved]=await jobs(id);
  assert.equal(saved.state,'completed');
  assert.equal(saved.attempts,2);
  const visible=await tasks();
  assert.equal(visible.length,1);
  const task=visible[0];
  assert.equal(task.taskId,job.jobId);
  assert.equal(task.title,'Grant milestone due '+dueDate+': Progress report (Synthetic award)');
  assert.equal(task.ownerIdentityId,staff.identityId);
  assert.equal(task.dueAt,null);
  await foreign('/api/crm/tasks/'+job.jobId,undefined,404);
  const actors=[{actor_identity_id:staff.identityId}];
  assert.deepEqual(await rows("SELECT actor_identity_id FROM crm_task_events WHERE tenant_id=$1 AND task_id=$2 AND action='created'",job.jobId),actors);
  assert.deepEqual(await rows("SELECT actor_identity_id FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND target_id=$2 AND action='crm.task.created'",job.jobId),actors);
 });

 await t.test('an owner change suppresses the old revision and delivers only the reviewed replacement',async()=>{
  const id=await add('Original plan');
  await edit(id);
  await step();
  await step();
  const [old,current]=await jobs(id);
  checkSuppressed(old);
  assert.equal(current.state,'completed');
  assert.equal(current.owner_identity_id,owner.identityId);
  assert.equal(current.title,'Grant milestone due '+dueDate+': Updated plan (Synthetic award)');
 });

 await t.test('completion cancels the queued reminder and reopening with private evidence produces only a generic task',async()=>{
  const id=await add('Private milestone');
  const {document}=await write(path+'/documents',{title:'Private minutes',category:'report',docStatus:'final',
   evidenceDate:'2026-06-01',source:'external',externalLocation:'https://example.invalid/synthetic.pdf',visibility:'admin',sha256:'a'.repeat(64)});
  await write(route(id)+'/complete',{expectedVersion:1,expectedGrantVersion,completedOn:'2026-06-02',documentId:document.documentId,
   reference:'Confidential appendix',confirmed:true},200);
  await step();
  checkSuppressed((await jobs(id))[0]);
  const {milestone}=await write(route(id)+'/reopen',{expectedVersion:2,reason:'Correction due'},200);
  assert.equal(milestone.adminOnly,true);
  await read(route(id),undefined,404);
  await step();
  checkSuppressed((await jobs(id))[1]);
  await write(route(id),{expectedGrantVersion,expectedVersion:3,ownerIdentityId:owner.identityId},200,'PATCH');
  await step();
  const [,,current]=await jobs(id);
  assert.equal(current.owner_identity_id,owner.identityId);
  assert.equal(current.state,'completed');
  const {task}=await read('/api/crm/tasks/'+current.job_id);
  assert.equal(task.title,'Grant milestone due '+dueDate);
  assert.equal(task.details,null);
  assert.equal((await tasks()).find(item=>item.taskId===current.job_id).title,task.title);
  assert.doesNotMatch(JSON.stringify(task),/Private milestone|Private minutes|Confidential appendix|Synthetic award/);
 });

 await t.test('suspended Grants defers the job without spending its attempt budget',async()=>{
  const id=await add('Resume after reactivation');
  const input={tenantId,code:'grants',actorIdentityId:owner.identityId,reason:'Local suspension check'};
  const paused=await moduleService.suspend({...input,expectedVersion:1});
  const [{job_id:jobId}]=await jobs(id),deferred=[{level:'info',event:'worker_job_deferred',tenantId,jobId,code:'MODULE_SUSPENDED'}];
  await step(handlers,deferred);
  const [waiting]=await jobs(id);
  assert.equal(waiting.state,'retry_wait');
  assert.equal(waiting.title,null);
  assert.deepEqual(await rows('SELECT error_code FROM wimblo_platform.durable_job_attempts WHERE tenant_id=$1 AND job_id=$2',waiting.job_id),
   [{error_code:'MODULE_SUSPENDED'}]);
  // Longer than all five attempts: the job waits, is never dead-lettered and keeps one history row.
  for(let pass=0;pass<6;pass++){advance+=300_000;await step(handlers,deferred);}
  const [held]=await jobs(id);
  assert.deepEqual([held.state,held.attempts],['retry_wait',0]);
  assert.equal((await rows('SELECT 1 FROM wimblo_platform.dead_letter_jobs WHERE tenant_id=$1 AND job_id=$2',held.job_id)).length,0);
  await moduleService.enable({...input,expectedVersion:paused.version});
  advance+=300_000;
  await step();
  const [resumed]=await jobs(id);
  assert.equal(resumed.state,'completed');
  assert.equal(resumed.attempts,1);
  assert.deepEqual(await rows('SELECT outcome,error_code FROM wimblo_platform.durable_job_attempts WHERE tenant_id=$1 AND job_id=$2',resumed.job_id),
   [{outcome:'completed',error_code:null}]);
  assert.equal(resumed.owner_identity_id,staff.identityId);
 });

 await t.test('a suspended assignee cannot publish a task using the earlier membership',async()=>{
  const id=await add('Permission changed');
  await write('/api/auth/members/'+staff.identityId,{expectedVersion:1,status:'suspended'},200,'PATCH');
  await step();
  checkSuppressed((await jobs(id))[0]);
  await write('/api/auth/members/'+staff.identityId,{expectedVersion:2,status:'active'},200,'PATCH');
 });

 // Commit a real competing change after worker identity lookup but before the CRM write transaction.
 async function interrupt(change){
  let called=false;
  const wrapped=createWorkerTaskRepository({tenantPool,crmRepository:{...baseCrm,async createTask(input){
   await change();
   called=true;
   return baseCrm.createTask(input);
  }}});
  await step(handlersFor(wrapped));
  assert.ok(called,'the concurrent change must commit before the CRM write');
 }

 await t.test('reassignment between milestone read and task insert invalidates the old task',async()=>{
  const id=await add('Race with reassignment');
  await interrupt(()=>edit(id));
  checkSuppressed((await jobs(id))[0]);
  await step();
  const [,fresh]=await jobs(id);
  assert.equal(fresh.state,'completed');
  assert.equal(fresh.owner_identity_id,owner.identityId);
  assert.equal(fresh.title,'Grant milestone due '+dueDate+': Updated plan (Synthetic award)');
 });

 await t.test('a grant edit during delivery retries the same job once against the renamed grant and replacement funder',async()=>{
  const {party:replacement}=await write('/api/crm/organizations',{displayName:'New funder',legalName:'New funder'});
  const {grant:prospect}=await write('/api/grants',{funderPartyId:party.partyId,name:'Old name',currency:'USD',requestedCents:9000,applicationDeadline:'2026-01-31'});
  const application='/api/grants/'+prospect.grantId;
  const {milestone}=await write(application+'/milestones',{name:'Funder report',expectedGrantVersion:prospect.version,
   ownerIdentityId:staff.identityId,kind:'report',dueDate,reminderDaysBefore:7});
  const [queued]=await jobs(milestone.milestoneId);
  const effects=()=>rows(`SELECT
   (SELECT count(*)::int FROM crm_tasks WHERE tenant_id=$1 AND task_id=$2::uuid) AS tasks,
   (SELECT count(*)::int FROM crm_task_events WHERE tenant_id=$1 AND task_id=$2::uuid AND action='created') AS events,
   (SELECT count(*)::int FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND target_id=$2::uuid::text AND action='crm.task.created') AS audits`,queued.job_id);
  await interrupt(()=>write(application,{expectedVersion:prospect.version,name:'New name',funderPartyId:replacement.partyId},200,'PATCH'));
  const [waiting]=await jobs(milestone.milestoneId);
  assert.equal(waiting.state,'retry_wait');
  assert.equal(waiting.job_id,queued.job_id);
  assert.deepEqual(await effects(),[{tasks:0,events:0,audits:0}]);
  advance+=2_000;
  await step();
  const delivered=await jobs(milestone.milestoneId);
  assert.equal(delivered.length,1);
  assert.equal(delivered[0].job_id,queued.job_id);
  assert.equal(delivered[0].state,'completed');
  assert.equal(delivered[0].attempts,2);
  const {task}=await read('/api/crm/tasks/'+queued.job_id);
  assert.equal(task.subjectId,replacement.partyId);
  assert.equal(task.title,'Grant milestone due '+dueDate+': Funder report (New name)');
  assert.deepEqual(await effects(),[{tasks:1,events:1,audits:1}]);
 });

 await t.test('demotion after worker authorization prevents a background write',async()=>{
  const id=await add('Race with demotion');
  await interrupt(()=>write('/api/auth/members/'+staff.identityId,{expectedVersion:3,role:'viewer'},200,'PATCH'));
  checkSuppressed((await jobs(id))[0]);
 });

 await t.test('a grant may use the saved base currency even when it has no two decimals',async()=>{
  // A currency saved before the two-decimal rule.
  await rows(`INSERT INTO fundraising_settings(tenant_id,base_currency) VALUES($1,'JPY')
   ON CONFLICT (tenant_id) DO UPDATE SET base_currency='JPY'`);
  assert.equal((await read('/api/grants')).baseCurrency,'JPY');
  const input={funderPartyId:party.partyId,name:'Saved currency',currency:'JPY',requestedCents:10000,applicationDeadline:'2026-01-31'};
  const {grant:saved}=await write('/api/grants',input);
  assert.equal(saved.currency,'JPY');
  assert.equal((await read('/api/grants/'+saved.grantId)).baseCurrency,'JPY');
  await write('/api/grants',{...input,currency:'KWD'},400);
 });
});
