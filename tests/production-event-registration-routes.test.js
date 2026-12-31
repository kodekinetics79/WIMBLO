// Public event registration over HTTP: the real application, routes, services and connector, with stand-in records and Stripe.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {once} from 'node:events';
import {createHash,randomUUID} from 'node:crypto';
import Stripe from 'stripe';
import {createProductionApp} from '../server/production/app.js';
import {createGivingService} from '../server/production/giving/givingService.js';
import {createStripeConnector} from '../server/production/giving/stripeConnector.js';
import {createRegistrationService} from '../server/production/registration/registrationService.js';
import {PERSISTENCE_CODES as C,persistenceFail} from '../server/persistence/contract.js';

const origin='https://crm.example.test',webhookSecret='whsec_abc123',signer=new Stripe('sk_test_abc123').webhooks;
const tenantId=randomUUID(),eventId=randomUUID(),paidTicket=randomUUID(),freeTicket=randomUUID(),soldTicket=randomUUID();
const config={processRole:'web',appOrigin:origin,cookieName:'wimblo_session',mfaEncryptionKey:'11'.repeat(32),sessionSecret:'s'.repeat(40),
 network:{trustedProxyCidrs:['127.0.0.1/32']},limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30_000},publicMetadata:()=>({})};
const pool=()=>({healthy:async()=>true,withAdminSession:async()=>assert.fail('no database'),withTransaction:async()=>assert.fail('no database'),end:async()=>{}});
const tickets=[{ticketTypeId:paidTicket,name:'Dinner <b>seat</b>',priceMinor:5000,currency:'USD',currencyScale:2,available:4},
 {ticketTypeId:freeTicket,name:'Talk only',priceMinor:0,currency:null,currencyScale:null,available:9},
 {ticketTypeId:soldTicket,name:'Front row',priceMinor:9000,currency:'USD',currencyScale:2,available:0}];
const page={tenantId,eventId,name:'Spring <gala>',location:'Town Hall',startsAt:'2027-05-01T18:00:00.000Z',endsAt:'2027-05-01T21:00:00.000Z',account:'acct_Charity1',tickets};

