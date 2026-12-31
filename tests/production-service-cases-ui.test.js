import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {zonedTime} from '../src/production/workspaceTime.js';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServiceApi,serviceCommand,caseActions,accessFor,verifySaved} from '../src/production/ServiceApi.js';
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
 return {calls,tree,click,mount,effect:n=>{tree();return effects[n]();},html:()=>renderToStaticMarkup(tree()),submit:()=>find(tree(),n=>n.type==='form').props.onSubmit({preventDefault(){}})};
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
test('only active owner/admin maintain queues, suspended sessions cannot write and staff can open cases',async()=>{
 for(const role of ['viewer','helper'])assert.equal(accessFor({...access,role}).read,false);
 assert.equal(accessFor({...access,role:'staff'}).queues,false);
 const h=session(p=>data(p),{access:{...access,role:'staff'}});await h.mount();
 assert.match(h.html(),/New case/);await h.click('Queues');assert.match(h.html(),/Garden/);
 assert.doesNotMatch(h.html(),/New queue|Edit queue|Retire queue/);
 const readOnly=session(p=>data(p),{access:{...access,writable:false}});await readOnly.mount();
 assert.doesNotMatch(readOnly.html(),/New case/);await readOnly.click('Open case');
 assert.doesNotMatch(readOnly.html(),/Assign owner|Close case|Mark waiting/);
});
test('the queue name field warns that queue names appear in reports, on create and rename',async()=>{
 const hint="Queue names appear in reports. Do not use a person's name or private details.";
 for(const [action,row] of [['newQueue',null],['editQueue',queue]]){
  const f=setup('ServiceDialog',()=>({}),{action,row,onClose(){},onSaved(){},onRefused(){}},'ServiceDialog');
  const id=find(f.tree(),n=>n.type==='input'&&n.props.name==='name').props['aria-describedby'];
  assert.ok(id,action);
  assert.equal(find(f.tree(),n=>n.props.id===id)?.props.children,hint,action);
 }
});
test('queue changes carry exact revisions without mutating retained names or accepting unchanged edits',()=>{
 const create=serviceCommand(access,'newQueue',null,fields);
 assert.equal(create.path,queueBase);assert.deepEqual(create.body,{requestId:create.body.requestId,expectedVersion:0,name:queue.name,description:queue.description,active:true,targetHours:null});
 const retire=serviceCommand(access,'retireQueue',queue,{});
 assert.equal(retire.path,queueBase+'/'+queue.queueId);assert.equal(retire.body.active,false);assert.equal(retire.body.expectedVersion,1);
 assert.throws(()=>serviceCommand(access,'editQueue',queue,fields));
 assert.throws(()=>serviceCommand({...access,role:'staff'},'newQueue',null,fields));
 assert.throws(()=>serviceCommand(access,'newQueue',null,{...fields,name:'\ud800'}));
});
test('new cases bind only the exact active CRM and queue revisions, never an implicit owner',()=>{
 const cmd=serviceCommand(access,'create',null,fields);
 assert.equal(cmd.path,casesBase);assert.deepEqual(cmd.body,{requestId:cmd.body.requestId,partyId:party.partyId,partyVersion:2,
  queueId:queue.queueId,queueVersion:1,subject:record.subject,reason});
 for(const patch of [{party:{...party,person:{isDeceased:true}}},{party:{...party,status:'inactive'}},{queue:{...queue,active:false}},
  {reason:'🎁x'},{reason:' '},{subject:'\u202e'},{subject:'x'.repeat(161)}])assert.throws(()=>serviceCommand(access,'create',null,{...fields,...patch}));
});
test('only valid case status transitions are offered, including closure after inactivation but no subsequent reopen',()=>{
 for(const [row,allowed] of [[record,['assign','move','wait','close','deadline','escalate']],[waiting,['assign','move','resume','close','deadline','escalate']],[closed,['reopen']],[{...closed,partyActive:false},[]]]){
  assert.deepEqual(caseActions(row,access).sort(),allowed.sort());
 }
 const inactive={...record,partyActive:false,queueActive:false};
 const cmd=serviceCommand(access,'close',inactive,fields);
 assert.deepEqual(cmd.body,{requestId:cmd.body.requestId,expectedVersion:1,reason});
 assert.throws(()=>serviceCommand(access,'resume',record,fields));
 assert.throws(()=>serviceCommand(access,'wait',waiting,fields));
 assert.throws(()=>serviceCommand(access,'close',closed,fields));
});
test('assignment requires a selected active writer, removal is explicit and retired queues can be left',()=>{
 const cmd=serviceCommand(access,'assign',record,{reason,owner});
 assert.equal(cmd.body.ownerIdentityId,owner.identityId);assert.equal(cmd.path,casesBase+'/'+record.caseId+'/assign');
 for(const role of ['viewer','helper'])assert.throws(()=>serviceCommand(access,'assign',record,{reason,owner:{...owner,role}}));
 assert.throws(()=>serviceCommand(access,'assign',assigned,{reason,owner}));
 assert.throws(()=>serviceCommand(access,'assign',assigned,{reason}));
 assert.equal(serviceCommand(access,'assign',assigned,{reason,owner:null}).body.ownerIdentityId,null);
 const move=serviceCommand(access,'move',{...record,queueActive:false},{reason,queue:other});
 assert.equal(move.body.queueVersion,2);assert.equal(move.body.queueId,other.queueId);
 for(const target of [queue,{...other,active:false}])assert.throws(()=>serviceCommand(access,'move',record,{reason,queue:target}));
});
test('history verifies the complete decision chain without rewriting retired or renamed queue names',async()=>{
 const renamed={...assigned,queueName:'New label',queueVersion:2,queueActive:false};
 const h=session(path=>data(path,renamed));await h.mount();await h.click('Open case');
 assert.match(h.html(),/New label/);assert.match(h.html(),/Garden/);assert.match(h.html(),/retired/i);
 for(const value of [detail(assigned,[]),detail({...assigned,ownerIdentityId:null}),detail(assigned,[{...events[1],status:'closed'},events[0]]),
   detail(assigned,[{...events[1],action:'wait'},events[0]])]){
  await assert.rejects(createServiceApi({request:async()=>value}).detail(record.caseId,1));
 }
});
test('case deadlines read in the workspace zone on the list, the case and its history',async()=>{
 const dueAt='2027-01-02T06:00:00.000Z',row={...record,version:2,dueAt},items=[event(row,'deadline'),event(record,'create')];
 const h=session(path=>path.startsWith(casesBase+'/')?detail(row,items):data(path,row),{access:{...access,timeZone:'Asia/Riyadh'}});
 await h.mount();assert.ok(h.html().includes('2027-01-02 09:00:00 Asia/Riyadh')||h.html().includes('2027-01-02 09:00 Asia/Riyadh'));
 await h.click('Open case');
 const shown=h.html().match(/2027-01-02 09:00(:00)? Asia\/Riyadh/g);assert.equal(shown?.length,2);
 assert.doesNotMatch(h.html(),/06:00(:00)?(\.000)? UTC/);
});

