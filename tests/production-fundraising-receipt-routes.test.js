import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {installFundraisingReceiptRoutes} from '../server/production/fundraisingReceiptRoutes.js';
import {PERSISTENCE_CODES,persistenceFail} from '../server/persistence/index.js';

const tenantId=randomUUID(),sessionIdentity=randomUUID(),receiptId=randomUUID(),giftId=randomUUID(),partyId=randomUUID();
const digest='a'.repeat(64);
const pass=(req,res,next)=>next();

// Stub guards shaped like fundraisingGuards(): read is an array, write(roles) returns an array.
function stubGuards(role,{csrf=pass}={}){
  const writeCalls=[];
  const session=(req,res,next)=>{req.productionSession={tenantId,identityId:sessionIdentity,membership:{role}};next();};
  const roleGate=roles=>(req,res,next)=>{
    if(!roles.includes(req.productionSession.membership.role))return persistenceFail(PERSISTENCE_CODES.ISOLATION,'An authorized fundraising role is required.');
    next();
  };
  return {writeCalls,guards:{read:[session],write:roles=>{writeCalls.push(roles);return [session,csrf,roleGate(roles)];}}};
}
const receipt=(over={})=>({receiptId,giftId,partyId,status:'prepared',receiptNumber:null,profileVersion:1,snapshot:{},snapshotSha256:digest,monetaryCents:100,currency:'USD',issueDate:null,channel:null,priorReceiptId:null,voidReason:null,version:1,createdAt:'2026-12-11T00:00:00.000Z',...over});

function recordingService(overrides={}){
  const calls=[];
  const make=name=>async input=>{calls.push([name,input]);return name==='getReceiptProfile'||name==='approveReceiptProfile'?{profileVersion:1,organizationName:'Hope'}:name==='listReceipts'?[receipt()]:receipt();};
  const names=['getReceiptProfile','approveReceiptProfile','listReceipts','getReceipt','prepareReceipt','issueReceipt','voidReceipt','reissueReceipt','getReceiptPolicy','approveReceiptPolicy'];
  const service=Object.fromEntries(names.map(n=>[n,make(n)]));
  return {calls,service:{...service,...overrides}};
}

function buildApp({role='staff',service=recordingService().service,csrf=pass}={}){
  const app=express();
  app.use(express.json({limit:'16kb',strict:true,type:'application/json'}));
  const router=express.Router();
  const stub=stubGuards(role,{csrf});
  installFundraisingReceiptRoutes(router,{receiptService:service,guards:stub.guards});
  app.use('/api/fundraising',router);
  app.use((error,req,res,next)=>{
    if(res.headersSent)return next(error);
    const status=error.status||(error.type==='entity.parse.failed'?400:500);
    res.status(status).json({error:status>=500?'Internal service error.':'Request was refused.',code:error.code??'ERROR'});
  });
  return {app,stub};
}
async function request(app,path,{method='GET',body,headers={},raw}={}){
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  try{
    const response=await fetch(`http://127.0.0.1:${server.address().port}/api/fundraising${path}`,{method,headers:{'Content-Type':'application/json',...headers},body:raw??(body===undefined?undefined:JSON.stringify(body))});
    const text=await response.text();
    return {status:response.status,body:text?JSON.parse(text):null};
  }finally{
    await new Promise(resolve=>server.close(resolve));
  }
}

const prepareBody={giftId,profileVersion:1,benefitsAssessment:'None provided',revenueClassification:'Contribution'};
const issueBody={expectedVersion:1,snapshotSha256:digest,issueDate:'2026-12-10',channel:'print',printed:true,handSigned:true};
const profileBody={organizationName:'Hope Foundation',address:'1 Main St',taxIdentifier:'12-3456789',signatureLabel:'Treasurer',customFooter:'',approved:true,expectedProfileVersion:0};

