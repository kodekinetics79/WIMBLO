import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {installCrmRoutes} from '../server/production/crmRoutes.js';

const tenantId=randomUUID();
const pass=(req,res,next)=>next();
const session=(role,identityId)=>(req,res,next)=>{req.productionSession={tenantId,identityId,membership:{role}};next();};

function buildApp({role='staff',identityId=randomUUID(),crmService={},crmReportingService,crmImportService}={}){
  const app=express();
  app.use('/api/crm/imports',express.text({type:'text/csv',limit:'1mb'}));
  app.use(express.json());
  installCrmRoutes(app,{crmService,crmReportingService,crmImportService,requireTenantSession:session(role,identityId),requireCsrf:pass,requireRecentAuthentication:pass});
  app.use((error,req,res,next)=>res.status(error.status||500).json({error:'refused'}));
  return app;
}
async function request(app,path,{method='GET',body,type='application/json',headers={}}={}){
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  try{return await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method,headers:{'Content-Type':type,...headers},body:body===undefined?undefined:type==='application/json'?JSON.stringify(body):body});}
  finally{await new Promise(resolve=>server.close(resolve));}
}

test('lead conversion no longer requires currency or amount; the lead supplies them',async()=>{
  const calls=[];
  const app=buildApp({crmService:{convertLead:async input=>(calls.push(input),{lead:{},opportunity:{}})}});
  const response=await request(app,`/api/crm/leads/${randomUUID()}/convert`,{method:'POST',body:{expectedVersion:1,name:'Expansion',probability:10,expectedCloseDate:'2026-12-31'}});
  assert.equal(response.status,201);
  assert.equal(calls[0].currency,undefined);
  assert.equal(calls[0].amountCents,undefined);
  const bad=await request(app,`/api/crm/leads/${randomUUID()}/convert`,{method:'POST',body:{expectedVersion:1,name:'Expansion',probability:10,expectedCloseDate:'2026-12-31',currency:'US'}});
  assert.equal(bad.status,400);
});

test('GET /api/crm/reports lists saved reports for any read role with tenant, actor and a validated limit',async()=>{
  for(const role of ['owner','admin','staff','viewer']){
    const calls=[],identityId=randomUUID();
    const reporting={listReports:async input=>(calls.push(input),{reports:[{reportId:randomUUID(),name:'R',dataset:'parties',version:1}],hasMore:false})};
    const app=buildApp({role,identityId,crmReportingService:reporting});
    const response=await request(app,'/api/crm/reports?limit=25');
    assert.equal(response.status,200,role);
    const body=await response.json();
    assert.equal(body.reports.length,1);
    assert.equal(body.hasMore,false);
    const {auditSession,...context}=calls[0];assert.deepEqual(context,{tenantId,actorRole:role,actorIdentityId:identityId,limit:25});assert.equal(auditSession.identityId,identityId);
    await request(app,'/api/crm/reports');
    const {auditSession:secondAudit,...secondContext}=calls[1];assert.deepEqual(secondContext,{tenantId,actorRole:role,actorIdentityId:identityId,limit:undefined});assert.equal(secondAudit.identityId,identityId);
  }
});

test('GET /api/crm/reports rejects bad limits, unknown roles and is absent without a reporting service',async()=>{
  let calls=0;
  const reporting={listReports:async()=>{calls++;return {reports:[],hasMore:false};}};
  for(const limit of ['0','101','abc','1.5','-1'])assert.equal((await request(buildApp({crmReportingService:reporting}),`/api/crm/reports?limit=${limit}`)).status,400,limit);
  assert.equal((await request(buildApp({role:'guest',crmReportingService:reporting}),'/api/crm/reports')).status,403);
  assert.equal(calls,0);
  assert.equal((await request(buildApp(),'/api/crm/reports')).status,404);
});

