import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installServiceRoutes} from '../server/production/serviceRoutes.js';


const queueId=randomUUID(),caseId=randomUUID(),queues='/api/service/queues',cases='/api/service/cases',item=cases+'/'+caseId;
const add={requestId:randomUUID(),expectedVersion:0,name:'Support',description:'',active:true};
const review={requestId:randomUUID(),expectedVersion:1,reason:'Confirm intake'};
const move={...review,queueId,queueVersion:1},assign={...review,ownerIdentityId:randomUUID()};
const intake={requestId:randomUUID(),partyId:randomUUID(),partyVersion:1,queueId,queueVersion:1,subject:'Registration help',reason:'Initial request'};
async function setup(t){
 const app=express(),auth={identityId:randomUUID(),tenantId:randomUUID(),membership:{role:'helper'}},calls=[];
 const service=Object.fromEntries(['list','get','queues','saveQueue','mutate','overview'].map(name=>[name,async input=>{calls.push({name,input});return {name};}]));
 const gate=name=>(req,res,next)=>{if(req.get('x-deny')===name)return res.sendStatus(403);req.productionSession=auth;next();};
 app.use(express.json());
 installServiceRoutes(app,{service,requireModule:(code,action)=>gate(code+'.'+action),requireTenantSession:gate('session'),requireCsrf:gate('csrf'),requireRecentAuthentication:gate('recent')});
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

test('administrators maintain queues and staff work cases within their current session and module',async t=>{
 const {auth,calls,request}=await setup(t);
 for(const role of ['owner','admin','staff','viewer','helper']){
  auth.membership.role=role;
  for(const [path,body,method,action] of [[queues,undefined,'queues'],[queues,add,'saveQueue'],
   [queues+'/'+queueId,{...add,expectedVersion:1,active:false},'saveQueue'],
   [cases+'?q=help&owner=mine&status=waiting&page=2&queueId='+queueId,undefined,'list'],[item,undefined,'get'],[cases,intake,'mutate','create'],
   ...['assign','move','wait','resume','close','reopen'].map(action=>[item+'/'+action,action==='assign'?assign:action==='move'?move:review,'mutate',action])]){
   const count=calls.length;
   for(const gate of ['session','recent',...(body?['csrf','service.write']:['service.read'])])
    assert.equal(await request(path,body,gate),403);
   const allowed=['owner','admin'].includes(role)||(role==='staff'&&method!=='saveQueue');
   assert.equal(calls.length,count);
   assert.equal(await request(path,body),allowed?200:403);
   if(!allowed){assert.equal(calls.length,count);continue;}
   const {name,input}=calls.at(-1);
   assert.equal(name,method);assert.equal(input.auth,auth);
   if(path.startsWith(item))assert.equal(input.caseId,caseId);
   if(action)assert.equal(input.action,action);
   if(body)assert.deepEqual(input.body,body);
   if(method==='list')assert.deepEqual(input,{auth,q:'help',owner:'mine',status:'waiting',page:2,queueId});
  }
 }
});
test('deadlines require real UTC instants and operational views keep staff access and filters',async t=>{
 const {auth,calls,request}=await setup(t);
 const overview='/api/service/overview',path=item+'/deadline',dueAt='2028-02-29T20:30:00.000Z';
 for(const role of ['helper','viewer','staff','admin','owner']){
  auth.membership.role=role;
  const status=['helper','viewer'].includes(role)?403:200;
  assert.equal(await request(overview),status);
  assert.equal(await request(path,{...review,dueAt}),status);
  assert.equal(await request(item+'/escalate',review),status);
  assert.equal(await request(item+'/resolve-escalation',review),status);
 }
 assert.equal(await request(overview,undefined,'service.read'),403);
 assert.equal(await request(path,{...review,dueAt},'csrf'),403);
 for(const wrong of ['2027-02-29T20:30:00.000Z','2028-02-29T20:30:00.000','2028-02-29T20:30:00.000+01:00','2028-02-29','0000-12-31T00:00:00.000Z',0,undefined])
  assert.equal(await request(path,{...review,dueAt:wrong}),400);
 assert.equal(await request(path,{...review,dueAt:null}),200);
 assert.equal(calls.at(-1).input.body.dueAt,null);
 assert.equal(await request(overview+'?tenantId=other'),400);
 assert.equal(await request(cases+'?attention=all'),400);
 assert.equal(await request(cases+'?attention=overdue&status=unresolved&owner=mine'),200);
 assert.equal(calls.at(-1).input.attention,'overdue');
 assert.equal(calls.at(-1).input.status,'unresolved');
 assert.equal(await request(cases+'?attention=escalated'),200);
});

test('invalid routing fields, guessed versions and unreviewed status changes never reach case storage',async t=>{
 const {auth,calls,request}=await setup(t);
 auth.membership.role='admin';
 for(const bad of [{expectedVersion:1},{active:false},{name:' '},{name:'A\nB'},{description:'x'.repeat(501)}])
  assert.equal(await request(queues,{...add,...bad}),400);
 for(const bad of [{partyVersion:0},{queueVersion:0},{queueId:null},{subject:' '},{reason:'🙂x'},{status:'closed'},{ownerIdentityId:randomUUID()}])
  assert.equal(await request(cases,{...intake,...bad}),400);
 for(const path of ['?page=01','?status=open&status=closed','?owner=any','?queueId=other','?actor=staff','/foreign'])
  assert.equal(await request(cases+path),400);
 for(const [suffix,bad] of [['move',review],['wait',assign],['assign',review],['resume',move],['close',{...review,reason:'x'}],['reopen?force=yes',review]])
  assert.equal(await request(item+'/'+suffix,bad),400);
 assert.equal(calls.length,0);
 assert.equal(await request(item+'/assign',{...assign,ownerIdentityId:null}),200);
});

test('queue targets are whole hours from 1 to 8760, or null, and may be omitted',async t=>{
 const {auth,calls,request}=await setup(t);
 auth.membership.role='admin';
 for(const targetHours of [0,8761,1.5,-1,'24',true])assert.equal(await request(queues,{...add,targetHours}),400,String(targetHours));
 assert.equal(calls.length,0);
 for(const targetHours of [1,8760,null]){
  assert.equal(await request(queues,{...add,targetHours}),200);
  assert.equal(calls.at(-1).input.body.targetHours,targetHours);
 }
 assert.equal(await request(queues,add),200);assert.ok(!('targetHours' in calls.at(-1).input.body));
});
