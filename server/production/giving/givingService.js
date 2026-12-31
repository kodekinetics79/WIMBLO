// Online giving between the routes, the donation records and the payment provider.
import {PERSISTENCE_CODES as C,canonicalJson,persistenceFail} from '../../persistence/contract.js';

const PAID=['checkout.session.completed','checkout.session.async_payment_succeeded'];
const REVIEW=['charge.refunded','charge.dispute.created'];
const MONTHLY=['customer.subscription.updated','customer.subscription.deleted'];
const missing=()=>persistenceFail(C.NOT_FOUND,'The giving page was not found.');
// The provider sends an event again after an answer like this.
const later=message=>persistenceFail(C.UNAVAILABLE,message);

// The staff queue. It needs no payment provider: donations also come from systems Wimblo does not run.
export function createDonationQueue({repository,createGift}){
 // Staff choose the donor and the designation. The money, date, reference and key come from the stored record, so the same
 // request again returns the same gift and any other request for this donation is refused. The reference of a reported
 // donation says who reported it wherever the gift goes: its page, receipts, reports and the accounting export.
 async function record(auth,donationId,{partyId,designationId}){
  const found=await repository.donationToRecord(auth,donationId),reported=found.status==='reported';
  if(found.status!=='paid'&&!reported)persistenceFail(C.CONFLICT,'Only a paid or reported donation that needs no review can be recorded.');
  const {gift,created}=await createGift({tenantId:auth.tenantId,actorIdentityId:auth.identityId,actorRole:auth.membership.role,auditSession:auth,
   idempotencyKey:'online:'+found.sessionId,partyId,giftDate:found.paidOn,amountCents:found.amountCents,currency:found.currency,
   giftType:'cash',paymentMethod:reported?found.paymentMethod:'credit_card',externalRef:reported?`Reported by ${found.reportedBy}: ${found.reportedId}`:found.reference,
   giftKind:found.monthly?'recurring':undefined,allocations:[{designationId,amountCents:found.amountCents}]});
  return {giftId:gift.giftId,created};
 }
 return Object.freeze({listDonations:repository.listDonations,dismiss:repository.dismissDonation,record});
}

