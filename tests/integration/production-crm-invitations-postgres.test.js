import test from 'node:test';
import assert from 'node:assert/strict';
import {request as httpsRequest} from 'node:https';
import {fileURLToPath} from 'node:url';
import {randomBytes} from 'node:crypto';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';
import {SIGN_IN_AGAIN_MESSAGE} from '../../shared/signInAgain.js';

// The answer to an old sign-in: it is not the answer to a missing role.
const signInAgain={error:SIGN_IN_AGAIN_MESSAGE,code:'SIGN_IN_AGAIN'};
const root=fileURLToPath(new URL('../../',import.meta.url));
const path='/api/auth/invitations';

function client(origin){
 // Restrict the harness-generated self-signed certificate to its loopback listener.
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const responses=[];
 const call=(method,route,headers={},body)=>new Promise((resolve,reject)=>{
  const request=httpsRequest(origin+route,{method,rejectUnauthorized:false,
   headers:{Origin:origin,'Content-Type':'application/json',...headers}},res=>{
   let raw='';
   res.setEncoding('utf8');
   res.on('data',data=>{raw+=data;});
   res.on('end',()=>{
    try{
     const reply={status:res.statusCode,data:JSON.parse(raw),cookie:res.headers['set-cookie']?.[0]?.split(';')[0]};
     if(route.startsWith(path))responses.push({body:reply.data,headers:res.headers});
     resolve(reply);
    }
    catch{reject(new Error('Expected JSON from '+route+' with HTTP '+res.statusCode));}
   });
  });
  request.on('error',reject);
  request.end(body?JSON.stringify(body):undefined);
 });
 const login=async({email,password,secret})=>{
  const challenge=await call('POST','/api/auth/login',{},{email,password});
  assert.equal(challenge.data.mfaRequired,true);
  const result=await call('POST','/api/auth/mfa/verify',{},{challengeToken:challenge.data.challengeToken,code:totp(secret)});
  assert.equal(result.status,200);
  return {Cookie:result.cookie,'X-CSRF-Token':result.data.csrfToken};
 };
 return {call,login,responses};
}


async function fixture(t,deliverInvitation=null,invitationDelivery=null){
 const {origin,accounts,database,securityEvents}=await createProductionHarness(root,cleanup=>t.after(cleanup),{deliverInvitation,invitationDelivery});
 const url=localDatabaseUrl();
 url.pathname='/'+database;
 const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
 t.after(()=>db.end());
 const rows=async(sql,args=[])=>(await db.withAdminSession(s=>s.query(sql,args))).rows;
 const {call,login,responses}=client(origin);
 const owner=await login(accounts.desktop.owner);
 const list=(headers=owner,suffix='')=>call('GET',path+suffix,headers);
 const issue=(email,role='staff',headers=owner)=>call('POST',path,headers,{email,role});
 const revoke=(id,expectedVersion,headers=owner)=>call('POST',path+'/'+id+'/revoke',headers,{expectedVersion});
 const accept=(body,headers={})=>call('POST',path+'/accept',headers,body);
 const me=headers=>call('GET','/api/auth/me',headers);
 const invitations=email=>rows(`SELECT invitation_id,tenant_id,normalized_email,role,status,version,created_by,consumed_by
  FROM wimblo_platform.invitations WHERE normalized_email=$1 ORDER BY created_at`,[email]);
 const memberships=email=>rows(`SELECT m.identity_id,m.tenant_id,m.role,m.status FROM wimblo_platform.memberships m
  JOIN wimblo_platform.global_identities i USING(identity_id) WHERE i.normalized_email=$1 ORDER BY m.created_at`,[email]);
 return {origin,owner,accounts,responses,securityEvents,call,login,list,issue,revoke,accept,me,invitations,memberships,rows};
}