function records(){
 const rows=new Map(),events=[],calls=[],state={full:false};
 return {rows,events,calls,state,repository:{
  async publicPage(slug){calls.push(['publicPage',slug]);return slug==='gala'?structuredClone(page):null;},
  async reserve(input){
   calls.push(['reserve',input]);
   const {confirmationSha256=null,...rest}=input;
   assert.deepEqual(Object.keys(rest).sort(),['email','name','requestKey','slug','tenantId','ticketTypeId']);
   if(state.full)throw Object.assign(new Error('secret detail'),{code:C.CONFLICT,status:409,detail:{constraint:'event_online_full'}});
   const prior=[...rows.values()].find(row=>row.requestKey===input.requestKey);
   if(prior)return {...prior,replayed:true};
   const ticket=tickets.find(t=>t.ticketTypeId===input.ticketTypeId);
   if(!ticket)persistenceFail(C.NOT_FOUND,'missing');
   const waits=!ticket.priceMinor&&confirmationSha256!==null;
   const row={onlineId:randomUUID(),requestKey:input.requestKey,confirmationSha256:waits?confirmationSha256:null,status:ticket.priceMinor||waits?'held':'confirmed',amountMinor:ticket.priceMinor,currency:ticket.currency,
    account:ticket.priceMinor?page.account:null,title:page.name,ticketName:ticket.name,email:input.email,heldUntil:ticket.priceMinor||waits?new Date(Date.now()+(waits?30:45)*60_000).toISOString():null,replayed:false,sessionId:null,reference:null};
   rows.set(row.onlineId,row);return {...row};
  },
  async confirm({tenantId:tenant,slug,confirmationSha256}){
   calls.push(['confirm',confirmationSha256]);assert.equal(tenant,tenantId);assert.equal(slug,'gala');
   const row=[...rows.values()].find(r=>r.confirmationSha256===confirmationSha256);
   if(row?.status==='held'&&Date.parse(row.heldUntil)>Date.now())row.status='confirmed';
   return {confirmed:row?.status==='confirmed'};
  },
  async recordSession({onlineId,sessionId}){calls.push(['recordSession',sessionId]);rows.get(onlineId).sessionId=sessionId;},
  async find({account,objectId=null,onlineId=null}){
   const row=[...rows.values()].find(r=>r.account===account&&(objectId!==null&&(r.sessionId===objectId||r.reference===objectId)||r.onlineId===onlineId));
   return row?{...row}:null;
  },
  async stale(){return [];},
  async abandon({onlineId}){calls.push(['abandon',onlineId]);rows.get(onlineId).status='released';return {released:true};},
  async recordEvent({onlineId,event,outcome,reference,refundedMinor,disputed}){
   events.push({onlineId,event,outcome,refundedMinor,disputed});const row=rows.get(onlineId);
   if(outcome==='paid')row.status='confirmed';row.reference??=reference;return {status:row.status,replayed:false};
  }
 }};
}
function stripe(){
 const sessions=new Map(),keys=new Map(),charges=new Map(),disputes=new Map(),calls=[],state={refuse:null};
 return {sessions,charges,disputes,calls,state,client:{webhooks:signer,checkout:{sessions:{
  create:async(params,options)=>{calls.push(['checkout',params,options]);
   if(state.refuse)throw state.refuse;
   if(!keys.has(options.idempotencyKey)){
    const id='cs_test_'+(sessions.size+1),amount=params.line_items[0].price_data.unit_amount;
    sessions.set(id,{id,url:'https://checkout.stripe.com/c/pay/'+id,livemode:false,mode:'payment',status:'complete',payment_status:'paid',client_reference_id:null,metadata:params.metadata,amount_total:amount,currency:'usd',
     payment_intent:{latest_charge:{id:'ch_'+id,created:1798675200,paid:true,amount_captured:amount,amount_refunded:0,disputed:false}}});
    charges.set('ch_'+id,{id:'ch_'+id,metadata:params.payment_intent_data.metadata,amount,amount_refunded:0,disputed:false});keys.set(options.idempotencyKey,id);
   }
   const id=keys.get(options.idempotencyKey);return {id,url:'https://checkout.stripe.com/c/pay/'+id};},
  retrieve:async id=>{calls.push(['session',id]);return sessions.get(id);}}},
  charges:{retrieve:async id=>{calls.push(['charge',id]);return charges.get(id)??{id,metadata:{}};}},
  disputes:{list:async({charge})=>({data:[disputes.get(charge)??[]].flat().map(d=>typeof d==='string'?{status:d,amount:charges.get(charge).amount}:d)})}}};
}
async function setup(t,{keys=true,mail=null}={}){
 const store=records(),pay=stripe(),donations=[];
 const connector=keys?createStripeConnector({secretKey:'sk_test_abc123',webhookSecret,client:pay.client}):null;
 const registrations=createRegistrationService({repository:store.repository,connector,appOrigin:origin,deliverLink:mail});
 const giving=keys?createGivingService({connector,appOrigin:origin,registrations,repository:{
  accountTenant:async account=>account==='acct_Charity1'?tenantId:null,
  recordEvent:async()=>assert.fail('no donation event'),
  findDonation:async input=>{donations.push(input);return null;}}}):null;
 const clock={now:()=>Date.now()};
 const app=createProductionApp({config,clock:()=>new Date(clock.now()),controlPool:pool(),tenantPool:pool(),log:()=>{},services:{identityService:{},mfaService:{},
  sessionService:{cookieName:'wimblo_session',authenticate:async()=>null},moduleService:{},registrationService:registrations,...(giving?{givingService:giving}:{})}});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
 const send=async(path,{method='GET',body,headers={}}={})=>{
  const response=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method,redirect:'manual',body:typeof body==='object'?JSON.stringify(body):body,
   headers:{'X-Forwarded-Proto':'https',...(body!==undefined?{'Content-Type':'application/json'}:{}),...headers}});
  const text=await response.text();return {status:response.status,text,json:(()=>{try{return JSON.parse(text);}catch{return null;}})()};
 };
 const person=(over={})=>({requestKey:randomUUID(),ticketTypeId:paidTicket,name:'Sam Lee',email:'sam@example.test',...over});
 const register=(body=person(),headers={Origin:origin},slug='gala')=>send(`/api/register/${slug}/checkout`,{method:'POST',body,headers});
 let sent=0;
 const event=(type,object)=>({id:'evt_'+(++sent),object:'event',type,account:'acct_Charity1',livemode:false,pending_webhooks:1,data:{object}});
 const hook=value=>{const body=JSON.stringify(value);return send('/api/give/webhook',{method:'POST',body,headers:{'Stripe-Signature':signer.generateTestHeaderString({payload:body,secret:webhookSecret})}});};
 const confirm=(body,headers={Origin:origin},slug='gala')=>send(`/api/register/${slug}/confirm`,{method:'POST',body,headers});
 return {store,pay,donations,clock,send,person,register,confirm,event,hook};
}