test('one-character search retains same-name CRM IDs, excluding deceased and unavailable parties',async()=>{
 const org={...party,partyType:'organization',partyId:randomUUID()};let url;
 const api=createServiceApi({request:async path=>{url=path;return {parties:[party,org,{...party,status:'inactive'},{...party,person:{isDeceased:true}}]};}});
 const result=await api.search('王',0);assert.equal(result.rows.length,2);assert.ok(url.includes(encodeURIComponent('王')));
 assert.equal(result.rows[1].partyId,org.partyId);
});
test('literal search encodes query and queue, status and owner filters across pages',async()=>{
 let url;const api=createServiceApi({request:async path=>{url=path;return {...listing(record),page:2};}});
 await api.list({q:'A + B%_',queueId:queue.queueId,status:'open',owner:'mine'},2);
 const params=new URL(url,'https://local.test').searchParams;
 assert.deepEqual(Object.fromEntries(params),{page:'2',q:'A + B%_',queueId:queue.queueId,status:'open',owner:'mine'});
 for(const filters of [{status:'active'},{owner:'unknown'},{queueId:'bad'},{q:'\n'}])await assert.rejects(api.list(filters,1));
});
test('lost assignment survives closing the dialog, retries exactly and respects a newer decision',async()=>{
 let changed=false;
 const h=session(path=>data(path,changed?waiting:record));await h.mount();await h.click('Open case');h.click('Assign owner');
 const f=dialog(h,(path,opts)=>opts.method==='POST'?fail(503):{members:[owner]});await f.mount();
 input(f,'ownerIdentityId',owner.identityId);input(f,'reason',reason);await f.submit();
 assert.match(f.html(),/Save unconfirmed/);f.click('Keep for retry');assert.ok(find(h.tree(),n=>n.props.children==='Queues').props.disabled);
 h.click('Resume save');changed=true;
 const retry=dialog(h,(path,{body})=>receipt(body,'assign',{replayed:true}));await retry.mount();await retry.submit();await tick();
 assert.equal(f.calls.at(-1).body,retry.calls[0].body);assert.match(h.html(),/newer/i);assert.match(h.html(),/Waiting/);
});
test('stale decisions and revoked access remove case information and force a fresh read',async()=>{
 for(const status of [403,404,409]){
  const h=session(path=>data(path));await h.mount();await h.click('Open case');h.click('Mark waiting');
  const f=dialog(h,()=>fail(status));input(f,'reason',reason);await f.submit();
  assert.match(h.html(),status===403?/Sign out and sign in again/:status===409?/Case or queue changed\./:/role="alert"/);
  assert.doesNotMatch(h.html(),/Tool issue|Internal desk record|private diagnostic/);
  await h.click('Reload');assert.match(h.html(),/Tool issue/);
 }
});

