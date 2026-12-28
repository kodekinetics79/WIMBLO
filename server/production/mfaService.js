import {createHash,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {MfaError,createMfaSecretProtector,encodeBase32,totp} from '../mfa.js';
import {PERSISTENCE_CODES} from '../persistence/contract.js';

const TTL_MS=5*60*1000;
const RECOVERY_DELIVERY_WINDOW_MS=5*60*1000;
const RECOVERY_DELIVERY_LIFETIME_MS=15*60*1000;
const RECOVERY_DELIVERY_MAX_FAILURES=5;
// Per identity, kept inside the encrypted, versioned MFA state. Sign-in and account step-up count separately, so someone
// who only knows the password cannot use up the signed-in owner's attempts. The sign-in names predate the split.
const VERIFY_WINDOW_MS=15*60*1000;
const VERIFY_MAX_ATTEMPTS=10;
const SIGN_IN_COUNTER={name:'sign_in',attempts:'verifyAttempts',startedAt:'verifyWindowStartedAt'};
const STEP_UP_COUNTER={name:'step_up',attempts:'stepUpAttempts',startedAt:'stepUpWindowStartedAt'};
const RECOVERY_CODE=/^[A-F0-9]{8}-[A-F0-9]{8}$/;
const hash=value=>createHash('sha256').update(value,'utf8').digest('hex');
const fail=(message,status=401,detail)=>{throw Object.assign(new MfaError(message,status),detail);};
const equal=(left,right)=>{const a=Buffer.from(left),b=Buffer.from(right);return a.length===b.length&&timingSafeEqual(a,b);};

export function identitySecurityBinding(identity){
 return hash(JSON.stringify([identity?.passwordHash,identity?.status,identity?.securityVersion]));
}

export function createGlobalMfaService({repository,key,clock=Date.now,issuer='Wimblo'}={}){
 const required=['getIdentity','getMfaState','putMfaState','replaceRecoveryCodes','acknowledgeRecoveryCodeDelivery','consumeRecoveryCode','countRecoveryCodes','createMfaChallenge','getMfaChallenge','updateMfaChallenge'];
 if(!repository||required.some(method=>typeof repository[method]!=='function'))throw new MfaError('The global MFA repository is unavailable.',503);
 const protector=createMfaSecretProtector(key);
 const now=()=>{const value=clock();if(!Number.isSafeInteger(value)||value<0)throw new MfaError('Authenticator clock is unavailable.',503);return value;};
 const activeIdentity=async id=>{const identity=await repository.getIdentity(id);if(!identity||identity.status!=='active')fail('This identity cannot authenticate.');return identity;};
 const protect=(value,id)=>protector.encrypt(JSON.stringify(value),id);
 const unprotect=(value,id)=>{try{return JSON.parse(protector.decrypt(value,id));}catch(error){if(error instanceof MfaError)throw error;throw new MfaError('MFA cannot read this identity’s protected state.',503);}};
 const codes=()=>Array.from({length:8},()=>{const raw=randomBytes(8).toString('hex').toUpperCase();return `${raw.slice(0,8)}-${raw.slice(8)}`;});
 const codeHashes=(id,values)=>values.map(value=>hash(`${id}:${value}`));
 const matchTotp=(secret,code,lastStep,time)=>{
  if(typeof code!=='string'||!/^[0-9]{6}$/.test(code))return null;
  const step=Math.floor(time/30000);
  for(const delta of [0,-1,1]){const candidate=step+delta;if(candidate<0||candidate<=lastStep)continue;const expected=totp(secret,candidate*30000);if(equal(code,expected))return candidate;}
  return null;
 };
 const matchesPendingRetry=(secret,code,lastStep,time)=>{
  if(typeof code!=='string'||!/^[0-9]{6}$/.test(code)||!Number.isSafeInteger(lastStep)||lastStep<0)return false;
  const currentStep=Math.floor(time/30000);
  return Math.abs(currentStep-lastStep)<=1&&equal(code,totp(secret,lastStep*30000));
 };
 const pendingDelivery=(payload,state,time)=>{
  const enrolledAt=new Date(state?.enrolledAt).getTime();
  const issuedAt=Number.isSafeInteger(payload.pendingRecoveryIssuedAt)?payload.pendingRecoveryIssuedAt:Number.isFinite(enrolledAt)?enrolledAt:time;
  const windowStartedAt=Number.isSafeInteger(payload.pendingRecoveryWindowStartedAt)?payload.pendingRecoveryWindowStartedAt:time;
  const legacyFailures=Number.isSafeInteger(payload.pendingRecoveryAttempts)&&payload.pendingRecoveryAttempts>=0?payload.pendingRecoveryAttempts:0;
  const failures=Number.isSafeInteger(payload.pendingRecoveryFailures)&&payload.pendingRecoveryFailures>=0?payload.pendingRecoveryFailures:legacyFailures;
  return {issuedAt,windowStartedAt,failures};
 };
 const setPendingDelivery=(payload,{issuedAt,windowStartedAt,failures})=>{
  payload.pendingRecoveryIssuedAt=issuedAt;payload.pendingRecoveryWindowStartedAt=windowStartedAt;payload.pendingRecoveryFailures=failures;delete payload.pendingRecoveryAttempts;
 };

 // Counts the attempt before anything is compared. Parallel guesses read the same state version, so only one can reserve.
 const contested=error=>{if(error?.code===PERSISTENCE_CODES.CONFLICT)fail('Another sign-in attempt is in progress. Try again.',409);throw error;};
 const writeActive=(identityId,state,payload)=>repository.putMfaState({identityId,state:'active',secretCiphertext:protect(payload,identityId),enrolledAt:state.enrolledAt,expectedVersion:state.version,actorIdentityId:identityId});
 async function reserveAttempt(identity,state,payload,time,counter){
  const startedAt=payload[counter.startedAt],open=Number.isSafeInteger(startedAt)&&startedAt+VERIFY_WINDOW_MS>time;
  const used=open&&Number.isSafeInteger(payload[counter.attempts])?payload[counter.attempts]:0;
  if(used>=VERIFY_MAX_ATTEMPTS)fail('Too many authenticator attempts. Wait before trying again.',429,{lockout:counter.name,lockedUntil:startedAt+VERIFY_WINDOW_MS,account:identity.normalizedEmail});
  payload[counter.attempts]=used+1;if(!open)payload[counter.startedAt]=time;
  return writeActive(identity.identityId,state,payload).catch(contested);
 }
 const clearCounter=(payload,counter)=>{delete payload[counter.attempts];delete payload[counter.startedAt];};
 const clearPendingDelivery=payload=>{for(const name of ['Codes','Attempts','IssuedAt','WindowStartedAt','Failures','Replacement'])delete payload[`pendingRecovery${name}`];};

 // Current password and current authenticator code for a signed-in account change. Recovery codes are not accepted here.
 async function stepUp(identityId,code,reprove){
  const identity=await activeIdentity(identityId),state=await repository.getMfaState(identityId),time=now();
  if(!state||state.state!=='active')fail('MFA is not enabled.',409);
  const payload=unprotect(state.secretCiphertext,identityId),reserved=await reserveAttempt(identity,state,payload,time,STEP_UP_COUNTER);
  let proven=null;
  try{proven=await reprove();}catch(error){if(error?.code!==PERSISTENCE_CODES.INVALID)throw error;}
  const step=matchTotp(payload.secret,code,payload.lastStep,time);
  if(!proven||step===null)fail('Check your password and authenticator code.',400,{stepUpFailed:true});
  // Success clears the count and records the used authenticator step in one versioned write.
  payload.lastStep=step;clearCounter(payload,STEP_UP_COUNTER);await writeActive(identityId,reserved,payload).catch(contested);
  return proven;
 }

 // Only first-enrollment codes are held for redelivery. Replaced codes are not: replacing again covers a lost response.
 const redeliverable=payload=>Array.isArray(payload.pendingRecoveryCodes)&&!payload.pendingRecoveryReplacement;

 const wasOff=(state,payload)=>state?.state==='disabled'||(state?.state==='enrolling'&&payload?.wasOff===true);

 async function status(identityId){
  await activeIdentity(identityId);
  const state=await repository.getMfaState(identityId);
  const payload=state?.secretCiphertext?unprotect(state.secretCiphertext,identityId):null;
  return {required:true,enabled:state?.state==='active',turnedOff:wasOff(state,payload),available:true,recoveryCodesRemaining:state?.state==='active'?await repository.countRecoveryCodes(identityId):0};
 }

 async function beginEnrollment(identityId){
  const identity=await activeIdentity(identityId),time=now(),current=await repository.getMfaState(identityId);
  if(current?.state==='active')fail('MFA is already enabled.',409);
  const secret=encodeBase32(randomBytes(20)),expiresAt=time+TTL_MS;
  const payload={secret,expiresAt,binding:identitySecurityBinding(identity),lastStep:-1,failures:0};
  if(wasOff(current,current?.secretCiphertext?unprotect(current.secretCiphertext,identityId):null))payload.wasOff=true;
  await repository.putMfaState({identityId,state:'enrolling',secretCiphertext:protect(payload,identityId),enrolledAt:null,expectedVersion:current?.version??null,actorIdentityId:identityId});
  return {secret,expiresAt,otpauthUrl:`otpauth://totp/${encodeURIComponent(`${issuer}:${identity.normalizedEmail}`)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`};
 }

 async function confirmEnrollment(identityId,code,{sessionToken=null}={}){
  const identity=await activeIdentity(identityId),time=now(),state=await repository.getMfaState(identityId);
  if(state?.state==='active'){
   const active=unprotect(state.secretCiphertext,identityId);
   if(!redeliverable(active))fail('Enrollment expired. Start again.',409);
   let delivery=pendingDelivery(active,state,time);
   if(delivery.issuedAt+RECOVERY_DELIVERY_LIFETIME_MS<=time)fail('Recovery-code delivery expired. Password reproof is required to reset delivery.',429);
   if(delivery.windowStartedAt+RECOVERY_DELIVERY_WINDOW_MS<=time)delivery={...delivery,windowStartedAt:time,failures:0};
   if(delivery.failures>=RECOVERY_DELIVERY_MAX_FAILURES)fail('Too many recovery-code delivery attempts. Wait before trying again or reproof your password to reset delivery.',429);
   const step=matchTotp(active.secret,code,active.lastStep,time),safeRetry=step===null&&matchesPendingRetry(active.secret,code,active.lastStep,time);
   if(step===null&&!safeRetry){setPendingDelivery(active,{...delivery,failures:delivery.failures+1});await repository.putMfaState({identityId,state:'active',secretCiphertext:protect(active,identityId),enrolledAt:state.enrolledAt,expectedVersion:state.version,actorIdentityId:identityId});fail('Enter a valid unused six-digit authenticator code.',400);}
   setPendingDelivery(active,{...delivery,windowStartedAt:time,failures:0});if(step!==null)active.lastStep=step;
   await repository.putMfaState({identityId,state:'active',secretCiphertext:protect(active,identityId),enrolledAt:state.enrolledAt,expectedVersion:state.version,actorIdentityId:identityId});
   return {enabled:true,recoveryCodes:[...active.pendingRecoveryCodes],securityVersion:identity.securityVersion,reauthenticationRequired:true,recoveryAcknowledgementRequired:true,sessionCleanupConfirmed:false};
  }
  if(!state||state.state!=='enrolling')fail('Enrollment expired. Start again.',409);
  const payload=unprotect(state.secretCiphertext,identityId);
  if(payload.expiresAt<=time||payload.binding!==identitySecurityBinding(identity))fail('Enrollment expired. Start again.',409);
  if(payload.failures>=5)fail('Too many enrollment attempts. Start again.',429);
  const step=matchTotp(payload.secret,code,-1,time);
  if(step===null){payload.failures++;await repository.putMfaState({identityId,state:'enrolling',secretCiphertext:protect(payload,identityId),enrolledAt:null,expectedVersion:state.version,actorIdentityId:identityId});fail('Enter a valid six-digit authenticator code.',400);}
  const recoveryCodes=codes();
  const active={secret:payload.secret,lastStep:step,failures:0,pendingRecoveryCodes:recoveryCodes,pendingRecoveryIssuedAt:time,pendingRecoveryWindowStartedAt:time,pendingRecoveryFailures:0};
  const rotated=await repository.replaceRecoveryCodes({identityId,codeHashes:codeHashes(identityId,recoveryCodes),actorIdentityId:identityId,mfaState:{state:'active',secretCiphertext:protect(active,identityId),enrolledAt:new Date(time),expectedVersion:state.version},preserveSessionToken:sessionToken});
  return {enabled:true,recoveryCodes,securityVersion:rotated.securityVersion,reauthenticationRequired:true,recoveryAcknowledgementRequired:true,sessionCleanupConfirmed:false};
 }

 async function acknowledgeRecoveryCodes(identityId,{sessionToken}={}){
  await activeIdentity(identityId);const state=await repository.getMfaState(identityId);
  if(!state||state.state!=='active')fail('MFA recovery delivery is not pending.',409);
  const payload=unprotect(state.secretCiphertext,identityId);
  if(!Array.isArray(payload.pendingRecoveryCodes))fail('MFA recovery delivery is not pending.',409);
  clearPendingDelivery(payload);
  await repository.acknowledgeRecoveryCodeDelivery({identityId,secretCiphertext:protect(payload,identityId),enrolledAt:state.enrolledAt,expectedVersion:state.version,sessionToken,actorIdentityId:identityId});
  return {ok:true,reauthenticationRequired:true,sessionCleanupConfirmed:true};
 }

 async function createChallenge(identityId){
  const identity=await activeIdentity(identityId),state=await repository.getMfaState(identityId),time=now();
  if(!state||state.state!=='active')fail('MFA is not enabled.',409);
  unprotect(state.secretCiphertext,identityId);
  const challengeId=randomUUID(),secret=randomBytes(32).toString('base64url'),challengeToken=`${challengeId}.${secret}`,expiresAt=time+TTL_MS;
  await repository.createMfaChallenge({challengeId,identityId,purpose:'sign_in',challengeHash:hash(`${challengeToken}:${identitySecurityBinding(identity)}`),expiresAt:new Date(expiresAt)});
  return {challengeToken,expiresAt};
 }

 async function verifyChallenge(challengeToken,code){
  const [challengeId,secret,...extra]=typeof challengeToken==='string'?challengeToken.split('.'):[];
  if(!challengeId||!secret||extra.length)fail('Invalid or expired MFA challenge.');
  const challenge=await repository.getMfaChallenge(challengeId);
  const time=now();
  if(!challenge||challenge.completedAt||new Date(challenge.expiresAt).getTime()<=time)fail('Invalid or expired MFA challenge.');
  if(challenge.attempts>=5)fail('Too many MFA attempts. Sign in again.',429);
  const identity=await activeIdentity(challenge.identityId),state=await repository.getMfaState(challenge.identityId);
  if(!state||state.state!=='active')fail('Invalid or expired MFA challenge.');
  const payload=unprotect(state.secretCiphertext,identity.identityId);
  if(!equal(challenge.challengeHash,hash(`${challengeToken}:${identitySecurityBinding(identity)}`)))fail('Account access changed. Sign in again.');
  // A 64-bit recovery code cannot be guessed within the challenge and rate limits, so it is not held to the sign-in
  // count: it is the way in while someone else's wrong authenticator codes have that locked.
  const recovery=typeof code==='string'&&RECOVERY_CODE.test(code);
  const current=recovery?state:await reserveAttempt(identity,state,payload,time,SIGN_IN_COUNTER);
  await repository.updateMfaChallenge({challengeId,expectedAttempts:challenge.attempts,attempts:challenge.attempts+1,completedAt:null}).catch(contested);
  let step=null,verified=false;
  if(recovery){
   try{await repository.consumeRecoveryCode({identityId:identity.identityId,codeHash:hash(`${identity.identityId}:${code}`),at:new Date(time)});verified=true;}catch(error){if(error?.code!==PERSISTENCE_CODES.CONFLICT)throw error;}
  }else{
   step=matchTotp(payload.secret,code,payload.lastStep,time);
   if(step!==null){verified=true;payload.lastStep=step;}
  }
  if(!verified)fail('Invalid or already used authenticator or recovery code.');
  // A full sign-in ends redelivery of first-enrollment codes, so a session and password can no longer mint new ones.
  const stale=Number.isSafeInteger(payload[SIGN_IN_COUNTER.startedAt])||redeliverable(payload);
  clearCounter(payload,SIGN_IN_COUNTER);if(redeliverable(payload))clearPendingDelivery(payload);
  // A recovery code is already spent atomically, so a lost state write must not discard it. A TOTP step must be recorded.
  if(!recovery||stale)await writeActive(identity.identityId,current,payload).catch(error=>{if(!recovery||error?.code!==PERSISTENCE_CODES.CONFLICT)contested(error);});
  await repository.updateMfaChallenge({challengeId,expectedAttempts:challenge.attempts+1,attempts:challenge.attempts+1,completedAt:new Date(time)}).catch(contested);
  return {verified:true,identity:{identityId:identity.identityId,normalizedEmail:identity.normalizedEmail,displayName:identity.displayName,status:identity.status,securityVersion:identity.securityVersion}};
 }

 async function regenerateRecoveryCodes(identityId,{sessionToken=null}={}){
  await activeIdentity(identityId);const state=await repository.getMfaState(identityId);if(!state||state.state!=='active')fail('MFA is not enabled.',409);
  const payload=unprotect(state.secretCiphertext,identityId);
  const recoveryCodes=codes();clearPendingDelivery(payload);payload.pendingRecoveryCodes=[];payload.pendingRecoveryReplacement=true;
  const rotated=await repository.replaceRecoveryCodes({identityId,codeHashes:codeHashes(identityId,recoveryCodes),actorIdentityId:identityId,mfaState:{state:'active',secretCiphertext:protect(payload,identityId),enrolledAt:state.enrolledAt,expectedVersion:state.version},preserveSessionToken:sessionToken});
  return {recoveryCodes,securityVersion:rotated.securityVersion,reauthenticationRequired:true,recoveryAcknowledgementRequired:true};
 }

 // The caller decides who may do this and has already checked their password and code.
 async function disable(identityId,{sessionToken}={}){
  await activeIdentity(identityId);const state=await repository.getMfaState(identityId);if(!state||state.state!=='active')fail('MFA is not enabled.',409);
  await repository.replaceRecoveryCodes({identityId,codeHashes:[],actorIdentityId:identityId,mfaState:{state:'disabled',secretCiphertext:null,enrolledAt:null,expectedVersion:state.version},preserveSessionToken:sessionToken});
 }

 async function pendingRecovery(identityId){
  await activeIdentity(identityId);const state=await repository.getMfaState(identityId);if(!state||state.state!=='active')fail('MFA recovery delivery is not pending.',409);
  const payload=unprotect(state.secretCiphertext,identityId);if(!redeliverable(payload))fail('MFA recovery delivery is not pending.',409);
  return {state,payload};
 }

 const assertRecoveryDeliveryPending=async identityId=>{await pendingRecovery(identityId);};

 async function resetPendingRecoveryDelivery(identityId,{sessionToken=null}={}){
  const {state,payload}=await pendingRecovery(identityId);
  const time=now(),recoveryCodes=codes();payload.pendingRecoveryCodes=recoveryCodes;setPendingDelivery(payload,{issuedAt:time,windowStartedAt:time,failures:0});
  const rotated=await repository.replaceRecoveryCodes({identityId,codeHashes:codeHashes(identityId,recoveryCodes),actorIdentityId:identityId,mfaState:{state:'active',secretCiphertext:protect(payload,identityId),enrolledAt:state.enrolledAt,expectedVersion:state.version},preserveSessionToken:sessionToken});
  return {recoveryCodes,securityVersion:rotated.securityVersion,reauthenticationRequired:true,recoveryAcknowledgementRequired:true};
 }

 return Object.freeze({stepUp,status,disable,beginEnrollment,confirmEnrollment,acknowledgeRecoveryCodes,createChallenge,verifyChallenge,regenerateRecoveryCodes,assertRecoveryDeliveryPending,resetPendingRecoveryDelivery});
}
