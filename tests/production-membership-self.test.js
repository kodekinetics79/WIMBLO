import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createMemberSelfService} from '../server/production/memberSelf.js';
import {createMembershipService} from '../server/production/membershipService.js';
import {MEMBERSHIP_STATUS_SQL} from '../server/production/membershipRepository.js';

const tenantId=randomUUID(),enrollmentId=randomUUID(),partyId=randomUUID(),today='2028-03-01',at=today+'T00:00:00.000Z';
const session=role=>({tenantId,identityId:randomUUID(),tenant:{status:'active'},membership:{role,status:'active',version:2}});
const owner=session('owner'),admin=session('admin'),staff=session('staff'),helper=session('helper'),second=session('helper');
const manage={auth:owner,enrollmentId},member={auth:helper};
const grant=(assigned=true,expectedVersion=0,expectedTermVersion=1,who=helper)=>({...manage,body:{
 requestId:randomUUID(),identityId:who.identityId,assigned,expectedVersion,expectedTermVersion,reason:'Private confirmation'
}});
const ask=(requested=true,expectedRequestVersion=0,expectedTermVersion=1,assignmentVersion=1)=>({...member,enrollmentId,
 body:{requestId:randomUUID(),requested,expectedRequestVersion,expectedTermVersion,assignmentVersion}});
