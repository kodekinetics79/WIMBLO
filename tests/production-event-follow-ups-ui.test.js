import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createFollowUpApi,followUpCommand} from '../src/production/EventFollowUpApi.js';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';

function component(react=React){
 const entry=fileURLToPath(new URL('../src/production/EventFollowUps.jsx',import.meta.url));
 const result=buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports',result.outputFiles[0].text)(id=>{assert.equal(id,'react');return react;},module,module.exports);
 return module.exports;
}
const eventId=randomUUID(),ownerIdentityId=randomUUID(),registrationId=randomUUID(),taskId=randomUUID();
const event={eventId,name:'Library weekend',status:'closed'};
const person={registrationId,partyId:randomUUID(),displayName:'Avery Blake',status:'checked_in',version:2};
const rows=[person,{...person,registrationId:randomUUID(),partyId:randomUUID()}];
const members=[{identityId:ownerIdentityId,displayName:'Alex Day',role:'admin'},{identityId:randomUUID(),displayName:'Alex Day',role:'staff'}];
const title='Review registration notes',draft={title,ownerIdentityId,dueAt:'2027-01-04T12:00'};
const task={registrationId,taskId,title,ownerIdentityId,status:'open',dueAt:'2027-01-04T12:00:00.000Z'};
const tick=()=>new Promise(done=>setImmediate(done));
const fail=status=>{throw Object.assign(new Error('private message'),{status});};
const receipt=(body,patch={})=>({requestId:body.requestId,eventId,registrationId,taskId,replayed:false,...patch});
const render=(name,props)=>renderToStaticMarkup(React.createElement(component()[name],props));
function find(node,predicate){
 if(!React.isValidElement(node))return;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const hit=find(child,predicate);if(hit)return hit;}
}
function setup(name,reply,props={}){
 const state=[],calls=[],effects=[];
 let i=0;
 const Component=component({...React,
  useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useEffect(fn){effects.push(fn);},useMemo(fn){return fn();}})[name];
 const client={request:async(path,options)=>{calls.push({path,...options});return reply(path,options,calls.length);}};
 const tree=()=>{i=0;effects.length=0;return Component({client,event,rows,members,access:{write:true},...props});};
 const click=label=>{
  const el=find(tree(),n=>n.type==='button'&&(n.props.children===label||n.props['aria-label']===label));
  assert.ok(el,label);assert.ok(!el.props.disabled);return el.props.onClick();
 };
 const mount=async()=>{tree();const cleanup=effects[0]();await tick();return cleanup;};
 return {calls,tree,click,mount,html:()=>renderToStaticMarkup(tree()),submit:()=>find(tree(),n=>n.type==='form').props.onSubmit({preventDefault(){}})};
}


