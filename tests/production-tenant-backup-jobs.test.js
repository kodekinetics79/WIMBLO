import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {resolveSaasRuntimeConfig} from '../server/production/runtimeConfig.js';
import {createProductionJobHandlers,main,runWorker,startWorkerRuntime} from '../server/production/worker.js';
import {
 TENANT_BACKUP_JOB_KIND,createTenantBackupService,evaluateBackupAges
} from '../server/production/tenantBackupJobs.js';
import {describeWorkspaceBackups,evaluateProductionFoundation,redactedReadinessJson} from '../scripts/production-foundation-check.mjs';
import {placeholderPlan} from '../scripts/restore-drill.mjs';
import {runBackupTenantCli} from '../scripts/backup-tenant.mjs';

const KEY='a'.repeat(64);
const env=()=>({
 NODE_ENV:'production',WIMBLO_RUNTIME:'saas',PROCESS_ROLE:'worker',APP_ORIGIN:'https://app.wimblo.example',
 DATABASE_URL:'postgresql://wimblo_tenant_app:tenant-password@db.example.test/wimblo?sslmode=verify-full',
 CONTROL_DATABASE_URL:'postgresql://wimblo_control_app:control-password@db.example.test/wimblo?sslmode=verify-full',
 MFA_ENCRYPTION_KEY:'c'.repeat(64),SESSION_SECRET:'session-secret-with-at-least-thirty-two-characters',BACKUP_ENCRYPTION_KEY:'b'.repeat(64),
 DOCUMENT_STORAGE_PROVIDER:'s3',DOCUMENT_STORAGE_BUCKET:'wimblo-production-private',DOCUMENT_STORAGE_NAMESPACE:'production',DOCUMENT_STORAGE_PRIVATE_CONFIRMED:'true',
 BACKUP_STORAGE_BUCKET:'wimblo-production-backups',BACKUP_STORAGE_NAMESPACE:'production-backups',BACKUP_STORAGE_PRIVATE_CONFIRMED:'true',
 AWS_REGION:'us-east-1',AWS_ACCESS_KEY_ID:'SYNTHETIC_TEST_ACCESS',AWS_SECRET_ACCESS_KEY:'SYNTHETIC_TEST_SECRET'
});

test('workspace backups are off unless switched on by name, with a 5 MiB start limit',()=>{
 assert.deepEqual(resolveSaasRuntimeConfig(env(),'/srv/wimblo').tenantBackup,{enabled:false,maxBytes:5*1024*1024});
 assert.equal(resolveSaasRuntimeConfig({...env(),TENANT_BACKUP_ENABLED:'false'},'/srv/wimblo').tenantBackup.enabled,false);
 assert.deepEqual(resolveSaasRuntimeConfig({...env(),TENANT_BACKUP_ENABLED:'true',TENANT_BACKUP_MAX_BYTES:'2048'},'/srv/wimblo').tenantBackup,{enabled:true,maxBytes:2048});
 assert.equal(resolveSaasRuntimeConfig({...env(),TENANT_BACKUP_ENABLED:'true',TENANT_BACKUP_MAX_BYTES:String(8*1024*1024)},'/srv/wimblo').tenantBackup.maxBytes,8*1024*1024);
 for(const TENANT_BACKUP_ENABLED of ['yes','1','TRUE'])assert.throws(()=>resolveSaasRuntimeConfig({...env(),TENANT_BACKUP_ENABLED},'/srv/wimblo'),/TENANT_BACKUP_ENABLED/);
 for(const TENANT_BACKUP_MAX_BYTES of ['0','1023',String(8*1024*1024+1),'5MB'])assert.throws(()=>resolveSaasRuntimeConfig({...env(),TENANT_BACKUP_ENABLED:'true',TENANT_BACKUP_MAX_BYTES},'/srv/wimblo'),/TENANT_BACKUP_MAX_BYTES/);
});

