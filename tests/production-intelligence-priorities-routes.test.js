import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installIntelligenceRoutes} from '../server/production/intelligenceRoutes.js';


const taskId=randomUUID(),policy='/api/intelligence/policy',list='/api/intelligence/priorities',item=list+'/'+taskId;
const optIn={requestId:randomUUID(),expectedVersion:0,enabled:true};
const query={taskVersion:'1',policyVersion:'2',asOf:'2026-12-20T12:34:56.000Z',proof:'a'.repeat(64)};
const path=fields=>item+'?'+new URLSearchParams({...query,...fields});
async function setup(t){
 const app=express(),auth={identityId:randomUUID(),tenantId:randomUUID(),membership:{role:'helper'}},calls=[];
 const service=Object.fromEntries(['policy','savePolicy','list','verify'].map(name=>[name,async input=>{calls.push({name,input});return {name};}]));
 const gate=name=>(req,res,next)=>{if(req.get('x-deny')===name)return res.sendStatus(403);req.productionSession=auth;next();};
 app.use(express.json());
 installIntelligenceRoutes(app,{service,requireModule:(code,action)=>gate(code+'.'+action),requireTenantSession:gate('session'),requireCsrf:gate('csrf'),requireRecentAuthentication:gate('recent')});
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

test('opt-in changes are administrative, while priorities are read-only and available to staff',async t=>{
 const {auth,calls,request}=await setup(t);
 for(const role of ['owner','admin','staff','viewer','helper']){
  auth.membership.role=role;
  for(const [url,body,method] of [[policy,undefined,'policy'],[policy,optIn,'savePolicy'],[list+'?page=2',undefined,'list'],[path(),undefined,'verify']]){
   const count=calls.length;
   for(const gate of ['session','recent',...(body?['csrf','intelligence.write']:['intelligence.read'])])
    assert.equal(await request(url,body,gate),403);
   assert.equal(calls.length,count);
   const allowed=['owner','admin'].includes(role)||(role==='staff'&&!body);
   assert.equal(await request(url,body),allowed?200:403);
   if(!allowed){assert.equal(calls.length,count);continue;}
   const {name,input}=calls.at(-1);
   assert.equal(name,method);assert.equal(input.auth,auth);
   if(body)assert.deepEqual(input.body,body);
   if(method==='verify')assert.deepEqual(input,{auth,taskId,...query,taskVersion:1,policyVersion:2});
   if(method==='list')assert.equal(input.page,2);
  }
 }
});
test('priority queries require bound evidence, with no external model or automated action inputs',async t=>{
 const {auth,calls,request}=await setup(t);
 auth.membership.role='owner';
 for(const bad of [{enabled:1},{model:'external'},{automate:true},{send:true},{tenantId:randomUUID()},{expectedVersion:-1}])
  assert.equal(await request(policy,{...optIn,...bad}),400);
 for(const bad of [{taskVersion:'01'},{policyVersion:'0'},{asOf:'2025-02-29T10:00:00.000Z'},{proof:'a'.repeat(63)},
   {proof:'g'.repeat(64)},{identityId:randomUUID()},{score:'high'}])assert.equal(await request(path(bad)),400);
 assert.equal(await request(list+'?owner=all'),400);
 assert.equal(await request(item),400);
 assert.equal(await request(list,{}),404);
 assert.equal(calls.length,0);
});
