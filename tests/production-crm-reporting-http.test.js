import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {DEFAULT_PEOPLE_MAPPING} from '../shared/peopleCsvMapping.js';
import {installCrmRoutes} from '../server/production/crmRoutes.js';
import {PERSISTENCE_CODES,persistenceFail} from '../server/persistence/contract.js';

const tenantId=randomUUID(),identityId=randomUUID(),batchId=randomUUID();
const pass=(req,res,next)=>next(),refuse=(req,res)=>res.status(403).json({error:'refused'});
const session=role=>(req,res,next)=>{req.productionSession={tenantId,identityId,membership:{role}};next();};
const core={listParties:async()=>[],getParty:async()=>({}),createPerson:async()=>({}),createOrganization:async()=>({}),updateParty:async()=>({}),listContacts:async()=>[],createContact:async()=>({}),listRelationships:async()=>[],createRelationship:async()=>({}),listPipelines:async()=>[],ensureDefaultPipeline:async()=>({}),listLeads:async()=>[],createLead:async()=>({}),convertLead:async()=>({}),listOpportunities:async()=>[],changeOpportunityStage:async()=>({}),createActivity:async()=>({}),createTask:async()=>({}),updateTask:async()=>({}),createNote:async()=>({}),reviseNote:async()=>({}),linkAttachment:async()=>({}),changeSubjectOwner:async()=>({}),listTimeline:async()=>({items:[],nextCursor:null})};

function appFor({role='admin',csrf=pass,recent=pass,calls=[],reportingOverride={},importsOverride={}}={}){
 const app=express();app.use('/api/crm/imports',express.text({type:'text/csv',limit:'1mb'}));app.use(express.json());
 const reporting={dashboard:async input=>(calls.push(['dashboard',input]),{total:1}),executeReport:async input=>(calls.push(['executeReport',input]),{rows:[]}),dueTasks:async input=>(calls.push(['dueTasks',input]),{rows:[]}),saveReport:async input=>(calls.push(['saveReport',input]),{}),updateReport:async input=>(calls.push(['updateReport',input]),{}),exportReport:async input=>(calls.push(['exportReport',input]),{csv:'name\r\nAda\r\n',filename:'wimblo-parties.csv',rowCount:1}),...reportingOverride};
 const imports={previewPeople:async input=>(calls.push(['previewPeople',input]),{batchId}),commitPeople:async input=>(calls.push(['commitPeople',input]),{batchId,status:'committed'}),...importsOverride};
 installCrmRoutes(app,{crmService:core,crmReportingService:reporting,crmImportService:imports,requireTenantSession:session(role),requireCsrf:csrf,requireRecentAuthentication:recent});
 app.use((error,req,res,next)=>{if(res.headersSent)return next(error);res.status(error.status||500).json({error:'refused'});});return app;
}
async function request(app,path,{method='GET',body,type='application/json',headers={}}={}){const server=app.listen(0,'127.0.0.1');await once(server,'listening');try{return await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method,headers:{'Content-Type':type,...headers},body:body===undefined?undefined:type==='application/json'?JSON.stringify(body):body});}finally{await new Promise(resolve=>server.close(resolve));}}

