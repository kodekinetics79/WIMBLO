import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createHash,randomUUID} from 'node:crypto';
import {applyMigrations,applicationRoleGrants,controlPlaneRoleGrants,createPostgresPool} from '../../server/persistence/index.js';
import {createControlRepository} from '../../server/production/controlRepository.js';
import {createSessionService} from '../../server/production/sessionService.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionApp} from '../../server/production/app.js';
import {SIGN_IN_AGAIN_MESSAGE} from '../../shared/signInAgain.js';

// Actual PostgreSQL, production HTTP, real tenant/control roles and session checks.
// No external data: each case owns a random disposable loopback database and roles.
// The answer to an old sign-in: it is not the answer to a missing role.
const signInAgain={error:SIGN_IN_AGAIN_MESSAGE,code:'SIGN_IN_AGAIN'};
const BASE_URL=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const ORIGIN='https://crm.example.test',NOW=Date.parse('2026-11-11T12:00:00.000Z'),CLOCK=()=>new Date(NOW);
const digest=csv=>createHash('sha256').update(csv,'utf8').digest('hex');
const ident=value=>{assert.match(value,/^[a-z_][a-z0-9_]{0,62}$/);return `"${value}"`;};
const dbUrl=(database,user,password)=>{const url=new URL(BASE_URL);url.pathname=`/${database}`;if(user)url.username=user;if(password)url.password=password;return url.toString();};
const SOURCE='admission-fixture';
const PEOPLE='external_key,display_name,first_name,last_name\nshared,Casey Example,Casey,Example\n';
const ORGANIZATIONS='external_key,display_name,legal_name\nshared,Example Foundation,Example Foundation Inc\n';
const CONTACTS='external_key,party_type,party_external_key,type,value\nemail-1,people,shared,email,CASEY@example.invalid\n';
const RELATIONSHIPS='external_key,from_party_type,from_party_external_key,to_party_type,to_party_external_key,type,effective_from\nrel-1,people,shared,organizations,shared,employee,2026-11-01\n';

