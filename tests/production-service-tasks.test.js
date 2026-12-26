import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServiceTaskService} from '../server/production/serviceTasks.js';

const tenantId=randomUUID(),partyId=randomUUID(),caseId=randomUUID(),taskId=randomUUID();
const at='2027-03-01T12:00:00.000Z',dueAt='2027-04-01T13:14:15.678Z';
const session=role=>({tenantId,identityId:randomUUID(),tenant:{status:'active'},membership:{role,status:'active'}});
const owner=session('owner'),staff=session('staff'),viewer=session('viewer');
const view={auth:staff,caseId};
const input=()=>({...view,body:{requestId:randomUUID(),expectedVersion:3,ownerIdentityId:owner.identityId,dueAt,title:'Review paperwork'}});
function setup(){
 const state={current:{case_id:caseId,version:3,status:'waiting',party_id:partyId,person_id:partyId,party_active:true,subject:'Hidden service subject',
  reason:'Private service note',owner_identity_id:null,due_at:at,at},roles:new Map([owner,staff,viewer].map(s=>[s.identityId,s.membership.role])),
  tasks:[],links:[],audits:[],receipts:new Map()};
 const one=value=>({rows:value?[value]:[]});
 const db={async query(sql,args=[]){
  if(sql.includes('/*party:unmerged*/'))return {rows:[],rowCount:0};
  if(sql.includes('wimblo_crm_write_gate')||sql.includes('pg_advisory_xact_lock'))return one();
  assert.equal(args[0],tenantId);
  const op=sql.match(/\/\*service:([a-z-]+)\*\//)?.[1];
  switch(op){
   case 'actor':return one({role:state.roles.get(args[1]),at:new Date(at)});
   case 'case':return one(args[1]===caseId?state.current:null);
   case 'owner':return one({role:state.roles.get(args[1])});
   case 'task':
    assert.match(sql,/crm_tasks/);assert.match(sql,/crm_subjects/);assert.match(sql,/subject_type='party'/);
    assert.deepEqual(args,[tenantId,caseId,partyId]);
    return one(state.links.length?state.task:null);
   case 'link':{
    const [,id,version,task,actor,key,stamp]=args;
    assert.deepEqual([id,version,task,actor,stamp],[caseId,3,taskId,staff.identityId,at]);
    if(state.linkFailure)return {rowCount:0};
    state.links.push({id,version,task,key});break;
   }
   case 'request':return one(state.receipts.get(args[1]));
   case 'remember':{
    const [,id,actor_identity_id,request_sha256,json,stamp]=args;
    assert.equal(stamp,at);state.receipts.set(id,{actor_identity_id,request_sha256,result:JSON.parse(json)});break;
   }
   default:assert.fail(sql);
  }
  return {rowCount:1};
 }};
 const service=createServiceTaskService({
  tenantPool:{async withTransaction(id,fn){assert.equal(id,tenantId);const before=structuredClone(state);
   try{return await fn(db);}catch(error){Object.assign(state,before);throw error;}
  }},
  moduleService:{async authorize({code,action},tx){assert.equal(tx,db);return {allowed:code!==state.disabled&&!(state.paused===code&&action==='write')};}},
  auditService:{async assertActor(tx,id,actor,auth){assert.equal(tx,db);assert.equal(actor,auth.identityId);},
   async recordInTransaction(tx,entry){assert.equal(tx,db);if(state.fail)throw new Error('Audit failed');state.audits.push(entry);}},
  crmRepository:{async createTaskInTransaction(tx,fields){
   assert.equal(tx,db);state.tasks.push(fields);
   state.task={task_id:taskId,title:fields.title,status:'open',owner_identity_id:fields.ownerIdentityId,due_at:new Date(fields.dueAt),
    details:'Other internal detail',subject_id:partyId};
   return {taskId};
  }}
 });
 return {state,...service};
}

test('explicitly creates one Core task and receipt in the case transaction, with no case content or inferred deadline',async()=>{
 const {state,get,assign}=setup(),request=input();
 assert.deepEqual(await get(view),{caseId,task:null});
 const result=await assign(request);
 assert.deepEqual(result,{requestId:request.body.requestId,caseId,taskId,version:3,replayed:false});
 assert.deepEqual(state.tasks,[{tenantId,actorIdentityId:staff.identityId,subjectId:partyId,
  title:'Review paperwork',ownerIdentityId:owner.identityId,dueAt}]);
 assert.equal(state.current.version,3);assert.equal(state.current.owner_identity_id,null);assert.equal(state.current.due_at,at);
 assert.deepEqual(await get(view),{caseId,task:{taskId,title:'Review paperwork',status:'open',ownerIdentityId:owner.identityId,dueAt}});
 assert.equal(state.audits[0].action,'service.case_task_created');
 assert.deepEqual(state.audits[0].details,{version:3,taskId});
 assert.equal(state.audits[0].transactionKey,request.body.requestId);
 assert.doesNotMatch(JSON.stringify([state.audits,[...state.receipts.values()]]),/Review paperwork|Hidden service subject|Private service note/);
 await assert.rejects(assign(input()),{status:409});
 assert.equal(state.tasks.length,1);
});

test('fresh Core edits are visible and replay preserves original task after closure, inactivation or assignment changes',async()=>{
 const {state,get,assign}=setup(),request=input(),saved=await assign(request);
 Object.assign(state.current,{status:'closed',party_active:false,version:4});
 Object.assign(state.task,{title:'Changed in Core',status:'completed',owner_identity_id:staff.identityId,due_at:null});
 state.roles.set(owner.identityId,'viewer');
 assert.deepEqual(await get(view),{caseId,task:{taskId,title:'Changed in Core',status:'completed',ownerIdentityId:staff.identityId,dueAt:null}});
 assert.deepEqual(await assign(request),{...saved,replayed:true});
 assert.equal(state.tasks.length,1);assert.equal(state.links.length,1);assert.equal(state.audits.length,1);
});

test('rejects stale, foreign, inactive and closed cases or invalid owners before writing',async()=>{
 const {state,get,assign}=setup();
 await assert.rejects(get({...view,caseId:randomUUID()}),{status:404});
 await assert.rejects(assign({...input(),caseId:randomUUID()}),{status:404});
 for(const change of [{expectedVersion:1},{ownerIdentityId:randomUUID()},{ownerIdentityId:viewer.identityId}]){
  const request=input();Object.assign(request.body,change);await assert.rejects(assign(request),{status:409});
 }
 state.current.party_active=false;await assert.rejects(assign(input()),{status:409});
 state.current.party_active=true;state.current.status='closed';await assert.rejects(assign(input()),{status:409});
 assert.equal(state.tasks.length+state.links.length+state.receipts.size,0);
});

test('retries recheck roles and lifecycle and cannot change actor, case or task content',async()=>{
 const {state,get,assign}=setup(),request=input();
 await assign(request);
 for(const changed of [{...request,auth:owner},{...request,caseId:randomUUID()},{...request,body:{...request.body,title:'Other'}}]){
  await assert.rejects(assign(changed),{status:409});
 }
 await assert.rejects(get({...view,auth:viewer}),{status:403});
 await assert.rejects(assign({...request,auth:session('helper')}),{status:403});
 state.paused='service';await get(view);await assert.rejects(assign(request),{status:403});
 state.disabled='core';await assert.rejects(get(view),{status:403});
 state.disabled=null;state.paused=null;state.roles.set(staff.identityId,'viewer');
 await assert.rejects(assign(request),{status:403});
});

test('a missing link insert or failed audit rolls back Core creation and leaves the same request retryable',async()=>{
 const {state,assign}=setup(),request=input();
 state.linkFailure=true;await assert.rejects(assign(request));state.linkFailure=false;
 state.fail=true;await assert.rejects(assign(request),/Audit failed/);
 assert.equal(state.tasks.length+state.links.length+state.receipts.size,0);
 state.fail=false;await assign(request);assert.equal(state.tasks.length,1);
});
