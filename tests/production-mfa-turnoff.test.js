import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {randomBytes,randomUUID} from 'node:crypto';
import {installProductionAuthRoutes} from '../server/production/authRoutes.js';
import {createIdentityService,passwordRule} from '../server/production/identityService.js';
import {createSessionService} from '../server/production/sessionService.js';
import {createGlobalMfaService} from '../server/production/mfaService.js';
import {createControlRepository} from '../server/production/controlRepository.js';
import {totp} from '../server/mfa.js';
import {PERSISTENCE_CODES} from '../server/persistence/index.js';

const origin='https://app.wimblo.example';
const password='synthetic-current-password';

// Real identity, session and MFA services over an in-memory repository.
async function app(t,{role='staff',otherRole=null,current=password}={}){
 let time=1_700_000_010_000,mfa=null;
 const identityId=randomUUID();
 const identity={identityId,normalizedEmail:'person@example.com',displayName:'Person',passwordHash:current,status:'active',securityVersion:1};
 const membership=r=>({membershipId:randomUUID(),identityId,tenantId:randomUUID(),role:r,status:'active',version:1});
 const memberships=[membership(role),...(otherRole?[membership(otherRole)]:[])];
 const sessions=new Map(),challenges=new Map(),recovery=new Set();
 const nothing=async()=>{};
 const save=state=>mfa={identityId,state:state.state,secretCiphertext:state.secretCiphertext,enrolledAt:state.enrolledAt,version:(mfa?.version??0)+1};
 const repository={
  getIdentity:async()=>({...identity}),findIdentityByEmail:async()=>({...identity}),
  getMembership:async id=>memberships.find(item=>item.membershipId===String(id?.membershipId??id).toLowerCase()||item.tenantId===id?.tenantId),
  listMemberships:async()=>memberships.map(item=>({...item})),listTenantMemberships:async()=>[],
  changeMembership:nothing,createInvitation:nothing,getInvitation:nothing,acceptInvitationMembership:nothing,revokeInvitation:nothing,changeIdentity:nothing,renameIdentity:nothing,
  getTenantState:async id=>({tenantId:id,status:'active'}),
  async createSession(input){sessions.set(input.token,{...input,createdAt:new Date(time).toISOString(),expiresAt:new Date(input.expiresAt).toISOString(),revokedAt:null});},
  getSession:async token=>sessions.has(token)?{...sessions.get(token)}:null,
  revokeSessions:nothing,listSessions:async()=>[],
  getMfaState:async()=>mfa&&structuredClone(mfa),
  putMfaState:async input=>({...save(input)}),
  async replaceRecoveryCodes({codeHashes,mfaState,preserveSessionToken}){
   recovery.clear();for(const codeHash of codeHashes)recovery.add(codeHash);
   identity.securityVersion++;
   for(const [token,row] of sessions){if(token===preserveSessionToken)row.securityVersion=identity.securityVersion;else row.revokedAt=new Date(time).toISOString();}
   save(mfaState);
   return {securityVersion:identity.securityVersion};
  },
  acknowledgeRecoveryCodeDelivery:async({secretCiphertext})=>save({...mfa,secretCiphertext}),
  consumeRecoveryCode:nothing,countRecoveryCodes:async()=>recovery.size,
  createMfaChallenge:async input=>{challenges.set(input.challengeId,{...input,attempts:0,completedAt:null});},
  getMfaChallenge:async id=>challenges.get(id)??null,
  updateMfaChallenge:async input=>Object.assign(challenges.get(input.challengeId),{attempts:input.attempts,completedAt:input.completedAt})
 };
 const clock=()=>time;
 const identityService=createIdentityService({repository,passwordHash:async value=>value,verifyPassword:async(value,stored)=>value===stored,invitationSecret:'synthetic-invitation-secret-for-tests-only',clock:()=>new Date(time)});
 const sessionService=createSessionService({repository,clock});
 const mfaService=createGlobalMfaService({repository,key:randomBytes(32).toString('base64'),clock});
 const service=express();service.use(express.json());
 installProductionAuthRoutes(service,{identityService,mfaService,sessionService,appOrigin:origin});
 service.use((error,req,res,next)=>res.status(error.status||(error.code===PERSISTENCE_CODES.ISOLATION?403:400)).json({error:error.message}));
 const server=service.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));

 // Enrolled and signed in, the way a working account is.
 const {secret}=await mfaService.beginEnrollment(identityId);
 await mfaService.confirmEnrollment(identityId,totp(secret,time));
 await mfaService.acknowledgeRecoveryCodes(identityId,{sessionToken:'none'});
 const nextCode=(of=secret)=>{time+=30_000;return totp(of,time);};
 const signIn=async()=>{const issued=await sessionService.issue({identity,membership:memberships[0],mfaVerifiedAt:new Date(time)});return {cookie:issued.cookie.split(';')[0],csrf:issued.csrfToken};};
 const call=async(method,path,session,body)=>{
  const response=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method,headers:{'Content-Type':'application/json',Origin:origin,...(session&&{Cookie:session.cookie,'X-CSRF-Token':session.csrf})},body:body&&JSON.stringify(body)});
  return {status:response.status,data:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0]};
 };
 const turnOff=session=>call('POST','/api/auth/account/mfa/disable',session,{currentPassword:current,code:nextCode()});
 const logIn=()=>call('POST','/api/auth/login',null,{email:identity.normalizedEmail,password:current});
 return {call,signIn,turnOff,logIn,nextCode,identity,memberships,recovery,repository,state:()=>mfa};
}

