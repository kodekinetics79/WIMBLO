// The worker's list of workspaces: every one that has something to do now, and no other.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {MIGRATIONS} from '../../server/persistence/index.js';
import {createJobRepository} from '../../server/production/jobRepository.js';
import {runWorker,workspacesWithWork} from '../../server/production/worker.js';
import {mergeFixture} from './partyMergeFixture.js';

const KINDS=['crm.task_reminder','work.run'],BACKUP='platform.tenant_backup';
async function setup(t,options){
 const f=await mergeFixture(t,options),jobs=createJobRepository({tenantPool:f.tenantPool});
 // The owner stands in for the control role, whose right to call the function is checked with the other grants.
 const list=(over={})=>workspacesWithWork({controlPool:f.owner,kinds:KINDS,...over})();
 const admin=(sql,values=[])=>f.owner.withAdminSession(s=>s.query(sql,values)).then(result=>result.rows);
 const job=(tenantId,over={})=>jobs.enqueue({tenantId,kind:'work.run',idempotencyKey:randomUUID(),payload:{},...over});
 // The rows' own guards are not what is tested here.
 const plant=(table,sql,values)=>f.owner.withAdminSession(async s=>{
  await s.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
  try{return await s.query(sql,values);}finally{await s.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);}
 });
 return {f,jobs,list,admin,job,plant};
}
const soon=()=>new Date(Date.now()+3_600_000);

test('a workspace is listed for each kind of due work, and only while it is due',async t=>{
 const {f,jobs,list,admin,job,plant}=await setup(t),a=await f.world({modules:['core']}),b=await f.world({modules:['core']}),{tenantId}=a;
 assert.deepEqual(await list(),[],'nothing to do, nobody to visit');
 // Jobs, reminders among them.
 await job(tenantId,{availableAt:soon()});await job(tenantId,{kind:'other.kind'});
 assert.deepEqual(await list(),[],'later work and work this process cannot do');
 const made=await job(tenantId,{maxAttempts:2});
 assert.deepEqual(await list(),[tenantId]);
 const [lease]=await jobs.claim({tenantId,workerId:'w1',kinds:KINDS});
 assert.equal(lease.jobId,made.jobId);
 assert.deepEqual(await list(),[],'someone is on it');
 // The worker died: the job is taken again, and after the last attempt it is still swept to the dead letters.
 const lapse=()=>plant('wimblo_platform.durable_jobs',"UPDATE wimblo_platform.durable_jobs SET lease_expires_at=now()-interval '1 second' WHERE job_id=$1",[made.jobId]);
 await lapse();
 assert.deepEqual(await list(),[tenantId]);
 await jobs.claim({tenantId,workerId:'w2',kinds:KINDS});await lapse();
 assert.deepEqual(await list(),[tenantId]);
 assert.deepEqual(await jobs.claim({tenantId,workerId:'w3',kinds:KINDS}),[]);
 assert.deepEqual(await admin('SELECT state FROM wimblo_platform.durable_jobs WHERE job_id=$1',[made.jobId]),[{state:'dead_lettered'}]);
 assert.deepEqual(await list(),[]);
 // The sweep takes any kind, so an expired last attempt counts whoever can run it.
 const odd=await job(tenantId,{kind:'odd.kind',maxAttempts:1});
 await jobs.claim({tenantId,workerId:'w1',kinds:['odd.kind']});
 await plant('wimblo_platform.durable_jobs',"UPDATE wimblo_platform.durable_jobs SET lease_expires_at=now()-interval '1 second' WHERE job_id=$1",[odd.jobId]);
 assert.deepEqual(await list(),[tenantId]);
 await jobs.claim({tenantId,workerId:'w3',kinds:KINDS});
 assert.deepEqual(await list(),[]);
 // Backups: once a day for every active workspace, and only where they are switched on.
 const both=[tenantId,b.tenantId].sort(),day=new Date().toISOString().slice(0,10);
 assert.deepEqual(await list({backups:true}),both);
 await job(tenantId,{kind:BACKUP,idempotencyKey:'tenant-backup:'+day,availableAt:soon()});
 assert.deepEqual(await list({backups:true}),[b.tenantId]);
 await admin("UPDATE tenants SET status='suspended' WHERE tenant_id=$1",[b.tenantId]);
 assert.deepEqual(await list({backups:true}),[],'a suspended workspace is not visited');
 await job(b.tenantId);
 assert.deepEqual(await list(),[]);
});