test('an empty size limit means the default, and a bad one stops nothing while backups are off',()=>{
 for(const PROCESS_ROLE of ['worker','web']){
  const config=changes=>resolveSaasRuntimeConfig({...env(),PROCESS_ROLE,TRUSTED_PROXY_CIDRS:'10.0.0.0/8',...changes},'/srv/wimblo').tenantBackup;
  assert.deepEqual(config({TENANT_BACKUP_ENABLED:'true',TENANT_BACKUP_MAX_BYTES:''}),{enabled:true,maxBytes:5*1024*1024});
  for(const TENANT_BACKUP_MAX_BYTES of ['','5MB','0',String(64*1024*1024)])assert.deepEqual(config({TENANT_BACKUP_MAX_BYTES}),{enabled:false,maxBytes:5*1024*1024});
 }
});

test('the worker touches backup storage only when backups are switched on',async()=>{
 const built=[];
 const start=changes=>main({...env(),...changes},{createBackupStorage:()=>{built.push(changes);return {};},certifyPools:async()=>{throw new Error('stop before polling');}});
 await assert.rejects(()=>start({}),/stop before polling/);
 assert.deepEqual(built,[]);
 await assert.rejects(()=>start({TENANT_BACKUP_ENABLED:'true'}),/stop before polling/);
 assert.equal(built.length,1);
});

test('the backup handler is registered only when a backup service exists',()=>{
 const base={crmRepository:{processTaskReminder(){}},moduleService:{authorize(){}}};
 assert.equal(TENANT_BACKUP_JOB_KIND in createProductionJobHandlers(base),false);
 assert.equal(typeof createProductionJobHandlers({...base,tenantBackups:{run(){}}})[TENANT_BACKUP_JOB_KIND],'function');
});

// Fakes for the two database roles, the repository and the store.
function world({status='active',estimate=100,storeError=null,auditError=null}={}){
 const tenantId=randomUUID(),events=[],audit=[],jobs=[];
 const controlPool={withAdminSession:fn=>fn({async query(sql,params){
  if(/tenant_state/.test(sql))return {rows:status?[{status}]:[],rowCount:status?1:0};
  if(/INSERT INTO wimblo_platform\.control_audit/.test(sql)){
   if(auditError)throw auditError;
   audit.push({tenantId:params[0],action:params[1],details:JSON.parse(params[4])});return {rows:[],rowCount:1};
  }
  throw new Error('unexpected control query');
 }})};
 const createRepository=async options=>({
  kind:'fake',tenantId:options.tenantId,options,
  schemaVersion:()=>80,
  withBackupSnapshot:async fn=>{try{return await fn();}catch(error){throw new Error(error.message);}},
  estimateTenantBytes:async()=>estimate,
  exportTenant:async()=>{events.push('export');return {format:'wimblo-persistence-tenant-dump',version:1,tenantId:options.tenantId,tenantData:{}};},
  snapshotDigest:async()=>({tenantId:options.tenantId})
 });
 let stored=null;
 const store={offHost:true,private:true,versioned:true,
  async putImmutable({bytes}){events.push('upload');if(storeError)throw storeError;stored=bytes;return {key:'backups/object',versionId:'v1'};},
  async readVersion(){return stored;}
 };
 const jobRepository={async enqueue(input){jobs.push(input);return {created:true};}};
 const logs=[];
 const service=(options={})=>createTenantBackupService({tenantPool:{},controlPool,jobRepository,store,encryptionKey:KEY,maxBytes:1024,createRepository,log:entry=>logs.push(entry),...options});
 return {tenantId,events,audit,jobs,logs,service,jobRepository};
}

