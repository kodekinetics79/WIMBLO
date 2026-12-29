import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {installGrantsRoutes} from '../server/production/grantsRoutes.js';
import {requireModule} from '../server/production/moduleService.js';
import {PersistenceError,PERSISTENCE_CODES} from '../server/persistence/index.js';

const tenantId=randomUUID(),identityId=randomUUID();
const grantId=randomUUID(),funderId=randomUUID(),milestoneId=randomUUID(),documentId=randomUUID(),linkId=randomUUID(),giftId=randomUUID(),ownerId=randomUUID();
const pass=(req,res,next)=>next();
const refuse=(req,res)=>res.status(403).json({error:'refused',code:'MIDDLEWARE_REFUSED'});
const session=(role='staff')=>(req,res,next)=>{req.productionSession={tenantId,identityId,membership:{role}};next();};

const modulesFor=(states={})=>{
  const calls=[];
  return {calls,authorize:async({tenantId:tenant,code,action})=>{
    calls.push({tenant,code,action});
    const state=states[code]??'enabled',allowed=state==='enabled'||(['suspended','retiring'].includes(state)&&['read','export'].includes(action));
    return {allowed,state,code,action};
  }};
};
const SERVICE_METHODS=['listGrants','getGrant','createGrant','updateGrant','changeStage','reopenGrant','amendAward','addDocument','archiveDocument','listMilestones','getMilestone','createMilestone','updateMilestone','completeMilestone','reopenMilestone','linkGift','unlinkGift','getReconciliation','getSummary','recordExpenditure','reverseExpenditure','createOutcome','reviseOutcome','retireOutcome','submitResult','acceptResult','rejectResult','withdrawResult'];
function stubService(fail=null){
  const calls=[],service=Object.fromEntries(SERVICE_METHODS.map(name=>[name,async input=>{calls.push([name,input]);if(fail)throw fail;return {name,marker:true};}]));
  return {calls,service};
}
function buildApp({service,role='staff',csrf=pass,recent=pass,states={},modules=modulesFor(states)}={}){
  const app=express();
  app.locals.moduleService=modules;
  app.use(express.json({limit:'64kb',strict:true,type:'application/json'}));
  installGrantsRoutes(app,{grantsService:service,requireTenantSession:session(role),requireCsrf:csrf,requireRecentAuthentication:recent,requireModule});
  app.use((error,req,res,next)=>{
    if(res.headersSent)return next(error);
    const status=error.status||500;
    res.status(status).json(status>=500?{error:'Internal service error.',code:'INTERNAL_ERROR'}:{error:'Request was refused.',code:'REQUEST_REFUSED',reason:error.code});
  });
  return {app,modules};
}
async function request(app,path,{method='GET',body,headers={}}={}){
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const response=await fetch(`http://127.0.0.1:${server.address().port}/api/grants${path}`,{method,headers:{'Content-Type':'application/json',...headers},body:body===undefined?undefined:JSON.stringify(body)});
    const text=await response.text();let json=null;try{json=JSON.parse(text);}catch{/* non-JSON body */}
    return {status:response.status,json,headers:response.headers};
  }finally{await new Promise(resolve=>server.close(resolve));}
}

