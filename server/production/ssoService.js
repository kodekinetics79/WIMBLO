// Single sign-on with a workspace's own OpenID Connect provider (authorization code, PKCE, state, nonce).
// What the provider says is trusted only for people already in that workspace, on an email domain it has proven it owns.
import {createHash,randomBytes} from 'node:crypto';
import * as oidc from 'openid-client';
import {z} from 'zod';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {createMfaSecretProtector} from '../mfa.js';

const hash=value=>createHash('sha256').update(String(value),'utf8').digest('hex');
const refuse=message=>persistenceFail(PERSISTENCE_CODES.CONFLICT,message,{refusal:message});
export const SIGN_IN_LIFETIME_MS=10*60_000;
export const CALLBACK_PATH='/api/auth/sso/callback';
const GOOGLE='https://accounts.google.com';
const DOMAIN_LIMIT=10;
// Nobody who runs a workspace owns these, so they can never be proven.
const PUBLIC_DOMAINS=new Set(['gmail.com','googlemail.com','outlook.com','hotmail.com','live.com','msn.com','yahoo.com','icloud.com','me.com','aol.com','proton.me','protonmail.com','gmx.com','zoho.com','mail.com']);
const emailDomain=email=>String(email||'').trim().toLowerCase().split('@')[1]??'';
const domainName=z.string().trim().toLowerCase().max(253).regex(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/);
const connectionInput=z.strictObject({
 issuer:z.string().trim().max(500),clientId:z.string().trim().min(1).max(500),
 clientSecret:z.string().trim().min(1).max(2000).optional(),expectedVersion:z.number().int().nonnegative()});
const policyInput=z.strictObject({enabled:z.boolean(),required:z.boolean(),expectedVersion:z.number().int().positive()});
const ISSUER_HELP='Enter the issuer address your provider shows, starting with https://.';

export function normalizeIssuer(value){
 let url;try{url=new URL(value);}catch{refuse(ISSUER_HELP);}
 if(url.protocol!=='https:'||url.search||url.hash||url.username||url.password||url.port)refuse(ISSUER_HELP);
 if(url.hostname==='login.microsoftonline.com'&&!/^\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/v2\.0\/?$/i.test(url.pathname))
  refuse('For Microsoft, use your own directory: https://login.microsoftonline.com/YOUR-TENANT-ID/v2.0. The shared "common" address would let any Microsoft organization in.');
 // Discovery compares the provider's own issuer exactly, so keep what was typed apart from a bare trailing slash.
 return url.pathname==='/'?url.origin:value;
}

// Google and Okta send email_verified. Microsoft Entra sends xms_edov (domain owner verified) when it is added as a claim.
export function verifiedEmail(claims){
 const email=typeof claims?.email==='string'?claims.email.trim().toLowerCase():'';
 if(!/^[^\s@]+@[^\s@]+$/.test(email)||email.length>320||claims.email_verified===false)return null;
 return claims.email_verified===true||[true,'true',1,'1'].includes(claims.xms_edov)?email:null;
}