test('one backup job per workspace and UTC day, at low priority with 25 attempts',async()=>{
 const w=world();let at=new Date('2026-03-01T23:59:59.000Z');
 const service=w.service({now:()=>at});
 await service.enqueueDue({tenantId:w.tenantId});await service.enqueueDue({tenantId:w.tenantId});
 at=new Date('2026-03-02T00:00:00.000Z');await service.enqueueDue({tenantId:w.tenantId});
 assert.deepEqual(w.jobs.map(job=>[job.tenantId,job.kind,job.idempotencyKey,job.maxAttempts,job.priority,job.payload]),[
  [w.tenantId,TENANT_BACKUP_JOB_KIND,'tenant-backup:2026-03-01',25,-10,{day:'2026-03-01'}],
  [w.tenantId,TENANT_BACKUP_JOB_KIND,'tenant-backup:2026-03-02',25,-10,{day:'2026-03-02'}]
 ]);
});

test('a failed enqueue is tried again on the next poll',async()=>{
 const w=world();let failures=1;
 const jobRepository={async enqueue(input){if(failures--)throw new Error('database unavailable');return w.jobRepository.enqueue(input);}};
 const service=w.service({jobRepository});
 await assert.rejects(()=>service.enqueueDue({tenantId:w.tenantId}));
 await service.enqueueDue({tenantId:w.tenantId});
 assert.equal(w.jobs.length,1);
});

test('a successful backup is recorded as verified with its exact stored version and no contents',async()=>{
 const w=world();
 const result=await w.service().run({tenantId:w.tenantId});
 assert.equal(result.outcome,'verified');
 assert.equal(w.audit.length,1);
 assert.equal(w.audit[0].action,'backup.verified');
 assert.deepEqual(Object.keys(w.audit[0].details).sort(),['bytes','key','schemaVersion','sha256','versionId']);
 assert.equal(w.audit[0].details.versionId,'v1');
});

test('an unknown workspace is never backed up: an empty archive must not count as verified',async()=>{
 const w=world({status:null});
 await assert.rejects(()=>w.service().run({tenantId:w.tenantId}),{code:'BACKUP_TENANT_UNKNOWN'});
 assert.deepEqual(w.events,[]);
 assert.equal(w.audit.some(row=>row.action==='backup.verified'),false);
});

test('a workspace over the start limit fails visibly before its rows are loaded',async()=>{
 const w=world({estimate:1025});
 await assert.rejects(()=>w.service().run({tenantId:w.tenantId}),{code:'BACKUP_TOO_LARGE'});
 assert.deepEqual(w.events,[]);
 assert.deepEqual(w.audit.map(row=>[row.action,row.details]),[['backup.failed',{code:'BACKUP_TOO_LARGE'}]]);
 const fits=world({estimate:1024});
 assert.equal((await fits.service().run({tenantId:fits.tenantId})).outcome,'verified');
});

test('a storage failure records a code only and fails the job',async()=>{
 const secret='https://account:key@storage.example.test';
 const w=world({storeError:new Error(secret)});
 await assert.rejects(()=>w.service().run({tenantId:w.tenantId}),error=>error.code==='BACKUP_STORAGE_FAILED'&&!error.message.includes(secret));
 assert.deepEqual(w.audit.map(row=>[row.action,row.details]),[['backup.failed',{code:'BACKUP_STORAGE_FAILED'}]]);
 assert.equal(JSON.stringify(w.logs).includes(secret),false);
});

test('a backup whose verification cannot be recorded is a failed job',async()=>{
 const w=world({auditError:new Error('control database unavailable')});
 await assert.rejects(()=>w.service().run({tenantId:w.tenantId}),{code:'BACKUP_RECORD_FAILED'});
});

test('a worker that lost its lease uploads nothing and records nothing',async()=>{
 const w=world();
 await assert.rejects(()=>w.service().run({tenantId:w.tenantId,signal:AbortSignal.abort()}),{code:'BACKUP_LEASE_LOST'});
 assert.equal(w.events.includes('upload'),false);
 assert.deepEqual(w.audit,[]);
});

