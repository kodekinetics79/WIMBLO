import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServiceApi,serviceCommand,caseActions,accessFor,verifySaved} from '../src/production/ServiceApi.js';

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

const dueAt='2028-02-29T16:42:53.123Z';
const due={...record,version:2,dueAt,overdue:true};
const urgent={...due,version:3,escalated:true};
const delayed={...urgent,version:4,status:'waiting'};
const ended={...delayed,version:5,status:'closed',escalated:false,overdue:false};
const again={...record,version:6};
const timeline=[events[0],event(due,'deadline'),event(urgent,'escalate'),event(delayed,'wait'),event(ended,'close'),event(again,'reopen')];
const current=(row=due)=>detail(row,timeline.slice(0,row.version).reverse());
const load=(path,row=due)=>path.startsWith(casesBase+'/')?current(row):data(path,row);
const totals={open:1,waiting:2,closed:2,unassigned:1,mine:1,overdue:2,escalated:1};
const summary={...totals,queueId:queue.queueId,queueName:queue.name,queueActive:false};
const dashboard={asOf:at,totals,queues:[summary]};
test('explicit UTC deadlines round-trip fractions, leap dates, year bounds and exact removal',()=>{
 for(const [value,iso] of [['2028-02-29T16:42','2028-02-29T16:42:00.000Z'],[dueAt.slice(0,-1),dueAt],
  ['0001-01-01T00:00','0001-01-01T00:00:00.000Z'],['9999-12-31T23:59:59.9','9999-12-31T23:59:59.900Z']]){
  const cmd=serviceCommand(access,'deadline',record,{dueAt:value,reason});
  assert.equal(cmd.path,casesBase+'/'+record.caseId+'/deadline');assert.deepEqual(cmd.body,{requestId:cmd.body.requestId,expectedVersion:1,dueAt:iso,reason});
 }
 for(const value of ['','0000-04-01T12:00','2027-02-29T10:00','2028-12-31T24:00','2028-06-02T11:00+03:00',dueAt])
  assert.throws(()=>serviceCommand(access,'deadline',record,{dueAt:value,reason}));
 assert.throws(()=>serviceCommand(access,'deadline',due,{dueAt:dueAt.slice(0,-1),reason}));
 const cmd=serviceCommand(access,'removeDeadline',due,{reason});assert.equal(cmd.body.dueAt,null);assert.equal(cmd.action,'deadline');
 assert.equal(cmd.path,casesBase+'/'+record.caseId+'/deadline');assert.throws(()=>serviceCommand(access,'removeDeadline',record,{reason}));
});
test('escalation is explicit, retained while waiting, resolved separately and never reassigns the case',()=>{
 const cmd=serviceCommand(access,'escalate',waiting,{reason});
 assert.deepEqual(cmd.body,{requestId:cmd.body.requestId,reason,expectedVersion:3});
 assert.throws(()=>serviceCommand(access,'escalate',urgent,{reason}));
 assert.throws(()=>serviceCommand(access,'resolve-escalation',due,{reason}));
 assert.equal(serviceCommand(access,'resolve-escalation',delayed,{reason}).path,casesBase+'/'+record.caseId+'/resolve-escalation');
 for(const action of ['escalate','resolve-escalation','deadline','removeDeadline'])assert.throws(()=>serviceCommand(access,action,ended,{reason,dueAt:'2028-03-01T15:00'}));
});
test('waiting preserves overdue state, closing retains the deadline, reopening starts with no deadline or escalation',async()=>{
 for(const row of [delayed,ended,again]){
  const h=session(path=>load(path,row));await h.mount();await h.click('Open case');
  assert.ok(h.html().includes(dueAt));
  if(row===delayed){assert.match(h.html(),/>Overdue</);assert.match(h.html(),/Resolve escalation/);}
  if(row===ended)assert.doesNotMatch(h.html(),/Change deadline|Resolve escalation|>Overdue</);
  if(row===again){assert.match(h.html(),/No deadline/);assert.match(h.html(),/Set deadline/);assert.match(h.html(),/Escalate case/);}
 }
});
test('invalid clocks and mismatched prior revisions never appear as an actionable deadline',async()=>{
 for(const row of [{...again,escalated:true},{...ended,escalated:true},{...ended,overdue:true},{...record,dueAt:'2025-02-29T12:00:00.000Z'},
  {...due,dueAt:null},{...delayed,escalated:false},{...delayed,dueAt:null,overdue:false}]){
  const items=timeline.slice(0,row.version).reverse();items[0]=event(row,items[0].action);
  await assert.rejects(createServiceApi({request:async()=>detail(row,items)}).detail(row.caseId,1));
 }
});
test('a reopened case may already be due from its queue response target',async()=>{
 const row={...again,dueAt},items=timeline.slice(0,row.version).reverse();items[0]=event(row,items[0].action);
 assert.equal((await createServiceApi({request:async()=>detail(row,items)}).detail(row.caseId,1)).case.dueAt,dueAt);
});
test('overview requires complete consistent sums and never treats closed cases as unresolved',async()=>{
 const api=value=>createServiceApi({request:async()=>value}).overview();
 assert.deepEqual(await api(dashboard),dashboard);
 for(const changes of [{queues:[]},{queues:[summary,summary]},{totals:{...totals,open:2}},{asOf:'yesterday'}])await assert.rejects(api({...dashboard,...changes}));
 for(const changes of [{mine:3},{escalated:4},{overdue:-1},{waiting:0.5}]){
  await assert.rejects(api({...dashboard,totals:{...totals,...changes},queues:[{...summary,...changes}]}));
 }
});
test('the overview time is in the workspace zone and language',()=>{
 const shown=props=>find(setup('ServiceOverview',()=>{},{data:{...dashboard,asOf:'2026-01-01T02:00:00.000Z'},onFilter(){},onRefresh(){},...props},'ServiceOverview').tree(),n=>n.type==='time');
 const text=node=>[node.props.children].flat().join('');
 assert.equal(text(shown({timeZone:'America/Los_Angeles',locale:'en-GB'})),'31 Dec 2025, 18:00 America/Los_Angeles');
 assert.match(text(shown({locale:'en-GB'})),/^1 Jan 2026, 02:00 UTC$/);
 assert.match(readFileSync(new URL('../src/production/ServiceWorkspace.jsx',import.meta.url),'utf8'),/<ServiceOverview data=\{view\.overview\} timeZone=\{access\.timeZone\} locale=\{access\.locale\}/);
});
test('all queue and local overview links include exact status, attention and owner filters',async()=>{
 const choices=[];
 const h=setup('ServiceOverview',()=>{}, {data:dashboard,onFilter:filters=>choices.push(filters),onRefresh(){}},'ServiceOverview');
 for(const [label,filter] of [['Overdue 2',{attention:'overdue',status:'unresolved'}],['Escalated 1',{attention:'escalated',status:'unresolved'}],
  ['Waiting 2',{status:'waiting'}],['Closed 2',{status:'closed'}],['Unassigned 1',{status:'unresolved',owner:'unassigned'}],
  ['Mine 1',{status:'unresolved',owner:'mine'}]]){
  for(const name of ['All queues',queue.name]){
   const group=find(h.tree(),n=>n.props['aria-label']===name);
   const action=find(group,n=>n.props['aria-label']===label);assert.ok(action,label);action.props.onClick();
   assert.deepEqual(choices.at(-1),name==='All queues'?filter:{...filter,queueId:queue.queueId});
  }
 }
 assert.match(h.html(),/Retired/);
});
test('filter navigation shows exact query and stale overview requests do not change current results',async()=>{
 let finish,url;
 const h=session(path=>{
  if(path==='/service/overview')return dashboard;
  if(path.includes('attention=')){url=path;return listing(delayed);}
  return data(path);
 });
 await h.mount();await h.click('Overview');assert.match(h.html(),/Service overview/);
 await find(h.tree(),n=>n.type.name==='ServiceOverview').props.onFilter({queueId:queue.queueId,status:'unresolved',attention:'overdue'});
 assert.deepEqual(Object.fromEntries(new URL(url,'https://local.test').searchParams),{q:'',page:'1',queueId:queue.queueId,status:'unresolved',attention:'overdue'});
 assert.match(h.html(),/Open case/);
 const late=session(path=>path==='/service/overview'?new Promise(done=>{finish=done;}):data(path));await late.mount();
 const loading=late.click('Overview');await late.click('Cases');finish(dashboard);await loading;assert.doesNotMatch(late.html(),/Service overview/);
});
test('an interrupted escalation can be resumed and replayed after closure without re-escalating',async()=>{
 let saved=false;
 const h=session(path=>load(path,saved?ended:due));await h.mount();await h.click('Open case');h.click('Escalate case');
 const f=dialog(h,()=>fail(503));input(f,'reason',reason);await f.submit();f.click('Keep for retry');
 assert.ok(find(h.tree(),n=>n.props.children==='Overview').props.disabled);
 h.click('Resume save');saved=true;
 const retry=dialog(h,(path,{body})=>receipt(body,'escalate',{replayed:true}));await retry.submit();await tick();
 assert.equal(retry.calls[0].body,f.calls[0].body);assert.match(h.html(),/newer/);assert.doesNotMatch(h.html(),/Resolve escalation/);
});
test('a stale deadline returns to fresh review and a changed receipt is never reported as saved',async()=>{
 const h=session(path=>load(path));await h.mount();await h.click('Open case');h.click('Change deadline');
 const f=dialog(h,()=>fail(409));assert.equal(find(f.tree(),n=>n.props.name==='dueAt').props.value,dueAt.slice(0,-1));
 input(f,'dueAt','2031-07-01T00:01');input(f,'reason',reason);await f.submit();assert.match(h.html(),/Case or queue changed/);
 const cmd=serviceCommand(access,'deadline',record,{dueAt:'2030-01-01T12:00',reason});
 assert.throws(()=>verifySaved(current(),{command:cmd,result:receipt(cmd.body,'deadline')}));
});

