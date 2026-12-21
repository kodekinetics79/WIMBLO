import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import express from 'express';
import {createCrmRepository} from '../server/production/crmRepository.js';

const tenantId=randomUUID(),actorIdentityId=randomUUID(),ownerIdentityId=randomUUID(),subjectId=randomUUID();
const dueAt='2027-12-29T10:30:00.000Z',title='Review orientation notes';
test('event and Core task creation share one transaction while retaining Core validation and audit',async()=>{
 const writes=[];
 const session={query:async(sql,p)=>{
  if(sql.includes('subject:get'))return {rows:[{tenant_id:tenantId,subject_id:subjectId,subject_type:'party'}]};
  if(sql.includes('membership:active'))return {rows:[{active:true}]};
  if(sql.includes('task:insert')){
   writes.push('task');
   return {rows:[{tenant_id:p[0],task_id:p[1],subject_id:p[2],owner_identity_id:p[5],title:p[3],due_at:p[6],version:1}]};
  }
  if(sql.includes('task-event:insert')){writes.push(p[4]);return {rows:[]};}
  throw Error(sql);
 }};
 const forbidden=()=>assert.fail('A second transaction would break rollback.');
 const repo=createCrmRepository({tenantPool:{withTenantSession:forbidden,withTransaction:forbidden},auditService:{
  assertActor:async(db,tenant,actor)=>{assert.equal(db,session);assert.equal(tenant,tenantId);assert.equal(actor,actorIdentityId);},
  recordInTransaction:async(db,event)=>{assert.equal(db,session);writes.push(event.action);}
 }});
 const input={tenantId,subjectId,ownerIdentityId,actorIdentityId,title,dueAt};
 await assert.rejects(repo.createTaskInTransaction(session,{...input,title:' '}),/title/i);
 assert.deepEqual(writes,[]);
 const task=await repo.createTaskInTransaction(session,input);
 assert.equal(task.subjectId,subjectId);assert.equal(task.dueAt,dueAt);assert.equal(task.ownerIdentityId,ownerIdentityId);
 assert.deepEqual(writes,['task','crm.task.created','created']);
});
test('follow-ups accept only a reviewed registration, explicit owner, title and valid UTC deadline',async t=>{
 const {installEventFollowUpRoutes}=await import('../server/production/eventFollowUpRoutes.js');
 const app=express(),calls=[],user={tenantId,identityId:actorIdentityId,membership:{role:'staff'}};
 const service={list:async x=>{calls.push(x);return {followUps:[]};},assign:async x=>{calls.push(x);return {taskId:randomUUID()};}};
 const gate=label=>(req,res,next)=>{if(req.get('x-deny')===label)return res.sendStatus(403);req.productionSession=user;next();};
 app.use(express.json());
 installEventFollowUpRoutes(app,{service,requireTenantSession:gate('session'),requireCsrf:gate('csrf'),requireRecentAuthentication:gate('recent')});
 app.use((e,req,res,next)=>res.sendStatus(e.status||500));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const eventId=randomUUID(),registrationId=randomUUID(),base='/api/events/'+eventId;
 const list=base+'/follow-ups',path=base+'/registrations/'+registrationId+'/follow-up';
 const input={requestId:randomUUID(),expectedVersion:1,ownerIdentityId,title,dueAt};
 async function request(route,body,deny=''){
  const r=await fetch('http://127.0.0.1:'+server.address().port+route,{method:body?'POST':'GET',
   headers:{'content-type':'application/json','x-deny':deny},body:JSON.stringify(body)});
  await r.text();return r.status;
 }
 for(const deny of ['session','csrf','recent'])assert.equal(await request(path,input,deny),403);
 for(const patch of [{requestId:''},{ownerIdentityId:null},{expectedVersion:0},{expectedVersion:'1'},{title:' '},{title:'x'.repeat(201)},
  {title:'A\tB'},{dueAt:'2027-02-29T10:00:00Z'},{dueAt:'2027-01-02T04:01'},{dueAt:'2027-01-02T04:01:00+01:00'},
  {dueAt:'2027-01-02T04:01:00.0004Z'},{subjectId},{actorIdentityId},{reminderAt:dueAt}])assert.equal(await request(path,{...input,...patch}),400,JSON.stringify(patch));
 assert.equal(await request(list+'?tenant=x'),400);
 assert.equal(await request(path.replace(registrationId,'other'),input),400);
 for(const role of ['viewer','helper']){
  user.membership.role=role;assert.equal(await request(list),403);assert.equal(await request(path,input),403);
 }
 assert.equal(calls.length,0);
 for(const role of ['staff','admin','owner']){
  user.membership.role=role;
  assert.equal(await request(list),200);assert.deepEqual(calls.at(-1),{auth:user,eventId});
  assert.equal(await request(path,{...input,title:' '+title+' '}),200);
  assert.deepEqual(calls.at(-1),{auth:user,eventId,registrationId,body:input});
 }
});
