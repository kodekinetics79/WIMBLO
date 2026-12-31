import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {zonedTime} from '../src/production/workspaceTime.js';
import {renderToStaticMarkup} from 'react-dom/server';
import {duesCommand,createDuesApi,formatDues} from '../src/production/MembershipDuesApi.js';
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
 const client={request:async(path,options)=>{
  // The payment status read has its own tests; it is not one of the dues calls counted here.
  if(path.startsWith('/payment-status?'))return path.split('ids=')[1].split(',').map(item=>({id:item.split(':')[0],part:item.split(':')[1],status:'unpaid'}));
  calls.push({path,...options});return reply(path,options,calls.length);}};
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

const {enrollmentId}=term;
const root=enroll+'/'+enrollmentId+'/dues';
const kwd={amountMinor:12346,currency:'KWD',currencyScale:3};
const first={...kwd,version:1,status:'assessed',dueOn:term.startsOn,reason:'Internal schedule',actorIdentityId,at};
const removed={...first,version:2,status:'void',reason:'Wrong amount'};
const last={...first,version:3,amountMinor:900,reason:'Corrected amount'};
const line={termVersion:1,planName:plan.name,startsOn:term.startsOn,endsOn:term.endsOn,assessment:null};
const total=assessment=>({currency:assessment.currency,currencyScale:assessment.currencyScale,assessedMinor:String(assessment.amountMinor)});
const dues=(assessment=null,changes={})=>({enrollmentId,enrollmentVersion:1,cancelled:false,page:1,hasMore:false,
 totals:assessment?.status==='assessed'?[total(assessment)]:[],terms:[{...line,assessment}],...changes});
const trail=(...events)=>({enrollmentId,termVersion:1,page:1,hasMore:false,events});
const receipt=(body,patch={})=>({requestId:body.requestId,enrollmentId,termVersion:1,status:body.action==='assess'?'assessed':'void',
 version:body.expectedVersion+1,replayed:false,...patch});