test('new case dialog binds the selected CRM record and destination ID; accepted saves retry only failed reads',async()=>{
 let attempts=0;
 const h=session(path=>path.startsWith(casesBase+'/')&&++attempts===1?fail(503):data(path));
 await h.mount();h.click('New case');
 const f=dialog(h,(path,{body})=>body?receipt(body,'create'):queues(queue,other));await f.mount();
 input(f,'subject',record.subject);input(f,'queueId',queue.queueId);input(f,'reason',reason);
 find(f.tree(),n=>n.type.name==='ContactPicker').props.onChange(party);
 await f.submit();await tick();assert.match(h.html(),/Save accepted/);assert.equal(f.calls.at(-1).body.partyId,party.partyId);
 await h.click('Reload');assert.match(h.html(),/Case saved/);assert.equal(f.calls.filter(c=>c.method==='POST').length,1);
});
test('later queue pages are usable for moves while the current and retired queues are suppressed',async()=>{
 const first={...queues(queue,...Array.from({length:24},()=>({...queue,queueId:randomUUID(),active:false}))),hasMore:true};
 const pages=path=>path.endsWith('=1')?first:{...queues(other),page:2};
 const moved={...record,queueId:other.queueId,queueName:other.name,queueVersion:2,version:2};
 let done=false;
 const h=session(path=>path.startsWith(queueBase)?pages(path):done&&path.startsWith(casesBase+'/')?
  detail(moved,[event(moved,'move'),events[0]]):data(path));
 await h.mount();assert.ok(h.html().includes(other.queueId));await h.click('Open case');h.click('Move case');
 const f=dialog(h,(path,{body})=>{if(body){done=true;return receipt(body,'move');}return pages(path);});
 await f.mount();assert.match(f.html(),/No available queues/);await f.click('Next queues');input(f,'queueId',other.queueId);input(f,'reason',reason);
 await f.submit();await tick();assert.equal(f.calls.at(-1).body.queueVersion,2);assert.match(h.html(),/Tools/);assert.match(h.html(),/Garden/);
});
test('a malformed queue receipt cannot be accepted and must retry the same version',async()=>{
 const h=session(path=>data(path));await h.mount();await h.click('Queues');h.click('New queue');
 const f=dialog(h,(path,{body},n)=>({requestId:body.requestId,version:1,queueId:queue.queueId,active:n===2,replayed:n===2}));
 input(f,'name',queue.name);input(f,'description',queue.description);await f.submit();assert.match(f.html(),/Retry save/);
 await f.submit();await tick();assert.equal(f.calls[0].body,f.calls[1].body);assert.match(h.html(),/Queue saved/);
});
test('filtered list pages retain the exact query after returning from a case',async()=>{
 const first={...listing(...Array.from({length:25},()=>({...record,caseId:randomUUID()}))),hasMore:true};
 const h=session(path=>path.startsWith(casesBase+'?')?path.includes('page=2')?{...listing(record),page:2}:first:data(path));
 await h.mount();input(h,'q','Tool');input(h,'status','open');input(h,'owner','unassigned');input(h,'queueId',queue.queueId);
 await h.submit();await h.click('Next cases');await h.click('Open case');await h.click('Back to cases');
 const last=h.calls.filter(c=>c.path.startsWith(casesBase+'?')).at(-1);
 assert.deepEqual(Object.fromEntries(new URL(last.path,'https://local.test').searchParams),{q:'Tool',status:'open',owner:'unassigned',queueId:queue.queueId,page:'2'});
});
test('stale search requests cannot restore data after the next selection',async()=>{
 let finish;
 const h=session(path=>path.includes('q=earlier')?new Promise(done=>{finish=done;}):
  path.includes('q=later')?listing():data(path));
 await h.mount();input(h,'q','earlier');const old=h.submit();input(h,'q','later');await h.submit();
 finish(listing(record));await old;assert.ok(h.calls.find(c=>c.path.includes('q=earlier')).signal.aborted);
 assert.match(h.html(),/No matching cases/);assert.doesNotMatch(h.html(),/Tool issue/);
});
test('a changed history revision interrupts paging and cannot leak a stale action',async()=>{
 const older={...record,status:'waiting',version:26},latest={...record,version:27};
 const trail=[events[0],...Array.from({length:26},(_,i)=>event({...record,version:i+2,status:i%2?'open':'waiting'},i%2?'resume':'wait'))];
 let paged=false;
 const h=session(path=>{
  if(!path.startsWith(casesBase+'/'))return data(path,older);
  if(path.endsWith('page=2')){paged=true;return {...detail(latest,trail.slice(0,2).reverse()),page:2};}
  const n=paged?latest:older;
  return {...detail(n,trail.slice(n.version-25,n.version).reverse()),hasMore:true};
 });
 await h.mount();await h.click('Open case');await h.click('Older decisions');
 assert.match(h.html(),/history changed/);assert.doesNotMatch(h.html(),/Assign owner|Tool issue/);
 await h.click('Reload');assert.match(h.html(),/Version 27/);
});

