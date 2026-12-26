import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createEventHelperService} from '../server/production/eventHelpers.js';

const tenantId=randomUUID(),eventId=randomUUID(),registrationId=randomUUID();
const stamp='2026-12-20T18:00:00.000Z';
const session=role=>({tenantId,identityId:randomUUID(),tenant:{status:'active'},membership:{role,status:'active',version:3}});
const admin=session('admin'),helper=session('helper'),identityId=helper.identityId;
const assignment=(assigned=true,expectedVersion=0)=>({auth:admin,eventId,body:{requestId:randomUUID(),identityId,assigned,expectedVersion,reason:'Front desk coverage'}});
const scan=(assignmentVersion=1,expectedVersion=1)=>({auth:helper,eventId,registrationId,body:{requestId:randomUUID(),assignmentVersion,expectedVersion}});
const roster={auth:helper,eventId,assignmentVersion:1};

function fixture(){
 const event={event_id:eventId,name:'Members day',location:'Hall',starts_at:new Date(stamp),ends_at:'2026-12-20T19:00:00Z',status:'open'};
 const attendee={registration_id:registrationId,display_name:'A. Member',ticket_name:'Visitor',version:1,status:'confirmed',
  party_id:randomUUID(),email:'hidden',cancel_reason:'hidden'};
 const state={event,attendee,membershipVersion:3,receipts:new Map(),audits:[],activities:0};
 const row=value=>({rows:value?[value]:[]});
 const db={async query(sql,args=[]){
  if(sql.includes('wimblo_crm_write_gate()')||sql.includes('pg_advisory_xact_lock'))return row(null);
  if(sql.includes('wimblo.event_assignment_version')){
   state.checkedVersion=Number(args[0]);
   return row(null);
  }
  assert.equal(args[0],tenantId);
  const op=sql.match(/\/\*helper:([a-z-]+)\*\//)?.[1];
  switch(op){
   case 'actor':{
    assert.match(sql,/membership_role/);
    assert.match(sql,/FOR SHARE/);
    const role=state.role??(args[1]===identityId?'helper':'admin');
    assert.match(sql,/module_key='core'/);
    return row({role,verified_role:role,membership_version:state.membershipVersion,display_timezone:state.zone});
   }
   case 'event':
    assert.match(sql,/FOR (SHARE|UPDATE)/);
    return row(args[1]===eventId?event:null);
   case 'directory':
    assert.match(sql,/wimblo_crm_event_helper_version/);
    return row(args[2].includes(identityId)?{identity_id:identityId,role:'helper',current_version:state.membershipVersion,...state.grant}:null);
   case 'grant':return row(args[1]===eventId&&args[2]===identityId?state.grant:null);
   case 'assign':{
    const [,event,identity,version,assigned,reason,actor,request,at,membership_version]=args;
    assert.deepEqual([event,identity,at],[eventId,identityId,stamp]);
    assert.ok(actor&&request&&reason);
    state.grant={version,assigned,membership_version};
    break;
   }
   case 'events':
    assert.match(sql,/status='open'/);
    assert.equal(args[1],identityId);
    return row(state.grant?.assigned&&state.grant.membership_version===args[2]&&event.status==='open'?{...event,assignment_version:state.grant.version}:null);
   case 'attendees':
    assert.match(sql,/is_deceased/);
    assert.match(sql,/import_retired_at IS NULL/);
    assert.match(sql,/status IN \('confirmed','checked_in'\)/);
    if(args[2])assert.match(sql,/FOR UPDATE OF r/);
    return row(!state.hidden&&(!args[2]||args[2]===registrationId)?attendee:null);
   case 'request':return row(state.receipts.get(args[1]));
   case 'remember':{
    const [,id,actor_identity_id,request_sha256,result]=args;
    state.receipts.set(id,{actor_identity_id,request_sha256,result:JSON.parse(result)});
    break;
   }
   case 'check-in':
    assert.equal(state.checkedVersion,state.grant.version);
    assert.equal(args[2],registrationId);
    attendee.status='checked_in';attendee.version++;
    break;
   case 'activity':state.activities++;break;
   default:assert.fail(sql);
  }
  return {rowCount:1,rows:[]};
 }};
 const service=createEventHelperService({clock:()=>new Date(stamp),
  tenantPool:{withTransaction:async(id,run)=>{assert.equal(id,tenantId);return run(db);}},
  moduleService:{authorize:async({tenantId:id,code,action},transaction)=>{
   assert.equal(id,tenantId);assert.equal(action,'write');assert.equal(transaction,db);
   return {allowed:state.disabled!==code};
  }},
  controlRepository:{listAssignmentMembers:async id=>{
   assert.equal(id,tenantId);
   return [{identityId,displayName:'Helper',role:'helper',email:'hidden'},{identityId:admin.identityId,displayName:'Admin',role:'admin'}];
  }},
  auditService:{assertActor:async(transaction,id,actor,auth)=>{assert.equal(transaction,db);assert.equal(actor,auth.identityId);assert.equal(id,tenantId);},
   recordInTransaction:async(transaction,entry)=>{
    assert.equal(transaction,db);
    if(state.auditDown)throw new Error('Audit unavailable');
    state.audits.push(entry);
   }}
 });
 return {service,state};
}

test('only current administrators manage assignments and only active helpers enter the restricted workspace',async()=>{
 const {service,state}=fixture();
 for(const auth of [helper,session('staff'),session('viewer')]){
  await assert.rejects(service.helpers({auth,eventId}),{status:403});
  await assert.rejects(service.assign({...assignment(),auth}),{status:403});
 }
 await assert.rejects(service.list({auth:admin}),{status:403});
 state.role='viewer';
 await assert.rejects(service.list({auth:helper}),{status:403});
 state.role=null;
 for(const code of ['events','core']){
  state.disabled=code;
  await assert.rejects(service.list({auth:helper}),{status:403});
  await assert.rejects(service.helpers({auth:admin,eventId}),{status:403});
 }
 assert.equal(state.audits.length,0);
});

test('helpers get the workspace time zone with their own events and roster only',async()=>{
 const {service,state}=fixture();await service.assign(assignment());
 assert.equal('timeZone' in (await service.list({auth:helper})).events[0],false);
 state.zone='Asia/Riyadh';
 assert.equal((await service.list({auth:helper})).events[0].timeZone,'Asia/Riyadh');
 assert.equal((await service.roster(roster)).event.timeZone,'Asia/Riyadh');
});

test('admin list excludes all other roles, and assignments are actor-bound and versioned',async()=>{
 const {service,state}=fixture();
 const args={auth:admin,eventId},person={identityId,displayName:'Helper',assigned:false,version:0};
 assert.deepEqual(await service.helpers(args),{helpers:[person]});
 const input=assignment(),result=await service.assign(input);
 assert.deepEqual(result,{requestId:input.body.requestId,identityId,assigned:true,version:1,replayed:false});
 assert.deepEqual(await service.assign(input),{...result,replayed:true});
 await assert.rejects(service.assign({...input,auth:session('admin')}),{status:409});
 await assert.rejects(service.assign({...input,body:{...input.body,reason:'Changed reason'}}),{status:409});
 await assert.rejects(service.assign(assignment(true,1)),{status:409});
 await assert.rejects(service.assign(assignment(false,0)),{status:409});
 await assert.rejects(service.assign({...input,body:{...input.body,identityId:admin.identityId,requestId:randomUUID()}}),{status:404});
 assert.deepEqual(await service.helpers(args),{helpers:[{...person,assigned:true,version:1}]});
 assert.equal(state.audits[0].action,'events.helper_assigned');
 assert.equal(state.audits[0].transactionKey,input.body.requestId);
 assert.equal(state.audits.length,1);
});

test('minimal roster and event list are grant scoped, with no internal or contact identifiers',async()=>{
 const {service,state}=fixture();
 assert.deepEqual(await service.list({auth:helper}),{events:[]});
 await assert.rejects(service.roster(roster),{status:404});
 await service.assign(assignment());
 const event={eventId,name:'Members day',location:'Hall',startsAt:stamp,endsAt:'2026-12-20T19:00:00.000Z',assignmentVersion:1};
 assert.deepEqual(await service.list({auth:helper}),{events:[event]});
 assert.deepEqual(await service.roster(roster),{event,attendees:[{registrationId,displayName:'A. Member',ticketName:'Visitor',status:'confirmed',version:1}]});
 await assert.rejects(service.roster({...roster,eventId:randomUUID()}),{status:404});
 await assert.rejects(service.checkIn({...scan(),registrationId:randomUUID()}),{status:404});
 state.hidden=true;
 await assert.rejects(service.checkIn(scan()),{status:404});
});

test('check-in rechecks active assignment before replay and records attendance only once',async()=>{
 const {service,state}=fixture();
 await service.assign(assignment());
 const input=scan(),saved=await service.checkIn(input);
 assert.deepEqual(saved,{requestId:input.body.requestId,eventId,registrationId,alreadyCheckedIn:false,replayed:false});
 assert.deepEqual(await service.checkIn(input),{...saved,replayed:true});
 assert.equal((await service.checkIn(scan())).alreadyCheckedIn,true);
 assert.equal(state.activities,1);
 assert.equal(state.audits[1].action,'events.checked_in');
 assert.equal(state.audits[1].actorIdentityId,identityId);
 assert.equal(state.audits[1].transactionKey,input.body.requestId);
 assert.equal(state.audits.length,2);
 await service.assign(assignment(false,1));
 assert.equal(state.audits.at(-1).action,'events.helper_revoked');
 await assert.rejects(service.checkIn(input),{status:404});
 await service.assign(assignment(true,2));
 await assert.rejects(service.checkIn(input),{status:409});
 await assert.rejects(service.roster(roster),{status:409});
 await assert.rejects(service.checkIn({...input,body:{...input.body,assignmentVersion:3}}),{status:409});
});

test('reinstated membership requires a fresh assignment, and closed events permit revocation only',async()=>{
 const {service,state}=fixture();
 await service.assign(assignment());
 state.membershipVersion++;
 await assert.rejects(service.list({auth:helper}),{status:403});
 const auth={...helper,membership:{...helper.membership,version:state.membershipVersion}};
 assert.deepEqual(await service.list({auth}),{events:[]});
 await assert.rejects(service.roster({...roster,auth}),{status:404});
 const {helpers}=await service.helpers({auth:admin,eventId});
 assert.equal(helpers[0].assigned,false);
 assert.equal(helpers[0].version,1);
 assert.equal((await service.assign(assignment(true,1))).version,2);
 state.event.status='closed';
 await assert.rejects(service.roster({...roster,auth,assignmentVersion:2}),{status:404});
 await service.assign(assignment(false,2));
 await assert.rejects(service.assign(assignment(true,3)),{status:409});
});

test('stale scans, module suspension on replay and audit failures never create a fresh receipt',async()=>{
 const {service,state}=fixture();
 const access=assignment();
 await service.assign(access);
 state.disabled='events';
 await assert.rejects(service.assign(access),{status:403});
 state.disabled=null;
 await assert.rejects(service.checkIn(scan(1,2)),{status:409});
 state.auditDown=true;
 await assert.rejects(service.checkIn(scan()),/Audit unavailable/);
 assert.equal(state.receipts.size,1);
});
