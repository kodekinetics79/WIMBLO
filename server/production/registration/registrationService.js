// Public event registration between the routes, the records and the payment provider. Without a connector only free
// tickets are offered. With email set up, a free place waits for the link sent to the registrant: otherwise anyone could
// fill an event with made-up addresses. Without email there is nothing to send, so a free place is confirmed at once.
import {createHash,randomBytes} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES as C,canonicalJson,persistenceFail} from '../../persistence/contract.js';
import {registrant} from './registrationRepository.js';

const PAID=['checkout.session.completed','checkout.session.async_payment_succeeded'];
const REFUNDS=['charge.refunded','charge.dispute.created','charge.dispute.closed'];
const asked=z.object(registrant).strict();
const link=z.object({token:z.string().regex(/^[A-Za-z0-9_-]{43}$/)}).strict();
const sha256=value=>createHash('sha256').update(value).digest('hex');
const missing=()=>persistenceFail(C.NOT_FOUND,'Registration is not open for this event.');
const later=message=>persistenceFail(C.UNAVAILABLE,message);
// The payment page closes ten minutes before the place is given up.
const BEFORE_HOLD_ENDS=600;
// Stripe takes no page that closes in under 30 minutes. The extra half minute is for the request to get there.
const SHORTEST_PAGE=1830;
// Stripe answered and refused, so it made no session. Anything else may have made one.
const REFUSED=['StripeInvalidRequestError','StripeAuthenticationError','StripePermissionError','StripeRateLimitError'];
const NOT_STARTED='Payment could not be started. You have not been charged. Please try again.';
const NOT_SENT='We could not send the email to confirm your place. Please check your address and try again.';
const LINK_OVER='The link we sent for this place has ended. Please register again.';
// How long one event is left alone after the provider fails to answer about it.
const REST=60_000;

