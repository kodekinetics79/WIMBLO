import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {installAiRoutes} from '../server/production/ai/aiRoutes.js';
import {aiFailure} from '../server/production/ai/modelClient.js';

const PARTY='40000000-0000-4000-8000-000000000001';
async function serve(service,role='staff',log=()=>{}){
 const app=express();app.use(express.json());
 const calls=[];
 const step=name=>(req,res,next)=>{calls.push(name);next();};
 installAiRoutes(app,{service,log,limit:step('limit'),requireCsrf:step('csrf'),requireRecentAuthentication:step('recent'),
  requireTenantSession:(req,res,next)=>{req.productionSession={tenantId:'t1',identityId:'u1',membership:{role}};next();}});
 app.use((error,req,res,next)=>res.status(error.code==='PERSISTENCE_TENANT_ISOLATION'?403:400).json({code:error.code}));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 return {calls,close:()=>new Promise(resolve=>server.close(resolve)),
  async send(method,path,body){
   const response=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method,headers:{'content-type':'application/json'},body:body&&JSON.stringify(body)});
   return {status:response.status,cache:response.headers.get('cache-control'),body:await response.json()};
  }};
}

test('a request takes its identity from the session and cannot supply its own',async()=>{
 const seen=[],app=await serve({draft:async input=>{seen.push(input);return {text:'ok'};}});
 try{
  const ok=await app.send('POST','/api/ai/draft',{partyId:PARTY,kind:'thank_you'});
  assert.deepEqual([ok.status,ok.body,ok.cache],[200,{text:'ok'},'private, no-store']);
  assert.deepEqual(app.calls,['csrf','limit']);
  assert.equal(seen[0].tenantId,'t1');
  assert.equal(seen[0].actorIdentityId,'u1');
  for(const extra of [{tenantId:'t2'},{actorRole:'owner'},{model:'x'}]){
   const refused=await app.send('POST','/api/ai/draft',{partyId:PARTY,kind:'thank_you',...extra});
   assert.equal(refused.status,400);
  }
  assert.equal(seen.length,1);
 }finally{await app.close();}
});

test('AI failures answer with their own plain message and nothing else',async()=>{
 const app=await serve({help:async()=>{throw aiFailure('AI_LIMIT','This workspace has used all its AI help for this month.',429);}});
 try{
  const answer=await app.send('POST','/api/ai/help',{question:'How do I add a gift?'});
  assert.deepEqual([answer.status,answer.body],[429,{error:'This workspace has used all its AI help for this month.',code:'AI_LIMIT'}]);
 }finally{await app.close();}
});

test('only an owner who signed in recently can change the settings',async()=>{
 const saved=[],service={saveSettings:async input=>{saved.push(input);return {enabled:true};}},body={enabled:true,monthlyLimit:10,expectedVersion:0,noticeVersion:1};
 const admin=await serve(service,'admin'),owner=await serve(service,'owner');
 try{
  assert.equal((await admin.send('PUT','/api/ai/settings',body)).status,403);
  assert.equal(saved.length,0);
  assert.equal((await owner.send('PUT','/api/ai/settings',body)).status,200);
  assert.deepEqual(owner.calls,['csrf','recent']);
 }finally{await admin.close();await owner.close();}
});

test('a provider failure is logged with its code, status and request id only',async()=>{
 const lines=[];
 const failure=Object.assign(aiFailure('AI_NOT_SET_UP','AI help is not set up correctly.',503),{provider:{status:404,requestId:'req_123'}});
 const app=await serve({help:async()=>{throw failure;}},'staff',line=>lines.push(line));
 try{
  await app.send('POST','/api/ai/help',{question:'private question'});
  assert.deepEqual(lines,[{level:'warn',event:'ai.provider_failed',code:'AI_NOT_SET_UP',status:404,providerRequestId:'req_123'}]);
 }finally{await app.close();}
});
test('turning AI help off needs no usable limit',async()=>{
 const saved=[],app=await serve({saveSettings:async input=>{saved.push(input);return {enabled:false};}},'owner');
 try{
  for(const body of [{enabled:false,expectedVersion:1},{enabled:false,monthlyLimit:0,expectedVersion:1},{enabled:false,monthlyLimit:null,expectedVersion:1}])
   assert.equal((await app.send('PUT','/api/ai/settings',body)).status,200,JSON.stringify(body));
  assert.equal(saved.length,3);
 }finally{await app.close();}
});
