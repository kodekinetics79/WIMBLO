import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installVolunteerReminderRoutes} from '../server/production/volunteerReminderRoutes.js';

const opportunityId=randomUUID(),shiftId=randomUUID();
const staff='/api/volunteer/opportunities/'+opportunityId;
const list=staff+'/reminders',rule=staff+'/shifts/'+shiftId+'/reminders',preference='/api/volunteer-self/opportunities/'+opportunityId+'/reminders';
const config={requestId:randomUUID(),enabled:true,expectedVersion:0,leadMinutes:60};
const optIn={requestId:randomUUID(),assignmentVersion:1,expectedVersion:0,enabled:true};

async function setup(t){
 const app=express(),auth={identityId:randomUUID(),tenantId:randomUUID(),membership:{role:'helper'}},calls=[];
 const service=Object.fromEntries(['configure','list','preference'].map(name=>[name,async input=>{calls.push({name,input});return {name};}]));
 const gate=name=>(req,res,next)=>{if(req.get('x-deny')===name)return res.sendStatus(403);req.productionSession=auth;next();};
 app.use(express.json());
 installVolunteerReminderRoutes(app,{service,selfService:service,requireTenantSession:gate('session'),requireCsrf:gate('csrf'),requireRecentAuthentication:gate('recent')});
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

test('staff set reminder windows and only helpers choose their own preferences',async t=>{
 const {auth,calls,request}=await setup(t);
 for(const role of ['owner','admin','staff','viewer','helper']){
  auth.membership.role=role;
  const staffAllowed=['owner','admin','staff'].includes(role);
  for(const [path,body,method,allowed] of [[list,undefined,'list',staffAllowed],[rule,config,'configure',staffAllowed],
   [preference,optIn,'preference',role==='helper']]){
   const count=calls.length;
   for(const denial of body?['session','csrf','recent']:['session','recent'])assert.equal(await request(path,body,denial),403);
   assert.equal(calls.length,count);
   assert.equal(await request(path,body),allowed?200:403);
   if(!allowed){assert.equal(calls.length,count);continue;}
   const {name,input}=calls.at(-1);
   assert.equal(name,method);assert.equal(input.auth,auth);
   assert.equal(input.opportunityId,opportunityId);
   assert.equal(input.shiftId,method==='configure'?shiftId:undefined);
   assert.deepEqual(input.body,body);
  }
 }
});

test('reject delivery parameters, other identities, invalid versions and out-of-range reminder windows',async t=>{
 const {auth,calls,request}=await setup(t);
 const invalid=[{identityId:randomUUID()},{partyId:randomUUID()},{channel:'email'},{expectedVersion:'1'},{expectedVersion:-1},
  {expectedVersion:1.1},{enabled:1},{requestId:'x'},{recipient:'other@example.invalid'},{send:true}];
 for(const bad of [...invalid,{leadMinutes:1},{assignmentVersion:0},{assignmentVersion:'1'}])
  assert.equal(await request(preference,{...optIn,...bad}),400);
 assert.equal(await request(preference+'?identityId=other',optIn),400);
 auth.membership.role='staff';
 for(const bad of [...invalid,{assignmentVersion:1},...[0,1.5,10081,'50',null].map(leadMinutes=>({leadMinutes}))])
  assert.equal(await request(rule,{...config,...bad}),400);
 assert.equal(await request(rule.replace(shiftId,'other'),config),400);
 assert.equal(await request(list.replace(opportunityId,'other')),400);
 assert.equal(await request(list+'?partyId=other'),400);
 assert.equal(calls.length,0);
 for(const leadMinutes of [1,10080])assert.equal(await request(rule,{...config,leadMinutes}),200);
});
