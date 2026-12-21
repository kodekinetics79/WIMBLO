import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {
  MIGRATIONS,
  PERSISTENCE_CODES,
  applicationRoleGrants,
  applyMigrations,
  createPostgresPool,
  createPostgresRepository,
  createPostgresObjectCatalog,
  createPrivateObjectStore,
  createMemoryObjectBackend,
  resolveResidency,
  createTenantBackup,
  restoreTenantBackup,
  verifyRestore
} from '../../server/persistence/index.js';
const BASE_URL=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';

const identifier=value=>{
  if(!/^[a-z_][a-z0-9_]{0,62}$/.test(value))throw new Error(`Unsafe test identifier: ${value}`);
  return `"${value}"`;
};

const databaseUrl=(database,user,password)=>{
  const url=new URL(BASE_URL);
  url.pathname=`/${database}`;
  if(user)url.username=user;
  if(password)url.password=password;
  return url.toString();
};

async function disposableDatabase(){
  const parsed=new URL(BASE_URL);
  assert.equal(parsed.hostname,'127.0.0.1');assert.equal(parsed.port,'57733');
  assert.ok(['postgres:','postgresql:'].includes(parsed.protocol));assert.equal(parsed.search,'');
  const stamp=`${process.pid}_${Date.now().toString(36)}_${randomUUID().slice(0,8)}`.toLowerCase();
  const database=`wimblo_boundary_${stamp}`;
  const ownerRole=`wimblo_owner_${stamp}`;
  const tenantRole=`wimblo_tenant_${stamp}`;
  const password='wimblo-local-boundary';
  const admin=createPostgresPool({connectionString:BASE_URL,acquireAttempts:1,connectionTimeoutMs:3_000,applicationName:'wimblo-boundary-admin'});
  const pools=[];
  await admin.withAdminSession(async session=>{
    await session.query(`CREATE ROLE ${identifier(ownerRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE ROLE ${identifier(tenantRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(ownerRole)}`);
  });
  const owner=createPostgresPool({connectionString:databaseUrl(database,ownerRole,password),max:2,applicationName:'wimblo-boundary-owner'});
  pools.push(owner);
  return {
    owner,tenantRole,
    makeTenantPool(){const pool=createPostgresPool({connectionString:databaseUrl(database,tenantRole,password),max:2,applicationName:'wimblo-boundary-tenant'});pools.push(pool);return pool;},
    async cleanup(){
      for(const pool of pools.reverse())await pool.end().catch(()=>{});
      await admin.withAdminSession(async session=>{
        await session.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()',[database]);
        await session.query(`DROP DATABASE IF EXISTS ${identifier(database)}`);
        await session.query(`DROP ROLE IF EXISTS ${identifier(tenantRole)}`);
        await session.query(`DROP ROLE IF EXISTS ${identifier(ownerRole)}`);
      });
      await admin.end();
    }
  };
}

