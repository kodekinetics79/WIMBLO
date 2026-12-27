import {runWithAuditSession} from '../../server/production/auditContext.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import * as s3 from '@aws-sdk/client-s3';
import {createPostgresPool} from '../../server/persistence/pool.js';
import {applyMigrations} from '../../server/persistence/migrations.js';
import {applicationRoleGrants,controlPlaneRoleGrants} from '../../server/persistence/roles.js';
import {createPrivateObjectStore,createS3ObjectBackend,createPostgresObjectCatalog} from '../../server/persistence/objectStore.js';
import {createPostgresRepository} from '../../server/persistence/postgresRepository.js';
import {createTenantBackup,restoreTenantBackup,readBackupManifest} from '../../server/persistence/backupRestore.js';
import {createControlRepository} from '../../server/production/controlRepository.js';
import {createSessionService} from '../../server/production/sessionService.js';
import {requireTenantSession,requireCsrf,requireRecentAuthentication} from '../../server/production/authRoutes.js';
import {createSensitiveAuditService} from '../../server/production/sensitiveAuditService.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createCrmRepository} from '../../server/production/crmRepository.js';
import {createCrmService} from '../../server/production/crmService.js';
import {createCrmDocumentRepository} from '../../server/production/crmDocumentRepository.js';
import {createCrmDocumentService} from '../../server/production/crmDocumentService.js';
import {installCrmDocumentRoutes} from '../../server/production/crmDocumentRoutes.js';
import {listUnpublishedDocumentObjects} from '../../server/production/crmDocumentReconciliation.js';

