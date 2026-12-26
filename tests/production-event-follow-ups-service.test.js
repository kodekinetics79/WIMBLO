import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createEventFollowUpService} from '../server/production/eventFollowUps.js';

const tenantId=randomUUID(),actor=randomUUID(),eventId=randomUUID(),registrationId=randomUUID(),ownerIdentityId=randomUUID(),partyId=randomUUID();
const auth={tenantId,identityId:actor,tenant:{status:'active'},membership:{status:'active',role:'staff'}};
const stamp='2026-12-20T20:00:00.000Z',dueAt='2026-12-23T12:00:00.000Z';
const request=()=>({auth,eventId,registrationId,body:{requestId:randomUUID(),expectedVersion:2,title:'Review visit notes',dueAt,ownerIdentityId}});

function fixture(){
 const state={role:'staff',ownerRole:'admin',event:{name:'Local meeting',status:'closed'},
  registration:{party_id:partyId,version:2,status:'checked_in',eligible:true},tasks:[],audits:[],receipts:new Map()};
 const row=r=>({rows:r?[r]:[]});
 const db={async query(sql,args){
  if(sql.includes('wimblo_crm_write_gate()')||sql.includes('pg_advisory_xact_lock'))return row();
  assert.equal(args[0],tenantId);
  if(sql.includes('/*party:unmerged*/'))return {rows:[]};
  switch(sql.match(/\/\*event-follow-up:([a-z-]+)\*\//)?.[1]){
   case 'actor':
    assert.match(sql,/wimblo_crm_customization_role/);
    assert.match(sql,/FOR SHARE/);
    return row({role:state.role});
   case 'event':
    assert.match(sql,/FOR (UPDATE|SHARE)/);
    return row(args[1]===eventId?state.event:null);
   case 'registration':
    assert.equal(args[1],eventId);
    assert.match(sql,/FOR UPDATE OF r/);
    assert.match(sql,/p\.party_id=\(public\.wimblo_crm_party_group\(r\.party_id\)\)\[1\]/);
    assert.match(sql,/s\.party_id=p\.party_id/);
    assert.match(sql,/is_deceased/);
    assert.match(sql,/import_retired_at IS NULL/);
    return row(args[2]===registrationId?{...state.registration,linked:Boolean(state.link)}:null);
   case 'owner':
    assert.match(sql,/wimblo_crm_customization_role/);
    assert.equal(args[1],ownerIdentityId);
    return row({role:state.ownerRole});
   case 'request':
    return row(state.receipts.get(args[1]));
   case 'link':
    assert.deepEqual(args.slice(1,5),[eventId,registrationId,state.tasks[0].task_id,actor]);
    state.link=args;
    break;
   case 'remember':{
    const [,requestId,actor_identity_id,request_sha256,result]=args;
    assert.equal(state.link[5],requestId);
    state.receipts.set(requestId,{actor_identity_id,request_sha256,result:JSON.parse(result)});
    break;
   }
   case 'list':
    assert.equal(args[1],eventId);
    assert.match(sql,/JOIN crm_tasks/);
    assert.match(sql,/p\.party_id=\(public\.wimblo_crm_party_group\(r\.party_id\)\)\[1\]/);
    assert.match(sql,/s\.party_id=p\.party_id/);
    assert.match(sql,/r.status='checked_in'/);
    assert.match(sql,/is_deceased/);
    assert.match(sql,/import_retired_at IS NULL/);
    assert.match(sql,/p.status='active'/);
    assert.match(sql,/LEFT JOIN event_follow_ups/);
    return row(state.registration.status==='checked_in'?{
     ...(state.link?state.tasks[0]:{}),registration_id:registrationId,ineligible:!state.registration.eligible
    }:null);
   default:assert.fail(sql);
  }
  return {rowCount:1};
 }};
 const service=createEventFollowUpService({
  clock:()=>new Date(stamp),
  tenantPool:{async withTransaction(id,fn){assert.equal(id,tenantId);return fn(db);}},
  moduleService:{async authorize({tenantId:id,code,action},session){
   assert.equal(session,db);assert.equal(id,tenantId);assert.equal(action,'write');return {allowed:code!==state.disabled};
  }},
  auditService:{async assertActor(session,id,identityId,context){
   assert.equal(session,db);assert.equal(id,tenantId);assert.equal(identityId,context.identityId);
  },async recordInTransaction(session,entry){
   assert.equal(session,db);
   if(state.auditFailure)throw new Error('Synthetic audit failure');
   state.audits.push(entry);
  }},
  crmRepository:{async createTaskInTransaction(session,input){
   assert.equal(session,db);
   assert.equal(input.tenantId,tenantId);
   assert.equal(input.subjectId,partyId);
   assert.equal(input.actorIdentityId,actor);
   assert.equal(input.ownerIdentityId,ownerIdentityId);
   assert.equal(input.title,'Review visit notes');
   assert.ok(input.details.includes(state.event.name));
   assert.equal(input.dueAt,dueAt);
   assert.equal(input.reminderAt,undefined);
   const taskId=randomUUID();
   state.tasks.push({task_id:taskId,subject_id:partyId,status:'open',details:input.details,title:input.title,owner_identity_id:input.ownerIdentityId,due_at:new Date(input.dueAt)});
   return {taskId};
  }}
 });
 return {state,service};
}

test('one checked-in attendee on a closed event gets a Core task, scoped link, audit and exact receipt',async()=>{
 const {state,service}=fixture(),input=request();
 const result=await service.assign(input);
 const taskId=state.tasks[0].task_id;
 assert.deepEqual(result,{requestId:input.body.requestId,eventId,registrationId,taskId,replayed:false});
 assert.equal(state.audits.length,1);
 const audit=state.audits[0];
 assert.deepEqual([audit.action,audit.targetType,audit.targetId,audit.transactionKey],
  ['events.follow_up_created','event_registration',registrationId,input.body.requestId]);
 assert.deepEqual(audit.details,{eventId,taskId});
 await assert.rejects(service.assign(request()),{status:409});
 await assert.rejects(service.assign({...input,auth:{...auth,identityId:randomUUID()}}),{status:409});
 await assert.rejects(service.assign({...input,body:{...input.body,title:'Changed'}}),{status:409});
 state.registration.eligible=false;
 state.ownerRole='viewer';
 assert.deepEqual(await service.assign(input),{...result,replayed:true});
 assert.equal(state.tasks.length,1);
 assert.equal(state.audits.length,1);
});

test('follow-up read projects only the current task fields even after closure, reassignment and completion',async()=>{
 const {state,service}=fixture(),scope={auth,eventId};
 assert.deepEqual(await service.list(scope),{followUps:[],ineligibleRegistrationIds:[]});
 const {taskId}=await service.assign(request());
 assert.deepEqual(await service.list(scope),{followUps:[{registrationId,taskId,title:'Review visit notes',status:'open',dueAt,ownerIdentityId}],ineligibleRegistrationIds:[]});
 const newOwner=randomUUID();
 Object.assign(state.tasks[0],{owner_identity_id:newOwner,due_at:null,status:'completed',title:'Reviewed'});
 state.registration.eligible=false;
 assert.deepEqual(await service.list(scope),{followUps:[{registrationId,taskId,title:'Reviewed',status:'completed',dueAt:null,ownerIdentityId:newOwner}],ineligibleRegistrationIds:[registrationId]});
});

test('missing parents and wrong registration scope are isolated before task creation',async()=>{
 const {state,service}=fixture();
 await assert.rejects(service.list({auth,eventId:randomUUID()}),{status:404});
 await assert.rejects(service.assign({...request(),eventId:randomUUID()}),{status:404});
 await assert.rejects(service.assign({...request(),registrationId:randomUUID()}),{status:404});
 assert.equal(state.tasks.length,0);
});

test('unattended, stale and ineligible participants or assignees cannot create tasks',async()=>{
 const {service,state}=fixture();
 for(const status of ['confirmed','waitlisted','cancelled']){
  state.registration.status=status;
  await assert.rejects(service.assign(request()),{status:409});
 }
 state.registration.status='checked_in';
 state.registration.version=3;
 await assert.rejects(service.assign(request()),{status:409});
 state.registration.version=2;
 state.registration.eligible=false;
 await assert.rejects(service.assign(request()),{status:409});
 state.registration.eligible=true;
 for(const role of ['helper','viewer',null]){
  state.ownerRole=role;
  await assert.rejects(service.assign(request()),{status:409});
 }
 assert.equal(state.tasks.length,0);
 assert.equal(state.receipts.size,0);
});

test('assignment, replay and listing require current write access to both packs',async()=>{
 const {service,state}=fixture(),input=request();
 await service.assign(input);
 for(const role of ['viewer','helper']){
  state.role=role;
  const restricted={...auth,membership:{status:'active',role}};
  await assert.rejects(service.list({auth:restricted,eventId}),{status:403});
  await assert.rejects(service.assign({...input,auth:restricted}),{status:403});
  await assert.rejects(service.assign(input),{status:403});
 }
 state.role='staff';
 for(const pack of ['events','core']){
  state.disabled=pack;
  await assert.rejects(service.list({auth,eventId}),{status:403});
  await assert.rejects(service.assign(input),{status:403});
 }
 assert.equal(state.tasks.length,1);
});

test('audit failure rejects the transaction before recording any success receipt',async()=>{
 const {state,service}=fixture();
 state.auditFailure=true;
 await assert.rejects(service.assign(request()),/Synthetic audit failure/);
 assert.equal(state.receipts.size,0);
});

test('inactive checked-in attendees are flagged without a task, while non-attendees are excluded',async()=>{
 const {state,service}=fixture(),scope={auth,eventId};
 state.registration.eligible=false;
 assert.deepEqual(await service.list(scope),{followUps:[],ineligibleRegistrationIds:[registrationId]});
 for(const status of ['confirmed','waitlisted','cancelled']){
  state.registration.status=status;
  assert.deepEqual(await service.list(scope),{followUps:[],ineligibleRegistrationIds:[]});
 }
});
