import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createMemberSelfApi,requestCommand,accessCommand} from '../src/production/MemberSelfApi.js';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';

function component(react=React,source='MemberSelf',page){
 const entry=fileURLToPath(new URL('../src/production/'+source+'.jsx',import.meta.url));
 const result=buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports','document','Date',result.outputFiles[0].text)(id=>{assert.equal(id,'react');return react===React?react:{...react,useContext:context=>context._currentValue};},module,module.exports,page,page?.Date||Date);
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
function setup(name,reply,props={},page){
 const state=[],calls=[],effects=[];
 let i=0;
 const Component=component({...React,
  useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useEffect(fn){effects.push(fn);},useMemo(fn){return fn();}},'MemberSelf',page)[name];
 const client={request:async(path,options)=>{calls.push({path,...options});return reply(path,options,calls.length);}};
 const tree=()=>{i=0;effects.length=0;return Component({client,access,session,memberships:[],...props});};
 const click=label=>{
  const el=find(tree(),n=>n.type==='button'&&(n.props.children===label||n.props['aria-label']===label));
  assert.ok(el,label);assert.ok(!el.props.disabled);return el.props.onClick();
 };
 const mount=async()=>{tree();const cleanup=effects[0]();await tick();return cleanup;};
 return {calls,tree,click,mount,html:()=>renderToStaticMarkup(tree()),submit:()=>find(tree(),n=>n.type==='form').props.onSubmit({preventDefault(){}})};
}


const enrollmentId=randomUUID(),identityId=randomUUID(),partyId=randomUUID(),membershipId=randomUUID();
const session={membership:{role:'helper',status:'active',membershipId}};
const helper={identityId,displayName:'Assigned account',version:0,assigned:false};
const assigned={...helper,assigned:true,version:1};
const term={enrollmentId,version:2,partyId,partyName:'Person one',planName:'Supporters',access:true,renewalRequested:false};
const row={enrollmentId,assignmentVersion:1,version:2,planName:'Supporters',startsOn:'2027-01-01',endsOn:'2027-12-31',graceDays:0,
 renewable:true,requested:false,requestVersion:0};
const requested={...row,requested:true,requestVersion:1};
const list=(...enrollments)=>({asOf:'2027-02-01',enrollments});
const base='/member-self/enrollments';
const receipt=(body,patch={})=>({requestId:body.requestId,enrollmentId,requested:body.requested,requestVersion:body.expectedRequestVersion+1,replayed:false,...patch});
const accessView=(reply,props={})=>setup('MemberSelfAccess',reply,{enrollment:term,onRecovery(){},onRefused(){},onReset(){},...props});
const shell=(reply,page)=>setup('MemberSession',reply,{},page);
function visibility(now=Date.parse('2027-02-01T12:00:00.000Z')){
 const timers=new Map(),listeners=new Map();
 return {Date:class extends Date{static now(){return now;}},visibilityState:'visible',defaultView:{addEventListener(key,fn){listeners.set(key,fn);},removeEventListener(key){listeners.delete(key);},
  setTimeout(fn,ms){timers.set(fn,ms);return fn;},clearTimeout(fn){timers.delete(fn);}
 },addEventListener(key,fn){listeners.set(key,fn);},removeEventListener(key){listeners.delete(key);},
 emit(name){listeners.get(name)();},
 change(state){this.visibilityState=state;listeners.get('visibilitychange')();},
 fire(ms){const timer=[...timers].find(pair=>pair[1]===ms);assert.ok(timer,'scheduled '+ms);timers.delete(timer[0]);timer[0]();}};
}
test('only an active helper gets private membership access; staff do not see helper identities',()=>{
 const html=membership=>renderToStaticMarkup(React.createElement(component().MemberSelfWorkspace,{client:{},session:{membership}}));
 assert.match(html(session.membership),/My memberships/);
 for(const change of [{role:'owner'},{role:'admin'},{role:'staff'},{role:'viewer'},{status:'inactive'}])
  assert.doesNotMatch(html({...session.membership,...change}),/Check-in desk/);
 assert.equal(accessView(()=>{}, {access:{...access,role:'staff'}}).html(),'');
});
test('an access write identifies both the enrollment version and the reviewed account',()=>{
 const data={canAssign:true,helpers:[helper]};
 const cmd=accessCommand(access,term,data,helper,'Initial request');
 assert.equal(cmd.path,'/membership/enrollments/'+enrollmentId+'/access');
 assert.deepEqual(cmd.body,{requestId:cmd.body.requestId,identityId,assigned:true,expectedVersion:0,expectedTermVersion:2,reason:'Initial request'});
 for(const change of [{role:'staff'},{writable:false},{admin:false}])assert.throws(()=>accessCommand({...access,...change},term,data,helper,'Requested'));
 assert.throws(()=>accessCommand(access,term,{...data,canAssign:false},helper,'Requested'));
 assert.throws(()=>accessCommand(access,term,{...data,helpers:[helper,{...assigned,identityId:randomUUID()}]},helper,'Requested'));
 assert.throws(()=>accessCommand(access,term,data,helper,'🎁x'));
 const revoke=accessCommand(access,{...term,access:false},{canAssign:false,helpers:[assigned]},assigned,'Access expired');
 assert.equal(revoke.body.assigned,false);assert.equal(revoke.body.expectedVersion,1);
});
test('revocation stays available on expired terms and another grant cannot silently replace the first',async()=>{
 const h=accessView(()=>({helpers:[assigned,{...helper,identityId:randomUUID()}],canAssign:false}),{enrollment:{...term,access:false}});
 await h.mount();assert.match(h.html(),/Revoke access/);assert.doesNotMatch(h.html(),/>Grant access</);h.click('Revoke access');
 assert.ok(h.html().includes(partyId)&&h.html().includes(identityId));assert.match(h.html(),/Confirm revocation/);
});
test('private requests carry only reviewed versions, no CRM identity, admin text or implicit renewal',async()=>{
 const cmd=requestCommand(row);
 assert.equal(cmd.path,base+'/'+enrollmentId+'/renewal-request');assert.deepEqual(cmd.body,{requestId:cmd.body.requestId,assignmentVersion:1,
  expectedTermVersion:2,expectedRequestVersion:0,requested:true});
 const dirty=list({...row,identityId,partyId,partyName:'Person one',reason:'Hidden reason'});
 assert.deepEqual(await createMemberSelfApi({request:async()=>dirty}).list(),list(row));
 assert.throws(()=>requestCommand({...row,renewable:false}));
 assert.equal(requestCommand({...requested,renewable:false}).body.requested,false);
 const h=shell(()=>dirty);await h.mount();assert.ok(!h.html().includes(partyId));assert.doesNotMatch(h.html(),/Person one|Hidden reason/);
});
test('foreign versions, inactive coverage, duplicate rows and malformed receipts cannot authorize actions',async()=>{
 for(const data of [list(row,row),list({...row,endsOn:'2027-01-31'}),list({...row,startsOn:'2027-02-30'}),list({...row,requested:true}),list({...row,assignmentVersion:0})]){
  await assert.rejects(createMemberSelfApi({request:async()=>data}).list());
 }
 const cmd=requestCommand(row);
 for(const patch of [{requestId:randomUUID()},{enrollmentId:randomUUID()},{requested:false},{requestVersion:9},{replayed:1}]){
  await assert.rejects(createMemberSelfApi({request:async()=>receipt(cmd.body,patch)}).save(cmd));
 }
});
test('a membership in its grace period stays listed and says so; past it the reply is refused',async()=>{
 const grace={...row,endsOn:'2027-01-31',graceDays:1};
 assert.deepEqual(await createMemberSelfApi({request:async()=>list(grace)}).list(),list(grace));
 for(const graceDays of [undefined,-1,91,1.5])
  await assert.rejects(createMemberSelfApi({request:async()=>list({...row,graceDays})}).list());
 const h=shell(()=>list(grace));await h.mount();assert.match(h.html(),/In grace period/);
 const active=shell(()=>list(row));await active.mount();assert.doesNotMatch(active.html(),/grace period/i);
});
test('lost private request retry survives dismissal with exact body and fresh list verification',async()=>{
 const h=shell((path,{body},n)=>[list(row),null,body&&receipt(body,{replayed:true}),list(requested)][n-1]||fail(503));
 await h.mount();h.click('Request renewal');await h.submit();assert.match(h.html(),/Save unconfirmed/);h.click('Keep for retry');
 assert.ok(find(h.tree(),n=>n.props.children==='Check-in desk').props.disabled);
 h.click('Resume save');await h.submit();await tick();assert.equal(h.calls[1].body,h.calls[2].body);
 assert.match(h.html(),/Renewal requested/);assert.match(h.html(),/Withdraw request/);
});
test('window blur and visibility changes immediately clear plan and dialog, obsolete responses do not repopulate them',async()=>{
 for(const blur of [true,false]){
  let finish;const page=visibility();
  const h=shell((path,options,n)=>n===1?list(row):n===2?new Promise(done=>{finish=done;}):list(),page);
  const cleanup=await h.mount();h.click('Request renewal');page.fire(30000);
  if(blur)page.emit('blur');else page.change('hidden');
  assert.doesNotMatch(h.html(),/Supporters|Confirm request/);assert.ok(h.calls[1].signal.aborted);
  if(blur)page.emit('focus');else page.change('visible');
  await tick();finish(list(row));await tick();assert.match(h.html(),/No active memberships/);cleanup();
 }
});
test('quiet checks close stale confirmation after staff renewal and hide revoked membership',async()=>{
 const page=visibility();const h=shell((path,o,n)=>n===1?list(requested):n===2?list({...row,version:3}):list(),page);
 await h.mount();h.click('Withdraw request');page.fire(30000);await tick();
 assert.doesNotMatch(h.html(),/Confirm withdrawal|Renewal requested/);assert.match(h.html(),/Request renewal/);
 page.fire(30000);await tick();assert.doesNotMatch(h.html(),/Supporters|Request renewal/);
});
test('timed out access checks hide prior data and prevent a late read from restoring it',async()=>{
 const page=visibility();let finish;const h=shell((path,o,n)=>n===1?list(row):new Promise(done=>{finish=done;}),page);
 await h.mount();page.fire(30000);page.fire(8000);assert.doesNotMatch(h.html(),/Supporters/);
 finish(list(row));await tick();assert.doesNotMatch(h.html(),/Supporters/);assert.match(h.html(),/Refresh memberships/);
});
test('a regrant during a blurred, pending write cannot recover a request for the old assignment',async()=>{
 let finish;const page=visibility();
 const h=shell((p,o,n)=>n===1?list(row):n===2?new Promise(done=>{finish=done;}):list({...row,assignmentVersion:3}),page);
 await h.mount();h.click('Request renewal');const save=h.submit();page.emit('blur');assert.doesNotMatch(h.html(),/Supporters/);
 page.emit('focus');await tick();finish(receipt(h.calls[1].body));await save;assert.doesNotMatch(h.html(),/Resume save|Retry save|Renewal requested/);
});

test('a local UTC rollover clears active dates before waiting for a fresh server day',async()=>{
 const page=visibility(Date.parse('2027-02-01T23:59:59.750Z'));
 let finish;
 const h=shell((path,o,n)=>n===1?list(row):new Promise(done=>{finish=done;}),page);
 await h.mount();h.click('Request renewal');page.fire(250);
 assert.doesNotMatch(h.html(),/Supporters|Confirm request/);
 finish({asOf:'2027-02-02',enrollments:[]});await tick();assert.match(h.html(),/No active memberships/);
});
test('an uncertain grant locks the parent until an exact retry confirms access',async()=>{
 const locks=[];let reset=0;
 const h=accessView((path,{body},n)=>n===1?{canAssign:true,helpers:[helper]}:n===2?fail(503):n===3?
  {requestId:body.requestId,identityId,enrollmentId,assigned:true,version:1,replayed:true}:{canAssign:true,helpers:[assigned]},
  {onRecovery:flag=>locks.push(flag),onReset:()=>{reset++;}});
 await h.mount();h.click('Grant access');
 find(h.tree(),n=>n.props.name==='reason').props.onChange({target:{value:'Verified account'}});
 await h.submit();assert.match(h.html(),/Save unconfirmed/);h.click('Keep for retry');assert.equal(locks.at(-1),true);
 h.click('Resume save');await h.submit();await tick();assert.equal(h.calls[1].body,h.calls[2].body);
 assert.match(h.html(),/Revoke access/);assert.equal(locks.at(-1),false);assert.equal(reset,1);
});
test('members can withdraw an existing request after plan retirement without creating another',async()=>{
 const old={...requested,renewable:false},fresh={...old,requestVersion:2,requested:false};
 const h=shell((path,{body},n)=>n===1?list(old):n===2?receipt(body):list(fresh));
 await h.mount();h.click('Withdraw request');await h.submit();await tick();
 assert.equal(h.calls[1].body.requested,false);assert.equal(h.calls[1].body.expectedRequestVersion,1);
 assert.doesNotMatch(h.html(),/Request renewal|Withdraw request|Renewal requested/);
});
test('after a 409 a manual refresh shows only the new term, with no stale request on it',async()=>{
 const h=shell((path,o,n)=>n===1?list(requested):n===2?fail(409):list({...row,version:3}));
 await h.mount();h.click('Withdraw request');await h.submit();
 assert.match(h.html(),/changed/);assert.doesNotMatch(h.html(),/Supporters|Renewal requested|private message/);
 await h.click('Refresh memberships');assert.match(h.html(),/Request renewal/);
});
// A request waiting for the person to confirm their sign-in has not failed: hide the names, keep waiting.
const held=reply=>{let release,calls=0;const signals=[],client={awaitingSignIn:()=>Boolean(release),
 request:(path,options)=>{signals.push(options?.signal);const value=reply(++calls,path,options);
  return value===undefined?new Promise(done=>{release=answer=>{release=undefined;done(answer);};}):Promise.resolve(value);}};
 return {client,signals,release:value=>release(value)};};
test('a membership check or request waiting for the sign-in confirmation is not given up on',async()=>{
 const page=visibility(),wait=held(n=>n===1?list(row):undefined);
 const h=setup('MemberSession',()=>{},{client:wait.client},page);await h.mount();
 page.fire(30000);page.fire(8000);await tick();
 assert.equal(wait.signals[1].aborted,false);assert.doesNotMatch(h.html(),/Supporters|Could not verify|Refresh memberships to recover/);
 wait.release(list(row));await tick();assert.match(h.html(),/Supporters/);
 h.click('Request renewal');const saving=h.submit();page.fire(8000);await tick();
 assert.equal(wait.signals[2].aborted,false);assert.doesNotMatch(h.html(),/Could not verify/);
 wait.release(list(row));await tick();
});
test('a renewal request not sent because confirmation was cancelled is not kept as unconfirmed',async()=>{
 const h=shell((path,o,n)=>n===1?list(row):declined());
 await h.mount();h.click('Request renewal');await h.submit();saysNotSent(h.html());
 const lost=shell((path,o,n)=>n===1?list(row):n===2?fail(503):declined());
 await lost.mount();lost.click('Request renewal');await lost.submit();await lost.submit();saysStillUnconfirmed(lost.html());
});
test('a grant not sent because confirmation was cancelled releases the enrollment and is not called unconfirmed',async()=>{
 const locks=[];
 const open=async reply=>{const h=accessView((path,o,n)=>n===1?{canAssign:true,helpers:[helper]}:reply(n),{onRecovery:flag=>locks.push(flag)});
  await h.mount();h.click('Grant access');find(h.tree(),n=>n.props.name==='reason').props.onChange({target:{value:'Verified account'}});
  await h.submit();return h;};
 saysNotSent((await open(declined)).html());assert.equal(locks.at(-1),false);
 const lost=await open(n=>n===2?fail(503):declined());await lost.submit();
 saysStillUnconfirmed(lost.html());assert.equal(locks.at(-1),true);
});
