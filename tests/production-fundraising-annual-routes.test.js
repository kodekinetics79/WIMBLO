import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {installFundraisingReceiptRoutes} from '../server/production/fundraisingReceiptRoutes.js';
import {PERSISTENCE_CODES,persistenceFail} from '../server/persistence/index.js';

const tenantId=randomUUID(),sessionIdentity=randomUUID(),annualReceiptId=randomUUID(),partyId=randomUUID(),receiptId=randomUUID();
const digest='a'.repeat(64);
const pass=(req,res,next)=>next();

function stubGuards(role,{csrf=pass}={}){
  const writeCalls=[];
  const session=(req,res,next)=>{req.productionSession={tenantId,identityId:sessionIdentity,membership:{role}};next();};
  const roleGate=roles=>(req,res,next)=>{
    if(!roles.includes(req.productionSession.membership.role))return persistenceFail(PERSISTENCE_CODES.ISOLATION,'An authorized fundraising role is required.');
    next();
  };
  return {writeCalls,guards:{read:[session],write:roles=>{writeCalls.push(roles);return [session,csrf,roleGate(roles)];}}};
}
const annual=(over={})=>({annualReceiptId,partyId,partyName:'Ada',calendarYear:2026,currency:'USD',status:'prepared',receiptNumber:null,profileVersion:1,snapshot:{},snapshotSha256:digest,monetaryCents:100,giftCount:1,issueDate:null,channel:null,priorReceiptId:null,voidReason:null,version:1,createdAt:'2026-12-11T00:00:00.000Z',...over});
const NAMES=['previewAnnualReceipt','prepareAnnualReceipt','listAnnualReceipts','getAnnualReceipt','issueAnnualReceipt','voidAnnualReceipt','reissueAnnualReceipt'];
function recordingAnnual(overrides={}){
  const calls=[];
  const make=name=>async input=>{
    calls.push([name,input]);
    return name==='previewAnnualReceipt'?{partyId,calendarYear:2026,eligible:[{currency:'USD',giftCount:1,totalCents:100}],blockers:[]}
      :name==='listAnnualReceipts'?{annualReceipts:[annual()],nextCursor:null}:{...annual(),gifts:[],events:[]};
  };
  return {calls,service:{...Object.fromEntries(NAMES.map(name=>[name,make(name)])),...overrides}};
}
const individualService=()=>({
  ...Object.fromEntries(['getReceiptProfile','approveReceiptProfile','listReceipts','getReceipt','prepareReceipt','issueReceipt','voidReceipt','reissueReceipt','getReceiptPolicy','approveReceiptPolicy'].map(name=>[name,async()=>({receiptId})]))
});

function buildApp({role='staff',annualService=recordingAnnual().service,csrf=pass}={}){
  const app=express();
  app.use(express.json({limit:'16kb',strict:true,type:'application/json'}));
  const router=express.Router();
  const stub=stubGuards(role,{csrf});
  installFundraisingReceiptRoutes(router,{receiptService:individualService(),annualReceiptService:annualService,guards:stub.guards});
  app.use('/api/fundraising',router);
  app.use((error,req,res,next)=>{
    if(res.headersSent)return next(error);
    const status=error.status||(error.type==='entity.parse.failed'?400:500);
    res.status(status).json({error:status>=500?'Internal service error.':'Request was refused.',code:error.code??'ERROR'});
  });
  return {app,stub};
}
async function request(app,path,{method='GET',body,raw}={}){
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  try{
    const response=await fetch(`http://127.0.0.1:${server.address().port}/api/fundraising${path}`,{method,headers:{'Content-Type':'application/json'},body:raw??(body===undefined?undefined:JSON.stringify(body))});
    const text=await response.text();
    let parsed=null;try{parsed=text?JSON.parse(text):null;}catch{parsed=text;}
    return {status:response.status,body:parsed};
  }finally{
    await new Promise(resolve=>server.close(resolve));
  }
}
const ctx=role=>({tenantId,actorRole:role,actorIdentityId:sessionIdentity});
const prepareBody={partyId,calendarYear:2026,currency:'USD',profileVersion:1};
const issueBody={expectedVersion:1,preparationDigest:digest,issueDate:'2026-12-10',channel:'print',printed:true,handSigned:true};

