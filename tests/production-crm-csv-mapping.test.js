import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import express from 'express';
import {once} from 'node:events';
import {parsePeopleCsv,createCrmImportService} from '../server/production/crmImportService.js';
import {installCrmRoutes} from '../server/production/crmRoutes.js';

const mapping={externalKey:'Customer ID',displayName:'Full name',firstName:'Given name',lastName:'Family name'};
const csv='Customer ID,"Full name",Given name,Family name,Notes\r\nA-7,"Ada, Lovelace",Ada,Lovelace,Ignored\r\n';
const hash=value=>createHash('sha256').update(value).digest('hex');
const template='external_key,display_name,first_name,last_name\nA-7,Ada Lovelace,Ada,Lovelace\n';
const fixed={externalKey:'external_key',displayName:'display_name',firstName:'first_name',lastName:'last_name'};

test('maps actual quoted headers without rewriting original source hash',()=>{
 const result=parsePeopleCsv(csv,mapping);assert.deepEqual(result.rows.map(({rowNumber,rowHash,...row})=>row),[{externalKey:'A-7',displayName:'Ada, Lovelace',firstName:'Ada',lastName:'Lovelace'}]);assert.equal(result.sourceSha256,hash(csv));assert.equal(result.byteCount,Buffer.byteLength(csv));assert.equal(result.mappingSha256,hash(JSON.stringify(mapping)));
 const reversed={lastName:' Family name ',firstName:'Given name',displayName:'Full name',externalKey:'Customer ID'};assert.equal(parsePeopleCsv(csv,reversed).mappingSha256,result.mappingSha256);
 const swapped=parsePeopleCsv(csv,{...mapping,firstName:'Family name',lastName:'Given name'});assert.equal(swapped.rows[0].firstName,'Lovelace');assert.notEqual(swapped.rows[0].rowHash,result.rows[0].rowHash);
});
test('omitted and explicit default preserve existing mapping and source-row hashes',()=>{
 const before=parsePeopleCsv(template),explicit=parsePeopleCsv(template,fixed);assert.equal(before.mappingSha256,hash(JSON.stringify(fixed)));assert.deepEqual(explicit,before);assert.equal(before.rows[0].rowHash,hash(JSON.stringify({external_key:'A-7',display_name:'Ada Lovelace',first_name:'Ada',last_name:'Lovelace'})));
});
test('rejects unknown/missing/duplicate mapped headers and unbounded or duplicate actual headers',()=>{
 for(const candidate of [null,{}, {...fixed,lastName:'missing'}, {...fixed,extra:'last_name'}, {...fixed,lastName:'first_name'}])assert.throws(()=>parsePeopleCsv(template,candidate),/mapping|header/i);
 for(const candidate of [null,[],{}, {...mapping,tenantId:'Customer ID'},{...mapping,lastName:undefined},{...mapping,lastName:'Missing'},{...mapping,lastName:'Given name'},{...mapping,lastName:3},JSON.parse('{"externalKey":"Customer ID","displayName":"Full name","firstName":"Given name","lastName":"Family name","__proto__":"Notes"}')])assert.throws(()=>parsePeopleCsv(csv,candidate),/mapping|header/i);
 for(const source of [csv.replace('Notes','Given name'),csv.replace('Notes',' Given name '),csv.replace('Notes',''),csv.replace('Notes','x'.repeat(257)),csv.replace('Notes','名'.repeat(86)),csv.replace('Notes','"Line\nbreak"')])assert.throws(()=>parsePeopleCsv(source,mapping),/header/i);
});
test('mapped validation uses canonical field limits and selected external keys without rejected raw values',()=>{
 const source='ID,Label,First,Last\n1,Ada,Ada,Lovelace\n1,SECRET,Grace,Hopper\n2,Other,,Last\n';const result=parsePeopleCsv(source,{externalKey:'ID',displayName:'Label',firstName:'First',lastName:'Last'});assert.equal(result.validCount,1);assert.deepEqual(result.errors,[{rowNumber:3,field:'external_key',code:'DUPLICATE_EXTERNAL_KEY'},{rowNumber:4,field:'first_name',code:'REQUIRED'}]);assert.doesNotMatch(JSON.stringify(result.errors),/SECRET|Grace/);
});

