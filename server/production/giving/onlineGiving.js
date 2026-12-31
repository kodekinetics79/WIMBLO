// Online giving with more than one provider: card payments through Stripe, and PayPal with the charity's own app. Each
// provider keeps its own givingService; this chooses which one a request is for. Pages and what staff see are shared.
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../../persistence/contract.js';
import {createGivingRepository} from './givingRepository.js';
import {createGivingService} from './givingService.js';
import {createPayPalConnector,openSecret,paypalAccount,sealSecret} from './paypalConnector.js';

const keys=z.object({clientId:z.string().trim().min(10).max(200).regex(/^[\w-]+$/),clientSecret:z.string().trim().min(10).max(200).regex(/^[\w-]+$/)}).strict();
const later=()=>persistenceFail(C.UNAVAILABLE,'This payment provider is not available here now.');
const missing=()=>persistenceFail(C.NOT_FOUND,'The giving page was not found.');
const none=()=>persistenceFail(C.NOT_FOUND,'PayPal is not used here.');

// PayPal from its parts. secretKey seals the charities' client secrets; fetch is replaced in tests. accepting is the
// operator's switch for new gifts: without it the webhook, stopping and managing what is already there go on.
export function createPayPalGiving({tenantPool,moduleService,auditService,appOrigin,secretKey,offerMonthly,onEvent,open,fetch,accepting=true}){
 const repository=createGivingRepository({tenantPool,moduleService,auditService,provider:'paypal'});
 const connector=createPayPalConnector({fetch,credentials:async tenantId=>{
  const app=await repository.paypalCredentials(tenantId);
  return app?.client_secret_sealed?{clientId:app.client_id,clientSecret:openSecret(secretKey,tenantId,app.client_secret_sealed),webhookId:app.webhook_id}:null;
 }});
 return {repository,connector,service:createGivingService({repository,connector,appOrigin,offerMonthly,onEvent,open,accepting}),secretKey,accepting};
}

export function createOnlineGiving({records,stripe=null,paypal=null,appOrigin,offerMonthly=false,open=async()=>true}){
 // stripe and paypal are {service,repository}.
 const sides={stripe,paypal},side=provider=>sides[provider]??later();
 const webhookUrl=tenantId=>`${appOrigin}/api/give/paypal/webhook/${paypalAccount(tenantId)}`;
 const accepting=Boolean(paypal)&&paypal.accepting!==false;

 async function paypalStatus(auth){
  const app=await side('paypal').repository.paypalApp(auth);
  if(!app&&!accepting)none();
  return {accepting,connected:Boolean(app),ready:Boolean(app?.client_secret_sealed),clientIdEnding:app?app.client_id.slice(-6):null,webhookUrl:webhookUrl(auth.tenantId)};
 }
 // The keys are tried with PayPal and the address it reports to is registered before anything is saved. The secret is never
 // sent back.
 async function connectPayPal(auth,body){
  const {repository,connector,secretKey}=side('paypal'),input=keys.safeParse(body);
  if(!input.success)persistenceFail(C.INVALID,'Enter the client ID and secret of the organization’s PayPal app.',{field:'clientId'});
  // Keys of an app already in use can still be entered again: its monthly gifts and refunds are read with them.
  if(!accepting&&!await repository.paypalApp(auth))persistenceFail(C.INVALID,'PayPal is not offered here for new gifts.',{field:'clientId'});
  // Nobody who may not save it gets PayPal called for them.
  await repository.connectedAccount(auth);
  const {clientId,clientSecret}=input.data;
  let registered;
  try{registered=await connector.register({clientId,clientSecret,url:webhookUrl(auth.tenantId)});}
  catch(error){
   // Keys or an address that PayPal would not take are said as such.
   if(error.code===C.INVALID)throw error;
   persistenceFail(C.UNAVAILABLE,'PayPal did not answer. Nothing was saved.');
  }
  await repository.savePayPalApp(auth,{account:paypalAccount(auth.tenantId),clientId,sealed:sealSecret(secretKey,auth.tenantId,clientSecret),webhookId:registered.webhookId});
  return paypalStatus(auth);
 }
 async function disconnectPayPal(auth){
  await side('paypal').repository.disconnectPayPal(auth);
  return paypalStatus(auth);
 }
 // With neither Stripe nor PayPal offered to this workspace, giving answers as it does where it was never set up.
 async function accountStatus(auth){
  if(stripe)return stripe.service.accountStatus(auth);
  if(!accepting&&!await paypal?.repository.paypalApp(auth))none();
  return {connected:false,onboarding:null,available:false};
 }

 async function publicPage(slug){
  const page=await records.publicPage(slug);
  if(!page||!await open(page.tenantId))return null;
  const connected=await records.connectedProviders(page.tenantId);
  const providers=['stripe','paypal'].filter(name=>sides[name]&&connected.includes(name)&&(name!=='paypal'||accepting&&paypal.connector.takes(page.currency)));
  return providers.length?{...page,offerMonthly,providers}:null;
 }
 async function checkout(slug,body){
  const {payWith,...input}=body??{};
  if(![undefined,'card','paypal'].includes(payWith))persistenceFail(C.INVALID,'Choose card or PayPal.',{field:'payWith'});
  const page=await publicPage(slug);
  if(!page)missing();
  const provider=payWith===undefined?page.providers[0]:payWith==='card'?'stripe':'paypal';
  if(!page.providers.includes(provider))persistenceFail(C.INVALID,'That way of paying is not offered here now. Reload the page.',{field:'payWith'});
  return sides[provider].service.checkout(slug,input);
 }

 // Which providers a supporter may have a monthly gift with on this page, and where each one is managed.
 async function manageProviders(slug){
  const found=[];
  for(const name of ['stripe','paypal'])if(sides[name]&&await sides[name].repository.manageAccount(slug))found.push(name);
  return found;
 }
 const manageLink=(slug,provider)=>side(provider).service.manageLink(slug);

 const stopMonthlyFor=gift=>side(gift.provider??'stripe').service.stopMonthlyFor(gift);
 async function stopMonthly(auth,id){
  const gift=await records.monthlyToStop(auth,id);
  return gift.state==='stopped'?{state:gift.state}:stopMonthlyFor({...gift,tenantId:auth.tenantId});
 }

 return Object.freeze({
  startOnboarding:auth=>side('stripe').service.startOnboarding(auth),
  accountStatus,
  createPage:records.createPage,updatePage:records.updatePage,
  listPages:async auth=>(await records.listPages(auth)).map(page=>({...page,url:`${appOrigin}/give/${page.slug}`})),
  listMonthly:records.listMonthly,publicPage,checkout,manageProviders,manageLink,stopMonthly,stopMonthlyFor,
  receive:(rawBody,signature)=>side('stripe').service.receive(rawBody,signature),
  ...(paypal?{paypalStatus,connectPayPal,disconnectPayPal,
   receivePayPal:(rawBody,account,headers)=>paypal.service.receive(rawBody,{account,headers}),
   completePayPal:(slug,orderId)=>paypal.service.complete(slug,orderId)}:{})
 });
}