test('a member turns two-step verification off with password and code; codes are removed and other sessions end',async t=>{
 const f=await app(t),session=await f.signIn(),other=await f.signIn();
 assert.deepEqual((await f.call('GET','/api/auth/account/mfa',session)).data,{enabled:true,required:false});
 assert.equal((await f.call('POST','/api/auth/account/mfa/disable',session,{currentPassword:'wrong',code:f.nextCode()})).status,400);
 assert.equal((await f.call('POST','/api/auth/account/mfa/disable',session,{currentPassword:password,code:'000000'})).status,400);
 assert.equal(f.state().state,'active');
 assert.equal((await f.turnOff(session)).status,200);
 assert.deepEqual([f.state().state,f.state().secretCiphertext,f.recovery.size],['disabled',null,0]);
 assert.deepEqual((await f.call('GET','/api/auth/account/mfa',session)).data,{enabled:false,required:false});
 assert.equal((await f.call('GET','/api/auth/me',other)).status,401);
});

test('owners and administrators cannot turn it off, in this workspace or any other',async t=>{
 for(const setup of [{role:'owner'},{role:'admin'},{role:'viewer',otherRole:'owner'}]){
  const f=await app(t,setup),session=await f.signIn();
  assert.deepEqual((await f.call('GET','/api/auth/account/mfa',session)).data,{enabled:true,required:true});
  assert.equal((await f.turnOff(session)).status,403,JSON.stringify(setup));
  assert.equal(f.state().state,'active');
 }
});

test('with it off, sign-in needs only the password; a later owner or admin role requires it again',async t=>{
 const f=await app(t,{otherRole:'viewer'}),session=await f.signIn();
 await f.turnOff(session);
 const plain=await f.logIn();
 assert.equal(plain.data.mfaRequired,undefined);
 assert.equal(plain.data.mfaEnrollmentRequired,undefined);
 assert.equal((await f.call('GET','/api/auth/me',{cookie:plain.cookie})).status,200);
 f.memberships[1].role='admin';
 const signedIn={cookie:plain.cookie,csrf:plain.data.csrfToken};
 assert.equal((await f.call('POST','/api/auth/tenant',signedIn,{membershipId:f.memberships[1].membershipId})).status,403,'cannot switch into it');
 const again=await f.logIn();
 assert.equal(again.data.mfaEnrollmentRequired,true);
 assert.equal((await f.call('GET','/api/auth/me',{cookie:again.cookie})).status,401);
});

test('with it off the password changes without a code, and recovery codes cannot be made',async t=>{
 const f=await app(t),session=await f.signIn();
 assert.equal((await f.call('POST','/api/auth/account/password',session,{currentPassword:password,newPassword:'another-synthetic-password'})).status,400,'a code is still required while on');
 await f.turnOff(session);
 assert.equal((await f.call('POST','/api/auth/account/recovery-codes',session,{currentPassword:password,code:'123456'})).status,409);
 assert.equal((await f.call('POST','/api/auth/account/password',session,{currentPassword:'wrong',newPassword:'another-synthetic-password'})).status,400);
});

