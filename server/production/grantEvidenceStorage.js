import {randomUUID} from 'node:crypto';
import {ENCRYPTION_ALGORITHM,OBJECT_MAX_BYTES} from '../persistence/objectStore.js';
import {PERSISTENCE_CODES as C,persistenceFail,sha256} from '../persistence/contract.js';

const unavailable=()=>persistenceFail(C.UNAVAILABLE,'Private grant evidence could not be verified.');
async function storage(factory,tenantId){
 const store=await factory(tenantId);
 if(store?.kind!=='private-object-store'||store.encryption?.algorithm!==ENCRYPTION_ALGORITHM||
    store.encryption.custody!=='application-managed-key'||!store.encryption.keyId)unavailable();
 return store;
}
function verify(store,meta,expected){
 if(!meta||meta.tenantId!==expected.tenantId||meta.objectId!==expected.objectId||meta.revision!==1||
    meta.state!=='active'||typeof meta.providerVersion!=='string'||!meta.providerVersion||meta.providerVersion.length>1024||
    meta.providerVersion.trim()!==meta.providerVersion||/^(null|undefined)$/i.test(meta.providerVersion)||
    (expected.providerVersion!==undefined&&meta.providerVersion!==expected.providerVersion)||
    meta.contentType!==expected.contentType||meta.size!==expected.sizeBytes||meta.sha256!==expected.sha256||
    meta.encryptionAlgorithm!==ENCRYPTION_ALGORITHM||meta.encryptionKeyId!==store.encryption.keyId||
    meta.custody!=='application-managed-key')unavailable();
}
async function read(store,expected){
 const {tenantId,objectId,objectRevision}=expected;
 if(!/^grantfile_[a-f0-9-]{36}$/.test(objectId)||objectRevision!==1)unavailable();
 const {metadata,bytes}=await store.get({tenantId,objectId,revision:objectRevision});
 verify(store,metadata,expected);
 if(!Buffer.isBuffer(bytes)||bytes.length!==expected.sizeBytes||sha256(bytes)!==expected.sha256)unavailable();
 return {bytes,providerVersion:metadata.providerVersion};
}

export async function saveEvidenceObject({tenantId,metadata,bytes,objectStoreForTenant,scanDocument,reauthorize,onAllocated}){
 if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>OBJECT_MAX_BYTES)persistenceFail(C.INVALID,'Invalid evidence file.');
 const contentType=metadata.contentType,digest=sha256(bytes);
 let receipt;
 // Scan before storage: the bytes scanned are the bytes stored. A scanner must
 // not change them, and the digest is checked again on the stored object.
 try{
  const signal=AbortSignal.timeout(30000);
  receipt=await Promise.race([
   scanDocument({bytes,contentType,sha256:digest,signal}),
   new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
  ]);
  if(receipt?.sha256!==digest||!['clean','quarantined'].includes(receipt.status)||typeof receipt.engine!=='string'||
     !receipt.engine.trim()||receipt.engine.length>120||/[\x00-\x1f\x7f-\x9f]/.test(receipt.engine))unavailable();
 }catch{persistenceFail(C.UNAVAILABLE,'Evidence scanning is unavailable.');}
 if(receipt.status!=='clean')throw Object.assign(new Error('Evidence rejected by scanner.'),{status:422,code:'DOCUMENT_QUARANTINED'});
 await reauthorize();
 try{
  const store=await storage(objectStoreForTenant,tenantId);
  const objectId='grantfile_'+randomUUID();
  const expected={tenantId,objectId,objectRevision:1,contentType,sha256:digest,sizeBytes:bytes.length};
  onAllocated?.({objectId,objectRevision:1,sha256:digest,sizeBytes:bytes.length});
  const meta=await store.put({tenantId,objectId,revision:1,bytes,contentType});
  verify(store,meta,expected);
  const saved=await read(store,expected);
  if(saved.providerVersion!==meta.providerVersion||!saved.bytes.equals(bytes))unavailable();
  return {objectId,objectRevision:1,providerVersion:meta.providerVersion,sha256:digest,scanEngine:receipt.engine.trim(),sizeBytes:bytes.length};
 }catch{unavailable();}
}
export async function loadEvidenceObject(input){
 try{
  if(!input.providerVersion)unavailable();
  const store=await storage(input.objectStoreForTenant,input.tenantId);
  return (await read(store,input)).bytes;
 }catch{unavailable();}
}
