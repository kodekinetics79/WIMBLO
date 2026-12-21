import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installMembershipDuesRoutes} from '../server/production/membershipDuesRoutes.js';


const enrollmentId=randomUUID(),base='/api/membership/enrollments/'+enrollmentId+'/dues',item=base+'/1';
const charge={requestId:randomUUID(),expectedTermVersion:2,expectedVersion:0,action:'assess',amountMinor:3050,currency:'KWD',currencyScale:3,reason:'Internal record'};
async function setup(t){
 const app=express(),auth={identityId:randomUUID(),tenantId:randomUUID(),membership:{role:'helper'}},calls=[];
 const service=Object.fromEntries(['list','history','record'].map(name=>[name,async input=>{calls.push({name,input});return {name};}]));
 const gate=name=>(req,res,next)=>{if(req.get('x-deny')===name)return res.sendStatus(403);req.productionSession=auth;next();};
 app.use(express.json());
 installMembershipDuesRoutes(app,{service,requireModule:(code,action)=>gate(code+'.'+action),requireTenantSession:gate('session'),requireCsrf:gate('csrf'),requireRecentAuthentication:gate('recent')});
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

test('membership dues are separately protected for administrators, including history reads',async t=>{
 const {auth,calls,request}=await setup(t);
 for(const role of ['owner','admin','staff','viewer','helper']){
  auth.membership.role=role;
  for(const [path,body,method] of [[base,undefined,'list'],[item+'?page=2',undefined,'history'],[item,charge,'record']]){
   const count=calls.length;
   for(const gate of ['session','recent',...(body?['csrf','membership.write']:['membership.read'])])
    assert.equal(await request(path,body,gate),403);
   const allowed=['owner','admin'].includes(role);
   assert.equal(calls.length,count);
   assert.equal(await request(path,body),allowed?200:403);
   if(!allowed){assert.equal(calls.length,count);continue;}
   const {name,input}=calls.at(-1);
   assert.equal(name,method);assert.equal(input.auth,auth);
   assert.equal(input.enrollmentId,enrollmentId);
   if(method!=='list')assert.equal(input.termVersion,1);
   if(method==='history')assert.equal(input.page,2);
   if(body)assert.deepEqual(input.body,body);
  }
 }
});
test('dues keep exact currency units and reject collection, settlement or gift details',async t=>{
 const {auth,calls,request}=await setup(t);
 auth.membership.role='owner';
 for(const bad of [{amountMinor:0},{amountMinor:1.5},{amountMinor:'3050'},{amountMinor:Number.MAX_SAFE_INTEGER+1},{currency:'kwd'},{currencyScale:2},
  {currency:'USD'},{currency:'JPY'},{currency:'XXX'},{currencyScale:null},{expectedTermVersion:0},{expectedVersion:-1},{action:'refund'},
  {giftId:randomUUID()},{charge:true},{cardNumber:'invalid'},{paid:true},{reason:'🎁x'},{sendReceipt:true}])
  assert.equal(await request(item,{...charge,...bad}),400);
 for(const path of [base+'/0',base+'/01',base+'/1e1',item+'?page=0',item+'?p=1'])
  assert.equal(await request(path),400);
 assert.equal(calls.length,0);
 for(const [currency,currencyScale] of [['USD',2],['JPY',0],['KWD',3]])
  assert.equal(await request(item,{...charge,currency,currencyScale}),200);
});
