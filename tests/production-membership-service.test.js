import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createMembershipService} from '../server/production/membershipService.js';
import {MEMBERSHIP_STATUS_SQL} from '../server/production/membershipRepository.js';

const tenantId=randomUUID(),partyId=randomUUID(),at='2028-03-01T00:00:00.000Z',today='2028-03-01';
const session=role=>({tenantId,identityId:randomUUID(),tenant:{status:'active'},membership:{role,status:'active'}});
const owner=session('owner'),admin=session('admin'),staff=session('staff');
const plan=(planId=null,expectedVersion=0,active=true)=>({auth:owner,planId,
 body:{requestId:randomUUID(),expectedVersion,name:'Garden club',description:'Community plan',active,graceDays:0}});
const reason='Private reference';
const enroll=(planId,startsOn=today,endsOn=today)=>({auth:staff,action:'enroll',
 body:{requestId:randomUUID(),planId,planVersion:1,partyId,partyVersion:1,startsOn,endsOn,reason}});
const renew=(enrollmentId,expectedVersion,endsOn,planVersion=1)=>({auth:staff,action:'renew',enrollmentId,
 body:{requestId:randomUUID(),expectedVersion,planVersion,partyVersion:1,endsOn,reason}});
const cancel=(enrollmentId,expectedVersion)=>({auth:staff,action:'cancel',enrollmentId,body:{requestId:randomUUID(),expectedVersion,reason}});
function setup(){
 const state={plans:[],terms:[],receipts:new Map(),audits:[],party:{party_id:partyId,display_name:'Ada Local',version:1,active:true}};
 const one=row=>({rows:row?[row]:[]});
 // Stands in for the status column that MEMBERSHIP_STATUS_SQL selects.
 const withStatus=r=>({...r,status:r.cancelled_on?'cancelled':r.initial_start>today?'scheduled':r.ends_on>=today?'active':
  (Date.parse(today)-Date.parse(r.ends_on))/86400000<=r.grace_days?'grace':'lapsed'});
 const latestPlans=()=>Array.from(new Map(state.plans.map(p=>[p.plan_id,p])).values());
 const planOf=t=>state.plans.find(p=>p.plan_id===t.plan_id&&p.version===t.plan_version);
 const map=t=>withStatus({...t,plan_name:planOf(t).name,grace_days:planOf(t).grace_days,
  party_name:state.party.display_name,current_party_version:state.party.version,party_active:state.party.active,
  initial_start:state.terms.find(item=>item.enrollment_id===t.enrollment_id).starts_on,
  cancelled_on:t.action==='cancel'?today:null});
 const records=()=>Array.from(new Map(state.terms.map(t=>[t.enrollment_id,map(t)])).values());
 const db={async query(sql,args=[]){
  if(sql.includes('/*party:unmerged*/'))return {rows:[],rowCount:0};
  if(sql.includes('wimblo_crm_write_gate')||sql.includes('pg_advisory_xact_lock'))return one();
  assert.equal(args[0],tenantId);
  if(/\/\*membership:(list|enrollment)\*\//.test(sql))assert.ok(sql.includes(MEMBERSHIP_STATUS_SQL+' AS status'));
  const op=sql.match(/\/\*membership:([a-z-]+)\*\//)?.[1];
  switch(op){
   case 'actor':
    assert.match(sql,/transaction_timestamp/);assert.match(sql,/wimblo_crm_customization_role/);
    return one({role:state.role??[owner,admin,staff].find(a=>a.identityId===args[1])?.membership.role,at:new Date(at)});
   case 'plans':return {rows:latestPlans().reverse().slice(args[1],args[1]+26)};
   case 'plan':return one(latestPlans().find(p=>p.plan_id===args[1]));
   case 'name':
    assert.match(sql,/lower\(/);
    return one(latestPlans().find(p=>p.plan_id!==args[1]&&p.active&&p.name.toLowerCase()===args[2].toLowerCase()));
   case 'party':
    assert.match(sql,/is_deceased/);assert.match(sql,/import_retired_at/);assert.match(sql,/FOR SHARE OF p/);
    return one(args[1]===partyId?state.party:null);
   case 'list':
    assert.match(sql,/strpos\(/);assert.match(sql,/LIMIT 26/);assert.match(sql,/ORDER BY .*at DESC/);
    assert.equal(args[1],state.q??'');return {rows:records().reverse().slice(args[2],args[2]+26)};
   case 'enrollment':return one(records().find(t=>t.enrollment_id===args[1]));
   case 'history':
    assert.match(sql,/ORDER BY .*version DESC/);assert.match(sql,/LIMIT 26/);
    return {rows:state.terms.filter(t=>t.enrollment_id===args[1]).reverse().slice(args[2],args[2]+26).map(map)};
   case 'overlap':{
    const [,pid,member,exclude,start,end]=args;
    assert.match(sql,/AT TIME ZONE 'UTC'/);
    return one(records().find(r=>r.plan_id===pid&&r.party_id===member&&r.enrollment_id!==exclude&&
     r.initial_start<=end&&r.ends_on>=start&&(!r.cancelled_on||(r.initial_start<r.cancelled_on&&start<r.cancelled_on))));
   }
   case 'request':return one(state.receipts.get(args[1]));
   case 'remember':{
    const [,id,actor_identity_id,request_sha256,json,stamp]=args;
    assert.equal(stamp,at);state.receipts.set(id,{actor_identity_id,request_sha256,result:JSON.parse(json)});break;
   }
   case 'save-plan':{
    const [,plan_id,version,name,description,active,grace_days,actor_identity_id,request_id,stamp]=args;
    state.plans.push({plan_id,version,name,description,active,grace_days,actor_identity_id,request_id,at:stamp});break;
   }
   case 'record':{
    const [,enrollment_id,version,action,plan_id,plan_version,party_id,party_version,starts_on,ends_on,reason,actor_identity_id,request_id,stamp]=args;
    state.terms.push({enrollment_id,version,action,plan_id,plan_version,party_id,party_version,starts_on,ends_on,
     reason,actor_identity_id,request_id,at:stamp});break;
   }
   default:assert.fail(sql);
  }
  return {rowCount:1};
 }};
 const service=createMembershipService({
  tenantPool:{async withTransaction(id,fn){assert.equal(id,tenantId);const before=structuredClone(state);
   try{return await fn(db);}catch(error){Object.assign(state,before);throw error;}
  }},
  moduleService:{async authorize({code,action},tx){
   assert.equal(tx,db);return {allowed:state.disabled!==code&&!(state.paused===code&&action==='write')};
  }},
  auditService:{async assertActor(tx,id,actor,auth){assert.equal(tx,db);assert.equal(actor,auth.identityId);},
   async recordInTransaction(tx,entry){assert.equal(tx,db);if(state.fail)throw new Error('Audit failed');state.audits.push(entry);}}
 });
 return {state,...service};
}

test('admin plans enforce unique active names, immutable edits, retirement and explicit reopening',async()=>{
 const {state,plans,savePlan}=setup(),input=plan();
 const result=await savePlan(input),{planId}=result;
 assert.deepEqual(result,{requestId:input.body.requestId,planId,version:1,active:true,replayed:false});
 assert.deepEqual(await savePlan(input),{...result,replayed:true});
 const duplicate=plan();duplicate.body.name='GARDEN CLUB';
 await assert.rejects(savePlan(duplicate),{status:409});
 await assert.rejects(savePlan(plan(planId,1)),{status:409});
 await savePlan(plan(planId,1,false));
 const next=await savePlan(duplicate);
 await assert.rejects(savePlan(plan(planId,2)),{status:409});
 await savePlan(plan(next.planId,1,false));
 await savePlan(plan(planId,2));
 const list=await plans({auth:staff});
 assert.equal(list.plans.length,2);assert.equal(list.plans.find(p=>p.planId===planId).version,3);
 assert.equal(state.audits.length,5);assert.equal(state.audits[0].action,'membership.plan_saved');
});

test('terms use the transaction UTC day and inclusive ends, including leap-day renewal and retained plan labels',async()=>{
 const {state,savePlan,mutate,get}=setup(),{planId}=await savePlan(plan());
 const input=enroll(planId,'2028-01-01','2028-02-29'),first=await mutate(input),{enrollmentId}=first;
 assert.deepEqual(first,{requestId:input.body.requestId,enrollmentId,version:1,action:'enroll',replayed:false});
 const read=()=>get({auth:staff,enrollmentId});
 assert.equal((await read()).enrollment.status,'lapsed');
 const rename=plan(planId,1);rename.body.name='New plan';await savePlan(rename);
 await assert.rejects(mutate(renew(enrollmentId,1,today)),{status:409});
 const add=renew(enrollmentId,1,today,2);await mutate(add);
 const detail=await read();
 assert.deepEqual(detail.enrollment,{enrollmentId,planId,planName:'New plan',planVersion:2,partyId,partyName:'Ada Local',
  partyVersion:1,partyActive:true,version:2,startsOn:'2028-01-01',endsOn:today,cancelledOn:null,graceDays:0,dueOn:null,status:'active',access:true,renewalRequested:false});
 assert.equal(detail.asOf,today);
 assert.deepEqual(detail.events[0],{action:'renew',version:2,planVersion:2,planName:'New plan',startsOn:today,
  endsOn:today,reason,actorIdentityId:staff.identityId,at});
 assert.equal(detail.events[1].planName,'Garden club');
 await savePlan(plan(planId,2,false));
 assert.equal((await read()).enrollment.access,true);
 await assert.rejects(mutate(renew(enrollmentId,2,'2028-06-01',3)),{status:409});
 state.party.active=false;state.party.version=2;
 const inactive=(await read()).enrollment;
 assert.equal(inactive.access,false);assert.equal(inactive.status,'active');assert.equal(inactive.partyVersion,2);
 await mutate(cancel(enrollmentId,2));
 const cancelled=await read();
 assert.equal(cancelled.enrollment.status,'cancelled');assert.equal(cancelled.enrollment.cancelledOn,today);
 assert.equal(cancelled.events[0].startsOn,today);assert.equal(cancelled.events[0].planVersion,2);
 assert.equal(state.terms.at(-1).party_version,1);
 assert.deepEqual(await mutate(input),{...first,replayed:true});
 assert.deepEqual(state.audits.filter(a=>a.targetId===enrollmentId).map(a=>a.action),['membership.enrolled','membership.renewed','membership.cancelled']);
 assert.doesNotMatch(JSON.stringify([state.audits,[...state.receipts.values()]]),/Garden club|Private reference|Ada Local/);
});

test('overlap spans the complete term chain and cancellation releases today, never earlier served days',async()=>{
 const {savePlan,mutate}=setup(),{planId}=await savePlan(plan());
 const {enrollmentId}=await mutate(enroll(planId,'2028-01-01','2028-02-29'));
 await mutate(renew(enrollmentId,1,'2028-06-01'));
 await assert.rejects(mutate(enroll(planId,'2028-02-01','2028-02-02')),{status:409});
 await assert.rejects(mutate(enroll(planId,'2028-06-01','2028-06-03')),{status:409});
 await mutate(enroll(planId,'2028-06-02','2028-06-06'));
 await assert.rejects(mutate(renew(enrollmentId,2,'2028-06-02')),{status:409});
 await mutate(cancel(enrollmentId,2));
 await assert.rejects(mutate(enroll(planId,'2028-02-29',today)),{status:409});
 await assert.rejects(mutate(cancel(enrollmentId,3)),{status:409});
 await assert.rejects(mutate(renew(enrollmentId,3,'2028-07-01')),{status:409});
 await mutate(enroll(planId));
});

test('no artificial backfill, scheduled access, implicit renewals, nonextension or invalid year rollover',async()=>{
 const {savePlan,mutate,get}=setup(),{planId}=await savePlan(plan());
 const old=await mutate(enroll(planId,'0001-01-01','2028-02-28'));
 await assert.rejects(mutate(cancel(old.enrollmentId,1)),{status:409});
 await assert.rejects(mutate(renew(old.enrollmentId,1,today)),{status:409});
 const future=await mutate(enroll(planId,'2028-04-01','2028-04-30'));
 const detail=await get({auth:staff,enrollmentId:future.enrollmentId});
 assert.equal(detail.enrollment.status,'scheduled');assert.equal(detail.enrollment.access,false);
 await assert.rejects(mutate(renew(future.enrollmentId,1,'2028-04-30')),{status:409});
 await mutate(renew(future.enrollmentId,1,'9999-12-31'));
 await assert.rejects(mutate(renew(future.enrollmentId,2,'9999-12-31')),{status:409});
 await mutate(cancel(future.enrollmentId,2));
 await mutate(enroll(planId,'2028-03-02','2028-04-01'));
});

test('role and scope checks before retries, suspension read-only, conflicts and rollback',async()=>{
 const {state,savePlan,mutate,list,plans}=setup();
 await assert.rejects(savePlan({...plan(),auth:staff}),{status:403});
 for(const auth of [session('viewer'),session('helper')])await assert.rejects(plans({auth}),{status:403});
 const {planId}=await savePlan(plan());
 await assert.rejects(mutate(enroll(randomUUID())),{status:404});
 state.party.active=false;await assert.rejects(mutate(enroll(planId)),{status:409});state.party.active=true;
 state.fail=true;await assert.rejects(mutate(enroll(planId)),/Audit failed/);state.fail=false;
 assert.equal(state.terms.length,0);
 const input=enroll(planId);await mutate(input);
 await assert.rejects(mutate({...input,auth:admin}),{status:409});
 await assert.rejects(mutate({...input,body:{...input.body,reason:'New reason'}}),{status:409});
 state.paused='membership';await assert.rejects(mutate(input),{status:403});
 state.q='%_';const rows=await list({auth:staff,q:state.q});
 assert.equal(rows.asOf,today);assert.equal(rows.enrollments.length,1);
 state.disabled='core';await assert.rejects(list({auth:staff}),{status:403});
});

test('pages 25 distinct enrollments and history events while retaining access to older pages',async()=>{
 const {savePlan,mutate,list,get}=setup(),{planId}=await savePlan(plan());
 const {enrollmentId}=await mutate(enroll(planId));
 for(let i=1;i<=25;i++){
  const day=new Date(Date.parse(at)+i*86400000).toISOString().slice(0,10);
  await mutate(renew(enrollmentId,i,day));
 }
 const detail=await get({auth:staff,enrollmentId,page:2});assert.equal(detail.events.length,1);
 assert.equal(detail.events[0].version,1);assert.equal(detail.hasMore,false);
 for(let i=1;i<=25;i++){
  const day=new Date(Date.parse(at)+(25+i)*86400000).toISOString().slice(0,10);
  await mutate(enroll(planId,day,day));
 }
 const page=await list({auth:staff});
 assert.equal(page.enrollments.length,25);assert.equal(page.hasMore,true);
 assert.equal((await list({auth:staff,page:2})).enrollments.length,1);
});

test('grace keeps access and renewal open for the term plan version, and a later plan edit does not move it',async()=>{
 const {savePlan,mutate,get}=setup(),graced=plan();graced.body.graceDays=5;
 const {planId}=await savePlan(graced);
 const inside=await mutate(enroll(planId,'2028-01-01','2028-02-25'));
 const read=id=>get({auth:staff,enrollmentId:id});
 let {enrollment}=await read(inside.enrollmentId);
 assert.equal(enrollment.status,'grace');assert.equal(enrollment.access,true);assert.equal(enrollment.graceDays,5);
 const shorter=plan(planId,1);shorter.body.graceDays=1;await savePlan(shorter);
 assert.equal((await read(inside.enrollmentId)).enrollment.status,'grace');
 // The renewal starts the day after the old end, so coverage has no gap.
 await mutate(renew(inside.enrollmentId,1,'2028-12-31',2));
 const renewed=(await read(inside.enrollmentId));
 assert.equal(renewed.events[0].startsOn,'2028-02-26');assert.equal(renewed.enrollment.status,'active');
 const past=plan(planId,2);past.body.graceDays=5;await savePlan(past);
 const late=await mutate({...enroll(planId,'2027-01-01','2027-02-24'),body:{...enroll(planId,'2027-01-01','2027-02-24').body,planVersion:3}});
 ({enrollment}=await read(late.enrollmentId));
 assert.equal(enrollment.status,'lapsed');assert.equal(enrollment.access,false);
 await assert.rejects(mutate(renew(late.enrollmentId,1,'2028-12-31',3)),/gap in coverage/);
});