const csv='external_key,display_name,first_name,last_name\n1,A,A,A\n';
const importHeaders={'Idempotency-Key':'k-1','X-Source-System':'legacy'};
const exportBody={definition:{dataset:'parties',columns:['displayName']}};
const reportBody={...exportBody,name:'My report'};
const privileged=batchId=>[
  ['/api/crm/exports','POST',exportBody,'application/json',{}],
  ['/api/crm/imports/preview','POST',csv,'text/csv',importHeaders],
  ['/api/crm/imports/mappings/review','POST',csv,'text/csv',{'X-Source-System':'legacy'}],
  ['/api/crm/imports/mappings/reconcile','POST',{reviewedToken:'opaque',reason:'Reviewed manual correction.'},'application/json',{}],
  [`/api/crm/imports/${batchId}/commit`,'POST',csv,'text/csv',{...importHeaders,'If-Match':'1','X-Source-SHA256':'a'.repeat(64)}]
];
const reportingStub=(calls)=>({exportReport:async input=>(calls.push(['export',input]),{csv:'a\r\n',filename:'x.csv'}),saveReport:async input=>(calls.push(['save',input]),{}),updateReport:async input=>(calls.push(['update',input]),{}),executeReport:async()=>({rows:[]}),dashboard:async()=>({total:1})});
const importStub=(calls)=>({previewPeople:async input=>(calls.push(['preview',input]),{}),reviewPeopleMappingConflicts:async input=>(calls.push(['review',input]),{}),reconcilePeopleMapping:async input=>(calls.push(['reconcile',input]),{}),commitPeople:async input=>(calls.push(['commit',input]),{})});

test('export and every import route are limited to owner and admin',async()=>{
  const batchId=randomUUID();
  for(const role of ['owner','admin']){
    const calls=[],app=buildApp({role,crmReportingService:reportingStub(calls),crmImportService:importStub(calls)});
    for(const [path,method,body,type,headers] of privileged(batchId)){
      const response=await request(app,path,{method,body,type,headers});
      assert.ok(response.status>=200&&response.status<300,`${role} ${path} ${response.status}`);
    }
    assert.equal(calls.length,5,role);
  }
  for(const role of ['staff','viewer']){
    const calls=[],app=buildApp({role,crmReportingService:reportingStub(calls),crmImportService:importStub(calls)});
    for(const [path,method,body,type,headers] of privileged(batchId))assert.equal((await request(app,path,{method,body,type,headers})).status,403,`${role} ${path}`);
    assert.equal(calls.length,0,role);
  }
});

test('staff keeps ordinary write access, including saving reports, and viewers still cannot write',async()=>{
  const calls=[],service={createPerson:async input=>(calls.push(['person',input]),{partyId:randomUUID()}),createNote:async()=>({})};
  const reporting=reportingStub(calls),app=buildApp({role:'staff',crmService:service,crmReportingService:reporting});
  assert.equal((await request(app,'/api/crm/people',{method:'POST',body:{displayName:'Ada',firstName:'Ada',lastName:'Lovelace'}})).status,201);
  assert.equal((await request(app,'/api/crm/reports',{method:'POST',body:reportBody})).status,201);
  assert.equal((await request(app,`/api/crm/reports/${randomUUID()}`,{method:'PATCH',body:{...reportBody,expectedVersion:1}})).status,200);
  assert.equal((await request(app,'/api/crm/reports/execute',{method:'POST',body:exportBody})).status,200);
  assert.equal((await request(app,'/api/crm/dashboard?dataset=parties&from=2026-01-01&to=2026-01-02')).status,200);
  assert.deepEqual(calls.map(([name])=>name),['person','save','update']);
  const viewer=buildApp({role:'viewer',crmService:service,crmReportingService:reporting});
  assert.equal((await request(viewer,'/api/crm/people',{method:'POST',body:{displayName:'Ada',firstName:'Ada',lastName:'Lovelace'}})).status,403);
});