test('a lease lost while uploading records nothing',async()=>{
 const w=world(),controller=new AbortController();
 let stored;
 const store={offHost:true,private:true,versioned:true,
  async putImmutable({bytes}){stored=bytes;controller.abort();return {key:'backups/object',versionId:'v1'};},
  async readVersion(){return stored;}
 };
 await assert.rejects(()=>w.service({store}).run({tenantId:w.tenantId,signal:controller.signal}),{code:'BACKUP_LEASE_LOST'});
 assert.ok(stored);
 assert.deepEqual(w.audit,[]);
});

// The tenant role's view of how many of this job's attempts died with their worker.
const attemptsLost=(n,asked=[])=>({withTransaction:(tenantId,fn)=>fn({async query(sql,params){asked.push({tenantId,sql,params});return {rows:[{lost:n}],rowCount:1};}})});

test('after three attempts lost with their worker the backup is refused for good, before anything is loaded',async()=>{
 const w=world(),jobId=randomUUID(),asked=[];
 await assert.rejects(()=>w.service({tenantPool:attemptsLost(3,asked)}).run({tenantId:w.tenantId,jobId}),error=>error.code==='BACKUP_WORKER_LOST'&&error.final===true);
 assert.deepEqual(w.events,[]);
 assert.deepEqual(w.audit.map(row=>[row.action,row.details]),[['backup.failed',{code:'BACKUP_WORKER_LOST'}]]);
 assert.deepEqual([asked[0].tenantId,asked[0].params],[w.tenantId,[w.tenantId,jobId]]);
 assert.match(asked[0].sql,/durable_job_attempts.*LEASE_EXPIRED/s);
 const again=world();
 assert.equal((await again.service({tenantPool:attemptsLost(2)}).run({tenantId:again.tenantId,jobId})).outcome,'verified');
});

test('an oversized workspace is final; a storage failure is not',async()=>{
 const big=world({estimate:1025});
 await assert.rejects(()=>big.service().run({tenantId:big.tenantId}),error=>error.final===true);
 const down=world({storeError:new Error('unreachable')});
 await assert.rejects(()=>down.service().run({tenantId:down.tenantId}),error=>error.final!==true);
});

test('the worker gives a final backup failure no further attempt, and leaves other job kinds alone',async()=>{
 const tenants=[randomUUID(),randomUUID()],controller=new AbortController(),retried={};
 const pending=new Map([[tenants[0],TENANT_BACKUP_JOB_KIND],[tenants[1],'work.run']]);
 const repository={
  async claim({tenantId}){const kind=pending.get(tenantId);pending.delete(tenantId);return kind?[{...leased(tenantId,kind),maxAttempts:25}]:[];},
  async complete(){throw new Error('unexpected completion');},
  async retry(input){retried[input.kind]=[input.attempts,input.maxAttempts];if(Object.keys(retried).length===2)controller.abort();}
 };
 const fails=async()=>{throw Object.assign(new Error('no'),{code:'BACKUP_TOO_LARGE',final:true});};
 await runWorker({repository,handlers:{[TENANT_BACKUP_JOB_KIND]:fails,'work.run':fails},signal:controller.signal,tenantIds:tenants,pollIntervalMs:1,busyPollIntervalMs:1,log:()=>{}});
 assert.deepEqual(retried,{[TENANT_BACKUP_JOB_KIND]:[1,1],'work.run':[1,25]});
});

const leased=(tenantId,kind)=>({tenantId,jobId:randomUUID(),kind,payload:{},version:2,attempts:1,maxAttempts:3,state:'leased',leaseOwner:'backup-worker'});

