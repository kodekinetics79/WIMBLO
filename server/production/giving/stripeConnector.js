// Stripe Connect, direct charges: every call is made on the charity's own account, so Wimblo never holds the money.
import Stripe from 'stripe';
import {PERSISTENCE_CODES as C,persistenceFail} from '../../persistence/contract.js';

const PAGE='https://checkout.stripe.com/c/pay/';
const ONBOARDING='https://connect.stripe.com/';
const PORTAL='https://billing.stripe.com/';
const UUID=/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const idOf=value=>value?.id??value;
const uuidOf=value=>UUID.test(value??'')?value.toLowerCase():null;
const unpaid=Object.freeze({paid:false,reference:null,paidAt:null});
const opened=session=>{
 if(!/^cs_test_\w+$/.test(session.id)||!String(session.url).startsWith(PAGE+session.id))throw new Error('Unexpected checkout session');
 return {sessionId:session.id,url:session.url};
};

export function createStripeConnector({secretKey,webhookSecret,client}){
 // Test mode only until the live-key findings F5 and F6 are closed and the owner says so.
 if(!/^sk_test_\w+$/.test(secretKey??'')||!/^whsec_\w+$/.test(webhookSecret??''))throw new Error('Online giving accepts Stripe test keys only');
 const stripe=client??new Stripe(secretKey,{maxNetworkRetries:1,timeout:15000});
 return Object.freeze({
  id:'stripe',
  // The key makes a repeated click, or one after a failed save, get the same account back. Stripe keeps keys for at least 24 hours.
  async createAccount({tenantId}){
   const account=await stripe.accounts.create({type:'standard'},{idempotencyKey:'connect:'+tenantId});
   if(!/^acct_[A-Za-z0-9]{1,64}$/.test(account.id))throw new Error('Unexpected connected account');
   return account.id;
  },
  // A link works once and for a few minutes, so every visit needs a new one.
  async onboardingLink({account,returnUrl}){
   const link=await stripe.accountLinks.create({account,type:'account_onboarding',return_url:returnUrl,refresh_url:returnUrl});
   if(!String(link.url).startsWith(ONBOARDING))throw new Error('Unexpected onboarding address');
   return link.url;
  },
  // Stripe takes money for the charity only once it has the details and has checked them.
  async accountStatus({account}){
   const found=await stripe.accounts.retrieve(account);
   return !found.details_submitted?'unfinished':found.charges_enabled?'finished':'pending';
  },
  async createCheckout({donationId,account,amountMinor,currency,title,successUrl,cancelUrl}){
   return opened(await stripe.checkout.sessions.create({mode:'payment',client_reference_id:donationId,success_url:successUrl,cancel_url:cancelUrl,
    // Stripe copies this to the charge, so a refund that overtakes the payment event still names its donation.
    payment_intent_data:{metadata:{wimblo_donation:donationId}},
    line_items:[{quantity:1,price_data:{currency:currency.toLowerCase(),unit_amount:amountMinor,product_data:{name:title}}}]},
    {stripeAccount:account,idempotencyKey:'give:'+donationId}));
  },
  // The subscription, and with it every invoice, carries the monthly gift. The email address makes the customer that Stripe's
  // portal later recognizes the supporter by. No client_reference_id: the first payment is known by its invoice. The session
  // has the label too, so that its event tells whose invoice it names.
  async createMonthlyCheckout({monthlyId,account,amountMinor,currency,title,donorEmail,successUrl,cancelUrl}){
   return opened(await stripe.checkout.sessions.create({mode:'subscription',customer_email:donorEmail,success_url:successUrl,cancel_url:cancelUrl,
    metadata:{wimblo_monthly:monthlyId},subscription_data:{metadata:{wimblo_monthly:monthlyId}},
    line_items:[{quantity:1,price_data:{currency:currency.toLowerCase(),unit_amount:amountMinor,recurring:{interval:'month'},product_data:{name:title}}}]},
    {stripeAccount:account,idempotencyKey:'give:'+monthlyId}).catch(error=>{
     if(error?.type!=='StripeInvalidRequestError'||error.param!=='customer_email')throw error;
     persistenceFail(C.INVALID,'Stripe does not accept this email address. Check it and try again.',{field:'donorEmail'});
    }));
  },
  // Where a supporter signs in by a link that Stripe emails to them, to stop a monthly gift. The settings are found again
  // by their label, so nothing is stored.
  async portalLogin({account}){
   const options={stripeAccount:account},{data}=await stripe.billingPortal.configurations.list({active:true,limit:100},options);
   const ours=data.find(found=>found.metadata?.wimblo_portal==='monthly'&&found.login_page?.enabled&&found.features?.subscription_cancel?.enabled)
    ??await stripe.billingPortal.configurations.create({features:{subscription_cancel:{enabled:true,mode:'immediately',proration_behavior:'none'}},
     login_page:{enabled:true},metadata:{wimblo_portal:'monthly'}},{...options,idempotencyKey:'portal:'+account});
   if(!String(ours.login_page?.url).startsWith(PORTAL))throw new Error('Unexpected portal address');
   return ours.login_page.url;
  },
  // No client_reference_id: that is how a donation is known. Cards only, so the money has arrived when the session completes.
  async createRegistrationCheckout({onlineId,account,amountMinor,currency,title,email,expiresAt,successUrl,cancelUrl}){
   const metadata={wimblo_event_registration:onlineId};
   return opened(await stripe.checkout.sessions.create({mode:'payment',payment_method_types:['card'],customer_email:email,expires_at:expiresAt,success_url:successUrl,cancel_url:cancelUrl,
    metadata,payment_intent_data:{metadata},line_items:[{quantity:1,price_data:{currency:currency.toLowerCase(),unit_amount:amountMinor,product_data:{name:title.slice(0,250)}}}]},
    {stripeAccount:account,idempotencyKey:'register:'+onlineId}).catch(error=>{
     if(error?.type!=='StripeInvalidRequestError'||error.param!=='customer_email')throw error;
     persistenceFail(C.INVALID,'Stripe does not accept this email address. Check it and try again.',{field:'email'});
    }));
  },
  async sessionState({sessionId,account}){
   return (await stripe.checkout.sessions.retrieve(sessionId,{},{stripeAccount:account})).status;
  },
  // The address of a page that can still be paid.
  async openPage({sessionId,account}){
   const {status,url}=await stripe.checkout.sessions.retrieve(sessionId,{},{stripeAccount:account});
   return status==='open'?url:null;
  },
  // Stripe refuses to expire a page that already closed, so the page is then asked what became of it.
  async expireRegistrationSession({sessionId,account}){
   const options={stripeAccount:account};
   try{await stripe.checkout.sessions.expire(sessionId,{},options);return 'expired';}
   catch(error){
    const {status}=await stripe.checkout.sessions.retrieve(sessionId,{},options);
    if(status==='open')throw error;
    return status;
   }
  },
  // How much of the charge went back to the buyer, and whether it is disputed now. A lost dispute takes its own amount.
  async readRegistrationCharge({account,chargeId}){
   const options={stripeAccount:account},charge=await stripe.charges.retrieve(chargeId,{},options);
   const disputes=charge.disputed?(await stripe.disputes.list({charge:chargeId,limit:10},options)).data:[];
   const lost=disputes.reduce((sum,dispute)=>dispute.status==='lost'?sum+dispute.amount:sum,0);
   return {refundedMinor:Math.min(charge.amount,charge.amount_refunded+lost),disputed:disputes.some(({status})=>!['lost','won','warning_closed','prevented'].includes(status))};
  },
  async registrationOf({account,chargeId}){
   return uuidOf((await stripe.charges.retrieve(chargeId,{},{stripeAccount:account})).metadata?.wimblo_event_registration);
  },
  async readRegistrationPayment({sessionId,onlineId,account,amountMinor,currency}){
   const session=await stripe.checkout.sessions.retrieve(sessionId,{expand:['payment_intent.latest_charge']},{stripeAccount:account});
   const charge=session.payment_intent?.latest_charge;
   const paid=session.id===sessionId&&session.livemode===false&&session.mode==='payment'&&session.status==='complete'&&session.payment_status==='paid'
    &&session.metadata?.wimblo_event_registration===onlineId&&session.amount_total===amountMinor&&session.currency===currency.toLowerCase()
    &&charge?.paid===true&&Number.isInteger(charge.created)&&charge.amount_captured===amountMinor;
   return paid?{paid:true,reference:charge.id,paidAt:charge.created}:unpaid;
  },
  verifyEvent(rawBody,signature){
   const event=stripe.webhooks.constructEvent(rawBody,signature,webhookSecret);
   if(event.livemode!==false)throw new Error('Live events are refused');
   const object=event.data.object;
   // A dispute is known by its charge, which is what a paid donation is stored with. Pending: the money is still on its way.
   const monthlyId=object.object==='subscription'||object.object==='checkout.session'&&object.mode==='subscription'?uuidOf(object.metadata?.wimblo_monthly):null;
   const registrationId=object.object==='checkout.session'?uuidOf(object.metadata?.wimblo_event_registration):null;
   return {...(registrationId?{registrationId}:{}),eventId:event.id,type:event.type,account:event.account??null,objectId:object.object==='dispute'?idOf(object.charge):object.id,
    ...(object.object==='checkout.session'&&object.payment_status==='unpaid'?{pending:true}:{}),
    ...(monthlyId?{monthlyId,...(object.object==='checkout.session'?{invoiceId:idOf(object.invoice)??null}:{})}:{})};
  },
  // The donation Stripe has on a session or charge, or null for the charity's own other sales.
  async donationOf({account,objectId}){
   const options={stripeAccount:account},id=objectId.startsWith('cs_')
    ?(await stripe.checkout.sessions.retrieve(objectId,{},options)).client_reference_id
    :(await stripe.charges.retrieve(objectId,{},options)).metadata?.wimblo_donation;
   return uuidOf(id);
  },
  async invoiceOf({account,chargeId}){
   const options={stripeAccount:account},intent=idOf((await stripe.charges.retrieve(chargeId,{},options)).payment_intent);
   if(!intent)return null;
   const {data}=await stripe.invoicePayments.list({payment:{type:'payment_intent',payment_intent:intent},limit:1},options);
   return idOf(data[0]?.invoice)??null;
  },
  // What a subscription's invoice says, or null for any other invoice. Not taken: zero, or settled outside Stripe.
  async readInvoice({account,invoiceId}){
   const options={stripeAccount:account},invoice=await stripe.invoices.retrieve(invoiceId,{},options);
   const {metadata,subscription}=invoice.parent?.subscription_details??{},monthlyId=uuidOf(metadata?.wimblo_monthly);
   if(!subscription||invoice.livemode!==false)return null;
   return {monthlyId,subscriptionId:idOf(subscription),amountMinor:invoice.amount_paid,currency:invoice.currency.toUpperCase(),
    taken:invoice.amount_paid>0&&!(invoice.amount_paid_off_stripe>=invoice.amount_paid)};
  },
  // The charge that paid an invoice, or null for one marked paid by hand.
  async readCharge({account,invoiceId,amountMinor,currency}){
   const options={stripeAccount:account};
   const {data}=await stripe.invoicePayments.list({invoice:invoiceId,status:'paid',limit:2},options);
   // No payment at all is different: it is asked for again, as money must not go missing.
   if(data.length&&data.every(row=>row.payment.type==='payment_record'))return null;
   if(data.length!==1||data[0].payment.type!=='payment_intent')return unpaid;
   const charge=(await stripe.paymentIntents.retrieve(idOf(data[0].payment.payment_intent),{expand:['latest_charge']},options)).latest_charge;
   const paid=charge?.paid===true&&Number.isInteger(charge.created)&&charge.amount_captured===amountMinor&&charge.currency===currency.toLowerCase()
    &&charge.amount_refunded===0&&charge.disputed===false;
   return paid?{paid:true,reference:charge.id,paidAt:charge.created}:unpaid;
  },
  // Started: the first payment did not go through, or not yet.
  async monthlyState({account,subscriptionId}){
   const found=await stripe.subscriptions.retrieve(subscriptionId,{},{stripeAccount:account});
   if(found.livemode!==false)throw new Error('Unexpected subscription');
   return {active:'active',trialing:'active',canceled:'stopped',incomplete:'started',incomplete_expired:'started'}[found.status]??'failing';
  },
  async stopMonthly({account,subscriptionId}){
   await stripe.subscriptions.cancel(subscriptionId,{},{stripeAccount:account});
  },
  async readPayment({sessionId,donationId,account,amountMinor,currency}){
   const session=await stripe.checkout.sessions.retrieve(sessionId,{expand:['payment_intent.latest_charge']},{stripeAccount:account});
   const charge=session.payment_intent?.latest_charge;
   const paid=session.id===sessionId&&session.livemode===false&&session.mode==='payment'&&session.status==='complete'&&session.payment_status==='paid'
    &&session.client_reference_id===donationId&&session.amount_total===amountMinor&&session.currency===currency.toLowerCase()
    &&charge?.paid===true&&Number.isInteger(charge.created)&&charge.amount_captured===amountMinor&&charge.amount_refunded===0&&charge.disputed===false;
   return paid?{paid:true,reference:charge.id,paidAt:charge.created}:unpaid;
  }
 });
}