test('staff cannot strand queue choices by editing owner and status after cases arrive but before the last queue page',async()=>{
 let finish;
 const first={...queues(...Array.from({length:25},()=>({...queue,queueId:randomUUID()}))),hasMore:true};
 const lastQueues=new Promise(done=>{finish=done;});
 const h=session(path=>path.startsWith(queueBase)?path.endsWith('=1')?first:lastQueues:data(path,assigned));
 await h.mount();
 const control=name=>find(h.tree(),n=>n.props.name===name);
 const button=label=>find(h.tree(),n=>n.type==='button'&&n.props.children===label);
 const earlyEdit=(name,value)=>{if(!control(name).props.disabled)input(h,name,value);};
 const blocked=['q','queueId','owner','status','attention'].every(name=>control(name).props.disabled);
 const searchBlocked=button('Search').props.disabled&&button('Clear filters').props.disabled;
 earlyEdit('owner','mine');earlyEdit('status','open');
 finish({...queues(queue),page:2});await tick();
 assert.ok(find(control('queueId'),n=>n.type==='option'&&n.props.value===queue.queueId),'the selected queue must remain available');
 assert.ok(blocked&&searchBlocked);assert.ok(!h.calls.find(c=>c.path===queueBase+'?page=2').signal.aborted);
 assert.ok(!control('owner').props.disabled&&!button('Search').props.disabled);
 input(h,'owner','mine');input(h,'status','open');input(h,'queueId',queue.queueId);await h.submit();
 const last=h.calls.filter(c=>c.path.startsWith(casesBase+'?')).at(-1);
 assert.match(h.html(),/Open case/);assert.ok(h.html().includes(assigned.caseId));
 assert.deepEqual(Object.fromEntries(new URL(last.path,'https://local.test').searchParams),{q:'',owner:'mine',status:'open',queueId:queue.queueId,page:'1'});
});
test('an empty queue directory is a successful load and does not block fresh searches',async()=>{
 const h=session(path=>path.startsWith(queueBase)?queues():path.startsWith(casesBase)?listing():{members:[]});
 await h.mount();assert.ok(!find(h.tree(),n=>n.props.name==='q').props.disabled);
 input(h,'q','New');await h.submit();assert.match(h.html(),/No matching cases/);
});


