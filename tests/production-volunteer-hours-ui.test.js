import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createHourApi,hourCommand,hourDuration,verifyHourSave} from '../src/production/VolunteerHourApi.js';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';

function component(react=React,source='VolunteerHours'){
 const entry=fileURLToPath(new URL('../src/production/'+source+'.jsx',import.meta.url));
 const result=buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports',result.outputFiles[0].text)(id=>{assert.equal(id,'react');return react===React?react:{...react,useContext:context=>context._currentValue};},module,module.exports);
 return module.exports;
}
const opportunityId=randomUUID(),shiftId=randomUUID(),partyId=randomUUID(),signupId=randomUUID(),actorIdentityId=randomUUID();
const fields={name:'Map supplies',description:'Prepare trail maps.',location:'Visitor center'};
const shiftFields={name:'Morning',startsAt:'2020-01-02T10:00',endsAt:'2020-01-02T12:00',capacity:'1'};
const opportunity={opportunityId,...fields,version:1,status:'open',shiftCount:1,confirmedCount:1,waitlistedCount:1};
const shift={shiftId,name:shiftFields.name,capacity:1,startsAt:'2020-01-02T10:00:00.000Z',endsAt:'2020-01-02T12:00:00.000Z',confirmedCount:1,waitlistedCount:1};
const signup={signupId,partyId,shiftId,eligible:true,hoursLocked:false,displayName:'Lee King',version:1,status:'confirmed',createdAt:shift.startsAt};
const waiter={...signup,signupId:randomUUID(),partyId:randomUUID(),status:'waitlisted'};
const history=[{activityId:randomUUID(),actorIdentityId,action:'created',signupId:null,shiftId:null,at:shift.startsAt}];
const detail={opportunity,shifts:[shift],signups:[signup,waiter],history};
const closed={...detail,opportunity:{...opportunity,status:'closed',version:2}};
const access={read:true,write:true,admin:true};
const identityId=randomUUID(),staff={...access,admin:false};
const context={access,detail:closed,shift,signup,identityId};
const draft={startsAt:'2020-01-02T10:15',endsAt:'2020-01-02T11:30'};
const period={startsAt:draft.startsAt+':00.000Z',endsAt:draft.endsAt+':00.000Z',minutes:75};
const revision=(version,action,actor,extra={})=>({...period,version,action,actorIdentityId:actor,at:'2020-01-03T10:00:00.000Z',
 reason:['rejected','reversed'].includes(action)?'Check attendance log':null,...extra});
const submitted=revision(1,'submitted',actorIdentityId);
const record=(status,history)=>({...period,signupId,shiftId,version:history.length,status,submittedByIdentityId:actorIdentityId,history});
const pending=record('pending',[submitted]);
const approved=record('approved',[submitted,revision(2,'approved',identityId)]);
const reversed=record('reversed',[...approved.history,revision(3,'reversed',identityId)]);
const rejected=record('rejected',[submitted,revision(2,'rejected',identityId)]);
const data=(rec,person=signup)=>({items:rec||person.status==='confirmed'?[{signup:person,shift,record:rec??null}]:[],nextCursor:null,
 pendingMinutes:rec?.status==='pending'?75:0,approvedMinutes:rec?.status==='approved'?75:0});
const saved=rec=>({records:[rec]});
const command=(action,record,fields={},extra={})=>hourCommand({...context,action,record,...extra},fields);
const base='/volunteer/opportunities/'+opportunityId+'/hours';
const tick=()=>new Promise(done=>setImmediate(done));
const fail=status=>{throw Object.assign(new Error('private diagnostic'),{status});};
const receipt=(body,patch={})=>({requestId:body.requestId,signupId,version:body.expectedVersion+1,status:'approved',replayed:false,...patch});
const render=(name,props)=>renderToStaticMarkup(React.createElement(component()[name],props));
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
 const tree=()=>{i=0;effects.length=0;return Component({client,...context,...props});};
 const click=label=>{
  const el=find(tree(),n=>n.type==='button'&&(n.props.children===label||n.props['aria-label']===label));
  assert.ok(el,label);assert.ok(!el.props.disabled);return el.props.onClick();
 };
 const mount=async()=>{tree();const cleanup=effects[0]();await tick();return cleanup;};
 return {calls,tree,click,mount,html:()=>renderToStaticMarkup(tree()),submit:()=>find(tree(),n=>n.type==='form').props.onSubmit({preventDefault(){}})};
}





