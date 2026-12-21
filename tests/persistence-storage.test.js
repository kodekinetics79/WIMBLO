import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {
 createPrivateObjectStore,createMemoryObjectBackend,createMemoryObjectCatalog,createPostgresObjectCatalog,createS3ObjectBackend,parseObjectKey,
 OBJECT_CONTENT_TYPES,OBJECT_MAX_BYTES,ENCRYPTION_ALGORITHM,
 resolveResidency,RESIDENCY_PROFILES,DEFAULT_RESIDENCY_PROFILE,RESIDENCY_AUTHORITY,CUSTODY_MODES,
 createSqliteRepository,createTenantBackup,readBackupManifest,restoreTenantBackup,verifyRestore,publishTenantBackup,
 PERSISTENCE_CODES
} from '../server/persistence/index.js';

const TENANT='7c2f9e10-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
const OTHER='11111111-2222-4333-8444-555555555555';
const KEY='a'.repeat(64);
const sha=b=>createHash('sha256').update(b).digest('hex');
const document=Buffer.from('%PDF-1.7\nSynthetic private evidence.\n');

function store(overrides={}){
 return createPrivateObjectStore({
  backend:createMemoryObjectBackend(),
  catalog:createMemoryObjectCatalog({clock:overrides.clock}),
  residency:resolveResidency({databaseRegion:'us-east-1',storageRegion:'ca-central-1'}),
  encryptionKey:KEY,namespace:'release-a',
  ...overrides
 });
}

// ---------------------------------------------------------------- residency
test('data residency defaults to the US or Canada profile required by Addendum 2 §1(a)(iv)',()=>{
 assert.equal(DEFAULT_RESIDENCY_PROFILE,'us-ca');
 const resolved=resolveResidency({databaseRegion:'us-east-2',storageRegion:'ca-central-1'});
 assert.equal(resolved.profile,'us-ca');
 assert.deepEqual(resolved.countries,['US','CA']);
 assert.equal(resolved.authority,RESIDENCY_AUTHORITY);
 assert.match(resolved.authority,/United States or Canada/);
 // Configuration is not placement evidence and this must never claim otherwise.
 assert.equal(resolved.placementProven,false);
 assert.match(resolved.notice,/placement evidence must be obtained separately/);
 assert.ok(Object.isFrozen(resolved));
});

test('regions outside the configured residency profile are refused, and profiles may only narrow',()=>{
 for(const region of ['eu-west-1','ap-south-1','sa-east-1','us-gov-west-1',''])
  assert.throws(()=>resolveResidency({databaseRegion:region,storageRegion:'us-east-1'}),/outside the United States or Canada|explicit database and storage regions/);
 for(const region of ['eu-central-1','ap-northeast-1'])
  assert.throws(()=>resolveResidency({databaseRegion:'us-east-1',storageRegion:region}),/outside the United States or Canada/);
 assert.equal(resolveResidency({profile:'us-only',databaseRegion:'us-west-2',storageRegion:'us-west-2'}).countries.length,1);
 assert.throws(()=>resolveResidency({profile:'us-only',databaseRegion:'ca-central-1',storageRegion:'us-east-1'}),/United States only/);
 assert.throws(()=>resolveResidency({profile:'ca-only',databaseRegion:'us-east-1',storageRegion:'ca-central-1'}),/Canada only/);
 assert.throws(()=>resolveResidency({profile:'eu',databaseRegion:'us-east-1',storageRegion:'us-east-1'}),/Unknown data residency profile/);
 for(const profile of Object.values(RESIDENCY_PROFILES))assert.ok(profile.storageRegions.every(r=>r.startsWith('us-')||r.startsWith('ca-')));
});

