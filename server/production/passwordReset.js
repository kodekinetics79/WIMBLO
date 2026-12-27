// Operator-run password reset without email. Only scripts/reset-password.mjs starts one; the web app can only finish one.
import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {claimSigner,passwordRule} from './identityService.js';
import {identitySecurityBinding} from './mfaService.js';

export const RESET_TTL_MS=30*60*1000;
export const derivePasswordResetSecret=sessionSecret=>createHmac('sha256',sessionSecret).update('wimblo/password-reset/v1').digest('base64url');

const resetClaims=z.strictObject({
 kind:z.literal('password-reset-v1'),resetId:z.string().uuid(),identityId:z.string().uuid(),
 expiresAt:z.string().datetime(),nonce:z.string().min(1),binding:z.string().regex(/^[a-f0-9]{64}$/)
});
const completion=z.strictObject({token:z.unknown(),password:passwordRule});
// One answer for every way a link can fail.
const unavailable=()=>persistenceFail(PERSISTENCE_CODES.CONFLICT,'Reset link is invalid or unavailable.');
const refuse=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);

export function createPasswordResets({repository,secret,linkOrigin=null,passwordHash,clock=()=>new Date()}={}){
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
  const resetId=randomUUID(),expiresAt=new Date(now()+RESET_TTL_MS).toISOString(),binding=identitySecurityBinding(identity);
  const token=signer.sign({kind:'password-reset-v1',resetId,identityId:identity.identityId,expiresAt,nonce:randomBytes(32).toString('base64url'),binding});
  await repository.issuePasswordReset({identityId:identity.identityId,resetId,token,binding,expiresAt,withoutTwoStep,actorIdentityId:actor.identityId,operator:actor.label});
  // The fragment is never sent to a server, so the link stays out of request logs.
  return {link:`${linkOrigin}/#reset=${token}`,resetId,expiresAt};
 }

 async function cancel({email,actor}){
  const identity=await accountFor(email);
  return repository.cancelPasswordReset({identityId:identity.identityId,actorIdentityId:actor.identityId,operator:actor.label});
 }

 async function complete(input){
  const parsed=completion.safeParse(input);
  if(!parsed.success)refuse('Use 14 to 256 characters for the new password.');
  const {token,password}=parsed.data,claims=claimsOf(token);
  // Signature and expiry come first, so a made-up link costs no password hashing.
  if(!claims||new Date(claims.expiresAt).getTime()<=now())unavailable();
  await repository.completePasswordReset({identityId:claims.identityId,resetId:claims.resetId,token,binding:claims.binding,passwordHash:await passwordHash(password)});
  return {ok:true};
 }

 return Object.freeze({issue,cancel,complete,resetIdOf:token=>claimsOf(token)?.resetId??null});
}