test('installer requires a router, a receipt service and the guard bundle',()=>{
  const {guards}=stubGuards('staff'),{service}=recordingService();
  assert.throws(()=>installFundraisingReceiptRoutes(null,{receiptService:service,guards}),TypeError);
  assert.throws(()=>installFundraisingReceiptRoutes(express.Router(),{guards}),TypeError);
  assert.throws(()=>installFundraisingReceiptRoutes(express.Router(),{receiptService:{},guards}),TypeError);
  assert.throws(()=>installFundraisingReceiptRoutes(express.Router(),{receiptService:service}),TypeError);
  assert.throws(()=>installFundraisingReceiptRoutes(express.Router(),{receiptService:service,guards:{read:[],write:()=>[]}}),TypeError);
  assert.throws(()=>installFundraisingReceiptRoutes(express.Router(),{receiptService:service,guards:{read:[pass],write:'nope'}}),TypeError);
});

test('mounts exactly the receipt routes of the plan, with the owner/admin list for the profile and owner only for the policy',()=>{
  const mounted=[];
  const router=new Proxy({},{get:(target,method)=>(path,...handlers)=>{mounted.push({method:String(method).toUpperCase(),path,handlers:handlers.length});}});
  const stub=stubGuards('staff');
  installFundraisingReceiptRoutes(router,{receiptService:recordingService().service,guards:stub.guards});
  assert.deepEqual(mounted.map(r=>`${r.method} ${r.path}`).sort(),[
    'GET /receipt-policy','GET /receipt-profile','GET /receipts','GET /receipts/:receiptId','POST /receipt-policy','POST /receipt-profile','POST /receipts',
    'POST /receipts/:receiptId/issue','POST /receipts/:receiptId/reissue','POST /receipts/:receiptId/void'
  ].sort());
  assert.ok(mounted.every(r=>r.handlers>=2),'every route runs behind its guard chain');
  assert.deepEqual(stub.writeCalls,[['owner','admin','staff'],['owner','admin'],['owner']]);
});

test('reads: profile, list with filters, and get by id use the session actor and tenant',async()=>{
  const fixture=recordingService();
  const {app}=buildApp({role:'viewer',service:fixture.service});
  const profile=await request(app,'/receipt-profile');
  assert.deepEqual([profile.status,profile.body],[200,{profile:{profileVersion:1,organizationName:'Hope'}}]);
  const list=await request(app,`/receipts?status=issued&partyId=${partyId}&giftId=${giftId}&limit=25`);
  assert.equal(list.status,200);assert.equal(list.body.receipts.length,1);
  const detail=await request(app,`/receipts/${receiptId}`);
  assert.deepEqual([detail.status,detail.body.receipt.receiptId],[200,receiptId]);
  assert.deepEqual(fixture.calls.map(c=>c[0]),['getReceiptProfile','listReceipts','getReceipt']);
  assert.deepEqual(fixture.calls[1][1],{status:'issued',partyId,giftId,limit:25,tenantId,actorRole:'viewer',actorIdentityId:sessionIdentity});
  assert.deepEqual(fixture.calls[2][1],{receiptId,tenantId,actorRole:'viewer',actorIdentityId:sessionIdentity});
  const bare=await request(app,'/receipts');
  assert.equal(bare.status,200);
  assert.deepEqual(fixture.calls.at(-1)[1],{tenantId,actorRole:'viewer',actorIdentityId:sessionIdentity});
  for(const query of ['?status=archived','?partyId=nope','?giftId=nope','?limit=0','?limit=101','?limit=abc','?surprise=1','?status=issued&status=voided'])assert.equal((await request(app,`/receipts${query}`)).status,400,query);
  assert.equal((await request(app,'/receipts/not-a-uuid')).status,400);
  assert.equal(fixture.calls.length,4,'invalid reads never reach the service');
});