test('custody, endpoints and production confirmation are explicit rather than assumed',()=>{
 for(const custody of CUSTODY_MODES)assert.equal(resolveResidency({databaseRegion:'us-east-1',storageRegion:'us-east-1',custody}).custody,custody);
 assert.throws(()=>resolveResidency({databaseRegion:'us-east-1',storageRegion:'us-east-1',custody:'trust-me'}),/Key custody must be one of/);
 for(const endpoint of ['https://key:secret@store.example','https://store.example?token=x','http://storage.example','not-a-url'])
  assert.throws(()=>resolveResidency({databaseRegion:'us-east-1',storageRegion:'us-east-1',endpoint}),/endpoint/);
 assert.equal(resolveResidency({databaseRegion:'us-east-1',storageRegion:'us-east-1',endpoint:'http://127.0.0.1:9000'}).endpoint,'http://127.0.0.1:9000');
 assert.throws(()=>resolveResidency({databaseRegion:'us-east-1',storageRegion:'us-east-1',endpoint:'http://127.0.0.1:9000',production:true,residencyConfirmed:true}),/Production storage cannot use a custom endpoint/);
 assert.throws(()=>resolveResidency({databaseRegion:'us-east-1',storageRegion:'us-east-1',production:true}),/explicit operator confirmation/);
 assert.equal(resolveResidency({databaseRegion:'us-east-1',storageRegion:'us-east-1',production:true,residencyConfirmed:true}).residencyConfirmed,true);
});

