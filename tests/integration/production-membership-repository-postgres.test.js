import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {applyMigrations,controlPlaneRoleGrants,createPostgresPool,PERSISTENCE_CODES as C} from '../../server/persistence/index.js';
import {createControlRepository} from '../../server/production/controlRepository.js';
import {localDatabaseUrl} from '../e2e/production-harness.mjs';

async function fixture(t){
 const url=localDatabaseUrl(),stamp=randomBytes(8).toString('hex');
 const database='wimblo_members_'+stamp,role='wimblo_control_'+stamp,password=randomBytes(24).toString('hex');
 const connect=()=>createPostgresPool({connectionString:url.toString(),max:3,acquireAttempts:1,connectionTimeoutMs:3000});
 const admin=connect();
 let owner,control,roleCreated=false,databaseCreated=false;
 t.after(async()=>{
  const errors=[];
  const attempt=async fn=>{try{await fn();}catch(error){errors.push(error);}};
  await attempt(()=>control?.end());
  await attempt(()=>owner?.end());
  if(databaseCreated)await attempt(()=>admin.withAdminSession(s=>s.query(`DROP DATABASE ${database} WITH (FORCE)`)));
  if(roleCreated)await attempt(()=>admin.withAdminSession(s=>s.query(`DROP ROLE ${role}`)));
  await attempt(()=>admin.end());
  if(errors.length)throw new AggregateError(errors,'Control repository fixture cleanup failed.');
 });
 await admin.withAdminSession(s=>s.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`));
 roleCreated=true;
 await admin.withAdminSession(s=>s.query(`CREATE DATABASE ${database}`));
 databaseCreated=true;
 url.pathname='/'+database;
 owner=connect();
 url.username=role;url.password=password;
 control=connect();
 await owner.withAdminSession(async s=>{
  await applyMigrations(s);
  for(const sql of controlPlaneRoleGrants(role))await s.query(sql);
 });
 return {owner,control};
}

test('the control repository scopes owner management to verified current sessions',async t=>{
 const {owner,control}=await fixture(t);
 const repo=createControlRepository({pool:control});
 const tenantId=randomUUID(),foreignId=randomUUID();
 const sql=(query,params)=>owner.withAdminSession(s=>s.query(query,params));
 for(const id of [tenantId,foreignId])await sql("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Members','us-ca','us-east-1','us-east-1')",[id]);
 const member=async(role,status='active',tenant=tenantId,identityStatus='active',identityId=randomUUID())=>{
  if(!(await sql('SELECT 1 FROM wimblo_platform.global_identities WHERE identity_id=$1',[identityId])).rowCount)
   await repo.createIdentity({identityId,email:identityId+'@example.test',displayName:'Same name',passwordHash:'test-only',status:identityStatus});
  return repo.createMembership({tenantId:tenant,membershipId:randomUUID(),identityId,role,status});
 };
 const issue=async(m,overrides={})=>{
  const token=randomBytes(32).toString('hex');
  await repo.createSession({token,csrfHash:'a'.repeat(64),tenantId:m.tenantId,identityId:m.identityId,membershipVersion:m.version,securityVersion:1,mfaVerifiedAt:new Date(),recentAuthenticatedAt:new Date(),expiresAt:new Date(Date.now()+600000),...overrides});
  return {tenantId:m.tenantId,actorIdentityId:m.identityId,actorMembershipVersion:m.version,sessionToken:token};
 };
 const actor=await member('owner'),otherOwner=await member('owner'),admin=await member('admin');
 const staff=await member('staff'),viewer=await member('viewer','suspended'),helper=await member('helper');
 const revoked=await member('viewer','revoked'),inactive=await member('staff','active',tenantId,'suspended');
 const foreign=await member('staff','active',foreignId),shared=await member('staff','active',foreignId,'active',staff.identityId);
 const scope=await issue(actor),request={...scope,identityId:staff.identityId,expectedVersion:1,role:'admin'};
 const history=async()=> (await sql("SELECT tenant_id,actor_identity_id,identity_id,target_id,details FROM wimblo_platform.control_audit WHERE action='membership.changed' ORDER BY audit_id")).rows;

 await t.test('keyset pagination exposes only manageable accounts and safe columns',async()=>{
  const ids=[admin,staff,viewer].map(item=>item.identityId).sort();
  const page=await repo.listManageableMembers({...scope,limit:2});
  assert.equal(page.nextCursor,ids[1]);
  const next=await repo.listManageableMembers({...scope,limit:2,cursor:page.nextCursor});
  assert.equal(next.nextCursor,null);
  const rows=[...page.members,...next.members];
  assert.deepEqual(rows.map(row=>row.identityId),ids);
  for(const row of rows)assert.deepEqual(Object.keys(row).sort(),['displayName','identityId','role','status','version']);
  for(const invalid of [{limit:0},{limit:101},{cursor:'invalid'}])await assert.rejects(()=>repo.listManageableMembers({...scope,...invalid}),{code:C.INVALID});
 });

 await t.test('stale, unverified, revoked and unrelated sessions cannot read or change membership',async()=>{
  const loggedOut=await issue(actor);
  await repo.revokeSessions({identityId:actor.identityId,tenantId,token:loggedOut.sessionToken});
  for(const bad of [loggedOut,await issue(admin),await issue(actor,{securityVersion:2}),await issue(actor,{membershipVersion:2}),
   await issue(actor,{mfaVerifiedAt:null}),await issue(actor,{expiresAt:new Date(Date.now()-1000)}),
   {...scope,tenantId:foreignId},{...scope,actorMembershipVersion:2},{...scope,actorIdentityId:otherOwner.identityId}]){
   await assert.rejects(()=>repo.listManageableMembers(bad),{code:C.ISOLATION});
   await assert.rejects(()=>repo.changeManagedMember({...request,...bad}),{code:C.ISOLATION});
  }
  assert.deepEqual(await history(),[]);
 });

 await t.test('protected or foreign identities cannot be managed, even with a known identifier',async()=>{
  for(const target of [actor,otherOwner,helper,revoked,inactive,foreign])
   await assert.rejects(()=>repo.changeManagedMember({...scope,identityId:target.identityId,status:'active',expectedVersion:target.version}),error=>[C.ISOLATION,C.NOT_FOUND].includes(error.code));
  for(const patch of [{role:'owner'},{role:'helper'},{role:'viewer',status:'active'},{status:'revoked'},{}])
   await assert.rejects(()=>repo.changeManagedMember({...scope,identityId:staff.identityId,expectedVersion:1,...patch}),{code:C.INVALID});
  assert.deepEqual(await history(),[]);
 });

 await t.test('audit failure rolls back the change and all tenant session revocations',async()=>{
  const before=await issue(staff);
  const failing=createControlRepository({pool:{withAdminSession:fn=>control.withAdminSession(s=>fn({query:(text,values)=>{
   if(text.includes('INSERT INTO wimblo_platform.control_audit'))throw new Error('Synthetic audit failure');
   return s.query(text,values);
  }}))}});
  await assert.rejects(()=>failing.changeManagedMember(request),/Synthetic audit failure/);
  assert.equal((await repo.getSession(before.sessionToken)).revokedAt,null);
  assert.deepEqual(await repo.getMembership(staff.membershipId),staff);
  assert.deepEqual(await history(),[]);
 });

 await t.test('one concurrent update wins, revokes only target tenant sessions and keeps exact audit lineage',async()=>{
  const a=await issue(staff),b=await issue(staff),other=await issue(shared);
  const outcomes=await Promise.allSettled([repo.changeManagedMember(request),repo.changeManagedMember(request)]);
  assert.equal(outcomes.find(x=>x.status==='rejected')?.reason.code,C.CONFLICT);
  assert.deepEqual(outcomes.find(x=>x.status==='fulfilled')?.value,{identityId:staff.identityId,displayName:'Same name',role:'admin',status:'active',version:2});
  for(const session of [a,b])assert.ok((await repo.getSession(session.sessionToken)).revokedAt);
  for(const session of [scope,other])assert.equal((await repo.getSession(session.sessionToken)).revokedAt,null);
  assert.deepEqual(await repo.getMembership(shared.membershipId),shared);
  assert.deepEqual(await history(),[{tenant_id:tenantId,actor_identity_id:actor.identityId,identity_id:staff.identityId,target_id:staff.membershipId,
   details:{fromRole:'staff',toRole:'admin',fromStatus:'active',toStatus:'active',fromVersion:1,toVersion:2}}]);
  const suspend=await repo.changeManagedMember({...scope,identityId:staff.identityId,status:'suspended',expectedVersion:2});
  assert.equal(suspend.status,'suspended');
  const resume=await repo.changeManagedMember({...scope,identityId:staff.identityId,status:'active',expectedVersion:3});
  assert.equal(resume.status,'active');assert.equal(resume.version,4);
 });
});

test('managed invitations bind current owners, recipients and single-use acceptance to one tenant',async t=>{
 const {owner,control}=await fixture(t);
 let time=Date.now();
 const clock=()=>new Date(time),repo=createControlRepository({pool:control,clock});
 const tenantId=randomUUID(),otherTenant=randomUUID();
 const sql=(query,params)=>owner.withAdminSession(s=>s.query(query,params));
 for(const id of [tenantId,otherTenant])await sql("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Invitations','us-ca','us-east-1','us-east-1')",[id]);
 const account=async(tenant,role='owner')=>{
  const identityId=randomUUID(),email=identityId+'@example.test';
  await repo.createIdentity({identityId,email,displayName:'Test account',passwordHash:'private-hash'});
  const membership=await repo.createMembership({tenantId:tenant,membershipId:randomUUID(),identityId,role});
  return {identityId,email,membership};
 };
 const session=async({identityId,membership},override={})=>{
  const token=randomBytes(32).toString('hex');
  await repo.createSession({token,tenantId:membership.tenantId,identityId,membershipVersion:membership.version,securityVersion:1,
   csrfHash:'a'.repeat(64),mfaVerifiedAt:clock(),recentAuthenticatedAt:clock(),expiresAt:new Date(time+3600000),...override});
  return {tenantId:membership.tenantId,actorIdentityId:identityId,actorMembershipVersion:membership.version,sessionToken:token};
 };
 const issuer=await account(tenantId),recipient=await account(otherTenant),admin=await account(tenantId,'admin');
 const scope=await session(issuer),foreign=await session(recipient),nonOwner=await session(admin);
 const invite=(email=randomUUID()+'@example.test',overrides={})=>({...scope,invitationId:randomUUID(),email,role:'staff',token:randomBytes(48).toString('hex'),expiresAt:new Date(time+300000).toISOString(),...overrides});
 const acceptance=request=>({
  token:request.token,identityId:randomUUID(),membershipId:randomUUID(),expectedVersion:1,
  expectedInvitation:{invitationId:request.invitationId,tenantId:request.tenantId,email:request.email.trim().toLowerCase(),role:request.role,expiresAt:request.expiresAt},
  newIdentity:{email:request.email,displayName:'New recipient',passwordHash:'sensitive-hash'}
 });
 const inspect=async id=>(await repo.getInvitation(id)).status;
 const unavailable=fn=>assert.rejects(fn,{code:C.CONFLICT});
 const rows=async id=>(await sql("SELECT action,actor_identity_id,details FROM wimblo_platform.control_audit WHERE target_id=$1 ORDER BY audit_id",[id])).rows;

 await t.test('owner-only issuance, duplicate delivery race, bounded listing and tenant-bound revocation',async()=>{
  const request=invite('  Someone@Example.test ');
  const staleMfa=await session(issuer,{mfaVerifiedAt:new Date(time-900001)});
  const staleProof=await session(issuer,{recentAuthenticatedAt:new Date(time-900001)});
  for(const actor of [nonOwner,staleMfa,staleProof,{...scope,actorMembershipVersion:2},{...scope,sessionToken:foreign.sessionToken}]){
   await assert.rejects(()=>repo.listManagedInvitations(actor),{code:C.ISOLATION});
   await assert.rejects(()=>repo.createManagedInvitation({...request,...actor}),{code:C.ISOLATION});
  }
  for(const role of ['owner','helper'])await assert.rejects(()=>repo.createManagedInvitation({...request,role}),{code:C.INVALID});
  const attempts=await Promise.allSettled([request,invite('someone@example.test')].map(input=>repo.createManagedInvitation(input)));
  assert.equal(attempts.filter(outcome=>outcome.status==='fulfilled').length,1);
  assert.equal(attempts.find(outcome=>outcome.status==='rejected').reason.code,C.CONFLICT);
  const accepted=attempts.find(outcome=>outcome.status==='fulfilled').value;
  assert.deepEqual(Object.keys(accepted).sort(),['createdAt','expiresAt','invitationId','normalizedEmail','role','status','version']);
  assert.equal(accepted.normalizedEmail,'someone@example.test');
  await repo.createManagedInvitation(invite());
  const first=await repo.listManagedInvitations({...scope,limit:1});
  assert.equal(first.nextCursor,first.invitations[0].invitationId);
  const last=await repo.listManagedInvitations({...scope,limit:1,cursor:first.nextCursor});
  assert.equal(last.nextCursor,null);assert.equal(last.invitations.length,1);
  assert.notEqual(last.invitations[0].invitationId,first.nextCursor);
  assert.deepEqual(await repo.listManagedInvitations(foreign),{invitations:[],nextCursor:null});
  for(const page of [{cursor:'invalid'},{limit:101},{limit:0}])await assert.rejects(()=>repo.listManagedInvitations({...scope,...page}),{code:C.INVALID});
  const revoke={...scope,invitationId:accepted.invitationId,expectedVersion:1};
  await unavailable(()=>repo.revokeManagedInvitation({...revoke,...foreign}));
  await unavailable(()=>repo.revokeManagedInvitation({...revoke,expectedVersion:2}));
  for(const actor of [nonOwner,staleMfa,staleProof])
   await assert.rejects(()=>repo.revokeManagedInvitation({...revoke,...actor}),{code:C.ISOLATION});
  assert.equal((await repo.revokeManagedInvitation(revoke)).status,'revoked');
  await unavailable(()=>repo.revokeManagedInvitation(revoke));
  assert.deepEqual((await rows(accepted.invitationId)).map(row=>row.action),['invitation.created','invitation.revoked']);
 });

 await t.test('one workspace can invite an address 3 times and 50 addresses a day, revoked ones included',async()=>{
  const tenant=randomUUID();
  await sql("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Invitation limits','us-ca','us-east-1','us-east-1')",[tenant]);
  const busy=await account(tenant),actor=await session(busy);
  const send=async(email)=>{
   const request=invite(email,actor);
   await repo.createManagedInvitation(request);
   await repo.revokeManagedInvitation({...actor,invitationId:request.invitationId,expectedVersion:1});
  };
  const limited=fn=>assert.rejects(fn,error=>error.code===C.UNAVAILABLE&&error.detail?.delivery==='limit');
  for(let i=0;i<3;i++)await send('repeat@example.test');
  await limited(()=>send('Repeat@Example.test'));
  for(let i=0;i<47;i++)await send('person'+i+'@example.test');
  await limited(()=>send('one-too-many@example.test'));
  await repo.createManagedInvitation(invite());
  const start=time;
  time+=86400001;
  try{await repo.createManagedInvitation(invite('repeat@example.test',await session(busy)));}
  finally{time=start;}
 });

 await t.test('expired, revoked and stale invitations cannot create an identity or membership',async()=>{
  for(const outcome of ['revoked','expired','issuer-suspended','email-drift','version-drift']){
   const request=invite(),input=acceptance(request);
   await repo.createManagedInvitation(request);
   if(outcome==='revoked')await repo.revokeManagedInvitation({...scope,invitationId:request.invitationId,expectedVersion:1});
   if(outcome==='expired')time+=300001;
   if(outcome==='issuer-suspended')await sql("UPDATE wimblo_platform.global_identities SET status='suspended' WHERE identity_id=$1",[issuer.identityId]);
   if(outcome==='email-drift')input.newIdentity.email='wrong@example.test';
   if(outcome==='version-drift')input.expectedVersion=2;
   try{
    await unavailable(()=>repo.acceptManagedInvitation(input));
    assert.equal(await repo.findIdentityByEmail(request.email),null);
    if(outcome==='expired'){
     const list=await repo.listManagedInvitations(scope);
     assert.equal(list.invitations.find(i=>i.invitationId===request.invitationId).status,'expired');
     await unavailable(()=>repo.revokeManagedInvitation({...scope,invitationId:request.invitationId,expectedVersion:1}));
     await repo.createManagedInvitation(invite(request.email));
    }
   }finally{
    if(outcome==='issuer-suspended')await sql("UPDATE wimblo_platform.global_identities SET status='active' WHERE identity_id=$1",[issuer.identityId]);
   }
  }
 });

 await t.test('locked signed claims and membership creation roll back together on an audit failure',async()=>{
  const request=invite(),input=acceptance(request);
  await repo.createManagedInvitation(request);
  for(const drift of [{email:'other@example.test'},{tenantId:otherTenant},{role:'admin'},{invitationId:randomUUID()},{expiresAt:new Date(time+1).toISOString()}])
   await unavailable(()=>repo.acceptManagedInvitation({...input,expectedInvitation:{...input.expectedInvitation,...drift}}));
  const failing=createControlRepository({clock,pool:{withAdminSession:fn=>control.withAdminSession(s=>fn({query:(text,values)=>{
   if(text.includes('INSERT INTO wimblo_platform.control_audit')&&values[3]==='membership.created')throw new Error('Synthetic invitation audit failure');
   return s.query(text,values);
  }}))}});
  await assert.rejects(()=>failing.acceptManagedInvitation(input),/Synthetic invitation audit failure/);
  assert.equal(await inspect(request.invitationId),'pending');
  assert.equal(await repo.findIdentityByEmail(request.email),null);
  assert.deepEqual(await repo.listMemberships(input.identityId),[]);
  const attempts=await Promise.allSettled([repo.acceptManagedInvitation(input),repo.acceptManagedInvitation(input)]);
  assert.equal(attempts.filter(row=>row.status==='fulfilled').length,1);
  assert.equal(attempts.find(row=>row.status==='rejected').reason.code,C.CONFLICT);
  assert.equal(await inspect(request.invitationId),'consumed');
  assert.equal((await repo.listMemberships(input.identityId)).length,1);
  assert.deepEqual((await rows(request.invitationId)).map(row=>row.action),['invitation.created','invitation.consumed']);
  assert.equal((await sql('SELECT count(*)::int AS count FROM wimblo_platform.opaque_sessions WHERE identity_id=$1',[input.identityId])).rows[0].count,0);
 });

 await t.test('a current matching MFA session and fresh security version are required for existing accounts',async()=>{
  const request=invite(recipient.email);
  await repo.createManagedInvitation(request);
  const input={...acceptance(request),newIdentity:null,identityId:recipient.identityId,sessionToken:foreign.sessionToken,expectedSecurityVersion:1};
  await unavailable(()=>repo.acceptManagedInvitation(acceptance(request)));
  await sql("UPDATE wimblo_platform.global_identities SET status='suspended' WHERE identity_id=$1",[recipient.identityId]);
  await unavailable(()=>repo.acceptManagedInvitation(input));
  await sql("UPDATE wimblo_platform.global_identities SET status='active' WHERE identity_id=$1",[recipient.identityId]);
  await sql("UPDATE wimblo_platform.memberships SET role='staff' WHERE tenant_id=$1 AND identity_id=$2",[tenantId,issuer.identityId]);
  await unavailable(()=>repo.acceptManagedInvitation(input));
  await sql("UPDATE wimblo_platform.memberships SET role='owner' WHERE tenant_id=$1 AND identity_id=$2",[tenantId,issuer.identityId]);
  const revoked=await session(recipient);
  await repo.revokeSessions({identityId:recipient.identityId,token:revoked.sessionToken});
  for(const bad of [revoked,await session(recipient,{mfaVerifiedAt:null}),await session(recipient,{membershipVersion:2}),
   await session(recipient,{recentAuthenticatedAt:new Date(time-900001)}),await session(recipient,{mfaVerifiedAt:new Date(time-900001)}),
   await session(recipient,{expiresAt:new Date(time-1000)}),scope])
   await unavailable(()=>repo.acceptManagedInvitation({...input,sessionToken:bad.sessionToken}));
  await unavailable(()=>repo.acceptManagedInvitation({...input,expectedSecurityVersion:2}));
  await unavailable(()=>repo.acceptManagedInvitation({...input,sessionToken:null}));
  // Proof made while signed out is named by the service, tied to the security version, and never mixed with a session.
  for(const bad of [{expectedSecurityVersion:2},{expectedSecurityVersion:undefined},{sessionToken:foreign.sessionToken},{accountProven:'yes'}])
   await unavailable(()=>repo.acceptManagedInvitation({...input,sessionToken:null,accountProven:true,...bad}));
  assert.equal(await inspect(request.invitationId),'pending');
  const result=await repo.acceptManagedInvitation(input);
  assert.equal('passwordHash' in result.identity,false);
  assert.equal(result.membership.tenantId,tenantId);assert.equal(result.membership.identityId,recipient.identityId);
  assert.equal(result.membership.role,'staff');
  const again=invite(recipient.email);
  await repo.createManagedInvitation(again);
  await unavailable(()=>repo.acceptManagedInvitation({...input,...acceptance(again),newIdentity:null,identityId:recipient.identityId}));
  assert.equal(await inspect(again.invitationId),'pending');
  const audit=(await sql("SELECT details FROM wimblo_platform.control_audit WHERE target_type='invitation'")).rows;
  assert.doesNotMatch(JSON.stringify(audit),/password|token|@example|session/i);
 });
});