test('POST /receipts: strict body, tenant and actor from the session, 201 with the receipt',async()=>{
  const fixture=recordingService();
  const {app}=buildApp({service:fixture.service});
  const created=await request(app,'/receipts',{method:'POST',body:prepareBody});
  assert.equal(created.status,201);assert.equal(created.body.receipt.status,'prepared');
  assert.deepEqual(fixture.calls[0],['prepareReceipt',{...prepareBody,tenantId,actorRole:'staff',actorIdentityId:sessionIdentity}]);
  const spoof=await request(app,'/receipts',{method:'POST',body:{...prepareBody,actorIdentityId:randomUUID()}});
  assert.equal(spoof.status,400);
  for(const extra of [{tenantId:randomUUID()},{actorRole:'owner'},{preparedBy:'x'},{status:'issued'},{receiptNumber:'R-1'}])assert.equal((await request(app,'/receipts',{method:'POST',body:{...prepareBody,...extra}})).status,400);
  for(const bad of [{giftId:'nope'},{profileVersion:0},{profileVersion:'1'},{benefitsAssessment:'Maybe'},{revenueClassification:'Gift'},{benefitValueCents:-1},{benefitValueCents:1.5},{noncashDescription:''},{noncashDescription:'x'.repeat(2001)}])assert.equal((await request(app,'/receipts',{method:'POST',body:{...prepareBody,...bad}})).status,400,JSON.stringify(bad));
  assert.equal((await request(app,'/receipts',{method:'POST',body:{profileVersion:1}})).status,400);
  assert.equal((await request(app,'/receipts',{method:'POST',body:[prepareBody]})).status,400);
  assert.equal((await request(app,'/receipts',{method:'POST',raw:'{not json'})).status,400);
  assert.equal((await request(app,'/receipts',{method:'POST'})).status,400);
  const extras=await request(app,'/receipts',{method:'POST',body:{giftId,profileVersion:2,noncashDescription:'Laptops',benefitsDescription:'Logo',benefitValueCents:0}});
  assert.equal(extras.status,201);
  assert.equal(fixture.calls.length,2,'refused bodies never reach the service');
});

test('POST /receipts/:id/issue requires the print confirmation and passes the digest through',async()=>{
  const fixture=recordingService();
  const {app}=buildApp({service:fixture.service});
  const ok=await request(app,`/receipts/${receiptId}/issue`,{method:'POST',body:issueBody});
  assert.equal(ok.status,200);
  assert.deepEqual(fixture.calls[0],['issueReceipt',{...issueBody,receiptId,tenantId,actorRole:'staff',actorIdentityId:sessionIdentity}]);
  const refused=[{channel:'email'},{printed:false},{handSigned:false},{printed:'true'},{expectedVersion:0},{snapshotSha256:'abc'},{snapshotSha256:'A'.repeat(64)},{issueDate:'12/10/2026'},{issueDate:'2026-02-30'},{receiptNumber:'R-00000001'},{actorIdentityId:randomUUID()}];
  for(const bad of refused)assert.equal((await request(app,`/receipts/${receiptId}/issue`,{method:'POST',body:{...issueBody,...bad}})).status,400,JSON.stringify(bad));
  for(const key of Object.keys(issueBody)){const {[key]:omitted,...rest}=issueBody;void omitted;assert.equal((await request(app,`/receipts/${receiptId}/issue`,{method:'POST',body:rest})).status,400,`missing ${key}`);}
  assert.equal((await request(app,'/receipts/nope/issue',{method:'POST',body:issueBody})).status,400);
  assert.equal(fixture.calls.length,1);
});

test('void and reissue bodies are strict and carry the reason',async()=>{
  const fixture=recordingService({voidReceipt:async input=>{fixture.calls.push(['voidReceipt',input]);return receipt({status:'voided',voidReason:'Mistake',version:3});}});
  const {app}=buildApp({service:fixture.service});
  const voided=await request(app,`/receipts/${receiptId}/void`,{method:'POST',body:{expectedVersion:2,reason:'Mistake'}});
  assert.deepEqual([voided.status,voided.body.receipt.status],[200,'voided']);
  assert.deepEqual(fixture.calls[0],['voidReceipt',{expectedVersion:2,reason:'Mistake',receiptId,tenantId,actorRole:'staff',actorIdentityId:sessionIdentity}]);
  for(const bad of [{},{expectedVersion:2},{reason:'x'},{expectedVersion:2,reason:''},{expectedVersion:2,reason:'   '},{expectedVersion:2,reason:'x'.repeat(2001)},{expectedVersion:'2',reason:'x'},{expectedVersion:2,reason:'x',extra:1}])assert.equal((await request(app,`/receipts/${receiptId}/void`,{method:'POST',body:bad})).status,400,JSON.stringify(bad));
  const reissue={reason:'Corrected name',profileVersion:1,benefitsAssessment:'None provided',revenueClassification:'Contribution'};
  const ok=await request(app,`/receipts/${receiptId}/reissue`,{method:'POST',body:reissue});
  assert.equal(ok.status,201);
  assert.deepEqual(fixture.calls.at(-1),['reissueReceipt',{...reissue,receiptId,tenantId,actorRole:'staff',actorIdentityId:sessionIdentity}]);
  for(const bad of [{...reissue,giftId},{...reissue,priorReceiptId:randomUUID()},{profileVersion:1},{reason:'x'},{...reissue,profileVersion:0},{...reissue,reason:''},{...reissue,tenantId:randomUUID()}])assert.equal((await request(app,`/receipts/${receiptId}/reissue`,{method:'POST',body:bad})).status,400,JSON.stringify(bad));
  assert.equal(fixture.calls.length,2);
});