// Real PostgreSQL lifecycle authority; the in-memory provider isolates deletion ordering
// from infrastructure. This suite makes no external calls.
test('database retention authority rejects future app clocks and preserves provider bytes if retention is extended after a deletion request',{timeout:60_000},async()=>{
 const fixture=await disposableDatabase();
 try{
  const tenantId=randomUUID();
  await fixture.owner.withAdminSession(async session=>{
   await applyMigrations(session);
   for(const sql of applicationRoleGrants(fixture.tenantRole))await session.query(sql);
   await session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Object lifecycle verification','north-america','us-east-1','us-east-1')",[tenantId]);
  });
  const tenantPool=fixture.makeTenantPool();
  const {rows:[dates]}=await tenantPool.withTenantSession(tenantId,session=>session.query("SELECT to_char(current_date-2,'YYYY-MM-DD') AS expired,to_char(current_date+2,'YYYY-MM-DD') AS retained,to_char(current_date+4,'YYYY-MM-DD') AS future"));
  const backend=createMemoryObjectBackend(),catalog=createPostgresObjectCatalog({pool:tenantPool,tenantId});
  const options={backend,catalog,residency:resolveResidency({databaseRegion:'us-east-1',storageRegion:'us-east-1'}),encryptionKey:'a'.repeat(64),namespace:'boundary'};
  const store=createPrivateObjectStore(options),future=createPrivateObjectStore({...options,clock:()=>new Date(`${dates.future}T00:00:00.000Z`)});
  const retained={tenantId,objectId:'retained-document',revision:1},expired={tenantId,objectId:'expired-document',revision:1};
  const bytes=Buffer.from('%PDF-1.7\nSynthetic document');
  await store.put({...retained,bytes,contentType:'application/pdf',retainUntil:dates.retained});
  await assert.rejects(()=>future.requestDeletion(retained),error=>error.code===PERSISTENCE_CODES.INVALID&&error.detail?.pgCode==='23514'&&/inside its retention window/.test(error.message));
  assert.equal((await store.describe(retained)).state,'active');
  assert.deepEqual((await store.get(retained)).bytes,bytes);

  await store.put({...expired,bytes,contentType:'application/pdf',retainUntil:dates.expired});
  await store.requestDeletion(expired);
  await store.setRetention(expired,dates.retained);
  await assert.rejects(()=>future.confirmDeletion(expired),/retention window|retained until/);
  assert.equal((await store.describe(expired)).state,'deletion_requested');
  assert.deepEqual((await store.get(expired)).bytes,bytes,'refused deletion must retain the provider bytes');

  // A hold transaction winning the row lock before confirmation must prevent removal,
  // even if the application describe observed the earlier unheld snapshot.
  const held={tenantId,objectId:'concurrent-hold',revision:1};
  await store.put({...held,bytes,contentType:'application/pdf',retainUntil:dates.expired});
  await store.requestDeletion(held);
  let holdReady,releaseHold,claimReady;
  const locked=new Promise(resolve=>{holdReady=resolve;}),holdGate=new Promise(resolve=>{releaseHold=resolve;}),claiming=new Promise(resolve=>{claimReady=resolve;});
  const holdTransaction=tenantPool.withTransaction(tenantId,async session=>{
   await session.query("SELECT state FROM wimblo_platform.object_lifecycle_update($1,$2,1,NULL,NULL,true,NULL,NULL)",[tenantId,held.objectId]);
   holdReady();await holdGate;
  });
  holdTransaction.catch(()=>{});
  let confirmation;
  try{
   await Promise.race([locked,holdTransaction.then(()=>{throw new Error('Hold transaction ended before claiming its lock');})]);
   const contender=createPrivateObjectStore({...options,catalog:{...catalog,update(ref,patch){if(patch.state==='deletion_confirming')claimReady();return catalog.update(ref,patch);}}});
   confirmation=contender.confirmDeletion(held);confirmation.catch(()=>{});
   await Promise.race([claiming,confirmation.then(()=>{throw new Error('Confirmation completed before the protection lock');})]);
  }finally{releaseHold();await holdTransaction;}
  await assert.rejects(confirmation,/legal hold/);
  assert.equal((await store.describe(held)).legalHold,true);
  assert.deepEqual((await store.get(held)).bytes,bytes,'the winning legal hold preserved provider bytes');
 }finally{await fixture.cleanup();}
});

