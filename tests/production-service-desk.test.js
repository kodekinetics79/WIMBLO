import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServiceDesk} from '../server/production/serviceDesk.js';

const tenantId=randomUUID(),partyId=randomUUID(),at='2027-03-01T12:23:45.678Z';
const session=role=>({identityId:randomUUID(),tenantId,membership:{role,status:'active'},tenant:{status:'active'}});
const owner=session('owner'),admin=session('admin'),staff=session('staff'),viewer=session('viewer');
const queue=(name='Reception',queueId=null,expectedVersion=0,active=true)=>({auth:owner,queueId,
 body:{requestId:randomUUID(),name,expectedVersion,active,description:'Internal queue'}});
const reason='Internal review note';
const create=queueId=>({auth:staff,action:'create',body:{requestId:randomUUID(),partyId,partyVersion:1,
 queueId,queueVersion:1,subject:'Update my address',reason}});
const act=(caseId,expectedVersion,action,fields={})=>({auth:staff,caseId,action,body:{requestId:randomUUID(),expectedVersion,reason,...fields}});
function setup(){
 const state={queues:[],events:[],requests:new Map(),audits:[],party:{party_id:partyId,version:1,active:true},
  roles:new Map([owner,admin,staff,viewer].map(a=>[a.identityId,a.membership.role]))};
 const one=row=>({rows:row?[row]:[]});
 const latest=id=>state.queues.findLast(r=>r.queue_id===id);
 const current=r=>({...r,queue_active:latest(r.queue_id).active,queue_version:latest(r.queue_id).version,
  queue_name:latest(r.queue_id).name,queue_target_hours:latest(r.queue_id).target_hours,party_name:'Ada Local',party_active:state.party.active,party_version:state.party.version,
  owner_active:['owner','admin','staff'].includes(state.roles.get(r.owner_identity_id))});
 const db={async query(sql,args=[]){
  if(sql.includes('/*party:unmerged*/'))return {rows:[],rowCount:0};
  if(sql.includes('wimblo_crm_write_gate')||sql.includes('pg_advisory_xact_lock'))return one();
  assert.equal(args[0],tenantId);
  const op=sql.match(/\/\*service:([a-z-]+)\*\//)?.[1];
  switch(op){
   case 'actor':
    assert.match(sql,/wimblo_crm_customization_role/);
    if(args[2]==='read')assert.match(sql,/statement_timestamp\(\)/);
    else assert.match(sql,/transaction_timestamp\(\)/);
    return one({role:state.roles.get(args[1]),at:new Date(sql.includes('statement_timestamp()')?state.afterLock??at:at)});
   case 'queue':return one(latest(args[1]));
   case 'queues':return {rows:state.queues.filter(q=>q===latest(q.queue_id)).reverse().slice(args[1],args[1]+26)};
   case 'name':
    assert.match(sql,/lower\(/);
    return one(state.queues.find(q=>q===latest(q.queue_id)&&q.queue_id!==args[1]&&q.active&&q.name.toLowerCase()===args[2].toLowerCase()));
   case 'party':
    assert.match(sql,/is_deceased/);assert.match(sql,/import_retired_at/);assert.match(sql,/FOR SHARE OF p/);
    return one(args[1]===partyId?state.party:null);
   case 'owner':
    assert.match(sql,/wimblo_crm_customization_role/);return one({role:state.roles.get(args[1])});
   case 'case':{
    assert.match(sql,/wimblo_crm_customization_role/);assert.match(sql,/ORDER BY .*version DESC/);
    const row=state.events.findLast(c=>c.case_id===args[1]);return one(row&&current(row));
   }
   case 'list':{
    assert.match(sql,/DISTINCT ON/);assert.match(sql,/strpos\(/);assert.match(sql,/LIMIT 26/);
    assert.match(sql,/ORDER BY .*at DESC/);assert.match(sql,/owner_identity_id IS NULL/);
    assert.match(sql,/unresolved/);assert.match(sql,/due_at\s*<=/);
    const [,q,queue,status,filter,actor,attention,asOf,offset]=args;
    assert.equal(asOf,state.afterLock??at);
    assert.equal(q,state.q??'');
    const all=Array.from(new Map(state.events.map(e=>[e.case_id,e])).values()).reverse();
    return {rows:all.filter(e=>(!queue||queue===e.queue_id)&&(!status||status===e.status||(status==='unresolved'&&e.status!=='closed'))&&
     (!attention||(e.status!=='closed'&&(attention==='overdue'?e.due_at&&e.due_at<=asOf:e.escalated)))&&
     (!filter||(filter==='mine'?e.owner_identity_id===actor:e.owner_identity_id==null))).slice(offset,offset+26).map(current)};
   }
   case 'overview':
    assert.match(sql,/DISTINCT ON \(case_id\)/);assert.match(sql,/due_at\s*<=/);assert.match(sql,/status<>'closed'/);
    assert.match(sql,/LEFT JOIN/);assert.doesNotMatch(sql,/LIMIT 26/);
    assert.deepEqual(args,[tenantId,staff.identityId,state.afterLock??at]);return {rows:state.overview};
   case 'history':{
    assert.match(sql,/q.version=c.queue_version/);assert.match(sql,/ORDER BY .*version DESC/);
    return {rows:state.events.filter(c=>c.case_id===args[1]).reverse().slice(args[2],args[2]+26).map(c=>({...c,
     queue_name:state.queues.find(q=>q.queue_id===c.queue_id&&q.version===c.queue_version).name}))};
   }
   case 'request':return one(state.requests.get(args[1]));
   case 'remember':{
    const [,key,actor_identity_id,request_sha256,json,stamp]=args;
    assert.equal(stamp,at);state.requests.set(key,{actor_identity_id,request_sha256,result:JSON.parse(json)});break;
   }
   case 'save-queue':{
    const [,queue_id,version,name,description,active,target_hours,actor_identity_id,request_id,stamp]=args;
    state.queues.push({queue_id,version,name,description,active,target_hours,actor_identity_id,request_id,at:stamp});break;
   }
   case 'record':{
    const [,case_id,version,action,queue_id,queue_version,party_id,party_version,subject,status,
     owner_identity_id,reason,actor_identity_id,request_id,stamp,due_at,escalated]=args;
    state.events.push({case_id,version,action,queue_id,queue_version,party_id,party_version,subject,status,
     owner_identity_id,reason,actor_identity_id,request_id,at:stamp,due_at,escalated});break;
   }
   default:assert.fail(sql);
  }
  return {rowCount:1};
 }};
 const service=createServiceDesk({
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

test('queue management enforces unique active names, explicit retirement and replay after rename',async()=>{
 const {queues,saveQueue}=setup(),first=queue(),result=await saveQueue(first);
 const {queueId}=result;
 assert.deepEqual(result,{requestId:first.body.requestId,queueId,version:1,active:true,replayed:false});
 await assert.rejects(saveQueue(queue('RECEPTION')),{status:409});
 await assert.rejects(saveQueue(queue('Reception',queueId,1)),{status:409});
 await saveQueue(queue('Intake',queueId,1,false));await saveQueue(queue('Intake'));
 await assert.rejects(saveQueue(queue('intake',queueId,2)),{status:409});
 await saveQueue(queue('Reception',queueId,2));assert.deepEqual(await saveQueue(first),{...result,replayed:true});
 assert.equal((await queues({auth:staff})).queues.length,2);
 await assert.rejects(saveQueue({...first,auth:staff}),{status:403});
});

test('intake checks current CRM and queue versions, creates open unassigned cases and retains recorded queue names',async()=>{
 const {state,saveQueue,mutate,get}=setup(),{queueId}=await saveQueue(queue()),input=create(queueId);
 for(const changes of [{partyId:randomUUID()},{queueId:randomUUID()}]){
  await assert.rejects(mutate({...input,body:{...input.body,...changes}}),{status:404});
 }
 for(const changes of [{partyVersion:2},{queueVersion:2}])await assert.rejects(mutate({...input,body:{...input.body,...changes}}),{status:409});
 state.party.active=false;await assert.rejects(mutate(input),{status:409});state.party.active=true;
 const result=await mutate(input),{caseId}=result;
 assert.deepEqual(result,{requestId:input.body.requestId,caseId,action:'create',version:1,replayed:false});
 await saveQueue(queue('New queue name',queueId,1,false));
 assert.deepEqual(await get({auth:owner,caseId}),{case:{caseId,version:1,queueId,queueName:'New queue name',queueVersion:2,
  queueActive:false,partyId,partyName:'Ada Local',partyActive:true,subject:input.body.subject,status:'open',ownerIdentityId:null,
  ownerActive:false,dueAt:null,escalated:false,overdue:false,updatedAt:at},events:[{version:1,action:'create',status:'open',ownerIdentityId:null,queueId,queueName:'Reception',
   queueVersion:1,dueAt:null,escalated:false,reason,actorIdentityId:staff.identityId,at}],page:1,hasMore:false});
 await assert.rejects(mutate(create(queueId)),{status:409});
 await assert.rejects(get({auth:owner,caseId:randomUUID()}),{status:404});
});

test('assignment checks live role, replays are actor and body bound, and move from retired queue preserves the owner',async()=>{
 const {state,saveQueue,mutate,get}=setup(),{queueId}=await saveQueue(queue()),next=await saveQueue(queue('Back office'));
 const {caseId}=await mutate(create(queueId));
 const assign=ownerIdentityId=>act(caseId,1,'assign',{ownerIdentityId});
 for(const id of [null,viewer.identityId,randomUUID()])await assert.rejects(mutate(assign(id)),{status:409});
 const input=assign(admin.identityId),saved=await mutate(input);
 await assert.rejects(mutate(act(caseId,2,'assign',{ownerIdentityId:admin.identityId})),{status:409});
 await saveQueue(queue('Reception',queueId,1,false));state.roles.set(admin.identityId,'viewer');
 assert.equal((await get({auth:staff,caseId})).case.ownerActive,false);
 const move=(id,version)=>act(caseId,2,'move',{queueId:id,queueVersion:version});
 await assert.rejects(mutate(move(queueId,2)),{status:409});await assert.rejects(mutate(move(next.queueId,2)),{status:409});
 await mutate(move(next.queueId,1));assert.equal(state.events.at(-1).owner_identity_id,admin.identityId);
 await assert.rejects(mutate(act(caseId,3,'move',{queueId,queueVersion:2})),{status:409});
 await mutate(act(caseId,3,'assign',{ownerIdentityId:null}));
 assert.deepEqual(await mutate(input),{...saved,replayed:true});
 for(const changed of [{...input,auth:owner},{...input,body:{...input.body,reason:'Other reason'}},{...input,caseId:randomUUID()}]){
  await assert.rejects(mutate(changed),{status:409});
 }
 assert.equal(state.audits.filter(e=>e.targetId===caseId).length,4);
 assert.doesNotMatch(JSON.stringify([state.audits,[...state.requests.values()]]),/Internal review note|Reception|Update my address/);
});

test('waiting, resuming, closing and reopening check transitions, stale edits and current CRM availability',async()=>{
 const {state,saveQueue,mutate}=setup(),{queueId}=await saveQueue(queue()),{caseId}=await mutate(create(queueId));
 const change=(v,a)=>mutate(act(caseId,v,a));
 await assert.rejects(change(1,'resume'),{status:409});await assert.rejects(change(1,'reopen'),{status:409});
 await change(1,'wait');await assert.rejects(change(2,'wait'),{status:409});await assert.rejects(change(1,'close'),{status:409});
 await change(2,'resume');await change(3,'wait');
 state.party.active=false;state.party.version++;await saveQueue(queue('Reception',queueId,1,false));await change(4,'close');
 assert.equal(state.events.at(-1).party_version,2);assert.equal(state.events.at(-1).queue_version,2);
 for(const a of ['close','reopen','assign','move','wait','resume'])await assert.rejects(change(5,a),{status:409});
 state.party.active=true;await change(5,'reopen');assert.equal(state.events.at(-1).status,'open');
 assert.deepEqual(state.audits.at(-1).details,{version:6,queueId,queueVersion:2,status:'open'});
});

test('list filters use latest revision only, page current cases, and history retains older decisions',async()=>{
 const {state,saveQueue,mutate,get,list}=setup(),{queueId}=await saveQueue(queue());
 const {caseId}=await mutate(create(queueId));await mutate(act(caseId,1,'assign',{ownerIdentityId:staff.identityId}));
 for(let i=0;i<25;i++){await mutate(act(caseId,i+2,i%2?'resume':'wait'));await mutate(create(queueId));}
 const input={auth:staff,queueId};
 assert.equal((await list(input)).hasMore,true);assert.equal((await list({...input,page:2})).cases.length,1);
 assert.equal((await list({...input,owner:'unassigned'})).cases.length,25);
 assert.equal((await list({...input,owner:'mine',status:'waiting'})).cases.length,1);
 state.q='%_';assert.equal((await list({...input,status:'open',owner:'mine',q:state.q})).cases.length,0);
 const page=await get({auth:staff,caseId,page:2});assert.deepEqual(page.events.map(e=>e.version),[2,1]);
});

test('read time accounts for a deadline reached while waiting for locks without changing write timestamps',async()=>{
 const {state,saveQueue,mutate,get,list,overview}=setup(),{queueId}=await saveQueue(queue()),{caseId}=await mutate(create(queueId));
 state.afterLock='2027-03-01T12:23:46.000Z';state.overview=[];
 await mutate(act(caseId,1,'deadline',{dueAt:state.afterLock}));
 const detail=await get({auth:staff,caseId});
 assert.equal(detail.case.updatedAt,at);assert.equal(detail.case.overdue,true);
 assert.equal((await list({auth:staff,attention:'overdue'})).cases[0].caseId,caseId);
 assert.equal((await overview({auth:staff})).asOf,state.afterLock);
});

test('deadline equality is overdue, waiting preserves the target and a reopened case starts without it',async()=>{
 const {state,saveQueue,mutate,get,list}=setup(),{queueId}=await saveQueue(queue()),{caseId}=await mutate(create(queueId));
 const read=async()=> (await get({auth:staff,caseId})).case;
 const due=(v,dueAt)=>act(caseId,v,'deadline',{dueAt});
 await assert.rejects(mutate(due(1,null)),{status:409});
 await mutate(due(1,'2027-03-01T12:23:45.679Z'));assert.equal((await read()).overdue,false);
 await mutate(due(2,at));assert.equal((await read()).overdue,true);
 await assert.rejects(mutate(due(3,at)),{status:409});
 await mutate(act(caseId,3,'wait'));
 assert.equal((await read()).overdue,true);assert.equal((await read()).escalated,false);
 const escalation=act(caseId,4,'escalate'),result=await mutate(escalation);
 await assert.rejects(mutate(act(caseId,5,'escalate')),{status:409});
 await mutate(act(caseId,5,'assign',{ownerIdentityId:staff.identityId}));
 for(const attention of ['overdue','escalated']){
  const filtered=await list({auth:staff,queueId,attention,status:'unresolved',owner:'mine'});
  assert.equal(filtered.cases.length,1);assert.equal(filtered.cases[0].status,'waiting');
 }
 await mutate(act(caseId,6,'close'));
 const closed=await read();
 assert.equal(closed.escalated,false);assert.equal(closed.overdue,false);assert.equal(closed.dueAt,at);
 assert.equal((await list({auth:staff,attention:'overdue'})).cases.length,0);
 assert.equal((await list({auth:staff,status:'unresolved',owner:'mine'})).cases.length,0);
 for(const action of ['escalate','resolve-escalation','deadline'])await assert.rejects(mutate(act(caseId,7,action)),{status:409});
 await mutate(act(caseId,7,'reopen'));const opened=await read();
 assert.equal(opened.escalated,false);assert.equal(opened.dueAt,null);
 const history=(await get({auth:staff,caseId})).events;
 assert.equal(history[2].escalated,true);assert.equal(history[2].dueAt,at);
 assert.deepEqual(await mutate(escalation),{...result,replayed:true});assert.equal(state.events.length,8);
});

test('clearing escalation and deadline requires explicit independent current actions, movement preserves both',async()=>{
 const {state,saveQueue,mutate,get}=setup(),{queueId}=await saveQueue(queue()),{caseId}=await mutate(create(queueId));
 const next=await saveQueue(queue('Another'));
 await assert.rejects(mutate(act(caseId,1,'resolve-escalation')),{status:409});
 await mutate(act(caseId,1,'escalate'));
 await mutate(act(caseId,2,'deadline',{dueAt:'2001-01-01T00:00:00.000Z'}));
 await mutate(act(caseId,3,'move',{queueId:next.queueId,queueVersion:1}));
 const read=async()=> (await get({auth:owner,caseId})).case;
 assert.equal((await read()).escalated,true);assert.equal((await read()).overdue,true);
 await assert.rejects(mutate(act(caseId,3,'resolve-escalation')),{status:409});
 await mutate(act(caseId,4,'resolve-escalation'));assert.equal((await read()).overdue,true);
 assert.equal(state.audits.at(-1).action,'service.case_escalation_resolved');
 await mutate(act(caseId,5,'deadline',{dueAt:null}));assert.equal((await read()).overdue,false);
 assert.equal(state.audits.at(-1).action,'service.case_deadline');
});

test('overview sums every latest queue without truncation, including empty active and retired queues with history',async()=>{
 const {state,overview}=setup();
 state.overview=Array.from({length:27},(_,i)=>({queue_id:randomUUID(),queue_name:String(i),queue_active:i!==26,
  open:i?'2':'0',waiting:i?'1':'0',closed:i?'5':'0',overdue:i?'2':'0',escalated:i?'1':'0',unassigned:i?'1':'0',mine:i?'1':'0'}));
 const result=await overview({auth:staff});
 assert.equal(result.asOf,at);assert.equal(result.queues.length,27);assert.equal(result.queues[0].open,0);
 assert.equal(result.queues[26].queueActive,false);assert.equal(result.queues[26].queueName,'26');
 assert.deepEqual(result.totals,{open:52,waiting:26,closed:130,overdue:52,escalated:26,unassigned:26,mine:26});
 state.overview=[];assert.deepEqual((await overview({auth:staff})).totals,{open:0,waiting:0,closed:0,overdue:0,escalated:0,unassigned:0,mine:0});
 await assert.rejects(overview({auth:viewer}),{status:403});
});

test('suspension allows authorized reads only, staff roles are rechecked, and audit failure rolls back all writes',async()=>{
 const {state,saveQueue,mutate,list}=setup(),{queueId}=await saveQueue(queue()),input=create(queueId);
 state.fail=true;await assert.rejects(mutate(input),/Audit failed/);state.fail=false;
 assert.equal(state.events.length,0);assert.equal(state.requests.size,1);
 await mutate(input);state.paused='service';await list({auth:staff});await assert.rejects(mutate(input),{status:403});
 state.paused=null;state.disabled='core';await assert.rejects(list({auth:staff}),{status:403});
 state.disabled=null;state.roles.set(staff.identityId,'owner');await assert.rejects(mutate(input),{status:403});
 for(const auth of [viewer,session('helper')])await assert.rejects(list({auth}),{status:403});
});

const targeted=(targetHours,queueId=null,expectedVersion=0,name='Reception',active=true)=>{
 const input=queue(name,queueId,expectedVersion,active);
 return {...input,body:{...input.body,targetHours}};
};
const due=hours=>new Date(Date.parse(at)+hours*3600000).toISOString();

test('a target-only queue edit is a change, an omitted target is kept and an explicit null clears it',async()=>{
 const {queues,saveQueue}=setup(),{queueId}=await saveQueue(queue());
 const listed=async()=>(await queues({auth:staff})).queues[0].targetHours;
 assert.equal(await listed(),null);
 await assert.rejects(saveQueue(targeted(null,queueId,1)),{status:409});
 await saveQueue(targeted(24,queueId,1));assert.equal(await listed(),24);
 await assert.rejects(saveQueue(targeted(24,queueId,2)),{status:409});
 await assert.rejects(saveQueue(queue('Reception',queueId,2)),{status:409});
 await saveQueue(queue('Reception',queueId,2,false));assert.equal(await listed(),24);
 await saveQueue(targeted(null,queueId,3));assert.equal(await listed(),null);
});

test('creating and reopening take the current queue target; other actions and target edits leave due times alone',async()=>{
 const {state,saveQueue,mutate,get}=setup(),{queueId}=await saveQueue(targeted(8760));
 const {caseId}=await mutate(create(queueId));
 const read=async()=>(await get({auth:staff,caseId})).case.dueAt;
 assert.equal(await read(),due(8760));
 await saveQueue(targeted(2,queueId,1));assert.equal(await read(),due(8760));
 await mutate(act(caseId,1,'wait'));await mutate(act(caseId,2,'resume'));assert.equal(await read(),due(8760));
 const other=await saveQueue(targeted(1,null,0,'Back office'));
 await mutate(act(caseId,3,'move',{queueId:other.queueId,queueVersion:1}));assert.equal(await read(),due(8760));
 await mutate(act(caseId,4,'deadline',{dueAt:at}));assert.equal(await read(),at);
 await mutate(act(caseId,5,'close'));assert.equal(await read(),at);
 await mutate(act(caseId,6,'reopen'));assert.equal(await read(),due(1));
 await mutate(act(caseId,7,'deadline',{dueAt:null}));assert.equal(await read(),null);
 await mutate(act(caseId,8,'close'));await saveQueue(targeted(null,other.queueId,1,'Back office'));
 await mutate(act(caseId,9,'reopen'));assert.equal(state.events.at(-1).due_at,null);
});
