import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createPostgresRepository,createTenantBackup,restoreTenantBackup,verifyRestore,applyMigrations,applicationRoleGrants,controlPlaneRoleGrants,createPostgresPool} from '../../server/persistence/index.js';
import {createControlRepository} from '../../server/production/controlRepository.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createSensitiveAuditService} from '../../server/production/sensitiveAuditService.js';
import {createCrmImportService} from '../../server/production/crmImportService.js';

const BASE_URL=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const ident=value=>{assert.match(value,/^[a-z_][a-z0-9_]{0,62}$/);return '"'+value+'"';};
const dbUrl=(database,user,password)=>{const url=new URL(BASE_URL);url.pathname='/'+database;if(user)url.username=user;if(password)url.password=password;return url.toString();};
const SOURCE='reversal-fixture',PEOPLE='external_key,display_name,first_name,last_name\n';
const people=(...names)=>PEOPLE+names.map(name=>name+',Synthetic '+name+',Synthetic,'+name+'\n').join('');
const orgs=(...names)=>'external_key,display_name,legal_name\n'+names.map(name=>name+',Synthetic '+name+',Synthetic '+name+' Inc\n').join('');
const contacts='external_key,party_type,party_external_key,type,value\nemail1,people,Alex,email,alex@example.invalid\n';
const relationships='external_key,from_party_type,from_party_external_key,to_party_type,to_party_external_key,type,effective_from\nrel1,people,Alex,organizations,Foundation,employee,2026-11-01\n';
const reason='Duplicate synthetic source import';

