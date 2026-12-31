// Password reset. scripts/reset-password.mjs starts one for an operator; the web app starts one only by email, when email delivery is configured.
import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {claimSigner,passwordRule} from './identityService.js';
import {identitySecurityBinding} from './mfaService.js';

export const RESET_TTL_MS=30*60*1000;
export const EMAILED_RESETS_PER_DAY=3;
export const EMAIL_QUEUE_LIMIT=100;
const stderrLog=line=>process.stderr.write(`${JSON.stringify(line)}\n`);
export const derivePasswordResetSecret=sessionSecret=>createHmac('sha256',sessionSecret).update('wimblo/password-reset/v1').digest('base64url');

const resetClaims=z.strictObject({
 kind:z.literal('password-reset-v1'),resetId:z.string().uuid(),identityId:z.string().uuid(),
 expiresAt:z.string().datetime(),nonce:z.string().min(1),binding:z.string().regex(/^[a-f0-9]{64}$/)
});
const completion=z.strictObject({token:z.unknown(),password:passwordRule});
const emailRequest=z.strictObject({email:z.string().trim().max(254).regex(/^[^\s@]+@[^\s@]+$/)});
// One answer for every way a link can fail.
const unavailable=()=>persistenceFail(PERSISTENCE_CODES.CONFLICT,'Reset link is invalid or unavailable.');
const refuse=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);

export function createPasswordResets({repository,secret,linkOrigin=null,passwordHash,deliver=null,log=stderrLog,clock=()=>new Date()}={}){
 const signer=claimSigner(secret);
 const now=()=>new Date(clock()).getTime();
 const claimsOf=token=>{const parsed=resetClaims.safeParse(signer.open(token));return parsed.success?parsed.data:null;};
 async function accountFor(email){
  const identity=await repository.findIdentityByEmail(String(email??'').trim().toLowerCase());
  if(!identity)refuse('No Wimblo account uses that email address.');
  return identity;
 }

 async function issue({email,actor,allowWithoutTwoStep=false}){
  if(!linkOrigin)refuse('A link origin is required to issue a reset link.');
  const identity=await accountFor(email);
  if(identity.status!=='active')refuse('This account is suspended or closed. A reset cannot reactivate it.');
  const withoutTwoStep=(await repository.getMfaState(identity.identityId))?.state!=='active';
  if(withoutTwoStep&&!allowWithoutTwoStep)refuse('This account has no two-step verification, so whoever holds the link could enrol their own. A second confirmation is required.');
  const {resetId,token,expiresAt}=await record(identity,{withoutTwoStep,actorIdentityId:actor.identityId,operator:actor.label});
  // The fragment is never sent to a server, so the link stays out of request logs.
  return {link:`${linkOrigin}/#reset=${token}`,resetId,expiresAt};
 }

 async function record(identity,details){
  const resetId=randomUUID(),expiresAt=new Date(now()+RESET_TTL_MS).toISOString(),binding=identitySecurityBinding(identity);
  const token=signer.sign({kind:'password-reset-v1',resetId,identityId:identity.identityId,expiresAt,nonce:randomBytes(32).toString('base64url'),binding});
  const recorded=await repository.issuePasswordReset({identityId:identity.identityId,resetId,token,binding,expiresAt,...details});
  return {resetId,token,expiresAt,recorded};
 }

 // One at a time, so a flood of requests cannot take the connection that signing in needs.
 let waiting=0,turn=Promise.resolve(),dropping=false;
 function queued(work){
  if(waiting>=EMAIL_QUEUE_LIMIT){
   if(!dropping)log({level:'error',event:'password_reset_requests_dropped'});
   dropping=true;
   return Promise.resolve(null);
  }
  waiting++;
  const done=turn.then(work);
  turn=done.catch(()=>{}).then(()=>{if(--waiting===0)dropping=false;});
  return done;
 }

 // Only an account with two-step verification is emailed: there, reading the mailbox is not enough to sign in.
 async function prepare(address,by={actorIdentityId:null,operator:'self-service'}){
  const identity=await repository.findIdentityByEmail(address.toLowerCase());
  if(identity?.status!=='active'||(await repository.getMfaState(identity.identityId))?.state!=='active')return null;
  const {token,expiresAt,recorded}=await record(identity,{withoutTwoStep:false,...by,dailyLimit:EMAILED_RESETS_PER_DAY});
  return recorded?{email:identity.normalizedEmail,token,expiresAt}:null;
 }
 // Sending is outside the queue: a slow provider must not hold up the next person.
 async function emailLink(address){
  const message=await queued(()=>prepare(address));
  if(message)await deliver(message);
 }

 const emailEnabled=Boolean(deliver&&linkOrigin);
 // From the platform console: the same email to the same address. Says only whether one went out; the link is never returned.
 async function sendForOperator({email,actorIdentityId}){
  if(!emailEnabled)refuse('Email delivery is not set up.');
  const message=await queued(()=>prepare(email,{actorIdentityId,operator:'platform-console'}));
  if(message)await deliver(message);
  return {sent:Boolean(message)};
 }
 // Refuses a malformed request at once. The rest runs after the caller has answered, so neither the reply
 // nor its timing says whether the address has an account.
 function request(input){
  const parsed=emailRequest.safeParse(input);
  if(!parsed.success)refuse('Enter the email address you sign in with.');
  if(!emailEnabled)return Promise.resolve();
  return emailLink(parsed.data.email).catch(()=>log({level:'error',event:'password_reset_request_failed'}));
 }

 async function cancel({email,actor}){
  const identity=await accountFor(email);
  return repository.cancelPasswordReset({identityId:identity.identityId,actorIdentityId:actor.identityId,operator:actor.label});
 }

 async function complete(input){
  const parsed=completion.safeParse(input);
  if(!parsed.success)refuse('Use 15 to 256 characters for the new password.');
  const {token,password}=parsed.data,claims=claimsOf(token);
  // Signature and expiry come first, so a made-up link costs no password hashing.
  if(!claims||new Date(claims.expiresAt).getTime()<=now())unavailable();
  await repository.completePasswordReset({identityId:claims.identityId,resetId:claims.resetId,token,binding:claims.binding,passwordHash:await passwordHash(password)});
  return {ok:true};
 }

 return Object.freeze({issue,cancel,complete,request,sendForOperator,emailEnabled,resetIdOf:token=>claimsOf(token)?.resetId??null});
}
