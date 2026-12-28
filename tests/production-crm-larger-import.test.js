import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {createCrmImportService,parsePeopleCsv,parseCsv} from '../server/production/crmImportService.js';
import {parseExtendedCsv} from '../server/production/crmImportEntities.js';
import {IMPORT_LIMITS,readPeopleCsv,suggestColumns} from '../shared/peopleCsvMapping.js';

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
 // An account can be a household, so a person's own number wins over it.
 for(const own of ['Contact ID','Supporter ID','Constituent Number'])
  assert.equal(suggestColumns('people',['Account Number',own]).externalKey,own);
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

// A malformed quote at the end proves the parser stopped at the limit instead of reading on.
test('the parser stops at the row and column limits without reading the rest of the file',()=>{
 const unread='"a"b\n';
 assert.throws(()=>readPeopleCsv(people(10001)+unread),/row limit/);
 assert.throws(()=>readPeopleCsv(Array(65).fill('h').join(',')+',x\n'+unread),/headers/);
 assert.throws(()=>readPeopleCsv(HEADER+'\n'+','.repeat(64)+'\n'+unread),/column limit/);
 assert.throws(()=>readPeopleCsv(HEADER+'\n'+'a'.repeat(5000)+'\n'+unread),/cell limit/);
 assert.equal(readPeopleCsv(people(10000)+'\n\n').matrix.length,10001);
 assert.equal(readPeopleCsv(HEADER+'\n'+','.repeat(63)).matrix[1].length,64);
});

test('a file of 1.4 million short rows is refused inside a small heap',()=>{
 const script=`import {readPeopleCsv} from ${JSON.stringify(new URL('../shared/peopleCsvMapping.js',import.meta.url).href)};
try{readPeopleCsv('a\\n'.repeat(1400000));}catch(error){console.log(error.message);}`;
 const child=spawnSync(process.execPath,['--max-old-space-size=128','--input-type=module','-e',script],{encoding:'utf8'});
 assert.equal(child.stdout.trim(),'CSV row limit was exceeded.',child.stderr.slice(-300));
});
