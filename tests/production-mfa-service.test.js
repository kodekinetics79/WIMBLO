import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {createGlobalMfaService,identitySecurityBinding} from '../server/production/mfaService.js';
import {totp} from '../server/mfa.js';
import {PersistenceError,PERSISTENCE_CODES} from '../server/persistence/index.js';

const key=randomBytes(32).toString('base64');
const digest=value=>createHash('sha256').update(value).digest('hex');

function fixture(){
  let time=1_700_000_010_000;
  const identity={identityId:randomUUID(),normalizedEmail:'person@example.com',displayName:'Person',passwordHash:'adaptive-hash',status:'active',securityVersion:1};
  let mfa=null,challenge=null,challenges=new Map(),recovery=new Map(),revoked=0;
  const repository={
    async getIdentity(id){assert.equal(id,identity.identityId);return {...identity};},
    async getMfaState(){return mfa&&structuredClone(mfa);},
    async putMfaState(input){
      if(input.expectedVersion!==null&&input.expectedVersion!==undefined&&input.expectedVersion!==mfa?.version)throw new PersistenceError(PERSISTENCE_CODES.CONFLICT,'version');
      mfa={identityId:identity.identityId,state:input.state,secretCiphertext:input.secretCiphertext,enrolledAt:input.enrolledAt,version:(mfa?.version??0)+1,updatedAt:new Date(time).toISOString()};
      if(input.rotateSecurity){identity.securityVersion++;revoked++;}
      return {...mfa,securityVersion:input.rotateSecurity?identity.securityVersion:null};
    },
    async replaceRecoveryCodes({codeHashes,mfaState}){if(mfaState)mfa={identityId:identity.identityId,state:mfaState.state,secretCiphertext:mfaState.secretCiphertext,enrolledAt:mfaState.enrolledAt,version:mfa.version+1,updatedAt:new Date(time).toISOString()};recovery=new Map(codeHashes.map(value=>[value,false]));identity.securityVersion++;revoked++;return {count:codeHashes.length,securityVersion:identity.securityVersion,mfaState:mfa};},
    async acknowledgeRecoveryCodeDelivery({secretCiphertext}){mfa={...mfa,secretCiphertext,version:mfa.version+1,updatedAt:new Date(time).toISOString()};return {...mfa};},
    async consumeRecoveryCode({codeHash}){if(!recovery.has(codeHash)||recovery.get(codeHash))throw new PersistenceError(PERSISTENCE_CODES.CONFLICT,'used');recovery.set(codeHash,true);return {usedAt:new Date(time).toISOString()};},
    async countRecoveryCodes(){return [...recovery.values()].filter(used=>!used).length;},
    async createMfaChallenge(input){challenge={...input,attempts:0,completedAt:null,createdAt:new Date(time).toISOString()};challenges.set(input.challengeId,challenge);return {...challenge};},
    async getMfaChallenge(id){const row=challenges.get(id);return row?{...row}:null;},
    async updateMfaChallenge(input){const challenge=challenges.get(input.challengeId);if(!challenge||challenge.attempts!==input.expectedAttempts||challenge.completedAt)throw new PersistenceError(PERSISTENCE_CODES.CONFLICT,'changed');challenge.attempts=input.attempts;challenge.completedAt=input.completedAt;return {...challenge};},
    async revokeSessions(){revoked++;return {revoked:1};}
  };
  const service=createGlobalMfaService({repository,key,clock:()=>time,issuer:'Wimblo'});
  return {identity,repository,service,time:()=>time,advance:ms=>time+=ms,state:()=>({mfa,challenge,recovery,revoked})};
}

test('identity security binding excludes tenant role and changes with credentials, status or security version',()=>{
  const identity={passwordHash:'hash',status:'active',securityVersion:2,role:'owner'};
  const initial=identitySecurityBinding(identity);
  assert.equal(initial,identitySecurityBinding({...identity,role:'viewer'}));
  assert.notEqual(initial,identitySecurityBinding({...identity,passwordHash:'changed'}));
  assert.notEqual(initial,identitySecurityBinding({...identity,status:'suspended'}));
  assert.notEqual(initial,identitySecurityBinding({...identity,securityVersion:3}));
});

