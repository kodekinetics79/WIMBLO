// A stand-in for PayPal's sandbox REST API, holding what a test put in it. No network.
export const PAYPAL='https://api-m.sandbox.paypal.com';
const SITE='https://www.sandbox.paypal.com';

export function createFakePayPal({apps={'client-id-of-the-charity-0001':'secret-of-the-charity-0001'}}={}){
 const calls=[],orders=new Map(),captures=new Map(),sales=new Map(),subscriptions=new Map(),plans=new Map(),products=new Set(),webhooks=[];
 let next=0,verification='SUCCESS',generation=1,outage=null;
 const refunds=new Map(),answered=new Map(),declines=new Set(),pending=new Set();
 const id=prefix=>`${prefix}${String(++next).padStart(6,'0')}`;
 const reply=(status,body)=>({status,ok:status<300,json:async()=>body,text:async()=>body===undefined?'':JSON.stringify(body)});
 const missing=()=>reply(404,{name:'RESOURCE_NOT_FOUND'});
 async function fetch(url,{method='GET',headers={},body}={}){
  if(!url.startsWith(PAYPAL+'/'))throw new Error('Only the sandbox may be called: '+url);
  const path=url.slice(PAYPAL.length),requestId=headers['PayPal-Request-Id']??null;
  if(outage==='network')throw new TypeError('fetch failed');
  if(outage)return reply(outage,{name:'INTERNAL_SERVER_ERROR'});
  if(path==='/v1/oauth2/token'){
   const [clientId,secret]=Buffer.from(headers.Authorization.slice(6),'base64').toString().split(':');
   calls.push({method,path,requestId,body});
   return apps[clientId]===secret?reply(200,{access_token:`token-${generation}-${clientId}`,expires_in:3600}):reply(401,{error:'invalid_client'});
  }
  if(!String(headers.Authorization).startsWith(`Bearer token-${generation}-`))return reply(401,{name:'AUTHENTICATION_FAILURE'});
  const data=body?JSON.parse(body):undefined;
  calls.push({method,path,requestId,body:data,raw:body});
  if(path==='/v1/notifications/webhooks'&&method==='POST'){
   if(webhooks.some(hook=>hook.url===data.url))return reply(400,{name:'WEBHOOK_URL_ALREADY_EXISTS'});
   const hook={id:id('HOOK'),...data};webhooks.push(hook);return reply(201,hook);
  }
  if(path==='/v1/notifications/webhooks')return reply(200,{webhooks});
  if(path==='/v1/notifications/verify-webhook-signature')return reply(200,{verification_status:verification});
  if(path==='/v2/checkout/orders'){
   const orderId=id('ORDER'),order={id:orderId,status:'PAYER_ACTION_REQUIRED',purchase_units:data.purchase_units,
    links:[{rel:'payer-action',href:`${SITE}/checkoutnow?token=${orderId}`}]};
   orders.set(orderId,order);return reply(200,order);
  }
  let match;
  if((match=/^\/v2\/checkout\/orders\/([\w-]+)\/capture$/.exec(path))){
   const order=orders.get(match[1]);
   if(!order)return missing();
   // PayPal answers a repeated request ID with what it answered the first time.
   if(answered.has(requestId))return answered.get(requestId);
   const answer=found=>{if(requestId)answered.set(requestId,found);return found;};
   if(order.status==='APPROVED'&&declines.delete(order.id))return answer(reply(422,{name:'UNPROCESSABLE_ENTITY',details:[{issue:'INSTRUMENT_DECLINED'}]}));
   if(order.status!=='APPROVED')return reply(422,{name:'UNPROCESSABLE_ENTITY',details:[{issue:order.status==='COMPLETED'?'ORDER_ALREADY_CAPTURED':'ORDER_NOT_APPROVED'}]});
   capture(order.id);return answer(reply(201,order));
  }
  if((match=/^\/v2\/checkout\/orders\/([\w-]+)$/.exec(path)))return orders.has(match[1])?reply(200,orders.get(match[1])):missing();
  if((match=/^\/v2\/payments\/captures\/([\w-]+)$/.exec(path)))return captures.has(match[1])?reply(200,captures.get(match[1])):missing();
  if((match=/^\/v1\/payments\/sale\/([\w-]+)$/.exec(path)))return sales.has(match[1])?reply(200,sales.get(match[1])):missing();
  if((match=/^\/v1\/payments\/refund\/([\w-]+)$/.exec(path)))return refunds.has(match[1])?reply(200,refunds.get(match[1])):missing();
  if(path==='/v1/catalogs/products'){
   if(products.has(data.id))return reply(422,{name:'UNPROCESSABLE_ENTITY',details:[{issue:'DUPLICATE_RESOURCE_IDENTIFIER'}]});
   products.add(data.id);return reply(201,data);
  }
  if(path==='/v1/billing/plans'){const planId=id('P-');plans.set(planId,data);return reply(201,{id:planId});}
  if(path==='/v1/billing/subscriptions'){
   const subscriptionId=id('I-'),found={id:subscriptionId,status:'APPROVAL_PENDING',custom_id:data.custom_id,plan_id:data.plan_id,billing_info:{failed_payments_count:0}};
   subscriptions.set(subscriptionId,found);
   return reply(201,{...found,links:[{rel:'approve',href:`${SITE}/webapps/billing/subscriptions?ba_token=${subscriptionId}`}]});
  }
  if((match=/^\/v1\/billing\/subscriptions\/([\w-]+)\/cancel$/.exec(path))){
   const found=subscriptions.get(match[1]);
   if(!found||found.status==='CANCELLED')return reply(422,{name:'UNPROCESSABLE_ENTITY'});
   found.status='CANCELLED';return reply(204);
  }
  if((match=/^\/v1\/billing\/subscriptions\/([\w-]+)$/.exec(path)))return subscriptions.has(match[1])?reply(200,subscriptions.get(match[1])):missing();
  return missing();
 }
 // What the supporter and PayPal do between two calls.
 function approve(orderId){orders.get(orderId).status='APPROVED';}
 function capture(orderId){
  const order=orders.get(orderId),unit=order.purchase_units[0],captureId=id('CAP');
  const made={id:captureId,status:pending.delete(orderId)?'PENDING':'COMPLETED',amount:unit.amount,custom_id:unit.custom_id,create_time:'2026-12-30T10:00:00Z',supplementary_data:{related_ids:{order_id:orderId}}};
  captures.set(captureId,made);order.status='COMPLETED';unit.payments={captures:[made]};
  return made;
 }
 function charge(subscriptionId,{total,currency='USD'}){
  const saleId=id('SALE'),sale={id:saleId,state:'completed',amount:{total,currency},billing_agreement_id:subscriptionId,create_time:'2026-12-30T11:00:00Z'};
  sales.set(saleId,sale);subscriptions.get(subscriptionId).status='ACTIVE';
  return sale;
 }
 return {fetch,calls,orders,captures,sales,subscriptions,plans,products,webhooks,refunds,approve,capture,charge,
  declineOnce:orderId=>declines.add(orderId),holdCapture:orderId=>pending.add(orderId),forgetTokens:()=>{generation++;},fail:status=>{outage=status;},refuseSignatures:()=>{verification='FAILURE';},acceptSignatures:()=>{verification='SUCCESS';}};
}

export const signed=(extra={})=>({'paypal-auth-algo':'SHA256withRSA','paypal-cert-url':'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1',
 'paypal-transmission-id':'transmission-1','paypal-transmission-sig':'signature','paypal-transmission-time':'2026-12-30T10:00:01Z',...extra});
export const event=(id,type,resource)=>Buffer.from(JSON.stringify({id,event_type:type,resource}));
