import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {createCrmImportService,parsePeopleCsv} from '../server/production/crmImportService.js';

const CSV='external_key,display_name,first_name,last_name\nA-1,Ada Lovelace,Ada,Lovelace\n';
const ORG='external_key,display_name,legal_name\nA-1,North Foundation,North Foundation Inc\n';
const clock=()=>new Date('2026-12-17T22:30:00Z');

function harness({duplicate=false,active=true,selected=null,priorLinks=[],mapping=null}={}){
 const tenantId=randomUUID(),actorIdentityId=randomUUID(),batchId=randomUUID(),calls=[];
 let batch=null;
 const tenantPool={withTransaction:async(tenant,fn)=>{assert.equal(tenant,tenantId);return fn({query:async(sql,values)=>{
  const marker=/\/\*([^*]+)\*\//.exec(sql)?.[1];
  calls.push({marker,sql,values});
  if(marker==='import-actor:active')return {rows:[{active}],rowCount:1};
  if(marker==='import-people:linked')return {rows:selected?[selected]:[],rowCount:selected?1:0};
  if(marker==='import-people:linked-keys')return {rows:priorLinks,rowCount:priorLinks.length};
  if(marker==='import-batch:by-key'||marker==='import-batch:lock')return {rows:batch?[batch]:[],rowCount:batch?1:0};
  if(marker==='import-map:snapshot'||marker==='import-map:commit-snapshot')return {rows:mapping?[mapping]:[],rowCount:mapping?1:0};
  if(marker==='import-people:duplicates')return {rows:duplicate?[{row_number:2}]:[],rowCount:duplicate?1:0};
  if(marker==='import-batch:insert'){
   batch={tenant_id:tenantId,batch_id:values[1],idempotency_key:values[2],source_system:values[3],entity_type:/VALUES\(\$1,\$2,\$3,\$4,'([^']+)'/.exec(sql)[1],source_sha256:values[4],mapping_sha256:values[5],preview_sha256:values[6],byte_count:values[7],row_count:values[8],valid_count:values[9],invalid_count:values[10],inserted_count:values[11],updated_count:values[12],unchanged_count:values[13],actor_identity_id:values[14],expires_at:values[15],version:1,status:'previewed'};
   return {rows:[batch],rowCount:1};
  }
  if(marker==='import-batch:commit'){
   batch={...batch,status:'committed',version:2};return {rows:[batch],rowCount:1};
  }
  return {rows:[],rowCount:1};
 }})}};
 const service=createCrmImportService({tenantPool,moduleService:{authorize:async()=>({allowed:true})},clock});
 const base={tenantId,actorRole:'admin',actorIdentityId,batchId,idempotencyKey:'same-key',sourceSystem:'legacy',csv:CSV};
 return {service,base,calls,commit:(preview,overrides={})=>({...base,batchId:preview.batchId,expectedVersion:preview.version,expectedSourceSha256:preview.sourceSha256,...overrides})};
}

test('explicit entity dispatch defaults to people and refuses an unknown entity without SQL',async()=>{
 const h=harness();
 await assert.rejects(()=>h.service.previewEntity({...h.base,entityType:'parties'}),/entity/i);
 assert.equal(h.calls.length,0);
 const preview=await h.service.previewEntity(h.base);
 assert.equal(preview.entityType,'people');
 assert.equal(preview.validCount,1);
});

test('same-key preview and commit are bound to the actor and selected entity',async()=>{
 const h=harness(),preview=await h.service.previewPeople(h.base);
 const other=randomUUID();
 await assert.rejects(()=>h.service.previewPeople({...h.base,actorIdentityId:other}),/actor|idempotency|conflict/i);
 await assert.rejects(()=>h.service.commitPeople(h.commit(preview,{actorIdentityId:other})),/actor|conflict/i);
 await assert.rejects(()=>h.service.previewEntity({...h.base,csv:ORG,entityType:'organizations'}),/idempotency|conflict/i);
 await assert.rejects(()=>h.service.commitEntity(h.commit(preview,{entityType:'organizations',csv:ORG,expectedSourceSha256:undefined})),/source|conflict/i);
 assert.equal(h.calls.some(call=>call.marker==='import-batch:commit'),false);
});

