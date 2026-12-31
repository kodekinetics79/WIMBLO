import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createHelperApi,accessCommand,scanCommand} from '../src/production/EventHelperApi.js';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';

function component(react=React,page){
 const entry=fileURLToPath(new URL('../src/production/EventHelpers.jsx',import.meta.url));
 const result=buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports','document',result.outputFiles[0].text)(id=>{assert.equal(id,'react');return react;},module,module.exports,page);
 return module.exports;
}
const eventId=randomUUID(),identityId=randomUUID(),registrationId=randomUUID();
const event={eventId,name:'Library weekend',location:'Town hall',startsAt:'2026-12-01T10:00:00.000Z',endsAt:'2026-12-01T14:00:00.000Z',assignmentVersion:1};
const helper={identityId,displayName:'Local helper',assigned:false,version:0};
const person={registrationId,displayName:'Avery Blake',ticketName:'Afternoon',status:'confirmed',version:2};
const session={membership:{membershipId:randomUUID(),role:'helper',status:'active'},identity:{identityId}};
const roster={event,attendees:[person]};
const fail=status=>{throw Object.assign(new Error('private message'),{status});};
const receipt=(body,patch={})=>({requestId:body.requestId,eventId,registrationId,alreadyCheckedIn:false,replayed:false,...patch});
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

