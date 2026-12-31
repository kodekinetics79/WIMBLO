import test from 'node:test';
import assert from 'node:assert/strict';
import {createPayPalConnector,paypalAccount,sealSecret,openSecret} from '../server/production/giving/paypalConnector.js';
import {createFakePayPal,event,signed} from './fakePayPal.js';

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
 assert.equal(await connector.capture(donation),false,'not approved yet');
 assert.deepEqual(await connector.readPayment(donation),{paid:false,reference:null,paidAt:null});
 paypal.approve(sessionId);
 assert.equal(await connector.capture({...donation,amountMinor:100}),false,'another amount is never captured');
 assert.equal(await connector.capture(donation),true);
 assert.equal(await connector.capture(donation),true,'a second try finds it done');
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
