import {z} from 'zod';
import {memberChange,memberPage,passwordRule,profileName} from './identityService.js';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {runWithAuditSession} from './auditContext.js';
import {refuseForRole,refuseStaleSignIn,roleCheck} from './recentSignIn.js';
import {installSsoRoutes} from './ssoRoutes.js';

export const cookieValue=(header,name)=>String(header||'').split(';').map(value=>value.trim()).map(value=>value.split('=')).find(([key])=>key===name)?.slice(1).join('=')||null;
const forbidden=message=>persistenceFail(PERSISTENCE_CODES.ISOLATION,message);
const unauthenticated=()=>{const error=new Error('Authentication is required.');error.status=401;error.code='AUTHENTICATION_REQUIRED';throw error;};
const publicIdentity=identity=>({identityId:identity.identityId,normalizedEmail:identity.normalizedEmail,displayName:identity.displayName,status:identity.status});

// Owners and administrators of any workspace may not turn two-step verification off.
const requiresTwoStep=memberships=>memberships.some(membership=>membership.role==='owner'||membership.role==='admin');

export function requireIdentitySession(sessionService,{allowUnverifiedMfa=true}={}){
 return async(req,res,next)=>{try{const token=cookieValue(req.headers.cookie,sessionService.cookieName),session=await sessionService.authenticate(token,{allowUnverifiedMfa});if(!session)return unauthenticated();req.productionSession=session;req.productionSessionToken=token;runWithAuditSession(session,next);}catch(error){next(error);}};
}
export function requireTenantSession(sessionService){return requireIdentitySession(sessionService,{allowUnverifiedMfa:false});}
export function requireCsrf(sessionService,appOrigin){
 return (req,res,next)=>{try{if(res.locals)res.locals.denial='csrf';if(req.get('Origin')!==appOrigin)return forbidden('The request origin was refused.');if(!sessionService.verifyCsrf(req.productionSession,req.get('X-CSRF-Token')))return forbidden('CSRF verification failed.');if(res.locals)delete res.locals.denial;next();}catch(error){next(error);}};
}
export function requireRecentAuthentication(sessionService){return(req,res,next)=>{try{if(!sessionService.isRecent(req.productionSession)){refuseForRole(req);refuseStaleSignIn();}next();}catch(error){next(error);}};}