test('reporting and import routes propagate tenant actor and bounded acquisition',async()=>{
 const calls=[],app=appFor({calls});
 assert.equal((await request(app,'/api/crm/dashboard?dataset=opportunities&from=2026-01-01&to=2026-12-31')).status,200);
 assert.equal((await request(app,'/api/crm/reports/execute',{method:'POST',body:{definition:{dataset:'parties',columns:['displayName']}}})).status,200);
 const reportId=randomUUID();
 assert.equal((await request(app,`/api/crm/reports/${reportId}`,{method:'PATCH',body:{name:'Updated',expectedVersion:1,definition:{dataset:'parties',columns:['displayName']}}})).status,200);
 const exported=await request(app,'/api/crm/exports',{method:'POST',body:{definition:{dataset:'parties',columns:['displayName']}}});assert.equal(exported.status,200);assert.match(exported.headers.get('content-type'),/text\/csv/);assert.equal(exported.headers.get('x-content-type-options'),'nosniff');
 const csv='external_key,display_name,first_name,last_name\r\n1,Ada,Ada,Lovelace\r\n';
 assert.equal((await request(app,'/api/crm/imports/preview',{method:'POST',body:csv,type:'text/csv',headers:{'Idempotency-Key':'i-1','X-Source-System':'legacy'}})).status,201);
 assert.equal((await request(app,`/api/crm/imports/${batchId}/commit`,{method:'POST',body:csv,type:'text/csv',headers:{'Idempotency-Key':'i-1','X-Source-System':'legacy','If-Match':'1','X-Source-SHA256':'a'.repeat(64)}})).status,200);
 for(const [,input] of calls){assert.equal(input.tenantId,tenantId);assert.equal(input.actorIdentityId,identityId);}
 assert.equal(calls.find(([name])=>name==='previewPeople')[1].csv,csv);
 assert.equal(calls.find(([name])=>name==='updateReport')[1].reportId,reportId);
 assert.equal(calls.find(([name])=>name==='commitPeople')[1].batchId,batchId);
});

test('the home page reads due tasks through a fixed definition that a caller can only date',async()=>{
 const calls=[],app=appFor({role:'viewer',calls});
 assert.equal((await request(app,'/api/crm/due-tasks?through=2026-12-27&dataset=gifts')).status,200);
 assert.deepEqual(calls.map(([name,input])=>[name,input.tenantId,input.actorRole,input.through,input.definition,input.dataset]),[['dueTasks',tenantId,'viewer','2026-12-27',undefined,undefined]]);
 for(const query of ['','?through=tomorrow','?through=2026-12-27&through=2026-12-28'])assert.equal((await request(app,'/api/crm/due-tasks'+query)).status,400,query);
 assert.equal(calls.length,1);
});

test('viewer can read dashboards but cannot save, export or import and middleware blocks writes',async()=>{
 assert.equal((await request(appFor({role:'viewer'}),'/api/crm/dashboard?dataset=parties&from=2026-01-01&to=2026-01-02')).status,200);
 const body={definition:{dataset:'parties',columns:['displayName']}};
 const csv='external_key,display_name,first_name,last_name\n1,A,A,A\n',importHeaders={'Idempotency-Key':'x','X-Source-System':'legacy'};
 for(const [path,method,payload,type,headers] of [
  ['/api/crm/reports','POST',{...body,name:'My report'},'application/json',{}],
  [`/api/crm/reports/${randomUUID()}`,'PATCH',{...body,name:'My report',expectedVersion:1},'application/json',{}],
  ['/api/crm/exports','POST',body,'application/json',{}],
  ['/api/crm/imports/preview','POST',csv,'text/csv',importHeaders],
  [`/api/crm/imports/${batchId}/commit`,'POST',csv,'text/csv',{...importHeaders,'If-Match':'1','X-Source-SHA256':'a'.repeat(64)}]
 ]){
  assert.equal((await request(appFor({role:'viewer'}),path,{method,body:payload,type,headers})).status,403);
  assert.equal((await request(appFor({csrf:refuse}),path,{method,body:payload,type,headers})).status,403);
  assert.equal((await request(appFor({recent:refuse}),path,{method,body:payload,type,headers})).status,403);
 }
});

