import test from 'node:test';
import assert from 'node:assert/strict';
import {request as httpsRequest} from 'node:https';
import {fileURLToPath} from 'node:url';
import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import pg from 'pg';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createControlRepository} from '../../server/production/controlRepository.js';
import {hashPassword} from '../../server/production/passwordHash.js';
import {createPasswordResets,derivePasswordResetSecret} from '../../server/production/passwordReset.js';
import {runResetPasswordCli} from '../../scripts/reset-password.mjs';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const route='/api/auth/password-reset/complete';
const fresh=()=>randomBytes(24).toString('base64url')+'X9!';

async function fixture(t){
 const harness=await createProductionHarness(root,cleanup=>t.after(cleanup));
 const {origin,accounts,database,controlPool,sessionSecret}=harness;
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const url=localDatabaseUrl();url.pathname='/'+database;
 const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
 t.after(()=>db.end());
 const rows=async(sql,args=[])=>(await db.withAdminSession(s=>s.query(sql,args))).rows;
 // Every request comes from its own address unless a test says otherwise, so only the rate-limit test meets a limit.
 let caller=0;
 const call=(method,path,headers={},body)=>new Promise((resolve,reject)=>{
  const address=`198.18.${caller>>8}.${caller++&255}`;
  const request=httpsRequest(origin+path,{method,rejectUnauthorized:false,headers:{Origin:origin,'Content-Type':'application/json','X-Forwarded-For':address,...headers}},response=>{
   let raw='';response.setEncoding('utf8');response.on('data',part=>{raw+=part;});
   response.on('end',()=>resolve({status:response.statusCode,data:raw?JSON.parse(raw):null,cookie:response.headers['set-cookie']?.[0]?.split(';')[0]}));
  });
  request.on('error',reject);request.end(body?JSON.stringify(body):undefined);
 });
 const start=(user,secretWord=user.password)=>call('POST','/api/auth/login',{},{email:user.email,password:secretWord});
 const verify=async(user,challengeToken)=>{await harness.rewindAuthenticator(user.identityId);return call('POST','/api/auth/mfa/verify',{},{challengeToken,code:totp(user.secret)});};
 const login=async(user,secretWord=user.password)=>{
  const challenge=await start(user,secretWord);
  assert.equal(challenge.data.mfaRequired,true);
  const result=await verify(user,challenge.data.challengeToken);
  assert.equal(result.status,200);
  return {Cookie:result.cookie,'X-CSRF-Token':result.data.csrfToken};
 };
 const me=headers=>call('GET','/api/auth/me',headers);
 // The real command, given the harness control role. Only the pool is substituted: the loopback database has no TLS.
 const command=async(user,env={})=>{
  const out=[];
  const result=await runResetPasswordCli({
   env:{NODE_ENV:'production',RESET_PASSWORD_CONFIRM:'RESET_PASSWORD',CONTROL_DATABASE_URL:'postgresql://control:unused@db.example.test/wimblo?sslmode=verify-full',
    SESSION_SECRET:sessionSecret,APP_ORIGIN:origin,RESET_PASSWORD_EMAIL:user.email,RESET_PASSWORD_OPERATOR_LABEL:'integration operator',...env},
   poolFactory:()=>({withAdminSession:fn=>controlPool.withAdminSession(fn),end:async()=>{}}),
   write:text=>out.push(text)
  });
  return {...result,out:out.join(''),token:result.link?.slice(result.link.indexOf('#reset=')+7)};
 };
 const complete=(token,secretWord,headers={})=>call('POST',route,headers,{token,password:secretWord});
 const audit=identityId=>rows(`SELECT action,target_type,target_id,details,actor_identity_id FROM wimblo_platform.control_audit
  WHERE identity_id=$1 AND (action LIKE 'identity.password%') ORDER BY audit_id`,[identityId]);
 const state=async identityId=>(await rows('SELECT status,password_hash,security_version FROM wimblo_platform.global_identities WHERE identity_id=$1',[identityId]))[0];
 const memberships=identityId=>rows('SELECT tenant_id,role,status,version FROM wimblo_platform.memberships WHERE identity_id=$1 ORDER BY tenant_id',[identityId]);
 // Holds back every write to the session table from a second connection, so a completion stops after it has read the
 // reset state and before it commits. Whatever else is started meanwhile has to wait for it, or wrongly gets past it.
 const whileCompletionIsHeld=async(token,other)=>{
  const blocker=new pg.Client({connectionString:url.toString()});
  await blocker.connect();
  const waiting=async()=>Number((await rows("SELECT count(*) AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'"))[0].n);
  const until=async check=>{for(let i=0;i<200;i++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,25));}assert.fail('The held step never happened.');};
  try{
   await blocker.query('BEGIN');
   await blocker.query('LOCK TABLE wimblo_platform.opaque_sessions IN EXCLUSIVE MODE');
   const completion=complete(token,fresh());
   await until(async()=>await waiting()>=1);
   let settled=false;
   const second=Promise.resolve(other()).then(value=>({value}),error=>({error})).finally(()=>{settled=true;});
   await until(async()=>settled||await waiting()>=2);
   const overtook=settled;
   await blocker.query('COMMIT');
   return {completion:await completion,second:await second,overtook};
  }finally{await blocker.end();}
 };
 return {harness,origin,accounts,rows,whileCompletionIsHeld,call,start,verify,login,me,command,complete,audit,state,memberships,sessionSecret,controlPool};
}
const refused={error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'};

test('an operator reset for a person in two workspaces ends every session, keeps two-step verification and is audited',async t=>{
 const f=await fixture(t),person=f.accounts.desktop.viewer,other=f.accounts.mobile.viewer;
 await f.harness.grantMembership({tenantId:f.accounts.mobile.tenantId,identityId:person.identityId,role:'viewer'});
 const memberships=await f.memberships(person.identityId);
 assert.equal(memberships.length,2);
 const first=await f.login(person);
 let second=await f.login(person);
 const listed=(await f.call('GET','/api/auth/tenants',second)).data.memberships;
 const current=(await f.me(second)).data.membership.membershipId;
 const switched=await f.call('POST','/api/auth/tenant',second,{membershipId:listed.find(item=>item.membershipId!==current).membershipId});
 second={Cookie:switched.cookie,'X-CSRF-Token':switched.data.csrfToken};
 const bystander=await f.login(other);
 assert.notEqual((await f.me(first)).data.membership.tenantId,(await f.me(second)).data.membership.tenantId);
 const openChallenge=await f.start(person);

 const issued=await f.command(person);
 assert.equal((await f.me(first)).status,200,'issuing changes nothing for the person yet');
 const replacement=fresh();
 const done=await f.complete(issued.token,replacement);
 assert.equal(done.status,200);
 assert.deepEqual(done.data,{ok:true});
 assert.equal(done.cookie,undefined,'completing signs nobody in');

 // The sessions are revoked by the reset itself. This is read first: using a stale session would revoke it too.
 const sessions=identityId=>f.rows('SELECT revoked_at FROM wimblo_platform.opaque_sessions WHERE identity_id=$1',[identityId]);
 const theirs=await sessions(person.identityId);
 assert.ok(theirs.length>=2);
 assert.ok(theirs.every(row=>row.revoked_at!==null),'every session of the person is revoked');
 assert.ok((await sessions(other.identityId)).some(row=>row.revoked_at===null));
 assert.equal((await f.me(first)).status,401);
 assert.equal((await f.me(second)).status,401);
 assert.equal((await f.me(bystander)).status,200);
 assert.deepEqual(await f.memberships(person.identityId),memberships,'no access or role changed');
 assert.equal((await f.verify(person,openChallenge.data.challengeToken)).status,401,'a sign-in started with the old password is void');
 assert.notEqual((await f.start(person)).status,200);
 const next=await f.start(person,replacement);
 assert.equal(next.data.mfaRequired,true,'the second factor is still asked');
 assert.equal(next.cookie,undefined);
 assert.equal((await f.verify(person,next.data.challengeToken)).status,200);

 const again=await f.complete(issued.token,fresh());
 assert.equal(again.status,409);assert.deepEqual(again.data,refused);

 const entries=await f.audit(person.identityId);
 assert.deepEqual(entries.map(row=>row.action),['identity.password_reset.issued','identity.password.changed','identity.password_reset.completed']);
 assert.equal(entries[0].target_id,issued.resetId);assert.equal(entries[2].target_id,issued.resetId);
 assert.equal(entries[0].details.operator,'integration operator');
 assert.match(entries[0].details.tokenDigest,/^[a-f0-9]{64}$/);
 const recorded=JSON.stringify([entries,f.harness.securityEvents]);
 for(const secret of [issued.token,issued.token.split('.')[1],replacement])assert.ok(!recorded.includes(secret));
});

test('tampered, unissued, superseded, cancelled and expired links answer alike; a refused password keeps the link',async t=>{
 const f=await fixture(t),person=f.accounts.desktop.viewer,other=f.accounts.mobile.viewer;
 const before=await f.state(person.identityId),otherBefore=await f.state(other.identityId);
 const replies=[];
 const attempt=async token=>{const reply=await f.complete(token,fresh());replies.push(reply);return reply;};
 const first=await f.command(person);
 const [payload,signature]=first.token.split('.');
 await attempt(payload+'.'+(signature[0]==='A'?'B':'A')+signature.slice(1));
 await attempt('not-a-token');

 // Correctly signed, but no audit row says it was issued.
 const unrecorded=createPasswordResets({secret:derivePasswordResetSecret(f.sessionSecret),linkOrigin:f.origin,passwordHash:hashPassword,
  repository:{...createControlRepository({pool:f.controlPool}),issuePasswordReset:async()=>{}}});
 await attempt((await unrecorded.issue({email:person.email,actor:{identityId:null,label:'x'}})).link.split('#reset=')[1]);

 const second=await f.command(person);
 await attempt(first.token);
 assert.deepEqual(await f.command(person,{RESET_PASSWORD_ACTION:'cancel'}).then(result=>result.cancelled),true);
 await attempt(second.token);
 assert.equal((await f.command(person,{RESET_PASSWORD_ACTION:'cancel'})).cancelled,false);

 const early=createPasswordResets({repository:createControlRepository({pool:f.controlPool}),secret:derivePasswordResetSecret(f.sessionSecret),
  linkOrigin:f.origin,passwordHash:hashPassword,clock:()=>new Date(Date.now()-31*60_000)});
 await attempt((await early.issue({email:person.email,actor:{identityId:null,label:'x'}})).link.split('#reset=')[1]);
 for(const reply of replies){assert.equal(reply.status,409);assert.deepEqual(reply.data,refused);assert.equal(reply.cookie,undefined);}
 assert.deepEqual(await f.state(person.identityId),before);

 const live=await f.command(person),theirs=await f.command(other);
 const weak=await f.complete(live.token,'too short');
 assert.equal(weak.status,400);
 assert.equal((await f.complete(live.token,fresh())).status,200,'the refused password did not use up the link');
 assert.deepEqual(await f.state(other.identityId),otherBefore,'one person’s reset never touches another');
 assert.equal((await f.complete(theirs.token,fresh())).status,200);
});

test('only the very link that was recorded works, not another one signed for the same reset',async t=>{
 const f=await fixture(t),person=f.accounts.desktop.viewer,issued=await f.command(person);
 const claims=JSON.parse(Buffer.from(issued.token.split('.')[0],'base64url'));
 const payload=Buffer.from(JSON.stringify({...claims,nonce:randomBytes(32).toString('base64url')})).toString('base64url');
 const twin=payload+'.'+createHmac('sha256',derivePasswordResetSecret(f.sessionSecret)).update(payload).digest('base64url');
 const reply=await f.complete(twin,fresh());
 assert.equal(reply.status,409);assert.deepEqual(reply.data,refused);
 assert.equal((await f.complete(issued.token,fresh())).status,200);
});

test('a new link issued while an older one is being completed waits for it, and is refused',async t=>{
 const f=await fixture(t),person=f.accounts.desktop.viewer,issued=await f.command(person);
 const result=await f.whileCompletionIsHeld(issued.token,()=>f.command(person));
 assert.equal(result.overtook,false,'issuing did not wait');
 assert.equal(result.completion.status,200);
 assert.match(result.second.error?.message??'',/invalid or unavailable/,'the operator is not handed a dead link');
 assert.deepEqual((await f.audit(person.identityId)).map(row=>row.action),['identity.password_reset.issued','identity.password.changed','identity.password_reset.completed']);
});

test('a cancel made while the link is being completed waits for it and does not claim to have cancelled',async t=>{
 const f=await fixture(t),person=f.accounts.desktop.viewer,issued=await f.command(person);
 const result=await f.whileCompletionIsHeld(issued.token,()=>f.command(person,{RESET_PASSWORD_ACTION:'cancel'}));
 assert.equal(result.overtook,false,'cancelling did not wait');
 assert.equal(result.completion.status,200);
 assert.equal(result.second.value.cancelled,false);
 assert.ok(!(await f.audit(person.identityId)).some(row=>row.action==='identity.password_reset.cancelled'));
});

test('two completions at once: one wins',async t=>{
 const f=await fixture(t),person=f.accounts.desktop.viewer;
 const before=await f.state(person.identityId),issued=await f.command(person);
 const words=[fresh(),fresh()];
 const replies=await Promise.all(words.map(word=>f.complete(issued.token,word)));
 assert.deepEqual(replies.map(reply=>reply.status).sort(),[200,409]);
 assert.equal(Number((await f.state(person.identityId)).security_version),Number(before.security_version)+1);
 assert.equal((await f.audit(person.identityId)).filter(row=>row.action==='identity.password_reset.completed').length,1);
 const winner=words[replies.findIndex(reply=>reply.status===200)];
 assert.equal((await f.start(person,winner)).data.mfaRequired,true);
});

test('a suspended person cannot be reset or reactivated, and another password change voids an open link',async t=>{
 const f=await fixture(t),person=f.accounts.desktop.viewer,other=f.accounts.mobile.viewer;
 const issued=await f.command(person);
 await f.rows("UPDATE wimblo_platform.global_identities SET status='suspended' WHERE identity_id=$1",[person.identityId]);
 const suspended=await f.state(person.identityId);
 const reply=await f.complete(issued.token,fresh());
 assert.equal(reply.status,409);assert.deepEqual(reply.data,refused);
 assert.deepEqual(await f.state(person.identityId),suspended);
 await assert.rejects(f.command(person),/suspended or closed/);

 const theirs=await f.command(other),repository=createControlRepository({pool:f.controlPool});
 const identity=await repository.getIdentity(other.identityId);
 await repository.changeIdentity({identityId:other.identityId,passwordHash:await hashPassword(fresh()),expectedSecurityVersion:identity.securityVersion,actorIdentityId:other.identityId});
 assert.equal((await f.complete(theirs.token,fresh())).status,409);
});

test('an account without two-step verification needs the second confirmation',async t=>{
 const f=await fixture(t),repository=createControlRepository({pool:f.controlPool});
 const user={email:`unenrolled-${randomBytes(6).toString('hex')}@example.test`,identityId:randomUUID()};
 await repository.createIdentity({identityId:user.identityId,email:user.email,displayName:'Not enrolled',passwordHash:await hashPassword(fresh())});
 await assert.rejects(f.command(user),/two-step/);
 assert.deepEqual(await f.audit(user.identityId),[]);
 const issued=await f.command(user,{RESET_PASSWORD_WITHOUT_TWO_STEP:'ALLOW_ACCOUNT_WITHOUT_TWO_STEP'});
 assert.equal((await f.audit(user.identityId))[0].details.withoutTwoStep,true);
 assert.equal((await f.complete(issued.token,fresh())).status,200);
 assert.deepEqual(await f.memberships(user.identityId),[],'a reset grants no access');
});

test('the public route is limited per link and per address',async t=>{
 const f=await fixture(t),issued=await f.command(f.accounts.desktop.viewer);
 const weak=[];
 for(let i=0;i<6;i++)weak.push((await f.complete(issued.token,'too short')).status);
 assert.deepEqual(weak,[400,400,400,400,400,429]);
 const spread=[];
 for(let i=0;i<11;i++)spread.push((await f.complete('junk-'+i,fresh(),{'X-Forwarded-For':'192.0.2.7'})).status);
 assert.deepEqual(spread,[409,409,409,409,409,409,409,409,409,409,429]);
});

test('emailed resets stop at three a day for an account, even when asked for at once, and an operator can still issue one',async t=>{
 const f=await fixture(t),person=f.accounts.desktop.viewer,sent=[];
 const resets=createPasswordResets({repository:createControlRepository({pool:f.controlPool}),secret:derivePasswordResetSecret(f.sessionSecret),
  linkOrigin:f.origin,passwordHash:hashPassword,deliver:async message=>sent.push(message),log:line=>assert.fail(line.event)});
 await Promise.all(Array.from({length:5},()=>resets.request({email:person.email})));
 assert.equal(sent.length,3);
 const issued=(await f.audit(person.identityId)).filter(row=>row.action==='identity.password_reset.issued');
 assert.deepEqual(issued.map(row=>row.details.operator),['self-service','self-service','self-service']);
 const byOperator=await f.command(person);
 assert.equal((await f.complete(byOperator.token,fresh())).status,200);
});

test('an emailed request does not cancel a link an operator has just issued',async t=>{
 const f=await fixture(t),person=f.accounts.desktop.viewer,sent=[];
 const resets=createPasswordResets({repository:createControlRepository({pool:f.controlPool}),secret:derivePasswordResetSecret(f.sessionSecret),
  linkOrigin:f.origin,passwordHash:hashPassword,deliver:async message=>sent.push(message),log:line=>assert.fail(line.event)});
 const byOperator=await f.command(person);
 await resets.request({email:person.email});
 assert.equal(sent.length,0);
 assert.equal((await f.complete(byOperator.token,fresh())).status,200);
});
