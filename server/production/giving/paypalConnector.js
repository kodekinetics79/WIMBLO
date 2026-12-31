// PayPal with the charity's own REST app: every call is made with the charity's own credentials, so the money is taken on
// its own account and Wimblo never holds it. Sandbox only: the address below is the only one that is ever called.
// PayPal's events are translated into the ones givingService already follows.
import {createCipheriv,createDecipheriv,createHash,createHmac,randomBytes} from 'node:crypto';
import {PERSISTENCE_CODES as C,PersistenceError,persistenceFail} from '../../persistence/contract.js';

const API='https://api-m.sandbox.paypal.com';
const SITE='https://www.sandbox.paypal.com/';
const AUTOPAY=SITE+'myaccount/autopay/';
const UUID=/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ID=/^[\w-]{1,255}$/;
const uuidOf=value=>UUID.test(value??'')?value.toLowerCase():null;
const idOf=value=>ID.test(value??'')?value:null;
const unpaid=Object.freeze({paid:false,reference:null,paidAt:null});
// The currencies PayPal takes that have two decimals, which is what a giving page works in.
const CURRENCIES=new Set(['AUD','BRL','CAD','CHF','CNY','CZK','DKK','EUR','GBP','HKD','ILS','MXN','MYR','NOK','NZD','PHP','PLN','SEK','SGD','THB','USD']);
const EVENTS=['CHECKOUT.ORDER.APPROVED','PAYMENT.CAPTURE.COMPLETED','PAYMENT.CAPTURE.REFUNDED','PAYMENT.CAPTURE.REVERSED',
 'PAYMENT.SALE.COMPLETED','PAYMENT.SALE.REFUNDED','PAYMENT.SALE.REVERSED','CUSTOMER.DISPUTE.CREATED','BILLING.SUBSCRIPTION.ACTIVATED',
 'BILLING.SUBSCRIPTION.UPDATED','BILLING.SUBSCRIPTION.RE-ACTIVATED','BILLING.SUBSCRIPTION.CANCELLED','BILLING.SUBSCRIPTION.SUSPENDED',
 'BILLING.SUBSCRIPTION.EXPIRED','BILLING.SUBSCRIPTION.PAYMENT.FAILED'];
const decimal=minor=>`${Math.floor(minor/100)}.${String(minor%100).padStart(2,'0')}`;
const minorOf=value=>{
 const match=/^(\d{1,12})(?:\.(\d{1,2}))?$/.exec(value??'');
 return match?Number(match[1])*100+Number((match[2]??'').padEnd(2,'0')):null;
};
const matches=(amount,value,currency,field='value')=>minorOf(amount?.[field])===value&&(amount.currency_code??amount.currency)===currency;
// A failure at PayPal is one Wimblo reports as unavailable: PayPal's own status must never become Wimblo's answer.
const unavailable=(message,more)=>Object.assign(new PersistenceError(C.UNAVAILABLE,message),more);
const seconds=at=>{const value=Math.floor(Date.parse(at)/1000);return Number.isInteger(value)&&value>0?value:null;};