export function createGivingService({repository,connector,appOrigin,offerMonthly=false,registrations=null,onEvent=()=>{},open=async()=>true,accepting=true}){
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

 async function publicPage(slug){
  const page=await repository.publicPage(slug);
  return page&&await open(page.tenantId)?{...page,offerMonthly}:null;
 }
 async function checkout(slug,body){
  const {frequency='once',...input}=body??{},monthly=frequency==='monthly';
  if(!monthly&&frequency!=='once')persistenceFail(C.INVALID,'Choose once or monthly.');
  // Also for a page that was open in a browser when it was turned off.
  if(monthly&&!offerMonthly)persistenceFail(C.INVALID,'Monthly gifts are not offered here now. You have not been charged. Reload the page to give once.',{field:'frequency'});
  const page=await repository.publicPage(slug);
  if(!page||!await open(page.tenantId))missing();
  // PayPal takes fewer currencies than a giving page can have.
  if(connector.takes&&!connector.takes(page.currency))persistenceFail(C.INVALID,'This way of paying does not take the currency of this page.',{field:'payWith'});
  let started;
  // The page may close, or a module go off, after the lookup.
  try{started=await repository[monthly?'reserveMonthly':'reserve']({...input,tenantId:page.tenantId,slug});}
  catch(error){if(error.code===C.ISOLATION)missing();throw error;}
  const address=`${appOrigin}/give/${slug}`;
  if(monthly){
   // Nobody can begin a monthly gift that they could not stop.
   await connector.portalLogin(started);
   // The session is not stored: every charge names its monthly gift.
   const {url}=await connector.createMonthlyCheckout({...started,donorEmail:input.donorEmail.trim(),successUrl:address+'?done=monthly'+(connector.id==='paypal'?'&with=paypal':''),cancelUrl:address});
   return {url};
  }
  const {sessionId,url}=await connector.createCheckout({...started,successUrl:address+'?done=1',cancelUrl:address,returnUrl:address+'/paypal/return'});
  // Nobody is sent to pay for a session that is not stored.
  await repository.recordSession({tenantId:page.tenantId,donationId:started.donationId,sessionId});
  return {url};
 }

 // Where a provider takes the money only when asked (PayPal): the supporter has approved and come back. This marks nothing
 // as paid; only the provider's event does. accepting is false once the operator has switched new gifts off.
 async function capture({tenantId,account,objectId}){
  const donation=await repository.findDonation({tenantId,account,objectId});
  if(!donation)return {taken:false};
  if(donation.status!=='reserved')return {taken:true};
  return accepting&&await open(tenantId)?connector.capture(donation):{taken:false};
 }
 async function complete(slug,orderId){
  const account=await repository.manageAccount(slug),tenantId=account&&await repository.accountTenant(account);
  return tenantId?capture({tenantId,account,objectId:orderId}):{taken:false};
 }

 // Brings the state of a monthly gift up to date with the provider. An event only says that it is time to look, so its age
 // and order do not matter. The version is read before the provider is asked, so a save that lost to another looks again. One
 // that succeeded looks again too: the provider may have changed after it was asked, and the event about that may have come
 // and found nothing to do. It ends only when the provider still says what is stored.
 async function follow({tenantId,account,monthlyId,subscriptionId}){
  for(let tries=0;tries<5;tries++){
   const gift=await repository.findMonthly({tenantId,account,monthlyId});
   if(!gift||gift.state==='stopped'||(gift.subscriptionId??subscriptionId)!==subscriptionId)return gift?.state;
   const state=await connector.monthlyState({account,subscriptionId});
   if(state==='started'||state===gift.state)return gift.state;
   await repository.saveMonthlyState({tenantId,monthlyId,subscriptionId,state,version:gift.version});
  }
  later('The monthly gift is still changing.');
 }
 // The subscription decides once it is known. Before that only the label can tell, and someone can remove or copy a label in Stripe.
 async function giftOf({tenantId,account,subscriptionId,monthlyId}){
  return await repository.findMonthly({tenantId,account,subscriptionId})??(monthlyId?repository.findMonthly({tenantId,account,monthlyId}):null);
 }
 // One invoice of a monthly gift, null for any other, or why the invoice of a known gift does not count.
 async function monthOf({tenantId,account,invoiceId,label=null}){
  const month=await connector.readInvoice({account,invoiceId});
  if(!month)return null;
  const gift=await giftOf({tenantId,account,subscriptionId:month.subscriptionId,monthlyId:month.monthlyId??label});
  if(!gift)return null;
  const reason=(gift.subscriptionId??month.subscriptionId)!==month.subscriptionId?'subscription':gift.currency!==month.currency?'currency':month.taken?null:'nothing_taken';
  return reason?refused({tenantId,invoiceId},reason):{...month,monthlyId:gift.monthlyId};
 }
 // What the log gets, without anything about the supporter.
 const refused=({tenantId,invoiceId},reason)=>({rejected:{tenantId,invoiceId,reason}});
 const reserveMonth=({tenantId,account,invoiceId},{monthlyId,amountMinor})=>repository.reserveCharge({tenantId,account,monthlyId,invoiceId,amountMinor});
 // Stopped only when the provider says so, also when its answer to the request was lost. The caller has already decided
 // that whoever asks may stop this gift.
 async function stopMonthlyFor({tenantId,monthlyId,account,subscriptionId}){
  try{await connector.stopMonthly({account,subscriptionId});}
  catch{/* It may have stopped all the same. */}
  if(await follow({tenantId,account,monthlyId,subscriptionId})!=='stopped')later('The provider did not stop the monthly gift.');
  return {state:'stopped'};
 }
 async function stopMonthly(auth,id){
  const gift=await repository.monthlyToStop(auth,id);
  return gift.state==='stopped'?{state:gift.state}:stopMonthlyFor({...gift,tenantId:auth.tenantId});
 }
 // The address where a supporter stops a monthly gift, or null for an unknown page.
 async function manageLink(slug){
  const account=await repository.manageAccount(slug);
  return account?connector.portalLogin({account}):null;
 }

 // Returning normally tells the provider that it is done with this event. What is returned is for the log.
 async function handle(rawBody,signature,organization){
  let event;
  try{event=await connector.verifyEvent(rawBody,signature);}
  catch(error){
   // A provider that could not be asked has not refused anything.
   if(error?.code===C.UNAVAILABLE)throw error;
   persistenceFail(C.INVALID,'The provider event was refused.');
  }
  const {pending,monthlyId,invoiceId:first,registrationId,also=[],...facts}=event,paid=PAID.includes(event.type),changed=MONTHLY.includes(event.type),{account}=event;
  // A closed dispute matters only to a ticket: a donation under review stays with staff.
  const closed=event.type==='charge.dispute.closed';
  // For a supporter who approved and never came back to the page.
  const approved=event.type==='checkout.order.approved'&&Boolean(connector.capture);
  if(pending||!paid&&!changed&&!closed&&!approved&&event.type!=='invoice.paid'&&!REVIEW.includes(event.type))return;
  const tenantId=await repository.accountTenant(account);
  if(!tenantId)return;
  organization(tenantId);
  // Ticket money is not a gift.
  if(await registrations?.receive({tenantId,event,rawBody})||registrationId||closed)return;
  if(approved)return void await capture({tenantId,account,objectId:event.objectId});
  // pending_webhooks counts deliveries still to be made, so it differs between copies of one event.
  const save=(outcome,payment={reference:null,paidAt:null},about=facts)=>{
   const {pending_webhooks,...content}=JSON.parse(rawBody);
   return repository.recordEvent({tenantId,event:about,body:canonicalJson(content),outcome,...payment});
  };
  if(changed){
   const at={tenantId,account,subscriptionId:event.objectId},gift=await giftOf({...at,monthlyId});
   return gift?void await follow({...at,monthlyId:gift.monthlyId}):undefined;
  }
  // The first month is announced twice, by the checkout and by its invoice. Both lead to the invoice, and an invoice has one donation.
  if(event.type==='invoice.paid'||paid&&monthlyId){
   const invoiceId=paid?first:event.objectId;
   if(!invoiceId)later('The provider has not named the invoice yet.');
   const at={tenantId,account,invoiceId},month=await monthOf({...at,label:monthlyId});
   if(!month||month.rejected)return month?.rejected;
   // The money first: a state that cannot be read must not hold it up.
   const known=await repository.findDonation({tenantId,account,objectId:invoiceId});
   if(!known||known.status==='reserved'){
    const charge=await connector.readCharge({account,invoiceId,amountMinor:month.amountMinor,currency:month.currency});
    if(!charge)return refused(at,'paid_by_hand').rejected;
    if(!charge.paid)later('The provider does not confirm this payment.');
    await reserveMonth(at,month);
    facts.objectId=invoiceId;
    await save('paid',{reference:charge.reference,paidAt:charge.paidAt});
   }
   return void await follow({...at,monthlyId:month.monthlyId,subscriptionId:month.subscriptionId});
  }
  // One event may be about several payments (a dispute). Each has its own event ID, so each is recorded once.
  const mark=async about=>{
   const {objectId}=about;
   let donation=await repository.findDonation({tenantId,account,objectId});
   if(!donation){
    const donationId=await connector.donationOf({account,objectId});
    if(donationId)donation=await repository.findDonation({tenantId,account,donationId});
    if(!donation&&!paid){
     // A refund that overtook the news of its month.
     const at={tenantId,account,invoiceId:await connector.invoiceOf({account,chargeId:objectId})},month=at.invoiceId&&await monthOf(at);
     if(month?.rejected)return month.rejected;
     if(month)donation=await reserveMonth(at,month);
    }
    // Money given back that Wimblo cannot place is for the log: someone has to look.
    if(!donation)return paid?undefined:{tenantId,invoiceId:objectId,reason:event.type==='charge.dispute.created'?'unmatched_dispute':'unmatched_refund'};
    if(!donation.sessionId)later('The checkout session is not stored yet.');
    if(paid)return;
    // A refund that overtook the payment event: the donation is known by its session until it has a charge.
    about={...about,objectId:donation.sessionId};
   }
   if(!paid)return void await save('review',undefined,about);
   // Already recorded, or already with staff.
   if(donation.status!=='reserved')return;
   const payment=await connector.readPayment(donation);
   if(!payment.paid)later('The provider does not confirm this payment.');
   await save('paid',{reference:payment.reference,paidAt:payment.paidAt},about);
  };
  let unplaced;
  for(const [index,objectId] of [event.objectId,...also].entries()){
   const result=await mark(index?{...facts,eventId:`${facts.eventId}_${index+1}`,objectId}:facts);
   unplaced??=result;
  }
  return unplaced;
 }
 // The organization is told once its event is handled, so what follows from it can start at once.
 async function receive(rawBody,signature){
  let tenantId=null;
  try{return await handle(rawBody,signature,id=>{tenantId=id;});}
  finally{if(tenantId)onEvent(tenantId);}
 }
 const {createPage,updatePage}=repository;
 return Object.freeze({startOnboarding,accountStatus,createPage,updatePage,listPages,publicPage,checkout,receive,
  listMonthly:repository.listMonthly,stopMonthly,stopMonthlyFor,manageLink,complete});
}