test('the page lists tickets with server prices, escaped, labelled and with sold out tickets disabled',async t=>{
 const {send}=await setup(t),{status,text}=await send('/register/gala');
 assert.equal(status,200);
 assert.match(text,/<html lang="en">/);assert.match(text,/<h1>Spring &lt;gala&gt;<\/h1>/);assert.ok(!text.includes('<b>seat'));
 assert.match(text,/<fieldset[^>]*>\s*<legend>Ticket<\/legend>/);
 assert.match(text,/USD.50\.00/);assert.match(text,/Free/);
 assert.match(text,new RegExp(`value="${soldTicket}"[^>]*disabled`));assert.match(text,/Sold out/);
 for(const id of ['name','email'])assert.match(text,new RegExp(`<label for="${id}">`));
 assert.match(text,/id="problem" class="error" role="alert"/);
 assert.match(text,/<script src="\/register\/assets\/register\.js" defer>/);
 const script=await send('/register/assets/register.js');assert.equal(script.status,200);
 // Served from a root, so an install under a directory whose name starts with a dot still styles the page.
 const style=await send('/register/assets/give.css');assert.equal(style.status,200);
 const missing=await send('/register/other');assert.equal(missing.status,404);assert.match(missing.text,/not open/);
 assert.match((await send('/register/gala?done=1')).text,/Thank you/);
});

test('a free ticket is confirmed without payment, and the browser never names a price',async t=>{
 const f=await setup(t);
 const free=await f.register(f.person({ticketTypeId:freeTicket}));
 assert.deepEqual([free.status,free.json],[200,{status:'confirmed'}]);assert.equal(f.pay.calls.length,0);
 for(const body of [f.person({amountMinor:1}),f.person({email:'nobody'}),f.person({name:'  '}),f.person({name:'a\u0000b'}),f.person({requestKey:'1'}),f.person({ticketTypeId:'x'}),[],'{'])
  assert.equal((await f.register(body)).status,400,JSON.stringify(body));
 assert.equal((await f.register({...f.person(),pad:'x'.repeat(5000)})).status,413);
 for(const headers of [{},{Origin:'https://evil.example.test'}])assert.equal((await f.register(f.person(),headers)).status,403);
 assert.equal((await f.register(f.person(),{Origin:origin},'other')).status,404);
 assert.equal(f.store.rows.size,1);
});

const sha256=value=>createHash('sha256').update(value).digest('hex');

