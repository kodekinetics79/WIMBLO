import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installMarketingCampaignRoutes} from '../server/production/marketingCampaignRoutes.js';


const campaignId=randomUUID(),base='/api/marketing/campaigns',item=base+'/'+campaignId,approve=item+'/approve';
const edit={requestId:randomUUID(),expectedVersion:2,name:'Winter',templateId:randomUUID(),templateVersion:2,audienceId:randomUUID(),audienceVersion:1};
const create={...edit,expectedVersion:0};
const approval={requestId:randomUUID(),expectedVersion:1,sourceDigest:'c'.repeat(64),eligibleCount:34};
async function setup(t){
 const app=express(),auth={identityId:randomUUID(),tenantId:randomUUID(),membership:{role:'helper'}},calls=[];
 const service=Object.fromEntries(['list','get','save','approve'].map(name=>[name,async input=>{calls.push({name,input});return {name};}]));
 const gate=name=>(req,res,next)=>{if(req.get('x-deny')===name)return res.sendStatus(403);req.productionSession=auth;next();};
 app.use(express.json());
 installMarketingCampaignRoutes(app,{service,requireModule:(code,action)=>gate(code+'.'+action),requireTenantSession:gate('session'),requireCsrf:gate('csrf'),requireRecentAuthentication:gate('recent')});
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

test('campaign histories require a recent read, while every draft and approval requires an administrator',async t=>{
 const {auth,calls,request}=await setup(t);
 for(const role of ['owner','admin','staff','viewer','helper']){
  auth.membership.role=role;
  for(const [path,body,method] of [[base,undefined,'list'],[item+'?version=3&page=2',undefined,'get'],[base,create,'save'],[item,edit,'save'],[approve,approval,'approve']]){
   const count=calls.length;
   for(const denial of ['session','recent',...(body?['csrf','marketing.write']:['marketing.read'])])
    assert.equal(await request(path,body,denial),403);
   assert.equal(calls.length,count);
   const allowed=['owner','admin'].includes(role)||(!body&&role==='staff');
   assert.equal(await request(path,body),allowed?200:403);
   if(!allowed){assert.equal(calls.length,count);continue;}
   const {name,input}=calls.at(-1);
   assert.equal(name,method);assert.equal(input.auth,auth);
   if(method==='get')assert.deepEqual(input,{auth,campaignId,version:3,page:2});
   if(body)assert.deepEqual(input,path===base?{auth,body}:{auth,campaignId,body});
  }
 }
});

test('reject browser-supplied recipients, substituted templates, ambiguous revisions and dispatch commands',async t=>{
 const {auth,calls,request}=await setup(t);
 auth.membership.role='admin';
 for(const path of [item,item+'?version=01',item+'?version=2&page=0',item+'?version=1&version=2',base+'?tenantId=other'])
  assert.equal(await request(path),400);
 for(const bad of [{recipients:[]},{email:'other@example.invalid'},{send:true},{subject:'Changed'},{body:'Other'},{expectedVersion:0},{actorIdentityId:randomUUID()}]){
  assert.equal(await request(item,{...edit,...bad}),400);
  assert.equal(await request(approve,{...approval,...bad}),400);
 }
 for(const bad of [{templateVersion:0},{audienceVersion:0},{templateId:1},{name:' '},{status:'approved'}])
  assert.equal(await request(base,{...create,...bad}),400);
 for(const bad of [{eligibleCount:0},{eligibleCount:'1'},{eligibleCount:1.5},{sourceDigest:'a'.repeat(63)},{sourceDigest:'G'.repeat(64)},{templateId:edit.templateId}])
  assert.equal(await request(approve,{...approval,...bad}),400);
 assert.equal(await request(base,edit),400);
 assert.equal(calls.length,0);
});