test('the browser queue journey waits for the completed queues panel before keyboard activation',()=>{
 const source=readFileSync(new URL('./e2e/service-cases.mjs',import.meta.url),'utf8');
 const open=source.slice(source.indexOf('async function openQueues'),source.indexOf('async function createQueue'));
 const create=source.slice(source.indexOf('async function createQueue'),source.indexOf('async function prepare'));
 const prepare=source.slice(source.indexOf('async function prepare'),source.indexOf('async function verify'));
 assert.match(open,/button:enabled/);
 assert.match(open,/getByRole\('heading',\{name:'Queues',exact:true\}\)\.waitFor\(\)/);
 assert.match(open,/getByRole\('alert'\).*waitFor\(\)/);
 assert.doesNotMatch(create,/openQueues\(page\)/,'queue creation must not re-select the Queues tab');
 assert.match(create,/button\(queuesPanel,'New queue'\).*\.waitFor\(\)/);
 assert.ok(create.indexOf('.waitFor()')<create.indexOf("enter(queuesPanel,'New queue')"),'readiness is awaited before Enter');
 assert.match(prepare,/const queuesPanel=await openQueues\(page\);\n const intake=await createQueue/);
});
test('a finished load moves focus to its result unless the person has already moved to another control',async()=>{
 const element=(name,isControl=true)=>({name,matches:()=>false,closest:selector=>isControl&&selector.startsWith(':is(button')?{}:null});
 const menu=element('menu'),tab=element('Queues'),opener=element('New case'),heading=element('page heading',false);
 const previous=globalThis.document;
 // Runs the focus effect as React would after a render, against the element that render marks as its result.
 const settle=h=>{
  h.tree();const refs=[];
  (function visit(node){if(!React.isValidElement(node))return;if(node.props.ref)refs.push(node.props.ref);React.Children.toArray(node.props.children).forEach(visit);})(h.tree());
  let moved=0;for(const ref of refs)ref.current={focus(){moved++;}};
  h.effect(1);return moved>0;
 };
 // The person moves, if at all, while the response is still on its way.
 const start=async(active,moveTo)=>{globalThis.document={activeElement:active};const h=session(p=>data(p));const mounted=h.mount();if(moveTo)globalThis.document.activeElement=moveTo;await mounted;return h;};
 try{
  let h=await start(menu);
  assert.equal(settle(h),true,'focus still on what started the load');
  h=await start(menu,heading);
  assert.equal(settle(h),true,'focus that is not on a control keeps the existing hand-off');
  h=await start(menu,tab);
  assert.equal(settle(h),false,'focus reached the Queues tab while cases were loading');
  // The remembered starting point belongs to one load: a later result or alert must still take focus.
  globalThis.document.activeElement=opener;
  assert.equal(settle(h),true,'a later change is not suppressed by an earlier load');
 }finally{if(previous===undefined)delete globalThis.document;else globalThis.document=previous;}
});