// Uses existing production pools, migrations, roles, sessions and object store. No evaluator adapter or customer service.
const KEY='b'.repeat(64),BYTES=Buffer.from('Private PostgreSQL and MinIO byte proof\n');
const base=new URL(process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation');
if(base.hostname!=='127.0.0.1'||base.port!=='57733'||base.search)throw new Error('Documents test requires disposable loopback PostgreSQL :57733 without query overrides.');
async function fixture(t){
 const stamp=`${process.pid}_${randomBytes(5).toString('hex')}`,databases=[`docs_${stamp}`,`docs_restore_${stamp}`],tenantRole=`docs_t_${stamp}`,controlRole=`docs_c_${stamp}`,password=randomBytes(20).toString('hex'),pools=[];
 const admin=createPostgresPool({connectionString:base.toString(),max:1,acquireAttempts:1,connectionTimeoutMs:3000});
 const bucket=`wimblo-docs-${stamp.replaceAll('_','-')}`,namespace='document-integration';
 const client=new s3.S3Client({endpoint:'http://127.0.0.1:57734',region:'us-east-1',credentials:{accessKeyId:'wimbloverify',secretAccessKey:'wimblo-verify-secret'},forcePathStyle:true,maxAttempts:1,ignoreConfiguredEndpointUrls:true});
 let server,bucketCreated=false;const createdDbs=[],createdRoles=[];
 t.after(async()=>{
  const failures=[],attempt=async action=>{try{await action();}catch(error){failures.push(error);}};
  if(server)await attempt(()=>new Promise((resolve,reject)=>{server.close(error=>error?reject(error):resolve());server.closeAllConnections();}));
  for(const pool of pools.reverse())await attempt(()=>pool.end());
  for(const db of createdDbs)await attempt(()=>admin.withAdminSession(session=>session.query(`DROP DATABASE ${db} WITH (FORCE)`)));
  for(const role of createdRoles)await attempt(()=>admin.withAdminSession(session=>session.query(`DROP ROLE ${role}`)));
  await attempt(()=>admin.end());
  if(bucketCreated)await attempt(async()=>{for(;;){const page=await client.send(new s3.ListObjectVersionsCommand({Bucket:bucket})),objects=[...(page.Versions||[]),...(page.DeleteMarkers||[])];if(!objects.length)break;const result=await client.send(new s3.DeleteObjectsCommand({Bucket:bucket,Delete:{Objects:objects.map(row=>({Key:row.Key,VersionId:row.VersionId}))}}));assert.deepEqual(result.Errors||[],[]);}await client.send(new s3.DeleteBucketCommand({Bucket:bucket}));});
  client.destroy();if(failures.length)throw new AggregateError(failures,'Document fixture cleanup failed');
 });
 await admin.withAdminSession(async session=>{for(const role of [tenantRole,controlRole]){await session.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);createdRoles.push(role);}for(const db of databases){await session.query(`CREATE DATABASE ${db}`);createdDbs.push(db);}});
 const poolFor=(db,role)=>{const url=new URL(base);url.pathname='/'+db;if(role){url.username=role;url.password=password;}const pool=createPostgresPool({connectionString:url.toString(),max:5,acquireAttempts:1,connectionTimeoutMs:3000});pools.push(pool);return pool;};
 const owner=poolFor(databases[0]),restoreOwner=poolFor(databases[1]),tenantPool=poolFor(databases[0],tenantRole),controlPool=poolFor(databases[0],controlRole);
 for(const pool of [owner,restoreOwner])await pool.withAdminSession(async session=>{await applyMigrations(session);for(const sql of [...applicationRoleGrants(tenantRole),...controlPlaneRoleGrants(controlRole)])await session.query(sql);});
 await client.send(new s3.CreateBucketCommand({Bucket:bucket}));bucketCreated=true;await client.send(new s3.PutBucketVersioningCommand({Bucket:bucket,VersioningConfiguration:{Status:'Enabled'}}));
 const controls=createControlRepository({pool:controlPool}),sessions=createSessionService({repository:controls}),modules=createModuleService({tenantPool});
 const worlds=[];
 for(let i=0;i<2;i++){
  const world={tenantId:randomUUID(),subjectId:randomUUID(),accounts:{}};worlds.push(world);
  for(const pool of [owner,restoreOwner])await pool.withAdminSession(session=>session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Disposable documents','north-america','us-east-1','us-east-1')",[world.tenantId]));
  for(const role of ['owner','staff','viewer']){
   const identity=await controls.createIdentity({identityId:randomUUID(),email:`${randomUUID()}@example.invalid`,displayName:role,passwordHash:'test-only-password'});
   const membership=await controls.createMembership({membershipId:randomUUID(),tenantId:world.tenantId,identityId:identity.identityId,role});
   const issued=await sessions.issue({identity,membership,mfaVerifiedAt:new Date(),recentAuthenticatedAt:new Date()});
   world.accounts[role]={...issued,identityId:identity.identityId,role};
   await restoreOwner.withAdminSession(async session=>{await session.query('INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,$3,$4)',[identity.identityId,identity.normalizedEmail,role,'test-only-password']);await session.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,$4,'active')",[membership.membershipId,world.tenantId,identity.identityId,role]);});
  }
  await owner.withTransaction(world.tenantId,async session=>{await session.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Disposable subject')",[world.tenantId,world.subjectId]);await session.query("INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,party_id) VALUES($1,$2,'party',$2)",[world.tenantId,world.subjectId]);});
  await modules.enable({tenantId:world.tenantId,code:'core',expectedVersion:0,reason:'Disposable document verification'});
 }
 const audit=createSensitiveAuditService({tenantPool}),repository=createCrmDocumentRepository({tenantPool,auditService:audit}),backend=createS3ObjectBackend({client,bucket});
 const hooks={get:null,put:null,scan:null,scanStatus:'clean',failPut:false,failGet:false,provider:true,scanner:true,alive:true};
 const objectStoreForTenant=async(tenantId,pool=tenantPool)=>createPrivateObjectStore({backend:{...backend,async put(...args){if(hooks.failPut)throw new Error('Injected PUT failure');const result=await backend.put(...args);await hooks.put?.();return result;},async get(...args){await hooks.getAttempt?.();if(hooks.failGet)return Buffer.from('corrupt');const result=await backend.get(...args);await hooks.get?.();return result;}},catalog:createPostgresObjectCatalog({pool,tenantId}),encryptionKey:KEY,namespace,bucket,commands:s3,residency:{databaseRegion:'us-east-1',storageRegion:'us-east-1'}});
 const scanner=async({sha256})=>{await hooks.scan?.();if(hooks.scanStatus==='error')throw new Error('Scanner offline');return {status:hooks.scanStatus,sha256,engine:'synthetic-byte-contract-only'};};
 scanner.probe=async()=>({status:hooks.alive?'ready':'unavailable'});
 let service;
 const restart=(pool=tenantPool)=>service=createCrmDocumentService({repository:createCrmDocumentRepository({tenantPool:pool,auditService:createSensitiveAuditService({tenantPool:pool})}),moduleService:createModuleService({tenantPool:pool}),objectStoreForTenant:hooks.provider?tenantId=>objectStoreForTenant(tenantId,pool):null,scanDocument:hooks.scanner?scanner:null});restart();
 const app=express();app.use(express.json({limit:'64kb'}));let origin;
 installCrmDocumentRoutes(app,{documentService:new Proxy({},{get:(_,method)=>(...args)=>service[method](...args)}),requireTenantSession:requireTenantSession(sessions),requireCsrf:(req,res,next)=>requireCsrf(sessions,origin)(req,res,next),requireRecentAuthentication:requireRecentAuthentication(sessions)});
 app.use((error,req,res,next)=>{if(res.headersSent)return;res.status(error.status||500).json({error:error.message,code:error.code});});
 server=app.listen(0,'127.0.0.1');await once(server,'listening');origin=`http://127.0.0.1:${server.address().port}`;
 const request=async(path='',{world=worlds[0],account=world.accounts.owner,method='GET',body,query,csrf=true}={})=>{
  const url=`${origin}/api/crm/subjects/${world.subjectId}/documents${path}${query?'?'+new URLSearchParams(query):''}`;
  const response=await fetch(url,{method,headers:{...(account?{Cookie:account.cookie.split(';')[0],'X-CSRF-Token':csrf?account.csrfToken:'wrong'}:{}),Origin:origin,...(body?{'Content-Type':Buffer.isBuffer(body)?'application/octet-stream':'application/json'}:{})},body:body?Buffer.isBuffer(body)?body:JSON.stringify(body):undefined});
  const bytes=Buffer.from(await response.arrayBuffer());return {status:response.status,headers:response.headers,bytes,json:response.headers.get('content-type')?.includes('json')?JSON.parse(bytes.toString()):null};
 };
 const upload=(options={})=>request(options.path||'',{method:'POST',body:options.bytes||BYTES,query:{fileName:'evidence.txt',contentType:'text/plain;charset=utf-8',...options.query},...options});
 const context=async(world=worlds[0],account=world.accounts.owner)=>{const auditSession=await sessions.authenticate(account.token);return {tenantId:world.tenantId,subjectId:world.subjectId,actorRole:account.role,actorIdentityId:account.identityId,auditSession};};
 return {worlds,owner,restoreOwner,tenantPool,controls,sessions,modules,audit,repository,backend,client,bucket,namespace,hooks,request,upload,context,restart,objectStoreForTenant,poolFor,databases,tenantRole,get service(){return service;}};
}

test('authenticated documents persist private bytes, quarantine, policies and history on PostgreSQL plus versioned MinIO',async t=>{
 const f=await fixture(t),a=f.worlds[0],b=f.worlds[1];let document;
 await t.test('real cookie authentication, CSRF, input bounds and empty metadata',async()=>{
  assert.equal((await f.request('',{account:null})).status,401);assert.deepEqual((await f.request()).json.documents,[]);
  assert.equal((await f.upload({csrf:false})).status,403);assert.equal((await f.upload({account:a.accounts.viewer})).status,403);
  assert.equal((await f.upload({query:{fileName:'../bad.txt',contentType:'text/plain;charset=utf-8'}})).status,400);
  assert.equal((await f.upload({query:{fileName:'bad.txt',contentType:'text/plain;charset=utf-8',tenantId:b.tenantId}})).status,400);
  assert.equal((await f.upload({bytes:Buffer.alloc(1048577,65)})).status,413);
 });
 await t.test('upload, ciphertext custody, safe raw download and new service/pool persistence',async()=>{
  const result=await f.upload();assert.equal(result.status,201,JSON.stringify(result.json));document=result.json.document;
  const download=await f.request(`/${document.documentId}/revisions/1/content`);assert.equal(download.status,200);assert.deepEqual(download.bytes,BYTES);assert.match(download.headers.get('content-disposition'),/^attachment;/);assert.equal(download.headers.get('cache-control'),'private, no-store');assert.equal(download.headers.get('x-content-type-options'),'nosniff');
  assert.doesNotMatch(JSON.stringify(result.json),/objectId|object_key|bucket|providerVersion|ciphertext/);
  const {rows:[object]}=await f.tenantPool.withTenantSession(a.tenantId,s=>s.query('SELECT * FROM object_metadata WHERE tenant_id=$1',[a.tenantId]));assert.ok(object.provider_version);assert.notDeepEqual(await f.backend.get(object.object_key,object.provider_version,s3),BYTES);
  f.restart(f.poolFor(f.databases[0],f.tenantRole));assert.deepEqual((await f.request(`/${document.documentId}/revisions/1/content`)).bytes,BYTES);f.restart();
  assert.equal((await f.request(`/${document.documentId}/revisions`,{world:b})).status,404);
  assert.equal((await f.request('',{world:{...b,subjectId:a.subjectId}})).status,404);
 });
 await t.test('two concurrent revision writers publish exactly once and preserve original bytes',async()=>{
  // Both writers pass the early version check before either publishes; a later writer would be refused before its bytes are stored.
  let arrived=0,release;const both=new Promise(resolve=>{release=resolve;});f.hooks.scan=()=>{if(++arrived===2)release();return both;};
  const responses=await Promise.all([1,2].map(n=>f.upload({path:`/${document.documentId}/revisions`,bytes:Buffer.from(`revision ${n}`),query:{fileName:'revised.txt',contentType:'text/plain;charset=utf-8',expectedVersion:'1'}})));f.hooks.scan=null;
  assert.deepEqual(responses.map(r=>r.status).sort(),[201,409]);document=responses.find(r=>r.status===201).json.document;assert.equal(document.currentRevision,2);
  assert.deepEqual((await f.request(`/${document.documentId}/revisions/1/content`)).bytes,BYTES);
  assert.equal((await f.request(`/${document.documentId}/revisions`)).json.revisions.length,2);
  assert.ok((await f.request('/quarantine')).json.uploads.some(row=>row.status==='unpublished'));
 });
 await t.test('reasoned policy changes protect current and historical access; Tokyo retention dates stay exact',async()=>{
  const oldTZ=process.env.TZ;process.env.TZ='Asia/Tokyo';try{
   const body={expectedVersion:document.version,accessScope:'administrators',legalHold:true,retainUntil:'2035-07-01',reason:'Preserve evidence for legal review'};
   assert.equal((await f.request(`/${document.documentId}/policy`,{method:'PATCH',body,account:a.accounts.staff})).status,403);
   const saved=await f.request(`/${document.documentId}/policy`,{method:'PATCH',body});assert.equal(saved.status,200,JSON.stringify(saved.json));document=saved.json.document;assert.equal(document.retainUntil,'2035-07-01');
   assert.equal((await f.request(`/${document.documentId}/revisions/1/content`,{account:a.accounts.viewer})).status,404);
   const revised=await f.upload({path:`/${document.documentId}/revisions`,query:{fileName:'restricted.txt',contentType:'text/plain;charset=utf-8',expectedVersion:String(document.version)}});assert.equal(revised.status,201,JSON.stringify(revised.json));document=revised.json.document;assert.equal(document.retainUntil,'2035-07-01');
   const catalog=await (await f.objectStoreForTenant(a.tenantId)).list({tenantId:a.tenantId});assert.ok(catalog.filter(row=>row.legalHold).every(row=>row.retainUntil==='2035-07-01'));
   assert.equal((await f.request(`/${document.documentId}/policy`,{method:'PATCH',body:{...body,expectedVersion:document.version,retainUntil:null}})).status,409);
   const broad=await f.request(`/${document.documentId}/policy`,{method:'PATCH',body:{...body,expectedVersion:document.version,accessScope:'tenant'}});assert.equal(broad.status,200);document=broad.json.document;
   assert.equal((await f.request(`/${document.documentId}/revisions/3/content`,{account:a.accounts.staff})).status,404);
   // Current admin-only revision must not hide otherwise authorized historical tenant revisions.
   assert.equal((await f.request(`/${document.documentId}/revisions/1/content`,{account:a.accounts.viewer})).status,200);
  }finally{if(oldTZ===undefined)delete process.env.TZ;else process.env.TZ=oldTZ;}
 });
 await t.test('policy change during revision scanning rejects stale publication and preserves all prior bytes',async()=>{
  f.hooks.scan=async()=>{f.hooks.scan=null;const saved=await f.request(`/${document.documentId}/policy`,{method:'PATCH',body:{expectedVersion:document.version,accessScope:'tenant',legalHold:true,retainUntil:'2035-07-01',reason:'Reaffirm retention during concurrent scan'}});assert.equal(saved.status,200);document=saved.json.document;};
  const expectedVersion=document.version;assert.equal((await f.upload({path:`/${document.documentId}/revisions`,query:{fileName:'racing.txt',contentType:'text/plain;charset=utf-8',expectedVersion:String(expectedVersion)}})).status,409);
  const {rows:[saved]}=await f.tenantPool.withTenantSession(a.tenantId,s=>s.query('SELECT current_revision FROM crm_documents WHERE tenant_id=$1 AND document_id=$2',[a.tenantId,document.documentId]));assert.equal(saved.current_revision,3);
 });
 await t.test('scanner rejects, scanner failures and provider absence never publish',async()=>{
  const count=(await f.request()).json.documents.length;
  f.hooks.scanStatus='quarantined';assert.equal((await f.upload()).status,422);
  const stored=async()=>(await f.tenantPool.withTenantSession(a.tenantId,s=>s.query('SELECT (SELECT count(*)::int FROM object_metadata WHERE tenant_id=$1) AS objects,(SELECT count(*)::int FROM crm_document_scans WHERE tenant_id=$1) AS scans',[a.tenantId]))).rows[0];
  const before=await stored();
  // The scanner answers the probe, then dies during the scan.
  f.hooks.scanStatus='error';assert.equal((await f.upload()).status,503);assert.equal((await f.request()).json.uploadAvailable,true);f.hooks.scanStatus='clean';
  f.hooks.alive=false;f.restart();assert.equal((await f.request()).json.uploadAvailable,false);assert.equal((await f.upload()).status,503);f.hooks.alive=true;f.restart();assert.equal((await f.request()).json.uploadAvailable,true);
  assert.deepEqual(await stored(),before,'A scanner outage stores and records nothing');
  f.hooks.scanner=false;f.restart();assert.equal((await f.upload()).status,503);assert.equal((await f.request()).json.uploadAvailable,false);f.hooks.scanner=true;
  f.hooks.provider=false;f.restart();assert.equal((await f.upload()).status,503);f.hooks.provider=true;f.restart();assert.equal((await f.request()).json.documents.length,count);
  const quarantine=await f.request('/quarantine');assert.ok(quarantine.json.uploads.some(row=>row.status==='quarantined'));assert.ok(!quarantine.json.uploads.some(row=>row.status==='unavailable'));assert.equal((await f.request('/quarantine',{account:a.accounts.staff})).status,403);assert.doesNotMatch(JSON.stringify(quarantine.json),/object_id|objectKey|bucket/);
 });
 await t.test('audit failure rolls document policy and all object holds back atomically',async()=>{
  await f.owner.withAdminSession(s=>s.query("CREATE FUNCTION docs_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='crm_document_policy_changed' THEN RAISE EXCEPTION 'Injected policy audit failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER docs_fail_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION docs_fail_audit()"));
  try{assert.equal((await f.request(`/${document.documentId}/policy`,{method:'PATCH',body:{expectedVersion:document.version,accessScope:'administrators',legalHold:false,retainUntil:'2036-07-01',reason:'Deliberate rollback test change'}})).status,503);}finally{await f.owner.withAdminSession(s=>s.query('DROP TRIGGER docs_fail_audit ON wimblo_platform.sensitive_audit; DROP FUNCTION docs_fail_audit()'));}
  const {rows:[saved]}=await f.tenantPool.withTenantSession(a.tenantId,s=>s.query('SELECT version,legal_hold,retain_until::text FROM crm_documents WHERE tenant_id=$1 AND document_id=$2',[a.tenantId,document.documentId]));assert.equal(saved.version,document.version);assert.equal(saved.legal_hold,true);assert.equal(saved.retain_until,'2035-07-01');
  const {rows:objects}=await f.tenantPool.withTenantSession(a.tenantId,s=>s.query('SELECT o.legal_hold,o.retain_until::text FROM object_metadata o JOIN crm_document_revisions r ON r.tenant_id=o.tenant_id AND r.object_id=o.object_id AND r.object_revision=o.revision WHERE r.tenant_id=$1 AND r.document_id=$2',[a.tenantId,document.documentId]));assert.ok(objects.length>=3);assert.ok(objects.every(row=>row.legal_hold&&row.retain_until==='2035-07-01'));
 });
 await t.test('current role, revoked session and changed module are rechecked during object I/O',async()=>{
  const ctx=await f.context();await f.owner.withAdminSession(s=>s.query("UPDATE wimblo_platform.memberships SET role='staff' WHERE tenant_id=$1 AND identity_id=$2",[a.tenantId,a.accounts.owner.identityId]));
  try{await assert.rejects(f.repository.updatePolicy({...ctx,documentId:document.documentId,expectedVersion:document.version,accessScope:'tenant',legalHold:false,retainUntil:'2035-07-01',reason:'Stale administrator role snapshot'}),{status:403});}finally{await f.owner.withAdminSession(s=>s.query("UPDATE wimblo_platform.memberships SET role='owner' WHERE tenant_id=$1 AND identity_id=$2",[a.tenantId,a.accounts.owner.identityId]));}
  f.hooks.get=async()=>{f.hooks.get=null;await f.sessions.logout(a.accounts.viewer.token);};assert.equal((await f.request(`/${document.documentId}/revisions/1/content`,{account:a.accounts.viewer})).status,401);
  f.hooks.put=async()=>{f.hooks.put=null;await f.owner.withAdminSession(s=>s.query("UPDATE wimblo_platform.tenant_modules SET state='suspended' WHERE tenant_id=$1 AND module_key='core'",[a.tenantId]));};assert.equal((await f.upload()).status,403);await f.owner.withAdminSession(s=>s.query("UPDATE wimblo_platform.tenant_modules SET state='enabled' WHERE tenant_id=$1 AND module_key='core'",[a.tenantId]));
 });
 await t.test('PUT/ciphertext/database failures retain unpublished provenance and bounded reconciliation inventory',async()=>{
  f.hooks.failPut=true;assert.equal((await f.upload()).status,503);f.hooks.failPut=false;f.hooks.failGet=true;assert.equal((await f.upload()).status,503);f.hooks.failGet=false;
  await f.owner.withAdminSession(s=>s.query("CREATE FUNCTION docs_fail_publish() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='crm_document_revision_published' THEN RAISE EXCEPTION 'Injected publication audit failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER docs_fail_publish BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION docs_fail_publish()"));
  try{assert.equal((await f.upload()).status,503);}finally{await f.owner.withAdminSession(s=>s.query('DROP TRIGGER docs_fail_publish ON wimblo_platform.sensitive_audit; DROP FUNCTION docs_fail_publish()'));}
  const inventory=await listUnpublishedDocumentObjects({tenantPool:f.tenantPool,tenantId:a.tenantId,namespace:f.namespace});assert.ok(inventory.objects.some(row=>row.state==='staged'));assert.ok(inventory.objects.some(row=>row.scan_status==='quarantined'));assert.ok(inventory.objects.some(row=>row.scan_status==='clean'));
  const {rows:linked}=await f.tenantPool.withTenantSession(a.tenantId,s=>s.query('SELECT object_id FROM crm_document_revisions WHERE tenant_id=$1',[a.tenantId]));assert.ok(inventory.objects.every(row=>!linked.some(link=>link.object_id===row.object_id)));
  const bounded=await listUnpublishedDocumentObjects({tenantPool:f.tenantPool,tenantId:a.tenantId,namespace:f.namespace,limit:1});assert.equal(bounded.objects.length,1);assert.equal(bounded.hasMore,true);
  for(const [tenantId,namespace] of [[b.tenantId,f.namespace],[a.tenantId,'another-namespace']])assert.deepEqual((await listUnpublishedDocumentObjects({tenantPool:f.tenantPool,tenantId,namespace})).objects,[]);
 });
 await t.test('legacy attachment endpoint cannot link managed private or quarantined object metadata',async()=>{
  const {rows:objects}=await f.tenantPool.withTenantSession(a.tenantId,s=>s.query('SELECT DISTINCT object_id,object_revision FROM crm_document_scans WHERE tenant_id=$1',[a.tenantId]));
  const crm=createCrmService({repository:createCrmRepository({tenantPool:f.tenantPool,auditService:f.audit}),moduleService:f.modules});
  assert.ok(objects.length>=3);const context=await f.context();
  for(const object of objects.slice(0,3))await assert.rejects(runWithAuditSession(context.auditSession,()=>crm.linkAttachment({...context,fileName:'leak.txt',objectId:object.object_id,objectRevision:object.object_revision})),error=>error.status===403&&/Private document objects cannot be linked/.test(error.message));
 });
 await t.test('legacy linking first prevents later private publication under the shared object lock',async()=>{
  const context=await f.context(),store=await f.objectStoreForTenant(a.tenantId),object=await store.put({tenantId:a.tenantId,objectId:randomUUID(),bytes:BYTES,contentType:'text/plain;charset=utf-8'});
  const crm=createCrmService({repository:createCrmRepository({tenantPool:f.tenantPool,auditService:f.audit}),moduleService:f.modules});
  await runWithAuditSession(context.auditSession,()=>crm.linkAttachment({...context,fileName:'legacy.txt',objectId:object.objectId,objectRevision:1}));
  const scan=await f.repository.recordScan({...context,object,fileName:'legacy.txt',status:'clean',engine:'synthetic-byte-contract-only'});
  const documentId=randomUUID();
  await assert.rejects(f.repository.publish({...context,object,scanId:scan.scanId,documentId,revision:1,subjectVersion:(await f.repository.subject(context)).version,accessScope:'administrators',fileName:'legacy.txt'}),error=>error.status===409&&/already linked through legacy metadata/.test(error.message));
  const {rows}=await f.tenantPool.withTenantSession(a.tenantId,session=>session.query('SELECT document_id FROM crm_documents WHERE tenant_id=$1 AND document_id=$2',[a.tenantId,documentId]));assert.deepEqual(rows,[]);
  const inventory=await listUnpublishedDocumentObjects({tenantPool:f.tenantPool,tenantId:a.tenantId,namespace:f.namespace});assert.equal(inventory.objects.find(row=>row.object_id===object.objectId)?.legacy_linked,true);
 });
 await t.test('runtime catalogue updates cannot redirect reads to another tenant exact provider object',async()=>{
  const foreignStore=await f.objectStoreForTenant(b.tenantId),secret=Buffer.from('Other tenant private ciphertext proof'),foreign=await foreignStore.put({tenantId:b.tenantId,objectId:randomUUID(),bytes:secret,contentType:'text/plain;charset=utf-8'});
  const {rows:[own]}=await f.tenantPool.withTenantSession(a.tenantId,session=>session.query('SELECT o.* FROM object_metadata o JOIN crm_document_revisions r ON r.tenant_id=o.tenant_id AND r.object_id=o.object_id AND r.object_revision=o.revision WHERE r.tenant_id=$1 AND r.document_id=$2 AND r.revision=1',[a.tenantId,document.documentId]));
  let reads=0;f.hooks.getAttempt=async()=>{reads++;};
  const replace=values=>f.tenantPool.withTenantSession(a.tenantId,session=>session.query('UPDATE object_metadata SET object_key=$4,provider_version=$5,sha256=$6,ciphertext_sha256=$7,size_bytes=$8 WHERE tenant_id=$1 AND object_id=$2 AND revision=$3',[a.tenantId,own.object_id,own.revision,...values]));
  try{
   await replace([foreign.objectKey,foreign.providerVersion,foreign.sha256,foreign.ciphertextSha256,foreign.size]);
   const response=await f.request(`/${document.documentId}/revisions/1/content`);assert.equal(response.status,503);assert.equal(response.bytes.includes(secret),false);assert.equal(reads,0,'Custody refusal happens before provider GET');
  }finally{await replace([own.object_key,own.provider_version,own.sha256,own.ciphertext_sha256,own.size_bytes]);f.hooks.getAttempt=null;}
  assert.deepEqual((await foreignStore.get({tenantId:b.tenantId,objectId:foreign.objectId,revision:1})).bytes,secret);
 });
 await t.test('forced RLS and immutable document, scan and audit history resist runtime mutation',async()=>{
  const other=await f.tenantPool.withTenantSession(b.tenantId,s=>s.query('SELECT * FROM crm_documents WHERE tenant_id=$1',[a.tenantId]));assert.equal(other.rows.length,0);
  for(const table of ['crm_document_scans','crm_document_revisions'])for(const sql of [`UPDATE ${table} SET tenant_id=tenant_id WHERE tenant_id=$1`,`DELETE FROM ${table} WHERE tenant_id=$1`,`TRUNCATE ${table}`])await assert.rejects(f.tenantPool.withTenantSession(a.tenantId,s=>s.query(sql,sql.includes('$1')?[a.tenantId]:[])));
  const {rows:[audit]}=await f.tenantPool.withTenantSession(a.tenantId,s=>s.query("SELECT count(*)::int n FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action='crm_document_policy_changed'",[a.tenantId]));assert.equal(audit.n,3);
 });
 await t.test('populated encrypted backup restores documents, scans, exact audit facts and downloadable MinIO bytes',async()=>{
  const source=await createPostgresRepository({pool:f.tenantPool,tenantId:a.tenantId,ensureTenant:false}),backup=await createTenantBackup({repository:source,encryptionKey:KEY});
  const {dump}=readBackupManifest({archive:backup.archive,encryptionKey:KEY});for(const table of ['crm_documents','crm_document_scans','crm_document_revisions'])assert.ok(dump.tenantData[table].length>0,table);
  const identities=Object.values(a.accounts).map(account=>account.identityId);
  const restored=await restoreTenantBackup({archive:backup.archive,encryptionKey:KEY,expectedTenantId:a.tenantId,createTargetRepository:()=>createPostgresRepository({pool:f.restoreOwner,tenantId:a.tenantId,ensureTenant:false,requireRowLevelSecurity:false,allowOwnerRestore:true}),validateControlPlanePrerequisites:async required=>{assert.ok(required.membershipIdentityIds.includes(a.accounts.owner.identityId),'Document-only uploader membership must be discovered before restoration');return {identityIds:identities,membershipIdentityIds:identities};}});assert.equal(restored.verification.verified,true);
  for(const table of ['crm_documents','crm_document_scans','crm_document_revisions','wimblo_platform.sensitive_audit']){
   const rows=pool=>pool.withAdminSession(async s=>(await s.query(`SELECT row_to_json(t)::text AS row FROM ${table} t WHERE tenant_id=$1 ORDER BY row_to_json(t)::text`,[a.tenantId])).rows);
   assert.deepEqual(await rows(f.restoreOwner),await rows(f.owner),table);
  }
  const restoredPool=f.poolFor(f.databases[1],f.tenantRole),restoredStore=await f.objectStoreForTenant(a.tenantId,restoredPool);
  const {rows:[ref]}=await restoredPool.withTenantSession(a.tenantId,s=>s.query('SELECT object_id,object_revision FROM crm_document_revisions WHERE tenant_id=$1 AND document_id=$2 AND revision=1',[a.tenantId,document.documentId]));assert.deepEqual((await restoredStore.get({tenantId:a.tenantId,objectId:ref.object_id,revision:ref.object_revision})).bytes,BYTES);
 });
});
