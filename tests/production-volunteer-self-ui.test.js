import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createSelfApi,grantCommand,selfCommand,verifySelfSave} from '../src/production/VolunteerSelfApi.js';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';

function component(react=React,page){
 const entry=fileURLToPath(new URL('../src/production/VolunteerSelf.jsx',import.meta.url));
 const result=buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports','document',result.outputFiles[0].text)(id=>{assert.equal(id,'react');return react===React?react:{...react,useContext:context=>context._currentValue};},module,module.exports,page);
 return module.exports;
}
const opportunityId=randomUUID(),shiftId=randomUUID(),signupId=randomUUID(),identityId=randomUUID(),partyId=randomUUID();
const opportunity={opportunityId,name:'Library weekend',location:'Town hall',assignmentVersion:1};
const shift={shiftId,name:'Setup',startsAt:'2099-12-01T10:00:00.000Z',endsAt:'2099-12-01T14:00:00.000Z',capacity:1,available:1,signup:null,reminderDue:false,leadMinutes:null};
const assigned={...shift,available:0,signup:{signupId,status:'confirmed',version:1}};
const helper={identityId,displayName:'Local helper',assigned:false,version:0,partyId:null,partyName:null};
const person={partyId,displayName:'Lee Avery'};
const grant={...helper,assigned:true,version:1,partyId,partyName:person.displayName};
const session={membership:{membershipId:randomUUID(),role:'helper',status:'active'},identity:{identityId}};
const preference={enabled:false,version:0};
const opportunities={opportunities:[{...opportunity,reminderCount:0,nextReminderAt:null}]};
const detail={opportunity,preference,shifts:[assigned]},base='/volunteer-self/opportunities';
const access={admin:true,write:true};
const open={...opportunity,status:'open'},closed={...opportunity,status:'closed'};
const fail=status=>{throw Object.assign(new Error('private message'),{status});};
const receipt=(body,patch={})=>({requestId:body.requestId,opportunityId,shiftId,signupId,status:'confirmed',replayed:false,...patch});
const render=(name,props)=>renderToStaticMarkup(React.createElement(component()[name],props));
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
  useRef(v){return state[i++]??={current:v};},useEffect(fn){effects.push(fn);},useMemo(fn){return fn();}},page)[name];
 const client={request:async(path,options)=>{calls.push({path,...options});return reply(calls.length,options);}};
 const tree=()=>{i=0;effects.length=0;return Component({session,client,memberships:[],...props});};
 const click=label=>{
  const el=find(tree(),n=>n.type==='button'&&(n.props.children===label||n.props['aria-label']===label));
  assert.ok(el,label);assert.ok(!el.props.disabled);return el.props.onClick();
 };
 const mount=async()=>{tree();effects[0]();await new Promise(done=>setImmediate(done));};
 return {calls,tree,click,mount,html:()=>renderToStaticMarkup(tree()),submit:()=>find(tree(),n=>n.type==='form').props.onSubmit({preventDefault(){}})};
}

const tick=()=>new Promise(done=>setImmediate(done));
function visibility(){
 const timers=new Map(),listeners=new Map();
 return {visibilityState:'visible',defaultView:{addEventListener(key,fn){listeners.set(key,fn);},removeEventListener(key){listeners.delete(key);},
  setTimeout(fn,ms){timers.set(fn,ms);return fn;},clearTimeout(fn){timers.delete(fn);}
 },addEventListener(key,fn){listeners.set(key,fn);},removeEventListener(key){listeners.delete(key);},
 emit(name){listeners.get(name)();},
 change(state){this.visibilityState=state;listeners.get('visibilitychange')();},
 run(ms){const entry=[...timers].find(pair=>pair[1]===ms);assert.ok(entry,'scheduled '+ms);timers.delete(entry[0]);entry[0]();}};
}

