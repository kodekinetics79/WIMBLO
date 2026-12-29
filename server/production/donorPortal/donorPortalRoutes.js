import express from 'express';
import {fileURLToPath} from 'node:url';
import {PERSISTENCE_CODES as C,persistenceFail} from '../../persistence/contract.js';
import {badLinkPage,dashboardPage,failedPage,linkSentPage,missingPortalPage,signInPage} from './donorPortalPages.js';

const assets=fileURLToPath(new URL('./assets',import.meta.url)),shared=fileURLToPath(new URL('../giving/assets',import.meta.url));
// Its own name and path: no staff route ever reads it, and no donor route reads the staff cookie.
export const DONOR_COOKIE='wimblo_donor';
const SESSION_MS=60*60*1000;

const sessionOf=req=>{
 for(const part of String(req.headers.cookie??'').split(';')){
  const at=part.indexOf('=');
  if(at>0&&part.slice(0,at).trim()===DONOR_COOKIE)return part.slice(at+1).trim();
 }
 return null;
};
const cookie=slug=>({httpOnly:true,secure:true,sameSite:'strict',path:`/donor/${slug}`});

// The organization opens and closes its portal.
export function installDonorPortalRoutes(app,{service,requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule}){
 const admin=(req,res,next)=>['owner','admin'].includes(req.productionSession.membership?.role)?next()
  :res.status(403).json({error:'Only an owner or administrator can manage the donor portal.',code:'ROLE_REQUIRED'});
 app.get('/api/donor-portal',requireTenantSession,admin,requireModule('fundraising','read'),async(req,res)=>res.json(await service.settings(req.productionSession)));
 app.put('/api/donor-portal',requireTenantSession,requireCsrf,requireRecentAuthentication,admin,requireModule('fundraising','write'),
  async(req,res)=>res.json(await service.saveSettings(req.productionSession,req.body)));
}

export function installDonorPortalPublicRoutes(app,{service,appOrigin,pageLimit,linkLimit,addressLimit,sessionLimit,actionLimit}){
 app.get('/donor/assets/give.css',(req,res)=>res.sendFile('give.css',{root:shared}));
 app.use('/donor/assets',express.static(assets,{index:false,dotfiles:'deny'}));
 const page=(res,status,html)=>res.status(status).set({'Cache-Control':'no-store','X-Robots-Tag':'noindex',
  // The default, no-referrer, makes browsers send "Origin: null" with a form, which the origin check refuses.
  'Referrer-Policy':'same-origin'}).type('html').send(html);
 // Browsers always name their origin on a POST, so a request without one is refused too.
 const sameOrigin=(req,res,next)=>req.get('Origin')===appOrigin?next():res.status(403).json({error:'Origin is not allowed.',code:'ORIGIN_REFUSED'});
 const form=express.urlencoded({limit:'4kb',extended:false,parameterLimit:4});
 const found=async(req,res,next)=>{
  req.donorPortal=await service.portal(req.params.slug);
  return req.donorPortal?next():page(res,404,missingPortalPage());
 };
 const home=(req,res)=>res.redirect(303,`/donor/${req.donorPortal.slug}`);
 const post=(path,limit,...handlers)=>app.post(path,sameOrigin,limit,form,found,...handlers);

 app.get('/donor/:slug',pageLimit,found,async(req,res)=>{
  const session=sessionOf(req);
  const data=session&&await service.dashboard(req.donorPortal,session);
  return page(res,200,data?dashboardPage(req.donorPortal,data):signInPage(req.donorPortal));
 });
 // The same answer, at the same moment, for every well-formed address.
 post('/donor/:slug/link',linkLimit,(req,res,next)=>addressLimit(req,res,next),(req,res)=>{
  try{service.requestLink(req.donorPortal,{email:req.body?.email});}
  catch(error){
   if(error.code!==C.INVALID)throw error;
   return page(res,400,signInPage(req.donorPortal,{problem:error.message}));
  }
  return page(res,200,linkSentPage(req.donorPortal));
 });
 post('/donor/:slug/session',sessionLimit,async(req,res)=>{
  const session=await service.signIn(req.donorPortal,req.body?.token);
  if(!session)return page(res,400,badLinkPage(req.donorPortal));
  res.cookie(DONOR_COOKIE,session,{...cookie(req.donorPortal.slug),maxAge:SESSION_MS});
  return home(req,res);
 });
 app.get('/donor/:slug/receipts/:kind/:file',pageLimit,found,async(req,res)=>{
  const id=/^([0-9a-f-]{36})\.pdf$/.exec(req.params.file)?.[1];
  const file=id&&await service.receipt(req.donorPortal,sessionOf(req),req.params.kind,id);
  if(!file)return page(res,404,failedPage(req.donorPortal,'That receipt is not available. You may need to sign in again.'));
  res.set({'Cache-Control':'no-store','Content-Type':'application/pdf','Content-Disposition':`attachment; filename="${file.filename}"`}).send(file.content);
 });
 post('/donor/:slug/monthly/:monthlyId/stop',actionLimit,async(req,res)=>{
  let stopped;
  try{stopped=await service.cancelMonthly(req.donorPortal,sessionOf(req),req.params.monthlyId);}
  catch(error){
   if(error.code!==C.UNAVAILABLE)throw error;
   return page(res,503,failedPage(req.donorPortal,'We could not confirm that the gift stopped. Go back in a few minutes and try again, or contact the organization.'));
  }
  if(stopped===false)return page(res,404,failedPage(req.donorPortal,'That monthly gift is not available here.'));
  return home(req,res);
 });
 post('/donor/:slug/email/:choice',actionLimit,async(req,res)=>{
  try{await service.chooseEmail(req.donorPortal,sessionOf(req),req.params.choice);}
  catch(error){
   if(error.code!==C.CONFLICT&&error.code!==C.INVALID)throw error;
   return page(res,409,failedPage(req.donorPortal,'Your choice was not saved. Go back and try again.'));
  }
  return home(req,res);
 });
 post('/donor/:slug/sign-out',actionLimit,async(req,res)=>{
  await service.signOut(req.donorPortal,sessionOf(req));
  res.clearCookie(DONOR_COOKIE,cookie(req.donorPortal.slug));
  return home(req,res);
 });
}
