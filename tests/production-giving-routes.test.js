// Online giving over HTTP: the real application, routes, service and connector, with a stand-in Stripe client and records.
import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import Stripe from 'stripe';
import {createProductionApp} from '../server/production/app.js';
import {createDonationQueue,createGivingService} from '../server/production/giving/givingService.js';
import {createStripeConnector} from '../server/production/giving/stripeConnector.js';
import {PERSISTENCE_CODES as C,persistenceFail} from '../server/persistence/contract.js';
import {giftRequestHash,normalizeGiftInput} from '../server/production/fundraisingRules.js';

const origin='https://crm.example.test',webhookSecret='whsec_abc123',signer=new Stripe('sk_test_abc123').webhooks;
const identityId=randomUUID(),tenantId=randomUUID();
const config={processRole:'web',appOrigin:origin,cookieName:'wimblo_session',mfaEncryptionKey:'11'.repeat(32),sessionSecret:'s'.repeat(40),
 network:{trustedProxyCidrs:['127.0.0.1/32']},limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30_000},publicMetadata:()=>({})};
const pool=()=>({healthy:async()=>true,withAdminSession:async()=>assert.fail('no database'),withTransaction:async()=>assert.fail('no database'),end:async()=>{}});

// The rules of givingRepository.js that the routes rely on; its own tests run against PostgreSQL.
function records(){
 const donations=new Map(),monthly=new Map(),events=new Map(),state={account:null,down:null},calls=[];
 const pages=new Map([['appeal',{tenantId,title:'Winter <b>appeal</b>',currency:'USD',minimumMinor:500,maximumMinor:100000}]]);
 const find=({account,objectId=null,donationId=null})=>{
  const row=[...donations.values()].find(d=>d.account===account&&(objectId!==null&&(d.sessionId===objectId||d.reference===objectId)||d.donationId===donationId));
  return row?{...row}:null;
 };
 const step=async(name,input)=>{calls.push([name,input]);if(state.down===name)persistenceFail(C.UNAVAILABLE,'secret detail');};
 return {donations,monthly,events,state,calls,pages,repository:{
  async connectedAccount(auth,operation){await step('connectedAccount',operation);return state.account;},
  async listPages(){await step('listPages');return [{pageId:'p',slug:'appeal',title:'Winter appeal',status:'open',version:1}];},
  async listDonations(){await step('listDonations');return {waiting:[],review:[],recorded:[]};},
  async donationToRecord(auth,id){
   await step('donationToRecord',id);const row=donations.get(id);
   if(!row)persistenceFail(C.NOT_FOUND,'missing');
   return {sessionId:row.sessionId,status:row.status,amountCents:row.amountMinor,currency:row.currency,reference:row.reference,paidOn:'2026-12-26',monthly:Boolean(row.monthlyId)};
  },
  async dismissDonation(auth,id){
   await step('dismissDonation',id);const row=donations.get(id);
   if(!row)persistenceFail(C.NOT_FOUND,'missing');
   if(row.status!=='reported')persistenceFail(C.CONFLICT,'no');
   row.status='dismissed';return {donationId:id,status:row.status};
  },
  async connectAccount(auth,{account}){await step('connectAccount',account);if(state.account)persistenceFail(C.CONFLICT,'taken');state.account=account;return {provider:'stripe',account};},
  async createPage(auth,body){await step('createPage',body);return {pageId:'p',slug:body.slug,version:1,status:body.status};},
  async updatePage(auth,id,body){await step('updatePage',[id,body]);return {pageId:id,version:body.expectedVersion+1};},
  async publicPage(slug){await step('publicPage',slug);return pages.get(slug)??null;},
  async reserve(input){
   await step('reserve',input);
   if(Object.keys(input).sort().join()!=='amountMinor,donorEmail,donorName,slug,tenantId'||!Number.isInteger(input.amountMinor))persistenceFail(C.INVALID,'Check');
   const row={donationId:randomUUID(),account:'acct_Charity1',amountMinor:input.amountMinor,currency:'USD',status:'reserved',sessionId:null,reference:null};
   donations.set(row.donationId,row);return {donationId:row.donationId,account:row.account,amountMinor:row.amountMinor,currency:'USD',title:pages.get(input.slug).title};
  },
  async reserveMonthly(input){
   await step('reserveMonthly',input);
   if(Object.keys(input).sort().join()!=='amountMinor,donorEmail,donorName,slug,tenantId'||!Number.isInteger(input.amountMinor))persistenceFail(C.INVALID,'Check');
   const row={monthlyId:randomUUID(),account:'acct_Charity1',state:'started',subscriptionId:null,version:1,currency:'USD',amountMinor:input.amountMinor};
   monthly.set(row.monthlyId,row);return {monthlyId:row.monthlyId,account:row.account,amountMinor:row.amountMinor,currency:'USD',title:pages.get(input.slug).title};
  },
  async findMonthly({account,monthlyId,subscriptionId}){await step('findMonthly',monthlyId??subscriptionId);const row=monthlyId?monthly.get(monthlyId):[...monthly.values()].find(row=>row.subscriptionId===subscriptionId);return row?.account===account?{...row}:null;},
  async saveMonthlyState({monthlyId,subscriptionId,state:next,version}){
   await step('saveMonthlyState',next);const row=monthly.get(monthlyId);
   if(row.version!==version)return false;
   assert.ok(row.state!=='stopped'&&next!==row.state&&next!=='started'&&(row.subscriptionId??subscriptionId)===subscriptionId);
   Object.assign(row,{state:next,subscriptionId,version:version+1});return true;
  },
  async reserveCharge({account,monthlyId,invoiceId,amountMinor}){
   await step('reserveCharge',invoiceId);
   if(!find({account,objectId:invoiceId})){const row={donationId:randomUUID(),monthlyId,account,amountMinor,currency:'USD',status:'reserved',sessionId:invoiceId,reference:null};donations.set(row.donationId,row);}
   return find({account,objectId:invoiceId});
  },
  async listMonthly(auth,after){await step('listMonthly',after);return {items:[...monthly.values()].filter(row=>row.state!=='started'),next:null};},
  async monthlyToStop(auth,id){await step('monthlyToStop',id);const row=monthly.get(id);if(!row||row.state==='started')persistenceFail(C.NOT_FOUND,'missing');return {...row};},
  async manageAccount(slug){await step('manageAccount',slug);return pages.has(slug)?'acct_Charity1':null;},
  async recordSession({donationId,sessionId}){await step('recordSession',sessionId);donations.get(donationId).sessionId=sessionId;},
  async accountTenant(account){await step('accountTenant',account);return account==='acct_Charity1'?tenantId:null;},
  async findDonation(input){await step('findDonation',input);assert.equal(input.tenantId,tenantId);return find(input);},
  async recordEvent({event,body,outcome,reference}){
   await step('recordEvent',event);
   assert.deepEqual(Object.keys(event).sort(),['account','eventId','objectId','type']);
   if(events.has(event.eventId)){if(events.get(event.eventId)!==String(body))persistenceFail(C.CONFLICT,'other content');return {replayed:true};}
   const row=donations.get(find(event)?.donationId);if(!row)persistenceFail(C.NOT_FOUND,'missing');
   events.set(event.eventId,String(body));row.status=row.status==='review'?'review':outcome;row.reference??=reference;return {replayed:false};
  }
 }};
}

