import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createGrantEvidenceService} from '../server/production/grantEvidence.js';
import {createPrivateObjectStore,createMemoryObjectBackend,createMemoryObjectCatalog} from '../server/persistence/objectStore.js';

function fixture(role='staff'){
 const tenantId=randomUUID(),grantId=randomUUID(),identityId=randomUUID(),requestId=randomUUID();
 const catalog=createMemoryObjectCatalog(),backend=createMemoryObjectBackend();
 const store=createPrivateObjectStore({catalog,backend,namespace:'grant-evidence-test',encryptionKey:'a'.repeat(64),
  residency:{databaseRegion:'us-east-1',storageRegion:'us-east-1'}});
 const auth={tenantId,identityId,membership:{role,status:'active'},tenant:{status:'active'}};
 const metadata={title:'Internal draft',visibility:'staff',category:'proposal',docStatus:'draft',evidenceDate:'2026-12-15',
  fileName:'restricted.txt',contentType:'text/plain;charset=utf-8',requestId};
 const state={role,enabled:true,active:true,visible:true,scans:0,events:[],retired:[],transactions:0,sql:[]};
 const input={auth,grantId,metadata,bytes:Buffer.from('Private draft'),refresh:async()=>auth};
 const one=row=>({rows:row?[row]:[]});
 const db={async query(sql,params){
  state.sql.push(sql);
  if(sql.includes('wimblo.audit_transaction_key')){
   assert.equal(params[0],requestId);
   return one(null);
  }
  assert.equal(params[0],tenantId);
  if(sql.includes('pg_advisory_xact_lock'))return one(null);
  if(sql.includes('/*grant-file:offer-role*/'))return one({role:state.active?state.role:null});
  if(sql.includes('wimblo_crm_customization_role'))return one({role:state.role,active:state.active});
  if(sql.includes('/*grant-file:grant*/'))return one(params[1]===grantId?{grant_id:grantId}:null);
  if(sql.includes('/*grant-file:request*/'))return one(params[1]===requestId?state.file:null);
  if(sql.includes('/*grant-file:document*/'))return one(state.visible&&params[2]===state.file?.document_id?state.file:null);
  if(sql.includes('/*grant-file:retire-lock*/')){
   state.locked=params[1];
   const object=await catalog.find({tenantId,objectId:params[1],revision:params[2]});
   assert.match(sql,/FOR UPDATE/);
   assert.match(sql,/legal_hold/);
   assert.match(sql,/retain_until/);
   assert.equal(params[3],object.sha256);
   assert.equal(params[4],object.size);
   if(state.cleanupUnavailable)throw new Error('Simulated cleanup outage');
   if(object.state!=='active'||state.protected)return one(null);
   return one({object_id:object.objectId});
  }
  if(sql.includes('/*grant-file:references*/')){
   assert.equal(params[1],state.locked);
   for(const table of ['grant_documents','grant_evidence_files','crm_attachment_links','crm_document_revisions']){
    assert.ok(sql.includes('FROM '+table));
   }
   state.referencesChecked=true;
   return one({bound:state.file?.object_id===state.locked||Boolean(state.referenced)});
  }
  if(sql.includes('wimblo_platform.object_lifecycle_update')){
   assert.equal(state.referencesChecked,true);
   assert.equal(params[1],state.locked);
   assert.equal(params[2],1);
   assert.match(sql,/'deletion_requested'/);
   const retired=await catalog.update({tenantId,objectId:params[1],revision:params[2]},{state:'deletion_requested'});
   state.retired.push(retired.objectId);
   return one(retired);
  }
  if(sql.includes('/*grant-file:object*/')){
   assert.match(sql,/FOR SHARE/);
   const object=await catalog.find({tenantId,objectId:params[1],revision:params[2]});
   return one(object?.state==="active"&&!state.inactiveObject?{provider_version:state.versionMismatch?'other-version':object.providerVersion}:null);
  }
  if(sql.includes('INSERT INTO grant_documents')){
   const [,document_id,grant_id,title,category,doc_status,evidence_date,visibility,object_id,object_revision,file_name,content_type,size_bytes,sha256,added_by_identity_id,created_at]=params;
   state.doc={document_id,grant_id,title,category,doc_status,evidence_date,visibility,object_id,object_revision,file_name,content_type,size_bytes,sha256,added_by_identity_id,created_at};
   return {rowCount:1};
  }
  if(sql.includes('INSERT INTO grant_evidence_files')){
   const [,grant_id,document_id,request_id,actor_identity_id,object_id,object_revision,request_sha256,sha256,scan_engine,created_at]=params;
   assert.equal(state.doc.document_id,document_id);
   assert.equal(state.doc.created_at,created_at);
   assert.equal(state.doc.sha256,sha256);
   state.file={...state.doc,grant_id,document_id,request_id,actor_identity_id,object_id,object_revision,request_sha256,sha256,scan_engine,created_at};
   return {rowCount:1};
  }
  if(sql.includes('INSERT INTO grant_events')){
   assert.match(sql,/document.uploaded/);
   assert.equal(params[3],state.doc.document_id);
   assert.equal(params[4],identityId);
   state.events.push(JSON.parse(params[5]));
   return {rowCount:1};
  }
  assert.fail(sql);
 }};
 const service=createGrantEvidenceService({
  tenantPool:{async withTenantSession(id,run){assert.equal(id,tenantId);return run(db);},async withTransaction(id,run){assert.equal(id,tenantId);state.transactions++;
   const result=await run(db);
   if(state.ambiguous&&result?.replayed===false)throw new Error('Commit outcome unknown');
   return result;
  }},
  auditService:{async trustedActor(id,actor,context){assert.equal(id,tenantId);assert.equal(actor,context.identityId);},async assertActor(session,id,actor,context){assert.equal(session,db);assert.equal(id,tenantId);assert.equal(actor,context.identityId);}},
  moduleService:{async authorize({code,action},session){
   assert.equal(session,db);assert.equal(action,'write');
   return {allowed:state.enabled&&['core','grants'].includes(code)};
  }},
  objectStoreForTenant:async id=>{assert.equal(id,tenantId);return {...store,async get(ref){
   if(state.readbackFailure)throw new Error('Simulated readback failure');
   state.readback=true;
   return store.get(ref);
  }};},
  scanDocument:Object.assign(async({sha256})=>{state.scans++;return state.scannerDies?{status:'unavailable',reason:'connection_error'}:{sha256,engine:'synthetic',status:'clean'};},
   {probe:async()=>({status:state.scannerDead?'unavailable':'ready'})})
 });
 return {state,input,availability:(extra={})=>service.availability({auth,grantId,...extra}),upload:(extra={})=>service.upload({...input,...extra}),
  download:(extra={})=>service.download({auth,grantId,documentId:state.file?.document_id,refresh:input.refresh,...extra})};
}

