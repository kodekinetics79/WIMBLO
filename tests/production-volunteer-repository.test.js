import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createVolunteerRepository} from '../server/production/volunteerRepository.js';

const tenantId=randomUUID(),identityId=randomUUID(),opportunityId=randomUUID(),shiftId=randomUUID(),signupId=randomUUID(),partyId=randomUUID();
const stamp='2026-12-20T12:00:00.000Z',endsAt='2026-12-20T14:00:00.000Z';
const session=role=>({tenantId,identityId,membership:{role,status:'active'},tenant:{status:'active'}});
const auth=session('staff');
const command=(action,body={})=>({action,auth,body:{requestId:randomUUID(),...body}});
const signup=()=>({...command('signup',{partyId}),opportunityId,shiftId});
const cancel=()=>({...command('cancel',{expectedVersion:1,reason:'Changed availability'}),opportunityId,shiftId,signupId});

function fixture(){
 const opportunity={opportunity_id:opportunityId,name:'Community day',description:'Help at reception',location:'Main hall',
  status:'open',version:1,shift_count:'1',confirmed_count:'1',waitlisted_count:'1',page_at:'2026-12-20T12:00:00.000000Z'};
 const shift={shift_id:shiftId,name:'Morning',starts_at:new Date(stamp),ends_at:new Date(endsAt),capacity:2,confirmed_count:'1',waitlisted_count:'1',page_at:'2026-12-20T12:00:00.000000Z'};
 const entry={shift_id:shiftId,signup_id:signupId,party_id:partyId,display_name:'Local member',status:'confirmed',version:1,
  created_at:new Date(stamp),queue_number:'1',cancellation_reason:'private',email:'hidden'};
 const state={opportunity,shift,entry,taken:1,waiting:[],person:{eligible:true,overlap:false},role:'staff',
  receipts:new Map(),activities:[],audits:[],queries:[]};
 const sql_={};
 const one=value=>({rows:value?[value]:[]});
 const db={async query(sql,args=[]){
  if(sql.includes('wimblo_crm_write_gate()')||sql.includes('pg_advisory_xact_lock'))return one();
  assert.equal(args[0],tenantId);
  if(sql.includes('/*party:unmerged*/'))return {rows:[]};
  const op=sql.match(/\/\*volunteer:([a-z-]+)\*\//)?.[1];
  state.queries.push(op);
  sql_[op]=sql;
  switch(op){
   case 'actor':
    assert.match(sql,/wimblo_crm_customization_role/);
    assert.match(sql,/FOR SHARE/);
    return one({role:state.role});
   case 'summary':
    assert.match(sql,/count\(DISTINCT/);
    return one(!args[1]||args[1]===opportunityId?opportunity:null);
   case 'shifts':return one(shift);
   case 'signups':
    assert.match(sql,/import_retired_at IS NULL/);
    assert.match(sql,/is_deceased/);
    return one({...entry,eligible:state.person.eligible,hours_locked:args[6]});
   case 'opportunity-exists':return one(args[1]===opportunityId?{}:null);
   case 'shift-exists':return one(args[1]===opportunityId&&args[2]===shiftId?{}:null);
   case 'history':return one({page_at:'2026-12-20T12:00:00.000000Z',action:'created',activity_id:randomUUID(),shift_id:null,signup_id:null,at:stamp,actor_identity_id:identityId});
   case 'lock':
    assert.match(sql,/FOR UPDATE/);
    return one(args[1]===opportunityId?opportunity:null);
   case 'shift':
    assert.equal(args[1],opportunityId);
    return one(args[2]===shiftId?shift:null);
   case 'entry':
    assert.match(sql,/FOR UPDATE/);
    return one(args[2]===shiftId&&args[3]===signupId?entry:null);
   case 'person':
    assert.match(sql,/import_retired_at IS NULL/);
    assert.match(sql,/is_deceased/);
    assert.match(sql,/starts_at\s*</);
    assert.match(sql,/ends_at\s*>/);
    assert.match(sql,/confirmed.*waitlisted/);
    assert.equal(args[1],partyId);
    return one(state.person);
   case 'taken':return one({taken:String(state.taken)});
   case 'waiting':
    assert.match(sql,/ORDER BY .*queue_number/);
    assert.match(sql,/import_retired_at IS NULL/);
    assert.match(sql,/is_deceased/);
    return {rows:state.waiting.slice(0,args[3])};
   case 'request':return one(state.receipts.get(args[1]));
   case 'remember':{
    const [,requestId,actor_identity_id,request_sha256,result]=args;
    state.receipts.set(requestId,{actor_identity_id,request_sha256,result:JSON.parse(result)});
    break;
   }
   case 'activity':
    state.activities.push({shiftId:args[3],signupId:args[4],action:args[6]});
    break;
   case 'signup':
    assert.doesNotMatch(sql,/queue_number/);
    state.assigned=args[5];
    break;
   case 'promote':case 'create':case 'add-shift':case 'close':case 'cancel':break;
   default:assert.fail(sql);
  }
  return {rowCount:1};
 }};
 const repo=createVolunteerRepository({
  clock:()=>new Date(stamp),tenantPool:{async withTransaction(id,fn){assert.equal(id,tenantId);return fn(db);}},
  moduleService:{async authorize({tenantId:id,code,action},transaction){
   assert.equal(transaction,db);assert.equal(id,tenantId);
   return {allowed:code!==state.disabled&&!(state.paused===code&&action==='write')};
  }},
  auditService:{async assertActor(transaction,id,actor,session){
   assert.equal(transaction,db);assert.equal(id,tenantId);assert.equal(actor,session.identityId);
  },async recordInTransaction(transaction,audit){
   assert.equal(transaction,db);
   if(state.auditFailure)throw new Error('Audit failed');
   state.audits.push(audit);
  }}
 });
 return {state,sql:sql_,...repo};
}
const waiter=()=>({signup_id:randomUUID(),version:1});

test('list and detail show exact totals, UTC timestamps and retained cancelled entries without private data',async()=>{
 const {state,list,get,shifts,signups,activity}=fixture();
 state.role='viewer';state.entry.status='cancelled';
 const viewer=session('viewer'),scope={auth:viewer,opportunityId};
 const [summary]=(await list({auth:viewer})).items;
 assert.deepEqual([summary.shiftCount,summary.confirmedCount,summary.waitlistedCount],[1,1,1]);
 assert.deepEqual(await get(scope),{opportunity:summary});
 assert.deepEqual((await shifts(scope)).items,[{shiftId,name:'Morning',startsAt:stamp,endsAt,capacity:2,confirmedCount:1,waitlistedCount:1}]);
 const roster={...scope,shiftId};
 assert.deepEqual((await signups(roster)).items,
  [{signupId,shiftId,partyId,displayName:'Local member',status:'cancelled',eligible:true,version:1,createdAt:stamp,hoursLocked:false}]);
 state.person.eligible=false;
 assert.equal((await signups(roster)).items[0].eligible,false);
 assert.equal((await activity(scope)).items[0].at,stamp);
 for(const read of [get,shifts,activity])await assert.rejects(read({auth:viewer,opportunityId:randomUUID()}),{status:404});
 await assert.rejects(signups({...roster,shiftId:randomUUID()}),{status:404});
});

test('creation and new shifts return server IDs, one matching activity and one actor-bound audit each',async()=>{
 const {state,mutate}=fixture();
 const create=command('create',{name:'Community day',description:'Help at reception',location:'Main hall'});
 const saved=await mutate(create);
 assert.deepEqual(saved,{requestId:create.body.requestId,opportunityId:saved.opportunityId,replayed:false});
 assert.deepEqual(await mutate(create),{...saved,replayed:true});
 const add={...command('shift',{name:'Morning',startsAt:stamp,endsAt,capacity:2}),opportunityId};
 const shift=await mutate(add);
 assert.deepEqual(shift,{requestId:add.body.requestId,opportunityId,shiftId:shift.shiftId,replayed:false});
 assert.deepEqual(state.activities.map(a=>a.action),['created','shift_added']);
 assert.deepEqual(state.audits.map(a=>a.action),['volunteer.created','volunteer.shift_added']);
 assert.equal(state.audits.at(-1).targetId,shift.shiftId);
});

test('seats are serialized, exact replay survives closure, changed actor, target or payload cannot reuse the key',async()=>{
 const {state,mutate}=fixture();
 const input=signup(),result=await mutate(input);
 assert.equal(result.status,'confirmed');
 assert.equal(state.assigned,'confirmed');
 assert.ok(state.queries.indexOf('lock')<state.queries.indexOf('taken'));
 state.opportunity.status='closed';
 assert.deepEqual(await mutate(input),{...result,replayed:true});
 await assert.rejects(mutate({...input,auth:{...auth,identityId:randomUUID()}}),{status:409});
 await assert.rejects(mutate({...input,shiftId:randomUUID()}),{status:409});
 await assert.rejects(mutate({...input,body:{...input.body,partyId:randomUUID()}}),{status:409});
 await assert.rejects(mutate(signup()),{status:409});
 assert.equal(state.audits.length,1);
 assert.equal(state.audits[0].transactionKey,input.body.requestId);
 assert.equal(state.audits[0].targetId,result.signupId);
});

test('overlap, duplicate and ineligible people fail before allocation, wrong parents are hidden',async()=>{
 const {state,mutate}=fixture();
 state.person.overlap=true;
 await assert.rejects(mutate(signup()),{status:409});
 state.person={eligible:false};
 await assert.rejects(mutate(signup()),{status:409});
 state.person=null;
 await assert.rejects(mutate(signup()),{status:404});
 await assert.rejects(mutate({...signup(),opportunityId:randomUUID()}),{status:404});
 await assert.rejects(mutate({...signup(),shiftId:randomUUID()}),{status:404});
 await assert.rejects(mutate({...cancel(),signupId:randomUUID()}),{status:404});
 assert.equal(state.queries.includes('signup'),false);
 assert.equal(state.audits.length,0);
});

test('full shifts waitlist the newcomer; reactivated waiters receive available seats first in queue order',async()=>{
 for(const slots of [0,1,2]){
  const {state,mutate}=fixture();
  state.waiting=[waiter(),waiter()];state.taken=2-slots;
  const result=await mutate(signup());
  assert.equal(result.status,'waitlisted');
  assert.deepEqual(state.activities.map(a=>a.action),[...Array(slots).fill('promoted'),'waitlisted']);
  assert.equal(state.audits.length,1);
  assert.equal(state.audits[0].action,'volunteer.signed_up');
  assert.deepEqual(state.activities.slice(0,slots).map(a=>a.signupId),state.waiting.slice(0,slots).map(r=>r.signup_id));
  assert.equal(state.audits[0].details.promotedCount,slots);
  assert.equal(state.audits[0].details.promotedSignupId,slots?state.waiting[0].signup_id:null);
 }
});

test('open cancellation fills all vacancies in queue order, closed cancellation never promotes',async()=>{
 for(const closed of [false,true]){
  const {state,mutate}=fixture();
  state.waiting=[waiter(),waiter()];state.taken=0;
  if(closed)state.opportunity.status='closed';
  const input=cancel(),result=await mutate(input);
  assert.equal(result.promotedSignupId,closed?null:state.waiting[0].signup_id);
  assert.deepEqual(await mutate(input),{...result,replayed:true});
  assert.deepEqual(state.activities.map(a=>a.action),closed?['cancelled']:['cancelled','promoted','promoted']);
  assert.deepEqual(state.activities.slice(1).map(a=>a.signupId),closed?[]:state.waiting.map(r=>r.signup_id));
  assert.equal(state.audits[0].details.promotedCount,closed?0:2);
  assert.equal(state.audits.length,1);
  assert.equal(state.audits[0].details.promotedSignupId,result.promotedSignupId);
  assert.equal(JSON.stringify(state.audits).includes(input.body.reason),false);
 }
});

test('cancel checks version and current status and the audit must succeed before recording a receipt',async()=>{
 const {state,mutate}=fixture();
 state.entry.version=2;
 await assert.rejects(mutate(cancel()),{status:409});
 state.entry.version=1;state.entry.status='cancelled';
 await assert.rejects(mutate(cancel()),{status:409});
 state.entry.status='waitlisted';state.auditFailure=true;
 await assert.rejects(mutate(cancel()),/Audit failed/);
 assert.equal(state.receipts.size,0);
});

test('close is administrator-only and versioned; staff cannot bypass role, lifecycle or session checks',async()=>{
 const {state,mutate,list}=fixture();
 const close={...command('close',{expectedVersion:1}),opportunityId};
 await assert.rejects(mutate(close),{status:403});
 await assert.rejects(mutate({...signup(),auth:session('viewer')}),{status:403});
 await assert.rejects(list({auth:session('helper')}),{status:403});
 state.role='admin';
 await assert.rejects(mutate(signup()),{status:403});
 const input={...close,auth:session('admin')};
 await assert.rejects(mutate({...input,body:{...input.body,expectedVersion:2}}),{status:409});
 const saved=await mutate(input);
 assert.equal(state.audits[0].action,'volunteer.closed');
 state.paused='volunteer';
 assert.equal((await list({auth:input.auth})).items.length,1);
 await assert.rejects(mutate(input),{status:403});
 state.paused='core';
 await assert.rejects(list({auth:input.auth}),{status:403});
 state.paused=null;
 assert.deepEqual(await mutate(input),{...saved,replayed:true});
});

test('signup, promotion and the roster all ask the one database eligibility function',async()=>{
 const call='public.wimblo_crm_volunteer_qualified(';
 const {state,mutate,signups,sql}=fixture();
 state.person={eligible:true,overlap:false,qualified:false};
 await assert.rejects(mutate(signup()),{code:'PERSISTENCE_CONFLICT',message:/qualification/});
 assert.equal(state.assigned,undefined);
 assert.equal(state.activities.length,0);
 state.person={eligible:true,overlap:false,qualified:true};
 await mutate(signup());
 for(const op of ['person','waiting'])assert.ok(sql[op].includes(call),op);
 const roster={auth,opportunityId,shiftId};
 assert.equal('qualificationNeeded' in (await signups(roster)).items[0],false);
 assert.ok(sql.signups.includes(call));
 state.entry.qualified=false;
 assert.equal((await signups(roster)).items[0].qualificationNeeded,true);
});
