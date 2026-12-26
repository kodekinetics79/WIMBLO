import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createVolunteerSelfService} from '../server/production/volunteerSelf.js';

const tenantId=randomUUID(),opportunityId=randomUUID(),partyId=randomUUID(),shiftId=randomUUID(),signupId=randomUUID();
const now='2026-12-20T12:00:00.000Z',start='2027-01-01T01:00:00.000Z',end='2027-01-01T02:00:00.000Z';
const session=role=>({identityId:randomUUID(),tenantId,membership:{status:'active',role,version:2},tenant:{status:'active'}});
const admin=session('admin'),helper=session('helper'),other=session('helper'),staff=session('staff');
const assign=(assigned=true,expectedVersion=0)=>({auth:admin,opportunityId,body:{requestId:randomUUID(),identityId:helper.identityId,
 expectedVersion,assigned,partyId,reason:'Identity confirmed by supervisor'}});
const view={auth:helper,opportunityId,assignmentVersion:1};
const signup=()=>({auth:helper,opportunityId,shiftId,action:'signup',body:{requestId:randomUUID(),assignmentVersion:1}});
const cancel=()=>({auth:helper,opportunityId,shiftId,signupId,action:'cancel',body:{requestId:randomUUID(),assignmentVersion:1,
 expectedVersion:1,reason:'My availability changed'}});