const sha='a'.repeat(64);
const externalDocument={title:'Award letter',category:'agreement',docStatus:'final',evidenceDate:'2026-05-01',source:'external',externalLocation:'https://example.org/letter.pdf',sha256:sha};
const definition={name:'Meals served',measure:'Meals handed out',unitKind:'count',direction:'at_least',baseline:'0',target:'1000',targetDate:'2026-12-31'};
// [method, path, body, minimum role, service method, success status]
const ROUTES=[
  ['GET','/',undefined,'viewer','listGrants',200],
  ['POST','/',{funderPartyId:funderId,name:'Community fund',currency:'USD',requestedCents:500000,applicationDeadline:'2026-09-01'},'staff','createGrant',201],
  ['GET','/summary',undefined,'viewer','getSummary',200],
  ['GET','/milestones',undefined,'viewer','listMilestones',200],
  ['GET',`/milestones/${milestoneId}`,undefined,'viewer','getMilestone',200],
  ['PATCH',`/milestones/${milestoneId}`,{expectedVersion:1,expectedGrantVersion:2,name:'Report'},'staff','updateMilestone',200],
  ['POST',`/milestones/${milestoneId}/complete`,{expectedVersion:1,expectedGrantVersion:2,completedOn:'2026-06-01',documentId,reference:'filed',confirmed:true},'staff','completeMilestone',200],
  ['POST',`/milestones/${milestoneId}/reopen`,{expectedVersion:2,reason:'filed in error'},'staff','reopenMilestone',200],
  ['POST',`/documents/${documentId}/archive`,{expectedVersion:1,reason:'superseded'},'admin','archiveDocument',200],
  ['POST',`/gift-links/${linkId}/unlink`,{expectedVersion:1,reason:'wrong grant'},'staff','unlinkGift',200],
  ['GET',`/${grantId}`,undefined,'viewer','getGrant',200],
  ['PATCH',`/${grantId}`,{expectedVersion:1,name:'Renamed'},'staff','updateGrant',200],
  ['POST',`/${grantId}/stage`,{expectedVersion:1,toStage:'preparing'},'staff','changeStage',200],
  ['POST',`/${grantId}/reopen`,{expectedVersion:3,toStage:'submitted',reason:'new information'},'admin','reopenGrant',200],
  ['POST',`/${grantId}/award`,{expectedVersion:3,awardedCents:300000,reason:'amended'},'staff','amendAward',200],
  ['POST',`/${grantId}/documents`,externalDocument,'staff','addDocument',201],
  ['POST',`/${grantId}/milestones`,{expectedGrantVersion:1,name:'Final report',kind:'report',dueDate:'2026-12-01',ownerIdentityId:ownerId,reminderDaysBefore:14},'staff','createMilestone',201],
  ['POST',`/${grantId}/gift-links`,{giftId,expectedGiftVersion:2,expectedGrantVersion:3},'staff','linkGift',201],
  ['GET',`/${grantId}/reconciliation?asOf=2026-06-15`,undefined,'viewer','getReconciliation',200],
  ['POST',`/${grantId}/expenditures`,{requestId:linkId,amountCents:1000,spentOn:'2026-05-01',category:'Salaries',description:'May payroll'},'staff','recordExpenditure',201],
  ['POST',`/expenditures/${linkId}/reverse`,{requestId:linkId,reason:'entered twice'},'admin','reverseExpenditure',201],
  ['POST',`/${grantId}/outcomes`,{requestId:linkId,...definition},'staff','createOutcome',201],
  ['POST',`/${grantId}/outcomes/${linkId}/revise`,{requestId:linkId,expectedVersion:1,reason:'funder changed it',...definition},'staff','reviseOutcome',200],
  ['POST',`/${grantId}/outcomes/${linkId}/retire`,{requestId:linkId,expectedVersion:1,reason:'mistyped'},'admin','retireOutcome',200],
  ['POST',`/${grantId}/outcomes/${linkId}/results`,{requestId:linkId,expectedVersion:1,periodStart:'2026-05-01',periodEnd:'2026-05-31',value:'12',method:'Sign-in sheets',documentId},'staff','submitResult',201],
  ['POST',`/${grantId}/results/${linkId}/accept`,{requestId:linkId,expectedVersion:1},'admin','acceptResult',200],
  ['POST',`/${grantId}/results/${linkId}/reject`,{requestId:linkId,expectedVersion:1,reason:'wrong period'},'admin','rejectResult',200],
  ['POST',`/${grantId}/results/${linkId}/withdraw`,{requestId:linkId,expectedVersion:1,reason:'wrong file'},'staff','withdrawResult',200]
].map(([method,path,body,role,serviceMethod,ok])=>({method,path,body,role,serviceMethod,ok,write:method!=='GET'}));
const call=(app,route,over={})=>request(app,route.path,{method:route.method,body:route.body,headers:{...route.headers,...over.headers}});
const ROLE_RANK={viewer:0,staff:1,admin:2};

test('every service method is reachable through exactly one route',()=>{
  assert.deepEqual([...new Set(ROUTES.map(route=>route.serviceMethod))].sort(),[...SERVICE_METHODS].sort());
});

test('a disabled grants pack refuses every route with MODULE_UNAVAILABLE and never reaches the service',async()=>{
  const {calls,service}=stubService(),{app}=buildApp({service,states:{grants:'disabled'}});
  for(const route of ROUTES){
    const response=await call(app,route);
    assert.equal(response.status,403,`${route.method} ${route.path}`);assert.equal(response.json.code,'MODULE_UNAVAILABLE');assert.equal(response.json.module,'grants');
  }
  assert.equal(calls.length,0);
});