test('the annual service is optional: without it the annual routes are simply not mounted and the individual routes are unchanged',async()=>{
  const router=express.Router();
  installFundraisingReceiptRoutes(router,{receiptService:individualService(),guards:stubGuards('staff').guards});
  const app=express();app.use('/api/fundraising',router);
  assert.equal((await request(app,'/annual-receipts')).status,404);
  assert.equal((await request(app,'/annual-receipts/preview')).status,404);
  assert.equal((await request(app,'/receipts')).status,200);
  assert.throws(()=>installFundraisingReceiptRoutes(express.Router(),{receiptService:individualService(),annualReceiptService:{},guards:stubGuards('staff').guards}),TypeError);
  assert.throws(()=>installFundraisingReceiptRoutes(express.Router(),{receiptService:individualService(),annualReceiptService:{...recordingAnnual().service,voidAnnualReceipt:undefined},guards:stubGuards('staff').guards}),TypeError);
});

test('mounts exactly the seven annual routes after the individual ones, preview before the id route, all behind a guard chain',()=>{
  const mounted=[];
  const router=new Proxy({},{get:(target,method)=>(path,...handlers)=>{mounted.push({method:String(method).toUpperCase(),path,handlers:handlers.length});}});
  const stub=stubGuards('staff');
  installFundraisingReceiptRoutes(router,{receiptService:individualService(),annualReceiptService:recordingAnnual().service,guards:stub.guards});
  const annualRoutes=mounted.filter(route=>route.path.startsWith('/annual-receipts'));
  assert.deepEqual(annualRoutes.map(route=>`${route.method} ${route.path}`),[
    'GET /annual-receipts/preview','GET /annual-receipts','GET /annual-receipts/:annualReceiptId','POST /annual-receipts',
    'POST /annual-receipts/:annualReceiptId/issue','POST /annual-receipts/:annualReceiptId/void','POST /annual-receipts/:annualReceiptId/reissue'
  ]);
  assert.equal(mounted.length,10+7);
  assert.ok(annualRoutes.every(route=>route.handlers>=2),'every route runs behind its guard chain');
  assert.ok(mounted.findIndex(route=>route.path==='/annual-receipts/preview')<mounted.findIndex(route=>route.path==='/annual-receipts/:annualReceiptId'));
  assert.deepEqual(stub.writeCalls,[['owner','admin','staff'],['owner','admin'],['owner']],'annual writes reuse the staff guard chain; no new role list');
});

test('GET preview: static route is not captured by the id route; query is strict; tenant and actor come from the session',async()=>{
  const fixture=recordingAnnual();
  const {app}=buildApp({role:'viewer',annualService:fixture.service});
  const ok=await request(app,`/annual-receipts/preview?partyId=${partyId}&calendarYear=2026&currency=USD`);
  assert.equal(ok.status,200);assert.deepEqual(ok.body,{partyId,calendarYear:2026,eligible:[{currency:'USD',giftCount:1,totalCents:100}],blockers:[]});
  assert.deepEqual(fixture.calls,[['previewAnnualReceipt',{partyId,calendarYear:2026,currency:'USD',...ctx('viewer')}]]);
  const bare=await request(app,`/annual-receipts/preview?partyId=${partyId}&calendarYear=1900`);
  assert.equal(bare.status,200);assert.deepEqual(fixture.calls.at(-1)[1],{partyId,calendarYear:1900,...ctx('viewer')});
  assert.equal(fixture.calls.some(call=>call[0]==='getAnnualReceipt'),false,'preview is never treated as an id');
  for(const query of ['','?partyId='+partyId,'?calendarYear=2026',`?partyId=nope&calendarYear=2026`,`?partyId=${partyId}&calendarYear=26`,`?partyId=${partyId}&calendarYear=abc`,`?partyId=${partyId}&calendarYear=2026.5`,`?partyId=${partyId}&calendarYear=-2026`,
    `?partyId=${partyId}&calendarYear=2026&currency=usd`,`?partyId=${partyId}&calendarYear=2026&currency=USDX`,`?partyId=${partyId}&calendarYear=2026&surprise=1`,`?partyId=${partyId}&partyId=${partyId}&calendarYear=2026`,`?partyId=${partyId}&calendarYear=2026&tenantId=${randomUUID()}`])
    assert.equal((await request(app,`/annual-receipts/preview${query}`)).status,400,query);
  assert.equal(fixture.calls.length,2,'refused queries never reach the service');
});

