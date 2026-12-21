import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installVolunteerSelfRoutes} from '../server/production/volunteerSelfRoutes.js';

const opportunityId=randomUUID(),shiftId=randomUUID(),signupId=randomUUID();
const access='/api/volunteer/opportunities/'+opportunityId+'/access',list='/api/volunteer-self/opportunities',item=list+'/'+opportunityId;
const shift=item+'/shifts/'+shiftId,signup=shift+'/signup',cancel=shift+'/signups/'+signupId+'/cancel';
const grant={requestId:randomUUID(),identityId:randomUUID(),expectedVersion:0,assigned:true,partyId:randomUUID(),reason:'Confirmed assignment'};
const reserve={requestId:randomUUID(),assignmentVersion:1};
const release={...reserve,expectedVersion:2,reason:'Schedule changed'};

async function setup(t){
 const app=express(),auth={identityId:randomUUID(),tenantId:randomUUID(),membership:{role:'helper'}},calls=[];
 const service=Object.fromEntries(['helpers','assign','list','get','mutate'].map(name=>[name,async input=>{calls.push({name,input});return {name};}]));
 const gate=name=>(req,res,next)=>{if(req.get('x-deny')===name)return res.sendStatus(403);req.productionSession=auth;next();};
 app.use(express.json());
 installVolunteerSelfRoutes(app,{service,requireTenantSession:gate('session'),requireCsrf:gate('csrf'),requireRecentAuthentication:gate('recent')});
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

test('personal shift requests stay on a separate role, with fresh authentication and explicit grants',async t=>{
 const {auth,calls,request}=await setup(t);
 for(const role of ['helper','staff','viewer','owner','admin']){
  auth.membership.role=role;
  const manage=['owner','admin'].includes(role),personal=role==='helper';
  for(const [url,body,allowed,method] of [[access,undefined,manage,'helpers'],[access,grant,manage,'assign'],[list,undefined,personal,'list'],
   [item+'?assignmentVersion=1',undefined,personal,'get'],[signup,reserve,personal,'mutate'],[cancel,release,personal,'mutate']]){
   const count=calls.length;
   for(const gate of body?['session','recent','csrf']:['session','recent'])assert.equal(await request(url,body,gate),403);
   assert.equal(calls.length,count);
   assert.equal(await request(url,body),allowed?200:403);
   if(!allowed){assert.equal(calls.length,count);continue;}
   const {name,input}=calls.at(-1);
   assert.equal(name,method);assert.equal(input.auth,auth);
   if(url!==list)assert.equal(input.opportunityId,opportunityId);
   if(body)assert.deepEqual(input.body,body);
   if(name==='get')assert.equal(input.assignmentVersion,1);
   if(name==='mutate'){
    assert.equal(input.action,url===signup?'signup':'cancel');
    assert.equal(input.shiftId,shiftId);assert.equal(input.signupId,url===signup?undefined:signupId);
   }
  }
 }
});

test('the volunteer cannot nominate a CRM person or override capacity, timestamps, role or grant scope',async t=>{
 const {auth,calls,request}=await setup(t);
 for(const bad of [{partyId:grant.partyId},{role:'staff'},{expectedVersion:1},{identityId:grant.identityId},{assignmentVersion:0},{assignmentVersion:'1'},
  {assignmentVersion:1.1},{actorIdentityId:auth.identityId},{status:'confirmed'},{capacity:90},{startsAt:'2027-05-01T10:00:00Z'}])
  assert.equal(await request(signup,{...reserve,...bad}),400);
 for(const bad of [{reason:'\t '},{reason:'line\nbreak'},{expectedVersion:0},{partyId:grant.partyId},{promotedSignupId:signupId}])
  assert.equal(await request(cancel,{...release,...bad}),400);
 for(const id of [opportunityId,shiftId,signupId])assert.equal(await request(cancel.replace(id,'other'),release),400);
 for(const path of [list+'?tenant=other',item,item+'?assignmentVersion=0',item+'?assignmentVersion=1e3',
  item+'?assignmentVersion=1&assignmentVersion=2',item+'?assignmentVersion=01',item+'?assignmentVersion=1&partyId=other'])
  assert.equal(await request(path),400);
 auth.membership.role='owner';
 for(const bad of [{reason:'x'},{expectedVersion:-1},{assigned:1},{identityId:null},{partyId:null},{role:'helper'},{eventId:opportunityId}])
  assert.equal(await request(access,{...grant,...bad}),400);
 assert.equal(calls.length,0);
});
