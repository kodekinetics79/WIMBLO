import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES,PersistenceError} from '../server/persistence/contract.js';
import {WORKER_TASK_GUARD,createCrmRepository} from '../server/production/crmRepository.js';
import {createGrantsJobHandlers,MILESTONE_REMINDER_KIND} from '../server/production/grantsJobs.js';
import {createProductionJobHandlers,loadGrantsRepository,runWorker} from '../server/production/worker.js';

const KIND='grants.milestone_reminder';
const tenantId=randomUUID(),milestoneId=randomUUID(),grantId=randomUUID(),funderId=randomUUID(),owner=randomUUID(),jobId=randomUUID();
const job=(payload={})=>({tenantId,jobId,kind:KIND,payload:{milestoneId,grantId,milestoneVersion:2,...payload}});
const milestoneRow=(over={})=>({milestoneId,grantId,grantName:'Community fund',funderPartyId:funderId,name:'Final report',kind:'report',dueDate:'2026-09-30',status:'open',ownerIdentityId:owner,ownerRole:'staff',adminOnly:false,version:2,...over});
const missing=()=>new PersistenceError(PERSISTENCE_CODES.NOT_FOUND,'Task was not found.');

function fixture({states={},milestone=milestoneRow(),task,createTask,getTask}={}){
 const events=[],created=[];
 const moduleService={async authorize(input){events.push(['authorize',input.code,input.action]);const state=states[input.code]??'enabled';return {allowed:state==='enabled',state,code:input.code,action:input.action};}};
 const grantsRepository={async getMilestoneForJob(tenant,id){events.push(['getMilestoneForJob',tenant,id]);return milestone;}};
 const crmRepository={
  async getTask(tenant,id){events.push(['getTask',tenant,id]);if(getTask)return getTask(tenant,id);if(task)return task;throw missing();},
  async createTask(input){events.push(['createTask']);created.push(input);if(createTask)return createTask(input);return {taskId:input.taskId,subjectId:input.subjectId};}
 };
 return {events,created,handlers:createGrantsJobHandlers({grantsRepository,crmRepository,moduleService})};
}
const run=(f,payload)=>f.handlers[KIND](job(payload));
const wrote=f=>f.events.filter(([name])=>name==='createTask').length;

test('the reminder handler is registered under the planned job kind only, and the kind is a valid durable-job kind',()=>{
 const f=fixture();
 assert.equal(MILESTONE_REMINDER_KIND,KIND);
 assert.deepEqual(Object.keys(f.handlers),[KIND]);
 assert.ok(Object.isFrozen(f.handlers));
 assert.match(KIND,/^[a-z][a-z0-9_.:-]{0,127}$/);
});

test('an open milestone becomes a task whose id is the job id, owned by the milestone owner and attached to the funder',async()=>{
 const f=fixture();
 const result=await run(f);
 assert.deepEqual(result,{outcome:'delivered',replayed:false,taskId:jobId,milestoneId,subjectId:funderId});
 assert.equal(f.created.length,1);
 const {title,[WORKER_TASK_GUARD]:guard,...rest}=f.created[0];
 assert.equal(typeof guard,'function');
 assert.deepEqual(rest,{tenantId,taskId:jobId,subjectId:funderId,ownerIdentityId:owner,actorIdentityId:owner});
 assert.equal(title,'Grant milestone due 2026-09-30: Final report (Community fund)');
 assert.ok(!('dueAt' in f.created[0])||f.created[0].dueAt==null,'a date-only value must not become an instant');
});

test('the task title never exceeds 300 characters, even with long names, and keeps the due date',async()=>{
 const f=fixture({milestone:milestoneRow({name:'N'.repeat(250),grantName:'G'.repeat(250)})});
 await run(f);
 assert.ok(f.created[0].title.length<=300);assert.match(f.created[0].title,/^Grant milestone due 2026-09-30: /);
});

test('an admin-only milestone produces a generic title that names neither the milestone nor the grant',async()=>{
 const f=fixture({milestone:milestoneRow({adminOnly:true,ownerRole:'admin',name:'Confidential audit',grantName:'Secret grant'})});
 await run(f);
 assert.equal(f.created[0].title,'Grant milestone due 2026-09-30');
 assert.doesNotMatch(f.created[0].title,/Confidential|Secret/);
});

