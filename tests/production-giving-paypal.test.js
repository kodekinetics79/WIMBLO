import test from 'node:test';
import assert from 'node:assert/strict';
import {createPayPalConnector,paypalAccount,sealSecret,openSecret} from '../server/production/giving/paypalConnector.js';
import {createFakePayPal,event,signed} from './fakePayPal.js';
import {once} from 'node:events';
import {createGivingService} from '../server/production/giving/givingService.js';
import {createOnlineGiving} from '../server/production/giving/onlineGiving.js';
import {createProductionApp} from '../server/production/app.js';

const tenantId='11111111-1111-4111-8111-111111111111',account=paypalAccount(tenantId);
const donationId='22222222-2222-4222-8222-222222222222',monthlyId='33333333-3333-4333-8333-333333333333';
const app={clientId:'client-id-of-the-charity-0001',clientSecret:'secret-of-the-charity-0001',webhookId:'HOOK000001'};
function setup(found=app){
 const paypal=createFakePayPal();
 const asked=[];
 const connector=createPayPalConnector({credentials:async id=>{asked.push(id);return id===tenantId?found:null;},fetch:paypal.fetch});
 return {paypal,connector,asked};
}
const order={donationId,account,amountMinor:2550,currency:'USD',title:'Autumn appeal',returnUrl:'https://crm.example.org/give/autumn/paypal/return',cancelUrl:'https://crm.example.org/give/autumn'};

test('the account of a workspace is fixed by the workspace, and a sealed secret opens only for it',()=>{
 assert.equal(account,'pp_11111111111141118111111111111111');
 const key=Buffer.alloc(32,7),sealed=sealSecret(key,tenantId,'the-secret');
 assert.doesNotMatch(sealed,/the-secret/);
 assert.equal(openSecret(key,tenantId,sealed),'the-secret');
 assert.throws(()=>openSecret(key,'44444444-4444-4444-8444-444444444444',sealed));
 assert.throws(()=>openSecret(Buffer.alloc(32,8),tenantId,sealed));
});

test('an order carries the amount and donation the server chose, and only the sandbox approval page is followed',async()=>{
 const {paypal,connector}=setup();
 const {sessionId,url}=await connector.createCheckout(order);
 assert.equal(url,'https://www.sandbox.paypal.com/checkoutnow?token='+sessionId);
 const call=paypal.calls.find(found=>found.path==='/v2/checkout/orders');
 assert.equal(call.requestId,'give:'+donationId);
 assert.deepEqual(call.body.purchase_units,[{custom_id:donationId,description:'Autumn appeal',amount:{currency_code:'USD',value:'25.50'}}]);
 assert.equal(connector.takes('USD'),true);
 assert.equal(connector.takes('HUF'),false);
 assert.equal(connector.takes('PKR'),false);
});

test('an order is captured once, only after approval and only for its own donation',async()=>{
 const {paypal,connector}=setup();
 const {sessionId}=await connector.createCheckout(order);
 const donation={sessionId,donationId,account,amountMinor:2550,currency:'USD'};
 assert.deepEqual(await connector.capture(donation),{taken:false},'not approved yet');
 assert.deepEqual(await connector.readPayment(donation),{paid:false,reference:null,paidAt:null});
 paypal.approve(sessionId);
 assert.deepEqual(await connector.capture({...donation,amountMinor:100}),{taken:false},'another amount is never captured');
 assert.deepEqual(await connector.capture(donation),{taken:true});
 assert.deepEqual(await connector.capture(donation),{taken:true},'a second try finds it done');
 assert.equal(paypal.captures.size,1);
 const [capture]=paypal.captures.keys();
 assert.deepEqual(await connector.readPayment(donation),{paid:true,reference:capture,paidAt:Date.parse('2026-12-30T10:00:00Z')/1000});
 assert.equal((await connector.readPayment({...donation,amountMinor:2551})).paid,false);
 assert.equal((await connector.readPayment({...donation,donationId:monthlyId})).paid,false);
 assert.equal(await connector.donationOf({account,objectId:capture}),donationId);
 assert.equal(await connector.donationOf({account,objectId:sessionId}),donationId);
 assert.equal(await connector.donationOf({account,objectId:'UNKNOWN1'}),null);
});

