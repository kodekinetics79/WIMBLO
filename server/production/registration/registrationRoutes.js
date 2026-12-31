// The public registration page and its one request. No session is read: a registrant is nobody Wimblo knows.
import express from 'express';
import {fileURLToPath} from 'node:url';
import {PERSISTENCE_CODES as C} from '../../persistence/contract.js';
import {confirmPlacePage,registeredPage,registrationPage,unavailableRegistrationPage} from './registrationPage.js';

const assets=fileURLToPath(new URL('./assets',import.meta.url)),shared=fileURLToPath(new URL('../giving/assets',import.meta.url));

export function installRegistrationRoutes(app,{service,appOrigin,pageLimit,checkoutLimit,addressLimit,dayLimit,confirmLimit}){
 // Browsers always name their origin on a POST, so a request without one is refused too.
 const sameOrigin=(req,res,next)=>req.get('Origin')===appOrigin?next():res.status(403).json({error:'Origin is not allowed.',code:'ORIGIN_REFUSED'});
 app.get('/register/assets/give.css',(req,res)=>res.sendFile('give.css',{root:shared}));
 app.use('/register/assets',express.static(assets,{index:false,dotfiles:'deny'}));
 app.get('/register/:slug',pageLimit,async(req,res)=>{
  // Shown without looking the page up: the last place may have gone while this registrant was paying.
  if(req.query.done!==undefined)return res.send(registeredPage());
  const page=await service.publicPage(req.params.slug);
  if(!page)return res.status(404).send(unavailableRegistrationPage());
  res.send(registrationPage({slug:req.params.slug,...page}));
 });
 const json=express.json({limit:'4kb',strict:true,type:'application/json'});
 // Mail scanners open links, so opening this page does nothing: its button does.
 app.get('/register/:slug/confirm',pageLimit,(req,res)=>res.set('X-Robots-Tag','noindex').send(confirmPlacePage({slug:req.params.slug})));
 const soldOut=error=>error.detail?.constraint==='event_online_full';
 app.post('/api/register/:slug/confirm',sameOrigin,confirmLimit,json,async(req,res)=>{
  try{if((await service.confirm(req.params.slug,req.body)).confirmed)return res.json({status:'confirmed'});}
  catch(error){
   if(!soldOut(error))throw error;
   return res.status(409).json({error:'No place is left at this event.',code:'SOLD_OUT'});
  }
  res.status(409).json({error:'This link no longer works.',code:'LINK_ENDED'});
 });
 // The day's limits are on free places: someone buying a ticket is never stopped by them.
 const freeOnly=limit=>async(req,res,next)=>await service.takesPayment(req.params.slug,req.body)?next():limit(req,res,next);
 app.post('/api/register/:slug/checkout',sameOrigin,checkoutLimit,json,freeOnly(addressLimit),freeOnly(dayLimit),
  async(req,res)=>{
   try{res.json(await service.checkout(req.params.slug,req.body));}
   catch(error){
    // Only a refusal written for the registrant says why.
    const {field,notStarted}=error.detail??{};
    if(field||notStarted)return res.status(400).json({error:error.message,code:notStarted?'NOT_STARTED':'FIELD_REFUSED',...(field?{field}:{})});
    if(error.code!==C.CONFLICT)throw error;
    res.status(409).json({error:'That ticket is no longer available.',code:soldOut(error)?'SOLD_OUT':'UNAVAILABLE'});
   }
  });
}
