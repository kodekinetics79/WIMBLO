import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installMembershipRoutes} from '../server/production/membershipRoutes.js';


const planId=randomUUID(),enrollmentId=randomUUID(),plans='/api/membership/plans',terms='/api/membership/enrollments',item=terms+'/'+enrollmentId;
const plan={requestId:randomUUID(),expectedVersion:0,name:'Associate',description:'Community program',active:true,graceDays:0};
const cancel={requestId:randomUUID(),expectedVersion:1,reason:'Member request'};
const renew={...cancel,planVersion:2,partyVersion:1,endsOn:'2028-02-29'};
const enroll={requestId:randomUUID(),startsOn:'2026-03-01',endsOn:'2027-02-28',partyId:randomUUID(),partyVersion:1,planId,planVersion:2,reason:'Application on record'};
async function setup(t){
 const app=express(),auth={identityId:randomUUID(),tenantId:randomUUID(),membership:{role:'helper'}},calls=[];
 const service=Object.fromEntries(['list','get','plans','savePlan','mutate'].map(name=>[name,async input=>{calls.push({name,input});return {name};}]));
 const gate=name=>(req,res,next)=>{if(req.get('x-deny')===name)return res.sendStatus(403);req.productionSession=auth;next();};
 app.use(express.json());
 installMembershipRoutes(app,{service,requireModule:(code,action)=>gate(code+'.'+action),requireTenantSession:gate('session'),requireCsrf:gate('csrf'),requireRecentAuthentication:gate('recent')});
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

test('plan maintenance is administrative, staff manage program terms only within current session and module authority',async t=>{
 const {auth,calls,request}=await setup(t);
 for(const role of ['owner','admin','staff','viewer','helper']){
  auth.membership.role=role;
  for(const [path,body,method,action] of [[plans,undefined,'plans'],[plans,plan,'savePlan'],[plans+'/'+planId,{...plan,expectedVersion:1,active:false},'savePlan'],
   [terms,undefined,'list'],[item+'?page=2',undefined,'get'],[terms,enroll,'mutate','enroll'],[item+'/renew',renew,'mutate','renew'],[item+'/cancel',cancel,'mutate','cancel']]){
   const count=calls.length;
   for(const gate of ['session','recent',...(body?['csrf','membership.write']:['membership.read'])])
    assert.equal(await request(path,body,gate),403);
   const allowed=['owner','admin'].includes(role)||(role==='staff'&&method!=='savePlan');
   assert.equal(calls.length,count);
   assert.equal(await request(path,body),allowed?200:403);
   if(!allowed){assert.equal(calls.length,count);continue;}
   const {name,input}=calls.at(-1);
   assert.equal(name,method);assert.equal(input.auth,auth);
   if(method==='list')assert.deepEqual(input,{auth,page:1,q:''});
   if(method==='get')assert.deepEqual(input,{auth,enrollmentId,page:2});
   if(path.startsWith(item))assert.equal(input.enrollmentId,enrollmentId);
   if(path.endsWith(planId))assert.equal(input.planId,planId);
   if(body)assert.deepEqual(input.body,body);
   assert.equal(input.action,action);
  }
 }
});
test('reject invalid dates, role changes, backdated cancellations and implicit billing',async t=>{
 const {auth,calls,request}=await setup(t);
 auth.membership.role='owner';
 for(const bad of [{endsOn:'2027-02-29'},{startsOn:'2028-03-01'},{startsOn:'0000-12-01'},{partyVersion:0},{planVersion:'1'},
  {startsOn:'2026-03-01T00:00:00Z'},{role:'owner'},{identityId:randomUUID()},{charge:true},{reason:' '},{reason:'🎁x'}])
  assert.equal(await request(terms,{...enroll,...bad}),400);
 for(const bad of [{startsOn:'2027-02-01'},{expectedVersion:0},{endsOn:'2027-2-1'},{paymentId:randomUUID()},{price:1}])
  assert.equal(await request(item+'/renew',{...renew,...bad}),400);
 for(const bad of [{cancelledOn:'2026-05-01'},{status:'inactive'},{refund:true},{actorIdentityId:randomUUID()}])
  assert.equal(await request(item+'/cancel',{...cancel,...bad}),400);
 for(const bad of [{active:false},{name:' '},{expectedVersion:1},{description:'x'.repeat(501)},{autoRenew:true},{grantAccess:true}])
  assert.equal(await request(plans,{...plan,...bad}),400);
 for(const bad of [plans+'?page=0',item+'?page=2&page=3',terms+'?tenantId=other',terms+'/invalid'])
  assert.equal(await request(bad),400);
 assert.equal(calls.length,0);
});