test('a monthly gift is a plan and a subscription that carry it, and it can be read and stopped',async()=>{
 const {paypal,connector}=setup();
 const {url}=await connector.createMonthlyCheckout({monthlyId,account,amountMinor:1000,currency:'USD',title:'Autumn appeal',donorEmail:'donor@example.org',
  successUrl:'https://crm.example.org/give/autumn?done=monthly',cancelUrl:'https://crm.example.org/give/autumn'});
 assert.match(url,/^https:\/\/www\.sandbox\.paypal\.com\//);
 const [subscriptionId]=paypal.subscriptions.keys();
 assert.equal(paypal.subscriptions.get(subscriptionId).custom_id,monthlyId);
 assert.equal([...paypal.plans.values()][0].billing_cycles[0].pricing_scheme.fixed_price.value,'10.00');
 assert.equal(await connector.monthlyState({account,subscriptionId}),'started');
 const sale=paypal.charge(subscriptionId,{total:'10.00'});
 assert.equal(await connector.monthlyState({account,subscriptionId}),'active');
 assert.deepEqual(await connector.readInvoice({account,invoiceId:sale.id}),{monthlyId,subscriptionId,amountMinor:1000,currency:'USD',taken:true});
 assert.deepEqual(await connector.readCharge({account,invoiceId:sale.id,amountMinor:1000,currency:'USD'}),{paid:true,reference:sale.id,paidAt:Date.parse(sale.create_time)/1000});
 assert.equal((await connector.readCharge({account,invoiceId:sale.id,amountMinor:999,currency:'USD'})).paid,false);
 assert.equal(await connector.invoiceOf({account,chargeId:sale.id}),sale.id);
 assert.equal(await connector.invoiceOf({account,chargeId:'UNKNOWN1'}),null);
 paypal.subscriptions.get(subscriptionId).billing_info.failed_payments_count=1;
 assert.equal(await connector.monthlyState({account,subscriptionId}),'failing');
 await connector.stopMonthly({account,subscriptionId});
 assert.equal(await connector.monthlyState({account,subscriptionId}),'stopped');
 // The product is made once; a second monthly gift uses it.
 await connector.createMonthlyCheckout({monthlyId:donationId,account,amountMinor:500,currency:'USD',title:'Autumn appeal',donorEmail:'donor@example.org',successUrl:'https://crm.example.org/a',cancelUrl:'https://crm.example.org/b'});
 assert.equal(paypal.products.size,1);
});

test('a webhook counts only when PayPal verifies the exact bytes for this workspace',async()=>{
 const {paypal,connector}=setup();
 const body=Buffer.from('{"id":"WH-1","event_type":"BILLING.SUBSCRIPTION.ACTIVATED","resource":{"id":"I-1","custom_id":"'+monthlyId+'","amount":1.50}}');
 const verified=await connector.verifyEvent(body,{account,headers:signed()});
 assert.deepEqual(verified,{eventId:'WH-1',type:'customer.subscription.updated',account,objectId:'I-1',monthlyId});
 const sent=paypal.calls.find(found=>found.path==='/v1/notifications/verify-webhook-signature');
 assert.equal(sent.body.webhook_id,app.webhookId);
 assert.ok(sent.raw.includes(body.toString()),'the bytes are passed on unchanged');
 await assert.rejects(connector.verifyEvent(body,{account,headers:signed({'paypal-transmission-sig':undefined})}));
 await assert.rejects(connector.verifyEvent(body,{account,headers:signed({'paypal-cert-url':'https://paypal.com.attacker.example/cert'})}));
 await assert.rejects(connector.verifyEvent(Buffer.from('{}} ,"webhook_id":"x"'),{account,headers:signed()}));
 await assert.rejects(connector.verifyEvent(body,{account:'pp_'+'4'.repeat(32),headers:signed()}));
 paypal.refuseSignatures();
 await assert.rejects(connector.verifyEvent(body,{account,headers:signed()}));
});

test('PayPal events are read as payments, months, refunds, disputes and changes of a subscription',async()=>{
 const {connector}=setup();
 const read=(type,resource)=>connector.verifyEvent(event('WH-2',type,resource),{account,headers:signed()});
 const is=async(type,resource,expected,objectId)=>{const found=await read(type,resource);assert.deepEqual([found.type,found.objectId],[expected,objectId],type);};
 await is('PAYMENT.CAPTURE.COMPLETED',{id:'CAP1',supplementary_data:{related_ids:{order_id:'ORDER1'}}},'checkout.session.completed','ORDER1');
 await is('CHECKOUT.ORDER.APPROVED',{id:'ORDER1'},'checkout.order.approved','ORDER1');
 await is('PAYMENT.CAPTURE.REFUNDED',{id:'REF1',links:[{rel:'up',href:'https://api.sandbox.paypal.com/v2/payments/captures/CAP1'}]},'charge.refunded','CAP1');
 await is('PAYMENT.CAPTURE.REVERSED',{id:'CAP1'},'charge.refunded','CAP1');
 await is('PAYMENT.SALE.COMPLETED',{id:'SALE1',billing_agreement_id:'I-1'},'invoice.paid','SALE1');
 await is('PAYMENT.SALE.REFUNDED',{id:'REF2',sale_id:'SALE1'},'charge.refunded','SALE1');
 await is('PAYMENT.SALE.REVERSED',{id:'SALE1'},'charge.refunded','SALE1');
 await is('CUSTOMER.DISPUTE.CREATED',{dispute_id:'PP-D-1',disputed_transactions:[{seller_transaction_id:'CAP1'}]},'charge.dispute.created','CAP1');
 for(const type of ['SUSPENDED','CANCELLED','EXPIRED','UPDATED','PAYMENT.FAILED'])await is('BILLING.SUBSCRIPTION.'+type,{id:'I-1'},'customer.subscription.updated','I-1');
 // Anything else, and a sale or capture with nothing to know it by, is left alone.
 for(const [type,resource] of [['PAYMENT.SALE.COMPLETED',{id:'SALE9'}],['PAYMENT.CAPTURE.COMPLETED',{id:'CAP9'}],['CUSTOMER.DISPUTE.CREATED',{}],['VAULT.PAYMENT-TOKEN.CREATED',{id:'X'}]])
  assert.equal((await read(type,resource)).type,'paypal.ignored',type);
});

test('keys are checked with PayPal and the webhook is made once',async()=>{
 const {paypal,connector}=setup();
 const address='https://crm.example.org/api/give/paypal/webhook/'+account;
 const first=await connector.register({clientId:app.clientId,clientSecret:app.clientSecret,url:address});
 assert.equal(first.webhookId,paypal.webhooks[0].id);
 assert.ok(paypal.webhooks[0].event_types.some(type=>type.name==='PAYMENT.CAPTURE.COMPLETED'));
 assert.deepEqual(await connector.register({clientId:app.clientId,clientSecret:app.clientSecret,url:address}),first);
 assert.equal(paypal.webhooks.length,1);
 await assert.rejects(connector.register({clientId:app.clientId,clientSecret:'wrong-secret-wrong-secret',url:address}),error=>error.code==='INVALID_DATA'||/did not accept/.test(error.message));
});

test('a workspace with no usable keys is refused before anything is sent',async()=>{
 const {paypal,connector}=setup(null);
 await assert.rejects(connector.createCheckout(order));
 assert.equal(paypal.calls.length,0);
 assert.equal(await connector.accountStatus({account}),'unknown');
});

test('the public page offers only the ways of paying that the workspace has',async()=>{
 const {givingPage}=await import('../server/production/giving/givingPage.js');
 const page=providers=>givingPage({slug:'appeal',title:'Appeal',currency:'USD',minimumMinor:500,maximumMinor:100000,offerMonthly:true,providers});
 for(const only of [['stripe'],['paypal']])assert.doesNotMatch(page(only),/name="payWith"/);
 assert.match(page(['paypal']),/PayPal/);
 assert.equal(page(['stripe','paypal']).match(/name="payWith"/g).length,2);
});

test('a declined payment sends the supporter back to PayPal, and the next approval is a new attempt',async()=>{
 const {paypal,connector}=setup();
 const {sessionId}=await connector.createCheckout(order);
 const donation={sessionId,donationId,account,amountMinor:2550,currency:'USD'};
 paypal.approve(sessionId);paypal.declineOnce(sessionId);
 assert.deepEqual(await connector.capture(donation),{taken:false,retry:'https://www.sandbox.paypal.com/checkoutnow?token='+sessionId});
 assert.equal(paypal.captures.size,0);
 paypal.approve(sessionId);
 assert.deepEqual(await connector.capture(donation),{taken:true},'the earlier decline is not replayed');
 assert.equal(paypal.captures.size,1);
});

test('a capture PayPal is still holding is not thanked for',async()=>{
 const {paypal,connector}=setup();
 const {sessionId}=await connector.createCheckout(order);
 const donation={sessionId,donationId,account,amountMinor:2550,currency:'USD'};
 paypal.approve(sessionId);paypal.holdCapture(sessionId);
 assert.deepEqual(await connector.capture(donation),{taken:false});
 assert.deepEqual(await connector.capture(donation),{taken:false},'a reload does not thank either');
});

test('a failure at PayPal is “unavailable” and never becomes the status Wimblo answers with',async()=>{
 const {paypal,connector}=setup();
 for(const status of [401,403,422,500,'network']){
  paypal.fail(status);
  await assert.rejects(connector.createCheckout(order),error=>{
   assert.equal(error.code,'PERSISTENCE_UNAVAILABLE',String(status));assert.equal(error.status,503);
   assert.equal(error.providerStatus,status==='network'?undefined:status);
   return true;
  });
 }
});

test('a token PayPal stops taking is fetched again once, and new keys are always tried fresh',async()=>{
 const {paypal,connector}=setup();
 const tokens=()=>paypal.calls.filter(call=>call.path==='/v1/oauth2/token').length;
 await connector.createCheckout(order);await connector.createCheckout(order);
 assert.equal(tokens(),1);
 paypal.forgetTokens();
 await connector.createCheckout(order);
 assert.equal(tokens(),2);
 await connector.register({clientId:app.clientId,clientSecret:app.clientSecret,url:'https://crm.example.org/api/give/paypal/webhook/'+account});
 assert.equal(tokens(),3,'register does not use the cached token');
});

test('a reversed sale is found by its link or its refund, and every disputed transaction is named',async()=>{
 const {paypal,connector}=setup();
 const read=(type,resource)=>connector.verifyEvent(event('WH-3',type,resource),{account,headers:signed()});
 const linked=await read('PAYMENT.SALE.REVERSED',{id:'REV1',links:[{rel:'sale',href:'https://api-m.sandbox.paypal.com/v1/payments/sale/SALE1'}]});
 assert.deepEqual([linked.type,linked.objectId],['charge.refunded','SALE1']);
 const {url}=await connector.createMonthlyCheckout({monthlyId,account,amountMinor:1000,currency:'USD',title:'Autumn appeal',donorEmail:'donor@example.org',successUrl:'https://crm.example.org/a',cancelUrl:'https://crm.example.org/b'});
 const sale=paypal.charge(new URL(url).searchParams.get('ba_token'),{total:'10.00'});
 paypal.refunds.set('REV2',{id:'REV2',sale_id:sale.id});
 assert.equal(await connector.invoiceOf({account,chargeId:'REV2'}),sale.id);
 const disputed=await read('CUSTOMER.DISPUTE.CREATED',{dispute_id:'PP-D-1',disputed_transactions:[{seller_transaction_id:'CAP1'},{seller_transaction_id:'CAP2'},{seller_transaction_id:'CAP1'}]});
 assert.deepEqual([disputed.objectId,disputed.also],['CAP1',['CAP2']]);
 const unnamed=await read('CUSTOMER.DISPUTE.CREATED',{dispute_id:'PP-D-2',disputed_transactions:[]});
 assert.deepEqual([unnamed.type,unnamed.objectId],['charge.dispute.created','PP-D-2']);
});

// The service with a stand-in for its records: which donation an event is about is its own decision.
function serviceSetup({donations=[],accepting=true}={}){
 const {paypal,connector}=setup(),recorded=[];
 const repository={
  accountTenant:async()=>tenantId,
  manageAccount:async()=>account,
  findDonation:async({objectId,donationId:id})=>donations.find(found=>objectId!==undefined?found.sessionId===objectId||found.reference===objectId:found.donationId===id)??null,
  recordEvent:async({event:facts,outcome})=>{recorded.push([facts.eventId,facts.objectId,outcome]);}
 };
 return {paypal,connector,recorded,service:createGivingService({repository,connector,appOrigin:'https://crm.example.org',accepting})};
}
const paidDonation=(n,reference)=>({donationId:`${n}`.repeat(8)+'-2222-4222-8222-222222222222',sessionId:'ORDER'+n,account,amountMinor:2550,currency:'USD',status:'paid',reference});
const send=(service,id,type,resource)=>service.receive(event(id,type,resource),{account,headers:signed()});

test('a dispute over several payments marks each, and a refund or dispute of nothing known is logged',async()=>{
 const {service,recorded}=serviceSetup({donations:[paidDonation(1,'CAP1'),paidDonation(2,'CAP2')]});
 const dispute={dispute_id:'PP-D-1',disputed_transactions:[{seller_transaction_id:'CAP1'},{seller_transaction_id:'CAP2'},{seller_transaction_id:'CAP9'}]};
 assert.deepEqual(await send(service,'WH-5','CUSTOMER.DISPUTE.CREATED',dispute),{tenantId,invoiceId:'CAP9',reason:'unmatched_dispute'});
 assert.deepEqual(recorded,[['WH-5','CAP1','review'],['WH-5_2','CAP2','review']]);
 assert.deepEqual(await send(service,'WH-6','PAYMENT.SALE.REFUNDED',{id:'R1',sale_id:'SALE9'}),{tenantId,invoiceId:'SALE9',reason:'unmatched_refund'});
});

test('the return from PayPal says what happened, and takes nothing once new gifts are switched off',async()=>{
 for(const accepting of [true,false]){
  const reserved={donationId,account,amountMinor:2550,currency:'USD',status:'reserved'};
  const {paypal,connector,service}=serviceSetup({donations:[reserved],accepting});
  reserved.sessionId=(await connector.createCheckout(order)).sessionId;
  paypal.approve(reserved.sessionId);
  assert.deepEqual(await service.complete('autumn',reserved.sessionId),{taken:accepting});
  assert.equal(paypal.captures.size,accepting?1:0);
  assert.deepEqual(await service.complete('autumn','UNKNOWN1'),{taken:false});
  reserved.status='paid';
  assert.deepEqual(await service.complete('autumn',reserved.sessionId),{taken:true});
 }
});

test('with PayPal switched off new gifts stop, while monthly gifts can still be managed and stopped',async()=>{
 const stopped=[];
 const records={publicPage:async()=>({tenantId,title:'Appeal',currency:'USD',minimumMinor:500,maximumMinor:100000}),
  connectedProviders:async()=>['paypal'],monthlyToStop:async()=>({provider:'paypal',state:'active'})};
 let saved=null;
 const paypal={accepting:false,connector:{takes:()=>true},repository:{paypalApp:async()=>saved,manageAccount:async()=>account},
  service:{manageLink:async()=>'https://www.sandbox.paypal.com/myaccount/autopay/',stopMonthlyFor:async gift=>{stopped.push(gift);return {state:'stopped'};}}};
 const service=createOnlineGiving({records,paypal,appOrigin:'https://crm.example.org'}),auth={tenantId};
 assert.equal(await service.publicPage('autumn'),null);
 await assert.rejects(service.checkout('autumn',{}),{code:'PERSISTENCE_NOT_FOUND'});
 assert.deepEqual(await service.manageProviders('autumn'),['paypal']);
 assert.deepEqual(await service.stopMonthly(auth,monthlyId),{state:'stopped'});
 assert.equal(stopped.length,1);
 // A workspace that never used it is shown nothing of it, and cannot begin to.
 for(const hidden of [service.accountStatus(auth),service.paypalStatus(auth)])await assert.rejects(hidden,{code:'PERSISTENCE_NOT_FOUND'});
 await assert.rejects(service.connectPayPal(auth,{clientId:app.clientId,clientSecret:app.clientSecret}),{code:'PERSISTENCE_INVALID'});
 saved={client_id:app.clientId,client_secret_sealed:'sealed'};
 assert.equal((await service.paypalStatus(auth)).accepting,false);
 assert.equal((await service.accountStatus(auth)).available,false);
});

async function serveApp(t,services,over={}){
 const config={processRole:'web',appOrigin:'https://crm.example.org',cookieName:'wimblo_session',mfaEncryptionKey:'11'.repeat(32),sessionSecret:'s'.repeat(40),
  network:{trustedProxyCidrs:['127.0.0.1/32']},limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30_000},publicMetadata:()=>({}),...over};
 const fail=async()=>{throw new Error('no database');},pool={healthy:fail,withAdminSession:fail,withTenantSession:fail,withTransaction:fail,end:fail};
 const app=createProductionApp({config,controlPool:pool,tenantPool:pool,log:()=>{},...(services?{services:{identityService:{},mfaService:{},
  sessionService:{cookieName:'wimblo_session',authenticate:async()=>null},moduleService:{},...services}}:{})});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
 return async(path,options={})=>{
  const response=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{redirect:'manual',...options,headers:{'X-Forwarded-Proto':'https',...options.headers}});
  return {status:response.status,location:response.headers.get('location'),text:await response.text()};
 };
}

