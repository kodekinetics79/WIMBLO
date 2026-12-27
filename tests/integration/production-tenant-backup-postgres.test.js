// Daily workspace backup, age check and restore drill against disposable PostgreSQL and versioned object storage.
// Roles are the production shape: the backup is taken with the tenant and control runtime roles only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import * as s3 from '@aws-sdk/client-s3';
import {
 createPostgresPool,applyMigrations,applicationRoleGrants,controlPlaneRoleGrants,readBackupManifest
} from '../../server/persistence/index.js';
import {createS3BackupStorage} from '../../server/backupStorage.js';
import {createJobRepository} from '../../server/production/jobRepository.js';
import {runWorker} from '../../server/production/worker.js';
import {TENANT_BACKUP_JOB_KIND,createTenantBackupService,readBackupAges,evaluateBackupAges} from '../../server/production/tenantBackupJobs.js';
import {runBackupTenantCli} from '../../scripts/backup-tenant.mjs';
import {runRestoreDrill} from '../../scripts/restore-drill.mjs';
import {collectProductionFoundationEvidence} from '../../scripts/production-foundation-check.mjs';

const BASE=new URL(process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation');
if(BASE.hostname!=='127.0.0.1'||BASE.port!=='57733'||BASE.search)throw new Error('Backup tests require disposable loopback PostgreSQL :57733 without query overrides.');
const KEY='d'.repeat(64);
// Above the signed 32-bit range and not representable as a binary fraction.
const AMOUNTS={a:[999999999999,333333333333,1],b:[7001]};

// The local MinIO has no encryption service, so server-side encryption is asserted by this shim and not sent.
// Versioning, keys and bytes are real.
function minio(){
 const client=new s3.S3Client({endpoint:'http://127.0.0.1:57734',region:'us-east-1',credentials:{accessKeyId:'wimbloverify',secretAccessKey:'wimblo-verify-secret'},forcePathStyle:true,maxAttempts:1,ignoreConfiguredEndpointUrls:true});
 return {client,shim:{async send(command,options){
  delete command.input.ServerSideEncryption;
  const result=await client.send(command,options);
  if([s3.PutObjectCommand,s3.GetObjectCommand,s3.HeadObjectCommand].some(type=>command instanceof type))result.ServerSideEncryption??='AES256';
  return result;
 }}};
}

async function fixture(t){
 const stamp=`${process.pid}_${randomBytes(5).toString('hex')}`,databases={source:`bkp_${stamp}`,drill:`bkp_drill_${stamp}`,worker:`bkp_worker_${stamp}`,used:`bkp_used_${stamp}`},tenantRole=`bkp_t_${stamp}`,controlRole=`bkp_c_${stamp}`,password=randomBytes(20).toString('hex'),pools=[],createdDbs=[],createdRoles=[];
 const admin=createPostgresPool({connectionString:BASE.toString(),max:1,acquireAttempts:1,connectionTimeoutMs:3000});
 const bucket=`wimblo-bkp-${stamp.replaceAll('_','-')}`,namespace='backup-integration',{client,shim}=minio();
 let bucketCreated=false;
 t.after(async()=>{
  const failures=[],attempt=async action=>{try{await action();}catch(error){failures.push(error);}};
  // The operator command ends the pools it opened; ending one twice is the only error ignored here.
  for(const pool of pools.reverse())await attempt(()=>pool.end().catch(error=>{if(!/more than once/.test(error.message))throw error;}));
  for(const database of createdDbs)await attempt(()=>admin.withAdminSession(session=>session.query(`DROP DATABASE ${database} WITH (FORCE)`)));
  for(const role of createdRoles)await attempt(()=>admin.withAdminSession(session=>session.query(`DROP ROLE ${role}`)));
  await attempt(()=>admin.end());
  if(bucketCreated)await attempt(async()=>{for(;;){const page=await client.send(new s3.ListObjectVersionsCommand({Bucket:bucket})),objects=[...(page.Versions||[]),...(page.DeleteMarkers||[])];if(!objects.length)break;await client.send(new s3.DeleteObjectsCommand({Bucket:bucket,Delete:{Objects:objects.map(row=>({Key:row.Key,VersionId:row.VersionId}))}}));}await client.send(new s3.DeleteBucketCommand({Bucket:bucket}));});
  client.destroy();if(failures.length)throw new AggregateError(failures,'Backup fixture cleanup failed');
 });
 await admin.withAdminSession(async session=>{
  for(const role of [tenantRole,controlRole]){await session.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);createdRoles.push(role);}
  for(const database of Object.values(databases)){await session.query(`CREATE DATABASE ${database}`);createdDbs.push(database);}
 });
 const url=(database,role)=>{const value=new URL(BASE);value.pathname='/'+database;if(role){value.username=role;value.password=password;}return value.toString();};
 const poolFor=(database,role)=>{const pool=createPostgresPool({connectionString:url(database,role),max:4,acquireAttempts:1,connectionTimeoutMs:3000});pools.push(pool);return pool;};
 const owner=poolFor(databases.source),tenantPool=poolFor(databases.source,tenantRole),controlPool=poolFor(databases.source,controlRole);
 await owner.withAdminSession(async session=>{await applyMigrations(session);for(const sql of [...applicationRoleGrants(tenantRole),...controlPlaneRoleGrants(controlRole)])await session.query(sql);});
 await client.send(new s3.CreateBucketCommand({Bucket:bucket}));bucketCreated=true;
 await client.send(new s3.PutBucketVersioningCommand({Bucket:bucket,VersioningConfiguration:{Status:'Enabled'}}));
 const store=createS3BackupStorage({provider:'s3',bucket,namespace,region:'us-east-1',privateConfirmed:true,client:shim,
  verifyBucketAccess:async()=>({private:true,bucket,namespace,versioned:true,encryptionAlgorithm:'AES256'})});

 async function workspace(name,{status='active',amounts}){
  const tenantId=randomUUID(),identityId=randomUUID(),partyId=randomUUID(),designationId=randomUUID(),teamId=randomUUID(),marker=`${name}-private-marker-${randomUUID()}`;
  await owner.withAdminSession(async session=>{
   await session.query("INSERT INTO tenants(tenant_id,name,status,residency_profile,database_region,storage_region) VALUES($1,$2,$3,'us-ca','us-east-1','us-east-1')",[tenantId,name,status]);
   await session.query('INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,$3,$4)',[identityId,`${name}-${identityId}@example.invalid`,name,'x']);
   await session.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role) VALUES($1,$2,$3,'owner')",[randomUUID(),tenantId,identityId]);
   await session.query("INSERT INTO wimblo_platform.core_teams(tenant_id,team_id,name,archived) VALUES($1,$2,'Sales',false)",[tenantId,teamId]);
  });
  await owner.withTransaction(tenantId,async session=>{
   await session.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person',$3)",[tenantId,partyId,marker]);
   await session.query("INSERT INTO fundraising_settings(tenant_id,base_currency) VALUES($1,'CAD')",[tenantId]);
   await session.query("INSERT INTO fundraising_designations(tenant_id,designation_id,name) VALUES($1,$2,'General')",[tenantId,designationId]);
   for(const amount of amounts){
    const giftId=randomUUID();
    await session.query(`INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id)
     VALUES($1,$2,$3,'2026-01-02',$4,'CAD','cash','cash',$5)`,[tenantId,giftId,partyId,amount,identityId]);
    await session.query("INSERT INTO fundraising_gift_allocations(tenant_id,gift_id,designation_id,amount_cents,currency) VALUES($1,$2,$3,$4,'CAD')",[tenantId,giftId,designationId,amount]);
   }
   // A workspace with no amounts has no row naming its member.
   if(amounts.length)await session.query(`INSERT INTO sales_team_targets(tenant_id,team_id,team_name,team_version,member_ids,month,currency,target_cents,version,request_id,actor_identity_id)
    VALUES($1,$2,'Sales',1,ARRAY[$3::uuid],'2026-01-01','CAD',5000,1,$4,$3)`,[tenantId,teamId,identityId,randomUUID()]);
  });
  return {tenantId,identityId,partyId,marker};
 }
 const jobRepository=createJobRepository({tenantPool});
 const service=(options={})=>createTenantBackupService({tenantPool,controlPool,jobRepository,store,encryptionKey:KEY,maxBytes:5*1024*1024,log:()=>{},...options});
 const audit=tenantId=>owner.withAdminSession(async session=>(await session.query('SELECT action,details FROM wimblo_platform.control_audit WHERE tenant_id=$1 ORDER BY audit_id',[tenantId])).rows);
 const env={NODE_ENV:'production',DATABASE_URL:`${url(databases.source,tenantRole)}?sslmode=verify-full`,CONTROL_DATABASE_URL:`${url(databases.source,controlRole)}?sslmode=verify-full`,BACKUP_ENCRYPTION_KEY:KEY};
 // The commands require certificate-checked URLs. The disposable server has no TLS, so tests strip that mode here.
 const poolFactory=options=>{const value=new URL(options.connectionString);value.search='';const pool=createPostgresPool({...options,connectionString:value.toString()});pools.push(pool);return pool;};
 return {owner,tenantPool,controlPool,jobRepository,store,service,workspace,audit,env,poolFactory,poolFor,url,databases};
}