test('a suspended grants pack serves reads and refuses every write before the service',async()=>{
  const {calls,service}=stubService(),{app}=buildApp({service,role:'owner',states:{grants:'suspended'}});
  for(const route of ROUTES){
    const response=await call(app,route);
    if(route.write){assert.equal(response.status,403,`${route.method} ${route.path}`);assert.equal(response.json.code,'MODULE_UNAVAILABLE');}
    else assert.equal(response.status,200,`${route.method} ${route.path}`);
  }
  assert.deepEqual(calls.map(([name])=>name).sort(),ROUTES.filter(route=>!route.write).map(route=>route.serviceMethod).sort());
});

test('reads ask the grants pack for read; writes ask for write',async()=>{
  const {service}=stubService();
  const reads=buildApp({service});await call(reads.app,ROUTES[0]);
  assert.deepEqual(reads.modules.calls,[{tenant:tenantId,code:'grants',action:'read'}]);
  const writes=buildApp({service});await call(writes.app,ROUTES[1]);
  assert.deepEqual(writes.modules.calls,[{tenant:tenantId,code:'grants',action:'write'}]);
});

test('success statuses and the service method each route calls',async()=>{
  for(const route of ROUTES){
    const {calls,service}=stubService(),{app}=buildApp({service,role:'admin'});
    const response=await call(app,route);
    assert.equal(response.status,route.ok,`${route.method} ${route.path}`);
    assert.equal(calls.length,1,route.path);assert.equal(calls[0][0],route.serviceMethod,route.path);
  }
});

test('role gates: viewers only read, staff write, owner and admin reopen grants and archive documents',async()=>{
  for(const route of ROUTES)for(const role of ['viewer','staff','admin','owner','helper']){
    const {calls,service}=stubService(),{app}=buildApp({service,role});
    const response=await call(app,route),rank=ROLE_RANK[role==='owner'?'admin':role];
    const needed=ROLE_RANK[route.role==='owner'?'admin':route.role],allowed=rank!==undefined&&rank>=needed;
    assert.equal(response.status,allowed?route.ok:403,`${role} ${route.method} ${route.path}`);
    if(!allowed)assert.equal(calls.length,0,`${role} ${route.method} ${route.path}`);
  }
});

test('writes are refused by CSRF or a stale authentication before the module is even asked',async()=>{
  for(const [name,over] of [['csrf',{csrf:refuse}],['recent',{recent:refuse}]]){
    const {calls,service}=stubService(),{app,modules}=buildApp({service,...over});
    for(const route of ROUTES.filter(item=>item.write)){
      const response=await call(app,route);
      assert.equal(response.status,403,`${name} ${route.path}`);assert.equal(response.json.code,'MIDDLEWARE_REFUSED');
    }
    assert.equal(calls.length,0);assert.equal(modules.calls.length,0);
    // Reads never run the write-only middleware.
    assert.equal((await call(app,ROUTES[0])).status,200);
  }
});

test('the session middleware runs first on every route',async()=>{
  const {calls,service}=stubService(),app=express();
  app.locals.moduleService=modulesFor();app.use(express.json());
  installGrantsRoutes(app,{grantsService:service,requireTenantSession:refuse,requireCsrf:pass,requireRecentAuthentication:pass,requireModule});
  for(const route of ROUTES)assert.equal((await request(app,route.path,{method:route.method,body:route.body})).status,403,route.path);
  assert.equal(calls.length,0);
});

test('the actor and tenant come from the session, never from the body or query',async()=>{
  const {calls,service}=stubService(),{app}=buildApp({service,role:'admin'});
  const create=ROUTES[1];
  assert.equal((await request(app,create.path,{method:'POST',body:{...create.body,tenantId:randomUUID()}})).status,400);
  assert.equal((await request(app,create.path,{method:'POST',body:{...create.body,actorIdentityId:randomUUID()}})).status,400);
  assert.equal((await request(app,'/?tenantId='+randomUUID())).status,400);
  assert.equal(calls.length,0);
  await request(app,create.path,{method:'POST',body:create.body});
  assert.deepEqual([calls[0][1].tenantId,calls[0][1].actorRole,calls[0][1].actorIdentityId],[tenantId,'admin',identityId]);
});

