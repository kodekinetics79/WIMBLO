import test from 'node:test';
import assert from 'node:assert/strict';
import {request as httpsRequest} from 'node:https';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createControlRepository} from '../../server/production/controlRepository.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';
import {createMockIdp} from '../sso-mock-idp.js';

const root=fileURLToPath(new URL('../../',import.meta.url));

async function fixture(t){
 const idp=createMockIdp(),second=createMockIdp({issuer:'https://idp-two.example.test'}),records=new Map();
 const providers=(url,options)=>(new URL(url).origin===second.issuer?second:idp).fetch(url,options);
 const harness=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeStaff:true,
  ssoNetwork:{fetch:providers,resolveTxt:async name=>records.get(name)??[]}});
 const {origin,accounts,database}=harness,{owner,staff,viewer}=accounts.desktop,tenantId=accounts.desktop.tenantId;
 const url=localDatabaseUrl();url.pathname='/'+database;
 const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
 t.after(()=>db.end());
 const rows=async(sql,args=[])=>(await db.withAdminSession(s=>s.query(sql,args))).rows;
 // Every request comes from its own address, so no test meets the address limit.
 let caller=0;
 const call=(method,path,headers={},body)=>new Promise((resolve,reject)=>{
  const address=`198.18.${caller>>8}.${caller++&255}`;
  const request=httpsRequest(origin+path,{method,rejectUnauthorized:false,headers:{Origin:origin,'Content-Type':'application/json','X-Forwarded-For':address,...headers}},response=>{
   let raw='';response.setEncoding('utf8');response.on('data',part=>{raw+=part;});
   response.on('end',()=>{
    const cookies=Object.fromEntries((response.headers['set-cookie']??[]).map(line=>line.split(';')[0].split(/=(.*)/s).slice(0,2)));
    let data=null;try{data=raw?JSON.parse(raw):null;}catch{data=raw;}
    resolve({status:response.statusCode,data,location:response.headers.location,cookies,setCookie:response.headers['set-cookie']??[]});
   });
  });
  request.on('error',reject);request.end(body?JSON.stringify(body):undefined);
 });
 const session=(response,csrfToken=response.data?.csrfToken)=>({Cookie:'wimblo_session='+response.cookies.wimblo_session,'X-CSRF-Token':csrfToken});
 const password=user=>call('POST','/api/auth/login',{},{email:user.email,password:user.password});
 const secondStep=async(user,challengeToken)=>{await harness.rewindAuthenticator(user.identityId);return call('POST','/api/auth/mfa/verify',{},{challengeToken,code:totp(user.secret)});};
 const passwordLogin=async user=>{
  const result=await secondStep(user,(await password(user)).data.challengeToken);
  assert.equal(result.status,200,JSON.stringify(result.data));
  return session(result);
 };
 const domain=owner.email.split('@')[1];
 // The browser's two visits: to the provider and back.
 const returnFrom=async(started,claims,cookies=started.cookies)=>{
  assert.ok(started.data.redirect,JSON.stringify(started.data));
  const back=new URL(idp.authorize(started.data.redirect,claims));
  return call('GET',back.pathname+back.search,{Cookie:'wimblo_sso='+cookies.wimblo_sso});
 };
 const claimsFor=(user,extra={})=>({sub:'sub-'+user.identityId,email:user.email,email_verified:true,...extra});
 const startSso=email=>call('POST','/api/auth/sso/start',{},{email});
 const sso=(user,claims=claimsFor(user))=>startSso(user.email).then(started=>returnFrom(started,claims));
 const ssoLogin=async user=>{
  const back=await sso(user);
  const challenge=new URL(back.location,origin).hash.match(/^#sso-mfa=(.+)$/)?.[1];
  assert.ok(challenge,back.location);
  const result=await secondStep(user,decodeURIComponent(challenge));
  assert.equal(result.status,200,JSON.stringify(result.data));
  return session(result);
 };
 const settings=async headers=>(await call('GET','/api/crm/sso',headers)).data;
 const post=(headers,path,body)=>call('POST','/api/crm/sso'+path,headers,body);
 // Saves, proves the domain, tests and turns single sign-on on, as the owner would.
 const configure=async(headers,{required=false}={})=>{
  let result=await post(headers,'/connection',{issuer:idp.issuer,clientId:idp.clientId,clientSecret:idp.clientSecret,expectedVersion:0});
  assert.equal(result.status,200,JSON.stringify(result.data));
  result=await post(headers,'/domains',{domain});
  const record=result.data.domains[0];
  records.set(record.recordName,[[record.recordValue]]);
  assert.equal((await post(headers,'/domains/verify',{domain})).data.domains[0].verified,true);
  const tested=await returnFrom(await post(headers,'/test',{}),claimsFor(owner));
  assert.equal(tested.location,'/?view=settings#sso-test=ok');
  assert.equal(tested.cookies.wimblo_session,undefined,'a test signs nobody in');
  result=await post(headers,'/policy',{enabled:true,required,expectedVersion:(await settings(headers)).connection.version});
  assert.equal(result.status,200,JSON.stringify(result.data));
  return result.data;
 };
 const me=headers=>call('GET','/api/auth/me',headers);
 return {harness,idp,second,records,origin,db,url,call,rows,domain,owner,staff,viewer,tenantId,password,passwordLogin,secondStep,session,settings,post,configure,sso,ssoLogin,startSso,returnFrom,claimsFor,me};
}

