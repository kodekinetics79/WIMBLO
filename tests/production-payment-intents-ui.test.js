import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createPaymentsApi,paymentCommand,actionsFor,verifySaved,accessFor} from '../src/production/PaymentsApi.js';
import {NO_PAYMENT_PROVIDER} from '../shared/providerNotices.js';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';

const notice=/Not available yet: no payment provider is connected\./g;

function component(react=React,source='PaymentsWorkspace'){
 const entry=fileURLToPath(new URL('../src/production/'+source+'.jsx',import.meta.url));
 const result=buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports',result.outputFiles[0].text)(id=>{assert.equal(id,'react');return react;},module,module.exports);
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
  useContext:context=>context._currentValue,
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



const party={partyId:randomUUID(),partyType:'person',displayName:'王',version:2,status:'active'};
const fields={party,currency:'KWD',amount:'12.346'};
const money={amountMinor:12346,currency:'KWD',currencyScale:3};
const intentId=randomUUID(),at='2026-12-04T11:00:00.000Z';
const prepared={intentId,...money,partyId:party.partyId,partyName:party.displayName,partyActive:true,partyVersionCurrent:true,version:1,status:'prepared',createdAt:at,updatedAt:at};
const cancelled={...prepared,status:'cancelled',version:2};
const simulated={...prepared,status:'simulated',version:2};
const capture={eventId:randomUUID(),type:'capture',...money,at};
const base='/payments/intents',path=base+'/'+intentId;
const list=(...intents)=>({provider:'test',intents,page:1,hasMore:false});
function balances(refundedMinor=0,disputedMinor=0,lostMinor=0,capturedMinor=money.amountMinor){
 return {capturedMinor,refundedMinor,disputedMinor,lostMinor,availableMinor:capturedMinor-refundedMinor-disputedMinor-lostMinor};
}
const detail=(intent=prepared,provider='test')=>({provider,intent,settlement:null,page:1,hasMore:false,
 balances:balances(0,0,0,intent.status==='simulated'?intent.amountMinor:0),events:intent.status==='simulated'?[capture]:[]});
const receipt=(body,status,patch={})=>({intentId,requestId:body.requestId,version:(body.expectedVersion||0)+1,status,replayed:false,...patch});
const session=(reply,props={})=>setup('PaymentsSession',reply,props);
function dialog(h,reply){
 const {client,...props}=find(h.tree(),n=>n.type.name==='PaymentsDialog').props;
 return setup('PaymentsDialog',reply,props,'PaymentsDialog');
}
const input=(h,name,value)=>find(h.tree(),n=>n.props.name===name).props.onChange({target:{value}});
test('staff, viewer, helper and demo sessions cannot open Payments; suspension disables all writes',async()=>{
 for(const role of ['staff','helper','viewer']){
  assert.equal(accessFor({...access,role}).read,false);
  const html=renderToStaticMarkup(React.createElement(component().default,{client:{},access:{...access,role}}));
  assert.doesNotMatch(html,/New planned payment|Open planned payment/);
 }
 assert.doesNotMatch(renderToStaticMarkup(React.createElement(component().default,{client:{synthetic:true},access})),/New planned payment/);
 const h=session((p,o,n)=>n===1?list(prepared):detail(),{access:{...access,writable:false}});
 await h.mount();assert.doesNotMatch(h.html(),/New planned payment/);await h.click('Open planned payment');assert.doesNotMatch(h.html(),/Record practice payment|Cancel planned payment/);
});
test('preparation contains only a reviewed active party, integer minor units and explicit scale',()=>{
 for(const [currency,amount,amountMinor,currencyScale] of [['KWD','12.346',12346,3],['JPY','1500',1500,0],
  ['USD','0.05',5,2],['USD','90071992547409.91',Number.MAX_SAFE_INTEGER,2]]){
  assert.throws(()=>paymentCommand(access,'disabled','prepare',null,{party,currency,amount}));
  const cmd=paymentCommand(access,'test','prepare',null,{party,currency,amount,reason:'never submit',secret:'private'});
  assert.equal(cmd.path,base);
  assert.deepEqual(cmd.body,{requestId:cmd.body.requestId,partyId:party.partyId,partyVersion:2,amountMinor,currency,currencyScale});
 }
 for(const [currency,amount] of [['','10'],['JPY','1.0'],['KWD','0'],['KWD','0.0001'],['USD','123,45'],['USD','90071992547409.92'],['ZZZ','1']])
  assert.throws(()=>paymentCommand(access,'test','prepare',null,{party,currency,amount}));
 for(const patch of [{person:{isDeceased:true}},{status:'inactive'},{importRetiredAt:at},{version:0}])
  assert.throws(()=>paymentCommand(access,'test','prepare',null,{...fields,party:{...party,...patch}}));
});
test('test provider permits one explicit simulation only, while inactive party or disabled mode still allows cancellation',()=>{
 assert.deepEqual(actionsFor(access,'test',prepared).sort(),['cancel','simulate']);
 assert.deepEqual(actionsFor(access,'disabled',prepared),['cancel']);
 for(const status of [cancelled,simulated])assert.deepEqual(actionsFor(access,'test',status),[]);
 const inactive={...prepared,partyActive:false};
 assert.deepEqual(actionsFor(access,'test',inactive),['cancel']);
 for(const [provider,item] of [['disabled',prepared],['test',inactive],['test',simulated],['unknown',prepared]])assert.throws(()=>paymentCommand(access,provider,'simulate',item));
 for(const action of ['simulate','cancel']){
  const cmd=paymentCommand(access,'test',action,prepared,fields);
  assert.equal(cmd.path,path+'/'+action);assert.deepEqual(cmd.body,{requestId:cmd.body.requestId,expectedVersion:1});
 }
});
test('the contact picker supports one character names, exact IDs and organizations and never selects a retired party',async()=>{
 const org={...party,partyType:'organization',partyId:randomUUID()};
 let url;const api=createPaymentsApi({request:async p=>{url=p;return {parties:[party,org,{...party,status:'inactive'},
  {...party,person:{isDeceased:true}},{...party,importRetiredAt:at}]};}});
 const result=await api.search('王',0);assert.ok(url.includes(encodeURIComponent('王')));
 assert.deepEqual(result.rows.map(item=>item.partyId),[party.partyId,org.partyId]);
});
test('foreign, inconsistent, duplicate or malformed simulated proof cannot render a successful action',async()=>{
 for(const value of [detail({...prepared,intentId:randomUUID()}),detail({...prepared,amountMinor:0}),detail({...prepared,status:'paid'}),
  detail({...simulated,currencyScale:2}),detail(prepared,'live'),{...detail(),events:[capture]},{...detail(simulated),events:[]},
  {...detail(simulated),events:[capture,capture]},...['refund','other'].map(type=>({...detail(simulated),events:[{...capture,type}]})),
  {...detail(simulated),events:[{...capture,amountMinor:1}]}]){
  await assert.rejects(createPaymentsApi({request:async()=>value}).detail(intentId));
 }
 const command=paymentCommand(access,'test','simulate',prepared);
 for(const patch of [{intentId:randomUUID()},{requestId:randomUUID()},{version:3},{status:'cancelled'},{replayed:1}]){
  await assert.rejects(createPaymentsApi({request:async()=>receipt(command.body,'simulated',patch)}).save(command));
 }
});
test('preparing requires a distinct review step with the exact party and amount, never accepts account details',async()=>{
 const h=session((p,o,n)=>n===1?list():detail());await h.mount();h.click('New planned payment');
 const f=dialog(h,(p,{body})=>receipt(body,'prepared'));
 find(f.tree(),n=>n.type.name==='PaymentsContactPicker').props.onChange(party);
 input(f,'currency','KWD');input(f,'amount','12.346');await f.submit();
 assert.equal(f.calls.length,0);assert.match(f.html(),/Confirm planned payment/);assert.match(f.html(),/KWD 12.346/);
 assert.ok(f.html().includes(party.partyId));assert.ok(!find(f.tree(),n=>n.type==='input'));
 await f.submit();await tick();assert.equal(f.calls.length,1);assert.match(h.html(),/Planned/);assert.match(h.html(),/No money collected\./);
});
test('disabled provider still shows exact historical test evidence with no new simulation control',async()=>{
 const h=session((p,o,n)=>n===1?{...list(simulated),provider:'disabled'}:detail(simulated,'disabled'));
 await h.mount();assert.equal(h.html().match(notice)?.length,1);assert.doesNotMatch(h.html(),/New planned payment|Provider disabled/);await h.click('Open planned payment');const html=h.html();
 assert.match(html,/Practice payment/);assert.ok(html.includes(capture.eventId));assert.match(html,/No money collected\./);
 assert.doesNotMatch(html,/Record practice payment|Cancel planned payment|>Paid</);
});
test('simulation retry retains only the exact original command after a lost reply and blocks parent navigation',async()=>{
 const h=session((p,o,n)=>n===1?list(prepared):n===2?detail():detail(simulated));
 await h.mount();await h.click('Open planned payment');h.click('Record practice payment');
 const f=dialog(h,()=>fail(503));await f.submit();assert.match(f.html(),/Save unconfirmed/);f.click('Keep for retry');
 assert.doesNotMatch(h.html(),/Back to planned payments|Refresh planned payment|Cancel planned payment|New planned payment/);
 h.click('Resume save');const retry=dialog(h,(p,{body})=>receipt(body,'simulated',{replayed:true}));
 await retry.submit();await tick();assert.equal(retry.calls[0].body,f.calls[0].body);
 assert.match(h.html(),/Practice payment/);assert.doesNotMatch(h.html(),/Record practice payment/);
});
test('stale simulation and access denial discard stale names, never echo diagnostics and require fresh review',async()=>{
 for(const status of [403,404,409]){
  const h=session((p,o,n)=>n===1?list(prepared):n===2?detail():detail({...prepared,partyActive:false}));
  await h.mount();await h.click('Open planned payment');h.click('Record practice payment');const f=dialog(h,()=>fail(status));await f.submit();
  assert.match(h.html(),status===403?/Sign out and sign in again/:/role="alert"/);
  assert.doesNotMatch(h.html(),/KWD 12.346|private diagnostic|Record practice payment/);
  await h.click('Reload');assert.match(h.html(),/Cancel planned payment/);assert.doesNotMatch(h.html(),/Record practice payment/);
 }
});
test('accepted cancellation verifies the exact result without replaying a successful mutation',async()=>{
 const h=session((p,o,n)=>n===1?list(prepared):n===2?detail():n===3?fail(503):detail(cancelled));
 await h.mount();await h.click('Open planned payment');h.click('Cancel planned payment');const f=dialog(h,(p,{body})=>receipt(body,'cancelled'));await f.submit();await tick();
 assert.match(h.html(),/accepted/i);await h.click('Reload');assert.match(h.html(),/Cancelled/);
 assert.equal(f.calls.length,1);assert.ok(h.calls.every(c=>!c.method));
 const cmd=paymentCommand(access,'test','prepare',null,fields);
 assert.match(verifySaved(detail(cancelled),{command:cmd,result:receipt(cmd.body,'prepared')}),/newer/i);
 assert.throws(()=>verifySaved(detail({...prepared,amountMinor:1}),{command:cmd,result:receipt(cmd.body,'prepared')}));
});
test('paged contact searches preserve literal punctuation, discard late reads and return to the same page',async()=>{
 let finish;
 const rows=Array.from({length:25},()=>({...prepared,intentId:randomUUID()}));
 const h=session((p,o,n)=>n===1?list():n===2?new Promise(done=>{finish=done;}):n===3?{...list(...rows),hasMore:true}:
  n===5?detail():{...list(prepared),page:2});
 await h.mount();input(h,'q','Old');const old=h.submit();input(h,'q','A + B%_');await h.submit();finish(list());await old;
 assert.ok(h.calls[1].signal.aborted);await h.click('Next planned payments');await h.click('Open planned payment');await h.click('Back to planned payments');
 assert.equal(h.calls.at(-1).path,base+'?q=A+%2B+B%25_&page=2');assert.match(h.html(),/Open planned payment/);
});

test('editing a prepared review requires a new confirmation at the revised precision',async()=>{
 const updated={...prepared,currency:'JPY',currencyScale:0,amountMinor:27};
 const h=session((p,o,n)=>n===1?list():detail(updated));await h.mount();h.click('New planned payment');
 const f=dialog(h,(p,{body})=>receipt(body,'prepared'));find(f.tree(),n=>n.type.name==='PaymentsContactPicker').props.onChange(party);
 input(f,'currency','KWD');input(f,'amount','12.346');await f.submit();f.click('Edit details');
 input(f,'currency','JPY');await f.submit();assert.match(f.html(),/whole units/);assert.equal(f.calls.length,0);
 input(f,'amount','27');await f.submit();assert.match(f.html(),/JPY 27/);assert.equal(f.calls.length,0);
 await f.submit();await tick();assert.equal(f.calls[0].body.amountMinor,27);assert.equal(f.calls[0].body.currencyScale,0);
 assert.match(h.html(),/JPY 27/);
});
test('closing during initial preparation keeps the exact reviewed intent and ignores a late reply',async()=>{
 const h=session((path,opts,n)=>n===1?list():detail());await h.mount();h.click('New planned payment');
 let finish;
 const f=dialog(h,()=>new Promise(done=>{finish=done;}));
 find(f.tree(),n=>n.type.name==='PaymentsContactPicker').props.onChange(party);
 input(f,'currency','KWD');input(f,'amount','12.346');await f.submit();const flight=f.submit();
 f.click('Keep for retry');assert.ok(f.calls[0].signal.aborted);finish(receipt(f.calls[0].body,'prepared'));await flight;
 assert.match(h.html(),/Resume save/);assert.equal(h.calls.length,1);h.click('Resume save');
 const retry=dialog(h,(p,{body})=>receipt(body,'prepared',{replayed:true}));
 assert.ok(retry.html().includes(party.partyId));assert.match(retry.html(),/KWD 12.346/);
 await retry.submit();await tick();assert.equal(retry.calls[0].body,f.calls[0].body);assert.match(h.html(),/Planned payment saved/);
});
test('client only exposes whitelisted intent and event fields',async()=>{
 const extra={annotation:'do not display',providerData:{internal:true}};
 const raw={...detail(simulated),...extra,intent:{...simulated,...extra},events:[{...capture,...extra}]};
 const api=createPaymentsApi({request:async()=>raw});
 assert.deepEqual(await api.detail(intentId),detail(simulated));
});
test('administrators must inspect a current detail before simulation, a disabled configuration still supports cancellation',async()=>{
 const h=session((path,o,n)=>n===1?list(prepared):detail(prepared,'disabled'));await h.mount();
 assert.doesNotMatch(h.html(),/Record practice payment/);await h.click('Open planned payment');
 assert.equal(h.html().match(notice)?.length,1);assert.match(h.html(),/Cancel planned payment/);assert.doesNotMatch(h.html(),/Record practice payment/);
});

test('without a payment provider an empty workspace shows one plain sentence and no controls that lead nowhere',async()=>{
 assert.equal(NO_PAYMENT_PROVIDER,'Not available yet: no payment provider is connected.');
 const empty=path=>path.startsWith('/payments/settlements')?{page:1,hasMore:false,settlements:[]}:{...list(),provider:'disabled'};
 const h=session(empty);await h.mount();await tick();const html=h.html();
 assert.equal(html.match(notice)?.length,1);assert.match(html,/<p[^>]*role="status"[^>]*>Not available yet/);
 assert.doesNotMatch(html,/<button|<input|New planned payment|Payouts|Provider disabled/);
 const readOnly=session(empty,{access:{...access,writable:false}});await readOnly.mount();await tick();
 assert.equal(readOnly.html().match(notice)?.length,1);assert.doesNotMatch(readOnly.html(),/<button|<input/);
});
test('without a provider, settlements with no intent keep the way to reach them',async()=>{
 const row={settlementId:randomUUID()};
 for(const [reply,shown] of [[{page:1,hasMore:false,settlements:[]},false],[null,true],['failed',true]]){
  const h=session(path=>{
   if(!path.startsWith('/payments/settlements'))return {...list(),provider:'disabled'};
   if(reply==='failed')throw Object.assign(new Error('refused'),{status:500});
   return reply||{page:1,hasMore:false,settlements:[{...money,settlementId:row.settlementId,postingId:randomUUID(),version:1,status:'unmatched',intentId:null,intentVersion:null,createdAt:at,updatedAt:at}]};
  });
  await h.mount();await tick();
  assert.equal(/>Payouts</.test(h.html()),shown,String(reply));
  assert.doesNotMatch(h.html(),/New planned payment/);
 }
});
test('delayed first directory cannot be interrupted by typing and clearing a search before provider readiness',async()=>{
 for(const provider of ['disabled','test']){
  let release;
  const first=new Promise(done=>{release=done;});
  const h=session(()=>first);await h.mount();
  const search=()=>find(h.tree(),n=>n.props.name==='q');
  const button=label=>find(h.tree(),n=>n.type==='button'&&n.props.children===label);
  const blocked=search().props.disabled&&button('Search').props.disabled&&button('Clear search').props.disabled;
  const type=value=>{if(!search().props.disabled)input(h,'q',value);};
  type('A');type('');
  release({...list(...(provider==='disabled'?[prepared]:[])),provider});await tick();
  if(provider==='test')assert.equal(button('New planned payment').props.disabled,false,'empty initial list must unlock preparation after provider check');
  else assert.ok(!button('New planned payment'));
  assert.ok(blocked);assert.ok(!h.calls[0].signal.aborted);assert.ok(!search().props.disabled);
  assert.equal(h.calls.length,1);assert.match(h.html(),provider==='disabled'?notice:/Practice only/);
 }
});
test('a failed initial provider check offers retry without enabling preparation or search until verified',async()=>{
 const h=session((p,o,n)=>n===1?fail(503):list());
 await h.mount();assert.doesNotMatch(h.html(),/New planned payment|Contact name/);await h.click('Reload');
 assert.ok(!find(h.tree(),n=>n.props.name==='q').props.disabled);
 assert.ok(!find(h.tree(),n=>n.type==='button'&&n.props.children==='New planned payment').props.disabled);
});

test('changed active contact version suppresses simulation on refresh and explains how to prepare again',async()=>{
 const changed={...prepared,partyVersionCurrent:false};
 const h=session((p,o,n)=>n===1?list(prepared):n===2?detail():detail(changed));
 await h.mount();await h.click('Open planned payment');assert.match(h.html(),/Record practice payment/);
 await h.click('Refresh planned payment');
 assert.doesNotMatch(h.html(),/Record practice payment|unavailable for a practice payment|can record one practice payment/);
 assert.match(h.html(),/This contact changed\. Cancel this planned payment and create a new one\./);
 assert.match(h.html(),/Cancel planned payment/);
 assert.throws(()=>paymentCommand(access,'test','simulate',changed));
 assert.equal(paymentCommand(access,'test','cancel',changed).action,'cancel');
});
test('current contact version flag is required on intent reads and independent of active status',async()=>{
 for(const partyVersionCurrent of [undefined,'true',0]){
  const row={...prepared,partyVersionCurrent};
  await assert.rejects(createPaymentsApi({request:async()=>list(row)}).list('',1));
  await assert.rejects(createPaymentsApi({request:async()=>detail(row)}).detail(intentId));
 }
 const h=session((p,o,n)=>n===1?list(prepared):detail({...prepared,partyActive:false}));
 await h.mount();await h.click('Open planned payment');
 assert.match(h.html(),/unavailable for a practice payment/);
 assert.doesNotMatch(h.html(),/Record practice payment|This contact changed|can record one practice payment/);
});

const adjustment=(type,amountMinor)=>({...capture,eventId:randomUUID(),type,amountMinor});
function snapshot(changes,totals,page=1){
 const events=[capture,...changes].reverse();
 return {...detail({...simulated,version:events.length+1}),balances:totals,page,
  events:events.slice(25*(page-1),25*page),hasMore:events.length>25*page};
}
const hold=adjustment('dispute',3000),part=adjustment('refund',2000);
test('simulated balances govern corrective actions independently of contact activity',async()=>{
 const inactive={...simulated,partyActive:false,partyVersionCurrent:false,version:3};
 const actions=(totals,provider='test',user=access)=>actionsFor(user,provider,inactive,totals);
 assert.deepEqual(actions(balances(2000)).sort(),['dispute','refund']);
 assert.deepEqual(actions(balances(0,3000)).sort(),['loss','refund','release']);
 assert.deepEqual(actions(balances(0,12346)).sort(),['loss','release']);
 assert.deepEqual(actions(balances(12346)),[]);
 assert.deepEqual(actions(balances(1000),'disabled'),[]);
 assert.deepEqual(actions(balances(1000),'test',{...access,writable:false}),[]);
 const h=session((p,o,n)=>n===1?list(inactive):{...snapshot([hold],balances(0,3000)),intent:inactive});
 await h.mount();await h.click('Open planned payment');
 assert.equal(h.calls[1].path,path+'?page=1');
 assert.match(h.html(),/Record practice refund/);assert.match(h.html(),/Record dispute won/);
 assert.doesNotMatch(h.html(),/Record practice dispute|Record practice payment/);
 assert.match(h.html(),/In dispute<\/dt><dd>KWD 3.000/);assert.match(h.html(),/Available<\/dt><dd>KWD 9.346/);
});
test('adjustment review uses original units and exact remaining minor balance, rejecting excess or fractional input',()=>{
 for(const [currency,currencyScale,amount,bad] of [['JPY',0,'1','1.1'],['USD',2,'0.01','0.001'],['KWD',3,'0.001','0.0001']]){
  const row={...simulated,version:3,currency,currencyScale};
  for(const action of ['refund','dispute']){
   const create=value=>paymentCommand(access,'test',action,row,{amount:value,currency:'EUR'},balances(12345));
   for(const value of [bad,'0','-1','2','1e2','', '99999999999999999'])assert.throws(()=>create(value));
   const cmd=create(amount);
   assert.equal(cmd.path,path+'/'+action);
   assert.deepEqual(cmd.body,{requestId:cmd.body.requestId,amountMinor:1,expectedVersion:3});
  }
 }
 assert.throws(()=>paymentCommand(access,'test','dispute',simulated,{amount:'1'},balances(0,1)));
 assert.throws(()=>paymentCommand(access,'disabled','refund',simulated,{amount:'1'},balances()));
 assert.throws(()=>paymentCommand(access,'test','release',simulated,{},balances()));
});
test('partial refund while disputed must be reviewed and can resume the exact request after a lost reply',async()=>{
 const h=session((p,o,n)=>n===1?list(simulated):n===2?snapshot([hold],balances(0,3000)):snapshot([hold,part],balances(2000,3000)));
 await h.mount();await h.click('Open planned payment');h.click('Record practice refund');
 const f=dialog(h,()=>fail(503));input(f,'amount','9.347');await f.submit();
 assert.match(f.html(),/Enter an amount no greater than KWD 9.346/);
 input(f,'amount','2');await f.submit();assert.equal(f.calls.length,0);
 assert.match(f.html(),/Confirm refund/);assert.match(f.html(),/KWD 2.000/);assert.ok(f.html().includes(intentId));
 f.click('Edit details');assert.equal(find(f.tree(),n=>n.props.name==='amount').props.value,'2');
 await f.submit();await f.submit();assert.equal(f.calls[0].body.amountMinor,2000);
 f.click('Keep for retry');assert.doesNotMatch(h.html(),/Back to planned payments|Refresh planned payment|Record dispute won/);
 h.click('Resume save');const retry=dialog(h,(p,{body})=>receipt(body,'simulated',{replayed:true}));
 assert.match(retry.html(),/KWD 2.000/);await retry.submit();await tick();
 assert.equal(retry.calls[0].body,f.calls[0].body);assert.match(h.html(),/Practice refund recorded/);
 assert.match(h.html(),/Practice refund/);assert.match(h.html(),/KWD 7.346/);
});
test('reviewing a dispute then resolving in full has distinct release and loss confirmations',async()=>{
 for(const action of ['release','loss']){
  const resolved=snapshot([hold,adjustment(action,3000)],balances(0,0,action==='loss'?3000:0));
  const h=session((p,o,n)=>n===1?list(simulated):n===2?detail(simulated):n===3?snapshot([hold],balances(0,3000)):resolved);
  await h.mount();await h.click('Open planned payment');h.click('Record practice dispute');
  const f=dialog(h,(p,{body})=>receipt(body,'simulated'));
  input(f,'amount','3');await f.submit();assert.match(f.html(),/Confirm dispute/);assert.equal(f.calls.length,0);
  await f.submit();await tick();assert.match(h.html(),/Practice dispute recorded/);assert.doesNotMatch(h.html(),/Record practice dispute/);
  h.click(action==='loss'?'Record dispute lost':'Record dispute won');const resolve=dialog(h,(p,{body})=>receipt(body,'simulated'));
  assert.match(resolve.html(),new RegExp('Confirm dispute '+(action==='loss'?'lost':'won')));assert.match(resolve.html(),/KWD 3.000/);
  assert.ok(!find(resolve.tree(),n=>n.type==='input'));await resolve.submit();await tick();
  assert.deepEqual(resolve.calls[0].body,{expectedVersion:3,requestId:resolve.calls[0].body.requestId});
  assert.match(h.html(),new RegExp('<strong>Practice dispute '+(action==='loss'?'lost':'won')+'</strong>'));assert.doesNotMatch(h.html(),/Record dispute lost|Record dispute won/);
  assert.match(h.html(),action==='loss'?/Available<\/dt><dd>KWD 9.346/:/Available<\/dt><dd>KWD 12.346/);
 }
});
test('history rejects invalid money conservation, incompatible currency and invalid dispute lifecycle',async()=>{
 const valid=snapshot([hold,part],balances(2000,3000));
 const api=value=>createPaymentsApi({request:async()=>value}).detail(intentId);
 assert.deepEqual(await api(valid),valid);
 for(const patch of [{balances:null},{balances:balances(1000,3000)},{balances:{...valid.balances,availableMinor:3}},
  {balances:balances(-1,3000)},{balances:balances(10000,3000)},{events:[hold,hold,capture]},
  {events:[{...part,currency:'USD'},hold,capture]},{events:[{...part,amountMinor:0},hold,capture]},
  {events:[part,capture,hold]},{events:[part,hold]},{page:2},{hasMore:true}])await assert.rejects(api({...valid,...patch}));
 for(const bad of [snapshot([hold,adjustment('release',2999)],balances()),snapshot([adjustment('loss',3000)],balances(0,0,3000)),
  snapshot([hold,adjustment('dispute',2000)],balances(0,5000))])await assert.rejects(api(bad));
});
test('stale dispute action discards old controls and reloads current availability, including disabled provider',async()=>{
 const h=session((p,o,n)=>n===1?list(simulated):n===2?snapshot([hold],balances(0,3000)):
  {...snapshot([hold,adjustment('loss',3000)],balances(0,0,3000)),provider:'disabled'});
 await h.mount();await h.click('Open planned payment');h.click('Record dispute won');
 const f=dialog(h,()=>fail(409));await f.submit();assert.match(h.html(),/Reload/);assert.doesNotMatch(h.html(),/Record dispute won/);
 await h.click('Reload');assert.match(h.html(),/Practice dispute lost/);assert.doesNotMatch(h.html(),/Record practice refund|Record practice dispute|Record dispute won/);
});
test('older event pages keep exact order and reset to current detail if a concurrent adjustment shifts history',async()=>{
 const changes=Array.from({length:25},()=>adjustment('refund',1));
 const older=snapshot(changes,balances(25),2),updated=[...changes,adjustment('refund',2)];
 const h=session((p,o,n)=>n===1?list(simulated):n===2?snapshot(changes,balances(25)):n===3?older:snapshot(updated,balances(27),p.endsWith('page=2')?2:1));
 await h.mount();await h.click('Open planned payment');
 const changePage=label=>{
  const section=find(h.tree(),n=>n.type.name==='EventHistory');
  const control=find(section.type(section.props),n=>n.type==='button'&&n.props.children===label);
  assert.ok(control,label);return control.props.onClick();
 };
 assert.doesNotMatch(h.html(),/<strong>Practice payment<\/strong>/);await changePage('Older entries');
 assert.equal(h.calls.at(-1).path,path+'?page=2');assert.match(h.html(),/<strong>Practice payment<\/strong>/);
 await changePage('Newer entries');assert.equal(h.calls.at(-1).path,path+'?page=1');
 assert.match(h.html(),/KWD 12.319/);
 await changePage('Older entries');assert.ok(h.html().includes(capture.eventId));
 const stale=session((p,o,n)=>n===1?list(simulated):n===2?snapshot(changes,balances(25)):snapshot(updated,balances(27),n===3?2:1));
 await stale.mount();await stale.click('Open planned payment');
 await find(stale.tree(),n=>n.type.name==='EventHistory').props.onPage(2);
 assert.deepEqual(stale.calls.slice(-2).map(c=>c.path),[path+'?page=2',path+'?page=1']);
 assert.match(stale.html(),/The planned payment changed/);assert.match(stale.html(),/KWD 12.319/);
});
test('only corresponding newly recorded event verifies an adjustment save, later replay reports the newer version',()=>{
 const command=paymentCommand(access,'test','refund',simulated,{amount:'2'},balances());
 const result=receipt(command.body,'simulated');
 assert.throws(()=>verifySaved(snapshot([hold],balances(0,3000)),{command,result}));
 assert.throws(()=>verifySaved(snapshot([adjustment('refund',2001)],balances(2001)),{command,result}));
 assert.throws(()=>verifySaved(snapshot([hold,part],balances(2000,3000)),{command,result}));
 assert.match(verifySaved(snapshot([part,hold],balances(2000,3000)),{command,result}),/newer/i);
 const newer=Array.from({length:25},()=>adjustment('refund',1));
 assert.match(verifySaved(snapshot([part,...newer],balances(2025)),{command,result}),/Check older history/);
});

test('payments directory leads with the contact and amount and keeps distinct full IDs for namesakes',async()=>{
 const other={...prepared,partyId:randomUUID(),intentId:randomUUID()};
 const h=session(()=>list(prepared,other));await h.mount();const html=h.html();
 const rows=[...html.matchAll(/<li\b[^>]*>(.*?)<\/li>/gs)].map(m=>m[1]);
 assert.equal(rows.length,2);
 for(const [i,row] of [prepared,other].entries()){
  const content=rows[i];
  assert.ok(content.indexOf(row.partyName)>=0&&content.indexOf(row.partyName)<content.indexOf('KWD 12.346'));
  assert.ok(content.includes(row.partyId)&&content.includes(row.intentId)&&content.includes(row.updatedAt));
  assert.ok(content.includes('aria-describedby="pay-'+row.intentId+'"'));assert.match(content,/Open planned payment/);
 }
});
test('test balance figures precede IDs and timestamps while the confirmation preserves a single focus target',async()=>{
 const h=session((p,o,n)=>n===1?list(simulated):n===2?detail(simulated):snapshot([part],balances(2000)));
 await h.mount();await h.click('Open planned payment');h.click('Record practice refund');
 const f=dialog(h,(p,{body})=>receipt(body,'simulated'));input(f,'amount','2');await f.submit();await f.submit();await tick();
 const html=h.html(),available=html.indexOf('Available</dt><dd>KWD 10.346');
 assert.ok(available>0&&available<html.indexOf('Contact record ID')&&available<html.indexOf('<time'));
 assert.ok([intentId,party.partyId,part.eventId,capture.eventId].every(value=>html.includes(value)));
 assert.match(html,/No money collected\./);assert.match(html,/Practice only/);
 const notice=find(h.tree(),n=>n.props.role==='status'&&n.props.children==='Practice refund recorded.');
 assert.equal(notice.props.tabIndex,-1);assert.ok(notice.props.ref);
 assert.doesNotMatch(html,/fr-saved/);
});

test('a matched intent hides adjustments until unmatched or posted, and a posted one keeps them',async()=>{
 const settlementId=randomUUID();
 for(const status of ['matched','posted']){
  const linked={...detail(simulated),settlement:{settlementId,status,version:status==='posted'?3:2}};
  const h=session((p,o,n)=>n===1?list(simulated):n===2?linked:detail(simulated));
  await h.mount();await h.click('Open planned payment');
  if(status==='matched'){assert.doesNotMatch(h.html(),/Record practice refund|Record practice dispute/);assert.match(h.html(),/Remove the match or mark the payout final/);}
  else{assert.match(h.html(),/Record practice refund/);assert.match(h.html(),/This payout is final\./);assert.doesNotMatch(h.html(),/locked/);}
  assert.ok(h.html().includes(settlementId));
  assert.match(h.html(),/Review payout/);
  await h.click('Refresh planned payment');assert.match(h.html(),/Record practice refund/);
 }
 // A dispute can only be open once the settlement is posted.
 const disputed={...snapshot([hold],balances(0,3000)),settlement:{settlementId,status:'posted',version:3}};
 const shown=await createPaymentsApi({request:async()=>disputed}).detail(intentId);
 assert.equal(shown.balances.disputedMinor,3000);assert.equal(shown.settlement.status,'posted');
 await assert.rejects(createPaymentsApi({request:async()=>({...disputed,settlement:{settlementId,status:'matched',version:2}})}).detail(intentId));
 for(const settlement of [undefined,{settlementId,status:'matched',version:0},{settlementId,status:'unmatched',version:1}]){
  await assert.rejects(createPaymentsApi({request:async()=>({...detail(simulated),settlement})}).detail(intentId));
 }
});

test('route exit before preparation reply preserves exact intent request until verified on remount',async()=>{
 const recoveryRef={current:null};
 const h=session(()=>list(),{recoveryRef});await h.mount();h.click('New planned payment');
 let finish;
 const f=dialog(h,()=>new Promise(done=>{finish=done;}));const unmount=await f.mount();
 find(f.tree(),n=>n.type.name==='PaymentsContactPicker').props.onChange(party);
 input(f,'currency','KWD');input(f,'amount','12.346');await f.submit();assert.equal(recoveryRef.current,null);
 const saving=f.submit();unmount();finish(receipt(f.calls[0].body,'prepared'));await saving;
 assert.equal(recoveryRef.current.command.body,f.calls[0].body);
 const remounted=session((p,o,n)=>n===1?list(prepared):detail(),{recoveryRef});
 await remounted.mount();assert.doesNotMatch(remounted.html(),/New planned payment|Open planned payment/);
 remounted.click('Resume save');const retry=dialog(remounted,(p,{body})=>receipt(body,'prepared',{replayed:true}));
 await retry.submit();await tick();assert.equal(retry.calls[0].body,f.calls[0].body);
 assert.equal(recoveryRef.current,null);assert.match(remounted.html(),/Planned payment saved/);
});
test('interrupted simulated payout survives route remount, blocks new commands and clears only on exact verified retry',async()=>{
 const recoveryRef={current:null};
 function mountPanel(h,reply){
  const child=find(h.tree(),n=>n.type.name==='PaymentsSettlements');
  const {client,...props}=child.props;
  return setup('default',reply,props,'PaymentsSettlements');
 }
 function payout(panel,reply){
  const {client,...props}=find(panel.tree(),n=>n.type.name==='SettlementDialog').props;
  return setup('SettlementDialog',reply,props,'PaymentsSettlements');
 }
 const h=session(()=>list(),{recoveryRef});await h.mount();h.click('Payouts');
 const panel=mountPanel(h,()=>({settlements:[],page:1,hasMore:false}));await panel.mount();panel.click('New practice payout');
 const draft=payout(panel,()=>fail(503));
 const fields={currency:'KWD',gross:'12.346',fee:'0.123',refund:'2.001',loss:'0',net:'10.222'};
 const edit=find(draft.tree(),n=>n.type.name==='PayoutFields');
 for(const [key,value] of Object.entries(fields))find(draft.tree(),n=>n.type===edit.type).props.update(key,value);
 await draft.submit();assert.match(draft.html(),/KWD 10.222/);await draft.submit();
 draft.click('Keep for retry');assert.equal(recoveryRef.current.command.body,draft.calls[0].body);
 const blocked=session(()=>fail(403),{recoveryRef});await blocked.mount();
 assert.doesNotMatch(blocked.html(),/Resume save|New planned payment|KWD/);
 const restored=session(()=>list(),{recoveryRef});await restored.mount();
 assert.ok(find(restored.tree(),n=>n.props.children==='Planned payments').props.disabled);
 const next=mountPanel(restored,()=>fail(503));await next.mount();assert.doesNotMatch(next.html(),/New practice payout/);
 next.click('Resume save');
 const retry=payout(next,(p,{body})=>({requestId:body.requestId,settlementId:randomUUID(),postingId:null,status:'unmatched',replayed:true,version:1}));
 await retry.submit();await tick();assert.equal(retry.calls[0].body,draft.calls[0].body);
 assert.equal(recoveryRef.current,null);assert.match(next.html(),/Change accepted/);
});

test('planned payment and payout times are shown in the workspace zone, named',async()=>{
 const zoned={...access,timeZone:'Asia/Riyadh',locale:'en-GB'};
 const shown=/<time dateTime="2026-12-04T11:00:00.000Z">4 Dec 2026, 14:00 Asia\/Riyadh<\/time>/;
 const h=session(()=>list(prepared),{access:zoned});await h.mount();
 assert.match(h.html(),shown);assert.doesNotMatch(h.html(),/ UTC/);
 const settlement={settlementId:randomUUID(),postingId:null,version:1,status:'unmatched',intentId:null,intentVersion:null,createdAt:at,updatedAt:at,
  currency:'USD',currencyScale:2,grossMinor:100,feeMinor:0,refundMinor:0,lossMinor:0,netMinor:100};
 const payouts=setup('default',()=>({settlements:[settlement],page:1,hasMore:false}),{access:zoned,provider:'test',onGuard(){}},'PaymentsSettlements');
 await payouts.mount();
 assert.match(payouts.html(),shown);assert.doesNotMatch(payouts.html(),/ UTC/);
});
test('a payment change not sent because confirmation was cancelled is not kept for recovery until it is a retry',async()=>{
 const open=async()=>{const recoveryRef={current:null};
  const h=session((p,o,n)=>n===1?list(prepared):detail(),{recoveryRef});
  await h.mount();await h.click('Open planned payment');h.click('Record practice payment');return {h,recoveryRef};};
 const first=await open(),f=dialog(first.h,declined);await f.submit();saysNotSent(f.html());assert.equal(first.recoveryRef.current,null);
 let tries=0;
 const again=await open(),lost=dialog(again.h,()=>++tries===1?fail(503):declined());
 await lost.submit();await lost.submit();saysStillUnconfirmed(lost.html());assert.match(lost.html(),/Retry save/);assert.ok(again.recoveryRef.current);
});
test('a payout not sent because confirmation was cancelled is not kept for recovery until it is a retry',async()=>{
 const open=async reply=>{const recoveryRef={current:null};
  const h=session(()=>list(),{recoveryRef});await h.mount();h.click('Payouts');
  const {client,...panelProps}=find(h.tree(),n=>n.type.name==='PaymentsSettlements').props;
  const panel=setup('default',()=>({settlements:[],page:1,hasMore:false}),panelProps,'PaymentsSettlements');await panel.mount();panel.click('New practice payout');
  const {client:ignored,...props}=find(panel.tree(),n=>n.type.name==='SettlementDialog').props;
  const draft=setup('SettlementDialog',reply,props,'PaymentsSettlements');
  const edit=find(draft.tree(),n=>n.type.name==='PayoutFields');
  for(const [key,value] of Object.entries({currency:'KWD',gross:'12.346',fee:'0.123',refund:'2.001',loss:'0',net:'10.222'}))
   find(draft.tree(),n=>n.type===edit.type).props.update(key,value);
  await draft.submit();await draft.submit();return {draft,recoveryRef};};
 const first=await open(declined);saysNotSent(first.draft.html());assert.equal(first.recoveryRef.current,null);
 let tries=0;
 const lost=await open(()=>++tries===1?fail(503):declined());
 await lost.draft.submit();saysStillUnconfirmed(lost.draft.html());assert.ok(lost.recoveryRef.current);
});