test('invitation delivery defaults to unavailable without creating a pending record',async t=>{
 const {list,issue,invitations,rows}=await fixture(t);
 const email='disabled@example.test';
 const current=await list();
 assert.equal(current.status,200);
 assert.deepEqual(current.data,{invitations:[],nextCursor:null,deliveryAvailable:false});
 const blocked=await issue(email);
 assert.equal(blocked.status,503);
 assert.equal(blocked.data.code,'INVITATION_DELIVERY_DISABLED');
 assert.deepEqual(Object.keys(blocked.data).sort(),['code','error']);
 assert.deepEqual(await invitations(email),[]);
 assert.deepEqual(await rows("SELECT audit_id FROM wimblo_platform.control_audit WHERE action='invitation.created'"),[]);
});

const headersFor=reply=>({Cookie:reply.cookie,'X-CSRF-Token':reply.data.csrfToken});
const publicFields=['createdAt','expiresAt','invitationId','normalizedEmail','role','status','version'];
const password=()=>randomBytes(24).toString('base64url')+'X9!';

test('tenant-bound invitations with a synthetic recipient inbox, real MFA and PostgreSQL',async t=>{
 const inbox=[];
 const ambiguous='uncertain@example.test';
 const deliverInvitation=async message=>{
  inbox.push(message);
  if(message.email===ambiguous)throw new Error('Synthetic delivery outcome unknown for '+message.token);
 };
 const {owner,accounts,responses,securityEvents,call,login,list,issue,revoke,accept,me,invitations,memberships,rows}=await fixture(t,deliverInvitation);
 const {desktop,mobile}=accounts;
 const {tenantId}=desktop;
 const viewer=await login(desktop.viewer);
 const other=await login(mobile.owner);
 const current=async email=>{
  const saved=await invitations(email);
  assert.equal(saved.length,1);
  return saved[0];
 };
 const events=id=>rows(`SELECT actor_identity_id,tenant_id,action FROM wimblo_platform.control_audit
  WHERE target_id=$1 AND action LIKE 'invitation.%' ORDER BY audit_id`,[id]);
 const recipient=email=>{
  const messages=inbox.filter(message=>message.email===email);
  assert.equal(messages.length,1);
  const message=messages[0];
  assert.deepEqual(Object.keys(message).sort(),['email','expiresAt','token']);
  assert.ok(typeof message.token==='string'&&message.token.length>20);
  return message;
 };
 const issued=async(email,role='staff')=>{
  const reply=await issue(email,role);
  assert.equal(reply.status,201);
  assert.deepEqual(Object.keys(reply.data),['invitation']);
  const {invitation}=reply.data;
  assert.deepEqual(Object.keys(invitation).sort(),publicFields);
  assert.equal(invitation.status,'pending');
  assert.equal(invitation.version,1);
  assert.equal(invitation.normalizedEmail,email);
  assert.equal(invitation.role,role);
  const message=recipient(email);
  assert.equal(Date.parse(message.expiresAt),Date.parse(invitation.expiresAt));
  assert.ok(Math.abs(Date.parse(invitation.expiresAt)-Date.parse(invitation.createdAt)-72*3600000)<60000);
  return {invitation,token:message.token};
 };

 await t.test('owner-only management rejects tenant overrides, CSRF failures and privileged invitations',async()=>{
  const email='declined@example.test';
  assert.equal((await list({})).status,401);
  assert.equal((await list(viewer)).status,403);
  assert.equal((await issue(email,'staff',viewer)).status,403);
  assert.equal((await issue(email,'staff',{Cookie:owner.Cookie})).status,403);
  assert.equal((await issue(email,'owner')).status,400);
  assert.equal((await call('POST',path,owner,{email,role:'viewer',tenantId:mobile.tenantId})).status,400);
  assert.equal((await list(owner,'?limit=101')).status,400);
  assert.equal(inbox.length,0);
  assert.deepEqual(await invitations(email),[]);
  assert.deepEqual((await list()).data,{deliveryAvailable:true,invitations:[],nextCursor:null});
 });

 await t.test('concurrent create and competing revoke requests deliver once and preserve exactly one audit transition',async()=>{
  const email='withdraw@example.test';
  const replies=await Promise.all([issue(email),issue(email)]);
  assert.deepEqual(replies.map(r=>r.status).sort(),[201,409]);
  const {invitation}=replies.find(r=>r.status===201).data;
  const {invitationId:id}=invitation;
  const message=recipient(email);
  assert.equal((await current(email)).created_by,desktop.owner.identityId);
  assert.deepEqual((await list()).data.invitations,[invitation]);
  assert.deepEqual((await list(other)).data.invitations,[]);
  assert.equal((await revoke(id,1,viewer)).status,403);
  assert.equal((await revoke(id,1,{Cookie:owner.Cookie})).status,403);
  const foreign=await revoke(id,1,other);
  const stale=await revoke(id,2);
  assert.equal(foreign.status,409);
  assert.equal(stale.status,409);
  assert.deepEqual(foreign.data,stale.data);
  assert.equal((await current(email)).status,'pending');
  const attempts=await Promise.all([revoke(id,1),revoke(id,1)]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409]);
  const revoked=attempts.find(r=>r.status===200).data.invitation;
  assert.deepEqual(revoked,{...invitation,status:'revoked',version:2});
  assert.equal((await accept({email,token:message.token,password:password(),displayName:'Revoked user'})).status,409);
  assert.equal((await current(email)).status,'revoked');
  assert.deepEqual(await memberships(email),[]);
  const actor={actor_identity_id:desktop.owner.identityId,tenant_id:tenantId};
  assert.deepEqual(await events(id),[{...actor,action:'invitation.created'},{...actor,action:'invitation.revoked'}]);
 });

 await t.test('ambiguous provider failure leaves one visible pending invitation that can be revoked without resending',async()=>{
  const failed=await issue(ambiguous);
  assert.equal(failed.status,503);
  assert.equal(failed.data.code,'INVITATION_DELIVERY_UNCONFIRMED');
  assert.deepEqual(Object.keys(failed.data).sort(),['code','error']);
  assert.ok(!JSON.stringify(failed).includes('Synthetic delivery outcome'));
  assert.equal((await issue(ambiguous)).status,409);
  const {token}=recipient(ambiguous);
  const pending=await current(ambiguous);
  assert.equal(pending.status,'pending');
  const page=await list(owner,'?limit=1');
  assert.equal(page.status,200);
  assert.equal(page.data.invitations.length,1);
  assert.ok(page.data.nextCursor);
  const next=await list(owner,'?limit=1&cursor='+encodeURIComponent(page.data.nextCursor));
  assert.equal(next.status,200);
  assert.equal(next.data.nextCursor,null);
  const combined=[...page.data.invitations,...next.data.invitations];
  assert.equal(new Set(combined.map(i=>i.invitationId)).size,2);
  assert.equal(combined.find(i=>i.invitationId===pending.invitation_id).status,'pending');
  assert.equal((await revoke(pending.invitation_id,1)).status,200);
  assert.equal((await accept({email:ambiguous,token,displayName:'Pending user',password:password()})).status,409);
  assert.deepEqual(await memberships(ambiguous),[]);
 });

 await t.test('only the invited address can enroll, and a consumed invitation cannot establish a second identity or session',async()=>{
  const email='onboarding@example.test';
  const {token,invitation}=await issued(email,'viewer');
  const payload={email,token,displayName:'New colleague',password:password()};
  const otherEmail='uninvited@example.test';
  assert.equal((await accept({...payload,email:otherEmail})).status,409);
  assert.equal((await accept({...payload,password:'a'.repeat(13)})).status,400);
  assert.equal((await accept({...payload,password:'a'.repeat(257)})).status,400);
  assert.equal((await accept({email,token,password:payload.password})).status,400);
  assert.equal((await accept(payload,{Origin:'https://other.example.test'})).status,403);
  assert.equal((await current(email)).status,'pending');
  assert.deepEqual(await memberships(otherEmail),[]);
  const attempts=await Promise.all([accept(payload),accept(payload)]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409]);
  assert.ok(!attempts.find(r=>r.status===409).cookie);
  const result=attempts.find(r=>r.status===200);
  assert.deepEqual(Object.keys(result.data).sort(),['accepted','csrfToken','mfaEnrollmentRequired']);
  assert.equal(result.data.accepted,true);
  assert.equal(result.data.mfaEnrollmentRequired,true);
  assert.ok(result.cookie&&result.data.csrfToken);
  const binding=await current(email);
  assert.equal(binding.status,'consumed');
  assert.equal(binding.version,2);
  assert.deepEqual(await memberships(email),[{tenant_id:tenantId,identity_id:binding.consumed_by,role:'viewer',status:'active'}]);
  assert.deepEqual((await events(invitation.invitationId)).map(e=>e.action),['invitation.created','invitation.consumed']);
  const limited=headersFor(result);
  assert.equal((await me(limited)).status,401);
  assert.equal((await accept(payload,limited)).status,401);
  assert.equal((await call('GET','/api/crm/parties',limited)).status,401);
  const setup=await call('POST','/api/auth/mfa/enroll',limited,{});
  assert.equal(setup.status,200);
  const confirmed=await call('POST','/api/auth/mfa/confirm',limited,{code:totp(setup.data.secret)});
  assert.equal(confirmed.status,200);
  assert.ok(confirmed.data.recoveryAcknowledgementRequired);
  assert.equal((await me(limited)).status,401);
  const ack=await call('POST','/api/auth/mfa/recovery/ack',limited,{});
  assert.equal(ack.status,200);
  assert.ok(ack.data.reauthenticationRequired);
  assert.equal((await me(limited)).status,401);
  // A recovery code proves the second factor without replaying the enrollment TOTP.
  const challenge=await call('POST','/api/auth/login',{},{email,password:payload.password});
  assert.equal(challenge.data.mfaRequired,true);
  const auth=await call('POST','/api/auth/mfa/verify',{},{challengeToken:challenge.data.challengeToken,code:confirmed.data.recoveryCodes[0]});
  assert.equal(auth.status,200);
  const description=await me(headersFor(auth));
  assert.equal(description.status,200);
  assert.equal(description.data.membership.tenantId,tenantId);
  assert.equal(description.data.membership.role,'viewer');
  assert.equal((await list(headersFor(auth))).status,403);
  assert.equal((await accept(payload)).status,409);
  assert.equal((await memberships(email)).length,1);
 });

 await t.test('an existing user needs the exact account, current password, CSRF and recent MFA before gaining a second membership',async()=>{
  const {email,password:proof,identityId}=mobile.viewer;
  const {token,invitation}=await issued(email,'staff');
  const existing=await login(mobile.viewer);
  const body={email,token,password:proof};
  const baseline=await memberships(email);
  assert.equal(baseline.length,1);
  assert.equal(baseline[0].tenant_id,mobile.tenantId);
  const signedOut=await accept({...body,displayName:'Existing account'});
  assert.equal(signedOut.status,409);
  const wrongAccount=await accept(body,other);
  assert.equal(wrongAccount.status,409);
  const wrongProof=await accept({...body,password:password()},existing);
  assert.equal(wrongProof.status,409);
  assert.ok(JSON.stringify(wrongAccount.data)===JSON.stringify(wrongProof.data));
  assert.ok(JSON.stringify(signedOut.data)===JSON.stringify(wrongProof.data));
  assert.equal((await accept(body,{Cookie:existing.Cookie})).status,403);
  const [source]=await rows('SELECT recent_authenticated_at FROM wimblo_platform.opaque_sessions WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL',[mobile.tenantId,identityId]);
  const changeRecent=when=>rows(`UPDATE wimblo_platform.opaque_sessions SET recent_authenticated_at=$1
   WHERE tenant_id=$2 AND identity_id=$3 AND revoked_at IS NULL RETURNING tenant_id`,[when,mobile.tenantId,identityId]);
  assert.equal((await changeRecent(new Date(Date.now()-3600000))).length,1);
  try{
   assert.equal((await me(existing)).status,200);
   const refused=await accept(body,existing);
   assert.equal(refused.status,403);
   assert.deepEqual(refused.data,signInAgain);
  }finally{await changeRecent(source.recent_authenticated_at);}
  assert.deepEqual(await memberships(email),baseline);
  assert.equal((await current(email)).status,'pending');
  const accepted=await accept(body,existing);
  assert.equal(accepted.status,200);
  assert.deepEqual(accepted.data,{accepted:true,mfaEnrollmentRequired:false});
  assert.equal((await current(email)).consumed_by,identityId);
  const target={identity_id:identityId,tenant_id:tenantId,role:'staff',status:'active'};
  assert.deepEqual(await memberships(email),[...baseline,target]);
  assert.equal((await accept(body,existing)).status,409);
  assert.deepEqual(await memberships(email),[...baseline,target]);
  assert.deepEqual((await events(invitation.invitationId)).map(e=>e.action),['invitation.created','invitation.consumed']);
  assert.equal((await me(existing)).data.membership.tenantId,mobile.tenantId);
  const available=await call('GET','/api/auth/tenants',existing);
  const joining=available.data.memberships.find(m=>m.tenantId===tenantId);
  assert.equal(joining.role,'staff');
  const switched=await call('POST','/api/auth/tenant',existing,{membershipId:joining.membershipId});
  assert.equal(switched.status,200);
  const joined=await me(headersFor(switched));
  assert.equal(joined.status,200);
  assert.equal(joined.data.membership.tenantId,tenantId);
  assert.equal(joined.data.membership.role,'staff');
  assert.equal((await me(existing)).status,401);
 });

 await t.test('an expired pending invitation cannot create membership, and its owner sees the expiry',async()=>{
  const email='expired@example.test';
  const {token,invitation}=await issued(email);
  // Age only this isolated fixture. The signed recipient message stays unchanged.
  const aged=await rows(`UPDATE wimblo_platform.invitations SET created_at=now()-interval '8 days',expires_at=now()-interval '1 day'
    WHERE invitation_id=$1 AND status='pending' RETURNING invitation_id`,[invitation.invitationId]);
  assert.equal(aged.length,1);
  const page=await list();
  assert.equal(page.data.invitations.find(item=>item.invitationId===invitation.invitationId).status,'expired');
  assert.equal((await accept({email,token,password:password(),displayName:'Expired user'})).status,409);
  assert.deepEqual(await memberships(email),[]);
  assert.deepEqual((await events(invitation.invitationId)).map(e=>e.action),['invitation.created']);
 });

 await t.test('racing revocation and acceptance leave exactly one terminal event with matching membership',async()=>{
  const email='race@example.test';
  const {token,invitation}=await issued(email,'viewer');
  const [withdraw,join]=await Promise.all([
   revoke(invitation.invitationId,1),
   accept({email,token,password:password(),displayName:'Concurrent acceptance'})
  ]);
  assert.deepEqual([withdraw.status,join.status].sort(),[200,409]);
  const result=await current(email);
  const accepted=join.status===200;
  assert.equal(result.version,2);
  assert.equal(result.status,accepted?'consumed':'revoked');
  const history=await events(invitation.invitationId);
  assert.deepEqual(history.map(row=>row.action),['invitation.created',accepted?'invitation.consumed':'invitation.revoked']);
  const joined=await memberships(email);
  if(accepted){
   assert.deepEqual(joined,[{tenant_id:tenantId,identity_id:result.consumed_by,role:'viewer',status:'active'}]);
   assert.equal((await me(headersFor(join))).status,401);
  }else{
   assert.deepEqual(joined,[]);
   assert.ok(!join.cookie);
   assert.deepEqual(await rows('SELECT identity_id FROM wimblo_platform.global_identities WHERE normalized_email=$1',[email]),[]);
  }
 });

 await t.test('only the recipient inbox holds invitation credentials, with no disclosure in responses, logs or audit',async()=>{
  const page=await list();
  assert.equal(page.status,200);
  for(const item of page.data.invitations)assert.deepEqual(Object.keys(item).sort(),publicFields);
  const audit=await rows("SELECT details FROM wimblo_platform.control_audit WHERE action LIKE 'invitation.%'");
  const stored=await rows('SELECT token_hash FROM wimblo_platform.invitations');
  assert.equal(stored.length,inbox.length);
  assert.ok(audit.length>=inbox.length);
  const serialized=JSON.stringify([responses,securityEvents,audit]);
  for(const {token} of inbox)assert.ok(!serialized.includes(token),'recipient-only token appeared outside the test inbox');
  for(const {token_hash} of stored)assert.ok(!serialized.includes(token_hash),'stored digest appeared in a response or log');
  assert.ok(!/"(?:password|passwordHash|token|tokenHash|token_hash|secret)"\s*:/.test(serialized));
 });
});

