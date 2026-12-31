import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {paymentCommand,createOfflinePaymentsApi} from '../src/production/OfflinePaymentsApi.js';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';

const bundles=new Map();
function load(source,react){
 if(!bundles.has(source))bundles.set(source,buildSync({entryPoints:[fileURLToPath(new URL('../src/production/'+source+'.jsx',import.meta.url))],
  write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']}).outputFiles[0].text);
 const module={exports:{}};
 new Function('require','module','exports',bundles.get(source))(id=>{assert.equal(id,'react');return react;},module,module.exports);
 return module.exports;
}
const tick=()=>new Promise(done=>setImmediate(done));
function find(node,predicate){
 if(!React.isValidElement(node))return;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const hit=find(child,predicate);if(hit)return hit;}
}
const text=node=>typeof node==='string'||typeof node==='number'?String(node):Array.isArray(node)?node.map(text).join(''):
 React.isValidElement(node)?text(node.props.children):'';

// A small hook runtime: effects run when their dependencies change, the network is a stub.
function screen(source,name,props,reply){
 const state=[],effects=[],calls=[];
 let i=0,queued=[];
 const react={...React,
  useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useMemo:fn=>fn(),useCallback:fn=>fn,useId:()=>'id',useContext:context=>context._currentValue,
  useEffect(fn,deps){queued.push({fn,deps});}};
 const Component=load(source,react)[name];
 const client={request:async(path,options={})=>{calls.push({path,...options});return reply(path,options,calls);}};
 const tree=()=>{i=0;queued=[];return Component({client,...props});};
 function effectsRun(){
  tree();
  queued.forEach(({fn,deps},n)=>{
   const last=effects[n];
   if(last&&deps&&last.length===deps.length&&deps.every((value,at)=>Object.is(value,last[at])))return;
   effects[n]=deps;fn();
  });
 }
 async function settle(){for(let n=0;n<4;n++){await tick();effectsRun();}}
 const button=label=>find(tree(),node=>node.type==='button'&&text(node)===label);
 return {calls,tree,settle,button,
  async mount(){effectsRun();await settle();},
  html:()=>renderToStaticMarkup(tree()),
  async click(label){const node=button(label);assert.ok(node,'button "'+label+'"');node.props.onClick({preventDefault(){}});await settle();},
  async type(field,value){const node=find(tree(),item=>item.props.name===field);assert.ok(node,'field '+field);node.props.onChange({target:{name:field,value}});await settle();},
  field:field=>find(tree(),item=>item.props.name===field),
  async submit(){const form=find(tree(),node=>node.type==='form');assert.ok(form,'a form');await form.props.onSubmit({preventDefault(){}});await settle();}};
}
const fail=(status,code='REQUEST_REFUSED',message='private diagnostic')=>{throw Object.assign(new Error(message),{status,code});};

const access={role:'owner',admin:true,writable:true};
const enrollmentId=randomUUID(),paymentId=randomUUID(),actor=randomUUID(),at='2026-12-20T10:00:00.000Z';
const source={kind:'dues',enrollmentId,termVersion:1};
const enrollment={enrollmentId,version:1,status:'active',partyActive:true,startsOn:'2026-01-01',endsOn:'2026-12-31',
 planName:'Friends',partyName:'Riley',partyId:randomUUID()};
const term={termVersion:1,planName:'Friends',startsOn:'2026-01-01',endsOn:'2026-12-31',assessment:{version:1,status:'assessed',
 amountMinor:10000,currency:'USD',currencyScale:2,dueOn:'2026-01-01',reason:'Annual dues',actorIdentityId:actor,at}};
const payment={paymentId,version:1,status:'received',amountMinor:4000,returnedMinor:0,currency:'USD',currencyScale:2,method:'cheque',
 reference:'1042',receivedOn:'2026-12-20',returnedOn:null,recordedAt:at,changedAt:at};
const listing=(changes={})=>({kind:'dues',sourceId:enrollmentId,termVersion:1,today:'2026-12-26',status:'part_paid',dueMinor:10000,heldMinor:4000,
 currency:'USD',currencyScale:2,heldOther:[],duesVersion:1,canRecord:true,payments:[payment],page:1,hasMore:false,...changes});
const receipt=(body,changes={})=>({requestId:body.requestId,paymentId,version:(body.expectedVersion??0)+1,status:'received',replayed:false,...changes});

const panel=(reply,props={})=>{
 const events={recovery:[],refused:[],back:0};
 const h=screen('OfflinePayments','OfflinePayments',{access,source,
  about:React.createElement('strong',null,enrollment.partyName+' · '+term.planName),onBack:()=>events.back++,
  onRecovery:value=>events.recovery.push(value),onRefused:status=>events.refused.push(status),...props},reply);
 return Object.assign(h,{events});
};

test('record commands carry exact minor units and the term, currency and assessment the server showed',()=>{
 const context={source,list:listing()};
 const command=paymentCommand('record',context,{amount:'60.00',method:'transfer',reference:' BACS 7 ',receivedOn:'2026-12-26'});
 assert.equal(command.path,'/payments/offline');
 assert.deepEqual(command.body,{requestId:command.body.requestId,kind:'dues',sourceId:enrollmentId,termVersion:1,duesVersion:1,amountMinor:6000,
  currency:'USD',currencyScale:2,method:'transfer',reference:'BACS 7',receivedOn:'2026-12-26',confirmDuplicate:false});
 assert.equal(paymentCommand('record',context,{amount:'1',method:'cash',reference:' ',receivedOn:'2026-12-26'},true).body.reference,null);
 assert.equal(paymentCommand('record',context,{amount:'1',method:'cash',reference:'',receivedOn:'2026-12-26'},true).body.confirmDuplicate,true);
 const good={amount:'1.00',method:'cheque',reference:'7',receivedOn:'2026-12-26'};
 for(const [change,message] of [[{amount:'1.001'},/USD amount/],[{amount:'0'},/USD amount/],[{amount:'-1'},/USD amount/],[{method:''},/how the money was paid/],
  [{reference:' '},/cheque number/],[{method:'transfer',reference:''},/transfer reference/],[{reference:'a\nb'},/80 characters/],[{reference:'x'.repeat(81)},/80 characters/],
  [{receivedOn:''},/date the money was received/],[{receivedOn:'2026-02-30'},/date the money was received/],[{receivedOn:'1999-12-31'},/date the money was received/],
  [{receivedOn:'2026-12-27'},/cannot be after today/]])
  assert.throws(()=>paymentCommand('record',context,{...good,...change}),message,JSON.stringify(change));
});
test('correct, return and void commands name the payment version and need a reason',()=>{
 const context={source,list:listing(),payment};
 const fields={amount:'45',method:'cheque',reference:'1043',receivedOn:'2026-12-21',reason:' Typing mistake '};
 const correct=paymentCommand('correct',context,fields);
 assert.equal(correct.path,'/payments/offline/'+paymentId+'/correct');
 assert.deepEqual(correct.body,{requestId:correct.body.requestId,expectedVersion:1,amountMinor:4500,method:'cheque',reference:'1043',
  receivedOn:'2026-12-21',reason:'Typing mistake',confirmDuplicate:false});
 const back=paymentCommand('return',context,{amount:'15.50',returnedOn:'2026-12-26',reason:'Cheque bounced'});
 assert.deepEqual(back.body,{requestId:back.body.requestId,expectedVersion:1,amountMinor:1550,returnedOn:'2026-12-26',reason:'Cheque bounced'});
 assert.equal(back.path,'/payments/offline/'+paymentId+'/return');
 const gone=paymentCommand('void',context,{reason:'Entered twice'});
 assert.deepEqual(gone.body,{requestId:gone.body.requestId,expectedVersion:1,reason:'Entered twice'});
 for(const returnedOn of ['2026-12-19','2026-12-27',''])
  assert.throws(()=>paymentCommand('return',context,{amount:'1',returnedOn,reason:'Cheque bounced'}),/between the received date and today/);
 for(const action of ['correct','return','void'])
  assert.throws(()=>paymentCommand(action,context,{...fields,returnedOn:'2026-12-26',reason:'no'}),/reason of 3 to 500/);
});
test('status codes are read in one call and anything unexpected is refused',async()=>{
 const paths=[],api=rows=>createOfflinePaymentsApi({request:async path=>{paths.push(path);return rows;}});
 const row={id:enrollmentId,part:'2',status:'paid'};
 assert.deepEqual(await api([row]).statuses(enrollmentId,[2,1]),{2:'paid'});
 assert.equal(paths[0],`/payment-status?kind=dues&ids=${enrollmentId}:2,${enrollmentId}:1`);
 for(const change of [{id:randomUUID()},{part:'3'},{status:'constructor'}])
  await assert.rejects(api([{...row,...change}]).statuses(enrollmentId,[2,1]));
});

// The dues list
const second={termVersion:2,planName:'Friends',startsOn:'2027-01-01',endsOn:'2027-12-31',assessment:null};
const duesList={enrollmentId,enrollmentVersion:2,cancelled:false,page:1,hasMore:false,totals:[{currency:'USD',currencyScale:2,assessedMinor:'10000'}],
 terms:[second,term]};
const renewed={...enrollment,version:2,endsOn:'2027-12-31'};
const code=status=>[{id:enrollmentId,part:'1',status}];
const duesScreen=reply=>screen('MembershipDues','MembershipDues',{access,enrollment:renewed,onRecovery(){},onRefused(){}},reply);
const isList=path=>path.startsWith('/membership/');

test('each assessed term shows its payment status in words from one call, and opens its payments',async()=>{
 const h=duesScreen(path=>isList(path)?duesList:code('part_paid'));await h.mount();
 assert.deepEqual(h.calls.map(call=>call.path).slice(1),[`/payment-status?kind=dues&ids=${enrollmentId}:1`]);
 assert.match(h.html(),/>Part paid</);assert.doesNotMatch(h.html(),/do not show payment status/);
 assert.match(h.html(),/Dues you assess, and payments you record by hand\. No payment is collected online, no gift or receipt is created/);
 const all=[];find(h.tree(),node=>{if(node.type==='button'&&text(node)==='Payments')all.push(node);return false;});
 assert.equal(all.length,1,'only the assessed term');
 await h.click('Payments');
 const child=find(h.tree(),node=>node.type.name==='OfflinePayments');
 assert.deepEqual(child.props.source,source);assert.ok(!h.button('Refresh dues'));assert.ok(!h.button('Payments'));
});
test('a failed status call keeps the dues list, says so in words and offers a retry',async()=>{
 let broken=true;
 const h=duesScreen(path=>isList(path)?duesList:broken?fail(503):code('paid'));await h.mount();
 assert.match(h.html(),/Payment status unavailable/);assert.match(h.html(),/Void dues/);assert.ok(!h.button('Payments'));
 broken=false;await h.click('Retry payment status');
 assert.match(h.html(),/>Paid</);assert.ok(h.button('Payments'));assert.ok(!h.button('Retry payment status'));
});
test('Payments that is off offers no payments request; paused Payments can still be read',async()=>{
 for(const [state,offered] of [['disabled',false],[null,false],['suspended',true],['retiring',true]]){
  const h=duesScreen(path=>isList(path)?duesList:path==='/modules'?{modules:state?[{code:'payments',state}]:[]}:code('unavailable'));await h.mount();
  assert.match(h.html(),/Payment status unavailable/);assert.equal(Boolean(h.button('Payments')),offered,String(state));
  assert.ok(!h.button('Retry payment status'));assert.ok(!h.calls.some(call=>call.path.startsWith('/payments/')));
 }
});
test('voiding dues that hold money says the payments stay',async()=>{
 for(const [status,held] of [['unpaid',false],['part_paid',true],['paid',true],['refund_due',true]]){
  const h=duesScreen(path=>isList(path)?duesList:code(status));await h.mount();await h.click('Void dues');
  assert.equal(/Payments already recorded stay on this term\./.test(h.html()),held,status);
  assert.doesNotMatch(h.html(),/Any payments already recorded/);
 }
});
test('voiding dues with an unknown payment status says any payments stay',async()=>{
 for(const status of [()=>fail(503),()=>code('unavailable'),()=>[]]){
  const h=duesScreen(path=>isList(path)?duesList:path==='/modules'?{modules:[]}:status());await h.mount();await h.click('Void dues');
  assert.match(h.html(),/Any payments already recorded stay on this term\./);
 }
});

// Saving
const submitButton=h=>find(h.tree(),node=>node.type==='button'&&node.props.type==='submit');
const recordCash=async h=>{await h.mount();await h.click('Record payment');await h.type('method','cash');await h.submit();};
const posts=h=>h.calls.filter(call=>call.method==='POST');
const lostThen=refusal=>{let n=0;return panel((path,{method,body})=>method!=='POST'?listing():++n===1?fail(503):n===2?refusal():receipt(body,{replayed:true}));};

test('a retry refused for a stale sign-in, or by an unexplained conflict, stays unconfirmed with the same request',async()=>{
 for(const [refusal,message] of [[()=>fail(403,'SIGN_IN_AGAIN','Sign in again.'),
   /The save is still unconfirmed\. Your sign-in is more than 15 minutes old\..*check whether it was saved before trying again\./],
  [()=>fail(409),/Save unconfirmed/]]){
  const h=lostThen(refusal);await recordCash(h);await h.submit();
  assert.match(h.html(),message);assert.ok(h.button('Retry save'));assert.ok(h.button('Keep for retry'));
  assert.equal(h.events.recovery.at(-1),true);
  await h.submit();assert.equal(new Set(posts(h).map(call=>call.body)).size,1);assert.match(h.html(),/Payment recorded\./);
 }
});
test('a retry refused by a rule of the server is known not to have been saved',async()=>{
 const h=lostThen(()=>fail(409,'CONFLICT_REFUSED','This term is already paid in full.'));await recordCash(h);await h.submit();
 assert.match(h.html(),/This term is already paid in full\./);assert.equal(h.events.recovery.at(-1),false);assert.ok(!h.button('Retry save'));
});
test('a first attempt refused for a stale sign-in keeps nothing pending',async()=>{
 const h=panel((path,{method})=>method!=='POST'?listing():fail(403,'SIGN_IN_AGAIN','Sign in again.'));await recordCash(h);
 assert.match(h.html(),/Sign in again/);assert.equal(h.events.recovery.at(-1),false);assert.ok(!h.button('Retry save'));
});
test('a save refused as signed out or not allowed clears the screen',async()=>{
 for(const status of [401,403]){
  const h=panel((path,{method})=>method!=='POST'?listing():fail(status));await recordCash(h);
  assert.deepEqual(h.events.refused,[status]);assert.equal(h.events.recovery.at(-1),false);
 }
});
test('closing while a save is in flight keeps the request and ignores the late reply',async()=>{
 let answer,lost=true;
 const h=panel((path,{method,body})=>method!=='POST'?listing():lost?new Promise(done=>answer=()=>done(receipt(body))):receipt(body,{replayed:true}));
 await h.mount();await h.click('Record payment');await h.type('method','cash');
 const saving=find(h.tree(),node=>node.type==='form').props.onSubmit({preventDefault(){}});await h.settle();
 await h.click('Keep for retry');assert.equal(h.events.recovery.at(-1),true);
 answer();await saving;await h.settle();assert.doesNotMatch(h.html(),/Payment recorded/);assert.ok(h.button('Resume save'));
 lost=false;await h.click('Resume save');await h.submit();
 assert.equal(posts(h)[0].body,posts(h)[1].body);assert.match(h.html(),/Payment recorded\./);
});
test('closing after a duplicate warning reads the payments again',async()=>{
 const h=panel((path,{method})=>method!=='POST'?listing():fail(409,'PAYMENT_DUPLICATE','Already recorded.'));await recordCash(h);
 await h.click('Go back');const reads=h.calls.length;
 find(h.tree(),node=>node.props.title==='Record payment').props.onClose();await h.settle();
 assert.equal(h.calls.length,reads+1);assert.match(h.calls.at(-1).path,/^\/payments\/offline\?/);
});
test('a confirmed duplicate whose reply is lost shows one message and a plain retry',async()=>{
 let n=0;
 const h=panel((path,{method})=>method!=='POST'?listing():++n===1?fail(409,'PAYMENT_DUPLICATE','Already recorded.'):fail(503));
 await recordCash(h);await h.submit();
 assert.match(h.html(),/Save unconfirmed/);assert.doesNotMatch(h.html(),/Already recorded\./);
 assert.ok(h.button('Retry save'));assert.ok(!h.button('Record anyway'));
});
test('going back from a duplicate warning focuses the submit button',async()=>{
 const h=panel((path,{method})=>method!=='POST'?listing():fail(409,'PAYMENT_DUPLICATE','Already recorded.'));
 await h.mount();await h.click('Record payment');await h.type('method','cash');
 let focused=0;submitButton(h).props.ref.current={focus:()=>focused++};
 await h.submit();assert.equal(focused,0);await h.click('Go back');assert.equal(focused,1);
});

const stillUnconfirmed='The earlier save is still unconfirmed. Check the payments list once you have access.';
test('a retry refused for lost access or a missing record says the earlier save is still unconfirmed',async()=>{
 for(const [status,retried,note] of [[403,true,stillUnconfirmed],[404,true,stillUnconfirmed],[403,false,undefined],[404,false,undefined]]){
  const seen=[];let n=0;
  const h=panel((path,{method})=>method!=='POST'?listing():retried&&++n===1?fail(503):fail(status),{onRefused:(...args)=>seen.push(args)});
  await recordCash(h);if(retried)await h.submit();
  assert.deepEqual(seen.map(([code,extra])=>[code,extra]),[[status,note]],status+' '+retried);
 }
});
test('the Membership screen shows what the panel adds to an access refusal',async()=>{
 const row={...enrollment,renewalRequested:false,planId:randomUUID(),planVersion:1,partyVersion:1,access:true,cancelledOn:null,graceDays:0,dueOn:null};
 const events=[{version:1,planVersion:1,planName:row.planName,startsOn:row.startsOn,endsOn:row.endsOn,action:'enroll',
  reason:'Joined at the desk',actorIdentityId:actor,at}];
 const h=screen('MembershipWorkspace','MembershipSession',{access},path=>path.startsWith('/membership/enrollments?')?
  {enrollments:[row],asOf:'2026-12-26',page:1,hasMore:false}:path.startsWith('/membership/enrollments/')?
  {enrollment:row,events,asOf:'2026-12-26',page:1,hasMore:false}:fail(500));
 await h.mount();await h.click('Open enrollment');
 const dues=find(h.tree(),node=>node.type.name==='MembershipDues');assert.ok(dues,'the dues list');
 dues.props.onRefused(403,stillUnconfirmed);await h.settle();
 assert.ok(h.html().includes('check your access to Membership. '+stillUnconfirmed));
});

// The payments panel
test('a paused Membership says why recording is off, in place of the other-currency advice',async()=>{
 const heldOther=[{currency:'EUR',currencyScale:2,heldMinor:4000}];
 const paused=/Membership is paused\. Turn it on to record a payment\./,advice=/To record USD, first record/;
 const h=panel(()=>listing({canRecord:false,heldOther}),{access:{...access,writable:false}});await h.mount();
 assert.match(h.html(),paused);assert.doesNotMatch(h.html(),advice);assert.match(h.html(),/Also holding EUR 40\.00/);
 const on=panel(()=>listing({canRecord:false,heldOther}));await on.mount();
 assert.doesNotMatch(on.html(),paused);assert.match(on.html(),advice);
});
test('a linked provider payment is named only when the status proves one, and the amount is marked as recorded by hand',async()=>{
 const sentence=/A provider payment is linked to this term\. It is not included in this amount\./;
 const other=[{currency:'EUR',currencyScale:2,heldMinor:100}];
 for(const [status,heldMinor,linked,heldOther=[]] of [['disputed',0,true],['settled_zero',0,true],['paid',0,true],['paid',10000,false],
  ['refund_due',0,true],['refund_due',10000,true],['refund_due',10001,false],['review',0,true],['review',0,false,other],
  ['part_paid',4000,false],['unpaid',0,false],['unavailable',0,false]]){
  const h=panel(()=>listing({status,heldMinor,heldOther,payments:[],canRecord:false}));await h.mount();
  const name=status+' '+heldMinor+' '+heldOther.length;
  assert.equal(sentence.test(h.html()),linked,name);
  assert.match(h.html(),linked?/Recorded by hand: USD [\d,.]+ of USD 100\.00/:/Paid USD [\d,.]+ of USD 100\.00/,name);
 }
});
test('the panel says why recording is blocked',async()=>{
 const heldOther=[{currency:'EUR',currencyScale:2,heldMinor:4000}];
 const way=/To record USD, first record that money as returned, or void it if it was entered by mistake\./;
 const paused=/Payments is paused, so these payments can only be read\./;
 const shown=async changes=>{const h=panel(()=>listing({canRecord:false,...changes}));await h.mount();return h.html();};
 const blocked=await shown({status:'review',heldOther});assert.match(blocked,way);assert.doesNotMatch(blocked,paused);
 assert.doesNotMatch(await shown({heldOther,dueMinor:0}),way);
 assert.doesNotMatch(await shown({}),way);
 const read=await shown({status:'unavailable',heldOther});assert.match(read,paused);assert.doesNotMatch(read,way);
});
test('payments and history are paged',async()=>{
 const events=page=>[{version:3-page,status:'received',amountMinor:4000,returnedMinor:0,currency:'USD',currencyScale:2,method:'cheque',reference:'1042',
  receivedOn:'2026-12-20',returnedOn:null,action:page===1?'correct':'record',reason:page===1?'Typo':null,actorIdentityId:actor,at}];
 const h=panel(path=>{const page=Number(path.split('page=')[1]);
  return path.startsWith('/payments/offline/')?{paymentId,events:events(page),page,hasMore:page===1}:listing({page,hasMore:page===1});});
 await h.mount();assert.ok(!h.button('Newer payments'));await h.click('Older payments');
 assert.match(h.calls.at(-1).path,/page=2$/);assert.ok(!h.button('Older payments'));await h.click('Newer payments');
 assert.match(h.calls.at(-1).path,/page=1$/);
 await h.click('History');await h.click('Older changes');assert.equal(h.calls.at(-1).path,`/payments/offline/${paymentId}?page=2`);
 assert.match(h.html(),/Page 2 · Newest change first/);assert.ok(!h.button('Older changes'));
 await h.click('Newer changes');assert.equal(h.calls.at(-1).path,`/payments/offline/${paymentId}?page=1`);
});
test('recording from a later page returns to the newest payments',async()=>{
 const h=panel((path,{method,body})=>method==='POST'?receipt(body):listing({page:Number(path.split('page=')[1]),hasMore:path.endsWith('page=1')}));
 await h.mount();await h.click('Older payments');await h.click('Record payment');await h.type('method','cash');await h.submit();
 assert.match(h.calls.at(-1).path,/page=1$/);assert.match(h.html(),/Payment recorded\./);
});
test('the panel shows what is paid and offers only what the server would accept',async()=>{
 const voided={...payment,paymentId:randomUUID(),status:'void',version:2,reference:'9'};
 const returned={...payment,paymentId:randomUUID(),version:2,method:'cash',reference:null,returnedMinor:4000,returnedOn:'2026-12-22'};
 const h=panel(()=>listing({payments:[payment,voided,returned]}));await h.mount();
 assert.equal(h.calls[0].path,`/payments/offline?kind=dues&sourceId=${enrollmentId}&termVersion=1&page=1`);
 const html=h.html();
 assert.match(html,/Paid USD 40\.00 of USD 100\.00/);assert.match(html,/Part paid/);assert.match(html,/Cheque number 1042/);
 assert.match(html,/>Void</);assert.match(html,/Returned USD 40\.00 on 2026-12-22/);
 const count=label=>{let n=0;find(h.tree(),node=>{if(node.type==='button'&&text(node)===label)n++;return false;});return n;};
 assert.deepEqual(['Record payment','Correct','Record money returned','Void','History'].map(count),[1,1,1,2,3]);
 const paused=panel(()=>listing({status:'unavailable',canRecord:false}));await paused.mount();
 for(const label of ['Record payment','Correct','Record money returned','Void'])assert.ok(!paused.button(label),label);
 assert.ok(paused.button('History'));await paused.click('Back to dues');assert.equal(paused.events.back,1);
});
test('money held in another currency is said in words and never added to the dues currency',async()=>{
 const none=panel(()=>listing());await none.mount();assert.doesNotMatch(none.html(),/Also holding/);
 const h=panel(()=>listing({heldOther:[{currency:'EUR',currencyScale:2,heldMinor:4000},{currency:'JPY',currencyScale:0,heldMinor:901}]}));await h.mount();
 assert.match(h.html(),/Paid USD 40\.00 of USD 100\.00/);
 assert.match(h.html(),/Also holding EUR 40\.00 from earlier dues in another currency\./);
 assert.match(h.html(),/Also holding JPY 901 from earlier dues in another currency\./);
});
test('a list with an unexpected other-currency amount is refused',async()=>{
 const entry={currency:'EUR',currencyScale:2,heldMinor:4000};
 for(const heldOther of [undefined,{},[{...entry,currencyScale:3}],[{...entry,currency:'ZZZ'}],[{...entry,heldMinor:0}],[{...entry,heldMinor:1.5}],
  [{...entry,currency:'USD'}],[entry,entry]]){
  const api=createOfflinePaymentsApi({request:async()=>listing({heldOther})});
  await assert.rejects(api.list(source,1),/Could not verify payments/,JSON.stringify(heldOther));
 }
});

test('a duplicate warning keeps the values, then saves under a new request ID',async()=>{
 const warning='A cheque with reference 1042 was already recorded on 2026-12-20 for USD 40.00. Check that this is not the same payment.';
 const h=panel((path,{method,body})=>method!=='POST'?listing():body.confirmDuplicate?receipt(body):fail(409,'PAYMENT_DUPLICATE',warning));
 await h.mount();await h.click('Record payment');
 assert.equal(h.field('amount').props.value,'60.00');assert.equal(h.field('receivedOn').props.value,'2026-12-26');
 assert.equal(h.field('receivedOn').props.max,'2026-12-26');
 assert.match(h.html(),/Never enter card or bank account numbers\./);
 assert.match(h.html(),/This records money you already received\. It does not collect a payment or create a receipt\./);
 await h.type('method','cheque');assert.match(h.html(),/Cheque number/);await h.type('reference','1042');await h.submit();
 assert.ok(h.html().includes(warning));assert.equal(h.field('reference').props.value,'1042');assert.ok(h.button('Go back'));
 await h.click('Go back');assert.ok(!h.html().includes(warning));assert.equal(h.field('amount').props.value,'60.00');
 await h.submit();assert.ok(h.button('Record anyway'));await h.submit();
 const posts=h.calls.filter(call=>call.method==='POST');
 assert.deepEqual(posts.map(call=>call.body.confirmDuplicate),[false,false,true]);
 assert.equal(new Set(posts.map(call=>call.body.requestId)).size,3);
 assert.match(h.html(),/role="status"[^>]*>Payment recorded\./);assert.ok(!find(h.tree(),node=>node.type==='form'));
});
test('an unconfirmed save is kept, resumed with the same request and blocks leaving',async()=>{
 let lost=true;
 const h=panel((path,{method,body})=>method!=='POST'?listing():lost?fail(503):receipt(body,{replayed:true}));
 await h.mount();await h.click('Record payment');await h.type('method','cash');await h.submit();
 assert.match(h.html(),/Save unconfirmed/);await h.click('Keep for retry');
 assert.equal(h.events.recovery.at(-1),true);assert.ok(!h.button('Back to dues'));assert.ok(!h.button('Record payment'));
 lost=false;await h.click('Resume save');assert.ok(h.button('Retry save'));await h.submit();
 const posts=h.calls.filter(call=>call.method==='POST');
 assert.equal(posts.length,2);assert.equal(posts[0].body,posts[1].body);assert.equal(h.events.recovery.at(-1),false);
 assert.match(h.html(),/Payment recorded\./);
});
test('a refusal stays in the dialog in the server\'s words, and closing reads the payments again',async()=>{
 const h=panel((path,{method})=>method!=='POST'?listing():fail(409,'CONFLICT_REFUSED','Only USD 60.00 is still owed for this term.'));
 await h.mount();await h.click('Record payment');await h.type('method','cash');await h.type('amount','61');await h.submit();
 assert.match(h.html(),/role="alert"[^>]*>Only USD 60\.00 is still owed for this term\./);assert.equal(h.field('amount').props.value,'61');
 const reads=h.calls.length;await h.click('Go back');assert.equal(h.calls.length,reads+1);assert.equal(h.events.recovery.at(-1),false);
});
test('correct, return money and void send their own commands',async()=>{
 const h=panel((path,{method,body})=>method!=='POST'?listing():receipt(body,path.endsWith('/void')?{status:'void'}:{}));await h.mount();
 await h.click('Correct');assert.equal(h.field('amount').props.value,'40.00');assert.equal(h.field('reference').props.value,'1042');
 await h.type('reference','1043');await h.type('reason','Wrong number');await h.submit();assert.match(h.html(),/Payment corrected\./);
 await h.click('Record money returned');
 assert.match(h.html(),/This records money you already gave back or a cheque that bounced\. It does not send money\./);
 assert.equal(h.field('amount').props.value,'40.00');await h.type('reason','Cheque bounced');await h.submit();
 assert.match(h.html(),/Money returned was recorded\./);
 await h.click('Void');assert.match(h.html(),/Use this only if the payment was entered by mistake\. If money was given back, record money returned instead\./);
 await h.type('reason','Entered twice');await h.submit();assert.match(h.html(),/Payment voided\./);
 assert.deepEqual(h.calls.filter(call=>call.method==='POST').map(call=>call.path.split('/').pop()),['correct','return','void']);
});
test('history lists every change with who and why',async()=>{
 const snapshot={version:2,status:'void',amountMinor:4000,returnedMinor:0,currency:'USD',currencyScale:2,method:'cheque',reference:'1042',
  receivedOn:'2026-12-20',returnedOn:null,kind:'dues',sourceId:enrollmentId,termVersion:1,duesVersion:1};
 const events=[{...snapshot,action:'void',reason:'Entered twice',actorIdentityId:actor,at},
  {...snapshot,version:1,status:'received',action:'record',reason:null,actorIdentityId:actor,at}];
 const h=panel(path=>path.startsWith('/payments/offline/')?{paymentId,events,page:1,hasMore:false}:listing());await h.mount();
 await h.click('History');assert.equal(h.calls[1].path,`/payments/offline/${paymentId}?page=1`);
 for(const word of ['Voided','Recorded','Entered twice',actor])assert.ok(h.html().includes(word),word);
 await h.click('Back to payments');assert.match(h.html(),/Paid USD 40\.00/);
});
test('a stale sign-in keeps the person on the screen; lost access clears it',async()=>{
 const stale=panel(()=>fail(403,'SIGN_IN_AGAIN','Sign in again to continue.'));await stale.mount();
 assert.match(stale.html(),/Sign in again/);assert.deepEqual(stale.events.refused,[]);assert.ok(stale.button('Back to dues'));
 const gone=panel(()=>fail(403));await gone.mount();assert.deepEqual(gone.events.refused,[403]);
});

test('the Payments screen says where hand-recorded dues go',()=>{
 const {PaymentsSession}=load('PaymentsWorkspace',React);
 const html=renderToStaticMarkup(React.createElement(PaymentsSession,{client:{},access,sources:{}}));
 assert.match(html,/Cash, cheques and bank transfers for membership dues are recorded on the membership\./);
});
test('a fee payment gift points dues to the membership',async()=>{
 const help=/For membership dues or event tickets, record the payment on the membership or the registration instead\./;
 const h=screen('GiftEntryForm','default',{settings:{baseCurrency:'USD'}},()=>[]);
 assert.doesNotMatch(h.html(),help);await h.type('giftType','fee_payment');assert.match(h.html(),help);
});
test('a payment not sent because confirmation was cancelled releases the form and is not called unconfirmed',async()=>{
 const h=panel((path,{method})=>method!=='POST'?listing():declined());
 await recordCash(h);saysNotSent(h.html());assert.equal(h.events.recovery.at(-1),false);assert.ok(submitButton(h));
 const lost=lostThen(declined);await recordCash(lost);await lost.submit();
 saysStillUnconfirmed(lost.html());assert.equal(lost.events.recovery.at(-1),true);assert.ok(lost.button('Retry save'));
});