test('a worker runs one backup at a time and keeps running other jobs beside it',async()=>{
 const tenants=[randomUUID(),randomUUID(),randomUUID()],controller=new AbortController(),claims=[];
 const pending=new Map([[tenants[0],[TENANT_BACKUP_JOB_KIND]],[tenants[1],[TENANT_BACKUP_JOB_KIND]],[tenants[2],['work.run']]]);
 let running=0,most=0,done=0,otherRanDuringBackup=false;
 const repository={
  async claim({tenantId,kinds}){
   claims.push(kinds);const list=pending.get(tenantId),index=list.findIndex(kind=>kinds.includes(kind));
   return index<0?[]:[leased(tenantId,list.splice(index,1)[0])];
  },
  async complete(){},async retry(){throw new Error('unexpected retry');}
 };
 const finish=()=>{if(++done===3)controller.abort();};
 await runWorker({repository,signal:controller.signal,concurrency:4,tenantIds:tenants,pollIntervalMs:1,workerId:'backup-worker',handlers:{
  [TENANT_BACKUP_JOB_KIND]:async()=>{most=Math.max(most,++running);await new Promise(resolve=>setTimeout(resolve,30));running--;finish();},
  'work.run':async()=>{otherRanDuringBackup=running===1;finish();}
 }});
 assert.equal(most,1);
 assert.equal(done,3);
 assert.equal(otherRanDuringBackup,true);
});

test('one workspace whose backup cannot be scheduled never stops the others',async()=>{
 const [broken,healthy]=[randomUUID(),randomUUID()],controller=new AbortController(),scheduled=[],logs=[];
 const repository={async claim(){return [];},async complete(){},async retry(){}};
 const backupScheduler={async enqueueDue({tenantId}){
  if(tenantId===broken)throw Object.assign(new Error('secret detail'),{code:'PERSISTENCE_UNAVAILABLE'});
  scheduled.push(tenantId);controller.abort();
 }};
 await runWorker({repository,backupScheduler,signal:controller.signal,tenantIds:[broken,healthy],pollIntervalMs:1,handlers:{'work.run':async()=>{}},log:entry=>logs.push(entry)});
 assert.deepEqual(scheduled,[healthy]);
 assert.deepEqual(logs.map(entry=>[entry.event,entry.tenantId,entry.code]),[['worker_backup_schedule_failed',broken,'PERSISTENCE_UNAVAILABLE']]);
 assert.equal(JSON.stringify(logs).includes('secret detail'),false);
});

test('the worker runtime hands the backup scheduler to the polling loop',async()=>{
 const backupScheduler={enqueueDue(){}};let received;
 const runtime=await startWorkerRuntime({config:{processRole:'worker',limits:{jobConcurrency:1}},repository:{},handlers:{},tenantIds:[],backupScheduler,signal:AbortSignal.abort(),run:async options=>{received=options;}});
 await runtime.close();
 assert.equal(received.backupScheduler,backupScheduler);
});

test('backup age passes at exactly 24 hours and fails one second later, or when missing',()=>{
 const row=(ageSeconds,status='active')=>({tenantId:randomUUID(),status,ageSeconds});
 assert.equal(evaluateBackupAges([row(86400),row(0)]).valid,true);
 const stale=row(86401),missing=row(null);
 const report=evaluateBackupAges([row(10),stale,missing]);
 assert.equal(report.valid,false);
 assert.deepEqual(report.stale,[stale.tenantId]);
 assert.deepEqual(report.missing,[missing.tenantId]);
 assert.equal(report.checked,3);
});

test('finding no active workspace is a failed check, and unscheduled workspaces are listed with their newest archive age',()=>{
 assert.equal(evaluateBackupAges([]).valid,false);
 const day=86400,row=(status,ageSeconds)=>({tenantId:randomUUID(),status,ageSeconds});
 const suspended=row('suspended',null),closing=row('closing',25*day),held=row('legal_hold',25*day+1),active=row('active',5);
 assert.equal(evaluateBackupAges([suspended]).valid,false);
 const report=evaluateBackupAges([suspended,closing,held,active]);
 assert.equal(report.valid,true,'unscheduled workspaces are listed, not judged');
 assert.deepEqual(report.unscheduled.map(item=>[item.tenantId,item.status,item.newestArchiveAgeDays,Boolean(item.warning)]),[
  [suspended.tenantId,'suspended',null,true],[closing.tenantId,'closing',25,false],[held.tenantId,'legal_hold',25,true]]);
 assert.deepEqual(report.expiring,[held.tenantId]);
 const failing=row('active',26*day);
 assert.deepEqual(evaluateBackupAges([failing]).expiring,[failing.tenantId]);
 const line=describeWorkspaceBackups(evaluateBackupAges([closing,held,active]));
 assert.ok(line.includes(closing.tenantId)&&line.includes('25 days'),line);
 assert.ok(line.includes('WARNING'),line);
});