test('with email set up, a free place waits for the emailed link, and only its button confirms it',async t=>{
 const sent=[],f=await setup(t,{mail:async message=>{sent.push(message);}}),body=f.person({ticketTypeId:freeTicket});
 assert.match((await f.send('/register/gala')).text,/we email you a link/i);
 const asked=await f.register(body);
 assert.deepEqual([asked.status,asked.json],[200,{status:'check_email'}]);
 const [row]=f.store.rows.values(),[{email,token,slug,eventName}]=sent;
 assert.deepEqual([row.status,email,slug,eventName],['held','sam@example.test','gala','Spring <gala>']);
 assert.match(token,/^[A-Za-z0-9_-]{43}$/);
 // Only the hash is kept, and the answer to the browser never holds the secret.
 assert.equal(row.confirmationSha256,sha256(token));
 assert.ok(!JSON.stringify([...f.store.rows.values(),f.store.calls,asked.text]).includes(token));
 // A repeated request holds one place and sends nothing more.
 assert.deepEqual((await f.register(body)).json,{status:'check_email'});assert.equal(sent.length,1);assert.equal(f.store.rows.size,1);
 // A mail scanner opens the link. Nothing is confirmed by that.
 const opened=await f.send('/register/gala/confirm');
 assert.equal(opened.status,200);assert.match(opened.text,/<h1>Confirm your place<\/h1>/);assert.match(opened.text,/<script src="\/register\/assets\/confirm\.js" defer>/);
 assert.equal(row.status,'held');assert.equal((await f.send('/api/register/gala/confirm')).status,404);
 for(const headers of [{},{Origin:'https://evil.example.test'}])assert.equal((await f.confirm({token},headers)).status,403);
 // Every link that does not work gets the same answer.
 const refusals=[await f.confirm({token:'A'.repeat(43)}),await f.confirm({token:'x'}),await f.confirm({}),await f.confirm({token},{Origin:origin},'other')];
 for(const refused of refusals)assert.deepEqual([refused.status,refused.text],[409,refusals[0].text]);
 assert.equal(refusals[0].json.code,'LINK_ENDED');assert.equal(row.status,'held');
 assert.deepEqual((await f.confirm({token})).json,{status:'confirmed'});assert.equal(row.status,'confirmed');
 assert.deepEqual((await f.confirm({token})).json,{status:'confirmed'},'pressed twice');
 // Paid places are confirmed by the payment, so they need no link.
 assert.match((await f.register()).json.url,/^https:\/\/checkout/);assert.equal(sent.length,1);
});

test('a place whose email could not be sent is given back, and an ended hold is not offered again',async t=>{
 let refuse=true;const f=await setup(t,{mail:async()=>{if(refuse)throw new Error('secret detail');}}),body=f.person({ticketTypeId:freeTicket});
 const failed=await f.register(body);
 assert.deepEqual([failed.status,failed.json.code],[400,'NOT_STARTED']);assert.match(failed.json.error,/email/);assert.ok(!failed.text.includes('secret'));
 assert.deepEqual([...f.store.rows.values()].map(r=>r.status),['released']);
 refuse=false;const again=f.person({ticketTypeId:freeTicket});await f.register(again);
 [...f.store.rows.values()].at(-1).heldUntil=new Date(Date.now()-1000).toISOString();
 const late=await f.register(again);
 assert.deepEqual([late.status,late.json.code],[400,'NOT_STARTED'],'the browser starts a new registration');
});

test('one address and one network take only so many places at an event in a day, and paying is not limited by it',async t=>{
 const f=await setup(t);let time=Date.now();
 f.clock.now=()=>time;
 const free=email=>f.register(f.person({ticketTypeId:freeTicket,email}));
 const next=()=>{time+=6*60_000;};
 for(let i=0;i<10;i++)assert.equal((await free(i%2?'Sam@Example.test':'sam@example.test')).status,200);
 next();assert.equal((await free(' SAM@example.test ')).status,429,'the same address however it is written');
 assert.equal((await f.register(f.person({ticketTypeId:freeTicket}),{Origin:origin},'other')).status,429,'nor at another event, so one inbox is not filled');
 assert.equal((await f.register(f.person())).status,200,'and the same person can still pay');
 // Paid and refused requests use nothing up.
 for(let i=0;i<12;i++)assert.equal((await f.register(f.person({email:'buyer@example.test'}))).status,200);
 next();for(let i=0;i<12;i++)assert.equal((await f.register(f.person({email:'nobody'}))).status,400);
 let taken=10;
 for(;taken<60;taken++){if(taken%10===0)next();assert.equal((await free(`guest${taken}@example.test`)).status,200,String(taken));}
 next();assert.equal((await free('one-more@example.test')).status,429);
 assert.equal((await f.register(f.person({email:'late@example.test'}))).status,200,'nobody is stopped from paying');
 time+=24*60*60_000;assert.equal((await free('one-more@example.test')).status,200);
});