function setup(){
 const term={enrollment_id:enrollmentId,party_id:partyId,party_type:'person',party_active:true,party_name:'Hidden',
  version:1,plan_name:'Garden club',grace_days:0,initial_start:today,ends_on:'2028-03-31',cancelled_on:null};
 const state={term,active:true,membershipVersion:2,grants:new Map(),requests:new Map(),receipts:new Map(),audits:[]};
 const one=row=>({rows:row?[row]:[]});
 // Stands in for the status column that MEMBERSHIP_STATUS_SQL selects.
 const statusOf=r=>r.cancelled_on?'cancelled':r.initial_start>today?'scheduled':r.ends_on>=today?'active':'lapsed';
 const db={async query(sql,args=[]){
  if(sql.includes('wimblo_crm_write_gate')||sql.includes('pg_advisory_xact_lock'))return one();
  assert.equal(args[0],tenantId);
  const op=sql.match(/\/\*membership:([a-z-]+)\*\//)?.[1];
  const current=state.grants.get(helper.identityId);
  const pending=state.requests.get([current?.version,state.term.version].join(':'));
  switch(op){
   case 'actor':{
    assert.match(sql,/transaction_timestamp/);
    const role=[owner,admin,staff,helper,second].find(a=>a.identityId===args[1])?.membership.role;
    if(role==='helper')assert.match(sql,/wimblo_crm_event_helper_version/);
    return one({role,membership_version:state.membershipVersion,at:new Date(at)});
   }
   case 'enrollment':case 'list':
    assert.match(sql,/membership_renewal_requests/);
    assert.match(sql,/wimblo_crm_event_helper_version/);
    assert.ok(sql.includes(MEMBERSHIP_STATUS_SQL+' AS status'));
    return one((op==='list'||args[1]===enrollmentId)&&{...state.term,status:statusOf(state.term),renewal_requested:!!current?.assigned&&pending?.requested===true});
   case 'directory':{
    assert.match(sql,/wimblo_crm_event_helper_version/);
    const ids=new Set(args[2]);
    if(args[3])for(const [id,g] of state.grants)if(g.assigned)ids.add(id);
    return {rows:[...ids].filter(id=>[helper.identityId,second.identityId].includes(id)).map(identity_id=>{
     const grant=state.grants.get(identity_id);
     return {identity_id,current_version:state.suspended&&identity_id===helper.identityId?null:state.membershipVersion,
      persisted_version:grant?.assigned&&grant.membership_version===state.membershipVersion?state.membershipVersion:null,...grant};
    })};
   }
   case 'held':
    assert.match(sql,/DISTINCT ON/);assert.match(sql,/party_id/);assert.match(sql,/membership_version/);
    if(state.suspended)assert.match(sql,/wimblo_crm_membership_assigned_version/);
    return one(state.otherPerson||[...state.grants.values()].some(g=>g.assigned&&g.membership_version===state.membershipVersion));
   case 'assign':{
    const [,id,identity_id,version,membership_version,term_version,assigned,,actor_identity_id,request_id]=args;
    assert.equal(id,enrollmentId);state.grants.set(identity_id,{version,membership_version,term_version,assigned,actor_identity_id,request_id});break;
   }
   case 'mine':{
    assert.match(sql,/membership_access_events/);assert.match(sql,/membership_renewal_requests/);
    assert.match(sql,/is_deceased/);assert.match(sql,/term_version/);assert.match(sql,/-t\.ends_on<=plan\.grace_days/);assert.match(sql,/assignment_version/);
    assert.equal(args[1],helper.identityId);
    if(!current?.assigned||current.membership_version!==state.membershipVersion||!state.term.party_active||
       state.term.cancelled_on||(Date.parse(today)-Date.parse(state.term.ends_on))/86400000>state.term.grace_days||state.term.initial_start>today||args[3]&&args[3]!==enrollmentId)return one();
    return one({...state.term,assignment_version:current.version,requested:pending?.requested??false,
     request_version:pending?.version??0,renewable:state.active});
   }
   case 'petition':{
    const [,id,actor,assignment,term,version,requested]=args;
    assert.deepEqual([id,actor],[enrollmentId,helper.identityId]);
    state.requests.set([assignment,term].join(':'),{version,requested});break;
   }
   case 'request':return one(state.receipts.get(args[1]));
   case 'remember':{
    const [,key,actor_identity_id,request_sha256,json]=args;
    state.receipts.set(key,{actor_identity_id,request_sha256,result:JSON.parse(json)});break;
   }
   default:assert.fail(sql);
  }
  return {rowCount:1};
 }};
 const options={tenantPool:{async withTransaction(id,fn){assert.equal(id,tenantId);const before=structuredClone(state);
   try{return await fn(db);}catch(error){Object.assign(state,before);throw error;}
  }},
  moduleService:{async authorize({code,action},tx){assert.equal(tx,db);return {allowed:state.disabled!==code&&!(state.paused===code&&action==='write')};}},
  controlRepository:{async listAssignmentMembers(id){assert.equal(id,tenantId);if(state.suspended)return [];return [
   {identityId:helper.identityId,displayName:'Helper',role:'helper'},{identityId:staff.identityId,displayName:'Private staff',role:'staff'}];}},
  auditService:{async assertActor(tx,id,actor,auth){assert.equal(tx,db);assert.equal(actor,auth.identityId);},
   async recordInTransaction(tx,entry){assert.equal(tx,db);if(state.fail)throw new Error('Audit failed');state.audits.push(entry);}}
 };
 return {state,ordinary:createMembershipService(options),...createMemberSelfService(options)};
}

test('only a current individual can receive explicit access; revoke remains possible after cancellation or inactivation',async()=>{
 const {state,helpers,assign}=setup();
 const blank={identityId:helper.identityId,displayName:'Helper',version:0,assigned:false};
 assert.deepEqual(await helpers(manage),{helpers:[blank],canAssign:true});
 for(const patch of [{party_type:'organization'},{party_active:false},{initial_start:'2028-03-02'},{ends_on:'2028-02-29'},{cancelled_on:today}]){
  const original=structuredClone(state.term);Object.assign(state.term,patch);
  assert.equal((await helpers(manage)).canAssign,false);await assert.rejects(assign(grant()),{status:409});state.term=original;
 }
 state.otherPerson=true;await assert.rejects(assign(grant()),{status:409});state.otherPerson=false;
 state.active=false;const input=grant(),result=await assign(input);
 assert.deepEqual(result,{requestId:input.body.requestId,enrollmentId,identityId:helper.identityId,assigned:true,version:1,replayed:false});
 assert.deepEqual(await assign(input),{...result,replayed:true});
 await assert.rejects(assign(grant(true,0,1,second)),{status:409});
 state.term.cancelled_on=today;state.term.party_active=false;state.term.version=2;
 await assert.rejects(assign(input),{status:409});
 await assign(grant(false,1,2));
 assert.deepEqual(state.audits.map(e=>e.action),['membership.access_granted','membership.access_revoked']);
 assert.doesNotMatch(JSON.stringify(state.audits),/Private confirmation|Hidden/);
});

test('private request toggles without changing term or access; request evidence is visible to staff without identity',async()=>{
 const {state,assign,list,request,pending,ordinary}=setup();
 assert.deepEqual(await list(member),{asOf:today,enrollments:[]});
 await assign(grant());
 const expected={enrollmentId,version:1,assignmentVersion:1,planName:'Garden club',startsOn:today,endsOn:'2028-03-31',graceDays:0,
  renewable:true,requested:false,requestVersion:0};
 assert.deepEqual(await list(member),{asOf:today,enrollments:[expected]});
 const input=ask(),result=await request(input);
 assert.deepEqual(result,{requestId:input.body.requestId,enrollmentId,requested:true,requestVersion:1,replayed:false});
 assert.deepEqual(await request(input),{...result,replayed:true});
 await assert.rejects(request(ask()),{status:409});await assert.rejects(request(ask(true,1)),{status:409});
 assert.deepEqual(await pending({auth:staff,enrollmentId}),{requested:true,version:1});
 assert.equal((await ordinary.list({auth:staff})).enrollments[0].renewalRequested,true);
 state.active=false;
 assert.deepEqual(await list(member),{asOf:today,enrollments:[{...expected,requested:true,requestVersion:1,renewable:false}]});
 await assert.rejects(request(input),{status:409});await request(ask(false,1));
 state.active=true;await assert.rejects(request(input),{status:409});
 assert.equal((await pending(manage)).requested,false);
 assert.deepEqual(state.audits.slice(1).map(a=>a.action),['membership.renewal_requested','membership.renewal_withdrawn']);
 assert.equal(state.term.version,1);
});

test('staff renewal preserves grant but supersedes requests; regrant never transfers earlier requests or retries',async()=>{
 const {state,assign,request,list,pending}=setup();await assign(grant());
 const old=ask();await request(old);state.term.version=2;state.term.ends_on='2028-04-30';
 await assert.rejects(request(old),{status:409});assert.deepEqual(await pending(manage),{version:2,requested:false});
 const row=(await list(member)).enrollments[0];
 assert.equal(row.assignmentVersion,1);assert.equal(row.requestVersion,0);
 const fresh=ask(true,0,2);await request(fresh);
 await assign(grant(false,1,2));await assert.rejects(request(fresh),{status:404});
 await assign(grant(true,2,2));await assert.rejects(request(fresh),{status:409});
 assert.equal((await list(member)).enrollments[0].requestVersion,0);assert.equal((await pending(manage)).requested,false);
});

test('membership changes, expiry and deactivation immediately revoke reads and recovery of previously saved receipts',async()=>{
 const {state,assign,request,list,helpers}=setup();await assign(grant());
 const input=ask();await request(input);
 state.term.party_active=false;await assert.rejects(request(input),{status:404});state.term.party_active=true;
 state.term.ends_on='2028-02-29';await assert.rejects(request(input),{status:404});state.term.ends_on=today;
 state.membershipVersion=3;await assert.rejects(request(input),{status:403});
 const fresh={...helper,membership:{...helper.membership,version:3}};
 assert.deepEqual(await list({auth:fresh}),{asOf:today,enrollments:[]});
 assert.equal((await helpers(manage)).helpers[0].assigned,false);
 await assign(grant(true,1));await assert.rejects(request({...input,auth:fresh}),{status:409});
});

test('globally unavailable assigned helper reserves the seat until revoked, and only the original revoke can replay',async()=>{
 const {state,assign,helpers}=setup();
 const first=grant();await assign(first);state.suspended=true;
 assert.deepEqual((await helpers(manage)).helpers,[{
  identityId:helper.identityId,displayName:'Unavailable helper',assigned:true,version:1
 }]);
 await assert.rejects(assign(first),{status:409});
 await assert.rejects(assign(grant(true,0,1,second)),{status:409});
 const revoke=grant(false,1),result=await assign(revoke);
 assert.deepEqual((await helpers(manage)).helpers,[]);
 assert.deepEqual(await assign(revoke),{...result,replayed:true});
 await assert.rejects(assign({...revoke,body:{...revoke.body,reason:'Changed reason'}}),{status:409});
 await assert.rejects(assign({...revoke,auth:admin}),{status:404});
 await assert.rejects(assign(grant(true,2)),{status:404});
 await assign(grant(true,0,1,second));
 state.term.version=2;
 await assert.rejects(assign(revoke),{status:409});
 assert.equal(state.audits.length,3);
});

test('wrong roles, scope and modules cannot recover old receipts, failed audit cannot create requests',async()=>{
 const {state,assign,request,list,pending}=setup();
 await assert.rejects(assign({...grant(),auth:staff}),{status:403});
 await assert.rejects(pending({...manage,auth:helper}),{status:403});
 await assert.rejects(list({auth:owner}),{status:403});
 await assert.rejects(assign(grant(true,0,1,staff)),{status:404});
 await assign(grant());
 const input=ask();state.fail=true;await assert.rejects(request(input),/Audit failed/);state.fail=false;
 assert.equal(state.requests.size,0);assert.equal(state.receipts.size,1);
 await request(input);
 for(const code of ['membership','core']){
  state.disabled=code;await assert.rejects(request(input),{status:403});await assert.rejects(list(member),{status:403});
 }
});

test('a member keeps access and can ask to renew during the grace period, then loses it',async()=>{
 const {state,assign,request,list}=setup();await assign(grant());
 Object.assign(state.term,{grace_days:3,ends_on:'2028-02-27'});
 const [row]=(await list(member)).enrollments;
 assert.equal(row.graceDays,3);assert.equal(row.endsOn,'2028-02-27');
 assert.equal((await request(ask())).requested,true);
 state.term.ends_on='2028-02-26';
 assert.deepEqual((await list(member)).enrollments,[]);
});
