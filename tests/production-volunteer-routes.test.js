import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import express from 'express';
import {createVolunteerService} from '../server/production/volunteerService.js';
import {installVolunteerRoutes} from '../server/production/volunteerRoutes.js';

const opportunityId=randomUUID(),shiftId=randomUUID(),signupId=randomUUID(),partyId=randomUUID(),requestId=randomUUID();
const create={requestId,name:'Welcome team',description:'Set up.\nWelcome guests.',location:'Main hall'};
const shift={requestId,name:'Morning',startsAt:'2026-10-01T10:00:00Z',endsAt:'2026-10-01T11:00:00Z',capacity:1};
const signup={requestId,partyId},close={requestId,expectedVersion:1},cancel={...close,reason:'Unavailable that day'};
const base='/api/volunteer/opportunities',item=base+'/'+opportunityId,shifts=item+'/shifts',signups=shifts+'/'+shiftId+'/signups';
const cancellation=signups+'/'+signupId+'/cancel',closure=item+'/close';
async function fixture(t){
 const app=express(),auth={tenantId:randomUUID(),identityId:randomUUID(),tenant:{status:'active'},membership:{role:'staff',status:'active'}};
 const calls=[],guards=[];
 let replayed=false;
 const repository=Object.fromEntries(['list','get','mutate'].map(method=>[method,async input=>{calls.push({method,input});return {replayed};}]));
 const guard=name=>(req,res,next)=>{guards.push(name);if(req.get('x-deny')===name)return res.sendStatus(403);req.productionSession=auth;next();};
 app.use(express.json());
 installVolunteerRoutes(app,{service:createVolunteerService({repository}),requireTenantSession:guard('session'),requireCsrf:guard('csrf'),
  requireRecentAuthentication:guard('recent'),requireModule:(key,action)=>guard(key+'-'+action)});
 app.use((error,req,res,next)=>res.sendStatus(error.status||500));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 async function request(path,body,deny=''){
  guards.length=0;
  const response=await fetch('http://127.0.0.1:'+server.address().port+path,{method:body?'POST':'GET',
   headers:{'content-type':'application/json','x-deny':deny},body:JSON.stringify(body)});
  await response.text();return response.status;
 }
 return {request,calls,guards,auth,replay:()=>{replayed=true;}};
}

test('volunteer commands preserve nested targets, normalize UTC and distinguish retry from creation',async t=>{
 const {request,calls,guards,auth,replay}=await fixture(t);
 assert.equal(await request(base),200);assert.deepEqual(guards,['session','volunteer-read']);
 assert.equal(await request(item),200);assert.deepEqual(calls.at(-1),{method:'get',input:{auth,opportunityId}});
 assert.equal(await request(base,{...create,name:' Welcome team ',description:'Set up.\r\nWelcome guests.'}),201);
 assert.deepEqual(calls.at(-1).input,{auth,action:'create',body:create});
 assert.equal(await request(shifts,shift),201);
 assert.deepEqual(calls.at(-1).input,{auth,opportunityId,action:'shift',body:{...shift,startsAt:'2026-10-01T10:00:00.000Z',endsAt:'2026-10-01T11:00:00.000Z'}});
 assert.equal(await request(signups,signup),201);
 assert.deepEqual(calls.at(-1).input,{auth,opportunityId,shiftId,action:'signup',body:signup});
 assert.equal(await request(cancellation,cancel),200);
 assert.deepEqual(calls.at(-1).input,{auth,opportunityId,shiftId,signupId,action:'cancel',body:cancel});
 assert.deepEqual(guards,['session','csrf','recent','volunteer-write']);
 assert.equal(await request(closure,close),403);
 auth.membership.role='admin';assert.equal(await request(closure,close),200);
 assert.deepEqual(calls.at(-1).input,{auth,opportunityId,action:'close',body:close});
 replay();assert.equal(await request(signups,signup),200);
});
test('volunteer gates reject inactive, unverified and unauthorized writes before the repository',async t=>{
 const {auth,request,calls}=await fixture(t);
 for(const gate of ['session','volunteer-write','csrf','recent'])assert.equal(await request(signups,signup,gate),403);
 assert.equal(await request(base,undefined,'volunteer-read'),403);
 for(const role of ['viewer','helper','other']){
  auth.membership.role=role;
  for(const [path,body] of [[base,create],[shifts,shift],[signups,signup],[cancellation,cancel],[closure,close]])assert.equal(await request(path,body),403);
  if(role!=='viewer')assert.equal(await request(item),403);
 }
 auth.membership={role:'owner',status:'suspended'};assert.equal(await request(base,create),403);
 auth.membership={role:'viewer',status:'active'};auth.tenant.status='closed';assert.equal(await request(base),403);
 assert.equal(calls.length,0);
 auth.tenant.status='active';assert.equal(await request(item),200);
});
test('volunteer inputs cannot inject attendance, grants, priority or hours',async t=>{
 const {request,calls}=await fixture(t);
 for(const patch of [{name:' '},{name:'Walk\nin'},{location:'Central\troom'},{description:'One\tTwo'},{description:'a'.repeat(1001)},
  {name:'x\u202ey'},{tenantId:partyId},{requestId:'bad'},{status:'open'}])assert.equal(await request(base,{...create,...patch}),400);
 for(const patch of [{startsAt:'2026-02-29T10:30:00Z'},{startsAt:'2026-10-01T10:00:00'},{startsAt:shift.endsAt},{endsAt:shift.startsAt},
  {capacity:1.5},{capacity:10001},{capacity:0},{capacity:'2'},{name:'x'.repeat(121)},{eventId:partyId}])assert.equal(await request(shifts,{...shift,...patch}),400,JSON.stringify(patch));
 for(const patch of [{partyId:'bad'},{priority:1},{status:'confirmed'},{actorIdentityId:partyId},{hours:2},{approved:true}])
  assert.equal(await request(signups,{...signup,...patch}),400);
 for(const patch of [{reason:' '},{reason:'a\nb'},{expectedVersion:0},{expectedVersion:'1'},{expectedVersion:2.1}])
  assert.equal(await request(cancellation,{...cancel,...patch}),400);
 for(const key of [opportunityId,shiftId,signupId])assert.equal(await request(cancellation.replace(key,'invalid'),cancel),400);
 assert.equal(await request(item+'?includeContacts=true'),400);assert.equal(calls.length,0);
});