test('link mode: one link from creation, two simultaneous acceptances give one membership, and a demoted issuer is refused',async t=>{
 const {origin,accounts,securityEvents,list,issue,accept,invitations,memberships,rows}=await fixture(t,null,'link');
 const codeOf=link=>new URLSearchParams(new URL(link).hash.slice(1)).get('invitation');
 const invite=async email=>{
  const reply=await issue(email);
  assert.equal(reply.status,201);
  assert.deepEqual(Object.keys(reply.data).sort(),['invitation','link']);
  const token=codeOf(reply.data.link);
  assert.equal(reply.data.link,origin+'/#invitation='+token);
  return {token,payload:{email,token,displayName:'New colleague',password:password()}};
 };
 const first=await invite('link@example.test');
 const attempts=await Promise.all([accept(first.payload),accept(first.payload)]);
 assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409]);
 assert.equal((await memberships('link@example.test')).length,1);
 const refusal=attempts.find(r=>r.status===409).data;

 const second=await invite('demoted@example.test');
 const page=await list();
 assert.equal(page.data.linkDelivery,true);
 const demoted=await rows(`UPDATE wimblo_platform.memberships SET role='admin' WHERE identity_id=$1 AND tenant_id=$2 RETURNING role`,
  [accounts.desktop.owner.identityId,accounts.desktop.tenantId]);
 assert.equal(demoted.length,1);
 const refused=await accept(second.payload);
 assert.equal(refused.status,409);
 assert.deepEqual(refused.data,refusal);
 assert.deepEqual(await memberships('demoted@example.test'),[]);
 assert.equal((await invitations('demoted@example.test'))[0].status,'pending');

 const audit=await rows('SELECT * FROM wimblo_platform.control_audit');
 const stored=await rows('SELECT * FROM wimblo_platform.invitations');
 const serialized=JSON.stringify([page.data,audit,stored,securityEvents,refused.data]);
 for(const token of [first.token,second.token])assert.ok(!serialized.includes(token),'the link code is in the creation response only');
});

test('an owner who keeps re-inviting one address is stopped before another send',async t=>{
 const sent=[];
 const {issue,revoke}=await fixture(t,async message=>{sent.push(message);});
 const email='repeat@example.test';
 for(let i=0;i<3;i++){
  const created=await issue(email);
  assert.equal(created.status,201);
  assert.equal((await revoke(created.data.invitation.invitationId,1)).status,200);
 }
 const refused=await issue(email);
 assert.equal(refused.status,429);
 assert.deepEqual(refused.data,{code:'INVITATION_LIMIT',error:'Invitation limit reached. Try again tomorrow.'});
 assert.equal(sent.length,3);
});
