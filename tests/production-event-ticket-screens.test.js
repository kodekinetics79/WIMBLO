import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createEventsApi,eventAccess,eventCommand} from '../src/production/EventsApi.js';
import {createOfflinePaymentsApi,paymentCommand} from '../src/production/OfflinePaymentsApi.js';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';

const bundles=new Map();
function load(source,react){
 if(!bundles.has(source))bundles.set(source,buildSync({entryPoints:[fileURLToPath(new URL('../src/production/'+source+'.jsx',import.meta.url))],
  write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']}).outputFiles[0].text);
 const module={exports:{}};
 new Function('require','module','exports',bundles.get(source))(id=>{assert.equal(id,'react');return react;},module,module.exports);
 return module.exports;
}
const markup=(source,name,props)=>renderToStaticMarkup(React.createElement(load(source,React)[name],props));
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
  async click(label){const node=button(label);assert.ok(node,'button "'+label+'"');assert.ok(!node.props.disabled,label);node.props.onClick({preventDefault(){},currentTarget:{}});await settle();},
  async type(field,value){const node=find(tree(),item=>item.props.name===field);assert.ok(node,'field '+field);node.props.onChange({target:{name:field,value}});await settle();},
  field:field=>find(tree(),item=>item.props.name===field),
  async submit(){const form=find(tree(),node=>node.type==='form');assert.ok(form,'a form');await form.props.onSubmit({preventDefault(){}});await settle();}};
}
const fail=(status,code='REQUEST_REFUSED',message='private diagnostic')=>{throw Object.assign(new Error(message),{status,code});};

const eventId=randomUUID(),paidTicket=randomUUID(),freeTicket=randomUUID(),actor=randomUUID(),at='2026-10-10T12:00:00.000Z';
const person=(displayName,changes={})=>({registrationId:randomUUID(),partyId:randomUUID(),ticketTypeId:paidTicket,displayName,version:1,status:'confirmed',
 createdAt:at,checkedInAt:null,cancelledAt:null,creditMinor:0,creditVersion:0,dueMinor:2000,...changes});
const unpaid=person('Avery Unpaid'),part=person('Blair Part',{creditMinor:500,creditVersion:1,dueMinor:1500}),paid=person('Casey Paid'),
 over=person('Devon Over',{status:'cancelled',cancelledAt:at,dueMinor:0}),waiting=person('Emery Waiting',{status:'waitlisted',dueMinor:0}),
 free=person('Fran Free',{ticketTypeId:freeTicket,dueMinor:0});
const event={eventId,name:'Spring dinner',location:'Town hall',startsAt:at,endsAt:'2026-10-10T16:00:00.000Z',capacity:10,status:'open',version:1,
 confirmedCount:4,waitlistedCount:1,checkedInCount:0};
const detail={event,history:[],registrations:[unpaid,part,paid,over,waiting,free],ticketTypes:[
 {ticketTypeId:paidTicket,name:'Dinner',capacity:5,confirmedCount:3,waitlistedCount:1,priceMinor:2000,currency:'USD',currencyScale:2},
 {ticketTypeId:freeTicket,name:'Guest',capacity:5,confirmedCount:1,waitlistedCount:0,priceMinor:0,currency:null,currencyScale:null}]};
const freeDetail={event:{...event,confirmedCount:1,waitlistedCount:0},history:[],registrations:[free],ticketTypes:[
 {...detail.ticketTypes[0],confirmedCount:0,waitlistedCount:0,priceMinor:0,currency:null,currencyScale:null},detail.ticketTypes[1]]};
const codes={[unpaid.registrationId]:'unpaid',[part.registrationId]:'part_paid',[paid.registrationId]:'paid',[over.registrationId]:'refund_due'};
const session=role=>({membership:{role,membershipId:randomUUID()}});
const owner=eventAccess(session('owner'),false);
const detailProps={detail,access:owner,payments:{codes}};
const html=(changes={})=>markup('EventsWorkspace','EventDetail',{...detailProps,...changes});
const count=(value,pattern)=>(value.match(pattern)||[]).length;

test('creating a priced event sends minor units and one currency',async()=>{
 const draft={name:'Spring dinner',location:'Town hall',startsAt:'2026-10-10T12:00',endsAt:'2026-10-10T16:00',capacity:'10',currency:'USD',
  ticketTypes:[{name:'Dinner',capacity:'5',price:'20.50'},{name:'Guest',capacity:'5',price:''},{name:'Child',capacity:'2',price:'0'}]};
 const {body}=eventCommand('create',null,null,draft);
 assert.deepEqual(body.ticketTypes,[{name:'Dinner',capacity:5,priceMinor:2050,currency:'USD',currencyScale:2},
  {name:'Guest',capacity:5,priceMinor:0,currency:null,currencyScale:null},{name:'Child',capacity:2,priceMinor:0,currency:null,currencyScale:null}]);
 const one=(price,currency)=>eventCommand('create',null,null,{...draft,currency,ticketTypes:[{name:'Dinner',capacity:'5',price}]}).body.ticketTypes[0];
 assert.equal(one('1500','JPY').priceMinor,1500);assert.equal(one('1.234','KWD').currencyScale,3);
 for(const price of ['-1','1e3','20,5','1.005'])assert.throws(()=>one(price,'USD'),/price for ticket 1 in USD with up to 2 decimal places/,price);
 assert.throws(()=>one('1.5','JPY'),/whole units/);
 assert.throws(()=>one('5',''),/Choose the ticket currency\./);

 const h=screen('EventsDialog','default',{action:'create',access:owner,onClose(){},onSaved(){}},()=>fail(503));
 assert.ok(!h.html().includes('Ticket currency'));
 assert.match(h.html(),/Price \(leave empty if free\)/);assert.match(h.html(),/Prices cannot be changed after you create the event\./);
 const fields=()=>find(h.tree(),node=>node.type?.name==='FormContent').props;
 fields().set('ticketTypes',[{name:'Dinner',capacity:'5',price:'20'}]);
 assert.match(markup('EventsDialog','default',{action:'create',access:owner,recovery:{fields:fields().fields}}),/Ticket currency/);
});

test('free events show no money controls',async()=>{
 const shown=html({detail:freeDetail});
 assert.equal(count(shown,/>Free</g),2);
 assert.doesNotMatch(shown,/Ticket USD|Payment|USD|Not paid/);
 const h=screen('EventsWorkspace','EventsSession',{access:owner},path=>path==='/events'?{events:[event]}:freeDetail);
 await h.mount();find(h.tree(),node=>typeof node.props.open==='function').props.open(eventId);await h.settle();
 assert.deepEqual(h.calls.map(call=>call.path),['/events','/events/'+eventId]);
 const cancel=markup('EventsDialog','default',{action:'cancel',access:owner,detail:freeDetail,registration:free});
 assert.doesNotMatch(cancel,/does not return money/);
 assert.match(markup('EventsDialog','default',{action:'cancel',access:owner,detail,registration:paid}),
  /This frees the seat\. It does not return money\. If money was paid, record the return under Payments and credits\./);
});

test('attendees appear before payment codes, and a failed code request can be retried',async()=>{
 let answer;
 const h=screen('EventsWorkspace','EventsSession',{access:owner},path=>path==='/events'?{events:[event]}:
  path.endsWith('/payment-status')?new Promise((done,refuse)=>answer={done,refuse}):detail);
 await h.mount();find(h.tree(),node=>typeof node.props.open==='function').props.open(eventId);await h.settle();
 const shown=()=>find(h.tree(),node=>node.type?.name==='EventDetail').props;
 assert.equal(h.calls.at(-1).path,`/events/${eventId}/payment-status`);
 assert.equal(shown().detail.registrations.length,6);assert.equal(shown().payments.codes,undefined);
 const waitingMarkup=html({payments:shown().payments});
 assert.match(waitingMarkup,/Avery Unpaid/);assert.match(waitingMarkup,/Ticket USD 20\.00/);assert.match(waitingMarkup,/Loading payment status/);
 assert.match(waitingMarkup,/<select[^>]*disabled[^>]*><option value="" selected="">All<\/option><option value="unpaid">Not paid/);
 answer.refuse(Object.assign(new Error('private'),{status:503}));await h.settle();
 const failed=html({payments:shown().payments});
 assert.match(failed,/Payment status could not be loaded\./);assert.match(failed,/>Try again</);assert.doesNotMatch(failed,/private/);
 shown().retry();await h.settle();answer.done({eventId,codes});await h.settle();
 assert.deepEqual(shown().payments.codes,codes);
 assert.match(html({payments:shown().payments}),/Part paid/);
 assert.equal(h.calls.filter(call=>call.path==='/events/'+eventId).length,1,'the list is not read again');
 for(const reply of [{eventId:randomUUID(),codes},{eventId,codes:{[unpaid.registrationId]:'constructor'}},{eventId}])
  await assert.rejects(createEventsApi({request:async()=>reply}).paymentCodes(eventId));
});

test('payment filter finds not paid, paid and holding more than is owed',async()=>{
 const h=screen('EventsWorkspace','Attendees',{...detailProps,write:true},()=>fail(500));
 const names=()=>detail.registrations.map(row=>row.displayName).filter(name=>h.html().includes('<strong>'+name));
 const filter=()=>find(h.tree(),node=>node.type==='select'&&node.props.name==='payment');
 assert.equal(filter().props.disabled,false);
 for(const [value,expected] of [['unpaid',['Avery Unpaid','Blair Part']],['paid',['Casey Paid']],['refund_due',['Devon Over']]]){
  await h.type('payment',value);assert.deepEqual(names(),expected,value);
 }
 await h.type('payment','');assert.equal(names().length,6);
 const all=html();
 assert.equal(count(all,/Ticket USD/g),3,'free tickets and bookings owing nothing show no amount');
 assert.match(all,/Ticket USD 15\.00/);assert.match(all,/Holding more than is owed/);assert.match(all,/>USD 20\.00</);assert.match(all,/>Free</);
});

test('check-in of an unpaid guest warns and still works',async()=>{
 const warning=/This ticket is not fully paid\. You can still check this person in\./;
 const staff=eventAccess(session('staff'),false),saved=[];
 for(const [registration,code,warned] of [[unpaid,'unpaid',true],[part,'part_paid',true],[paid,'paid',false],[free,undefined,false]]){
  const h=screen('EventsDialog','default',{action:'check-in',detail,registration,access:staff,paymentCode:code,onSaved:(...args)=>saved.push(args),onClose(){}},
   (path,{body})=>({requestId:body.requestId,eventId,registrationId:registration.registrationId,promotedRegistrationId:null,alreadyCheckedIn:false,replayed:false}));
  const shown=markup('EventsDialog','default',{action:'check-in',detail,registration,access:staff,paymentCode:code});
  assert.equal(warning.test(shown),warned,registration.displayName);assert.doesNotMatch(shown,/USD/);
  assert.ok(!h.button('Confirm check-in').props.disabled);await h.submit();
 }
 assert.equal(saved.length,4);
 const unknown=markup('EventsDialog','default',{action:'check-in',detail,registration:unpaid,access:staff});
 assert.match(unknown,/Payment status is not known\. You can still check this person in\./);
 assert.match(markup('EventsDialog','default',{action:'check-in',detail,registration:unpaid,access:staff,paymentCode:'unavailable'}),/Payment status is not known\./);
});

test('staff see status but no Payments and credits button; viewers and helpers have no action',()=>{
 for(const [role,readOnly,buttons] of [['owner',false,5],['admin',false,5],['admin',true,5],['staff',false,0],['viewer',false,0]]){
  const shown=html({access:eventAccess(session(role),readOnly)});
  assert.equal(count(shown,/>Payments and credits</g),buttons,role+readOnly);
  assert.match(shown,/Not paid/);
  if(role==='viewer')assert.doesNotMatch(shown,/>Check in<|>Cancel registration<|Register attendee/);
 }
 assert.match(html(),/aria-label="Payments and credits for Avery Unpaid"/);
 assert.equal(count(html({detail:{...detail,event:{...event,status:'closed'}}}),/>Payments and credits</g),5,'closed events too');
 assert.match(markup('EventsWorkspace','default',{session:session('helper'),client:{}}),/unavailable/);
});

const creditRow={version:1,action:'credit',reversesVersion:null,reversed:false,amountMinor:500,reason:'Member discount',actorIdentityId:actor,at};
const credits=(changes={})=>({eventId,registrationId:part.registrationId,priceMinor:2000,currency:'USD',currencyScale:2,creditMinor:500,dueMinor:1500,
 creditVersion:1,canCredit:true,credits:[creditRow],page:1,hasMore:false,...changes});
function charges(reply,props={}){
 const events={back:0};
 const h=screen('RegistrationCharges','RegistrationCharges',{access:{writable:true},eventId,registration:part,ticketName:'Dinner',
  onBack:()=>events.back++,...props},reply);
 return Object.assign(h,{events});
}
const paymentsOff=(path,options)=>path==='/modules'?{modules:[{code:'payments',state:'disabled'}]}:undefined;

test('credit and reverse forms move focus to errors and return it on close',async()=>{
 let refusal=null;
 const h=charges((path,options)=>paymentsOff(path)??(options.method!=='POST'?credits():refusal?refusal():
  {requestId:options.body.requestId,eventId,registrationId:part.registrationId,version:2,action:path.endsWith('/reverse')?'reverse':'credit',replayed:false}));
 await h.mount();
 assert.equal(h.calls[0].path,`/events/${eventId}/registrations/${part.registrationId}/credits?page=1`);
 assert.match(h.html(),/Turn on Payments to record money received\./);
 for(const word of ['USD 20.00','USD 5.00','USD 15.00','Member discount'])assert.ok(h.html().includes(word),word);
 await h.click('Give a credit');
 assert.match(h.html(),/This lowers what is owed\. It does not return money\./);assert.match(h.html(),/Amount to credit \(USD\)/);assert.match(h.html(),/>Reason</);
 await h.submit();
 assert.ok(!h.calls.some(call=>call.method==='POST'));
 const alert=find(h.tree(),node=>node.props.role==='alert');
 assert.equal(alert.props.tabIndex,-1);assert.ok(alert.props.ref,'the error summary can take focus');
 let focused=0;alert.props.ref.current={focus:()=>focused++};
 await h.type('amount','50');await h.type('reason','Scholarship');
 refusal=()=>fail(409,'CONFLICT_REFUSED','Only USD 15.00 of this ticket is left to credit.');
 await h.submit();assert.match(h.html(),/Only USD 15\.00 of this ticket is left to credit\./);assert.equal(focused,1);
 // FundraisingDialog, a native dialog, hands focus back to the button that opened it.
 const dialog=()=>find(h.tree(),node=>node.props.title==='Give a credit');
 const reads=()=>h.calls.filter(call=>call.method!=='POST'&&call.path.includes('/credits?')).length;
 assert.ok(dialog());assert.equal(reads(),1);dialog().props.onClose();await h.settle();assert.ok(!dialog());
 // The refused request was built from a list that may be stale, so closing reads it again.
 assert.equal(reads(),2);assert.match(h.html(),/role="status"[^>]*tabindex="-1"[^>]*>Credits reloaded\./);
 refusal=null;await h.click('Reverse');
 assert.match(h.html(),/The amount will be owed again\./);await h.type('reason','Given in error');await h.submit();
 const post=h.calls.find(call=>call.method==='POST'&&call.path.endsWith('/reverse'));
 assert.equal(post.path,`/events/${eventId}/registrations/${part.registrationId}/credits/1/reverse`);
 assert.deepEqual(post.body,{requestId:post.body.requestId,expectedVersion:1,reason:'Given in error'});
 assert.match(h.html(),/role="status"[^>]*tabindex="-1"[^>]*>Credit reversed\./);
});

test('an unconfirmed credit keeps its original request and blocks leaving',async()=>{
 let lost=true;
 const h=charges((path,{method,body})=>paymentsOff(path)??(method!=='POST'?credits():lost?fail(503):
  {requestId:body.requestId,eventId,registrationId:part.registrationId,version:2,action:'credit',replayed:true}));
 await h.mount();await h.click('Give a credit');await h.type('amount','2');await h.type('reason','Scholarship');await h.submit();
 assert.match(h.html(),/Save unconfirmed/);await h.click('Keep for retry');
 assert.ok(!h.button('Back to attendees'));assert.ok(!h.button('Give a credit'));
 lost=false;await h.click('Resume save');await h.submit();
 const posts=h.calls.filter(call=>call.method==='POST');
 assert.equal(posts.length,2);assert.equal(posts[0].body,posts[1].body);
 assert.deepEqual(posts[0].body,{requestId:posts[0].body.requestId,expectedVersion:1,amountMinor:200,reason:'Scholarship'});
 assert.match(h.html(),/Credit recorded\./);await h.click('Back to attendees');assert.equal(h.events.back,1);
});

const listing=(changes={})=>({kind:'registration',eventId,registrationId:part.registrationId,registrationStatus:'confirmed',today:'2026-12-26',
 status:'part_paid',dueMinor:1500,heldMinor:500,currency:'USD',currencyScale:2,heldOther:[],canRecord:true,payments:[],page:1,hasMore:false,...changes});
const source={kind:'registration',eventId,registrationId:part.registrationId};

test('an unconfirmed payment keeps its original request',async()=>{
 let lost=true;const recovery=[];
 const h=screen('OfflinePayments','OfflinePayments',{access:{writable:true},source,about:null,onRecovery:value=>recovery.push(value),onRefused(){}},
  (path,{method,body})=>method!=='POST'?listing():lost?fail(503):
   {requestId:body.requestId,paymentId:randomUUID(),version:1,status:'received',replayed:true});
 await h.mount();
 assert.equal(h.calls[0].path,`/payments/offline?kind=registration&eventId=${eventId}&registrationId=${part.registrationId}&page=1`);
 assert.match(h.html(),/No payments recorded for this registration\./);assert.ok(!h.button('Back to dues'));assert.doesNotMatch(h.html(),/term|dues|Membership/i);
 await h.click('Record payment');await h.type('method','cash');await h.submit();
 assert.match(h.html(),/Save unconfirmed/);await h.click('Keep for retry');
 assert.match(h.html(),/before leaving Events/);assert.equal(recovery.at(-1),true);
 lost=false;await h.click('Resume save');await h.submit();
 const posts=h.calls.filter(call=>call.method==='POST');
 assert.equal(posts[0].body,posts[1].body);assert.equal(recovery.at(-1),false);
 assert.deepEqual(posts[0].body,{requestId:posts[0].body.requestId,kind:'registration',eventId,registrationId:part.registrationId,amountMinor:1000,
  currency:'USD',currencyScale:2,method:'cash',reference:null,receivedOn:'2026-12-26',confirmDuplicate:false});
});

test('a registration that holds too much says so, a paused Events says why, and a foreign list is refused',async()=>{
 const h=screen('OfflinePayments','OfflinePayments',{access:{writable:false},source,about:null,onRecovery(){},onRefused(){}},
  ()=>listing({status:'refund_due',dueMinor:0,heldMinor:500,registrationStatus:'cancelled',canRecord:false}));
 await h.mount();
 assert.match(h.html(),/You are holding USD 5\.00 more than is owed\. Record money returned if you give it back\./);
 assert.match(h.html(),/Events is paused\. Turn it on to record a payment\./);
 for(const change of [{eventId:randomUUID()},{registrationId:randomUUID()},{registrationStatus:'constructor'}]){
  const api=createOfflinePaymentsApi({request:async()=>listing(change)});
  await assert.rejects(api.list(source,1),/Could not verify payments/,JSON.stringify(change));
 }
});

test('dues screens keep their exact text',async()=>{
 const enrollmentId=randomUUID(),dues={kind:'dues',enrollmentId,termVersion:1};
 const list={sourceId:enrollmentId,termVersion:1,today:'2026-12-26',status:'part_paid',dueMinor:10000,heldMinor:4000,currency:'USD',currencyScale:2,
  heldOther:[],duesVersion:1,canRecord:true,payments:[],page:1,hasMore:false};
 const h=screen('OfflinePayments','OfflinePayments',{access:{writable:false},source:dues,about:React.createElement('strong',null,'Riley · Friends'),
  onBack(){},onRecovery(){},onRefused(){}},()=>list);
 await h.mount();
 assert.equal(h.calls[0].path,`/payments/offline?kind=dues&sourceId=${enrollmentId}&termVersion=1&page=1`);
 for(const sentence of ['aria-label="Payments for this term"','>Back to dues<','No payments recorded for this term.','Membership is paused. Turn it on to record a payment.',
  'Paid USD 40.00 of USD 100.00','>Part paid<'])assert.ok(h.html().includes(sentence),sentence);
 assert.doesNotMatch(h.html(),/registration|Events/);
 await h.click('Record payment');assert.match(h.html(),/Riley · Friends/);
 const command=paymentCommand('record',{source:dues,list},{amount:'1',method:'cash',reference:'',receivedOn:'2026-12-26'});
 assert.deepEqual(command.body,{requestId:command.body.requestId,kind:'dues',sourceId:enrollmentId,termVersion:1,duesVersion:1,amountMinor:100,
  currency:'USD',currencyScale:2,method:'cash',reference:null,receivedOn:'2026-12-26',confirmDuplicate:false});
});

test('a detail reply whose amount owed does not match price and credits is refused',async()=>{
 const get=reply=>createEventsApi({request:async()=>reply}).detail(eventId);
 assert.deepEqual(await get(detail),detail);
 const row=(changes,target=part)=>({...detail,registrations:detail.registrations.map(r=>r===target?{...r,...changes}:r)});
 const ticket=changes=>({...detail,ticketTypes:[{...detail.ticketTypes[0],...changes},detail.ticketTypes[1]]});
 for(const [name,reply] of [['due ignores credit',row({dueMinor:2000})],['credit over price',row({creditMinor:2500,dueMinor:0})],
  ['credit without a version',row({creditVersion:0})],['cancelled still owes',row({dueMinor:2000},over)],['waitlisted owes',row({dueMinor:2000},waiting)],
  ['free owes',row({dueMinor:1},free)],['free with credit',row({creditMinor:1,creditVersion:1},free)],['fraction',row({dueMinor:1500.5})],
  ['missing',row({dueMinor:undefined})],['wrong scale',ticket({currencyScale:3})],['price without currency',ticket({currency:null,currencyScale:null})],
  ['fractional price',ticket({priceMinor:1.5})],['free with currency',{...detail,ticketTypes:[detail.ticketTypes[0],{...detail.ticketTypes[1],currency:'USD',currencyScale:2}]}],
  ['two currencies',{...detail,ticketTypes:[detail.ticketTypes[0],{...detail.ticketTypes[1],priceMinor:100,currency:'EUR',currencyScale:2}]}]])
  await assert.rejects(get(reply),/Could not verify event data/,name);
});

test('payments and credits opens for one registration and hands focus back to its button',async()=>{
 const h=screen('EventsWorkspace','EventsSession',{access:owner},path=>path==='/events'?{events:[event]}:
  path.endsWith('/payment-status')?{eventId,codes}:detail);
 await h.mount();find(h.tree(),node=>typeof node.props.open==='function').props.open(eventId);await h.settle();
 const shown=()=>find(h.tree(),node=>node.type?.name==='EventDetail');
 shown().props.charge(unpaid);await h.settle();
 const charged=find(h.tree(),node=>node.type?.name==='RegistrationCharges');
 assert.ok(charged&&!shown());assert.equal(charged.props.registration.registrationId,unpaid.registrationId);
 assert.equal(charged.props.ticketName,'Dinner');assert.equal(charged.props.access.writable,true);
 const focused=[],before=globalThis.document;
 globalThis.document={getElementById:name=>({focus:()=>focused.push(name)})};
 try{charged.props.onBack();await h.settle();}finally{globalThis.document=before;}
 assert.deepEqual(focused,['ev-charges-'+unpaid.registrationId]);
 shown().props.act('check-in',unpaid);await h.settle();
 assert.equal(find(h.tree(),node=>node.props.action==='check-in').props.paymentCode,'unpaid','the dialog gets the loaded code');
});

test('a saved or reversed credit makes the payments panel read the amount owed again',async()=>{
 const h=charges((path,{method,body})=>path==='/modules'?{modules:[{code:'payments',state:'enabled'}]}:method!=='POST'?credits():
  {requestId:body.requestId,eventId,registrationId:part.registrationId,version:2,action:path.endsWith('/reverse')?'reverse':'credit',replayed:false});
 await h.mount();
 const panel=()=>find(h.tree(),node=>Boolean(node.props.source)&&Boolean(node.props.onRecovery));
 const before=panel().key;
 await h.click('Give a credit');await h.type('amount','2');await h.type('reason','Scholarship');await h.submit();
 const after=panel().key;assert.notEqual(after,before);
 await h.click('Reverse');await h.type('reason','Given in error');await h.submit();
 assert.notEqual(panel().key,after);

});
test('a credit not sent because confirmation was cancelled keeps the form and is not called unconfirmed',async()=>{
 const give=async reply=>{
  const h=charges((path,{method})=>paymentsOff(path)??(method!=='POST'?credits():reply()));
  await h.mount();await h.click('Give a credit');await h.type('amount','2');await h.type('reason','Scholarship');await h.submit();return h;};
 const h=await give(declined);saysNotSent(h.html());assert.ok(!h.button('Retry save'));assert.ok(!h.button('Keep for retry'));
 let tries=0;
 const lost=await give(()=>++tries===1?fail(503):declined());await lost.submit();
 saysStillUnconfirmed(lost.html());assert.ok(lost.button('Retry save'));
});