export function createSsoService({repository,controlRepository,key,appOrigin,network,mode=async()=>'on',clock=()=>new Date()}){
 const protector=createMfaSecretProtector(key),configurations=new Map();
 // Each workspace registers its own address, so another workspace's provider cannot send its answer here.
 const redirectUri=tenantId=>`${appOrigin}${CALLBACK_PATH}/${tenantId}`;
 const time=()=>new Date(clock()).getTime();
 const context=tenantId=>`sso:${tenantId}`;

 const clientAuth=secret=>{const basic=oidc.ClientSecretBasic(secret),post=oidc.ClientSecretPost(secret);
  return(as,...rest)=>(as.token_endpoint_auth_methods_supported?.includes('client_secret_basic')===false?post:basic)(as,...rest);};
 async function configuration(connection){
  const cacheKey=`${connection.tenantId}:${connection.version}`,held=configurations.get(cacheKey);
  if(held&&held.until>time())return held.value;
  const secret=protector.decrypt(connection.secretCiphertext,context(connection.tenantId));
  // Without enableNonRepudiationChecks the library trusts the token connection and does not check the ID token's signature.
  const value=await oidc.discovery(new URL(connection.issuer),connection.clientId,undefined,clientAuth(secret),
   {[oidc.customFetch]:network.fetch,execute:[oidc.enableNonRepudiationChecks],timeout:15});
  if(configurations.size>500)configurations.clear();
  configurations.set(cacheKey,{value,until:time()+10*60_000});
  return value;
 }

 async function authorize(connection,{purpose,actorIdentityId=null}){
  let config;try{config=await configuration(connection);}
  catch{refuse('Wimblo could not read your provider’s settings. Check the issuer address and try again.');}
  const state=oidc.randomState(),nonce=oidc.randomNonce(),verifier=oidc.randomPKCECodeVerifier(),browser=randomBytes(32).toString('base64url');
  await repository.saveSignIn({stateHash:hash(state),tenantId:connection.tenantId,browserHash:hash(browser),secretsCiphertext:protector.encrypt(JSON.stringify({nonce,verifier}),context(connection.tenantId)),
   purpose,actorIdentityId,connectionVersion:connection.version,expiresAt:new Date(time()+SIGN_IN_LIFETIME_MS)});
  const url=oidc.buildAuthorizationUrl(config,{redirect_uri:redirectUri(connection.tenantId),scope:'openid email profile',state,nonce,
   code_challenge:await oidc.calculatePKCECodeChallenge(verifier),code_challenge_method:'S256',response_type:'code',
   // Ask the provider to sign the person in again rather than reuse its own session. Google has no such option.
   prompt:connection.issuer===GOOGLE?'select_account':'login',
   // To confirm, the sign-in must be newer than the 15 minutes a sign-in counts as recent. This also asks for auth_time.
   ...(purpose==='confirm'?{max_age:15*60}:{})});
  return {url:url.toString(),browser};
 }

 const usable=async connection=>Boolean(connection?.enabled)&&await mode(connection.tenantId)!=='off';
 const activeTenant=async tenantId=>(await controlRepository.getTenantState(tenantId))?.status==='active';
 const verifiedDomains=async tenantId=>new Set((await repository.domains(tenantId)).filter(item=>item.verified).map(item=>item.domain));

 // Owners keep password sign-in, so a broken provider cannot lock the workspace out. So do people on other domains
 // (volunteers on personal email), whom the provider does not manage.
 async function required(membership,email){
  if(membership.role==='owner')return false;
  const connection=await repository.connection(membership.tenantId);
  if(!connection?.required||!await usable(connection))return false;
  return (await verifiedDomains(membership.tenantId)).has(emailDomain(email));
 }

 async function settings(tenantId){
  const [connection,domains,links]=await Promise.all([repository.connection(tenantId),repository.domains(tenantId),repository.links(tenantId)]);
  return {redirectUri:redirectUri(tenantId),
   connection:connection?{issuer:connection.issuer,clientId:connection.clientId,enabled:connection.enabled,required:connection.required,tested:connection.testedAt!==null,version:connection.version}:null,
   domains:domains.map(item=>({domain:item.domain,verified:item.verified,recordName:`_wimblo.${item.domain}`,recordValue:`wimblo-verification=${item.token}`})),
   links};
 }
 const changed='Single sign-on settings changed. Refresh and try again.';
 const write=(actor,action,expectedVersion,details,decide)=>repository.writeConnection({tenantId:actor.tenantId,actorIdentityId:actor.identityId,action,details},
  (current,version)=>{if(version!==expectedVersion)refuse(changed);return decide(current);});

 async function saveConnection(actor,body){
  const parsed=connectionInput.safeParse(body);
  if(!parsed.success)refuse('Enter the issuer address, client ID and client secret from your provider.');
  const {clientId,clientSecret,expectedVersion}=parsed.data,issuer=normalizeIssuer(parsed.data.issuer);
  await write(actor,'sso.settings_saved',expectedVersion,{issuer,secretChanged:clientSecret!==undefined},current=>{
   const same=current&&current.issuer===issuer&&current.clientId===clientId;
   // A kept secret must never be sent to an address it was not entered for.
   if(!same&&clientSecret===undefined)refuse('Enter the client secret again when you change the issuer or client ID.');
   // Any change must pass the test again before it lets anyone in.
   return {issuer,clientId,secretCiphertext:clientSecret===undefined?current.secretCiphertext:protector.encrypt(clientSecret,context(actor.tenantId)),enabled:false,required:false,testedAt:null};
  });
  return settings(actor.tenantId);
 }
 async function savePolicy(actor,body){
  const parsed=policyInput.safeParse(body);if(!parsed.success)refuse(changed);
  const {enabled,required:requireSso,expectedVersion}=parsed.data,domains=await verifiedDomains(actor.tenantId);
  await write(actor,'sso.policy_saved',expectedVersion,{enabled,required:requireSso},current=>{
   if(!current)refuse(changed);
   if(requireSso&&!enabled)refuse('Turn single sign-on on before requiring it.');
   if(enabled&&!current.testedAt)refuse('Use Test sign-in first. It must succeed with these settings.');
   if(enabled&&!domains.size)refuse('Verify at least one email domain first.');
   return {...current,enabled,required:requireSso};
  });
  return settings(actor.tenantId);
 }
 async function removeConnection(actor,body){
  await write(actor,'sso.settings_removed',body?.expectedVersion,{},current=>{if(!current)refuse(changed);return null;});
  return settings(actor.tenantId);
 }

 async function addDomain(actor,value){
  const parsed=domainName.safeParse(value);
  if(!parsed.success)refuse('Enter a domain such as example.org.');
  if(PUBLIC_DOMAINS.has(parsed.data))refuse('That is a public email service. Use a domain your organization owns.');
  const result=await repository.addDomain({tenantId:actor.tenantId,domain:parsed.data,token:randomBytes(24).toString('base64url'),actorIdentityId:actor.identityId,limit:DOMAIN_LIMIT});
  if(result==='limit')refuse(`A workspace can have up to ${DOMAIN_LIMIT} domains.`);
  return settings(actor.tenantId);
 }
 async function verifyDomain(actor,domain){
  const found=(await repository.domains(actor.tenantId)).find(item=>item.domain===domain);
  if(!found)refuse(changed);
  if(!found.verified){
   let records=[];try{records=await network.resolveTxt(`_wimblo.${found.domain}`);}catch{}
   if(!records.some(parts=>parts.join('').trim()===`wimblo-verification=${found.token}`))refuse('The TXT record was not found yet. New DNS records can take a while to appear; try again later.');
   if(!await repository.markDomainVerified({tenantId:actor.tenantId,domain:found.domain,actorIdentityId:actor.identityId}))refuse('That domain is already verified by another workspace.');
  }
  return settings(actor.tenantId);
 }
 async function removeDomain(actor,domain){
  await repository.removeDomain({tenantId:actor.tenantId,domain:String(domain),actorIdentityId:actor.identityId});
  return settings(actor.tenantId);
 }
 async function unlink(actor,identityId){
  if(!z.uuid().safeParse(identityId).success)refuse(changed);
  await repository.unlink({tenantId:actor.tenantId,identityId,actorIdentityId:actor.identityId});
  return settings(actor.tenantId);
 }

 async function startTest(actor){
  const connection=await repository.connection(actor.tenantId);
  if(!connection)refuse('Save your provider’s details first.');
  if(!(await verifiedDomains(actor.tenantId)).size)refuse('Verify at least one email domain first.');
  return authorize(connection,{purpose:'test',actorIdentityId:actor.identityId});
 }
 // Null for an address whose domain no workspace signs in with.
 async function start(email){
  const domain=emailDomain(typeof email==='string'?email.slice(0,320):'');
  const found=domain?await repository.verifiedDomain(domain):null;
  if(!found)return null;
  const connection=await repository.connection(found.tenantId);
  if(!await usable(connection)||!await activeTenant(found.tenantId))return null;
  return authorize(connection,{purpose:'signin'});
 }

 async function callback({search,browser,workspace}){
  const params=new URLSearchParams(search),state=params.get('state');
  if(!state||!browser)return {ok:false,code:'expired'};
  const pending=await repository.takeSignIn({stateHash:hash(state),browserHash:hash(browser)});
  if(!pending)return {ok:false,code:'expired'};
  const {tenantId,purpose}=pending,test=purpose==='test';
  // Checked before any token request: a code from one provider must never reach another's token endpoint.
  if(workspace!==tenantId)return {ok:false,code:'expired'};
  const connection=await repository.connection(tenantId);
  if(!connection||connection.version!==pending.connectionVersion)return {ok:false,code:'changed',purpose};
  if(!test&&(!await usable(connection)||!await activeTenant(tenantId)))return {ok:false,code:'off',purpose};
  const rejected=async(code,identityId=null)=>{
   await repository.record({tenantId,identityId,actorIdentityId:test?pending.actorIdentityId:identityId,action:test?'sso.test_failed':'sso.sign_in_refused',details:{reason:code}});
   return {ok:false,code,purpose};
  };
  const {nonce,verifier}=JSON.parse(protector.decrypt(pending.secretsCiphertext,context(tenantId)));
  let claims;
  try{
   const config=await configuration(connection);
   const current=new URL(redirectUri(tenantId));current.search=params.toString();
   const tokens=await oidc.authorizationCodeGrant(config,current,{pkceCodeVerifier:verifier,expectedState:state,expectedNonce:nonce,idTokenExpected:true});
   claims=tokens.claims();
   // Some providers keep the address out of the ID token and give it only from userinfo.
   if(claims.email===undefined&&config.serverMetadata().userinfo_endpoint)claims={...await oidc.fetchUserInfo(config,tokens.access_token,claims.sub),...claims};
  }catch{return rejected('provider');}
  const email=verifiedEmail(claims);
  if(!email)return rejected('email_unverified');
  const domains=await verifiedDomains(tenantId);
  if(!domains.has(emailDomain(email)))return rejected('domain');
  // Google's one issuer serves every account; its hosted-domain claim says which organization this one belongs to.
  if(connection.issuer===GOOGLE&&!domains.has(String(claims.hd??'').toLowerCase()))return rejected('domain');
  if(test){
   await repository.markTested({tenantId,version:connection.version,actorIdentityId:pending.actorIdentityId});
   return {ok:true,purpose};
  }
  const linked=await repository.linkedIdentity({tenantId,issuer:connection.issuer,subject:claims.sub});
  const identity=linked?await controlRepository.getIdentity(linked):await controlRepository.findIdentityByEmail(email);
  if(!identity||identity.status!=='active')return rejected('no_account');
  const membership=(await controlRepository.listMemberships(identity.identityId)).find(item=>item.tenantId===tenantId);
  if(!membership||membership.status!=='active')return rejected('no_account',identity.identityId);
  // A confirmation is for the person already signed in, nobody else.
  if(purpose==='confirm'&&identity.identityId!==pending.actorIdentityId)return rejected('other_account',pending.actorIdentityId);
  if(!linked&&!await repository.link({tenantId,identityId:identity.identityId,issuer:connection.issuer,subject:claims.sub}))return rejected('mismatch',identity.identityId);
  // Without auth_time the provider may have reused an old session of its own, so the time of signing in is unknown.
  const authenticatedAt=Number.isSafeInteger(claims.auth_time)?new Date(Math.min(claims.auth_time*1000,time())):null;
  await repository.record({tenantId,identityId:identity.identityId,action:purpose==='confirm'?'sso.confirm_answered':'sso.signed_in'});
  return {ok:true,purpose,identity,tenantId,authenticatedAt};
 }

 // The connection a signed-in person can confirm through, or null. A provider speaks for its own workspace only, so a
 // session that also opens other workspaces (a password sign-in) is confirmed with the password.
 async function confirmConnection({ssoTenantId,identityId,identity,membership}){
  const connection=await repository.connection(membership.tenantId);
  if(!await usable(connection)||!(await verifiedDomains(membership.tenantId)).has(emailDomain(identity.normalizedEmail)))return null;
  if(!ssoTenantId&&(await controlRepository.listMemberships(identityId)).some(item=>item.status==='active'&&item.tenantId!==membership.tenantId))return null;
  return connection;
 }
 // Whether their provider can confirm it, and whether a password no longer can.
 async function confirmOptions(session){
  if(!await confirmConnection(session))return {available:false,required:false};
  return {available:true,required:await required(session.membership,session.identity.normalizedEmail)};
 }
 async function startConfirm(session){
  const connection=await confirmConnection(session);
  return connection?authorize(connection,{purpose:'confirm',actorIdentityId:session.identityId}):null;
 }

 return Object.freeze({
  settings,saveConnection,savePolicy,removeConnection,addDomain,verifyDomain,removeDomain,unlink,startTest,start,callback,required,confirmOptions,startConfirm,
  async passwordMemberships(memberships,email){
   const flags=await Promise.all(memberships.map(membership=>required(membership,email)));
   return memberships.filter((membership,index)=>!flags[index]);
  },
  rememberChallenge:({challengeToken,tenantId,identityId,expiresAt,authenticatedAt=null,confirming=false})=>repository.saveChallenge({challengeHash:hash(challengeToken),tenantId,identityId,expiresAt:new Date(expiresAt),authenticatedAt,confirming}),
  // Null only for a token single sign-on did not issue. A cancelled one is still bound, and can no longer be used.
  async challengeBinding(challengeToken){
   const bound=typeof challengeToken==='string'?await repository.challenge(hash(challengeToken)):null;
   if(!bound)return null;
   return {tenantId:bound.tenantId,identityId:bound.identityId,authenticatedAt:bound.authenticatedAt,confirming:bound.confirming,
    usable:!bound.revoked&&await usable(await repository.connection(bound.tenantId))&&await activeTenant(bound.tenantId)};
  }
 });
}