test('provider deletion has a durable exclusive protection fence and exact retry after ambiguous removal and finalization failure',{timeout:60_000},async()=>{
 const fixture=await disposableDatabase();
 let releaseRemoval,pending,target;
 try{
  const tenantId=randomUUID();
  await fixture.owner.withAdminSession(async session=>{
   await applyMigrations(session);
   for(const sql of applicationRoleGrants(fixture.tenantRole))await session.query(sql);
   await session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Object deletion race','north-america','us-east-1','us-east-1')",[tenantId]);
  });
  const tenantPool=fixture.makeTenantPool();
  const {rows:[dates]}=await tenantPool.withTenantSession(tenantId,session=>session.query("SELECT to_char(current_date-2,'YYYY-MM-DD') AS expired,to_char(current_date+2,'YYYY-MM-DD') AS retained"));
  const memory=createMemoryObjectBackend(),catalog=createPostgresObjectCatalog({pool:tenantPool,tenantId});
  let enteredRemoval;const entered=new Promise(resolve=>{enteredRemoval=resolve;});
  const gate=new Promise(resolve=>{releaseRemoval=resolve;});
  const removals=[];
  const backend={...memory,async remove(key,version){
   removals.push([key,version]);
   if(removals.length===1){enteredRemoval();await gate;await memory.remove(key,version);throw new Error('simulated ambiguous provider completion');}
   return memory.remove(key,version);
  }};
  let failFinalization=true;
  const retryCatalog={...catalog,async update(ref,patch){
   if(patch.state==='deleted'&&failFinalization){failFinalization=false;throw new Error('simulated database finalization outage');}
   return catalog.update(ref,patch);
  }};
  const options={backend,catalog:retryCatalog,residency:resolveResidency({databaseRegion:'us-east-1',storageRegion:'us-east-1'}),encryptionKey:'a'.repeat(64),namespace:'boundary'};
  const store=createPrivateObjectStore(options),competitor=createPrivateObjectStore({...options,catalog});
  const ref={tenantId,objectId:'race-document',revision:1};
  const bytes=Buffer.from('%PDF-1.7\nSynthetic document');
  const object=await store.put({...ref,bytes,contentType:'application/pdf',retainUntil:dates.expired});
  await store.requestDeletion(ref);
  await assert.rejects(()=>catalog.update(ref,{state:'deleted',deletedAt:new Date().toISOString()}),/Illegal object state transition/);
  pending=store.confirmDeletion(ref);pending.catch(()=>{});
  await Promise.race([entered,pending.then(()=>{throw new Error('Confirmation completed without calling the provider');})]);
  assert.equal((await competitor.describe(ref)).state,'deletion_confirming');
  await assert.rejects(()=>competitor.setLegalHold(ref,true),/confirming|confirmation/);
  await assert.rejects(()=>competitor.setRetention(ref,dates.retained),/confirming|confirmation/);
  await assert.rejects(()=>tenantPool.withTenantSession(tenantId,session=>session.query("UPDATE object_metadata SET provider_version='changed' WHERE object_id=$1",[ref.objectId])),/confirming|confirmation/);
  await assert.rejects(()=>competitor.get(ref),/confirming|confirmation/);
  releaseRemoval();
  await assert.rejects(pending,error=>error.code===PERSISTENCE_CODES.UNAVAILABLE);
  assert.equal((await competitor.describe(ref)).state,'deletion_confirming');
  assert.equal(memory.size(),0,'provider removal may already have succeeded');
  // A logical recovery retains the pending custody state and exact reference, but is not an authorization
  // to activate a provider or automatically repeat an external operation.
  target=await disposableDatabase();
  await target.owner.withAdminSession(async session=>{
   await applyMigrations(session);
   for(const sql of applicationRoleGrants(target.tenantRole))await session.query(sql);
   await session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Recovered deletion confirmation','north-america','us-east-1','us-east-1')",[tenantId]);
  });
  const sourceRepository=await createPostgresRepository({pool:tenantPool,tenantId,ensureTenant:false});
  const backup=await createTenantBackup({repository:sourceRepository,encryptionKey:'d'.repeat(64)});
  assert.equal(backup.manifest.digest.tenantData.object_metadata.count,1);
  const restoredPool=target.makeTenantPool();
  const restored=await restoreTenantBackup({archive:backup.archive,encryptionKey:'d'.repeat(64),expectedTenantId:tenantId,closeTarget:false,createTargetRepository:()=>createPostgresRepository({pool:target.owner,tenantId,ensureTenant:false,requireRowLevelSecurity:false,allowOwnerRestore:true})});
  try{
   assert.equal((await verifyRestore({restored:restored.repository,manifest:backup.manifest})).verified,true);
   const recoveredStore=createPrivateObjectStore({...options,catalog:createPostgresObjectCatalog({pool:restoredPool,tenantId})});
   assert.deepEqual(await recoveredStore.describe(ref),await store.describe(ref),'the unresolved deletion claim is restored exactly');
   await assert.rejects(()=>recoveredStore.get(ref),/confirmation/);
   await assert.rejects(()=>recoveredStore.setLegalHold(ref,true),/confirmation/);
   assert.equal(removals.length,1,'logical recovery does not automatically invoke the provider');
  }finally{await restored.repository.close();}
  await assert.rejects(()=>store.confirmDeletion(ref),/simulated database finalization outage/);
  assert.equal((await competitor.describe(ref)).state,'deletion_confirming');
  const deleted=await store.confirmDeletion(ref);
  assert.equal(deleted.state,'deleted');assert.ok(deleted.deletedAt);
  assert.deepEqual(removals,Array.from({length:3},()=>[object.objectKey,object.providerVersion]),'every attempt targets exactly the originally claimed provider key and version');
  assert.deepEqual(await competitor.confirmDeletion(ref),deleted,'terminal replay returns the existing receipt without another provider operation');
  assert.equal(removals.length,3);
 }finally{releaseRemoval?.();if(pending)await pending.catch(()=>{});await Promise.all([fixture.cleanup(),target?.cleanup()]);}
});