test('the operator output says plainly when the backup age was not checked',()=>{
 const output=evidence=>JSON.parse(redactedReadinessJson(evaluateProductionFoundation(evidence)));
 assert.equal(output({}).workspaceBackups,'backup age NOT checked');
 assert.equal('workspaceBackups' in output({workspaceBackups:{valid:false}}),false);
});

test('a manual run with a bad storage setting names the setting and never its value',async()=>{
 const good={...env(),BACKUP_CONFIRM:'RUN_BACKUP'};
 const run=changes=>runBackupTenantCli({argv:['run',randomUUID()],env:{...good,...changes},write:()=>{},poolFactory:()=>({end:async()=>{}})});
 for(const [name,value] of [['BACKUP_STORAGE_BUCKET','Bad_Value_1'],['BACKUP_STORAGE_NAMESPACE','bad/value'],['BACKUP_STORAGE_PRIVATE_CONFIRMED','nope-value'],['BACKUP_STORAGE_PROVIDER','ftp-value'],['AWS_REGION','mars-value-1']]){
  await assert.rejects(()=>run({[name]:value}),error=>error.configuration===true&&error.message.includes(name)&&!error.message.includes(value),name);
 }
});

test('a malformed size limit does not stop the age check',async()=>{
 const pool={withAdminSession:async()=>[],end:async()=>{}};
 assert.equal(await runBackupTenantCli({argv:['check'],env:{...env(),TENANT_BACKUP_MAX_BYTES:'5MB'},write:()=>{},poolFactory:()=>pool}),2);
});

test('the foundation check blocks on a stale workspace backup and omits the gate when backups are off',()=>{
 assert.equal(evaluateProductionFoundation({}).gates.some(gate=>gate.id==='workspace-backups'),false);
 const gate=evidence=>evaluateProductionFoundation({workspaceBackups:evidence}).gates.find(item=>item.id==='workspace-backups');
 assert.deepEqual(gate({valid:false}),{id:'workspace-backups',status:'Blocked',reason:'WORKSPACE_BACKUP_STALE_OR_MISSING'});
 assert.equal(gate({valid:true}).status,'Pass');
});

test('the drill plans placeholder people only, at the newest membership version any grant records',()=>{
 const [helper,owner,actorOnly,volunteer,team]=[randomUUID(),randomUUID(),randomUUID(),randomUUID(),randomUUID()];
 const plan=placeholderPlan({tenantData:{event_helper_access:[{identity_id:helper,actor_identity_id:owner,membership_version:4}],
  membership_access_events:[{identity_id:helper,membership_version:7}],volunteer_self_access:[{identity_id:volunteer,membership_version:3}]}},
  {identityIds:[helper,owner,actorOnly,volunteer],membershipIdentityIds:[helper,owner,volunteer],teamIds:[team]});
 assert.deepEqual(plan.identities.map(row=>row.identityId),[helper,owner,actorOnly,volunteer]);
 assert.ok(plan.identities.every(row=>row.email.endsWith('@invalid.example')));
 assert.deepEqual(plan.memberships,[{identityId:helper,role:'owner',version:7},{identityId:owner,role:'owner',version:1},{identityId:volunteer,role:'owner',version:3}]);
 assert.deepEqual(plan.teamIds,[team]);
});
