import {listUnpublishedDocumentObjects} from '../../server/production/crmDocumentReconciliation.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {configureDocumentStorage,EICAR,SCAN_ENGINE} from '../e2e/document-storage-harness.mjs';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
async function login(t,origin,{email,password,secret},grant){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
 assert.equal(verified.status(),200);
 let {csrfToken}=await verified.json();
 if(grant){
  const {membershipId}=await grant();
  const switched=await client.post('/api/auth/tenant',{data:{membershipId},headers:{'X-CSRF-Token':csrfToken}});
  assert.equal(switched.status(),200);
  ({csrfToken}=await switched.json());
 }
 return async(url,data,expected=200,method=data?'POST':'GET',extraHeaders={})=>{
  const response=await client.fetch(url,{method,data,headers:{'X-CSRF-Token':csrfToken,...extraHeaders}});
  const status=response.status(),headers=response.headers();
  const body=headers['content-disposition']?{bytes:await response.body(),headers}:await response.json();
  if(expected!==null)assert.equal(status,expected,method+' '+url+' '+JSON.stringify(body));
  if(status===413)assert.equal(body.code,'BODY_TOO_LARGE');
  else if(status>=400&&status<500)assert.deepEqual(body,{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'});
  return expected===null?{status,body}:body;
 };
}

const base='/api/grants';
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const contentType='text/plain;charset=utf-8';
const bytes=Buffer.from('Private project notes\nSynthetic grant evidence – version one\n');
const input=(over={})=>({requestId:randomUUID(),title:'Staff proposal',category:'proposal',docStatus:'final',
 evidenceDate:'2026-08-01',visibility:'staff',fileName:'proposal.txt',contentType,...over});

test('Private grant evidence uses authenticated HTTPS, PostgreSQL and encrypted versions in local MinIO',async t=>{
 // Hooks run inside the real I/O interval so changes to authorization must be checked again before publication.
 let storage,afterScan,afterPut,afterRead,scans=0,alive=true;
 async function configureDocuments(options){
  storage=await configureDocumentStorage(options);
  const scanDocument=async args=>{
   scans++;
   const verdict=await storage.scanDocument(args);
   if(afterScan)await afterScan();
   return verdict;
  };
  scanDocument.probe=async()=>alive?storage.scanDocument.probe():{status:'unavailable'};
  return {
   scanDocument,
   async objectStoreForTenant(id){
    const store=await storage.objectStoreForTenant(id);
    return {...store,async put(args){
     const saved=await store.put(args);
     if(afterPut)await afterPut(saved);
     return saved;
    },async get(ref){
     const file=await store.get(ref);
     if(afterRead)await afterRead(file.metadata);
     return file;
    }};
   }
  };
 }
 const {origin,accounts,tenantPool,grantMembership,database,revokeSessions}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeStaff:true,includeGrants:true,configureDocuments});
 assert.equal(storage.readiness.versioned,true);
 assert.equal(storage.readiness.private,true);
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,other]=await Promise.all([a.owner,a.staff,a.viewer,b.owner].map(user=>login(t,origin,user)));
 const admin=await login(t,origin,b.viewer,()=>grantMembership({tenantId,identityId:b.viewer.identityId,role:'admin'}));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const name='Synthetic Foundation';
 const {party:{partyId:funderPartyId}}=await owner('/api/crm/organizations',{legalName:name,displayName:name,status:'active'},201);
 const create=async name=>(await owner(base,{name,funderPartyId,currency:'USD',requestedCents:250000,applicationDeadline:'2027-01-31'},201)).grant;
 const grant=await create('Community arts'),second=await create('Music lessons');
 const {grantId}=grant;
 const path=base+'/'+grantId;
 const upload=(actor,metadata,data=bytes,expected=201,id=grantId,headers={})=>actor(base+'/'+id+'/evidence?'+new URLSearchParams(metadata),
  data,expected,'POST',{'Content-Type':'application/octet-stream',...headers});
 const download=(actor,documentId,expected=200,id=grantId)=>actor(base+'/'+id+'/evidence/'+documentId,undefined,expected);
 const inspect=async()=>({
  files:await rows('SELECT * FROM grant_evidence_files WHERE tenant_id=$1 ORDER BY document_id'),
  documents:await rows('SELECT * FROM grant_documents WHERE tenant_id=$1 ORDER BY document_id'),
  events:await rows("SELECT * FROM grant_events WHERE tenant_id=$1 AND action='document.uploaded' ORDER BY target_id"),
  audits:await rows("SELECT * FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action='grant.document.uploaded' ORDER BY target_id")
 });
 const noUnboundObjects=async(id=tenantId)=>{
  const {rows}=await tenantPool.withTenantSession(id,db=>db.query(`SELECT o.object_id,o.revision
   FROM object_metadata o WHERE o.tenant_id=$1 AND left(o.object_id,10)='grantfile_' AND o.state='active'
   AND NOT EXISTS(SELECT 1 FROM grant_evidence_files f WHERE f.tenant_id=o.tenant_id
    AND f.object_id=o.object_id AND f.object_revision=o.revision AND f.sha256=o.sha256)`,[id]));
  assert.deepEqual(rows,[],'An active grant upload must be bound to a committed evidence record');
 };
 const empty={files:[],documents:[],events:[],audits:[]};
 const metadata=input(),restricted=input({visibility:'admin',category:'agreement',title:'Confidential agreement',fileName:'agreement.txt'});
 const privateBytes=Buffer.from('Restricted agreement for local verification only.\n');
 const verifyDownload=async(actor,receipt,metadata,expectedBytes)=>{
  const file=await download(actor,receipt.documentId);
  assert.deepEqual(file.bytes,expectedBytes);
  assert.equal(digest(file.bytes),receipt.sha256);
  assert.match(file.headers['content-disposition'],/^attachment;/i);
  assert.ok(file.headers['content-disposition'].includes(metadata.fileName));
  assert.equal(file.headers['x-content-type-options'],'nosniff');
  assert.match(file.headers['cache-control'],/\bprivate\b/i);
  assert.match(file.headers['cache-control'],/\bno-store\b/i);
 };

 await t.test('malformed input, size, role, CSRF and tenant denials occur before scanning',async()=>{
  await upload(viewer,metadata,bytes,403);
  await upload(staff,restricted,privateBytes,403);
  await upload(other,metadata,bytes,404);
  await upload(staff,metadata,bytes,403,grantId,{'X-CSRF-Token':'invalid'});
  await upload(owner,input({evidenceDate:'2026-02-30'}),bytes,400);
  await upload(owner,input({sha256:digest(bytes)}),bytes,400);
  await upload(owner,input(),Buffer.alloc(1024*1024+1,65),413);
  assert.equal(scans,0);
  assert.deepEqual(await inspect(),empty);
 });

 await t.test('local scanner rejection and unavailability cannot publish metadata or a downloadable file',async()=>{
  await upload(staff,input(),Buffer.from(EICAR),422);
  assert.equal(scans,1);
  afterScan=()=>{throw new Error('Synthetic verification outage');};
  try{await upload(staff,input(),bytes,503);}finally{afterScan=null;}
  assert.equal(scans,2);
  // One failed scan does not take uploads away from anyone else while the probe answers.
  assert.equal((await staff(path+'/evidence')).uploadAvailable,true);
  alive=false;afterScan=()=>{throw new Error('Synthetic verification outage');};
  try{await upload(staff,input(),bytes,503);}finally{afterScan=null;}
  assert.equal(scans,3);
  assert.equal((await staff(path+'/evidence')).uploadAvailable,false);
  await upload(staff,input(),bytes,503);
  assert.equal(scans,3);
  await viewer(path+'/evidence',undefined,403);
  await other(path+'/evidence',undefined,404);
  alive=true;
  await new Promise(resolve=>setTimeout(resolve,10500));
  assert.equal((await staff(path+'/evidence')).uploadAvailable,true);
  assert.deepEqual(await rows('SELECT object_id FROM object_metadata WHERE tenant_id=$1'),[]);
  assert.deepEqual(await inspect(),empty);
  assert.deepEqual((await owner(path)).documents,[]);
 });

 await t.test('a failed storage readback leaves no active orphan and the same key remains retryable',async()=>{
  let stored,read;
  afterPut=object=>{stored=object;};
  afterRead=object=>{read=object;throw new Error('Synthetic readback failure');};
  try{await upload(staff,metadata,bytes,503);}finally{afterPut=null;afterRead=null;}
  assert.equal(stored.state,'active');
  assert.equal(read.objectId,stored.objectId);
  assert.equal(read.providerVersion,stored.providerVersion);
  assert.deepEqual(await inspect(),empty);
  await noUnboundObjects();
 });

 await t.test('failure of the mirrored audit rolls back the document, replay key and domain event',async()=>{
  const url=localDatabaseUrl();url.pathname='/'+database;
  const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
  try{
   await db.withAdminSession(async session=>{
    await session.query("CREATE FUNCTION reject_grant_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='grant.document.uploaded' THEN RAISE EXCEPTION 'Synthetic audit failure'; END IF; RETURN NEW; END $$");
    await session.query('CREATE TRIGGER reject_grant_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION reject_grant_audit()');
   });
   const result=await upload(staff,metadata,bytes,null);
   assert.ok([500,503].includes(result.status),JSON.stringify(result));
   assert.deepEqual(await inspect(),empty);
   await noUnboundObjects();
  }finally{
   try{await db.withAdminSession(async session=>{
    await session.query('DROP TRIGGER IF EXISTS reject_grant_audit ON wimblo_platform.sensitive_audit');
    await session.query('DROP FUNCTION IF EXISTS reject_grant_audit()');
   });}finally{await db.end();}
  }
 });

 const attempts=await Promise.all([upload(staff,metadata,bytes,null),upload(staff,metadata,bytes,null)]);
 assert.deepEqual(attempts.map(a=>a.status).sort(),[200,201],JSON.stringify(attempts));
 const receipt=attempts.find(a=>a.status===201).body;
 const expected={grantId,documentId:receipt.documentId,requestId:metadata.requestId,sha256:digest(bytes),replayed:false};
 assert.deepEqual(receipt,expected);
 assert.deepEqual(attempts.find(a=>a.status===200).body,{...expected,replayed:true});
 await t.test('exact retries publish once, and the actor, grant, metadata and file bytes bind the request',async()=>{
  await noUnboundObjects();
  const before=await inspect();
  assert.deepEqual(Object.values(before).map(items=>items.length),[1,1,1,1]);
  assert.deepEqual(await upload(staff,metadata,bytes,200),{...expected,replayed:true});
  await upload(staff,{...metadata,title:'Changed'},bytes,409);
  await upload(staff,metadata,Buffer.from('Updated contents'),409);
  await upload(staff,metadata,bytes,409,second.grantId);
  await upload(owner,metadata,bytes,409);
  assert.deepEqual(await inspect(),before);
  await noUnboundObjects();
  await verifyDownload(staff,receipt,metadata,bytes);
  await verifyDownload(admin,receipt,metadata,bytes);
  await download(viewer,receipt.documentId,403);
  await download(other,receipt.documentId,404);
  await download(owner,receipt.documentId,404,second.grantId);
  const foreign=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT document_id FROM grant_evidence_files'));
  assert.deepEqual(foreign.rows,[]);
 });

 const agreement=await upload(admin,restricted,privateBytes);
 await t.test('operator inventory distinguishes published grants from unbound attempts',async()=>{
  const {objects}=await listUnpublishedDocumentObjects({tenantPool,tenantId,namespace:'browser-documents'});
  assert.ok(objects.some(o=>o.state==='deletion_requested'));
  assert.ok(objects.every(o=>o.state!=='active'));
 });
 await t.test('admin-only evidence stays out of staff and viewer histories and is downloadable only by owner and admin',async()=>{
  await verifyDownload(owner,agreement,restricted,privateBytes);
  await verifyDownload(admin,agreement,restricted,privateBytes);
  await download(staff,agreement.documentId,404);
  await download(viewer,agreement.documentId,403);
  for(const actor of [staff,viewer]){
   const detail=await actor(path);
   assert.deepEqual(detail.documents.map(d=>d.documentId),[receipt.documentId]);
   for(const secret of [agreement.documentId,restricted.title,restricted.fileName,agreement.sha256])assert.equal(JSON.stringify(detail).includes(secret),false);
  }
  const detail=await owner(path);
  assert.equal(detail.grant.version,grant.version);
  assert.equal(detail.documents.length,2);
  assert.ok(detail.documents.every(d=>d.uploaded===true));
 });

 const store=await storage.objectStoreForTenant(tenantId);
 const state=await inspect();
 const published=state.files.find(file=>file.document_id===receipt.documentId);
 await t.test('both publication records pin an encrypted version, actor, digest, clean scanner and an immutable audit',async()=>{
  assert.deepEqual(Object.values(state).map(items=>items.length),[2,2,2,2]);
  for(const [saved,meta,content,identityId] of [[receipt,metadata,bytes,a.staff.identityId],[agreement,restricted,privateBytes,b.viewer.identityId]]){
   const file=state.files.find(f=>f.document_id===saved.documentId);
   const doc=state.documents.find(d=>d.document_id===saved.documentId);
   const event=state.events.find(e=>e.target_id===saved.documentId);
   const audit=state.audits.find(e=>e.target_id===saved.documentId);
   assert.deepEqual([file.grant_id,file.request_id,file.actor_identity_id,file.sha256,file.scan_engine],
    [grantId,meta.requestId,identityId,digest(content),SCAN_ENGINE]);
   assert.match(file.request_sha256,/^[0-9a-f]{64}$/);
   assert.match(file.object_id,/^grantfile_[a-f0-9-]{36}$/);
   assert.equal(file.object_revision,1);
   assert.deepEqual([doc.grant_id,doc.object_id,doc.object_revision,doc.sha256,doc.content_type,Number(doc.size_bytes),doc.integrity_basis,doc.added_by_identity_id],
    [grantId,file.object_id,1,digest(content),contentType,content.length,'object_catalog',identityId]);
   const [object]=await rows('SELECT * FROM object_metadata WHERE tenant_id=$1 AND object_id=$2 AND revision=1',file.object_id);
   assert.equal(object.state,'active');
   assert.equal(object.encryption_algorithm,'AES-256-GCM');
   assert.equal(object.custody,'application-managed-key');
   await storage.verifyCiphertext(object,content);
   assert.deepEqual([event.grant_id,event.target_type,event.actor_identity_id],[grantId,'document',identityId]);
   assert.deepEqual([audit.target_type,audit.actor_identity_id,audit.transaction_key],['document',identityId,meta.requestId]);
   assert.deepEqual(event.details,{visibility:meta.visibility,category:meta.category,docStatus:meta.docStatus});
   assert.deepEqual(audit.details.sourceDetails,event.details);
   assert.equal(audit.details.eventId,event.event_id);
  }
  for(const statement of ["UPDATE grant_evidence_files SET scan_engine='changed'",'DELETE FROM grant_evidence_files']){
   await assert.rejects(()=>rows(statement+' WHERE tenant_id=$1 AND document_id=$2',receipt.documentId),e=>['42501','23514'].includes(e.detail?.pgCode));
  }
 });

 await t.test('legacy object references cannot unlock bytes or re-register a published object under another grant',async()=>{
  const objectId='legacy_'+randomUUID();
  await store.put({tenantId,objectId,revision:1,contentType,bytes});
  const legacy={title:'Legacy object record',source:'object',objectId,objectRevision:1,category:'other',docStatus:'draft',visibility:'staff',evidenceDate:'2026-08-01'};
  const {document}=await owner(path+'/documents',legacy,201);
  const item=(await owner(path)).documents.find(d=>d.documentId===document.documentId);
  assert.notEqual(item.uploaded,true);
  await download(owner,document.documentId,404);
  await owner(base+'/'+second.grantId+'/documents',{...legacy,objectId:published.object_id},400);
  await assert.rejects(()=>rows("UPDATE object_metadata SET provider_version='different-version' WHERE tenant_id=$1 AND object_id=$2",
   published.object_id),error=>error.detail?.pgCode==='23514');
  await assert.rejects(()=>tenantPool.withTransaction(tenantId,async db=>{
   await db.query(`INSERT INTO grant_documents
     (tenant_id,document_id,grant_id,title,category,doc_status,evidence_date,visibility,source,object_id,object_revision,
      file_name,content_type,size_bytes,sha256,integrity_basis,added_by_identity_id)
     SELECT tenant_id,$3,$4,title,category,doc_status,evidence_date,visibility,source,object_id,object_revision,
      file_name,content_type,size_bytes,sha256,integrity_basis,added_by_identity_id FROM grant_documents
     WHERE tenant_id=$1 AND document_id=$2`,[tenantId,receipt.documentId,randomUUID(),second.grantId]);
   await db.query('SET CONSTRAINTS ALL IMMEDIATE');
  }),error=>error.detail?.pgCode==='23514'&&/matching upload/.test(error.message));
  assert.deepEqual((await inspect()).files,state.files);
 });

 await t.test('a private uploaded agreement pins the milestone digest, restricts access and blocks archiving until reopened',async()=>{
  const {milestone}=await staff(path+'/milestones',{expectedGrantVersion:grant.version,name:'Check signed terms',kind:'agreement',
   dueDate:'2026-12-01',ownerIdentityId:a.staff.identityId},201);
  const url=base+'/milestones/'+milestone.milestoneId,list=base+'/milestones?grantId='+grantId;
  const proof={expectedVersion:milestone.version,expectedGrantVersion:grant.version,completedOn:restricted.evidenceDate,
   documentId:agreement.documentId,reference:'Private signoff record',confirmed:true};
  assert.equal((await staff(url)).milestone.status,'open');
  await staff(url+'/complete',proof,404);
  await owner(url+'/complete',{...proof,documentId:receipt.documentId},400);
  const {milestone:done}=await admin(url+'/complete',proof);
  assert.equal(done.status,'completed');
  assert.equal(done.adminOnly,true);
  assert.equal(done.completion.documentId,agreement.documentId);
  assert.equal(done.completion.sha256,digest(privateBytes));
  assert.equal(done.completion.completedByIdentityId,b.viewer.identityId);
  const [saved]=await rows(`SELECT m.completion_sha256,m.completion_document_id,f.sha256 FROM grant_milestones m
   JOIN grant_evidence_files f ON f.tenant_id=m.tenant_id AND f.grant_id=m.grant_id AND f.document_id=m.completion_document_id
   WHERE m.tenant_id=$1 AND m.milestone_id=$2 AND m.status='completed' AND m.admin_only`,milestone.milestoneId);
  assert.deepEqual(saved,{completion_sha256:digest(privateBytes),completion_document_id:agreement.documentId,sha256:agreement.sha256});
  assert.equal((await owner(url)).milestone.completion.sha256,agreement.sha256);
  assert.deepEqual((await admin(list)).milestones.map(m=>m.milestoneId),[milestone.milestoneId]);
  const hidden=async actor=>{
   await actor(url,undefined,404);
   assert.deepEqual((await actor(list)).milestones,[]);
   const detail=await actor(path);
   assert.deepEqual(detail.milestones,[]);
   for(const secret of [milestone.milestoneId,milestone.name,proof.reference,agreement.documentId,agreement.sha256]){
    assert.equal(JSON.stringify(detail).includes(secret),false);
   }
  };
  await hidden(staff);
  await hidden(viewer);
  await owner(base+'/documents/'+agreement.documentId+'/archive',{expectedVersion:1,reason:'Still linked'},409);
  await verifyDownload(owner,agreement,restricted,privateBytes);
  const reopen={expectedVersion:done.version,reason:'Request corrected signature'};
  await staff(url+'/reopen',reopen,404);
  const {milestone:again}=await owner(url+'/reopen',reopen);
  assert.equal(again.status,'open');
  assert.equal(again.completion,null);
  assert.equal(again.adminOnly,true);
  await hidden(staff);
  await hidden(viewer);
 });

 await t.test('revocation immediately after a versioned put cannot publish or leave an active unbound object',async()=>{
  const {party}=await other('/api/crm/organizations',{legalName:name,displayName:name,status:'active'},201);
  const {grant:remote}=await other(base,{name:'Community arts',funderPartyId:party.partyId,currency:'USD',requestedCents:50000,applicationDeadline:'2027-01-31'},201);
  let stored,revoked;
  afterPut=async object=>{
   stored=object;
   revoked=await revokeSessions({tenantId:b.tenantId,identityId:b.owner.identityId});
  };
  try{
   const result=await upload(other,input(),bytes,null,remote.grantId);
   assert.ok([401,403].includes(result.status),JSON.stringify(result));
  }finally{afterPut=null;}
  assert.equal(stored.tenantId,b.tenantId);
  assert.equal(stored.state,'active');
  assert.ok(stored.providerVersion&&stored.providerVersion!=='null');
  assert.equal(revoked.revoked,1);
  await noUnboundObjects(b.tenantId);
  const {rows:published}=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT document_id FROM grant_documents WHERE tenant_id=$1',[b.tenantId]));
  assert.deepEqual(published,[]);
 });

 await t.test('revoking access while scanning or fetching bytes cancels the response and prevents publication',async()=>{
  const before=await inspect();
  let revoked=false;
  afterScan=async()=>{await revokeSessions({tenantId,identityId:a.staff.identityId});revoked=true;};
  try{
   const result=await upload(staff,input(),bytes,null);
   assert.equal(revoked,true);
   assert.ok([401,403].includes(result.status),JSON.stringify(result));
  }finally{afterScan=null;}
  await noUnboundObjects();
  revoked=false;
  afterRead=async()=>{await revokeSessions({tenantId,identityId:b.viewer.identityId});revoked=true;};
  try{
   const result=await download(admin,agreement.documentId,null);
   assert.equal(revoked,true);
   assert.ok([401,403].includes(result.status),JSON.stringify(result));
  }finally{afterRead=null;}
  assert.deepEqual(await inspect(),before);
 });

 await t.test('an archive during retrieval or an inactive catalog revision prevents delivery',async()=>{
  let archived=false;
  afterRead=async()=>{
   await owner(base+'/documents/'+agreement.documentId+'/archive',{expectedVersion:1,reason:'Synthetic archive'});
   archived=true;
  };
  try{await download(owner,agreement.documentId,404);}finally{afterRead=null;}
  assert.equal(archived,true);
  await download(owner,agreement.documentId,404);
  await store.requestDeletion({tenantId,objectId:published.object_id,revision:1},{reason:'Synthetic retention test'});
  await download(owner,receipt.documentId,404);
  const final=await inspect();
  assert.deepEqual(final.files,state.files);
  assert.deepEqual(final.events,state.events);
  assert.deepEqual(final.audits,state.audits);
  assert.equal((await owner(path)).grant.version,grant.version);
 });

 await t.test('suspending Grants blocks subsequent uploads and downloads',async()=>{
  const modules=createModuleService({tenantPool});
  const enabled=(await modules.list(tenantId)).find(m=>m.code==='grants');
  await modules.suspend({tenantId,code:'grants',reason:'Synthetic suspension',expectedVersion:enabled.version});
  await upload(owner,input(),bytes,403);
  await download(owner,receipt.documentId,403);
  assert.deepEqual((await inspect()).files,state.files);
 });
});
