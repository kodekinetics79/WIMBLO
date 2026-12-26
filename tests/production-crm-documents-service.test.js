import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createCrmDocumentService,validateDocumentUpload} from '../server/production/crmDocumentService.js';
import {createPrivateObjectStore,createMemoryObjectBackend,createMemoryObjectCatalog} from '../server/persistence/objectStore.js';

const tenantId=randomUUID(),subjectId=randomUUID(),identityId=randomUUID();
const context=(role='staff')=>({tenantId,actorIdentityId:identityId,actorRole:role,auditSession:{tenantId,identityId,tenant:{status:'active'},membership:{status:'active',role}}});
const input=()=>({...context(),subjectId,fileName:'evidence.txt',contentType:'text/plain;charset=utf-8',bytes:Buffer.from('Private evidence\n')});
// The scanner contract: a callable with a live probe.
const live=(scan,ready=()=>true)=>Object.assign(scan,{probe:async()=>({status:ready()?'ready':'unavailable'})});
function fixture({provider=true,scanner=true,ready=()=>true}={}){
 const backend=createMemoryObjectBackend(),catalog=createMemoryObjectCatalog();
 const store=createPrivateObjectStore({backend,catalog,namespace:'documents-test',encryptionKey:'b'.repeat(64),residency:{databaseRegion:'us-east-1',storageRegion:'us-east-1'}});
 let document=null,published=0,denied=false,subjectVersion=1;
 const repository={async recordScan(x){return {...x,scanId:randomUUID()};},async subject(){return {subjectType:'party',version:subjectVersion};},async get(){if(!document)throw Object.assign(new Error('Missing'),{status:404});return document;},async publish(x){if(x.subjectVersion!==subjectVersion)throw Object.assign(new Error('Stale'),{status:409});published++;document={documentId:x.documentId,subjectId,version:1,currentRevision:1,accessScope:'tenant',legalHold:false,retainUntil:null,...x,objectId:x.object.objectId,objectRevision:1,revision:x.revision};return document;},async list(){return {documents:document?[document]:[],hasMore:false};},async revisions(){return {revisions:document?[document]:[],hasMore:false};}};
 const service=createCrmDocumentService({repository,moduleService:{async authorize(){return {allowed:!denied};}},objectStoreForTenant:provider?async()=>store:null,scanDocument:scanner?live(typeof scanner==='function'?scanner:async({sha256})=>({status:'clean',sha256,engine:'test-only'}),ready):null});
 return {service,store,backend,catalog,repository,published:()=>published,deny:()=>{denied=true;},changeSubject:()=>subjectVersion++};
}
test('bounded filenames, MIME and bytes reject traversal, header injection, invalid dates and unknown policy input',()=>{
 for(const fileName of ['../x.txt','x\r\n.txt','x/y.txt','x\\y.txt','a'.repeat(181),'\u202eevil.txt'])assert.throws(()=>validateDocumentUpload({...input(),fileName}));
 for(const patch of [{bytes:Buffer.alloc(0)},{bytes:Buffer.alloc(1048577)},{contentType:'text/html'},{accessScope:'public'},{tenantId:'forged'}])assert.throws(()=>validateDocumentUpload({...input(),...patch}));
 assert.equal(validateDocumentUpload(input()).fileName,'evidence.txt');
});
test('unconfigured provider returns truthful 503 and publishes nothing',async()=>{const f=fixture({provider:false});await assert.rejects(f.service.upload(input()),{status:503});assert.equal(f.published(),0);});
test('upload verifies encrypted bytes before publishing and never exposes object references',async()=>{const f=fixture();const result=await f.service.upload(input());assert.equal(result.currentRevision,1);assert.equal(f.published(),1);assert.doesNotMatch(JSON.stringify(result),/objectId|objectKey|bucket|namespace|providerVersion|ciphertext/);const rows=await f.catalog.list({tenantId});assert.equal(rows.length,1);assert.notDeepEqual(await f.backend.get(rows[0].objectKey,rows[0].providerVersion),input().bytes);});
test('viewer cannot upload and staff cannot choose administrators policy',async()=>{const f=fixture();await assert.rejects(f.service.upload({...input(),...context('viewer')}),{status:403});await assert.rejects(f.service.upload({...input(),accessScope:'administrators'}),{status:403});assert.equal(f.backend.size(),0);});
test('module revocation during object PUT does not publish; durable object metadata remains for reconciliation',async()=>{const f=fixture(),put=f.store.put;f.store.put=async x=>{const result=await put(x);f.deny();return result;};await assert.rejects(f.service.upload(input()),{status:403});assert.equal(f.published(),0);assert.equal((await f.catalog.list({tenantId})).length,1);});
test('subject changes during upload reject publication and retain exact orphan provenance',async()=>{const f=fixture(),put=f.store.put;f.store.put=async x=>{const result=await put(x);f.changeSubject();return result;};await assert.rejects(f.service.upload(input()),{status:409});assert.equal(f.published(),0);assert.ok((await f.catalog.list({tenantId}))[0].providerVersion);});
test('corrupt encrypted readback refuses publication',async()=>{const f=fixture();f.backend.get=async()=>Buffer.from('corrupt');await assert.rejects(f.service.upload(input()),{status:503});assert.equal(f.published(),0);});
test('trusted identity mismatch and session revocation fail closed',async()=>{const f=fixture();await assert.rejects(f.service.upload({...input(),actorIdentityId:randomUUID()}),{status:403});await assert.rejects(f.service.upload({...input(),refreshContext:async()=>{throw Object.assign(new Error('Session revoked'),{status:401});}}),{status:401});assert.equal(f.published(),0);});