test('request bodies are strict: unknown keys, wrong types and bad identifiers return 400 without reaching the service',async()=>{
  for(const route of ROUTES.filter(item=>item.write&&item.body)){
    const {calls,service}=stubService(),{app}=buildApp({service,role:'admin'});
    const extra=await call(app,{...route,body:{...route.body,surprise:1}});
    assert.equal(extra.status,400,`unknown key ${route.path}`);
    const empty=await call(app,{...route,body:{}});
    assert.equal(empty.status,400,`empty ${route.path}`);
    assert.equal(calls.length,0,route.path);
  }
  const {service,calls}=stubService(),{app}=buildApp({service,role:'admin'});
  for(const bad of ['nope','1234','00000000-0000-0000-0000-000000000000x']){
    for(const path of [`/${bad}`,`/milestones/${bad}`,`/${bad}/reconciliation`])assert.equal((await request(app,path)).status,400,path);
    assert.equal((await request(app,`/documents/${bad}/archive`,{method:'POST',body:{expectedVersion:1,reason:'x'}})).status,400);
    assert.equal((await request(app,`/gift-links/${bad}/unlink`,{method:'POST',body:{expectedVersion:1,reason:'x'}})).status,400);
  }
  assert.equal(calls.length,0);
});

test('gift linking requires just the selected gift ID and the two reviewed versions',async()=>{
  const {service,calls}=stubService(),{app}=buildApp({service});
  const link=body=>request(app,`/${grantId}/gift-links`,{method:'POST',body});
  const selected={giftId,expectedGiftVersion:2,expectedGrantVersion:3};
  for(const field of ['expectedGiftVersion','expectedGrantVersion']){
    for(const bad of [undefined,null,0,-1,1.5,'2'])assert.equal((await link({...selected,[field]:bad})).status,400);
  }
  assert.equal((await link({giftId})).status,400);
  assert.equal((await link({...selected,amountCents:1})).status,400);
  assert.equal(calls.length,0);
  assert.equal((await link(selected)).status,201);
  assert.deepEqual(calls,[['linkGift',{...selected,grantId,tenantId,actorRole:'staff',actorIdentityId:identityId}]]);
});

test('static paths are not captured by /:grantId',async()=>{
  const {calls,service}=stubService(),{app}=buildApp({service});
  await request(app,'/summary');await request(app,'/milestones');
  assert.deepEqual(calls.map(([name])=>name),['getSummary','listMilestones']);
});

test('field rules: dates, money, currency, enumerations and the confirmation flag',async()=>{
  const {service}=stubService(),{app}=buildApp({service,role:'admin'});
  const create=ROUTES[1],post=body=>request(app,'/',{method:'POST',body:{...create.body,...body}});
  assert.equal((await post({})).status,201);
  for(const bad of [{requestedCents:1.5},{requestedCents:-1},{requestedCents:1_000_000_000_001},{requestedCents:'100'},{currency:'usd'},{currency:'US'},{applicationDeadline:'2026-02-30'},{applicationDeadline:'06/01/2026'},{stage:'awarded'},{name:''},{name:'x'.repeat(251)},{funderPartyId:'nope'},{notes:'x'.repeat(8001)}])
    assert.equal((await post(bad)).status,400,JSON.stringify(bad));
  assert.equal((await post({stage:'preparing',externalRef:'ref-1',notes:null})).status,201);
  const complete=ROUTES.find(route=>route.serviceMethod==='completeMilestone');
  for(const bad of [{confirmed:false},{confirmed:'true'},{reference:''},{completedOn:'2026-13-01'},{documentId:'nope'},{expectedGrantVersion:0}])
    assert.equal((await request(app,complete.path,{method:'POST',body:{...complete.body,...bad}})).status,400,JSON.stringify(bad));
  const stage=ROUTES.find(route=>route.serviceMethod==='changeStage');
  for(const bad of [{toStage:'archived'},{expectedVersion:0},{awardedCents:0},{awardedCents:1_000_000_000_001},{submittedOn:'yesterday'}])
    assert.equal((await request(app,stage.path,{method:'POST',body:{...stage.body,...bad}})).status,400,JSON.stringify(bad));
  assert.equal((await request(app,stage.path,{method:'POST',body:{...stage.body,toStage:'awarded',decisionDate:'2026-06-01',awardedCents:250000,awardPeriodStart:'2026-07-01',awardPeriodEnd:'2027-06-30'}})).status,200);
  const reopen=ROUTES.find(route=>route.serviceMethod==='reopenGrant');
  for(const toStage of ['declined','closed','prospect'])assert.equal((await request(app,reopen.path,{method:'POST',body:{...reopen.body,toStage}})).status,400,toStage);
  assert.equal((await request(app,reopen.path,{method:'POST',body:{...reopen.body,reason:''}})).status,400);
});

