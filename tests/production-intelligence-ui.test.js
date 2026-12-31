import {wordingModules} from './wording-test-support.js';
import test from 'node:test';
import * as workspaceTime from '../src/production/workspaceTime.js';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync,transformSync} from 'esbuild';
import {readFileSync} from 'node:fs';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {intelligenceApi,intelligenceAccess} from '../src/production/IntelligenceApi.js';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';

function component(react=React,document,source='IntelligenceWorkspace'){
 const entry=fileURLToPath(new URL('../src/production/'+source+'.jsx',import.meta.url));
 const result=buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports','document','window',result.outputFiles[0].text)(id=>{assert.equal(id,'react');return react===React?react:{...react,useContext:context=>context._currentValue};},module,module.exports,document,document);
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
 const state=[],calls=[],effects=[],listeners={};
 const doc={hidden:false,addEventListener(n,f){listeners[n]=f;},removeEventListener(n){delete listeners[n];},
  setInterval(f,n){this.poll=f;this.delay=n;return 1;},clearInterval(){this.poll=null;},
  setTimeout(f,n){this.expire=f;return 2;},clearTimeout(){this.expire=null;},
  show(visible){this.hidden=!visible;listeners.visibilitychange();}};
 let i=0;
 const Component=component({...React,
  useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useEffect(fn){effects.push(fn);},useMemo(fn){return fn();}},doc,source)[name];
 const client={request:async(path,options)=>{calls.push({path,...options});return reply(path,options,calls.length);}};
 const tree=()=>{i=0;effects.length=0;return Component({client,access,...props});};
 const click=label=>{
  const el=find(tree(),n=>n.type==='button'&&(n.props.children===label||n.props['aria-label']===label));
  assert.ok(el,label);assert.ok(!el.props.disabled);return el.props.onClick();
 };
 const mount=async()=>{tree();const cleanup=effects[0]();await tick();return cleanup;};
 return {calls,doc,tree,click,mount,html:()=>renderToStaticMarkup(tree()),submit:()=>find(tree(),n=>n.type==='form').props.onSubmit({preventDefault(){}})};
}




const asOf='2026-12-22T16:03:04.567Z',taskId=randomUUID();
const enabled={version:1,enabled:true,provider:'disabled',changedAt:asOf};
const off={version:0,enabled:false,provider:'disabled',changedAt:null};
const revoked={...enabled,version:2,enabled:false};
const item={taskId,taskVersion:1,title:'Prepare workshop materials',priority:'overdue',basis:'past_due',dueAt:'2026-12-22T10:02:03.123Z',proof:'a'.repeat(64)};
const today={...item,taskId:randomUUID(),title:'Review room plan',dueAt:asOf,priority:'today',basis:'due_today'};
const list={items:[item,today],policyVersion:1,asOf,page:1,hasMore:false};
const verified={item:{...item,proof:'b'.repeat(64)},verifiedAt:'2026-12-22T16:03:05.123Z',policyVersion:1};
const session=(reply,props)=>setup('IntelligenceSession',reply,props);
const testApi=reply=>intelligenceApi({request:async()=>reply});
const staff={role:'staff',admin:false,writable:false};