// ------------------------------------------------------------- object store
test('a private object round-trips with checksum, size, content type and encryption metadata',async()=>{
 const s=store();
 const put=await s.put({tenantId:TENANT,objectId:'grant-agreement',revision:1,bytes:document,contentType:'application/pdf'});
 assert.equal(put.state,'active');
 assert.equal(put.size,document.length);
 assert.equal(put.sha256,sha(document));
 assert.equal(put.encryptionAlgorithm,ENCRYPTION_ALGORITHM);
 assert.equal(put.custody,'application-managed-key');
 assert.equal(put.region,'ca-central-1');
 assert.equal(put.residencyProfile,'us-ca');
 assert.notEqual(put.ciphertextSha256,put.sha256);
 assert.match(put.objectKey,/^namespaces\/release-a\/tenants\/7c2f9e10-4a5b-4c6d-8e7f-0a1b2c3d4e5f\/objects\/grant-agreement\/revisions\/1\//);
 const read=await s.get({tenantId:TENANT,objectId:'grant-agreement',revision:1});
 assert.ok(read.bytes.equals(document));
 assert.equal(read.metadata.sha256,sha(document));
 // The key identifier is derived, never the key itself.
 assert.equal(s.encryption.keyId.length,32);
 assert.equal(s.encryption.keyId.includes(KEY.slice(0,16)),false);
});

test('size, content-type, emptiness and identity limits are enforced before anything is stored',async()=>{
 const backend=createMemoryObjectBackend();
 const s=store({backend});
 const refusals=[
  [{objectId:'too-big',bytes:Buffer.alloc(OBJECT_MAX_BYTES+1),contentType:'application/pdf'},/exceeds the/],
  [{objectId:'empty',bytes:Buffer.alloc(0),contentType:'application/pdf'},/empty object is refused/],
  [{objectId:'executable',bytes:document,contentType:'application/x-msdownload'},/outside the accepted set/],
  [{objectId:'html',bytes:document,contentType:'text/html'},/outside the accepted set/],
  [{objectId:'../escape',bytes:document,contentType:'application/pdf'},/explicit object identity/],
  [{objectId:'ok',revision:0,bytes:document,contentType:'application/pdf'},/positive integers/]
 ];
 for(const [input,pattern] of refusals)await assert.rejects(()=>s.put({tenantId:TENANT,revision:1,...input}),error=>{
  assert.equal(error.code,PERSISTENCE_CODES.INVALID);
  assert.match(error.message,pattern);
  return true;
 });
 await assert.rejects(()=>s.put({tenantId:'not-a-uuid',objectId:'ok',bytes:document,contentType:'application/pdf'}),/tenant UUID/);
 assert.equal(backend.size(),0,'nothing may be stored for a refused upload');
 assert.deepEqual(s.limits.contentTypes,[...OBJECT_CONTENT_TYPES]);
 assert.equal(s.limits.maxBytes,OBJECT_MAX_BYTES);
});

test('stored bytes are ciphertext, and corruption or a wrong key is detected rather than returned',async()=>{
 const backend=createMemoryObjectBackend(),catalog=createMemoryObjectCatalog();
 const s=store({backend,catalog});
 const put=await s.put({tenantId:TENANT,objectId:'doc',revision:1,bytes:document,contentType:'application/pdf'});
 const raw=await backend.get(put.objectKey,put.providerVersion);
 assert.equal(raw.includes('%PDF-1.7'),false,'plaintext must not reach the backend');
 assert.equal(sha(raw),put.ciphertextSha256);

 await catalog.update({tenantId:TENANT,objectId:'doc',revision:1},{});
 const other=createPrivateObjectStore({backend,catalog,residency:resolveResidency({databaseRegion:'us-east-1',storageRegion:'ca-central-1'}),encryptionKey:'b'.repeat(64),namespace:'release-a'});
 await assert.rejects(()=>other.get({tenantId:TENANT,objectId:'doc',revision:1}),error=>{
  assert.equal(error.code,PERSISTENCE_CODES.VERIFICATION);
  assert.match(error.message,/authentication failed/);
  return true;
 });
 await assert.rejects(()=>s.get({tenantId:OTHER,objectId:'doc',revision:1}),/not catalogued/);
 await assert.rejects(()=>s.get({tenantId:TENANT,objectId:'doc',revision:2}),/not catalogued/);
 assert.throws(()=>parseObjectKey('short'),/32-byte hex or base64/);
 assert.equal(parseObjectKey(KEY).length,32);
});

test('a failed upload leaves a staged, unreadable revision instead of a readable one',async()=>{
 const backend={provider:'memory',async put(){throw new Error('synthetic backend outage');},async get(){throw new Error('unused');},async remove(){return true;}};
 const catalog=createMemoryObjectCatalog();
 const s=store({backend,catalog});
 await assert.rejects(()=>s.put({tenantId:TENANT,objectId:'doc',revision:1,bytes:document,contentType:'application/pdf'}),error=>{
  assert.equal(error.code,PERSISTENCE_CODES.UNAVAILABLE);
  assert.equal(error.detail.state,'staged');
  return true;
 });
 assert.equal((await s.describe({tenantId:TENANT,objectId:'doc',revision:1})).state,'staged');
 await assert.rejects(()=>s.get({tenantId:TENANT,objectId:'doc',revision:1}),error=>{
  assert.equal(error.code,PERSISTENCE_CODES.NOT_FOUND);
  assert.match(error.message,/never confirmed as uploaded/);
  return true;
 });
});

test('versionless upload acknowledgements stay staged and previously unpinned objects cannot be read',async()=>{
 for(const version of [undefined,null,'','null','undefined','  ',42]){
  const catalog=createMemoryObjectCatalog(),backend=createMemoryObjectBackend(),put=backend.put;
  backend.put=async(...args)=>{await put(...args);return {version};};
  const s=store({backend,catalog}),ref={tenantId:TENANT,objectId:'unpinned',revision:1};
  await assert.rejects(()=>s.put({...ref,bytes:document,contentType:'application/pdf'}),/provider version/);
  assert.equal((await s.describe(ref)).state,'staged');
  await catalog.update(ref,{state:'active',providerVersion:version});
  let reads=0;backend.get=async()=>{reads++;return document;};
  await assert.rejects(()=>s.get(ref),/provider version/);
  assert.equal(reads,0,'never fall back to the latest object');
 }
});

test('retention extends but never shortens, holds block deletion, and deletion is two-step with a tombstone',async()=>{
 let today=new Date('2026-09-15T00:00:00.000Z');
 const backend=createMemoryObjectBackend();
 const s=store({backend,clock:()=>today});
 const ref={tenantId:TENANT,objectId:'doc',revision:1};
 await s.put({...ref,bytes:document,contentType:'application/pdf',retainUntil:'2030-01-01'});

 await assert.rejects(()=>s.setRetention(ref,'2027-01-01'),/extended but not shortened/);
 assert.equal((await s.setRetention(ref,'2031-06-30')).retainUntil,'2031-06-30');
 await assert.rejects(async()=>s.setRetention(ref,'30 June 2031'),/ISO calendar dates/);
 await assert.rejects(()=>s.setRetention(ref,'2031-02-30'),/ISO calendar dates/);
 await assert.rejects(()=>s.requestDeletion(ref),error=>{
  assert.equal(error.code,PERSISTENCE_CODES.CONFLICT);
  assert.match(error.message,/retained until 2031-06-30/);
  return true;
 });

 today=new Date('2032-01-01T00:00:00.000Z');
 await s.setLegalHold(ref,true);
 await assert.rejects(()=>s.requestDeletion(ref),/legal hold/);
 await s.setLegalHold(ref,false);

 await assert.rejects(()=>s.confirmDeletion(ref),/must be requested before it is confirmed/);
 assert.equal((await s.requestDeletion(ref,{reason:'tenant exit'})).state,'deletion_requested');
 await assert.rejects(()=>s.requestDeletion(ref),/Only an active revision/);
 const deleted=await s.confirmDeletion(ref);
 assert.equal(deleted.state,'deleted');
 assert.equal(deleted.deletedAt,'2032-01-01T00:00:00.000Z');
 assert.equal(backend.size(),0,'the bytes must be gone');
 // The metadata tombstone is retained so a deletion remains accountable.
 assert.equal((await s.describe(ref)).state,'deleted');
 assert.equal((await s.describe(ref)).sha256,sha(document));
 await assert.rejects(()=>s.get(ref),/has been deleted/);
 assert.equal((await s.list({tenantId:TENANT,state:'deleted'})).length,1);
 assert.equal((await s.list({tenantId:TENANT,state:'active'})).length,0);
});

test('the object store refuses an incomplete configuration',()=>{
 const ok={backend:createMemoryObjectBackend(),catalog:createMemoryObjectCatalog(),residency:resolveResidency({databaseRegion:'us-east-1',storageRegion:'us-east-1'}),encryptionKey:KEY,namespace:'release-a'};
 assert.throws(()=>createPrivateObjectStore({...ok,backend:null}),/backend is required/);
 assert.throws(()=>createPrivateObjectStore({...ok,catalog:null}),/catalogue is required/);
 assert.throws(()=>createPrivateObjectStore({...ok,namespace:'../elsewhere'}),/stable deployment namespace/);
 assert.throws(()=>createPrivateObjectStore({...ok,encryptionKey:'nope'}),/32-byte hex or base64/);
 assert.throws(()=>createPrivateObjectStore({...ok,maxBytes:OBJECT_MAX_BYTES+1}),/size limit must be between/);
});

// ------------------------------------------------- backup, restore, verify
const seeded=()=>{
 const repository=createSqliteRepository({tenantId:TENANT,dbPath:':memory:'});
 repository.putSettings({organizationName:'Wimblo',fiscalStartMonth:7});
 repository.putUser({id:'u-1',name:'Alex Morgan',email:'alex@synthetic.invalid',role:'admin',passwordHash:'synthetic',active:1,version:1});
 for(let i=0;i<25;i++)repository.createRecord('constituents',{id:`c-${i}`,name:`Donor ${i}`,email:`d${i}@synthetic.invalid`,version:1});
 for(let i=0;i<10;i++)repository.writeFinancialBatch({
  gift:{id:`g-${i}`,constituentId:`c-${i}`,date:`2026-0${1+(i%9)}-15`,amount:1000+i,status:i===3?'Voided':'Posted',allocations:[{designationId:'d-1',amount:1000+i}],version:1},
  audit:{actor:'test',action:'create_gift'}
 });
 return repository;
};

test('a backup carries the counts, checksums and exact cent totals captured at the time it was taken',async()=>{
 const source=seeded();
 try{
  const {archive,manifest,archiveSha256}=await createTenantBackup({repository:source,encryptionKey:KEY});
  assert.equal(manifest.tenantId,TENANT);
  assert.equal(manifest.digest.totals.records,35);
  assert.equal(manifest.digest.financial.postedCents,source.snapshotDigest().financial.postedCents);
  assert.equal(manifest.digest.financial.voidedCents,1003);
  assert.match(archiveSha256,/^[a-f0-9]{64}$/);
  assert.equal(archive.includes(Buffer.from('alex@synthetic.invalid')),false,'the archive must not carry plaintext');
  assert.deepEqual(readBackupManifest({archive,encryptionKey:KEY}).manifest,manifest);
 }finally{source.close();}
});

test('an encrypted logical backup publishes to and reads back from a versionless immutable store',async()=>{
 const source=seeded(),objects=new Map(),offHost={offHost:true,private:true,versioned:false,
  async putImmutable({tenantId,bytes,sha256}){const key=`backups/${tenantId}/${sha256}`;objects.set(key,Buffer.from(bytes));return {tenantId,key,versionId:null,sha256,size:bytes.length};},
  async readVersion({key}){return objects.get(key);}
 };
 try{
  const {archive}=await createTenantBackup({repository:source,encryptionKey:KEY}),proof=await publishTenantBackup({archive,tenantId:TENANT,encryptionKey:KEY,store:offHost});
  assert.equal(proof.verified,true);assert.equal(proof.versionId,null);assert.equal(proof.archiveSha256,sha(archive));assert.equal(proof.tenantId,TENANT);
  offHost.readVersion=async()=>Buffer.from('tampered');
  await assert.rejects(()=>publishTenantBackup({archive,tenantId:TENANT,encryptionKey:KEY,store:offHost}),/readback verification/);
 }finally{source.close();}
});

test('a restore into a fresh workspace proves row and checksum equality against the manifest and the source',async()=>{
 const source=seeded();
 try{
  const {archive,manifest}=await createTenantBackup({repository:source,encryptionKey:KEY});
  const restored=await restoreTenantBackup({
   archive,encryptionKey:KEY,expectedTenantId:TENANT,closeTarget:false,
   createTargetRepository:()=>createSqliteRepository({tenantId:TENANT,dbPath:':memory:'})
  });
  try{
   assert.equal(restored.verification.verified,true);
   assert.deepEqual(restored.counts,{records:35,users:1,audit:10});
   assert.deepEqual(restored.verification.rowCounts,{records:35,users:1,audit:10});
   assert.deepEqual(restored.verification.collections,{constituents:25,gifts:10});
   assert.deepEqual(restored.verification.financial,manifest.digest.financial);
   assert.deepEqual(restored.verification.comparisons.map(c=>c.against),['backup manifest']);
   const evidence=await verifyRestore({manifest,source,restored:restored.repository});
   assert.equal(evidence.verified,true);
   assert.deepEqual(evidence.comparisons.map(c=>[c.against,c.equal]),[['backup manifest',true],['live source',true]]);
   assert.deepEqual(restored.repository.snapshotDigest(),source.snapshotDigest());
  }finally{await restored.repository.close();}
 }finally{source.close();}
});

test('restore verification fails loudly and names the differing fields when the copy is not exact',async()=>{
 const source=seeded();
 try{
  const {archive,manifest}=await createTenantBackup({repository:source,encryptionKey:KEY});
  const restored=await restoreTenantBackup({
   archive,encryptionKey:KEY,closeTarget:false,
   createTargetRepository:()=>createSqliteRepository({tenantId:TENANT,dbPath:':memory:'})
  });
  try{
   restored.repository.putRecord('constituents',{id:'c-0',name:'Altered after restore',email:'d0@synthetic.invalid',version:2});
   await assert.rejects(()=>verifyRestore({manifest,restored:restored.repository}),error=>{
    assert.equal(error.code,PERSISTENCE_CODES.VERIFICATION);
    assert.match(error.message,/collections\.constituents\.digest/);
    return true;
   });
   restored.repository.deleteRecord('constituents','c-1');
   await assert.rejects(()=>verifyRestore({manifest,restored:restored.repository}),/totals\.records|collections\.constituents/);
  }finally{await restored.repository.close();}
 }finally{source.close();}
});

test('a tampered archive, a wrong key, a wrong tenant and a non-empty target are all refused',async()=>{
 const source=seeded();
 try{
  const {archive}=await createTenantBackup({repository:source,encryptionKey:KEY});
  const target=()=>createSqliteRepository({tenantId:TENANT,dbPath:':memory:'});
  for(const position of [archive.length-1,archive.length-200,60]){
   const tampered=Buffer.from(archive);tampered[position]^=0xff;
   await assert.rejects(()=>restoreTenantBackup({archive:tampered,encryptionKey:KEY,createTargetRepository:target}),error=>{
    assert.ok([PERSISTENCE_CODES.VERIFICATION,PERSISTENCE_CODES.INVALID].includes(error.code),error.code);
    return true;
   });
  }
  await assert.rejects(()=>restoreTenantBackup({archive,encryptionKey:'c'.repeat(64),createTargetRepository:target}),/authentication failed/);
  await assert.rejects(()=>restoreTenantBackup({archive,encryptionKey:KEY,expectedTenantId:OTHER,createTargetRepository:target}),/tenant does not match/);
  await assert.rejects(()=>restoreTenantBackup({archive,encryptionKey:KEY,createTargetRepository:()=>createSqliteRepository({tenantId:OTHER,dbPath:':memory:'})}),/scoped to a different tenant/);
  await assert.rejects(()=>restoreTenantBackup({archive,encryptionKey:KEY,createTargetRepository:()=>seeded()}),error=>{
   assert.equal(error.code,PERSISTENCE_CODES.CONFLICT);
   assert.match(error.message,/not empty/);
   return true;
  });
  await assert.rejects(()=>restoreTenantBackup({archive,encryptionKey:KEY}),/fresh-target repository factory is required/);
  await assert.rejects(()=>createTenantBackup({repository:source,encryptionKey:'too-short'}),/32-byte hex or base64 key/);
  await assert.rejects(()=>verifyRestore({restored:seeded()}),/needs a manifest or a live source/);
 }finally{source.close();}
});

test('catalogue tampering cannot redirect private reads to another tenant or deployment namespace',async()=>{
 const catalog=createMemoryObjectCatalog(),backend=createMemoryObjectBackend(),s=store({catalog,backend});
 const own={tenantId:TENANT,objectId:'own',revision:1},foreign={tenantId:OTHER,objectId:'other',revision:1};
 await s.put({...own,bytes:document,contentType:'application/pdf'});
 const privateBytes=Buffer.from('%PDF-1.7\nOther tenant secret\n'),other=await s.put({...foreign,bytes:privateBytes,contentType:'application/pdf'});
 await catalog.update(own,{objectKey:other.objectKey,providerVersion:other.providerVersion,sha256:other.sha256,ciphertextSha256:other.ciphertextSha256,size:other.size});
 await assert.rejects(()=>s.get(own),/tenant|namespace|custody/);
 const sameTenant=await s.put({tenantId:TENANT,objectId:'different',bytes:document,contentType:'application/pdf'});
 await catalog.update(own,{objectKey:sameTenant.objectKey});
 await assert.rejects(()=>s.get(own),/tenant|namespace|custody/);
});


test('invalid private object references are refused before any catalogue or provider access',async()=>{
 let lookups=0,reads=0;
 const s=store({catalog:{...createMemoryObjectCatalog(),async find(){lookups++;return null;}},backend:{...createMemoryObjectBackend(),async get(){reads++;return Buffer.alloc(0);}}});
 const refs=[...['bad/../id','','bad%2fid','a'.repeat(101),null].map(objectId=>({tenantId:TENANT,objectId,revision:1})),...[0,-1,1.5,'1',Number.MAX_SAFE_INTEGER+1,null].map(revision=>({tenantId:TENANT,objectId:'doc',revision}))];
 for(const ref of refs)for(const operation of ['describe','get','setLegalHold','setRetention','requestDeletion','confirmDeletion'])
  await assert.rejects(()=>s[operation](ref,...(operation==='setRetention'?['2030-01-01']:[])),error=>error.code===PERSISTENCE_CODES.INVALID,`${operation}: ${JSON.stringify(ref)}`);
 assert.equal(lookups,0);assert.equal(reads,0);
});

test('private object storage refuses a catalogue from a different installation until custody is reconciled',async()=>{
 const catalog=createMemoryObjectCatalog(),backend=createMemoryObjectBackend();
 const original=store({catalog,backend});
 const ref={tenantId:TENANT,objectId:'recovery-object',revision:1};
 await original.put({...ref,bytes:document,contentType:'application/pdf'});
 const replacement=store({catalog,backend,namespace:'release-b'});
 await assert.rejects(()=>replacement.get(ref),error=>error.code===PERSISTENCE_CODES.ISOLATION);
 await assert.rejects(()=>replacement.requestDeletion(ref),error=>error.code===PERSISTENCE_CODES.ISOLATION);
 assert.equal((await original.get(ref)).bytes.toString(),document.toString());
 assert.equal(backend.size(),1);
});

test('a tenant-bound catalogue refuses foreign references before opening a database session',async()=>{
 let calls=0;
 const open=()=>{calls++;throw new Error('unexpected database call');};
 const catalog=createPostgresObjectCatalog({pool:{withTransaction:open,withTenantSession:open},tenantId:TENANT});
 const ref={tenantId:OTHER,objectId:'foreign',revision:1};
 for(const action of ['insert','find','update','list'])
  await assert.rejects(()=>catalog[action](ref,{state:'deletion_confirming'}),{code:PERSISTENCE_CODES.ISOLATION});
 assert.equal(calls,0);
});

test('hold or retention recorded after deletion was requested blocks a stale confirmation before provider removal',async()=>{
 for(const protection of [{legalHold:true},{retainUntil:'2030-03-01'}]){
  const clock=()=>new Date('2030-02-28T23:59:59Z'),backend=createMemoryObjectBackend();
  const catalog=createMemoryObjectCatalog({clock}),update=catalog.update;
  const s=store({backend,catalog,clock}),ref={tenantId:TENANT,objectId:'protected',revision:1};
  await s.put({...ref,bytes:document,contentType:'application/pdf'});
  await s.requestDeletion(ref);
  catalog.update=async(id,patch)=>{
   if(patch.state==='deletion_confirming')await update(id,protection);
   return update(id,patch);
  };
  await assert.rejects(()=>s.confirmDeletion(ref),{code:PERSISTENCE_CODES.CONFLICT});
  assert.equal((await s.describe(ref)).state,'deletion_requested');
  assert.equal(backend.size(),1);
  assert.ok((await s.get(ref)).bytes.equals(document));
 }
});

test('an ambiguous removal and a failed finalization retain the same claim until one tombstone exists',async()=>{
 const backend=createMemoryObjectBackend(),catalog=createMemoryObjectCatalog();
 const remove=backend.remove,update=catalog.update,attempts=[];
 const s=store({backend,catalog}),ref={tenantId:TENANT,objectId:'retry',revision:1};
 const object=await s.put({...ref,bytes:document,contentType:'application/pdf'});
 await s.requestDeletion(ref);
 backend.remove=async(key,version)=>{
  attempts.push([key,version,(await catalog.find(ref)).state]);
  if(attempts.length===1)return false;
  await remove(key,version);
  if(attempts.length===2)throw new Error('private provider details');
  return true;
 };
 catalog.update=async(id,patch)=>{
  if(patch.state==='deleted'&&attempts.length===3)throw new Error('database unavailable');
  return update(id,patch);
 };
 for(let i=0;i<2;i++){
  await assert.rejects(()=>s.confirmDeletion(ref),error=>error.code===PERSISTENCE_CODES.UNAVAILABLE&&!error.message.includes('private provider details'));
  assert.equal((await s.describe(ref)).state,'deletion_confirming');
  await assert.rejects(()=>s.get(ref),/confirmation/);
  await assert.rejects(()=>s.setLegalHold(ref,true),/confirmation/);
  await assert.rejects(()=>s.setRetention(ref,'2031-03-01'),/confirmation/);
  await assert.rejects(()=>update(ref,{providerVersion:'replacement'}),/confirmation/);
 }
 await assert.rejects(()=>s.confirmDeletion(ref),/database unavailable/);
 assert.equal((await s.describe(ref)).state,'deletion_confirming');
 const result=await s.confirmDeletion(ref);
 assert.equal(result.state,'deleted');
 assert.deepEqual(await s.confirmDeletion(ref),result);
 assert.equal(backend.size(),0);
 assert.deepEqual(attempts,Array.from({length:4},()=>[object.objectKey,object.providerVersion,'deletion_confirming']));
});

test('a changed key, tenant, or provider version returned by the claim cannot redirect deletion',async()=>{
 for(const patch of [{tenantId:OTHER},{objectKey:'outside-prefix'},{providerVersion:'another-version'},{providerVersion:null}]){
  const backend=createMemoryObjectBackend(),catalog=createMemoryObjectCatalog(),update=catalog.update;
  const s=store({backend,catalog}),ref={tenantId:TENANT,objectId:'redirect',revision:1};
  await s.put({...ref,bytes:document,contentType:'application/pdf'});
  await s.requestDeletion(ref);
  catalog.update=async(id,changes)=>({...await update(id,changes),...patch});
  await assert.rejects(()=>s.confirmDeletion(ref),/custody|provider version|identity/);
  assert.equal(backend.size(),1);
 }
});

test('private provider removal always targets an exact version, including on replay',async()=>{
 let receipt={};
 const calls=[],backend=createS3ObjectBackend({bucket:'private-store',client:{async send(command){calls.push(command.input);return receipt;}}});
 const commands={DeleteObjectCommand:class {constructor(input){this.input=input;}}};
 for(const version of [null,'null',undefined,'','  '])await assert.rejects(()=>backend.remove('doc',version,commands),/provider version/);
 assert.equal(await backend.remove('doc','exact',commands),true);
 assert.deepEqual(calls,[{Bucket:'private-store',Key:'doc',VersionId:'exact'}]);
 for(receipt of [null,undefined,{VersionId:'different'}])
  assert.equal(await backend.remove('doc','exact',commands),false);
 const memory=createMemoryObjectBackend();
 const {version}=await memory.put('doc',document,'application/pdf');
 await assert.rejects(()=>memory.remove('doc','wrong'),/version/);
 assert.equal(memory.size(),1);
 assert.equal(await memory.remove('doc',version),true);
 assert.equal(await memory.remove('doc',version),true);
});

test('only an explicit boolean can release a hold and only a confirmed deletion can set deletedAt',async()=>{
 const catalog=createMemoryObjectCatalog(),s=store({catalog}),ref={tenantId:TENANT,objectId:'held',revision:1};
 await s.put({...ref,bytes:document,contentType:'application/pdf',legalHold:true});
 for(const value of [undefined,null,'false',0])await assert.rejects(()=>s.setLegalHold(ref,value),{code:PERSISTENCE_CODES.INVALID});
 await assert.rejects(()=>s.requestDeletion(ref),/legal hold/);
 await assert.rejects(()=>catalog.update(ref,{deletedAt:'2030-01-01T00:00:00Z'}),/deletion timestamp/);
 assert.equal((await s.describe(ref)).deletedAt,null);
});
