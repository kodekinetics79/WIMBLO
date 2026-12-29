import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createEventsRepository} from '../server/production/eventsRepository.js';

const stamp='2026-12-20T20:00:00.000Z';
const tenantId=randomUUID(),identityId=randomUUID(),eventId=randomUUID(),ticketTypeId=randomUUID(),partyId=randomUUID(),registrationId=randomUUID();
const auth={tenantId,identityId,tenant:{status:'active'},membership:{role:'staff',status:'active'}};
const withRole=role=>({...auth,membership:{role,status:'active'}});
const register=()=>({action:'register',eventId,body:{requestId:randomUUID(),ticketTypeId,partyId}});
const change=action=>({action,eventId,registrationId,body:{requestId:randomUUID(),expectedVersion:1,...(action==='cancel'?{reason:'Schedule changed'}:{})}});

function fixture(){
 const event={event_id:eventId,name:'Member day',location:'Hall',starts_at:new Date(stamp),ends_at:'2026-12-21T02:00:00Z',
  capacity:3,status:'open',version:1,confirmed_count:1,checked_in_count:0,waitlisted_count:0};
 const registration={event_id:eventId,registration_id:registrationId,party_id:partyId,display_name:'A. Member',status:'confirmed',
  ticket_type_id:ticketTypeId,version:1,created_at:stamp,checked_in_at:null,cancelled_at:null,cancel_reason:'private',email:'hidden'};
 const state={event,registration,person:{eligible:true},counts:{taken:1,ticket_taken:1,duplicate:false,next_queue:'2'},
  role:'staff',ticket:{ticket_type_id:ticketTypeId,name:'Member',capacity:2,price_minor:'0',currency:null,currency_scale:null,confirmed_count:1,waitlisted_count:0},
  requests:new Map(),actions:[],audits:[],operations:[]};
 const db={async query(sql,values=[]){
  if(sql.includes('wimblo_crm_write_gate()')||sql.includes('pg_advisory_xact_lock'))return {rows:[]};
  assert.equal(values[0],tenantId);
  if(sql.includes('/*party:unmerged*/'))return {rows:[]};
  const op=sql.match(/\/\*events:([a-z-]+)\*\//)?.[1];
  state.operations.push(op);
  const row=value=>({rows:value?[value]:[]});
  switch(op){
   case 'access':
    assert.match(sql,/wimblo_crm_customization_role/);
    return row({role:state.role});
   case 'request':return row(state.requests.get(values[1]));
   case 'remember':{
    const [,request_id,actor_identity_id,request_sha256,result]=values;
    state.requests.set(request_id,{actor_identity_id,request_sha256,result:JSON.parse(result)});
    break;
   }
   case 'event':
    assert.match(sql,/FOR UPDATE/);
    return row(values[1]===eventId?event:null);
   case 'person':
    assert.match(sql,/FOR SHARE/);
    assert.match(sql,/import_retired_at IS NULL/);
    return row(state.person);
   case 'ticket':return row(values[2]===ticketTypeId?state.ticket:null);
   case 'occupancy':
    assert.match(sql,/checked_in/);
    return row(state.counts);
   case 'register':
    state.assigned=values[5];
    assert.equal(values[6],state.counts.next_queue);
    break;
   case 'registration':
    assert.match(sql,/FOR UPDATE/);
    return row(values[2]===registrationId?registration:null);
   case 'waiting':
    assert.match(sql,/ORDER BY .*queue_number/);
    assert.match(sql,/import_retired_at IS NULL/);
    if(Array.isArray(state.waiting))return {rows:state.waiting};
    return row(state.waiting);
   case 'activity':
    state.actions.push(values[4]);
    break;
   case 'create':case 'create-ticket':case 'cancel':case 'promote':case 'close':case 'check-in':break;
   case 'summary':return row(values[1]&&values[1]!==eventId?null:event);
   case 'tickets':return row(state.ticket);
   case 'registrations':return row(registration);
   case 'credits':case 'public-page':case 'online':case 'paid-online':return {rows:[]};
   case 'history':return row({activity_id:randomUUID(),action:'created',actor_identity_id:identityId,registration_id:null,at:stamp});
   default:assert.fail(sql);
  }
  return {rowCount:1,rows:[]};
 }};
 const repo=createEventsRepository({clock:()=>new Date(stamp),
  tenantPool:{async withTransaction(id,run){assert.equal(id,tenantId);return run(db);}},
  moduleService:{async authorize({code,action},session){
   assert.equal(session,db);assert.ok(['core','events'].includes(code));assert.ok(['read','write'].includes(action));
   return {allowed:state.disabled!==code};
  }},
  auditService:{async assertActor(session,id,actor,context){
   assert.equal(session,db);assert.equal(id,tenantId);assert.equal(actor,context.identityId);
  },async recordInTransaction(session,entry){
   assert.equal(session,db);
   if(state.auditError)throw new Error('Audit unavailable');
   state.audits.push(entry);
  }}
 });
 return {state,repo,mutate:input=>repo.mutate({auth,...input})};
}

test('reads include all scoped data and counts without contact or cancellation details',async()=>{
 const {repo,state}=fixture();
 state.role='viewer';
 const viewer=withRole('viewer');
 const {events}=await repo.list({auth:viewer});
 assert.equal(events[0].startsAt,stamp);
 assert.equal(events[0].confirmedCount,1);
 const result=await repo.get({auth:viewer,eventId});
 assert.deepEqual(result.event,events[0]);
 assert.equal(result.ticketTypes[0].ticketTypeId,ticketTypeId);
 assert.deepEqual(result.registrations,[{registrationId,partyId,ticketTypeId,displayName:'A. Member',status:'confirmed',version:1,
  createdAt:stamp,checkedInAt:null,cancelledAt:null,creditMinor:0,creditVersion:0,onlineMinor:0,dueMinor:0}]);
 assert.equal(result.publicPage,null);
 assert.deepEqual(result.online,[]);
 assert.equal(result.history[0].registrationId,null);
 await assert.rejects(repo.get({auth:viewer,eventId:randomUUID()}),{status:404});
});

test('viewer writes, staff closure, stale session role and unavailable modules fail before mutation',async()=>{
 const {repo,state,mutate}=fixture();
 await assert.rejects(mutate({...register(),auth:withRole('viewer')}),{status:403});
 await assert.rejects(mutate(change('close')),{status:403});
 await assert.rejects(mutate({...register(),auth:withRole('admin')}),{status:403});
 for(const code of ['core','events']){
  state.disabled=code;
  await assert.rejects(repo.list({auth}),{status:403});
  await assert.rejects(mutate(register()),{status:403});
 }
 assert.deepEqual(state.actions,[]);
});

test('create opens one event, records each ticket and binds the audit to an exact actor retry',async()=>{
 const {state,mutate}=fixture();
 const body={requestId:randomUUID(),name:'Member day',location:'Hall',startsAt:stamp,endsAt:'2026-12-21T02:00:00Z',capacity:3,
  ticketTypes:[{name:'Morning',capacity:2},{name:'Afternoon',capacity:2}]};
 const input={action:'create',body};
 const result=await mutate(input);
 assert.equal(result.registrationId,null);
 assert.equal(result.replayed,false);
 assert.deepEqual(await mutate(input),{...result,replayed:true});
 assert.equal(state.operations.filter(v=>v==='create-ticket').length,2);
 assert.deepEqual(state.actions,['created']);
 assert.equal(state.audits[0].transactionKey,body.requestId);
 await assert.rejects(mutate({...input,auth:{...auth,identityId:randomUUID()}}),{status:409});
 await assert.rejects(mutate({...input,body:{...body,capacity:4}}),{status:409});
});

test('either cap includes checked-in seats and the registration is serialized on the event',async()=>{
 for(const [taken,ticket_taken,status] of [[1,1,'confirmed'],[2,2,'waitlisted'],[3,1,'waitlisted']]){
  const {state,mutate}=fixture();
  Object.assign(state.counts,{taken,ticket_taken});
  const input=register(),result=await mutate(input);
  assert.equal(state.assigned,status);
  assert.equal(state.operations.indexOf('event')<state.operations.indexOf('occupancy'),true);
  assert.deepEqual(state.actions,[status==='confirmed'?'registered':'waitlisted']);
  state.event.status='closed';
  assert.deepEqual(await mutate(input),{...result,replayed:true});
  await assert.rejects(mutate(register()),{status:409});
  assert.equal(state.audits.length,1);
 }
});

test('rejects duplicate, missing or ineligible people, wrong parents and unknown tickets',async()=>{
 const {state,mutate}=fixture();
 state.counts.duplicate=true;
 await assert.rejects(mutate(register()),{status:409});
 state.counts.duplicate=false;
 const input=register();
 await assert.rejects(mutate({...input,eventId:randomUUID()}),{status:404});
 await assert.rejects(mutate({...input,body:{...input.body,ticketTypeId:randomUUID()}}),{status:404});
 state.person={eligible:false};
 await assert.rejects(mutate(input),{status:409});
 state.person=null;
 await assert.rejects(mutate(input),{status:404});
 assert.equal(state.requests.size,0);
});

test('cancellation promotes an eligible person in the same transaction with separate audits',async()=>{
 const {state,mutate}=fixture();
 const input=change('cancel');
 state.waiting={registration_id:randomUUID(),version:1};
 const result=await mutate(input);
 assert.equal(result.promotedRegistrationId,state.waiting.registration_id);
 assert.deepEqual(state.actions,['cancelled','promoted']);
 assert.deepEqual(state.audits.map(a=>a.action),['events.cancelled','events.promoted']);
 assert.ok(state.audits.every(a=>a.transactionKey===input.body.requestId));
 assert.deepEqual(await mutate(input),{...result,replayed:true});
 assert.equal(state.audits.length,2);
});

test('duplicate check-in with the original version succeeds without another activity',async()=>{
 const {state,mutate}=fixture();
 const first=change('check-in'),result=await mutate(first);
 assert.equal(result.alreadyCheckedIn,false);
 Object.assign(state.registration,{status:'checked_in',version:2});
 const second=change('check-in'),again=await mutate(second);
 assert.equal(again.alreadyCheckedIn,true);
 assert.deepEqual(await mutate(second),{...again,replayed:true});
 assert.deepEqual(state.actions,['checked_in']);
 await assert.rejects(mutate({...change('cancel'),body:{...change('cancel').body,expectedVersion:2}}),{status:409});
});

test('stale, waiting or cross-event scans and stale close are refused',async()=>{
 const {state,mutate}=fixture();
 await assert.rejects(mutate({...change('check-in'),registrationId:randomUUID()}),{status:404});
 state.registration.status='waitlisted';
 await assert.rejects(mutate(change('check-in')),{status:409});
 state.registration.version=2;
 await assert.rejects(mutate(change('cancel')),{status:409});
 state.role='admin';
 const input={auth:withRole('admin'),action:'close',eventId,body:{requestId:randomUUID(),expectedVersion:2}};
 await assert.rejects(mutate(input),{status:409});
 await mutate({...input,body:{...input.body,expectedVersion:1}});
 assert.deepEqual(state.actions,['closed']);
});

test('an audit failure rejects publication before an idempotency receipt can be written',async()=>{
 const {state,mutate}=fixture();
 state.auditError=true;
 await assert.rejects(mutate(register()),/Audit unavailable/);
 assert.equal(state.requests.size,0);
});

test('a newly inactive participant cannot check in but can release the seat',async()=>{
 const {state,mutate}=fixture();
 state.person={eligible:false};
 await assert.rejects(mutate(change('check-in')),{status:409});
 const cancelled=await mutate(change('cancel'));
 assert.equal(cancelled.registrationId,registrationId);
 assert.equal(cancelled.promotedRegistrationId,null);
 assert.deepEqual(state.actions,['cancelled']);
});

test('reactivated waiters have priority over a new arrival, with one durable replay and an audit for each promotion',async()=>{
 const {state,mutate}=fixture();
 const earlier={registration_id:randomUUID(),version:1,ticket_type_id:ticketTypeId};
 const later={registration_id:randomUUID(),version:1,ticket_type_id:randomUUID()};
 state.waiting=[earlier,later];
 state.counts={taken:1,ticket_taken:0,duplicate:false,next_queue:'9'};
 const input=register(),saved=await mutate(input);
 assert.equal(saved.promotedRegistrationId,earlier.registration_id);
 assert.equal(state.assigned,'waitlisted');
 assert.deepEqual(state.actions,['promoted','promoted','waitlisted']);
 assert.deepEqual(state.audits.map(a=>a.targetId),[earlier.registration_id,later.registration_id,saved.registrationId]);
 assert.ok(state.audits.every(a=>a.transactionKey===input.body.requestId));
 assert.deepEqual(await mutate(input),{...saved,replayed:true});
 assert.equal(state.audits.length,3);
});

test('promotions consume the matching ticket pool without blocking other tickets',async()=>{
 for(const sameTicket of [true,false]){
  const {state,mutate}=fixture();
  state.waiting=[{registration_id:randomUUID(),version:1,ticket_type_id:sameTicket?ticketTypeId:randomUUID()}];
  const saved=await mutate(register());
  assert.equal(saved.promotedRegistrationId,state.waiting[0].registration_id);
  assert.equal(state.assigned,sameTicket?'waitlisted':'confirmed');
 }
});

test('a failed promotion audit blocks a new arrival and no replay receipt is saved',async()=>{
 const {state,mutate}=fixture();
 state.waiting=[{registration_id:randomUUID(),version:1,ticket_type_id:ticketTypeId}];
 state.auditError=true;
 await assert.rejects(mutate(register()),/Audit unavailable/);
 assert.deepEqual(state.actions,['promoted']);
 assert.equal(state.assigned,undefined);
 assert.equal(state.requests.size,0);
});