test('profile POST is owner/admin only; every other role is refused before the service',async()=>{
  for(const role of ['owner','admin']){
    const fixture=recordingService();
    const {app}=buildApp({role,service:fixture.service});
    const ok=await request(app,'/receipt-profile',{method:'POST',body:profileBody});
    assert.equal(ok.status,201);assert.equal(ok.body.profile.profileVersion,1);
    assert.deepEqual(fixture.calls[0],['approveReceiptProfile',{...profileBody,tenantId,actorRole:role,actorIdentityId:sessionIdentity}]);
  }
  for(const role of ['staff','viewer']){
    const fixture=recordingService();
    const {app}=buildApp({role,service:fixture.service});
    assert.equal((await request(app,'/receipt-profile',{method:'POST',body:profileBody})).status,403);
    assert.equal(fixture.calls.length,0);
    assert.equal((await request(app,'/receipt-profile')).status,200,`${role} may read the profile`);
  }
  const fixture=recordingService();
  const {app}=buildApp({role:'owner',service:fixture.service});
  for(const bad of [{approved:false},{approved:'true'},{expectedProfileVersion:-1},{expectedProfileVersion:undefined},{organizationName:''},{address:'  '},{taxIdentifier:'x'.repeat(101)},{signatureLabel:''},{customFooter:'x'.repeat(4001)},{customFooter:undefined},{approvedBy:randomUUID()},{profileVersion:3}])assert.equal((await request(app,'/receipt-profile',{method:'POST',body:{...profileBody,...bad}})).status,400,JSON.stringify(bad));
  assert.equal(fixture.calls.length,0);
});

test('role gates: viewers read but cannot prepare, issue, void or reissue; staff can',async()=>{
  const fixture=recordingService();
  const {app}=buildApp({role:'viewer',service:fixture.service});
  const attempts=[['/receipts',prepareBody],[`/receipts/${receiptId}/issue`,issueBody],[`/receipts/${receiptId}/void`,{expectedVersion:2,reason:'x'}],[`/receipts/${receiptId}/reissue`,{reason:'x',profileVersion:1}]];
  for(const [path,body] of attempts)assert.equal((await request(app,path,{method:'POST',body})).status,403,path);
  assert.equal(fixture.calls.length,0);
  assert.equal((await request(app,'/receipts')).status,200);
  const staff=buildApp({role:'staff',service:fixture.service});
  assert.deepEqual(await Promise.all(attempts.map(([path,body])=>request(staff.app,path,{method:'POST',body}).then(r=>r.status))),[201,200,200,201]);
});

test('guard failures such as a missing CSRF token stop the request before parsing or the service',async()=>{
  const fixture=recordingService();
  const refuse=(req,res)=>res.status(403).json({error:'refused',code:'CSRF_REFUSED'});
  const {app}=buildApp({service:fixture.service,csrf:refuse});
  const response=await request(app,'/receipts',{method:'POST',body:prepareBody});
  assert.deepEqual([response.status,response.body.code],[403,'CSRF_REFUSED']);
  assert.equal(fixture.calls.length,0);
  assert.equal((await request(app,'/receipts')).status,200,'reads do not go through the write chain');
});

