import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createCrmImportService,parsePeopleCsv,parseCsv} from '../server/production/crmImportService.js';
import {parseExtendedCsv} from '../server/production/crmImportEntities.js';
import {IMPORT_LIMITS,suggestColumns} from '../shared/peopleCsvMapping.js';

const HEADER='external_key,display_name,first_name,last_name';
const people=count=>[HEADER,...Array.from({length:count},(_,i)=>`K${i},Person ${i},Person,N${i}`)].join('\n')+'\n';

test('people files hold 10,000 rows and 4 MiB; other record types keep 1,000 rows',()=>{
 assert.equal(IMPORT_LIMITS.maxBytes,4*1024*1024);
 assert.equal(parsePeopleCsv(people(10000)).validCount,10000);
 assert.throws(()=>parsePeopleCsv(people(10001)),/row limit/);
 const orgs=count=>['external_key,display_name,legal_name',...Array.from({length:count},(_,i)=>`O${i},Org ${i},Org ${i}`)].join('\n');
 assert.equal(parseExtendedCsv(orgs(1000),'organizations',parseCsv).validCount,1000);
 assert.throws(()=>parseExtendedCsv(orgs(1001),'organizations',parseCsv),/row limit/);
});

test('commit writes new people in bounded batches instead of one statement per row',async()=>{
 const calls=[],tenantId=randomUUID(),actorIdentityId=randomUUID();let batch=null;
 const tenantPool={withTransaction:async(_tenant,fn)=>fn({query:async(sql,values)=>{
  const marker=/\/\*([^*]+)\*\//.exec(sql)?.[1];calls.push({marker,values});
  switch(marker){
   case 'import-actor:active':return {rows:[{active:true}]};
   case 'import-batch:insert':batch={batch_id:values[1],idempotency_key:values[2],source_system:values[3],entity_type:'people',source_sha256:values[4],mapping_sha256:values[5],preview_sha256:values[6],row_count:values[8],valid_count:values[9],invalid_count:values[10],inserted_count:values[11],updated_count:values[12],unchanged_count:values[13],actor_identity_id:values[14],expires_at:values[15],status:'previewed',version:1};return {rows:[batch]};
   case 'import-batch:lock':return {rows:[batch]};
   case 'import-batch:commit':return {rows:[{...batch,status:'committed',version:2}]};
   case 'import-party:insert':case 'import-person:insert':case 'import-subject:insert':return {rows:[],rowCount:values[1].length};
   case 'import-map:insert':return {rows:[],rowCount:values[2].length};
   case 'import-party-event:insert':return {rows:[],rowCount:values[1].length};
   default:return {rows:[],rowCount:0};
  }
 }})};
 const service=createCrmImportService({tenantPool,moduleService:{authorize:async()=>({allowed:true})}});
 const base={tenantId,actorIdentityId,actorRole:'admin',csv:people(1201),sourceSystem:'legacy',idempotencyKey:randomUUID()};
 const preview=await service.previewPeople(base);
 const result=await service.commitPeople({...base,batchId:preview.batchId,expectedVersion:1,expectedSourceSha256:preview.sourceSha256});
 assert.equal(result.status,'committed');
 for(const marker of ['import-party:insert','import-person:insert','import-subject:insert','import-map:insert','import-party-event:insert'])
  assert.equal(calls.filter(call=>call.marker===marker).length,3,marker);
});

test('common export column names are matched automatically, each column once',()=>{
 assert.deepEqual(suggestColumns('people',['external_key','display_name','first_name','last_name']),
  {externalKey:'external_key',displayName:'display_name',firstName:'first_name',lastName:'last_name'});
 assert.deepEqual(suggestColumns('people',['LGL Constituent ID','Constituent Name','First Name','Last Name','Email']),
  {externalKey:'LGL Constituent ID',displayName:'Constituent Name',firstName:'First Name',lastName:'Last Name'});
 assert.deepEqual(suggestColumns('people',['DONOR_ID','FIRST_NAME','LAST_NAME']),
  {externalKey:'DONOR_ID',displayName:'',firstName:'FIRST_NAME',lastName:'LAST_NAME'});
 assert.deepEqual(suggestColumns('people',['Account Number','Name','First','Last']),
  {externalKey:'Account Number',displayName:'Name',firstName:'First',lastName:'Last'});
 assert.deepEqual(suggestColumns('people',['Contact ID','Full Name','FirstName','LastName']),
  {externalKey:'Contact ID',displayName:'Full Name',firstName:'FirstName',lastName:'LastName'});
 assert.deepEqual(suggestColumns('organizations',['Account ID','Account Name']),
  {externalKey:'Account ID',displayName:'Account Name',legalName:''});
 // The template name wins over an alias, whatever the column order.
 assert.equal(suggestColumns('people',['ID','external_key']).externalKey,'external_key');
 // Unknown names are left for the person to choose.
 assert.deepEqual(suggestColumns('people',['Gift Amount','Notes']),{externalKey:'',displayName:'',firstName:'',lastName:''});
});

test('commit writes changed people in bounded batches too',async()=>{
 const calls=[],tenantId=randomUUID(),actorIdentityId=randomUUID();let batch=null;
 const mappings=Array.from({length:1201},(_,i)=>({external_key:`K${i}`,target_subject_id:randomUUID(),source_row_hash:'0'.repeat(64),target_version:1,current_target_version:1,current_target_status:'active'}));
 const tenantPool={withTransaction:async(_tenant,fn)=>fn({query:async(sql,values)=>{
  const marker=/\/\*([^*]+)\*\//.exec(sql)?.[1];calls.push({marker,values});
  switch(marker){
   case 'import-actor:active':return {rows:[{active:true}]};
   case 'import-map:snapshot':case 'import-map:commit-snapshot':return {rows:mappings};
   case 'import-batch:insert':batch={batch_id:values[1],idempotency_key:values[2],source_system:values[3],entity_type:'people',source_sha256:values[4],mapping_sha256:values[5],preview_sha256:values[6],row_count:values[8],valid_count:values[9],invalid_count:values[10],inserted_count:values[11],updated_count:values[12],unchanged_count:values[13],actor_identity_id:values[14],expires_at:values[15],status:'previewed',version:1};return {rows:[batch]};
   case 'import-batch:lock':return {rows:[batch]};
   case 'import-batch:commit':return {rows:[{...batch,status:'committed',updated_count:values[3],version:2}]};
   case 'import-party:update':case 'import-person:update':return {rows:[],rowCount:values[1].length};
   case 'import-map:update':return {rows:[],rowCount:values[2].length};
   case 'import-party-event:insert':return {rows:[],rowCount:values[1].length};
   default:return {rows:[],rowCount:0};
  }
 }})};
 const service=createCrmImportService({tenantPool,moduleService:{authorize:async()=>({allowed:true})}});
 const base={tenantId,actorIdentityId,actorRole:'admin',csv:people(1201),sourceSystem:'legacy',idempotencyKey:randomUUID()};
 const preview=await service.previewPeople(base);
 const result=await service.commitPeople({...base,batchId:preview.batchId,expectedVersion:1,expectedSourceSha256:preview.sourceSha256});
 assert.equal(result.updatedCount,1201);
 for(const marker of ['import-party:update','import-person:update','import-map:update','import-party-event:insert'])
  assert.equal(calls.filter(call=>call.marker===marker).length,3,marker);
});
