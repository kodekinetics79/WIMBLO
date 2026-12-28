import test from 'node:test';
import assert from 'node:assert/strict';
import Stripe from 'stripe';
import {createStripeConnector} from '../server/production/giving/stripeConnector.js';

const secretKey='sk_test_abc123',webhookSecret='whsec_abc123';
const donation={donationId:'11111111-1111-4111-8111-111111111111',account:'acct_Charity1',amountMinor:2500,currency:'USD',title:'Winter appeal',successUrl:'https://app.example/give/appeal?done=1',cancelUrl:'https://app.example/give/appeal'};
const session=(extra={})=>({id:'cs_test_1',object:'checkout.session',livemode:false,mode:'payment',status:'complete',payment_status:'paid',amount_total:2500,currency:'usd',client_reference_id:donation.donationId,
 payment_intent:{id:'pi_1',latest_charge:{id:'ch_1',created:1798675200,paid:true,amount_captured:2500,amount_refunded:0,disputed:false}},...extra});
const fake=(over={})=>{const calls=[];return {calls,checkout:{sessions:{
 create:async(...a)=>{calls.push(['create',...a]);return over.create??{id:'cs_test_1',url:'https://checkout.stripe.com/c/pay/cs_test_1'};},
 retrieve:async(...a)=>{calls.push(['retrieve',...a]);return over.retrieve??session();}}},webhooks:new Stripe(secretKey).webhooks};};
const connector=client=>createStripeConnector({secretKey,webhookSecret,client});

test('refuses anything but test keys',()=>{
 assert.throws(()=>createStripeConnector({secretKey:'sk_live_abc',webhookSecret}),/test/i);
 assert.throws(()=>createStripeConnector({secretKey,webhookSecret:''}),/test/i);
});

test('creates the checkout on the charity account, once per donation',async()=>{
 const client=fake(),out=await connector(client).createCheckout(donation);
 assert.deepEqual(out,{sessionId:'cs_test_1',url:'https://checkout.stripe.com/c/pay/cs_test_1'});
 const [,params,options]=client.calls[0];
 assert.deepEqual(options,{stripeAccount:'acct_Charity1',idempotencyKey:'give:'+donation.donationId});
 assert.equal(params.line_items[0].price_data.unit_amount,2500);
 assert.equal(params.line_items[0].price_data.currency,'usd');
 assert.equal(params.client_reference_id,donation.donationId);
});

test('will not send a supporter anywhere but Stripe checkout',async()=>{
 await assert.rejects(connector(fake({create:{id:'cs_test_1',url:'https://evil.example/c/pay/cs_test_1'}})).createCheckout(donation));
 await assert.rejects(connector(fake({create:{id:'cs_live_1',url:'https://checkout.stripe.com/c/pay/cs_live_1'}})).createCheckout(donation));
});

test('accepts only a correctly signed test-mode event',()=>{
 const client=fake(),body=JSON.stringify({id:'evt_1',object:'event',type:'checkout.session.completed',account:'acct_Charity1',livemode:false,data:{object:{id:'cs_test_1'}}});
 const signature=client.webhooks.generateTestHeaderString({payload:body,secret:webhookSecret});
 assert.deepEqual(connector(client).verifyEvent(Buffer.from(body),signature),{eventId:'evt_1',type:'checkout.session.completed',account:'acct_Charity1',objectId:'cs_test_1'});
 assert.throws(()=>connector(client).verifyEvent(Buffer.from(body+' '),signature));
 const live=body.replace('"livemode":false','"livemode":true');
 assert.throws(()=>connector(client).verifyEvent(Buffer.from(live),client.webhooks.generateTestHeaderString({payload:live,secret:webhookSecret})));
});

test('reads the money from Stripe before it counts as received',async()=>{
 const client=fake();
 assert.deepEqual(await connector(client).readPayment({...donation,sessionId:'cs_test_1'}),{paid:true,reference:'ch_1',paidAt:1798675200});
 assert.equal(client.calls[0][3].stripeAccount,'acct_Charity1');
 for(const wrong of [{amount_total:2600},{currency:'eur'},{livemode:true},{client_reference_id:'other'},{payment_status:'unpaid'},{payment_intent:null}])
  assert.deepEqual(await connector(fake({retrieve:session(wrong)})).readPayment({...donation,sessionId:'cs_test_1'}),{paid:false,reference:null,paidAt:null},JSON.stringify(wrong));
});