const sums=(session,tenantId)=>session.query(`SELECT currency,count(*)::int AS rows,sum(amount_cents)::text AS total FROM fundraising_gifts WHERE tenant_id=$1 GROUP BY currency`,[tenantId]);

test('daily backup: isolated per workspace, one per day across workers, checked, aged and drilled',async t=>{
 const f=await fixture(t);
 const a=await f.workspace('alpha',{amounts:AMOUNTS.a}),b=await f.workspace('beta',{amounts:AMOUNTS.b});
 const references={};

 await t.test('a workspace with no backup fails the age check',async()=>{
  const report=evaluateBackupAges(await f.controlPool.withAdminSession(readBackupAges));
  assert.equal(report.valid,false);
  assert.deepEqual(report.missing,[a.tenantId,b.tenantId].sort());
 });

 await t.test('two workers schedule and run exactly one backup per workspace per day',async()=>{
  for(const service of [f.service(),f.service()])for(const tenantId of [a.tenantId,b.tenantId])await service.enqueueDue({tenantId});
  const jobs=await f.owner.withAdminSession(s=>s.query('SELECT tenant_id::text FROM wimblo_platform.durable_jobs WHERE kind=$1',[TENANT_BACKUP_JOB_KIND]));
  assert.equal(jobs.rowCount,2);
  const service=f.service(),controller=new AbortController(),runs=[];
  const worker=id=>runWorker({repository:f.jobRepository,signal:controller.signal,tenantIds:[a.tenantId,b.tenantId],pollIntervalMs:5,workerId:id,
   handlers:{[TENANT_BACKUP_JOB_KIND]:async job=>{runs.push(job.tenantId);await service.run(job);}}});
  const workers=[worker('one'),worker('two')];
  for(let i=0;i<600;i++){
   const done=await f.owner.withAdminSession(s=>s.query("SELECT count(*)::int AS n FROM wimblo_platform.durable_jobs WHERE kind=$1 AND state='completed'",[TENANT_BACKUP_JOB_KIND]));
   if(done.rows[0].n===2)break;
   await new Promise(resolve=>setTimeout(resolve,50));
  }
  controller.abort();await Promise.all(workers);
  assert.deepEqual(runs.sort(),[a.tenantId,b.tenantId].sort());
  for(const tenantId of [a.tenantId,b.tenantId]){
   const rows=await f.audit(tenantId);
   assert.deepEqual(rows.map(row=>row.action),['backup.verified']);
   references[tenantId]=rows[0].details;
  }
 });

 await t.test('each stored archive holds only its own workspace and refuses a wrong key, another workspace or a changed byte',async()=>{
  for(const [own,other] of [[a,b],[b,a]]){
   const reference=references[own.tenantId];
   const archive=await f.store.readVersion({tenantId:own.tenantId,key:reference.key,versionId:reference.versionId});
   const {dump}=readBackupManifest({archive,encryptionKey:KEY,expectedTenantId:own.tenantId});
   const text=JSON.stringify(dump);
   assert.ok(text.includes(own.marker));
   for(const foreign of [other.marker,other.tenantId,other.identityId,other.partyId])assert.equal(text.includes(foreign),false);
   assert.throws(()=>readBackupManifest({archive,encryptionKey:'e'.repeat(64)}),/authentication failed/);
   assert.throws(()=>readBackupManifest({archive,encryptionKey:KEY,expectedTenantId:other.tenantId}),/does not match/);
   const changed=Buffer.from(archive);changed[changed.length-1]^=1;
   assert.throws(()=>readBackupManifest({archive:changed,encryptionKey:KEY}),/authentication failed/);
   await assert.rejects(()=>f.store.readVersion({tenantId:other.tenantId,key:reference.key,versionId:reference.versionId}));
  }
 });

 await t.test('a storage failure and an oversized workspace are recorded as failed and leave the other workspace alone',async()=>{
  const broken={...f.store,async putImmutable(input){if(input.tenantId===a.tenantId)throw new Error('storage unreachable');return f.store.putImmutable(input);}};
  await assert.rejects(()=>f.service({store:broken}).run({tenantId:a.tenantId}),{code:'BACKUP_STORAGE_FAILED'});
  assert.equal((await f.service({store:broken}).run({tenantId:b.tenantId})).outcome,'verified');
  await assert.rejects(()=>f.service({maxBytes:100}).run({tenantId:a.tenantId}),{code:'BACKUP_TOO_LARGE'});
  const rows=(await f.audit(a.tenantId)).slice(1);
  assert.deepEqual(rows,[{action:'backup.failed',details:{code:'BACKUP_STORAGE_FAILED'}},{action:'backup.failed',details:{code:'BACKUP_TOO_LARGE'}}]);
 });

 await t.test('the estimate counts only the chosen workspace',async()=>{
  const {createPostgresRepository}=await import('../../server/persistence/index.js');
  const estimate=async tenantId=>(await createPostgresRepository({pool:f.tenantPool,tenantId,ensureTenant:false})).estimateTenantBytes();
  const [big,small]=[await estimate(a.tenantId),await estimate(b.tenantId)];
  assert.ok(small>0&&big>small,`${big} ${small}`);
  assert.equal(await estimate(randomUUID()),0);
 });

 await t.test('the age check uses only verified backups and lists inactive workspaces',async()=>{
  const fresh=evaluateBackupAges(await f.controlPool.withAdminSession(readBackupAges));
  assert.equal(fresh.valid,true);
  const old=await f.workspace('old',{amounts:[5]}),idle=await f.workspace('idle',{status:'suspended',amounts:[]});
  const record=(tenantId,action,hours)=>f.controlPool.withAdminSession(s=>s.query(`INSERT INTO wimblo_platform.control_audit(tenant_id,action,target_type,target_id,details,at) VALUES($1,$2,'tenant_backup',$3,'{}',now()-make_interval(hours=>$4))`,[tenantId,action,tenantId,hours]));
  await record(old.tenantId,'backup.verified',25);await record(old.tenantId,'backup.failed',0);
  const report=evaluateBackupAges(await f.controlPool.withAdminSession(readBackupAges));
  assert.equal(report.valid,false);
  assert.deepEqual(report.stale,[old.tenantId]);
  assert.deepEqual(report.missing,[]);
  assert.deepEqual(report.unscheduled.map(row=>[row.tenantId,row.status,row.newestArchiveAgeDays,row.warning]),[[idle.tenantId,'suspended',null,'no verified archive']]);
  // An archive about to expire is named, including for a workspace left with no member or invitation.
  await record(idle.tenantId,'backup.verified',26*24);
  await f.owner.withAdminSession(s=>s.query('DELETE FROM wimblo_platform.memberships WHERE tenant_id=$1',[idle.tenantId]));
  const aged=evaluateBackupAges(await f.controlPool.withAdminSession(readBackupAges));
  assert.deepEqual(aged.unscheduled.map(row=>[row.tenantId,row.newestArchiveAgeDays,Boolean(row.warning)]),[[idle.tenantId,26,true]]);
  assert.deepEqual(aged.expiring,[idle.tenantId]);
  const lines=[];
  assert.equal(await runBackupTenantCli({argv:['check'],env:f.env,poolFactory:f.poolFactory,write:line=>lines.push(line)}),2);
  assert.ok(lines.join('').includes(old.tenantId));
  await f.service().run({tenantId:old.tenantId});
  assert.equal(await runBackupTenantCli({argv:['check'],env:f.env,poolFactory:f.poolFactory,write:()=>{}}),0);
 });

 await t.test('the foundation check collects backup age only when backups are on',async()=>{
  assert.equal((await collectProductionFoundationEvidence({})).workspaceBackups,undefined);
  assert.equal((await collectProductionFoundationEvidence({TENANT_BACKUP_ENABLED:'true'})).workspaceBackups.valid,false);
 });

 await t.test('the operator command runs and lists backups without printing contents or credentials',async()=>{
  const lines=[],options={env:f.env,poolFactory:f.poolFactory,storageFactory:()=>f.store,write:line=>lines.push(line)};
  await assert.rejects(()=>runBackupTenantCli({...options,argv:['run',a.tenantId]}),/BACKUP_CONFIRM=RUN_BACKUP/);
  assert.equal(await runBackupTenantCli({...options,argv:['run',a.tenantId],env:{...f.env,BACKUP_CONFIRM:'RUN_BACKUP'}}),0);
  const ran=JSON.parse(lines.at(-1));
  assert.equal(ran.tenantId,a.tenantId);
  assert.equal(await runBackupTenantCli({...options,argv:['list',a.tenantId]}),0);
  const listed=JSON.parse(lines.at(-1));
  assert.ok(listed.backups.some(row=>row.key===ran.key&&row.versionId===ran.versionId&&row.sha256===ran.sha256));
  assert.ok(listed.backups.every(row=>row.tenantId===a.tenantId));
  const printed=lines.join('');
  assert.equal(printed.includes(a.marker),false);
  assert.equal(printed.includes(KEY),false);
  assert.doesNotMatch(printed,/postgres/);
  references[a.tenantId]=ran;
 });

 // Workspace b's stored archive is the one the worker made, so it holds the worker's own leased job.
 await t.test('an archive made by the worker restores, leased backup job and all',async()=>{
  const reference=references[b.tenantId];
  const archive=await f.store.readVersion({tenantId:b.tenantId,key:reference.key,versionId:reference.versionId});
  const {dump}=readBackupManifest({archive,encryptionKey:KEY,expectedTenantId:b.tenantId});
  assert.ok(JSON.stringify(dump).includes(TENANT_BACKUP_JOB_KIND));
  const result=await runRestoreDrill({storageFactory:()=>f.store,write:()=>{},env:{NODE_ENV:'production',DRILL_CONFIRM:'RESTORE_INTO_DISPOSABLE_DATABASE',DRILL_DATABASE_URL:f.url(f.databases.worker),
   BACKUP_ENCRYPTION_KEY:KEY,DRILL_TENANT_ID:b.tenantId,DRILL_OBJECT_KEY:reference.key,DRILL_OBJECT_VERSION:reference.versionId,DRILL_ARCHIVE_SHA256:reference.sha256}});
  assert.equal(result.verified,true);
  const jobs=await f.poolFor(f.databases.worker).withAdminSession(async s=>(await s.query('SELECT kind,state FROM wimblo_platform.durable_jobs WHERE tenant_id=$1',[b.tenantId])).rows);
  assert.deepEqual(jobs,[{kind:TENANT_BACKUP_JOB_KIND,state:'leased'}]);
 });

 // A worker on a virtual clock: each idle poll moves time on by the poll interval, so minutes of backoff pass at once.
 const onClock=async({workspaceId,outageMs,untilState,others=()=>{}})=>{
  const start=Date.now();let now=start;
  const clock=()=>new Date(now),jobRepository=createJobRepository({tenantPool:f.tenantPool,clock}),controller=new AbortController();
  const store={...f.store,async putImmutable(input){if(now<start+outageMs)throw new Error('storage unreachable');return f.store.putImmutable(input);}};
  const service=f.service({store,jobRepository,now:clock});
  await service.enqueueDue({tenantId:workspaceId});
  const state=async()=>(await f.owner.withAdminSession(s=>s.query('SELECT state FROM wimblo_platform.durable_jobs WHERE tenant_id=$1 AND kind=$2',[workspaceId,TENANT_BACKUP_JOB_KIND]))).rows[0].state;
  let polls=0;
  await runWorker({repository:jobRepository,signal:controller.signal,tenantIds:[workspaceId],pollIntervalMs:5000,workerId:'clock',
   handlers:{[TENANT_BACKUP_JOB_KIND]:job=>service.run(job),'platform.noop':async()=>{}},log:()=>{},
   sleepFn:async ms=>{// Time stands still while a job runs, or its lease would lapse in virtual seconds.
    await new Promise(resolve=>setTimeout(resolve,20));const idle=await state()!=='leased';if(idle)now+=ms;await others({state,jobRepository});if(await state()===untilState||idle&&++polls>2000)controller.abort();}});
  return {state:await state(),elapsed:now-start,clock};
 };

 await t.test('storage that is down for several minutes still gives one good backup that day, without holding up other jobs',async()=>{
  const c=await f.workspace('gamma',{amounts:[11]});
  let other=null,otherWhileWaiting=false;
  const run=await onClock({workspaceId:c.tenantId,outageMs:7*60_000,untilState:'completed',others:async({state,jobRepository})=>{
   if(!other&&await state()==='retry_wait')other=(await jobRepository.enqueue({tenantId:c.tenantId,kind:'platform.noop',idempotencyKey:'beside-backup',payload:{}})).jobId;
   else if(other&&!otherWhileWaiting){
    const done=await f.owner.withAdminSession(s=>s.query("SELECT 1 FROM wimblo_platform.durable_jobs WHERE job_id=$1 AND state='completed'",[other]));
    if(done.rowCount)otherWhileWaiting=await state()!=='completed';
   }
  }});
  assert.equal(run.state,'completed');
  assert.ok(run.elapsed>=7*60_000);
  assert.equal(otherWhileWaiting,true);
  const actions=(await f.audit(c.tenantId)).map(row=>row.action);
  assert.equal(actions.filter(action=>action==='backup.verified').length,1);
  assert.equal(actions.at(-1),'backup.verified');
 });

 await t.test('storage that stays down ends in one dead letter after more than 80 minutes of retries',async()=>{
  const d=await f.workspace('delta',{amounts:[13]});
  const count=async()=>Number((await f.controlPool.withAdminSession(s=>s.query('SELECT wimblo_platform.dead_letter_count() AS n'))).rows[0].n);
  const before=await count();
  const lost=await onClock({workspaceId:d.tenantId,outageMs:Infinity,untilState:'dead_lettered'});
  assert.equal(lost.state,'dead_lettered');
  assert.ok(lost.elapsed>80*60_000,`${lost.elapsed}`);
  assert.equal(await count(),before+1);
  // A later good backup does not clear it: nothing in the application does.
  await f.service().run({tenantId:d.tenantId});
  assert.equal(await count(),before+1);
 });

 const jobRow=async tenantId=>(await f.owner.withAdminSession(s=>s.query('SELECT state,attempts FROM wimblo_platform.durable_jobs WHERE tenant_id=$1 AND kind=$2',[tenantId,TENANT_BACKUP_JOB_KIND]))).rows[0];
 const failedCodes=async tenantId=>(await f.audit(tenantId)).filter(row=>row.action==='backup.failed').map(row=>row.details.code);
 // A worker that dies holds its lease until it expires; the next claim takes the job at once.
 const dieThenRun=async(name,deaths,{maxBytes=5*1024*1024}={})=>{
  const w=await f.workspace(name,{amounts:[17]});
  let now=Date.now(),uploads=0;const clock=()=>new Date(now),jobRepository=createJobRepository({tenantPool:f.tenantPool,clock}),controller=new AbortController();
  const service=f.service({jobRepository,now:clock,maxBytes,store:{...f.store,async putImmutable(input){uploads++;return f.store.putImmutable(input);}}});
  await service.enqueueDue({tenantId:w.tenantId});
  for(let died=0;died<deaths;died++){
   assert.equal((await jobRepository.claim({tenantId:w.tenantId,workerId:`dies-${died}`,kinds:[TENANT_BACKUP_JOB_KIND]})).length,1);
   now+=31_000;
  }
  await runWorker({repository:jobRepository,signal:controller.signal,tenantIds:[w.tenantId],pollIntervalMs:10,workerId:'survivor',log:()=>{},
   handlers:{[TENANT_BACKUP_JOB_KIND]:job=>service.run(job)},
   sleepFn:async()=>{await new Promise(resolve=>setTimeout(resolve,20));if(!['ready','leased'].includes((await jobRow(w.tenantId)).state))controller.abort();}});
  return {uploads,job:await jobRow(w.tenantId),codes:await failedCodes(w.tenantId)};
 };

 await t.test('a backup that kills its worker is tried three times and then dead-lettered, not 25 times',async()=>{
  const refused=await dieThenRun('epsilon',3);
  assert.deepEqual([refused.job.state,refused.job.attempts,refused.uploads,refused.codes],['dead_lettered',4,0,['BACKUP_WORKER_LOST']]);
  const recovered=await dieThenRun('zeta',2);
  assert.deepEqual([recovered.job.state,recovered.job.attempts,recovered.uploads,recovered.codes],['completed',3,1,[]]);
 });

 await t.test('an oversized workspace fails once that day',async()=>{
  const big=await dieThenRun('eta',0,{maxBytes:100});
  assert.deepEqual([big.job,big.uploads,big.codes],[{state:'dead_lettered',attempts:1},0,['BACKUP_TOO_LARGE']]);
 });

 await t.test('any number of later failures never pushes the last good archive out of the list',async()=>{
  const w=await f.workspace('theta',{amounts:[23]});
  const good=await f.service().run({tenantId:w.tenantId});
  await f.owner.withAdminSession(s=>s.query(`INSERT INTO wimblo_platform.control_audit(tenant_id,action,target_type,target_id,details)
   SELECT $1::uuid,'backup.failed','tenant_backup',$1::uuid::text,'{"code":"BACKUP_STORAGE_FAILED"}'::jsonb FROM generate_series(1,250)`,[w.tenantId]));
  for(const argv of [['list',w.tenantId],['list']]){
   const lines=[];
   assert.equal(await runBackupTenantCli({argv,env:f.env,poolFactory:f.poolFactory,write:line=>lines.push(line)}),0);
   const {backups}=JSON.parse(lines.at(-1));
   assert.ok(backups.some(row=>row.action==='backup.verified'&&row.versionId===good.versionId),argv.join(' '));
   assert.ok(backups.length<250);
  }
 });

 await t.test('a restore drill rebuilds one workspace in an empty database with the same counts and exact money',async()=>{
  const source=await f.owner.withTransaction(a.tenantId,async s=>(await sums(s,a.tenantId)).rows);
  assert.deepEqual(source,[{currency:'CAD',rows:3,total:'1333333333333'}]);
  const sourceState=()=>f.owner.withAdminSession(async s=>(await s.query('SELECT (SELECT count(*) FROM parties)::int AS parties,(SELECT count(*) FROM fundraising_gifts)::int AS gifts,(SELECT count(*) FROM wimblo_platform.control_audit)::int AS audit,(SELECT count(*) FROM wimblo_platform.global_identities)::int AS identities')).rows[0]);
  const before=await sourceState(),reference=references[a.tenantId],lines=[];
  const env={NODE_ENV:'production',DRILL_CONFIRM:'RESTORE_INTO_DISPOSABLE_DATABASE',DRILL_DATABASE_URL:f.url(f.databases.drill),DATABASE_URL:f.env.DATABASE_URL,CONTROL_DATABASE_URL:f.env.CONTROL_DATABASE_URL,
   BACKUP_ENCRYPTION_KEY:KEY,DRILL_TENANT_ID:a.tenantId,DRILL_OBJECT_KEY:reference.key,DRILL_OBJECT_VERSION:reference.versionId,DRILL_ARCHIVE_SHA256:reference.sha256};
  const drill=changes=>runRestoreDrill({env:{...env,...changes},storageFactory:()=>f.store,write:line=>lines.push(line)});
  const tables=()=>f.poolFor(f.databases.drill).withAdminSession(async s=>(await s.query("SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','wimblo_platform')")).rows[0].n);
  await assert.rejects(()=>drill({DRILL_CONFIRM:''}),/DRILL_CONFIRM/);
  await assert.rejects(()=>drill({BACKUP_ENCRYPTION_KEY:'e'.repeat(64)}),{code:'PERSISTENCE_VERIFICATION'});
  await assert.rejects(()=>drill({DRILL_TENANT_ID:b.tenantId}));
  await assert.rejects(()=>drill({DRILL_ARCHIVE_SHA256:'0'.repeat(64)}),{code:'DRILL_ARCHIVE_MISMATCH'});
  assert.equal(await tables(),0,'a refused archive must not touch the target');
  await assert.rejects(()=>drill({DRILL_DATABASE_URL:f.url(f.databases.source)}),{code:'DRILL_TARGET_IS_SOURCE'});
  await f.poolFor(f.databases.used).withAdminSession(s=>s.query('CREATE TABLE keep(id int)'));
  await assert.rejects(()=>drill({DRILL_DATABASE_URL:f.url(f.databases.used)}),{code:'DRILL_TARGET_NOT_EMPTY'});

  const result=await drill({});
  assert.equal(result.verified,true);
  assert.deepEqual(result.money.fundraising_gifts,source);
  assert.deepEqual(result.money.fundraising_gift_allocations,source);
  assert.deepEqual(result.money.sales_team_targets,[{currency:'CAD',rows:1,total:'5000'}]);
  assert.equal(result.counts.parties,1);
  assert.equal(result.counts.fundraising_gifts,3);
  assert.ok(Number.isInteger(result.elapsedMs));
  const restored=f.poolFor(f.databases.drill);
  assert.deepEqual(await restored.withTransaction(a.tenantId,async s=>(await sums(s,a.tenantId)).rows),source);
  const people=await restored.withAdminSession(async s=>(await s.query('SELECT normalized_email,password_hash FROM wimblo_platform.global_identities')).rows);
  assert.ok(people.length&&people.every(row=>row.normalized_email.endsWith('@invalid.example')&&row.password_hash==='x'));
  assert.equal((await restored.withAdminSession(s=>s.query('SELECT 1 FROM parties WHERE tenant_id=$1',[b.tenantId]))).rowCount,0);
  assert.equal(lines.join('').includes(a.marker),false);
  await assert.rejects(()=>drill({}),{code:'DRILL_TARGET_NOT_EMPTY'});
  assert.deepEqual(await sourceState(),before,'the drill must not write to the source');
 });
});