test('only helpers can open the minimal workspace and only administrators can manage access',()=>{
 const props={session,client:{},memberships:[session.membership,{membershipId:randomUUID(),tenantName:'Second'}]};
 const html=render('HelperWorkspace',props);
 assert.match(html,/Event check-in/);assert.match(html,/Sign out/);assert.match(html,/Organization/);
 assert.doesNotMatch(html,/CRM|<h1>Welcome|People &amp; organizations|Manage helpers/);
 for(const role of ['owner','admin','staff','viewer'])assert.doesNotMatch(render('HelperWorkspace',{...props,session:{membership:{role}}}),/Refresh events/);
 assert.equal(render('EventHelperAccess',{...props,event,access:{admin:false}}),'');
 assert.match(render('EventHelperAccess',{...props,event,access:{admin:true}}),/Manage helpers/);
});
test('a grant and revocation bind the helper and expected version with a printable reason',()=>{
 const open={...event,status:'open'},closed={...event,status:'closed'};
 const grant=accessCommand(open,helper,'  Registration desk  ');
 assert.equal(grant.path,'/events/'+eventId+'/helpers');
 assert.deepEqual(grant.body,{requestId:grant.body.requestId,identityId,expectedVersion:0,assigned:true,reason:'Registration desk'});
 for(const reason of ['x',' '.repeat(5),'bad\nline','x'.repeat(501)])assert.throws(()=>accessCommand(open,helper,reason));
 assert.throws(()=>accessCommand(closed,helper,'New request'));
 const revoke=accessCommand(closed,{...helper,version:1,assigned:true},'Shift finished');
 assert.equal(revoke.body.assigned,false);assert.equal(revoke.body.expectedVersion,1);
});
test('helper roster binds the current event and assignment and keeps only minimal fields',async()=>{
 const calls=[];
 const api=createHelperApi({request:async path=>{calls.push(path);return {event:{...event,capacity:99},attendees:[{...person,partyId:randomUUID(),email:'hidden@example.test'}]};}});
 assert.deepEqual(await api.roster(event),roster);
 assert.equal(calls[0],'/event-checkin/events/'+eventId+'?assignmentVersion=1');
 for(const data of [{event:{...event,eventId:randomUUID()},attendees:[]},{event:{...event,assignmentVersion:3},attendees:[]},
  {event,attendees:[person,person]},{event,attendees:[{...person,status:'waitlisted'}]},{event,attendees:[{...person,status:'cancelled'}]}]){
  await assert.rejects(createHelperApi({request:async()=>data}).roster(event));
 }
});
test('helper check-in uses a dedicated route and rejects an unrelated receipt',async()=>{
 const command=scanCommand(event,person);
 assert.equal(command.path,'/event-checkin/events/'+eventId+'/registrations/'+registrationId+'/check-in');
 assert.deepEqual(command.body,{requestId:command.body.requestId,expectedVersion:2,assignmentVersion:1});
 for(const patch of [{requestId:randomUUID()},{eventId:randomUUID()},{registrationId:randomUUID()},{alreadyCheckedIn:null}]){
  await assert.rejects(createHelperApi({request:async()=>receipt(command.body,patch)}).save(command));
 }
});
test('owner access list clears on error, and closed events allow revocation only',async()=>{
 const h=setup('EventHelperAccess',n=>n===1?{helpers:[helper,{...helper,displayName:'Assigned helper',assigned:true,identityId:randomUUID(),version:1}]}:fail(403),
  {event:{...event,status:'closed'},access:{admin:true}});
 await h.click('Manage helpers');assert.match(h.html(),/Revoke access/);assert.doesNotMatch(h.html(),/Assign helper/);
 await h.click('Refresh helpers');assert.match(h.html(),/role="alert"/);assert.doesNotMatch(h.html(),/Local helper|Assigned helper|private message/);
});
test('a helper roster is removed immediately on refresh, including after permission loss or stale re-assignment',async()=>{
 for(const status of [403,404,409]){
  const h=setup('HelperSession',n=>n===1?{events:[event]}:n===2?roster:fail(status));
  await h.mount();await h.click('Open '+event.name);assert.match(h.html(),/Avery Blake/);
  const row=find(h.tree(),n=>n.type.name==='HelperRoster');
  const nested=setup('HelperRoster',()=>{},row.props);
  const refresh=nested.click('Refresh roster');assert.doesNotMatch(h.html(),/Avery Blake/);await refresh;
  assert.doesNotMatch(h.html(),/Avery Blake|Library weekend|private message/);assert.match(h.html(),/Refresh events/);
 }
});
test('late responses cannot restore a roster after workspace switch or sign out',async()=>{
 for(const switchOrg of [true,false]){
  let resolve,switched;
  const delayed=new Promise(done=>{resolve=done;});
  const next={membershipId:randomUUID(),tenantName:'Other workspace'};
  const h=setup('HelperSession',n=>n===1?{events:[event]}:delayed,{memberships:[session.membership,next],
   onSwitchTenant:value=>{switched=value;},onSignOut:()=>{switched='out';}});
  await h.mount();const pending=h.click('Open '+event.name);
  if(switchOrg)find(h.tree(),n=>n.type==='select').props.onChange({target:{value:next.membershipId}});
  else h.click('Sign out');
  resolve(roster);await pending;
  assert.equal(switched,switchOrg?next.membershipId:'out');assert.ok(h.calls[1].signal.aborted);assert.doesNotMatch(h.html(),/Avery Blake/);
 }
});
test('same-name attendees are distinguishable by registration ID and filtered by name or ID',()=>{
 const second={...person,registrationId:randomUUID(),status:'checked_in'};
 const data={event,attendees:[person,second]};
 const html=render('HelperRoster',{data});
 assert.ok(html.includes(registrationId)&&html.includes(second.registrationId));assert.match(html,/Check in again/);
 const h=setup('HelperRoster',()=>{},{data});
 const filter=value=>find(h.tree(),n=>n.type==='input').props.onChange({target:{value}});
 filter(second.registrationId);assert.ok(h.html().includes(second.registrationId)&&!h.html().includes(registrationId));
 filter('AVERY');assert.ok(h.html().includes(registrationId));filter('No match');assert.doesNotMatch(h.html(),/Avery Blake/);
});
test('a lost check-in reply retries the exact same assignment-bound request',async()=>{
 const complete=[];
 const h=setup('HelperDialog',(n,{body})=>n===1?fail(0):receipt(body,{replayed:true}),{event,attendee:person,onDone:value=>complete.push(value)});
 await h.submit();assert.match(h.html(),/Retry save/);assert.doesNotMatch(h.html(),/private message/);
 await h.submit();assert.equal(complete.length,1);assert.equal(h.calls[0].body,h.calls[1].body);
});
test('check-in refusal drops stale names through the parent without exposing diagnostics',async()=>{
 const errors=[];
 const h=setup('HelperDialog',()=>fail(404),{event,attendee:person,onDenied:status=>errors.push(status)});
 await h.submit();assert.deepEqual(errors,[404]);assert.doesNotMatch(h.html(),/private message/);
});

