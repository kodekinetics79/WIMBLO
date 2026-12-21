import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';
import {createCrmImportService} from '../../server/production/crmImportService.js';
import {createCrmRepository} from '../../server/production/crmRepository.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createSensitiveAuditService} from '../../server/production/sensitiveAuditService.js';
import {runWithAuditSession} from '../../server/production/auditContext.js';
import {createPostgresPool,PERSISTENCE_CODES} from '../../server/persistence/index.js';

const root=fileURLToPath(new URL('../../',import.meta.url));
const hash=value=>createHash('sha256').update(value).digest('hex');
const mapping={externalKey:'Source ID',displayName:'Full name',firstName:'Given name',lastName:'Family name'};
const csv='Ignored ID,Family name,Source ID,Full name,Given name\r\nwrong-1,Lovelace,SRC-1,"Ada, Lovelace",Ada\r\nwrong-2,Hopper,SRC-2,Grace Hopper,Grace\r\n';
const changedMapping={...mapping,firstName:mapping.lastName,lastName:mapping.firstName};

test('mapped people imports bind original source, selected columns and atomic PostgreSQL history',async t=>{
 let cleanup=async()=>{};
 const harness=await createProductionHarness(root,fn=>{cleanup=fn;});
 let owner;
 t.after(async()=>{
  const errors=[];
  try{await owner?.end();}catch(error){errors.push(error);}
  try{await cleanup();}catch(error){errors.push(error);}
  if(errors.length)throw new AggregateError(errors,'Mapped import fixture cleanup failed.');
 });
 const {tenantPool}=harness;
 const ownerUrl=localDatabaseUrl();ownerUrl.pathname=`/${harness.database}`;
 owner=createPostgresPool({connectionString:ownerUrl.toString(),max:1,acquireAttempts:1});
 const audit=createSensitiveAuditService({tenantPool}),moduleService=createModuleService({tenantPool});
 const service=createCrmImportService({tenantPool,moduleService,auditService:audit,reconciliationSecret:randomBytes(48).toString('hex')});
 const repository=createCrmRepository({tenantPool,auditService:audit});
 const context=(account,role='owner')=>({tenantId:account.tenantId,identityId:account[role].identityId,tenant:{status:'active'},membership:{status:'active',role}});
 const a=harness.accounts.desktop,b=harness.accounts.mobile;
 const input=(account,role='owner')=>({tenantId:account.tenantId,actorRole:role,actorIdentityId:account[role].identityId,auditSession:context(account,role),sourceSystem:'mapped-import',csv,mapping,idempotencyKey:randomUUID()});
 const run=(account,fn,role='owner')=>runWithAuditSession(context(account,role),fn);
 const snapshot=tenantId=>tenantPool.withTenantSession(tenantId,async session=>{
  const result={};
  for(const table of ['parties','people','crm_import_batches','crm_import_source_mappings','party_events','wimblo_platform.sensitive_audit']){
   result[table]=(await session.query(`SELECT to_jsonb(facts) AS row FROM ${table} facts WHERE tenant_id=$1 ORDER BY to_jsonb(facts)::text`,[tenantId])).rows.map(row=>row.row);
  }
  return result;
 });
 const commit=(request,batch)=>service.commitPeople({...request,batchId:batch.batchId,expectedVersion:batch.version,expectedSourceSha256:batch.sourceSha256});
 let request,batch;

 await t.test('preview stores exact original file and canonical mapping hashes without raw source values',async()=>{
  request=input(a);batch=await run(a,()=>service.previewPeople(request));
  assert.equal(batch.sourceSha256,hash(csv));assert.equal(batch.mappingSha256,hash(JSON.stringify(mapping)));
  assert.equal(batch.insertedCount,2);assert.equal(batch.invalidCount,0);
  const state=await snapshot(a.tenantId);assert.equal(state.parties.length,0);
  assert.equal(state.crm_import_batches.length,1);assert.equal(state.crm_import_batches[0].byte_count,Buffer.byteLength(csv));
  assert.doesNotMatch(JSON.stringify(state.crm_import_batches),/Ada|Hopper|Source ID|wrong-1/);
 });

 await t.test('changed mapping, raw file or same-key preview cannot reuse an approved preview',async()=>{
  const before=await snapshot(a.tenantId);
  await assert.rejects(()=>run(a,()=>commit({...request,mapping:changedMapping},batch)),error=>error.code===PERSISTENCE_CODES.CONFLICT);
  await assert.rejects(()=>run(a,()=>service.previewPeople({...request,mapping:changedMapping})),error=>error.code===PERSISTENCE_CODES.CONFLICT);
  await assert.rejects(()=>run(a,()=>commit({...request,csv:csv.replace('Grace Hopper','Changed display')},batch)),error=>error.code===PERSISTENCE_CODES.INVALID);
  assert.deepEqual(await snapshot(a.tenantId),before);
 });

 await t.test('concurrent exact commits create one set of canonical people, mappings and audit facts',async()=>{
  const results=await Promise.all([run(a,()=>commit(request,batch)),run(a,()=>commit(request,batch))]);
  assert.ok(results.every(result=>result.status==='committed'));
  const state=await snapshot(a.tenantId);
  assert.equal(state.parties.length,2);assert.equal(state.people.length,2);
  assert.deepEqual(state.crm_import_source_mappings.map(row=>row.external_key).sort(),['SRC-1','SRC-2']);
  const names=await tenantPool.withTenantSession(a.tenantId,async session=>(await session.query('SELECT p.display_name,pe.first_name,pe.last_name FROM parties p JOIN people pe USING(tenant_id,party_id) ORDER BY p.display_name')).rows);
  assert.deepEqual(names,[{display_name:'Ada, Lovelace',first_name:'Ada',last_name:'Lovelace'},{display_name:'Grace Hopper',first_name:'Grace',last_name:'Hopper'}]);
  assert.equal(state.party_events.length,2);assert.ok(state.party_events.every(row=>row.actor_identity_id===a.owner.identityId));
  assert.equal(state['wimblo_platform.sensitive_audit'].filter(row=>row.action==='import.committed').length,1);
  const reordered={lastName:mapping.lastName,firstName:mapping.firstName,displayName:mapping.displayName,externalKey:mapping.externalKey};
  assert.equal((await run(a,()=>commit({...request,mapping:reordered},batch))).status,'committed');
  await assert.rejects(()=>run(a,()=>commit({...request,mapping:changedMapping},batch)),error=>error.code===PERSISTENCE_CODES.CONFLICT);
  assert.deepEqual(await snapshot(a.tenantId),state,'Canonical replay and refused remapping preserve committed facts');
 });

 await t.test('tenant, viewer and forged-actor attempts preserve all imported facts',async()=>{
  const beforeA=await snapshot(a.tenantId),beforeB=await snapshot(b.tenantId);
  await assert.rejects(()=>run(b,()=>commit({...request,...input(b),idempotencyKey:request.idempotencyKey},batch)),error=>error.code===PERSISTENCE_CODES.NOT_FOUND);
  await assert.rejects(()=>run(a,()=>service.previewPeople(input(a,'viewer')),'viewer'),error=>error.code===PERSISTENCE_CODES.ISOLATION);
  await assert.rejects(()=>run(a,()=>service.previewPeople({...input(a),actorIdentityId:b.owner.identityId})),error=>error.code===PERSISTENCE_CODES.ISOLATION);
  assert.deepEqual(await snapshot(a.tenantId),beforeA);assert.deepEqual(await snapshot(b.tenantId),beforeB);
 });

 await t.test('selected external key reaches reviewed reconciliation after the mapped target changes',async()=>{
  const saved=(await snapshot(a.tenantId)).crm_import_source_mappings.find(row=>row.external_key==='SRC-1');
  await run(a,()=>repository.updateParty({tenantId:a.tenantId,actorIdentityId:a.owner.identityId,partyId:saved.target_subject_id,expectedVersion:1,displayName:'Manually reviewed person'}));
  const updated={...input(a),csv:csv.replace('"Ada, Lovelace"','Ada Updated')};
  await assert.rejects(()=>run(a,()=>service.previewPeople(updated)),error=>error.code===PERSISTENCE_CODES.CONFLICT);
  const review=await run(a,()=>service.reviewPeopleMappingConflicts(updated));
  assert.equal(review.conflicts.length,1);assert.equal(review.conflicts[0].externalKey,'SRC-1');assert.equal(review.conflicts[0].targetSubjectId,saved.target_subject_id);
  const reconciled=await run(a,()=>service.reconcilePeopleMapping({...input(a),reviewedToken:review.conflicts[0].reviewedToken,reason:'Reviewed the saved person before mapped import'}));
  assert.equal(reconciled.externalKey,'SRC-1');assert.equal(reconciled.targetVersion,2);
  const preview=await run(a,()=>service.previewPeople(updated));assert.equal(preview.updatedCount,1);assert.equal(preview.unchangedCount,1);
  await run(a,()=>commit(updated,preview));
  const state=await snapshot(a.tenantId);assert.equal(state.parties.length,2);
  assert.equal(state.parties.find(row=>row.party_id===saved.target_subject_id).display_name,'Ada Updated');
 });

 await t.test('default mapping remains compatible and explicit default selection has the same digest',async()=>{
  const legacy={...input(b),csv:'external_key,display_name,first_name,last_name\nlegacy-1,Legacy Person,Legacy,Person\n'};delete legacy.mapping;
  const preview=await run(b,()=>service.previewPeople(legacy));
  const fixed={externalKey:'external_key',displayName:'display_name',firstName:'first_name',lastName:'last_name'};
  assert.equal(preview.mappingSha256,hash(JSON.stringify(fixed)));
  const replay=await run(b,()=>service.previewPeople({...legacy,mapping:fixed}));assert.equal(replay.batchId,preview.batchId);
  assert.equal((await run(b,()=>commit({...legacy,mapping:fixed},preview))).status,'committed');
 });

 await t.test('audit insertion failure rolls back mapped rows, source mappings and committed status',async()=>{
  const duplicate={...input(a),csv:csv.replaceAll('SRC-','ROLLBACK-')};
  await assert.rejects(()=>run(a,()=>service.previewPeople(duplicate)),error=>error.code===PERSISTENCE_CODES.CONFLICT);
  // The audit rollback must reach the write path, so use identities with no matching existing name.
  const failed={...input(a),csv:duplicate.csv.replaceAll('Grace','Maya').replaceAll('Ada','Alex')};
  const preview=await run(a,()=>service.previewPeople(failed));
  assert.equal(preview.insertedCount,2);
  const before=await snapshot(a.tenantId);
  await owner.withAdminSession(async session=>{
   await session.query("CREATE FUNCTION reject_import_commit_for_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='import.committed' THEN RAISE EXCEPTION 'Injected import audit failure'; END IF; RETURN NEW; END $$");
   await session.query('CREATE TRIGGER reject_import_commit_for_test BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION reject_import_commit_for_test()');
  });
  try{
   await assert.rejects(()=>run(a,()=>commit(failed,preview)),/Injected import audit failure/);
   assert.deepEqual(await snapshot(a.tenantId),before);
  }finally{
   await owner.withAdminSession(async session=>{await session.query('DROP TRIGGER reject_import_commit_for_test ON wimblo_platform.sensitive_audit');await session.query('DROP FUNCTION reject_import_commit_for_test()');});
  }
 });
});