test('a due date arriving as a Date is rendered as a plain ISO day',async()=>{
 const f=fixture({milestone:milestoneRow({dueDate:new Date('2026-09-30T00:00:00Z')})});
 await run(f);assert.match(f.created[0].title,/due 2026-09-30:/);
 const bad=fixture({milestone:milestoneRow({dueDate:'soon'})});
 await assert.rejects(()=>run(bad),/due date/i);assert.equal(wrote(bad),0);
});

test('authorization comes first: a suspended or disabled grants or core pack suppresses with module_suspended and reads nothing',async()=>{
 for(const pack of ['grants','core'])for(const state of ['suspended','disabled','retiring']){
  const f=fixture({states:{[pack]:state}});
  const result=await run(f);
  assert.deepEqual([result.outcome,result.reason],['suppressed','module_suspended'],`${pack} ${state}`);
  assert.deepEqual(f.events.filter(([name])=>name!=='authorize'),[],`${pack} ${state}`);
 }
 const f=fixture();await run(f);
 assert.deepEqual(f.events.filter(([name])=>name==='authorize').slice(0,2),[['authorize','grants','job'],['authorize','core','job']]);
});

test('each stale or ineligible milestone is suppressed with its own reason and never writes',async()=>{
 const cases=[
  ['invalid_payload',milestoneRow({grantId:randomUUID()})],['owner_ineligible',milestoneRow({adminOnly:true})],
  ['reminder_disabled',milestoneRow({reminderDaysBefore:null})],['not_open',milestoneRow({grantStage:'closed'})],
  ['missing_milestone',null],['stale_version',milestoneRow({version:3})],['stale_version',milestoneRow({version:1})],['not_open',milestoneRow({status:'completed'})],
  ['owner_ineligible',milestoneRow({ownerRole:null})],['owner_ineligible',milestoneRow({ownerRole:'viewer'})],['owner_ineligible',milestoneRow({ownerRole:'helper'})]
 ];
 for(const [reason,milestone] of cases){
  const f=fixture({milestone});
  assert.deepEqual(await run(f),{outcome:'suppressed',reason,milestoneId},reason);
  assert.equal(wrote(f),0,reason);
 }
 for(const ownerRole of ['owner','admin','staff']){const f=fixture({milestone:milestoneRow({ownerRole})});assert.equal((await run(f)).outcome,'delivered',ownerRole);}
});

test('a milestone whose payload version matches but was completed after enqueue is not_open, and the version check comes before the status check',async()=>{
 const f=fixture({milestone:milestoneRow({status:'completed',version:5})});
 assert.equal((await run(f)).reason,'stale_version');
});

test('a recorded owner who is no longer an active member, or a vanished funder, suppresses instead of failing forever',async()=>{
 const inactive=fixture({createTask:async()=>{throw new PersistenceError(PERSISTENCE_CODES.ISOLATION,'Active tenant membership is required.',{reason:'inactive_membership'});}});
 assert.deepEqual(await run(inactive),{outcome:'suppressed',reason:'owner_ineligible',milestoneId});
 const gone=fixture({createTask:async()=>{throw new PersistenceError(PERSISTENCE_CODES.NOT_FOUND,'CRM subject was not found.');}});
 assert.deepEqual(await run(gone),{outcome:'suppressed',reason:'missing_party',milestoneId});
});

test('malformed payload identifiers or versions are suppressed before any read',async()=>{
 for(const payload of [{milestoneId:'nope'},{milestoneId:undefined},{milestoneId:123},{grantId:'x'},{grantId:undefined},{milestoneVersion:0},{milestoneVersion:'2'},{milestoneVersion:1.5},{milestoneVersion:undefined}]){
  const f=fixture();
  const result=await run(f,payload);
  assert.deepEqual([result.outcome,result.reason],['suppressed','invalid_payload'],JSON.stringify(payload));
  assert.deepEqual(f.events.filter(([name])=>name!=='authorize'),[]);
 }
 const noPayload=fixture();
 assert.equal((await noPayload.handlers[KIND]({tenantId,jobId,kind:KIND})).reason,'invalid_payload');
});