test('only active helpers get self-service and only administrators manage access',()=>{
 assert.match(render('VolunteerSelfWorkspace',{session,client:{}}),/My volunteer shifts/);
 for(const role of ['owner','admin','staff','viewer'])assert.doesNotMatch(render('VolunteerSelfWorkspace',{
  session:{membership:{role,status:'active'}},client:{}}),/Check-in desk/);
 assert.equal(render('VolunteerSelfAccess',{access:{admin:false},opportunity:open,client:{}}),'');
 assert.match(render('VolunteerSelfAccess',{access,opportunity:open,client:{}}),/Manage volunteer access/);
});
test('a management command binds an explicit helper and selected CRM person with a reason and version',()=>{
 const create=grantCommand(open,helper,person,' First shift ');
 assert.equal(create.path,'/volunteer/opportunities/'+opportunityId+'/access');
 assert.deepEqual(create.body,{requestId:create.body.requestId,identityId,partyId,expectedVersion:0,assigned:true,reason:'First shift'});
 assert.throws(()=>grantCommand(open,helper,null,'First shift'));
 assert.throws(()=>grantCommand(open,helper,person,' '));
 assert.throws(()=>grantCommand(closed,helper,person,'First shift'));
 const revoke=grantCommand(closed,grant,{partyId:randomUUID()},'Shift ended');
 assert.equal(revoke.body.assigned,false);assert.equal(revoke.body.partyId,partyId);assert.equal(revoke.body.expectedVersion,1);
});
test('a closed opportunity preserves revocation and IDs but cannot issue grants',async()=>{
 const h=setup('VolunteerSelfAccess',n=>n===1?{helpers:[{...helper,identityId:randomUUID()},grant]}:fail(403),{access,opportunity:closed});
 await h.click('Manage volunteer access');
 assert.ok(h.html().includes(partyId)&&h.html().includes(identityId));assert.match(h.html(),/Revoke access/);assert.doesNotMatch(h.html(),/>Grant access</);
 await h.click('Refresh access');assert.match(h.html(),/Sign out and sign in again/);assert.doesNotMatch(h.html(),/Lee Avery|Local helper|private message/);
});
test('self-service calls contain no party, helper or promotion identity and use distinct assignment and signup versions',()=>{
 const reserve=selfCommand(opportunity,shift,'');
 assert.equal(reserve.path,base+'/'+opportunityId+'/shifts/'+shiftId+'/signup');
 assert.deepEqual(reserve.body,{requestId:reserve.body.requestId,assignmentVersion:1});
 const cancel=selfCommand(opportunity,{...assigned,signup:{...assigned.signup,version:4}},'Plans changed');
 assert.equal(cancel.path,base+'/'+opportunityId+'/shifts/'+shiftId+'/signups/'+signupId+'/cancel');
 assert.deepEqual(cancel.body,{requestId:cancel.body.requestId,assignmentVersion:1,expectedVersion:4,reason:'Plans changed'});
 assert.throws(()=>selfCommand(opportunity,assigned,' '));
 assert.throws(()=>selfCommand(opportunity,{...shift,startsAt:'2020-01-01T10:00:00.000Z'},''));
});
test('only minimal assignment data reaches the helper, including waitlist choice and no other names',async()=>{
 const extras={description:'Hidden note',partyId,history:[person]};
 const dirty={preference,opportunity:{...opportunity,...extras},shifts:[{...assigned,...extras,signup:{...assigned.signup,...extras}}]};
 const paths=[];
 const api=createSelfApi({request:async path=>{paths.push(path);return path===base?{opportunities:[{...dirty.opportunity,reminderCount:0,nextReminderAt:null}]}:dirty;}});
 assert.deepEqual(await api.list(),opportunities.opportunities);
 assert.deepEqual(await api.detail(opportunity),detail);
 assert.equal(paths[1],base+'/'+opportunityId+'?assignmentVersion=1');
 const h=setup('SelfSession',n=>n===1?opportunities:{...dirty,shifts:[{...shift,...extras,available:0}]});
 await h.mount();await h.click('Open '+opportunity.name);
 assert.match(h.html(),/Join waitlist/);assert.doesNotMatch(h.html(),/Hidden note|Lee Avery|Find a person/);assert.ok(!h.html().includes(partyId));
 assert.equal(h.calls.length,2);
});
test('foreign assignments, invalid shift totals and ambiguous receipts fail closed',async()=>{
 for(const patch of [{opportunity:{...opportunity,assignmentVersion:2}},{opportunity:{...opportunity,opportunityId:randomUUID()}},
  {shifts:[assigned,assigned]},{shifts:[{...shift,available:2}]},{shifts:[{...assigned,signup:{...assigned.signup,status:'cancelled'}}]}]){
  await assert.rejects(createSelfApi({request:async()=>({...detail,...patch})}).detail(opportunity));
 }
 const cmd=selfCommand(opportunity,assigned,'Plans changed');
 for(const patch of [{status:'confirmed'},{signupId:randomUUID()},{shiftId:randomUUID()},{opportunityId:randomUUID()},{requestId:randomUUID()}]){
  await assert.rejects(createSelfApi({request:async()=>receipt(cmd.body,{status:'cancelled',...patch})}).save(cmd));
 }
});
test('a waitlist replay after promotion shows current status, and cancellation verification does not erase a newer signup',()=>{
 const reserve=selfCommand(opportunity,shift,'');
 assert.match(verifySelfSave(detail,reserve,receipt(reserve.body,{status:'waitlisted',replayed:true})),/confirmed/i);
 const cancel=selfCommand(opportunity,assigned,'Plans changed');
 const prior=receipt(cancel.body,{status:'cancelled',replayed:true});
 assert.throws(()=>verifySelfSave(detail,cancel,prior));
 assert.match(verifySelfSave({...detail,shifts:[{...assigned,signup:{...assigned.signup,signupId:randomUUID()}}]},cancel,prior),/newer/i);
});
test('hidden and blurred pages immediately remove private shifts and ignore stale replies on reassignment',async()=>{
 for(const blur of [true,false]){
  const page=visibility();let finish;const pending=new Promise(done=>{finish=done;});
  const h=setup('SelfSession',n=>n===1?opportunities:n===2?detail:n===3?pending:fail(409),{},page);
  await h.mount();await h.click('Open '+opportunity.name);h.click('Cancel signup');assert.match(h.html(),/Confirm cancellation/);
  page.run(30000);
  if(blur)page.emit('blur');else page.change('hidden');
  assert.ok(h.calls[2].signal.aborted);assert.doesNotMatch(h.html(),/Town hall|Confirm cancellation|Library weekend/);
  if(blur)page.emit('focus');else page.change('visible');
  await tick();finish(detail);await tick();
  assert.match(h.html(),/role="alert"/);assert.doesNotMatch(h.html(),/Town hall|Library weekend|private message/);
 }
});
test('expired access or stalled reads clear both the list and the shift detail',async()=>{
 for(const list of [true,false])for(const timeout of [true,false]){
  const page=visibility();
  const h=setup('SelfSession',n=>n===1?opportunities:n===2&&!list?detail:timeout?new Promise(()=>{}):fail(404),{},page);
  await h.mount();if(!list)await h.click('Open '+opportunity.name);
  page.run(30000);if(timeout)page.run(8000);await tick();
  assert.doesNotMatch(h.html(),/Town hall|Library weekend|Cancel signup/);assert.match(h.html(),/Refresh opportunities/);
 }
});
test('interrupted self-cancellation retries only the exact command',async()=>{
 const saved=[];
 const h=setup('SelfDialog',(n,{body})=>n===1?fail(0):receipt(body,{status:'cancelled',replayed:true}),
  {opportunity,shift:assigned,onSaved:(cmd,result)=>saved.push(result)});
 find(h.tree(),n=>n.props.name==='reason').props.onChange({target:{value:'Plans changed'}});
 await h.submit();assert.match(h.html(),/Save unconfirmed/);
 await h.submit();assert.equal(h.calls[1].body,h.calls[0].body);assert.equal(saved[0].replayed,true);
});
test('leaving for the check-in desk, sign out, or switching tenant aborts old data',async()=>{
 for(const mode of ['Check-in desk','Sign out','switch']){
  let finish,left=false;const pending=new Promise(done=>{finish=done;});
  const leave=()=>{left=true;};
  const next={membershipId:randomUUID(),tenantName:'Other org'};
  const h=setup('SelfSession',n=>n===1?opportunities:pending,{memberships:[session.membership,next],onCheckIn:leave,onSignOut:leave,onSwitchTenant:leave});
  await h.mount();const loading=h.click('Open '+opportunity.name);
  if(mode==='switch')find(h.tree(),n=>n.type==='select').props.onChange({target:{value:next.membershipId}});else h.click(mode);
  finish(detail);await loading;assert.ok(left&&h.calls[1].signal.aborted);
  assert.doesNotMatch(h.html(),/Town hall|Library weekend/);
 }
});

