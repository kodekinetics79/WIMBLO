// Online giving between the routes, the donation records and the payment provider.
import {PERSISTENCE_CODES as C,canonicalJson,persistenceFail} from '../../persistence/contract.js';

const PAID=['checkout.session.completed','checkout.session.async_payment_succeeded'];
const REVIEW=['charge.refunded','charge.dispute.created'];
const MONTHLY=['customer.subscription.updated','customer.subscription.deleted'];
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
   giftType:'cash',paymentMethod:'credit_card',externalRef:found.reference,giftKind:found.monthly?'recurring':undefined,allocations:[{designationId,amountCents:found.amountCents}]});
  return {giftId:gift.giftId,created};
 }

 async function checkout(slug,body){
  const {frequency='once',...input}=body??{},monthly=frequency==='monthly';
  if(!monthly&&frequency!=='once')persistenceFail(C.INVALID,'Choose once or monthly.');
  const page=await repository.publicPage(slug);
  if(!page)missing();
  let started;
  // The page may close, or a module go off, after the lookup.
  try{started=await repository[monthly?'reserveMonthly':'reserve']({...input,tenantId:page.tenantId,slug});}
  catch(error){if(error.code===C.ISOLATION)missing();throw error;}
  const address=`${appOrigin}/give/${slug}`;
  if(monthly){
   // Nobody can begin a monthly gift that they could not stop.
   await connector.portalLogin(started);
   // The session is not stored: every charge names its monthly gift.
   const {url}=await connector.createMonthlyCheckout({...started,donorEmail:input.donorEmail.trim(),successUrl:address+'?done=monthly',cancelUrl:address});
   return {url};
  }
  const {sessionId,url}=await connector.createCheckout({...started,successUrl:address+'?done=1',cancelUrl:address});
  // Nobody is sent to pay for a session that is not stored.
  await repository.recordSession({tenantId:page.tenantId,donationId:started.donationId,sessionId});
  return {url};
 }

 // Brings the state of a monthly gift up to date with the provider. An event only says that it is time to look, so its age
 // and order do not matter. The version is read before the provider is asked: a save that lost to another looks again.
 async function follow({tenantId,account,monthlyId,subscriptionId}){
  for(let tries=0;tries<3;tries++){
   const gift=await repository.findMonthly({tenantId,account,monthlyId});
   if(!gift||gift.state==='stopped'||(gift.subscriptionId??subscriptionId)!==subscriptionId)return gift?.state;
   const state=await connector.monthlyState({account,monthlyId,subscriptionId});
   if(state==='started'||state===gift.state)return gift.state;
   if(await repository.saveMonthlyState({tenantId,monthlyId,subscriptionId,state,version:gift.version}))return state;
  }
  later('The monthly gift is still changing.');
 }
 // One invoice of a monthly gift, or null for any other: another subscription can carry a copy of our label.
 async function monthOf({tenantId,account,invoiceId}){
  const month=await connector.readInvoice({account,invoiceId}),gift=month&&await repository.findMonthly({tenantId,account,monthlyId:month.monthlyId});
  return gift&&(gift.subscriptionId??month.subscriptionId)===month.subscriptionId&&gift.currency===month.currency?month:null;
 }
 const reserveMonth=({tenantId,account,invoiceId},{monthlyId,amountMinor})=>repository.reserveCharge({tenantId,account,monthlyId,invoiceId,amountMinor});
 // Stopped only when the provider says so, also when its answer to the request was lost.
 async function stopMonthly(auth,id){
  const {monthlyId,account,subscriptionId,state}=await repository.monthlyToStop(auth,id);
  if(state==='stopped')return {state};
  try{await connector.stopMonthly({account,subscriptionId});}
  catch{/* It may have stopped all the same. */}
  if(await follow({tenantId:auth.tenantId,account,monthlyId,subscriptionId})!=='stopped')later('The provider did not stop the monthly gift.');
  return {state:'stopped'};
 }
 // The address where a supporter stops a monthly gift, or null for an unknown page.
 async function manageLink(slug){
  const account=await repository.manageAccount(slug);
  return account?connector.portalLogin({account}):null;
 }

 // Returning normally tells the provider that it is done with this event.
 async function receive(rawBody,signature){
  let event;
  try{event=connector.verifyEvent(rawBody,signature);}
  catch{persistenceFail(C.INVALID,'The provider event was refused.');}
  const {pending,monthlyId,...facts}=event,paid=PAID.includes(event.type),{account}=event;
  if(pending||!paid&&event.type!=='invoice.paid'&&!(monthlyId&&MONTHLY.includes(event.type))&&!REVIEW.includes(event.type))return;
  const tenantId=await repository.accountTenant(account);
  if(!tenantId)return;
  // pending_webhooks counts deliveries still to be made, so it differs between copies of one event.
  const save=(outcome,payment={reference:null,paidAt:null})=>{
   const {pending_webhooks,...content}=JSON.parse(rawBody);
   return repository.recordEvent({tenantId,event:facts,body:canonicalJson(content),outcome,...payment});
  };
  if(monthlyId)return void await follow({tenantId,account,monthlyId,subscriptionId:event.objectId});
  if(event.type==='invoice.paid'){
   const at={tenantId,account,invoiceId:event.objectId},month=await monthOf(at);
   if(!month)return;
   // The money first: a state that cannot be read must not hold it up.
   const known=await repository.findDonation({tenantId,account,objectId:event.objectId});
   if(!known||known.status==='reserved'){
    if(!month.paid)later('The provider does not confirm this payment.');
    await reserveMonth(at,month);
    await save('paid',{reference:month.reference,paidAt:month.paidAt});
   }
   return void await follow({...at,monthlyId:month.monthlyId,subscriptionId:month.subscriptionId});
  }
  let donation=await repository.findDonation({tenantId,account,objectId:event.objectId});
  if(!donation){
   const donationId=await connector.donationOf({account,objectId:event.objectId});
   if(donationId)donation=await repository.findDonation({tenantId,account,donationId});
   else if(!paid){
    // A refund that overtook the news of its month.
    const at={tenantId,account,invoiceId:await connector.invoiceOf({account,chargeId:event.objectId})},month=at.invoiceId&&await monthOf(at);
    if(month)donation=await reserveMonth(at,month);
   }
   if(!donation)return;
   if(!donation.sessionId)later('The checkout session is not stored yet.');
   if(paid)return;
   // A refund that overtook the payment event: the donation is known by its session until it has a charge.
   facts.objectId=donation.sessionId;
  }
  if(paid){
   // Already recorded, or already with staff.
   if(donation.status!=='reserved')return;
   const payment=await connector.readPayment(donation);
   if(!payment.paid)later('The provider does not confirm this payment.');
   return void await save('paid',{reference:payment.reference,paidAt:payment.paidAt});
  }
  await save('review');
 }
 const {createPage,updatePage,publicPage}=repository;
 return Object.freeze({startOnboarding,accountStatus,createPage,updatePage,listPages,listDonations:repository.listDonations,record,publicPage,checkout,receive,
  listMonthly:repository.listMonthly,stopMonthly,manageLink});
}