// Stripe's side: the sessions and charges it would answer with.
function stripe(){
 const calls=[],onboarded=new Map(),accounts=new Map(),sessions=new Map(),charges=new Map(),subscriptions=new Map(),invoices=new Map(),portals=[],fail=new Set();
 const step=(name,...args)=>{calls.push([name,...args]);if(fail.has(name))throw Object.assign(new Error('stripe private detail'),{statusCode:402,code:'card_declined'});};
 const client={webhooks:signer,
  accounts:{create:async(params,options)=>{step('account',params,options);const key=options.idempotencyKey;if(!accounts.has(key))accounts.set(key,'acct_New'+(accounts.size+1));return {id:accounts.get(key),type:'standard'};},
   retrieve:async id=>{step('retrieve',id);return {id,details_submitted:false,charges_enabled:false,...onboarded.get(id)};}},
  accountLinks:{create:async params=>{step('link',params);return {url:'https://connect.stripe.com/setup/s/'+params.account+'/'+calls.length};}},
  // The first month is billed at checkout; bill() is any later month.
  subscriptions:{retrieve:async id=>{step('subscription',id);return subscriptions.get(id);},
   cancel:async id=>{const found=subscriptions.get(id);if(fail.has('cancel-lost'))found.status='canceled';step('cancel',id);if(fail.has('cancel-lost'))throw new Error('stripe private detail');found.status='canceled';return found;}},
  invoices:{retrieve:async id=>{step('invoice',id);return invoices.get(id)??{id,livemode:false,amount_paid:100,parent:null};}},
  invoicePayments:{list:async({invoice,payment})=>{step('payments',invoice??payment.payment_intent);const id=invoice??'in_'+payment.payment_intent.slice(3);
   return {data:invoices.has(id)?[{invoice:id,payment:{type:'payment_intent',payment_intent:'pi_'+id.slice(3)}}]:[]};}},
  paymentIntents:{retrieve:async id=>{step('intent',id);return {id,latest_charge:charges.get('ch_'+id.slice(3))};}},
  billingPortal:{configurations:{list:async()=>{step('portals');return {data:portals};},
   create:async params=>{step('portal',params);const made={...params,login_page:{enabled:true,url:'https://billing.stripe.com/p/login/test_1'}};portals.push(made);return made;}}},
  checkout:{sessions:{
   create:async(params,options)=>{step('checkout',params,options);const id='cs_test_'+(sessions.size+1);
    if(params.mode==='subscription'){
     sessions.set(id,{id,livemode:false,mode:'subscription',status:'complete',payment_status:'paid',client_reference_id:params.client_reference_id??null});
     subscriptions.set('sub_'+id.slice(8),{id:'sub_'+id.slice(8),object:'subscription',livemode:false,status:'active',metadata:params.subscription_data.metadata,amount:params.line_items[0].price_data.unit_amount});
     return {id,url:'https://checkout.stripe.com/c/pay/'+id};
    }
    sessions.set(id,{id,livemode:false,mode:'payment',status:'complete',payment_status:'paid',client_reference_id:params.client_reference_id,amount_total:params.line_items[0].price_data.unit_amount,currency:'usd',
     payment_intent:{latest_charge:{id:'ch_'+id,created:1798675200,paid:true,amount_captured:params.line_items[0].price_data.unit_amount,amount_refunded:0,disputed:false}}});
    charges.set('ch_'+id,{id:'ch_'+id,metadata:params.payment_intent_data.metadata});
    return {id,url:'https://checkout.stripe.com/c/pay/'+id};},
   retrieve:async id=>{step('session',id);return sessions.get(id);}}},
  charges:{retrieve:async id=>{step('charge',id);return charges.get(id)??{id,metadata:{}};}}};
 const bill=(subscription,over={})=>{
  const n='m'+(invoices.size+1),{amount,metadata}=subscriptions.get(subscription);
  invoices.set('in_'+n,{id:'in_'+n,object:'invoice',livemode:false,amount_paid:amount,currency:'usd',parent:{subscription_details:{subscription,metadata}}});
  charges.set('ch_'+n,{id:'ch_'+n,object:'charge',payment_intent:'pi_'+n,metadata:{},created:1798675200,paid:true,currency:'usd',amount_captured:amount,amount_refunded:0,disputed:false,...over});
  return {invoice:'in_'+n,charge:'ch_'+n};
 };
 return {client,calls,sessions,charges,subscriptions,invoices,portals,bill,fail,accounts,onboarded};
}