test('document registration enforces the object versus external shapes',async()=>{
  const {service,calls}=stubService(),{app}=buildApp({service}),path=`/${grantId}/documents`;
  const post=body=>request(app,path,{method:'POST',body});
  assert.equal((await post(externalDocument)).status,201);
  const object={title:'Proposal',category:'proposal',docStatus:'final',evidenceDate:'2026-05-01',source:'object',objectId:'obj-1',objectRevision:2};
  assert.equal((await post(object)).status,201);
  assert.equal((await post({...object,sha256:sha})).status,201);
  const before=calls.length;
  for(const bad of [{...object,objectRevision:undefined},{...object,objectId:undefined},{...object,externalLocation:'https://x.example'},{...externalDocument,sha256:undefined},{...externalDocument,externalLocation:undefined},{...externalDocument,objectId:'obj-1'},
    {...externalDocument,sha256:'A'.repeat(64)},{...externalDocument,sha256:'abc'},{...externalDocument,category:'photo'},{...externalDocument,docStatus:'archived'},{...externalDocument,visibility:'public'},{...externalDocument,sizeBytes:-1},{...externalDocument,evidenceDate:'2026-02-31'},{...externalDocument,source:'upload'}])
    assert.equal((await post(bad)).status,400,JSON.stringify(bad));
  assert.equal(calls.length,before);
});

test('list queries are parsed: numeric limit, cursors, enums, dates; unknown parameters are refused',async()=>{
  const {calls,service}=stubService(),{app}=buildApp({service,role:'viewer'});
  await request(app,`/?stage=awarded&funderPartyId=${funderId}&deadlineFrom=2026-01-01&deadlineTo=2026-12-31&limit=25&cursor=abc`);
  assert.deepEqual(calls[0][1],{stage:'awarded',funderPartyId:funderId,deadlineFrom:'2026-01-01',deadlineTo:'2026-12-31',limit:25,cursor:'abc',tenantId,actorRole:'viewer',actorIdentityId:identityId});
  await request(app,`/milestones?from=2026-01-01&to=2026-02-01&status=open&kind=report&ownerIdentityId=${ownerId}&grantId=${grantId}&limit=10&cursor=c`);
  assert.deepEqual(calls[1][1],{from:'2026-01-01',to:'2026-02-01',status:'open',kind:'report',ownerIdentityId:ownerId,grantId,limit:10,cursor:'c',tenantId,actorRole:'viewer',actorIdentityId:identityId});
  await request(app,'/summary?asOf=2026-03-01');
  assert.equal(calls[2][1].asOf,'2026-03-01');
  const before=calls.length;
  for(const path of ['/?stage=won','/?limit=0','/?limit=101','/?limit=abc','/?deadlineFrom=nope','/?funderPartyId=x','/?extra=1','/milestones?status=done','/milestones?kind=x','/milestones?limit=1000','/summary?asOf=2026-02-30','/summary?extra=1',`/${grantId}/reconciliation?asOf=nope`,`/${grantId}?x=1`])
    assert.equal((await request(app,path)).status,400,path);
  assert.equal(calls.length,before);
});

test('responses wrap entities as the contract says and pass reads through unwrapped',async()=>{
  const {service}=stubService(),{app}=buildApp({service,role:'admin'});
  const body=route=>call(app,ROUTES.find(item=>item.serviceMethod===route)).then(response=>response.json);
  const wrapped={createGrant:'grant',updateGrant:'grant',changeStage:'grant',reopenGrant:'grant',amendAward:'grant',addDocument:'document',archiveDocument:'document',createMilestone:'milestone',updateMilestone:'milestone',completeMilestone:'milestone',reopenMilestone:'milestone',linkGift:'giftLink',unlinkGift:'giftLink'};
  for(const [method,key] of Object.entries(wrapped))assert.deepEqual(await body(method),{[key]:{name:method,marker:true}},method);
  for(const method of ['listGrants','getGrant','listMilestones','getMilestone','getReconciliation','getSummary'])assert.deepEqual(await body(method),{name:method,marker:true},method);
});

