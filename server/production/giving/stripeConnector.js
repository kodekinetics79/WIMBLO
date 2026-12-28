// Stripe Connect, direct charges: every call is made on the charity's own account, so Wimblo never holds the money.
import Stripe from 'stripe';

const PAGE='https://checkout.stripe.com/c/pay/';
const ONBOARDING='https://connect.stripe.com/';
const UUID=/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const idOf=value=>value?.id??value;
const unpaid=Object.freeze({paid:false,reference:null,paidAt:null});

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
   const session=await stripe.checkout.sessions.create({mode:'payment',client_reference_id:donationId,success_url:successUrl,cancel_url:cancelUrl,
    // Stripe copies this to the charge, so a refund that overtakes the payment event still names its donation.
    payment_intent_data:{metadata:{wimblo_donation:donationId}},
    line_items:[{quantity:1,price_data:{currency:currency.toLowerCase(),unit_amount:amountMinor,product_data:{name:title}}}]},
    {stripeAccount:account,idempotencyKey:'give:'+donationId});
   if(!/^cs_test_\w+$/.test(session.id)||!String(session.url).startsWith(PAGE+session.id))throw new Error('Unexpected checkout session');
   return {sessionId:session.id,url:session.url};
  },
  verifyEvent(rawBody,signature){
   const event=stripe.webhooks.constructEvent(rawBody,signature,webhookSecret);
   if(event.livemode!==false)throw new Error('Live events are refused');
   const object=event.data.object;
   // A dispute is known by its charge, which is what a paid donation is stored with. Pending: the money is still on its way.
   return {eventId:event.id,type:event.type,account:event.account??null,objectId:object.object==='dispute'?idOf(object.charge):object.id,
    ...(object.object==='checkout.session'&&object.payment_status==='unpaid'?{pending:true}:{})};
  },
  // The donation Stripe has on a session or charge, or null for the charity's own other sales.
  async donationOf({account,objectId}){
   const options={stripeAccount:account},id=objectId.startsWith('cs_')
    ?(await stripe.checkout.sessions.retrieve(objectId,{},options)).client_reference_id
    :(await stripe.charges.retrieve(objectId,{},options)).metadata?.wimblo_donation;
   return UUID.test(id??'')?id.toLowerCase():null;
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