function setup(){
 const opportunity={opportunity_id:opportunityId,name:'Garden',location:'North',description:'Hidden',status:'open'};
 const shift={shift_id:shiftId,name:'Morning',starts_at:start,ends_at:end,capacity:2,available:1,status:'confirmed',signup_id:signupId,version:1};
 const state={opportunity,shift,party:{eligible:true},membershipVersion:2,owned:true,blocked:false,
  records:new Map(),grants:new Map(),audits:[],activities:[],waiting:[],taken:1};
 const one=row=>({rows:row?[row]:[]});
 const db={async query(sql,args=[]){
  if(sql.includes('wimblo_crm_write_gate')||sql.includes('pg_advisory_xact_lock'))return one();
  if(sql.includes('set_config')){
   assert.match(sql,/wimblo.volunteer_assignment_version/);assert.match(sql,/wimblo.volunteer_request_id/);
   state.setting=args;return one();
  }
  assert.equal(args[0],tenantId);
  if(sql.includes('/*party:unmerged*/'))return {rows:[]};
  const op=sql.match(/\/\*volunteer(?:-self)?:([a-z-]+)\*\//)?.[1];
  const grant=state.grants.get(helper.identityId);
  switch(op){
   case 'actor':{
    assert.match(sql,/module_key='volunteer' AND state='enabled'/);
    const role=args[1]===admin.identityId?'admin':'helper';
    assert.match(sql,/module_key='core'/);
    return one({role,verified_role:role,membership_version:state.membershipVersion,display_timezone:state.zone});
   }
   case 'opportunity':
    assert.match(sql,/FOR (UPDATE|SHARE)/);
    return one(args[1]===opportunityId?opportunity:null);
   case 'directory':
    assert.match(sql,/wimblo_crm_event_helper_version/);
    return {rows:args[2].filter(id=>[helper.identityId,other.identityId].includes(id)).map(identity_id=>({
     identity_id,current_version:state.membershipVersion,...state.grants.get(identity_id),party_name:'Private person'
    }))};
   case 'party':return one(args[1]===partyId?state.party:null);
   case 'occupied':
    assert.match(sql,/wimblo_crm_event_helper_version/);
    assert.match(sql,/DISTINCT ON/);
    return one(state.blocked?{assigned:true}:null);
   case 'assign':{
    const [,opId,identity_id,party_id,version,membership_version,assigned]=args;
    assert.equal(opId,opportunityId);
    state.grants.set(identity_id,{identity_id,party_id,version,membership_version,assigned});
    break;
   }
   case 'grant':
    assert.match(sql,/is_deceased/);assert.match(sql,/import_retired_at IS NULL/);
    assert.equal(args[2],helper.identityId);
    return one(grant&&{...grant,eligible:state.party.eligible});
   case 'list':
    assert.match(sql,/DISTINCT ON/);assert.match(sql,/membership_version/);assert.match(sql,/is_deceased/);
    assert.match(sql,/import_retired_at IS NULL/);
    return one(grant?.assigned?{...opportunity,assignment_version:grant.version,party_id:partyId}:null);
   case 'preference':return one();
   case 'shifts':
    assert.match(sql,/starts_at\s*>/);assert.match(sql,/m\.party_id=ANY\(\(SELECT public\.wimblo_crm_party_group\(\$3::uuid\)\)::uuid\[\]\)/);
    assert.deepEqual(args.slice(0,3),[tenantId,opportunityId,partyId]);
    return one({...shift,party_id:partyId,private_count:4});
   case 'slot':
    return one(args[2]===shiftId?shift:null);
   case 'own':
    assert.match(sql,/FOR UPDATE/);
    assert.deepEqual(args,[tenantId,opportunityId,shiftId,signupId,partyId]);
    return one(state.owned?shift:null);
   case 'request':return one(state.records.get(args[1]));
   case 'remember':{
    const [,key,actor_identity_id,request_sha256,result]=args;
    state.records.set(key,{actor_identity_id,request_sha256,result:JSON.parse(result)});break;
   }
   case 'person':
    assert.equal(args[1],partyId);
    return one({eligible:true,overlap:state.overlap});
   case 'taken':return one({taken:state.taken});
   case 'waiting':return {rows:state.waiting.slice(0,args[3])};
   case 'signup':assert.equal(args[4],partyId);break;
   case 'entry':assert.equal(args[4],partyId);return one(shift);
   case 'promote':case 'cancel':break;
   case 'activity':state.activities.push(args[6]);break;
   default:assert.fail(sql);
  }
  return {rowCount:1};
 }};
 const service=createVolunteerSelfService({tenantPool:{async withTransaction(id,fn){assert.equal(id,tenantId);return fn(db);}},
  clock:()=>new Date(now),moduleService:{async authorize({code,action},tx){
   assert.equal(tx,db);assert.equal(action,'write');return {allowed:code!==state.disabled};
  }},
  controlRepository:{async listAssignmentMembers(id){assert.equal(id,tenantId);return [
   {role:'helper',identityId:helper.identityId,displayName:'Helper'}, {role:'staff',identityId:staff.identityId,displayName:'Hidden'}];}},
  auditService:{async assertActor(tx,id,actor,auth){assert.equal(tx,db);assert.equal(actor,auth.identityId);},
   async recordInTransaction(tx,entry){assert.equal(tx,db);state.audits.push(entry);}}
 });
 return {state,...service};
}

test('admin directory, grant, exact receipt, duplicate prevention, revocation even after closure and inactivation',async()=>{
 const {state,helpers,assign:save}=setup(),context={auth:admin,opportunityId},input=assign();
 const blank={identityId:helper.identityId,displayName:'Helper',version:0,assigned:false,partyId:null,partyName:null};
 assert.deepEqual(await helpers(context),{helpers:[blank]});
 const result=await save(input);
 assert.deepEqual(result,{requestId:input.body.requestId,opportunityId,identityId:helper.identityId,assigned:true,version:1,replayed:false});
 assert.deepEqual(await save(input),{...result,replayed:true});
 await assert.rejects(save(assign(true,1)),{status:409});
 const release=assign(false,1);
 await assert.rejects(save({...release,body:{...release.body,partyId:randomUUID()}}),{status:409});
 state.party.eligible=false;state.opportunity.status='closed';
 assert.deepEqual(await helpers(context),{helpers:[{...blank,version:1,assigned:true,partyId,partyName:'Private person'}]});
 await save(release);
 assert.deepEqual(await helpers(context),{helpers:[{...blank,version:2}]});
 assert.deepEqual(state.audits.map(a=>a.action),['volunteer.self_assigned','volunteer.self_revoked']);
 assert.ok(!JSON.stringify(state.audits).includes(input.body.reason));
});

test('refuses inactive, foreign or claimed people and non-helper targets, and never grants on a closed opportunity',async()=>{
 const {state,assign:save}=setup();
 for(const fields of [{partyId:randomUUID()},{identityId:staff.identityId}]){
  const input=assign();Object.assign(input.body,fields);await assert.rejects(save(input),{status:404});
 }
 state.party.eligible=false;await assert.rejects(save(assign()),{status:409});
 state.party.eligible=true;state.blocked=true;await assert.rejects(save(assign()),{status:409});
 state.blocked=false;state.opportunity.status='closed';await assert.rejects(save(assign()),{status:409});
 assert.equal(state.grants.size,0);
});

test('limited portal only returns authorized opportunity, future shift and own active signup',async()=>{
 const {state,assign:save,list,get}=setup();
 assert.deepEqual(await list({auth:helper}),{opportunities:[]});
 await assert.rejects(get(view),{status:404});
 await save(assign());
 const opportunity={opportunityId,name:'Garden',location:'North',assignmentVersion:1};
 assert.deepEqual(await list({auth:helper}),{opportunities:[{...opportunity,reminderCount:0,nextReminderAt:null}]});
 assert.deepEqual(await get(view),{opportunity,preference:{enabled:false,version:0},shifts:[{shiftId,name:'Morning',startsAt:start,endsAt:end,
  capacity:2,available:1,reminderDue:false,leadMinutes:null,signup:{signupId,status:'confirmed',version:1}}]});
 state.shift.signup_id=null;
 assert.equal((await get(view)).shifts[0].signup,null);
 state.party.eligible=false;await assert.rejects(get(view),{status:404});
});

test('helpers get the workspace time zone with their own opportunities only',async()=>{
 const {state,assign:save,list,get}=setup();await save(assign());
 assert.equal('timeZone' in (await list({auth:helper})).opportunities[0],false);
 state.zone='Asia/Riyadh';
 assert.equal((await list({auth:helper})).opportunities[0].timeZone,'Asia/Riyadh');
 assert.equal((await get(view)).opportunity.timeZone,'Asia/Riyadh');
});

test('same scheduling queue promotes eligible people before signup and never leaks their details even on replay',async()=>{
 const {state,assign:save,mutate}=setup();
 await save(assign());
 const input=signup();state.waiting=[{signup_id:randomUUID(),version:1}];
 const result=await mutate(input);
 assert.deepEqual(result,{requestId:input.body.requestId,opportunityId,shiftId,signupId:result.signupId,status:'waitlisted',replayed:false});
 assert.deepEqual(await mutate(input),{...result,replayed:true});
 assert.deepEqual(state.setting,['1',input.body.requestId]);
 assert.deepEqual(state.activities,['promoted','waitlisted']);
 assert.equal(state.audits[1].action,'volunteer.self_signed_up');
 assert.equal(state.audits[1].details.promotedSignupId,state.waiting[0].signup_id);
 state.overlap=true;await assert.rejects(mutate(signup()),{status:409});
 await assert.rejects(mutate({...input,shiftId:randomUUID()}),{status:404});
});

test('cancellation checks ownership even on replay and only returns own cancelled result',async()=>{
 const {state,assign:save,mutate}=setup();await save(assign());const input=cancel();
 state.owned=false;await assert.rejects(mutate(input),{status:404});
 state.owned=true;state.waiting=[{signup_id:randomUUID(),version:1}];
 const result=await mutate(input);
 assert.deepEqual(result,{requestId:input.body.requestId,opportunityId,shiftId,signupId,status:'cancelled',replayed:false});
 assert.deepEqual(state.activities,['cancelled','promoted']);
 assert.equal(state.audits[1].action,'volunteer.self_cancelled');
 assert.deepEqual(await mutate(input),{...result,replayed:true});
 state.owned=false;await assert.rejects(mutate(input),{status:404});
 state.owned=true;state.shift.starts_at=now;await assert.rejects(mutate(input),{status:409});
 state.shift.starts_at=start;state.party.eligible=false;await assert.rejects(mutate(input),{status:404});
 state.party.eligible=true;await save(assign(false,1));await assert.rejects(mutate(input),{status:404});
});

test('an old session or access version cannot survive membership churn, closure or a regrant',async()=>{
 const {state,assign:save,get,mutate,helpers}=setup();
 const input=signup();await save(assign());await mutate(input);
 state.membershipVersion=3;await assert.rejects(get(view),{status:403});
 const fresh={...helper,membership:{...helper.membership,version:3}};
 await assert.rejects(get({...view,auth:fresh}),{status:404});
 const [row]=(await helpers({auth:admin,opportunityId})).helpers;
 assert.equal(row.version,1);assert.equal(row.assigned,false);assert.equal(row.partyId,null);
 await save(assign(true,1));
 await assert.rejects(mutate({...input,auth:fresh}),{status:409});
 state.opportunity.status='closed';await assert.rejects(get({...view,auth:fresh,assignmentVersion:2}),{status:404});
});

test('both packs must be enabled even on reads, staff has no management or self access',async()=>{
 const {state,helpers,list}=setup();
 await assert.rejects(helpers({auth:staff,opportunityId}),{status:403});
 await assert.rejects(list({auth:staff}),{status:403});
 for(const code of ['core','volunteer']){
  state.disabled=code;await assert.rejects(list({auth:helper}),{status:403});
  await assert.rejects(helpers({auth:admin,opportunityId}),{status:403});
 }
});