test('turning it back on needs the password, then works with a new authenticator key',async t=>{
 const f=await app(t),session=await f.signIn();
 await f.turnOff(session);
 assert.equal((await f.call('POST','/api/auth/mfa/enroll',session,{})).status,403,'a signed-in session cannot skip the password');
 assert.equal((await f.call('POST','/api/auth/account/mfa/enable',session,{currentPassword:'wrong'})).status,400);
 const started=await f.call('POST','/api/auth/account/mfa/enable',session,{currentPassword:password});
 assert.equal(started.status,200);
 const done=await f.call('POST','/api/auth/mfa/confirm',session,{code:f.nextCode(started.data.secret)});
 assert.equal(done.status,200);
 assert.equal(done.data.recoveryCodes.length>0,true);
 assert.equal(f.state().state,'active');
});

test('a later owner role cannot be reached by switching, by any spelling of the id or with setup left unfinished',async t=>{
 const f=await app(t,{otherRole:'viewer'}),session=await f.signIn();
 await f.turnOff(session);
 const signedIn=await f.signIn();
 f.memberships[1].role='owner';
 const switchTo=id=>f.call('POST','/api/auth/tenant',signedIn,{membershipId:id});
 assert.equal((await switchTo(f.memberships[1].membershipId.toUpperCase())).status,403,'upper case id');
 assert.equal((await f.call('POST','/api/auth/account/mfa/enable',signedIn,{currentPassword:password})).status,200);
 assert.equal((await switchTo(f.memberships[1].membershipId)).status,403,'setup started, not confirmed');
});

test('setup that is started and abandoned leaves two-step verification off',async t=>{
 const f=await app(t),session=await f.signIn();
 await f.turnOff(session);
 await f.call('POST','/api/auth/account/mfa/enable',session,{currentPassword:password});
 await f.call('POST','/api/auth/account/mfa/enable',session,{currentPassword:password});
 const plain=await f.logIn();
 assert.equal(plain.data.mfaEnrollmentRequired,undefined);
 assert.equal((await f.call('GET','/api/auth/me',{cookie:plain.cookie})).status,200);
});

test('the store accepts an empty code set only when two-step verification is being turned off',async()=>{
 const repository=createControlRepository({pool:{withAdminSession:async()=>{throw new Error('reached the database');}}});
 const identityId=randomUUID(),state=name=>({state:name,secretCiphertext:null,enrolledAt:null,expectedVersion:1});
 for(const mfaState of [null,state('active')])
  await assert.rejects(repository.replaceRecoveryCodes({identityId,codeHashes:[],mfaState}),/between 1 and 20/);
 await assert.rejects(repository.replaceRecoveryCodes({identityId,codeHashes:[],mfaState:state('disabled')}),/reached the database/);
});

// Without a second step the password is the only proof, so it has to be 15 characters or more.
test('turning two-step verification off needs a password of at least 15 characters',async t=>{
 const short=await app(t,{current:'x'.repeat(14)}),session=await short.signIn(),before=short.state().version;
 const refused=await short.turnOff(session);
 assert.equal(refused.status,400);
 assert.match(refused.data.error,/15 or more characters/);
 assert.equal(short.state().version,before,'nothing is written');
 assert.equal((await short.logIn()).data.mfaRequired,true,'sign-in still asks for the code');
 // The same account still signs in with its 14-character password; only turning the second step off is refused.
 const enough=await app(t,{current:'x'.repeat(15)});
 assert.equal((await enough.turnOff(await enough.signIn())).status,200);
});

// The role is checked on the same membership row the new session is issued from.
test('a promotion that lands while switching does not give an admin session without the second step',async t=>{
 const f=await app(t,{otherRole:'viewer'}),session=await f.signIn();
 await f.turnOff(session);
 const signedIn=await f.signIn(),read=f.repository.getMembership;
 f.repository.getMembership=async id=>{Object.assign(f.memberships[1],{role:'admin',version:2});return read(id);};
 assert.equal((await f.call('POST','/api/auth/tenant',signedIn,{membershipId:f.memberships[1].membershipId})).status,403);
 assert.equal((await f.call('GET','/api/auth/me',signedIn)).status,200,'the current session is kept');
});

// scrypt treats a password with a trailing NUL byte as the same password without it.
test('a NUL byte cannot pad a password to 15 characters',()=>{
 assert.equal(passwordRule.safeParse('x'.repeat(14)+'\u0000').success,false);
 assert.equal(passwordRule.safeParse('x'.repeat(15)).success,true);
});