// One PayPal account of a workspace. It is fixed by the workspace, so a webhook address can be made before anything is saved.
export const paypalAccount=tenantId=>'pp_'+tenantId.replaceAll('-','').toLowerCase();
export const tenantOfAccount=account=>{
 const match=/^pp_([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/.exec(account??'');
 return match?match.slice(1).join('-'):null;
};

// The client secret at rest: AES-256-GCM under a key derived from the installation's encryption key, bound to the workspace.
const sealKey=key=>createHmac('sha256',key).update('wimblo:paypal-credentials').digest();
export function sealSecret(key,tenantId,secret){
 const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',sealKey(key),iv);
 cipher.setAAD(Buffer.from(tenantId));
 const sealed=Buffer.concat([cipher.update(secret,'utf8'),cipher.final()]);
 return [iv,cipher.getAuthTag(),sealed].map(part=>part.toString('base64url')).join('.');
}
export function openSecret(key,tenantId,value){
 const [iv,tag,sealed]=String(value).split('.').map(part=>Buffer.from(part,'base64url'));
 const decipher=createDecipheriv('aes-256-gcm',sealKey(key),iv,{authTagLength:16});
 decipher.setAAD(Buffer.from(tenantId));decipher.setAuthTag(tag);
 return Buffer.concat([decipher.update(sealed),decipher.final()]).toString('utf8');
}

// credentials(tenantId) gives {clientId,clientSecret,webhookId} of a workspace, or null.
export function createPayPalConnector({credentials,fetch:send=globalThis.fetch}){
 const tokens=new Map();
 async function request(url,options){
  let response,text;
  try{
   response=await send(API+url,{...options,redirect:'error',signal:AbortSignal.timeout(15000)});
   text=await response.text();
  }catch(cause){throw unavailable('PayPal did not answer.',{cause});}
  let body=null;
  try{body=text?JSON.parse(text):null;}catch{/* Kept null: the status says what happened. */}
  return {status:response.status,ok:response.ok,body};
 }
 const issueOf=body=>body?.details?.[0]?.issue??body?.name??null;
 const refused=(url,{status,body})=>unavailable(`PayPal refused ${url.split('?')[0]} with ${status}`,{providerStatus:status,issue:issueOf(body)});
 async function tokenFor(clientId,clientSecret,fresh=false){
  const key=createHash('sha256').update(clientId+':'+clientSecret).digest('hex'),held=tokens.get(key);
  if(!fresh&&held&&held.until>Date.now())return held.token;
  const url='/v1/oauth2/token',found=await request(url,{method:'POST',body:'grant_type=client_credentials',
   headers:{Authorization:'Basic '+Buffer.from(clientId+':'+clientSecret).toString('base64'),'Content-Type':'application/x-www-form-urlencoded'}});
  if(!found.ok||!found.body?.access_token)throw refused(url,found);
  tokens.set(key,{token:found.body.access_token,until:Date.now()+Math.max(0,(found.body.expires_in??0)-60)*1000});
  return found.body.access_token;
 }
 async function appOf(account){
  const tenantId=tenantOfAccount(account),app=tenantId&&await credentials(tenantId);
  if(!app?.clientSecret)throw new Error('PayPal is not connected for this workspace');
  return app;
 }
 // A call as one charity. allow lists the statuses that are an answer rather than a failure.
 async function as(app,url,{method='GET',body,raw,requestId,allow=[]}={}){
  const attempt=async fresh=>request(url,{method,headers:{Authorization:'Bearer '+await tokenFor(app.clientId,app.clientSecret,fresh),'Content-Type':'application/json',
   Prefer:'return=representation',...(requestId?{'PayPal-Request-Id':requestId}:{})},body:raw??(body===undefined?undefined:JSON.stringify(body))});
  let found=await attempt(false);
  // PayPal can stop taking a token before it runs out, after keys or permissions change.
  if(found.status===401||found.status===403)found=await attempt(true);
  if(!found.ok&&!allow.includes(found.status))throw refused(url,found);
  return found;
 }
 const call=async(account,url,options)=>as(await appOf(account),url,options);
 const find=async(account,url)=>{const found=await call(account,url,{allow:[404]});return found.ok?found.body:null;};
 const orderPath=id=>{if(!idOf(id))throw new Error('Unexpected PayPal reference');return '/v2/checkout/orders/'+id;};
 const salePath=id=>{if(!idOf(id))throw new Error('Unexpected PayPal reference');return '/v1/payments/sale/'+id;};
 const subscriptionPath=id=>{if(!idOf(id))throw new Error('Unexpected PayPal reference');return '/v1/billing/subscriptions/'+id;};
 const approval=(body,rel)=>{
  const url=body?.links?.find(link=>link.rel===rel)?.href;
  if(!String(url).startsWith(SITE))throw unavailable('Unexpected PayPal approval address');
  return url;
 };

 // The order of a donation, with what it says checked against what Wimblo stored.
 async function orderOf({sessionId,donationId,account,amountMinor,currency}){
  const {body}=await call(account,orderPath(sessionId)),unit=body?.purchase_units?.[0];
  if(body?.id!==sessionId||body.purchase_units.length!==1||unit.custom_id!==donationId||!matches(unit.amount,amountMinor,currency))return null;
  return {status:body.status,capture:unit.payments?.captures?.[0]??null};
 }

 // Which of PayPal's events this is, in the words givingService knows. Anything unknown is left alone.
 function translate(type,resource){
  const up=()=>idOf(resource.links?.find(link=>link.rel==='up')?.href?.split('/').pop());
  // A reversed sale does not always name it in sale_id. A link may; otherwise the ID is the sale or its refund (invoiceOf).
  const sale=()=>idOf(resource.sale_id)??idOf(resource.links?.map(link=>/\/v1\/payments\/sale\/([\w-]+)$/.exec(link.href??'')?.[1]).find(Boolean))??idOf(resource.id);
  const disputed=type==='CUSTOMER.DISPUTE.CREATED'?[...new Set((resource.disputed_transactions??[]).map(found=>idOf(found?.seller_transaction_id)).filter(Boolean))]:[];
  const [name,objectId]=type==='PAYMENT.CAPTURE.COMPLETED'?['checkout.session.completed',idOf(resource.supplementary_data?.related_ids?.order_id)]
   :type==='CHECKOUT.ORDER.APPROVED'?['checkout.order.approved',idOf(resource.id)]
   :type==='PAYMENT.CAPTURE.REFUNDED'||type==='PAYMENT.CAPTURE.REVERSED'?['charge.refunded',up()??idOf(resource.id)]
   :type==='PAYMENT.SALE.COMPLETED'?['invoice.paid',resource.billing_agreement_id?idOf(resource.id):null]
   :type==='PAYMENT.SALE.REFUNDED'||type==='PAYMENT.SALE.REVERSED'?['charge.refunded',sale()]
   :type==='CUSTOMER.DISPUTE.CREATED'?['charge.dispute.created',disputed[0]??idOf(resource.dispute_id)]
   :type.startsWith('BILLING.SUBSCRIPTION.')?['customer.subscription.updated',idOf(resource.id)]
   :[null,null];
  return objectId?{type:name,objectId,...(disputed.length>1?{also:disputed.slice(1)}:{})}:{type:'paypal.ignored',objectId:idOf(resource.id)??'none'};
 }

 return Object.freeze({
  id:'paypal',
  takes:currency=>CURRENCIES.has(currency),
  // Proves the keys and makes sure PayPal reports to this address. Used before anything is saved.
  async register({clientId,clientSecret,url}){
   const app={clientId,clientSecret};
   try{await tokenFor(clientId,clientSecret,true);}
   catch(error){
    if(error.providerStatus!==401&&error.providerStatus!==400)throw error;
    persistenceFail(C.INVALID,'PayPal did not accept this client ID and secret. Use the sandbox keys of the organization’s own app.',{field:'clientSecret'});
   }
   const event_types=EVENTS.map(name=>({name}));
   const made=await as(app,'/v1/notifications/webhooks',{method:'POST',body:{url,event_types},allow:[400,422]});
   if(made.ok&&idOf(made.body?.id))return {webhookId:made.body.id};
   const {body}=await as(app,'/v1/notifications/webhooks');
   const found=body?.webhooks?.find(hook=>hook.url===url);
   if(!idOf(found?.id))persistenceFail(C.INVALID,'PayPal would not register the address it reports to. It must be a public https address.',{field:'clientSecret'});
   return {webhookId:found.id};
  },
  async accountStatus({account}){
   try{const app=await appOf(account);await tokenFor(app.clientId,app.clientSecret);return 'finished';}
   catch{return 'unknown';}
  },
  async createCheckout({donationId,account,amountMinor,currency,title,returnUrl,cancelUrl}){
   const {body}=await call(account,'/v2/checkout/orders',{method:'POST',requestId:'give:'+donationId,body:{intent:'CAPTURE',
    purchase_units:[{custom_id:donationId,description:title.slice(0,127),amount:{currency_code:currency,value:decimal(amountMinor)}}],
    payment_source:{paypal:{experience_context:{return_url:returnUrl,cancel_url:cancelUrl,user_action:'PAY_NOW',shipping_preference:'NO_SHIPPING'}}}}});
   if(!idOf(body?.id))throw unavailable('Unexpected PayPal order');
   return {sessionId:body.id,url:approval(body,'payer-action')};
  },
  // Takes the money of an order the supporter approved: taken now or before, or not. retry is where a supporter whose
  // payment was declined chooses another way to pay.
  async capture(donation){
   // PayPal may hold a capture as pending and deny it later, so only a completed one is thanked for.
   const taken=found=>({taken:found?.status==='COMPLETED'&&found.capture?.status==='COMPLETED'});
   const found=await orderOf(donation);
   if(!found||found.status!=='APPROVED')return taken(found);
   // An order can be captured only once, so each attempt has its own request ID: PayPal answers a repeated one with what it
   // said the first time, which after a second approval would be the old decline.
   const done=await call(donation.account,orderPath(donation.sessionId)+'/capture',{method:'POST',requestId:`capture:${donation.donationId}:${randomBytes(8).toString('hex')}`,body:{},allow:[422]});
   if(done.ok)return taken({status:done.body?.status,capture:done.body?.purchase_units?.[0]?.payments?.captures?.[0]});
   if(issueOf(done.body)==='INSTRUMENT_DECLINED')return {taken:false,retry:SITE+'checkoutnow?token='+donation.sessionId};
   return taken(await orderOf(donation));
  },
  async readPayment(donation){
   const found=await orderOf(donation),made=found?.capture,paidAt=seconds(made?.create_time);
   const paid=found?.status==='COMPLETED'&&made?.status==='COMPLETED'&&matches(made.amount,donation.amountMinor,donation.currency)&&idOf(made.id)&&paidAt;
   return paid?{paid:true,reference:made.id,paidAt}:unpaid;
  },
  // The donation PayPal has on an order or capture, or null for the charity's own other sales.
  async donationOf({account,objectId}){
   const order=await find(account,orderPath(objectId));
   if(order)return uuidOf(order.purchase_units?.[0]?.custom_id);
   return uuidOf((await find(account,'/v2/payments/captures/'+objectId))?.custom_id);
  },
  // A monthly payment is a sale, and stands for its own invoice.
  async invoiceOf({account,chargeId}){
   if(!idOf(chargeId))return null;
   const monthly=async id=>(await find(account,salePath(id)))?.billing_agreement_id?id:null;
   const found=await monthly(chargeId);
   if(found)return found;
   const saleId=idOf((await find(account,'/v1/payments/refund/'+chargeId))?.sale_id);
   return saleId?monthly(saleId):null;
  },
  async readInvoice({account,invoiceId}){
   const sale=await find(account,salePath(invoiceId));
   if(!sale?.billing_agreement_id)return null;
   const subscription=await find(account,subscriptionPath(sale.billing_agreement_id)),amountMinor=minorOf(sale.amount?.total);
   if(!subscription||amountMinor===null)return null;
   return {monthlyId:uuidOf(subscription.custom_id),subscriptionId:sale.billing_agreement_id,amountMinor,currency:sale.amount.currency,taken:amountMinor>0};
  },
  async readCharge({account,invoiceId,amountMinor,currency}){
   const sale=await find(account,salePath(invoiceId)),paidAt=seconds(sale?.create_time);
   return sale?.id===invoiceId&&sale.state==='completed'&&matches(sale.amount,amountMinor,currency,'total')&&paidAt?{paid:true,reference:sale.id,paidAt}:unpaid;
  },
  async monthlyState({account,subscriptionId}){
   const {body}=await call(account,subscriptionPath(subscriptionId));
   if(body.status==='ACTIVE')return body.billing_info?.failed_payments_count>0?'failing':'active';
   return {APPROVAL_PENDING:'started',APPROVED:'started',CANCELLED:'stopped',EXPIRED:'stopped'}[body.status]??'failing';
  },
  async stopMonthly({account,subscriptionId}){
   await call(account,subscriptionPath(subscriptionId)+'/cancel',{method:'POST',body:{reason:'Stopped by request'}});
  },
  // Where a supporter signs in to PayPal and stops a monthly gift themselves.
  async portalLogin(){return AUTOPAY;},
  async createMonthlyCheckout({monthlyId,account,amountMinor,currency,title,donorEmail,successUrl,cancelUrl}){
   const app=await appOf(account),product='WIMBLO-GIFTS-'+account.slice(3).toUpperCase();
   // One product for the workspace, named by us, so that nothing about it has to be stored.
   const made=await as(app,'/v1/catalogs/products',{method:'POST',body:{id:product,name:'Monthly gifts',type:'SERVICE'},allow:[422]});
   if(!made.ok&&made.body?.details?.[0]?.issue!=='DUPLICATE_RESOURCE_IDENTIFIER')throw refused('/v1/catalogs/products',made);
   const plan=await as(app,'/v1/billing/plans',{method:'POST',requestId:'plan:'+monthlyId,body:{product_id:product,name:title.slice(0,127),
    billing_cycles:[{frequency:{interval_unit:'MONTH',interval_count:1},tenure_type:'REGULAR',sequence:1,total_cycles:0,
     pricing_scheme:{fixed_price:{value:decimal(amountMinor),currency_code:currency}}}],
    payment_preferences:{auto_bill_outstanding:true,payment_failure_threshold:3}}});
   if(!idOf(plan.body?.id))throw unavailable('Unexpected PayPal plan');
   const {body}=await as(app,'/v1/billing/subscriptions',{method:'POST',requestId:'subscribe:'+monthlyId,body:{plan_id:plan.body.id,custom_id:monthlyId,
    subscriber:{email_address:donorEmail},application_context:{user_action:'SUBSCRIBE_NOW',shipping_preference:'NO_SHIPPING',return_url:successUrl,cancel_url:cancelUrl}}});
   return {url:approval(body,'approve')};
  },
  // PayPal itself says whether it sent these exact bytes to this workspace's webhook. The body goes back to it unchanged.
  async verifyEvent(rawBody,{account,headers={}}){
   const app=await appOf(account),text=Buffer.from(rawBody).toString('utf8'),parsed=JSON.parse(text);
   const value=name=>{const found=headers['paypal-'+name];if(typeof found!=='string'||!found)throw new Error('Unsigned PayPal event');return found;};
   const certificate=new URL(value('cert-url'));
   if(certificate.protocol!=='https:'||!/(^|\.)paypal\.com$/.test(certificate.hostname))throw new Error('Unexpected certificate address');
   const fields=JSON.stringify({auth_algo:value('auth-algo'),cert_url:value('cert-url'),transmission_id:value('transmission-id'),
    transmission_sig:value('transmission-sig'),transmission_time:value('transmission-time'),webhook_id:app.webhookId});
   const {body}=await as(app,'/v1/notifications/verify-webhook-signature',{method:'POST',raw:fields.slice(0,-1)+',"webhook_event":'+text+'}'});
   if(body?.verification_status!=='SUCCESS')throw new Error('PayPal did not verify the event');
   const resource=parsed.resource??{},found=translate(String(parsed.event_type),resource);
   const monthlyId=found.type==='customer.subscription.updated'?uuidOf(resource.custom_id):null;
   if(!idOf(parsed.id))throw new Error('Unexpected PayPal event');
   return {eventId:parsed.id,type:found.type,account,objectId:found.objectId,...(found.also?{also:found.also}:{}),...(monthlyId?{monthlyId}:{})};
  }
 });
}
