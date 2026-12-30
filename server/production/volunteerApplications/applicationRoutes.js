// The public application page and its one request, and what staff do with applications. No session is read on the public
// side: an applicant is nobody Wimblo knows.
import express from 'express';
import {fileURLToPath} from 'node:url';
import {PERSISTENCE_CODES as C,persistenceFail} from '../../persistence/contract.js';
import {applicationPage,unavailableApplicationPage} from './applicationPage.js';

const assets=fileURLToPath(new URL('./assets',import.meta.url)),shared=fileURLToPath(new URL('../giving/assets',import.meta.url));

export function installVolunteerApplicationPublicRoutes(app,{service,appOrigin,pageLimit,submitLimit,dayLimit}){
 // Browsers always name their origin on a POST, so a request without one is refused too.
 const sameOrigin=(req,res,next)=>req.get('Origin')===appOrigin?next():res.status(403).json({error:'Origin is not allowed.',code:'ORIGIN_REFUSED'});
 app.get('/volunteer-apply/assets/give.css',(req,res)=>res.sendFile('give.css',{root:shared}));
 app.use('/volunteer-apply/assets',express.static(assets,{index:false,dotfiles:'deny'}));
 app.get('/volunteer-apply/:slug',pageLimit,async(req,res)=>{
  const page=await service.publicPage(req.params.slug);
  if(!page)return res.status(404).send(unavailableApplicationPage());
  res.send(applicationPage({slug:req.params.slug,name:page.name}));
 });
 app.post('/api/volunteer-apply/:slug',sameOrigin,submitLimit,dayLimit,express.json({limit:'8kb',strict:true,type:'application/json'}),
  async(req,res)=>{
   try{res.json(await service.apply(req.params.slug,req.body));}
   catch(error){
    // Only a refusal written for the applicant says why.
    const {field,constraint}=error.detail??{};
    if(field)return res.status(400).json({error:error.message,code:'FIELD_REFUSED',field});
    if(error.code===C.CONFLICT&&constraint==='volunteer_apply_daily_limit')
     return res.status(429).json({error:'Too many applications just now. Please try again later.',code:'RATE_LIMITED'});
    throw error;
   }
  });
}

function noQuery(req,res,next){
 if(Object.keys(req.query).length)persistenceFail(C.INVALID,'Unexpected volunteer query.');
 next();
}

export function installVolunteerApplicationRoutes(app,{service,requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule}){
 const router=express.Router();
 const read=[requireTenantSession,requireModule('volunteer','read')];
 const write=[requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule('volunteer','write'),noQuery];
 router.get('/',...read,async(req,res)=>res.json(await service.list({auth:req.productionSession,query:req.query})));
 router.post('/page',...write,async(req,res)=>res.json(await service.setPage({auth:req.productionSession,body:req.body})));
 for(const [path,action] of [['approve','approve'],['decline','decline'],['remove-details','removeDetails']])
  router.post('/:applicationId/'+path,...write,async(req,res)=>
   res.json(await service[action]({auth:req.productionSession,applicationId:req.params.applicationId,body:req.body})));
 app.use('/api/volunteer/applications',router);
}