test('the internal follow-up form requires a checked-in attendee, active staff choice and UTC deadline',()=>{
 const command=followUpCommand(event,person,members,{...draft,title:'  '+title+' '});
 assert.equal(command.path,'/events/'+eventId+'/registrations/'+registrationId+'/follow-up');
 assert.deepEqual(command.body,{title,ownerIdentityId,dueAt:task.dueAt,expectedVersion:person.version,requestId:command.body.requestId});
 for(const status of ['waitlisted','confirmed','cancelled'])assert.throws(()=>followUpCommand(event,{...person,status},members,draft));
 for(const patch of [{title:' '},{title:'x'.repeat(201)},{title:'bad\nline'},{dueAt:'2027-02-29T10:45'},{dueAt:''},{ownerIdentityId:randomUUID()}]){
  assert.throws(()=>followUpCommand(event,person,members,{...draft,...patch}));
 }
 for(const role of ['helper','viewer'])assert.throws(()=>followUpCommand(event,person,[{...members[0],role}],draft));
});
test('assignee choices exclude helpers and viewers, distinguish names and never default an owner',async()=>{
 const api=createFollowUpApi({request:async path=>{assert.equal(path,'/crm/members');return {members:[...members,...['viewer','helper'].map(role=>({role,identityId:randomUUID(),displayName:'Restricted'}))]};}});
 const list=await api.members();assert.deepEqual(list,members);
 const html=render('FollowUpDialog',{event,person,members:list});
 assert.match(html,/Choose a team member/);assert.doesNotMatch(html,/Restricted/);
 for(const member of members)assert.ok(html.includes(member.identityId));
 assert.ok(html.includes(registrationId));assert.match(html,/Due \(UTC\)/);
});
test('unverified, duplicated and foreign tasks cannot be displayed or enable another follow-up',async()=>{
 for(const followUps of [[task,task],[{...task,registrationId:randomUUID()}],[task,{...task,registrationId:rows[1].registrationId}],
  [{...task,status:'pending'}],[{...task,dueAt:'bad'}],[{...task,title:''}],[{...task,ownerIdentityId:null}]]){
  const api=createFollowUpApi({request:async()=>({ineligibleRegistrationIds:[],followUps})});
  await assert.rejects(api.list(event,rows));
 }
});
test('a follow-up receipt must identify this request, event, registration and a task',async()=>{
 const command=followUpCommand(event,person,members,draft);
 for(const patch of [{requestId:randomUUID()},{eventId:randomUUID()},{registrationId:randomUUID()},{taskId:''},{replayed:null}]){
  await assert.rejects(createFollowUpApi({request:async()=>receipt(command.body,patch)}).save(command));
 }
});
test('only writable event details expose follow-ups, including after closure',()=>{
 assert.equal(render('EventFollowUps',{event,rows,access:{write:false},client:{}}),'');
 assert.equal(render('EventFollowUps',{event,rows:[],access:{write:true},client:{}}),'');
 assert.match(render('EventFollowUps',{event,rows,access:{write:true},client:{}}),/Attendee follow-ups/);
});
function fill(h){
 for(const [name,value] of Object.entries(draft))find(h.tree(),n=>n.props.name===name).props.onChange({target:{name,value}});
}
test('a lost or malformed reply retains one exact command through retry',async()=>{
 for(const malformed of [false,true]){
  const saved=[];
  const h=setup('FollowUpDialog',(path,{body},n)=>n===1?(malformed?receipt(body,{taskId:null}):fail(0)):receipt(body,{replayed:true}),
   {person,onSaved:result=>saved.push(result)});
  fill(h);await h.submit();assert.match(h.html(),/Retry save/);assert.equal(saved.length,0);
  await h.submit();assert.equal(h.calls[0].body,h.calls[1].body);assert.equal(saved[0].taskId,taskId);
 }
});
test('a stale, forbidden or now ineligible attendee cannot produce a success message',async()=>{
 for(const status of [403,409,404]){
  const refusal=[];
  const h=setup('FollowUpDialog',()=>fail(status),{person,onRefused:s=>refusal.push(s)});
  fill(h);await h.submit();assert.deepEqual(refusal,[status]);assert.doesNotMatch(h.html(),/private message|Follow-up saved/);
 }
});
test('closed events show current task state and separate same-name registrants with one remaining action',async()=>{
 let current=task;
 const h=setup('EventFollowUps',path=>path==='/crm/members'?{members}:{ineligibleRegistrationIds:[],followUps:[current]});
 await h.mount();const html=h.html();
 assert.ok(h.calls.some(c=>c.path==='/events/'+eventId+'/follow-ups'));
 assert.ok(html.includes(taskId)&&html.includes(ownerIdentityId)&&html.includes(rows[1].registrationId));
 assert.equal(html.match(/Create follow-up/g)?.length,1);assert.match(html,/Open/);
 current={...task,status:'completed',title:'Revised title',dueAt:null,ownerIdentityId:randomUUID()};
 await h.click('Refresh follow-ups');assert.match(h.html(),/Completed/);assert.match(h.html(),/No due date/);
 assert.match(h.html(),/Revised title/);assert.doesNotMatch(h.html(),/Review registration notes/);
});
test('late list responses are discarded on refresh and unmount',async()=>{
 for(const unmount of [true,false]){
  let finish;
  const delay=new Promise(done=>{finish=done;});
  let reads=0;
  const h=setup('EventFollowUps',path=>path==='/crm/members'?{members}:++reads===1?{ineligibleRegistrationIds:[],followUps:[]}:reads===2?delay:fail(403));
  const leave=await h.mount();const slow=h.click('Refresh follow-ups');
  if(unmount)leave();else await h.click('Refresh follow-ups');
  finish({ineligibleRegistrationIds:[],followUps:[task]});await slow;
  assert.doesNotMatch(h.html(),/Review registration notes|Create follow-up|private message/);
 }
});
test('an accepted save with a failed or mismatched read-back only retries the list',async()=>{
 let current={...task,taskId:randomUUID()},reads=0;
 const h=setup('EventFollowUps',path=>path==='/crm/members'?{members}:{ineligibleRegistrationIds:[],followUps:++reads===1?[]:[current]});
 await h.mount();h.click('Create follow-up');
 const dialog=find(h.tree(),n=>n.type.name==='FollowUpDialog');
 await dialog.props.onSaved(receipt({requestId:randomUUID()}));
 assert.match(h.html(),/accepted/);assert.doesNotMatch(h.html(),/Create follow-up|Follow-up saved/);
 current=task;await h.click('Refresh follow-ups');
 assert.match(h.html(),/Follow-up saved/);assert.ok(h.calls.every(c=>!c.method));
});