const panel=(reply,props={})=>setup('MembershipDues',reply,{enrollment:term,onRecovery(){},onRefused(){},...props},'MembershipDues');
const fields={amount:'12.346',currency:'KWD',reason};
const input=(h,name,value)=>find(h.tree(),n=>n.props.name===name).props.onChange({target:{value}});
const fill=h=>Object.entries(fields).forEach(([key,value])=>input(h,key,value));
test('dues stay private to owners and admins, suspended administrators can read only',async()=>{
 const staff=session(path=>data(path),{access:{...access,role:'staff'}});await staff.mount();await staff.click('Open enrollment');
 assert.doesNotMatch(staff.html(),/Membership dues/);assert.ok(!find(staff.tree(),n=>n.type.name==='MembershipDues'));
 const h=panel(()=>dues(),{access:{...access,writable:false}});await h.mount();
 assert.match(h.html(),/Not assessed/);assert.doesNotMatch(h.html(),/Assess dues/);
 for(const change of [{role:'staff'},{role:'helper'},{writable:false},{admin:false}])
  assert.throws(()=>duesCommand({...access,...change},term,line,'assess',fields));
});
test('typed amounts are exact integer minor units with no assumed currency or price',()=>{
 for(const [currency,amount,amountMinor,currencyScale] of [['KWD','12.346',12346,3],['JPY','901',901,0],['USD','90.01',9001,2],['USD','90071992547409.91',Number.MAX_SAFE_INTEGER,2]]){
  const cmd=duesCommand(access,renewed,line,'assess',{currency,amount,reason});
  assert.equal(cmd.path,root+'/1');assert.deepEqual(cmd.body,{requestId:cmd.body.requestId,expectedTermVersion:2,expectedVersion:0,
   action:'assess',amountMinor,currency,currencyScale,reason});
 }
 for(const [currency,amount] of [['','10'],['ZZZ','30'],['JPY','1.0'],['USD','2.001'],['USD','90071992547409.92'],
  ['KWD','-1'],['KWD','0'],['KWD','1e3'],['KWD','12.3465']])assert.throws(()=>duesCommand(access,term,line,'assess',{currency,amount,reason}));
 for(const reason of ['  ','🎁a','a\nreason','\ud800','x'.repeat(501)])assert.throws(()=>duesCommand(access,term,line,'assess',{...fields,reason}));
});
test('a due date is optional, sent only when assessing, shown, and confirmed after saving',async()=>{
 assert.equal(duesCommand(access,term,line,'assess',{...fields,dueOn:asOf}).body.dueOn,asOf);
 assert.throws(()=>duesCommand(access,term,line,'assess',{...fields,dueOn:'2027-02-29'}));
 assert.ok(!('dueOn' in duesCommand(access,term,{...line,assessment:first},'void',{...fields,dueOn:asOf}).body));
 await assert.rejects(createDuesApi({request:async()=>dues({...first,dueOn:undefined})}).list(term,1));
 const h=panel(()=>dues(first));await h.mount();assert.match(h.html().replaceAll('<!-- -->',''),new RegExp('Due '+term.startsOn));
 const form=panel(()=>dues());await form.mount();form.click('Assess dues');
 assert.equal(find(form.tree(),n=>n.props.name==='dueOn').props.value,term.startsOn);
});
test('void copies the exact original amount even after cancellation or inactivity, without automatic adjustment',()=>{
 const assessed={...line,assessment:first};
 for(const row of [cancelled,{...term,partyActive:false,access:false}]){
  assert.throws(()=>duesCommand(access,row,line,'assess',fields));
  const cmd=duesCommand(access,row,assessed,'void',{amount:'10',currency:'JPY',reason});
  assert.deepEqual(cmd.body,{requestId:cmd.body.requestId,expectedTermVersion:row.version,expectedVersion:1,action:'void',...kwd,reason});
 }
 assert.throws(()=>duesCommand(access,term,assessed,'assess',fields));
 assert.throws(()=>duesCommand(access,term,line,'void',fields));
 assert.equal(duesCommand(access,term,{...line,assessment:removed},'assess',fields).body.expectedVersion,2);
});
test('totals retain precision beyond JS safe integers and do not convert currencies',async()=>{
 const huge={...first,amountMinor:Number.MAX_SAFE_INTEGER};
 const second={...line,termVersion:2,startsOn:'2028-03-01',endsOn:renewed.endsOn,assessment:huge};
 const values=dues(huge,{enrollmentVersion:2,terms:[second,{...line,assessment:huge}],
  totals:[{...total(huge),assessedMinor:'18014398509481982'}]});
 const h=panel(()=>values,{enrollment:renewed});await h.mount();
 assert.match(h.html(),/18014398509481\.982/);assert.match(h.html(),/KWD 9007199254740\.991/);
 assert.equal(formatDues('32','JPY'),'32');
});
test('stale enrollment headers, missing terms and impossible summaries fail closed',async()=>{
 for(const change of [{enrollmentId:randomUUID()},{enrollmentVersion:2},{cancelled:true},{page:2},{terms:[]},{totals:[]},{hasMore:true},
  {totals:[total(first),total(first)]},{totals:[{...total(first),assessedMinor:'12345'}]},
  {terms:[{...line,assessment:{...first,currencyScale:2}}]},{terms:[{...line,assessment:{...first,amountMinor:0}}]}]){
  await assert.rejects(createDuesApi({request:async()=>dues(first,change)}).list(term,1));
 }
});
test('lost assessment reply resumes the same command and a newer void remains visible',async()=>{
 const locks=[];
 const h=panel((path,{body},n)=>n===1?dues():n===2?fail(503):n===3?receipt(body,{replayed:true}):dues(removed),
  {onRecovery:v=>locks.push(v)});
 await h.mount();h.click('Assess dues');fill(h);await h.submit();assert.match(h.html(),/Save unconfirmed/);h.click('Keep for retry');
 assert.equal(locks.at(-1),true);assert.doesNotMatch(h.html(),/Refresh dues|Assess dues/);
 h.click('Resume save');await h.submit();await tick();assert.equal(h.calls[1].body,h.calls[2].body);assert.equal(locks.at(-1),false);
 assert.match(h.html(),/newer/i);assert.match(h.html(),/Void/);assert.doesNotMatch(h.html(),/Void dues/);
});
test('verified history retains amounts, actors and reasons, stale history never replaces current assessments',async()=>{
 const h=panel((path,o,n)=>n===2?trail(last,removed,first):n===4?trail(first):dues(last));await h.mount();await h.click('Dues history');
 assert.equal(h.calls[1].path,root+'/1?page=1');assert.ok(h.html().includes(actorIdentityId));
 for(const item of [first,removed,last])assert.ok(h.html().includes(item.reason));
 await h.click('Back to dues');await h.click('Dues history');assert.match(h.html(),/role="alert"/);assert.doesNotMatch(h.html(),/Internal schedule/);
});
test('a mismatched receipt retries exactly, an accepted but unreadable assessment retries the read only',async()=>{
 const h=panel((path,{body},n)=>n===1?dues():n===2?receipt(body,{termVersion:2}):n===3?receipt(body,{replayed:true}):
  n===4?fail(503):dues({...first,reason}));
 await h.mount();h.click('Assess dues');fill(h);await h.submit();assert.match(h.html(),/Retry save/);await h.submit();await tick();
 assert.match(h.html(),/accepted/i);await h.click('Refresh dues');assert.match(h.html(),/Void dues/);
 assert.equal(h.calls[1].body,h.calls[2].body);assert.equal(h.calls.filter(c=>c.method==='POST').length,2);
});
test('parent enrollment actions and helper access cannot discard an uncertain dues command',async()=>{
 const h=session(path=>data(path));await h.mount();await h.click('Open enrollment');
 const p=find(h.tree(),n=>n.type.name==='MembershipDues').props;p.onRecovery(true);
 for(const label of ['Plans','Enrollments','Refresh request','Refresh enrollment','Cancel membership','Renew membership'])
  assert.ok(find(h.tree(),n=>n.props.children===label).props.disabled);
 assert.ok(!find(h.tree(),n=>n.type.name==='MemberSelfAccess'));p.onRecovery(false);await h.click('Back to enrollments');
});