test('the funder from the current milestone row, not the payload, is the task subject',async()=>{
 const other=randomUUID(),f=fixture({milestone:milestoneRow({funderPartyId:other})});
 const result=await run(f);
 assert.equal(f.created[0].subjectId,other);assert.equal(result.subjectId,other);
});

test('a replay of a delivered job reports delivered with replayed:true and creates nothing, even if the milestone moved on',async()=>{
 const f=fixture({task:{taskId:jobId,subjectId:funderId},milestone:milestoneRow({status:'completed',version:9})});
 assert.deepEqual(await run(f),{outcome:'delivered',replayed:true,taskId:jobId,milestoneId,subjectId:funderId});
 assert.equal(wrote(f),0);
 assert.deepEqual(f.events.find(([name])=>name==='getTask'),['getTask',tenantId,jobId]);
 assert.equal(f.events.some(([name])=>name==='getMilestoneForJob'),false);
});

test('a lost create race on the task primary key is resolved as a replay, other conflicts are retried',async()=>{
 let first=true;
 const race=fixture({
  getTask:async()=>{if(first){first=false;throw missing();}return {taskId:jobId,subjectId:funderId};},
  createTask:async()=>{throw new PersistenceError(PERSISTENCE_CODES.CONFLICT,'duplicate key',{pgCode:'23505'});}
 });
 assert.deepEqual(await run(race),{outcome:'delivered',replayed:true,taskId:jobId,milestoneId,subjectId:funderId});
 const serialization=fixture({createTask:async()=>{throw new PersistenceError(PERSISTENCE_CODES.CONFLICT,'serialization',{pgCode:'40001',transactionRetryable:true});}});
 await assert.rejects(()=>run(serialization),/serialization/);
});

test('infrastructure errors propagate so the worker retries the job',async()=>{
 const boom=message=>()=>{throw new Error(message);};
 const ok={getMilestoneForJob:async()=>milestoneRow()},crm={getTask:async()=>{throw missing();},createTask:async()=>({})};
 const control=createGrantsJobHandlers({grantsRepository:ok,crmRepository:crm,moduleService:{authorize:boom('control plane unavailable')}});
 await assert.rejects(()=>control[KIND](job()),/control plane unavailable/);
 await assert.rejects(()=>run(fixture({createTask:boom('database down')})),/database down/);
 await assert.rejects(()=>run(fixture({getTask:boom('database down')})),/database down/);
 const loader=createGrantsJobHandlers({grantsRepository:{getMilestoneForJob:boom('read failed')},crmRepository:crm,moduleService:{authorize:async()=>({allowed:true})}});
 await assert.rejects(()=>loader[KIND](job()),/read failed/);
 await assert.rejects(()=>run(fixture({createTask:async()=>{throw new PersistenceError(PERSISTENCE_CODES.UNAVAILABLE,'pool exhausted');}})),/pool exhausted/);
});

test('handlers refuse to be built without their dependencies',()=>{
 const ok={grantsRepository:{getMilestoneForJob(){}},crmRepository:{createTask(){},getTask(){}},moduleService:{authorize(){}}};
 assert.doesNotThrow(()=>createGrantsJobHandlers(ok));
 for(const key of Object.keys(ok))assert.throws(()=>createGrantsJobHandlers({...ok,[key]:undefined}),/required|module service/i,key);
 assert.throws(()=>createGrantsJobHandlers({...ok,crmRepository:{createTask(){}}}),/required/i);
 assert.throws(()=>createGrantsJobHandlers(),/required|module service/i);
});

// ---- worker composition ----

test('createProductionJobHandlers registers the grants handler only when a grants repository is supplied',()=>{
 const base={crmRepository:{processTaskReminder(){},createTask(){},getTask(){}},moduleService:{authorize(){}}};
 assert.deepEqual(Object.keys(createProductionJobHandlers(base)).sort(),['crm.task_reminder','platform.noop']);
 const merged=createProductionJobHandlers({...base,grantsRepository:{getMilestoneForJob(){}}});
 assert.deepEqual(Object.keys(merged).sort(),['crm.task_reminder',KIND,'platform.noop']);
 const both=createProductionJobHandlers({...base,grantsRepository:{getMilestoneForJob(){}},fundraisingRepository:{getGiftForJob(){}}});
 assert.deepEqual(Object.keys(both).sort(),['crm.task_reminder','fundraising.acknowledgement_task',KIND,'platform.noop']);
 assert.ok(Object.isFrozen(merged));
});