test('persistence failures keep their statuses and unexpected failures are not leaked',async()=>{
  const failing=code=>async()=>persistenceFail(code,'Boom with internal detail');
  const cases=[[PERSISTENCE_CODES.NOT_FOUND,404],[PERSISTENCE_CODES.CONFLICT,409],[PERSISTENCE_CODES.INVALID,400],[PERSISTENCE_CODES.ISOLATION,403],[PERSISTENCE_CODES.UNAVAILABLE,503]];
  for(const [code,status] of cases){
    const {app}=buildApp({service:{...recordingService().service,getReceipt:failing(code),prepareReceipt:failing(code),issueReceipt:failing(code),voidReceipt:failing(code),reissueReceipt:failing(code)}});
    assert.equal((await request(app,`/receipts/${receiptId}`)).status,status);
    assert.equal((await request(app,'/receipts',{method:'POST',body:prepareBody})).status,status);
    assert.equal((await request(app,`/receipts/${receiptId}/issue`,{method:'POST',body:issueBody})).status,status);
    assert.equal((await request(app,`/receipts/${receiptId}/void`,{method:'POST',body:{expectedVersion:1,reason:'x'}})).status,status);
    assert.equal((await request(app,`/receipts/${receiptId}/reissue`,{method:'POST',body:{reason:'x',profileVersion:1}})).status,status);
  }
  const {app}=buildApp({service:{...recordingService().service,getReceipt:async()=>{throw new Error('secret stack detail');}}});
  const leaked=await request(app,`/receipts/${receiptId}`);
  assert.equal(leaked.status,500);assert.doesNotMatch(JSON.stringify(leaked.body),/secret/);
});

test('reconciliation export runs behind the export guard, takes only basis, year and month, and passes the session for the audit',async()=>{
  const calls=[],exportCalls=[];
  const app=express();app.use(express.json());
  const router=express.Router();
  const stub=stubGuards('admin');
  stub.guards.export=roles=>{exportCalls.push(roles);return [(req,res,next)=>{req.productionSession={tenantId,identityId:sessionIdentity,membership:{role:'admin'}};next();}];};
  installFundraisingReceiptRoutes(router,{receiptService:recordingService().service,reconciliationService:{exportReconciliation:async input=>{calls.push(input);return {csv:'a\r\n',filename:'reconciliation-calendar-2026.csv',manifest:{status:'matched'}};}},guards:stub.guards});
  app.use('/api/fundraising',router);
  app.use((error,req,res,next)=>res.status(error.status||500).json({code:error.code??'ERROR'}));
  const sent=await request(app,'/reconciliation-export',{method:'POST',body:{basis:'calendar',year:2026,month:3}});
  assert.equal(sent.status,200);
  assert.equal(sent.body.filename,'reconciliation-calendar-2026.csv');
  assert.deepEqual(exportCalls,[['owner','admin']]);
  const {auditSession,...input}=calls[0];
  assert.deepEqual(input,{basis:'calendar',year:2026,month:3,tenantId,actorRole:'admin',actorIdentityId:sessionIdentity});
  assert.equal(auditSession.identityId,sessionIdentity);
  for(const body of [{basis:'calendar'},{basis:'weekly',year:2026},{basis:'calendar',year:2026,month:13},{basis:'calendar',year:'2026'},{basis:'calendar',year:2026,tenantId}]){
    assert.equal((await request(app,'/reconciliation-export',{method:'POST',body})).status,400,JSON.stringify(body));
  }
  assert.equal(calls.length,1);
});

