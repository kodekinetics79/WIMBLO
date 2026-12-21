import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {createEventsService} from '../server/production/eventsService.js';
import {installEventsRoutes} from '../server/production/eventsRoutes.js';
import {requireModule} from '../server/production/moduleService.js';

const eventId=randomUUID(),registrationId=randomUUID(),requestId=randomUUID();
const draft={requestId,name:' Open house ',location:'Hall',startsAt:'2027-05-03T15:00:00.000Z',endsAt:'2027-05-03T17:00:00.000Z',
 capacity:5,ticketTypes:[{name:'General',capacity:3},{name:'Visitor',capacity:2}]};
const booking={requestId,partyId:randomUUID(),ticketTypeId:randomUUID()};
const update={requestId,expectedVersion:1};
async function fixture(t){
 const calls=[],guards=[],state={role:'staff',allow:true,block:null};
 const repository={list:async entry=>{calls.push(entry);return {events:[]};},
  get:async entry=>{calls.push(entry);return {event:{eventId}};},
  mutate:async entry=>{calls.push(entry);return {eventId,requestId,replayed:state.replay===true};}};
 const app=express(),tenantId=randomUUID(),identityId=randomUUID();
 const guard=name=>(req,res,next)=>{
  guards.push(name);
  if(name==='session')req.productionSession={tenantId,identityId,tenant:{status:'active'},membership:{role:state.role,status:'active'}};
  if(state.block===name)return res.sendStatus(403);
  next();
 };
 app.use(express.json());
 app.locals.moduleService={async authorize(input){assert.equal(input.tenantId,tenantId);guards.push(input.code+'/'+input.action);return {allowed:state.allow};}};
 installEventsRoutes(app,{service:createEventsService({repository}),requireModule,requireTenantSession:guard('session'),requireCsrf:guard('csrf'),requireRecentAuthentication:guard('recent')});
 app.use((err,req,res,next)=>res.status(err.status||500).json({code:err.code}));
 const server=app.listen(0,'127.0.0.1');
 await once(server,'listening');
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const request=async(path,body)=>{
  guards.length=0;
  const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/events'+path,
   body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  await res.text();return res.status;
 };
 return {request,state,guards,calls,tenantId,identityId};
}
const root='/'+eventId,register=root+'/registrations',ticket=register+'/'+registrationId;
test('Events accepts only authenticated input, canonical UTC dates and free ticket types',async t=>{
 const {request,calls,guards,state,identityId}=await fixture(t);
 assert.equal(await request('',draft),201);
 assert.deepEqual(guards,['session','csrf','recent','events/write']);
 assert.equal(calls[0].auth.identityId,identityId);
 assert.equal(calls[0].body.name,'Open house');
 assert.equal(calls[0].action,'create');
 state.replay=true;
 assert.equal(await request('',draft),200);
 for(const bad of [{name:' '},{name:'bad\u0000text'},{location:'\u202evenue'},{startsAt:'2027-02-29T00:00:00Z'},
  {endsAt:draft.startsAt},{startsAt:'2027-05-03T14:00:00'},{startsAt:'2027-05-03T14:00:00.0001Z'},
  {capacity:0},{capacity:10001},{capacity:'5'},{capacity:2.5},{ticketTypes:[]},
  {ticketTypes:[{name:'General',capacity:1,price:100}]},{ticketTypes:[{name:'General',capacity:6}]},
  {ticketTypes:[...draft.ticketTypes,{name:' GENERAL',capacity:1}]},{tenantId:randomUUID()},{actor:identityId},{requestId:'invalid'}])
  assert.equal(await request('',{...draft,...bad}),400,JSON.stringify(bad));
 assert.equal(calls.length,2);
});
test('registration, cancellation, scan and closure validate parent IDs, version and action-specific input',async t=>{
 const {request,state,calls}=await fixture(t);
 assert.equal(await request(register,booking),201);
 assert.equal(await request(ticket+'/cancel',{...update,reason:'Staff correction'}),200);
 assert.equal(await request(ticket+'/check-in',update),200);
 assert.deepEqual(calls.map(call=>call.action),['register','cancel','check-in']);
 assert.equal(calls.at(-1).registrationId,registrationId);
 assert.equal(await request(root+'/close',update),403);
 state.role='admin';
 assert.equal(await request(root+'/close',update),200);
 assert.equal(calls.at(-1).action,'close');
 for(const [path,body] of [[ticket+'/check-in',{...update,expectedVersion:0}],[ticket+'/cancel',{...update,reason:'x'}],
  [register,{...booking,status:'confirmed'}],[register,{...booking,ticketTypeId:'bad'}],[register+'/x/check-in',update],
  [root+'/close',{...update,eventId}],['/x/registrations',booking],[register+'?amount=1',booking]])assert.equal(await request(path,body),400);
 assert.equal(calls.length,4);
});
test('readers cannot write and module, CSRF and session guards run before dispatch',async t=>{
 const {request,state,guards,calls}=await fixture(t);
 state.role='viewer';
 assert.equal(await request(''),200);assert.deepEqual(guards,['session','events/read']);
 assert.equal(await request(root),200);assert.equal(calls.at(-1).eventId,eventId);
 assert.equal(await request(root+'?tenantId=x'),400);
 for(const [path,body] of [['',draft],[register,booking],[ticket+'/cancel',{...update,reason:'Moved'}],[ticket+'/check-in',update],[root+'/close',update]])
  assert.equal(await request(path,body),403);
 state.role='owner';
 for(const block of ['session','csrf','recent']){state.block=block;assert.equal(await request('',draft),403);}
 state.block=null;state.allow=false;
 assert.equal(await request('',draft),403);assert.equal(await request(''),403);
 assert.equal(calls.length,2);
});
