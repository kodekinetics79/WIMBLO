import test from 'node:test';
import assert from 'node:assert/strict';
import {request as httpsRequest} from 'node:https';
import {fileURLToPath} from 'node:url';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';
import {SIGN_IN_AGAIN_MESSAGE} from '../../shared/signInAgain.js';

// The answer to an old sign-in: it is not the answer to a missing role.
const signInAgain={error:SIGN_IN_AGAIN_MESSAGE,code:'SIGN_IN_AGAIN'};
const root=fileURLToPath(new URL('../../',import.meta.url));
const path='/api/auth/members';

function client(origin){
 // Restrict the harness-generated self-signed certificate to its loopback listener.
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const call=(method,route,headers={},body)=>new Promise((resolve,reject)=>{
  const request=httpsRequest(origin+route,{method,rejectUnauthorized:false,
   headers:{Origin:origin,'Content-Type':'application/json',...headers}},res=>{
   let raw='';
   res.setEncoding('utf8');
   res.on('data',data=>{raw+=data;});
   res.on('end',()=>{
    try{resolve({status:res.statusCode,data:JSON.parse(raw),cookie:res.headers['set-cookie']?.[0]?.split(';')[0]});}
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
 return {call,login};
}

test('Core access administration over production HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,database,grantMembership}=await createProductionHarness(root,cleanup=>t.after(cleanup));
 const {call,login}=client(origin);
 const {desktop,mobile}=accounts;
 const {tenantId}=desktop;
 const owner=await login(desktop.owner);
 const viewer=await login(desktop.viewer);
 const other=await login(mobile.owner);
 const target=desktop.viewer.identityId;
 const list=(headers=owner,query='')=>call('GET',path+query,headers);
 const patch=(body,id=target,headers=owner)=>call('PATCH',path+'/'+id,headers,body);
 const me=headers=>call('GET','/api/auth/me',headers);
 const base=localDatabaseUrl();base.pathname='/'+database;
 const db=createPostgresPool({connectionString:base.toString(),max:1,acquireAttempts:1});
 t.after(()=>db.end());
 const rows=async(sql,values)=>(await db.withAdminSession(s=>s.query(sql,values))).rows;

 await t.test('only the owner sees tenant-scoped membership fields and never credentials',async()=>{
  assert.equal((await list(viewer)).status,403);
  for(const query of ['?limit=0','?cursor=invalid','?tenantId='+mobile.tenantId])assert.equal((await list(owner,query)).status,400);
  const result=await list();
  assert.equal(result.status,200);
  assert.deepEqual(result.data,{members:[{identityId:target,displayName:'Browser viewer',role:'viewer',status:'active',version:1}],nextCursor:null});
  assert.ok(!JSON.stringify(result.data).includes(desktop.viewer.email));
 });

 const membership=async(identityId=target,tenant=tenantId)=>(await rows(`SELECT membership_id,role,status,version FROM wimblo_platform.memberships
  WHERE tenant_id=$1 AND identity_id=$2`,[tenant,identityId]))[0];
 const changes=()=>rows(`SELECT tenant_id,identity_id,actor_identity_id,target_type,target_id,details
  FROM wimblo_platform.control_audit WHERE action='membership.changed' ORDER BY audit_id`,[]);
 const activeSessions=async(identityId=target,tenant=tenantId)=>(await rows(`SELECT count(*)::int AS n FROM wimblo_platform.opaque_sessions
  WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL`,[tenant,identityId]))[0].n;
 const before=await membership();
 await t.test('other owners are excluded and protected even when the tenant has multiple owners',async()=>{
  const second=mobile.owner.identityId;
  await grantMembership({tenantId,identityId:second,role:'owner'});
  const original=await membership(second);
  const listed=await list();
  assert.equal(listed.status,200);
  assert.deepEqual(listed.data.members.map(m=>m.identityId),[target]);
  const attempted=await patch({expectedVersion:original.version,role:'viewer'},second);
  assert.equal(attempted.status,404);
  assert.deepEqual(await membership(second),original);
  assert.deepEqual(await changes(),[]);
 });
 await t.test('session, CSRF, owner scope and strict changes are required before writing',async()=>{
  const role={role:'staff',expectedVersion:1};
  assert.equal((await patch(role,target,viewer)).status,403);
  assert.equal((await patch(role,target,{Cookie:owner.Cookie})).status,403);
  assert.equal((await patch(role,target,{...owner,Origin:'https://invalid.example'})).status,403);
  for(const payload of [
   {...role,tenantId:mobile.tenantId},{...role,status:'suspended'},{role:'staff'},
   {...role,role:'owner'},{...role,role:'viewer'},{...role,expectedVersion:0},{status:'revoked',expectedVersion:1}
  ])assert.equal((await patch(payload)).status,400);
  assert.equal((await patch(role,mobile.viewer.identityId)).status,404);
  assert.equal((await patch(role,target,other)).status,404);
  assert.equal((await patch(role,desktop.owner.identityId)).status,403);
  assert.deepEqual(await membership(),before);
  assert.equal(await activeSessions(),1);
  assert.deepEqual(await changes(),[]);
 });

 await t.test('a committed role change invalidates the target session and stale requests do not add audit events',async()=>{
  const result=await patch({expectedVersion:1,role:'staff'});
  assert.equal(result.status,200);
  assert.deepEqual(result.data,{member:{identityId:target,displayName:'Browser viewer',role:'staff',status:'active',version:2}});
  assert.deepEqual(await membership(),{...before,role:'staff',version:2});
  assert.equal(await activeSessions(),0);
  assert.ok([401,403].includes((await me(viewer)).status));
  assert.equal((await me(owner)).status,200);
  assert.equal((await patch({expectedVersion:1,status:'suspended'})).status,409);
  assert.deepEqual(await membership(),{...before,role:'staff',version:2});
  const audit=await changes();
  assert.equal(audit.length,1);
  const {details,...event}=audit[0];
  assert.deepEqual(event,{tenant_id:tenantId,identity_id:target,actor_identity_id:desktop.owner.identityId,
   target_type:'membership',target_id:before.membership_id});
  assert.deepEqual(details,{fromRole:'viewer',toRole:'staff',fromStatus:'active',toStatus:'active',fromVersion:1,toVersion:2});
  assert.doesNotMatch(JSON.stringify(details),/password|token|cookie|@example\.test/i);
 });

 await t.test('two edits to the same version produce a single transition, then suspension and reactivation persist',async()=>{
  const updates=await Promise.all(['viewer','admin'].map(role=>patch({role,expectedVersion:2})));
  assert.deepEqual(updates.map(r=>r.status).sort(),[200,409]);
  const winner=updates.find(r=>r.status===200).data.member;
  assert.equal(winner.version,3);
  assert.equal((await membership()).role,winner.role);
  assert.equal((await changes()).length,2);
  const suspended=await patch({status:'suspended',expectedVersion:3});
  assert.equal(suspended.status,200);
  assert.deepEqual(suspended.data.member,{...winner,status:'suspended',version:4});
  assert.deepEqual((await list()).data.members,[suspended.data.member]);
  const restored=await patch({status:'active',expectedVersion:4});
  assert.equal(restored.status,200);
  assert.deepEqual(restored.data.member,{...winner,version:5});
  assert.deepEqual(await membership(),{...before,role:winner.role,version:5});
  assert.equal(await activeSessions(),0);
  assert.equal((await changes()).length,4);
 });

 await t.test('paging stays tenant-bound and changing a shared identity preserves its other tenant session',async()=>{
  const shared=mobile.viewer.identityId;
  const mobileSession=await login(mobile.viewer);
  const original=await membership(shared,mobile.tenantId);
  await grantMembership({tenantId,identityId:shared,role:'staff'});
  const first=await list(owner,'?limit=1');
  assert.equal(first.status,200);
  assert.equal(first.data.members.length,1);
  assert.ok(first.data.nextCursor);
  const second=await list(owner,'?limit=1&cursor='+encodeURIComponent(first.data.nextCursor));
  assert.equal(second.status,200);
  assert.equal(second.data.nextCursor,null);
  assert.deepEqual([...first.data.members,...second.data.members].map(m=>m.identityId).sort(),[target,shared].sort());
  const update=await patch({status:'suspended',expectedVersion:1},shared);
  assert.equal(update.status,200);
  assert.equal(update.data.member.status,'suspended');
  assert.deepEqual(await membership(shared,mobile.tenantId),original);
  assert.equal(await activeSessions(shared,mobile.tenantId),1);
  const active=await me(mobileSession);
  assert.equal(active.status,200);
  assert.equal(active.data.membership.tenantId,mobile.tenantId);
  const audit=await changes();
  assert.equal(audit.length,5);
  assert.equal(audit.at(-1).tenant_id,tenantId);
  assert.equal(audit.at(-1).identity_id,shared);
 });

 await t.test('an old but otherwise valid session cannot list or change memberships',async()=>{
  const original=await membership();
  const history=await changes();
  const aged=await rows(`UPDATE wimblo_platform.opaque_sessions SET recent_authenticated_at=now()-interval '1 hour'
    WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL RETURNING tenant_id`,[tenantId,desktop.owner.identityId]);
  assert.equal(aged.length,1);
  assert.equal((await me(owner)).status,200);
  for(const refused of [await list(),await patch({expectedVersion:original.version,status:'suspended'})]){
   assert.equal(refused.status,403);
   assert.deepEqual(refused.data,signInAgain);
  }
  assert.deepEqual(await membership(),original);
  assert.deepEqual(await changes(),history);
 });
});
