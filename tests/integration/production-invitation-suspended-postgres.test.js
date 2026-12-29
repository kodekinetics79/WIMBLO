// One email address is one account. Someone whose only workspace is suspended must still be able to join another one.
import test from 'node:test';
import assert from 'node:assert/strict';
import {request as httpsRequest} from 'node:https';
import {fileURLToPath} from 'node:url';
import {randomBytes,randomUUID} from 'node:crypto';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createControlRepository} from '../../server/production/controlRepository.js';
import {createGlobalMfaService} from '../../server/production/mfaService.js';
import {hashPassword} from '../../server/production/passwordHash.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const refused={error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'};

async function fixture(t){
 const harness=await createProductionHarness(root,cleanup=>t.after(cleanup),{invitationDelivery:'link'});
 const {origin,accounts,database,controlPool,securityEvents}=harness;
 const url=localDatabaseUrl();url.pathname='/'+database;
 const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
 t.after(()=>db.end());
 const rows=async(sql,args=[])=>(await db.withAdminSession(s=>s.query(sql,args))).rows;
 let caller=0;
 const call=(method,path,headers={},body)=>new Promise((resolve,reject)=>{
  const address=`198.18.${caller>>8}.${caller++&255}`;
  const request=httpsRequest(origin+path,{method,rejectUnauthorized:false,headers:{Origin:origin,'Content-Type':'application/json','X-Forwarded-For':address,...headers}},response=>{
   let raw='';response.setEncoding('utf8');response.on('data',part=>{raw+=part;});
   response.on('end',()=>resolve({status:response.statusCode,data:raw?JSON.parse(raw):null,cookie:response.headers['set-cookie']?.[0]?.split(';')[0]}));
  });
  request.on('error',reject);request.end(body?JSON.stringify(body):undefined);
 });
 const code=async user=>{await harness.rewindAuthenticator(user.identityId);return totp(user.secret);};
 const start=user=>call('POST','/api/auth/login',{},{email:user.email,password:user.password});
 const login=async user=>{
  const challenge=await start(user);assert.equal(challenge.data.mfaRequired,true,JSON.stringify(challenge.data));
  const done=await call('POST','/api/auth/mfa/verify',{},{challengeToken:challenge.data.challengeToken,code:await code(user)});
  assert.equal(done.status,200);
  return {Cookie:done.cookie,'X-CSRF-Token':done.data.csrfToken};
 };
 const home=accounts.mobile,host=accounts.desktop,person=home.viewer;
 const owner=await login(host.owner);
 const invite=async email=>{
  const issued=await call('POST','/api/auth/invitations',owner,{email,role:'staff'});
  assert.equal(issued.status,201);
  return {id:issued.data.invitation.invitationId,token:new URLSearchParams(new URL(issued.data.link).hash.slice(1)).get('invitation')};
 };
 const accept=(body,headers={})=>call('POST','/api/auth/invitations/accept',headers,body);
 const claim=(user,token,patch={},headers={})=>accept({email:user.email,password:user.password,token,existingAccount:true,...patch},headers);
 const suspend=user=>rows("UPDATE wimblo_platform.memberships SET status='suspended',version=version+1 WHERE identity_id=$1",[user.identityId]);
 const memberships=user=>rows('SELECT tenant_id,role,status,version FROM wimblo_platform.memberships WHERE identity_id=$1 ORDER BY created_at',[user.identityId]);
 const liveSessions=async user=>(await rows('SELECT tenant_id FROM wimblo_platform.opaque_sessions WHERE identity_id=$1 AND revoked_at IS NULL',[user.identityId])).map(row=>row.tenant_id);
 const status=async id=>(await rows('SELECT status FROM wimblo_platform.invitations WHERE invitation_id=$1',[id]))[0].status;
 const unchanged=async(invitation,user,before)=>{assert.equal(await status(invitation.id),'pending');assert.deepEqual(await memberships(user),before);};
 return {harness,rows,call,code,start,login,home,host,person,owner,invite,accept,claim,suspend,memberships,liveSessions,status,unchanged,securityEvents,controlPool,
  repository:createControlRepository({pool:controlPool})};
}
const ok={accepted:true,mfaEnrollmentRequired:false,signInRequired:true};

test('a person whose only membership is suspended joins with password and authenticator, then signs in to the new workspace only',async t=>{
 const f=await fixture(t),{person}=f;
 const stale=await f.login(person);
 await f.suspend(person);
 const [suspended]=await f.memberships(person);
 assert.equal((await f.start(person)).status,403,'sign-in itself still refuses');
 const invitation=await f.invite(person.email);
 // The browser may still hold the cookie of the suspended workspace. It is ignored, not used.
 const joined=await f.claim(person,invitation.token,{code:await f.code(person)},{Cookie:stale.Cookie});
 assert.equal(joined.status,200,JSON.stringify(joined.data));
 assert.deepEqual(joined.data,ok);assert.equal(joined.cookie,undefined,'no session is issued');
 assert.ok(!(await f.liveSessions(person)).includes(f.host.tenantId));
 const [before,added]=await f.memberships(person);
 assert.deepEqual(before,suspended,'the suspended membership is untouched');
 assert.equal(added.tenant_id,f.host.tenantId);assert.equal(added.role,'staff');assert.equal(added.status,'active');
 assert.equal(await f.status(invitation.id),'consumed');
 // Single use.
 const again=await f.claim(person,invitation.token,{code:await f.code(person)});
 assert.equal(again.status,409);assert.deepEqual(again.data,refused);assert.equal((await f.memberships(person)).length,2);
 const session=await f.login(person);
 assert.equal((await f.call('GET','/api/auth/me',session)).data.membership.tenantId,f.host.tenantId);
 assert.deepEqual((await f.call('GET','/api/auth/tenants',session)).data.memberships.map(item=>item.tenantId),[f.host.tenantId]);
});

