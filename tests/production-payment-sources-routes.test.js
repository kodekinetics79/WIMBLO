import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installPaymentSourceRoutes} from '../server/production/paymentSourceRoutes.js';


const settlementId=randomUUID(),item='/api/payments/settlements/'+settlementId;
const gift={requestId:randomUUID(),expectedVersion:0,kind:'gift',sourceId:randomUUID(),termVersion:null,sourceVersion:1,linked:true};
const dues={...gift,requestId:randomUUID(),kind:'dues',termVersion:3};
async function setup(t){
 const app=express(),auth={identityId:randomUUID(),tenantId:randomUUID(),membership:{role:'helper'}},calls=[];
 const service=Object.fromEntries(['get','candidates','record'].map(name=>[name,async input=>{calls.push({name,input});return {name};}]));
 const gate=name=>(req,res,next)=>{if(req.get('x-deny')===name)return res.sendStatus(403);req.productionSession=auth;next();};
 app.use(express.json());
 installPaymentSourceRoutes(app,{service,requireModule:(code,action)=>gate(code+'.'+action),requireTenantSession:gate('session'),requireCsrf:gate('csrf'),requireRecentAuthentication:gate('recent')});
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

test('source review, candidates and changes require the current administrator and an exact source',async t=>{
 const {auth,calls,request}=await setup(t);
 for(const role of ['owner','admin','staff','viewer','helper']){
  auth.membership.role=role;
  const allowed=['owner','admin'].includes(role);
  for(const [path,body,method] of [['source',undefined,'get'],['candidates?kind=dues&page=3',undefined,'candidates'],
   ['source',gift,'record'],['source',{...dues,expectedVersion:1,linked:false},'record']]){
   const url=item+'/'+path,count=calls.length;
   for(const gate of ['session','recent',...(body?['csrf','payments.write']:['payments.read'])])
    assert.equal(await request(url,body,gate),403);
   assert.equal(calls.length,count);
   assert.equal(await request(url,body),allowed?200:403);
   if(!allowed){assert.equal(calls.length,count);continue;}
   const {name,input}=calls.at(-1);
   assert.equal(name,method);assert.equal(input.auth,auth);assert.equal(input.settlementId,settlementId);
   if(body)assert.deepEqual(input.body,body);
   if(method==='candidates')assert.deepEqual([input.kind,input.page],['dues',3]);
  }
 }
});
test('candidate requests and link decisions reject ambiguity, wrong term keys and unrelated data',async t=>{
 const {auth,calls,request}=await setup(t);
 auth.membership.role='owner';
 for(const bad of [{kind:'dues'},{kind:'unknown'},{termVersion:2},{sourceVersion:0},{expectedVersion:-1},
  {linked:'true'},{reference:'invalid'},{currency:'USD'},{payer:randomUUID()},{card:'invalid'}])
  assert.equal(await request(item+'/source',{...gift,...bad}),400);
 for(const path of ['source?kind=gift','candidates','candidates?kind=invalid','candidates?kind=gift&page=0',
  'candidates?kind=dues&kind=gift','candidates?kind=dues&partyId=invalid'])assert.equal(await request(item+'/'+path),400);
 assert.equal(calls.length,0);
});