export function installProductionAuthRoutes(app,{functionGate=guard=>guard,identityService,mfaService,sessionService,appOrigin,invitationIssueLimit=(req,res,next)=>next(),mfaConfirmationRateLimit=(req,res,next)=>next(),sessionRevokeRateLimit=(req,res,next)=>next(),securityEvent=()=>{},accountProofRateLimit=(req,res,next)=>next(),profileRateLimit=(req,res,next)=>next(),passwordReset=null,sso=null}){
 if(!app||typeof app.get!=='function'||!sessionService)throw new TypeError('Production auth routes require an Express app and session service.');
 const identity=requireIdentitySession(sessionService),tenant=functionGate(requireTenantSession(sessionService)),csrf=requireCsrf(sessionService,appOrigin),recent=requireRecentAuthentication(sessionService);
 const reported=(req,res)=>error=>{securityEvent(req,res,error);throw error;};
 // Where a workspace requires single sign-on, a password does not open it.
 const passwordMemberships=async(memberships,email)=>sso?sso.passwordMemberships(memberships,email):memberships;
 const noWorkspace=(res,held)=>{
  if(held.length)return res.status(403).json({code:'SSO_REQUIRED',error:'Your organization requires single sign-on. Choose “Sign in with single sign-on”.'});
  return forbidden('No active tenant membership is available.');
 };
 // What follows proof of who someone is, whether a password or the workspace's own provider gave it.
 // authenticatedAt is null when the provider did not say when the person signed in.
 const completeSignIn=async(account,{memberships,ssoTenantId=null,authenticatedAt=new Date()}={})=>{
  const held=memberships??await identityService.listActiveMemberships(account.identityId);
  const open=ssoTenantId?held.filter(item=>item.tenantId===ssoTenantId):await passwordMemberships(held,account.normalizedEmail);
  const membership=await sessionService.signInMembership(open);
  if(!membership)return {held:ssoTenantId||open.length?[]:held};
  const factor=await mfaService.status(account.identityId);
  if(factor.enabled){
   const challenge=await mfaService.createChallenge(account.identityId);
   if(ssoTenantId)await sso.rememberChallenge({challengeToken:challenge.challengeToken,tenantId:ssoTenantId,identityId:account.identityId,expiresAt:challenge.expiresAt,authenticatedAt});
   return {body:{mfaRequired:true,...challenge}};
  }
  // mfaVerifiedAt records that sign-in is complete; an account with two-step off has no second step to complete.
  // Without a sign-in time from the provider the session could never be recent, so two-step is set up again instead.
  const done=factor.turnedOff&&!requiresTwoStep(held)&&authenticatedAt!==null;
  const issued=await sessionService.issue({identity:account,membership,mfaVerifiedAt:done?new Date():null,// An unknown sign-in time counts as now only to finish setting up two-step verification.
    recentAuthenticatedAt:authenticatedAt??new Date(),ssoTenantId});
  return {cookie:issued.cookie,body:done?{ok:true,csrfToken:issued.csrfToken}:{mfaEnrollmentRequired:true,csrfToken:issued.csrfToken}};
 };
 const openSession=token=>sessionService.authenticate(token);
 const ownSession=(session,identityId,tenantId)=>session?.identity.identityId===identityId&&session.tenantId===tenantId;
 // The provider's answer for someone already signed in. The open session is only ever made recent, never replaced, so
 // a confirmation that cannot succeed costs nothing. A sign-in the provider did not date may have been its own old
 // session: it counts only where there is no password to ask for, and then only with the authenticator code.
 const confirmSignIn=async(token,{identity:account,tenantId,authenticatedAt})=>{
  const session=await openSession(token);
  if(!ownSession(session,account.identityId,tenantId))return {error:'session_ended'};
  if(authenticatedAt&&!sessionService.isRecent({recentAuthenticatedAt:authenticatedAt}))return {error:'stale'};
  const required=await sso.required(session.membership,session.identity.normalizedEmail),factor=await mfaService.status(account.identityId);
  if(!authenticatedAt&&!(required&&factor.enabled))return {error:required?'sign_in_again':'use_password'};
  if(factor.enabled){
   const challenge=await mfaService.createChallenge(account.identityId);
   await sso.rememberChallenge({challengeToken:challenge.challengeToken,tenantId,identityId:account.identityId,expiresAt:challenge.expiresAt,authenticatedAt,confirming:true});
   return {challengeToken:challenge.challengeToken};
  }
  // With no code, only where a fresh sign-in would not send them to set two-step verification up.
  if(!factor.turnedOff||requiresTwoStep(await identityService.listActiveMemberships(account.identityId)))return {error:'setup_two_step'};
  return await sessionService.confirm(token,session,authenticatedAt)?{}:{error:'session_ended'};
 };
 app.post('/api/auth/login',async(req,res)=>{
  const step=await completeSignIn(await identityService.authenticatePassword(req.body||{}));
  if(!step.body)return noWorkspace(res,step.held);
  if(step.cookie)res.setHeader('Set-Cookie',step.cookie);
  res.json(step.body);
 });
 app.post('/api/auth/mfa/verify',async(req,res)=>{
  // Looked up first: a sign-in cancelled since must not fall through to what a password would allow.
  const bound=sso?await sso.challengeBinding(req.body?.challengeToken):null;
  const ended=()=>res.status(403).json({code:'SSO_ENDED',error:'Single sign-on changed while you were signing in. Start again.'});
  if(bound&&!bound.usable)return ended();
  // A confirmation is finished only by the browser holding the session being confirmed; checked before a code is used up.
  const token=cookieValue(req.headers.cookie,sessionService.cookieName),confirmed=bound?.confirming?await openSession(token):null;
  if(bound?.confirming&&!ownSession(confirmed,bound.identityId,bound.tenantId))unauthenticated();
  const verified=await mfaService.verifyChallenge(req.body?.challengeToken,req.body?.code).catch(reported(req,res));
  const held=await identityService.listActiveMemberships(verified.identity.identityId);
  if(bound&&bound.identityId!==verified.identity.identityId)return ended();
  const ssoTenantId=bound?.tenantId??null;
  // After single sign-on the sign-in is as old as the provider says. Where it does not say, the code alone counts only
  // for someone with no password to give instead.
  const provenAt=async membership=>{
   if(!bound)return new Date();
   if(bound.authenticatedAt)return bound.authenticatedAt;
   return await sso.required(membership,verified.identity.normalizedEmail)?new Date():new Date(0);
  };
  if(bound?.confirming){
   if(!await sessionService.confirm(token,confirmed,await provenAt(confirmed.membership)))unauthenticated();
   return res.json({ok:true,csrfToken:confirmed.csrfToken});
  }
  const open=ssoTenantId?held.filter(item=>item.tenantId===ssoTenantId):await passwordMemberships(held,verified.identity.normalizedEmail);
  const membership=await sessionService.signInMembership(open);
  if(!membership)return noWorkspace(res,ssoTenantId||open.length?[]:held);
  const issued=await sessionService.issue({identity:verified.identity,membership,mfaVerifiedAt:new Date(),recentAuthenticatedAt:await provenAt(membership),ssoTenantId});
  res.setHeader('Set-Cookie',issued.cookie);res.json({ok:true,csrfToken:issued.csrfToken});
 });
 app.post('/api/auth/mfa/enroll',identity,csrf,recent,async(req,res)=>{
  // A signed-in person adds an authenticator from the account page, which asks for the password first.
  if(req.productionSession.mfaVerifiedAt)return forbidden('Turn on two-step verification from Account security.');
  res.json(await mfaService.beginEnrollment(req.productionSession.identityId));
 });
 app.post('/api/auth/mfa/confirm',identity,csrf,recent,mfaConfirmationRateLimit,async(req,res)=>res.json(await mfaService.confirmEnrollment(req.productionSession.identityId,req.body?.code,{sessionToken:req.productionSessionToken})));
 app.post('/api/auth/mfa/recovery/reset',identity,csrf,mfaConfirmationRateLimit,async(req,res)=>{
  // Refused before the password is looked at, so the answer cannot say whether it was right.
  await mfaService.assertRecoveryDeliveryPending(req.productionSession.identityId);
  const account=await identityService.authenticatePassword({email:req.productionSession.identity.normalizedEmail,password:req.body?.password});
  if(account.identityId!==req.productionSession.identityId)return forbidden('Password reproof did not match the current identity.');
  const reset=await mfaService.resetPendingRecoveryDelivery(account.identityId,{sessionToken:req.productionSessionToken});
  const issued=await sessionService.issue({identity:{...account,securityVersion:reset.securityVersion},membership:req.productionSession.membership,mfaVerifiedAt:null,recentAuthenticatedAt:new Date(),ssoTenantId:req.productionSession.ssoTenantId});
  res.setHeader('Set-Cookie',issued.cookie);res.json({recoveryCodes:reset.recoveryCodes,recoveryAcknowledgementRequired:true,csrfToken:issued.csrfToken});
 });
 app.post('/api/auth/mfa/recovery/ack',identity,csrf,recent,async(req,res)=>{await mfaService.acknowledgeRecoveryCodes(req.productionSession.identityId,{sessionToken:req.productionSessionToken});res.setHeader('Set-Cookie',sessionService.clearCookie());res.json({ok:true,reauthenticationRequired:true,sessionCleanupConfirmed:true});});
 const refuseSwitchWithoutTwoStep=req=>async membership=>{
  if(sso&&req.productionSession.ssoTenantId!==membership.tenantId&&await sso.required(membership,req.productionSession.identity.normalizedEmail))
   persistenceFail(PERSISTENCE_CODES.CONFLICT,'That workspace requires single sign-on.',{refusal:'That workspace requires single sign-on. Sign out, then choose “Sign in with single sign-on”.'});
  if(requiresTwoStep([membership])&&!(await mfaService.status(req.productionSession.identityId)).enabled)forbidden('Sign out and sign in again to set up two-step verification for that workspace.');
 };
 const owner=roleCheck((req,res,next)=>{
  if(req.productionSession?.membership?.role!=='owner')return forbidden('Only a workspace owner can manage members.');
  next();
 });
 const ownerContext=req=>({session:req.productionSession,sessionToken:req.productionSessionToken});
 const pageQuery=memberPage.extend({limit:z.string().regex(/^[1-9]\d{0,2}$/).transform(Number).pipe(z.number().max(100)).optional()});
 const invitations='/api/auth/invitations';
 const bodyOnly=(req,res,next)=>{
  if(Object.keys(req.query).length||!req.is('application/json'))persistenceFail(PERSISTENCE_CODES.INVALID,'Use a JSON request without query parameters.');
  next();
 };
 // Starting a reset here is by email only; without email delivery an operator starts one from the command line.
 if(passwordReset)app.get('/api/auth/password-reset',(req,res)=>res.json({email:passwordReset.emailEnabled===true}));
 if(passwordReset?.emailEnabled)app.post('/api/auth/password-reset/request',bodyOnly,(req,res)=>{
  if(req.get('Origin')!==appOrigin)return forbidden('The request origin was refused.');
  void passwordReset.request(req.body);
  res.status(202).json({ok:true});
 });
 // Finishes a reset. It signs nobody in.
 if(passwordReset)app.post('/api/auth/password-reset/complete',bodyOnly,async(req,res)=>{
  if(req.get('Origin')!==appOrigin)return forbidden('The request origin was refused.');
  res.json(await passwordReset.complete(req.body));
 });
 app.get(invitations,tenant,recent,owner,async(req,res)=>{
  const page=pageQuery.safeParse(req.query);
  if(!page.success)persistenceFail(PERSISTENCE_CODES.INVALID,'Invalid invitation list request.');
  res.json(await identityService.listManagedInvitations({...ownerContext(req),page:page.data}));
 });
 app.post(invitations,tenant,csrf,recent,owner,invitationIssueLimit,bodyOnly,async(req,res)=>{
  try{
   const result=await identityService.issueManagedInvitation({...ownerContext(req),body:req.body});
   res.status(201).json(result);
  }catch(error){
   if(error?.code!==PERSISTENCE_CODES.UNAVAILABLE)throw error;
   if(error.detail?.delivery==='limit')return res.status(429).json({code:'INVITATION_LIMIT',error:'Invitation limit reached. Try again tomorrow.'});
   if(error.detail?.delivery==='disabled')return res.status(503).json({code:'INVITATION_DELIVERY_DISABLED',error:'Invitation delivery is unavailable.'});
   if(error.detail?.delivery==='unconfirmed')return res.status(503).json({code:'INVITATION_DELIVERY_UNCONFIRMED',error:'Delivery could not be confirmed. Check pending invitations.'});
   throw error;
  }
 });
 app.post(invitations+'/:invitationId/revoke',tenant,csrf,recent,owner,bodyOnly,async(req,res)=>{
  res.json(await identityService.revokeManagedInvitation({...ownerContext(req),invitationId:req.params.invitationId,body:req.body}));
 });
 const recipient=(req,res,next)=>{
  if(req.get('Origin')!==appOrigin)return forbidden('The request origin was refused.');
  // Someone proving an account by password is treated as signed out: a leftover cookie, perhaps for a suspended workspace, is not used.
  if(req.body?.existingAccount===true||!cookieValue(req.headers.cookie,sessionService.cookieName))return next();
  return tenant(req,res,error=>error?next(error):csrf(req,res,denial=>denial?next(denial):recent(req,res,next)));
 };
 // Account security acts only on the signed-in identity: no route or body carries an identity ID.
 const account='/api/auth/account';
 const code=z.string().max(16),current=z.string().min(1).max(4096);
 const command=(schema,req)=>{
  const parsed=schema.safeParse(req.body);
  if(!parsed.success)persistenceFail(PERSISTENCE_CODES.INVALID,'Invalid account security request.');
  return parsed.data;
 };
 const passwordChange=z.strictObject({currentPassword:current,newPassword:passwordRule,code:code.optional()}).refine(input=>input.newPassword!==input.currentPassword);
 const recoveryReplacement=z.strictObject({currentPassword:current,code});
 const passwordOnly=z.strictObject({currentPassword:current});
 // With two-step verification off there is no code to ask for; the password is still proven.
 const provePassword=async(req,password)=>{
  const proven=await identityService.authenticatePassword({email:req.productionSession.identity.normalizedEmail,password});
  if(proven.identityId!==req.productionSession.identityId)return forbidden('Password reproof did not match the current identity.');
  return proven;
 };
 const prove=(req,res,input)=>mfaService.stepUp(req.productionSession.identityId,input.code,async()=>{
  const proven=await identityService.authenticatePassword({email:req.productionSession.identity.normalizedEmail,password:input.currentPassword});
  return proven.identityId===req.productionSession.identityId?proven:null;
 }).catch(reported(req,res));
 app.post(account+'/password',tenant,csrf,recent,accountProofRateLimit,bodyOnly,async(req,res)=>{
  const input=command(passwordChange,req);
  // A request without a code is accepted only for an account that has two-step verification off.
  const off=input.code===undefined&&!(await mfaService.status(req.productionSession.identityId)).enabled;
  const proven=off?await provePassword(req,input.currentPassword).catch(reported(req,res)):await prove(req,res,input);
  const changed=await identityService.changeOwnPassword({account:proven,password:input.newPassword});
  const issued=await sessionService.issue({identity:changed,membership:req.productionSession.membership,mfaVerifiedAt:new Date(),recentAuthenticatedAt:new Date(),ssoTenantId:req.productionSession.ssoTenantId});
  res.setHeader('Set-Cookie',issued.cookie);res.json({ok:true,csrfToken:issued.csrfToken});
 });
 app.post(account+'/recovery-codes',tenant,csrf,recent,accountProofRateLimit,bodyOnly,async(req,res)=>{
  await prove(req,res,command(recoveryReplacement,req));
  const replaced=await mfaService.regenerateRecoveryCodes(req.productionSession.identityId,{sessionToken:req.productionSessionToken});
  res.json({recoveryCodes:replaced.recoveryCodes,recoveryAcknowledgementRequired:true});
 });
 app.get(account+'/mfa',tenant,async(req,res)=>{
  const [factor,memberships]=await Promise.all([mfaService.status(req.productionSession.identityId),identityService.listActiveMemberships(req.productionSession.identityId)]);
  res.json({enabled:factor.enabled,required:requiresTwoStep(memberships)});
 });
 app.post(account+'/mfa/disable',tenant,csrf,recent,accountProofRateLimit,bodyOnly,async(req,res)=>{
  const input=command(recoveryReplacement,req);
  if(requiresTwoStep(await identityService.listActiveMemberships(req.productionSession.identityId)))return forbidden('Owners and administrators keep two-step verification on.');
  // Refused before a code is spent. A password set under the earlier 14-character rule cannot become the only proof.
  if(!passwordRule.safeParse(input.currentPassword).success)persistenceFail(PERSISTENCE_CODES.INVALID,'Two-step verification can be turned off only with a password of 15 or more characters.');
  await prove(req,res,input);
  await mfaService.disable(req.productionSession.identityId,{sessionToken:req.productionSessionToken});
  res.json({ok:true});
 });
 app.post(account+'/mfa/enable',tenant,csrf,recent,accountProofRateLimit,bodyOnly,async(req,res)=>{
  await provePassword(req,command(passwordOnly,req).currentPassword).catch(reported(req,res));
  res.json(await mfaService.beginEnrollment(req.productionSession.identityId));
 });
 app.post(account+'/sessions/revoke-others',tenant,csrf,recent,sessionRevokeRateLimit,bodyOnly,async(req,res)=>{
  command(z.strictObject({}),req);
  const result=await sessionService.revokeOthers(req.productionSessionToken,req.productionSession);
  res.json({ok:true,revoked:result.revoked});
 });
 // Read-only summary of the signed-in person. Nothing in the request chooses whose.
 app.get(account,tenant,async(req,res)=>{
  const {identity,membership}=req.productionSession;
  res.json({email:identity.normalizedEmail,displayName:identity.displayName,role:membership.role,sessions:await sessionService.listOwn(req.productionSessionToken,req.productionSession)});
 });
 app.post(account+'/profile',tenant,csrf,recent,profileRateLimit,bodyOnly,async(req,res)=>{
  const {displayName}=command(z.strictObject({displayName:profileName}),req);
  const renamed=await identityService.renameSelf({identityId:req.productionSession.identityId,displayName});
  res.json({displayName:renamed.displayName});
 });
 const startEnrollment=async(accepted,res)=>{
  const issued=await sessionService.issue({identity:accepted.identity,membership:accepted.membership,mfaVerifiedAt:null});
  res.setHeader('Set-Cookie',issued.cookie);
  res.json({accepted:true,mfaEnrollmentRequired:true,csrfToken:issued.csrfToken});
 };
 app.post('/api/auth/first-owner/accept',bodyOnly,async(req,res)=>{
  if(req.get('Origin')!==appOrigin)return forbidden('The request origin was refused.');
  // Never consume an owner invitation over an existing session, including pending MFA or duplicate cookies.
  const hasSessionCookie=String(req.headers.cookie||'').split(';').some(part=>part.split('=',1)[0].trim()===sessionService.cookieName);
  if(hasSessionCookie)return forbidden('Sign out before setting up a workspace.');
  const accepted=await identityService.acceptFirstOwner({body:req.body});
  if(accepted?.membership?.role!=='owner')return forbidden('Owner setup could not be verified.');
  return startEnrollment(accepted,res);
 });
 app.post(invitations+'/accept',bodyOnly,recipient,async(req,res)=>{
  // The same check, count and lockout as signing in.
  const proveSecondStep=async(identityId,code)=>{
   if(!(await mfaService.status(identityId)).enabled)return;
   const {challengeToken}=await mfaService.createChallenge(identityId);
   await mfaService.verifyChallenge(challengeToken,code).catch(reported(req,res));
  };
  const accepted=await identityService.acceptManagedInvitation({...ownerContext(req),body:req.body,proveSecondStep});
  // Signs nobody in: the person now signs in as usual, which applies the new workspace's own rules.
  if(req.body.existingAccount===true)return res.json({accepted:true,mfaEnrollmentRequired:false,signInRequired:true});
  if(req.productionSession)return res.json({accepted:true,mfaEnrollmentRequired:false});
  return startEnrollment(accepted,res);
 });
 const teams='/api/auth/teams';
 const teamHandler=(method,status=200)=>async(req,res)=>{
  if(Object.keys(req.query).length)persistenceFail(PERSISTENCE_CODES.INVALID,'Unexpected team parameters.');
  try{
   const result=await identityService[method]({...req.params,...ownerContext(req),body:req.body});
   res.status(status).json(result);
  }catch(error){
   if(error?.code!==PERSISTENCE_CODES.CONFLICT)throw error;
   const code=error.detail?.limit;
   if(code==='CORE_MEMBER_LIMIT')return res.status(409).json({code,error:'Team management supports up to 500 active members.'});
   if(code==='CORE_ROLE_LIMIT')return res.status(409).json({code,error:'You can have up to 100 roles, including archived roles.'});
   if(code==='CORE_TEAM_LIMIT')return res.status(409).json({code,error:'Team management supports up to 100 teams, including archived teams.'});
   throw error;
  }
 };
 app.get(teams,tenant,recent,owner,teamHandler('listCoreTeams'));
 app.post(teams,tenant,csrf,recent,owner,bodyOnly,teamHandler('createCoreTeam',201));
 app.post(teams+'/roles',tenant,csrf,recent,owner,bodyOnly,teamHandler('createCoreRole',201));
 app.post(teams+'/roles/:roleId',tenant,csrf,recent,owner,bodyOnly,teamHandler('updateCoreRole'));
 app.post(teams+'/:teamId',tenant,csrf,recent,owner,bodyOnly,teamHandler('updateCoreTeam'));
 app.post(teams+'/access/:identityId',tenant,csrf,recent,owner,bodyOnly,teamHandler('changeCoreAccess'));
 app.get('/api/auth/members',tenant,recent,owner,async(req,res)=>{
  const page=pageQuery.safeParse(req.query);
  if(!page.success)persistenceFail(PERSISTENCE_CODES.INVALID,'Invalid member list request.');
  res.json(await identityService.listManageableMembers({...ownerContext(req),...page.data}));
 });
 app.patch('/api/auth/members/:identityId',tenant,csrf,recent,owner,async(req,res)=>{
  const edit=memberChange.safeParse(req.body);
  if(!edit.success||Object.keys(req.query).length||!z.string().uuid().safeParse(req.params.identityId).success){
   persistenceFail(PERSISTENCE_CODES.INVALID,'Invalid member change.');
  }
  const member=await identityService.changeManagedMember({...ownerContext(req),identityId:req.params.identityId,...edit.data});
  res.json({member});
 });
 app.get('/api/auth/tenants',tenant,async(req,res)=>res.json({memberships:await identityService.listActiveMemberships(req.productionSession.identityId)}));
 app.post('/api/auth/tenant',tenant,csrf,async(req,res)=>{const issued=await sessionService.switchTenant(req.productionSessionToken,req.body?.membershipId,{admit:refuseSwitchWithoutTwoStep(req)});res.setHeader('Set-Cookie',issued.cookie);res.json({csrfToken:issued.csrfToken,tenantId:issued.session.tenantId});});
 app.get('/api/auth/me',tenant,(req,res)=>res.json({identity:publicIdentity(req.productionSession.identity),membership:req.productionSession.membership,mfaVerifiedAt:req.productionSession.mfaVerifiedAt,recentSignIn:sessionService.isRecent(req.productionSession),csrfToken:req.productionSession.csrfToken}));
 app.post('/api/auth/logout',identity,csrf,async(req,res)=>{const result=await sessionService.logout(req.productionSessionToken);res.setHeader('Set-Cookie',result.cookie);res.json({ok:true});});
 if(sso)installSsoRoutes(app,{sso,identity,tenant,csrf,recent,appOrigin,bodyOnly,cookieValue,completeSignIn,confirmSignIn,sessionCookie:sessionService.cookieName});
 return {requireIdentitySession:identity,requireTenantSession:tenant,requireCsrf:csrf,requireRecentAuthentication:recent};
}
