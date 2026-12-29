import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {request as httpsRequest} from 'node:https';
import {fileURLToPath} from 'node:url';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createControlRepository} from '../../server/production/controlRepository.js';
import {createGlobalMfaService} from '../../server/production/mfaService.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';
import {SIGN_IN_AGAIN_MESSAGE} from '../../shared/signInAgain.js';

// The answer to an old sign-in: it is not the answer to a missing role.
const signInAgain={error:SIGN_IN_AGAIN_MESSAGE,code:'SIGN_IN_AGAIN'};
const root=fileURLToPath(new URL('../../',import.meta.url));

async function fixture(t,options){
 const harness=await createProductionHarness(root,cleanup=>t.after(cleanup),options);
 const {origin,accounts,database,securityEvents,mfaKey}=harness;
 // Restrict the harness-generated self-signed certificate to its loopback listener.
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const url=localDatabaseUrl();url.pathname='/'+database;
 const db=createPostgresPool({connectionString:url.toString(),max:8,acquireAttempts:1});
 t.after(()=>db.end());
 const rows=async(sql,args=[])=>(await db.withAdminSession(s=>s.query(sql,args))).rows;
 const call=(method,route,headers={},body)=>new Promise((resolve,reject)=>{
  const request=httpsRequest(origin+route,{method,rejectUnauthorized:false,headers:{Origin:origin,'Content-Type':'application/json',...headers}},res=>{
   let raw='';res.setEncoding('utf8');res.on('data',data=>{raw+=data;});
   res.on('end',()=>{try{resolve({status:res.statusCode,data:JSON.parse(raw),cookie:res.headers['set-cookie']?.[0]?.split(';')[0]});}catch(error){reject(error);}});
  });
  request.on('error',reject);request.end(body?JSON.stringify(body):undefined);
 });
 const rewind=user=>harness.rewindAuthenticator(user.identityId);
 const attempt=async(user,password=user.password,code=null)=>{
  await rewind(user);
  const first=await call('POST','/api/auth/login',{},{email:user.email,password});
  if(first.status!==200)return first;
  return call('POST','/api/auth/mfa/verify',{},{challengeToken:first.data.challengeToken,code:code??totp(user.secret)});
 };
 const signIn=async(user,password=user.password)=>{
  const result=await attempt(user,password);
  assert.equal(result.status,200);
  return {Cookie:result.cookie,'X-CSRF-Token':result.data.csrfToken};
 };
 const me=async session=>(await call('GET','/api/auth/me',session)).status;
 const post=async(user,route,session,body)=>{await rewind(user);return call('POST','/api/auth/account/'+route,session,body);};
 const wrongCode=user=>['000000','111111','222222','333333'].find(code=>![-1,0,1].some(step=>totp(user.secret,Date.now()+step*30000)===code));
 const audit=identityId=>rows('SELECT action,details,actor_identity_id FROM wimblo_platform.control_audit WHERE identity_id=$1 ORDER BY audit_id',[identityId]);
 return {...harness,accounts,securityEvents,rows,call,rewind,attempt,signIn,me,post,wrongCode,audit,db,mfaKey};
}
const newPassword=()=>'Synthetic-'+randomBytes(18).toString('base64url');

