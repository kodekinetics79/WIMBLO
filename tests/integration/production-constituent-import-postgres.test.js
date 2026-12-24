import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createHash,randomUUID} from 'node:crypto';
import {applyMigrations,applicationRoleGrants,controlPlaneRoleGrants,createPostgresPool} from '../../server/persistence/index.js';
import {createControlRepository} from '../../server/production/controlRepository.js';
import {createSessionService} from '../../server/production/sessionService.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionApp} from '../../server/production/app.js';

// Actual PostgreSQL, production HTTP, real tenant/control roles and session checks.
// No external data: each case owns a random disposable loopback database and roles.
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

async function fixture(t){
 const parsed=new URL(BASE_URL);assert.equal(parsed.hostname,'127.0.0.1','refuse non-loopback integration database');assert.ok(['postgres:','postgresql:'].includes(parsed.protocol));assert.equal(parsed.search,'','connection option overrides are forbidden');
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
 const app=createProductionApp({config,tenantPool,controlPool,clock:CLOCK,log:entry=>logs.push(entry)});
 server=app.listen(0,'127.0.0.1');await once(server,'listening');const base=`http://127.0.0.1:${server.address().port}`;
 async function request(actor,path,{method='POST',body,headers={}}={}){
  const response=await fetch(base+path,{method,headers:{'X-Forwarded-Proto':'https',Origin:ORIGIN,...actor?.headers,...headers},body});
  return {status:response.status,body:await response.json()};
 }
 const importHeaders=(kind,key,source=SOURCE)=>({'Content-Type':'text/csv','X-Entity-Type':kind,'X-Source-System':source,'Idempotency-Key':key});
 const preview=(actor,kind,key,csv,options={})=>request(actor,'/api/crm/imports/preview',{body:csv,headers:{...importHeaders(kind,key,options.source),...options.headers}});
 const commit=(actor,kind,key,csv,batch,options={})=>request(actor,`/api/crm/imports/${batch.batchId}/commit`,{body:csv,headers:{...importHeaders(kind,key,options.source),'If-Match':String(batch.version),'X-Source-SHA256':batch.sourceSha256,...options.headers}});
 async function count(tenantId,table){assert.ok(['parties','people','organizations','contact_points','relationships','crm_import_source_mappings','party_events'].includes(table));return owner.withAdminSession(async session=>(await session.query(`SELECT count(*)::integer AS n FROM ${table} WHERE tenant_id=$1`,[tenantId])).rows[0].n);}
 return {a,b,actor,owner,tenantPool,modules,request,preview,commit,count,logs};
}
const bodyForAssert=result=>JSON.stringify(result.body);
async function successfulPreview(f,actor,kind,key,csv,expected={insertedCount:1,updatedCount:0,unchangedCount:0}){
 const r=await f.preview(actor,kind,key,csv);assert.equal(r.status,201,bodyForAssert(r));
 const batch=r.body.batch;assert.equal(batch.entityType,kind);assert.equal(batch.sourceSha256,digest(csv));assert.equal(batch.status,'previewed');assert.equal(batch.version,1);
 assert.equal(batch.rowCount,1);assert.equal(batch.validCount,1);assert.equal(batch.invalidCount,0);
 for(const [field,value] of Object.entries(expected))assert.equal(batch[field],value,field);
 return batch;
}
async function successfulCommit(f,actor,kind,key,csv,batch){
 const r=await f.commit(actor,kind,key,csv,batch);assert.equal(r.status,200,bodyForAssert(r));
 assert.equal(r.body.batch.status,'committed');assert.equal(r.body.batch.batchId,batch.batchId);assert.equal(r.body.batch.version,2);
 for(const field of ['rowCount','validCount','invalidCount','insertedCount','updatedCount','unchangedCount','entityType','sourceSha256'])assert.equal(r.body.batch[field],batch[field],field);
 return r.body.batch;
}
async function importOne(f,actor,kind,key,csv){const batch=await successfulPreview(f,actor,kind,key,csv);return {batch,result:await successfulCommit(f,actor,kind,key,csv,batch)};}
async function expectSafeRefusal(result,statuses=[400,409]){
 assert.ok(statuses.includes(result.status),`unexpected status ${result.status}`);
 assert.deepEqual(result.body,{error:'Request was refused.',code:'REQUEST_REFUSED'});
}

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
 for(const other of [staff,viewer,stale])await expectSafeRefusal(await f.preview(other,'organizations',key,csv),[403]);
 await expectSafeRefusal(await f.preview(unverified,'organizations',key,csv),[401]);
 await expectSafeRefusal(await f.preview(null,'organizations',key,csv),[401]);
 await expectSafeRefusal(await f.preview(a,'organizations',key,csv,{headers:{'X-CSRF-Token':'bad'}}),[403]);
 const batch=await successfulPreview(f,a,'organizations',key,csv);
 await expectSafeRefusal(await f.commit(b,'organizations',key,csv,batch),[404]);
 for(const other of [staff,viewer,stale])await expectSafeRefusal(await f.commit(other,'organizations',key,csv,batch),[403]);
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
