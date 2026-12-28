// The public registration page and its one request. No session is read: a registrant is nobody Wimblo knows.
import express from 'express';
import {fileURLToPath} from 'node:url';
import {PERSISTENCE_CODES as C} from '../../persistence/contract.js';
import {registeredPage,registrationPage,unavailableRegistrationPage} from './registrationPage.js';

const assets=fileURLToPath(new URL('./assets',import.meta.url)),shared=fileURLToPath(new URL('../giving/assets',import.meta.url));

export function installRegistrationRoutes(app,{service,appOrigin,pageLimit,checkoutLimit}){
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
 app.post('/api/register/:slug/checkout',sameOrigin,checkoutLimit,express.json({limit:'4kb',strict:true,type:'application/json'}),
  async(req,res)=>{
   try{res.json(await service.checkout(req.params.slug,req.body));}
   catch(error){
    // Only a refusal written for the registrant says why.
    const {field,notStarted}=error.detail??{};
    if(field||notStarted)return res.status(400).json({error:error.message,code:notStarted?'NOT_STARTED':'FIELD_REFUSED',...(field?{field}:{})});
    if(error.code!==C.CONFLICT)throw error;
    res.status(409).json({error:'That ticket is no longer available.',code:error.detail?.constraint==='event_online_full'?'SOLD_OUT':'UNAVAILABLE'});
   }
  });
}