test('a lost removal reply retains an explicit null even though normal edits require a timestamp',async()=>{
 const removed={...record,version:3},revisions=[event(removed,'deadline'),timeline[1],events[0]];
 let done=false;
 const h=session(path=>path.startsWith(casesBase+'/')&&done?detail(removed,revisions):load(path));
 await h.mount();await h.click('Open case');h.click('Remove deadline');
 const f=dialog(h,()=>fail(503));input(f,'reason',reason);await f.submit();f.click('Keep for retry');
 h.click('Resume save');const retry=dialog(h,(path,{body})=>receipt(body,'deadline',{replayed:true}));
 assert.match(retry.html(),/Remove deadline/);assert.equal(f.calls[0].body.dueAt,null);
 done=true;await retry.submit();await tick();
 assert.equal(retry.calls[0].body,f.calls[0].body);assert.match(h.html(),/Set deadline/);assert.doesNotMatch(h.html(),/Change deadline/);
});
test('escalation resolution preserves the deadline and never changes the owner or status',async()=>{
 const resolved={...delayed,version:5,escalated:false};
 const items=[event(resolved,'resolve-escalation'),...current(delayed).events];
 const api=events=>createServiceApi({request:async()=>detail(resolved,events)}).detail(record.caseId,1);
 assert.equal((await api(items)).case.dueAt,dueAt);
 for(const change of [{ownerIdentityId:owner.identityId},{dueAt:null},{status:'open'},{escalated:true}])
  await assert.rejects(api([{...items[0],...change},...items.slice(1)]));
});
test('failed overview refresh removes old counts and names and reloads only the overview',async()=>{
 let state='initial';
 const h=session(path=>path==='/service/overview'?state==='initial'?dashboard:state==='deny'?fail(403):
  {...dashboard,totals:Object.fromEntries(Object.keys(totals).map(key=>[key,0])),queues:[]}:data(path));
 await h.mount();await h.click('Overview');assert.match(h.html(),/Garden/);state='deny';
 await find(h.tree(),n=>n.type.name==='ServiceOverview').props.onRefresh();
 assert.match(h.html(),/Sign out and sign in again/);assert.doesNotMatch(h.html(),/Garden|private diagnostic|Tool issue/);
 state='empty';await h.click('Reload');assert.match(h.html(),/No active queues or recorded cases/);
 assert.equal(h.calls.at(-1).path,'/service/overview');
});
test('the attention selector defaults to unresolved when no status is selected; unrelated flags cannot be displayed',async()=>{
 let url;const api=createServiceApi({request:async path=>{url=path;return listing(delayed);}});
 await api.list({attention:'escalated'},1);assert.match(url,/status=unresolved/);
 await assert.rejects(api.list({attention:'waiting'},1));
 for(const item of [ended,again])await assert.rejects(createServiceApi({request:async()=>listing(item)}).list({attention:'overdue'},1));
});

