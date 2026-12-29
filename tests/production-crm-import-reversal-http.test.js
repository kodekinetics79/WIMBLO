import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {createProductionApp} from '../server/production/app.js';
import {PERSISTENCE_CODES,persistenceFail} from '../server/persistence/contract.js';

const ORIGIN='https://crm.example.test',NOW='2026-11-11T12:00:00.000Z';
const tenantId=randomUUID(),identityId=randomUUID(),batchId=randomUUID();
const reviewedToken='reviewed-token.signature',reason='Reviewed duplicate import batch';
const idempotencyKey='reversal-request-123';
const receipt={batchId,entityType:'people',reversedCount:1,reversedAt:NOW};
const review={batchId,entityType:'people',reversedCount:1,reviewedToken,expiresAt:'2026-11-11T12:15:00.000Z'};
const route=(action,id=batchId)=>`/api/crm/imports/${id}/reversal/${action}`;
const refusal={error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'};
const config={processRole:'web',appOrigin:ORIGIN,cookieName:'wimblo_session',mfaEncryptionKey:'11'.repeat(32),sessionSecret:'s'.repeat(40),network:{trustedProxyCidrs:['127.0.0.1/32']},limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30_000}};
const pool={healthy:async()=>true,withTransaction:async()=>{throw new Error('Unexpected transaction');}};
const context={tenantId,actorIdentityId:identityId,actorRole:'admin'};

async function fixture(t,{role='admin',recent=true,mfa=true,imports={},install=true}={}){
 const calls=[],logs=[];
 const membership={tenantId,identityId,membershipId:randomUUID(),role,status:'active',version:1};
 const session={tenantId,identityId,membership,identity:{identityId,status:'active'},csrfToken:'csrf'};
 const services={
  identityService:{},mfaService:{},
  sessionService:{cookieName:config.cookieName,authenticate:async(token,{allowUnverifiedMfa})=>token==='valid'&&(mfa||allowUnverifiedMfa)?session:null,verifyCsrf:(s,token)=>s===session&&token==='csrf',isRecent:()=>recent},
  moduleService:{},crmService:{},
  crmImportService:install?{reviewReversal:async input=>(calls.push(['review',input]),review),reverseImport:async input=>(calls.push(['apply',input]),receipt),...imports}:null
 };
 const app=createProductionApp({config,controlPool:pool,tenantPool:pool,clock:()=>new Date(NOW),services,log:entry=>logs.push(entry)});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
 async function request(path,{body={},headers={},method='POST',raw=false}={}){
  const response=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method,headers:{'X-Forwarded-Proto':'https',Origin:ORIGIN,Cookie:'wimblo_session=valid','X-CSRF-Token':'csrf','Content-Type':'application/json',...headers},body:method==='POST'?(raw?body:JSON.stringify(body)):undefined});
  return {status:response.status,body:await response.json()};
 }
 return {request,calls,logs,session};
}
const applyOptions=(body={reviewedToken,reason},headers={})=>({body,headers:{'Idempotency-Key':idempotencyKey,...headers}});

test('reversal endpoints return the exact reviewed result and only authenticated authority reaches the importer',async t=>{
 const f=await fixture(t);
 assert.equal((await f.request(route('review')+`?tenantId=${randomUUID()}`)).status,400);
 assert.deepEqual(await f.request(route('review')),{status:200,body:{review}});
 assert.deepEqual(await f.request(route('apply'),applyOptions({reviewedToken,reason:'  '+reason+'  '})),{status:200,body:{reversal:receipt}});
 assert.deepEqual(f.calls,[['review',{...context,auditSession:f.session,batchId}],['apply',{...context,auditSession:f.session,batchId,reviewedToken,reason,idempotencyKey}]]);
});

test('both reversal endpoints require owner/admin, an authenticated tenant session, MFA, recent authentication and CSRF',async t=>{
 for(const role of ['owner','admin','staff','viewer','helper']){
  const f=await fixture(t,{role}),status=['owner','admin'].includes(role)?200:403;
  assert.equal((await f.request(route('review'))).status,status,role);
  assert.equal((await f.request(route('apply'),applyOptions())).status,status,role);
  assert.equal(f.calls.length,status===200?2:0);
 }
 for(const [options,headers,status] of [
  [{},{Cookie:''},401],
  [{mfa:false},{},401],
  [{recent:false},{},403],
  [{},{'X-CSRF-Token':'wrong'},403],
  [{},{Origin:''},403]
 ]){
  const f=await fixture(t,options);
  assert.equal((await f.request(route('review'),{headers})).status,status);
  assert.equal((await f.request(route('apply'),applyOptions(undefined,headers))).status,status);
  assert.equal(f.calls.length,0);
 }
});

