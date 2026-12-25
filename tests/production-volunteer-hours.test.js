import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createVolunteerHoursService} from '../server/production/volunteerHours.js';

const tenantId=randomUUID(),opportunityId=randomUUID(),shiftId=randomUUID(),signupId=randomUUID();
const session=role=>({identityId:randomUUID(),tenantId,membership:{status:'active',role},tenant:{status:'active'}});
const staff=session('staff'),admin=session('admin'),owner=session('owner');
const startsAt='2026-11-29T11:30:00.000Z',endsAt='2026-11-29T13:02:00.000Z',now='2026-11-29T13:15:30.000Z';
const submit=(expectedVersion=0,auth=staff)=>({auth,action:'submit',opportunityId,signupId,
 body:{requestId:randomUUID(),shiftId,signupVersion:2,expectedVersion,startsAt,endsAt}});
const review=(action,expectedVersion,auth=owner)=>({auth,action,opportunityId,signupId,
 body:{requestId:randomUUID(),shiftId,signupVersion:2,expectedVersion,...(action==='approve'?{}:{reason:'Private record correction'})}});

const records=page=>page.items.map(item=>item.record).filter(Boolean);
function setup(){
 const state={entry:{version:2,status:'confirmed',eligible:true,starts_at:'2026-11-29T11:00:00.000Z',ends_at:'2026-11-29T14:00:00.000Z'},
  events:[],receipts:new Map(),audits:[],roles:new Map([staff,admin,owner].map(a=>[a.identityId,a.membership.role]))};
 const one=row=>({rows:row?[row]:[]});
 const db={async query(sql,args=[]){
  if(sql.includes('wimblo_crm_write_gate')||sql.includes('pg_advisory_xact_lock'))return one();
  assert.equal(args[0],tenantId);
  switch(sql.match(/\/\*volunteer-hours:([a-z-]+)\*\//)?.[1]){
   case 'actor':
    assert.match(sql,/state='enabled'/);
    assert.match(sql,/wimblo_crm_customization_role/);
    return one({role:state.roles.get(args[1])});
   case 'opportunity':
    assert.match(sql,/FOR (UPDATE|SHARE)/);
    return one(args[1]===opportunityId?{status:'closed'}:null);
   case 'signup':
    assert.match(sql,/FOR UPDATE OF v/);
    assert.match(sql,/import_retired_at IS NULL/);
    assert.match(sql,/is_deceased/);
    return one(args[1]===opportunityId&&args[2]===shiftId&&args[3]===signupId?state.entry:null);
   case 'latest':{
    assert.deepEqual(args,[tenantId,opportunityId,shiftId,signupId]);
    assert.match(sql,/ORDER BY .*version DESC/);
    const submitted=state.events.findLast(r=>r.action==='submitted');
    return one(submitted&&{...state.events.at(-1),submitted_by:submitted.actor_identity_id});
   }
   case 'list':{
    assert.deepEqual(args.slice(1,3),[opportunityId,null]);
    assert.match(sql,/ORDER BY v\.shift_id,v\.queue_number LIMIT/);
    const ids=[...new Set([signupId,...state.events.map(e=>e.signup_id)])];
    return {rows:ids.filter(id=>state.entry.status==='confirmed'||state.events.some(e=>e.signup_id===id)).map((id,index)=>({
     shift_id:shiftId,signup_id:id,party_id:randomUUID(),status:state.entry.status,version:state.entry.version,
     queue_number:String(index+1),display_name:'Local member',shift_name:'Morning',starts_at:state.entry.starts_at,
     ends_at:state.entry.ends_at,eligible:state.entry.eligible}))};
   }
   case 'events':
    assert.match(sql,/ORDER BY .*version/);
    return {rows:state.events.filter(e=>args[3].includes(e.signup_id))};
   case 'totals':{
    assert.match(sql,/DISTINCT ON \(shift_id,signup_id\)/);assert.match(sql,/version DESC/);
    const latest=[...new Map(state.events.map(e=>[e.signup_id,e])).values()];
    const sum=action=>String(latest.reduce((total,e)=>total+(e.action===action?e.minutes:0),0));
    return one({approved:sum('approved'),pending:sum('submitted')});
   }
   case 'request':return one(state.receipts.get(args[1]));
   case 'record':{
    const [,op,shift_id,signup_id,version,action,starts_at,ends_at,minutes,actor_identity_id,reason,request_id,at]=args;
    assert.deepEqual([op,shift_id,signup_id],[opportunityId,shiftId,signupId]);
    state.events.push({shift_id,signup_id,version,action,starts_at,ends_at,minutes,actor_identity_id,reason,request_id,at});break;
   }
   case 'remember':{
    const [,id,actor_identity_id,request_sha256,json]=args,result=JSON.parse(json);
    assert.equal(result.opportunityId,opportunityId);
    state.receipts.set(id,{actor_identity_id,request_sha256,result});break;
   }
   default:assert.fail(sql);
  }
  return {rowCount:1};
 }};
 const service=createVolunteerHoursService({
  clock:()=>new Date(now),tenantPool:{async withTransaction(id,fn){
   assert.equal(id,tenantId);const before=structuredClone(state);
   try{return await fn(db);}catch(error){Object.assign(state,before);throw error;}
  }},
  moduleService:{async authorize({tenantId:id,code,action},tx){
   assert.equal(tx,db);assert.equal(id,tenantId);assert.equal(action,'write');
   return {allowed:code!==state.disabled};
  }},
  auditService:{async assertActor(tx,id,actor,auth){
   assert.equal(tx,db);assert.equal(id,tenantId);assert.equal(actor,auth.identityId);
  },async recordInTransaction(tx,entry){
   assert.equal(tx,db);if(state.failAudit)throw new Error('Audit failed');
   state.audits.push(entry);
  }}
 });
 return {state,...service};
}

test('closed shift records exact elapsed minutes, decisions preserve them and a single receipt survives later changes',async()=>{
 const {state,list,mutate}=setup(),input=submit(),approval=review('approve',1);
 const created=await mutate(input);
 assert.deepEqual(created,{requestId:input.body.requestId,signupId,status:'pending',version:1,replayed:false});
 assert.deepEqual(records(await list({auth:staff,opportunityId}))[0],{
  shiftId,signupId,version:1,status:'pending',startsAt,endsAt,minutes:92,submittedByIdentityId:staff.identityId,
  history:[{version:1,action:'submitted',startsAt,endsAt,minutes:92,actorIdentityId:staff.identityId,reason:null,at:now}]
 });
 state.entry.eligible=false;
 const decision=await mutate(approval);
 assert.deepEqual(decision,{requestId:approval.body.requestId,signupId,status:'approved',version:2,replayed:false});
 assert.deepEqual(await mutate(input),{...created,replayed:true});
 assert.deepEqual(await mutate(approval),{...decision,replayed:true});
 assert.equal(state.events.length,2);assert.equal(state.receipts.size,2);
 assert.deepEqual(state.audits.map(a=>a.action),['volunteer.hours_submitted','volunteer.hours_approved']);
 assert.equal(state.audits[0].targetType,'volunteer_signup');assert.equal(state.audits[0].targetId,signupId);
 assert.deepEqual(state.audits[0].details,{opportunityId,shiftId,version:1,minutes:92});
 assert.equal(state.audits[0].transactionKey,input.body.requestId);
 for(const changed of [{...input,auth:owner},{...input,signupId:randomUUID()},{...input,body:{...input.body,startsAt:now}}]){
  await assert.rejects(mutate(changed),{status:409});
 }
});

test('current totals count the latest revision once and preserve decisions and correction reasons after cancellation',async()=>{
 const {state,list,mutate}=setup();
 const totals=async(a,p)=>{const result=await list({auth:owner,opportunityId});
  assert.deepEqual([result.approvedMinutes,result.pendingMinutes],[a,p]);return records(result);};
 assert.deepEqual(await totals(0,0),[]);
 await mutate(submit());await totals(0,92);
 await mutate(review('reject',1));await totals(0,0);
 const corrected=submit(2,admin);corrected.body.startsAt='2026-11-29T12:02:00.000Z';
 await mutate(corrected);await totals(0,60);
 await mutate(review('approve',3));await totals(60,0);
 await mutate(review('reverse',4));state.entry.status='cancelled';
 const [row]=await totals(0,0);
 assert.equal(row.status,'reversed');assert.equal(row.submittedByIdentityId,admin.identityId);
 assert.deepEqual(row.history.map(e=>e.action),['submitted','rejected','submitted','approved','reversed']);
 assert.equal(row.history[1].reason,'Private record correction');
 assert.equal(JSON.stringify(state.audits).includes('Private record correction'),false);
 await assert.rejects(mutate(submit(5)),{status:409});
 state.entry.status='confirmed';
 await mutate(submit(5));
 const copy={...state.events[0],signup_id:randomUUID()};
 state.events.push(copy,{...copy,version:2,action:'approved',actor_identity_id:owner.identityId});
 assert.equal((await totals(92,92)).length,2);
});

test('ownership cannot override dual control on approval, rejection or reversal',async()=>{
 const {mutate}=setup();
 await mutate(submit(0,owner));
 for(const action of ['approve','reject'])await assert.rejects(mutate(review(action,1)),{status:403});
 await assert.rejects(mutate(review('approve',1,staff)),{status:403});
 await mutate(review('approve',1,admin));
 await assert.rejects(mutate(review('reverse',2)),{status:403});
 await mutate(review('reverse',2,admin));
 await mutate(submit(3,admin));
 await assert.rejects(mutate(review('approve',4,admin)),{status:403});
 await mutate(review('approve',4));
});

test('scope, signup state, person eligibility and completed service window are mandatory',async()=>{
 const {mutate,state,list}=setup();
 await assert.rejects(list({auth:owner,opportunityId:randomUUID()}),{status:404});
 await assert.rejects(mutate({...submit(),signupId:randomUUID()}),{status:404});
 for(const override of [{signupVersion:1},{expectedVersion:1},{startsAt:'2026-11-29T10:59:00.000Z'},
  {startsAt:endsAt},{endsAt:'2026-11-29T13:16:00.000Z'},{endsAt:'2026-11-29T13:09:30.000Z'}]){
  const input=submit();Object.assign(input.body,override);
  await assert.rejects(mutate(input),{status:409});
 }
 state.entry.ends_at='2026-11-29T13:01:59.000Z';
 await assert.rejects(mutate(submit()),{status:409});
 state.entry.ends_at=endsAt;
 for(const status of ['waitlisted','cancelled']){
  state.entry.status=status;await assert.rejects(mutate(submit()),{status:409});
 }
 state.entry.status='confirmed';state.entry.eligible=false;
 await assert.rejects(mutate(submit()),{status:409});
 assert.equal(state.events.length,0);
});

test('forbids duplicate submissions, stale decisions and invalid transitions; failed audit rolls back',async()=>{
 const {mutate,state}=setup();
 state.failAudit=true;
 await assert.rejects(mutate(submit()),/Audit failed/);
 assert.equal(state.events.length+state.receipts.size,0);state.failAudit=false;
 await mutate(submit());
 for(const input of [submit(),submit(1),review('approve',2),review('reverse',1)])await assert.rejects(mutate(input),{status:409});
 await mutate(review('approve',1));
 for(const input of [submit(2),review('approve',2),review('reject',2)])await assert.rejects(mutate(input),{status:409});
 assert.equal(state.events.length,2);
});

test('restricts reads and writes to current staff with both modules enabled',async()=>{
 const {state,list,mutate}=setup();
 for(const auth of [session('viewer'),session('helper'),{...owner,tenant:{status:'suspended'}}]){
  await assert.rejects(list({auth,opportunityId}),{status:403});
  await assert.rejects(mutate(submit(0,auth)),{status:403});
 }
 for(const code of ['core','volunteer']){
  state.disabled=code;
  await assert.rejects(list({auth:staff,opportunityId}),{status:403});
  await assert.rejects(mutate(submit()),{status:403});
 }
 state.disabled=null;state.roles.set(staff.identityId,'viewer');
 await assert.rejects(mutate(submit()),{status:403});
});