test('a lost assignment reply retries the same request, then accepts only a matching receipt',async()=>{
 const complete=[];
 const h=setup('HelperDialog',(n,{body})=>({
  identityId:n===1?randomUUID():identityId,requestId:body.requestId,assigned:true,version:1,replayed:n===2
 }),{event:{...event,status:'open'},helper,onDone:value=>complete.push(value)});
 find(h.tree(),n=>n.type==='input').props.onChange({target:{value:'On duty today'}});
 await h.submit();assert.match(h.html(),/Retry save/);assert.equal(complete.length,0);
 await h.submit();assert.equal(complete[0].replayed,true);assert.equal(h.calls[0].body,h.calls[1].body);
});
test('a revoked assignment on retry exits check-in without retrying the failed grant again',async()=>{
 const errors=[];
 const h=setup('HelperDialog',n=>fail(n===1?503:409),{event,attendee:person,onDenied:status=>errors.push(status)});
 await h.submit();assert.match(h.html(),/Retry save/);
 await h.submit();assert.deepEqual(errors,[409]);assert.equal(h.calls[0].body,h.calls[1].body);
});

test('organizers see sign-in recovery on helper list refusal, denied changes and failed read-back',async()=>{
 for(const stage of ['initial','save','verify']){
  const h=setup('EventHelperAccess',n=>stage==='initial'||n===2?fail(403):{helpers:[helper]},
   {event:{...event,status:'open'},access:{admin:true}});
  await h.click('Manage helpers');
  if(stage!=='initial'){
   h.click('Assign helper');
   const {client,...props}=find(h.tree(),n=>n.type.name==='HelperDialog').props;
   const form=setup('HelperDialog',(n,{body})=>stage==='save'?fail(403):{
    identityId,requestId:body.requestId,assigned:true,version:1,replayed:false
   },props);
   find(form.tree(),n=>n.type==='input').props.onChange({target:{value:'Welcome desk'}});
   await form.submit();await new Promise(done=>setImmediate(done));
   assert.equal(form.calls.length,1);
   assert.equal(h.calls.length,stage==='save'?1:2);
  }
  const html=h.html();
  assert.match(html,/role="alert"/);assert.match(html,/Sign out and sign in again/);
  assert.doesNotMatch(html,/Local helper|private message|Try again|Refresh the event|Refresh helpers/);
  assert.equal(html.includes('Change accepted.'),stage==='verify');
 }
});