test('names the charge, not the dispute, because the charge is what a paid donation is stored with',()=>{
 const client=fake(),read=object=>{const body=JSON.stringify({id:'evt_1',type:'charge.dispute.created',account:'acct_Charity1',livemode:false,data:{object}});
  return connector(client).verifyEvent(Buffer.from(body),client.webhooks.generateTestHeaderString({payload:body,secret:webhookSecret})).objectId;};
 assert.equal(read({id:'dp_1',object:'dispute',charge:'ch_1'}),'ch_1');
 assert.equal(read({id:'dp_1',object:'dispute',charge:{id:'ch_1'}}),'ch_1');
 assert.equal(read({id:'ch_1',object:'charge'}),'ch_1');
});

test('takes an account and its onboarding address only in the shape Stripe gives them',async()=>{
 const reply={account:{id:'acct_New1'},link:{url:'https://connect.stripe.com/setup/s/x'}};
 const client={accounts:{create:async()=>reply.account},accountLinks:{create:async()=>reply.link}},made=connector(client);
 assert.equal(await made.createAccount({tenantId:'t'}),'acct_New1');
 assert.equal(await made.onboardingLink({account:'acct_New1',returnUrl:'https://app.example/'}),reply.link.url);
 reply.account={id:'cus_1'};reply.link={url:'https://connect.stripe.com.evil.example/'};
 await assert.rejects(made.createAccount({tenantId:'t'}));await assert.rejects(made.onboardingLink({account:'acct_New1',returnUrl:'https://app.example/'}));
});

const monthlyId='22222222-2222-4222-8222-222222222222',account='acct_Charity1';
const invoice=(extra={})=>({id:'in_1',livemode:false,amount_paid:2500,amount_paid_off_stripe:0,currency:'usd',parent:{subscription_details:{subscription:'sub_1',metadata:{wimblo_monthly:monthlyId}}},...extra});
const charge=(extra={})=>({id:'ch_1',created:1798675200,paid:true,currency:'usd',amount_captured:2500,amount_refunded:0,disputed:false,...extra});
const viaIntent={payment:{type:'payment_intent',payment_intent:'pi_1'},invoice:'in_1'};
function billing({bill=invoice(),payments=[viaIntent],taken=charge(),subscription={},configurations=[],made={}}={}){
 const calls=[],step=(name,...args)=>calls.push([name,...args]);
 return {calls,
  invoices:{retrieve:async(...a)=>{step('invoice',...a);return bill;}},
  invoicePayments:{list:async(...a)=>{step('payments',...a);return {data:payments};}},
  paymentIntents:{retrieve:async(...a)=>{step('intent',...a);return {id:'pi_1',latest_charge:taken};}},
  charges:{retrieve:async(...a)=>{step('charge',...a);return {id:'ch_1',payment_intent:'pi_1',metadata:{}};}},
  subscriptions:{retrieve:async(...a)=>{step('subscription',...a);return {id:'sub_1',livemode:false,status:'active',metadata:{wimblo_monthly:monthlyId},...subscription};},
   cancel:async(...a)=>{step('cancel',...a);return {};}},
  billingPortal:{configurations:{list:async(...a)=>{step('portals',...a);return {data:configurations};},
   create:async(...a)=>{step('portal',...a);return {id:'bpc_new',login_page:{enabled:true,url:'https://billing.stripe.com/p/login/test_new'},...made};}}}};
}

test('a monthly checkout is a subscription that carries its monthly gift, with the address the supporter gave',async()=>{
 const client=fake();
 await connector(client).createMonthlyCheckout({...donation,donationId:undefined,monthlyId,donorEmail:'sam@example.test'});
 const [,params,options]=client.calls[0];
 assert.equal(params.mode,'subscription');assert.deepEqual(params.subscription_data,{metadata:{wimblo_monthly:monthlyId}});assert.equal(params.customer_email,'sam@example.test');
 assert.deepEqual(params.line_items[0].price_data,{currency:'usd',unit_amount:2500,recurring:{interval:'month'},product_data:{name:'Winter appeal'}});
 assert.ok(!('payment_intent_data' in params)&&!('client_reference_id' in params));
 assert.deepEqual(options,{stripeAccount:account,idempotencyKey:'give:'+monthlyId});
});