test('a denied save clears stale work and directs the organizer to sign in again',async()=>{
 const h=setup('EventFollowUps',path=>path==='/crm/members'?{members}:{ineligibleRegistrationIds:[],followUps:[task]});
 await h.mount();h.click('Create follow-up');
 const {client,...props}=find(h.tree(),n=>n.type.name==='FollowUpDialog').props;
 const form=setup('FollowUpDialog',()=>fail(403),props);
 fill(form);await form.submit();
 assert.match(h.html(),/Sign out and sign in again/);
 assert.doesNotMatch(h.html(),/Create follow-up|Review registration notes|private message|Avery Blake/);
});
test('dismissing a task in flight preserves its command and ignores any late success',async()=>{
 let finish,held;
 const h=setup('FollowUpDialog',()=>new Promise(resolve=>{finish=resolve;}),{
  person,onClose:command=>{held=command;},onSaved:()=>assert.fail('late success')
 });
 fill(h);const request=h.submit();h.click('Keep for retry');
 assert.ok(h.calls[0].signal.aborted);assert.equal(held.body,h.calls[0].body);
 finish(receipt(held.body));await request;
 assert.match(render('FollowUpDialog',{person,event,members,recovery:held}),/Retry save/);
});

test('ineligible registrations retain linked work and never offer another task',async()=>{
 const h=setup('EventFollowUps',path=>path==='/crm/members'?{members}:{
  followUps:[task],ineligibleRegistrationIds:rows.map(row=>row.registrationId)
 });
 await h.mount();const html=h.html();
 assert.ok(html.includes(taskId));assert.match(html,/Review registration notes/);
 assert.match(html,/Follow-up unavailable/);assert.ok(html.includes(rows[1].registrationId));
 assert.doesNotMatch(html,/Create follow-up|inactive|deceased/i);
});
test('unknown eligibility or foreign, duplicate or malformed registration IDs fail closed',async()=>{
 for(const ineligibleRegistrationIds of [undefined,null,[registrationId,registrationId],[randomUUID()],['bad']]){
  const api=createFollowUpApi({request:async()=>({followUps:[],ineligibleRegistrationIds})});
  await assert.rejects(api.list(event,rows));
 }
});
test('a conflict clears stale actions and one fresh read recovers an existing task or ineligible registration',async()=>{
 for(const linked of [true,false]){
  let reads=0;
  const h=setup('EventFollowUps',path=>path==='/crm/members'?{members}:++reads===1?
   {followUps:[],ineligibleRegistrationIds:[]}:{followUps:linked?[task]:[],ineligibleRegistrationIds:linked?[]:[registrationId]},
   {rows:[person]});
  await h.mount();h.click('Create follow-up');
  const {client,...props}=find(h.tree(),n=>n.type.name==='FollowUpDialog').props;
  const form=setup('FollowUpDialog',()=>fail(409),props);fill(form);await form.submit();
  assert.match(h.html(),/Refresh follow-ups/);assert.doesNotMatch(h.html(),/Create follow-up/);
  await h.click('Refresh follow-ups');assert.equal(reads,2);
  assert.match(h.html(),linked?/Review registration notes/:/Follow-up unavailable/);
  assert.doesNotMatch(h.html(),/Create follow-up|role="alert"/);
 }
});

test('a follow-up not sent because confirmation was cancelled keeps the form; a cancelled retry stays unconfirmed',async()=>{
 const h=setup('FollowUpDialog',declined,{person});fill(h);await h.submit();saysNotSent(h.html());
 const lost=setup('FollowUpDialog',(path,options,n)=>n===1?fail(0):declined(),{person});
 fill(lost);await lost.submit();await lost.submit();saysStillUnconfirmed(lost.html());assert.match(lost.html(),/Retry save/);
});
