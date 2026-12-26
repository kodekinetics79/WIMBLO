import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {installCrmMergeRoutes} from '../server/production/crmMergeRoutes.js';

async function fixture(t,role='owner'){
 const tenantId=randomUUID(),actor=randomUUID(),calls=[],app=express();app.use(express.json());
 const service=Object.fromEntries(['duplicates','lineage','earlier','preview','commit'].map(name=>[name,async input=>{calls.push({name,input});return {operation:name};}]));
 const auth=(req,res,next)=>{req.productionSession={tenantId,identityId:actor,membership:{role,status:'active',version:3}};next();};
 const csrf=(req,res,next)=>req.get('X-CSRF-Token')==='valid'?next():res.status(403).json({error:'CSRF'});
 installCrmMergeRoutes(app,{mergeService:service,requireTenantSession:auth,requireCsrf:csrf,requireRecentAuthentication:(req,res,next)=>next()});
 app.use((error,req,res,next)=>res.status(error.status??500).json({error:error.message}));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
 const request=async(path,{method='GET',body,headers={}}={})=>{const response=await fetch(`http://127.0.0.1:${server.address().port}/api/crm${path}`,{method,headers:{'Content-Type':'application/json','X-CSRF-Token':'valid',...headers},...(body?{body:JSON.stringify(body)}:{})});return {status:response.status,body:await response.json()};};
 return {request,calls,tenantId,actor};
}
test('merge endpoints use trusted context and the frozen service method names',async t=>{
 const f=await fixture(t),sourcePartyId=randomUUID(),targetPartyId=randomUUID(),body={sourcePartyId,targetPartyId,sourceVersion:1,targetVersion:2};
 assert.equal((await f.request('/merges/preview',{method:'POST',body})).status,200);
 assert.equal(f.calls[0].name,'preview');assert.equal(f.calls[0].input.tenantId,f.tenantId);assert.equal(f.calls[0].input.actorIdentityId,f.actor);assert.equal(f.calls[0].input.auditSession.membership.version,3);
 assert.equal((await f.request('/merges',{method:'POST',body:{reviewedToken:'signed-token',reason:'𠮷'.repeat(10)},headers:{'Idempotency-Key':'one'}})).status,200);
 assert.equal(f.calls[1].name,'commit');assert.equal(f.calls[1].input.idempotencyKey,'one');
 assert.equal((await f.request(`/parties/${sourcePartyId}/duplicates?limit=10&offset=2`)).status,200);assert.equal(f.calls[2].name,'duplicates');assert.equal(f.calls[2].input.limit,10);
 assert.equal((await f.request(`/parties/${sourcePartyId}/merge`)).status,200);assert.equal(f.calls[3].name,'lineage');
 assert.equal((await f.request(`/parties/${sourcePartyId}/earlier`)).status,200);assert.equal(f.calls[4].name,'earlier');assert.equal(f.calls[4].input.tenantId,f.tenantId);
});
test('strict merge validation refuses unknown actor/query/body fields and missing identities',async t=>{
 const f=await fixture(t),body={sourcePartyId:randomUUID(),targetPartyId:randomUUID(),sourceVersion:1,targetVersion:1};
 for(const patch of [{tenantId:randomUUID()},{actorIdentityId:randomUUID()},{sourceVersion:0},{targetPartyId:'wrong'}])assert.equal((await f.request('/merges/preview',{method:'POST',body:{...body,...patch}})).status,400);
 assert.equal((await f.request('/merges/preview?force=true',{method:'POST',body})).status,400);
 assert.equal((await f.request('/merges',{method:'POST',body:{reviewedToken:'signed',reason:'Reviewed exact original identities.'}})).status,400);
 assert.equal((await f.request(`/parties/${body.sourcePartyId}/duplicates?limit=51`)).status,400);
 assert.equal((await f.request(`/parties/${body.sourcePartyId}/merge?includePrivate=true`)).status,400);
 assert.equal((await f.request(`/parties/${body.sourcePartyId}/earlier?limit=1000`)).status,400);assert.equal(f.calls.length,0);
});
test('staff/viewer cannot preview or commit; read lineage remains available and CSRF is required',async t=>{
 for(const role of ['staff','viewer']){
  const f=await fixture(t,role),body={sourcePartyId:randomUUID(),targetPartyId:randomUUID(),sourceVersion:1,targetVersion:1};
  assert.equal((await f.request('/merges/preview',{method:'POST',body})).status,403);
  assert.equal((await f.request('/merges',{method:'POST',body:{reviewedToken:'signed',reason:'Reviewed original parties.'},headers:{'Idempotency-Key':'one'}})).status,403);
  assert.equal((await f.request(`/parties/${body.sourcePartyId}/merge`)).status,200);
  assert.equal((await f.request(`/parties/${body.sourcePartyId}/earlier`)).status,200);
 }
 const f=await fixture(t);assert.equal((await f.request('/merges/preview',{method:'POST',body:{},headers:{'X-CSRF-Token':'wrong'}})).status,403);assert.equal(f.calls.length,0);
});
test('commit rejects extra fields, invalid reason and token bounds, and invalid pagination without service calls',async t=>{
 const f=await fixture(t),valid={reviewedToken:'signed-token',reason:'Reviewed original party identities.'};
 for(const patch of [{force:true},{actorRole:'owner'},{reason:'short'},{reason:'  '+'𠮷'.repeat(9)+'  '},{reason:'𠮷'.repeat(501)},{reason:' '.repeat(20)},{reason:'x'.repeat(1001)},{reviewedToken:''},{reviewedToken:'x'.repeat(6001)}]){
  assert.equal((await f.request('/merges',{method:'POST',body:{...valid,...patch},headers:{'Idempotency-Key':'one'}})).status,400);
 }
 for(const key of ['','x'.repeat(201)])assert.equal((await f.request('/merges',{method:'POST',body:valid,headers:{'Idempotency-Key':key}})).status,400);
 for(const query of ['offset=-1','offset=1001','limit=1.5','limit=1&limit=2','offset=1&offset=2','unknown=true'])assert.equal((await f.request(`/parties/${randomUUID()}/duplicates?${query}`)).status,400);
 assert.equal((await f.request('/parties/not-an-id/merge')).status,400);assert.equal(f.calls.length,0);
});