test('migration 37 expands a populated version 36 catalogue without changing existing object custody rows',async()=>{
 const fixture=await disposableDatabase();
 try{
  const tenantId=randomUUID();
  await fixture.owner.withAdminSession(async session=>{
   await applyMigrations(session,{list:MIGRATIONS.slice(0,36)});
   await session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Object lifecycle upgrade','north-america','us-east-1','us-east-1')",[tenantId]);
   await session.query(`INSERT INTO object_metadata(tenant_id,object_id,revision,object_key,provider,bucket,namespace,region,residency_profile,custody,content_type,size_bytes,sha256,ciphertext_sha256,encryption_algorithm,encryption_key_id,state,provider_version,legal_hold,retain_until,deleted_at)
    SELECT $1,state,1,'key/'||state,'memory','private','fixture','us-east-1','us-ca','application-managed-key','application/pdf',5,$2,$2,'AES-256-GCM','fixture',state,'version-'||state,state='active',CASE WHEN state='active' THEN current_date+2 ELSE current_date-2 END,CASE WHEN state='deleted' THEN now() ELSE NULL END
    FROM unnest(ARRAY['staged','active','deletion_requested','deleted']) AS state`,[tenantId,'a'.repeat(64)]);
  });
  const snapshot=()=>fixture.owner.withAdminSession(session=>session.query('SELECT to_jsonb(o) AS row FROM object_metadata o ORDER BY object_id')).then(result=>result.rows);
  const before=await snapshot();
  const result=await fixture.owner.withAdminSession(session=>applyMigrations(session,{list:MIGRATIONS.slice(0,37)}));
  assert.deepEqual(result.applied.map(entry=>entry.version),[37]);
  assert.deepEqual(await snapshot(),before,'migration preserves every existing metadata field and lifecycle state');
  await fixture.owner.withAdminSession(session=>applyMigrations(session));
 }finally{await fixture.cleanup();}
});

