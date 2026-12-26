import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createVolunteerReminderService} from '../server/production/volunteerReminders.js';
import {createVolunteerSelfService} from '../server/production/volunteerSelf.js';

const tenantId=randomUUID(),opportunityId=randomUUID(),shiftId=randomUUID(),partyId=randomUUID();
const session=role=>({identityId:randomUUID(),tenantId,membership:{status:'active',role,version:2},tenant:{status:'active'}});
const admin=session('admin'),staff=session('staff'),helper=session('helper');
const rule=(expectedVersion=0,enabled=true,leadMinutes=60)=>({auth:staff,opportunityId,shiftId,
 body:{requestId:randomUUID(),expectedVersion,enabled,leadMinutes}});
const pref=(expectedVersion=0,enabled=true,assignmentVersion=1)=>({auth:helper,opportunityId,
 body:{requestId:randomUUID(),expectedVersion,enabled,assignmentVersion}});
const view={auth:helper,opportunityId,assignmentVersion:1};
const start='2027-01-01T12:00:00.000Z';
function setup(){
 const state={at:'2027-01-01T11:00:00.000Z',opportunity:{opportunity_id:opportunityId,status:'open',name:'Tree day',location:'Park'},
  grant:{version:1,assigned:true,membership_version:2,party_id:partyId,eligible:true},
  shift:{shift_id:shiftId,name:'Plant',starts_at:start,ends_at:'2027-01-01T14:00:00.000Z',capacity:2,available:1,
   signup_id:randomUUID(),version:1,status:'confirmed'},
  rules:[],preferences:new Map(),requests:new Map(),audits:[]};
 const one=row=>({rows:row?[row]:[]});
 const db={async query(sql,args=[]){
  if(sql.includes('wimblo_crm_write_gate')||sql.includes('pg_advisory_xact_lock'))return one();
  if(sql.includes('set_config')){
   assert.match(sql,/wimblo.volunteer_assignment_version/);assert.match(sql,/wimblo.volunteer_request_id/);
   state.setting=args;return one();
  }
  assert.equal(args[0],tenantId);
  const op=sql.match(/\/\*volunteer-(?:reminder|self):([a-z-]+)\*\//)?.[1];
  const current=state.rules.at(-1);
  switch(op){
   case 'actor':{
    assert.match(sql,/state='enabled'/);
    const role=[admin,staff,helper].find(a=>a.identityId===args[1])?.membership.role;
    return one({role,membership_version:2});
   }
   case 'opportunity':
    assert.match(sql,/FOR (UPDATE|SHARE)/);
    return one(args[1]===opportunityId?state.opportunity:null);
   case 'rules':
    assert.match(sql,/ORDER BY .*version DESC/);
    assert.doesNotMatch(sql,/preferences/);
    return one({shift_id:shiftId,name:state.shift.name,starts_at:start,...current});
   case 'rule':
    assert.deepEqual(args.slice(0,2),[tenantId,opportunityId]);
    return one(args[2]===shiftId?{starts_at:start,...current}:null);
   case 'configure':{
    const [,opId,id,version,enabled,lead_minutes]=args;
    assert.deepEqual([opId,id],[opportunityId,shiftId]);
    state.rules.push({version,enabled,lead_minutes});break;
   }
   case 'grant':return one(state.grant);
   case 'preference':
    assert.deepEqual(args.slice(0,3),[tenantId,opportunityId,helper.identityId]);
    assert.match(sql,/assignment_version=\$4/);
    return one(state.preferences.get(args[3]));
   case 'opt':{
    const [,opId,id,assignmentVersion,version,enabled]=args;
    assert.deepEqual([opId,id],[opportunityId,helper.identityId]);
    state.preferences.set(assignmentVersion,{version,enabled});break;
   }
   case 'list':
    assert.match(sql,/volunteer_reminder_preferences/);assert.match(sql,/assignment_version=a.version/);
    assert.match(sql,/status='confirmed'/);assert.match(sql,/lead_minutes/);
    assert.equal(args[3],state.at);
    return one({...state.opportunity,assignment_version:1,reminder_count:'2',next_reminder_at:new Date(start)});
   case 'shifts':
    assert.match(sql,/volunteer_reminder_rules/);
    return one({...state.shift,lead_minutes:current?.enabled?current.lead_minutes:null});
   case 'request':return one(state.requests.get(args[1]));
   case 'remember':{
    const [,id,actor_identity_id,request_sha256,json]=args,result=JSON.parse(json);
    assert.equal(result.opportunityId,opportunityId);
    state.requests.set(id,{actor_identity_id,request_sha256,result});break;
   }
   default:assert.fail(sql);
  }
  return {rowCount:1};
 }};
 const dependencies={tenantPool:{async withTransaction(id,fn){
  assert.equal(id,tenantId);const before=structuredClone(state);
  try{return await fn(db);}catch(error){Object.assign(state,before);throw error;}
 }},clock:()=>new Date(state.at),
 moduleService:{async authorize({code,action},tx){assert.equal(tx,db);assert.equal(action,'write');return {allowed:code!==state.disabled};}},
 auditService:{async assertActor(tx,id,actor,auth){assert.equal(tx,db);assert.equal(actor,auth.identityId);},
  async recordInTransaction(tx,entry){assert.equal(tx,db);if(state.fail)throw new Error('Audit failed');state.audits.push(entry);}}};
 return {state,self:createVolunteerSelfService(dependencies),...createVolunteerReminderService(dependencies)};
}

test('staff sees rules only, can adjust notice or disable, with actor-bound exact retries',async()=>{
 const {state,list,configure}=setup(),input=rule(),context={auth:staff,opportunityId};
 const listed=rule=>({items:[{shiftId,name:'Plant',startsAt:start,...rule}],nextCursor:null});
 assert.deepEqual(await list(context),listed({enabled:false,version:0,leadMinutes:null}));
 await assert.rejects(configure(rule(0,false)),{status:409});
 const result=await configure(input);
 assert.deepEqual(result,{requestId:input.body.requestId,version:1,shiftId,enabled:true,leadMinutes:60,replayed:false});
 await assert.rejects(configure({...input,auth:admin}),{status:409});
 await assert.rejects(configure(rule(1)),{status:409});
 await assert.rejects(configure(rule(0,true,10)),{status:409});
 await configure(rule(1,true,10));await configure(rule(2,false,10));
 assert.deepEqual(await list(context),listed({enabled:false,version:3,leadMinutes:10}));
 await assert.rejects(configure(rule(3,false,20)),{status:409});
 assert.deepEqual(await configure(input),{...result,replayed:true});
 assert.equal(state.audits.length,3);
 assert.equal(state.audits[0].action,'volunteer.reminder_configured');
 assert.equal(state.audits[0].targetId,shiftId);
 assert.equal(state.audits[0].transactionKey,input.body.requestId);
});

test('only future shifts on an open opportunity are editable; closed and started rule history remains readable',async()=>{
 const {state,list,configure}=setup(),input=rule();
 await configure(input);
 await assert.rejects(configure({...rule(),shiftId:randomUUID()}),{status:404});
 state.at=start;await assert.rejects(configure(input),{status:409});
 state.at='2026-12-30T00:00:00.000Z';state.opportunity.status='closed';
 await assert.rejects(configure(rule(1,false)),{status:409});
 assert.equal((await list({auth:admin,opportunityId})).items[0].version,1);
});

test('preference starts off, is scoped to the current grant and cannot transfer after revoke and reassign',async()=>{
 const {state,self}=setup(),input=pref();
 assert.deepEqual((await self.get(view)).preference,{version:0,enabled:false});
 await assert.rejects(self.preference(pref(0,false)),{status:409});
 const receipt=await self.preference(input);
 assert.deepEqual(receipt,{requestId:input.body.requestId,version:1,enabled:true,replayed:false});
 assert.deepEqual(await self.preference(input),{...receipt,replayed:true});
 assert.deepEqual(state.setting,['1',input.body.requestId]);
 await assert.rejects(self.preference(pref(1)),{status:409});
 assert.equal(state.audits[0].action,'volunteer.reminder_preference');
 assert.equal(state.audits[0].targetId,opportunityId);
 state.grant.assigned=false;await assert.rejects(self.preference(input),{status:404});
 state.grant.assigned=true;state.grant.version=3;
 await assert.rejects(self.preference(input),{status:409});
 assert.deepEqual((await self.get({...view,assignmentVersion:3})).preference,{version:0,enabled:false});
 await self.preference(pref(0,true,3));
 assert.equal(state.preferences.size,2);
});

test('private notice is due from the exact advance boundary until the shift starts, only while confirmed and opted in',async()=>{
 const {state,self,configure}=setup();
 const shift=async()=> (await self.get(view)).shifts[0];
 await configure(rule());
 assert.equal((await shift()).reminderDue,false);
 await self.preference(pref());
 assert.equal((await shift()).reminderDue,true);
 const [card]=(await self.list({auth:helper})).opportunities;
 assert.equal(card.reminderCount,2);assert.equal(card.nextReminderAt,start);
 state.at='2027-01-01T10:59:59.999Z';assert.equal((await shift()).reminderDue,false);
 state.at='2027-01-01T11:59:59.999Z';assert.equal((await shift()).reminderDue,true);
 state.shift.status='waitlisted';assert.equal((await shift()).reminderDue,false);
 state.shift.status='confirmed';state.shift.signup_id=null;assert.equal((await shift()).reminderDue,false);
 state.shift.signup_id=randomUUID();
 await self.preference(pref(1,false));assert.equal((await shift()).reminderDue,false);
 await self.preference(pref(2,true));await configure(rule(1,false));
 assert.equal((await shift()).reminderDue,false);assert.equal((await shift()).leadMinutes,null);
});

test('access and module checks precede both edits and replays; failed audit rolls back the rule or preference',async()=>{
 const {state,self,configure,list}=setup();
 for(const auth of [session('viewer'),helper])await assert.rejects(list({auth,opportunityId}),{status:403});
 await assert.rejects(self.preference({...pref(),auth:admin}),{status:403});
 state.fail=true;
 await assert.rejects(configure(rule()),/Audit failed/);
 await assert.rejects(self.preference(pref()),/Audit failed/);
 assert.equal(state.rules.length+state.preferences.size+state.requests.size,0);
 state.fail=false;const input=rule(),opt=pref();await configure(input);await self.preference(opt);
 for(const code of ['core','volunteer']){
  state.disabled=code;
  await assert.rejects(configure(input),{status:403});
  await assert.rejects(self.preference(opt),{status:403});
 }
});