test('a monthly charge counts only as Stripe took it',async()=>{
 const read=client=>connector(client).readInvoice({account,invoiceId:'in_1'}),client=billing();
 assert.deepEqual(await read(client),{monthlyId,subscriptionId:'sub_1',amountMinor:2500,currency:'USD',paid:true,reference:'ch_1',paidAt:1798675200});
 for(const [name,...args] of client.calls)assert.equal(args.at(-1).stripeAccount,account,name);
 // Not ours, live, nothing taken, or settled outside Stripe: never a donation.
 for(const bill of [invoice({parent:null}),invoice({parent:{subscription_details:{subscription:'sub_1',metadata:{}}}}),invoice({parent:{subscription_details:{subscription:'sub_1',metadata:{wimblo_monthly:'x'}}}}),
  invoice({livemode:true}),invoice({amount_paid:0}),invoice({amount_paid_off_stripe:2500})])assert.equal(await read(billing({bill})),null,JSON.stringify(bill));
 assert.equal(await read(billing({payments:[{payment:{type:'payment_record',payment_record:'pr_1'}}]})),null);
 // Ours, but not simply paid.
 for(const over of [{payments:[]},{payments:[viaIntent,viaIntent]},{taken:null},...[{paid:false},{amount_captured:2400},{amount_refunded:1},{disputed:true},{currency:'eur'}].map(extra=>({taken:charge(extra)}))])
  assert.deepEqual(await read(billing(over)),{monthlyId,subscriptionId:'sub_1',amountMinor:2500,currency:'USD',paid:false,reference:null,paidAt:null},JSON.stringify(over));
});

test('the invoice of a charge is found, and a charge without one is not ours',async()=>{
 const client=billing();
 assert.equal(await connector(client).invoiceOf({account,chargeId:'ch_1'}),'in_1');
 assert.deepEqual(client.calls.at(-1)[1],{payment:{type:'payment_intent',payment_intent:'pi_1'},limit:1});
 assert.equal(await connector(billing({payments:[]})).invoiceOf({account,chargeId:'ch_1'}),null);
});

test('the state of a monthly gift is read from its own subscription',async()=>{
 const state=subscription=>connector(billing({subscription})).monthlyState({account,monthlyId,subscriptionId:'sub_1'});
 for(const [status,expected] of [['active','active'],['trialing','active'],['past_due','failing'],['unpaid','failing'],['paused','failing'],['something_new','failing'],['canceled','stopped'],['incomplete','started'],['incomplete_expired','started']])
  assert.equal(await state({status}),expected,status);
 for(const other of [{livemode:true},{metadata:{}},{metadata:{wimblo_monthly:donation.donationId}}])await assert.rejects(state(other),JSON.stringify(other));
 const client=billing();await connector(client).stopMonthly({account,subscriptionId:'sub_1'});
 assert.deepEqual(client.calls,[['cancel','sub_1',{},{stripeAccount:account}]]);
});

test('the portal sign-in page is found or made once, lets a supporter stop, and is always Stripe',async()=>{
 const client=billing();
 assert.equal(await connector(client).portalLogin({account}),'https://billing.stripe.com/p/login/test_new');
 const [,params,options]=client.calls.at(-1);
 assert.deepEqual(params,{features:{subscription_cancel:{enabled:true,mode:'immediately',proration_behavior:'none'}},login_page:{enabled:true},metadata:{wimblo_portal:'monthly'}});
 assert.deepEqual(options,{stripeAccount:account,idempotencyKey:'portal:'+account});
 const ours={metadata:{wimblo_portal:'monthly'},features:{subscription_cancel:{enabled:true}},login_page:{enabled:true,url:'https://billing.stripe.com/p/login/test_ours'}};
 const other={metadata:{},features:{subscription_cancel:{enabled:true}},login_page:{enabled:true,url:'https://billing.stripe.com/p/login/test_other'}};
 const second=billing({configurations:[other,ours]});
 assert.equal(await connector(second).portalLogin({account}),ours.login_page.url);assert.deepEqual(second.calls.map(([name])=>name),['portals']);
 // One that no longer lets a supporter stop is not used.
 assert.match(await connector(billing({configurations:[{...ours,features:{subscription_cancel:{enabled:false}}}]})).portalLogin({account}),/test_new/);
 for(const url of [null,'https://billing.stripe.com.evil.example/'])await assert.rejects(connector(billing({made:{login_page:{enabled:true,url}}})).portalLogin({account}));
});

test('an event about a subscription names its monthly gift, and any other subscription names none',()=>{
 const client=fake(),read=object=>{const body=JSON.stringify({id:'evt_1',type:'customer.subscription.updated',account,livemode:false,data:{object}});
  return connector(client).verifyEvent(Buffer.from(body),client.webhooks.generateTestHeaderString({payload:body,secret:webhookSecret}));};
 assert.equal(read({id:'sub_1',object:'subscription',metadata:{wimblo_monthly:monthlyId}}).monthlyId,monthlyId);
 for(const metadata of [{},{wimblo_monthly:'x'}])assert.ok(!('monthlyId' in read({id:'sub_1',object:'subscription',metadata})));
});