test('a viewer changes their own password, every other session ends and only the new password signs in',async t=>{
 const f=await fixture(t),user=f.accounts.desktop.viewer,replacement=newPassword();
 const first=await f.signIn(user),second=await f.signIn(user);
 const version=async()=>(await f.rows('SELECT security_version FROM wimblo_platform.global_identities WHERE identity_id=$1',[user.identityId]))[0].security_version;
 const sessionIds=(await f.rows('SELECT token_hash FROM wimblo_platform.opaque_sessions WHERE identity_id=$1 AND revoked_at IS NULL',[user.identityId])).map(row=>row.token_hash);
 const previousVersion=Number(await version());
 const changed=await f.post(user,'password',first,{currentPassword:user.password,newPassword:replacement,code:totp(user.secret)});
 assert.equal(changed.status,200);
 // Checked before any request with an old cookie, because using a stale session would revoke it anyway.
 assert.equal((await f.rows('SELECT 1 FROM wimblo_platform.opaque_sessions WHERE token_hash=ANY($1) AND revoked_at IS NULL',[sessionIds])).length,0,'every earlier session row is revoked');
 assert.equal(Number(await version()),previousVersion+1,'the security version moves on');
 assert.ok(changed.cookie&&changed.cookie!==first.Cookie);
 const fresh={Cookie:changed.cookie,'X-CSRF-Token':changed.data.csrfToken};
 assert.equal(await f.me(second),401,'the other session is refused');
 assert.equal(await f.me(first),401,'the replaced session is refused');
 assert.equal(await f.me(fresh),200);
 assert.equal((await f.rows('SELECT 1 FROM wimblo_platform.opaque_sessions WHERE identity_id=$1 AND revoked_at IS NULL',[user.identityId])).length,1);
 assert.equal((await f.attempt(user,user.password)).status,400,'the old password fails');
 assert.equal(await f.me(await f.signIn(user,replacement)),200);
 const entries=await f.audit(user.identityId);
 assert.equal(entries.filter(entry=>entry.action==='identity.password.changed'&&entry.actor_identity_id===user.identityId).length,1);
 const retained=JSON.stringify([entries,f.securityEvents]);
 for(const secret of [user.password,replacement,fresh.Cookie.split('=')[1]])assert.equal(retained.includes(secret),false);
});

test('wrong proof, weak or unchanged passwords and foreign targets change nothing',async t=>{
 const f=await fixture(t),user=f.accounts.desktop.viewer,other=f.accounts.desktop.owner,replacement=newPassword();
 const session=await f.signIn(user);
 const snapshot=()=>f.rows('SELECT identity_id,password_hash,security_version FROM wimblo_platform.global_identities ORDER BY identity_id');
 const codes=()=>f.rows('SELECT identity_id,code_hash,used_at FROM wimblo_platform.mfa_recovery_codes ORDER BY identity_id,code_hash');
 const before=await snapshot(),beforeCodes=await codes();
 const good={currentPassword:user.password,newPassword:replacement,code:totp(user.secret)};
 for(const [body,status] of [
  [{...good,currentPassword:other.password},400],
  [{...good,code:f.wrongCode(user)},400],
  [{...good,newPassword:user.password},400],
  [{...good,newPassword:'too-short'},400],
  [{...good,identityId:other.identityId},400],
  [{currentPassword:user.password,newPassword:replacement},400]
 ])assert.equal((await f.post(user,'password',session,body)).status,status,JSON.stringify(Object.keys(body)));
 assert.equal((await f.post(user,'password?identityId='+other.identityId,session,good)).status,400);
 assert.equal((await f.post(user,'password',{Cookie:session.Cookie},good)).status,403,'CSRF is required');
 assert.equal((await f.post(user,'password',{},good)).status,401);
 await f.restartWeb();
 for(const [route,body] of [['recovery-codes',{currentPassword:user.password,code:totp(user.secret)}],['sessions/revoke-others',{}]])
  assert.equal((await f.post(user,route,{Cookie:session.Cookie},body)).status,403,route+' needs CSRF');
 assert.equal((await f.post(user,'recovery-codes',session,{currentPassword:user.password,code:f.wrongCode(user)})).status,400);
 assert.equal((await f.post(user,'sessions/revoke-others',session,{identityId:other.identityId})).status,400);
 await f.rows("UPDATE wimblo_platform.opaque_sessions SET recent_authenticated_at=now()-interval '1 hour' WHERE identity_id=$1",[user.identityId]);
 for(const [route,body] of [['password',good],['recovery-codes',{currentPassword:user.password,code:totp(user.secret)}],['sessions/revoke-others',{}]])
  {
   const refused=await f.post(user,route,session,body);
   assert.equal(refused.status,403,route+' needs recent authentication');
   assert.deepEqual(refused.data,signInAgain);
  }
 assert.deepEqual(await snapshot(),before);
 assert.deepEqual(await codes(),beforeCodes);
 assert.equal(await f.me(session),200);
});