test('commit requires reviewed source SHA and a nonempty import identity before SQL',async()=>{
 const h=harness();
 for(const overrides of [{expectedSourceSha256:undefined},{expectedSourceSha256:''},{idempotencyKey:''},{sourceSystem:''}]){
  await assert.rejects(()=>h.service.commitPeople({...h.base,expectedVersion:1,expectedSourceSha256:parsePeopleCsv(CSV).sourceSha256,...overrides}),/source|identity|key/i);
 }
 assert.equal(h.calls.length,0);
});

test('all-empty delimited row is classified rather than silently ignored; headers alone cannot import',()=>{
 const parsed=parsePeopleCsv(CSV+',,,\n');
 assert.equal(parsed.rowCount,2);
 assert.equal(parsed.invalidCount,1);
 assert.throws(()=>parsePeopleCsv('external_key,display_name,first_name,last_name\n'),/row/i);
});

test('unmapped exact duplicate person requires human review, not implicit merge',async()=>{
 const h=harness({duplicate:true});
 await assert.rejects(()=>h.service.previewPeople(h.base),/duplicate|review/i);
 assert.equal(h.calls.some(call=>call.marker==='import-batch:insert'),false);
});

test('a reviewed import replays without new writes only for the original actor and exact source',async()=>{
 const h=harness(),preview=await h.service.previewPeople(h.base);
 await h.service.commitPeople(h.commit(preview));
 await h.service.commitEntity(h.commit(preview));
 assert.equal(h.calls.filter(call=>call.marker==='import-party:insert').length,1);
 assert.equal(h.calls.filter(call=>call.marker==='import-batch:commit').length,1);
 await assert.rejects(()=>h.service.commitEntity(h.commit(preview,{actorIdentityId:randomUUID()})),/actor|conflict/i);
});

test('active membership is required at the reviewed import transaction boundary',async()=>{
 const h=harness({active:false});
 await assert.rejects(()=>h.service.previewEntity(h.base),/active tenant membership/i);
 assert.equal(h.calls.length,1);
 assert.equal(h.calls[0].marker,'import-actor:active');
});

test('explicit existing person ID links exact active matching party unchanged with audited mapping and no mutation',async()=>{
 const partyId=randomUUID(),selected={party_id:partyId,version:4,status:'active',display_name:'Ada Lovelace',first_name:'Ada',last_name:'Lovelace'},h=harness({selected});
 const csv='external_key,display_name,first_name,last_name,existing_party_id\nA-1,Ada Lovelace,Ada,Lovelace,'+partyId+'\n';
 const preview=await h.service.previewEntity({...h.base,csv});
 assert.equal(preview.unchangedCount,1);assert.equal(preview.insertedCount,0);
 const commit=await h.service.commitEntity(h.commit(preview,{csv}));
 assert.equal(commit.unchangedCount,1);
 assert.equal(h.calls.some(call=>call.marker==='import-party:insert'||call.marker==='import-party:update'),false);
 const map=h.calls.find(call=>call.marker==='import-map:insert');
 assert.equal(map.values[3],partyId);assert.equal(map.values[7],4);assert.equal(map.values[4],parsePeopleCsv(CSV).rows[0].rowHash);
 assert.equal(h.calls.find(call=>call.marker==='import-party-event:insert').values[3],'import_mapping_linked');
});

test('explicit link refuses mismatched/missing target and reviewed party version drift',async()=>{
 const partyId=randomUUID(),selected={party_id:partyId,version:4,status:'active',display_name:'Ada Lovelace',first_name:'Ada',last_name:'Lovelace'};
 const csv='external_key,display_name,first_name,last_name,existing_party_id\nA-1,Ada Lovelace,Ada,Lovelace,'+partyId+'\n';
 const missing=harness(),wrong=harness({selected:{...selected,first_name:'Wrong'}}),drift=harness({selected});
 await assert.rejects(()=>missing.service.previewEntity({...missing.base,csv}),/selected existing person/i);
 await assert.rejects(()=>wrong.service.previewEntity({...wrong.base,csv}),/selected existing person/i);
 const preview=await drift.service.previewEntity({...drift.base,csv});selected.version++;
 await assert.rejects(()=>drift.service.commitEntity(drift.commit(preview,{csv})),/changed after preview/i);
 assert.equal(drift.calls.some(call=>call.marker==='import-map:insert'),false);
});