test('case update and history times read in the workspace zone and language',async()=>{
 for(const [timeZone,locale] of [['America/Los_Angeles','de-DE'],['Asia/Tokyo','en-GB']]){
  const h=session(path=>path.startsWith(casesBase+'/')?detail(record,[events[0]]):data(path,record),{access:{...access,timeZone,locale}});
  await h.mount();assert.ok(h.html().includes(zonedTime(at,timeZone,locale)),timeZone);
  await h.click('Open case');const html=h.html();
  assert.equal(html.split(zonedTime(at,timeZone,locale)).length-1,2,timeZone);assert.doesNotMatch(html,/ UTC/);
 }
});

test('the response target is validated, counts as a change on its own and survives retirement',()=>{
 const edit=targetHours=>serviceCommand(access,'editQueue',queue,{...fields,targetHours});
 assert.equal(edit(' 24 ').body.targetHours,24);assert.equal(edit('8760').body.targetHours,8760);
 for(const bad of ['0','8761','1.5','-1','1e3','abc'])assert.throws(()=>edit(bad),/1 to 8760/,bad);
 assert.throws(()=>edit(''),/Change the queue/);
 const targeted={...queue,targetHours:48};
 assert.equal(serviceCommand(access,'editQueue',targeted,{...fields,targetHours:''}).body.targetHours,null);
 assert.equal(serviceCommand(access,'retireQueue',targeted,{}).body.targetHours,48);
});
test('queue responses must carry a valid target',async()=>{
 const read=row=>createServiceApi({request:async()=>queues(row)}).queues(1);
 await read({...queue,targetHours:1});
 const {targetHours,...missing}=queue;
 for(const row of [missing,{...queue,targetHours:0},{...queue,targetHours:8761},{...queue,targetHours:'24'}])await assert.rejects(read(row));
});
test('the queue dialog has a labelled target field and the queue list shows it',async()=>{
 const row={...queue,targetHours:24};
 const f=setup('ServiceDialog',()=>({}),{action:'editQueue',row,onClose(){},onSaved(){},onRefused(){}},'ServiceDialog');
 const field=find(f.tree(),n=>n.type==='input'&&n.props.name==='targetHours');
 assert.equal(field.props.value,'24');assert.equal(field.props.required,false);assert.equal(field.props.inputMode,'numeric');
 assert.match(renderToStaticMarkup(f.tree().props.children),/<label>Response target in hours \(optional\)<input/);
 const h=session(path=>path.startsWith(queueBase)?queues(row,other):data(path));await h.mount();await h.click('Queues');
 assert.equal(h.html().match(/Response target · 24 hours/g)?.length,1);
});
test('the case view says a deadline came from the queue target only when history shows it',async()=>{
 const dueAt='2026-12-02T11:00:00.000Z',created={...record,dueAt},moved={...created,version:2,queueId:other.queueId,queueName:other.name,queueVersion:2};
 const view=async(row,items)=>{
  const h=session(path=>path.startsWith(casesBase+'/')?detail(row,items):data(path,row));
  await h.mount();await h.click('Open case');return h.html();
 };
 let html=await view(moved,[event(moved,'move'),event(created,'create')]);
 assert.match(html,/Set from the queue response target/);
 assert.match(html,/deadline from queue target/);
 const manual={...created,version:2,dueAt:'2027-01-01T00:00:00.000Z'};
 html=await view(manual,[event(manual,'deadline'),event(created,'create')]);
 assert.doesNotMatch(html,/Set from the queue response target/);
});
test('a case change not sent because confirmation was cancelled is not called unconfirmed until it is a retry',async()=>{
 const open=async reply=>{const h=session(path=>data(path,record));await h.mount();await h.click('Open case');h.click('Assign owner');
  const f=dialog(h,(path,opts)=>opts.method==='POST'?reply():{members:[owner]});await f.mount();
  input(f,'ownerIdentityId',owner.identityId);input(f,'reason',reason);await f.submit();return f;};
 saysNotSent((await open(declined)).html());
 let tries=0;
 const lost=await open(()=>++tries===1?fail(503):declined());
 await lost.submit();saysStillUnconfirmed(lost.html());assert.match(lost.html(),/Retry save/);
});