test('the return page thanks only for money taken, and the webhook is limited for each account and address',async t=>{
 const retry='https://www.sandbox.paypal.com/checkoutnow?token=ORDER1';
 const answers={ORDER0:{taken:true},ORDER1:{taken:false,retry},ORDER2:{taken:false}};let received=0;
 const get=await serveApp(t,{givingService:{completePayPal:async(slug,id)=>answers[id],receivePayPal:async()=>{received++;}}});
 const back=id=>get('/give/autumn/paypal/return?token='+id);
 assert.deepEqual([(await back('ORDER0')).location,(await back('ORDER1')).location],['/give/autumn?done=1',retry]);
 const unfinished=await back('ORDER2');
 assert.equal(unfinished.location,null);assert.match(unfinished.text,/not finished/);assert.doesNotMatch(unfinished.text,/Thank you/);
 const post=to=>get('/api/give/paypal/webhook/'+to,{method:'POST',body:'{}'});
 for(let n=0;n<300;n++)assert.equal((await post(account)).status,200);
 assert.equal((await post(account)).status,429);
 assert.equal(received,300,'refused before PayPal is asked');
 assert.equal((await post(paypalAccount(monthlyId))).status,200,'another charity is not held up');
});

test('switching PayPal off keeps its webhook and monthly pages running',async t=>{
 const get=await serveApp(t,null);
 assert.equal((await get('/api/give/paypal/webhook/'+account,{method:'POST',body:'{}'})).status,400,'the event is checked, not turned away');
});