test('stale sources and unknown or cross-tenant artifact IDs return safe refusals',async()=>{
 const csv='external_key,display_name,first_name,last_name\n1,A,A,A\n',headers={'Idempotency-Key':'x','X-Source-System':'legacy','If-Match':'1','X-Source-SHA256':'a'.repeat(64)};
 const stale=appFor({importsOverride:{commitPeople:async()=>persistenceFail(PERSISTENCE_CODES.CONFLICT,'sensitive stale source detail')}});
 const staleResponse=await request(stale,`/api/crm/imports/${batchId}/commit`,{method:'POST',body:csv,type:'text/csv',headers});
 assert.equal(staleResponse.status,409);assert.deepEqual(await staleResponse.json(),{error:'refused'});
 for(const artifactId of [randomUUID(),randomUUID()]){
  const app=appFor({
   reportingOverride:{updateReport:async()=>persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'cross-tenant report detail')},
   importsOverride:{commitPeople:async()=>persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'cross-tenant batch detail')}
  });
  const reportResponse=await request(app,`/api/crm/reports/${artifactId}`,{method:'PATCH',body:{name:'Updated',expectedVersion:1,definition:{dataset:'parties',columns:['displayName']}}});
  const batchResponse=await request(app,`/api/crm/imports/${artifactId}/commit`,{method:'POST',body:csv,type:'text/csv',headers});
  assert.equal(reportResponse.status,404);assert.deepEqual(await reportResponse.json(),{error:'refused'});
  assert.equal(batchResponse.status,404);assert.deepEqual(await batchResponse.json(),{error:'refused'});
 }
});

test('import route accepts only an explicit canonical entity type, defaults to people and forwards scoped identity',async()=>{
 const calls=[],app=appFor({calls,importsOverride:{
  previewEntity:async input=>(calls.push(['previewEntity',input]),{batchId,entityType:input.entityType}),
  commitEntity:async input=>(calls.push(['commitEntity',input]),{batchId,entityType:input.entityType,status:'committed'})
 }});
 const csv='external_key,display_name,legal_name\n1,Test,Test Foundation\n',base={'Idempotency-Key':'typed','X-Source-System':'legacy'};
 const valid=['people','organizations','contacts','relationships'];
 for(const entityType of [undefined,...valid]){
  const headers={...base,...(entityType===undefined?{}:{'X-Entity-Type':entityType})};
  const preview=await request(app,'/api/crm/imports/preview',{method:'POST',body:csv,type:'text/csv',headers});
  assert.equal(preview.status,201);
  assert.equal((await preview.json()).batch.entityType,entityType??'people');
  const commit=await request(app,`/api/crm/imports/${batchId}/commit`,{method:'POST',body:csv,type:'text/csv',headers:{...headers,'If-Match':'1','X-Source-SHA256':'a'.repeat(64)}});
  assert.equal(commit.status,200);assert.equal((await commit.json()).batch.entityType,entityType??'people');
 }
 assert.equal(calls.length,10);
 for(const [method,input] of calls){assert.equal(input.tenantId,tenantId);assert.equal(input.actorIdentityId,identityId);assert.equal(input.actorRole,'admin');assert.ok(valid.includes(input.entityType));assert.equal(input.csv,csv);if(method==='commitEntity'){assert.equal(input.expectedVersion,1);assert.equal(input.expectedSourceSha256,'a'.repeat(64));}}
 for(const invalid of ['', 'Organization', 'person','all','people, organizations','__proto__']){
  const headers={...base,'X-Entity-Type':invalid};
  assert.equal((await request(app,'/api/crm/imports/preview',{method:'POST',body:csv,type:'text/csv',headers})).status,400);
  assert.equal((await request(app,`/api/crm/imports/${batchId}/commit`,{method:'POST',body:csv,type:'text/csv',headers:{...headers,'If-Match':'1','X-Source-SHA256':'a'.repeat(64)}})).status,400);
 }
 assert.equal(calls.length,10,'invalid entity type should not call import service');
});