test('scheduled reports and notices count when they are due',async t=>{
 const {f,list,admin,plant}=await setup(t),{tenantId,identityId}=await f.world({modules:['core']});
 const reportId=randomUUID(),scheduleId=randomUUID();
 await plant('crm_saved_reports',`INSERT INTO crm_saved_reports(tenant_id,report_id,owner_identity_id,name,dataset,definition) VALUES($1,$2,$3,'Weekly','parties','{}')`,[tenantId,reportId,identityId]);
 await plant('crm_report_schedules',"INSERT INTO crm_report_schedules(tenant_id,schedule_id,report_id,report_version,owner_identity_id,due_at) VALUES($1,$2,$3,1,$4,now()+interval '1 hour')",[tenantId,scheduleId,reportId,identityId]);
 assert.deepEqual(await list(),[]);
 await plant('crm_report_schedules',"UPDATE crm_report_schedules SET due_at=now()-interval '1 second',created_at=now()-interval '1 hour' WHERE schedule_id=$1",[scheduleId]);
 assert.deepEqual(await list(),[tenantId]);
 await plant('crm_report_schedules',"UPDATE crm_report_schedules SET status='cancelled',version=2,completed_at=now(),updated_at=now() WHERE schedule_id=$1",[scheduleId]);
 assert.deepEqual(await list(),[]);
 // Notices only where a receiver is connected: without one they are never sent.
 const party=await f.world({modules:['core']});
 const partyId=await party.person('Notice Person');
 await plant('crm_notices',"INSERT INTO crm_notices(tenant_id,event_id,credential_id,party_id,occurred_at,status,attempts,next_at,version) VALUES($1,$2,$3,$4,now(),'pending',0,now()-interval '1 second',1)",[party.tenantId,randomUUID(),randomUUID(),partyId]);
 assert.deepEqual(await list(),[]);
 assert.deepEqual(await list({notices:true}),[party.tenantId]);
 await plant('crm_notices',"UPDATE crm_notices SET next_at=now()+interval '1 hour' WHERE tenant_id=$1",[party.tenantId]);
 assert.deepEqual(await list({notices:true}),[]);
 assert.equal((await admin('SELECT count(*)::int n FROM crm_notices'))[0].n,1);
});

test('the worker does the due work and leaves idle workspaces alone',async t=>{
 const {f,jobs,list,job}=await setup(t),worlds=[];
 for(let i=0;i<4;i++)worlds.push(await f.world({modules:['core']}));
 const busy=worlds[2].tenantId,made=[await job(busy),await job(busy)],asked=new Set(),done=[],controller=new AbortController();
 const repository={...jobs,claim:input=>{asked.add(input.tenantId);return jobs.claim(input);}};
 const guard=setTimeout(()=>controller.abort(),15_000);
 await runWorker({repository,tenantIds:list,tenantCacheTtlMs:20,pollIntervalMs:20,busyPollIntervalMs:10,signal:controller.signal,
  handlers:{'work.run':async work=>{done.push(work.jobId);if(done.length===2)controller.abort();}}});
 clearTimeout(guard);
 assert.deepEqual(done.sort(),made.map(x=>x.jobId).sort());
 assert.deepEqual([...asked],[busy]);
});

test('a database upgraded from 109 lists the work it already had',async t=>{
 const {f,list,job}=await setup(t,{upTo:109}),{tenantId}=await f.world({modules:['core']});
 await job(tenantId);
 assert.deepEqual((await f.migrate()).applied.map(entry=>entry.version),MIGRATIONS.slice(109).map(entry=>entry.version));
 assert.deepEqual(await list(),[tenantId]);
});
