import express from 'express';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../../persistence/contract.js';
import {paymentGuards} from '../paymentRoutes.js';
import {givingPage,manageChoicePage,manageDownPage,thanksPage,unfinishedPage,unavailablePage} from './givingPage.js';

const assets=fileURLToPath(new URL('./assets',import.meta.url));

const choice=z.object({partyId:z.string().uuid(),designationId:z.string().uuid()}).strict();

// The donation queue, for a signed-in owner or administrator.
export function installDonationQueueRoutes(app,{service,...guards}){
 const {read,write}=paymentGuards(guards);
 app.get('/api/giving/donations',...read,async(req,res)=>res.json(await service.listDonations(req.productionSession)));
 app.post('/api/giving/donations/:donationId/record',...write,async(req,res)=>{
  const body=choice.safeParse(req.body);
  if(!body.success)persistenceFail(C.INVALID,'Choose a donor and a designation.');
  const saved=await service.record(req.productionSession,req.params.donationId,body.data);
  res.status(saved.created?201:200).json(saved);
 });
 app.post('/api/giving/donations/:donationId/dismiss',...write,async(req,res)=>{
  if(!z.object({}).strict().safeParse(req.body).success)persistenceFail(C.INVALID,'Unexpected details.');
  res.json(await service.dismiss(req.productionSession,req.params.donationId));
 });
}

// Another system reports a donation. The signature is over the bytes as they arrived, so nothing may parse them first.
export function installReportedDonationRoute(app,{service,rateLimit}){
 app.post('/api/v1/donations',rateLimit,express.raw({limit:'8kb',type:()=>true}),async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  try{
   // A request with a cookie comes from a browser. A repeated header is joined with a comma, which no value may hold.
   const saved=await service.receive({key:req.headers.cookie===undefined?req.get('Wimblo-Key'):undefined,timestamp:req.get('Wimblo-Timestamp'),signature:req.get('Wimblo-Signature'),body:req.body});
   res.status(saved.replayed?200:201).json(saved);
  }catch(error){
   const refuse=(status,code,message,more)=>res.status(status).json({error:message,code,...more});
   if(error?.code==='INVALID_CREDENTIAL')return refuse(401,error.code,'A valid connection credential and signature are required.');
   if(error?.code==='DONATIONS_NOT_ALLOWED')return refuse(403,error.code,'This credential may not send donations. An owner can allow it under Workspace connection.');
   if(error?.code===C.INVALID)return refuse(400,'DONATION_INVALID','The donation was refused. Check the request against the documentation.',error.detail?.field?{field:error.detail.field}:{});
   if(error?.code===C.CONFLICT&&!error.detail?.transactionRetryable)return refuse(409,'DONATION_CONFLICT','This donation was already reported with other details.');
   if(error?.code===C.UNAVAILABLE||error?.detail?.transactionRetryable)return refuse(503,'DONATIONS_UNAVAILABLE','Donations cannot be taken now. Try again later.');
   throw error;
  }
 });
}

// Setup, for a signed-in owner or administrator.
export function installGivingRoutes(app,{service,...guards}){
 const {read,write,stop}=paymentGuards(guards);
 app.get('/api/giving/account',...read,async(req,res)=>res.json(await service.accountStatus(req.productionSession)));
 app.get('/api/giving/pages',...read,async(req,res)=>res.json({pages:await service.listPages(req.productionSession)}));
 app.get('/api/giving/monthly',...read,async(req,res)=>res.json(await service.listMonthly(req.productionSession,req.query.after)));
 app.post('/api/giving/monthly/:monthlyId/stop',...stop,async(req,res)=>{
  if(!z.object({}).strict().safeParse(req.body).success)persistenceFail(C.INVALID,'Unexpected details.');
  res.json(await service.stopMonthly(req.productionSession,req.params.monthlyId));
 });
 app.post('/api/giving/account/onboarding',...write,async(req,res)=>{
  if(!z.object({}).strict().safeParse(req.body).success)persistenceFail(C.INVALID,'Unexpected account details.');
  res.json(await service.startOnboarding(req.productionSession));
 });
 if(service.connectPayPal){
  app.get('/api/giving/paypal',...read,async(req,res)=>res.json(await service.paypalStatus(req.productionSession)));
  app.put('/api/giving/paypal',...write,async(req,res)=>{
   try{res.json(await service.connectPayPal(req.productionSession,req.body));}
   catch(error){
    // Only a refusal written for the reader names a field: why PayPal did not take the keys.
    if(!error?.detail?.field)throw error;
    res.status(400).json({error:error.message,code:'FIELD_REFUSED',field:error.detail.field});
   }
  });
  app.post('/api/giving/paypal/disconnect',...write,async(req,res)=>{
   if(!z.object({}).strict().safeParse(req.body).success)persistenceFail(C.INVALID,'Unexpected details.');
   res.json(await service.disconnectPayPal(req.productionSession));
  });
 }
 app.post('/api/giving/pages',...write,async(req,res)=>res.json(await service.createPage(req.productionSession,req.body)));
 app.put('/api/giving/pages/:pageId',...write,async(req,res)=>res.json(await service.updatePage(req.productionSession,req.params.pageId,req.body)));
}