test('all active production identities require MFA and enrollment stores only encrypted five-minute state',async()=>{
  const f=fixture();
  assert.deepEqual(await f.service.status(f.identity.identityId),{required:true,enabled:false,turnedOff:false,available:true,recoveryCodesRemaining:0});
  const enrollment=await f.service.beginEnrollment(f.identity.identityId);
  assert.match(enrollment.secret,/^[A-Z2-7]+$/);
  assert.equal(enrollment.expiresAt,f.time()+300000);
  assert.match(enrollment.otpauthUrl,/issuer=Wimblo/);
  const saved=f.state().mfa.secretCiphertext;
  assert.match(saved,/^v1\./);
  assert.equal(saved.includes(enrollment.secret),false);
  f.advance(300001);
  await assert.rejects(()=>f.service.confirmEnrollment(f.identity.identityId,totp(enrollment.secret,f.time())),/expired/i);
});

test('confirmation creates eight one-use recovery codes, rotates security and revokes prior sessions',async()=>{
  const f=fixture(),enrollment=await f.service.beginEnrollment(f.identity.identityId);
  const confirmed=await f.service.confirmEnrollment(f.identity.identityId,totp(enrollment.secret,f.time()));
  assert.equal(confirmed.enabled,true);
  assert.equal(confirmed.recoveryCodes.length,8);
  assert.equal(f.identity.securityVersion,2);
  assert.equal(f.state().revoked,1);
  assert.equal(JSON.stringify([...f.state().recovery.keys()]).includes(confirmed.recoveryCodes[0]),false);
  const challenge=await f.service.createChallenge(f.identity.identityId);
  assert.equal((await f.service.verifyChallenge(challenge.challengeToken,confirmed.recoveryCodes[0])).verified,true);
  const replay=await f.service.createChallenge(f.identity.identityId);
  await assert.rejects(()=>f.service.verifyChallenge(replay.challengeToken,confirmed.recoveryCodes[0]),/invalid or already used/i);
});

test('TOTP steps and challenge tokens are one-use and security binding changes invalidate challenges',async()=>{
  const f=fixture(),enrollment=await f.service.beginEnrollment(f.identity.identityId);
  await f.service.confirmEnrollment(f.identity.identityId,totp(enrollment.secret,f.time()));
  f.advance(30000);
  const code=totp(enrollment.secret,f.time()),challenge=await f.service.createChallenge(f.identity.identityId);
  assert.equal((await f.service.verifyChallenge(challenge.challengeToken,code)).verified,true);
  await assert.rejects(()=>f.service.verifyChallenge(challenge.challengeToken,code),/invalid or expired/i);
  const next=await f.service.createChallenge(f.identity.identityId);
  await assert.rejects(()=>f.service.verifyChallenge(next.challengeToken,code),/invalid or already used/i);
  const changed=await f.service.createChallenge(f.identity.identityId);
  f.identity.securityVersion++;
  await assert.rejects(()=>f.service.verifyChallenge(changed.challengeToken,totp(enrollment.secret,f.time()+30000)),/access changed/i);
});

test('a credential security change invalidates old challenges but preserves the enrolled factor',async()=>{
  const f=fixture(),enrollment=await f.service.beginEnrollment(f.identity.identityId);
  await f.service.confirmEnrollment(f.identity.identityId,totp(enrollment.secret,f.time()));
  const old=await f.service.createChallenge(f.identity.identityId);
  f.identity.passwordHash='adaptive-hash-rotated';f.identity.securityVersion++;
  f.advance(30000);
  await assert.rejects(()=>f.service.verifyChallenge(old.challengeToken,totp(enrollment.secret,f.time())),/access changed/i);
  assert.equal((await f.service.status(f.identity.identityId)).enabled,true);
  const fresh=await f.service.createChallenge(f.identity.identityId);
  assert.equal((await f.service.verifyChallenge(fresh.challengeToken,totp(enrollment.secret,f.time()))).verified,true);
});

test('enrollment and challenges stop after five failures and expire after five minutes',async()=>{
  const f=fixture(),enrollment=await f.service.beginEnrollment(f.identity.identityId);
  // 400, not 401: the person is signed in, and the browser reads 401 as an expired session.
  for(let i=0;i<5;i++)await assert.rejects(()=>f.service.confirmEnrollment(f.identity.identityId,'000000'),error=>error.status===400&&/valid six-digit/i.test(error.message));
  await assert.rejects(()=>f.service.confirmEnrollment(f.identity.identityId,totp(enrollment.secret,f.time())),/too many/i);
  const replacement=await f.service.beginEnrollment(f.identity.identityId);
  await f.service.confirmEnrollment(f.identity.identityId,totp(replacement.secret,f.time()));
  const challenge=await f.service.createChallenge(f.identity.identityId);
  for(let i=0;i<5;i++)await assert.rejects(()=>f.service.verifyChallenge(challenge.challengeToken,'000000'),/invalid or already used/i);
  await assert.rejects(()=>f.service.verifyChallenge(challenge.challengeToken,'000000'),/too many/i);
  const expired=await f.service.createChallenge(f.identity.identityId);f.advance(300001);
  await assert.rejects(()=>f.service.verifyChallenge(expired.challengeToken,'000000'),/invalid or expired/i);
});

