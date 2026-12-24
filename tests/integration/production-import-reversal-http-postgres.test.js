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
 async function count(tenantId,table){assert.ok(['parties','people','organizations','contact_points','relationships','crm_import_source_mappings','party_events','crm_import_reversals'].includes(table));return owner.withAdminSession(async session=>(await session.query(`SELECT count(*)::integer AS n FROM ${table} WHERE tenant_id=$1`,[tenantId])).rows[0].n);}
 return {a,b,actor,owner,tenantPool,modules,request,preview,commit,count,logs};
}
const bodyForAssert=result=>JSON.stringify(result.body);
async function successfulPreview(f,actor,kind,key,csv,expected={insertedCount:1,updatedCount:0,unchangedCount:0}){
 const r=await f.preview(actor,kind,key,csv);assert.equal(r.status,201,bodyForAssert(r));
 const batch=r.body.batch;assert.equal(batch.entityType,kind);assert.equal(batch.sourceSha256,digest(csv));assert.equal(batch.status,'previewed');assert.equal(batch.version,1);
 assert.equal(batch.rowCount,expected.insertedCount+expected.updatedCount+expected.unchangedCount);assert.equal(batch.validCount,batch.rowCount);assert.equal(batch.invalidCount,0);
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
 for(const denied of [staff,viewer,stale])await expectSafeRefusal(await reviewBatch(f,denied,batch),[403]);
 for(const denied of [null,unverified])await expectSafeRefusal(await reviewBatch(f,denied,batch),[401]);
 await expectSafeRefusal(await reviewBatch(f,a,batch,{'X-CSRF-Token':'bad'}),[403]);
 const reviewed=await requireReview(f,admin,batch),key='protected-reversal';
 await expectSafeRefusal(await applyBatch(f,b,batch,reviewed.reviewedToken,key),[404,409]);
 await expectSafeRefusal(await applyBatch(f,a,batch,reviewed.reviewedToken,key),[409,403]);
 for(const denied of [staff,viewer,stale])await expectSafeRefusal(await applyBatch(f,denied,batch,reviewed.reviewedToken,key),[403]);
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