test('GET list and detail: filters, limit, cursor and uuid ids; responses are keyed annualReceipts/nextCursor and annualReceipt',async()=>{
  const fixture=recordingAnnual();
  const {app}=buildApp({role:'viewer',annualService:fixture.service});
  const list=await request(app,`/annual-receipts?status=issued&partyId=${partyId}&calendarYear=2026&limit=25&cursor=abc_-123`);
  assert.equal(list.status,200);assert.deepEqual(Object.keys(list.body).sort(),['annualReceipts','nextCursor']);assert.equal(list.body.annualReceipts.length,1);
  assert.deepEqual(fixture.calls[0],['listAnnualReceipts',{status:'issued',partyId,calendarYear:2026,limit:25,cursor:'abc_-123',...ctx('viewer')}]);
  const bare=await request(app,'/annual-receipts');
  assert.equal(bare.status,200);assert.deepEqual(fixture.calls.at(-1)[1],ctx('viewer'));
  const detail=await request(app,`/annual-receipts/${annualReceiptId}`);
  assert.deepEqual([detail.status,detail.body.annualReceipt.annualReceiptId,Array.isArray(detail.body.annualReceipt.gifts)],[200,annualReceiptId,true]);
  assert.deepEqual(fixture.calls.at(-1),['getAnnualReceipt',{annualReceiptId,...ctx('viewer')}]);
  const count=fixture.calls.length;
  for(const query of ['?status=archived','?partyId=nope','?calendarYear=1800x','?calendarYear=20266','?limit=0','?limit=101','?limit=abc','?surprise=1','?status=issued&status=voided','?cursor='+'x'.repeat(1001),'?cursor=bad cursor!'])assert.equal((await request(app,`/annual-receipts${query}`)).status,400,query);
  assert.equal((await request(app,'/annual-receipts/not-a-uuid')).status,400);
  assert.equal(fixture.calls.length,count,'invalid reads never reach the service');
});

test('POST /annual-receipts: strict body, 201 with the receipt, tenant and actor from the session only',async()=>{
  const fixture=recordingAnnual();
  const {app}=buildApp({annualService:fixture.service});
  const created=await request(app,'/annual-receipts',{method:'POST',body:prepareBody});
  assert.equal(created.status,201);assert.equal(created.body.annualReceipt.status,'prepared');
  assert.deepEqual(fixture.calls[0],['prepareAnnualReceipt',{...prepareBody,...ctx('staff')}]);
  const noCurrency=await request(app,'/annual-receipts',{method:'POST',body:{partyId,calendarYear:2026,profileVersion:2}});
  assert.equal(noCurrency.status,201);assert.deepEqual(fixture.calls.at(-1)[1],{partyId,calendarYear:2026,profileVersion:2,...ctx('staff')});
  for(const extra of [{tenantId:randomUUID()},{actorIdentityId:randomUUID()},{actorRole:'owner'},{status:'issued'},{receiptNumber:'R-1'},{giftIds:[randomUUID()]},{totalCents:5}])assert.equal((await request(app,'/annual-receipts',{method:'POST',body:{...prepareBody,...extra}})).status,400,JSON.stringify(extra));
  for(const bad of [{partyId:'nope'},{calendarYear:'2026'},{calendarYear:2026.5},{calendarYear:1899},{calendarYear:10000},{currency:'usd'},{currency:'USDX'},{currency:5},{profileVersion:0},{profileVersion:'1'}])assert.equal((await request(app,'/annual-receipts',{method:'POST',body:{...prepareBody,...bad}})).status,400,JSON.stringify(bad));
  for(const key of ['partyId','calendarYear','profileVersion']){const {[key]:omitted,...rest}=prepareBody;void omitted;assert.equal((await request(app,'/annual-receipts',{method:'POST',body:rest})).status,400,`missing ${key}`);}
  assert.equal((await request(app,'/annual-receipts',{method:'POST',body:[prepareBody]})).status,400);
  assert.equal((await request(app,'/annual-receipts',{method:'POST',raw:'{not json'})).status,400);
  assert.equal((await request(app,'/annual-receipts',{method:'POST'})).status,400);
  assert.equal(fixture.calls.length,2,'refused bodies never reach the service');
});

