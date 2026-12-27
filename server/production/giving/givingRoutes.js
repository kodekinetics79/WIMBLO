import express from 'express';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../../persistence/contract.js';
import {paymentGuards} from '../paymentRoutes.js';
import {givingPage,thanksPage,unavailablePage} from './givingPage.js';

const assets=fileURLToPath(new URL('./assets',import.meta.url));

// Setup by a signed-in owner or administrator.
export function installGivingRoutes(app,{service,...guards}){
 const {write}=paymentGuards(guards);
 app.post('/api/giving/account/onboarding',...write,async(req,res)=>{
  if(!z.object({}).strict().safeParse(req.body).success)persistenceFail(C.INVALID,'Unexpected account details.');
  res.json(await service.startOnboarding(req.productionSession));
 });
 app.post('/api/giving/pages',...write,async(req,res)=>res.json(await service.createPage(req.productionSession,req.body)));
 app.put('/api/giving/pages/:pageId',...write,async(req,res)=>res.json(await service.updatePage(req.productionSession,req.params.pageId,req.body)));
}

// No session is read here: a supporter is nobody Wimblo knows, and an event is trusted for its signature.
export function installGivingPublicRoutes(app,{service,appOrigin,pageLimit,checkoutLimit}){
 // Browsers always name their origin on a POST, so a request without one is refused too.
 const sameOrigin=(req,res,next)=>req.get('Origin')===appOrigin?next():res.status(403).json({error:'Origin is not allowed.',code:'ORIGIN_REFUSED'});
 app.use('/give/assets',express.static(assets,{index:false,dotfiles:'deny'}));
 app.get('/give/:slug',pageLimit,async(req,res)=>{
  // Shown without looking the page up: it may have closed while the supporter was paying.
  if(req.query.done!==undefined)return res.send(thanksPage());
  const page=await service.publicPage(req.params.slug);
  if(!page)return res.status(404).send(unavailablePage());
  res.send(givingPage({slug:req.params.slug,...page}));
 });
 app.post('/api/give/:slug/checkout',sameOrigin,checkoutLimit,express.json({limit:'4kb',strict:true,type:'application/json'}),
  async(req,res)=>res.json(await service.checkout(req.params.slug,req.body)));
 app.post('/api/give/webhook',express.raw({limit:'256kb',type:()=>true}),async(req,res)=>{
  await service.receive(req.body,req.get('Stripe-Signature'));
  res.json({received:true});
 });
}