test('the merged grants handler is gated by the module service like every other job',async()=>{
 const created=[];
 const handlers=createProductionJobHandlers({
  crmRepository:{processTaskReminder(){},getTask:async()=>{throw missing();},createTask:async input=>{created.push(input);return {};}},
  moduleService:{authorize:async({code})=>({allowed:code!=='grants'})},
  grantsRepository:{getMilestoneForJob:async()=>milestoneRow()}
 });
 assert.equal((await handlers[KIND](job())).reason,'module_suspended');
 assert.equal(created.length,0);
});

test('the worker turns a module_suspended outcome from a grants job into a deferral, not a completion',async()=>{
 const handlers=createProductionJobHandlers({crmRepository:{processTaskReminder(){},getTask(){},createTask(){}},moduleService:{authorize:async()=>({allowed:false})},grantsRepository:{getMilestoneForJob:async()=>milestoneRow()}});
 const claimed={...job(),leaseOwner:'w1',attempts:1},events=[],controller=new AbortController();
 let served=false;
 const repository={claim:async()=>{if(served)return [];served=true;return [claimed];},complete:async()=>{events.push('complete');controller.abort();},retry:async()=>{events.push('retry');controller.abort();},defer:async input=>{events.push(['defer',input.jobId]);controller.abort();},heartbeat:async job=>job};
 await runWorker({repository,handlers,signal:controller.signal,tenantIds:[tenantId],pollIntervalMs:5,busyPollIntervalMs:5,sleepFn:()=>new Promise(resolve=>setTimeout(resolve,1)),log(){}});
 assert.deepEqual(events,[['defer',claimed.jobId]]);
});

test('loadGrantsRepository builds the repository from the tenant pool and job repository',async()=>{
 const tenantPool={tag:'pool'},jobRepository={tag:'jobs'},built=[],stub={tag:'repository'};
 const repo=await loadGrantsRepository({tenantPool,jobRepository,importModule:async()=>({createGrantsRepository:args=>{built.push(args);return stub;}})});
 assert.equal(repo,stub);assert.deepEqual(built,[{tenantPool,jobRepository}]);
});

test('loadGrantsRepository tolerates only an absent repository module and logs worker_grants_unavailable, never other failures',async()=>{
 const logs=[];
 const absent=Object.assign(new Error("Cannot find module '/app/server/production/grantsRepository.js' imported from /app/server/production/worker.js"),{code:'ERR_MODULE_NOT_FOUND'});
 assert.equal(await loadGrantsRepository({tenantPool:{},jobRepository:{},importModule:async()=>{throw absent;},log:entry=>logs.push(entry)}),null);
 assert.equal(logs[0].event,'worker_grants_unavailable');
 // The fundraising module being absent must not be mistaken for grants being absent.
 const fundraisingAbsent=Object.assign(new Error("Cannot find module '/app/server/production/fundraisingRepository.js' imported from /app/server/production/grantsRepository.js"),{code:'ERR_MODULE_NOT_FOUND'});
 await assert.rejects(()=>loadGrantsRepository({tenantPool:{},jobRepository:{},importModule:async()=>{throw fundraisingAbsent;}}),/fundraisingRepository/);
 const other=Object.assign(new Error("Cannot find module 'pg-nope' imported from /app/server/production/grantsRepository.js"),{code:'ERR_MODULE_NOT_FOUND'});
 await assert.rejects(()=>loadGrantsRepository({tenantPool:{},jobRepository:{},importModule:async()=>{throw other;}}),/pg-nope/);
 await assert.rejects(()=>loadGrantsRepository({tenantPool:{},jobRepository:{},importModule:async()=>{throw new SyntaxError('broken');}}),/broken/);
 await assert.rejects(()=>loadGrantsRepository({tenantPool:{},jobRepository:{},importModule:async()=>({})}),/createGrantsRepository/);
});