const tick=()=>new Promise(done=>setImmediate(done));
function visibility(){
 const timers=new Map(),listeners=new Map();
 return {visibilityState:'visible',defaultView:{
  setTimeout(fn,ms){timers.set(fn,ms);return fn;},clearTimeout(fn){timers.delete(fn);}
 },addEventListener(key,fn){listeners.set(key,fn);},removeEventListener(key){listeners.delete(key);},
 change(state){this.visibilityState=state;listeners.get('visibilitychange')();},
 run(ms){const entry=[...timers].find(pair=>pair[1]===ms);assert.ok(entry,'scheduled '+ms);timers.delete(entry[0]);entry[0]();}};
}
async function openScan(reply,page){
 const h=setup('HelperSession',n=>n===1?{events:[event]}:n===2?roster:reply(n),{},page);
 await h.mount();await h.click('Open '+event.name);
 const nested=setup('HelperRoster',()=>{},find(h.tree(),n=>n.type.name==='HelperRoster').props);
 nested.click('Check in');
 assert.match(h.html(),/Confirm check-in/);
 return h;
}
test('a hidden roster cancels older reads, loses all names and cannot return under a stale assignment',async()=>{
 let finish;
 const delayed=new Promise(resolve=>{finish=resolve;});
 const page=visibility(),h=await openScan(n=>n===3?delayed:fail(409),page);
 page.run(30000);page.change('hidden');assert.ok(h.calls[2].signal.aborted);
 assert.doesNotMatch(h.html(),/Avery Blake|Library weekend|Confirm check-in/);
 page.change('visible');await tick();finish(roster);await tick();
 assert.equal(h.calls[3].path,h.calls[1].path);assert.match(h.html(),/assignment changed/);
 assert.doesNotMatch(h.html(),/Avery Blake|Library weekend|Confirm check-in/);
});
test('visible roster checks preserve an open dialog, then clear it on revocation or timeout',async()=>{
 for(const timeout of [true,false]){
  const page=visibility(),h=await openScan(n=>n===3?roster:timeout?new Promise(()=>{}):fail(404),page);
  page.run(30000);await tick();assert.match(h.html(),/Confirm check-in/);
  page.run(30000);if(timeout)page.run(8000);await tick();
  assert.doesNotMatch(h.html(),/Avery Blake|Library weekend|Confirm check-in/);
  assert.match(h.html(),timeout?/Could not verify event access/:/Access to this event ended/);
 }
});
test('hiding during save aborts the request, then revalidates and recovers only its original grant and scan',async()=>{
 for(const authorized of [true,false]){
  const page=visibility(),h=await openScan(()=>authorized?roster:fail(404),page);
  const props=()=>find(h.tree(),n=>n.type.name==='HelperDialog').props;
  const {client,...dialog}=props();
  let finish;
  const form=setup('HelperDialog',()=>new Promise(resolve=>{finish=resolve;}),dialog);
  const saving=form.submit(),request=form.calls[0];
  page.change('hidden');assert.ok(request.signal.aborted);finish(receipt(request.body));await saving;
  assert.doesNotMatch(h.html(),/Avery Blake|Library weekend|Resume save/);
  page.change('visible');await tick();
  if(authorized){
   find(h.tree(),n=>n.type.name==='Resume').props.onResume();
   assert.equal(props().recovery.body,request.body);assert.match(render('HelperDialog',props()),/Retry save/);
  }else assert.doesNotMatch(h.html(),/Avery Blake|Library weekend|Resume save|Retry save/);
 }
});

test('a populated assignment list quietly rechecks locations and drops revoked events without a manual refresh',async()=>{
 for(const timeout of [true,false]){
  const page=visibility(),h=setup('HelperSession',n=>n===1?{events:[event]}:timeout?new Promise(()=>{}):{events:[]},{},page);
  await h.mount();assert.match(h.html(),/Town hall/);
  page.run(30000);assert.match(h.html(),/Town hall/);assert.doesNotMatch(h.html(),/Loading check-in access/);
  if(timeout)page.run(8000);
  await tick();assert.equal(h.calls[1].path,h.calls[0].path);
  assert.doesNotMatch(h.html(),/Town hall|Library weekend/);
  assert.match(h.html(),timeout?/Could not verify event access/:/No assigned events/);
 }
});

test('a check-in not sent because confirmation was cancelled is not called unconfirmed until it is a retry',async()=>{
 const h=setup('HelperDialog',declined,{event,attendee:person,onDone(){}});await h.submit();saysNotSent(h.html());
 const lost=setup('HelperDialog',n=>n===1?fail(0):declined(),{event,attendee:person,onDone(){}});
 await lost.submit();await lost.submit();saysStillUnconfirmed(lost.html());assert.match(lost.html(),/Retry save/);
});
// A request waiting for the person to confirm their sign-in has not failed: hide the names, keep waiting.
const held=reply=>{let release,calls=0;const signals=[],client={awaitingSignIn:()=>Boolean(release),
 request:(path,options)=>{signals.push(options?.signal);const value=reply(++calls,path,options);
  return value===undefined?new Promise(done=>{release=answer=>{release=undefined;done(answer);};}):Promise.resolve(value);}};
 return {client,signals,release:value=>release(value)};};
test('a roster check waiting for the sign-in confirmation hides names and loads when it is confirmed',async()=>{
 const page=visibility(),wait=held(n=>n===1?{events:[event]}:n===2?roster:undefined);
 const h=setup('HelperSession',()=>{},{client:wait.client},page);await h.mount();await h.click('Open '+event.name);
 page.run(30000);page.run(8000);await tick();
 assert.equal(wait.signals[2].aborted,false);assert.doesNotMatch(h.html(),/Avery Blake|Could not verify/);
 wait.release(roster);await tick();assert.match(h.html(),/Avery Blake/);
});