test('a priced ticket goes to Stripe at the server price, and a retry gets the same payment page',async t=>{
 const f=await setup(t),body=f.person(),first=await f.register(body);
 for(const session of f.pay.sessions.values())session.status='open';
 const again=await f.register(body);
 assert.equal(first.status,200);assert.match(first.json.url,/^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_/);
 assert.deepEqual(again.json,first.json);assert.equal(f.store.rows.size,1);
 const [,params,options]=f.pay.calls[0],[row]=f.store.rows.values();
 assert.equal(params.line_items[0].price_data.unit_amount,5000);assert.equal(params.line_items[0].price_data.currency,'usd');
 assert.equal(params.expires_at,Math.floor(Date.parse(row.heldUntil)/1000)-600,'the payment page closes before the hold ends');
 assert.deepEqual(params.payment_method_types,['card']);assert.equal(params.client_reference_id,undefined,'never mistaken for a donation');
 assert.deepEqual(params.metadata,{wimblo_event_registration:row.onlineId});assert.deepEqual(params.payment_intent_data.metadata,params.metadata);
 assert.equal(params.success_url,origin+'/register/gala?done=1');
 assert.deepEqual([options.stripeAccount,options.idempotencyKey],['acct_Charity1','register:'+row.onlineId]);
});

test('a sold out ticket is refused in plain words',async t=>{
 const f=await setup(t);f.store.state.full=true;
 const refused=await f.register();
 assert.deepEqual([refused.status,refused.json.code],[409,'SOLD_OUT']);assert.ok(!refused.text.includes('secret'));
});

test('public registrations are rate limited',async t=>{
 const f=await setup(t);
 let last;for(let i=0;i<40&&last!==429;i++)last=(await f.register(f.person({ticketTypeId:freeTicket}))).status;
 assert.equal(last,429);
});

test('an email address Stripe refuses is named, and the place is given back',async t=>{
 const f=await setup(t);
 f.pay.state.refuse=Object.assign(new Error('secret detail'),{type:'StripeInvalidRequestError',param:'customer_email'});
 const refused=await f.register();
 assert.equal(refused.status,400);assert.equal(refused.json.field,'email');assert.match(refused.json.error,/email address/);assert.ok(!refused.text.includes('secret'));
 assert.deepEqual([...f.store.rows.values()].map(r=>r.status),['released']);
 f.pay.state.refuse=Object.assign(new Error('secret detail'),{type:'StripeAuthenticationError'});
 const other=await f.register();
 assert.deepEqual([other.status,other.json.field],[400,undefined]);assert.match(other.json.error,/not been charged/);assert.ok(!other.text.includes('secret'));
 // Stripe did not answer: the hold stays, for the same request to be tried again.
 f.pay.state.refuse=Object.assign(new Error('secret detail'),{type:'StripeConnectionError'});
 assert.ok((await f.register()).status>=500);
 assert.equal([...f.store.rows.values()].at(-1).status,'held');
 const script=(await f.send('/register/assets/register.js')).text;
 assert.match(script,/field==='email'/);assert.match(script,/asked=''/);
});

test('refunds and disputes are read from Stripe: how much went back, and whether it is still disputed',async t=>{
 const f=await setup(t);await f.register();
 const [row]=f.store.rows.values(),chargeId='ch_'+row.sessionId,charge=f.pay.charges.get(chargeId);
 const paid={id:row.sessionId,object:'checkout.session',mode:'payment',payment_status:'paid',metadata:{wimblo_event_registration:row.onlineId}};
 const news=async(type,object)=>{assert.equal((await f.hook(f.event(type,object))).status,200);const e=f.store.events.at(-1);return [e.outcome,e.refundedMinor,e.disputed];};
 charge.amount_refunded=1000;f.pay.sessions.get(row.sessionId).payment_intent.latest_charge.amount_refunded=1000;
 // The refund arrives before the news of the payment: the payment is read and recorded with it.
 assert.deepEqual(await news('charge.refunded',{id:chargeId,object:'charge'}),['paid',1000,false]);
 assert.equal((await f.hook(f.event('checkout.session.completed',paid))).status,200);
 assert.equal(f.store.events.length,1,'already recorded');
 assert.deepEqual(await news('charge.refunded',{id:chargeId,object:'charge'}),['review',1000,false]);
 charge.disputed=true;
 const dispute={id:'dp_1',object:'dispute',charge:chargeId};
 for(const [status,expected] of [['needs_response',[1000,true]],['won',[1000,false]],['lost',[5000,false]]]){
  f.pay.disputes.set(chargeId,status);
  assert.deepEqual(await news(status==='needs_response'?'charge.dispute.created':'charge.dispute.closed',dispute),['review',...expected],status);
 }
 assert.equal(f.donations.length,0);
 // A closed dispute about anything else is left alone.
 assert.equal((await f.hook(f.event('charge.dispute.closed',{id:'dp_2',object:'dispute',charge:'ch_other'}))).status,200);
 assert.equal(f.donations.length,0);
});

