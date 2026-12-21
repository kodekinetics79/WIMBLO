import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createIntelligenceService} from '../server/production/intelligenceService.js';

const tenantId=randomUUID(),now='2028-01-15T14:00:00.000Z';
const member=role=>({identityId:randomUUID(),tenantId,tenant:{status:'active'},membership:{role,status:'active',version:1}});
const admin=member('admin'),owner=member('owner'),staff=member('staff');
const task=(due_at=now,patch={})=>({tenant_id:tenantId,owner_identity_id:staff.identityId,task_id:randomUUID(),version:3,
 subject_id:randomUUID(),subject_type:'party',title:'Check the schedule',details:'private',status:'open',due_at,...patch});
const save=(expectedVersion=0,enabled=true)=>({auth:admin,body:{requestId:randomUUID(),enabled,expectedVersion}});
function evidence({items,asOf,policyVersion},auth=staff){
 const {taskId,taskVersion,proof}=items[0];
 return {auth,taskId,taskVersion,proof,policyVersion,asOf};
}
function fixture(){
 const state={at:now,policy:[],receipts:new Map(),audit:[],tasks:[],queries:[]};
 const one=row=>({rows:row?[row]:[]});
 const db={async query(sql,args=[]){
  if(sql.includes('wimblo_crm_write_gate')||sql.includes('pg_advisory_xact_lock'))return one();
  const op=sql.match(/\/\*intelligence:([a-z]+)\*\//)?.[1];
  assert.equal(args[0],tenantId);
  state.queries.push(op);
  switch(op){
   case 'actor':
    assert.match(sql,/wimblo_crm_customization_role/);assert.match(sql,/transaction_timestamp/);
    return one({role:state.role??[admin,owner,staff].find(m=>m.identityId===args[1])?.membership.role,at:state.at});
   case 'policy':
    assert.match(sql,/statement_timestamp/);assert.match(sql,/ORDER BY version DESC/);
    return one({...state.policy.at(-1),as_of:state.at});
   case 'request':return one(state.receipts.get(args[1]));
   case 'save':{
    const [,version,enabled,actor_identity_id,request_id,at]=args;
    state.policy.push({version,enabled,actor_identity_id,request_id,at});break;
   }
   case 'remember':{
    const [,id,actor_identity_id,request_sha256,result]=args;
    state.receipts.set(id,{actor_identity_id,request_sha256,result:JSON.parse(result)});break;
   }
   case 'list':
   case 'verify':{
    assert.match(sql,/t\.tenant_id=\$1/);assert.match(sql,/owner_identity_id=\$2/);
    assert.match(sql,/JOIN crm_subjects/);assert.match(sql,/subject_type/);assert.doesNotMatch(sql,/details|INSERT|UPDATE|DELETE/i);
    const rows=state.tasks.filter(t=>t.tenant_id===tenantId&&t.owner_identity_id===args[1]&&(t.subject_type==='party'||args[2]));
    if(op==='verify')return one(rows.find(t=>t.task_id===args[3]));
    assert.match(sql,/status IN \('open','in_progress'\)/);assert.match(sql,/ORDER BY t.due_at,t.task_id LIMIT 26 OFFSET/);
    return {rows:rows.filter(t=>['open','in_progress'].includes(t.status)&&t.due_at&&t.due_at<args[3])
     .sort((a,b)=>a.due_at.localeCompare(b.due_at)||a.task_id.localeCompare(b.task_id)).slice(args[4],args[4]+26)};
   }
   default:assert.fail(sql);
  }
  return {rowCount:1};
 }};
 const options={proofSecret:randomBytes(32),tenantPool:{async withTransaction(tenant,run){
  assert.equal(tenant,tenantId);const before=structuredClone(state);
  try{return await run(db);}catch(error){Object.assign(state,before);throw error;}
 }},auditService:{
  async assertActor(tx,tenant,id,auth){assert.equal(tx,db);assert.equal(auth.identityId,id);},
  async recordInTransaction(tx,entry){assert.equal(tx,db);if(state.fail)throw new Error('audit unavailable');state.audit.push(entry);}
 },moduleService:{async authorize({code,action},tx){
  assert.equal(tx,db);assert.equal(action,code==='sales'?'read':'write');return {allowed:code!==state.disabled};
 }}};
 return {state,options,...createIntelligenceService(options)};
}

test('policy starts off and requires fresh authorization, exact actor-bound retries and atomic audit',async()=>{
 const {policy,savePolicy,list,state}=fixture(),input=save();
 assert.deepEqual(await policy({auth:staff}),{provider:'disabled',version:0,enabled:false,changedAt:null});
 await assert.rejects(list({auth:staff}),{status:403});
 await assert.rejects(savePolicy(save(0,false)),{status:409});
 await assert.rejects(savePolicy({...input,auth:staff}),{status:403});
 for(const role of ['viewer','helper'])await assert.rejects(policy({auth:member(role)}),{status:403});
 state.fail=true;await assert.rejects(savePolicy(input),/audit unavailable/);
 assert.equal(state.receipts.size,0);assert.equal(state.policy.length,0);state.fail=false;
 const saved=await savePolicy(input);
 assert.deepEqual(saved,{requestId:input.body.requestId,version:1,enabled:true,replayed:false});
 assert.deepEqual(await policy({auth:owner}),{provider:'disabled',version:1,changedAt:now,enabled:true});
 await assert.rejects(savePolicy({...input,auth:owner}),{status:409});
 await assert.rejects(savePolicy(save(1)),{status:409});
 await assert.rejects(savePolicy(save(0,false)),{status:409});
 await savePolicy(save(1,false));
 assert.deepEqual(await savePolicy(input),{...saved,replayed:true});
 await assert.rejects(list({auth:staff}),{status:403});
 assert.equal(state.audit.length,2);assert.equal(state.audit[1].action,'intelligence.policy_changed');
 assert.deepEqual(state.audit[1].details,{version:2,enabled:false});
 for(const code of ['core','intelligence']){
  state.disabled=code;await assert.rejects(savePolicy(input),{status:403});await assert.rejects(policy({auth:staff}),{status:403});
 }
 state.disabled=null;state.role='staff';await assert.rejects(savePolicy(input),{status:403});
});

test('only visible current assigned Core tasks in UTC order are signed and no review data is written',async()=>{
 const {state,list,verify,savePolicy}=fixture();await savePolicy(save());
 const earlier=task('2028-01-14T23:59:59.999Z',{status:'in_progress'}),due=task(),lead=task(now,{subject_type:'lead'});
 state.tasks=[due,earlier,lead,task(null),task('2028-01-16T00:00:00.000Z'),task(now,{status:'completed'}),
  task(now,{status:'cancelled'}),task(now,{owner_identity_id:admin.identityId}),task(now,{tenant_id:randomUUID()})];
 state.disabled='sales';state.queries=[];
 const result=await list({auth:staff});
 assert.equal(result.items.length,2);assert.equal(result.asOf,now);assert.equal(result.hasMore,false);
 assert.deepEqual(result.items[0],{taskId:earlier.task_id,taskVersion:3,title:earlier.title,dueAt:earlier.due_at,
  priority:'overdue',basis:'past_due',proof:result.items[0].proof});
 assert.match(result.items[0].proof,/^[a-f0-9]{64}$/);
 assert.equal(result.items[1].basis,'due_today');assert.equal(result.items[1].priority,'today');
 assert.equal((await list({auth:admin})).items.length,1);assert.equal((await list({auth:owner})).items.length,0);
 state.disabled=null;
 const visible=await list({auth:staff}),index=visible.items.findIndex(i=>i.taskId===lead.task_id);
 assert.ok(index>=0);
 state.disabled='sales';await assert.rejects(verify(evidence({...visible,items:[visible.items[index]]})),{status:404});
 assert.equal(state.audit.length,1);assert.equal(state.queries.some(q=>['save','remember'].includes(q)),false);
 state.tasks=Array.from({length:26},()=>task());
 const first=await list({auth:staff}),second=await list({auth:staff,page:2});
 assert.equal(first.hasMore,true);assert.equal(second.hasMore,false);
 assert.equal(first.items.length,25);assert.equal(second.items.length,1);
 assert.ok(first.items.at(-1).taskId<second.items[0].taskId);
});

test('proof has a five-minute server window and binds the exact policy, task, owner, tenant and deadline basis',async()=>{
 const {options,state,list,verify,savePolicy}=fixture();
 assert.throws(()=>createIntelligenceService({...options,proofSecret:Buffer.alloc(0)}));
 await savePolicy(save());state.tasks=[task('2028-01-15T14:03:00.000Z')];
 const e=evidence(await list({auth:staff}));
 for(const extra of [{taskVersion:4},{policyVersion:2},{proof:'0'.repeat(64)},{asOf:'2028-01-15T13:59:59.999Z'}]){
  await assert.rejects(verify({...e,...extra}),{status:409});
 }
 await assert.rejects(verify({...e,auth:admin}),{status:404});
 await assert.rejects(createIntelligenceService({...options,proofSecret:randomBytes(32)}).verify(e),{status:409});
 state.at='2028-01-15T13:59:59.999Z';await assert.rejects(verify(e),{status:409});
 state.at='2028-01-15T14:02:00.000Z';
 const checked=await verify(e);
 assert.equal(checked.verifiedAt,state.at);assert.equal(checked.policyVersion,1);assert.notEqual(checked.item.proof,e.proof);
 state.at='2028-01-15T14:03:00.001Z';await assert.rejects(verify(e),{status:409});
 const recent=evidence(await list({auth:staff}));
 state.at='2028-01-15T14:08:00.000Z';await verify(recent);
 state.at='2028-01-15T14:08:00.001Z';await assert.rejects(verify(recent),{status:409});
 const current=evidence(await list({auth:staff}));
 const unchanged=structuredClone(state.tasks[0]);
 for(const patch of [{title:'Updated'},{version:4},{due_at:null},{status:'completed'},{due_at:'2028-01-15T15:00:00.000Z'}]){
  state.tasks=[{...unchanged,...patch}];await assert.rejects(verify(current),{status:409});
 }
 state.tasks=[{...unchanged,owner_identity_id:admin.identityId}];
 await assert.rejects(verify(current),{status:404});await assert.rejects(verify({...current,auth:admin}),{status:409});
 state.tasks=[unchanged];await savePolicy(save(1,false));await assert.rejects(verify(current),{status:403});
 await savePolicy(save(2,true));await assert.rejects(verify(current),{status:409});
});