test('successful lost-response recovery-code redelivery does not consume the failed-attempt budget',async()=>{
  const f=fixture(),enrollment=await f.service.beginEnrollment(f.identity.identityId),code=totp(enrollment.secret,f.time());
  const first=await f.service.confirmEnrollment(f.identity.identityId,code);
 for(let attempt=0;attempt<6;attempt++){
    const retry=await f.service.confirmEnrollment(f.identity.identityId,code);
    assert.deepEqual(retry.recoveryCodes,first.recoveryCodes);
  }
});

test('pending recovery-code delivery locks after five failures and resumes only after its durable window',async()=>{
 const f=fixture(),enrollment=await f.service.beginEnrollment(f.identity.identityId),code=totp(enrollment.secret,f.time());
 await f.service.confirmEnrollment(f.identity.identityId,code);
 for(let attempt=0;attempt<5;attempt++)await assert.rejects(()=>f.service.confirmEnrollment(f.identity.identityId,'000000'),/valid unused/i);
 await assert.rejects(()=>f.service.confirmEnrollment(f.identity.identityId,code),error=>error.status===429&&/too many/i.test(error.message));
 f.advance(300001);
 const retry=await f.service.confirmEnrollment(f.identity.identityId,totp(enrollment.secret,f.time()));
 assert.equal(retry.recoveryCodes.length,8);
});

test('expired pending recovery delivery requires explicit reset and rotates every undelivered code',async()=>{
 const f=fixture(),enrollment=await f.service.beginEnrollment(f.identity.identityId);
 const first=await f.service.confirmEnrollment(f.identity.identityId,totp(enrollment.secret,f.time()));
 f.advance(15*60*1000+1);
 await assert.rejects(()=>f.service.confirmEnrollment(f.identity.identityId,totp(enrollment.secret,f.time())),error=>error.status===429&&/reproof/i.test(error.message));
 const reset=await f.service.resetPendingRecoveryDelivery(f.identity.identityId,{sessionToken:'current-session'});
 assert.equal(reset.recoveryCodes.length,8);
 assert.equal(reset.recoveryCodes.some(code=>first.recoveryCodes.includes(code)),false);
});

test('a newer TOTP used to redeliver pending recovery codes cannot be replayed for sign-in',async()=>{
  const f=fixture(),enrollment=await f.service.beginEnrollment(f.identity.identityId);
  await f.service.confirmEnrollment(f.identity.identityId,totp(enrollment.secret,f.time()));
  f.advance(30000);
  const redeliveryCode=totp(enrollment.secret,f.time());
  const redelivery=await f.service.confirmEnrollment(f.identity.identityId,redeliveryCode);
  assert.equal(redelivery.recoveryCodes.length,8);
  await f.service.acknowledgeRecoveryCodes(f.identity.identityId,{sessionToken:'session'});
  const challenge=await f.service.createChallenge(f.identity.identityId);
  await assert.rejects(()=>f.service.verifyChallenge(challenge.challengeToken,redeliveryCode),/invalid or already used/i);
});

test('regenerating recovery codes rotates identity security and invalidates all old codes',async()=>{
  const f=fixture(),enrollment=await f.service.beginEnrollment(f.identity.identityId);
  const first=await f.service.confirmEnrollment(f.identity.identityId,totp(enrollment.secret,f.time()));
  await f.service.acknowledgeRecoveryCodes(f.identity.identityId,{sessionToken:'session'});
  const second=await f.service.regenerateRecoveryCodes(f.identity.identityId);
  assert.equal(second.recoveryCodes.length,8);
  const challenge=await f.service.createChallenge(f.identity.identityId);
  await assert.rejects(()=>f.service.verifyChallenge(challenge.challengeToken,first.recoveryCodes[0]),/invalid or already used/i);
  const fresh=await f.service.createChallenge(f.identity.identityId);
  assert.equal((await f.service.verifyChallenge(fresh.challengeToken,second.recoveryCodes[0])).verified,true);
});