test('a signed provider event confirms a registration and a refund marks it, without touching donations',async t=>{
 const f=await setup(t);await f.register();
 const [row]=f.store.rows.values();
 const session={id:row.sessionId,object:'checkout.session',mode:'payment',payment_status:'paid',metadata:{wimblo_event_registration:row.onlineId}};
 assert.equal((await f.hook(f.event('checkout.session.completed',{...session,payment_status:'unpaid'}))).status,200);
 assert.equal(f.store.events.length,0,'money still on its way');
 assert.equal((await f.hook(f.event('checkout.session.completed',session))).status,200);
 assert.deepEqual(f.store.events.map(e=>[e.onlineId,e.outcome]),[[row.onlineId,'paid']]);
 assert.deepEqual(Object.keys(f.store.events[0].event).sort(),['account','eventId','objectId','type']);
 f.pay.charges.get('ch_'+row.sessionId).amount_refunded=5000;
 assert.equal((await f.hook(f.event('charge.refunded',{id:'ch_'+row.sessionId,object:'charge'}))).status,200);
 assert.deepEqual([f.store.events.at(-1).outcome,f.store.events.at(-1).refundedMinor],['review',5000]);
 assert.equal(f.donations.length,0);
 // What Stripe does not confirm is not taken: it asks again later.
 await f.register();const other=[...f.store.rows.values()].at(-1);
 f.pay.sessions.get(other.sessionId).amount_total=1;
 assert.equal((await f.hook(f.event('checkout.session.completed',{id:other.sessionId,object:'checkout.session',payment_status:'paid',metadata:{wimblo_event_registration:other.onlineId}}))).status,503);
 assert.equal(f.store.rows.get(other.onlineId).status,'held');
});

test('without payment keys only free tickets are offered',async t=>{
 const f=await setup(t,{keys:false}),{text}=await f.send('/register/gala');
 assert.ok(text.includes(freeTicket));assert.ok(!text.includes(paidTicket));
 assert.equal((await f.register()).status,404);
 assert.equal((await f.register(f.person({ticketTypeId:freeTicket}))).status,200);
});

test('a lost dispute about part of a payment takes that part, not all of it',async t=>{
 const f=await setup(t);await f.register();
 const [row]=f.store.rows.values(),chargeId='ch_'+row.sessionId,charge=f.pay.charges.get(chargeId);
 charge.disputed=true;charge.amount_refunded=1000;
 const read=()=>createStripeConnector({secretKey:'sk_test_abc123',webhookSecret,client:f.pay.client}).readRegistrationCharge({account:'acct_Charity1',chargeId});
 f.pay.disputes.set(chargeId,[{status:'lost',amount:1500}]);
 assert.deepEqual(await read(),{refundedMinor:2500,disputed:false});
 assert.deepEqual(await read(),{refundedMinor:2500,disputed:false},'read again, not added again');
 f.pay.disputes.set(chargeId,[{status:'lost',amount:4500}]);
 assert.deepEqual(await read(),{refundedMinor:5000,disputed:false},'never more than was paid');
 f.pay.disputes.set(chargeId,[{status:'needs_response',amount:500},{status:'lost',amount:500}]);
 assert.deepEqual(await read(),{refundedMinor:1500,disputed:true});
});