test('there are no delete routes and no other verbs',async()=>{
  const {service}=stubService(),{app}=buildApp({service,role:'owner'});
  for(const [method,path] of [['DELETE',`/${grantId}`],['DELETE',`/milestones/${milestoneId}`],['DELETE',`/documents/${documentId}`],['PUT',`/${grantId}`],['DELETE',`/gift-links/${linkId}`]])
    assert.ok([404,405].includes((await request(app,path,{method})).status),`${method} ${path}`);
});

test('service errors keep their status; an unexpected error is a generic 500',async()=>{
  for(const [code,status] of [[PERSISTENCE_CODES.NOT_FOUND,404],[PERSISTENCE_CODES.CONFLICT,409],[PERSISTENCE_CODES.INVALID,400],[PERSISTENCE_CODES.ISOLATION,403],[PERSISTENCE_CODES.UNAVAILABLE,503]]){
    const {service}=stubService(new PersistenceError(code,'boom')),{app}=buildApp({service});
    assert.equal((await call(app,ROUTES[10])).status,status,code);
  }
  const {service}=stubService(new Error('secret detail')),{app}=buildApp({service});
  const response=await call(app,ROUTES[10]);
  assert.equal(response.status,500);assert.doesNotMatch(JSON.stringify(response.json),/secret/);
});

test('the installer validates its dependencies and mounts one router at /api/grants',()=>{
  const {service}=stubService(),deps={grantsService:service,requireTenantSession:pass,requireCsrf:pass,requireRecentAuthentication:pass,requireModule};
  assert.throws(()=>installGrantsRoutes(null,deps),/Express app/);
  assert.throws(()=>installGrantsRoutes(express(),{...deps,grantsService:undefined}),/grantsService/);
  for(const key of ['requireTenantSession','requireCsrf','requireRecentAuthentication','requireModule'])assert.throws(()=>installGrantsRoutes(express(),{...deps,[key]:undefined}),new RegExp(key));
  assert.equal(typeof installGrantsRoutes(express(),deps),'function');
});

// ---- application wiring ----

const appConfig=()=>({
  processRole:'web',appOrigin:'https://crm.example.test',cookieName:'wimblo_session',mfaEncryptionKey:'11'.repeat(32),sessionSecret:'s'.repeat(40),
  network:{trustedProxyCidrs:['127.0.0.1/32']},limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30_000},publicMetadata:()=>({mode:'saas',processRole:'web'})
});
const fakePool=()=>({healthy:async()=>true,withAdminSession:async fn=>fn({query:async()=>({rows:[],rowCount:0})}),withTenantSession:async(_tenant,fn)=>fn({query:async()=>({rows:[],rowCount:0})}),withTransaction:async(_tenant,fn)=>fn({query:async()=>({rows:[],rowCount:0})}),end:async()=>{}});
async function appRequest(app,path,options={}){
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  try{return await fetch(`http://127.0.0.1:${server.address().port}${path}`,{...options,headers:{'X-Forwarded-Proto':'https',Origin:'https://crm.example.test',...(options.headers||{})}});}
  finally{await new Promise(resolve=>server.close(resolve));}
}

test('the production app builds its default services with grants wired in and mounts /api/grants behind the session',async()=>{
  const {createProductionApp}=await import('../server/production/app.js');
  const app=createProductionApp({config:appConfig(),controlPool:fakePool(),tenantPool:fakePool(),clock:()=>new Date('2026-12-11T12:00:00Z')});
  // Unauthenticated requests are refused by the session middleware (401), which proves the router is mounted; an unknown path is the generic 404.
  for(const [method,path] of [['GET','/api/grants'],['GET','/api/grants/summary'],['GET','/api/grants/milestones'],['POST','/api/grants'],['GET','/api/fundraising/gifts']]){
    const response=await appRequest(app,path,{method});
    assert.equal(response.status,401,`${method} ${path}`);
  }
  assert.equal((await appRequest(app,'/api/grants-nope')).status,404);
});

test('explicit services without grantsService do not mount the grants routes',async()=>{
  const {createProductionApp}=await import('../server/production/app.js');
  const app=createProductionApp({config:appConfig(),controlPool:fakePool(),tenantPool:fakePool(),clock:()=>new Date('2026-12-11T12:00:00Z'),services:{
    identityService:{},mfaService:{},sessionService:{cookieName:'wimblo_session',authenticate:async()=>null,verifyCsrf:()=>false,isRecent:()=>false},moduleService:{authorize:async()=>({allowed:false})}
  }});
  assert.equal((await appRequest(app,'/api/grants')).status,404);
});
