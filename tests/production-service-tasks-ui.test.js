import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServiceTaskApi,taskCommand} from '../src/production/ServiceTaskApi.js';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';

function component(react=React,source='ServiceWorkspace'){
 const entry=fileURLToPath(new URL('../src/production/'+source+'.jsx',import.meta.url));
 const result=buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports',result.outputFiles[0].text)(id=>{assert.equal(id,'react');return react===React?react:{...react,useContext:context=>context._currentValue};},module,module.exports);
 return module.exports;
}
const access={role:'owner',admin:true,writable:true};

const tick=()=>new Promise(done=>setImmediate(done));
const fail=status=>{throw Object.assign(new Error('private diagnostic'),{status});};

function find(node,predicate){
 if(!React.isValidElement(node))return;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const hit=find(child,predicate);if(hit)return hit;}
}
function setup(name,reply,props={},source){
 const state=[],calls=[],effects=[];
 let i=0;
 const Component=component({...React,
  useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useEffect(fn){effects.push(fn);},useMemo(fn){return fn();}},source)[name];
 const client={request:async(path,options)=>{calls.push({path,...options});return reply(path,options,calls.length);}};
 const tree=()=>{i=0;effects.length=0;return Component({client,access,...props});};
 const click=label=>{
  const el=find(tree(),n=>n.type==='button'&&(n.props.children===label||n.props['aria-label']===label));
  assert.ok(el,label);assert.ok(!el.props.disabled);return el.props.onClick();
 };
 const mount=async()=>{tree();const cleanup=effects[0]();await tick();return cleanup;};
 return {calls,tree,click,mount,html:()=>renderToStaticMarkup(tree()),submit:()=>find(tree(),n=>n.type==='form').props.onSubmit({preventDefault(){}})};
}



const queue={queueId:randomUUID(),version:1,name:'Garden',description:'Garden questions',active:true,targetHours:null};
const other={...queue,queueId:randomUUID(),name:'Tools',version:2};
const party={partyId:randomUUID(),partyType:'person',displayName:'王',version:2,status:'active'};
const owner={identityId:randomUUID(),displayName:'Desk colleague',role:'staff',status:'active'};
const reason='Internal desk record',at='2026-12-01T11:00:00.000Z',actorIdentityId=randomUUID();
const record={dueAt:null,overdue:false,escalated:false,caseId:randomUUID(),version:1,queueId:queue.queueId,queueName:queue.name,queueVersion:1,queueActive:true,
 partyId:party.partyId,partyName:party.displayName,partyActive:true,subject:'Tool issue',status:'open',ownerIdentityId:null,ownerActive:false,updatedAt:at};
const assigned={...record,version:2,ownerIdentityId:owner.identityId,ownerActive:true};
const waiting={...assigned,version:3,status:'waiting'};
const closed={...waiting,version:4,status:'closed'};
const event=(row,action)=>({dueAt:row.dueAt,escalated:row.escalated,version:row.version,action,status:row.status,ownerIdentityId:row.ownerIdentityId,queueId:row.queueId,
 queueName:row.queueName,queueVersion:row.queueVersion,reason,actorIdentityId,at});
const events=[event(record,'create'),event(assigned,'assign'),event(waiting,'wait'),event(closed,'close')];
const listing=(...cases)=>({cases,page:1,hasMore:false});
const queues=(...rows)=>({queues:rows,page:1,hasMore:false});
const detail=(row=record,items=events.slice(0,row.version).reverse())=>({case:row,events:items,page:1,hasMore:false});
const casesBase='/service/cases',queueBase='/service/queues';
const data=(path,row=record)=>path.startsWith(queueBase)?queues(queue,other):path.startsWith('/crm/members')?{members:[owner]}:
 path.startsWith(casesBase+'?')?listing(row):detail(row);
const session=(reply,props={})=>setup('ServiceSession',reply,props);
const receipt=(body,action='assign',patch={})=>({requestId:body.requestId,caseId:record.caseId,action,
 version:(body.expectedVersion||0)+1,replayed:false,...patch});
function dialog(h,reply){
 const {client,...props}=find(h.tree(),n=>n.type.name==='ServiceDialog').props;
 return setup('ServiceDialog',reply,props,'ServiceDialog');
}
const input=(f,name,value)=>find(f.tree(),n=>n.props.name===name).props.onChange({target:{value}});
const fields={name:queue.name,description:queue.description,party,queue,subject:record.subject,reason};

