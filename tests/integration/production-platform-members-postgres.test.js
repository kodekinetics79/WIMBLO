import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {request as httpsRequest} from 'node:https';
import {fileURLToPath} from 'node:url';
import {totp} from '../../server/mfa.js';
import {createPostgresPool,PERSISTENCE_CODES} from '../../server/persistence/index.js';
import {createControlRepository} from '../../server/production/controlRepository.js';
import {createGlobalMfaService} from '../../server/production/mfaService.js';
import {hashPassword} from '../../server/production/passwordHash.js';
import {grantOperator} from '../../server/production/platformOperators.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));

test('a platform operator looks after workspace users without reading records, and the owner sees what was done',async t=>{
 const sent=[];
 const harness=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeStaff:true,deliverPasswordReset:message=>{sent.push(message);}});
 const {origin,accounts,database,mfaKey,rewindAuthenticator,tenantPool}=harness;
 const url=localDatabaseUrl();url.pathname='/'+database;
 const owner=createPostgresPool({connectionString:url.toString(),max:4,acquireAttempts:1});
 t.after(()=>owner.end());
 const rows=async(sql,args=[])=>(await owner.withAdminSession(s=>s.query(sql,args))).rows;

 const call=(method,route,auth={},body)=>new Promise((resolve,reject)=>{
  const request=httpsRequest(origin+route,{method,rejectUnauthorized:false,headers:{Origin:origin,'Content-Type':'application/json',...auth}},res=>{
   let raw='';res.setEncoding('utf8');res.on('data',data=>{raw+=data;});
   res.on('end',()=>{try{resolve({status:res.statusCode,data:raw?JSON.parse(raw):null,cookie:res.headers['set-cookie']?.[0]?.split(';')[0]});}catch(error){reject(error);}});
  });
  request.on('error',reject);request.end(body?JSON.stringify(body):undefined);
 });
 const login=async user=>{
  const first=await call('POST','/api/auth/login',{},{email:user.email,password:user.password});
  assert.equal(first.status,200);
  await rewindAuthenticator(user.identityId);
  const second=await call('POST','/api/auth/mfa/verify',{},{challengeToken:first.data.challengeToken,code:totp(user.secret)});
  assert.equal(second.status,200);
  return {Cookie:second.cookie,'X-CSRF-Token':second.data.csrfToken};
 };

 const email=`operator-${randomUUID()}@example.test`,password=randomBytes(24).toString('base64url');
 const repository=createControlRepository({pool:owner});
 const mfa=createGlobalMfaService({repository,key:mfaKey,clock:()=>Date.now()-60_000});
 let secret;
 const operator=await grantOperator({pool:owner,repository,mfa,email,displayName:'Operator One',password,
  confirmCode:async enrollment=>{secret=enrollment.secret;return totp(secret,Date.now()-60_000);}});
 await rewindAuthenticator(operator.identityId);
 const first=await call('POST','/api/platform/login',{},{email,password});
 const second=await call('POST','/api/platform/verify',{},{challengeToken:first.data.challengeToken,code:totp(secret)});
 assert.equal(second.status,200);
 const op={Cookie:second.cookie,'X-CSRF-Token':second.data.csrfToken};

 const {desktop,mobile}=accounts;
 const members=`/api/platform/workspaces/${desktop.tenantId}/members`;
 const list=async()=>{
  const result=await call('POST',members,op,{reason:'Support ticket 12'});
  assert.equal(result.status,200);
  return result.data;
 };
 const idOf=async address=>(await list()).members.find(member=>member.email===address).memberId;
 const act=(memberId,action,reason='Support ticket 12',auth=op)=>call('POST',`${members}/${memberId}/${action}`,auth,{reason});
 const audited=async action=>rows('SELECT actor_identity_id,identity_id,details FROM wimblo_platform.control_audit WHERE tenant_id=$1 AND action=$2 ORDER BY audit_id',[desktop.tenantId,action]);

 await t.test('the list needs a reason, shows four facts about each member and is recorded',async()=>{
  assert.equal((await call('POST',members,{},{reason:'Support ticket 12'})).status,401);
  assert.equal((await call('POST',members,{Cookie:op.Cookie},{reason:'Support ticket 12'})).status,403);
  assert.equal((await call('POST',members,op,{reason:'  a '})).status,400);
  assert.equal((await audited('platform.members.viewed')).length,0);
  const {members:found,resetAvailable}=await list();
  assert.equal(resetAvailable,true);
  assert.deepEqual(Object.keys(found[0]).sort(),['email','memberId','name','role','status']);
  assert.deepEqual(found.map(member=>member.role).sort(),['owner','staff','viewer']);
  const [viewed]=await audited('platform.members.viewed');
  assert.deepEqual([viewed.actor_identity_id,viewed.details],[operator.identityId,{reason:'Support ticket 12'}]);
  assert.equal((await call('POST','/api/platform/workspaces/00000000-0000-4000-8000-000000000000/members',op,{reason:'Support ticket 12'})).status,404);
 });

 await t.test('a reset link goes to the member by email and is never shown to the operator',async()=>{
  const result=await act(await idOf(desktop.staff.email),'reset-link');
  assert.equal(result.status,200);
  assert.deepEqual(result.data,{sent:true});
  assert.equal(sent.length,1);
  assert.equal(sent[0].email,desktop.staff.email);
  const [asked]=await audited('platform.member.reset_requested');
  assert.deepEqual([asked.identity_id,asked.details],[desktop.staff.identityId,{reason:'Support ticket 12'}]);
  assert.doesNotMatch(JSON.stringify((await call('GET','/api/platform/activity',op)).data),/#reset=|tokenDigest/);
  // Reading the mailbox must not be enough to take an account that has no second step.
  const identityId=randomUUID(),address=`plain-${randomUUID()}@example.test`;
  await repository.createIdentity({identityId,email:address,displayName:'Plain Member',passwordHash:await hashPassword(randomBytes(24).toString('base64url'))});
  await repository.createMembership({membershipId:randomUUID(),tenantId:desktop.tenantId,identityId,role:'viewer'});
  const refused=await act(await idOf(address),'reset-link');
  assert.deepEqual([refused.status,refused.data.code],[409,'NOT_SENT']);
  assert.equal(sent.length,1);
 });

 await t.test('ending sessions signs the member out of this workspace',async()=>{
  const staff=await login(desktop.staff);
  assert.equal((await call('GET','/api/auth/me',staff)).status,200);
  assert.equal((await act(await idOf(desktop.staff.email),'end-sessions')).status,200);
  assert.equal((await call('GET','/api/auth/me',staff)).status,401);
 });

 await t.test('a deactivated member is signed out and can be brought back',async()=>{
  const staff=await login(desktop.staff),memberId=await idOf(desktop.staff.email);
  assert.equal((await act(memberId,'deactivate')).status,200);
  assert.equal((await call('GET','/api/auth/me',staff)).status,401);
  assert.equal((await list()).members.find(member=>member.memberId===memberId).status,'suspended');
  assert.equal((await act(memberId,'deactivate')).status,409);
  assert.equal((await act(memberId,'reactivate')).status,200);
  assert.equal((await list()).members.find(member=>member.memberId===memberId).status,'active');
  await login(desktop.staff);
 });

 await t.test('the last active owner cannot be deactivated',async()=>{
  const memberId=await idOf(desktop.owner.email);
  const refused=await act(memberId,'deactivate');
  assert.deepEqual([refused.status,refused.data.code],[409,'LAST_OWNER']);
  assert.equal((await rows('SELECT status FROM wimblo_platform.memberships WHERE membership_id=$1',[memberId]))[0].status,'active');
 });

 await t.test('two owners deactivated at the same moment leave one owner',async()=>{
  const identityId=randomUUID(),address=`second-${randomUUID()}@example.test`;
  await repository.createIdentity({identityId,email:address,displayName:'Second Owner',passwordHash:await hashPassword(randomBytes(24).toString('base64url'))});
  await repository.createMembership({membershipId:randomUUID(),tenantId:desktop.tenantId,identityId,role:'owner'});
  const both=[await idOf(desktop.owner.email),await idOf(address)];
  const results=await Promise.all(both.map(memberId=>act(memberId,'deactivate')));
  assert.deepEqual(results.map(result=>result.status).sort(),[200,409]);
  assert.equal((await act(both[results.findIndex(result=>result.status===200)],'reactivate')).status,200);
  assert.equal((await act(await idOf(address),'deactivate')).status,200);
 });

 await t.test('an operator cannot switch an operator back into a workspace',async()=>{
  // An owner once let this operator in, then removed them. Undoing that is the owner's decision, not the operator's.
  const membershipId=randomUUID();
  await repository.createMembership({membershipId,tenantId:desktop.tenantId,identityId:operator.identityId,role:'admin'});
  await rows("UPDATE wimblo_platform.memberships SET status='suspended' WHERE membership_id=$1",[membershipId]);
  const refused=await act(membershipId,'reactivate');
  assert.deepEqual([refused.status,refused.data.code],[409,'OPERATOR_MEMBER']);
  assert.equal((await rows('SELECT status FROM wimblo_platform.memberships WHERE membership_id=$1',[membershipId]))[0].status,'suspended');
 });

 await t.test('a member of another workspace cannot be reached through this one',async()=>{
  const [{membership_id:other}]=await rows('SELECT membership_id FROM wimblo_platform.memberships WHERE tenant_id=$1 AND identity_id=$2',[mobile.tenantId,mobile.staff.identityId]);
  assert.equal((await act(other,'deactivate')).status,404);
  assert.equal((await rows('SELECT status FROM wimblo_platform.memberships WHERE membership_id=$1',[other]))[0].status,'active');
 });

 await t.test('actions need a recent operator sign-in; looking does not',async()=>{
  const memberId=await idOf(desktop.viewer.email);
  await rows("UPDATE wimblo_platform.operator_sessions SET expires_at=expires_at-interval '16 minutes' WHERE identity_id=$1",[operator.identityId]);
  for(const action of ['reset-link','deactivate','reactivate','end-sessions']){
   const result=await act(memberId,action);
   assert.deepEqual([result.status,result.data.code],[403,'SIGN_IN_AGAIN'],action);
  }
  assert.equal((await list()).members.find(member=>member.memberId===memberId).status,'active');
 });

 await t.test('owners see what operators did to their members, and only theirs',async()=>{
  await harness.restartWeb(); // clears the sign-in rate limit this file has used up
  // Looking often must not push what was done out of the owner's sight.
  await rows(`INSERT INTO wimblo_platform.control_audit(tenant_id,actor_identity_id,action,target_type,target_id,details)
    SELECT $1::uuid,$2::uuid,'platform.members.viewed','tenant',$1::text,'{"reason":"Looking again"}' FROM generate_series(1,101)`,[desktop.tenantId,operator.identityId]);
  const seen=await call('GET','/api/crm/audit/platform',await login(desktop.owner));
  assert.equal(seen.status,200);
  const actions=seen.data.actions;
  for(const action of ['platform.members.viewed','platform.member.reset_requested','platform.member.sessions_ended','platform.member.deactivated','platform.member.reactivated'])
   assert.ok(actions.some(item=>item.action===action),action);
  const reactivated=actions.find(item=>item.action==='platform.member.reactivated'&&item.member==='Browser staff');
  assert.deepEqual(Object.keys(reactivated).sort(),['action','at','id','member','reason']);
  assert.deepEqual([reactivated.member,reactivated.reason],['Browser staff','Support ticket 12']);
  assert.deepEqual((await call('GET','/api/crm/audit/platform',await login(mobile.owner))).data.actions,[]);
  assert.equal((await call('GET','/api/crm/audit/platform',await login(desktop.viewer))).status,403);
 });

 await t.test('the database refuses the workspace role and anyone who is not an operator',async()=>{
  const denied=sql=>assert.rejects(tenantPool.withTenantSession(desktop.tenantId,s=>s.query(sql,[])),error=>error.code===PERSISTENCE_CODES.ISOLATION);
  await denied(`SELECT wimblo_platform.platform_workspace_members('${operator.identityId}','${desktop.tenantId}','Workspace role try')`);
  await denied(`SELECT wimblo_platform.platform_member_action('${operator.identityId}','${'0'.repeat(64)}','${desktop.tenantId}','${randomUUID()}','deactivate','Workspace role try')`);
  const [{result}]=await rows('SELECT wimblo_platform.platform_workspace_members($1,$2,$3) AS result',[desktop.owner.identityId,desktop.tenantId,'Not an operator']);
  assert.deepEqual(result,{outcome:'refused'});
  const [{result:acted}]=await rows('SELECT wimblo_platform.platform_member_action($1,$2,$3,$4,$5,$6) AS result',
   [operator.identityId,'0'.repeat(64),desktop.tenantId,randomUUID(),'end_sessions','No such session']);
  assert.deepEqual(acted,{outcome:'stale'});
 });
});
