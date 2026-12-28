// Public event registration between the routes, the records and the payment provider. Without a connector only free
// tickets are offered.
import {z} from 'zod';
import {PERSISTENCE_CODES as C,canonicalJson,persistenceFail} from '../../persistence/contract.js';
import {registrant} from './registrationRepository.js';

const PAID=['checkout.session.completed','checkout.session.async_payment_succeeded'];
const REVIEW=['charge.refunded','charge.dispute.created'];
const asked=z.object(registrant).strict();
const missing=()=>persistenceFail(C.NOT_FOUND,'Registration is not open for this event.');
const later=message=>persistenceFail(C.UNAVAILABLE,message);
// The payment page closes ten minutes before the place is given up.
const BEFORE_HOLD_ENDS=600;

export function createRegistrationService({repository,connector=null,appOrigin}){
 async function publicPage(slug){
  const page=await repository.publicPage(slug);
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
  if(made.status!=='held'||Date.parse(made.heldUntil)<=Date.now()&&made.replayed)persistenceFail(C.CONFLICT,'This registration can no longer be paid.');
  const address=`${appOrigin}/register/${slug}`;
  const {sessionId,url}=await connector.createRegistrationCheckout({onlineId:made.onlineId,account:made.account,amountMinor:made.amountMinor,currency:made.currency,
   title:`${made.title}: ${made.ticketName}`,email:made.email,expiresAt:Math.floor(Date.parse(made.heldUntil)/1000)-BEFORE_HOLD_ENDS,successUrl:address+'?done=1',cancelUrl:address});
  // Nobody is sent to pay for a session that is not stored.
  await repository.recordSession({tenantId:page.tenantId,onlineId:made.onlineId,sessionId});
  return {url};
 }
 // True when the event was about a registration, so that donations are left alone. Anything else is not ours.
 async function receive({tenantId,event,rawBody}){
  const {registrationId,pending,monthlyId,invoiceId,...facts}=event,{account,objectId,type}=event,paid=PAID.includes(type);
  if(!paid&&!REVIEW.includes(type))return false;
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
  const save=(outcome,payment={reference:null,paidAt:null})=>{
   const {pending_webhooks,...content}=JSON.parse(rawBody);
   return repository.recordEvent({tenantId,onlineId:made.onlineId,event:{eventId:facts.eventId,type,account,objectId:facts.objectId},body:canonicalJson(content),outcome,...payment});
  };
  if(!paid){
   if(!made.reference)facts.objectId=made.sessionId;
   await save('review');
   return true;
  }
  // Already recorded, or already with staff.
  if(made.reference||made.status==='review')return true;
  const payment=await connector.readRegistrationPayment({sessionId:made.sessionId,onlineId:made.onlineId,account,amountMinor:made.amountMinor,currency:made.currency});
  if(!payment.paid)later('The provider does not confirm this payment.');
  facts.objectId=made.sessionId;
  await save('paid',{reference:payment.reference,paidAt:payment.paidAt});
  return true;
 }
 return Object.freeze({publicPage,checkout,receive});
}
