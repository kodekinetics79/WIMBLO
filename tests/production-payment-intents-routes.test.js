import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installPaymentRoutes} from '../server/production/paymentRoutes.js';


const intentId=randomUUID(),path='/api/payments/intents',item=path+'/'+intentId;
const prepare={requestId:randomUUID(),partyId:randomUUID(),partyVersion:1,amountMinor:12123,currency:'KWD',currencyScale:3};
const confirm={requestId:randomUUID(),expectedVersion:1};
async function setup(t){
 const app=express(),auth={identityId:randomUUID(),tenantId:randomUUID(),membership:{role:'helper'}},calls=[];
 const service=Object.fromEntries(['list','get','mutate'].map(name=>[name,async input=>{calls.push({name,input});return {name};}]));
 const gate=name=>(req,res,next)=>{if(req.get('x-deny')===name)return res.sendStatus(403);req.productionSession=auth;next();};
 app.use(express.json());
 installPaymentRoutes(app,{service,requireModule:(code,action)=>gate(code+'.'+action),requireTenantSession:gate('session'),requireCsrf:gate('csrf'),requireRecentAuthentication:gate('recent')});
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

test('intent inspection, preparation, cancellation and simulation require administrator access',async t=>{
 const {auth,calls,request}=await setup(t);
 for(const role of ['owner','admin','staff','viewer','helper']){
  auth.membership.role=role;
  const status=['admin','owner'].includes(role)?200:403;
  for(const [url,body,method,action] of [[path,undefined,'list'],[item,undefined,'get'],[path,prepare,'mutate','prepare'],
   [item+'/simulate',confirm,'mutate','simulate'],[item+'/cancel',confirm,'mutate','cancel']]){
   const count=calls.length;
   for(const gate of ['session','recent',...(body?['csrf','payments.write']:['payments.read'])])
    assert.equal(await request(url,body,gate),403);
   assert.equal(calls.length,count);
   assert.equal(await request(url,body),status);
   if(status===403){assert.equal(calls.length,count);continue;}
   const {name,input}=calls.at(-1);
   assert.equal(name,method);assert.equal(input.auth,auth);
   if(url.startsWith(item))assert.equal(input.intentId,intentId);
   if(action)assert.equal(input.action,action);
   if(body)assert.deepEqual(input.body,body);
  }
 }
});
test('simulated corrections respect permissions and only accept explicit positive minor units',async t=>{
 const {auth,calls,request}=await setup(t);
 for(const role of ['owner','admin','staff','viewer','helper']){
  auth.membership.role=role;
  const allowed=['owner','admin'].includes(role);
  for(const action of ['refund','dispute','release','loss']){
   const partial=action==='refund'||action==='dispute';
   const body=partial?{...confirm,amountMinor:5}:confirm;
   const url=item+'/'+action;
   for(const gate of ['recent','csrf','payments.write','session'])assert.equal(await request(url,body,gate),403);
   assert.equal(await request(url,body),allowed?200:403);
   if(!allowed)continue;
   assert.equal(calls.at(-1).input.action,action);
   assert.deepEqual(calls.at(-1).input.body,body);
   for(const amountMinor of [0,-1,3.1,Number.MAX_SAFE_INTEGER+1,partial?undefined:7])
    assert.equal(await request(url,{...body,amountMinor}),400);
   assert.equal(await request(url,{...body,reason:'test'}),400);
  }
 }
});

test('intent commands reject payment credentials, arbitrary provider fields and invalid currency amounts',async t=>{
 const {auth,calls,request}=await setup(t);
 auth.membership.role='owner';
 for(const bad of [{cardNumber:'example'},{cvc:'example'},{bankAccount:'example'},{reference:'example'},{reason:'text'},
  {provider:'live'},{checkoutUrl:'example'},{signedEvent:{}},{tenantId:randomUUID()},{eventId:randomUUID()}]){
  assert.equal(await request(path,{...prepare,...bad}),400);
  assert.equal(await request(item+'/simulate',{...confirm,...bad}),400);
 }
 for(const bad of [{partyVersion:0},{amountMinor:0},{amountMinor:1.4},{amountMinor:Number.MAX_SAFE_INTEGER+1},
  {currency:'kwd'},{currency:'USD'},{currencyScale:2},{currency:'XXX'}])assert.equal(await request(path,{...prepare,...bad}),400);
 assert.equal(await request(item+'/cancel?force=1',confirm),400);
 assert.equal(await request(path+'?partyId=other'),400);
 assert.equal(await request(item+'?details=true'),400);
 assert.equal(calls.length,0);
});