async function setup(t,{on=true,role='owner',offerMonthly=true}={}){
 const store=records(),pay=stripe(),log=[],session={identityId,tenantId,identity:{identityId,status:'active'},membership:{identityId,tenantId,role,status:'active',version:1}};
 const gates={csrf:true,recent:true,module:true};
 const gifts=new Map();
 const createGift=async input=>{
  const hash=giftRequestHash(normalizeGiftInput(input)),prior=gifts.get(input.idempotencyKey);
  if(prior){if(prior.hash!==hash)persistenceFail(C.CONFLICT,'This idempotency key was already used for a different gift request.');return {gift:prior.gift,created:false};}
  const gift={giftId:randomUUID()};gifts.set(input.idempotencyKey,{hash,gift,input});return {gift,created:true};
 };
 const services={
  identityService:{listActiveMemberships:async()=>[]},mfaService:{},
  sessionService:{cookieName:'wimblo_session',authenticate:async cookie=>cookie?session:null,verifyCsrf:()=>gates.csrf,isRecent:()=>gates.recent},
  moduleService:{authorize:async({action})=>({allowed:gates.module===true||gates.module==='suspended'&&action==='read',state:gates.module===true?'enabled':gates.module||'disabled'})},
  donationQueue:createDonationQueue({repository:store.repository,createGift}),
  ...(on?{givingService:createGivingService({offerMonthly,repository:store.repository,appOrigin:origin,connector:createStripeConnector({secretKey:'sk_test_abc123',webhookSecret,client:pay.client})})}:{})};
 const app=createProductionApp({config,controlPool:pool(),tenantPool:pool(),services,log:line=>log.push(line)});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
 const send=async(path,{method='GET',body,headers={},signedIn=false}={})=>{
  const response=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method,redirect:'manual',body:typeof body==='object'?JSON.stringify(body):body,
   headers:{'X-Forwarded-Proto':'https',...(body!==undefined?{'Content-Type':'application/json'}:{}),...(signedIn?{Cookie:'wimblo_session=x',Origin:origin,'X-CSRF-Token':'c'}:{}),...headers}});
  const text=await response.text();return {status:response.status,headers:response.headers,text,json:(()=>{try{return JSON.parse(text);}catch{return null;}})()};
 };
 const donor={donorName:'Sam Lee',donorEmail:'sam@example.test',amountMinor:2500};
 const give=(over={},slug='appeal',headers={Origin:origin})=>send(`/api/give/${slug}/checkout`,{method:'POST',body:{...donor,...over},headers});
 let sent=0;
 const event=(type,object,over={})=>({id:'evt_'+(++sent),object:'event',type,account:'acct_Charity1',livemode:false,pending_webhooks:1,data:{object},...over});
 const hook=(value,signature)=>{const body=JSON.stringify(value);return send('/api/give/webhook',{method:'POST',body,headers:{'Stripe-Signature':signature??signer.generateTestHeaderString({payload:body,secret:webhookSecret})}});};
 const started=async()=>{assert.equal((await give()).status,200);const row=[...store.donations.values()].at(-1);return {row,charge:'ch_'+row.sessionId,completed:over=>event('checkout.session.completed',{id:row.sessionId,object:'checkout.session',payment_status:'paid'},over)};};
 // A monthly gift as Stripe has it once the supporter has paid the first month. Wimblo has heard nothing yet.
 const monthly=async()=>{
  assert.equal((await give({frequency:'monthly'})).status,200);
  const row=[...store.monthly.values()].at(-1),subscription=[...pay.subscriptions.keys()].at(-1),first=pay.bill(subscription);
  const paid=invoice=>event('invoice.paid',{id:invoice,object:'invoice'});
  const changed=(status,type='customer.subscription.updated')=>{if(status)pay.subscriptions.get(subscription).status=status;return event(type,{...pay.subscriptions.get(subscription)});};
  const checkout=over=>event('checkout.session.completed',{id:'cs_test_'+subscription.slice(4),object:'checkout.session',mode:'subscription',payment_status:'paid',subscription,invoice:first.invoice,metadata:{wimblo_monthly:row.monthlyId},...over});
  return {row,subscription,first,paid,changed,checkout,charges:()=>[...store.donations.values()].filter(d=>d.monthlyId===row.monthlyId)};
 };
 return {store,pay,gifts,log,gates,session,send,give,event,hook,started,monthly};
}
const onboard='/api/giving/account/onboarding';
const settings={title:'Winter appeal',designationId:null,minimumMinor:500,maximumMinor:100000,dailyLimit:20,status:'open'};

test('without test keys there is no giving route at all',async t=>{
 const {send}=await setup(t,{on:false});
 for(const [path,options] of [['/give/appeal',{}],['/api/give/appeal/checkout',{method:'POST',body:{},headers:{Origin:origin}}],['/api/give/webhook',{method:'POST',body:{}}],[onboard,{method:'POST',body:{},signedIn:true}],['/give/assets/give.js',{}]]){
  const response=await send(path,options);assert.equal(response.status,404,path);assert.equal(response.json.code,'NOT_FOUND');
 }
});

test('setup needs a recently signed-in owner or administrator, CSRF and the module',async t=>{
 const f=await setup(t),calls=[[onboard,'POST',{}],['/api/giving/pages','POST',{slug:'spring',...settings}],[`/api/giving/pages/${randomUUID()}`,'PUT',{expectedVersion:1,...settings}]];
 for(const [path,method,body] of calls){
  assert.equal((await f.send(path,{method,body,headers:{Origin:origin}})).status,401,path);
  for(const gate of ['csrf','recent','module']){f.gates[gate]=false;assert.equal((await f.send(path,{method,body,signedIn:true})).status,403,path+gate);f.gates[gate]=true;}
  for(const role of ['staff','viewer','helper']){f.session.membership.role=role;assert.equal((await f.send(path,{method,body,signedIn:true})).status,403,path+role);}
  f.session.membership.role='admin';
  assert.equal(f.store.calls.length+f.pay.calls.length,0,'nothing ran before every check passed');
  assert.equal((await f.send(path,{method,body,signedIn:true})).status,200,path);
  f.store.calls.length=f.pay.calls.length=0;
 }
});