async function fixture(t){
 const parsed=new URL(BASE_URL);assert.equal(parsed.port,'57733');assert.equal(parsed.hostname,'127.0.0.1');assert.ok(['postgres:','postgresql:'].includes(parsed.protocol));assert.equal(parsed.search,'');
 const stamp=`${process.pid}_${Date.now().toString(36)}_${randomUUID().slice(0,8)}`.toLowerCase(),
 db='wimblo_r_'+stamp,tenantRole='wimblo_r_t_'+stamp,controlRole='wimblo_r_c_'+stamp,password='local-reversal-only';
 const admin=createPostgresPool({connectionString:BASE_URL,acquireAttempts:1,connectionTimeoutMs:3000}),pools=[];
 t.after(async()=>{
  for(const pool of pools.reverse())await pool.end().catch(()=>{});
  try{await admin.withAdminSession(async session=>{
   await session.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()',[db]);
   await session.query('DROP DATABASE IF EXISTS '+ident(db));await session.query('DROP ROLE IF EXISTS '+ident(tenantRole));await session.query('DROP ROLE IF EXISTS '+ident(controlRole));
  });}finally{await admin.end();}
 });
 await admin.withAdminSession(async session=>{
  await session.query("CREATE ROLE "+ident(tenantRole)+" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '"+password+"'");
  await session.query("CREATE ROLE "+ident(controlRole)+" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '"+password+"'");
  await session.query('CREATE DATABASE '+ident(db));
 });
 const owner=createPostgresPool({connectionString:dbUrl(db),max:2}),tenantPool=createPostgresPool({connectionString:dbUrl(db,tenantRole,password),max:4}),controlPool=createPostgresPool({connectionString:dbUrl(db,controlRole,password),max:3});pools.push(owner,tenantPool,controlPool);
 await owner.withAdminSession(async session=>{await applyMigrations(session);for(const sql of applicationRoleGrants(tenantRole))await session.query(sql);for(const sql of controlPlaneRoleGrants(controlRole))await session.query(sql);});
 let time=Date.parse('2026-11-11T12:00:00.000Z');const clock=()=>new Date(time);
 const control=createControlRepository({pool:controlPool,clock}),modules=createModuleService({tenantPool,clock});
 const auditService=createSensitiveAuditService({tenantPool,clock});
 const makeService=(pool=tenantPool)=>createCrmImportService({tenantPool:pool,moduleService:modules,auditService,clock,reconciliationSecret:'real-pg-reversal-integration-secret'}),service=makeService();
 async function tenant(){
  const tenantId=randomUUID();await owner.withAdminSession(session=>session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Reversal test tenant','north-america','us-east-1','us-east-1')",[tenantId]));return tenantId;
 }
 async function actor(tenantId,role){
  const actorIdentityId=randomUUID(),membershipId=randomUUID();await control.createIdentity({identityId:actorIdentityId,email:actorIdentityId+'@example.invalid',displayName:'Synthetic tester',passwordHash:'synthetic-adaptive-hash'});
  const membership=await control.createMembership({membershipId,tenantId,identityId:actorIdentityId,role});
  const auditSession={tenantId,identityId:actorIdentityId,tenant:{tenantId,status:'active'},membership};
  return {tenantId,actorIdentityId,actorRole:role,membershipId,auditSession};
 }
 const tenantA=await tenant(),tenantB=await tenant(),a=await actor(tenantA,'owner'),b=await actor(tenantB,'owner');
 for(const x of [a,b])await modules.enable({tenantId:x.tenantId,code:'core',expectedVersion:0,reason:'Synthetic import reversal integration',actorIdentityId:x.actorIdentityId});
 async function importBatch(actor,entityType,csv,sourceSystem=SOURCE){
  const input={...actor,entityType,csv,sourceSystem,idempotencyKey:randomUUID()},preview=await service.previewEntity(input);
  const commitInput={...input,batchId:preview.batchId,expectedVersion:preview.version,expectedSourceSha256:preview.sourceSha256};
  const batch=await service.commitEntity(commitInput);return {batch,commitInput,input};
 }
 const query=(tenant,sql,args=[])=>tenantPool.withTenantSession(tenant,s=>s.query(sql,args));
 const mapId=async(tenant,entityType,key,source=SOURCE)=>(await query(tenant,'SELECT target_subject_id FROM crm_import_source_mappings WHERE tenant_id=$1 AND entity_type=$2 AND external_key=$3 AND source_system=$4',[tenant,entityType,key,source])).rows[0]?.target_subject_id;
 const review=(actor,batch)=>service.reviewReversal({...actor,batchId:batch.batchId});
 const reverseRequest=(actor,reviewed,overrides={})=>({...actor,batchId:reviewed.batchId,idempotencyKey:randomUUID(),reviewedToken:reviewed.reviewedToken,reason,...overrides});
 return {owner,tenantPool,service,makeService,a,b,actor,importBatch,query,mapId,review,reverseRequest,now:()=>time,advance:ms=>{time+=ms;}};
}

test('real PG reversal retires each typed target, leaves mappings and creation history, and makes replay truthful',async t=>{
 const f=await fixture(t),{a,b,service}=f;
 // Parties with dependencies are intentionally NOT reversible, even after the
 // child contact or relationship is retired. Create independent parent inputs
 // for party reversal.
 const parent=await f.importBatch(a,'people',people('Alex'));
 await f.importBatch(a,'organizations',orgs('Foundation'));
 const cases=[
  ['people',await f.importBatch(a,'people',people('UnusedA','UnusedB')),'parties','party_id','inactive'],
  ['organizations',await f.importBatch(a,'organizations',orgs('UnusedOrg')),'parties','party_id','inactive'],
  ['contacts',await f.importBatch(a,'contacts',contacts),'contact_points','contact_id','retired'],
  ['relationships',await f.importBatch(a,'relationships',relationships),'relationships','relationship_id','ended']
 ];
 for(const [kind,entry,table,id,status] of cases){
  const batch=entry.batch,review=await f.review(a,batch);assert.equal(review.reversedCount,batch.insertedCount);assert.equal(review.entityType,kind);
  f.advance(1);const secondValidReview=await f.review(a,batch);assert.notEqual(secondValidReview.reviewedToken,review.reviewedToken);
  await assert.rejects(()=>f.review(b,batch),{status:404});
  await assert.rejects(()=>service.reverseImport(f.reverseRequest(b,review)),{status:409});
  const request=f.reverseRequest(a,review),receipt=await service.reverseImport(request);
  assert.deepEqual(receipt,{batchId:batch.batchId,entityType:kind,reversedCount:batch.insertedCount,reversedAt:receipt.reversedAt});
  assert.deepEqual(await service.reverseImport(request),receipt);
  assert.deepEqual(await f.review(a,batch),{batchId:batch.batchId,entityType:kind,reversedCount:batch.insertedCount,reversal:receipt});
  await assert.rejects(()=>service.reverseImport({...request,reason:'Different reversal reason'}),{status:409});
  await assert.rejects(()=>service.reverseImport({...request,reviewedToken:secondValidReview.reviewedToken}),{status:409});
  await assert.rejects(()=>service.reverseImport({...request,idempotencyKey:randomUUID()}),{status:409});
  assert.deepEqual((await service.previewEntity(entry.input)).reversal,receipt);
  assert.deepEqual((await service.commitEntity(entry.commitInput)).reversal,receipt);
  const state=await f.query(a.tenantId,`SELECT p.status,p.version,p.import_retired_at,m.target_version FROM ${table} p JOIN crm_import_source_mappings m ON m.tenant_id=p.tenant_id AND m.target_subject_id=p.${id} WHERE m.tenant_id=$1 AND m.last_batch_id=$2`,[a.tenantId,batch.batchId]);assert.equal(state.rowCount,batch.insertedCount);
  for(const row of state.rows){assert.equal(row.status,status);assert.equal(row.version,2);assert.equal(row.target_version,1);assert.equal(new Date(row.import_retired_at).toISOString(),receipt.reversedAt);}
  const ledger=await f.query(a.tenantId,"SELECT action,actor_identity_id FROM party_events WHERE tenant_id=$1 AND details->>'batchId'=$2",[a.tenantId,batch.batchId]);
  assert.equal(ledger.rowCount,batch.insertedCount*2);assert.equal(ledger.rows.filter(e=>e.action==='import.reversed').length,batch.insertedCount);assert.ok(ledger.rows.every(e=>e.actor_identity_id===a.actorIdentityId));
  const otherInput={...entry.input,idempotencyKey:randomUUID()};await assert.rejects(()=>service.previewEntity(otherInput),{status:409});
  f.advance(20*60_000);
  assert.deepEqual(await service.reverseImport(request),receipt,'durable exact return after token expiry');
 }
 // Retired parties cannot acquire new indirect references through JSON.
 const retiredId=(await f.mapId(a.tenantId,'people','UnusedA')).toUpperCase();
 for(const [sql,args] of [
  ["INSERT INTO crm_saved_reports(tenant_id,report_id,name,dataset,definition,owner_identity_id) VALUES($1,$2,'Retired party filter','gifts',$3::jsonb,$4)",
   [a.tenantId,randomUUID(),JSON.stringify({filters:{partyId:retiredId}}),a.actorIdentityId]],
  ["INSERT INTO wimblo_platform.durable_jobs(tenant_id,job_id,queue,kind,idempotency_key,payload,state) VALUES($1,$2,'default','boundary.job','retired-party',$3::jsonb,'dead_lettered')",
   [a.tenantId,randomUUID(),JSON.stringify({subjectId:retiredId})]]
 ])await assert.rejects(()=>f.tenantPool.withTransaction(a.tenantId,s=>s.query(sql,args)),
  error=>error.detail?.pgCode==='23514'&&/import-retired party/.test(error.message));
 await assert.rejects(()=>f.review(a,parent.batch));
 assert.equal((await f.query(b.tenantId,'SELECT count(*)::integer AS n FROM crm_import_reversals')).rows[0].n,0);
 const rel=await f.query(a.tenantId,'SELECT effective_to FROM relationships WHERE tenant_id=$1',[a.tenantId]);assert.equal(rel.rows[0].effective_to,null,'reversal does not fabricate relationship end date');
});

test('real PG reversal rejects updated or mixed imports, stale and expired review, other mappings and tampered creation evidence atomically',async t=>{
 const f=await fixture(t),{service,a}=f;
 const first=await f.importBatch(a,'people',people('Alice','Bob')),review=await f.review(a,first.batch),req=f.reverseRequest(a,review);
 const id=await f.mapId(a.tenantId,'people','Bob');
 // Add a task after review to prove stale constraints are rechecked and the
 // entire multi-row batch remains active when just one target is dependent.
 await f.tenantPool.withTransaction(a.tenantId,s=>s.query("INSERT INTO crm_tasks(tenant_id,task_id,subject_id,title,owner_identity_id) VALUES($1,$2,$3,'Synthetic follow-up',$4)",[a.tenantId,randomUUID(),id,a.actorIdentityId]));
 await assert.rejects(()=>service.reverseImport(req));
 const state=await f.query(a.tenantId,'SELECT status,version FROM parties WHERE tenant_id=$1',[a.tenantId]);assert.deepEqual(state.rows,[{status:'active',version:1},{status:'active',version:1}]);
 assert.equal((await f.query(a.tenantId,'SELECT count(*)::integer AS n FROM crm_import_reversals')).rows[0].n,0);
 const second=await f.importBatch(a,'people',people('Carla')),r=await f.review(a,second.batch),request=f.reverseRequest(a,r);
 await assert.rejects(()=>service.reverseImport({...request,reviewedToken:r.reviewedToken+'x'}),{status:409});
 const other=await f.actor(a.tenantId,'admin');await assert.rejects(()=>service.reverseImport({...request,...other}),{status:409});
 const secondId=await f.mapId(a.tenantId,'people','Carla');
 // A reviewed alias in another source is not an exclusive imported target.
 const linked=await f.importBatch(a,'people','external_key,display_name,first_name,last_name,existing_party_id\nlink,Synthetic Carla,Synthetic,Carla,'+secondId+'\n','another-source');
 assert.equal(linked.batch.unchangedCount,1);await assert.rejects(()=>f.review(a,linked.batch),{status:409});
 await assert.rejects(()=>service.reverseImport(request),{status:409});
 const changed=await f.importBatch(a,'people',people('Dora')),changedReview=await f.review(a,changed.batch),changedId=await f.mapId(a.tenantId,'people','Dora');
 await f.tenantPool.withTransaction(a.tenantId,s=>s.query("UPDATE parties SET display_name='Changed name',version=version+1 WHERE tenant_id=$1 AND party_id=$2",[a.tenantId,changedId]));
 await assert.rejects(()=>service.reverseImport(f.reverseRequest(a,changedReview)),{status:409});
 const expiry=await f.importBatch(a,'people',people('Evan')),expiryReview=await f.review(a,expiry.batch);f.advance(16*60_000);
 await assert.rejects(()=>service.reverseImport(f.reverseRequest(a,expiryReview)),{status:409});
 const actualReview=await f.review(a,expiry.batch),actualRequest=f.reverseRequest(a,actualReview);
 // Another append-only event, even with unchanged version, breaks the single
 // immutable creation proof. A batch cannot be retired on incomplete history.
 const expiryId=await f.mapId(a.tenantId,'people','Evan');
 await f.tenantPool.withTransaction(a.tenantId,s=>s.query("INSERT INTO party_events(tenant_id,event_id,target_type,target_id,action,actor_identity_id) VALUES($1,$2,'party',$3,'party.updated',$4)",[a.tenantId,randomUUID(),expiryId,a.actorIdentityId]));
 await assert.rejects(()=>service.reverseImport(actualRequest),{status:409});
 const raw=await f.importBatch(a,'people',people('RawVersion')),rawId=await f.mapId(a.tenantId,'people','RawVersion');
 // An attacker with an old raw writer must not bypass proof by altering actual
 // subtype facts while leaving the party version and timestamps unchanged.
 await f.tenantPool.withTransaction(a.tenantId,s=>s.query("UPDATE people SET first_name='Changed without version' WHERE tenant_id=$1 AND party_id=$2",[a.tenantId,rawId]));
 await assert.rejects(()=>f.review(a,raw.batch),{status:409});
 const metadata=await f.importBatch(a,'people',people('MetadataOnly')),metadataId=await f.mapId(a.tenantId,'people','MetadataOnly');
 const metadataReview=await f.review(a,metadata.batch);
 await f.tenantPool.withTransaction(a.tenantId,s=>s.query("UPDATE people SET updated_at=updated_at+interval '1 microsecond' WHERE tenant_id=$1 AND party_id=$2",[a.tenantId,metadataId]));
 await assert.rejects(()=>service.reverseImport(f.reverseRequest(a,metadataReview)),{status:409});
 const corrected=await f.importBatch(a,'people',PEOPLE+'Alice,Synthetic Alice Changed,Synthetic,Alice\n'+people('Fred').slice(PEOPLE.length));
 assert.equal(corrected.batch.updatedCount,1);assert.equal(corrected.batch.insertedCount,1);await assert.rejects(()=>f.review(a,corrected.batch),{status:409});
});

test('real PG reversal locks current membership and refuses stale administrator role',async t=>{
 const f=await fixture(t),{a,service}=f;
 const imported=await f.importBatch(a,'people',people('ManagerRole'));
 const admin=await f.actor(a.tenantId,'admin'),review=await f.review(admin,imported.batch),request=f.reverseRequest(admin,review);
 await f.owner.withAdminSession(s=>s.query("UPDATE wimblo_platform.memberships SET role='staff' WHERE tenant_id=$1 AND identity_id=$2",[admin.tenantId,admin.actorIdentityId]));
 await assert.rejects(()=>f.review(admin,imported.batch),{status:403});await assert.rejects(()=>service.reverseImport(request),{status:403});
 assert.equal((await f.query(a.tenantId,'SELECT count(*)::integer AS n FROM crm_import_reversals')).rows[0].n,0);
});


test('real PG reversal fails closed on pre-fingerprint creation evidence and elevated contact identity',async t=>{
 const f=await fixture(t),{a,service}=f;
 const old=await f.importBatch(a,'people',people('LegacyProof'));
 // Disposable owner fixture only: model historical events created by the old
 // importer before creation fingerprints existed. Normal runtime cannot edit
 // these events, and the append-only trigger remains enabled after setup.
 await f.owner.withTransaction(a.tenantId,async s=>{
  await s.query('ALTER TABLE party_events DISABLE TRIGGER party_event_no_update');
  try{await s.query("UPDATE party_events SET details=details-ARRAY['targetSha256','sourceRowHash'] WHERE tenant_id=$1 AND details->>'batchId'=$2",[a.tenantId,old.batch.batchId]);}
  finally{await s.query('ALTER TABLE party_events ENABLE TRIGGER party_event_no_update');}
 });
 await assert.rejects(()=>f.review(a,old.batch),{status:409});
 await f.importBatch(a,'people',people('Alex'));
 const original=await f.importBatch(a,'contacts',contacts),contactId=await f.mapId(a.tenantId,'contacts','email1');
 const review=await f.review(a,original.batch);
 await f.tenantPool.withTransaction(a.tenantId,s=>s.query("UPDATE contact_points SET is_primary=true,verified_at=now() WHERE tenant_id=$1 AND contact_id=$2",[a.tenantId,contactId]));
 await assert.rejects(()=>service.reverseImport(f.reverseRequest(a,review)),{status:409});
 await assert.rejects(()=>f.review(a,original.batch),{status:409});
});

const latch=()=>{let release;const promise=new Promise(resolve=>{release=resolve;});return {promise,release};};
// Verify each writer actually reaches a PostgreSQL tenant writer gate before
// allowing the winning transaction to finish. No timing assumptions about
// how long connection acquisition or a competing query should take.
async function waitForLock(owner){
 const marker='/*tenant:write-gate*/';
 for(let attempt=0;attempt<200;attempt++){
  const {rows:[state]}=await owner.withAdminSession(s=>s.query("SELECT count(*)::integer AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND wait_event='advisory' AND cardinality(pg_blocking_pids(pid))>0 AND query LIKE $1",[marker+'%']));
  if(state.n>0)return;
  await new Promise(resolve=>setTimeout(resolve,10));
 }
 assert.fail('Expected competing transaction to wait for tenant lock: '+marker);
}

test('real PG service reversal serializes native dependent writes in both lock orderings',async t=>{
 const f=await fixture(t),{a,service}=f;
 const first=await f.importBatch(a,'people',people('WriterWins')),firstId=await f.mapId(a.tenantId,'people','WriterWins'),firstReview=await f.review(a,first.batch);
 const inserted=latch(),finishWriter=latch();
 const taskSql="/*reversal-race:task*/ INSERT INTO crm_tasks(tenant_id,task_id,subject_id,title,owner_identity_id) VALUES($1,$2,$3,'Concurrent synthetic follow-up',$4)";
 const addTask=(s,id)=>s.query(taskSql,[a.tenantId,randomUUID(),id,a.actorIdentityId]);
 const writer=f.tenantPool.withTransaction(a.tenantId,async s=>{await addTask(s,firstId);inserted.release();await finishWriter.promise;});
 try{
  await Promise.race([inserted.promise,writer.then(()=>assert.fail('Expected pending writer'))]);
  const rejected=assert.rejects(()=>service.reverseImport(f.reverseRequest(a,firstReview)),{status:409});
  try{await waitForLock(f.owner);}
  finally{finishWriter.release();await rejected;}
 }finally{finishWriter.release();await writer;}
 assert.equal((await f.query(a.tenantId,'SELECT status FROM parties WHERE tenant_id=$1 AND party_id=$2',[a.tenantId,firstId])).rows[0].status,'active');

 const second=await f.importBatch(a,'people',people('ReversalWins')),secondId=await f.mapId(a.tenantId,'people','ReversalWins'),secondReview=await f.review(a,second.batch);
 const retired=latch(),finishReversal=latch();
 const observedPool={withTransaction:(tenant,fn)=>f.tenantPool.withTransaction(tenant,s=>fn({...s,query:async(sql,values)=>{
  const result=await s.query(sql,values);
  if(sql.startsWith('/*import-reversal:retire*/')){retired.release();await finishReversal.promise;}
  return result;
 }}))};
 const reversal=f.makeService(observedPool).reverseImport(f.reverseRequest(a,secondReview));
 try{
  await Promise.race([retired.promise,reversal.then(()=>assert.fail('Expected retirement lock'))]);
  const blocked=assert.rejects(()=>f.tenantPool.withTransaction(a.tenantId,s=>addTask(s,secondId)));
  try{await waitForLock(f.owner);}
  finally{finishReversal.release();await blocked;}
 }finally{finishReversal.release();await reversal;}
 assert.equal((await f.query(a.tenantId,'SELECT status FROM parties WHERE tenant_id=$1 AND party_id=$2',[a.tenantId,secondId])).rows[0].status,'inactive');
 assert.equal((await f.query(a.tenantId,'SELECT count(*)::integer AS n FROM crm_tasks WHERE tenant_id=$1 AND subject_id=$2',[a.tenantId,secondId])).rows[0].n,0);
});

test('expired organization previews and suspended owners cannot create records or mappings',async t=>{
 const f=await fixture(t),{a,service}=f;
 const input={...a,csv:orgs('Unapplied'),entityType:'organizations',sourceSystem:SOURCE,idempotencyKey:randomUUID()};
 const preview=await service.previewEntity(input);
 const apply=()=>service.commitEntity({...input,batchId:preview.batchId,expectedVersion:preview.version,expectedSourceSha256:preview.sourceSha256});
 f.advance(Date.parse(preview.expiresAt)-f.now()+1);
 await assert.rejects(apply,{status:409});
 await f.owner.withAdminSession(s=>s.query("UPDATE wimblo_platform.memberships SET status='suspended' WHERE tenant_id=$1 AND identity_id=$2",[a.tenantId,a.actorIdentityId]));
 await assert.rejects(()=>service.previewEntity({...input,idempotencyKey:randomUUID()}),{status:403});
 for(const table of ['parties','organizations','crm_import_source_mappings','party_events']){
  assert.equal((await f.query(a.tenantId,'SELECT * FROM '+table)).rowCount,0);
 }
});

test('fresh PostgreSQL recovery preserves typed mappings, retirement history and exact replay',async t=>{
 const source=await fixture(t),target=await fixture(t),{a}=source;
 const {tenantId,actorIdentityId}=a;
 await source.importBatch(a,'people',people('Alex'));
 await source.importBatch(a,'organizations',orgs('Foundation'));
 const entries=[];
 for(const [type,csv] of [['contacts',contacts],['relationships',relationships],['organizations',orgs('Unaffiliated')],['people',people('Standalone')]]){
  const {batch,commitInput}=await source.importBatch(a,type,csv);
  const req=source.reverseRequest(a,await source.review(a,batch));
  const receipt=await source.service.reverseImport(req);
  entries.push({req,receipt,commitInput});
 }
 const repository=await createPostgresRepository({pool:source.tenantPool,tenantId,ensureTenant:false});
 const encryptionKey=randomBytes(32).toString('hex');
 const {archive,manifest}=await createTenantBackup({repository,encryptionKey});
 // Re-provision only the separate control plane. The destination holds no tenant data.
 await target.owner.withAdminSession(async s=>{
  await s.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Reversal test tenant','north-america','us-east-1','us-east-1')",[tenantId]);
  await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Synthetic tester','fixture')",[actorIdentityId,actorIdentityId+'@example.invalid']);
  await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'owner','active')",[a.membershipId,tenantId,actorIdentityId]);
 });
 const createTargetRepository=()=>createPostgresRepository({pool:target.owner,tenantId,ensureTenant:false,requireRowLevelSecurity:false,allowOwnerRestore:true});
 const result=await restoreTenantBackup({archive,encryptionKey,createTargetRepository,expectedTenantId:tenantId,
  validateControlPlanePrerequisites:async()=>({identityIds:[actorIdentityId],membershipIdentityIds:[actorIdentityId]})});
 assert.equal(result.verification.verified,true);
 for(const table of ['crm_import_batches','crm_import_source_mappings','party_events','crm_import_reversals','wimblo_platform.sensitive_audit']){
  const snapshot=async f=>(await f.query(tenantId,'SELECT row_to_json(t)::text AS facts FROM '+table+' t WHERE tenant_id=$1 ORDER BY row_to_json(t)::text',[tenantId])).rows;
  const before=await snapshot(source);
  assert.ok(before.length>0,table);
  assert.deepEqual(await snapshot(target),before,table);
 }
 target.advance(60*60_000);
 for(const {req,receipt,commitInput} of entries){
  assert.deepEqual(await target.service.reverseImport(req),receipt);
  assert.deepEqual((await target.service.commitEntity(commitInput)).reversal,receipt);
 }
 const restored=await createTargetRepository();
 assert.equal((await verifyRestore({manifest,source:repository,restored})).verified,true);
});