const task={taskId:randomUUID(),title:'Return equipment',ownerIdentityId:owner.identityId,dueAt:'2027-01-03T02:04:12.120Z',status:'open'};
const base=casesBase+'/'+record.caseId+'/task';
const response=(item=null)=>({caseId:record.caseId,task:item});
const saved=(body,patch={})=>({caseId:record.caseId,taskId:task.taskId,requestId:body.requestId,version:body.expectedVersion,replayed:false,...patch});
const values={title:task.title,dueAt:task.dueAt.slice(0,-1),ownerIdentityId:owner.identityId};
const follow=(reply,props={})=>{
 let n=0;
 const request=(path,options)=>path==='/crm/members'?{members:props.directory?.()||props.members||[owner]}:reply(path,options,++n);
 return setup('ServiceTask',request,{row:record,members:[owner],onRecovery(){},onRefused(){},...props},'ServiceTask');
};
const fill=h=>Object.entries(values).forEach(([key,value])=>input(h,key,value));
test('service follow-up writes only the provided title, owner and UTC instant, preserving the current case revision',()=>{
 const cmd=taskCommand({...access,role:'staff'},waiting,[owner],values);
 assert.equal(cmd.path,base);assert.deepEqual(cmd.body,{requestId:cmd.body.requestId,expectedVersion:3,title:task.title,dueAt:task.dueAt,ownerIdentityId:owner.identityId});
 assert.ok(!JSON.stringify(cmd.body).includes(record.subject));assert.ok(!JSON.stringify(cmd.body).includes(record.partyId));
 const fine=taskCommand(access,record,[owner],{...values,dueAt:'0001-01-01T12:00'});
 assert.equal(fine.body.dueAt,'0001-01-01T12:00:00.000Z');
});
test('blank and malformed inputs, stale owners, closed or unavailable cases and suspended access cannot create tasks',()=>{
 for(const patch of [{title:'  '},{title:'x'.repeat(121)},{title:'\ud800'},{title:'a\u202eb'},{title:'bad\nline'},{ownerIdentityId:randomUUID()},
  {dueAt:''},{dueAt:'2028-02-30T18:30'},{dueAt:'2028-01-01T00:00+01:00'}])assert.throws(()=>taskCommand(access,record,[owner],{...values,...patch}));
 for(const patch of [{role:'viewer'},{role:'helper'},{status:'inactive'}])assert.throws(()=>taskCommand(access,record,[{...owner,...patch}],values));
 for(const row of [closed,{...record,partyActive:false}])assert.throws(()=>taskCommand(access,row,[owner],values));
 for(const patch of [{role:'viewer'},{role:'helper'},{writable:false}])assert.throws(()=>taskCommand({...access,...patch},record,[owner],values));
});
test('dialog is blank despite case owner and deadline and warns explicitly that Core viewers see the title',async()=>{
 const h=follow(()=>response(),{row:{...waiting,dueAt:task.dueAt}});await h.mount();h.click('Create follow-up');
 for(const key of Object.keys(values))assert.equal(find(h.tree(),n=>n.props.name===key).props.value,'');
 assert.match(h.html(),/Core viewers/);assert.doesNotMatch(h.html(),/Tool issue|Internal desk record/);
});
test('existing Core tasks remain visible with fresh status after closure and removal of due date',async()=>{
 for(const row of [closed,{...record,partyActive:false}]){
  const h=follow((p,o,n)=>response(n===1?task:{...task,title:'Edited in Core',dueAt:null,status:'completed'}),{row,access:{...access,writable:false}});
  await h.mount();assert.match(h.html(),/Return equipment/);assert.ok(h.html().includes(task.taskId));assert.doesNotMatch(h.html(),/Create follow-up/);
  await h.click('Refresh follow-up');assert.match(h.html(),/Completed/);assert.match(h.html(),/Edited in Core/);assert.match(h.html(),/No due date/);
  assert.doesNotMatch(h.html(),/Return equipment/);assert.ok(h.calls.every(c=>[base,'/crm/members'].includes(c.path)&&!c.method));
 }
});
test('one explicit task per case and no creation action after closure, inactivation or suspension',async()=>{
 for(const props of [{row:closed},{row:{...record,partyActive:false}},{access:{...access,writable:false}},{members:[]}]){
  const h=follow(()=>response(),props);await h.mount();assert.doesNotMatch(h.html(),/Create follow-up/);
 }
 const linked=follow(()=>response(task));await linked.mount();assert.doesNotMatch(linked.html(),/Create follow-up/);
});
test('the client rejects another case, malformed task details, invented status and incremented receipt versions',async()=>{
 const cmd=taskCommand(access,record,[owner],values);
 for(const item of [{caseId:randomUUID(),task},response({...task,status:'sent'}),response({...task,ownerIdentityId:null}),response({...task,dueAt:'bad'})])
  await assert.rejects(createServiceTaskApi({request:async()=>item}).read(record));
 for(const patch of [{caseId:randomUUID()},{taskId:'bad'},{version:2},{replayed:1},{requestId:randomUUID()}])
  await assert.rejects(createServiceTaskApi({request:async()=>saved(cmd.body,patch)}).save(cmd));
});
test('an interrupted creation resumes the same command and accepts the exact link with a newer Core title',async()=>{
 const locks=[];
 const h=follow((p,{body},n)=>n===1?response():n===2?fail(503):n===3?saved(body,{replayed:true}):response({...task,title:'Renamed in Core'}),
  {onRecovery:x=>locks.push(x)});
 await h.mount();h.click('Create follow-up');fill(h);await h.submit();assert.match(h.html(),/Save unconfirmed/);
 h.click('Keep for retry');assert.equal(locks.at(-1),true);assert.doesNotMatch(h.html(),/Refresh follow-up/);
 h.click('Resume save');assert.match(h.html(),/Retry save/);await h.submit();await tick();
 const posts=h.calls.filter(call=>call.method==='POST');assert.equal(posts.length,2);
 assert.equal(posts[0].body,posts[1].body);assert.equal(locks.at(-1),false);assert.match(h.html(),/Renamed in Core/);
 assert.doesNotMatch(h.html(),/Create follow-up/);
});
test('an accepted write followed by a wrong link retries only verified reads',async()=>{
 const h=follow((p,{body},n)=>n===1?response():n===2?saved(body):n===3?response({...task,taskId:randomUUID()}):response(task));
 await h.mount();h.click('Create follow-up');fill(h);await h.submit();await tick();
 assert.match(h.html(),/accepted/i);assert.doesNotMatch(h.html(),/Return equipment|Create follow-up/);
 await h.click('Refresh follow-up');assert.equal(h.calls.filter(c=>c.method==='POST').length,1);assert.match(h.html(),/Return equipment/);
});
test('access loss or conflicts do not repeat a stale creation or display raw backend text',async()=>{
 for(const status of [403,404,409]){
  const codes=[];const h=follow((p,o,n)=>n===1?response():fail(status),{onRefused:value=>codes.push(value)});
  await h.mount();h.click('Create follow-up');fill(h);await h.submit();assert.deepEqual(codes,[status]);
  assert.doesNotMatch(h.html(),/private diagnostic/);assert.equal(h.calls.filter(c=>c.method==='POST').length,1);
 }
});
test('while recovering a linked task, parent controls cannot discard its original command',async()=>{
 const h=session(path=>data(path));await h.mount();await h.click('Open case');
 const child=find(h.tree(),n=>n.type.name==='ServiceTask');
 child.props.onRecovery(true);
 for(const label of ['Back to cases','Refresh case','Assign owner','Move case','Mark waiting','Set deadline','Escalate case','Close case','Cases','Queues','Overview'])
  assert.ok(find(h.tree(),n=>n.props.children===label).props.disabled,label);
 child.props.onRecovery(false);await h.click('Back to cases');
});

