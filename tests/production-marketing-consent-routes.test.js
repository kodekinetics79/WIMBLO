import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installMarketingRoutes} from '../server/production/marketingRoutes.js';


const contactId=randomUUID(),base='/api/marketing/contacts',item=base+'/'+contactId,write=item+'/decisions';
const decision={requestId:randomUUID(),expectedVersion:0,partyVersion:1,contactVersion:2,action:'grant',reason:'Form reference 17'};
async function setup(t){
 const app=express(),auth={identityId:randomUUID(),tenantId:randomUUID(),membership:{role:'helper'}},calls=[];
 const service=Object.fromEntries(['list','get','decide'].map(name=>[name,async input=>{calls.push({name,input});return {name};}]));
 const gate=name=>(req,res,next)=>{if(req.get('x-deny')===name)return res.sendStatus(403);req.productionSession=auth;next();};
 app.use(express.json());
 installMarketingRoutes(app,{service,requireModule:(code,action)=>gate(code+'.'+action),requireTenantSession:gate('session'),requireCsrf:gate('csrf'),requireRecentAuthentication:gate('recent')});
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

test('contact decisions require current administrative access, staff can only review permission history',async t=>{
 const {auth,calls,request}=await setup(t);
 for(const role of ['owner','admin','staff','viewer','helper']){
  auth.membership.role=role;
  for(const [path,body,method] of [[base,undefined,'list'],[item+'?page=2',undefined,'get'],[write,decision,'decide']]){
   const count=calls.length;
   for(const denial of ['session','recent',...(body?['csrf','marketing.write']:['marketing.read'])])
    assert.equal(await request(path,body,denial),403);
   assert.equal(calls.length,count);
   const allowed=['owner','admin'].includes(role)||(!body&&role==='staff');
   assert.equal(await request(path,body),allowed?200:403);
   if(!allowed){assert.equal(calls.length,count);continue;}
   const {name,input}=calls.at(-1);
   assert.equal(name,method);assert.equal(input.auth,auth);
   if(method==='list')assert.deepEqual(input,{auth,q:'',page:1});
   if(method==='get')assert.deepEqual(input,{auth,contactId,page:2});
   if(body)assert.deepEqual(input,{auth,contactId,body});
  }
 }
});

test('decisions cannot supply recipient details, proof of delivery or a substitute actor',async t=>{
 const {auth,calls,request}=await setup(t);
 auth.membership.role='owner';
 for(const bad of [{partyId:randomUUID()},{verified:true},{email:'other@example.invalid'},{actorIdentityId:randomUUID()},
  {expectedVersion:'1'},{expectedVersion:-1},{contactVersion:0},{partyVersion:2.5},{requestId:'other'},{reason:'a\nb'},
  {reason:'Bad\udcfftext'},{reason:'  '},{reason:'x'.repeat(501)},{action:'send'},{suppressed:false},{consent:'granted'}])
  assert.equal(await request(write,{...decision,...bad}),400);
 for(const path of [item+'?q=x',item+'?page=1&page=2',base+'?page=01',base+'?q='+('x'.repeat(321)),base+'?tenantId=other',base+'/other'])
  assert.equal(await request(path),400);
 assert.equal(await request(write+'?channel=sms',decision),400);
 assert.equal(calls.length,0);
 for(const action of ['grant','withdraw','suppress','release'])assert.equal(await request(write,{...decision,action}),200);
 assert.equal(await request(base+'?q=%20Jordan%20&page=3'),200);
 assert.deepEqual(calls.at(-1).input,{auth,q:'Jordan',page:3});
});