test('real PG imports and reverses 10,000 people within the application pool limits',async t=>{
 const f=await fixture(t),{a,service}=f;
 const many=prefix=>PEOPLE+Array.from({length:10000},(_,i)=>`${prefix}-${i},Synthetic ${prefix} ${i},Synthetic,${prefix}${i}\n`).join('');
 const timed=async(label,work)=>{const started=process.hrtime.bigint(),result=await work();t.diagnostic(`${label}: ${Math.round(Number(process.hrtime.bigint()-started)/1e6)} ms`);return result;};
 // Existing records first, so duplicate detection runs against a populated tenant.
 await f.importBatch(a,'people',many('seed'),'seed-source');
 const input={...a,entityType:'people',csv:many('bulk'),sourceSystem:SOURCE,idempotencyKey:randomUUID()};
 const preview=await timed('preview',()=>service.previewEntity(input));
 assert.equal(preview.insertedCount,10000);
 const batch=await timed('commit (write transaction)',()=>service.commitEntity({...input,batchId:preview.batchId,expectedVersion:preview.version,expectedSourceSha256:preview.sourceSha256}));
 assert.equal(batch.status,'committed');assert.equal(batch.insertedCount,10000);
 const review=await timed('reversal review',()=>f.review(a,batch));assert.equal(review.reversedCount,10000);
 const receipt=await timed('reversal apply',()=>service.reverseImport(f.reverseRequest(a,review)));
 assert.equal(receipt.reversedCount,10000);
 const counts=await f.query(a.tenantId,"SELECT count(*) FILTER (WHERE status='inactive')::integer AS retired,count(*)::integer AS n FROM parties WHERE tenant_id=$1",[a.tenantId]);
 assert.deepEqual(counts.rows[0],{retired:10000,n:20000});
 // A later file that changes every existing record is the slowest path: it writes one row at a time.
 const update={...a,entityType:'people',csv:many('seed').replaceAll('Synthetic seed','Renamed seed'),sourceSystem:'seed-source',idempotencyKey:randomUUID()};
 const second=await timed('update preview',()=>service.previewEntity(update));
 assert.equal(second.updatedCount,10000);
 const applied=await timed('update commit (write transaction)',()=>service.commitEntity({...update,batchId:second.batchId,expectedVersion:second.version,expectedSourceSha256:second.sourceSha256}));
 assert.equal(applied.updatedCount,10000);
});