test('mapped name correction excludes its own target but refuses another exact person duplicate',async()=>{
 const target=randomUUID(),mapping={external_key:'A-1',target_subject_id:target,source_row_hash:'0'.repeat(64),target_version:1,current_target_version:1,current_target_status:'active'};
 const h=harness({duplicate:true,mapping});
 await assert.rejects(()=>h.service.previewEntity(h.base),/duplicate|review/i);
 const lookup=h.calls.find(call=>call.marker==='import-people:duplicates');
 assert.deepEqual(lookup.values[4],[target]);assert.match(lookup.sql,/party_id IS DISTINCT FROM candidate.target_id/);
 assert.equal(h.calls.some(call=>call.marker==='import-batch:insert'),false);
});

test('reviewed organization mapping reconciliation is actor, entity, current version and active subtype bound',async()=>{
 const tenantId=randomUUID(),actorIdentityId=randomUUID(),targetSubjectId=randomUUID(),calls=[];
 let version=2,sourceHash='b'.repeat(64);
 const row=()=>({external_key:'A-1',target_subject_id:targetSubjectId,source_row_hash:sourceHash,target_version:1,current_target_version:version});
 const tenantPool={withTransaction:async(tenant,fn)=>fn({query:async(sql,values)=>{
  assert.equal(tenant,tenantId);calls.push({sql,values});
  if(sql.includes('/*import-actor:active*/'))return {rows:[{active:true}],rowCount:1};
  if(sql.includes('/*import-tenant:lock*/'))return {rows:[],rowCount:0};
  if(sql.includes('/*import-map:review-conflicts*/')||sql.includes('/*import-map:reconcile-lock*/'))return {rows:[row()],rowCount:1};
  if(sql.includes('/*import-map:reconcile-update*/'))return {rows:[{target_version:2,updated_at:clock()}],rowCount:1};
  if(sql.includes('/*import-map:reconcile-audit*/'))return {rows:[],rowCount:1};
  throw new Error(sql);
 }})};
 const service=createCrmImportService({tenantPool,moduleService:{authorize:async()=>({allowed:true})},reconciliationSecret:'test-reviewed-import-signature-secret',clock});
 const input={tenantId,actorRole:'admin',actorIdentityId,entityType:'organizations',sourceSystem:'legacy',csv:ORG};
 const custom={...input,csv:'Ignored,Label,Key,Registered\nDecoy,North Foundation,A-1,North Foundation Inc\n',mapping:{externalKey:'Key',displayName:'Label',legalName:'Registered'}};
 await assert.rejects(()=>service.reviewEntityMappingConflicts({...custom,mapping:{...custom.mapping,externalKey:'Missing'}}),/mapping/i);
 assert.equal(calls.length,0);
 const review=await service.reviewEntityMappingConflicts(custom);
 assert.equal(review.mappingSha256,createHash('sha256').update(JSON.stringify(custom.mapping)).digest('hex'));
 assert.deepEqual(calls.at(-1).values[2],['A-1']);
 sourceHash='c'.repeat(64);
 await assert.rejects(()=>service.reconcileEntityMapping({...input,reviewedToken:review.conflicts[0].reviewedToken,reason:'Checked the current organization.'}),/stale/i);
 assert.equal(calls.some(call=>call.sql.includes('/*import-map:reconcile-update*/')),false);
 const fixed=await service.reviewEntityMappingConflicts(input),reviewedToken=fixed.conflicts[0].reviewedToken;
 assert.equal(Object.hasOwn(fixed,'mappingSha256'),false);
 const mutation={...input,reviewedToken,reason:'Reviewed current canonical organization.'};
 await assert.rejects(()=>service.reconcileEntityMapping({...mutation,entityType:'people'}),/token/i);
 await assert.rejects(()=>service.reconcileEntityMapping({...mutation,actorIdentityId:randomUUID()}),/token/i);
 version=3;await assert.rejects(()=>service.reconcileEntityMapping(mutation),/stale/i);
 version=2;const result=await service.reconcileEntityMapping(mutation);
 assert.equal(result.entityType,'organizations');assert.equal(result.targetVersion,2);
 assert.equal(calls.filter(call=>call.sql.includes('/*import-map:reconcile-update*/')).length,1);
 for(const lookup of calls.filter(call=>call.sql.includes('/*import-map:review-conflicts*/')||call.sql.includes('/*import-map:reconcile-lock*/'))){
  assert.match(lookup.sql,/JOIN organizations/);assert.match(lookup.sql,/entity_type='organizations'/);assert.match(lookup.sql,/p.status='active'/);
 }
});