test('one Stripe account however often it is clicked, and a fresh link after an abandoned onboarding',async t=>{
 const f=await setup(t),click=()=>f.send(onboard,{method:'POST',body:{},signedIn:true});
 assert.equal((await f.send(onboard,{method:'POST',body:{account:'acct_Someone'},signedIn:true})).status,400,'the browser never names an account');
 assert.equal(f.pay.calls.length,0);
 // Stripe made the account but the save failed: the next click is given the same account by its idempotency key.
 f.store.state.down='connectAccount';assert.equal((await click()).status,503);assert.equal(f.store.state.account,null);
 f.store.state.down=null;
 const first=await click();
 assert.equal(first.status,200);assert.deepEqual(Object.keys(first.json),['url']);assert.match(first.json.url,/^https:\/\/connect\.stripe\.com\//);
 assert.equal(f.store.state.account,'acct_New1');
 const made=f.pay.calls.filter(([name])=>name==='account');
 assert.equal(made.length,2);assert.deepEqual(made[0],made[1]);assert.deepEqual(made[0][1],{type:'standard'});assert.match(made[0][2].idempotencyKey,new RegExp(tenantId));
 const again=await click();
 assert.equal(again.status,200);assert.notEqual(again.json.url,first.json.url);
 assert.equal(f.pay.calls.filter(([name])=>name==='account').length,2,'a stored account is never created again');
 const link=f.pay.calls.at(-1)[1];
 assert.equal(link.account,'acct_New1');assert.equal(link.type,'account_onboarding');for(const url of [link.return_url,link.refresh_url])assert.ok(url.startsWith(origin+'/'));
});

test('two clicks at once end on the stored account',async t=>{
 const f=await setup(t),replies=await Promise.all([1,2].map(()=>f.send(onboard,{method:'POST',body:{},signedIn:true})));
 assert.deepEqual(replies.map(row=>row.status),[200,200]);assert.equal(f.pay.accounts.size,1);
 assert.ok(f.pay.calls.filter(([name])=>name==='link').every(([,params])=>params.account===f.store.state.account));
});

test('a page change keeps exact whole amounts',async t=>{
 const f=await setup(t),body=JSON.stringify({slug:'spring',...settings}).replace('500','500.00000000000000001');
 assert.equal((await f.send('/api/giving/pages',{method:'POST',body,signedIn:true})).status,400);
 assert.equal((await f.send('/api/giving/pages?x=1',{method:'POST',body:{slug:'spring',...settings},signedIn:true})).status,400);
 assert.equal(f.store.calls.length,0);
});

test('the public page is plain, escaped and same-origin only',async t=>{
 const f=await setup(t),page=await f.send('/give/appeal');
 assert.equal(page.status,200);assert.match(page.headers.get('content-type'),/^text\/html/);assert.match(page.text,/<html lang="en">/);
 assert.match(page.text,/Winter &lt;b&gt;appeal/);assert.doesNotMatch(page.text,/<b>/);
 assert.ok(!page.text.includes(tenantId)&&!page.text.includes('acct_'));
 for(const id of ['donorName','donorEmail','amount'])assert.match(page.text,new RegExp(`<label for="${id}">[^]*<input id="${id}"`));
 assert.match(page.text,/role="alert"/);
 // The content security policy allows neither inline code or styles nor another host.
 assert.doesNotMatch(page.text,/<style|\sstyle=|\son\w+=|https?:/);assert.doesNotMatch(page.text,/<script(?![^>]*src="\/give\/assets\/give\.js")/);
 assert.match(page.headers.get('content-security-policy'),/script-src 'self';/);assert.doesNotMatch(page.headers.get('content-security-policy'),/stripe/);
 for(const [file,type] of [['give.js',/javascript/],['give.css',/css/]]){const asset=await f.send('/give/assets/'+file);assert.equal(asset.status,200);assert.match(asset.headers.get('content-type'),type);}
 for(const path of ['/give/assets/../givingService.js','/give/assets/%2e%2e%2fgivingService.js'])assert.equal((await f.send(path)).status,404);
});

test('an unknown and a closed page answer the same everywhere',async t=>{
 const f=await setup(t);f.store.pages.set('closed',null);
 const seen=response=>[response.status,response.headers.get('content-type'),response.text];
 const [closed,unknown,odd]=[await f.send('/give/closed'),await f.send('/give/unknown'),await f.send('/give/NO..such')];
 assert.equal(closed.status,404);assert.deepEqual(seen(closed),seen(unknown));assert.deepEqual(seen(closed),seen(odd));
 // Also for a supporter who comes back from paying after the page was closed.
 const back=await f.send('/give/closed?done=1');assert.equal(back.status,200);assert.match(back.text,/Thank you/);
 for(const slug of ['appeal','unknown'])assert.deepEqual(seen(await f.send(`/give/${slug}?done=1`)),seen(back));
 const [a,b]=[await f.give({},'closed'),await f.give({},'unknown')];
 assert.equal(a.status,404);assert.deepEqual(seen(a),seen(b));assert.equal(f.pay.calls.length,0);
});

test('a page that closes, or a module that goes off, during the request still answers as not found',async t=>{
 for(const code of [C.NOT_FOUND,C.ISOLATION]){
  const f=await setup(t);f.store.repository.reserve=async()=>persistenceFail(code,'secret detail');
  const service=await f.give();assert.equal(service.status,404);assert.deepEqual(service.json,(await f.give({},'unknown')).json);
 }
});

test('checkout stores the session before it hands out the address, and sends only that address',async t=>{
 const f=await setup(t),response=await f.give();
 assert.equal(response.status,200);assert.deepEqual(response.json,{url:'https://checkout.stripe.com/c/pay/cs_test_1'});
 assert.equal([...f.store.donations.values()][0].sessionId,'cs_test_1');
 const [,params,options]=f.pay.calls[0];
 assert.equal(options.stripeAccount,'acct_Charity1');assert.equal(params.success_url,origin+'/give/appeal?done=1');assert.equal(params.cancel_url,origin+'/give/appeal');
 f.store.state.down='recordSession';
 const lost=await f.give();assert.equal(lost.status,503);assert.doesNotMatch(lost.text,/checkout\.stripe|secret|cs_test/);
});

test('checkout refuses another or no origin, a bad body and a large one, and hides why Stripe failed',async t=>{
 const f=await setup(t);
 for(const headers of [{},{Origin:'https://evil.example'},{Origin:'null'}]){const r=await f.give({},'appeal',headers);assert.equal(r.status,403);assert.equal(r.json.code,'ORIGIN_REFUSED');}
 assert.equal(f.store.calls.length,0);
 for(const over of [{amountMinor:25.5},{extra:1}])assert.equal((await f.give(over)).status,400);
 assert.equal((await f.give({donorName:'x'.repeat(5000)})).status,413);
 f.pay.fail.add('checkout');
 const down=await f.give();assert.ok(down.status>=500);assert.doesNotMatch(down.text+JSON.stringify(f.log),/private|acct_|card_declined|sam@/);
});

test('one address may start only a few checkouts',async t=>{
 const f=await setup(t),statuses=[];
 for(let i=0;i<12;i++)statuses.push((await f.give()).status);
 assert.deepEqual(statuses,[...Array(10).fill(200),429,429]);assert.equal(f.store.donations.size,10);
});

test('a signed payment event is checked with Stripe and recorded once',async t=>{
 const f=await setup(t),{row,completed,charge}=await f.started(),event=completed();
 assert.equal((await f.hook(event)).status,200);assert.deepEqual([row.status,row.reference],['paid',charge]);
 assert.deepEqual(f.pay.calls.at(-1),['session',row.sessionId]);
 // Stripe counts down pending_webhooks between deliveries of one event.
 assert.equal((await f.hook({...event,pending_webhooks:0})).status,200);
 assert.equal((await f.hook(completed())).status,200);assert.equal(f.store.events.size,1);
});

test('an unsigned, altered, live or oversized event touches nothing',async t=>{
 const f=await setup(t),{completed}=await f.started(),event=completed(),before=f.store.calls.length;
 for(const [value,signature] of [[event,''],[event,'t=1,v1=00'],[{...event,livemode:true},undefined]])assert.equal((await f.hook(value,signature)).status,400);
 assert.equal((await f.send('/api/give/webhook',{method:'POST',body:JSON.stringify(event)})).status,400);
 assert.equal((await f.hook({...event,pad:'x'.repeat(300_000)})).status,413);
 assert.equal(f.store.calls.length,before);
});

test('a payment Stripe does not confirm is not recorded and is sent again',async t=>{
 const f=await setup(t),{row,completed}=await f.started();
 f.pay.sessions.get(row.sessionId).amount_total=1;
 assert.equal((await f.hook(completed())).status,503);assert.equal(row.status,'reserved');
 // A bank payment still on its way is not a failure; Stripe sends another event when it arrives.
 const reads=f.pay.calls.length;
 assert.equal((await f.hook(f.event('checkout.session.completed',{id:row.sessionId,object:'checkout.session',payment_status:'unpaid'}))).status,200);
 assert.equal(f.pay.calls.length,reads);assert.equal(row.status,'reserved');
 f.pay.sessions.get(row.sessionId).amount_total=2500;
 assert.equal((await f.hook(f.event('checkout.session.async_payment_succeeded',{id:row.sessionId,object:'checkout.session',payment_status:'paid'}))).status,200);
 assert.equal(row.status,'paid');
});

test('an event that arrives before its session is stored is sent again; one that is not ours is accepted and dropped',async t=>{
 const f=await setup(t),{row,completed,charge}=await f.started(),session=row.sessionId;
 row.sessionId=null;
 assert.equal((await f.hook(completed({data:{object:{id:session,object:'checkout.session',payment_status:'paid'}}}))).status,503);
 assert.equal((await f.hook(f.event('charge.refunded',{id:charge,object:'charge'}))).status,503);
 assert.equal(row.status,'reserved');row.sessionId=session;
 // The charity's own other sales, on the same Stripe account.
 for(const reference of [null,'order-17',randomUUID()]){
  f.pay.sessions.set('cs_test_shop',{id:'cs_test_shop',client_reference_id:reference});
  assert.equal((await f.hook(f.event('checkout.session.completed',{id:'cs_test_shop',object:'checkout.session',payment_status:'paid'}))).status,200);
 }
 assert.equal((await f.hook(f.event('charge.refunded',{id:'ch_shop',object:'charge'}))).status,200);
 assert.equal((await f.hook(completed({account:'acct_Unknown'}))).status,200);
 assert.equal((await f.hook(completed({account:undefined}))).status,200);
 assert.equal((await f.hook(f.event('customer.created',{id:'cus_1',object:'customer'}))).status,200);
 assert.equal(f.store.events.size,0);assert.equal(row.status,'reserved');
});

test('a refund or dispute flags the donation, also when it overtakes the payment event',async t=>{
 for(const [type,object] of [['charge.refunded',charge=>({id:charge,object:'charge'})],['charge.dispute.created',charge=>({id:'dp_1',object:'dispute',charge})]]){
  const f=await setup(t),{row,completed,charge}=await f.started();
  assert.equal((await f.hook(completed())).status,200);
  assert.equal((await f.hook(f.event(type,object(charge)))).status,200,type);assert.equal(row.status,'review');
  const second=await f.started();
  Object.assign(f.pay.sessions.get(second.row.sessionId).payment_intent.latest_charge,{amount_refunded:2500,disputed:true});
  assert.equal((await f.hook(second.completed())).status,503,'no longer simply paid');
  assert.equal((await f.hook(f.event(type,object(second.charge)))).status,200);assert.equal(second.row.status,'review');
  assert.equal((await f.hook(second.completed())).status,200,'the retry stops once staff have it');assert.equal(second.row.reference,null);
 }
});

const readRoutes=['/api/giving/account','/api/giving/pages','/api/giving/donations'];
test('the setup routes are absent without keys, the queue is not, and all need a recently signed-in owner or administrator',async t=>{
 const off=await setup(t,{on:false});
 for(const path of readRoutes.slice(0,2))assert.equal((await off.send(path,{signedIn:true})).status,404,path);
 // Another system can report donations to a workspace without a payment provider.
 assert.equal((await off.send('/api/giving/donations',{signedIn:true})).status,200);
 const f=await setup(t),body={partyId:randomUUID(),designationId:randomUUID()};
 for(const [path,method] of [...readRoutes.map(path=>[path,'GET']),[`/api/giving/donations/${randomUUID()}/record`,'POST'],[`/api/giving/donations/${randomUUID()}/dismiss`,'POST']]){
  const send=()=>f.send(path,{method,body:method==='POST'?body:undefined,signedIn:true});
  assert.equal((await f.send(path,{method,body:method==='POST'?body:undefined,headers:{Origin:origin}})).status,401,path);
  for(const gate of ['recent','module',...(method==='POST'?['csrf']:[])]){f.gates[gate]=false;assert.equal((await send()).status,403,path+gate);f.gates[gate]=true;}
  for(const role of ['staff','viewer','helper']){f.session.membership.role=role;assert.equal((await send()).status,403,path+role);}
  f.session.membership.role='owner';
 }
 assert.equal(f.store.calls.length+f.pay.calls.length+f.gifts.size,0,'nothing ran before every check passed');
});

test('the account says whether Stripe onboarding is finished, and the pages carry their public link',async t=>{
 const f=await setup(t),read=path=>f.send(path,{signedIn:true});
 assert.deepEqual((await read('/api/giving/account')).json,{connected:false,onboarding:null});
 assert.equal(f.pay.calls.length,0);
 f.store.state.account='acct_Charity1';
 for(const [answer,onboarding] of [[{},'unfinished'],[{details_submitted:true},'pending'],[{details_submitted:true,charges_enabled:true},'finished']]){
  f.pay.onboarded.set('acct_Charity1',answer);
  assert.deepEqual((await read('/api/giving/account')).json,{connected:true,onboarding});
 }
 f.pay.fail.add('retrieve');
 const down=await read('/api/giving/account');
 assert.deepEqual(down.json,{connected:true,onboarding:'unknown'});
 assert.ok(!down.text.includes('private'));
 assert.equal((await read('/api/giving/pages')).json.pages[0].url,origin+'/give/appeal');
 assert.deepEqual((await read('/api/giving/donations')).json,{waiting:[],review:[],recorded:[]});
});

test('a paid donation becomes one gift, keyed by its checkout session, with the money taken from the record',async t=>{
 const f=await setup(t),{row,completed}=await f.started(),partyId=randomUUID(),designationId=randomUUID();
 const record=(body={partyId,designationId},id=row.donationId)=>f.send(`/api/giving/donations/${id}/record`,{method:'POST',body,signedIn:true});
 assert.equal((await record()).status,409,'not paid yet');assert.equal(f.gifts.size,0);
 assert.equal((await f.hook(completed())).status,200);
 for(const bad of [{partyId},{designationId},{partyId,designationId,amountCents:1},{partyId:'x',designationId}])assert.equal((await record(bad)).status,400,JSON.stringify(bad));
 const first=await record();
 assert.equal(first.status,201);
 const [[key,{input}]]=[...f.gifts];
 assert.equal(key,'online:'+row.sessionId);
 assert.deepEqual([input.tenantId,input.actorIdentityId,input.actorRole,input.partyId],[tenantId,identityId,'owner',partyId]);
 assert.deepEqual([input.amountCents,input.currency,input.giftDate,input.giftType,input.paymentMethod,input.externalRef],[2500,'USD','2026-12-26','cash','credit_card','ch_'+row.sessionId]);
 assert.deepEqual(input.allocations,[{designationId,amountCents:2500}]);
 const again=await record();
 assert.equal(again.status,200);assert.equal(again.json.giftId,first.json.giftId);
 assert.equal((await record({partyId:randomUUID(),designationId})).status,409,'another donor cannot record it again');
 assert.equal(f.gifts.size,1);
 assert.equal((await record(undefined,randomUUID())).status,404);
});

test('a refunded or disputed donation cannot be recorded from the queue',async t=>{
 const f=await setup(t),{row,completed,charge}=await f.started();
 assert.equal((await f.hook(completed())).status,200);
 assert.equal((await f.hook(f.event('charge.refunded',{id:charge,object:'charge'}))).status,200);
 const response=await f.send(`/api/giving/donations/${row.donationId}/record`,{method:'POST',body:{partyId:randomUUID(),designationId:randomUUID()},signedIn:true});
 assert.equal(response.status,409);assert.equal(f.gifts.size,0);
});

test('staff dismiss a reported donation with an empty request, and it can no longer be recorded',async t=>{
 const f=await setup(t),donationId=randomUUID();
 f.store.donations.set(donationId,{donationId,sessionId:'custom_1',status:'reported',amountMinor:2500,currency:'USD',reference:null});
 const dismiss=(body={},id=donationId)=>f.send(`/api/giving/donations/${id}/dismiss`,{method:'POST',body,signedIn:true});
 assert.equal((await dismiss({reason:'x'})).status,400);
 const done=await dismiss();assert.deepEqual([done.status,done.json],[200,{donationId,status:'dismissed'}]);
 assert.equal((await f.send(`/api/giving/donations/${donationId}/record`,{method:'POST',body:{partyId:randomUUID(),designationId:randomUUID()},signedIn:true})).status,409);
 assert.equal(f.gifts.size,0);assert.equal((await dismiss({},randomUUID())).status,404);
});

test('a supporter chooses once or monthly, and a monthly gift cannot start without a way to stop it',async t=>{
 const f=await setup(t),page=await f.send('/give/appeal');
 assert.match(page.text,/<fieldset[^]*<legend>[^]*type="radio" name="frequency" value="once" checked[^]*type="radio" name="frequency" value="monthly"[^]*<\/fieldset>/);
 assert.match(page.text,/every month/);assert.match(page.text,/href="\/give\/appeal\/manage"/);
 const reply=await f.give({frequency:'monthly'});
 assert.deepEqual(reply.json,{url:'https://checkout.stripe.com/c/pay/cs_test_1'});
 assert.deepEqual(f.pay.calls.map(([name])=>name),['portals','portal','checkout'],'the way out exists before the way in');
 const [,params,options]=f.pay.calls.at(-1),[row]=f.store.monthly.values();
 assert.equal(params.mode,'subscription');assert.equal(params.subscription_data.metadata.wimblo_monthly,row.monthlyId);assert.equal(params.customer_email,'sam@example.test');
 assert.equal(options.stripeAccount,'acct_Charity1');assert.equal(params.success_url,origin+'/give/appeal?done=monthly');
 assert.equal(f.store.donations.size,0,'nothing is given until Stripe says so');
 assert.equal((await f.give({frequency:'monthly'})).status,200);assert.equal(f.pay.calls.filter(([name])=>name==='portal').length,1);
 for(const frequency of ['weekly','',null,1])assert.equal((await f.give({frequency})).status,400,String(frequency));
 assert.equal((await f.give({frequency:'once'})).status,200);assert.equal(f.pay.calls.at(-1)[1].mode,'payment');
 const broken=await setup(t);broken.pay.fail.add('portals');
 const down=await broken.give({frequency:'monthly'});
 assert.ok(down.status>=500);assert.doesNotMatch(down.text,/private/);assert.ok(!broken.pay.calls.some(([name])=>name==='checkout'));
});

test('every month is one donation, and the first is not counted twice',async t=>{
 const f=await setup(t),m=await f.monthly();
 // Checkout reports the first payment as well, and both name the same invoice.
 assert.equal((await f.hook(m.checkout())).status,200);
 assert.deepEqual(m.charges().map(row=>[row.status,row.sessionId]),[['paid',m.first.invoice]]);assert.equal(m.row.state,'active');
 const first=m.paid(m.first.invoice);
 for(const copy of [first,{...first,pending_webhooks:0},m.paid(m.first.invoice)])assert.equal((await f.hook(copy)).status,200);
 assert.deepEqual(m.charges().map(row=>[row.status,row.sessionId,row.reference,row.amountMinor]),[['paid',m.first.invoice,m.first.charge,2500]]);
 assert.deepEqual([m.row.state,m.row.subscriptionId],['active',m.subscription]);
 const second=f.pay.bill(m.subscription);
 const replies=await Promise.all([1,2].map(()=>f.hook(m.paid(second.invoice))));
 assert.ok(replies.every(row=>row.status===200));assert.equal(m.charges().length,2);
 // The charity's own subscriptions on the same account.
 f.pay.subscriptions.set('sub_shop',{id:'sub_shop',object:'subscription',livemode:false,status:'active',metadata:{},amount:900});
 assert.equal((await f.hook(m.paid(f.pay.bill('sub_shop').invoice))).status,200);
 assert.equal((await f.hook(f.event('customer.subscription.updated',f.pay.subscriptions.get('sub_shop')))).status,200);
 f.pay.subscriptions.set('sub_copy',{...f.pay.subscriptions.get(m.subscription),id:'sub_copy'});
 assert.equal((await f.hook(m.paid(f.pay.bill('sub_copy').invoice))).status,200,'a second subscription with a copied label');
 f.pay.sessions.set('cs_test_shop',{id:'cs_test_shop',client_reference_id:null});
 assert.equal((await f.hook(f.event('checkout.session.completed',{id:'cs_test_shop',object:'checkout.session',mode:'subscription',payment_status:'paid',invoice:f.pay.bill('sub_shop').invoice,metadata:{}}))).status,200);
 assert.equal(f.store.donations.size,2);
});

test('a monthly charge Stripe does not confirm is sent again, and one that arrives late is still recorded',async t=>{
 const f=await setup(t),m=await f.monthly(),charge=f.pay.charges.get(m.first.charge);
 charge.paid=false;
 assert.equal((await f.hook(m.paid(m.first.invoice))).status,503);assert.equal(m.charges().length,0);
 charge.paid=true;
 // The gift was stopped before the news of its last charge came.
 assert.equal((await f.hook(m.changed('canceled','customer.subscription.deleted'))).status,200);assert.equal(m.row.state,'stopped');
 assert.equal((await f.hook(m.paid(m.first.invoice))).status,200);assert.equal(m.charges()[0].status,'paid');assert.equal(m.row.state,'stopped');
 // The donation is saved and the state is not: the next delivery finishes the work without a second donation.
 const other=await f.monthly();f.store.state.down='saveMonthlyState';
 assert.equal((await f.hook(other.paid(other.first.invoice))).status,503);assert.equal(other.charges()[0].status,'paid');
 f.store.state.down=null;
 assert.equal((await f.hook(other.paid(other.first.invoice))).status,200);assert.equal(other.charges().length,1);assert.equal(other.row.state,'active');
});

test('the state follows Stripe and not the order of its events',async t=>{
 const f=await setup(t),m=await f.monthly(),old=m.changed('active');
 assert.equal((await f.hook(m.changed('incomplete'))).status,200);assert.equal(m.row.state,'started','a first payment that never went through is no monthly gift');
 m.changed('active');assert.equal((await f.hook(m.paid(m.first.invoice))).status,200);
 assert.equal((await f.hook(m.changed('past_due'))).status,200);assert.equal(m.row.state,'failing');
 assert.equal((await f.hook(old)).status,200);assert.equal(m.row.state,'failing','an old event does not hide the failure');
 assert.equal((await f.hook(m.changed('active'))).status,200);assert.equal(m.row.state,'active');
 // Another event saved first: this one reads again.
 const save=f.store.repository.saveMonthlyState;let lost=1;
 f.store.repository.saveMonthlyState=async input=>lost-->0?false:save(input);
 assert.equal((await f.hook(m.changed('unpaid'))).status,200);assert.equal(m.row.state,'failing');
 lost=9;assert.equal((await f.hook(m.changed('active'))).status,503);assert.equal(m.row.state,'failing');
});

test('a refund or dispute of a monthly charge flags that month only, also when it overtakes the payment event',async t=>{
 for(const [type,object] of [['charge.refunded',charge=>({id:charge,object:'charge'})],['charge.dispute.created',charge=>({id:'dp_1',object:'dispute',charge})]]){
  const f=await setup(t),m=await f.monthly();
  assert.equal((await f.hook(m.paid(m.first.invoice))).status,200);
  const second=f.pay.bill(m.subscription,{amount_refunded:2500,disputed:true});
  assert.equal((await f.hook(m.paid(second.invoice))).status,503,'no longer simply paid');
  assert.equal((await f.hook(f.event(type,object(second.charge)))).status,200,type);
  assert.deepEqual(m.charges().map(row=>row.status),['paid','review']);
  assert.equal((await f.hook(m.paid(second.invoice))).status,200,'the retry stops once staff have it');
  assert.equal((await f.hook(f.event(type,object(m.first.charge)))).status,200);
  assert.deepEqual(m.charges().map(row=>row.status),['review','review']);assert.equal(m.row.state,'active');
 }
});

test('a recorded month is a recurring gift, and a one-time gift is as before',async t=>{
 const f=await setup(t),m=await f.monthly(),once=await f.started();
 assert.equal((await f.hook(m.paid(m.first.invoice))).status,200);assert.equal((await f.hook(once.completed())).status,200);
 const record=id=>f.send(`/api/giving/donations/${id}/record`,{method:'POST',body:{partyId:randomUUID(),designationId:randomUUID()},signedIn:true});
 assert.equal((await record(m.charges()[0].donationId)).status,201);assert.equal((await record(once.row.donationId)).status,201);
 assert.equal(f.gifts.get('online:'+m.first.invoice).input.giftKind,'recurring');
 assert.equal(f.gifts.get('online:'+once.row.sessionId).input.giftKind,undefined);
});

const stop=id=>`/api/giving/monthly/${id}/stop`;
test('monthly gifts are read and stopped only by a recently signed-in owner or administrator',async t=>{
 const off=await setup(t,{on:false});
 assert.equal((await off.send('/api/giving/monthly',{signedIn:true})).status,404);
 const f=await setup(t);
 for(const [path,method] of [['/api/giving/monthly','GET'],[stop(randomUUID()),'POST']]){
  const send=()=>f.send(path,{method,body:method==='POST'?{}:undefined,signedIn:true});
  assert.equal((await f.send(path,{method,body:method==='POST'?{}:undefined,headers:{Origin:origin}})).status,401,path);
  for(const gate of ['recent','module',...(method==='POST'?['csrf']:[])]){f.gates[gate]=false;assert.equal((await send()).status,403,path+gate);f.gates[gate]=true;}
  for(const role of ['staff','viewer','helper']){f.session.membership.role=role;assert.equal((await send()).status,403,path+role);}
  f.session.membership.role='owner';
 }
 assert.equal((await f.send(stop(randomUUID()),{method:'POST',body:{subscriptionId:'sub_1'},signedIn:true})).status,400,'the browser never names a subscription');
 assert.equal(f.store.calls.length+f.pay.calls.length,0);
 assert.equal((await f.send(stop(randomUUID()),{method:'POST',body:{},signedIn:true})).status,404);
 assert.equal(f.pay.calls.length,0);
});

test('staff stop a monthly gift once Stripe confirms it, however its answer gets lost',async t=>{
 const f=await setup(t),m=await f.monthly(),send=()=>f.send(stop(m.row.monthlyId),{method:'POST',body:{},signedIn:true});
 assert.equal((await send()).status,404,'never paid, so there is nothing to stop');
 assert.equal((await f.hook(m.paid(m.first.invoice))).status,200);
 f.pay.fail.add('cancel');
 const refused=await send();
 assert.equal(refused.status,503);assert.doesNotMatch(refused.text,/private/);assert.equal(m.row.state,'active');
 f.pay.fail.delete('cancel');f.pay.fail.add('cancel-lost');
 assert.deepEqual((await send()).json,{state:'stopped'});assert.equal(m.row.state,'stopped');
 const calls=f.pay.calls.length;
 assert.deepEqual((await send()).json,{state:'stopped'});assert.equal(f.pay.calls.length,calls,'a stopped gift is not stopped again');
 assert.equal((await f.hook(m.changed(null,'customer.subscription.deleted'))).status,200);
 assert.equal(m.charges()[0].status,'paid','stopping refunds nothing');
});

test('a supporter reaches Stripe to stop a gift, also when the page is closed, and learns nothing else',async t=>{
 const f=await setup(t);f.store.pages.set('closed',null);
 for(const slug of ['appeal','closed']){
  const reply=await f.send(`/give/${slug}/manage`);
  assert.equal(reply.status,303);assert.equal(reply.headers.get('location'),'https://billing.stripe.com/p/login/test_1');
 }
 const unknown=await f.send('/give/unknown/manage');
 assert.equal(unknown.status,404);assert.equal(unknown.text,(await f.send('/give/unknown')).text);
 const thanks=await f.send('/give/appeal?done=monthly');
 assert.equal(thanks.status,200);assert.match(thanks.text,/href="\/give\/appeal\/manage"/);assert.match(thanks.text,/every month/);
 assert.doesNotMatch((await f.send('/give/%22%3E%3Cb%3E?done=monthly')).text,/"><b>/);
 f.pay.fail.add('portals');
 const down=await f.send('/give/appeal/manage');
 assert.equal(down.status,503);assert.match(down.headers.get('content-type'),/^text\/html/);assert.doesNotMatch(down.text,/private|acct_/);
 const statuses=[];for(let i=0;i<8;i++)statuses.push((await f.send('/give/appeal/manage')).status);
 assert.equal(statuses.at(-1),429,'each visit asks Stripe, so one address gets a few');
});

test('monthly gifts are not offered until the operator turns them on, and those that run stay in hand',async t=>{
 const f=await setup(t,{offerMonthly:false}),page=await f.send('/give/appeal');
 assert.equal(page.status,200);assert.doesNotMatch(page.text,/name="frequency"|every month/i);
 const refused=await f.give({frequency:'monthly'});
 assert.equal(refused.status,400);assert.equal(refused.json.field,'frequency');
 assert.equal(f.store.monthly.size+f.pay.calls.length,0,'refused before anything is stored or asked');
 for(const over of [{},{frequency:'once'}])assert.equal((await f.give(over)).status,200);
 const row={monthlyId:randomUUID(),account:'acct_Charity1',state:'active',subscriptionId:'sub_old',version:2,currency:'USD',amountMinor:2500};
 f.store.monthly.set(row.monthlyId,row);f.pay.subscriptions.set('sub_old',{id:'sub_old',object:'subscription',livemode:false,status:'active',metadata:{wimblo_monthly:row.monthlyId},amount:2500});
 assert.equal((await f.hook(f.event('invoice.paid',{id:f.pay.bill('sub_old').invoice,object:'invoice'}))).status,200);
 assert.equal([...f.store.donations.values()].filter(d=>d.monthlyId===row.monthlyId).length,1);
 assert.equal((await f.send('/give/appeal/manage')).status,303);
 assert.equal((await f.send(stop(row.monthlyId),{method:'POST',body:{},signedIn:true})).status,200);assert.equal(row.state,'stopped');
});

test('the first month is recorded from the checkout when the endpoint never sends invoice.paid',async t=>{
 const f=await setup(t),m=await f.monthly();
 assert.equal((await f.hook(m.checkout({payment_status:'unpaid'}))).status,200);assert.equal(m.charges().length,0,'a bank payment still on its way');
 assert.equal((await f.hook(m.checkout({invoice:null}))).status,503,'ours, and Stripe names no invoice yet');
 const both=[m.checkout(),m.paid(m.first.invoice)];
 assert.deepEqual((await Promise.all(both.map(event=>f.hook(event)))).map(row=>row.status),[200,200]);
 assert.deepEqual(m.charges().map(row=>[row.status,row.reference,row.amountMinor]),[['paid',m.first.charge,2500]]);
 assert.deepEqual([m.row.state,m.row.subscriptionId],['active',m.subscription]);
 for(const event of both)assert.equal((await f.hook(event)).status,200);
 assert.equal(m.charges().length,1);
});

test('a known subscription is followed without its label, and an invoice of it that is refused is logged',async t=>{
 const f=await setup(t),m=await f.monthly();
 assert.equal((await f.hook(m.paid(m.first.invoice))).status,200);
 f.pay.subscriptions.get(m.subscription).metadata={};
 assert.equal((await f.hook(m.paid(f.pay.bill(m.subscription).invoice))).status,200);assert.deepEqual(m.charges().map(row=>row.status),['paid','paid']);
 assert.equal((await f.hook(m.changed('past_due'))).status,200);assert.equal(m.row.state,'failing');
 assert.equal(f.log.length,0);
 const copy='sub_copy';f.pay.subscriptions.set(copy,{...f.pay.subscriptions.get(m.subscription),id:copy,metadata:{wimblo_monthly:m.row.monthlyId}});
 const euro=f.pay.bill(m.subscription).invoice,free=f.pay.bill(m.subscription).invoice;
 f.pay.invoices.get(euro).currency='eur';f.pay.invoices.get(free).amount_paid=0;
 for(const [invoice,reason] of [[euro,'currency'],[free,'nothing_taken'],[f.pay.bill(copy).invoice,'subscription']]){
  f.log.length=0;assert.equal((await f.hook(m.paid(invoice))).status,200);
  assert.deepEqual(f.log.map(({level,event,tenantId:tenant,invoiceId,reason})=>[level,event,tenant,invoiceId,reason]),[['warn','giving_invoice_rejected',tenantId,invoice,reason]]);
  assert.doesNotMatch(JSON.stringify(f.log),/sam@|Sam Lee/);
 }
 assert.equal(m.charges().length,2);
 // The charity's own subscriptions are nobody's business here.
 f.log.length=0;f.pay.subscriptions.set('sub_shop',{id:'sub_shop',object:'subscription',livemode:false,status:'active',metadata:{},amount:900});
 assert.equal((await f.hook(m.paid(f.pay.bill('sub_shop').invoice))).status,200);assert.equal(f.log.length,0);
});

test('a state that Stripe changes while the last one is being saved is read again',async t=>{
 const f=await setup(t),m=await f.monthly();
 assert.equal((await f.hook(m.paid(m.first.invoice))).status,200);assert.equal((await f.hook(m.changed('past_due'))).status,200);
 // Stripe says active; before that is saved the payment fails again, and the event of that failure finds 'failing' stored and has nothing to do.
 const save=f.store.repository.saveMonthlyState,failed=[];
 f.store.repository.saveMonthlyState=async input=>{if(!failed.length){failed.push(await f.hook(m.changed('past_due')));}return save(input);};
 assert.equal((await f.hook(m.changed('active'))).status,200);
 assert.equal(failed[0].status,200);assert.equal(m.row.state,'failing');
});

test('an email address that Stripe refuses is named to the supporter',async t=>{
 const f=await setup(t),create=f.pay.client.checkout.sessions.create;
 f.pay.client.checkout.sessions.create=async()=>{throw Object.assign(new Error('Invalid email address: a@b'),{type:'StripeInvalidRequestError',statusCode:400,code:'email_invalid',param:'customer_email'});};
 const reply=await f.give({frequency:'monthly',donorEmail:'a@b'});
 assert.equal(reply.status,400);assert.equal(reply.json.field,'donorEmail');assert.match(reply.json.error,/email address/);assert.doesNotMatch(reply.text+JSON.stringify(f.log),/a@b/);
 f.pay.client.checkout.sessions.create=create;assert.equal((await f.give({frequency:'monthly'})).status,200);
});

test('a monthly gift can be stopped while Payments is suspended, and nothing else can be changed',async t=>{
 const f=await setup(t),m=await f.monthly();
 assert.equal((await f.hook(m.paid(m.first.invoice))).status,200);f.gates.module='suspended';
 const send=(path,body={},method='POST')=>f.send(path,{method,body,signedIn:true}),path=stop(m.row.monthlyId);
 for(const [other,method,body] of [[onboard,'POST',{}],['/api/giving/pages','POST',{slug:'spring',...settings}],[`/api/giving/donations/${randomUUID()}/record`,'POST',{partyId:randomUUID(),designationId:randomUUID()}],[`/api/giving/donations/${randomUUID()}/dismiss`,'POST',{}]])
  assert.equal((await send(other,body,method)).status,403,other);
 for(const gate of ['csrf','recent']){f.gates[gate]=false;assert.equal((await send(path)).status,403,gate);f.gates[gate]=true;}
 f.session.membership.role='staff';assert.equal((await send(path)).status,403);f.session.membership.role='admin';
 assert.equal((await send(path+'?x=1')).status,400);assert.equal(m.row.state,'active');
 assert.equal((await send(path)).status,200);assert.equal(m.row.state,'stopped');
});

test('the rest of a long list is asked for with the cursor the server gave',async t=>{
 const f=await setup(t),read=query=>f.send('/api/giving/monthly'+query,{signedIn:true}),after='active.1798675200000000.'+randomUUID();
 assert.deepEqual((await read('')).json,{items:[],next:null});
 assert.equal((await read('?after='+after)).status,200);assert.deepEqual(f.store.calls.at(-1),['listMonthly',after]);
});