test('same keys in two tenants and a second revision retain independent holds and byte custody',async t=>{
 const fixture=await disposableDatabase();
 t.after(()=>fixture.cleanup());
 const a=randomUUID(),b=randomUUID();
 await fixture.owner.withAdminSession(async db=>{
  await applyMigrations(db);
  for(const sql of applicationRoleGrants(fixture.tenantRole))await db.query(sql);
  for(const id of [a,b])await db.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Scope test','north-america','us-east-1','us-east-1')",[id]);
 });
 const pool=fixture.makeTenantPool();
 const memory=createMemoryObjectBackend(),attempts=[];
 let permitRemoval=false;
 const backend={...memory,async remove(key,version){
  attempts.push([key,version]);
  if(!permitRemoval)throw new Error('Test-only transient error containing a private URL');
  return memory.remove(key,version);
 }};
 const residency=resolveResidency({databaseRegion:'us-east-1',storageRegion:'us-east-1'});
 const first=createPostgresObjectCatalog({pool,tenantId:a}),second=createPostgresObjectCatalog({pool,tenantId:b});
 const makeStore=(catalog,namespace='custody')=>createPrivateObjectStore({backend,catalog,residency,encryptionKey:'f'.repeat(64),namespace});
 const storeA=makeStore(first),storeB=makeStore(second);
 const one={tenantId:a,objectId:'shared-id',revision:1},two={...one,revision:2},foreign={...one,tenantId:b};
 const pdf=text=>Buffer.from('%PDF-1.7\nSynthetic '+text);
 const upload=(store,ref,label)=>store.put({...ref,bytes:pdf(label),contentType:'application/pdf',retainUntil:'2020-01-01'});
 const target=await upload(storeA,one,'tenant A');
 await upload(storeA,two,'revision two');
 await upload(storeB,foreign,'tenant B');
 await storeB.setLegalHold(foreign,true);
 assert.equal(memory.size(),3);
 const protectedRevision=await storeA.describe(two),protectedTenant=await storeB.describe(foreign);
 assert.equal(protectedTenant.legalHold,true);
 const isolation=err=>err.code===PERSISTENCE_CODES.ISOLATION;
 await assert.rejects(()=>storeA.get(foreign),isolation);
 await assert.rejects(()=>makeStore(first,'wrong-namespace').requestDeletion(one),isolation);
 await assert.rejects(()=>upload(storeA,{...foreign,objectId:'foreign-insertion'},'invalid'),isolation);
 await assert.rejects(()=>first.update(foreign,{legalHold:true}),isolation);
 await assert.rejects(()=>first.find(foreign),isolation);
 await assert.rejects(()=>first.list({tenantId:b}),isolation);
 assert.equal(memory.size(),3);
 assert.equal((await first.list({tenantId:a})).length,2);
 assert.equal((await storeA.describe(one)).legalHold,false);
 const rows=await pool.withTenantSession(a,s=>s.query('SELECT * FROM object_metadata WHERE tenant_id=$1',[b]));
 assert.equal(rows.rowCount,0);
 await assert.rejects(()=>pool.withTenantSession(a,s=>s.query(
  "SELECT state FROM wimblo_platform.object_lifecycle_update($1,$2,1,'deletion_requested',NULL,NULL,NULL,NULL)",[b,foreign.objectId])),isolation);
 await assert.rejects(()=>storeB.requestDeletion(foreign),/legal hold/i);
 assert.deepEqual(attempts,[]);

 await storeA.requestDeletion(one);
 await assert.rejects(()=>storeA.confirmDeletion(one),err=>err.code===PERSISTENCE_CODES.UNAVAILABLE&&!/private URL/.test(err.message));
 assert.equal(memory.size(),3);
 const claimed=await storeA.describe(one);
 assert.equal(claimed.state,'deletion_confirming');
 assert.equal(claimed.deletedAt,null);
 assert.deepEqual(claimed,{...target,state:'deletion_confirming',stateChangedAt:claimed.stateChangedAt});
 await assert.rejects(()=>storeA.get(one),/confirming|confirmation/);
 permitRemoval=true;
 // Retry under a fresh catalog and store without access to the failed call's local state.
 const restarted=makeStore(createPostgresObjectCatalog({pool,tenantId:a}));
 // A second confirmer sees the pending snapshot but claims it only after the
 // restarted worker has completed removal. SQL must return the existing receipt.
 let receipt;
 const lagging=makeStore({...first,async update(ref,patch){
  assert.equal(patch.state,'deletion_confirming');
  receipt=await restarted.confirmDeletion(ref);
  return first.update(ref,patch);
 }});
 const replay=await lagging.confirmDeletion(one);
 assert.deepEqual(replay,receipt);
 assert.deepEqual(receipt,{...target,state:'deleted',stateChangedAt:receipt.stateChangedAt,deletedAt:receipt.deletedAt});
 assert.ok(receipt.deletedAt);
 assert.deepEqual(await storeA.confirmDeletion(one),receipt);
 assert.deepEqual(attempts,[[target.objectKey,target.providerVersion],[target.objectKey,target.providerVersion]]);
 assert.equal(memory.size(),2);
 await assert.rejects(()=>pool.withTenantSession(a,s=>s.query("UPDATE object_metadata SET provider_version='different' WHERE object_id=$1 AND revision=1",[one.objectId])),/deleted|permission/i);
 assert.deepEqual(await storeA.describe(one),receipt);
 assert.deepEqual(await storeA.describe(two),protectedRevision);
 assert.deepEqual(await storeB.describe(foreign),protectedTenant);
 assert.deepEqual((await storeA.get(two)).bytes,pdf('revision two'));
 assert.deepEqual((await storeB.get(foreign)).bytes,pdf('tenant B'));
});