test('typed imports fail closed when only legacy people importer is installed and typed mapping review fails closed',async()=>{
 const calls=[],app=appFor({calls,importsOverride:{reviewPeopleMappingConflicts:async input=>(calls.push(['review',input]),{conflicts:[]})}});
 const csv='external_key,display_name,first_name,last_name\n1,A,A,A\n',base={'Idempotency-Key':'legacy','X-Source-System':'legacy','X-Entity-Type':'organizations'};
 assert.equal((await request(app,'/api/crm/imports/preview',{method:'POST',body:csv,type:'text/csv',headers:base})).status,400);
 assert.equal((await request(app,`/api/crm/imports/${batchId}/commit`,{method:'POST',body:csv,type:'text/csv',headers:{...base,'If-Match':'1','X-Source-SHA256':'a'.repeat(64)}})).status,400);
 assert.equal((await request(app,'/api/crm/imports/mappings/review',{method:'POST',body:csv,type:'text/csv',headers:base})).status,400);
 assert.equal(calls.length,0);
});

test('mapping review and reconciliation allow people and organizations only and bind scoped identity and entity type',async()=>{
 const calls=[],app=appFor({calls,importsOverride:{
  reviewEntityMappingConflicts:async input=>(calls.push(['review',input]),{conflicts:[]}),
  reconcileEntityMapping:async input=>(calls.push(['reconcile',input]),{entityType:input.entityType,targetVersion:2})
 }});
 const csv='external_key,display_name,legal_name\n1,Example,Example Foundation\n',body={reviewedToken:'opaque-reviewed-token',reason:'Reviewed exact manual correction.'};
 for(const entityType of [undefined,'people','organizations']){
  const headers=entityType===undefined?{}:{'X-Entity-Type':entityType};
  assert.equal((await request(app,'/api/crm/imports/mappings/review',{method:'POST',body:csv,type:'text/csv',headers:{'X-Source-System':'legacy',...headers}})).status,200);
  const reconcile=await request(app,'/api/crm/imports/mappings/reconcile',{method:'POST',body,headers});assert.equal(reconcile.status,200);assert.equal((await reconcile.json()).mapping.entityType,entityType??'people');
  assert.deepEqual(calls.at(-2),['review',{csv,sourceSystem:'legacy',...(entityType===undefined?{mapping:DEFAULT_PEOPLE_MAPPING}:{}),tenantId,actorIdentityId:identityId,actorRole:'admin',auditSession:{tenantId,identityId,membership:{role:'admin'}},entityType:entityType??'people'}]);
  assert.deepEqual(calls.at(-1),['reconcile',{...body,tenantId,actorIdentityId:identityId,actorRole:'admin',auditSession:{tenantId,identityId,membership:{role:'admin'}},entityType:entityType??'people'}]);
 }
 for(const entityType of ['contacts','relationships','invalid']){
  const headers={'X-Entity-Type':entityType};
  assert.equal((await request(app,'/api/crm/imports/mappings/review',{method:'POST',body:csv,type:'text/csv',headers:{...headers,'X-Source-System':'legacy'}})).status,400);
  assert.equal((await request(app,'/api/crm/imports/mappings/reconcile',{method:'POST',body,headers})).status,400);
 }
 assert.equal(calls.length,6);
});

test('import commit must carry an exact SHA-256 digest and explicit positive integer version before service dispatch',async()=>{
 const calls=[],app=appFor({calls});
 const csv='external_key,display_name,first_name,last_name\n1,A,A,A\n',base={'Idempotency-Key':'key','X-Source-System':'legacy'};
 for(const badHeaders of [
  {'If-Match':'1'}, {'If-Match':'1','X-Source-SHA256':''},{'If-Match':'1','X-Source-SHA256':'a'.repeat(63)},{'If-Match':'1','X-Source-SHA256':'g'.repeat(64)},{'If-Match':'1','X-Source-SHA256':'a'.repeat(65)},
  {'X-Source-SHA256':'a'.repeat(64)},{'If-Match':'0','X-Source-SHA256':'a'.repeat(64)},{'If-Match':'1e0','X-Source-SHA256':'a'.repeat(64)},{'If-Match':'1.0','X-Source-SHA256':'a'.repeat(64)},{'If-Match':'9007199254740992','X-Source-SHA256':'a'.repeat(64)}
 ]){
  assert.equal((await request(app,`/api/crm/imports/${batchId}/commit`,{method:'POST',body:csv,type:'text/csv',headers:{...base,...badHeaders}})).status,400,JSON.stringify(badHeaders));
 }
 assert.equal(calls.length,0);
});