test('PDF routes run behind the export guard and answer the stored bytes, never cached, with their hash',async()=>{
  const calls=[],exportCalls=[],bytes=Buffer.from('%PDF-synthetic');
  const app=express();app.use(express.json());
  const router=express.Router();
  const stub=stubGuards('staff');
  stub.guards.export=roles=>{exportCalls.push(roles);return [(req,res,next)=>{req.productionSession={tenantId,identityId:sessionIdentity,membership:{role:'staff'}};next();}];};
  installFundraisingReceiptRoutes(router,{receiptService:recordingService().service,documentService:{downloadPdf:async input=>{calls.push(input);return {content:bytes,contentSha256:digest,filename:'receipt-R-1.pdf'};}},guards:stub.guards});
  app.use('/api/fundraising',router);
  app.use((error,req,res,next)=>res.status(error.status||500).json({code:error.code??'ERROR'}));
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const base=`http://127.0.0.1:${server.address().port}/api/fundraising`;
    for(const [path,kind] of [['receipts','receipt'],['annual-receipts','annual_receipt'],['statements','statement']]){
      const response=await fetch(`${base}/${path}/${receiptId}/pdf`,{method:'POST'});
      assert.equal(response.status,200,path);
      assert.equal(response.headers.get('content-type'),'application/pdf');
      assert.equal(response.headers.get('cache-control'),'no-store');
      assert.equal(response.headers.get('x-content-sha256'),digest);
      assert.equal(response.headers.get('content-disposition'),'attachment; filename="receipt-R-1.pdf"');
      assert.ok(Buffer.from(await response.arrayBuffer()).equals(bytes));
      const {auditSession,...input}=calls.at(-1);
      assert.deepEqual(input,{kind,documentId:receiptId,tenantId,actorRole:'staff',actorIdentityId:sessionIdentity});
      assert.equal(auditSession.identityId,sessionIdentity);
    }
    assert.equal((await fetch(`${base}/receipts/not-an-id/pdf`,{method:'POST'})).status,400);
  }finally{await new Promise(resolve=>server.close(resolve));}
  assert.deepEqual(exportCalls,[['owner','admin','staff']]);
  assert.equal(calls.length,3);
});

test('receipt email routes exist only with mail set up, read the address, and send behind the export guard',async()=>{
  const calls=[],exportCalls=[];
  const serve=async emailEnabled=>{
    const app=express();app.use(express.json());
    const router=express.Router(),stub=stubGuards('staff');
    const session=(req,res,next)=>{req.productionSession={tenantId,identityId:sessionIdentity,membership:{role:'staff'}};next();};
    stub.guards.read=[session];
    stub.guards.export=roles=>{exportCalls.push(roles);return [session];};
    installFundraisingReceiptRoutes(router,{receiptService:recordingService().service,guards:stub.guards,documentService:{downloadPdf:async()=>null,emailEnabled,
      recipient:async input=>{calls.push(['recipient',input]);return {contactId:receiptId,email:'donor@example.test'};},
      email:async input=>{calls.push(['email',input]);if(input.contactVersion===9)throw Object.assign(new Error('No clear answer.'),{code:'UNAVAILABLE',detail:{delivery:'unconfirmed'}});if(input.contactVersion===8)throw Object.assign(new Error('pool detail'),{code:'UNAVAILABLE'});return {email:'donor@example.test'};}}});
    app.use('/api/fundraising',router);
    app.use((error,req,res,next)=>res.status(error.status||(error.code==='INVALID'?400:500)).json({code:error.code??'ERROR'}));
    const server=app.listen(0,'127.0.0.1');await once(server,'listening');
    return {server,base:`http://127.0.0.1:${server.address().port}/api/fundraising`};
  };
  const post=(url,body)=>fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const off=await serve(false);
  try{assert.equal((await fetch(`${off.base}/receipts/${receiptId}/email`)).status,404);assert.equal((await post(`${off.base}/receipts/${receiptId}/email`,{contactId:receiptId})).status,404);}
  finally{await new Promise(resolve=>off.server.close(resolve));}
  const on=await serve(true);
  try{
    for(const [path,kind] of [['receipts','receipt'],['annual-receipts','annual_receipt']]){
      const seen=await fetch(`${on.base}/${path}/${receiptId}/email`);
      assert.deepEqual([seen.status,seen.headers.get('cache-control'),await seen.json()],[200,'no-store',{contactId:receiptId,email:'donor@example.test'}]);
      assert.deepEqual(calls.at(-1),['recipient',{kind,documentId:receiptId,tenantId,actorRole:'staff',actorIdentityId:sessionIdentity}]);
      assert.equal((await post(`${on.base}/${path}/${receiptId}/email`,{contactId:receiptId})).status,400,'the address version is required');
      const unclear=await post(`${on.base}/${path}/${receiptId}/email`,{contactId:receiptId,contactVersion:9});
      assert.deepEqual([unclear.status,await unclear.json()],[503,{code:'EMAIL_UNCONFIRMED',error:'No clear answer.'}]);
      const broken=await post(`${on.base}/${path}/${receiptId}/email`,{contactId:receiptId,contactVersion:8});
      assert.ok(!(await broken.text()).includes('pool detail'));
      const sent=await post(`${on.base}/${path}/${receiptId}/email`,{contactId:receiptId,contactVersion:2});
      assert.deepEqual([sent.status,await sent.json()],[200,{email:'donor@example.test'}]);
      const {auditSession,...input}=calls.at(-1)[1];
      assert.deepEqual(input,{kind,documentId:receiptId,contactId:receiptId,contactVersion:2,tenantId,actorRole:'staff',actorIdentityId:sessionIdentity});
      assert.equal(auditSession.identityId,sessionIdentity);
    }
    for(const body of [{},{contactId:'x'},{contactId:receiptId,email:'typed@example.test'}])assert.equal((await post(`${on.base}/receipts/${receiptId}/email`,body)).status,400,JSON.stringify(body));
    assert.equal((await post(`${on.base}/statements/${receiptId}/email`,{contactId:receiptId})).status,404);
  }finally{await new Promise(resolve=>on.server.close(resolve));}
  assert.ok(exportCalls.every(roles=>roles.join()==='owner,admin,staff'));
});