test('single sign-on: setup, sign-in, its refusals and requiring it',async t=>{
 const f=await fixture(t),{owner,staff,viewer,tenantId,idp}=f;
 const ownerHeaders=await f.passwordLogin(owner);

 await t.test('only an owner sets it up, with CSRF, and it lets nobody in before it is tested',async()=>{
  const viewerHeaders=await f.passwordLogin(viewer);
  assert.equal((await f.call('GET','/api/crm/sso',viewerHeaders)).status,403);
  assert.equal((await f.post(viewerHeaders,'/domains',{domain:f.domain})).status,403);
  assert.equal((await f.post({Cookie:ownerHeaders.Cookie},'/domains',{domain:f.domain})).status,403);
  assert.equal((await f.settings(ownerHeaders)).connection,null);
  assert.deepEqual((await f.startSso(owner.email)).data,{redirect:null});
  const early=await f.post(ownerHeaders,'/connection',{issuer:'http://idp.example.test',clientId:idp.clientId,clientSecret:idp.clientSecret,expectedVersion:0});
  assert.equal(early.status,409);
  assert.match(early.data.error,/https:\/\//);
 });

 await t.test('the secret is stored encrypted and never returned; TXT proof gates the domain',async()=>{
  await f.configure(ownerHeaders);
  const [row]=await f.rows('SELECT client_secret_ciphertext FROM wimblo_platform.sso_connections WHERE tenant_id=$1',[tenantId]);
  assert.match(row.client_secret_ciphertext,/^v1\./);
  assert.ok(!row.client_secret_ciphertext.includes(idp.clientSecret));
  assert.ok(!JSON.stringify(await f.settings(ownerHeaders)).includes(idp.clientSecret));
 });

 await t.test('the other workspace cannot prove the same domain',async()=>{
  const other=await f.passwordLogin(f.harness.accounts.mobile.owner);
  const added=(await f.post(other,'/domains',{domain:f.domain})).data.domains[0];
  f.records.set(added.recordName,[[added.recordValue]]);
  const verify=await f.post(other,'/domains/verify',{domain:f.domain});
  assert.equal(verify.status,409);
  assert.match(verify.data.error,/another workspace/);
 });

 await t.test('a member signs in, still completes two-step, and is linked',async()=>{
  const started=await f.startSso(staff.email);
  assert.ok(started.setCookie.some(line=>/^wimblo_sso=.+Secure; HttpOnly; SameSite=Lax$/.test(line)));
  const query=new URL(started.data.redirect).searchParams;
  assert.equal(query.get('code_challenge_method'),'S256');
  assert.ok(query.get('state')&&query.get('nonce'));
  const headers=await f.ssoLogin(staff);
  const me=await f.me(headers);
  assert.equal(me.status,200);
  assert.equal(me.data.identity.normalizedEmail,staff.email);
  assert.equal(me.data.membership.tenantId,tenantId);
  assert.deepEqual((await f.settings(ownerHeaders)).links.map(item=>item.identityId).sort(),[staff.identityId]);
 });

 await t.test('nothing but a valid answer to this browser’s own request signs anyone in',async()=>{
  const refusal=async(claims,tamper={})=>{
   Object.assign(idp.tamper,tamper);
   try{const back=await f.sso(viewer,claims);assert.equal(back.cookies.wimblo_session,undefined);return back.location;}
   finally{for(const key of Object.keys(tamper))delete idp.tamper[key];}
  };
  assert.equal(await refusal(f.claimsFor(viewer,{email_verified:false})),'/#sso-error=email_unverified');
  assert.equal(await refusal({sub:'x',email:viewer.email}),'/#sso-error=email_unverified');
  assert.equal(await refusal(f.claimsFor(viewer,{email:'viewer@elsewhere.example'})),'/#sso-error=domain');
  assert.equal(await refusal(f.claimsFor(viewer,{email:`nobody-${randomUUID()}@${f.domain}`})),'/#sso-error=no_account');
  for(const tamper of [{expired:true},{aud:'another-client'},{iss:'https://evil.example.test'},{nonce:'other'},{badSignature:true}])
   assert.equal(await refusal(f.claimsFor(viewer),tamper),'/#sso-error=provider',JSON.stringify(tamper));
  const [{count}]=await f.rows("SELECT count(*)::int AS count FROM wimblo_platform.global_identities WHERE normalized_email LIKE 'nobody-%'");
  assert.equal(count,0,'no account is created');
  // Another browser cannot finish the sign-in, and a finished one cannot be replayed.
  const started=await f.startSso(viewer.email),other=await f.startSso(viewer.email);
  assert.equal((await f.returnFrom(started,f.claimsFor(viewer),other.cookies)).location,'/#sso-error=expired');
  const back=new URL(idp.authorize(started.data.redirect,f.claimsFor(viewer)));
  const headers={Cookie:'wimblo_sso='+started.cookies.wimblo_sso};
  assert.match((await f.call('GET',back.pathname+back.search,headers)).location,/#sso-mfa=/);
  assert.equal((await f.call('GET',back.pathname+back.search,headers)).location,'/#sso-error=expired');
 });

 await t.test('a different account at the provider cannot take over a linked member',async()=>{
  const back=await f.sso(staff,f.claimsFor(staff,{sub:'someone-else'}));
  assert.equal(back.location,'/#sso-error=mismatch');
 });

 await t.test('requiring it refuses passwords for members, ends their password sessions and keeps the owner’s way in',async()=>{
  const staffPassword=await f.passwordLogin(staff);
  const version=(await f.settings(ownerHeaders)).connection.version;
  assert.equal((await f.post(ownerHeaders,'/policy',{enabled:true,required:true,expectedVersion:version})).status,200);
  assert.equal((await f.me(staffPassword)).status,401);
  const refused=await f.password(staff);
  assert.equal(refused.status,403);
  assert.equal(refused.data.code,'SSO_REQUIRED');
  const wrong=await f.password({...staff,password:'not the password at all'});
  assert.notEqual(wrong.data.code,'SSO_REQUIRED','the wrong password learns nothing');
  const member=await f.ssoLogin(staff),boss=await f.passwordLogin(owner);
  assert.equal((await f.me(member)).status,200);
  assert.equal((await f.me(boss)).status,200);
  // What "Confirm it's you" may offer, asked by someone whose sign-in is no longer recent.
  await f.rows("UPDATE wimblo_platform.opaque_sessions SET recent_authenticated_at=recent_authenticated_at-interval '16 minutes' WHERE identity_id=$1",[staff.identityId]);
  assert.deepEqual((await f.call('GET','/api/auth/sso/confirm',member)).data,{available:true,required:true});
  assert.deepEqual((await f.call('GET','/api/auth/sso/confirm',boss)).data,{available:true,required:false});
  assert.equal((await f.call('GET','/api/auth/sso/confirm')).status,401);
 });

 await t.test('a session from one workspace’s provider cannot move to another workspace',async()=>{
  const membershipId=randomUUID(),other=f.harness.accounts.mobile.tenantId;
  await f.rows("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status,version,created_at,updated_at) VALUES($1,$2,$3,'viewer','active',1,now(),now())",[membershipId,other,staff.identityId]);
  const headers=await f.ssoLogin(staff);
  const moved=await f.call('POST','/api/auth/tenant',headers,{membershipId});
  assert.equal(moved.status,409);
  assert.match(moved.data.error,/one workspace/);
  assert.equal((await f.me(headers)).data.membership.tenantId,tenantId);
 });

 await t.test('suspending a member ends their session and they cannot sign back in',async()=>{
  const headers=await f.ssoLogin(staff);
  const [member]=await f.rows('SELECT version FROM wimblo_platform.memberships WHERE tenant_id=$1 AND identity_id=$2',[tenantId,staff.identityId]);
  const removed=await f.call('PATCH',`/api/auth/members/${staff.identityId}`,ownerHeaders,{status:'suspended',expectedVersion:member.version});
  assert.equal(removed.status,200,JSON.stringify(removed.data));
  assert.equal((await f.me(headers)).status,401);
  const back=await f.sso(staff);
  assert.equal(back.location,'/#sso-error=no_account');
 });

 await t.test('turning it off ends single sign-on sessions; every change is audited',async()=>{
  const headers=await f.ssoLogin(viewer);
  const version=(await f.settings(ownerHeaders)).connection.version;
  assert.equal((await f.post(ownerHeaders,'/policy',{enabled:false,required:false,expectedVersion:version})).status,200);
  assert.equal((await f.me(headers)).status,401);
  assert.deepEqual((await f.startSso(viewer.email)).data,{redirect:null});
  assert.equal((await f.password(viewer)).data.mfaRequired,true);
  const actions=new Set((await f.rows("SELECT action FROM wimblo_platform.control_audit WHERE tenant_id=$1 AND action LIKE 'sso.%'",[tenantId])).map(row=>row.action));
  for(const action of ['sso.settings_saved','sso.domain_added','sso.domain_verified','sso.tested','sso.policy_saved','sso.account_linked','sso.signed_in','sso.sign_in_refused'])assert.ok(actions.has(action),action);
  const [{details}]=await f.rows("SELECT jsonb_agg(details) AS details FROM wimblo_platform.control_audit WHERE action LIKE 'sso.%'");
  assert.ok(!JSON.stringify(details).includes(idp.clientSecret));
 });

 await t.test('the tenant role cannot read the records',async()=>{
  for(const table of ['sso_connections','sso_domains','sso_identity_links','sso_sign_ins','sso_challenges'])
   await assert.rejects(f.harness.tenantPool.withTenantSession(tenantId,s=>s.query(`SELECT 1 FROM wimblo_platform.${table}`)),table);
 });
});

test('single sign-on: another workspace’s provider, sign-ins still pending, and sign-in age',async t=>{
 const f=await fixture(t),{owner,staff,viewer,tenantId,idp,second}=f;
 const ownerHeaders=await f.passwordLogin(owner);
 await f.configure(ownerHeaders);
 const challengeFrom=async user=>{
  const back=await f.sso(user);
  const challenge=new URL(back.location,f.origin).hash.match(/^#sso-mfa=(.+)$/)?.[1];
  assert.ok(challenge,back.location);
  return decodeURIComponent(challenge);
 };
 const refused=async(user,challenge,why)=>{
  const result=await f.secondStep(user,challenge);
  assert.equal(result.status,403,why+' '+JSON.stringify(result.data));
  assert.equal(result.data.code,'SSO_ENDED',why);
  assert.equal(result.cookies.wimblo_session,undefined,why);
 };
 const policy=async enabled=>{
  const {version}=(await f.settings(ownerHeaders)).connection;
  assert.equal((await f.post(ownerHeaders,'/policy',{enabled,required:false,expectedVersion:version})).status,200);
 };

 await t.test('one workspace’s provider cannot relay a sign-in into another',async()=>{
  const other=f.harness.accounts.mobile,attacker=await f.passwordLogin(other.owner),domain='attacker.example';
  assert.equal((await f.post(attacker,'/connection',{issuer:second.issuer,clientId:second.clientId,clientSecret:second.clientSecret,expectedVersion:0})).status,200);
  const [record]=(await f.post(attacker,'/domains',{domain})).data.domains;
  f.records.set(record.recordName,[[record.recordValue]]);
  assert.equal((await f.post(attacker,'/domains/verify',{domain})).status,200);
  const tested=await f.post(attacker,'/test',{});
  const answer=new URL(second.authorize(tested.data.redirect,{sub:'boss',email:'boss@'+domain,email_verified:true}));
  assert.equal((await f.call('GET',answer.pathname+answer.search,{Cookie:'wimblo_sso='+tested.cookies.wimblo_sso})).location,'/?view=settings#sso-test=ok');
  assert.equal((await f.post(attacker,'/policy',{enabled:true,required:false,expectedVersion:(await f.settings(attacker)).connection.version})).status,200);
  const addresses=[(await f.settings(ownerHeaders)).redirectUri,(await f.settings(attacker)).redirectUri];
  assert.deepEqual(addresses,[tenantId,other.tenantId].map(id=>f.origin+'/api/auth/sso/callback/'+id));

  // The victim starts at the attacker's workspace. The attacker's provider sends them on to the victim's provider
  // with the attacker's own nonce and code challenge, keeping the victim's state.
  const victim=await f.startSso('someone@'+domain),own=await f.startSso(staff.email);
  const relayed=new URL(own.data.redirect);
  relayed.searchParams.set('state',new URL(victim.data.redirect).searchParams.get('state'));
  const back=new URL(idp.authorize(relayed.toString(),f.claimsFor(staff)));
  assert.equal(back.pathname,'/api/auth/sso/callback/'+tenantId);
  const tokenCalls=()=>[...idp.requests,...second.requests].filter(url=>url.endsWith('/token')).length,before=tokenCalls();
  const finished=await f.call('GET',back.pathname+back.search,{Cookie:'wimblo_sso='+victim.cookies.wimblo_sso});
  assert.equal(finished.location,'/#sso-error=expired');
  assert.equal(finished.cookies.wimblo_session,undefined);
  assert.equal(tokenCalls(),before,'the code is never sent to a token endpoint');
 });

 await t.test('turning it off, unlinking or removing the provider cancels a pending second step',async()=>{
  let challenge=await challengeFrom(staff);
  await policy(false);
  await refused(staff,challenge,'turned off');
  await policy(true);
  await refused(staff,challenge,'turned on again');
  challenge=await challengeFrom(staff);
  assert.equal((await f.post(ownerHeaders,'/unlink',{identityId:staff.identityId})).status,200);
  await refused(staff,challenge,'unlinked');
 });

 await t.test('a session cannot be issued once single sign-on has been turned off, even while it is being turned off',async()=>{
  await challengeFrom(staff);
  const repository=createControlRepository({pool:f.db});
  const issue=()=>repository.createSession({token:randomUUID(),csrfHash:'a'.repeat(64),tenantId,identityId:staff.identityId,membershipVersion:1,securityVersion:1,
   mfaVerifiedAt:new Date(),recentAuthenticatedAt:new Date(),expiresAt:new Date(Date.now()+3_600_000),ssoTenantId:tenantId});
  const other=createPostgresPool({connectionString:f.url.toString(),max:1,acquireAttempts:1});
  try{
   let pending;
   await other.withAdminSession(async s=>{
    await s.query('BEGIN');
    await s.query('SELECT pg_advisory_xact_lock(hashtextextended($1,110))',[tenantId]);
    pending=issue().then(()=>'issued',()=>'refused');
    await new Promise(resolve=>setTimeout(resolve,500));
    await s.query('UPDATE wimblo_platform.sso_connections SET enabled=false,required=false WHERE tenant_id=$1',[tenantId]);
    await s.query('COMMIT');
   });
   assert.equal(await pending,'refused');
   assert.equal(await issue().then(()=>'issued',()=>'refused'),'refused');
  }finally{await other.end();}
  await policy(true);
 });

 await t.test('without auth_time a sign-in is not recent for an account with two-step off',async()=>{
  const viewerHeaders=await f.passwordLogin(viewer);
  await f.harness.rewindAuthenticator(viewer.identityId);
  const off=await f.call('POST','/api/auth/account/mfa/disable',viewerHeaders,{currentPassword:viewer.password,code:totp(viewer.secret)});
  assert.equal(off.status,200,JSON.stringify(off.data));
  const enable=back=>f.me({Cookie:'wimblo_session='+back.cookies.wimblo_session})
   .then(me=>f.call('POST','/api/auth/account/mfa/enable',f.session(back,me.data.csrfToken),{currentPassword:viewer.password}));
  const timed=await f.sso(viewer,f.claimsFor(viewer,{auth_time:Math.floor(Date.now()/1000)}));
  assert.equal(timed.location,'/');
  assert.equal((await enable(timed)).status,200);
  // With no sign-in time the session could never be recent, so they are asked to set two-step verification up again.
  const untimed=await f.sso(viewer);
  assert.equal(untimed.location,'/#sso-enroll=1');
  const cookie={Cookie:'wimblo_session='+untimed.cookies.wimblo_session};
  const again={...cookie,'X-CSRF-Token':(await f.call('GET','/api/auth/sso/step',cookie)).data.csrfToken};
  const enrolment=await f.call('POST','/api/auth/mfa/enroll',again,{});
  assert.equal(enrolment.status,200,JSON.stringify(enrolment.data));
  const confirmed=await f.call('POST','/api/auth/mfa/confirm',again,{code:totp(enrolment.data.secret)});
  assert.equal(confirmed.status,200,JSON.stringify(confirmed.data));
  // Someone still setting up two-step verification can finish it.
  const identityId=randomUUID(),email=`new-${identityId.slice(0,8)}@${f.domain}`;
  await f.rows("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'New member','fixture')",[identityId,email]);
  await f.rows("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'viewer','active')",[randomUUID(),tenantId,identityId]);
  const back=await f.sso({identityId,email});
  assert.equal(back.location,'/#sso-enroll=1');
  const headers={Cookie:'wimblo_session='+back.cookies.wimblo_session};
  const step=await f.call('GET','/api/auth/sso/step',headers);
  assert.equal((await f.call('POST','/api/auth/mfa/enroll',{...headers,'X-CSRF-Token':step.data.csrfToken},{})).status,200);
 });

 await t.test('removing the provider cancels a pending second step',async()=>{
  const challenge=await challengeFrom(staff);
  const {version}=(await f.settings(ownerHeaders)).connection;
  assert.equal((await f.post(ownerHeaders,'/connection/remove',{expectedVersion:version})).status,200);
  await refused(staff,challenge,'removed');
 });

 await t.test('a single sign-on challenge does not open the platform console, pending or cancelled',async()=>{
  // The provider was removed above.
  await f.post(ownerHeaders,'/connection',{issuer:idp.issuer,clientId:idp.clientId,clientSecret:idp.clientSecret,expectedVersion:0});
  const tested=await f.returnFrom(await f.post(ownerHeaders,'/test',{}),f.claimsFor(owner));
  assert.equal(tested.location,'/?view=settings#sso-test=ok');
  await policy(true);
  const pending=await challengeFrom(staff),cancelled=await challengeFrom(staff);
  await f.rows("UPDATE wimblo_platform.sso_challenges SET revoked_at=now() WHERE ctid=(SELECT ctid FROM wimblo_platform.sso_challenges ORDER BY expires_at DESC LIMIT 1)");
  await f.rows("UPDATE wimblo_platform.memberships SET status='suspended' WHERE identity_id=$1",[staff.identityId]);
  await f.rows('INSERT INTO wimblo_platform.platform_operators(identity_id) VALUES($1)',[staff.identityId]);
  for(const challengeToken of [pending,cancelled]){
   await f.harness.rewindAuthenticator(staff.identityId);
   const result=await f.call('POST','/api/platform/verify',{},{challengeToken,code:totp(staff.secret)});
   assert.equal(result.status,401,JSON.stringify(result.data));
   assert.equal(result.cookies.wimblo_platform_session,undefined);
  }
 });
});

test('single sign-on: confirming a sign-in that is already open',async t=>{
 const f=await fixture(t),{owner,staff,viewer,tenantId}=f;
 const ownerHeaders=await f.passwordLogin(owner);
 const viewerPassword=await f.passwordLogin(viewer);
 await f.harness.rewindAuthenticator(viewer.identityId);
 assert.equal((await f.call('POST','/api/auth/account/mfa/disable',viewerPassword,{currentPassword:viewer.password,code:totp(viewer.secret)})).status,200);
 await f.configure(ownerHeaders);
 const require_=async required=>assert.equal((await f.post(ownerHeaders,'/policy',{enabled:true,required,expectedVersion:(await f.settings(ownerHeaders)).connection.version})).status,200);
 const now=(offset=0)=>Math.floor(Date.now()/1000)+offset;
 const hashOf=location=>new URL(location,f.origin).hash;
 const challengeIn=back=>{const found=hashOf(back.location).match(/^#sso-mfa=(.+)$/)?.[1];assert.ok(found,back.location);return decodeURIComponent(found);};
 const recent=async headers=>{const result=await f.me(headers);assert.equal(result.status,200,'the session is still there');return result.data.recentSignIn;};
 const startConfirm=headers=>f.call('POST','/api/auth/sso/confirm/start',headers,{});
 // The new tab: it carries the session cookie there and back.
 const confirm=async(headers,user,extra={},{session=true}={})=>{
  const started=await startConfirm(headers);
  assert.equal(started.status,200,JSON.stringify(started.data));
  assert.ok(started.data.redirect,JSON.stringify(started.data));
  assert.equal(new URL(started.data.redirect).searchParams.get('max_age'),'900');
  const back=new URL(f.idp.authorize(started.data.redirect,f.claimsFor(user,extra)));
  const result=await f.call('GET',back.pathname+back.search,{Cookie:(session?headers.Cookie+'; ':'')+'wimblo_sso='+started.cookies.wimblo_sso});
  assert.equal(result.cookies.wimblo_session,undefined,'a confirmation never replaces the session');
  return result;
 };
 const code=async(headers,user,challengeToken)=>{
  await f.harness.rewindAuthenticator(user.identityId);
  return f.call('POST','/api/auth/mfa/verify',headers,{challengeToken,code:totp(user.secret)});
 };
 const signIn=async(user,extra={})=>{
  const back=await f.sso(user,f.claimsFor(user,extra));
  const result=await f.secondStep(user,challengeIn(back));
  assert.equal(result.status,200,JSON.stringify(result.data));
  return f.session(result);
 };

 await t.test('the second step does not turn an old or unproven provider sign-in into a recent one',async()=>{
  assert.equal(await recent(await signIn(staff,{auth_time:now()})),true);
  assert.equal(await recent(await signIn(staff,{auth_time:now(-3600)})),false);
  // Offered, not required: the password is the other proof, so an undated sign-in does not count.
  assert.equal(await recent(await signIn(staff)),false);
  await require_(true);
  // Required: there is no password, so the authenticator code is the proof.
  assert.equal(await recent(await signIn(staff)),true);
 });

 await t.test('a required member confirms with the provider and a code, keeping the same session',async()=>{
  const headers=await signIn(staff);
  await f.harness.ageSignIns(staff.identityId);
  assert.equal(await recent(headers),false);
  assert.equal((await startConfirm({Cookie:headers.Cookie})).status,403,'starting needs CSRF');
  for(const extra of [{},{auth_time:now()}]){
   await f.harness.ageSignIns(staff.identityId);
   const challenge=challengeIn(await confirm(headers,staff,extra));
   assert.equal(await recent(headers),false,'nothing changes before the code');
   assert.notEqual((await code({},staff,challenge)).status,200,'only the session being confirmed can finish it');
   const done=await code(headers,staff,challenge);
   assert.equal(done.status,200,JSON.stringify(done.data));
   assert.equal(done.cookies.wimblo_session,undefined);
   assert.equal(done.data.csrfToken,headers['X-CSRF-Token']);
   assert.equal(await recent(headers),true);
  }
 });

 await t.test('a confirmation that cannot succeed says why and leaves the session as it was',async()=>{
  const headers=await signIn(staff);
  await f.harness.ageSignIns(staff.identityId);
  assert.equal(hashOf((await confirm(headers,staff,{auth_time:now(-3600)})).location),'#sso-error=stale');
  assert.equal(hashOf((await confirm(headers,owner,{auth_time:now()})).location),'#sso-error=other_account');
  assert.equal(hashOf((await confirm(headers,staff,{auth_time:now()},{session:false})).location),'#sso-error=session_ended');
  assert.equal(await recent(headers),false);
 });

 await t.test('two-step off: only a dated, fresh sign-in confirms; otherwise the session is left alone',async()=>{
  const back=await f.sso(viewer,f.claimsFor(viewer,{auth_time:now()}));
  assert.equal(back.location,'/');
  const me=await f.me({Cookie:'wimblo_session='+back.cookies.wimblo_session});
  const headers=f.session(back,me.data.csrfToken);
  await f.harness.ageSignIns(viewer.identityId);
  assert.equal(hashOf((await confirm(headers,viewer)).location),'#sso-error=sign_in_again');
  assert.equal(await recent(headers),false);
  await require_(false);
  assert.equal(hashOf((await confirm(headers,viewer)).location),'#sso-error=use_password');
  assert.equal(await recent(headers),false);
  assert.equal((await confirm(headers,viewer,{auth_time:now()})).location,'/#sso-confirmed=1');
  assert.equal(await recent(headers),true);
 });

 const ageBoth=user=>f.rows("UPDATE wimblo_platform.opaque_sessions SET recent_authenticated_at=recent_authenticated_at-interval '16 minutes',mfa_verified_at=mfa_verified_at-interval '16 minutes' WHERE identity_id=$1",[user.identityId]);

 await t.test('after confirming with the code, the owner actions that ask for a recent second step work again',async()=>{
  const headers=await signIn(owner,{auth_time:now()});
  const routes=['/api/auth/members','/api/auth/invitations','/api/auth/teams'];
  const statuses=()=>Promise.all(routes.map(async path=>(await f.call('GET',path,headers)).status));
  assert.deepEqual(await statuses(),[200,200,200]);
  await ageBoth(owner);
  assert.deepEqual(await statuses(),[403,403,403]);
  assert.equal((await code(headers,owner,challengeIn(await confirm(headers,owner,{auth_time:now()})))).status,200);
  assert.deepEqual(await statuses(),[200,200,200]);
 });

 await t.test('a confirmation with no code counts only where signing in would not ask for two-step set-up',async()=>{
  const back=await f.sso(viewer,f.claimsFor(viewer,{auth_time:now()}));
  const headers=f.session(back,(await f.me({Cookie:'wimblo_session='+back.cookies.wimblo_session})).data.csrfToken);
  const ages=async()=>(await f.rows("SELECT now()-mfa_verified_at<interval '1 minute' AS mfa,now()-recent_authenticated_at<interval '1 minute' AS recent FROM wimblo_platform.opaque_sessions WHERE identity_id=$1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1",[viewer.identityId]))[0];
  await ageBoth(viewer);
  assert.equal((await confirm(headers,viewer,{auth_time:now()})).location,'/#sso-confirmed=1');
  assert.deepEqual(await ages(),{mfa:true,recent:true},'as a fresh sign-in records it');
  // An administrator elsewhere must have two-step verification: signing in would send them to set it up.
  await f.rows("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'admin','active')",
   [randomUUID(),f.harness.accounts.mobile.tenantId,viewer.identityId]);
  await ageBoth(viewer);
  assert.equal((await confirm(headers,viewer,{auth_time:now()})).location,'/#sso-error=setup_two_step');
  assert.deepEqual(await ages(),{mfa:false,recent:false});
 });

 await t.test('a password session stays one; with other workspaces it confirms with the password',async()=>{
  const headers=await f.passwordLogin(staff);
  await f.harness.ageSignIns(staff.identityId);
  assert.equal((await confirm(headers,staff)).location,'/#sso-error=use_password');
  const challenge=challengeIn(await confirm(headers,staff,{auth_time:now()}));
  assert.equal((await code(headers,staff,challenge)).status,200);
  assert.equal(await recent(headers),true);
  const bound=()=>f.rows('SELECT sso_tenant_id FROM wimblo_platform.opaque_sessions WHERE identity_id=$1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1',[staff.identityId]);
  assert.equal((await bound())[0].sso_tenant_id,null);
  await f.rows("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'viewer','active')",
   [randomUUID(),f.harness.accounts.mobile.tenantId,staff.identityId]);
  assert.deepEqual((await f.call('GET','/api/auth/sso/confirm',headers)).data,{available:false,required:false});
  assert.deepEqual((await startConfirm(headers)).data,{redirect:null});
  assert.equal(tenantId,(await f.me(headers)).data.membership.tenantId);
 });
});