test('unconfigured scanner fails closed before storing or publishing',async()=>{const f=fixture({scanner:false});await assert.rejects(f.service.upload(input()),{status:503});assert.equal(f.backend.size(),0);assert.equal(f.published(),0);});
test('declared media must match bounded byte content',()=>{for(const contentType of ['application/pdf','image/png','image/jpeg'])assert.throws(()=>validateDocumentUpload({...input(),contentType}));assert.throws(()=>validateDocumentUpload({...input(),bytes:Buffer.from([0xff,0xfe])}));});

test('scanner rejection keeps a quarantine record and never publishes',async()=>{
 const f=fixture({scanner:async({sha256})=>({status:'quarantined',sha256,engine:'test-only'})});
 await assert.rejects(f.service.upload(input()),{status:422});assert.equal(f.published(),0);assert.equal((await f.catalog.list({tenantId})).length,1);
});
test('a scanner that stops answering or answers for other bytes leaves nothing stored or recorded',async()=>{
 for(const scanner of [async()=>({status:'clean',sha256:'0'.repeat(64),engine:'test-only'}),async()=>({status:'unavailable',reason:'connection_error'}),async()=>{throw new Error('Offline');}]){
  const f=fixture({scanner});let records=0;f.repository.recordScan=async()=>{records++;};
  await assert.rejects(f.service.upload(input()),{status:503});
  assert.equal(f.backend.size(),0);assert.equal((await f.catalog.list({tenantId})).length,0);assert.equal(records,0);assert.equal(f.published(),0);
 }
});
test('a dead scanner is not offered and nothing is scanned or stored',async()=>{
 let scans=0;const f=fixture({scanner:async()=>{scans++;},ready:()=>false});
 const page=await f.service.list(input());
 assert.equal(page.uploadAvailable,false);assert.equal(page.unavailableReason,'File uploads are not available yet.');
 await assert.rejects(f.service.upload(input()),{status:503,message:'File uploads are not available yet.'});
 assert.equal(scans,0);assert.equal(f.backend.size(),0);
});
test('after a failed scan the offer follows a fresh probe',async()=>{
 let ready=true;const f=fixture({scanner:async()=>({status:'unavailable'}),ready:()=>ready});
 assert.equal((await f.service.list(input())).uploadAvailable,true);
 await assert.rejects(f.service.upload(input()),{status:503});
 assert.equal((await f.service.list(input())).uploadAvailable,true);
 await assert.rejects(f.service.upload(input()),{status:503});
 ready=false;
 assert.equal((await f.service.list(input())).uploadAvailable,false);
 assert.equal(f.backend.size(),0);
});
test('a subject edited during the scan leaves no object behind',async()=>{
 let f;f=fixture({scanner:async({sha256})=>{f.changeSubject();return {status:'clean',sha256,engine:'test-only'};}});
 let records=0;f.repository.recordScan=async()=>{records++;};
 await assert.rejects(f.service.upload(input()),{status:409});
 assert.equal(f.backend.size(),0);assert.equal((await f.catalog.list({tenantId})).length,0);assert.equal(records,0);
});
test('the bytes scanned are the bytes stored, without a second copy',async()=>{
 let scanned,stored;const f=fixture({scanner:async({bytes,sha256})=>{scanned=bytes;return {status:'clean',sha256,engine:'test-only'};}}),put=f.store.put,sent=input();
 f.store.put=async x=>{stored=x.bytes;return put(x);};
 await f.service.upload(sent);
 assert.equal(scanned,sent.bytes);assert.equal(stored,sent.bytes);
});
test('the scan is finished before the first storage write',async()=>{
 const order=[],f=fixture({scanner:async({sha256})=>{order.push('scan');return {status:'clean',sha256,engine:'test-only'};}}),put=f.store.put;
 f.store.put=async x=>{order.push('put');return put(x);};
 await f.service.upload(input());assert.deepEqual(order,['scan','put']);
});
test('an access or version change during the scan stores nothing',async()=>{
 let f;f=fixture({scanner:async({sha256})=>{f.deny();return {status:'clean',sha256,engine:'test-only'};}});
 await assert.rejects(f.service.upload(input()),{status:403});assert.equal(f.backend.size(),0);
});