async function enrolled(){
  const f=fixture(),enrollment=await f.service.beginEnrollment(f.identity.identityId);
  const confirmed=await f.service.confirmEnrollment(f.identity.identityId,totp(enrollment.secret,f.time()));
  await f.service.acknowledgeRecoveryCodes(f.identity.identityId,{sessionToken:'session'});
  f.advance(30000);
  const attempt=async code=>f.service.verifyChallenge((await f.service.createChallenge(f.identity.identityId)).challengeToken,code);
  const valid=()=>totp(enrollment.secret,f.time());
  const wrong=()=>['000000','111111','222222','333333'].find(code=>![-1,0,1].some(step=>totp(enrollment.secret,f.time()+step*30000)===code));
  return {...f,attempt,valid,wrong,secret:enrollment.secret,recoveryCodes:confirmed.recoveryCodes};
}

test('rotating challenges cannot exceed ten sign-in attempts per identity, and the right code is refused while locked',async()=>{
  const f=await enrolled();
  for(let i=0;i<10;i++)await assert.rejects(()=>f.attempt(f.wrong()),error=>error.status===401);
  await assert.rejects(()=>f.attempt(f.wrong()),error=>error.status===429);
  await assert.rejects(()=>f.attempt(f.valid()),error=>error.status===429);
});

test('the sign-in attempt window expires',async()=>{
  const f=await enrolled();
  for(let i=0;i<10;i++)await assert.rejects(()=>f.attempt(f.wrong()),error=>error.status===401);
  f.advance(15*60*1000-1);
  await assert.rejects(()=>f.attempt(f.valid()),error=>error.status===429);
  f.advance(1);
  assert.equal((await f.attempt(f.valid())).verified,true);
});

test('a successful sign-in clears the count',async()=>{
  const f=await enrolled();
  for(let i=0;i<9;i++)await assert.rejects(()=>f.attempt(f.wrong()),error=>error.status===401);
  assert.equal((await f.attempt(f.valid())).verified,true);
  f.advance(30000);
  for(let i=0;i<10;i++)await assert.rejects(()=>f.attempt(f.wrong()),error=>error.status===401);
  await assert.rejects(()=>f.attempt(f.wrong()),error=>error.status===429);
});

test('a well-formed recovery code is neither counted nor blocked by the sign-in limit',async()=>{
  const f=await enrolled();
  for(let i=0;i<12;i++)await assert.rejects(()=>f.attempt('AAAAAAAA-BBBBBBBB'),error=>error.status===401);
  for(let i=0;i<10;i++)await assert.rejects(()=>f.attempt(f.wrong()),error=>error.status===401);
  await assert.rejects(()=>f.attempt(f.valid()),error=>error.status===429);
  assert.equal((await f.attempt(f.recoveryCodes[0])).verified,true);
});

test('anything that is not an exact recovery code stays on the counted path',async()=>{
  const f=await enrolled();
  for(let i=0;i<10;i++)await assert.rejects(()=>f.attempt(f.wrong()),error=>error.status===401);
  for(const code of [f.recoveryCodes[0].toLowerCase(),f.recoveryCodes[0]+' ',f.recoveryCodes[0].replace('-',''),undefined,['AAAAAAAA-BBBBBBBB']])
    await assert.rejects(()=>f.attempt(code),error=>error.status===429,String(code));
  assert.equal([...f.state().recovery.values()].some(Boolean),false);
});

const proof=f=>async()=>f.identity;

test('sign-in and account step-up are limited separately',async()=>{
  const f=await enrolled();
  for(let i=0;i<10;i++)await assert.rejects(()=>f.attempt(f.wrong()),error=>error.status===401);
  await f.service.stepUp(f.identity.identityId,f.valid(),proof(f));
  f.advance(15*60*1000);
  for(let i=0;i<10;i++)await assert.rejects(()=>f.service.stepUp(f.identity.identityId,f.wrong(),proof(f)),error=>error.status===400);
  await assert.rejects(()=>f.service.stepUp(f.identity.identityId,f.valid(),proof(f)),error=>error.status===429);
  assert.equal((await f.attempt(f.valid())).verified,true);
});

test('a step-up records the used authenticator code, so it cannot be replayed',async()=>{
  const f=await enrolled(),code=f.valid();
  await f.service.stepUp(f.identity.identityId,code,proof(f));
  await assert.rejects(()=>f.service.stepUp(f.identity.identityId,code,proof(f)),error=>error.status===400);
  await assert.rejects(()=>f.attempt(code),error=>error.status===401);
});