test('sign-in locked by wrong codes leaves the owner able to change the password and shut the intruder out',async t=>{
 const f=await fixture(t),user=f.accounts.desktop.viewer,replacement=newPassword();
 const owner=await f.signIn(user);
 const enrolled=await f.rows('SELECT count(*)::int AS unused FROM wimblo_platform.mfa_recovery_codes WHERE identity_id=$1 AND used_at IS NULL',[user.identityId]);
 // Someone who knows only the password.
 for(let challenge=0;challenge<2;challenge++){
  await f.restartWeb();
  const first=await f.call('POST','/api/auth/login',{},{email:user.email,password:user.password});
  for(let index=0;index<5;index++)assert.equal((await f.call('POST','/api/auth/mfa/verify',{},{challengeToken:first.data.challengeToken,code:f.wrongCode(user)})).status,401);
 }
 await f.restartWeb();
 assert.equal((await f.attempt(user)).status,429,'the right code is refused at sign-in');
 assert.equal((await f.rows('SELECT count(*)::int AS unused FROM wimblo_platform.mfa_recovery_codes WHERE identity_id=$1 AND used_at IS NULL',[user.identityId]))[0].unused,enrolled[0].unused);
 const changed=await f.post(user,'password',owner,{currentPassword:user.password,newPassword:replacement,code:totp(user.secret)});
 assert.equal(changed.status,200);
 assert.equal((await f.attempt(user,user.password)).status,400,'the intruder password no longer works');
 assert.equal(f.securityEvents.map(line=>typeof line==='string'?JSON.parse(line):line).filter(line=>line.event==='identity_locked'&&line.scope==='sign_in').length,1);
 assert.equal(JSON.stringify(f.securityEvents).includes(user.email),false);
});

test('a locked-out owner can still sign in with a recovery code',async t=>{
 const f=await fixture(t),user=f.accounts.desktop.viewer;
 const session=await f.signIn(user);
 const replaced=await f.post(user,'recovery-codes',session,{currentPassword:user.password,code:totp(user.secret)});
 assert.equal(replaced.status,200);
 for(let challenge=0;challenge<2;challenge++){
  await f.restartWeb();
  const first=await f.call('POST','/api/auth/login',{},{email:user.email,password:user.password});
  for(let index=0;index<5;index++)await f.call('POST','/api/auth/mfa/verify',{},{challengeToken:first.data.challengeToken,code:f.wrongCode(user)});
 }
 await f.restartWeb();
 assert.equal((await f.attempt(user)).status,429);
 assert.equal((await f.attempt(user,user.password,replaced.data.recoveryCodes[0])).status,200);
 assert.equal((await f.attempt(user)).status,200,'the recovery sign-in clears the lock');
});

test('a signed-in intruder cannot keep guessing at account proof, and does not lock sign-in',async t=>{
 const f=await fixture(t),user=f.accounts.desktop.viewer;
 const session=await f.signIn(user);
 for(let index=0;index<10;index++){
  if(index%5===0)await f.restartWeb();
  assert.equal((await f.post(user,'recovery-codes',session,{currentPassword:newPassword(),code:totp(user.secret)})).status,400);
 }
 await f.restartWeb();
 assert.equal((await f.post(user,'recovery-codes',session,{currentPassword:user.password,code:totp(user.secret)})).status,429);
 assert.equal((await f.attempt(user)).status,200);
});

const threeHoursOld=(f,user)=>f.rows("UPDATE wimblo_platform.opaque_sessions SET recent_authenticated_at=now()-interval '3 hours' WHERE identity_id=$1 AND revoked_at IS NULL",[user.identityId]);
const storedCodes=(f,user)=>f.rows('SELECT code_hash,used_at FROM wimblo_platform.mfa_recovery_codes WHERE identity_id=$1 ORDER BY code_hash',[user.identityId]);

test('replaced codes left unacknowledged cannot be re-minted by an old session and the password',async t=>{
 const f=await fixture(t),user=f.accounts.desktop.viewer;
 const session=await f.signIn(user);
 assert.equal((await f.post(user,'recovery-codes',session,{currentPassword:user.password,code:totp(user.secret)})).status,200);
 await threeHoursOld(f,user);
 await f.restartWeb();
 const before=await storedCodes(f,user);
 for(const password of [user.password,newPassword()])
  assert.equal((await f.call('POST','/api/auth/mfa/recovery/reset',session,{password})).status,409,'the answer does not depend on the password');
 for(const refused of [await f.call('POST','/api/auth/mfa/confirm',session,{code:totp(user.secret)}),
  await f.post(user,'recovery-codes',session,{currentPassword:user.password,code:totp(user.secret)})]){
  assert.equal(refused.status,403);
  assert.deepEqual(refused.data,signInAgain);
 }
 assert.deepEqual(await storedCodes(f,user),before);
});