test('an interrupted grant retries exactly and verifies both identities after a fresh read',async()=>{
 for(const moved of [false,true]){
  const second={...grant,partyId:moved?randomUUID():partyId};
  const h=setup('VolunteerSelfAccess',n=>({helpers:n===1?[helper]:[second]}),{access,opportunity:open});
  await h.click('Manage volunteer access');h.click('Grant access');
  const {client,...props}=find(h.tree(),n=>n.type.name==='SelfDialog').props;
  const modal=setup('SelfDialog',(n,{body})=>n===1?fail(0):{
   requestId:body.requestId,opportunityId,identityId,assigned:true,version:1,replayed:true
  },props);
  find(modal.tree(),n=>n.type.name==='PeopleSearch').props.choose(person);
  find(modal.tree(),n=>n.props.name==='reason').props.onChange({target:{value:'Scheduled activity'}});
  await modal.submit();assert.match(modal.html(),/Retry save/);
  await modal.submit();await tick();assert.equal(modal.calls[1].body,modal.calls[0].body);
  if(moved){assert.match(h.html(),/Change accepted/);assert.doesNotMatch(h.html(),/Access granted/);}
  else{assert.match(h.html(),/Access granted/);assert.ok(h.html().includes(partyId));}
 }
});
test('blur during cancellation suspends the request; only the original assignment can recover when visible',async()=>{
 for(const revoked of [true,false]){
  const page=visibility();
  const h=setup('SelfSession',n=>n===1?opportunities:n===2?detail:revoked?fail(404):{opportunity,preference,shifts:[shift]}, {},page);
  await h.mount();await h.click('Open '+opportunity.name);h.click('Cancel signup');
  const props=()=>find(h.tree(),n=>n.type.name==='SelfDialog').props;
  const {client,...options}=props();
  let finish;
  const modal=setup('SelfDialog',()=>new Promise(resolve=>{finish=resolve;}),options);
  find(modal.tree(),n=>n.props.name==='reason').props.onChange({target:{value:'Schedule change'}});
  const saving=modal.submit(),request=modal.calls[0];
  page.emit('blur');assert.equal(request.signal.aborted,true);assert.doesNotMatch(h.html(),/Setup|Town hall|Schedule change|Resume save/);
  finish(receipt(request.body,{status:'cancelled'}));await saving;page.emit('focus');await tick();
  if(revoked){
   assert.doesNotMatch(h.html(),/Resume save|Schedule change|Setup/);assert.match(h.html(),/Access to this opportunity ended/);
  }else{
   find(h.tree(),n=>n.type.name==='ResumeSave').props.onClick();
   const {client,...resume}=props();assert.equal(resume.shift.signup.signupId,signupId);
   const retry=setup('SelfDialog',(n,{body})=>receipt(body,{replayed:true,status:'cancelled'}),resume);
   await retry.submit();await tick();assert.equal(retry.calls[0].body,request.body);assert.match(h.html(),/Signup cancelled/);
  }
 }
});
test('a refreshed reservation closes a stale cancellation dialog without changing it to a new signup',async()=>{
 const page=visibility();
 const h=setup('SelfSession',n=>n===1?opportunities:n===2?detail:{opportunity,preference,shifts:[shift]}, {},page);
 await h.mount();await h.click('Open '+opportunity.name);h.click('Cancel signup');
 page.run(30000);await tick();
 assert.doesNotMatch(h.html(),/Confirm cancellation|Confirm signup/);assert.match(h.html(),/>Sign up</);
});

