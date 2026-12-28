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