test('an unacknowledged first enrollment can be redelivered until a full sign-in, and never after',async t=>{
 const f=await fixture(t,{enrollOwnersInBrowser:true}),user=f.accounts.desktop.owner;
 const first=await f.call('POST','/api/auth/login',{},{email:user.email,password:user.password});
 assert.equal(first.data.mfaEnrollmentRequired,true);
 const setup={Cookie:first.cookie,'X-CSRF-Token':first.data.csrfToken};
 user.secret=(await f.call('POST','/api/auth/mfa/enroll',setup,{})).data.secret;
 const confirmed=await f.call('POST','/api/auth/mfa/confirm',setup,{code:totp(user.secret,Date.now()-30000)});
 assert.equal(confirmed.status,200);
 await threeHoursOld(f,user);
 const reset=await f.call('POST','/api/auth/mfa/recovery/reset',setup,{password:user.password});
 assert.equal(reset.status,200,'the codes screen can still be recovered before any sign-in');
 const session={Cookie:reset.cookie,'X-CSRF-Token':reset.data.csrfToken};
 const signedIn=await f.signIn(user);
 await threeHoursOld(f,user);
 const before=await storedCodes(f,user);
 await f.restartWeb();
 assert.equal((await f.call('POST','/api/auth/mfa/recovery/reset',session,{password:user.password})).status,409);
 assert.deepEqual(await storedCodes(f,user),before);
 const late=await f.call('POST','/api/auth/mfa/recovery/ack',signedIn,{});
 assert.equal(late.status,403);
 assert.deepEqual(late.data,signInAgain);
 assert.equal((await f.attempt(user,user.password,reset.data.recoveryCodes[0])).status,200,'nobody is stranded: the delivered codes work');
});

test('signing out other sessions keeps only the current one',async t=>{
 const f=await fixture(t),user=f.accounts.desktop.viewer,other=f.accounts.desktop.owner;
 const current=await f.signIn(user),second=await f.signIn(user),third=await f.signIn(user),bystander=await f.signIn(other);
 const result=await f.post(user,'sessions/revoke-others',current,{});
 assert.equal(result.status,200);
 assert.equal(result.data.revoked,2);
 assert.deepEqual([await f.me(current),await f.me(second),await f.me(third),await f.me(bystander)],[200,401,401,200]);
 const entry=(await f.audit(user.identityId)).find(row=>row.action==='session.revoked_others');
 assert.equal(entry.details.count,2);
});

test('replacing recovery codes keeps the current session, ends the others and follows show-once acknowledgement',async t=>{
 const f=await fixture(t),user=f.accounts.desktop.viewer;
 const current=await f.signIn(user),second=await f.signIn(user);
 const old=await f.rows('SELECT code_hash FROM wimblo_platform.mfa_recovery_codes WHERE identity_id=$1',[user.identityId]);
 const replaced=await f.post(user,'recovery-codes',current,{currentPassword:user.password,code:totp(user.secret)});
 assert.equal(replaced.status,200);
 assert.equal(replaced.data.recoveryCodes.length,8);
 assert.equal(await f.me(second),401);
 assert.equal(await f.me(current),200);
 const stored=await f.rows('SELECT code_hash FROM wimblo_platform.mfa_recovery_codes WHERE identity_id=$1',[user.identityId]);
 assert.equal(stored.filter(row=>old.some(prior=>prior.code_hash===row.code_hash)).length,0);
 assert.equal(JSON.stringify([await f.audit(user.identityId),f.securityEvents,stored]).includes(replaced.data.recoveryCodes[0]),false);
 assert.equal((await f.call('POST','/api/auth/mfa/recovery/ack',current,{})).status,200);
 assert.equal(await f.me(current),401);
 assert.equal((await f.attempt(user,user.password,replaced.data.recoveryCodes[0])).status,200);
});

