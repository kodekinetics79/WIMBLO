import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {parsePeopleCsv,createCrmImportService} from '../server/production/crmImportService.js';

const csv='external_key,display_name,first_name,last_name\r\nA-1,Ada Lovelace,Ada,Lovelace\r\n';
const parsed=parsePeopleCsv(csv);
const allow={authorize:async()=>({allowed:true})};
const clock=()=>new Date('2026-11-11T23:00:00.000Z');
const NOW='2026-11-11T23:00:00.000Z';

// Scripted pool: dispatches on /*marker*/ comments; `overrides` replaces a marker's result.
function harness({mapping=null,overrides={}}={}){
 const tenantId=randomUUID(),identityId=randomUUID(),batchId=randomUUID(),calls=[];let batch=null;
 const tenantPool={withTransaction:async(tenant,fn)=>fn({query:async(sql,values)=>{
  sql=String(sql);calls.push({sql,values});
  const marker=/\/\*([^*]+)\*\//.exec(sql)?.[1];
  if(overrides[marker])return overrides[marker](sql,values);
  switch(marker){
   case 'import-actor:active':return {rows:[{active:true}],rowCount:1};
   case 'import-batch:by-key':return {rows:batch?[batch]:[],rowCount:batch?1:0};
   case 'import-map:snapshot':case 'import-map:commit-snapshot':return {rows:mapping?[mapping]:[],rowCount:mapping?1:0};
   case 'import-batch:insert':batch={tenant_id:tenantId,batch_id:values[1],idempotency_key:values[2],source_system:values[3],entity_type:'people',source_sha256:values[4],mapping_sha256:values[5],preview_sha256:values[6],row_count:1,valid_count:1,invalid_count:0,inserted_count:values[11],updated_count:values[12],unchanged_count:values[13],status:'previewed',actor_identity_id:values[14],version:1,expires_at:'2026-11-12T00:00:00.000Z'};return {rows:[batch],rowCount:1};
   case 'import-batch:lock':return {rows:[batch],rowCount:1};
   case 'import-party:update':return {rows:[{version:2}],rowCount:1};
   case 'import-batch:commit':return {rows:[{...batch,status:'committed',inserted_count:values[2],updated_count:values[3],unchanged_count:values[4],version:2}],rowCount:1};
   default:return {rows:[],rowCount:1};
  }
 }})};
 const service=createCrmImportService({tenantPool,moduleService:allow,reconciliationSecret:'review-secret-that-is-long-enough',clock});
 const base={tenantId,actorRole:'admin',actorIdentityId:identityId,batchId,idempotencyKey:'import-1',sourceSystem:'legacy',csv};
 return {service,calls,base,tenantId,identityId,batchId,commit:()=>({...base,expectedVersion:1,expectedSourceSha256:parsed.sourceSha256})};
}
const existingMapping=()=>({external_key:'A-1',target_subject_id:randomUUID(),source_row_hash:'0'.repeat(64),target_version:1,current_target_version:1,current_target_status:'active'});

test('import methods require owner or admin; staff and viewer are refused before any query',async()=>{
 const h=harness();
 for(const actorRole of ['staff','viewer','guest']){
  const input={...h.base,actorRole};
  await assert.rejects(()=>h.service.previewPeople(input),/import role/i);
  await assert.rejects(()=>h.service.commitPeople({...input,expectedVersion:1}),/import role/i);
  await assert.rejects(()=>h.service.reviewPeopleMappingConflicts(input),/import role/i);
  await assert.rejects(()=>h.service.reconcilePeopleMapping({...input,reviewedToken:'x',reason:'Reviewed manual correction.'}),/import role/i);
 }
 assert.equal(h.calls.length,0);
 for(const actorRole of ['owner','admin'])assert.equal((await harness().service.previewPeople({...h.base,actorRole})).insertedCount,1);
});

test('preview with a reused Idempotency-Key for a different source system is a conflict',async()=>{
 const h=harness();
 const first=await h.service.previewPeople(h.base);
 const replay=await h.service.previewPeople(h.base);
 assert.equal(replay.batchId,first.batchId);
 await assert.rejects(()=>h.service.previewPeople({...h.base,sourceSystem:'other-crm'}),/idempotency|conflict/i);
 assert.equal(h.calls.filter(call=>call.sql.includes('/*import-batch:insert*/')).length,1);
});

