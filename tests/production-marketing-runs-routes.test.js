import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installMarketingRunRoutes} from '../server/production/marketingRunRoutes.js';


const campaignId=randomUUID(),path='/api/marketing/campaigns/'+campaignId+'/test-run';
const body={requestId:randomUUID(),expectedVersion:2,sourceDigest:'c'.repeat(64)};
async function setup(t){
 const app=express(),auth={identityId:randomUUID(),tenantId:randomUUID(),membership:{role:'helper'}},calls=[];
 const service=Object.fromEntries(['status','simulate','ingest'].map(name=>[name,async input=>{calls.push({name,input});return {name};}]));
 const gate=name=>(req,res,next)=>{if(req.get('x-deny')===name)return res.sendStatus(403);req.productionSession=auth;next();};
 app.use(express.json());
 installMarketingRunRoutes(app,{service,requireModule:(code,action)=>gate(code+'.'+action),requireTenantSession:gate('session'),requireCsrf:gate('csrf'),requireRecentAuthentication:gate('recent')});
 app.use((error,req,res,next)=>res.sendStatus(error.status||500));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const request=async(path,body,deny='')=>{
  const response=await fetch('http://127.0.0.1:'+server.address().port+path,{method:body?'POST':'GET',
   body:JSON.stringify(body),headers:{'content-type':'application/json','x-deny':deny}});
  await response.text();return response.status;
 };
 return {auth,calls,request};
}

test('the simulation accepts only an approved revision and no recipient overrides or fabricated evidence',async t=>{
 const {auth,calls,request}=await setup(t);
 auth.membership.role='admin';
 for(const bad of [{mode:'test_only'},{sender:'local'},{send:true},{recipients:[]},{email:'user@example.invalid'},{verified:true},{simulatedCount:55},
  {signature:'stored'},{eventId:randomUUID()},{campaignId},{templateId:randomUUID()},{expectedVersion:0},{sourceDigest:'F'.repeat(64)}])
  assert.equal(await request(path,{...body,...bad}),400);
 for(const invalid of [path,path+'?version=01',path+'?version=3&verified=true',path+'?version=2&version=2'])
  assert.equal(await request(invalid),400);
 assert.equal(await request(path+'/events',body),404);
 assert.equal(calls.length,0);
});
test('simulation status permits staff reads only and every run needs fresh administrative authorization',async t=>{
 const {auth,calls,request}=await setup(t);
 for(const role of ['owner','admin','staff','viewer','helper']){
  auth.membership.role=role;
  for(const write of [true,false]){
   const url=write?path:path+'?version=2',payload=write?body:undefined;
   const count=calls.length;
   for(const gate of ['session','recent',...(write?['csrf','marketing.write']:['marketing.read'])])
    assert.equal(await request(url,payload,gate),403);
   assert.equal(calls.length,count);
   const allowed=['owner','admin'].includes(role)||(!write&&role==='staff');
   assert.equal(await request(url,payload),allowed?200:403);
   if(!allowed){assert.equal(calls.length,count);continue;}
   const {name,input}=calls.at(-1);
   assert.equal(name,write?'simulate':'status');
   assert.deepEqual(input,write?{auth,campaignId,body}:{auth,campaignId,version:2});
  }
 }
});