test('Intelligence policy is explicit, staff have no writes and synthetic or restricted sessions cannot read',async()=>{
 for(const role of ['viewer','helper','guest']){
  assert.equal(intelligenceAccess({...access,role}).read,false);
  const html=renderToStaticMarkup(React.createElement(component().default,{client:{},access:{...access,role}}));
  assert.doesNotMatch(html,/Turn on priorities|Verify source/);
 }
 assert.equal(intelligenceAccess(staff).write,false);
 assert.equal(intelligenceAccess({...access,writable:false}).write,false);
 const h=session(()=>off,{access:staff});await h.mount();
 assert.equal(h.calls.length,1);assert.equal(h.calls[0].path,'/intelligence/policy');
 assert.match(h.html(),/Priorities off/);assert.match(h.html(),/No external AI provider is enabled/);
 assert.doesNotMatch(h.html(),/Turn on priorities/);
 for(const patch of [{enabled:true},{changedAt:asOf},{provider:'enabled'},{version:-1}]){
  await assert.rejects(testApi({...off,...patch}).policy());
 }
});
test('only exact ordered, in-scope calendar results survive the API boundary',async()=>{
 assert.deepEqual(await testApi({...list,items:[{...item,details:'private'},today]}).list(1,1),list);
 for(const patch of [{policyVersion:2},{page:2},{hasMore:true},{items:[today,item]},{items:[item,item]},
  ...[{proof:'bad'},{dueAt:null},{taskVersion:0},{taskId:'bad'},{title:' '},{priority:'today'},{basis:'due_today'},
   {dueAt:'2026-12-23T00:00:00.000Z'}].map(change=>({items:[{...item,...change}]}))]){
  await assert.rejects(testApi({...list,...patch}).list(1,1));
 }
});
test('verification binds server time, policy, task and revision and exposes no request proof or private fields',async()=>{
 const h=session((p,o,n)=>n===1?enabled:n===2?{...list,items:[item]}:verified,{access:staff});
 await h.mount();assert.match(h.html(),/Overdue/);assert.match(h.html(),/Verify source/);
 assert.ok(h.html().includes(item.dueAt));assert.ok(h.html().includes(taskId));
 assert.match(h.html(),/Dec 22, 2026, 10:02 AM UTC/);
 assert.match(h.html(),/<details[^>]*><summary>Source details<\/summary>/);
 assert.match(h.html(),/10:02:03\.123 UTC/);
 assert.doesNotMatch(h.html(),/Turn off priorities/);await h.click('Verify source');
 const url=new URL(h.calls.at(-1).path,'https://example.test');
 assert.equal(url.pathname,'/intelligence/priorities/'+taskId);
 assert.deepEqual(Object.fromEntries(url.searchParams),{taskVersion:'1',policyVersion:'1',asOf,proof:item.proof});
 assert.match(h.html(),/Source verified/);assert.ok(h.html().includes(verified.verifiedAt));
 assert.ok(!h.html().includes(item.proof)&&!h.html().includes(verified.item.proof));
 for(const patch of [{policyVersion:2},{verifiedAt:'2026-12-22T15:00:00.000Z'},
  ...[{title:'Changed'},{taskVersion:2},{taskId:randomUUID()},{dueAt:'2026-12-21T10:00:00.000Z'}].map(change=>({item:{...item,...change}}))]){
  await assert.rejects(testApi({...verified,...patch}).verify(list,item));
 }
});
test('administrator confirms opt-in explicitly, retries exact policy request and displays authoritative later revocation',async()=>{
 const h=session((p,o,n)=>n===1?off:n===2?fail(503):n===3?{requestId:o.body.requestId,enabled:true,version:1,replayed:true}:revoked);
 await h.mount();h.click('Turn on priorities');assert.equal(h.calls.length,1);
 assert.match(h.html(),/Confirm enable/);await h.submit();assert.match(h.html(),/Save unconfirmed/);
 await h.click('Retry save');await tick();assert.equal(h.calls[1].body,h.calls[2].body);
 assert.deepEqual(h.calls[1].body,{requestId:h.calls[1].body.requestId,expectedVersion:0,enabled:true});
 assert.match(h.html(),/Priorities off/);assert.doesNotMatch(h.html(),/Turn off priorities/);
 assert.ok(h.calls.every(c=>c.path==='/intelligence/policy'));
});
test('stale, forbidden or lost checks clear observations, discard diagnostics and require a fresh read',async()=>{
 for(const status of [403,404,409,503]){
  const h=session((p,o,n)=>n===1?enabled:n===2?{...list,items:[item]}:n===3?fail(status):revoked);
  await h.mount();await h.click('Verify source');
  assert.doesNotMatch(h.html(),/private diagnostic|workshop materials|Verify source/);
  assert.match(h.html(),status===403?/Sign out and sign in/:/role="alert"/);
  await h.click('Refresh priorities');assert.match(h.html(),/Priorities off/);
 }
});
test('visibility loss clears all observations and aborts stale verification before resuming revoked policy',async()=>{
 let release;
 const h=session((p,o,n)=>n===1?enabled:n===2?{...list,items:[item]}:n===3?new Promise(resolve=>{release=resolve;}):revoked);
 const stop=await h.mount();const checking=h.click('Verify source');h.doc.show(false);
 assert.ok(h.calls[2].signal.aborted);assert.doesNotMatch(h.html(),/workshop materials/);
 h.doc.show(true);await tick();release(verified);await checking;
 assert.match(h.html(),/Priorities off/);assert.doesNotMatch(h.html(),/workshop materials|Source verified/);
 stop();assert.equal(h.doc.poll,null);
});
test('bounded visible recheck removes reassigned tasks and never leaves a stale list on opt-out or timeout',async()=>{
 const h=session((p,o,n)=>n===1||n===3?enabled:n===2?list:n===4?{...list,items:[]}:revoked);
 await h.mount();assert.equal(h.doc.delay,15000);assert.match(h.html(),/workshop materials/);
 h.doc.poll();await tick();assert.doesNotMatch(h.html(),/workshop materials/);assert.match(h.html(),/Nothing due/);
 h.doc.poll();await tick();assert.match(h.html(),/Priorities off/);
 const stalled=session((p,o,n)=>n===1?enabled:n===2?list:new Promise(()=>{}));
 await stalled.mount();stalled.doc.poll();stalled.doc.expire();
 assert.ok(stalled.calls.at(-1).signal.aborted);assert.doesNotMatch(stalled.html(),/workshop materials/);
});