test('a suspended workspace and a recovery code work too, and the recovery code is spent',async t=>{
 const f=await fixture(t),{person}=f;
 const mfa=createGlobalMfaService({repository:f.repository,key:f.harness.mfaKey});
 const session=await f.login(person);
 const token=decodeURIComponent(session.Cookie.slice(session.Cookie.indexOf('=')+1));
 const [recovery,spare]=(await mfa.regenerateRecoveryCodes(person.identityId,{sessionToken:token})).recoveryCodes;
 await f.rows("UPDATE tenants SET status='suspended' WHERE tenant_id=$1",[f.home.tenantId]);
 assert.equal((await f.start(person)).status,403);
 const invitation=await f.invite(person.email),before=await f.memberships(person);
 const joined=await f.claim(person,invitation.token,{code:recovery});
 assert.equal(joined.status,200,JSON.stringify(joined.data));assert.deepEqual(joined.data,ok);
 assert.deepEqual((await f.memberships(person))[0],before[0]);
 for(const [value,expected] of [[recovery,401],[spare,200]]){
  const challenge=await f.start(person);
  assert.equal((await f.call('POST','/api/auth/mfa/verify',{},{challengeToken:challenge.data.challengeToken,code:value})).status,expected);
 }
});

test('every failed proof gets one answer, adds nothing and leaves the invitation pending',async t=>{
 const f=await fixture(t),{person}=f;
 await f.suspend(person);
 const invitation=await f.invite(person.email),before=await f.memberships(person),answers=[];
 const attempt=async patch=>{const reply=await f.claim(person,invitation.token,patch);answers.push([reply.status,reply.data,reply.cookie]);await f.unchanged(invitation,person,before);};
 f.securityEvents.length=0;
 await attempt({password:'not the right password',code:await f.code(person)});
 await attempt({});
 await attempt({code:'000000'});
 await attempt({code:'AAAAAAAA-BBBBBBBB'});
 await attempt({email:f.host.viewer.email,password:f.host.viewer.password,code:await f.code(f.host.viewer)});
 assert.deepEqual(f.securityEvents.map(event=>event.event),['login_failed','mfa_failed','mfa_failed','mfa_failed']);
 assert.ok(!JSON.stringify(f.securityEvents).includes(person.email));
 // The invitation without a claim to the account never touches it, whatever password is offered.
 const asNew=await f.accept({email:person.email,password:person.password,displayName:'New name',token:invitation.token});
 answers.push([asNew.status,asNew.data,asNew.cookie]);await f.unchanged(invitation,person,before);
 // An address that has no account.
 const nobody={email:randomUUID()+'@example.test',password:'no account has this'},toNobody=await f.invite(nobody.email);
 const missing=await f.claim(nobody,toNobody.token);answers.push([missing.status,missing.data,missing.cookie]);
 await f.rows("UPDATE wimblo_platform.global_identities SET status='suspended' WHERE identity_id=$1",[person.identityId]);
 await attempt({code:await f.code(person)});
 for(const answer of answers)assert.deepEqual(answer,[409,refused,undefined]);
});

test('authenticator guesses here share the sign-in count, and a locked account looks like any other refusal',async t=>{
 const f=await fixture(t),{person}=f,mfa=createGlobalMfaService({repository:f.repository,key:f.harness.mfaKey});
 await f.suspend(person);
 const invitation=await f.invite(person.email),before=await f.memberships(person);
 for(let i=0;i<9;i++)await assert.rejects(async()=>mfa.verifyChallenge((await mfa.createChallenge(person.identityId)).challengeToken,'000000'),{status:401});
 f.securityEvents.length=0;
 assert.equal((await f.claim(person,invitation.token,{code:'000000'})).status,409);
 const good=await f.code(person);
 await assert.rejects(async()=>mfa.verifyChallenge((await mfa.createChallenge(person.identityId)).challengeToken,good),{status:429},'the tenth guess was made on this path');
 const locked=await f.claim(person,invitation.token,{code:good});
 assert.deepEqual([locked.status,locked.data],[409,refused]);
 assert.deepEqual(f.securityEvents.map(event=>[event.event,event.scope]),[['mfa_failed',undefined],['identity_locked','sign_in']]);
 await f.unchanged(invitation,person,before);
});

test('an account without two-step verification proves its password and must set two-step up at sign-in',async t=>{
 const f=await fixture(t),user={identityId:randomUUID(),email:randomUUID()+'@example.test',password:randomBytes(24).toString('base64url')};
 await f.repository.createIdentity({identityId:user.identityId,email:user.email,displayName:'No second step',passwordHash:await hashPassword(user.password)});
 const invitation=await f.invite(user.email);
 assert.equal((await f.claim(user,invitation.token,{password:'wrong'})).status,409);
 // Two at once: the invitation is used once.
 const both=await Promise.all([f.claim(user,invitation.token),f.claim(user,invitation.token)]);
 assert.deepEqual(both.map(reply=>reply.status).sort(),[200,409]);
 assert.equal((await f.memberships(user)).length,1);
 assert.equal((await f.start(user)).data.mfaEnrollmentRequired,true);
});