function fixture(){
 const calls=[],tenantId=randomUUID(),actorIdentityId=randomUUID();let batch=null;const sourceMappings=new Map();
 const tenantPool={withTransaction:async(tenant,fn)=>fn({query:async(sql,values)=>{
  calls.push({sql,values});const marker=/\/\*([^*]+)\*\//.exec(sql)?.[1];
  switch(marker){
   case 'import-actor:active':return {rows:[{active:true}]};
   case 'import-people:duplicates':return {rows:[]};
   case 'import-batch:by-key':return {rows:batch?[batch]:[]};
   case 'import-map:snapshot':case 'import-map:commit-snapshot':return {rows:values[2].flatMap(key=>sourceMappings.has(key)?[sourceMappings.get(key)]:[])};
   case 'import-batch:insert':batch={tenant_id:tenantId,batch_id:values[1],idempotency_key:values[2],source_system:values[3],entity_type:'people',source_sha256:values[4],mapping_sha256:values[5],preview_sha256:values[6],row_count:values[8],valid_count:values[9],invalid_count:values[10],inserted_count:values[11],updated_count:values[12],unchanged_count:values[13],actor_identity_id:values[14],expires_at:values[15],status:'previewed',version:1};return {rows:[batch]};
   case 'import-batch:lock':return {rows:batch?[batch]:[]};
   case 'import-map:insert':values[2].forEach((key,i)=>sourceMappings.set(key,{external_key:key,target_subject_id:values[3][i],source_row_hash:values[4][i],target_version:1,current_target_version:1,current_target_status:'active'}));return {rows:[],rowCount:values[2].length};
   case 'import-batch:commit':batch={...batch,status:'committed',inserted_count:values[2],updated_count:values[3],unchanged_count:values[4],version:2};return {rows:[batch]};
   case 'import-map:review-conflicts':return {rows:values[2].map(external_key=>({external_key,target_subject_id:randomUUID(),source_row_hash:'a'.repeat(64),target_version:1,current_target_version:2}))};
   case 'import-party:insert':case 'import-person:insert':case 'import-subject:insert':case 'import-party-event:insert':return {rows:[],rowCount:1};
   default:throw new Error(`Unexpected query ${marker}`);
  }
 }})};
 const service=createCrmImportService({tenantPool,moduleService:{authorize:async()=>({allowed:true})},reconciliationSecret:'local-test-only-long-review-secret'});
 return {service,calls,base:{tenantId,actorIdentityId,actorRole:'admin',csv,mapping,sourceSystem:'uploaded-file',idempotencyKey:randomUUID()}};
}
test('preview and commit bind selected mapping, exact source, idempotency and canonical persisted fields',async()=>{
 const f=fixture(),preview=await f.service.previewPeople(f.base);assert.equal(preview.sourceSha256,hash(csv));assert.equal(preview.mappingSha256,hash(JSON.stringify(mapping)));
 await assert.rejects(f.service.previewPeople({...f.base,mapping:{...mapping,firstName:'Family name',lastName:'Given name'}}),{status:409});
 const commit={...f.base,batchId:preview.batchId,expectedVersion:preview.version,expectedSourceSha256:preview.sourceSha256};
 await assert.rejects(f.service.commitPeople({...commit,mapping:{...mapping,firstName:'Family name',lastName:'Given name'}}),{status:409});assert.equal(f.calls.some(call=>call.sql.includes('import-party:insert')),false);
 const result=await f.service.commitPeople(commit);assert.equal(result.status,'committed');assert.equal(result.insertedCount,1);
 const person=f.calls.find(call=>call.sql.includes('import-person:insert'));assert.deepEqual(person.values.slice(2,4),[['Ada'],['Lovelace']]);assert.equal(f.calls.find(call=>call.sql.includes('import-party:insert')).values[2][0],'Ada, Lovelace');
 assert.equal((await f.service.commitPeople(commit)).status,'committed');assert.equal(f.calls.filter(call=>call.sql.includes('import-person:insert')).length,1);
});
test('reconciliation review derives keys from the selected source column and rejects invalid mappings before SQL',async()=>{
 const f=fixture(),review=await f.service.reviewPeopleMappingConflicts(f.base);assert.equal(review.conflicts[0].externalKey,'A-7');const request=f.calls.find(call=>call.sql.includes('review-conflicts'));assert.deepEqual(request.values[2],['A-7']);
 const before=f.calls.length;await assert.rejects(f.service.reviewPeopleMappingConflicts({...f.base,mapping:{...mapping,externalKey:'Unknown'}}),{status:400});assert.equal(f.calls.length,before);
});
test('import HTTP forwards validated Unicode mapping on preview, commit and conflict review with trusted actor',async t=>{
 const calls=[],tenantId=randomUUID(),actorIdentityId=randomUUID(),app=express(),pass=(req,res,next)=>next();app.use(express.text({type:'text/csv'}));app.use(express.json());
 installCrmRoutes(app,{crmService:{},crmImportService:{previewPeople:async input=>{calls.push(input);return {};},commitPeople:async input=>{calls.push(input);return {};},reviewPeopleMappingConflicts:async input=>{calls.push(input);return {conflicts:[]};}},requireTenantSession:(req,res,next)=>{req.productionSession={tenantId,identityId:actorIdentityId,membership:{role:'admin'}};next();},requireCsrf:pass,requireRecentAuthentication:pass});app.use((error,req,res,next)=>res.status(error.status||500).json({error:error.message}));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));const origin=`http://127.0.0.1:${server.address().port}/api/crm/imports`;
 const unicode={...mapping,displayName:'全名'},source=csv.replace('Full name','全名');
 const request=(path,query)=>fetch(origin+path+query,{method:'POST',headers:{'Content-Type':'text/csv','X-Source-System':'upload','Idempotency-Key':'test','If-Match':'1','X-Source-SHA256':hash(source)},body:source});
 for(const path of ['/preview',`/${randomUUID()}/commit`,'/mappings/review']){const response=await request(path,'?mapping='+encodeURIComponent(JSON.stringify(unicode)));assert.ok(response.ok,await response.text());const actual=calls.at(-1);assert.deepEqual(actual.mapping,unicode);assert.equal(actual.csv,source);assert.equal(actual.tenantId,tenantId);assert.equal(actual.actorIdentityId,actorIdentityId);}
 for(const query of ['?mapping=broken','?mapping=null','?mapping=%7B%7D','?mapping='+encodeURIComponent(JSON.stringify({...unicode,tenantId:'fake'})),'?mapping=a&mapping=b','?actorRole=owner','?mapping='+encodeURIComponent('x'.repeat(4097))])assert.equal((await request('/preview',query)).status,400);
 assert.equal(calls.length,3);
});
