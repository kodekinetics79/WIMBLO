// Online giving between the routes, the donation records and the payment provider.
import {PERSISTENCE_CODES as C,canonicalJson,persistenceFail} from '../../persistence/contract.js';

const PAID=['checkout.session.completed','checkout.session.async_payment_succeeded'];
const REVIEW=['charge.refunded','charge.dispute.created'];
const missing=()=>persistenceFail(C.NOT_FOUND,'The giving page was not found.');
// The provider sends an event again after an answer like this.
const later=message=>persistenceFail(C.UNAVAILABLE,message);

export function createGivingService({repository,connector,appOrigin,createGift}){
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

 // Read from the provider each time: nothing about onboarding is stored.
 async function accountStatus(auth){
  const account=await repository.connectedAccount(auth,'read');
  if(!account)return {connected:false,onboarding:null};
  let onboarding='unknown';
  try{onboarding=await connector.accountStatus({account});}
  catch{/* Stripe did not answer. The link to it still works or says why. */}
  return {connected:true,onboarding};
 }
 const listPages=async auth=>(await repository.listPages(auth)).map(page=>({...page,url:`${appOrigin}/give/${page.slug}`}));

 // Staff choose the donor and the designation. The money, date, reference and key come from the verified record, so the
 // same request again returns the same gift and any other request for this donation is refused.
 async function record(auth,donationId,{partyId,designationId}){
  const found=await repository.donationToRecord(auth,donationId);
  if(found.status!=='paid')persistenceFail(C.CONFLICT,'Only a paid donation that needs no review can be recorded.');
  const {gift,created}=await createGift({tenantId:auth.tenantId,actorIdentityId:auth.identityId,actorRole:auth.membership.role,auditSession:auth,
   idempotencyKey:'online:'+found.sessionId,partyId,giftDate:found.paidOn,amountCents:found.amountCents,currency:found.currency,
   giftType:'cash',paymentMethod:'credit_card',externalRef:found.reference,allocations:[{designationId,amountCents:found.amountCents}]});
  return {giftId:gift.giftId,created};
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
  let reference=null,paidAt=null;
  if(paid){
   // Already recorded, or already with staff.
   if(donation.status!=='reserved')return;
   const payment=await connector.readPayment(donation);
   if(!payment.paid)later('The provider does not confirm this payment.');
   ({reference,paidAt}=payment);
  }
  // pending_webhooks counts deliveries still to be made, so it differs between copies of one event.
  const {pending_webhooks,...content}=JSON.parse(rawBody);
  await repository.recordEvent({tenantId,event:facts,body:canonicalJson(content),outcome:paid?'paid':'review',reference,paidAt});
 }
 const {createPage,updatePage,publicPage}=repository;
 return Object.freeze({startOnboarding,accountStatus,createPage,updatePage,listPages,listDonations:repository.listDonations,record,publicPage,checkout,receive});
}