test('commit update path scopes the mapping update to people and refuses when it matches no row',async()=>{
 for(const rowCount of [1,0]){
  const mapping=existingMapping(),h=harness({mapping,overrides:{'import-person:update':()=>({rows:[],rowCount:1}),'import-map:update':()=>({rows:[],rowCount})}});
  await h.service.previewPeople(h.base);
  const run=()=>h.service.commitPeople(h.commit());
  if(rowCount===1)assert.equal((await run()).updatedCount,1);else await assert.rejects(run,/mapping|conflict|stale/i);
  const update=h.calls.find(call=>call.sql.includes('/*import-map:update*/'));
  assert.match(update.sql,/WHERE m\.tenant_id=\$1 AND m\.source_system=\$2 AND m\.entity_type='people' AND m\.external_key=t\.external_key/);
  if(rowCount===0)assert.equal(h.calls.some(call=>call.sql.includes('/*import-batch:commit*/')),false);
 }
});

test('commit appends party.created history for inserted parties in the commit transaction',async()=>{
 const h=harness();
 await h.service.previewPeople(h.base);
 const result=await h.service.commitPeople(h.commit());
 assert.equal(result.insertedCount,1);
 const events=h.calls.filter(call=>call.sql.includes('/*import-party-event:insert*/'));
 assert.equal(events.length,1);
 assert.match(events[0].sql,/INSERT INTO party_events\(tenant_id,event_id,target_type,target_id,action,actor_identity_id,details,at\)/);
 assert.match(events[0].sql,/SELECT \$1,t\.event_id,'party',t\.target_id,'party\.created',\$4,jsonb_build_object\('batchId',\$5::text,'sourceSystem',\$6::text,'externalKey',m\.external_key,'targetSha256',encode\(sha256/);
 assert.match(events[0].sql,/'sourceRowHash',m.source_row_hash::text/);
 assert.match(events[0].sql,/m\.last_batch_id=\$5::uuid AND m\.source_system=\$6/);
 const partyInsert=h.calls.find(call=>call.sql.includes('/*import-party:insert*/'));
 const [tenantId,eventIds,targetIds,actor,batchId,sourceSystem,at]=events[0].values;
 assert.equal(tenantId,h.tenantId);assert.match(eventIds[0],/^[0-9a-f-]{36}$/);assert.deepEqual(targetIds,partyInsert.values[1]);
 assert.equal(actor,h.identityId);assert.equal(at,NOW);
 assert.deepEqual([batchId,sourceSystem],[h.batchId,'legacy']);
 assert.ok(h.calls.indexOf(events[0])<h.calls.findIndex(call=>call.sql.includes('/*import-batch:commit*/')));
});

test('commit appends party.updated history for updated parties and none for unchanged ones',async()=>{
 const mapping=existingMapping(),h=harness({mapping,overrides:{'import-person:update':()=>({rows:[],rowCount:1})}});
 await h.service.previewPeople(h.base);
 await h.service.commitPeople(h.commit());
 const events=h.calls.filter(call=>call.sql.includes('/*import-party-event:insert*/'));
 assert.equal(events.length,1);
 assert.match(events[0].sql,/'party\.updated',\$4,jsonb_build_object\('batchId',\$5::text,'sourceSystem',\$6::text,'externalKey',t\.external_key\)/);
 const [,,targetIds,actor,batchId,sourceSystem,,keys]=events[0].values;
 assert.deepEqual(targetIds,[mapping.target_subject_id]);assert.equal(actor,h.identityId);
 assert.deepEqual([batchId,sourceSystem,keys],[h.batchId,'legacy',['A-1']]);
 const unchanged=harness({mapping:{...mapping,source_row_hash:parsed.rows[0].rowHash}});
 await unchanged.service.previewPeople(unchanged.base);await unchanged.service.commitPeople(unchanged.commit());
 assert.equal(unchanged.calls.some(call=>call.sql.includes('/*import-party-event:insert*/')),false);
});