test('reversal rejects malformed, oversized or extra request data before dispatch',async t=>{
 const f=await fixture(t);
 for(const invalid of ['not-a-batch','null','%20'])assert.equal((await f.request(route('review',invalid))).status,400);
 for(const body of [[],{tenantId:randomUUID()},{actorRole:'owner'},{reviewedToken}])assert.equal((await f.request(route('review'),{body})).status,400);
 for(const body of [
  {reviewedToken}, {reason}, {reviewedToken:'',reason}, {reviewedToken:'x'.repeat(3001),reason},
  {reviewedToken,reason:'short'}, {reviewedToken,reason:'x'.repeat(301)}, {reviewedToken,reason,tenantId:randomUUID()},
  {reviewedToken,reason,actorIdentityId:randomUUID()}
 ])assert.equal((await f.request(route('apply'),applyOptions(body))).status,400);
 // Use a second identity fixture so the bulk limit doesn't obscure validation.
 const h=await fixture(t);
 assert.equal((await h.request(route('apply','not-a-batch'),applyOptions())).status,400);
 for(const key of ['', 'x'.repeat(201),'one,two'])assert.equal((await h.request(route('apply'),applyOptions(undefined,{'Idempotency-Key':key}))).status,400);
 assert.equal((await h.request(route('apply'),{body:{reviewedToken,reason}})).status,400,'missing key');
 assert.equal((await h.request(route('review'),{headers:{'Content-Type':'text/csv'},body:'{}',raw:true})).status,400);
 assert.equal((await h.request(route('review'),{body:'{"oversized":"'+('x'.repeat(66_000))+'"}',raw:true})).status,413,'production JSON limit');
 assert.equal((await h.request(route('apply'),{...applyOptions(),body:'{}',raw:true,headers:{'Content-Type':'text/plain','Idempotency-Key':idempotencyKey}})).status,400);
 assert.equal((await h.request(route('review'),{method:'GET'})).status,404);
 assert.equal(f.calls.length,0);assert.equal(h.calls.length,0);
});

test('cross-tenant missing reversal and stale/unauthorized apply are safe refusals, with no token or reason leakage',async t=>{
 const secret='never-reveal-tenant-data',f=await fixture(t,{imports:{
  reviewReversal:async()=>persistenceFail(PERSISTENCE_CODES.NOT_FOUND,secret),
  reverseImport:async()=>persistenceFail(PERSISTENCE_CODES.CONFLICT,secret+' '+reviewedToken+' '+reason)
 }});
 assert.deepEqual(await f.request(route('review')),{status:404,body:refusal});
 assert.deepEqual(await f.request(route('apply'),applyOptions()),{status:409,body:refusal});
 assert.doesNotMatch(JSON.stringify(f.logs),new RegExp(`${secret}|${reviewedToken}|${reason}`));
});

test('reversal endpoints are not exposed without the production importer',async t=>{
 const f=await fixture(t,{install:false});
 assert.equal((await f.request(route('review'))).status,404);
 assert.equal((await f.request(route('apply'),applyOptions())).status,404);
});

test('typed CSV preserves the submitted UTF-8 bytes, including BOM, and rejects encoding errors before dispatch',async t=>{
 const f=await fixture(t,{imports:{previewEntity:async input=>(f.calls.push(input),{batchId})}});
 const url='/api/crm/imports/preview';
 const headers={'X-Source-System':'legacy','Idempotency-Key':'import-1','Content-Type':'text/csv;charset=UTF-8','X-Entity-Type':'organizations'};
 const body='\uFEFFexternal_key,display_name,legal_name\r\n1,Québec,Québec\r\n';
 assert.equal((await f.request(url,{raw:true,headers,body})).status,201);
 assert.equal(f.calls[0].csv,body);
 assert.equal(f.calls[0].auditSession,f.session);
 assert.equal((await f.request(url,{raw:true,headers,body:Buffer.from([0x80,0xff])})).status,400);
 assert.equal((await f.request(url,{raw:true,headers:{...headers,'Content-Type':'text/csv;charset=latin1'},body})).status,400);
 assert.equal((await f.request(url,{raw:true,headers,body:'a'.repeat(4*1024*1024+1)})).status,413);
 assert.equal(f.calls.length,1);
});

test('unknown query parameters and non-people mapping overrides cannot change the import contract',async t=>{
 const reject=async input=>{throw new Error('Unexpected dispatch');};
 const f=await fixture(t,{imports:{previewEntity:reject,reconcileEntityMapping:reject}});
 const headers={'X-Source-System':'legacy','Idempotency-Key':'batch-1','Content-Type':'text/csv','X-Entity-Type':'organizations'};
 const mapping=encodeURIComponent(JSON.stringify({externalKey:'external_key',displayName:'display_name',firstName:'first_name',lastName:'last_name'}));
 for(const query of ['tenantId=other','mapping='+mapping]){
  assert.equal((await f.request('/api/crm/imports/preview?'+query,{raw:true,headers,body:'a,b'})).status,400);
 }
 assert.equal((await f.request('/api/crm/imports/mappings/reconcile?actorRole=owner',{body:{reviewedToken,reason}})).status,400);
 assert.equal((await f.request(route('apply')+'?tenantId=other',applyOptions())).status,400);
 assert.equal(f.calls.length,0);
});