async function fixture(t,clock=CLOCK){
 const parsed=new URL(BASE_URL);assert.equal(parsed.port,'57733');assert.equal(parsed.hostname,'127.0.0.1','refuse non-loopback integration database');assert.ok(['postgres:','postgresql:'].includes(parsed.protocol));assert.equal(parsed.search,'','connection option overrides are forbidden');
 const stamp=`${process.pid}_${Date.now().toString(36)}_${randomUUID().slice(0,8)}`.toLowerCase(),db=`wimblo_i_${stamp}`,tenantRole=`wimblo_i_t_${stamp}`,controlRole=`wimblo_i_c_${stamp}`,password='local-import-only';
 const admin=createPostgresPool({connectionString:BASE_URL,acquireAttempts:1,connectionTimeoutMs:3000}),pools=[admin];let server;
 t.after(async()=>{
  if(server)await new Promise(resolve=>server.close(resolve));
  for(const pool of pools.slice(1).reverse())await pool.end().catch(()=>{});
  try{await admin.withAdminSession(async session=>{
   await session.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()',[db]);
   await session.query(`DROP DATABASE IF EXISTS ${ident(db)}`);
   await session.query(`DROP ROLE IF EXISTS ${ident(tenantRole)}`);
   await session.query(`DROP ROLE IF EXISTS ${ident(controlRole)}`);
  });}finally{await admin.end();}
 });
 await admin.withAdminSession(async session=>{
  await session.query(`CREATE ROLE ${ident(tenantRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);
  await session.query(`CREATE ROLE ${ident(controlRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);
  await session.query(`CREATE DATABASE ${ident(db)}`);
 });
 const owner=createPostgresPool({connectionString:dbUrl(db),max:2}),tenantPool=createPostgresPool({connectionString:dbUrl(db,tenantRole,password),max:4}),controlPool=createPostgresPool({connectionString:dbUrl(db,controlRole,password),max:4});pools.push(owner,tenantPool,controlPool);
 await owner.withAdminSession(async session=>{await applyMigrations(session);for(const sql of applicationRoleGrants(tenantRole))await session.query(sql);for(const sql of controlPlaneRoleGrants(controlRole))await session.query(sql);});
 const control=createControlRepository({pool:controlPool,clock:CLOCK}),sessions=createSessionService({repository:control,clock:()=>NOW}),modules=createModuleService({tenantPool,clock:CLOCK});
 async function tenant(){
  const tenantId=randomUUID();
  await owner.withAdminSession(session=>session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Import test tenant','north-america','us-east-1','us-east-1')",[tenantId]));
  return tenantId;
 }
 async function actor(tenantId,role,{recent=true,mfa=true}={}){
  const identityId=randomUUID(),identity=await control.createIdentity({identityId,email:`synthetic-${identityId}@example.invalid`,displayName:'Synthetic actor',passwordHash:'synthetic-adaptive-hash'});
  const membership=await control.createMembership({membershipId:randomUUID(),tenantId,identityId,role});
  const session=await sessions.issue({identity,membership,mfaVerifiedAt:mfa?new Date(NOW):null,recentAuthenticatedAt:new Date(recent?NOW:NOW-16*60_000)});
  return {tenantId,identityId,role,headers:{Cookie:`wimblo_session=${session.token}`,'X-CSRF-Token':session.csrfToken}};
 }
 const tenantA=await tenant(),tenantB=await tenant(),a=await actor(tenantA,'owner'),b=await actor(tenantB,'owner');
 for(const x of [a,b])await modules.enable({tenantId:x.tenantId,code:'core',expectedVersion:0,reason:'Synthetic import integration',actorIdentityId:x.identityId});
 const logs=[],config={processRole:'web',appOrigin:ORIGIN,cookieName:'wimblo_session',mfaEncryptionKey:'ab'.repeat(32),sessionSecret:'session-secret-at-least-thirty-two-bytes-long',network:{trustedProxyCidrs:['127.0.0.1/32']},limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30_000},http:{host:'127.0.0.1',port:3000}};
 const app=createProductionApp({config,tenantPool,controlPool,clock,log:entry=>logs.push(entry)});
 server=app.listen(0,'127.0.0.1');await once(server,'listening');const base=`http://127.0.0.1:${server.address().port}`;
 async function request(actor,path,{method='POST',body,headers={}}={}){
  const response=await fetch(base+path,{method,headers:{'X-Forwarded-Proto':'https',Origin:ORIGIN,...actor?.headers,...headers},body});
  return {status:response.status,body:await response.json()};
 }
 const importHeaders=(kind,key,source=SOURCE)=>({'Content-Type':'text/csv','X-Entity-Type':kind,'X-Source-System':source,'Idempotency-Key':key});
 const preview=(actor,kind,key,csv,options={})=>request(actor,'/api/crm/imports/preview',{body:csv,headers:{...importHeaders(kind,key,options.source),...options.headers}});
 const commit=(actor,kind,key,csv,batch,options={})=>request(actor,`/api/crm/imports/${batch.batchId}/commit`,{body:csv,headers:{...importHeaders(kind,key,options.source),'If-Match':String(batch.version),'X-Source-SHA256':batch.sourceSha256,...options.headers}});
 async function count(tenantId,table){assert.ok(['parties','people','organizations','contact_points','relationships','crm_import_source_mappings','party_events','crm_import_reversals'].includes(table));return owner.withAdminSession(async session=>(await session.query(`SELECT count(*)::integer AS n FROM ${table} WHERE tenant_id=$1`,[tenantId])).rows[0].n);}
 return {a,b,actor,owner,tenantPool,modules,request,preview,commit,count,logs};
}
const bodyForAssert=result=>JSON.stringify(result.body);
async function successfulPreview(f,actor,kind,key,csv,expected={insertedCount:1,updatedCount:0,unchangedCount:0},options){
 const r=await f.preview(actor,kind,key,csv,options);assert.equal(r.status,201,bodyForAssert(r));
 const batch=r.body.batch;assert.equal(batch.entityType,kind);assert.equal(batch.sourceSha256,digest(csv));assert.equal(batch.status,'previewed');assert.equal(batch.version,1);
 assert.equal(batch.rowCount,expected.insertedCount+expected.updatedCount+expected.unchangedCount);assert.equal(batch.validCount,batch.rowCount);assert.equal(batch.invalidCount,0);
 for(const [field,value] of Object.entries(expected))assert.equal(batch[field],value,field);
 return batch;
}
async function successfulCommit(f,actor,kind,key,csv,batch,options){
 const r=await f.commit(actor,kind,key,csv,batch,options);assert.equal(r.status,200,bodyForAssert(r));
 assert.equal(r.body.batch.status,'committed');assert.equal(r.body.batch.batchId,batch.batchId);assert.equal(r.body.batch.version,2);
 for(const field of ['rowCount','validCount','invalidCount','insertedCount','updatedCount','unchangedCount','entityType','sourceSha256'])assert.equal(r.body.batch[field],batch[field],field);
 return r.body.batch;
}
async function importOne(f,actor,kind,key,csv){const batch=await successfulPreview(f,actor,kind,key,csv);return {batch,result:await successfulCommit(f,actor,kind,key,csv,batch)};}
async function expectSafeRefusal(result,statuses=[400,409]){
 assert.ok(statuses.includes(result.status),`unexpected status ${result.status}`);
 assert.deepEqual(result.body,{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'});
}

async function expectSignInAgain(result){assert.equal(result.status,403);assert.deepEqual(result.body,signInAgain);}

test('production typed imports reconcile all four entity types and replays against real PostgreSQL',async t=>{
 const f=await fixture(t),{a,b}=f,inputs=[['people','person-key',PEOPLE],['organizations','org-key',ORGANIZATIONS],['contacts','contact-key',CONTACTS],['relationships','relationship-key',RELATIONSHIPS]],applied=[];
 for(const [kind,key,csv] of inputs){
  const batch=await successfulPreview(f,a,kind,key,csv);
  // Preview must only save the batch, not create domain rows or source maps.
  assert.equal(await f.count(a.tenantId,'crm_import_source_mappings'),applied.length);
  const result=await successfulCommit(f,a,kind,key,csv,batch);
  applied.push(result);
  assert.deepEqual((await f.commit(a,kind,key,csv,batch)).body.batch,result,'exact committed replay is immutable');
 }
 const mappings=await f.owner.withAdminSession(session=>session.query('SELECT entity_type,target_subject_id,external_key,target_version,source_system FROM crm_import_source_mappings WHERE tenant_id=$1 ORDER BY entity_type',[a.tenantId])).then(result=>result.rows);
 assert.equal(mappings.length,4);const byKind=Object.fromEntries(mappings.map(mapping=>[mapping.entity_type,mapping]));assert.deepEqual(mappings.map(row=>row.entity_type),['contacts','organizations','people','relationships']);
 assert.equal(byKind.people.external_key,byKind.organizations.external_key,'same external key is independent for distinct types');
 for(const mapping of mappings){assert.equal(mapping.source_system,SOURCE);assert.equal(Number(mapping.target_version),1);}
 const rows=await f.owner.withAdminSession(async session=>({
  people:(await session.query('SELECT party_id,first_name,last_name FROM people WHERE tenant_id=$1',[a.tenantId])).rows,
  orgs:(await session.query('SELECT party_id,legal_name FROM organizations WHERE tenant_id=$1',[a.tenantId])).rows,
  contacts:(await session.query('SELECT contact_id,party_id,type,normalized_value,is_primary,verified_at FROM contact_points WHERE tenant_id=$1',[a.tenantId])).rows,
  relationships:(await session.query('SELECT relationship_id,from_party_id,to_party_id,type,effective_from::text AS effective_from FROM relationships WHERE tenant_id=$1',[a.tenantId])).rows,
  events:(await session.query('SELECT target_type,target_id,actor_identity_id,details FROM party_events WHERE tenant_id=$1',[a.tenantId])).rows
 }));
 assert.deepEqual(rows.people,[{party_id:byKind.people.target_subject_id,first_name:'Casey',last_name:'Example'}]);
 assert.deepEqual(rows.orgs,[{party_id:byKind.organizations.target_subject_id,legal_name:'Example Foundation Inc'}]);
 assert.deepEqual(rows.contacts,[{contact_id:byKind.contacts.target_subject_id,party_id:byKind.people.target_subject_id,type:'email',normalized_value:'casey@example.invalid',is_primary:false,verified_at:null}]);
 assert.deepEqual(rows.relationships,[{relationship_id:byKind.relationships.target_subject_id,from_party_id:byKind.people.target_subject_id,to_party_id:byKind.organizations.target_subject_id,type:'employee',effective_from:'2026-11-01'}]);
 assert.equal(rows.events.length,4);assert.deepEqual(rows.events.map(row=>row.target_type).sort(),['contact','party','party','relationship']);
 assert.deepEqual(new Set(rows.events.map(row=>row.target_id)),new Set(mappings.map(row=>row.target_subject_id)));
 for(const event of rows.events){assert.equal(event.actor_identity_id,a.identityId);assert.doesNotMatch(JSON.stringify(event.details),/CASEY@example\.invalid|Casey Example|Example Foundation Inc/i,'raw PII must not be persisted in import audit details');}
 assert.equal(await f.count(b.tenantId,'crm_import_source_mappings'),0);
 assert.equal((await f.tenantPool.withTenantSession(b.tenantId,session=>session.query('SELECT target_subject_id FROM crm_import_source_mappings WHERE tenant_id=$1',[a.tenantId]))).rowCount,0);
 // New keys preview an unchanged source, not another insertion.
 const unchanged=await successfulPreview(f,a,'organizations','org-new-key',ORGANIZATIONS,{insertedCount:0,updatedCount:0,unchangedCount:1});
 await successfulCommit(f,a,'organizations','org-new-key',ORGANIZATIONS,unchanged);
 const corrected=ORGANIZATIONS.replace('Example Foundation Inc','Example Foundation LLC');
 const update=await successfulPreview(f,a,'organizations','org-correction',corrected,{insertedCount:0,updatedCount:1,unchangedCount:0});
 await successfulCommit(f,a,'organizations','org-correction',corrected,update);
 assert.equal(await f.count(a.tenantId,'organizations'),1);
 const updated=await f.owner.withAdminSession(session=>session.query('SELECT p.version,o.legal_name FROM parties p JOIN organizations o USING(tenant_id,party_id) WHERE p.tenant_id=$1',[a.tenantId]));
 assert.deepEqual(updated.rows,[{version:2,legal_name:'Example Foundation LLC'}]);
 // Controlled corrective re-import is a new explicitly reviewed batch, never a destructive batch rollback.
 const restoration=await successfulPreview(f,a,'organizations','org-restore-original',ORGANIZATIONS,{insertedCount:0,updatedCount:1,unchangedCount:0});
 await successfulCommit(f,a,'organizations','org-restore-original',ORGANIZATIONS,restoration);
 const restored=await f.owner.withAdminSession(session=>session.query('SELECT p.version,o.legal_name FROM parties p JOIN organizations o USING(tenant_id,party_id) WHERE p.tenant_id=$1',[a.tenantId]));
 assert.deepEqual(restored.rows,[{version:3,legal_name:'Example Foundation Inc'}]);
 const history=await f.owner.withAdminSession(session=>session.query("SELECT action,details FROM party_events WHERE tenant_id=$1 AND target_id=$2",[a.tenantId,byKind.organizations.target_subject_id])).then(result=>result.rows);
 assert.deepEqual(history.map(row=>row.action).sort(),['party.created','party.updated','party.updated']);
 assert.deepEqual(new Set(history.map(row=>row.details.batchId)),new Set([applied[1].batchId,update.batchId,restoration.batchId]),'all transitions preserve immutable batch provenance');
});

test('production import rejects invalid authority, cross-tenant or altered commit identity, and stale targets',async t=>{
 const f=await fixture(t),{a,b}=f,key='org-reviewed',csv=ORGANIZATIONS;
 const admin=await f.actor(a.tenantId,'admin'),staff=await f.actor(a.tenantId,'staff'),viewer=await f.actor(a.tenantId,'viewer'),stale=await f.actor(a.tenantId,'admin',{recent:false}),unverified=await f.actor(a.tenantId,'admin',{mfa:false});
 for(const other of [staff,viewer])await expectSafeRefusal(await f.preview(other,'organizations',key,csv),[403]);
 await expectSignInAgain(await f.preview(stale,'organizations',key,csv));
 await expectSafeRefusal(await f.preview(unverified,'organizations',key,csv),[401]);
 await expectSafeRefusal(await f.preview(null,'organizations',key,csv),[401]);
 await expectSafeRefusal(await f.preview(a,'organizations',key,csv,{headers:{'X-CSRF-Token':'bad'}}),[403]);
 const batch=await successfulPreview(f,a,'organizations',key,csv);
 await expectSafeRefusal(await f.commit(b,'organizations',key,csv,batch),[404]);
 for(const other of [staff,viewer])await expectSafeRefusal(await f.commit(other,'organizations',key,csv,batch),[403]);
 await expectSignInAgain(await f.commit(stale,'organizations',key,csv,batch));
 await expectSafeRefusal(await f.commit(a,'organizations',key,csv,batch,{headers:{'X-CSRF-Token':'bad'}}),[403]);
 await expectSafeRefusal(await f.commit(admin,'organizations',key,csv,batch),[409,403]);
 await expectSafeRefusal(await f.commit(a,'organizations',key,csv,batch,{source:'other-source'}),[409]);
 await expectSafeRefusal(await f.commit(a,'organizations','other-key',csv,batch),[409]);
 await expectSafeRefusal(await f.commit(a,'organizations',key,csv,batch,{headers:{'X-Entity-Type':'unrecognized'}}),[400]);
 await expectSafeRefusal(await f.commit(a,'people',key,csv,batch));
 await expectSafeRefusal(await f.commit(a,'organizations',key,csv+'\n',batch));
 await expectSafeRefusal(await f.commit(a,'organizations',key,csv,batch,{headers:{'If-Match':'2'}}),[409]);
 assert.equal(await f.count(a.tenantId,'organizations'),0);assert.equal(await f.count(b.tenantId,'organizations'),0);
 const completed=await successfulCommit(f,a,'organizations',key,csv,batch);
 assert.equal(completed.insertedCount,1);
 const corrected=csv.replace('Example Foundation Inc','Corrected Foundation');
 const reviewed=await successfulPreview(f,admin,'organizations','reviewed-correction',corrected,{insertedCount:0,updatedCount:1,unchangedCount:0});
 const party=await f.owner.withAdminSession(session=>session.query("SELECT party_id FROM parties WHERE tenant_id=$1 AND party_type='organization'",[a.tenantId])).then(result=>result.rows[0]);
 const edited=await f.request(a,`/api/crm/parties/${party.party_id}`,{method:'PATCH',body:JSON.stringify({displayName:'Manual review correction',expectedVersion:1}),headers:{'Content-Type':'application/json'}});
 assert.equal(edited.status,200,bodyForAssert(edited));
 await expectSafeRefusal(await f.commit(admin,'organizations','reviewed-correction',corrected,reviewed),[409]);
 const row=await f.owner.withAdminSession(session=>session.query('SELECT p.display_name,o.legal_name,p.version FROM parties p JOIN organizations o USING(tenant_id,party_id) WHERE p.tenant_id=$1',[a.tenantId]));
 assert.deepEqual(row.rows,[{display_name:'Manual review correction',legal_name:'Example Foundation Inc',version:2}]);
 assert.equal(await f.count(a.tenantId,'crm_import_source_mappings'),1);assert.equal(await f.count(b.tenantId,'crm_import_source_mappings'),0);
});

test('typed import refuses duplicate source keys, canonical collisions, unsafe references and atomic partial writes',async t=>{
 const f=await fixture(t),{a,b}=f;
 const badOrg='external_key,display_name,legal_name\nrepeated,Example Foundation,Example Foundation Inc\nrepeated,Another Name,Another Legal Name\n';
 const invalid=await f.preview(a,'organizations','bad-org',badOrg);assert.equal(invalid.status,201,bodyForAssert(invalid));assert.equal(invalid.body.batch.rowCount,2);assert.equal(invalid.body.batch.invalidCount,1);assert.equal(invalid.body.batch.validCount,1);
 await expectSafeRefusal(await f.commit(a,'organizations','bad-org',badOrg,invalid.body.batch),[409]);
 assert.equal(await f.count(a.tenantId,'organizations'),0);
 await importOne(f,a,'people','seed-person',PEOPLE);
 await importOne(f,a,'organizations','seed-org',ORGANIZATIONS);
 await expectSafeRefusal(await f.preview(b,'contacts','cross-tenant',CONTACTS),[409]);
 await expectSafeRefusal(await f.preview(a,'contacts','wrong-source',CONTACTS,{source:'other-source'}),[409]);
 await expectSafeRefusal(await f.preview(a,'contacts','missing-party',CONTACTS.replace(',shared,',',missing,')),[409]);
 const both='external_key,party_type,party_external_key,type,value\nemail-1,people,shared,email,CASEY@example.invalid\nemail-2,organizations,shared,email,casey@example.invalid\n';
 const tryDuplicate=await f.preview(a,'contacts','atomic-duplicate',both);
 if(tryDuplicate.status===201){
  await expectSafeRefusal(await f.commit(a,'contacts','atomic-duplicate',both,tryDuplicate.body.batch),[400,409]);
 }else await expectSafeRefusal(tryDuplicate,[400,409]);
 assert.equal(await f.count(a.tenantId,'contact_points'),0,'a duplicate in one batch may never leave a partial contact');
 assert.equal(await f.count(a.tenantId,'crm_import_source_mappings'),2,'no contact mappings survive a partial failure');
 assert.equal(await f.count(a.tenantId,'party_events'),2,'no contact audit survives a partial failure');
 await importOne(f,a,'contacts','good-contact',CONTACTS);
 await expectSafeRefusal(await f.preview(a,'contacts','new-key-existing-contact',CONTACTS.replace('email-1','email-2')),[409]);
 await expectSafeRefusal(await f.preview(a,'contacts','change-contact',CONTACTS.replace('CASEY@','new-casey@')),[409]);
 await expectSafeRefusal(await f.preview(a,'relationships','self-link',RELATIONSHIPS.replace('organizations','people')),[409]);
 await importOne(f,a,'relationships','good-relationship',RELATIONSHIPS);
 await expectSafeRefusal(await f.preview(a,'relationships','duplicate-relationship',RELATIONSHIPS.replace('rel-1','rel-2')),[409]);
 await expectSafeRefusal(await f.preview(a,'relationships','change-relationship',RELATIONSHIPS.replace('2026-11-01','2026-11-02')),[409]);
 assert.equal(await f.count(a.tenantId,'relationships'),1);assert.equal(await f.count(a.tenantId,'contact_points'),1);
 assert.equal(await f.count(a.tenantId,'crm_import_source_mappings'),4);
 assert.equal(await f.count(a.tenantId,'party_events'),4);
 assert.equal(await f.count(b.tenantId,'contact_points'),0);assert.equal(await f.count(b.tenantId,'crm_import_source_mappings'),0);
 assert.doesNotMatch(JSON.stringify(f.logs),/example\.invalid|Casey Example|missing-party/i,'safe production logs must not include source record data');
});

test('organization mapping review recovers a stale mapping with a tenant-, actor-, entity- and version-bound token',async t=>{
 const f=await fixture(t),{a,b}=f,admin=await f.actor(a.tenantId,'admin'),staff=await f.actor(a.tenantId,'staff');
 await importOne(f,a,'organizations','org-seed',ORGANIZATIONS);
 const target=await f.owner.withAdminSession(session=>session.query("SELECT party_id FROM parties WHERE tenant_id=$1 AND party_type='organization'",[a.tenantId])).then(result=>result.rows[0].party_id);
 const edit=await f.request(a,`/api/crm/parties/${target}`,{method:'PATCH',body:JSON.stringify({displayName:'Manual organization correction',expectedVersion:1}),headers:{'Content-Type':'application/json'}});
 assert.equal(edit.status,200,bodyForAssert(edit));
 await expectSafeRefusal(await f.preview(admin,'organizations','stale-org',ORGANIZATIONS),[409]);
 const review=(actor,kind='organizations')=>f.request(actor,'/api/crm/imports/mappings/review',{body:ORGANIZATIONS,headers:{'Content-Type':'text/csv','X-Source-System':SOURCE,'X-Entity-Type':kind}});
 const reviewed=await review(admin);assert.equal(reviewed.status,200,bodyForAssert(reviewed));assert.equal(reviewed.body.conflicts.length,1);
 const {reviewedToken,...conflict}=reviewed.body.conflicts[0];assert.deepEqual(conflict,{externalKey:'shared',targetSubjectId:target,mappingTargetVersion:1,currentTargetVersion:2});assert.match(reviewedToken,/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
 await expectSafeRefusal(await review(staff),[403]);await expectSafeRefusal(await review(admin,'contacts'),[400]);
 assert.deepEqual((await review(b)).body.conflicts,[],'review must not reveal another tenant mapping');
 const reconcile=(actor,kind='organizations',token=reviewedToken)=>f.request(actor,'/api/crm/imports/mappings/reconcile',{body:JSON.stringify({reviewedToken:token,reason:'Reviewed exact manual organization correction.'}),headers:{'Content-Type':'application/json','X-Entity-Type':kind}});
 await expectSafeRefusal(await reconcile(a),[409]);await expectSafeRefusal(await reconcile(b),[409]);await expectSafeRefusal(await reconcile(staff),[403]);await expectSafeRefusal(await reconcile(admin,'people'),[409]);await expectSafeRefusal(await reconcile(admin,'relationships'),[400]);
 const reconciliation=await reconcile(admin);assert.equal(reconciliation.status,200,bodyForAssert(reconciliation));assert.equal(reconciliation.body.mapping.targetVersion,2);assert.equal(reconciliation.body.mapping.entityType,'organizations');
 await expectSafeRefusal(await reconcile(admin),[409]);
 const after=await f.owner.withAdminSession(session=>session.query('SELECT p.display_name,p.version,m.target_version,o.legal_name FROM parties p JOIN organizations o USING(tenant_id,party_id) JOIN crm_import_source_mappings m ON m.tenant_id=p.tenant_id AND m.target_subject_id=p.party_id WHERE p.tenant_id=$1',[a.tenantId]));
 assert.deepEqual(after.rows,[{display_name:'Manual organization correction',version:2,target_version:2,legal_name:'Example Foundation Inc'}],'mapping approval must not overwrite the manually edited target');
 // Review a genuinely changed source after reconciliation, then commit.
 const corrected=ORGANIZATIONS.replace('Example Foundation Inc','Corrected Foundation');
 const batch=await successfulPreview(f,admin,'organizations','after-mapping-review',corrected,{insertedCount:0,updatedCount:1,unchangedCount:0});await successfulCommit(f,admin,'organizations','after-mapping-review',corrected,batch);
 const history=await f.owner.withAdminSession(async session=>({party:(await session.query('SELECT p.version,o.legal_name FROM parties p JOIN organizations o USING(tenant_id,party_id) WHERE p.tenant_id=$1',[a.tenantId])).rows,events:(await session.query('SELECT action,actor_identity_id,details FROM party_events WHERE tenant_id=$1 AND target_id=$2',[a.tenantId,target])).rows}));
 assert.deepEqual(history.party,[{version:3,legal_name:'Corrected Foundation'}]);const audit=history.events.find(e=>e.action==='import_mapping_reconciled');assert.equal(audit.actor_identity_id,admin.identityId);assert.equal(audit.details.priorTargetVersion,1);assert.equal(audit.details.targetVersion,2);assert.equal(history.events.filter(e=>e.action==='party.updated').length,2);
});

test('explicit duplicate linking accepts exact reviewed existing people and organizations in the same tenant only',async t=>{
 const f=await fixture(t),{a,b}=f;
 for(const [kind,source,manual] of [['organizations',ORGANIZATIONS,{displayName:'Example Foundation',legalName:'Example Foundation Inc'}],['people',PEOPLE,{displayName:'Casey Example',firstName:'Casey',lastName:'Example'}]]){
  const created=await f.request(a,`/api/crm/${kind}`,{body:JSON.stringify(manual),headers:{'Content-Type':'application/json'}});assert.equal(created.status,201,bodyForAssert(created));const party=created.body.party;
  const rows=source.trimEnd().split('\n'),linked=`${rows[0]},existing_party_id\n${rows[1]},${party.partyId}\n`;
  await expectSafeRefusal(await f.preview(a,kind,`${kind}-ambiguous`,source),[409]);
  await expectSafeRefusal(await f.preview(b,kind,`${kind}-cross-tenant`,linked),[409]);
  await expectSafeRefusal(await f.preview(a,kind,`${kind}-wrong-name`,linked.replace(manual.displayName,'Changed name')),[409]);
  const batch=await successfulPreview(f,a,kind,`${kind}-explicit-link`,linked,{insertedCount:0,updatedCount:0,unchangedCount:1});await successfulCommit(f,a,kind,`${kind}-explicit-link`,linked,batch);
  await expectSafeRefusal(await f.preview(a,kind,`${kind}-duplicate-link`,linked.replace('shared,','second-key,')),[409]);
  const mapping=await f.owner.withAdminSession(session=>session.query('SELECT target_subject_id,target_version FROM crm_import_source_mappings WHERE tenant_id=$1 AND entity_type=$2 AND external_key=$3',[a.tenantId,kind,'shared']));assert.deepEqual(mapping.rows,[{target_subject_id:party.partyId,target_version:1}]);
  const saved=await f.owner.withAdminSession(session=>session.query('SELECT display_name,version FROM parties WHERE tenant_id=$1 AND party_id=$2',[a.tenantId,party.partyId]));assert.deepEqual(saved.rows,[{display_name:manual.displayName,version:1}]);
  const events=await f.owner.withAdminSession(session=>session.query('SELECT action,details FROM party_events WHERE tenant_id=$1 AND target_id=$2',[a.tenantId,party.partyId]));assert.deepEqual(events.rows.map(e=>e.action).sort(),['import_mapping_linked','party.created']);assert.equal(events.rows.find(e=>e.action==='import_mapping_linked').details.batchId,batch.batchId);
 }
 assert.equal(await f.count(a.tenantId,'parties'),2);assert.equal(await f.count(a.tenantId,'crm_import_source_mappings'),2);assert.equal(await f.count(b.tenantId,'parties'),0);assert.equal(await f.count(b.tenantId,'crm_import_source_mappings'),0);
});

test('production CSV transport preserves exact UTF-8 bytes and refuses malformed encoding before any writes',async t=>{
 const f=await fixture(t),{a}=f,withBom='\uFEFF'+ORGANIZATIONS,key='utf8-exact';
 const batch=await successfulPreview(f,a,'organizations',key,withBom);
 assert.notEqual(batch.sourceSha256,digest(ORGANIZATIONS),'BOM and non-BOM submissions have distinct source identity');
 await expectSafeRefusal(await f.commit(a,'organizations',key,ORGANIZATIONS,batch),[400]);
 await expectSafeRefusal(await f.commit(a,'organizations',key,ORGANIZATIONS,batch,{headers:{'X-Source-SHA256':digest(ORGANIZATIONS)}}),[409]);
 await expectSafeRefusal(await f.preview(a,'organizations',key,ORGANIZATIONS),[409]);
 const malformed=Buffer.concat([Buffer.from(ORGANIZATIONS),Buffer.from([0xc0,0xaf])]);
 await expectSafeRefusal(await f.preview(a,'organizations','malformed-utf8',malformed),[400]);
 await expectSafeRefusal(await f.preview(a,'organizations','unsupported-charset',ORGANIZATIONS,{headers:{'Content-Type':'text/csv; charset=iso-8859-1'}}),[400]);
 assert.equal(await f.count(a.tenantId,'organizations'),0);
 await successfulCommit(f,a,'organizations',key,withBom,batch);
 assert.equal(await f.count(a.tenantId,'organizations'),1);
 assert.doesNotMatch(JSON.stringify(f.logs),/Example Foundation Inc|malformed-utf8/i);
});

const reason='Reviewed synthetic batch for reversal';
const standalonePerson=PEOPLE.replace('shared,Casey Example,Casey,Example','standalone,Kyle Standalone,Kyle,Standalone');
const standaloneOrganization=ORGANIZATIONS.replace('shared,Example Foundation,Example Foundation Inc','standalone,Standalone Foundation,Standalone Foundation Inc');
const reviewPath=batchId=>`/api/crm/imports/${batchId}/reversal/review`;
const applyPath=batchId=>`/api/crm/imports/${batchId}/reversal/apply`;
const post=(f,actor,path,body,headers={})=>f.request(actor,path,{headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
const reviewBatch=(f,actor,batch,headers={})=>post(f,actor,reviewPath(batch.batchId),{},headers);
const applyBatch=(f,actor,batch,reviewedToken,key,options={})=>post(f,actor,applyPath(batch.batchId),{reviewedToken,reason,...options.body},{'Idempotency-Key':key,...options.headers});
async function requireReview(f,actor,batch){
 const r=await reviewBatch(f,actor,batch);assert.equal(r.status,200,bodyForAssert(r));
 const review=r.body.review;
 assert.equal(review.batchId,batch.batchId);assert.equal(review.entityType,batch.entityType);assert.equal(review.reversedCount,batch.insertedCount);
 assert.ok(typeof review.reviewedToken==='string'&&review.reviewedToken.length>0);
 assert.ok(Date.parse(review.expiresAt)>NOW);return review;
}
const readRows=(f,sql,values)=>f.owner.withAdminSession(session=>session.query(sql,values)).then(r=>r.rows);

test('production HTTP reverses untouched insert-only batches of all four entity types and replays without deletion',async t=>{
 const f=await fixture(t),{a,b}=f,admin=await f.actor(a.tenantId,'admin');
 const referencedPerson=await importOne(f,a,'people','parent-person',PEOPLE),referencedOrganization=await importOne(f,a,'organizations','parent-org',ORGANIZATIONS);
 const cases=[];
 for(const [kind,key,csv] of [['people','standalone-person',standalonePerson],['organizations','standalone-org',standaloneOrganization],['contacts','contact-reversal',CONTACTS],['relationships','relationship-reversal',RELATIONSHIPS]])cases.push({kind,key,csv,...await importOne(f,a,kind,key,csv)});
 const mappingSql='SELECT * FROM crm_import_source_mappings WHERE tenant_id=$1 ORDER BY entity_type,external_key',batchSql='SELECT * FROM crm_import_batches WHERE tenant_id=$1 ORDER BY batch_id';
 const beforeMappings=await readRows(f,mappingSql,[a.tenantId]),savedBatches=await readRows(f,batchSql,[a.tenantId]);
 for(const {kind,key,csv,batch,result} of cases){
  const review=await requireReview(f,admin,result),reversalKey='reverse-'+key,applied=await applyBatch(f,admin,result,review.reviewedToken,reversalKey);
  assert.equal(applied.status,200,bodyForAssert(applied));
  const reversal=applied.body.reversal;
  assert.equal(reversal.batchId,batch.batchId);assert.equal(reversal.entityType,kind);assert.equal(reversal.reversedCount,1);assert.ok(Number.isFinite(Date.parse(reversal.reversedAt)));
  assert.deepEqual(await applyBatch(f,admin,result,review.reviewedToken,reversalKey),applied,'exact retry returns saved receipt');
  const historical=await reviewBatch(f,admin,result);assert.equal(historical.status,200,bodyForAssert(historical));
  assert.deepEqual(historical.body.review.reversal,reversal);assert.equal(historical.body.review.reviewedToken,undefined);
  const replay=await f.commit(a,kind,key,csv,batch);
  assert.equal(replay.status,200,bodyForAssert(replay));
  assert.deepEqual(replay.body.batch,{...result,reversal},'old committed request discloses reversal without recreating rows');
 }
 assert.deepEqual(await readRows(f,mappingSql,[a.tenantId]),beforeMappings,'original mappings preserved');
 assert.deepEqual(await readRows(f,batchSql,[a.tenantId]),savedBatches,'immutable committed import receipts unchanged');
 const targetRows=await readRows(f,`SELECT m.entity_type,m.external_key,coalesce(p.status,c.status,r.status) AS status,coalesce(p.version,c.version,r.version) AS version
 FROM crm_import_source_mappings m
 LEFT JOIN parties p ON p.tenant_id=m.tenant_id AND p.party_id=m.party_subject_id
 LEFT JOIN contact_points c ON c.tenant_id=m.tenant_id AND c.contact_id=m.contact_target_id
 LEFT JOIN relationships r ON r.tenant_id=m.tenant_id AND r.relationship_id=m.relationship_target_id
 WHERE m.tenant_id=$1 ORDER BY m.entity_type,m.external_key`,[a.tenantId]);
 assert.deepEqual(targetRows.map(r=>({...r,version:Number(r.version)})),[
  {entity_type:'contacts',external_key:'email-1',status:'retired',version:2},
  {entity_type:'organizations',external_key:'shared',status:'active',version:1},
  {entity_type:'organizations',external_key:'standalone',status:'inactive',version:2},
  {entity_type:'people',external_key:'shared',status:'active',version:1},
  {entity_type:'people',external_key:'standalone',status:'inactive',version:2},
  {entity_type:'relationships',external_key:'rel-1',status:'ended',version:2}
 ]);
 const reversals=await readRows(f,'SELECT batch_id,actor_identity_id,reason,reversed_count FROM crm_import_reversals WHERE tenant_id=$1',[a.tenantId]);
 assert.equal(reversals.length,4);assert.deepEqual(new Set(reversals.map(r=>r.batch_id)),new Set(cases.map(c=>c.batch.batchId)));
 for(const r of reversals){assert.equal(r.actor_identity_id,admin.identityId);assert.equal(r.reason,reason);assert.equal(Number(r.reversed_count),1);}
 const events=await readRows(f,'SELECT target_id,actor_identity_id,details FROM party_events WHERE tenant_id=$1 AND action=$2',[a.tenantId,'import.reversed']);
 assert.equal(events.length,4);assert.equal(new Set(events.map(e=>e.target_id)).size,4);
 assert.deepEqual(new Set(events.map(e=>e.actor_identity_id)),new Set([admin.identityId]));
 assert.doesNotMatch(JSON.stringify(events),/CASEY@example\.invalid|Casey Example|Standalone Foundation/i);
 assert.equal(await f.count(b.tenantId,'crm_import_reversals'),0);
 assert.equal((await f.tenantPool.withTenantSession(b.tenantId,session=>session.query('SELECT batch_id FROM crm_import_reversals WHERE tenant_id=$1',[a.tenantId]))).rowCount,0);
 await expectSafeRefusal(await reviewBatch(f,admin,referencedPerson.result),[409]);
 await expectSafeRefusal(await reviewBatch(f,admin,referencedOrganization.result),[409]);
});

test('production HTTP reversal refuses foreign, unauthorized, stale, newly dependent and suspended-core records atomically',async t=>{
 const f=await fixture(t),{a,b}=f,admin=await f.actor(a.tenantId,'admin'),staff=await f.actor(a.tenantId,'staff'),viewer=await f.actor(a.tenantId,'viewer'),stale=await f.actor(a.tenantId,'admin',{recent:false}),unverified=await f.actor(a.tenantId,'admin',{mfa:false});
 const {result:batch}=await importOne(f,a,'people','protected-party',PEOPLE);
 await expectSafeRefusal(await reviewBatch(f,b,batch),[404]);
 await expectSafeRefusal(await post(f,a,reviewPath(batch.batchId)+'?actorRole=owner',{}),[400]);
 for(const denied of [staff,viewer])await expectSafeRefusal(await reviewBatch(f,denied,batch),[403]);
 await expectSignInAgain(await reviewBatch(f,stale,batch));
 for(const denied of [null,unverified])await expectSafeRefusal(await reviewBatch(f,denied,batch),[401]);
 await expectSafeRefusal(await reviewBatch(f,a,batch,{'X-CSRF-Token':'bad'}),[403]);
 const reviewed=await requireReview(f,admin,batch),key='protected-reversal';
 await expectSafeRefusal(await applyBatch(f,b,batch,reviewed.reviewedToken,key),[404,409]);
 await expectSafeRefusal(await post(f,admin,applyPath(batch.batchId)+'?tenantId='+b.tenantId,{reviewedToken:reviewed.reviewedToken,reason},{'Idempotency-Key':key}),[400]);
 await expectSafeRefusal(await applyBatch(f,a,batch,reviewed.reviewedToken,key),[409,403]);
 for(const denied of [staff,viewer])await expectSafeRefusal(await applyBatch(f,denied,batch,reviewed.reviewedToken,key),[403]);
 await expectSignInAgain(await applyBatch(f,stale,batch,reviewed.reviewedToken,key));
 await expectSafeRefusal(await applyBatch(f,admin,batch,reviewed.reviewedToken+'x',key),[409,400]);
 await expectSafeRefusal(await applyBatch(f,admin,batch,reviewed.reviewedToken,key,{headers:{'X-CSRF-Token':'bad'}}),[403]);
 const [mapping]=await readRows(f,'SELECT target_subject_id FROM crm_import_source_mappings WHERE tenant_id=$1 AND last_batch_id=$2',[a.tenantId,batch.batchId]),partyId=mapping.target_subject_id;
 const contact=await post(f,a,`/api/crm/parties/${partyId}/contacts`,{type:'email',value:'synthetic-dependent@example.invalid'});assert.equal(contact.status,201,bodyForAssert(contact));
 await expectSafeRefusal(await applyBatch(f,admin,batch,reviewed.reviewedToken,key),[409]);
 await expectSafeRefusal(await reviewBatch(f,admin,batch),[409]);
 assert.equal(await f.count(a.tenantId,'crm_import_reversals'),0);
 const [party]=await readRows(f,'SELECT status,version FROM parties WHERE tenant_id=$1 AND party_id=$2',[a.tenantId,partyId]);assert.equal(party.status,'active');assert.equal(Number(party.version),1);
 assert.equal(await f.count(a.tenantId,'contact_points'),1);
 await f.modules.suspend({tenantId:a.tenantId,code:'core',expectedVersion:1,reason:'Synthetic module suspension',actorIdentityId:a.identityId});
 await expectSafeRefusal(await reviewBatch(f,admin,batch),[403]);
 await expectSafeRefusal(await applyBatch(f,admin,batch,reviewed.reviewedToken,key),[403]);
 assert.doesNotMatch(JSON.stringify(f.logs),/synthetic-dependent|reviewedToken|protected-reversal/);
});

test('production HTTP reversal preserves receipt identity and refuses native children after successful reversal',async t=>{
 const f=await fixture(t),{a}=f,admin=await f.actor(a.tenantId,'admin');
 const {result:otherBatch}=await importOne(f,a,'people','one-untouched',standalonePerson),otherReview=await requireReview(f,admin,otherBatch);
 const applied=await applyBatch(f,admin,otherBatch,otherReview.reviewedToken,'unique-reversal');assert.equal(applied.status,200,bodyForAssert(applied));
 await expectSafeRefusal(await applyBatch(f,admin,otherBatch,otherReview.reviewedToken,'unique-reversal',{body:{reason:'Different reviewed reason'}}),[409]);
 await expectSafeRefusal(await applyBatch(f,admin,otherBatch,otherReview.reviewedToken,'another-reversal'),[409]);
 const [retired]=await readRows(f,'SELECT target_subject_id FROM crm_import_source_mappings WHERE tenant_id=$1 AND last_batch_id=$2',[a.tenantId,otherBatch.batchId]);
 await expectSafeRefusal(await post(f,a,`/api/crm/parties/${retired.target_subject_id}/contacts`,{type:'phone',value:'+15550000000'}),[400,409]);
 await expectSafeRefusal(await post(f,a,`/api/crm/subjects/${retired.target_subject_id}/tasks`,{title:'Not against retired party',ownerIdentityId:a.identityId}),[400,409]);
 assert.equal(await f.count(a.tenantId,'crm_import_reversals'),1);
 assert.equal(await f.count(a.tenantId,'contact_points'),0);
});
test('a saved profile after review blocks the whole organization reversal without discarding field data',async t=>{
 const f=await fixture(t),{a}=f;
 const csv=ORGANIZATIONS+'another,Second Foundation,Second Foundation Inc\n';
 const preview=await successfulPreview(f,a,'organizations','two-organizations',csv,{insertedCount:2,updatedCount:0,unchangedCount:0});
 const batch=await successfulCommit(f,a,'organizations','two-organizations',csv,preview);
 const review=await requireReview(f,a,batch);
 const [{party_id:id}]=await readRows(f,"SELECT party_id FROM parties WHERE tenant_id=$1 AND display_name='Second Foundation'",[a.tenantId]);
 const profile=await f.request(a,'/api/crm/parties/'+id+'/profile',{
  method:'PUT',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({expectedVersion:0,tags:['Preserve'],lists:[],fieldValues:{}})
 });
 assert.equal(profile.status,200,bodyForAssert(profile));
 await expectSafeRefusal(await applyBatch(f,a,batch,review.reviewedToken,'blocked-by-profile'),[409]);
 await expectSafeRefusal(await reviewBatch(f,a,batch),[409]);
 assert.equal(await f.count(a.tenantId,'crm_import_reversals'),0);
 const state=await readRows(f,'SELECT status,import_retired_at FROM parties WHERE tenant_id=$1',[a.tenantId]);
 assert.equal(state.length,2);
 assert.ok(state.every(row=>row.status==='active'&&row.import_retired_at===null));
 assert.deepEqual(await readRows(f,'SELECT tags FROM crm_party_profiles WHERE tenant_id=$1 AND party_id=$2',[a.tenantId,id]),[{tags:['Preserve']}]);
});

test('custom mapped people support reviewed reversal with atomic audit and concurrent exact retries',async t=>{
 const f=await fixture(t),{a}=f;
 const csv='ID,Name,Last,First\nABC,Shelby Ellis,Ellis,Shelby\n';
 const mapping={externalKey:'ID',displayName:'Name',firstName:'First',lastName:'Last'};
 const query='?mapping='+encodeURIComponent(JSON.stringify(mapping));
 const headers={'Content-Type':'text/csv','X-Source-System':SOURCE,'Idempotency-Key':'mapped-integration'};
 const preview=await f.request(a,'/api/crm/imports/preview'+query,{body:csv,headers});
 assert.equal(preview.status,201,bodyForAssert(preview));
 const batch=preview.body.batch;
 assert.equal(batch.sourceSha256,digest(csv));assert.equal(batch.mappingSha256,digest(JSON.stringify(mapping)));
 const confirmed=await f.request(a,'/api/crm/imports/'+batch.batchId+'/commit'+query,{
  body:csv,headers:{...headers,'If-Match':String(batch.version),'X-Source-SHA256':batch.sourceSha256}
 });
 assert.equal(confirmed.status,200,bodyForAssert(confirmed));
 const review=await requireReview(f,a,confirmed.body.batch);
 const apply=()=>applyBatch(f,a,batch,review.reviewedToken,'reverse-mapped-person');
 const auditRows=()=>readRows(f,'SELECT actor_identity_id,action,target_id,details FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 ORDER BY audit_id',[a.tenantId]);
 const before=await auditRows();
 assert.equal(before.filter(row=>row.action==='import.committed').length,1);
 // Refuse the last audit statement in this isolated database. Neither a
 // retirement nor a receipt or a mirror event can survive a failed audit.
 await f.owner.withAdminSession(async s=>{
  await s.query("CREATE FUNCTION reject_reversal_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='import.reversed' THEN RAISE EXCEPTION 'Synthetic audit failure'; END IF; RETURN NEW; END $$");
  await s.query('CREATE TRIGGER reject_reversal_test BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION reject_reversal_test()');
 });
 try{
  const failure=await apply();
  assert.ok([500,503].includes(failure.status),'An unrecorded reversal must not succeed');
  assert.doesNotMatch(JSON.stringify(failure.body),/Synthetic audit failure|Shelby|reviewedToken/);
  assert.deepEqual(await auditRows(),before);
  assert.equal(await f.count(a.tenantId,'crm_import_reversals'),0);
  assert.deepEqual(await readRows(f,'SELECT status,version,import_retired_at FROM parties WHERE tenant_id=$1',[a.tenantId]),[{status:'active',version:1,import_retired_at:null}]);
 }finally{
  await f.owner.withAdminSession(async s=>{
   await s.query('DROP TRIGGER reject_reversal_test ON wimblo_platform.sensitive_audit');
   await s.query('DROP FUNCTION reject_reversal_test()');
  });
 }
 const [first,second]=await Promise.all([apply(),apply()]);
 assert.equal(first.status,200,bodyForAssert(first));
 assert.deepEqual(second,first);
 assert.equal(first.body.reversal.reversedCount,1);
 assert.equal(await f.count(a.tenantId,'crm_import_reversals'),1);
 assert.equal(await f.count(a.tenantId,'party_events'),2);
 const audit=(await auditRows()).filter(row=>row.action==='import.reversed');
 assert.equal(audit.length,1);
 assert.equal(audit[0].actor_identity_id,a.identityId);
 assert.equal(audit[0].target_id,batch.batchId);
 assert.doesNotMatch(JSON.stringify(audit),/Shelby|Ellis|reviewedToken/);
 assert.deepEqual(await readRows(f,'SELECT status,version FROM parties WHERE tenant_id=$1',[a.tenantId]),[{status:'inactive',version:2}]);
});

const importHistory=(f,actor,query='')=>f.request(actor,'/api/crm/imports/history'+query,{method:'GET'});
const historyReceipt=({batchId,entityType,insertedCount,updatedCount,unchangedCount},createdAt,committedAt=createdAt)=>({
 batchId,entityType,createdAt,committedAt,insertedCount,updatedCount,unchangedCount,reversedAt:null
});

test('production import history restricts receipts to recently authenticated owners and admins and retains reversals',async t=>{
 let now=NOW;
 const f=await fixture(t,()=>new Date(now)),{a,b}=f,admin=await f.actor(a.tenantId,'admin');
 const pending=await successfulPreview(f,a,'people','history-preview',PEOPLE);
 const {result:foreign}=await importOne(f,b,'organizations','history-private',ORGANIZATIONS);
 assert.deepEqual(await importHistory(f,a),{status:200,body:{batches:[],nextBefore:null}});
 const committed=await successfulCommit(f,a,'people','history-preview',PEOPLE,pending);
 const receipt=historyReceipt(committed,CLOCK().toISOString());
 assert.deepEqual(await importHistory(f,admin),{status:200,body:{batches:[receipt],nextBefore:null}});
 const reviewed=await requireReview(f,admin,committed);
 now+=4321;
 const applied=await applyBatch(f,admin,committed,reviewed.reviewedToken,'history-reverse');
 assert.equal(applied.status,200,bodyForAssert(applied));
 assert.equal(applied.body.reversal.reversedAt,new Date(now).toISOString());
 const history=await importHistory(f,a);
 assert.deepEqual(history,{status:200,body:{batches:[{...receipt,reversedAt:applied.body.reversal.reversedAt}],nextBefore:null}});
 for(const value of [SOURCE,'shared','Casey Example','history-preview','history-reverse',reason,committed.sourceSha256,a.identityId,reviewed.reviewedToken]){
  assert.ok(!bodyForAssert(history).includes(value),'receipt must omit source and review data');
 }
 assert.deepEqual(await importHistory(f,b),{status:200,body:{batches:[historyReceipt(foreign,CLOCK().toISOString())],nextBefore:null}});
 await expectSafeRefusal(await importHistory(f,a,'?before='+foreign.batchId),[404]);
 for(const denied of [null,await f.actor(a.tenantId,'admin',{mfa:false})])await expectSafeRefusal(await importHistory(f,denied),[401]);
 for(const denied of [await f.actor(a.tenantId,'staff'),await f.actor(a.tenantId,'viewer')]){
  await expectSafeRefusal(await importHistory(f,denied),[403]);
 }
 await expectSignInAgain(await importHistory(f,await f.actor(a.tenantId,'owner',{recent:false})));
 // Without the role, an old sign-in changes nothing: the answer is still about the role.
 for(const role of ['staff','viewer'])await expectSafeRefusal(await importHistory(f,await f.actor(a.tenantId,role,{recent:false})),[403]);
 await f.modules.suspend({tenantId:a.tenantId,code:'core',expectedVersion:1,reason:'Synthetic module suspension',actorIdentityId:a.identityId});
 await expectSafeRefusal(await importHistory(f,admin),[403]);
});

test('production import history pages by creation time and batch ID across timestamp ties',async t=>{
 let now=NOW;
 const clock=()=>new Date(now),f=await fixture(t,clock),{a}=f,admin=await f.actor(a.tenantId,'admin');
 const firstCreated=clock().toISOString();
 const oldest=await successfulPreview(f,a,'people','oldest-preview',PEOPLE);
 const pending=await successfulPreview(f,a,'people','preview-only',standalonePerson);
 now+=1234;
 const tiedTime=clock().toISOString(),tied=[];
 const sorted=()=>tied.slice().sort((left,right)=>left.batchId.localeCompare(right.batchId));
 // Split work across users to stay below the per-identity bulk request limit.
 for(let i=0;i<11;i++){
  const actor=i<6?a:admin,key='history-key-'+i;
  const csv=i<2?ORGANIZATIONS:ORGANIZATIONS.replace('Example Foundation Inc','Revised Foundation Inc');
  const counts={insertedCount:Number(i===0),updatedCount:Number(i===2),unchangedCount:Number(i!==0&&i!==2)};
  const preview=await successfulPreview(f,actor,'organizations',key,csv,counts);
  const committed=await successfulCommit(f,actor,'organizations',key,csv,preview);
  tied.push(historyReceipt(committed,tiedTime));
  if(i===9)assert.deepEqual(await importHistory(f,admin),{status:200,body:{batches:sorted(),nextBefore:null}},'exactly ten results do not imply a second page');
 }
 // Committing the oldest preview last distinguishes creation order from commit order.
 now+=2345;
 const lastCommitted=await successfulCommit(f,a,'people','oldest-preview',PEOPLE,oldest);
 const expected=[...sorted(),historyReceipt(lastCommitted,firstCreated,clock().toISOString())];
 const first=await importHistory(f,a);
 assert.deepEqual(first,{status:200,body:{batches:expected.slice(0,10),nextBefore:expected[9].batchId}});
 const second=await importHistory(f,admin,'?before='+first.body.nextBefore);
 assert.deepEqual(second,{status:200,body:{batches:expected.slice(10),nextBefore:null}});
 assert.deepEqual(await importHistory(f,a,'?before='+oldest.batchId),{status:200,body:{batches:[],nextBefore:null}});
 for(const id of [pending.batchId,randomUUID()])await expectSafeRefusal(await importHistory(f,a,'?before='+id),[404]);
 for(const query of ['?before=','?before=malformed','?before='+oldest.batchId+'&before='+oldest.batchId,'?tenantId='+a.tenantId]){
  await expectSafeRefusal(await importHistory(f,a,query),[400]);
 }
});

const mappedOptions=mapping=>({headers:{'X-Column-Mapping':Buffer.from(JSON.stringify(mapping)).toString('base64url')}});
const mappedImports=[
 {
  kind:'organizations',table:'organizations',fixed:ORGANIZATIONS,
  mapping:{externalKey:'Record ID',displayName:'Trading name',legalName:'Registered name'},
  csv:'\uFEFFRegistered name,Record ID,Trading name,Other ID,existing_party_id\r\nExample Foundation Inc,shared,Example Foundation,shared,ignored-private-note\r\n'
 },
 {
  kind:'contacts',table:'contact_points',fixed:CONTACTS,
  mapping:{externalKey:'Record ID',partyType:'Owner type',partyExternalKey:'Owner ID',type:'Channel',value:'Address'},
  csv:'\uFEFFAddress,Other ID,Channel,Owner ID,Record ID,Owner type,Notes\r\nCASEY@example.invalid,email-1,email,shared,email-1,people,ignored-private-note\r\n'
 },
 {
  kind:'relationships',table:'relationships',fixed:RELATIONSHIPS,
  mapping:{externalKey:'Record ID',fromPartyType:'From kind',fromPartyExternalKey:'From ID',toPartyType:'To kind',toPartyExternalKey:'To ID',type:'Link',effectiveFrom:'Since'},
  csv:'\uFEFFLink,From ID,Other ID,Since,To kind,To ID,From kind,Record ID,Notes\r\nemployee,shared,rel-1,2026-11-01,organizations,shared,people,rel-1,ignored-private-note\r\n'
 }
];

for(const {kind,table,fixed,mapping,csv} of mappedImports){
 test('production mapped '+kind+' bind raw CSV and column choices through commit, replay and reversal',async t=>{
  const f=await fixture(t),{a,b}=f,staff=await f.actor(a.tenantId,'staff'),key='mapped-'+kind;
  if(kind!=='organizations')await importOne(f,a,'people','seed-person',PEOPLE);
  if(kind==='relationships')await importOne(f,a,'organizations','seed-org',ORGANIZATIONS);
  const options=mappedOptions(mapping),before=await f.count(a.tenantId,'crm_import_source_mappings');
  const preview=await f.preview(a,kind,key,csv,options);
  assert.equal(preview.status,201,bodyForAssert(preview));
  const batch=preview.body.batch;
  assert.equal(batch.sourceSha256,digest(csv));
  assert.equal(batch.mappingSha256,digest(JSON.stringify(mapping)));
  assert.equal(batch.ignoredColumnCount,2);
  assert.equal(batch.insertedCount,1);
  assert.equal(batch.invalidCount,0);
  // Both ID columns carry the same value. Only the approved choice differs.
  const changed=mappedOptions({...mapping,externalKey:'Other ID'});
  await expectSafeRefusal(await f.preview(a,kind,key,csv,changed),[409]);
  await expectSafeRefusal(await f.commit(a,kind,key,csv,batch,changed),[409]);
  await expectSafeRefusal(await f.commit(b,kind,key,csv,batch,options),[404]);
  await expectSafeRefusal(await f.commit(staff,kind,key,csv,batch,options),[403]);
  assert.equal(await f.count(a.tenantId,table),0);
  assert.equal(await f.count(a.tenantId,'crm_import_source_mappings'),before);
  assert.equal(await f.count(a.tenantId,'party_events'),before);
  assert.equal(await f.count(b.tenantId,table),0);
  assert.deepEqual(await f.preview(a,kind,key,csv,options),preview);

  const commit=await f.commit(a,kind,key,csv,batch,options);
  assert.equal(commit.status,200,bodyForAssert(commit));
  assert.equal(commit.body.batch.status,'committed');
  assert.equal(commit.body.batch.mappingSha256,batch.mappingSha256);
  const reordered=mappedOptions(Object.fromEntries(Object.entries(mapping).reverse()));
  assert.deepEqual(await f.commit(a,kind,key,csv,batch,reordered),commit);
  await expectSafeRefusal(await f.commit(a,kind,key,csv,batch,changed),[409]);
  assert.equal(await f.count(a.tenantId,table),1);
  assert.equal(await f.count(a.tenantId,'crm_import_source_mappings'),before+1);
  assert.equal(await f.count(a.tenantId,'party_events'),before+1);
  const targets=()=>readRows(f,`SELECT m.external_key,coalesce(p.status,c.status,r.status) AS status,
   coalesce(p.version,c.version,r.version) AS version
   FROM crm_import_source_mappings m
   LEFT JOIN parties p ON p.tenant_id=m.tenant_id AND p.party_id=m.party_subject_id
   LEFT JOIN contact_points c ON c.tenant_id=m.tenant_id AND c.contact_id=m.contact_target_id
   LEFT JOIN relationships r ON r.tenant_id=m.tenant_id AND r.relationship_id=m.relationship_target_id
   WHERE m.tenant_id=$1 AND m.entity_type=$2 AND m.last_batch_id=$3`,[a.tenantId,kind,batch.batchId]);
  const external_key={organizations:'shared',contacts:'email-1',relationships:'rel-1'}[kind];
  assert.deepEqual(await targets(),[{external_key,status:'active',version:1}]);
  // New batches may switch between standard and selected headers for the same source key.
  const unchanged={insertedCount:0,updatedCount:0,unchangedCount:1};
  for(const [nextKey,body,selection] of [['fixed-'+kind,fixed],['remapped-'+kind,csv,changed]]){
   const next=await successfulPreview(f,a,kind,nextKey,body,unchanged,selection);
   assert.notEqual(next.batchId,batch.batchId);
   await successfulCommit(f,a,kind,nextKey,body,next,selection);
  }
  assert.deepEqual(await targets(),[{external_key,status:'active',version:1}]);
  assert.equal(await f.count(a.tenantId,'party_events'),before+1);
  const review=await requireReview(f,a,commit.body.batch);
  const applied=await applyBatch(f,a,batch,review.reviewedToken,'reverse-'+key);
  assert.equal(applied.status,200,bodyForAssert(applied));
  assert.equal(applied.body.reversal.reversedCount,1);
  const replay=await f.commit(a,kind,key,csv,batch,options);
  assert.deepEqual(replay.body.batch,{...commit.body.batch,reversal:applied.body.reversal});
  assert.equal(await f.count(a.tenantId,table),1);
  const status={organizations:'inactive',contacts:'retired',relationships:'ended'}[kind];
  assert.deepEqual(await targets(),[{external_key,status,version:2}]);
  assert.doesNotMatch(JSON.stringify([preview,commit,f.logs]),/ignored-private-note|CASEY@example\.invalid/i);
 });
}

test('production mapped imports refuse malformed choices before saving any batch',async t=>{
 const f=await fixture(t),{a}=f;
 // A valid fixed file must not silently fall back to the template on a bad header.
 await expectSafeRefusal(await f.preview(a,'organizations','bad-encoding',ORGANIZATIONS,{headers:{'X-Column-Mapping':'bad!'}}),[400]);
 for(const {kind,csv,mapping} of mappedImports){
  for(const invalid of [
   {...mapping,externalKey:'Missing header'},
   {...mapping,externalKey:Object.values(mapping)[1]},
   {...mapping,existingPartyId:'Other ID'}
  ])await expectSafeRefusal(await f.preview(a,kind,'invalid-'+kind,csv,mappedOptions(invalid)),[400]);
 }
 assert.deepEqual(await readRows(f,'SELECT batch_id FROM crm_import_batches WHERE tenant_id=$1',[a.tenantId]),[]);
 assert.equal(await f.count(a.tenantId,'crm_import_source_mappings'),0);
});

test('production mapped organizations resolve a stale external key without overwriting a manual edit',async t=>{
 const f=await fixture(t),{a,b}=f,{kind,csv,mapping}=mappedImports[0],options=mappedOptions(mapping);
 const preview=await f.preview(a,kind,'org-seed',csv,options);
 assert.equal(preview.status,201,bodyForAssert(preview));
 const committed=await f.commit(a,kind,'org-seed',csv,preview.body.batch,options);
 assert.equal(committed.status,200,bodyForAssert(committed));
 const [{party_id:partyId}]=await readRows(f,'SELECT party_id FROM organizations WHERE tenant_id=$1',[a.tenantId]);
 const edited=await f.request(a,'/api/crm/parties/'+partyId,{
  method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({displayName:'Reviewed local edit',expectedVersion:1})
 });
 assert.equal(edited.status,200,bodyForAssert(edited));
 await expectSafeRefusal(await f.preview(a,kind,'stale-mapped-org',csv,options),[409]);
 const review=actor=>f.request(actor,'/api/crm/imports/mappings/review',{
  body:csv,headers:{...options.headers,'Content-Type':'text/csv','X-Source-System':SOURCE,'X-Entity-Type':kind}
 });
 assert.deepEqual((await review(b)).body.conflicts,[]);
 const result=await review(a);
 assert.equal(result.status,200,bodyForAssert(result));
 assert.equal(result.body.mappingSha256,preview.body.batch.mappingSha256);
 assert.equal(result.body.conflicts.length,1);
 const {reviewedToken,...conflict}=result.body.conflicts[0];
 assert.deepEqual(conflict,{externalKey:'shared',targetSubjectId:partyId,mappingTargetVersion:1,currentTargetVersion:2});
 const reconciled=await post(f,a,'/api/crm/imports/mappings/reconcile',{reviewedToken,reason:'Reviewed local organization edit.'},{'X-Entity-Type':kind});
 assert.equal(reconciled.status,200,bodyForAssert(reconciled));
 const again=await f.preview(a,kind,'stale-mapped-org',csv,options);
 assert.equal(again.status,201,bodyForAssert(again));
 assert.equal(again.body.batch.unchangedCount,1);
 assert.deepEqual(await readRows(f,'SELECT display_name,version FROM parties WHERE tenant_id=$1',[a.tenantId]),[{display_name:'Reviewed local edit',version:2}]);
});

test('production mapped people ignore metadata changes, apply name corrections and require review for stale targets',async t=>{
 const f=await fixture(t),{a}=f,kind='people';
 const mapping={externalKey:'Source ID',displayName:'Name',firstName:'Given',lastName:'Family'},options=mappedOptions(mapping);
 const csv='Source ID,Family,Notes,Given,Name\r\nshared,Example,private-note-1,Casey,Casey Example\r\n';
 const seed=await successfulPreview(f,a,kind,'seed-names',csv,undefined,options);
 assert.equal(seed.ignoredColumnCount,1);
 assert.equal(seed.mappingSha256,digest(JSON.stringify(mapping)));
 await successfulCommit(f,a,kind,'seed-names',csv,seed,options);
 const targets=()=>readRows(f,`SELECT p.party_id,p.version,p.display_name,pe.first_name,pe.last_name,m.target_version,m.source_row_hash,m.last_batch_id
  FROM parties p JOIN people pe USING(tenant_id,party_id)
  JOIN crm_import_source_mappings m ON m.tenant_id=p.tenant_id AND m.target_subject_id=p.party_id
  WHERE p.tenant_id=$1 AND m.entity_type='people'`,[a.tenantId]);
 const before=await targets();
 assert.equal(before.length,1);
 const metadata=csv.replace('private-note-1','private-note-2');
 const unchanged=await successfulPreview(f,a,kind,'metadata-only',metadata,{insertedCount:0,updatedCount:0,unchangedCount:1},options);
 assert.notEqual(unchanged.sourceSha256,seed.sourceSha256);
 await successfulCommit(f,a,kind,'metadata-only',metadata,unchanged,options);
 assert.deepEqual(await targets(),before,'ignored cells must preserve the original party, source fingerprint and batch provenance');
 assert.equal(await f.count(a.tenantId,'party_events'),1);

 const corrected=metadata.replace(',Casey,',',Cassandra,');
 const update=await successfulPreview(f,a,kind,'correct-given-name',corrected,{insertedCount:0,updatedCount:1,unchangedCount:0},options);
 await successfulCommit(f,a,kind,'correct-given-name',corrected,update,options);
 const [after]=await targets();
 assert.notEqual(after.source_row_hash,before[0].source_row_hash);
 assert.deepEqual(after,{...before[0],version:2,target_version:2,first_name:'Cassandra',source_row_hash:after.source_row_hash,last_batch_id:update.batchId});
 assert.equal(await f.count(a.tenantId,'party_events'),2);

 // Even if all selected names match, a stale target version still requires review.
 const edit=await f.request(a,'/api/crm/parties/'+after.party_id,{
  method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({displayName:'Cass Example',expectedVersion:2})
 });
 assert.equal(edit.status,200,bodyForAssert(edit));
 const matching=corrected.replace('Casey Example','Cass Example');
 await expectSafeRefusal(await f.preview(a,kind,'stale-person',matching,options),[409]);
 const review=await f.request(a,'/api/crm/imports/mappings/review',{
  body:matching,headers:{...options.headers,'Content-Type':'text/csv','X-Source-System':SOURCE,'X-Entity-Type':kind}
 });
 assert.equal(review.status,200,bodyForAssert(review));
 assert.equal(review.body.mappingSha256,seed.mappingSha256);
 assert.equal(review.body.conflicts.length,1);
 const {reviewedToken,...conflict}=review.body.conflicts[0];
 assert.ok(reviewedToken);
 assert.deepEqual(conflict,{externalKey:'shared',targetSubjectId:after.party_id,mappingTargetVersion:2,currentTargetVersion:3});
});

test('production mapped people keep the original insert reversible after a notes-only reimport',async t=>{
 const f=await fixture(t),{a}=f,kind='people';
 const options=mappedOptions({externalKey:'ID',displayName:'Name',firstName:'Given',lastName:'Family'});
 const csv='ID,Name,Given,Family,Notes\nreversible,Lee Kim,Lee,Kim,first note\n';
 const initial=await successfulPreview(f,a,kind,'initial-notes',csv,undefined,options);
 const saved=await successfulCommit(f,a,kind,'initial-notes',csv,initial,options);
 const edited=csv.replace('first note','second note');
 const repeat=await successfulPreview(f,a,kind,'edited-notes',edited,{insertedCount:0,updatedCount:0,unchangedCount:1},options);
 await successfulCommit(f,a,kind,'edited-notes',edited,repeat,options);
 const review=await requireReview(f,a,saved);
 const result=await applyBatch(f,a,initial,review.reviewedToken,'reverse-original-notes');
 assert.equal(result.status,200,bodyForAssert(result));
 assert.equal(result.body.reversal.reversedCount,1);
 assert.deepEqual(await readRows(f,'SELECT status,version FROM parties WHERE tenant_id=$1',[a.tenantId]),[{status:'inactive',version:2}]);
});
