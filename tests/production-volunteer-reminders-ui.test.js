import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createSelfApi} from '../src/production/VolunteerSelfApi.js';

function component(react=React,page,source='VolunteerReminders'){
 const entry=fileURLToPath(new URL('../src/production/'+source+'.jsx',import.meta.url));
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
const open={...opportunity,status:'open',shiftCount:1},closed={...open,status:'closed'};
const fail=status=>{throw Object.assign(new Error('private message'),{status});};
const receipt=(body,patch={})=>({requestId:body.requestId,opportunityId,shiftId,signupId,status:'confirmed',replayed:false,...patch});
const render=(name,props)=>renderToStaticMarkup(React.createElement(component()[name],props));
function find(node,predicate){
 if(!React.isValidElement(node))return;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const hit=find(child,predicate);if(hit)return hit;}
}
function setup(name,reply,props={},page,source){
 const state=[],calls=[],effects=[];
 let i=0;
 const Component=component({...React,
  useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useEffect(fn){effects.push(fn);},useMemo(fn){return fn();}},page,source)[name];
 const client={request:async(path,options)=>{calls.push({path,...options});return reply(calls.length,options);}};
 const tree=()=>{i=0;effects.length=0;return Component({session,client,access,opportunity:open,memberships:[],...props});};
 const click=label=>{
  const el=find(tree(),n=>n.type==='button'&&(n.props.children===label||n.props['aria-label']===label));
  assert.ok(el,label);assert.ok(!el.props.disabled);return el.props.onClick();
 };
 const mount=async()=>{tree();effects[0]();await new Promise(done=>setImmediate(done));};
 return {calls,tree,click,mount,effects,html:()=>renderToStaticMarkup(tree()),submit:()=>find(tree(),n=>n.type==='form').props.onSubmit({preventDefault(){}})};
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


import {createReminderApi,ruleCommand,preferenceCommand,verifyReminder} from '../src/production/VolunteerReminderApi.js';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';

const rule={shiftId,version:0,enabled:false,leadMinutes:null};
const enabled={shiftId,version:1,enabled:true,leadMinutes:4320};
const prefOn={enabled:true,version:1};
const tomorrow=new Date(Date.now()+24*60*60000).toISOString();
const due={...assigned,startsAt:tomorrow,reminderDue:true,leadMinutes:4320};
const upcoming={opportunity,preference:prefOn,shifts:[due]};
const listDue={opportunities:[{...opportunity,reminderCount:1,nextReminderAt:tomorrow}]};
const control={access,opportunity:open,shift,rule};
const rules=(...list)=>({items:list.map(item=>({...item,name:shift.name,startsAt:shift.startsAt})),nextCursor:null});
const personal=(reply,page)=>setup('SelfSession',reply,{},page,'VolunteerSelf');
test('coordinator configures one rule per open future shift with a positive whole minute interval',()=>{
 const command=ruleCommand(control,'4320');
 assert.equal(command.path,'/volunteer/opportunities/'+opportunityId+'/shifts/'+shiftId+'/reminders');
 assert.deepEqual(command.body,{requestId:command.body.requestId,expectedVersion:0,enabled:true,leadMinutes:4320});
 for(const value of ['0','10081','1.1','1e2','-1',''])assert.throws(()=>ruleCommand(control,value));
 for(const value of ['1','10080'])assert.equal(ruleCommand(control,value).body.leadMinutes,Number(value));
 for(const patch of [{access:{write:false}},{opportunity:closed},{shift:{...shift,startsAt:'2010-01-01T00:00:00.000Z'}},{disable:true}]){
  assert.throws(()=>ruleCommand({...control,...patch},'60'));
 }
 assert.throws(()=>ruleCommand({...control,rule:enabled},'4320'));
 const disabled=ruleCommand({...control,rule:enabled,disable:true});
 assert.deepEqual(disabled.body,{requestId:disabled.body.requestId,expectedVersion:1,enabled:false,leadMinutes:4320});
});
test('each rule names one shift once and omits personal data',async()=>{
 const read=reply=>createReminderApi({request:async()=>reply}).list(open,{});
 assert.deepEqual(await read(rules({...enabled,identityId,partyId})),rules(enabled));
 for(const reply of [rules(enabled,enabled),rules({...rule,enabled:true}),rules({...enabled,leadMinutes:0}),
  rules({...enabled,shiftId:'other'}),{items:[enabled],nextCursor:null},{rules:[enabled]}]){
  await assert.rejects(read(reply));
 }
 const one=createReminderApi({request:async path=>{assert.match(path,/reminders\?shiftId=/);return rules(enabled);}});
 await one.list(open,{shiftId});
 await assert.rejects(one.list(open,{shiftId:randomUUID()}));
 assert.throws(()=>verifyReminder([],ruleCommand(control,'4320'),{version:1,enabled:true}));
});
test('the personal preference belongs to this exact assignment and always needs an explicit change',()=>{
 const opt=preferenceCommand(opportunity,preference);
 assert.equal(opt.path,base+'/'+opportunityId+'/reminders');
 assert.deepEqual(opt.body,{requestId:opt.body.requestId,expectedVersion:0,assignmentVersion:1,enabled:true});
 const withdraw=preferenceCommand({...opportunity,assignmentVersion:3},prefOn);
 assert.equal(withdraw.body.assignmentVersion,3);assert.equal(withdraw.body.enabled,false);assert.equal(withdraw.body.expectedVersion,1);
 assert.throws(()=>preferenceCommand(opportunity,{enabled:true,version:0}));
});
test('response mismatch on a rule or preference never confirms a change',async()=>{
 for(const command of [ruleCommand(control,'4320'),preferenceCommand(opportunity,preference)]){
  for(const patch of [{version:0},{enabled:false},{replayed:null},{requestId:randomUUID()}]){
   await assert.rejects(createReminderApi({request:async()=>({requestId:command.body.requestId,...enabled,replayed:false,...patch})}).save(command));
  }
 }
 const command=preferenceCommand(opportunity,preference);
 assert.throws(()=>verifyReminder({...upcoming,preference},command,{version:1,enabled:true}));
 assert.throws(()=>verifyReminder({...upcoming,opportunity:{...opportunity,assignmentVersion:3}},command,{version:1,enabled:true}));
 assert.match(verifyReminder({...upcoming,preference:{version:2,enabled:false}},command,{version:1,enabled:true}),/off/i);
});
test('staff panel hides rules from read-only roles and never offers personal consent controls',async()=>{
 assert.equal(render('VolunteerReminders',{access:{write:false},opportunity:open}),'');
 const h=setup('VolunteerReminders',n=>rules(n===1?rule:enabled));
 await h.mount();assert.match(h.html(),/Set reminder/);assert.doesNotMatch(h.html(),/Turn on reminders|Confirm opt-in/);
 await h.click('Refresh reminders');assert.match(h.html(),/4320 minutes before start/);assert.match(h.html(),/Disable reminder/);
 const ended=setup('VolunteerReminders',()=>rules(enabled),{opportunity:closed});
 await ended.mount();assert.doesNotMatch(ended.html(),/Set reminder|Edit reminder|Disable reminder/);
});
test('a private notice appears only on opted-in confirmed shifts; a quiet refresh clears it after withdrawal',async()=>{
 const page=visibility();
 const h=personal(n=>n===1?listDue:n===2?upcoming:detail,page);
 await h.mount();assert.match(h.html(),/1 shift reminder/);assert.ok(h.html().includes(tomorrow));
 await h.click('Open '+opportunity.name);assert.match(h.html(),/>Shift reminder</);assert.match(h.html(),/Turn off reminders/);
 page.run(30000);await tick();assert.doesNotMatch(h.html(),/>Shift reminder</);assert.match(h.html(),/Turn on reminders/);
 for(const patch of [{preference},{shifts:[{...due,leadMinutes:null}]},{shifts:[{...due,signup:null}]},
  {shifts:[{...due,signup:{...due.signup,status:'waitlisted'}}]}]){
  await assert.rejects(createSelfApi({request:async()=>({...upcoming,...patch})}).detail(opportunity));
 }
});
test('no reminder or stale status on the opportunity list after a quiet refresh or empty assignment',async()=>{
 const page=visibility();
 const h=personal(n=>n===1?listDue:opportunities,page);await h.mount();page.run(30000);await tick();
 assert.doesNotMatch(h.html(),/1 shift reminder/);
 for(const patch of [{reminderCount:0,nextReminderAt:tomorrow},{reminderCount:1,nextReminderAt:null},{reminderCount:-1,nextReminderAt:null}]){
  await assert.rejects(createSelfApi({request:async()=>({opportunities:[{...opportunity,...patch}]})}).list());
 }
});
test('interrupted opt-in and rule saves retry the same command and verify the receipt',async()=>{
 for(const props of [{opportunity,preference},control]){
  const saved=[];
  const h=setup('ReminderDialog',(n,{body})=>n===1?fail(0):({requestId:body.requestId,...(props.preference?prefOn:enabled),replayed:true}),
   {...props,onSaved:(command,result)=>saved.push(result)});
  if(!props.preference)find(h.tree(),n=>n.props.name==='leadMinutes').props.onChange({target:{value:'4320'}});
  await h.submit();assert.match(h.html(),/Save unconfirmed/);await h.submit();
  assert.equal(h.calls[0].body,h.calls[1].body);assert.equal(saved.length,1);
 }
});
test('a quiet preference change invalidates an older opt-in dialog and never submits automatically',async()=>{
 const page=visibility(),h=personal(n=>n===1?opportunities:n===2?detail:upcoming,page);
 await h.mount();await h.click('Open '+opportunity.name);h.click('Turn on reminders');
 assert.match(h.html(),/Confirm opt-in/);page.run(30000);await tick();
 assert.doesNotMatch(h.html(),/Confirm opt-in/);assert.match(h.html(),/Turn off reminders/);assert.ok(h.calls.every(c=>!c.method));
});
test('loss of authorization drops both scheduling controls and personal data',async()=>{
 const h=setup('VolunteerReminders',n=>n===1?rules(enabled):fail(403));
 await h.mount();await h.click('Refresh reminders');assert.doesNotMatch(h.html(),/4320|Disable reminder|private message/);
 const page=visibility(),p=personal(n=>n===1?listDue:n===2?upcoming:fail(404),page);
 await p.mount();await p.click('Open '+opportunity.name);p.click('Turn off reminders');page.run(30000);await tick();
 assert.doesNotMatch(p.html(),/Town hall|Confirm withdrawal|Shift reminder/);
});

test('an opt-in lost during blur stays bound to the original assignment and never transfers to a new grant',async()=>{
 for(const changed of [false,true]){
  const page=visibility();
  const h=personal(n=>n===1?opportunities:n===2?detail:changed?
   {...detail,opportunity:{...opportunity,assignmentVersion:3}}:upcoming,page);
  await h.mount();await h.click('Open '+opportunity.name);h.click('Turn on reminders');
  const form=reply=>{
   const {client,...props}=find(h.tree(),n=>n.type.name==='ReminderDialog').props;
   return setup('ReminderDialog',reply,props);
  };
  let finish;
  const modal=form(()=>new Promise(resolve=>{finish=resolve;}));
  const save=modal.submit(),request=modal.calls[0];
  page.emit('blur');assert.ok(request.signal.aborted);assert.doesNotMatch(h.html(),/Town hall|Confirm opt-in/);
  finish({requestId:request.body.requestId,...prefOn,replayed:false});await save;
  page.emit('focus');await tick();
  if(changed){
   assert.doesNotMatch(h.html(),/Resume save|Town hall|Confirm opt-in|Shift reminder/);assert.match(h.html(),/role="alert"/);
  }else{
   find(h.tree(),n=>n.type.name==='ResumeSave').props.onClick();
   const retry=form((n,{body})=>({requestId:body.requestId,...prefOn,replayed:true}));
   assert.match(retry.html(),/Retry save/);await retry.submit();await tick();
   assert.equal(retry.calls[0].body,request.body);assert.match(h.html(),/>Shift reminder</);
  }
 }
});
test('disabled reminders retain the last interval without becoming active on refresh',async()=>{
 const off={...enabled,enabled:false,version:2};
 const h=setup('VolunteerReminders',n=>rules(n===1?enabled:off));
 await h.mount();h.click('Disable reminder');
 const props=find(h.tree(),n=>n.type.name==='ReminderDialog').props;
 const cmd=ruleCommand(props);
 await props.onSaved(cmd,{...off,requestId:cmd.body.requestId,replayed:false});
 assert.match(h.html(),/>Off</);assert.match(h.html(),/Set reminder/);assert.doesNotMatch(h.html(),/Disable reminder/);
 h.click('Set reminder');
 assert.equal(find(h.tree(),n=>n.type.name==='ReminderDialog').props.rule.leadMinutes,4320);
});
test('a confirmed rule change followed by server failure retries the read without another mutation',async()=>{
 const h=setup('VolunteerReminders',n=>n===1?rules(rule):n===2?fail(503):rules(enabled));
 await h.mount();h.click('Set reminder');
 const props=find(h.tree(),n=>n.type.name==='ReminderDialog').props;
 const cmd=ruleCommand(props,'4320');
 await props.onSaved(cmd,{...enabled,requestId:cmd.body.requestId,replayed:false});
 assert.match(h.html(),/Change accepted/);assert.doesNotMatch(h.html(),/Set reminder/);
 await h.click('Refresh reminders');assert.match(h.html(),/4320 minutes before start/);
 assert.ok(h.calls.every(c=>!c.method));
});
test('a plain refresh after a verified rule change does not repeat its notice',async()=>{
 const h=setup('VolunteerReminders',n=>rules(n===1?rule:enabled));
 await h.mount();h.click('Set reminder');
 const props=find(h.tree(),n=>n.type.name==='ReminderDialog').props;
 const cmd=ruleCommand(props,'4320');
 await props.onSaved(cmd,{...enabled,requestId:cmd.body.requestId,replayed:false});
 const notice=()=>find(h.tree(),n=>n.props.className==='ev-notice');
 assert.ok(notice());
 await h.click('Refresh reminders');await tick();
 assert.equal(notice(),undefined);
});
test('the start-time timer also covers the just-saved rule that is not on the loaded page',async()=>{
 const later={...rules(rule).items[0],shiftId:randomUUID(),startsAt:'2099-12-31T10:00:00.000Z'};
 const soon={...rules(enabled).items[0],startsAt:tomorrow};
 const page=items=>({items,nextCursor:null});
 const h=setup('VolunteerReminders',n=>n===1?page([later]):n===2?page([soon]):page([later]));
 await h.mount();
 find(h.tree(),n=>n.type==='button'&&n.props.children==='Set reminder').props.onClick();
 const props=find(h.tree(),n=>n.type.name==='ReminderDialog').props;
 const cmd=ruleCommand({...props,shift:soon,rule:{...rule}},'4320');
 await props.onSaved(cmd,{...enabled,requestId:cmd.body.requestId,replayed:false});
 assert.ok(h.html().includes(tomorrow));
 const delays=[],timeout=globalThis.setTimeout;
 globalThis.window={};globalThis.setTimeout=(fn,ms)=>{delays.push(ms);return 0;};
 try{h.tree();h.effects[1]();}
 finally{globalThis.setTimeout=timeout;delete globalThis.window;}
 assert.equal(delays.length,1);
 assert.ok(delays[0]<=24*60*60000,String(delays[0]));
});
test('a reminder change not sent because confirmation was cancelled is released and is not called unconfirmed',async()=>{
 const pendingWrite={current:null},open=reply=>setup('ReminderDialog',reply,{opportunity,preference,pendingWrite,onSaved(){}});
 const h=open(declined);await h.submit();saysNotSent(h.html());assert.equal(pendingWrite.current,null);
 const lost=open(n=>n===1?fail(0):declined());
 await lost.submit();await lost.submit();saysStillUnconfirmed(lost.html());assert.ok(pendingWrite.current);
});