test('POST issue requires the print and hand-sign confirmation and passes the preparation digest through',async()=>{
  const fixture=recordingAnnual();
  const {app}=buildApp({annualService:fixture.service});
  const ok=await request(app,`/annual-receipts/${annualReceiptId}/issue`,{method:'POST',body:issueBody});
  assert.equal(ok.status,200);
  assert.deepEqual(fixture.calls[0],['issueAnnualReceipt',{...issueBody,annualReceiptId,...ctx('staff')}]);
  const refused=[{channel:'email'},{printed:false},{handSigned:false},{printed:'true'},{expectedVersion:0},{preparationDigest:'abc'},{preparationDigest:'A'.repeat(64)},{issueDate:'12/10/2026'},{issueDate:'2026-02-30'},
    {receiptNumber:'R-00000001'},{actorIdentityId:randomUUID()},{snapshotSha256:digest}];
  for(const bad of refused)assert.equal((await request(app,`/annual-receipts/${annualReceiptId}/issue`,{method:'POST',body:{...issueBody,...bad}})).status,400,JSON.stringify(bad));
  for(const key of Object.keys(issueBody)){const {[key]:omitted,...rest}=issueBody;void omitted;assert.equal((await request(app,`/annual-receipts/${annualReceiptId}/issue`,{method:'POST',body:rest})).status,400,`missing ${key}`);}
  assert.equal((await request(app,'/annual-receipts/nope/issue',{method:'POST',body:issueBody})).status,400);
  assert.equal(fixture.calls.length,1);
});

test('void and reissue bodies are strict; reissue answers 201 and carries the profile version',async()=>{
  const fixture=recordingAnnual();
  const {app}=buildApp({annualService:fixture.service});
  const voided=await request(app,`/annual-receipts/${annualReceiptId}/void`,{method:'POST',body:{expectedVersion:2,reason:'Mistake'}});
  assert.equal(voided.status,200);
  assert.deepEqual(fixture.calls[0],['voidAnnualReceipt',{expectedVersion:2,reason:'Mistake',annualReceiptId,...ctx('staff')}]);
  for(const bad of [{},{expectedVersion:2},{reason:'x'},{expectedVersion:2,reason:''},{expectedVersion:2,reason:'   '},{expectedVersion:2,reason:'x'.repeat(2001)},{expectedVersion:'2',reason:'x'},{expectedVersion:2,reason:'x',extra:1}])assert.equal((await request(app,`/annual-receipts/${annualReceiptId}/void`,{method:'POST',body:bad})).status,400,JSON.stringify(bad));
  const reissue={expectedVersion:3,reason:'Corrected employee',profileVersion:1};
  const ok=await request(app,`/annual-receipts/${annualReceiptId}/reissue`,{method:'POST',body:reissue});
  assert.equal(ok.status,201);assert.deepEqual(fixture.calls.at(-1),['reissueAnnualReceipt',{...reissue,annualReceiptId,...ctx('staff')}]);
  for(const bad of [{...reissue,partyId},{...reissue,priorReceiptId:randomUUID()},{reason:'x',profileVersion:1},{expectedVersion:3,profileVersion:1},{...reissue,profileVersion:0},{...reissue,reason:''},{...reissue,expectedVersion:0},{...reissue,tenantId:randomUUID()}])assert.equal((await request(app,`/annual-receipts/${annualReceiptId}/reissue`,{method:'POST',body:bad})).status,400,JSON.stringify(bad));
  assert.equal(fixture.calls.length,2);
});