export function createRegistrationService({repository,connector=null,deliverLink=null,appOrigin,settleMs=4000,now=Date.now,open=async()=>true}){
 // One round per event at a time, and none for a while after a failed one.
 const rounds=new Map(),resting=new Map();
 // What the provider says of the charge now, so that the order news arrives in does not matter.
 async function record(made,{tenantId,event,content,reference,paidAt}){
  const {refundedMinor,disputed}=await connector.readRegistrationCharge({account:made.account,chargeId:made.reference??reference});
  await repository.recordEvent({tenantId,onlineId:made.onlineId,event,body:canonicalJson(content),outcome:reference?'paid':'review',reference,paidAt,refundedMinor,disputed});
 }
 const paymentOf=made=>connector.readRegistrationPayment({sessionId:made.sessionId,onlineId:made.onlineId,account:made.account,amountMinor:made.amountMinor,currency:made.currency});
 // The news of a payment never came: it is read from the provider and recorded as its event would be. The event that
 // arrives afterwards, or a second reading, finds it recorded. True when the payment is on record.
 async function recover({tenantId,account,onlineId}){
  const made=await repository.find({tenantId,account,onlineId});
  if(!made?.sessionId)return false;
  if(made.reference)return true;
  const {paid,reference,paidAt}=await paymentOf(made);
  if(!paid)return false;
  const {sessionId}=made;
  await record(made,{tenantId,event:{eventId:'read_'+sessionId,type:'wimblo.session.read',account,objectId:sessionId},content:{sessionId,reference,paidAt},reference,paidAt});
  return true;
 }
 // An overdue payment page may have been paid with the news still on its way, so its place is given away only when
 // the provider says the page closed unpaid.
 async function round({tenantId,eventId},key){
  let changed=false;
  try{
   for(const {onlineId,...session} of await repository.stale({tenantId,eventId})){
    const state=await connector.sessionState(session);
    if(state==='expired')changed=(await repository.abandon({tenantId,onlineId})).released||changed;
    else if(state==='complete')changed=await recover({tenantId,account:session.account,onlineId})||changed;
   }
  }catch{resting.set(key,now()+REST);/* The places stay held until it can be asked again. */}
  return changed;
 }
 // Asked for by whoever looks at the event. Nobody waits long: a slow round goes on by itself.
 function settle({tenantId,eventId}){
  const key=tenantId+'/'+eventId;
  if(!connector||resting.get(key)>now())return Promise.resolve(false);
  if(!rounds.has(key))rounds.set(key,round({tenantId,eventId},key).finally(()=>rounds.delete(key)));
  let timer;
  return Promise.race([rounds.get(key),new Promise(done=>{timer=setTimeout(done,settleMs,false);})]).finally(()=>clearTimeout(timer));
 }
 async function publicPage(slug){
  let page=await repository.publicPage(slug);
  if(!page||!await open(page.tenantId))return null;
  if(await settle(page))page=await repository.publicPage(slug);
  if(!page)return null;
  const tickets=connector?page.tickets:page.tickets.filter(t=>t.priceMinor===0);
  return tickets.length?{...page,tickets,confirmsByEmail:deliverLink!==null}:null;
 }
 const takesPayment=async(slug,body)=>Boolean(connector)&&
  ((await repository.publicPage(slug))?.tickets.find(t=>t.ticketTypeId===body?.ticketTypeId)?.priceMinor??0)>0;
 async function checkout(slug,body){
  const input=asked.safeParse(body);
  if(!input.success)persistenceFail(C.INVALID,'Check your name, email address and ticket.');
  const page=await publicPage(slug);
  if(!page?.tickets.some(t=>t.ticketTypeId===input.data.ticketTypeId))missing();
  let made;
  const token=deliverLink?randomBytes(32).toString('base64url'):null;
  try{made=await repository.reserve({tenantId:page.tenantId,slug,...input.data,...(token?{confirmationSha256:sha256(token)}:{})});}
  catch(error){if(error.code===C.ISOLATION)missing();throw error;}
  if(made.status==='confirmed')return {status:'confirmed'};
  if(made.status!=='held')persistenceFail(C.CONFLICT,'This registration can no longer be paid.');
  if(made.amountMinor===0){
   if(Date.parse(made.heldUntil)<=now())persistenceFail(C.INVALID,LINK_OVER,{notStarted:true});
   // Only the first answer to this request knows the secret, so a repeated one sends nothing.
   if(!made.replayed)try{await deliverLink({email:made.email,token,eventName:made.title,slug});}
   catch{
    await repository.abandon({tenantId:page.tenantId,onlineId:made.onlineId});
    persistenceFail(C.INVALID,NOT_SENT,{notStarted:true});
   }
   return {status:'check_email'};
  }
  const address=`${appOrigin}/register/${slug}`,expiresAt=Math.floor(Date.parse(made.heldUntil)/1000)-BEFORE_HOLD_ENDS;
  const giveUp=()=>repository.abandon({tenantId:page.tenantId,onlineId:made.onlineId});
  // Sent again after the page was made: the same page, while it can still be paid.
  if(made.sessionId){
   const url=await connector.openPage({sessionId:made.sessionId,account:made.account});
   if(url)return {url};
   persistenceFail(C.CONFLICT,'This registration can no longer be paid.');
  }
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
 // Every link that cannot be used gets the same answer.
 async function confirm(slug,body){
  const input=link.safeParse(body),page=input.success?await repository.publicPage(slug):null;
  if(!page||!await open(page.tenantId))return {confirmed:false};
  return repository.confirm({tenantId:page.tenantId,slug,confirmationSha256:sha256(input.data.token)});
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
   const read=await paymentOf(made);
   if(!read.paid)later('The provider does not confirm this payment.');
   payment={reference:read.reference,paidAt:read.paidAt};
   facts.objectId=made.sessionId;
  }
  const {pending_webhooks,...content}=JSON.parse(rawBody);
  await record(made,{tenantId,event:{eventId:facts.eventId,type,account,objectId:facts.objectId},content,...payment});
  return true;
 }
 return Object.freeze({publicPage,takesPayment,checkout,confirm,receive,settle,recover});
}