test('legacy people extra columns are explicitly counted and normalized duplicate rows require review',async()=>{
 const h=harness();
 const csv='external_key,display_name,first_name,last_name,ignored\nA-1,Ada Lovelace,Ada,Lovelace,sensitive-unmapped\n';
 const preview=await h.service.previewPeople({...h.base,csv});
 assert.equal(preview.ignoredColumnCount,1);
 assert.equal(JSON.stringify(preview).includes('sensitive-unmapped'),false);
 const source=harness();
 await assert.rejects(()=>source.service.previewEntity({...source.base,csv:CSV+'A-2,Ada   LOVELACE,ada,lovelace\n'}),/duplicate/i);
});

test('explicit person selection on an already mapped row cannot become an update',async()=>{
 const partyId=randomUUID(),selected={party_id:partyId,version:4,status:'active',display_name:'Ada Lovelace',first_name:'Ada',last_name:'Lovelace'};
 const csv='external_key,display_name,first_name,last_name,existing_party_id\nA-1,Ada Lovelace,Ada,Lovelace,'+partyId+'\n';
 const mapping={external_key:'A-1',target_subject_id:partyId,source_row_hash:'0'.repeat(64),target_version:4,current_target_version:4,current_target_status:'active'};
 const h=harness({mapping,selected});
 await assert.rejects(()=>h.service.previewEntity({...h.base,csv}),/selected existing person/i);
 assert.equal(h.calls.some(call=>call.marker==='import-batch:insert'),false);
});

test('an explicit people mapping never consumes an ignored existing_party_id as an instruction',()=>{
 const selected=randomUUID();
 const csv='\uFEFF"external_key",display_name,first_name,last_name,existing_party_id\r\nA-1,Ada Lovelace,Ada,Lovelace,'+selected+'\r\n';
 const mapped=parsePeopleCsv(csv,{externalKey:'external_key',displayName:'display_name',firstName:'first_name',lastName:'last_name'});
 const typed=parsePeopleCsv(csv);
 assert.equal(mapped.rows[0].existingPartyId,undefined);
 assert.equal(mapped.ignoredColumnCount,1);
 assert.equal(typed.rows[0].existingPartyId,selected);
 assert.equal(typed.ignoredColumnCount,0);
 assert.equal(typed.sourceSha256,mapped.sourceSha256);
 assert.notEqual(typed.mappingSha256,mapped.mappingSha256);
});

test('actor guard obtains current Core write scope before previewing, recording only safe audit metadata',async()=>{
 const calls=[],tenantId=randomUUID(),actorIdentityId=randomUUID();
 const audit={assertActor:async()=>calls.push('actor'),recordInTransaction:async(_,entry)=>calls.push(entry)};
 const service=createCrmImportService({moduleService:{authorize:async()=>({allowed:true})},auditService:audit,tenantPool:{
  withTransaction:async(_,fn)=>fn({query:async(sql,values)=>{
   calls.push(sql);
   if(sql.includes('import-actor:active'))return {rows:[{active:true}]};
   if(sql.includes('import-batch:insert'))return {rows:[{batch_id:values[1]}]};
   return {rows:[]};
  }})
 }});
 await service.previewEntity({tenantId,actorIdentityId,actorRole:'owner',entityType:'organizations',idempotencyKey:'o1',sourceSystem:'legacy',csv:ORG});
 assert.equal(calls[0],'actor');
 assert.match(calls[1],/wimblo_crm_customization_role.*owner.*admin/);
 assert.equal(calls.at(-1).action,'import.previewed');
 assert.doesNotMatch(JSON.stringify(calls.at(-1).details),/North Foundation|external_key/);
});