test('a slow or failing provider does not hold up the page, and is left alone for a moment',async()=>{
 let time=1_000_000,asked=0,answer=()=>new Promise(()=>{});
 const connector={sessionState:()=>{asked++;return answer();}};
 const repository={publicPage:async()=>structuredClone(page),stale:async()=>[1,2,3,4,5].map(n=>({onlineId:'o'+n,sessionId:'cs_test_'+n,account:'acct_Charity1'})),
  abandon:async()=>({released:false}),find:async()=>null};
 const service=createRegistrationService({repository,connector,appOrigin:origin,settleMs:40,now:()=>time});
 const started=Date.now();
 const both=await Promise.all([service.publicPage('gala'),service.publicPage('gala')]);
 assert.ok(both.every(Boolean));assert.ok(Date.now()-started<2000,'the page does not wait for the provider');
 assert.equal(asked,1,'one check of an event runs at a time');
 // It failed: nothing more is asked for a while.
 let fail=()=>Promise.reject(new Error('down'));
 const quick=createRegistrationService({repository,connector,appOrigin:origin,settleMs:40,now:()=>time});
 asked=0;answer=fail;
 await quick.publicPage('gala');await new Promise(setImmediate);
 assert.equal(asked,1,'the first failure ends the round');
 await quick.publicPage('gala');assert.equal(asked,1);
 time+=61_000;await quick.publicPage('gala');assert.equal(asked,2);
});

// Runs one of the page's own scripts against a stand-in page.
function browser(file,{hash='',answer}){
 const element=(more={})=>({hidden:false,disabled:false,textContent:'',value:'',dataset:{slug:'gala'},listeners:{},focus(){},setAttribute(){},removeAttribute(){},addEventListener(name,fn){this.listeners[name]=fn;},...more});
 const button=element({textContent:'Register'}),radio=element({value:freeTicket}),posts=[];
 const form=element({hidden:file==='confirm.js',elements:{name:element({value:'Sam Lee'})},email:element({value:'sam@example.test'}),reset(){this.email.value='';},querySelector:selector=>selector==='button'?button:radio});
 const parts={register:form,confirm:form},history=[];
 const context={document:{getElementById:id=>parts[id]??=element()},location:{hash,pathname:'/register/gala/confirm'},history:{replaceState:(...args)=>history.push(args[2])},crypto:{randomUUID},addEventListener(){},
  fetch:async(url,init)=>{posts.push([url,init.method,JSON.parse(init.body)]);return answer();}};
 vm.runInNewContext(readFileSync(new URL('../server/production/registration/assets/'+file,import.meta.url),'utf8'),context);
 return {form,button,parts,posts,history,submit:()=>form.listeners.submit({preventDefault(){}})};
}
const reply=(status,body)=>()=>({ok:status<300,status,json:async()=>body});

test('the confirm page posts only when its button is pressed, and says what became of the link',async()=>{
 const token='T'.repeat(43),open=answer=>browser('confirm.js',{hash:'#confirm='+token,answer});
 const page=open(reply(200,{status:'confirmed'}));
 assert.equal(page.form.hidden,false);assert.deepEqual(page.history,['/register/gala/confirm'],'the secret leaves the address bar');assert.equal(page.posts.length,0);
 await page.submit();
 assert.deepEqual(page.posts,[['/api/register/gala/confirm','POST',{token}]]);
 assert.match(page.parts.done.textContent,/confirmed/);assert.equal(page.form.hidden,true);
 const ended=open(reply(409,{code:'LINK_ENDED'}));await ended.submit();
 assert.match(ended.parts.problem.textContent,/no longer works/);assert.equal(ended.form.hidden,true);
 const down=open(()=>{throw new Error('offline');});await down.submit();
 assert.match(down.parts.problem.textContent,/try again/);assert.deepEqual([down.form.hidden,down.button.disabled],[false,false]);
 for(const hash of ['','#confirm=short'])assert.equal(browser('confirm.js',{hash,answer:reply(200,{})}).form.hidden,true);
});

test('a registrant is told to look for the email, and registering again is a new request',async()=>{
 const page=browser('register.js',{answer:reply(200,{status:'check_email'})});
 await page.submit();
 assert.match(page.parts.done.textContent,/sent a link to sam@example\.test.*30 minutes/);assert.equal(page.button.disabled,false);
 page.form.email.value='sam@example.test';await page.submit();
 assert.notEqual(page.posts[0][2].requestKey,page.posts[1][2].requestKey);
});
