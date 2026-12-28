// Public event registration between the routes, the records and the payment provider. Without a connector only free
// tickets are offered.
import {z} from 'zod';
import {PERSISTENCE_CODES as C,canonicalJson,persistenceFail} from '../../persistence/contract.js';
import {registrant} from './registrationRepository.js';

const PAID=['checkout.session.completed','checkout.session.async_payment_succeeded'];
const REFUNDS=['charge.refunded','charge.dispute.created','charge.dispute.closed'];
const asked=z.object(registrant).strict();
const missing=()=>persistenceFail(C.NOT_FOUND,'Registration is not open for this event.');
const later=message=>persistenceFail(C.UNAVAILABLE,message);
// The payment page closes ten minutes before the place is given up.
const BEFORE_HOLD_ENDS=600;
// Stripe takes no page that closes in under 30 minutes. The extra half minute is for the request to get there.
const SHORTEST_PAGE=1830;
// Stripe answered and refused, so it made no session. Anything else may have made one.
const REFUSED=['StripeInvalidRequestError','StripeAuthenticationError','StripePermissionError','StripeRateLimitError'];
const NOT_STARTED='Payment could not be started. You have not been charged. Please try again.';

export function createRegistrationService({repository,connector=null,appOrigin}){
 // An overdue payment page may have been paid with the news still on its way, so its place is given away only when
 // the provider says the page closed unpaid.
 async function settle({tenantId,eventId}){
  let freed=false;
  for(const {onlineId,...session} of await repository.stale({tenantId,eventId})){
   try{
    if(await connector.sessionState(session)==='expired')freed=(await repository.abandon({tenantId,onlineId})).released||freed;
   }catch{/* Asked again on the next visit. The place stays held until then. */}
  }
  return freed;
 }
 async function publicPage(slug){
  let page=await repository.publicPage(slug);
  if(!page)return null;
  if(connector&&await settle(page))page=await repository.publicPage(slug);
  if(!page)return null;
  const tickets=connector?page.tickets:page.tickets.filter(t=>t.priceMinor===0);
  return tickets.length?{...page,tickets}:null;
 }
 async function checkout(slug,body){
  const input=asked.safeParse(body);
  if(!input.success)persistenceFail(C.INVALID,'Check your name, email address and ticket.');
  const page=await publicPage(slug);
  if(!page?.tickets.some(t=>t.ticketTypeId===input.data.ticketTypeId))missing();
  let made;
  try{made=await repository.reserve({tenantId:page.tenantId,slug,...input.data});}
  catch(error){if(error.code===C.ISOLATION)missing();throw error;}
  if(made.status==='confirmed')return {status:'confirmed'};
  if(made.status!=='held')persistenceFail(C.CONFLICT,'This registration can no longer be paid.');
  const address=`${appOrigin}/register/${slug}`,expiresAt=Math.floor(Date.parse(made.heldUntil)/1000)-BEFORE_HOLD_ENDS;
  const giveUp=()=>repository.abandon({tenantId:page.tenantId,onlineId:made.onlineId});
  // Too late for a page under this key. Nobody was given an address for one, so the place is free to take again.
  if(expiresAt-Date.now()/1000<SHORTEST_PAGE){
   await giveUp();
   persistenceFail(C.INVALID,NOT_STARTED,{notStarted:true});
  }
  let started;
  try{
   started=await connector.createRegistrationCheckout({onlineId:made.onlineId,account:made.account,amountMinor:made.amountMinor,currency:made.currency,
    title:`${made.title}: ${made.ticketName}`,email:made.email,expiresAt,successUrl:address+'?done=1',cancelUrl:address});
  }catch(error){
   if(error.code!==C.INVALID&&!REFUSED.includes(error.type))throw error;
   await giveUp();
   if(error.code===C.INVALID)throw error;
   persistenceFail(C.INVALID,NOT_STARTED,{notStarted:true});
  }
  const {sessionId,url}=started;
  // Nobody is sent to pay for a session that is not stored.
  await repository.recordSession({tenantId:page.tenantId,onlineId:made.onlineId,sessionId});
  return {url};
 }
 // True when the event was about a registration, so that donations are left alone. Anything else is not ours.
 async function receive({tenantId,event,rawBody}){
  const {registrationId,pending,monthlyId,invoiceId,...facts}=event,{account,objectId,type}=event,paid=PAID.includes(type);
  if(!paid&&!REFUNDS.includes(type))return false;
  let made;
  if(paid){
   if(!registrationId)return false;
   made=await repository.find({tenantId,account,onlineId:registrationId});
  }else{
   made=await repository.find({tenantId,account,objectId});
   if(!made){
    // A refund that overtook the payment event: the charge still names its registration.
    const onlineId=await connector.registrationOf({account,chargeId:objectId});
    if(!onlineId)return false;
    made=await repository.find({tenantId,account,onlineId});
   }
  }
  if(!made)return true;
  if(!made.sessionId)later('The checkout session is not stored yet.');
  // The same news already recorded.
  if(paid&&made.reference)return true;
  let payment={reference:null,paidAt:null};
  // A refund or dispute can overtake the news of its payment, so the payment is read and recorded first.
  if(!made.reference){
   const read=await connector.readRegistrationPayment({sessionId:made.sessionId,onlineId:made.onlineId,account,amountMinor:made.amountMinor,currency:made.currency});
   if(!read.paid)later('The provider does not confirm this payment.');
   payment={reference:read.reference,paidAt:read.paidAt};
   facts.objectId=made.sessionId;
  }
  // What the provider says now, so that the order events arrive in does not matter.
  const {refundedMinor,disputed}=await connector.readRegistrationCharge({account,chargeId:made.reference??payment.reference});
  const {pending_webhooks,...content}=JSON.parse(rawBody);
  await repository.recordEvent({tenantId,onlineId:made.onlineId,event:{eventId:facts.eventId,type,account,objectId:facts.objectId},body:canonicalJson(content),
   outcome:payment.reference?'paid':'review',...payment,refundedMinor,disputed});
  return true;
 }
 return Object.freeze({publicPage,checkout,receive});
}