test('administrator can still opt out after a confirmed active policy when list reads fail or time out',async()=>{
 for(const kind of ['service','timeout']){
  const h=session((path,options,n)=>n===1?enabled:n===2?kind==='service'?fail(503):new Promise(()=>{}):
   n===3?{enabled:false,requestId:options.body.requestId,version:2,replayed:false}:revoked);
  await h.mount();if(kind==='timeout')h.doc.expire();
  assert.match(h.html(),/Turn off priorities/);assert.doesNotMatch(h.html(),/Verify source/);
  h.click('Turn off priorities');await h.submit();await tick();
  assert.equal(h.calls[2].body.enabled,false);assert.equal(h.calls[2].body.expectedVersion,1);
  assert.match(h.html(),/Priorities off/);
 }
 for(const status of [401,403,404]){
  const h=session((p,o,n)=>n===1?enabled:fail(status));
  await h.mount();assert.doesNotMatch(h.html(),/Turn off priorities|Priorities on/);
 }
});
test('a list timeout during polling removes previously visible tasks and keeps an authorized opt-out',async()=>{
 const h=session((p,o,n)=>n===2?list:n===4?new Promise(()=>{}):enabled);
 await h.mount();h.doc.poll();await tick();h.doc.expire();
 assert.doesNotMatch(h.html(),/workshop materials|Verify source/);assert.match(h.html(),/Turn off priorities/);
});

test('deadline dates and times follow the workspace locale',()=>{
 const code=transformSync(readFileSync(new URL('../src/production/IntelligenceWorkspace.jsx',import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code;
 const label=(locale,zone)=>{
  const module={exports:{}};
  new Function('require','module','exports',code)(name=>name==='react'?React:name==='./workspaceTime.js'?workspaceTime:name==='./wording.jsx'?{useWording:()=>({...wordingModules['./wording.jsx'].useWording(),locale})}:wordingModules[name]??{},module,module.exports);
  return renderToStaticMarkup(React.createElement(module.exports.Time,{value:'2027-03-09T15:05:00.000Z',zone}));
 };
 assert.match(label('en-US'),/>Mar 9, 2027, 3:05 PM UTC</);
 assert.match(label('de-DE'),/>09\.03\.2027, 15:05 UTC</);
 assert.match(label('en-US','Asia/Riyadh'),/title="2027-03-09 18:05 Asia\/Riyadh">Mar 9, 2027, 6:05 PM Asia\/Riyadh</);
});
test('a read waiting for the sign-in confirmation is not given up on',async()=>{
 let release;const signals=[];
 const h=session(()=>{},{client:{awaitingSignIn:()=>true,request:(path,options)=>{signals.push(options.signal);return new Promise(done=>{release=done;});}}});
 await h.mount();h.doc.expire();await tick();
 assert.equal(signals[0].aborted,false);assert.match(h.html(),/role="status"/);
 release(off);await tick();assert.match(h.html(),/Priorities off/);
});
test('a cancelled confirmation says the setting change was not sent, and keeps a retry only for an earlier save',async()=>{
 let save=declined;
 const h=session((p,o)=>o.method==='PUT'||o.method==='POST'?save():off);
 await h.mount();h.click('Turn on priorities');await h.submit();await tick();
 saysNotSent(h.html());assert.doesNotMatch(h.html(),/Confirm enable/);
 const again=session((p,o,n)=>n===1?off:n===2?fail(503):declined());
 await again.mount();again.click('Turn on priorities');await again.submit();assert.match(again.html(),/Save unconfirmed/);
 await again.click('Retry save');await tick();
 saysStillUnconfirmed(again.html());assert.match(again.html(),/Retry save/);
});