test('closing the dialog during the first write aborts its response but keeps the exact command',async()=>{
 let finish;
 const h=follow((path,{body},n)=>n===1?response():n===2?new Promise(done=>{finish=done;}):
  n===3?saved(body,{replayed:true}):response(task));
 await h.mount();h.click('Create follow-up');fill(h);const save=h.submit();
 h.click('Keep for retry');const original=h.calls.find(call=>call.method==='POST');assert.ok(original.signal.aborted);
 finish(saved(original.body));await save;assert.match(h.html(),/Resume save/);
 h.click('Resume save');await h.submit();assert.equal(original.body,h.calls.filter(call=>call.method==='POST')[1].body);assert.match(h.html(),/Core task linked/);
});
test('navigation aborts a delayed follow-up read and a refresh cannot show stale task details after access loss',async()=>{
 let finish;const late=follow(()=>new Promise(done=>{finish=done;}));
 const cleanup=await late.mount();cleanup();finish(response(task));await tick();
 assert.ok(late.calls[0].signal.aborted);assert.doesNotMatch(late.html(),/Return equipment/);
 const denied=[];
 const h=follow((path,opts,n)=>n===1?response(task):fail(403),{onRefused:value=>denied.push(value)});
 await h.mount();assert.match(h.html(),/Return equipment/);await h.click('Refresh follow-up');
 assert.doesNotMatch(h.html(),/Return equipment/);assert.deepEqual(denied,[403]);
});
test('a conflict opens a fresh case review where a competing link remains authoritative',async()=>{
 const h=session(path=>data(path));await h.mount();await h.click('Open case');
 const child=()=>find(h.tree(),n=>n.type.name==='ServiceTask').props;
 child().onRefused(409);assert.match(h.html(),/Case or queue changed/);assert.doesNotMatch(h.html(),/Create follow-up/);
 await h.click('Reload');
 const {client,...props}=child();const current=follow(()=>response({...task,title:'Other task'}),props);
 await current.mount();assert.match(current.html(),/Other task/);assert.doesNotMatch(current.html(),/Create follow-up/);
});