test('unclassified isolation and database audit permission failures propagate for retry',async()=>{
 for(const detail of [{},{pgCode:'42501'},{reason:'audit_context'}]){
  const failure=new PersistenceError(PERSISTENCE_CODES.ISOLATION,'audit unavailable',detail);
  await assert.rejects(()=>run(fixture({createTask:async()=>{throw failure;}})),error=>error===failure);
 }
});


test('reminders recheck the locked source on the CRM insert session before any task or audit write',async()=>{
 for(const [reason,change] of [
  ['stale_version',{version:3}],['owner_ineligible',{ownerRole:'viewer'}],['stale_version',{ownerIdentityId:randomUUID()}],
  ['owner_ineligible',{adminOnly:true}],['not_open',{status:'completed'}],['reminder_disabled',{reminderDaysBefore:null}],
  ['stale_version',{version:3,grantName:'Changed'}],['module_suspended',{moduleSuspended:true}]
 ]){
  const session={async query(){assert.fail('No CRM write or audit before checking the locked source');}};
  const crmRepository=createCrmRepository({tenantPool:{withTransaction:async(id,fn)=>fn(session),withTenantSession:async()=>{throw missing();}}});
  const grantsRepository={async getMilestoneForJob(tenant,id,options){
   if(!options)return milestoneRow();
   assert.equal(options.session,session);assert.equal(options.ownerIdentityId,owner);assert.equal(options.grantId,grantId);
   return milestoneRow(change);
  }};
  const handlers=createGrantsJobHandlers({grantsRepository,crmRepository,moduleService:{authorize:async()=>({allowed:true})}});
  assert.deepEqual(await handlers[KIND](job()),{outcome:'suppressed',reason,milestoneId});
 }
});

test('a grant edit without a replacement milestone job retries instead of completing a stale delivery',async()=>{
 for(const change of [{grantName:'Changed'},{funderPartyId:randomUUID()}]){
  const session={async query(){assert.fail('The stale task must not reach CRM');}};
  const crmRepository=createCrmRepository({tenantPool:{withTransaction:async(id,fn)=>fn(session),withTenantSession:async()=>{throw missing();}}});
  const grantsRepository={getMilestoneForJob:async(tenant,id,options)=>milestoneRow(options?change:{})};
  const handlers=createGrantsJobHandlers({grantsRepository,crmRepository,moduleService:{authorize:async()=>({allowed:true})}});
  await assert.rejects(handlers[KIND](job()),error=>error.code===PERSISTENCE_CODES.CONFLICT&&error.detail?.reason==='grant_changed');
 }
});

test('the task creation event identifies the exact reminder and never includes private milestone names',async()=>{
 let task,event,lookup;
 const session={async query(sql,args){
  if(sql.includes('/*task:get*/')){
   lookup=args[2];
   return {rows:task?[{...task,creation_matches:event[1]===lookup}]:[]};
  }
  if(sql.includes('/*subject:get*/'))return {rows:[{subject_id:funderId}]};
  if(sql.includes('/*membership:active*/'))return {rows:[{active:true}]};
  if(sql.includes('/*task:insert*/')){
   task={tenant_id:args[0],task_id:args[1],subject_id:args[2],title:args[3],owner_identity_id:args[5],version:1};
   return {rows:[task]};
  }
  if(sql.includes('/*task-event:insert*/')){event=args;return {rows:[]};}
  assert.fail(sql);
 }};
 const pool={withTransaction:async(id,fn)=>fn(session),withTenantSession:async(id,fn)=>fn(session)};
 const crmRepository=createCrmRepository({tenantPool:pool});
 const grantsRepository={getMilestoneForJob:async()=>milestoneRow({adminOnly:true,ownerRole:'owner'})};
 const handlers=createGrantsJobHandlers({grantsRepository,crmRepository,moduleService:{authorize:async()=>({allowed:true})}});
 assert.equal((await handlers[KIND](job())).replayed,false);
 assert.equal(task.title,'Grant milestone due 2026-09-30');
 assert.deepEqual(JSON.parse(event[6]),{status:'open'});
 assert.equal(event[1],lookup);
 assert.equal((await handlers[KIND](job())).replayed,true);
 for(const payload of [{milestoneVersion:3},{grantId:randomUUID()},{milestoneId:randomUUID()}]){
  assert.equal((await handlers[KIND](job(payload))).reason,'task_identity_conflict');
 }
});
