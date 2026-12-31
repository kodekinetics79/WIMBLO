// Single sign-on: the two public steps (start and callback) and the owner's setup screen.
import {z} from 'zod';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {roleCheck} from './recentSignIn.js';
import {CALLBACK_PATH} from './ssoService.js';

const BROWSER_COOKIE='wimblo_sso';
// Lax, so the browser sends it when the provider navigates back.
const browserCookie=(value,maxAge)=>`${BROWSER_COOKIE}=${value}; Path=/api/auth/sso; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;
const forbidden=message=>persistenceFail(PERSISTENCE_CODES.ISOLATION,message);

export function installSsoRoutes(app,{sso,identity,tenant,csrf,recent,appOrigin,bodyOnly,cookieValue,completeSignIn,confirmSignIn,sessionCookie}){
 const sameOrigin=(req,res,next)=>{if(req.get('Origin')!==appOrigin)return forbidden('The request origin was refused.');next();};
 // The answer is the same for an unknown address and a workspace without single sign-on: there is nowhere to send them.
 app.post('/api/auth/sso/start',bodyOnly,sameOrigin,async(req,res)=>{
  const started=await sso.start(req.body?.email);
  if(!started)return res.json({redirect:null});
  res.setHeader('Set-Cookie',browserCookie(started.browser,600));
  res.json({redirect:started.url});
 });
 // The same trip to the provider for someone signed in who is asked to confirm it.
 app.post('/api/auth/sso/confirm/start',tenant,csrf,bodyOnly,async(req,res)=>{
  const started=await sso.startConfirm(req.productionSession);
  if(!started)return res.json({redirect:null});
  res.setHeader('Set-Cookie',browserCookie(started.browser,600));
  res.json({redirect:started.url});
 });
 app.get(`${CALLBACK_PATH}/:workspace`,async(req,res)=>{
  const query=req.originalUrl.indexOf('?');
  const result=await sso.callback({search:query<0?'':req.originalUrl.slice(query),browser:cookieValue(req.headers.cookie,BROWSER_COOKIE),workspace:req.params.workspace});
  const cookies=[browserCookie('',0)];
  const finish=location=>{res.setHeader('Set-Cookie',cookies);res.setHeader('Cache-Control','no-store');res.redirect(303,location);};
  if(result.purpose==='test')return finish(`/?view=settings#sso-test=${result.ok?'ok':result.code}`);
  if(!result.ok)return finish(`/#sso-error=${result.code}`);
  if(result.purpose==='confirm'){
   const answer=await confirmSignIn(cookieValue(req.headers.cookie,sessionCookie),result);
   // Success is said outright: a page that merely loads proves nothing.
   return finish(answer.error?`/#sso-error=${answer.error}`:answer.challengeToken?`/#sso-mfa=${encodeURIComponent(answer.challengeToken)}`:'/#sso-confirmed=1');
  }
  // The same second step as a password sign-in. Fragments are never sent to a server or written to its logs.
  const step=await completeSignIn(result.identity,{ssoTenantId:result.tenantId,authenticatedAt:result.authenticatedAt});
  if(step.cookie)cookies.push(step.cookie);
  finish(step.body.mfaRequired?`/#sso-mfa=${encodeURIComponent(step.body.challengeToken)}`:step.body.mfaEnrollmentRequired?'/#sso-enroll=1':'/');
 });
 // What "Confirm it’s you" can offer. It needs no recent sign-in: it is how one is got.
 app.get('/api/auth/sso/confirm',tenant,async(req,res)=>res.json(await sso.confirmOptions(req.productionSession)));
 // The token a page needs to finish setting up two-step verification after arriving by redirect.
 app.get('/api/auth/sso/step',identity,(req,res)=>{
  if(!req.productionSession.ssoTenantId||req.productionSession.mfaVerifiedAt)return forbidden('There is no sign-in to finish.');
  res.json({csrfToken:req.productionSession.csrfToken});
 });

 const base='/api/crm/sso';
 const owner=roleCheck((req,res,next)=>{if(req.productionSession?.membership?.role!=='owner')return forbidden('Only a workspace owner can manage single sign-on.');next();});
 const actor=req=>({tenantId:req.productionSession.tenantId,identityId:req.productionSession.identityId});
 const body=(shape,req)=>{const parsed=z.strictObject(shape).safeParse(req.body);if(!parsed.success)persistenceFail(PERSISTENCE_CODES.INVALID,'Invalid single sign-on request.');return parsed.data;};
 const write=(path,handler)=>app.post(base+path,tenant,csrf,recent,owner,bodyOnly,async(req,res)=>handler(req,res));
 const domain=z.string().max(253);
 app.get(base,tenant,recent,owner,async(req,res)=>res.json(await sso.settings(req.productionSession.tenantId)));
 write('/connection',async(req,res)=>res.json(await sso.saveConnection(actor(req),req.body)));
 write('/connection/remove',async(req,res)=>res.json(await sso.removeConnection(actor(req),body({expectedVersion:z.number().int().positive()},req))));
 write('/policy',async(req,res)=>res.json(await sso.savePolicy(actor(req),req.body)));
 write('/domains',async(req,res)=>res.json(await sso.addDomain(actor(req),body({domain},req).domain)));
 write('/domains/verify',async(req,res)=>res.json(await sso.verifyDomain(actor(req),body({domain},req).domain)));
 write('/domains/remove',async(req,res)=>res.json(await sso.removeDomain(actor(req),body({domain},req).domain)));
 write('/unlink',async(req,res)=>res.json(await sso.unlink(actor(req),body({identityId:z.string().max(64)},req).identityId)));
 write('/test',async(req,res)=>{
  body({},req);
  const started=await sso.startTest(actor(req));
  res.setHeader('Set-Cookie',browserCookie(started.browser,600));
  res.json({redirect:started.url});
 });
}