test('legacy people uploads ignore existing_party_id unless the caller explicitly chooses the typed template',async()=>{
 const calls=[],app=appFor({importsOverride:{
  previewEntity:async input=>(calls.push(input),{batchId}),commitEntity:async input=>(calls.push(input),{batchId,status:'committed'})
 }});
 const body='external_key,display_name,first_name,last_name,existing_party_id\nA,Ada Lovelace,Ada,Lovelace,'+randomUUID()+'\n';
 for(const typed of [false,true]){
  const headers={'X-Source-System':'legacy','Idempotency-Key':'csv','If-Match':'1','X-Source-SHA256':'a'.repeat(64),...(typed?{'X-Entity-Type':'people'}:{})};
  for(const path of ['preview',batchId+'/commit']){
   const res=await request(app,'/api/crm/imports/'+path,{method:'POST',type:'text/csv',body,headers});
   assert.ok(res.ok);
   assert.equal(calls.at(-1).csv,body);
   assert.deepEqual(calls.at(-1).mapping,typed?undefined:DEFAULT_PEOPLE_MAPPING);
  }
 }
 assert.equal(calls.length,4);
});

test('saved report paging accepts one optional UUID and never forwards arbitrary page controls',async()=>{
 const calls=[],id=randomUUID();
 const app=appFor({reportingOverride:{listReports:async input=>{
  calls.push(input);return {reports:[],hasMore:false};
 }}});
 for(const query of ['?before=bad','?before='+id+'&before='+id,'?limit=1&offset=10','?before=']){
  assert.equal((await request(app,'/api/crm/reports'+query)).status,400);
 }
 assert.equal(calls.length,0);
 assert.equal((await request(app,'/api/crm/reports?limit=100&before='+id)).status,200);
 assert.equal(calls[0].before,id);
 assert.equal(calls[0].limit,100);
 assert.equal(calls[0].tenantId,tenantId);
});

test('typed CSV mapping header is bounded, entity-specific and unambiguous across every CSV operation',async()=>{
 const received=[];
 const capture=async input=>{received.push(input);return {batchId};};
 const app=appFor({importsOverride:{previewEntity:capture,commitEntity:capture,reviewEntityMappingConflicts:capture}});
 const mapping={externalKey:'Identifiant',displayName:'Nom déclaré',legalName:'会社'};
 const headers={'Idempotency-Key':'mapped','If-Match':'1','X-Source-SHA256':'a'.repeat(64),'X-Source-System':'source',
  'X-Entity-Type':'organizations','X-Column-Mapping':Buffer.from(JSON.stringify(mapping)).toString('base64url')};
 const body='Identifiant,Nom déclaré,会社\r\n1,Acme,Acme\r\n';
 const post=(path,h=headers)=>request(app,'/api/crm/imports/'+path,{method:'POST',type:'text/csv',body,headers:h});
 for(const [path,status] of [['preview',201],[batchId+'/commit',200],['mappings/review',200]]){
  assert.equal((await post(path)).status,status);
  assert.deepEqual(received.at(-1).mapping,mapping);
  assert.equal(received.at(-1).csv,body);
 }
 for(const encoded of ['', 'not json', 'a'.repeat(5500),headers['X-Column-Mapping']+'=',Buffer.from('{}').toString('base64url'),
   Buffer.from(JSON.stringify({...mapping,existingPartyId:'link'})).toString('base64url')]){
  assert.equal((await post('preview',{...headers,'X-Column-Mapping':encoded})).status,400);
 }
 assert.equal((await post('preview?mapping='+encodeURIComponent(JSON.stringify(mapping)))).status,400);
 assert.equal((await post('preview',{...headers,'X-Entity-Type':'contacts'})).status,400);
 assert.equal(received.length,3);
});
