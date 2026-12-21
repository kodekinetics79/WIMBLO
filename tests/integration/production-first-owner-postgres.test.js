import test from 'node:test';
import assert from 'node:assert/strict';
import {request as httpsRequest} from 'node:https';
import {fileURLToPath} from 'node:url';
import {randomBytes} from 'node:crypto';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const acceptPath='/api/auth/first-owner/accept',invitations='/api/auth/invitations';
const headersFor=reply=>({Cookie:reply.cookie,'X-CSRF-Token':reply.data.csrfToken});
const password=()=>randomBytes(24).toString('base64url')+'X9!';
const payload=(email,token)=>({email,token,password:password(),displayName:'Synthetic owner'});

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
     if(route===acceptPath||route===invitations+'/accept')responses.push([raw,res.headers]);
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

test('first-owner setup through the production HTTPS listener, provisioning and real PostgreSQL',async t=>{
 const inbox=[];
 const {origin,accounts,securityEvents,provisionOwner,grantMembership,database}=await createProductionHarness(
  root,cleanup=>t.after(cleanup),{deliverInvitation:async message=>{inbox.push(message);}});
 const url=localDatabaseUrl();
 url.pathname='/'+database;
 const pool=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
 t.after(()=>pool.end());
 const rows=async(sql,args=[])=>(await pool.withAdminSession(session=>session.query(sql,args))).rows;
 const {call,login,responses}=client(origin);
 const {desktop,mobile}=accounts;
 const signedIn=await login(desktop.owner);
 const secrets=[];
 const invite=async(email,actorIdentityId=desktop.owner.identityId)=>{
  const {tenantId,ownerInvitation}=await provisionOwner({email,actorIdentityId});
  assert.ok(ownerInvitation?.token);
  const body=payload(email,ownerInvitation.token);
  secrets.push(body.token,body.password);
  return {tenantId,body,id:ownerInvitation.invitationId};
 };
 const accept=(body,headers={})=>call('POST',acceptPath,headers,body);
 const record=async id=>(await rows('SELECT status,version,consumed_by FROM wimblo_platform.invitations WHERE invitation_id=$1',[id]))[0];
 const identities=email=>rows('SELECT identity_id FROM wimblo_platform.global_identities WHERE normalized_email=$1',[email]);
 const members=tenantId=>rows('SELECT role,status,identity_id FROM wimblo_platform.memberships WHERE tenant_id=$1',[tenantId]);
 const sessions=tenantId=>rows('SELECT identity_id,mfa_verified_at FROM wimblo_platform.opaque_sessions WHERE tenant_id=$1 AND revoked_at IS NULL',[tenantId]);
 const refused=(reply,status=409)=>{
  assert.equal(reply.status,status);
  assert.ok(!reply.cookie);
 };
 const untouched=async({tenantId,body,id})=>{
  assert.deepEqual(await record(id),{status:'pending',version:1,consumed_by:null});
  assert.deepEqual(await members(tenantId),[]);
  assert.deepEqual(await identities(body.email),[]);
  assert.deepEqual(await sessions(tenantId),[]);
 };

 await t.test('regular invitations and first-owner invitations cannot substitute for each other',async()=>{
  const first=await invite('owner-purpose@example.test');
  refused(await call('POST',invitations+'/accept',{},first.body));
  const email='ordinary-viewer@example.test';
  assert.equal((await call('POST',invitations,signedIn,{email,role:'viewer'})).status,201);
  assert.equal(inbox.length,1);
  const ordinary=payload(email,inbox[0].token);
  secrets.push(ordinary.token,ordinary.password);
  refused(await accept(ordinary));
  assert.deepEqual(await identities(email),[]);
  assert.deepEqual(await rows('SELECT role,status FROM wimblo_platform.invitations WHERE normalized_email=$1',[email]),
   [{role:'viewer',status:'pending'}]);
  await untouched(first);
 });

 await t.test('rejects a signed-in principal, wrong address, origin, extra privileges and malformed inputs without writes',async()=>{
  const first=await invite('owner-form@example.test');
  const {body}=first;
  refused(await accept(body,signedIn),403);
  refused(await accept({...body,email:'different@example.test'}));
  refused(await accept(body,{Origin:'https://foreign.example.test'}),403);
  refused(await accept({...body,tenantId:mobile.tenantId,role:'owner'}),400);
  refused(await accept({...body,password:'x'.repeat(13)}),400);
  refused(await accept({...body,displayName:' '}),400);
  refused(await call('POST',acceptPath+'?role=owner',{},body),400);
  assert.deepEqual(await identities('different@example.test'),[]);
  await untouched(first);
 });

 await t.test('competing redemptions issue one restricted session and one audited membership',async()=>{
  const first=await invite('owner-race@example.test');
  const {body,id,tenantId}=first;
  const replies=await Promise.all([accept(body),accept(body)]);
  assert.deepEqual(replies.map(reply=>reply.status).sort(),[200,409]);
  refused(replies.find(reply=>reply.status===409));
  const winner=replies.find(reply=>reply.status===200);
  assert.deepEqual(Object.keys(winner.data).sort(),['accepted','csrfToken','mfaEnrollmentRequired']);
  assert.ok(winner.cookie&&winner.data.csrfToken);
  assert.equal(winner.data.accepted,true);
  assert.equal(winner.data.mfaEnrollmentRequired,true);
  const saved=await record(id);
  assert.equal(saved.status,'consumed');
  assert.equal(saved.version,2);
  const identity=saved.consumed_by;
  assert.ok(identity);
  assert.deepEqual(await identities(body.email),[{identity_id:identity}]);
  assert.deepEqual(await members(tenantId),[{identity_id:identity,role:'owner',status:'active'}]);
  assert.deepEqual(await sessions(tenantId),[{identity_id:identity,mfa_verified_at:null}]);
  refused(await accept(body));
  assert.deepEqual(await record(id),saved);
  assert.deepEqual(await sessions(tenantId),[{identity_id:identity,mfa_verified_at:null}]);
  const events=await rows('SELECT action,actor_identity_id,target_id,tenant_id FROM wimblo_platform.control_audit WHERE identity_id=$1 ORDER BY audit_id',[identity]);
  assert.deepEqual(events.map(e=>e.action),['identity.created','invitation.consumed','membership.created','session.created']);
  assert.ok(events.every(e=>e.actor_identity_id===identity));
  assert.equal(events[1].target_id,id);
  assert.equal(events[1].tenant_id,tenantId);
  assert.equal(events[2].tenant_id,tenantId);

  const limited=headersFor(winner);
  const closed=async()=>{
   for(const path of ['/api/auth/me','/api/auth/tenants','/api/crm/parties',invitations])
    assert.equal((await call('GET',path,limited)).status,401);
  };
  await closed();
  refused(await accept(body,limited),403);
  const mfa='/api/auth/mfa/';
  assert.equal((await call('POST',mfa+'enroll',{Cookie:winner.cookie},{})).status,403);
  const setup=await call('POST',mfa+'enroll',limited,{});
  assert.equal(setup.status,200);
  const confirmed=await call('POST',mfa+'confirm',limited,{code:totp(setup.data.secret)});
  assert.equal(confirmed.status,200);
  assert.equal(confirmed.data.recoveryAcknowledgementRequired,true);
  await closed();
  const ack=await call('POST',mfa+'recovery/ack',limited,{});
  assert.equal(ack.status,200);
  assert.equal(ack.data.reauthenticationRequired,true);
  await closed();
  assert.deepEqual(await sessions(tenantId),[]);
  const challenge=await call('POST','/api/auth/login',{},{email:body.email,password:body.password});
  assert.equal(challenge.data.mfaRequired,true);
  // A recovery code avoids reusing the enrollment TOTP in the same time step.
  const auth=await call('POST',mfa+'verify',{},{challengeToken:challenge.data.challengeToken,code:confirmed.data.recoveryCodes[0]});
  assert.equal(auth.status,200);
  const active=headersFor(auth);
  const me=await call('GET','/api/auth/me',active);
  assert.equal(me.status,200);
  assert.equal(me.data.membership.role,'owner');
  assert.equal(me.data.membership.tenantId,tenantId);
  assert.equal((await call('GET',invitations,active)).status,200);
  assert.equal((await call('GET','/api/crm/parties',active)).status,200);
  assert.equal((await call('GET','/api/auth/tenants',active)).data.memberships.length,1);
 });

 await t.test('two workspaces inviting one new address concurrently cannot reuse or replace an identity',async()=>{
  const email='owner-duplicate@example.test';
  const first=await invite(email),second=await invite(email);
  const results=await Promise.all([accept(first.body),accept(second.body)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  const [accepted,denied]=results[0].status===200?[first,second]:[second,first];
  refused(results.find(r=>r.status===409));
  const before=await identities(email);
  assert.equal(before.length,1);
  assert.deepEqual(await members(accepted.tenantId),[{...before[0],role:'owner',status:'active'}]);
  refused(await accept(denied.body));
  assert.deepEqual(await record(denied.id),{status:'pending',version:1,consumed_by:null});
  assert.deepEqual(await members(denied.tenantId),[]);
  assert.deepEqual(await sessions(denied.tenantId),[]);
  assert.deepEqual(await identities(email),before);
  const {password:proof}=accepted.body;
  const challenge=await call('POST','/api/auth/login',{},{email,password:proof});
  assert.equal(challenge.data.mfaEnrollmentRequired,true);
 });

 await t.test('an active, suspended or revoked owner blocks bootstrap even if their account differs',async()=>{
  for(const status of ['active','suspended','revoked']){
   const first=await invite('taken-'+status+'@example.test');
   const identityId=mobile.viewer.identityId;
   await grantMembership({tenantId:first.tenantId,identityId,role:'owner',status});
   refused(await accept(first.body));
   assert.deepEqual(await record(first.id),{status:'pending',version:1,consumed_by:null});
   assert.deepEqual(await members(first.tenantId),[{identity_id:identityId,role:'owner',status}]);
   assert.deepEqual(await identities(first.body.email),[]);
   assert.deepEqual(await sessions(first.tenantId),[]);
  }
 });

 await t.test('revocation, expiry and reassignment to a different active issuer invalidate the original invitation',async()=>{
  for(const [name,mutation] of [
   ['revoked',"status='revoked',revoked_at=now(),version=version+1"],
   ['expired',"created_at=now()-interval '8 days',expires_at=now()-interval '1 day'"],
   ['different-issuer','created_by=$2']
  ]){
   const first=await invite(name+'@example.test');
   const args=name==='different-issuer'?[first.id,mobile.owner.identityId]:[first.id];
   await rows('UPDATE wimblo_platform.invitations SET '+mutation+' WHERE invitation_id=$1',args);
   const before=await record(first.id);
   refused(await accept(first.body));
   assert.deepEqual(await record(first.id),before);
   assert.deepEqual(await members(first.tenantId),[]);
   assert.deepEqual(await identities(first.body.email),[]);
   assert.deepEqual(await sessions(first.tenantId),[]);
  }
 });

 await t.test('an inactive tenant or suspended provisioning operator prevents acceptance',async()=>{
  const stopped=await invite('owner-suspended-tenant@example.test');
  await rows("UPDATE tenants SET status='suspended' WHERE tenant_id=$1",[stopped.tenantId]);
  refused(await accept(stopped.body));
  await untouched(stopped);
  const core=await invite('owner-suspended-core@example.test');
  await rows("UPDATE wimblo_platform.tenant_modules SET state='suspended' WHERE tenant_id=$1 AND module_key='core'",[core.tenantId]);
  refused(await accept(core.body));
  await untouched(core);
  const issuer=mobile.owner.identityId;
  const first=await invite('owner-disabled-operator@example.test',issuer);
  await rows("UPDATE wimblo_platform.global_identities SET status='suspended' WHERE identity_id=$1",[issuer]);
  refused(await accept(first.body));
  await untouched(first);
 });

 await t.test('ambiguous provisioning authority and failed audit writes cannot leave a partial first owner',async()=>{
  const repeated=await invite('owner-audit-duplicate@example.test');
  await rows(`INSERT INTO wimblo_platform.control_audit(tenant_id,actor_identity_id,action,target_type,target_id,details)
   SELECT tenant_id,actor_identity_id,action,target_type,target_id,details FROM wimblo_platform.control_audit
   WHERE tenant_id=$1 AND action='tenant.provisioned'`,[repeated.tenantId]);
  refused(await accept(repeated.body));
  await untouched(repeated);
  const interrupted=await invite('owner-audit-failure@example.test');
  // Force a failure late in this isolated transaction, after the membership insert.
  await rows("ALTER TABLE wimblo_platform.control_audit ADD CONSTRAINT fail_owner_audit CHECK(action <> 'membership.created') NOT VALID");
  try{
   refused(await accept(interrupted.body));
   await untouched(interrupted);
   const events=await rows("SELECT action FROM wimblo_platform.control_audit WHERE tenant_id=$1 AND action='invitation.consumed'",[interrupted.tenantId]);
   assert.deepEqual(events,[]);
  }finally{await rows('ALTER TABLE wimblo_platform.control_audit DROP CONSTRAINT fail_owner_audit');}
 });

 await t.test('public responses, application events and audit details contain no invitation secret or new password',async()=>{
  const audit=await rows('SELECT details FROM wimblo_platform.control_audit');
  const serialized=JSON.stringify({audit,responses,securityEvents});
  assert.ok(secrets.every(secret=>!serialized.includes(secret)),'Sensitive setup material was exposed');
 });
});
