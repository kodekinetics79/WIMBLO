import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import express from 'express';
import {installCrmReportScheduleRoutes} from '../server/production/crmReportScheduleRoutes.js';

test('scheduling uses trusted identity, strict bodies and authenticated owner/admin routes',async t=>{
 const app=express(),calls=[],tenantId=randomUUID(),identityId=randomUUID(),scheduleId=randomUUID();
 const scheduleService=Object.fromEntries(['createSchedule','readResult','listSchedules','cancelSchedule'].map(name=>[name,async input=>{calls.push({name,input});return {name};}]));
 app.use(express.json());
 installCrmReportScheduleRoutes(app,{scheduleService,
  requireTenantSession:(req,res,next)=>{req.productionSession={tenantId,identityId,membership:{role:req.get('role')||'owner'}};next();},
  requireCsrf:(req,res,next)=>req.get('csrf')==='yes'?next():res.sendStatus(403),
  requireRecentAuthentication:(req,res,next)=>req.get('recent')==='yes'?next():res.sendStatus(403)});
 app.use((err,req,res,next)=>res.sendStatus(err.status||500));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
 const request=(path,body,headers={})=>fetch('http://127.0.0.1:'+server.address().port+'/api/crm/report-schedules'+path,{
  method:body?'POST':'GET',headers:{'Content-Type':'application/json',csrf:'yes',recent:'yes',...headers},body:JSON.stringify(body)});
 const valid={reportId:randomUUID(),reportVersion:1,dueAt:'2030-01-01T10:00:00.000Z'};
 assert.equal((await request('',valid)).status,201);
 assert.deepEqual(calls[0],{name:'createSchedule',input:{...valid,tenantId,actorIdentityId:identityId,actorRole:'owner'}});
 assert.equal((await request('?limit=100')).status,200);assert.equal(calls[1].input.limit,100);
 assert.equal((await request('/'+scheduleId+'/result')).status,200);assert.equal(calls[2].input.scheduleId,scheduleId);
 assert.equal((await request('/'+scheduleId+'/cancel',{})).status,200);
 for(const patch of [{actorIdentityId:identityId},{tenantId},{email:'recipient@example.invalid'},{reportVersion:0},{dueAt:'2027-02-29T12:00:00Z'}]){
  assert.equal((await request('',{...valid,...patch})).status,400);
 }
 for(const headers of [{role:'viewer'},{role:'staff'},{csrf:'no'},{recent:'no'}]){
  assert.equal((await request('',valid,headers)).status,403);
  assert.equal((await request('/'+scheduleId+'/cancel',{},headers)).status,403);
 }
 assert.equal((await request('/'+scheduleId+'/result',undefined,{role:'staff'})).status,403);
 assert.equal((await request('?limit=101')).status,400);
 assert.equal((await request('/'+scheduleId+'/cancel',{tenantId})).status,400);
 assert.equal((await request('?cursor=bad')).status,400);
 assert.equal((await request('?cursor='+scheduleId+'&cursor='+scheduleId)).status,400);
 assert.equal((await request('?cursor='+scheduleId+'&actorIdentityId='+identityId)).status,400);
 assert.equal(calls.length,4);
 assert.equal((await request('?limit=20&cursor='+scheduleId)).status,200);
 assert.deepEqual(calls.at(-1).input,{tenantId,actorIdentityId:identityId,actorRole:'owner',cursor:scheduleId,limit:20});
});