test('party writes take the actor from the session, never from the request body',async()=>{
  const calls=[],identityId=randomUUID(),spoof=randomUUID(),partyId=randomUUID(),other=randomUUID();
  const record=name=>async input=>(calls.push([name,input]),{});
  const app=buildApp({role:'staff',identityId,crmService:{createPerson:record('person'),createOrganization:record('organization'),updateParty:record('update'),createContact:record('contact'),createRelationship:record('relationship')}});
  const spoofed={actorIdentityId:spoof,actorRole:'owner',tenantId:randomUUID()};
  await request(app,'/api/crm/people',{method:'POST',body:{displayName:'Ada',firstName:'Ada',lastName:'L',...spoofed}});
  await request(app,'/api/crm/organizations',{method:'POST',body:{displayName:'Ada',legalName:'Ada LLC',...spoofed}});
  await request(app,`/api/crm/parties/${partyId}`,{method:'PATCH',body:{displayName:'B',expectedVersion:1,...spoofed}});
  await request(app,`/api/crm/parties/${partyId}/contacts`,{method:'POST',body:{type:'email',value:'a@b.invalid',...spoofed}});
  assert.equal((await request(app,'/api/crm/relationships',{method:'POST',body:{fromPartyId:partyId,toPartyId:other,type:'other',effectiveFrom:'2026-01-02',...spoofed}})).status,400);
  await request(app,'/api/crm/relationships',{method:'POST',body:{fromPartyId:partyId,toPartyId:other,type:'other',effectiveFrom:'2026-01-02'}});
  assert.equal(calls.length,5);
  for(const [name,input] of calls){
    assert.equal(input.actorIdentityId,identityId,name);
    assert.equal(input.actorRole,'staff',name);
    assert.equal(input.tenantId,tenantId,name);
  }
});

test('default pipeline setup answers 201 when created and 200 when the existing default was returned',async()=>{
  const stages=[
    {stageId:randomUUID(),name:'Discovery',kind:'open',position:1,probability:10},
    {stageId:randomUUID(),name:'Won',kind:'won',position:2,probability:100},
    {stageId:randomUUID(),name:'Lost',kind:'lost',position:3,probability:0}
  ];
  const flagged=created=>Object.defineProperty({pipelineId:randomUUID(),isDefault:true,stages:[]},'created',{value:created});
  for(const [pipeline,status] of [[flagged(true),201],[flagged(false),200],[{pipelineId:randomUUID()},201]]){
    const response=await request(buildApp({crmService:{ensureDefaultPipeline:async()=>pipeline}}),'/api/crm/pipelines/default',{method:'POST',body:{name:'Default',stages}});
    assert.equal(response.status,status);
    const body=await response.json();
    assert.deepEqual(Object.keys(body),['pipeline']);
    assert.equal('created' in body.pipeline,false);
    assert.equal(body.pipeline.pipelineId,pipeline.pipelineId);
  }
});

test('relationship listing passes a validated partyId and direction to the service',async()=>{
  const calls=[],partyId=randomUUID();
  const app=buildApp({role:'viewer',crmService:{listRelationships:async input=>(calls.push(input),[])}});
  for(const direction of ['both','from','to'])assert.equal((await request(app,`/api/crm/relationships?partyId=${partyId}&direction=${direction}&limit=20`)).status,200,direction);
  assert.deepEqual(calls.map(call=>[call.partyId,call.direction,call.limit]),[[partyId,'both',20],[partyId,'from',20],[partyId,'to',20]]);
  assert.equal((await request(app,'/api/crm/relationships')).status,200);
  assert.deepEqual([calls[3].partyId,calls[3].direction],[null,'both']);
  for(const query of ['partyId=nope','direction=sideways',`partyId=${partyId}&partyId=${partyId}`])assert.equal((await request(app,`/api/crm/relationships?${query}`)).status,400,query);
  assert.equal(calls.length,4);
});

test('organization employee counts beyond the column range are refused before the service',async()=>{
  const calls=[];
  const app=buildApp({crmService:{createOrganization:async input=>(calls.push(input),{})}});
  const body={displayName:'Acme',legalName:'Acme Ltd'};
  const over=await request(app,'/api/crm/organizations',{method:'POST',body:{...body,employeeCount:2147483648}});
  assert.equal(over.status,400);
  assert.equal(calls.length,0);
  const edge=await request(app,'/api/crm/organizations',{method:'POST',body:{...body,employeeCount:2147483647}});
  assert.equal(edge.status,201);
});

test('a client cannot declare a contact verified',async()=>{
  const calls=[];
  const app=buildApp({crmService:{createContact:async input=>(calls.push(input),{})}});
  const path=`/api/crm/parties/${randomUUID()}/contacts`,body={type:'email',value:'ada@example.invalid'};
  for(const verifiedAt of ['2025-05-01T00:00:00.000Z',null]){
    assert.equal((await request(app,path,{method:'POST',body:{...body,verifiedAt}})).status,400,String(verifiedAt));
  }
  assert.equal(calls.length,0);
  assert.equal((await request(app,path,{method:'POST',body})).status,201);
  assert.equal(calls[0].verifiedAt,undefined);
});