test('parallel guesses on PostgreSQL never compare more than the per-identity limit',async t=>{
 const f=await fixture(t),user=f.accounts.desktop.viewer;
 const repository=createControlRepository({pool:f.db});
 const service=createGlobalMfaService({repository,key:f.mfaKey});
 const wrong=f.wrongCode(user);
 const statuses=[];
 for(let wave=0;wave<15&&!statuses.includes(429);wave++){
  const tokens=[];
  for(let index=0;index<8;index++)tokens.push((await service.createChallenge(user.identityId)).challengeToken);
  const settled=await Promise.allSettled(tokens.map(token=>service.verifyChallenge(token,wrong)));
  assert.equal(settled.some(result=>result.status==='fulfilled'),false);
  statuses.push(...settled.map(result=>result.reason.status));
 }
 assert.ok(statuses.includes(429),JSON.stringify(statuses));
 assert.ok(statuses.every(status=>[401,409,429].includes(status)),JSON.stringify(statuses));
 assert.equal(statuses.filter(status=>status===401).length,10,'exactly the limit is ever compared');
 await f.rewind(user);
 const token=(await service.createChallenge(user.identityId)).challengeToken;
 await assert.rejects(()=>service.verifyChallenge(token,totp(user.secret)),error=>error.status===429);
});

test('sign-in skips a suspended workspace and refuses when no workspace is active',async t=>{
 const f=await fixture(t),user=f.accounts.desktop.viewer,{tenantId}=f.accounts.desktop,second=f.accounts.mobile.tenantId;
 await f.grantMembership({tenantId:second,identityId:user.identityId,role:'viewer'});
 await f.rows("UPDATE tenants SET status='suspended' WHERE tenant_id=$1",[tenantId]);
 const session=await f.signIn(user);
 const who=await f.call('GET','/api/auth/me',session);
 assert.equal(who.status,200);
 assert.equal(who.data.membership.tenantId,second);
 await f.rows("UPDATE tenants SET status='suspended' WHERE tenant_id=$1",[second]);
 const refused=await f.attempt(user);
 assert.equal(refused.status,403);
 assert.deepEqual(refused.data,{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'});
});

test('a person renames only themselves and sees only their own live sessions',async t=>{
 const f=await fixture(t),user=f.accounts.desktop.viewer,other=f.accounts.desktop.owner;
 const session=await f.signIn(user),second=await f.signIn(user);await f.signIn(other);
 const names=async()=>Object.fromEntries((await f.rows('SELECT identity_id,display_name FROM wimblo_platform.global_identities')).map(row=>[row.identity_id,row.display_name]));
 const version=async()=>(await f.rows('SELECT security_version FROM wimblo_platform.global_identities WHERE identity_id=$1',[user.identityId]))[0].security_version;
 const summary=await f.call('GET','/api/auth/account',session);
 assert.equal(summary.status,200);
 assert.equal(summary.data.email,user.email);
 assert.equal(summary.data.role,'viewer');
 assert.equal(summary.data.sessions.length,2,'another person’s session is not listed');
 assert.equal(summary.data.sessions.filter(row=>row.current).length,1);
 const before=await names(),previousVersion=await version();
 assert.equal((await f.call('POST','/api/auth/account/profile',session,{displayName:'Renamed Viewer',identityId:other.identityId})).status,400);
 assert.equal((await f.call('POST','/api/auth/account/profile',{Cookie:session.Cookie},{displayName:'Renamed Viewer'})).status,403,'CSRF is required');
 assert.deepEqual(await names(),before);
 const renamed=await f.call('POST','/api/auth/account/profile',session,{displayName:'  Renamed Viewer  '});
 assert.equal(renamed.status,200);
 assert.deepEqual(await names(),{...before,[user.identityId]:'Renamed Viewer'});
 assert.equal(await version(),previousVersion,'a rename ends no session');
 assert.equal(await f.me(second),200);
 assert.equal((await f.call('GET','/api/auth/me',session)).data.identity.displayName,'Renamed Viewer');
 const entries=(await f.audit(user.identityId)).filter(entry=>entry.action==='identity.profile.changed');
 assert.equal(entries.length,1);
 assert.equal(entries[0].actor_identity_id,user.identityId);
 assert.equal(JSON.stringify(entries).includes('Renamed Viewer'),false);
});