test('empty attention results explain their snapshot and an explicit refresh keeps the same filtered page',async()=>{
 let fresh=false;
 const h=session(path=>path.includes('attention=')?fresh?listing(delayed):listing():load(path));
 await h.mount();input(h,'q','Tool');input(h,'owner','unassigned');input(h,'queueId',queue.queueId);input(h,'attention','overdue');
 await h.submit();assert.match(h.html(),/No matching cases/);assert.match(h.html(),/last loaded/i);
 const before=h.calls.find(c=>c.path.includes('attention=')).path;fresh=true;
 await h.click('Refresh cases');assert.equal(h.calls.filter(c=>c.path.includes('attention=')).at(-1).path,before);
 assert.match(h.html(),/Open case/);await h.click('Open case');assert.match(h.html(),/last loaded/i);
 assert.match(h.html(),/Refresh case/);
});

test('case refresh cannot discard an edited search or an unsaved decision and preserves later pages',async()=>{
 const many=Array.from({length:25},()=>({...due,caseId:randomUUID()}));
 const h=session(path=>path.startsWith(casesBase+'?')?path.includes('page=2')?{...listing(due),page:2}:
  {...listing(...many),hasMore:true}:load(path));
 await h.mount();input(h,'attention','overdue');assert.doesNotMatch(h.html(),/Refresh cases/);
 await h.submit();await h.click('Next cases');await h.click('Refresh cases');
 assert.match(h.calls.filter(c=>c.path.startsWith(casesBase+'?')).at(-1).path,/page=2.*attention=overdue/);
 h.click('New case');assert.ok(find(h.tree(),n=>n.props.children==='Refresh cases').props.disabled);
 find(h.tree(),n=>n.type.name==='ServiceDialog').props.onClose(null);await h.click('Open case');h.click('Change deadline');
 assert.ok(find(h.tree(),n=>n.props.children==='Refresh case').props.disabled);
});