test('manual refresh resolves a reassigned task against newly active staff and removes stale names on suspension',async()=>{
 const colleague={...owner,identityId:randomUUID(),displayName:'New colleague'};
 const moved={...task,ownerIdentityId:colleague.identityId};
 let members=[owner];
 const h=follow((path,o,n)=>response(n===1?task:moved),{directory:()=>members});await h.mount();
 assert.match(h.html(),/Desk colleague/);members=[colleague];await h.click('Refresh follow-up');
 assert.match(h.html(),/New colleague/);assert.ok(h.html().includes(colleague.identityId));
 members=[{...colleague,status:'inactive'}];await h.click('Refresh follow-up');
 assert.doesNotMatch(h.html(),/New colleague/);assert.match(h.html(),/Owner unavailable/);
 assert.equal(h.calls.filter(c=>c.path==='/crm/members').length,3);
});

test('remounting after dismissing a case dialog rechecks assignment changes and revoked owners',async()=>{
 const colleague={...owner,identityId:randomUUID(),displayName:'Replacement owner'};
 const parent=session(path=>data(path));await parent.mount();await parent.click('Open case');
 let liveTask=task,directory=[owner];
 const child=()=>{
  const {client,...props}=find(parent.tree(),n=>n.type.name==='ServiceTask').props;
  return follow(()=>response(liveTask),{...props,directory:()=>directory});
 };
 const first=child();const cleanup=await first.mount();assert.match(first.html(),/Desk colleague/);
 liveTask={...task,ownerIdentityId:colleague.identityId};directory=[colleague];
 await first.click('Refresh follow-up');assert.match(first.html(),/Replacement owner/);
 function dismiss(){
  parent.click('Mark waiting');
  assert.equal(find(parent.tree(),n=>n.type.name==='ServiceTask'),undefined);
  find(parent.tree(),n=>n.type.name==='ServiceDialog').props.onClose(null);
 }
 cleanup();dismiss();
 const next=child();const leave=await next.mount();
 assert.match(next.html(),/Replacement owner/);assert.doesNotMatch(next.html(),/Owner unavailable/);
 assert.ok(next.calls.some(call=>call.path==='/crm/members'));
 leave();dismiss();directory=[];liveTask=task;
 const after=child();await after.mount();assert.match(after.html(),/Owner unavailable/);assert.doesNotMatch(after.html(),/Desk colleague/);
});
test('a follow-up not sent because confirmation was cancelled releases the case and is not called unconfirmed',async()=>{
 const locks=[];
 const h=follow((p,o,n)=>n===1?response():declined(),{onRecovery:x=>locks.push(x)});
 await h.mount();h.click('Create follow-up');fill(h);await h.submit();saysNotSent(h.html());assert.equal(locks.at(-1),false);
 const lost=follow((p,o,n)=>n===1?response():n===2?fail(503):declined(),{onRecovery:x=>locks.push(x)});
 await lost.mount();lost.click('Create follow-up');fill(lost);await lost.submit();await lost.submit();
 saysStillUnconfirmed(lost.html());assert.equal(locks.at(-1),true);assert.match(lost.html(),/Retry save/);
});