test('private upload and exact replay bind metadata, bytes, grant and actor without duplicate publication',async()=>{
 const {state,input,upload,download}=fixture();
 const saved=await upload();
 assert.equal(saved.replayed,false);
 assert.equal(state.file.scan_engine,'synthetic');
 assert.deepEqual(state.events,[{visibility:'staff',category:'proposal',docStatus:'draft'}]);
 assert.deepEqual(await upload(),{...saved,replayed:true});
 await assert.rejects(upload({metadata:{...input.metadata,title:'Different'}}),{status:409});
 await assert.rejects(upload({bytes:Buffer.from('Changed')}),{status:409});
 await assert.rejects(upload({auth:{...input.auth,identityId:randomUUID()}}),{status:409});
 assert.equal(state.scans,1);
 assert.equal(state.events.length,1);
 assert.deepEqual(await download(),{bytes:input.bytes,fileName:input.metadata.fileName,contentType:input.metadata.contentType});
 state.file.archived_at=new Date();
 await assert.rejects(upload(),{status:404});
 await assert.rejects(download(),{status:404});
});

test('viewer, administrative visibility, inactive membership and foreign grant fail before scanning',async()=>{
 const viewer=fixture('viewer');
 await assert.rejects(viewer.upload(),{status:403});
 await assert.rejects(viewer.download({documentId:randomUUID()}),{status:403});
 const f=fixture();
 await assert.rejects(f.upload({metadata:{...f.input.metadata,visibility:'admin'}}),{status:403});
 await assert.rejects(f.upload({grantId:randomUUID()}),{status:404});
 f.state.active=false;
 await assert.rejects(f.upload(),{status:403});
 assert.equal(f.state.scans+viewer.state.scans,0);
});

test('revocation or changed session during storage prevents publication',async()=>{
 for(const field of ['enabled','role','identityId']){
  const {input,upload,state}=fixture();
  await assert.rejects(upload({refresh:async()=>{
   if(field==='identityId')return {...input.auth,identityId:randomUUID()};
   state[field]=field==='enabled'?false:'viewer';
   return input.auth;
  }}),{status:403});
  assert.equal(state.doc,undefined);
  assert.equal(state.events.length,0);
 }
});

test('downloads recheck the document, catalog and actor after fetching bytes',async()=>{
 for(const change of ['archived','catalog','role','identity']){
  const {input,state,upload,download}=fixture();
  await upload();
  await assert.rejects(download({refresh:async()=>{
   if(change==='archived')state.file.archived_at=new Date();
   if(change==='catalog')state.visible=false;
   if(change==='role')state.role='viewer';
   if(change==='identity')return {...input.auth,identityId:randomUUID()};
   return input.auth;
  }}),{status:['archived','catalog'].includes(change)?404:403});
 }
});

