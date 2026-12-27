// Stripe Connect, direct charges: every call is made on the charity's own account, so Wimblo never holds the money.
import Stripe from 'stripe';

const PAGE='https://checkout.stripe.com/c/pay/';
const unpaid=Object.freeze({paid:false,reference:null});

export function createStripeConnector({secretKey,webhookSecret,client}){
 // Test mode only until the live-key findings F5 and F6 are closed and the owner says so.
 if(!/^sk_test_\w+$/.test(secretKey??'')||!/^whsec_\w+$/.test(webhookSecret??''))throw new Error('Online giving accepts Stripe test keys only');
 const stripe=client??new Stripe(secretKey,{maxNetworkRetries:1,timeout:15000});
 return Object.freeze({
  id:'stripe',
  async createCheckout({donationId,account,amountMinor,currency,title,successUrl,cancelUrl}){
   const session=await stripe.checkout.sessions.create({mode:'payment',client_reference_id:donationId,success_url:successUrl,cancel_url:cancelUrl,
    line_items:[{quantity:1,price_data:{currency:currency.toLowerCase(),unit_amount:amountMinor,product_data:{name:title}}}]},
    {stripeAccount:account,idempotencyKey:'give:'+donationId});
   if(!/^cs_test_\w+$/.test(session.id)||!String(session.url).startsWith(PAGE+session.id))throw new Error('Unexpected checkout session');
   return {sessionId:session.id,url:session.url};
  },
  verifyEvent(rawBody,signature){
   const event=stripe.webhooks.constructEvent(rawBody,signature,webhookSecret);
   if(event.livemode!==false)throw new Error('Live events are refused');
   return {eventId:event.id,type:event.type,account:event.account??null,objectId:event.data.object.id};
  },
  async readPayment({sessionId,donationId,account,amountMinor,currency}){
   const session=await stripe.checkout.sessions.retrieve(sessionId,{expand:['payment_intent.latest_charge']},{stripeAccount:account});
   const charge=session.payment_intent?.latest_charge;
   const paid=session.id===sessionId&&session.livemode===false&&session.mode==='payment'&&session.status==='complete'&&session.payment_status==='paid'
    &&session.client_reference_id===donationId&&session.amount_total===amountMinor&&session.currency===currency.toLowerCase()
    &&charge?.paid===true&&charge.amount_captured===amountMinor&&charge.amount_refunded===0&&charge.disputed===false;
   return paid?{paid:true,reference:charge.id}:unpaid;
  }
 });
}