test('dues page two keeps exact independent currency totals and binds the oldest immutable source term',async()=>{
 const day=n=>'2028-02-'+String(n).padStart(2,'0');
 const row={...term,version:26,startsOn:day(1),endsOn:day(26)};
 const yen={...first,currency:'JPY',currencyScale:0,amountMinor:901};
 const items=Array.from({length:26},(_,index)=>({...line,termVersion:index+1,startsOn:day(index+1),endsOn:day(index+1),
  assessment:index===0?first:index===25?yen:null})).reverse();
 const totals=[total(yen),total(first)];
 const h=panel((path,o,n)=>dues(null,{terms:n===1?items.slice(0,25):items.slice(25),page:n,hasMore:n===1,totals,enrollmentVersion:26}),{enrollment:row});
 await h.mount();assert.match(h.html(),/JPY 901/);assert.match(h.html(),/12.346/);
 await h.click('Older dues terms');assert.equal(h.calls[1].path,root+'?page=2');assert.match(h.html(),/KWD 12.346/);
 const cmd=duesCommand(access,row,items.at(-1),'void',{reason});
 assert.equal(cmd.path,root+'/1');assert.equal(cmd.body.expectedTermVersion,26);
});
test('after cancellation retained dues are visible, cannot be reassessed and can still be voided',async()=>{
 const row={...term,status:'cancelled',cancelledOn:asOf,version:2,access:false};
 const h=panel((path,{body},n)=>n===2?receipt(body):dues(n===1?first:{...removed,reason},{cancelled:true,enrollmentVersion:2}),{enrollment:row});
 await h.mount();h.click('Void dues');assert.match(h.html(),/KWD 12.346/);
 assert.ok(!find(h.tree(),n=>n.props.name==='amount'));input(h,'reason',reason);await h.submit();await tick();
 assert.equal(h.calls[1].body.expectedTermVersion,2);assert.equal(h.calls[1].body.amountMinor,first.amountMinor);
 assert.match(h.html(),/Dues history/);assert.doesNotMatch(h.html(),/Assess dues|Void dues/);
});
test('dues history reaches older decisions and rejects changed source receipts',async()=>{
 const events=Array.from({length:26},(_,i)=>({...first,version:26-i,status:i%2?'assessed':'void',reason:'Source '+(26-i)}));
 const h=panel((path,o,n)=>n===1?dues(events[0]):n===2?{...trail(...events.slice(0,25)),hasMore:true}:{...trail(events[25]),page:2});
 await h.mount();await h.click('Dues history');await h.click('Older decisions');assert.match(h.html(),/>Source 1</);
 assert.equal(h.calls[2].path,root+'/1?page=2');
 const invalid=trail(removed,{...first,amountMinor:4});
 await assert.rejects(createDuesApi({request:async()=>invalid}).history(term,{...line,assessment:removed},1));
});
test('denied access and stale enrollment responses clear private decisions; late loads after navigation are ignored',async()=>{
 const refused=[];
 const h=panel((path,o,n)=>n===1?dues(first):fail(403),{onRefused:status=>refused.push(status)});
 await h.mount();await h.click('Refresh dues');assert.deepEqual(refused,[403]);assert.doesNotMatch(h.html(),/Internal schedule/);
 const stale=panel((path,o,n)=>n===1?dues(first):dues(first,{enrollmentVersion:2}));
 await stale.mount();await stale.click('Refresh dues');assert.match(stale.html(),/Refresh enrollment/);assert.doesNotMatch(stale.html(),/KWD 12.346/);
 let finish;const late=panel(()=>new Promise(done=>{finish=done;}));const cleanup=await late.mount();cleanup();
 finish(dues(first));await tick();assert.ok(late.calls[0].signal.aborted);assert.doesNotMatch(late.html(),/Internal schedule/);
});

test('dues times follow the workspace zone and language while term days stay as recorded',async()=>{
 for(const [timeZone,locale] of [['America/Los_Angeles','de-DE'],['Pacific/Kiritimati','en-GB']]){
  const h=panel(()=>dues(first),{access:{...access,timeZone,locale}});await h.mount();const html=h.html();
  assert.ok(html.includes(zonedTime(at,timeZone,locale)),timeZone);assert.doesNotMatch(html,/ UTC/);
  assert.ok(html.includes(term.startsOn+' through '+term.endsOn+' inclusive'),timeZone);
 }
});
test('a dues change not sent because confirmation was cancelled releases the enrollment and is not called unconfirmed',async()=>{
 const locks=[];
 const h=panel((path,o,n)=>n===1?dues():declined(),{onRecovery:v=>locks.push(v)});
 await h.mount();h.click('Assess dues');fill(h);await h.submit();saysNotSent(h.html());assert.equal(locks.at(-1),false);
 const lost=panel((path,o,n)=>n===1?dues():n===2?fail(503):declined(),{onRecovery:v=>locks.push(v)});
 await lost.mount();lost.click('Assess dues');fill(lost);await lost.submit();await lost.submit();
 saysStillUnconfirmed(lost.html());assert.equal(locks.at(-1),true);assert.match(lost.html(),/Retry save/);
});