test('a retry committed during upload wins without a second publication',async()=>{
 const {state,input,upload}=fixture();
 let result;
 const replay=await upload({refresh:async()=>{
  result??=await upload();
  return input.auth;
 }});
 assert.deepEqual(replay,{...result,replayed:true});
 assert.equal(state.retired.length,1);
 assert.notEqual(state.retired[0],state.file.object_id);
 assert.equal(state.events.length,1);
});

test('staff cannot download admin-only evidence, and legacy references cannot substitute for the receipt',async()=>{
 const {state,input,upload,download}=fixture('admin');
 await upload({metadata:{...input.metadata,visibility:'admin'}});
 assert.deepEqual((await download()).bytes,input.bytes);
 state.role='staff';
 const auth={...input.auth,membership:{status:'active',role:'staff'}};
 await assert.rejects(download({auth,refresh:async()=>auth}),{status:404});
 state.role='admin';
 state.visible=false;
 await assert.rejects(download(),{status:404});
});

test('catalog deactivation prevents replay and download even if the grant document remains visible',async()=>{
 const {state,upload,download}=fixture();
 await upload();
 state.inactiveObject=true;
 await assert.rejects(download(),{status:404});
 await assert.rejects(upload(),{status:404});
 assert.equal(state.scans,1);
});

test('readback and provider version failures request retirement only for the allocated revision',async()=>{
 for(const flag of ['readbackFailure','versionMismatch']){
  const {state,upload}=fixture();
  state[flag]=true;
  await assert.rejects(upload(),{status:503});
  assert.match(state.locked,/^grantfile_/);
  assert.deepEqual(state.retired,[state.locked]);
  assert.equal(state.doc,undefined);
 }
});

test('a revoked session after storage retires the private object without masking denied access',async()=>{
 for(const flag of ['unbound','cleanupUnavailable','protected','referenced']){
  const {state,input,upload}=fixture();
  state[flag]=true;
  await assert.rejects(upload({refresh:async()=>{
   if(state.readback)state.role='viewer';
   return input.auth;
  }}),{status:403});
  assert.match(state.locked,/^grantfile_/);
  assert.deepEqual(state.retired,flag==='unbound'?[state.locked]:[]);
  assert.equal(state.doc,undefined);
 }
});

test('ambiguous publication sees committed document on the fresh reference check and preserves it',async()=>{
 const {state,upload,download,input}=fixture();
 state.ambiguous=true;
 await assert.rejects(upload(),/Commit outcome unknown/);
 assert.equal(state.locked,state.file.object_id);
 assert.equal(state.referencesChecked,true);
 assert.deepEqual(state.retired,[]);
 assert.deepEqual((await download()).bytes,input.bytes);
 assert.equal((await upload()).replayed,true);
});

test('a dead scanner is not offered, stores nothing, and still confirms an earlier upload',async()=>{
 const f=fixture();
 f.state.scannerDead=true;
 assert.deepEqual(await f.availability(),{uploadAvailable:false,unavailableReason:'File uploads are not available yet.'});
 await assert.rejects(f.upload(),{status:503,message:'File uploads are not available yet.'});
 assert.equal(f.state.scans,0);assert.equal(f.state.file,undefined);
 const g=fixture();
 assert.deepEqual(await g.availability(),{uploadAvailable:true,unavailableReason:null});
 const saved=await g.upload();g.state.scannerDies=true;
 assert.deepEqual(await g.upload(),{...saved,replayed:true});
});
test('a scanner that dies mid-upload publishes nothing and the offer follows a fresh probe',async()=>{
 const f=fixture();assert.equal((await f.availability()).uploadAvailable,true);
 f.state.scannerDies=true;
 await assert.rejects(f.upload(),{status:503});
 assert.equal(f.state.file,undefined);
 assert.equal((await f.availability()).uploadAvailable,true);
 await assert.rejects(f.upload(),{status:503});
 f.state.scannerDead=true;
 assert.equal((await f.availability()).uploadAvailable,false);
});
test('asking whether uploads are offered takes no locks and writes nothing',async()=>{
 const f=fixture();assert.equal((await f.availability()).uploadAvailable,true);
 assert.equal(f.state.transactions,0);
 assert.doesNotMatch(f.state.sql.join('\n'),/advisory|FOR (SHARE|UPDATE)|customization_role|set_config|INSERT|UPDATE /);
 for(const patch of [{active:false},{enabled:false}]){
  const g=fixture();Object.assign(g.state,patch);
  await assert.rejects(g.availability(),{status:403});
 }
});
test('upload availability is refused to viewers and for another grant',async()=>{
 await assert.rejects(fixture('viewer').availability(),{status:403});
 await assert.rejects(fixture().availability({grantId:randomUUID()}),{status:404});
});