test('a quiet update drops an obsolete success notice when promoted, cancelled, or no longer upcoming',async()=>{
 for(const final of [detail,{opportunity,preference,shifts:[shift]},{opportunity,preference,shifts:[]}]){
  const waiting={opportunity,preference,shifts:[{...assigned,signup:{...assigned.signup,status:'waitlisted'}}]};
  const page=visibility();
  const h=setup('SelfSession',n=>n===1?opportunities:n===2?{opportunity,preference,shifts:[shift]}:n===3?waiting:final,{},page);
  await h.mount();await h.click('Open '+opportunity.name);h.click('Sign up');
  const modal=find(h.tree(),n=>n.type.name==='SelfDialog');
  const command=selfCommand(opportunity,shift,'');
  await modal.props.onSaved(command,receipt(command.body,{status:'waitlisted'}));
  assert.match(h.html(),/You joined the waitlist/);
  page.run(30000);await tick();assert.doesNotMatch(h.html(),/You joined the waitlist|Waitlisted/);
 }
});
test('the check-in desk stays locked during failed and outstanding rechecks of an unconfirmed save',async()=>{
 const page=visibility();let finish;
 const delayed=new Promise(done=>{finish=done;});
 const h=setup('SelfSession',n=>n===1?opportunities:n===2?detail:n===3?fail(503):delayed,{},page);
 await h.mount();await h.click('Open '+opportunity.name);h.click('Cancel signup');
 const {client,...props}=find(h.tree(),n=>n.type.name==='SelfDialog').props;
 const modal=setup('SelfDialog',()=>fail(503),props);
 find(modal.tree(),n=>n.props.name==='reason').props.onChange({target:{value:'Schedule change'}});
 await modal.submit();modal.click('Keep for retry');
 const desk=()=>find(h.tree(),n=>n.type==='button'&&n.props.children==='Check-in desk');
 assert.ok(desk().props.disabled);page.run(30000);await tick();assert.match(h.html(),/Recheck access/);
 assert.ok(desk().props.disabled);const loading=h.click('Recheck access');assert.ok(desk().props.disabled);
 finish(detail);await loading;assert.ok(desk().props.disabled);assert.match(h.html(),/Resume save/);
});
// A request waiting for the person to confirm their sign-in has not failed: hide the names, keep waiting.
const held=reply=>{let release,calls=0;const signals=[],client={awaitingSignIn:()=>Boolean(release),
 request:(path,options)=>{signals.push(options?.signal);const value=reply(++calls,path,options);
  return value===undefined?new Promise(done=>{release=answer=>{release=undefined;done(answer);};}):Promise.resolve(value);}};
 return {client,signals,release:value=>release(value)};};
test('a shift check waiting for the sign-in confirmation hides them and loads when it is confirmed',async()=>{
 const page=visibility(),wait=held(n=>n===1?opportunities:undefined);
 const h=setup('SelfSession',()=>{},{client:wait.client},page);await h.mount();
 page.run(30000);page.run(8000);await tick();
 assert.equal(wait.signals[1].aborted,false);assert.doesNotMatch(h.html(),/Town hall|Could not verify/);
 wait.release(opportunities);await tick();assert.match(h.html(),/Town hall/);
});
test('a signup change not sent because confirmation was cancelled is released and is not called unconfirmed',async()=>{
 const pendingWrite={current:null};
 const open=reply=>{const h=setup('SelfDialog',reply,{opportunity,shift:assigned,pendingWrite,onSaved(){}});
  find(h.tree(),n=>n.props.name==='reason').props.onChange({target:{value:'Plans changed'}});return h;};
 const h=open(declined);await h.submit();saysNotSent(h.html());assert.equal(pendingWrite.current,null);
 const lost=open(n=>n===1?fail(0):declined());
 await lost.submit();await lost.submit();saysStillUnconfirmed(lost.html());assert.ok(pendingWrite.current);
});