test('statement routes: viewers preview and read, staff write, bodies are strict, 201 on a new statement and 200 on a replay',async()=>{
  const calls=[],written=[];
  const statementService=Object.fromEntries(['previewStatement','listStatements','getStatement','issueStatement','voidStatement','reissueStatement']
    .map(name=>[name,async input=>{calls.push([name,input]);return name==='voidStatement'?{status:'voided'}:{replayed:input.requestId===giftId};}]));
  const build=role=>{
    const app=express();app.use(express.json());
    const router=express.Router(),stub=stubGuards(role,{csrf:(req,res,next)=>{written.push(req.path);next();}});
    installFundraisingReceiptRoutes(router,{receiptService:recordingService().service,statementService,guards:stub.guards});
    app.use('/api/fundraising',router);
    app.use((error,req,res,next)=>res.status(error.status||500).json({code:error.code??'ERROR'}));
    return app;
  };
  const wanted={partyId,basis:'calendar',year:2026},issue={...wanted,requestId:receiptId,previewSha256:digest};
  const writes=[['/statements',issue],[`/statements/${receiptId}/void`,{reasonCode:'other'}],[`/statements/${receiptId}/reissue`,{...issue,reasonCode:'other'}]];
  const viewer=build('viewer');
  assert.equal((await request(viewer,'/statements/preview',{method:'POST',body:wanted})).status,200);
  assert.equal((await request(viewer,'/statements?year=2026&status=issued')).status,200);
  assert.equal((await request(viewer,`/statements/${receiptId}`)).status,200);
  for(const [path,body] of writes)assert.equal((await request(viewer,path,{method:'POST',body})).status,403,path);
  assert.equal(calls.length,3,'a refused viewer never reaches the service');
  const staff=build('staff');written.length=0;
  assert.deepEqual(await Promise.all(writes.map(([path,body])=>request(staff,path,{method:'POST',body}).then(response=>response.status))),[201,200,201]);
  assert.equal(written.length,3,'every write runs behind the CSRF guard');
  assert.equal((await request(staff,'/statements',{method:'POST',body:{...issue,requestId:giftId}})).status,200,'a replayed request is not a second statement');
  const before=calls.length;
  for(const [path,body] of writes)for(const extra of [{tenantId},{actorRole:'owner'},{cashCents:1}])
    assert.equal((await request(staff,path,{method:'POST',body:{...body,...extra}})).status,400,path);
  assert.equal(calls.length,before);
});