test('closed opportunities accept explicit completed UTC service to the minute, without inferred or rounded time',()=>{
 const submit=command('submit',null,draft,{access:staff});
 assert.equal(submit.path,base+'/'+signupId+'/submit');
 assert.deepEqual(submit.body,{requestId:submit.body.requestId,shiftId,signupVersion:1,expectedVersion:0,startsAt:period.startsAt,endsAt:period.endsAt});
 assert.equal(hourDuration(75),'1 hr 15 min');assert.equal(hourDuration(0),'0 hr 0 min');
 const html=render('HourDialog',{...context,action:'submit'});assert.doesNotMatch(html,/value="2020/);
 for(const patch of [{startsAt:''},{startsAt:draft.endsAt},{endsAt:'2020-01-02T12:01'},{startsAt:'2020-01-02T09:59'},{startsAt:'2020-01-02T10:15:01'}]){
  assert.throws(()=>command('submit',null,{...draft,...patch}));
 }
 assert.throws(()=>command('submit',null,draft,{shift:{...shift,startsAt:'2020-01-02T10:15:00.001Z'}}));
 const future={...shift,startsAt:'2999-01-02T10:00:00Z',endsAt:'2999-01-02T12:00:00Z'};
 assert.throws(()=>command('submit',null,{startsAt:'2999-01-02T10:00',endsAt:'2999-01-02T11:00'},{shift:future}));
});
test('only eligible confirmed volunteers can submit or correct rejected and reversed service',()=>{
 for(const row of [waiter,{...signup,eligible:false},{...signup,status:'cancelled'}])assert.throws(()=>command('submit',null,draft,{signup:row}));
 for(const rec of [pending,approved])assert.throws(()=>command('submit',rec,draft));
 for(const rec of [rejected,reversed])assert.equal(command('submit',rec,draft).body.expectedVersion,rec.version);
});
test('a different administrator decides using exact versions and a reason on rejection or reversal',()=>{
 const reason='Incomplete entry';
 for(const [action,rec] of [['approve',pending],['reject',pending],['reverse',approved]]){
  assert.throws(()=>command(action,rec,{reason},{access:staff}));
  assert.throws(()=>command(action,rec,{reason},{identityId:actorIdentityId}));
  const c=command(action,rec,{reason});
  assert.equal(c.path,base+'/'+signupId+'/'+action);
  assert.deepEqual(c.body,{requestId:c.body.requestId,shiftId,signupVersion:1,expectedVersion:rec.version,...(action==='approve'?{}:{reason})});
  if(action!=='approve')assert.throws(()=>command(action,rec,{reason:' '}));
 }
 assert.throws(()=>command('approve',approved));
});
test('hours summaries are checked against revision history, duration, eligibility scope and dual control',async()=>{
 const read=reply=>createHourApi({request:async()=>reply}).list(detail);
 const again=record('pending',[...rejected.history,revision(3,'submitted',actorIdentityId)]);
 for(const rec of [null,pending,approved,reversed,rejected,again])await read(data(rec));
 const item=data(pending).items[0];
 for(const malformed of [{...data(approved),approvedMinutes:74},{...data(pending),items:[item,item]},data({...pending,signupId:waiter.signupId}),
  data({...pending,shiftId:randomUUID()}),data({...pending,version:3}),data({...pending,minutes:70}),data({...pending,submittedByIdentityId:identityId}),
  data({...approved,history:[submitted,revision(2,'approved',actorIdentityId)]}),data({...rejected,history:[submitted,revision(2,'rejected',identityId,{reason:null})]}),
  data({...approved,history:[submitted,revision(2,'approved',identityId,{startsAt:shift.startsAt})]}),{...data(null),items:[{signup:waiter,shift,record:null}]},
  {...data(pending),nextCursor:undefined},{records:[pending],pendingMinutes:75,approvedMinutes:0}])await assert.rejects(read(malformed));
 // Totals cover every page, so a single page may only account for part of them.
 await read({...data(approved),approvedMinutes:600,nextCursor:'more'});
 await assert.rejects(read({...data(approved),approvedMinutes:74,nextCursor:'more'}));
});
test('receipts must match action, request, signup and next revision; replay shows current state',async()=>{
 const c=command('approve',pending);
 for(const patch of [{status:'rejected'},{version:3},{signupId:randomUUID()},{requestId:randomUUID()},{replayed:null}]){
  await assert.rejects(createHourApi({request:async()=>receipt(c.body,patch)}).save(c));
 }
 assert.match(verifyHourSave(saved(reversed),c,receipt(c.body,{replayed:true})),/Reversed/);
 assert.throws(()=>verifyHourSave(saved(rejected),c,receipt(c.body)));
});
test('read-only users cannot see service histories; self review and staff decisions are hidden',async()=>{
 assert.equal(render('VolunteerHours',{...context,access:{write:false}}),'');
 for(const options of [{access:staff},{identityId:actorIdentityId},{}]){
  const h=setup('VolunteerHours',()=>data(pending),options);
  await h.mount();const html=h.html();
  assert.match(html,/1 hr 15 min/);assert.match(html,/0 hr 0 min/);assert.ok(html.includes(actorIdentityId));
  assert.equal(html.includes('Approve hours'),!Object.keys(options).length);
  assert.equal(html.includes('Reject hours'),!Object.keys(options).length);
  assert.doesNotMatch(html,/Resubmit hours|Record hours/);
 }
});
test('prior decisions, service history and reasons survive inactivation or cancellation',async()=>{
 for(const row of [{...signup,eligible:false},{...signup,status:'cancelled'}]){
  const h=setup('VolunteerHours',()=>data(reversed,row));
  await h.mount();const html=h.html();assert.match(html,/Check attendance log/);assert.match(html,/Service history/);
  assert.match(html,/Reversed/);assert.ok(html.includes(signupId));assert.doesNotMatch(html,/Resubmit hours|Record hours/);
 }
});
test('pending and approved service block signup cancellation until a verified release',async()=>{
 // The server marks the signup; the roster reloads after every saved hour change.
 const roster=hoursLocked=>renderToStaticMarkup(React.createElement(component(React,'VolunteerSchedule').SignupList,
  {shift,rows:[{...signup,hoursLocked},waiter],write:true,act:()=>{}}));
 assert.equal(roster(true).match(/>Cancel signup</g)?.length,1);assert.match(roster(true),/pending or approved/);
 assert.equal(roster(false).match(/>Cancel signup</g)?.length,2);
 let changed=0;
 const h=setup('VolunteerHours',(path,opts,n)=>data(n===1?pending:approved),{onChanged:()=>changed++});
 await h.mount();
 find(h.tree(),n=>n.type.name==='HourCard').props.open({action:'approve',signup,shift,record:pending});
 const c=command('approve',pending);
 await find(h.tree(),n=>n.type.name==='HourDialog').props.onSaved(c,receipt(c.body));
 assert.equal(changed,1);assert.ok(h.calls.some(call=>call.path===base+'?signupId='+signupId));
});
test('lost approval replies preserve identical commands and reject a stale retry',async()=>{
 for(const stale of [true,false]){
  const saved=[],refused=[];
  const h=setup('HourDialog',(path,{body},n)=>n===1?fail(0):stale?fail(409):receipt(body,{replayed:true}),
   {record:pending,action:'approve',onSaved:(command,result)=>saved.push(result),onRefused:status=>refused.push(status)});
  await h.submit();assert.match(h.html(),/Save unconfirmed/);assert.match(h.html(),/Retry save/);
  await h.submit();assert.equal(h.calls[0].body,h.calls[1].body);
  assert.equal(saved.length,stale?0:1);assert.deepEqual(refused,stale?[409]:[]);
 }
});
test('refresh clears stale identities on lost access and ignores late prior replies',async()=>{
 let finish;const delay=new Promise(done=>{finish=done;});
 const h=setup('VolunteerHours',(path,opts,n)=>n===1?data(pending):n===2?delay:fail(403));
 await h.mount();const first=h.click('Refresh hours');await h.click('Refresh hours');finish(data(approved));await first;
 assert.match(h.html(),/Sign out and sign in again/);assert.ok(!h.html().includes(actorIdentityId));
 assert.doesNotMatch(h.html(),/Approve hours|private diagnostic/);
});

test('resubmission changes the reviewer restriction to the new submitter',async()=>{
 const current={...record('pending',[...rejected.history,revision(3,'submitted',identityId)]),submittedByIdentityId:identityId};
 for(const reviewer of [identityId,actorIdentityId]){
  const h=setup('VolunteerHours',()=>data(current),{identityId:reviewer});
  await h.mount();assert.equal(h.html().includes('Approve hours'),reviewer!==identityId);
 }
});
test('a later reversal remains visible after the original approval replays and a read fails',async()=>{
 const h=setup('VolunteerHours',(path,opts,n)=>n===1?data(pending):n===2?fail(503):data(reversed));
 await h.mount();
 const card=find(h.tree(),n=>n.type.name==='HourCard');
 card.props.open({action:'approve',signup,shift,record:pending});
 const c=command('approve',pending),result=receipt(c.body,{replayed:true});
 await find(h.tree(),n=>n.type.name==='HourDialog').props.onSaved(c,result);
 assert.match(h.html(),/Change accepted/);assert.doesNotMatch(h.html(),/Approve hours/);
 await h.click('Refresh hours');assert.match(h.html(),/Current status · Reversed/);
 assert.ok(h.calls.every(call=>!call.method));
});
test('closing a pending rejection retains the reason and order of revisions and ignores a late reply',async()=>{
 let held,finish;
 const h=setup('HourDialog',()=>new Promise(resolve=>{finish=resolve;}),{
  record:pending,action:'reject',onClose:request=>{held=request;},onSaved:()=>assert.fail('late reply')
 });
 const reason='Correct the end time';
 find(h.tree(),n=>n.props.name==='reason').props.onChange({target:{value:reason}});
 const saving=h.submit();h.click('Keep for retry');assert.ok(h.calls[0].signal.aborted);
 finish(receipt(held.command.body,{status:'rejected'}));await saving;
 const retry=setup('HourDialog',(path,{body})=>receipt(body,{status:'rejected',replayed:true}),{
  record:pending,action:'reject',recovery:held,onSaved:()=>{}
 });
 assert.ok(retry.html().includes(reason));await retry.submit();assert.equal(retry.calls[0].body,h.calls[0].body);
});

test('keep for retry guards all scheduling paths until the exact approval is recovered',async()=>{
 const screen=setup('OpportunityDetail',()=>{},{...context,detail:{opportunity},refresh:()=>assert.fail('discarded request')},'VolunteerWorkspace');
 const writable=()=>find(screen.tree(),n=>n.type.name==='ShiftList').props.write;
 const hoursProps=find(screen.tree(),n=>n.type.name==='VolunteerHours').props;
 const {client,...options}=hoursProps;
 const panel=setup('VolunteerHours',(path,options,n)=>n===1?data(pending):data(approved),options);
 await panel.mount();
 const card=find(panel.tree(),n=>n.type.name==='HourCard');
 card.props.open({action:'approve',signup,shift,record:pending});
 const form=reply=>{
  const {client,...props}=find(panel.tree(),n=>n.type.name==='HourDialog').props;
  return setup('HourDialog',reply,props);
 };
 const interrupted=form(()=>fail(0));await interrupted.submit();interrupted.click('Keep for retry');
 const disabled=(node,label)=>find(node,n=>n.type==='button'&&n.props.children===label)?.props.disabled;
 for(const action of ['Refresh opportunity','Back to opportunities'])assert.equal(disabled(screen.tree(),action),true);
 assert.equal(disabled(panel.tree(),'Refresh hours'),true);
 const offered=label=>Boolean(find(screen.tree(),n=>n.type==='button'&&n.props.children===label));
 assert.ok(!offered('Add shift')&&!offered('Close opportunity'));assert.equal(writable(),false);
 panel.click('Resume save');
 const resumed=form((path,{body})=>receipt(body,{replayed:true}));
 assert.match(resumed.html(),/Retry save/);await resumed.submit();await tick();
 assert.equal(resumed.calls[0].body,interrupted.calls[0].body);assert.match(panel.html(),/Current status · Approved/);
 assert.ok(!disabled(screen.tree(),'Refresh opportunity'));assert.ok(offered('Add shift'));assert.equal(writable(),true);
});
test('approved records do not tell the submitter a review is still required',async()=>{
 const h=setup('VolunteerHours',()=>data(approved),{identityId:actorIdentityId});
 await h.mount();const html=h.html();
 assert.match(html,/Approved by/);assert.doesNotMatch(html,/must review your submission|Reverse approval/);
});
test('a plain refresh after a verified save does not repeat its notice',async()=>{
 const h=setup('VolunteerHours',(path,opts,n)=>data(n===1?pending:approved));
 await h.mount();
 find(h.tree(),n=>n.type.name==='HourCard').props.open({action:'approve',signup,shift,record:pending});
 const c=command('approve',pending);
 await find(h.tree(),n=>n.type.name==='HourDialog').props.onSaved(c,receipt(c.body));
 const notice=()=>find(h.tree(),n=>n.props.className==='ev-notice');
 assert.ok(notice());
 await h.click('Refresh hours');await tick();
 assert.equal(notice(),undefined);
});
test('an hour decision not sent because confirmation was cancelled is not called unconfirmed until it is a retry',async()=>{
 const open=reply=>setup('HourDialog',reply,{record:pending,action:'approve',onSaved(){},onRefused(){}});
 const h=open(declined);await h.submit();saysNotSent(h.html());
 const lost=open((path,options,n)=>n===1?fail(0):declined());
 await lost.submit();await lost.submit();saysStillUnconfirmed(lost.html());assert.match(lost.html(),/Retry save/);
});
