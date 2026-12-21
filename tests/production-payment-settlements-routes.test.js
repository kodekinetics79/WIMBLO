import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installPaymentSettlementRoutes} from '../server/production/paymentSettlementRoutes.js';


const settlementId=randomUUID(),path='/api/payments/settlements',item=path+'/'+settlementId;
const create={requestId:randomUUID(),currency:'KWD',currencyScale:3,grossMinor:12345,feeMinor:200,refundMinor:1000,lossMinor:500,netMinor:10645};
const unmatch={requestId:randomUUID(),expectedVersion:2};
const post={...unmatch,intentVersion:4},match={...post,intentId:randomUUID()};
async function setup(t){
 const app=express(),auth={identityId:randomUUID(),tenantId:randomUUID(),membership:{role:'helper'}},calls=[];
 const service=Object.fromEntries(['list','get','mutate'].map(name=>[name,async input=>{calls.push({name,input});return {name};}]));
 const gate=name=>(req,res,next)=>{if(req.get('x-deny')===name)return res.sendStatus(403);req.productionSession=auth;next();};
 app.use(express.json());
 installPaymentSettlementRoutes(app,{service,requireModule:(code,action)=>gate(code+'.'+action),requireTenantSession:gate('session'),requireCsrf:gate('csrf'),requireRecentAuthentication:gate('recent')});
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

test('settlements require payments administration, reauthentication and an explicit match before posting',async t=>{
 const {auth,calls,request}=await setup(t);
 for(const role of ['owner','admin','staff','viewer','helper']){
  auth.membership.role=role;
  const status=role==='owner'||role==='admin'?200:403;
  for(const [url,body,action] of [[path],[item],[path,create,'create'],[item+'/match',match,'match'],[item+'/unmatch',unmatch,'unmatch'],[item+'/post',post,'post']]){
   const n=calls.length;
   for(const gate of ['session','recent',...(body?['csrf','payments.write']:['payments.read'])])assert.equal(await request(url,body,gate),403);
   assert.equal(calls.length,n);
   assert.equal(await request(url,body),status);
   if(status===403){assert.equal(calls.length,n);continue;}
   const {name,input}=calls.at(-1);
   assert.equal(name,action?'mutate':url===path?'list':'get');
   if(url!==path)assert.equal(input.settlementId,settlementId);
   if(action)assert.equal(input.action,action);
   if(body)assert.deepEqual(input.body,body);
  }
 }
});
test('net amounts conserve gross exactly and do not allow instructions, bank data or client-selected posting state',async t=>{
 const {auth,calls,request}=await setup(t);
 auth.membership.role='admin';
 for(const bad of [{currencyScale:0},{currency:'XXX'},{intentId:randomUUID()},{posted:true},{reference:'text'},{iban:'example'},
  {feeMinor:-1},{feeMinor:0.1},{grossMinor:0},{netMinor:10646},{lossMinor:undefined},{grossMinor:Number.MAX_SAFE_INTEGER+1},
  {grossMinor:Number.MAX_SAFE_INTEGER,refundMinor:Number.MAX_SAFE_INTEGER,feeMinor:1,lossMinor:0,netMinor:0}])
  assert.equal(await request(path,{...create,...bad}),400);
 for(const query of ['page=0','page=01','page=2&page=3','page=2&all=1'])
  assert.equal(await request(item+'?'+query),400);
 assert.equal(await request(item+'/match',post),400);
 assert.equal(await request(item+'/post',unmatch),400);
 assert.equal(await request(item+'/post',match),400);
 assert.equal(await request(item+'/unmatch',post),400);
 assert.equal(calls.length,0);
 assert.equal(await request(item+'?page=2'),200);
 assert.equal(calls.at(-1).input.page,2);
});
