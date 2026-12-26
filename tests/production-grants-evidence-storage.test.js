import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {saveEvidenceObject,loadEvidenceObject} from '../server/production/grantEvidenceStorage.js';
import {ENCRYPTION_ALGORITHM} from '../server/persistence/objectStore.js';
import {sha256} from '../server/persistence/contract.js';

test('a revoked session after a clean scan prevents storage',async()=>{
 const {args,writes}=fixture();
 const error=Object.assign(new Error('Session revoked'),{status:403});
 await assert.rejects(saveEvidenceObject({...args,reauthorize:async()=>{throw error;}}),e=>e===error);
 assert.equal(writes.length,0);
});
function fixture(){
 const tenantId=randomUUID(),grantId=randomUUID(),bytes=Buffer.from('Example grant');
 const metadata={contentType:'text/plain;charset=utf-8',fileName:'report.txt'};
 const encryption={custody:'application-managed-key',keyId:'test',algorithm:ENCRYPTION_ALGORITHM};
 const writes=[],reads=[],changes={};
 const store={kind:'private-object-store',encryption,async put(input){
  writes.push(input);
  return {tenantId,objectId:input.objectId,revision:1,state:'active',providerVersion:'local-123',contentType:metadata.contentType,
   encryptionAlgorithm:encryption.algorithm,custody:encryption.custody,encryptionKeyId:'test',sha256:sha256(bytes),size:bytes.length};
 },async get(input){reads.push(input);return {bytes,metadata:{...await this.meta(),...changes}};}};
 const put=store.put.bind(store);
 store.put=async input=>{const saved=await put(input);store.meta=()=>saved;return saved;};
 const args={reauthorize:async()=>{},tenantId,grantId,bytes,metadata,objectStoreForTenant:async id=>{assert.equal(id,tenantId);return store;},
  scanDocument:async data=>({sha256:sha256(data.bytes),engine:'local-fixture',status:'clean'})};
 return {args,writes,reads,changes,store};
}
test('grant evidence uses one private versioned object and verifies the stored bytes before returning a link',async()=>{
 const {args,writes,reads}=fixture();
 const object=await saveEvidenceObject(args);
 assert.match(object.objectId,/^grantfile_[0-9a-f-]{36}$/);
 assert.equal(writes.length,1);assert.equal(reads.length,1);
 assert.equal(object.objectRevision,1);
 assert.equal(object.sha256,sha256(args.bytes));
 assert.equal(object.scanEngine,'local-fixture');
 assert.deepEqual(await loadEvidenceObject({...args,...object,contentType:args.metadata.contentType}),args.bytes);
});
test('an unavailable, unbound or quarantined scan cannot create a stored evidence file',async()=>{
 for(const verdict of [null,{status:'clean',engine:'engine',sha256:'wrong'},{status:'clean',engine:' '},{status:'quarantined',engine:'local'}]){
  const {args,writes}=fixture();
  await assert.rejects(saveEvidenceObject({...args,scanDocument:verdict?async()=>({sha256:sha256(args.bytes),...verdict}):null}),
   {status:verdict?.status==='quarantined'?422:503});
  assert.equal(writes.length,0);
 }
});
test('grant storage refuses tampered, cross-tenant, stale and unversioned metadata or bytes',async()=>{
 const {args,changes,store}=fixture();
 const object=await saveEvidenceObject(args);
 const input={...args,...object,contentType:args.metadata.contentType};
 for(const [key,value] of Object.entries({tenantId:randomUUID(),objectId:randomUUID(),revision:2,state:'deleted',providerVersion:'null',
  encryptionKeyId:'other',contentType:'application/pdf',sha256:sha256('changed'),size:1})){
  changes[key]=value;
  await assert.rejects(loadEvidenceObject(input),{status:503});
  delete changes[key];
 }
 for(const version of ['different-version',' NULL ','UNDEFINED','local-123 ', 'x'.repeat(1025)]){
  changes.providerVersion=version;
  await assert.rejects(loadEvidenceObject(input),{status:503});
 }
 delete changes.providerVersion;
 const get=store.get.bind(store);
 store.get=async ref=>({...await get(ref),bytes:Buffer.from('Other content')});
 await assert.rejects(loadEvidenceObject(input),{status:503});
 await assert.rejects(loadEvidenceObject({...input,objectId:randomUUID()}));
});

test('the bytes scanned are the bytes stored, without a second copy',async()=>{
 const {args,store}=fixture(),put=store.put;let scanned,stored;
 store.put=async input=>{stored=input.bytes;return put.call(store,input);};
 await saveEvidenceObject({...args,scanDocument:async data=>{scanned=data.bytes;return {sha256:sha256(data.bytes),engine:'local-fixture',status:'clean'};}});
 assert.equal(scanned,args.bytes);assert.equal(stored,args.bytes);
});
