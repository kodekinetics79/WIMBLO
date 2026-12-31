import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {zonedTime} from '../src/production/workspaceTime.js';
import {renderToStaticMarkup} from 'react-dom/server';
import {createMembershipApi,memberCommand,nextDay,renewable,accessFor} from '../src/production/MembershipApi.js';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';

function component(react=React,source='MembershipWorkspace'){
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


const plan={planId:randomUUID(),name:'Library friends',description:'Reading circle',active:true,graceDays:0,version:1};
const party={partyId:randomUUID(),partyType:'person',displayName:'王',version:3,status:'active'};
const reason='Requested at the desk',asOf='2028-02-29',at=asOf+'T11:00:00.000Z';
const term={renewalRequested:false,enrollmentId:randomUUID(),planId:plan.planId,planName:plan.name,planVersion:1,partyId:party.partyId,
 partyName:party.displayName,partyActive:true,partyVersion:party.version,version:1,startsOn:'2028-01-01',endsOn:asOf,
 status:'active',access:true,cancelledOn:null,graceDays:0,dueOn:null};
const renewed={...term,version:2,endsOn:'2029-02-28'};
const cancelled={...renewed,version:3,status:'cancelled',cancelledOn:asOf,access:false};
const actorIdentityId=randomUUID();
const event=(action,row,startsOn)=>({version:row.version,planVersion:row.planVersion,planName:row.planName,startsOn,endsOn:row.endsOn,
 action,reason,actorIdentityId,at});
const history=[event('enroll',term,term.startsOn),event('renew',renewed,'2028-03-01'),event('cancel',cancelled,'2028-03-01')];
const detail=(enrollment=term,events=history.slice(0,enrollment.version).reverse())=>({enrollment,events,asOf,page:1,hasMore:false});
const plans=(...rows)=>({plans:rows,page:1,hasMore:false});
const list=(...rows)=>({enrollments:rows,asOf,page:1,hasMore:false});
const enroll='/membership/enrollments',planBase='/membership/plans';
const data=(path,row=term,current=plan)=>path.startsWith(planBase)?plans(current):path.startsWith(enroll+'?')?list(row):detail(row);
const session=(reply,props={})=>setup('MembershipSession',reply,props);
const receipt=(body,action='renew',change={})=>({requestId:body.requestId,enrollmentId:term.enrollmentId,
 action,version:(body.expectedVersion||0)+1,replayed:false,...change});
function dialog(h,reply){
 const {client,...props}=find(h.tree(),n=>n.type.name==='MembershipDialog').props;
 return setup('MembershipDialog',reply,props,'MembershipDialog');
}
const input=(f,name,value)=>find(f.tree(),n=>n.props.name===name).props.onChange({target:{value}});
const fields={name:plan.name,description:plan.description,reason,startsOn:term.startsOn,endsOn:term.endsOn,party,plan};
test('only owners and admins manage plans, staff can maintain terms, suspended members read only',async()=>{
 for(const role of ['viewer','helper'])assert.equal(accessFor({...access,role}).read,false);
 assert.equal(accessFor({...access,role:'staff'}).plans,false);
 assert.equal(accessFor({...access,writable:false}).write,false);
 const staff=session(path=>data(path),{access:{...access,role:'staff'}});await staff.mount();
 assert.match(staff.html(),/Enroll member/);assert.match(staff.html(),/Collection is disabled\./);
 await staff.click('Plans');assert.match(staff.html(),/Library friends/);assert.doesNotMatch(staff.html(),/New plan|Edit plan|Retire plan/);
 const locked=session(path=>data(path),{access:{...access,writable:false}});await locked.mount();
 assert.doesNotMatch(locked.html(),/Enroll member/);await locked.click('Open enrollment');assert.doesNotMatch(locked.html(),/Renew membership|Cancel membership/);
});
test('plan command is versioned with explicit retirement, reopening, edit and no permission escalation',()=>{
 const save=memberCommand(access,'create',null,fields);
 assert.equal(save.path,planBase);assert.deepEqual(save.body,{requestId:save.body.requestId,expectedVersion:0,name:plan.name,description:plan.description,active:true,graceDays:0});
 const retire=memberCommand(access,'retire',plan,{});
 assert.equal(retire.path,planBase+'/'+plan.planId);assert.equal(retire.body.active,false);assert.equal(retire.body.expectedVersion,1);
 const reopen=memberCommand(access,'reopen',{...plan,active:false,version:2},{});
 assert.equal(reopen.body.active,true);assert.equal(reopen.body.expectedVersion,2);
 assert.throws(()=>memberCommand(access,'edit',plan,fields));
 assert.throws(()=>memberCommand({...access,role:'staff'},'retire',plan,{}));
 assert.throws(()=>memberCommand(access,'create',null,{...fields,name:'\ud800'}));
});
test('calendar arithmetic handles years 0001–9999 and never infers a price, duration or start after a gap',()=>{
 assert.equal(nextDay('0001-12-31'),'0002-01-01');assert.equal(nextDay('0099-12-31'),'0100-01-01');
 assert.equal(nextDay('2028-02-28'),asOf);assert.equal(nextDay('9999-12-31'),null);
 const c=memberCommand(access,'enroll',null,fields);
 assert.deepEqual(c.body,{requestId:c.body.requestId,planId:plan.planId,planVersion:1,partyId:party.partyId,partyVersion:3,startsOn:term.startsOn,endsOn:asOf,reason});
 for(const endsOn of ['0000-01-01','2027-02-29','2028-02-30','2027-12-31','2028-04-31'])
  assert.throws(()=>memberCommand(access,'enroll',null,{...fields,endsOn}));
 assert.throws(()=>memberCommand(access,'enroll',null,{...fields,plan:{...plan,active:false}}));
 assert.throws(()=>memberCommand(access,'enroll',null,{...fields,party:{...party,person:{isDeceased:true}}}));
 for(const reason of ['  ','a','ab','🎁x','a\nbc','a\u2066bc','x'.repeat(501)])assert.throws(()=>memberCommand(access,'enroll',null,{...fields,reason}));
 assert.ok(renewable(term,asOf,plan));assert.ok(renewable({...term,status:'lapsed',access:false},'2028-03-01',plan));
 assert.ok(!renewable({...term,status:'lapsed',access:false},'2028-03-02',plan));
 assert.ok(!renewable(term,asOf,{...plan,active:false}));
});
test('renewal binds the latest plan and current person version; cancellation needs only the enrollment version and reason',()=>{
 const cmd=memberCommand(access,'renew',{...term,asOf},{...fields,endsOn:renewed.endsOn,plan:{...plan,version:4}});
 assert.equal(cmd.path,enroll+'/'+term.enrollmentId+'/renew');
 assert.deepEqual(cmd.body,{requestId:cmd.body.requestId,expectedVersion:1,planVersion:4,partyVersion:3,endsOn:renewed.endsOn,reason});
 const cancel=memberCommand(access,'cancel',{...term,asOf,partyActive:false,access:false},{reason});
 assert.deepEqual(cancel.body,{requestId:cancel.body.requestId,expectedVersion:1,reason});
 assert.throws(()=>memberCommand(access,'renew',{...term,asOf},fields));
 assert.throws(()=>memberCommand(access,'cancel',{...cancelled,asOf},fields));
});
test('CRM finder accepts a single character, distinguishes names by ID and excludes retired, deceased and wrong party types',async()=>{
 const org={...party,partyId:randomUUID(),partyType:'organization'};
 let url;
 const api=createMembershipApi({request:async path=>{url=path;return {parties:[party,org,{...party,status:'inactive'},
  {...party,person:{isDeceased:true}},{...party,importRetiredAt:at},{...party,partyType:'household'}]};}});
 const data=await api.search('王',0);assert.equal(data.rows.length,2);assert.equal(data.rows[1].partyId,org.partyId);
 assert.ok(url.includes(encodeURIComponent('王')));
});
test('mismatched effective access, missing history, bad dates and unrelated rows fail closed',async()=>{
 for(const invalid of [detail({...term,access:false}),detail({...term,partyActive:false}),detail({...term,status:'expired'}),detail(term,[]),
  detail({...term,endsOn:'2028-02-31'}),detail({...term,enrollmentId:randomUUID()}),detail(renewed,[{...history[1],startsOn:'2028-03-02'},history[0]])]){
  await assert.rejects(createMembershipApi({request:async()=>invalid}).detail(term.enrollmentId,1));
 }
});
test('retiring the plan preserves earlier access while blocking renewal; cancellation remains available',async()=>{
 const h=session(path=>data(path,term,{...plan,active:false,version:2}));await h.mount();await h.click('Open enrollment');
 assert.match(h.html(),/Access granted/);assert.match(h.html(),/retired/i);assert.doesNotMatch(h.html(),/Renew membership/);
 assert.match(h.html(),/Cancel membership/);assert.ok(h.html().includes(actorIdentityId)&&h.html().includes(reason));
});
test('interrupted renewal remains locked through dismissal and retry, then verifies the latest retained status',async()=>{
 const h=session((path,opts,n)=>data(path,n>3?cancelled:term));await h.mount();await h.click('Open enrollment');h.click('Renew membership');
 const f=dialog(h,(path,opts)=>opts.method==='POST'?fail(503):plans(plan));await f.mount();
 input(f,'endsOn',renewed.endsOn);input(f,'reason',reason);await f.submit();assert.match(f.html(),/Save unconfirmed/);f.click('Keep for retry');
 assert.ok(find(h.tree(),n=>n.props.children==='Plans').props.disabled);assert.doesNotMatch(h.html(),/Cancel membership|Renew membership/);
 h.click('Resume save');const retry=dialog(h,(path,{body})=>receipt(body,'renew',{replayed:true}));
 await retry.mount();await retry.submit();await tick();assert.equal(retry.calls[0].body,f.calls.at(-1).body);
 assert.match(h.html(),/Access blocked/);assert.match(h.html(),/Cancelled/);assert.match(h.html(),/newer/i);
});
test('stale and revoked changes hide outdated records and instruct the operator',async()=>{
 for(const code of [403,404,409]){
  const h=session(path=>data(path));await h.mount();await h.click('Open enrollment');h.click('Cancel membership');
  const f=dialog(h,()=>fail(code));input(f,'reason',reason);await f.submit();
  assert.match(h.html(),code===403?/Sign out and sign in again/:/role="alert"/);
  assert.doesNotMatch(h.html(),/Cancel membership|Library friends|private diagnostic/);
 }
});

test('new plan form preserves literal characters and reloads only after the matching receipt',async()=>{
 let accepted=false;
 const h=session(path=>path.startsWith(planBase)?plans(...(accepted?[plan]:[])):list());
 await h.mount();await h.click('Plans');h.click('New plan');
 const f=dialog(h,(path,{body},n)=>{
  assert.equal(path,planBase);
  const result={requestId:body.requestId,planId:plan.planId,version:1,active:true,replayed:n===2};
  if(n===1)return {...result,active:false};
  accepted=true;return result;
 });
 input(f,'name',plan.name);input(f,'description',plan.description);
 await f.submit();assert.match(f.html(),/Save unconfirmed/);
 await f.submit();await tick();assert.equal(f.calls[0].body,f.calls[1].body);
 assert.match(h.html(),/Plan saved/);assert.match(h.html(),/Library friends/);
});
test('one-day schedules, expired terms, cancelled and inactive records display access as blocked',async()=>{
 const today={...term,startsOn:asOf};
 const rows=[today,{...term,startsOn:'2028-03-01',endsOn:'2028-03-01',status:'scheduled',access:false},
  {...term,endsOn:'2028-02-28',status:'lapsed',access:false},cancelled,{...term,partyActive:false,access:false}]
  .map(r=>({...r,enrollmentId:randomUUID()}));
 const h=session(()=>list(...rows));await h.mount();
 assert.equal(h.html().match(/Access granted/g).length,1);assert.equal(h.html().match(/Access blocked/g).length,4);
 assert.match(h.html(),/Scheduled/);assert.match(h.html(),/Lapsed/);assert.match(h.html(),/Cancelled/);
});
test('literal searches discard old replies including before a new name is submitted',async()=>{
 let finish;
 const h=session((path,opts,n)=>n===2?new Promise(done=>{finish=done;}):list());
 await h.mount();const search=value=>find(h.tree(),n=>n.props.type==='search').props.onChange({target:{value}});
 search('Gardens + 100%');const delayed=h.submit();search('Next');await h.submit();
 finish(list(term));await delayed;assert.ok(h.calls[1].signal.aborted);
 assert.equal(h.calls[1].path,'/membership/enrollments?q=Gardens+%2B+100%25&page=1');assert.doesNotMatch(h.html(),/Library friends/);
});
test('plan resolution for renewals uses the latest revision even when listed on another page',async()=>{
 const first={...plans(...Array.from({length:25},()=>({...plan,planId:randomUUID()}))),hasMore:true};
 const latest={...plan,name:'Newest plan',version:4};
 const h=session(path=>path.startsWith(planBase)?path.endsWith('=1')?first:{...plans(latest),page:2}:data(path));
 await h.mount();await h.click('Open enrollment');
 assert.match(h.html(),/Newest plan/);assert.match(h.html(),/Library friends/);
 h.click('Renew membership');const f=dialog(h,path=>path.endsWith('=1')?first:{...plans(latest),page:2});
 await f.mount();assert.match(f.html(),/Current plan version 4/);
});
test('paging term history detects a new decision, prevents stale edits and requires a fresh first page',async()=>{
 const day=n=>'2028-02-'+String(n).padStart(2,'0');
 const records=Array.from({length:27},(_,i)=>event(i?'renew':'enroll',{...term,version:i+1,endsOn:day(i+1)},day(i+1)));
 const record=n=>({...term,version:n,startsOn:day(1),endsOn:day(n),status:'lapsed',access:false});
 let latest=26;
 const h=session(path=>{
  if(path.startsWith(planBase))return plans(plan);
  if(path.startsWith(enroll+'?'))return list(record(26));
  const page=path.endsWith('=2')?2:1;
  if(page===2)latest=27;
  return {...detail(record(latest),records.slice(0,latest).reverse().slice((page-1)*25,page*25)),page,hasMore:page===1};
 });
 await h.mount();await h.click('Open enrollment');await h.click('Older terms');
 assert.match(h.html(),/history changed/);assert.doesNotMatch(h.html(),/Library friends|Renew membership/);
 await h.click('Reload');assert.match(h.html(),/Version 27/);
});
test('an accepted enrollment with a failed follow-up read retries only that read',async()=>{
 const h=session((path,opts,n)=>n===1?list():n===2?fail(503):data(path));
 await h.mount();h.click('Enroll member');
 const f=dialog(h,(path,{body})=>body?receipt(body,'enroll'):plans(plan));await f.mount();
 input(f,'planId',plan.planId);find(f.tree(),n=>n.type.name==='MemberPicker').props.onChange(party);
 input(f,'startsOn',term.startsOn);input(f,'endsOn',term.endsOn);input(f,'reason',reason);
 await f.submit();await tick();assert.match(h.html(),/Save accepted/);await h.click('Reload');
 assert.match(h.html(),/Access granted/);assert.equal(f.calls.filter(c=>c.method==='POST').length,1);
 assert.equal(f.calls.at(-1).body.partyVersion,party.version);assert.ok(h.calls.every(c=>!c.method));
});

test('staff discover pending requests by name and recheck the current revision without loading helper identities',async()=>{
 const row={...term,renewalRequested:true};
 const h=session(path=>path.endsWith('/renewal-request')?{requested:false,version:row.version}:data(path,row),{access:{...access,role:'staff'}});
 await h.mount();assert.match(h.html(),/Renewal requested/);await h.click('Open enrollment');assert.match(h.html(),/Renewal requested/);
 assert.match(h.html(),/Renew membership/);assert.doesNotMatch(h.html(),/Member access|Grant access/);
 await h.click('Refresh request');assert.doesNotMatch(h.html(),/Renewal requested/);
 assert.ok(h.calls.every(c=>!c.path.endsWith('/access')));
});
test('unconfirmed admin access actions keep the exact enrollment open',async()=>{
 const h=session(path=>data(path));await h.mount();await h.click('Open enrollment');
 const child=find(h.tree(),n=>n.type.name==='MemberSelfAccess');child.props.onRecovery(true);
 for(const label of ['Renew membership','Cancel membership','Plans','Enrollments','Refresh enrollment','Back to enrollments','Refresh request']){
  assert.ok(find(h.tree(),n=>n.props.children===label).props.disabled);
 }
 child.props.onRecovery(false);await h.click('Back to enrollments');assert.match(h.html(),/Open enrollment/);
});

test('an access retry supersedes a pending read and refreshes the badge even from a locked render',async()=>{
 const row={...term,renewalRequested:true};let finish,reads=0;
 const h=session(path=>path.endsWith('/renewal-request')?(++reads===1?new Promise(done=>{finish=done;}):
  {requested:false,version:row.version}):data(path,row));
 await h.mount();await h.click('Open enrollment');
 const first=h.click('Refresh request');
 const child=()=>find(h.tree(),n=>n.type.name==='MemberSelfAccess').props;
 child().onRecovery(true);
 assert.ok(h.calls.at(-1).signal.aborted);
 const replay=child();replay.onRecovery(false);await replay.onReset();
 finish({requested:true,version:row.version});await first;
 assert.equal(reads,2);assert.doesNotMatch(h.html(),/Renewal requested/);
});

test('history times follow the workspace zone and language while calendar days do not shift',async()=>{
 for(const [timeZone,locale] of [['America/Los_Angeles','de-DE'],['Pacific/Kiritimati','en-GB']]){
  const h=session(path=>data(path,cancelled),{access:{...access,timeZone,locale}});
  await h.mount();await h.click('Open enrollment');const html=h.html().replaceAll('<!-- -->','');
  assert.ok(html.includes(zonedTime(at,timeZone,locale)),timeZone);
  assert.ok(html.includes(cancelled.startsOn+' through '+cancelled.endsOn+' inclusive'),timeZone);
  // Program access is decided on UTC calendar days, so these keep their label.
  assert.ok(html.includes('Cancelled on '+asOf+' UTC'),timeZone);assert.ok(html.includes('As of '+asOf+' UTC'),timeZone);
 }
});

const graced={...term,endsOn:'2028-02-27',graceDays:5,status:'grace',access:true,dueOn:'2028-01-01'};

test('the browser verifies grace and lapsed rows and keeps renewal open through grace only',async()=>{
 const read=row=>createMembershipApi({request:async()=>list(row)}).list('',1);
 await read(graced);
 await read({...term,endsOn:'2028-02-27',status:'lapsed',access:false});
 await assert.rejects(read({...graced,status:'active'}));
 await assert.rejects(read({...graced,status:'lapsed',access:false}));
 await assert.rejects(read({...graced,graceDays:91}));
 assert.equal(renewable(graced,asOf,plan),true);
 assert.equal(renewable({...graced,endsOn:'2028-02-23'},asOf,plan),false);
 assert.throws(()=>memberCommand(access,'cancel',{...graced,asOf},fields),/Only active and scheduled/);
});

test('plan form takes a grace period of 0 to 90 days and verifies it after saving',()=>{
 const command=memberCommand(access,'create',null,{...fields,graceDays:'14'});
 assert.equal(command.body.graceDays,14);
 for(const graceDays of ['','-1','91','1.5','x'])
  assert.throws(()=>memberCommand(access,'create',null,{...fields,graceDays}),/0 to 90/);
 assert.equal(memberCommand(access,'edit',plan,{...fields,graceDays:'7'}).body.graceDays,7);
 assert.equal(memberCommand(access,'retire',{...plan,graceDays:9},fields).body.graceDays,9);
 assert.throws(()=>memberCommand(access,'edit',plan,{...fields,graceDays:'0'}),/Change the plan/);
 const form=setup('MembershipDialog',()=>({}),{action:'create',row:null},'MembershipDialog').html();
 assert.match(form,/<label>Grace period \(days\)<input[^>]*type="number"[^>]*min="0"[^>]*max="90"[^>]*value="0"/);
});

test('rows show grace and the dues date, and the attention view lists each group with a follow-up',async()=>{
 const followed=[];
 const h=session((path,options)=>{
  if(path.startsWith('/membership/attention?')){
   const view=new URLSearchParams(path.split('?')[1]).get('view');
   return {view,asOf,page:1,hasMore:false,enrollments:view==='grace'?[graced]:view==='overdue'?[{...graced,overdueSince:'2028-01-01'}]:[],...(view==='overdue'?{paymentsKnown:true}:{})};
  }
  if(path.endsWith('/follow-up')){followed.push(options.body);return {enrollmentId:term.enrollmentId,version:1,taskId:randomUUID(),created:followed.length===1};}
  return data(path,graced);
 });
 await h.mount();
 assert.match(h.html(),/In grace period/);assert.match(h.html(),/Grace period until 2028-03-03/);assert.match(h.html(),/Dues due 2028-01-01/);
 await h.click('Attention');
 assert.equal(h.calls.at(-1).path,'/membership/attention?view=ending&page=1');
 assert.match(h.html(),/No enrollments need attention in this group/);
 await h.click('In grace period');assert.match(h.html(),/Access granted/);
 await h.click('Create follow-up task');await tick();
 assert.deepEqual(followed[0],{expectedVersion:1});assert.match(h.html(),/Follow-up task created and assigned to you/);
 await h.click('Create follow-up task');await tick();assert.match(h.html(),/A follow-up task for this term already exists/);
 await h.click('Unpaid dues');assert.match(h.html(),/Dues unpaid since 2028-01-01/);
 const staff=session(path=>path.startsWith('/membership/attention?')?{view:'ending',asOf,page:1,hasMore:false,enrollments:[]}:data(path),
  {access:{...access,role:'staff'}});
 await staff.mount();await staff.click('Attention');assert.doesNotMatch(staff.html(),/Unpaid dues/);
});

test('when Payments is off the unpaid view says status is unknown and claims nothing',async()=>{
 const h=session(path=>{
  if(!path.startsWith('/membership/attention?'))return data(path);
  const view=new URLSearchParams(path.split('?')[1]).get('view');
  return {view,asOf,page:1,hasMore:false,enrollments:[],...(view==='overdue'?{paymentsKnown:false}:{})};
 });
 await h.mount();await h.click('Attention');await h.click('Unpaid dues');
 assert.match(h.html(),/cannot tell which dues are unpaid/);assert.doesNotMatch(h.html(),/No enrollments need attention|Dues unpaid since/);
 await assert.rejects(createMembershipApi({request:async()=>({view:'overdue',asOf,page:1,hasMore:false,enrollments:[]})}).attention('overdue',1));
});
test('a membership change not sent because confirmation was cancelled is not called unconfirmed until it is a retry',async()=>{
 const open=async reply=>{const h=session(path=>data(path,term));await h.mount();await h.click('Open enrollment');h.click('Renew membership');
  const f=dialog(h,(path,opts)=>opts.method==='POST'?reply():plans(plan));await f.mount();
  input(f,'endsOn',renewed.endsOn);input(f,'reason',reason);await f.submit();return f;};
 saysNotSent((await open(declined)).html());
 let tries=0;
 const lost=await open(()=>++tries===1?fail(503):declined());
 await lost.submit();saysStillUnconfirmed(lost.html());assert.match(lost.html(),/Retry save/);
});