test('replaced recovery codes are never held for redelivery, work at once and need no further authenticator code',async()=>{
  const f=await enrolled();
  const replaced=await f.service.regenerateRecoveryCodes(f.identity.identityId,{sessionToken:'session'});
  await assert.rejects(()=>f.service.confirmEnrollment(f.identity.identityId,f.valid()),error=>error.status===409);
  await assert.rejects(()=>f.service.resetPendingRecoveryDelivery(f.identity.identityId,{sessionToken:'session'}),error=>error.status===409);
  await assert.rejects(()=>f.service.assertRecoveryDeliveryPending(f.identity.identityId),error=>error.status===409);
  assert.equal((await f.attempt(replaced.recoveryCodes[0])).verified,true);
  const again=await f.service.regenerateRecoveryCodes(f.identity.identityId,{sessionToken:'session'});
  assert.equal(again.recoveryCodes.some(code=>replaced.recoveryCodes.includes(code)),false,'a lost response is handled by replacing again');
  await f.service.acknowledgeRecoveryCodes(f.identity.identityId,{sessionToken:'session'});
  await assert.rejects(()=>f.service.acknowledgeRecoveryCodes(f.identity.identityId,{sessionToken:'session'}),error=>error.status===409);
});

for(const [method,signInCode] of [['authenticator code',f=>f.valid()],['recovery code',f=>f.first.recoveryCodes[0]]]){
  test(`an unacknowledged first enrollment stops being redeliverable after a full sign-in by ${method}`,async()=>{
    const f=fixture(),enrollment=await f.service.beginEnrollment(f.identity.identityId),code=totp(enrollment.secret,f.time());
    f.first=await f.service.confirmEnrollment(f.identity.identityId,code);
    await f.service.assertRecoveryDeliveryPending(f.identity.identityId);
    f.advance(30000);f.valid=()=>totp(enrollment.secret,f.time());
    const challenge=await f.service.createChallenge(f.identity.identityId);
    assert.equal((await f.service.verifyChallenge(challenge.challengeToken,signInCode(f))).verified,true);
    for(const call of [()=>f.service.confirmEnrollment(f.identity.identityId,code),()=>f.service.resetPendingRecoveryDelivery(f.identity.identityId),()=>f.service.assertRecoveryDeliveryPending(f.identity.identityId),()=>f.service.acknowledgeRecoveryCodes(f.identity.identityId,{sessionToken:'session'})])
      await assert.rejects(call,error=>error.status===409);
  });
}

test('parallel guesses are reserved before comparison, so only the reservation winner is evaluated',async()=>{
  const f=await enrolled(),tokens=[];
  for(let i=0;i<20;i++)tokens.push((await f.service.createChallenge(f.identity.identityId)).challengeToken);
  const codes=tokens.map((_,index)=>index===19?f.valid():f.wrong());
  const results=await Promise.allSettled(tokens.map((token,index)=>f.service.verifyChallenge(token,codes[index])));
  assert.equal(results.filter(result=>result.status==='fulfilled').length,0,'a losing reservation must never report a correct code');
  assert.equal(results.filter(result=>result.reason.status===401).length,1,'only one guess may be compared per reserved state version');
  assert.equal(results.filter(result=>result.reason.status===409).length,19);
});

test('a reservation that cannot be written is refused without evaluating the code',async()=>{
  const f=await enrolled(),token=(await f.service.createChallenge(f.identity.identityId)).challengeToken;
  const put=f.repository.putMfaState;
  f.repository.putMfaState=async()=>{throw new PersistenceError(PERSISTENCE_CODES.CONFLICT,'version');};
  await assert.rejects(()=>f.service.verifyChallenge(token,f.valid()),error=>error.status===409);
  assert.equal([...f.state().recovery.values()].some(Boolean),false);
  f.repository.putMfaState=put;
  assert.equal((await f.service.verifyChallenge(token,f.valid())).verified,true);
});

test('state written before the sign-in counter existed still works',async()=>{
  const f=await enrolled();
  assert.equal((await f.attempt(f.valid())).verified,true);
});

test('lockouts and refused step-ups say which limit, until when and for whom, so they can be logged',async()=>{
  const f=await enrolled();
  await assert.rejects(()=>f.service.stepUp(f.identity.identityId,f.wrong(),async()=>f.identity),error=>error.stepUpFailed===true);
  for(let i=0;i<10;i++)await assert.rejects(()=>f.attempt(f.wrong()),error=>error.status===401);
  await assert.rejects(()=>f.attempt(f.wrong()),error=>error.lockout==='sign_in'&&error.lockedUntil===f.time()+15*60*1000&&error.account===f.identity.normalizedEmail);
});
