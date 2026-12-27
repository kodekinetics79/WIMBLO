// Online giving between the routes, the donation records and the payment provider.
import {PERSISTENCE_CODES as C,canonicalJson,persistenceFail} from '../../persistence/contract.js';

const PAID=['checkout.session.completed','checkout.session.async_payment_succeeded'];
const REVIEW=['charge.refunded','charge.dispute.created'];
const missing=()=>persistenceFail(C.NOT_FOUND,'The giving page was not found.');
// The provider sends an event again after an answer like this.
const later=message=>persistenceFail(C.UNAVAILABLE,message);

export function createGivingService({repository,connector,appOrigin}){
 // The account is stored before anyone is sent to the provider, so an abandoned onboarding only needs a new link. A click
 // that finds another click's account uses that one.
 async function startOnboarding(auth){
  let account=await repository.connectedAccount(auth);
  if(!account){
   account=await connector.createAccount({tenantId:auth.tenantId});
   try{await repository.connectAccount(auth,{account});}
   catch(error){
    if(error.code!==C.CONFLICT)throw error;
    account=await repository.connectedAccount(auth);
    if(!account)throw error;
   }
  }
  return {url:await connector.onboardingLink({account,returnUrl:appOrigin+'/'})};
 }

 async function checkout(slug,body){
  const page=await repository.publicPage(slug);
  if(!page)missing();
  let donation;
  // The page may close, or a module go off, after the lookup.
  try{donation=await repository.reserve({...body,tenantId:page.tenantId,slug});}
  catch(error){if(error.code===C.ISOLATION)missing();throw error;}
  const address=`${appOrigin}/give/${slug}`;
  const {sessionId,url}=await connector.createCheckout({...donation,successUrl:address+'?done=1',cancelUrl:address});
  // Nobody is sent to pay for a session that is not stored.
  await repository.recordSession({tenantId:page.tenantId,donationId:donation.donationId,sessionId});
  return {url};
 }

 // Returning normally tells the provider that it is done with this event.
 async function receive(rawBody,signature){
  let event;
  try{event=connector.verifyEvent(rawBody,signature);}
  catch{persistenceFail(C.INVALID,'The provider event was refused.');}
  const {pending,...facts}=event,paid=PAID.includes(event.type),{account}=event;
  if(pending||!paid&&!REVIEW.includes(event.type))return;
  const tenantId=await repository.accountTenant(account);
  if(!tenantId)return;
  let donation=await repository.findDonation({tenantId,account,objectId:event.objectId});
  if(!donation){
   const donationId=await connector.donationOf({account,objectId:event.objectId});
   donation=donationId&&await repository.findDonation({tenantId,account,donationId});
   if(!donation)return;
   if(!donation.sessionId)later('The checkout session is not stored yet.');
   if(paid)return;
   // A refund that overtook the payment event: the donation is known by its session until it has a charge.
   facts.objectId=donation.sessionId;
  }
  let reference=null;
  if(paid){
   // Already recorded, or already with staff.
   if(donation.status!=='reserved')return;
   const payment=await connector.readPayment(donation);
   if(!payment.paid)later('The provider does not confirm this payment.');
   ({reference}=payment);
  }
  // pending_webhooks counts deliveries still to be made, so it differs between copies of one event.
  const {pending_webhooks,...content}=JSON.parse(rawBody);
  await repository.recordEvent({tenantId,event:facts,body:canonicalJson(content),outcome:paid?'paid':'review',reference});
 }
 const {createPage,updatePage,publicPage}=repository;
 return Object.freeze({startOnboarding,createPage,updatePage,publicPage,checkout,receive});
}
