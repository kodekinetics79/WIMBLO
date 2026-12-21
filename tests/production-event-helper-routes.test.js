import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installEventHelperRoutes,ordinaryTenantSession} from '../server/production/eventHelperRoutes.js';

const eventId=randomUUID(),registrationId=randomUUID(),requestId=randomUUID();
const assign={requestId,identityId:randomUUID(),assigned:true,expectedVersion:0,reason:'Welcome desk'};
const checkIn={requestId,expectedVersion:1,assignmentVersion:2};
const helpers='/events/'+eventId+'/helpers',list='/event-checkin/events',roster=list+'/'+eventId;
const scan=roster+'/registrations/'+registrationId+'/check-in';

async function fixture(t){
 const app=express(),calls=[],guards=[];
 const user={tenantId:randomUUID(),identityId:randomUUID(),membership:{role:'helper'}};
 const service=Object.fromEntries(['helpers','assign','list','roster','checkIn'].map(method=>[method,async input=>{
  calls.push({method,input});return {method};
 }]));
 const guard=name=>(req,res,next)=>{
  guards.push(name);
  if(req.get('x-fail')===name)return res.sendStatus(403);
  if(name==='session')req.productionSession=user;
  next();
 };
 app.use(express.json());
 const session=guard('session');
 installEventHelperRoutes(app,{service,requireTenantSession:session,requireRecentAuthentication:guard('recent'),requireCsrf:guard('csrf')});
 app.get('/api/ordinary',ordinaryTenantSession(session),(req,res)=>res.sendStatus(200));
 app.use((err,req,res,next)=>res.sendStatus(err.status||500));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const request=async(path,body,block='')=>{
  guards.length=0;
  const res=await fetch('http://127.0.0.1:'+server.address().port+'/api'+path,{headers:{'content-type':'application/json','x-fail':block},
   method:body?'POST':'GET',body:JSON.stringify(body)});
  await res.text();return res.status;
 };
 return {user,calls,guards,request};
}

test('helper permissions end at the check-in routes, administrative access stays separate',async t=>{
 const {user,calls,guards,request}=await fixture(t);
 assert.equal(await request('/ordinary'),403);
 assert.equal(await request(helpers),403);
 assert.equal(await request(helpers,assign),403);
 assert.equal(await request(list),200);
 assert.equal(await request(roster+'?assignmentVersion=2'),200);
 assert.equal(calls.at(-1).input.assignmentVersion,2);
 assert.equal(await request(scan,checkIn),200);
 assert.deepEqual(guards,['session','csrf','recent']);
 assert.deepEqual(calls.at(-1),{method:'checkIn',input:{auth:user,eventId,registrationId,body:checkIn}});
 for(const role of ['viewer','staff','admin','owner']){
  user.membership.role=role;
  assert.equal(await request('/ordinary'),200);
  assert.equal(await request(list),403);
  assert.equal(await request(scan,checkIn),403);
  const expected=['owner','admin'].includes(role)?200:403;
  assert.equal(await request(helpers),expected);
  assert.equal(await request(helpers,assign),expected);
 }
 assert.equal(calls.length,7);
});
test('strict helper inputs require a current assignment, trusted actor and no alternate attendee identifiers',async t=>{
 const {user,calls,request}=await fixture(t);
 for(const path of [list+'?limit=5',roster,roster+'?assignmentVersion=1&assignmentVersion=2',roster+'?assignmentVersion=2&partyId=x',
  roster+'?assignmentVersion=0',roster+'?assignmentVersion=2e0',list+'/x?assignmentVersion=1'])assert.equal(await request(path),400,path);
 for(const patch of [{actor:user.identityId},{partyId:registrationId},{assignmentVersion:null},{requestId:null},{expectedVersion:-1},{expectedVersion:'2'}])
  assert.equal(await request(scan,{...checkIn,...patch}),400);
 for(const gate of ['session','recent','csrf'])assert.equal(await request(scan,checkIn,gate),403);
 user.membership.role='owner';
 for(const patch of [{assigned:1},{assigned:'false'},{reason:' '},{tenantId:user.tenantId},{role:'admin'},{expectedVersion:1.2}])
  assert.equal(await request(helpers,{...assign,...patch}),400);
 assert.equal(await request(helpers,assign,'csrf'),403);
 assert.equal(await request(helpers,undefined,'recent'),403);
 assert.equal(calls.length,0);
});
