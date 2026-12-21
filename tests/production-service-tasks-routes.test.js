import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installServiceTaskRoutes} from '../server/production/serviceTaskRoutes.js';


const caseId=randomUUID(),item='/api/service/cases/'+caseId+'/task';
const task={requestId:randomUUID(),expectedVersion:2,title:'Call back',ownerIdentityId:randomUUID(),dueAt:'2027-04-05T13:30:00.000Z'};
async function setup(t){
 const app=express(),auth={identityId:randomUUID(),tenantId:randomUUID(),membership:{role:'helper'}},calls=[];
 const service=Object.fromEntries(['get','assign'].map(name=>[name,async input=>{calls.push({name,input});return {name};}]));
 const gate=name=>(req,res,next)=>{if(req.get('x-deny')===name)return res.sendStatus(403);req.productionSession=auth;next();};
 app.use(express.json());
 installServiceTaskRoutes(app,{service,requireModule:(code,action)=>gate(code+'.'+action),requireTenantSession:gate('session'),requireCsrf:gate('csrf'),requireRecentAuthentication:gate('recent')});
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

test('staff can review and assign the primary Core task for a Service case',async t=>{
 const {auth,calls,request}=await setup(t);
 for(const role of ['owner','admin','staff','viewer','helper']){
  auth.membership.role=role;
  const status=['helper','viewer'].includes(role)?403:200;
  for(const gate of ['session','recent','service.read'])assert.equal(await request(item,undefined,gate),403);
  for(const gate of ['session','recent','csrf','service.write'])assert.equal(await request(item,task,gate),403);
  const n=calls.length;
  assert.equal(await request(item),status);
  assert.equal(await request(item,task),status);
  if(status===403){assert.equal(calls.length,n);continue;}
  assert.deepEqual(calls.slice(n),[{name:'get',input:{auth,caseId}},{name:'assign',input:{auth,caseId,body:task}}]);
 }
});
test('tasks require an explicit title, owner and time and cannot copy internal history',async t=>{
 const {auth,calls,request}=await setup(t);
 auth.membership.role='staff';
 for(const bad of [{reason:'Copy case text'},{partyId:randomUUID()},{title:' '},{title:'\nCall back'},{ownerIdentityId:null},
  {dueAt:null},{dueAt:'2027-02-29T13:30:00.000Z'},{dueAt:'2027-03-01T12:50'},{expectedVersion:0},{includeHistory:true}])
  assert.equal(await request(item,{...task,...bad}),400);
 assert.equal(await request(item+'?details=true'),400);
 assert.equal(calls.length,0);
});