// No session is read here: a supporter is nobody Wimblo knows, and an event is trusted for its signature.
export function installGivingPublicRoutes(app,{service,appOrigin,pageLimit,checkoutLimit,manageLimit,webhookLimit,onRejected,onManageFailure}){
 // Browsers always name their origin on a POST, so a request without one is refused too.
 const sameOrigin=(req,res,next)=>req.get('Origin')===appOrigin?next():res.status(403).json({error:'Origin is not allowed.',code:'ORIGIN_REFUSED'});
 app.use('/give/assets',express.static(assets,{index:false,dotfiles:'deny'}));
 app.get('/give/:slug',pageLimit,async(req,res)=>{
  // Shown without looking the page up: it may have closed while the supporter was paying.
  if(req.query.done!==undefined)return res.send(thanksPage(req.query.done==='monthly'?req.params.slug:null,req.query.with==='paypal'?'paypal':'stripe'));
  const page=await service.publicPage(req.params.slug);
  if(!page)return res.status(404).send(unavailablePage());
  res.send(givingPage({slug:req.params.slug,...page}));
 });
 // To the provider's own sign-in: only the supporter can get further there.
 app.get('/give/:slug/manage',manageLimit,async(req,res)=>{
  let url;
  try{
   let provider;
   // With more than one way to have given monthly, the supporter says which.
   if(service.manageProviders){
    const found=await service.manageProviders(req.params.slug),chosen=req.query.with==='card'?'stripe':req.query.with==='paypal'?'paypal':null;
    if(found.length>1&&!chosen)return res.send(manageChoicePage(req.params.slug));
    provider=found.find(name=>name===chosen)??(chosen?null:found[0]);
   }
   url=provider===null||service.manageProviders&&!provider?null:await service.manageLink(req.params.slug,provider);
  }
  catch(error){onManageFailure(req,res,error);return res.status(503).send(manageDownPage());}
  if(!url)return res.status(404).send(unavailablePage());
  res.redirect(303,url);
 });
 app.post('/api/give/:slug/checkout',sameOrigin,checkoutLimit,express.json({limit:'4kb',strict:true,type:'application/json'}),
  async(req,res)=>{
   try{res.json(await service.checkout(req.params.slug,req.body));}
   catch(error){
    // Only a refusal written for the supporter names a field.
    if(!error?.detail?.field)throw error;
    res.status(400).json({error:error.message,code:'FIELD_REFUSED',field:error.detail.field});
   }
  });
 if(service.completePayPal){
  // Back from PayPal with an approved order: the money is taken now. Only PayPal's signed event marks it as paid.
  app.get('/give/:slug/paypal/return',checkoutLimit,async(req,res)=>{
   const order=z.string().regex(/^[A-Za-z0-9-]{1,64}$/).safeParse(req.query.token),slug=z.string().regex(/^[a-z0-9-]{3,80}$/).safeParse(req.params.slug);
   if(!order.success||!slug.success)return res.status(404).send(unavailablePage());
   let result;
   try{result=await service.completePayPal(slug.data,order.data);}
   catch(error){onManageFailure(req,res,error);return res.status(503).send(unfinishedPage(slug.data));}
   // A declined payment goes back to PayPal to be paid another way.
   if(result?.retry)return res.redirect(303,result.retry);
   if(!result?.taken)return res.send(unfinishedPage(slug.data));
   res.redirect(303,`/give/${slug.data}?done=1`);
  });
  app.post('/api/give/paypal/webhook/:account',webhookLimit,express.raw({limit:'256kb',type:()=>true}),async(req,res)=>{
   const rejected=await service.receivePayPal(req.body,req.params.account,req.headers);
   if(rejected)onRejected(req,res,rejected);
   res.json({received:true});
  });
 }
 app.post('/api/give/webhook',express.raw({limit:'256kb',type:()=>true}),async(req,res)=>{
  const rejected=await service.receive(req.body,req.get('Stripe-Signature'));
  if(rejected)onRejected(req,res,rejected);
  res.json({received:true});
 });
}