test('a custom organization preview ignores link instructions and binds the exact file and column choices through replay',async()=>{
 const h=harness(),partyId=randomUUID();
 const mapping={externalKey:'external_key',displayName:'display_name',legalName:'legal_name'};
 const csv='external_key,display_name,legal_name,existing_party_id\nA-1,ABC,ABC Inc,'+partyId+'\n';
 const input={entityType:'organizations',csv,mapping};
 const preview=await h.service.previewEntity({...h.base,...input});
 assert.equal(preview.ignoredColumnCount,1);
 assert.equal(preview.insertedCount,1);
 const swapped={...mapping,displayName:'legal_name',legalName:'display_name'};
 for(const selection of [undefined,swapped]){
  await assert.rejects(()=>h.service.previewEntity({...h.base,...input,mapping:selection}),/idempotency/i);
  await assert.rejects(()=>h.service.commitEntity(h.commit(preview,{...input,mapping:selection})),/mapping/i);
 }
 await assert.rejects(()=>h.service.commitEntity(h.commit(preview,{...input,csv:csv.replace(partyId,randomUUID())})),/source/i);
 assert.equal(h.calls.some(call=>call.marker==='import-map:insert'),false);
 await h.service.commitEntity(h.commit(preview,input));
 await h.service.commitEntity(h.commit(preview,input));
 assert.equal(h.calls.filter(call=>call.marker==='import-entity:organization-insert').length,1);
 assert.equal(h.calls.some(call=>call.marker==='import-entity:organization-link'||call.marker==='import-entity:organization-party-update'),false);
 assert.notEqual(h.calls.find(call=>call.marker==='import-map:insert').values[3],partyId);
});

test('mapped people conflict review reports the same digest as preview even with no conflicts',async()=>{
 const service=createCrmImportService({
  moduleService:{authorize:async()=>({allowed:true})},reconciliationSecret:'test-reviewed-import-signature-secret',
  tenantPool:{withTransaction:async(_,fn)=>fn({query:async sql=>({rows:sql.includes('import-actor:active')?[{active:true}]:[]})})}
 });
 const mapping={lastName:'Last',firstName:'First',displayName:'Name',externalKey:'Key'};
 const csv='Key,First,Last,Name\nP,Ada,Lovelace,Ada Lovelace\n';
 const review=await service.reviewPeopleMappingConflicts({tenantId:randomUUID(),actorRole:'admin',actorIdentityId:randomUUID(),sourceSystem:'legacy',mapping,csv});
 assert.deepEqual(review.conflicts,[]);
 assert.equal(review.mappingSha256,parsePeopleCsv(csv,mapping).mappingSha256);
});

test('explicit people mappings skip writes when only ignored values changed, after checking the live version',async()=>{
 const mapping={externalKey:'ID',displayName:'Display',firstName:'Given',lastName:'Family'};
 const original='ID,Display,Given,Family,existing_party_id,Notes\nA-1,Ada Lovelace,Ada,Lovelace,ignored,old\n';
 const csv=original.replace('ignored,old',randomUUID()+',new');
 const saved={external_key:'A-1',target_subject_id:randomUUID(),source_row_hash:parsePeopleCsv(original,mapping).rows[0].rowHash,
  target_version:2,current_target_version:2,current_target_status:'active',display_name:'Ada Lovelace',first_name:'Ada',last_name:'Lovelace'};
 assert.notEqual(saved.source_row_hash,parsePeopleCsv(csv,mapping).rows[0].rowHash,'legacy source row fingerprints remain intact');
 const h=harness({mapping:saved});
 const preview=await h.service.previewPeople({...h.base,csv,mapping});
 assert.equal(preview.unchangedCount,1);
 assert.equal(preview.updatedCount,0);
 assert.equal(preview.ignoredColumnCount,2);
 const commit=h.commit(preview,{csv,mapping});
 saved.current_target_version++;
 await assert.rejects(()=>h.service.commitPeople(commit),/changed after its source mapping/i);
 saved.current_target_version--;
 const result=await h.service.commitPeople(commit);
 assert.equal(result.unchangedCount,1);
 assert.equal(h.calls.some(call=>['import-map:update','import-party:update','import-person:update','import-party-event:insert','import-people:duplicates'].includes(call.marker)),false);
 const snapshot=h.calls.find(call=>call.marker==='import-map:commit-snapshot');
 assert.match(snapshot.sql,/p\.display_name,pe\.first_name,pe\.last_name/);
 assert.match(snapshot.sql,/FOR UPDATE OF m,p,pe/);
 for(const [from,to] of [['Ada Lovelace','A. Lovelace'],[',Ada,',',Ada Maria,'],[',Lovelace,',',Byron,']]){
  const changed=harness({mapping:saved}),input={...changed.base,csv:csv.replace(from,to),mapping};
  assert.equal((await changed.service.previewPeople(input)).updatedCount,1);
 }
});
