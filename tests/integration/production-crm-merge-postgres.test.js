import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {applyMigrations,applicationRoleGrants,createPostgresPool,createPostgresRepository,createTenantBackup,readBackupManifest,restoreTenantBackup,PERSISTENCE_CODES as C} from '../../server/persistence/index.js';
import {createCrmRepository} from '../../server/production/crmRepository.js';
import {createCrmDocumentRepository} from '../../server/production/crmDocumentRepository.js';
import {createCrmMergeService} from '../../server/production/crmMergeService.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createSensitiveAuditService} from '../../server/production/sensitiveAuditService.js';
import {runWithAuditSession} from '../../server/production/auditContext.js';

const baseValue=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const identifier=value=>{assert.match(value,/^[a-z_][a-z0-9_]{0,62}$/);return `"${value}"`;};
const reason='Reviewed these accidental duplicate records and confirmed the survivor';
const tables=['crm_party_profiles','parties','people','organizations','contact_points','relationships','crm_subjects','crm_tasks','crm_document_scans','object_metadata','fundraising_pledges','grant_applications','crm_party_merges','party_events','wimblo_platform.sensitive_audit'];
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};

async function fixture(t){
 const base=new URL(baseValue);assert.equal(base.hostname,'127.0.0.1');assert.equal(base.port,'57733');assert.equal(base.search,'');
 const stamp=`${process.pid}_${randomBytes(6).toString('hex')}`,ownerRole=`merge_o_${stamp}`,runtimeRole=`merge_t_${stamp}`;
 const databases=[`merge_source_${stamp}`,`merge_restore_${stamp}`],password=randomBytes(24).toString('hex');
 const admin=createPostgresPool({connectionString:base.toString(),max:1,acquireAttempts:1}),pools=[],roles=[],created=[];
 t.after(async()=>{
  const errors=[],attempt=async fn=>{try{await fn();}catch(error){errors.push(error);}};
  for(const pool of pools.reverse())await attempt(()=>pool.end());
  for(const database of created.reverse())await attempt(()=>admin.withAdminSession(s=>s.query(`DROP DATABASE ${identifier(database)} WITH (FORCE)`)));
  for(const role of roles.reverse())await attempt(()=>admin.withAdminSession(s=>s.query(`DROP ROLE ${identifier(role)}`)));
  await attempt(()=>admin.end());if(errors.length)throw new AggregateError(errors,'Merge fixture cleanup failed');
 });
 await admin.withAdminSession(async s=>{
  for(const [role,rls] of [[ownerRole,'BYPASSRLS'],[runtimeRole,'NOBYPASSRLS']]){
   await s.query(`CREATE ROLE ${identifier(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE ${rls} PASSWORD '${password}'`);roles.push(role);
  }
  for(const database of databases){await s.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(ownerRole)}`);created.push(database);}
 });
 const poolFor=(database,role)=>{const url=new URL(base);url.pathname=`/${database}`;url.username=role;url.password=password;
  const pool=createPostgresPool({connectionString:url.toString(),max:4,acquireAttempts:1});pools.push(pool);return pool;};
 const [owner,restoreOwner]=databases.map(database=>poolFor(database,ownerRole));
 for(const pool of [owner,restoreOwner])await pool.withAdminSession(async s=>{await applyMigrations(s);for(const grant of applicationRoleGrants(runtimeRole))await s.query(grant);});
 const tenantPool=poolFor(databases[0],runtimeRole),restoreTenantPool=poolFor(databases[1],runtimeRole);
 let instant=Date.now();const clock=()=>new Date(instant),auditService=createSensitiveAuditService({tenantPool,clock});
 const moduleService=createModuleService({tenantPool}),repository=createCrmRepository({tenantPool,auditService,clock});
 const reviewSecret=randomBytes(48).toString('hex'),service=createCrmMergeService({tenantPool,moduleService,auditService,reviewSecret,clock});
 const world=async()=>{
  const tenantId=randomUUID(),identityId=randomUUID(),otherId=randomUUID(),viewerId=randomUUID();
  await owner.withAdminSession(async s=>{
   await s.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Merge fixture','north-america','us-east-1','us-east-1')",[tenantId]);
   for(const [id,role] of [[identityId,'owner'],[otherId,'owner'],[viewerId,'viewer']]){
    await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Merge actor','fixture')",[id,`${id}@example.invalid`]);
    await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,$4,'active')",[randomUUID(),tenantId,id,role]);
   }
  });
  const context=(actor=identityId,role='owner')=>({tenantId,identityId:actor,tenant:{status:'active'},membership:{status:'active',role,version:1}});
  const input=(actor=identityId,role='owner')=>({tenantId,actorIdentityId:actor,actorRole:role,auditSession:context(actor,role)});
  const run=(fn,actor=identityId,role='owner')=>runWithAuditSession(context(actor,role),fn);
  await run(()=>moduleService.enable({tenantId,code:'core',expectedVersion:0,reason:'Verify typed duplicate and merge behavior',actorIdentityId:identityId}));
  const person=(name='Merge Person')=>run(()=>repository.createPerson({...input(),displayName:name,firstName:'Merge',lastName:'Person'}));
  const organization=(name='Merge Organization')=>run(()=>repository.createOrganization({...input(),displayName:name,legalName:name}));
  const pair=async()=>{const source=await person(),target=await person();return {source,target};};
  const preview=({source,target},extra={})=>run(()=>service.preview({...input(),sourcePartyId:source.partyId,targetPartyId:target.partyId,sourceVersion:source.version,targetVersion:target.version,...extra}));
  const commit=(review,idempotencyKey=randomUUID(),extra={})=>run(()=>service.commit({...input(),reviewedToken:review.reviewedToken,reason,idempotencyKey,...extra}));
  return {tenantId,identityId,otherId,viewerId,context,input,run,person,organization,pair,preview,commit};
 };
 const snapshot=tenantId=>owner.withAdminSession(async s=>{const result={};for(const table of tables)result[table]=(await s.query(`SELECT to_jsonb(r) AS row FROM ${table} r WHERE tenant_id=$1 ORDER BY to_jsonb(r)::text`,[tenantId])).rows.map(row=>row.row);return result;});
 const waitBlocked=async fragment=>{
  const until=Date.now()+5000;
  while(Date.now()<until){
   const {rows:[row]}=await admin.withAdminSession(s=>s.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=$1 AND usename=$2 AND position($3 in query)>0 AND cardinality(pg_blocking_pids(pid))>0) AS waiting",[databases[0],runtimeRole,fragment]));
   if(row.waiting)return;await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.fail(`No actual PostgreSQL lock wait observed for ${fragment}`);
 };
 return {owner,restoreOwner,tenantPool,restoreTenantPool,moduleService,repository,service,auditService,reviewSecret,clock,advance:ms=>{instant+=ms;},world,snapshot,waitBlocked};
}

test('typed merge preserves identities, transaction boundaries, isolation and recovery in PostgreSQL',async t=>{
 const f=await fixture(t);
 await t.test('generic status cannot manufacture a merge or reactivate a retained source',async()=>{
  const w=await f.world(),pair=await w.pair();
  await assert.rejects(()=>w.run(()=>f.repository.createPerson({...w.input(),displayName:'Invalid merged',firstName:'Invalid',lastName:'Merged',status:'merged'})));
  await assert.rejects(()=>w.run(()=>f.repository.updateParty({...w.input(),partyId:pair.source.partyId,status:'merged',expectedVersion:1})));
  await assert.rejects(()=>f.tenantPool.withTransaction(w.tenantId,s=>s.query("UPDATE parties SET status='merged' WHERE tenant_id=$1 AND party_id=$2",[w.tenantId,pair.source.partyId])));
  const review=await w.preview(pair);assert.equal(review.eligible,true);const receipt=await w.commit(review);
  assert.equal(receipt.source.status,'merged');assert.equal(receipt.target.status,'active');
  await assert.rejects(()=>w.run(()=>f.repository.updateParty({...w.input(),partyId:pair.source.partyId,status:'active',expectedVersion:2})));
  assert.equal((await f.repository.getParty(w.tenantId,pair.source.partyId)).status,'merged');
 });
 await t.test('exact concurrent replay creates one lineage receipt and preserves original subtype data',async()=>{
  const w=await f.world(),pair=await w.pair(),before=await f.snapshot(w.tenantId),review=await w.preview(pair),key=randomUUID();
  assert.equal(review.eligible,true);const receipts=await Promise.all([w.commit(review,key),w.commit(review,key)]);
  const first=receipts.find(value=>!value.replayed),replay=receipts.find(value=>value.replayed);
  assert.ok(first);assert.deepEqual(replay,{...first,replayed:true});
  const after=await f.snapshot(w.tenantId);assert.equal(after.crm_party_merges.length,1);assert.equal(after.parties.length,2);
  assert.deepEqual(after.people,before.people);assert.ok(after.parties.every(row=>row.version===2));assert.ok(after.crm_subjects.every(row=>row.version===2));
  assert.equal(after.crm_party_merges[0].actor_identity_id,w.identityId);assert.equal(after.crm_party_merges[0].reason,reason);
  for(const row of before.party_events)assert.ok(after.party_events.some(saved=>saved.event_id===row.event_id));
  const lineage=await w.run(()=>f.service.lineage({...w.input(),partyId:pair.source.partyId}));assert.equal(lineage.target.partyId,pair.target.partyId);assert.equal(lineage.unresolved,false);assert.deepEqual(lineage.merge,first.merge);
  f.advance(16*60_000);assert.deepEqual(await w.commit(review,key),replay);
  await assert.rejects(()=>w.commit(review,key,{reason:'A different reason must not reuse the committed request'}));
  await assert.rejects(()=>w.commit(review,randomUUID()));assert.deepEqual(await f.snapshot(w.tenantId),after);
 });
 await t.test('new references and subtype changes stale the reviewed pair without partial mutation',async()=>{
  for(const change of ['contact','subtype']){
   const w=await f.world(),pair=await w.pair(),review=await w.preview(pair);
   if(change==='contact')await w.run(()=>f.repository.createContact({...w.input(),partyId:pair.source.partyId,type:'email',value:`${randomUUID()}@example.invalid`}));
   else await f.tenantPool.withTransaction(w.tenantId,s=>s.query('UPDATE people SET first_name=$3 WHERE tenant_id=$1 AND party_id=$2',[w.tenantId,pair.target.partyId,'Changed after preview']));
   const before=await f.snapshot(w.tenantId);await assert.rejects(()=>w.commit(review));assert.deepEqual(await f.snapshot(w.tenantId),before);
  }
 });
 await t.test('a reference writer that wins the shared gate makes the waiting merge stale',async()=>{
  const w=await f.world(),pair=await w.pair(),review=await w.preview(pair),ready=deferred(),release=deferred(),email=`${randomUUID()}@example.invalid`;
  const held=f.tenantPool.withTransaction(w.tenantId,async s=>{
   await s.query('SELECT public.wimblo_crm_write_gate()');ready.resolve();await release.promise;
   await s.query("INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value) VALUES($1,$2,$3,'email',$4,$4)",[w.tenantId,randomUUID(),pair.source.partyId,email]);
  });
  let pending;
  try{await Promise.race([ready.promise,held.then(()=>assert.fail('Reference transaction finished before its gate checkpoint'))]);pending=w.commit(review).then(value=>({value}),error=>({error}));await f.waitBlocked('wimblo_crm_write_gate');}
  finally{release.resolve();await Promise.allSettled([held,...(pending?[pending]:[])]);}
  await held;
  const outcome=await pending;assert.ok(outcome.error);assert.equal(outcome.error.status,409);
  const saved=await f.snapshot(w.tenantId);assert.equal(saved.contact_points.length,1);assert.equal(saved.crm_party_merges.length,0);assert.ok(saved.parties.every(row=>row.version===1&&row.status==='active'));
 });
 await t.test('a raw reference writer waiting behind the merge rechecks terminal state after the lock wait',async()=>{
  const w=await f.world(),pair=await w.pair(),review=await w.preview(pair),ready=deferred(),release=deferred();
  const interceptedPool={withTransaction:(tenant,fn)=>f.tenantPool.withTransaction(tenant,s=>fn({query:async(sql,values)=>{
   if(sql.includes('/*merge:commit*/')){ready.resolve();await release.promise;}
   return s.query(sql,values);
  }}))};
  const service=createCrmMergeService({tenantPool:interceptedPool,moduleService:f.moduleService,auditService:f.auditService,reviewSecret:f.reviewSecret,clock:f.clock});
  const pending=w.run(()=>service.commit({...w.input(),reviewedToken:review.reviewedToken,reason,idempotencyKey:randomUUID()})).then(value=>({value}),error=>({error}));
  let reference;
  try{
   await Promise.race([ready.promise,pending.then(outcome=>{if(outcome.error)throw outcome.error;assert.fail('Merge finished before its commit checkpoint');})]);
   reference=f.tenantPool.withTenantSession(w.tenantId,s=>s.query("/*merge-test:late-reference*/ INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value) VALUES($1,$2,$3,'email',$4,$4)",[w.tenantId,randomUUID(),pair.source.partyId,`${randomUUID()}@example.invalid`])).then(value=>({value}),error=>({error}));
   await f.waitBlocked('/*merge-test:late-reference*/');
  }finally{release.resolve();await Promise.allSettled([pending,...(reference?[reference]:[])]);}
  const merged=await pending,refused=await reference;assert.ifError(merged.error);assert.equal(refused.error?.status,409);assert.equal(refused.error?.detail?.pgCode,'23505');assert.match(refused.error.message,/Retained merged identity/);
  const saved=await f.snapshot(w.tenantId);assert.equal(saved.crm_party_merges.length,1);assert.equal(saved.contact_points.length,0);
  assert.equal(saved.parties.find(row=>row.party_id===pair.source.partyId).status,'merged');
 });
 await t.test('document scan takes the writer gate before its subject lock and blocks a waiting merge',async()=>{
  const w=await f.world(),pair=await w.pair(),objectId=randomUUID(),ready=deferred(),release=deferred();
  await f.tenantPool.withTransaction(w.tenantId,s=>s.query(`INSERT INTO object_metadata(tenant_id,object_id,revision,object_key,provider,bucket,namespace,region,residency_profile,custody,content_type,size_bytes,sha256,ciphertext_sha256,encryption_algorithm,encryption_key_id,state) VALUES($1,$2,1,$2,'memory','merge-fixture','merge-fixture','us-east-1','north-america','application-managed-key','text/plain',10,$3,$3,'AES-256-GCM','fixture','staged')`,[w.tenantId,objectId,'a'.repeat(64)]));
  const review=await w.preview(pair),intercepted={withTransaction:(tenant,fn)=>f.tenantPool.withTransaction(tenant,s=>fn({query:async(sql,values)=>{
   const result=await s.query(sql,values);
   if(sql.startsWith('SELECT subject_type,version,')&&sql.includes('FROM crm_subjects')&&sql.endsWith(' FOR SHARE')){ready.resolve();await release.promise;}
   return result;
  }}))};
  const documents=createCrmDocumentRepository({tenantPool:intercepted,auditService:f.auditService});
  const scan=w.run(()=>documents.recordScan({...w.input(),subjectId:pair.source.partyId,object:{objectId,revision:1,sha256:'a'.repeat(64)},fileName:'Pending custody.txt',status:'pending',engine:null})).then(value=>({value}),error=>({error}));
  let merge;
  try{
   await Promise.race([ready.promise,scan.then(outcome=>{if(outcome.error)throw outcome.error;assert.fail('Scan finished before subject-lock checkpoint');})]);
   merge=w.commit(review).then(value=>({value}),error=>({error}));await f.waitBlocked('wimblo_crm_write_gate');
  }finally{release.resolve();await Promise.allSettled([scan,...(merge?[merge]:[])]);}
  assert.ifError((await scan).error);assert.equal((await merge).error?.status,409);
  const saved=await f.snapshot(w.tenantId);assert.equal(saved.crm_document_scans.length,1);assert.equal(saved.crm_document_scans[0].status,'pending');assert.equal(saved.crm_party_merges.length,0);assert.ok(saved.parties.every(row=>row.status==='active'&&row.version===1));
  assert.equal((await w.preview(pair)).eligible,false);
 });
 await t.test('a profile on either party blocks a reviewed merge and cannot be added after a merge',async()=>{
  const w=await f.world();
  const addProfile=id=>f.tenantPool.withTransaction(w.tenantId,async session=>{
   await session.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[w.identityId]);
   await session.query("INSERT INTO crm_party_profiles(tenant_id,party_id,tags,updated_by_identity_id) VALUES($1,$2,ARRAY['Retained'],$3)",[w.tenantId,id,w.identityId]);
  });
  for(const side of ['source','target']){
   const pair=await w.pair(),review=await w.preview(pair);assert.equal(review.eligible,true);
   await addProfile(pair[side].partyId);
   const before=await f.snapshot(w.tenantId);
   assert.equal((await w.preview(pair)).eligible,false);
   await assert.rejects(()=>w.commit(review),error=>error.status===409);
   assert.deepEqual(await f.snapshot(w.tenantId),before);
  }
  const merged=await w.pair();await w.commit(await w.preview(merged));
  await assert.rejects(()=>addProfile(merged.source.partyId),error=>error.detail?.pgCode==='23505');
 });
 await t.test('referenced records remain blocked with no restricted dependency details',async()=>{
  const w=await f.world(),pair=await w.pair();
  await w.run(()=>f.repository.createContact({...w.input(),partyId:pair.source.partyId,type:'email',value:`${randomUUID()}@example.invalid`}));
  const before=await f.snapshot(w.tenantId),review=await w.preview(pair);assert.equal(review.eligible,false);assert.equal(review.reviewedToken,null);
  assert.ok(review.blockers.length);assert.doesNotMatch(JSON.stringify(review.blockers),/contact_id|document_id|gift_id|grant_id|count|@example/);
  assert.deepEqual(await f.snapshot(w.tenantId),before);
 });
 await t.test('retired, ended and disabled-module references block either participant without disclosing details',async()=>{
  for(const category of ['retired-contact','ended-relationship','cancelled-pledge','prospect-grant'])for(const side of ['source','target']){
   const w=await f.world(),pair=category==='prospect-grant'?{source:await w.organization(),target:await w.organization()}:await w.pair(),partyId=pair[side].partyId;
   assert.equal((await w.preview(pair)).eligible,true);
   await f.tenantPool.withTransaction(w.tenantId,async session=>{
    if(['cancelled-pledge','prospect-grant'].includes(category))await session.query("INSERT INTO fundraising_settings(tenant_id,base_currency) VALUES($1,'USD')",[w.tenantId]);
    if(category==='retired-contact')await session.query("INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value,status) VALUES($1,$2,$3,'email','retained@example.invalid','retained@example.invalid','retired')",[w.tenantId,randomUUID(),partyId]);
    if(category==='ended-relationship')await session.query("INSERT INTO relationships(tenant_id,relationship_id,from_party_id,to_party_id,type,status,effective_from,effective_to) VALUES($1,$2,$3,$4,'partner','ended','2026-01-01','2026-02-01')",[w.tenantId,randomUUID(),partyId,pair[side==='source'?'target':'source'].partyId]);
    if(category==='cancelled-pledge')await session.query("INSERT INTO fundraising_pledges(tenant_id,pledge_id,party_id,name,amount_cents,currency,start_date,installments,frequency,status,created_by_identity_id) VALUES($1,$2,$3,'Retained pledge',1000,'USD','2026-01-01',1,'monthly','cancelled',$4)",[w.tenantId,randomUUID(),partyId,w.identityId]);
    if(category==='prospect-grant')await session.query("INSERT INTO grant_applications(tenant_id,grant_id,funder_party_id,name,currency,requested_cents,application_deadline,created_by_identity_id) VALUES($1,$2,$3,'Retained grant','USD',1000,'2027-01-01',$4)",[w.tenantId,randomUUID(),partyId,w.identityId]);
   });
   const before=await f.snapshot(w.tenantId),review=await w.preview(pair);
   assert.equal(review.eligible,false,`${category}: ${side}`);assert.equal(review.reviewedToken,null);assert.deepEqual(review.blockers,[{code:'MERGE_UNAVAILABLE',message:'Merge unavailable; additional review is required.'}]);
   assert.deepEqual(await f.snapshot(w.tenantId),before);
  }
 });
 await t.test('legacy merged rows without lineage stay unresolved and cannot be reactivated',async()=>{
  const w=await f.world(),pair=await w.pair();
  await f.owner.withTransaction(w.tenantId,async session=>{
   await session.query('ALTER TABLE parties DISABLE TRIGGER crm_merge_party_guard');
   await session.query("UPDATE parties SET status='merged',version=version+1 WHERE tenant_id=$1 AND party_id=$2",[w.tenantId,pair.source.partyId]);
   await session.query('ALTER TABLE parties ENABLE TRIGGER crm_merge_party_guard');
  });
  const before=await f.snapshot(w.tenantId),lineage=await w.run(()=>f.service.lineage({...w.input(),partyId:pair.source.partyId}));
  assert.deepEqual(lineage,{merge:null,target:null,unresolved:true});
  await assert.rejects(()=>w.run(()=>f.repository.updateParty({...w.input(),partyId:pair.source.partyId,status:'active',expectedVersion:2})));
  assert.deepEqual(await f.snapshot(w.tenantId),before);
 });
 await t.test('opposite merges have one winner and audit insertion failure rolls back everything',async()=>{
  const w=await f.world(),pair=await w.pair(),forward=await w.preview(pair),reverse=await w.preview({source:pair.target,target:pair.source});
  const outcomes=await Promise.allSettled([w.commit(forward),w.commit(reverse)]);assert.equal(outcomes.filter(value=>value.status==='fulfilled').length,1);
  assert.equal((await f.snapshot(w.tenantId)).crm_party_merges.length,1);
  const next=await f.world(),nextPair=await next.pair(),review=await next.preview(nextPair),before=await f.snapshot(next.tenantId);
  await f.owner.withAdminSession(async s=>{
   await s.query("CREATE FUNCTION merge_test_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Synthetic merge audit unavailable'; END $$");
   await s.query('CREATE TRIGGER merge_test_audit_failure BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION merge_test_audit_failure()');
  });
  try{await assert.rejects(()=>next.commit(review),error=>/Synthetic merge audit unavailable/.test(error.message));assert.deepEqual(await f.snapshot(next.tenantId),before);}
  finally{await f.owner.withAdminSession(async s=>{await s.query('DROP TRIGGER merge_test_audit_failure ON wimblo_platform.sensitive_audit');await s.query('DROP FUNCTION merge_test_audit_failure()');});}
 });
 await t.test('tenant crossing, other actor, viewer and revoked membership never alter or disclose lineage',async()=>{
  const w=await f.world(),foreign=await f.world(),pair=await w.pair(),review=await w.preview(pair),key=randomUUID();
  const before=await f.snapshot(w.tenantId),foreignBefore=await f.snapshot(foreign.tenantId);
  for(const [actor,role] of [[w.otherId,'owner'],[w.viewerId,'viewer']])await assert.rejects(()=>w.run(()=>f.service.commit({...w.input(actor,role),reviewedToken:review.reviewedToken,reason,idempotencyKey:key}),actor,role));
  await assert.rejects(()=>foreign.run(()=>f.service.commit({...foreign.input(),reviewedToken:review.reviewedToken,reason,idempotencyKey:key})));
  assert.deepEqual(await f.snapshot(w.tenantId),before);assert.deepEqual(await f.snapshot(foreign.tenantId),foreignBefore);
  await w.commit(review,key);const committed=await f.snapshot(w.tenantId);
  await f.owner.withAdminSession(s=>s.query("UPDATE wimblo_platform.memberships SET status='suspended',version=version+1 WHERE tenant_id=$1 AND identity_id=$2",[w.tenantId,w.identityId]));
  await assert.rejects(()=>w.commit(review,key));assert.deepEqual(await f.snapshot(w.tenantId),committed);
 });
 await t.test('direct guarded SQL rejects forged reviews, revoked actors and suspended Core',async()=>{
  const raw=(w,review)=>f.tenantPool.withTransaction(w.tenantId,async session=>{
   await session.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[w.identityId]);
   return session.query('SELECT public.wimblo_crm_merge_commit($1,$2::jsonb,$3,$4,$5,$6)',[randomUUID(),JSON.stringify(review),reason,randomUUID(),'a'.repeat(64),'b'.repeat(64)]);
  });
  for(const scenario of ['forged-review','revoked-actor','suspended-core']){
   const w=await f.world(),pair=await w.pair();
   const review=await w.run(()=>f.tenantPool.withTransaction(w.tenantId,async session=>{
    await f.auditService.assertActor(session,w.tenantId,w.identityId,w.context());
    return (await session.query('SELECT public.wimblo_crm_merge_review($1,$2) AS review',[pair.source.partyId,pair.target.partyId])).rows[0].review;
   }));assert.equal(review.eligible,true);
   if(scenario==='forged-review')review.source_snapshot.party.display_name='Forged snapshot';
   if(scenario==='revoked-actor')await f.owner.withAdminSession(s=>s.query("UPDATE wimblo_platform.memberships SET status='suspended',version=version+1 WHERE tenant_id=$1 AND identity_id=$2",[w.tenantId,w.identityId]));
   if(scenario==='suspended-core')await f.owner.withTransaction(w.tenantId,s=>s.query("UPDATE wimblo_platform.tenant_modules SET state='suspended',version=version+1 WHERE tenant_id=$1 AND module_key='core'",[w.tenantId]));
   const before=await f.snapshot(w.tenantId);
   await assert.rejects(()=>raw(w,review),error=>error.status===(scenario==='forged-review'?409:403),scenario);
   assert.deepEqual(await f.snapshot(w.tenantId),before);
  }
 });
 await t.test('runtime cannot mutate lineage, source subtype or create a new source reference',async()=>{
  const w=await f.world(),pair=await w.pair(),review=await w.preview(pair);await w.commit(review);const before=await f.snapshot(w.tenantId);
  await assert.rejects(()=>f.tenantPool.withTransaction(w.tenantId,s=>s.query('SELECT public.wimblo_crm_merge_validate_restore()')),error=>error.status===403&&error.detail?.pgCode==='42501');
  await assert.rejects(()=>f.tenantPool.withTransaction(w.tenantId,s=>s.query('INSERT INTO crm_party_merges SELECT * FROM crm_party_merges WHERE tenant_id=$1',[w.tenantId])),error=>error.status===403&&error.detail?.pgCode==='42501');
  for(const sql of ["UPDATE crm_party_merges SET reason='forged reason' WHERE tenant_id=$1",'DELETE FROM crm_party_merges WHERE tenant_id=$1','TRUNCATE crm_party_merges'])await assert.rejects(()=>f.tenantPool.withTransaction(w.tenantId,s=>s.query(sql,sql.includes('$1')?[w.tenantId]:[])));
  await assert.rejects(()=>f.tenantPool.withTransaction(w.tenantId,s=>s.query('UPDATE people SET first_name=$3 WHERE tenant_id=$1 AND party_id=$2',[w.tenantId,pair.source.partyId,'Forged'])));
  await assert.rejects(()=>w.run(()=>f.repository.createContact({...w.input(),partyId:pair.source.partyId,type:'email',value:`${randomUUID()}@example.invalid`})));
  await assert.rejects(()=>w.run(()=>f.repository.createTask({...w.input(),subjectId:pair.source.partyId,title:'Forbidden source task',ownerIdentityId:w.identityId})));
  assert.deepEqual(await f.snapshot(w.tenantId),before);
 });
 await t.test('a merge between export and digest cannot split a backup across revisions',async()=>{
  const w=await f.world(),pair=await w.pair(),review=await w.preview(pair);
  const source=await createPostgresRepository({pool:f.tenantPool,tenantId:w.tenantId,ensureTenant:false});
  const before=await source.snapshotDigest(),encryptionKey=randomBytes(32).toString('hex');
  const repository={...source,exportTenant:async()=>{
   const dump=await source.exportTenant();
   await w.commit(review);
   return dump;
  }};
  const backup=await createTenantBackup({repository,encryptionKey});
  assert.equal(readBackupManifest({archive:backup.archive,encryptionKey}).dump.tenantData.crm_party_merges.length,0);
  assert.deepEqual(backup.manifest.digest,before);
  assert.equal((await source.exportTenant()).tenantData.crm_party_merges.length,1);
 });
 for(const table of ['people','organizations','crm_subjects'])await t.test('survivor identity stays fixed in '+table,async()=>{
  const w=await f.world(),create=table==='organizations'?w.organization:w.person;
  const pair={source:await create(),target:await create()};
  await w.commit(await w.preview(pair));
  const other=randomUUID(),column=table==='crm_subjects'?'subject_id':'party_id';
  await f.owner.withTransaction(w.tenantId,s=>s.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,$3,'New identity')",[w.tenantId,other,pair.target.partyType]));
  await assert.rejects(()=>f.tenantPool.withTransaction(w.tenantId,s=>s.query(
   'UPDATE '+table+' SET '+column+'=$3 WHERE tenant_id=$1 AND party_id=$2',[w.tenantId,pair.target.partyId,other])),error=>error.detail?.pgCode==='23505'&&/survivor identity/i.test(error.message));
 });
 await t.test('unknown incoming party references in any schema fail eligibility closed',async()=>{
  const w=await f.world(),pair=await w.pair();
  for(const table of ['public.merge_unreviewed_reference','wimblo_platform.merge_unreviewed_reference']){
   assert.equal((await w.preview(pair)).eligible,true);
   await f.owner.withAdminSession(s=>s.query(`CREATE TABLE ${table}(tenant_id uuid NOT NULL,party_id uuid NOT NULL,FOREIGN KEY(tenant_id,party_id) REFERENCES public.parties(tenant_id,party_id))`));
   try{const result=await w.preview(pair);assert.equal(result.eligible,false);assert.equal(result.reviewedToken,null);assert.deepEqual(result.blockers,[{code:'MERGE_UNAVAILABLE',message:'Merge unavailable; additional review is required.'}]);}
   finally{await f.owner.withAdminSession(s=>s.query(`DROP TABLE ${table}`));}
   assert.equal((await w.preview(pair)).eligible,true);
  }
 });
 await t.test('nonempty lineage survives encrypted owner restore with exact snapshots and post-restore guards',async()=>{
  const w=await f.world(),pair=await w.pair(),review=await w.preview(pair),key=randomUUID(),receipt=await w.commit(review,key);
  await w.run(()=>f.repository.updateParty({...w.input(),partyId:pair.target.partyId,displayName:'Survivor edited after merge',expectedVersion:receipt.target.version}));
  const currentLineage=await w.run(()=>f.service.lineage({...w.input(),partyId:pair.source.partyId}));assert.equal(currentLineage.target.version,3);
  const legacy=await w.person('Retained legacy without a receipt');
  await w.run(()=>f.repository.createContact({...w.input(),partyId:legacy.partyId,type:'email',value:'legacy-retained@example.invalid'}));
  await f.owner.withTransaction(w.tenantId,async session=>{
   await session.query('ALTER TABLE parties DISABLE TRIGGER crm_merge_party_guard');
   await session.query("UPDATE parties SET status='merged',version=version+1 WHERE tenant_id=$1 AND party_id=$2",[w.tenantId,legacy.partyId]);
   await session.query('ALTER TABLE parties ENABLE TRIGGER crm_merge_party_guard');
  });
  const source=await createPostgresRepository({pool:f.tenantPool,tenantId:w.tenantId,ensureTenant:false});
  const encryptionKey=randomBytes(32).toString('hex'),backup=await createTenantBackup({repository:source,encryptionKey});
  const {dump}=readBackupManifest({archive:backup.archive,encryptionKey});assert.equal(dump.tenantData.crm_party_merges.length,1);
  const control=await f.owner.withAdminSession(async s=>({tenant:(await s.query('SELECT * FROM tenants WHERE tenant_id=$1',[w.tenantId])).rows[0],identities:(await s.query('SELECT * FROM wimblo_platform.global_identities WHERE identity_id=ANY($1::uuid[])',[[w.identityId,w.otherId,w.viewerId]])).rows,memberships:(await s.query('SELECT * FROM wimblo_platform.memberships WHERE tenant_id=$1',[w.tenantId])).rows}));
  await f.restoreOwner.withAdminSession(async s=>{
   for(const [table,rows] of [['tenants',[control.tenant]],['wimblo_platform.global_identities',control.identities],['wimblo_platform.memberships',control.memberships]])for(const row of rows){
    const columns=Object.keys(row);await s.query(`INSERT INTO ${table}(${columns.map(identifier).join(',')}) VALUES(${columns.map((_,i)=>`$${i+1}`).join(',')})`,columns.map(column=>row[column]));
   }
  });
  const restorePool={...f.restoreOwner,withTransaction:(tenant,fn)=>f.restoreOwner.withTransaction(tenant,async session=>{await session.query("SET LOCAL TIME ZONE 'Pacific/Auckland'");return fn(session);})};
  const targetRepository=await createPostgresRepository({pool:restorePool,tenantId:w.tenantId,ensureTenant:false,requireRowLevelSecurity:false,allowOwnerRestore:true});
  const baselineGuards=await f.restoreOwner.withAdminSession(async s=>(await s.query("SELECT tgrelid::regclass::text AS relation,tgname,tgenabled FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1,2")).rows);
  for(const corruption of ['snapshot-identity','missing-survivor-subtype','source-reference','missing-audit','missing-ledger','events-only','audit-only']){
   const damaged=structuredClone(dump);
   if(corruption==='snapshot-identity')damaged.tenantData.crm_party_merges[0].source_snapshot.party.party_id=randomUUID();
   if(corruption==='missing-survivor-subtype')damaged.tenantData.people=damaged.tenantData.people.filter(row=>row.party_id!==pair.target.partyId);
   if(corruption==='source-reference')damaged.tenantData.contact_points.push({tenant_id:w.tenantId,contact_id:randomUUID(),party_id:pair.source.partyId,type:'email',normalized_value:'forged@example.invalid',display_value:'forged@example.invalid'});
   if(corruption==='missing-audit')damaged.tenantData['wimblo_platform.sensitive_audit']=damaged.tenantData['wimblo_platform.sensitive_audit'].filter(row=>row.action!=='party.merge.committed');
   if(['missing-ledger','events-only','audit-only'].includes(corruption))damaged.tenantData.crm_party_merges=[];
   if(corruption==='events-only')damaged.tenantData['wimblo_platform.sensitive_audit']=damaged.tenantData['wimblo_platform.sensitive_audit'].filter(row=>row.action!=='party.merge.committed');
   if(corruption==='audit-only')damaged.tenantData.party_events=damaged.tenantData.party_events.filter(row=>!['party.merged','party.merge_received'].includes(row.action));
   await assert.rejects(()=>targetRepository.importTenant(damaged),error=>error.detail?.pgCode==='23514'&&/Restored merge/.test(error.message),corruption);
   const remaining=await targetRepository.exportTenant();for(const [table,rows] of Object.entries(remaining.tenantData))assert.equal(rows.length,0,`${corruption}: ${table} rolled back`);
   assert.deepEqual(await f.restoreOwner.withAdminSession(async s=>(await s.query("SELECT tgrelid::regclass::text AS relation,tgname,tgenabled FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1,2")).rows),baselineGuards);
  }
  const restored=await restoreTenantBackup({archive:backup.archive,encryptionKey,expectedTenantId:w.tenantId,closeTarget:false,
   validateControlPlanePrerequisites:async required=>f.restoreOwner.withAdminSession(async s=>({
    identityIds:(await s.query('SELECT identity_id FROM wimblo_platform.global_identities WHERE identity_id=ANY($1::uuid[])',[required.identityIds])).rows.map(row=>row.identity_id),
    membershipIdentityIds:(await s.query('SELECT identity_id FROM wimblo_platform.memberships WHERE tenant_id=$1 AND identity_id=ANY($2::uuid[])',[w.tenantId,required.membershipIdentityIds])).rows.map(row=>row.identity_id)
   })),
   createTargetRepository:async()=>targetRepository});
  assert.ok(restored.verification.comparisons.every(value=>value.equal));
  const restoredDump=await restored.repository.exportTenant();assert.deepEqual(restoredDump.tenantData.crm_party_merges,dump.tenantData.crm_party_merges);
  assert.deepEqual(restoredDump.tenantData['wimblo_platform.sensitive_audit'],dump.tenantData['wimblo_platform.sensitive_audit']);
  await assert.rejects(()=>f.restoreTenantPool.withTransaction(w.tenantId,s=>s.query('DELETE FROM crm_party_merges WHERE tenant_id=$1',[w.tenantId])));
  assert.equal(restoredDump.tenantData.crm_party_merges[0].merge_id,receipt.merge.mergeId);
  const restoredService=createCrmMergeService({tenantPool:f.restoreTenantPool,moduleService:createModuleService({tenantPool:f.restoreTenantPool}),auditService:createSensitiveAuditService({tenantPool:f.restoreTenantPool}),reviewSecret:f.reviewSecret,clock:f.clock});
  const replay=await w.run(()=>restoredService.commit({...w.input(),reviewedToken:review.reviewedToken,reason,idempotencyKey:key}));
  assert.equal(replay.merge.mergeId,receipt.merge.mergeId);assert.equal(replay.replayed,true);
  assert.deepEqual(await w.run(()=>restoredService.lineage({...w.input(),partyId:legacy.partyId})),{merge:null,target:null,unresolved:true});
  assert.equal(restoredDump.tenantData.contact_points.filter(row=>row.party_id===legacy.partyId).length,1);
  assert.deepEqual((await restored.repository.exportTenant()).tenantData,restoredDump.tenantData);
 });
});

test('a duplicate name beyond the first thousand parties is still found',async t=>{
 const f=await fixture(t),w=await f.world();
 const source=await w.person('Ada  Lovelace');
 // 1,100 unrelated people sort before the duplicate, which gets the highest possible identity.
 await f.tenantPool.withTransaction(w.tenantId,async db=>{
  await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[w.identityId]);
  await db.query(`INSERT INTO parties(tenant_id,party_id,party_type,display_name,status)
   SELECT $1,('00000000-0000-4000-8000-'||lpad(to_hex(n),12,'0'))::uuid,'person','Person '||n,'active' FROM generate_series(1,1100) n`,[w.tenantId]);
  await db.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name,status) VALUES($1,'ffffffff-ffff-4fff-bfff-ffffffffffff','person','ada lovelace','active')",[w.tenantId]);
  await db.query("INSERT INTO people(tenant_id,party_id,first_name,last_name) SELECT tenant_id,party_id,'Ada','Lovelace' FROM parties WHERE tenant_id=$1 AND party_id<>$2",[w.tenantId,source.partyId]);
 });
 const found=await w.run(()=>f.service.duplicates({...w.input(),partyId:source.partyId}));
 assert.deepEqual(found.candidates.map(item=>item.partyId),['ffffffff-ffff-4fff-bfff-ffffffffffff']);
 assert.equal(found.truncated,false);assert.equal(found.nextOffset,null);
});