test('role gates: viewers read but cannot prepare, issue, void or reissue; staff can; csrf failures stop before parsing',async()=>{
  const fixture=recordingAnnual();
  const {app}=buildApp({role:'viewer',annualService:fixture.service});
  const attempts=[['/annual-receipts',prepareBody],[`/annual-receipts/${annualReceiptId}/issue`,issueBody],[`/annual-receipts/${annualReceiptId}/void`,{expectedVersion:2,reason:'x'}],[`/annual-receipts/${annualReceiptId}/reissue`,{expectedVersion:3,reason:'x',profileVersion:1}]];
  for(const [path,body] of attempts)assert.equal((await request(app,path,{method:'POST',body})).status,403,path);
  assert.equal(fixture.calls.length,0);
  assert.equal((await request(app,'/annual-receipts')).status,200);
  assert.equal((await request(app,`/annual-receipts/preview?partyId=${partyId}&calendarYear=2026`)).status,200);
  const staff=buildApp({role:'staff',annualService:fixture.service});
  assert.deepEqual(await Promise.all(attempts.map(([path,body])=>request(staff.app,path,{method:'POST',body}).then(r=>r.status))),[201,200,200,201]);
  const refuse=(req,res)=>res.status(403).json({error:'refused',code:'CSRF_REFUSED'});
  const before=fixture.calls.length;
  const csrf=buildApp({annualService:fixture.service,csrf:refuse});
  for(const [path,body] of attempts){const response=await request(csrf.app,path,{method:'POST',body});assert.deepEqual([response.status,response.body.code],[403,'CSRF_REFUSED'],path);}
  assert.equal(fixture.calls.length,before);
  assert.equal((await request(csrf.app,'/annual-receipts')).status,200,'reads do not go through the write chain');
});

test('persistence failures keep their statuses and unexpected failures are not leaked',async()=>{
  const failing=code=>async()=>persistenceFail(code,'Boom with internal detail');
  for(const [code,status] of [[PERSISTENCE_CODES.NOT_FOUND,404],[PERSISTENCE_CODES.CONFLICT,409],[PERSISTENCE_CODES.INVALID,400],[PERSISTENCE_CODES.ISOLATION,403],[PERSISTENCE_CODES.UNAVAILABLE,503]]){
    const {app}=buildApp({annualService:{...recordingAnnual().service,...Object.fromEntries(NAMES.map(name=>[name,failing(code)]))}});
    assert.equal((await request(app,`/annual-receipts/preview?partyId=${partyId}&calendarYear=2026`)).status,status);
    assert.equal((await request(app,'/annual-receipts')).status,status);
    assert.equal((await request(app,`/annual-receipts/${annualReceiptId}`)).status,status);
    assert.equal((await request(app,'/annual-receipts',{method:'POST',body:prepareBody})).status,status);
    assert.equal((await request(app,`/annual-receipts/${annualReceiptId}/issue`,{method:'POST',body:issueBody})).status,status);
    assert.equal((await request(app,`/annual-receipts/${annualReceiptId}/void`,{method:'POST',body:{expectedVersion:1,reason:'x'}})).status,status);
    assert.equal((await request(app,`/annual-receipts/${annualReceiptId}/reissue`,{method:'POST',body:{expectedVersion:1,reason:'x',profileVersion:1}})).status,status);
  }
  const {app}=buildApp({annualService:{...recordingAnnual().service,getAnnualReceipt:async()=>{throw new Error('secret stack detail');}}});
  const leaked=await request(app,`/annual-receipts/${annualReceiptId}`);
  assert.equal(leaked.status,500);assert.doesNotMatch(JSON.stringify(leaked.body),/secret/);
});

test('app wiring: the production default services pass the annual receipt service to the receipt installer',async()=>{
  const {readFileSync}=await import('node:fs');
  const source=readFileSync(new URL('../server/production/app.js',import.meta.url),'utf8');
  assert.match(source,/import \{createAnnualReceiptService\} from '\.\/fundraisingAnnualReceipts\.js';/);
  assert.match(source,/createFundraisingReceiptService\(\{[^}]*tenantPool[^}]*moduleService[^}]*auditService[^}]*clock/);
  assert.match(source,/createAnnualReceiptService\(\{[^}]*tenantPool[^}]*moduleService[^}]*auditService[^}]*clock/);
  const installer=source.slice(source.indexOf('fundraisingReceiptInstaller:'),source.indexOf('crmService:createCrmService'));
  assert.match(installer,/installFundraisingReceiptRoutes\(router,\{receiptService/);
  assert.match(installer,/annualReceiptService:createAnnualReceiptService/);
  assert.match(installer,/\,guards\}\)/);
});
