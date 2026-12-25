import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import express from 'express';
import {installVolunteerHourRoutes} from '../server/production/volunteerHourRoutes.js';
import {classifyError,PERSISTENCE_CODES} from '../server/persistence/index.js';

const opportunityId=randomUUID(),signupId=randomUUID(),shiftId=randomUUID();
const path='/api/volunteer/opportunities/'+opportunityId+'/hours';
const target=path+'/'+signupId;
const review={requestId:randomUUID(),shiftId,signupVersion:2,expectedVersion:1};
const claim={...review,expectedVersion:0,startsAt:'2026-08-01T09:00:00Z',endsAt:'2026-08-01T10:15:00.000Z'};
async function fixture(t){
 const app=express(),auth={identityId:randomUUID(),tenantId:randomUUID(),membership:{role:'owner'}},calls=[];
 const service={list:async input=>{calls.push(input);return {records:[]};},mutate:async input=>{calls.push(input);return {replayed:false};}};
 const guard=name=>(req,res,next)=>{if(req.get('x-deny')===name)return res.sendStatus(403);req.productionSession=auth;next();};
 app.use(express.json());
 installVolunteerHourRoutes(app,{service,requireTenantSession:guard('session'),requireCsrf:guard('csrf'),requireRecentAuthentication:guard('recent')});
 app.use((e,req,res,next)=>res.sendStatus(e.status||500));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const send=async(url,body,deny='')=>{
  const res=await fetch('http://127.0.0.1:'+server.address().port+url,{method:body?'POST':'GET',body:JSON.stringify(body),
   headers:{'x-deny':deny,'content-type':'application/json'}});
  await res.text();return res.status;
 };
 return {calls,auth,send};
}

test('hour history and claim commands are private, only administrators may review and every write needs current proof',async t=>{
 const {auth,calls,send}=await fixture(t);
 for(const role of ['owner','admin','staff','viewer','helper']){
  auth.membership.role=role;
  const admin=['owner','admin'].includes(role),canSubmit=admin||role==='staff';
  assert.equal(await send(path),canSubmit?200:403);
  if(canSubmit)assert.deepEqual(calls.at(-1),{auth,opportunityId,query:{}});
  for(const action of ['submit','approve','reject','reverse']){
   const body=action==='submit'?claim:action==='approve'?review:{...review,reason:' Incorrect service date '};
   const allowed=admin||action==='submit'&&canSubmit;
   const url=target+'/'+action;
   assert.equal(await send(url,body),allowed?200:403);
   if(allowed)assert.deepEqual(calls.at(-1),{auth,action,opportunityId,signupId,body:action==='submit'?
    {...claim,startsAt:'2026-08-01T09:00:00.000Z'}:action==='approve'?review:{...review,reason:'Incorrect service date'}});
   const count=calls.length;
   for(const gate of ['session','csrf','recent'])assert.equal(await send(url,body,gate),403);
   assert.equal(calls.length,count);
  }
 }
});
test('invalid service intervals or forged review and total fields cannot reach hour accounting',async t=>{
 const {send,calls}=await fixture(t);
 for(const patch of [{expectedVersion:-1},{signupVersion:0},{shiftId:'bad'},{requestId:null},{startsAt:'2026-08-01T09:00:01Z'},
  {startsAt:'2026-08-01T09:00:00.001Z'},{startsAt:'2026-08-01T09:00:00-04:00'},{endsAt:'2026-08-01T10:00'},
  {startsAt:'2026-02-29T08:00:00Z'},{startsAt:claim.endsAt},{endsAt:'2025-08-01T09:00:00Z'},
  {minutes:75},{actorIdentityId:randomUUID()},{approved:true},{status:'approved'}])
  assert.equal(await send(target+'/submit',{...claim,...patch}),400,JSON.stringify(patch));
 for(const action of ['reject','reverse'])for(const reason of [null,' ','ab','a\tb','one\ntwo','a'.repeat(501)])
  assert.equal(await send(target+'/'+action,{...review,reason}),400);
 for(const patch of [{reason:'Manual'},{expectedVersion:0},{signupVersion:'1'},{minutes:999},{reviewerId:randomUUID()}])
  assert.equal(await send(target+'/approve',{...review,...patch}),400);
 assert.equal(await send(path+'?person=other'),400);
 assert.equal(await send(path+'?limit=101'),400);
 assert.equal(await send(target.replace(signupId,'other')+'/approve',review),400);
 assert.equal(calls.length,0);
});
test('cancellation blocked by recorded hours requires reload and manual review',()=>{
 const err=classifyError({code:'23514',constraint:'volunteer_hours_conflict',message:'Review the service record.'});
 assert.equal(err.code,PERSISTENCE_CODES.CONFLICT);assert.notEqual(err.detail.transactionRetryable,true);
});
