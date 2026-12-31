import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createHmac,randomUUID} from 'node:crypto';
import {createIdentityService} from '../server/production/identityService.js';
import {createControlRepository} from '../server/production/controlRepository.js';
import {PERSISTENCE_CODES as C} from '../server/persistence/contract.js';

const secret='synthetic-provisioning-signature-test-key';
const at='2026-12-01T00:00:00.000Z',expiresAt='2026-12-08T00:00:00.000Z';
const email='owner@example.com',password='  correct long synthetic password  ';
const unavailable={code:C.CONFLICT,message:'Invitation is invalid or unavailable.'};

function fixture(){
 const tenantId=randomUUID(),invitationId=randomUUID(),creator=randomUUID();
 const claims={tenantId,invitationId,role:'owner',email,expiresAt,nonce:'a'.repeat(43)};
 function issue(change={}){
  const payload=Buffer.from(JSON.stringify({...claims,...change})).toString('base64url');
  return payload+'.'+createHmac('sha256',secret).update(payload).digest('base64url');
 }
 const body={token:issue(),email:' OWNER@example.com ',displayName:'  New Owner  ',password};
 const row={tenant_id:tenantId,invitation_id:invitationId,role:'owner',created_by:creator,normalized_email:email,
  status:'pending',expires_at:expiresAt,version:1,created_at:at,consumed_at:null,revoked_at:null,consumed_by:null};
 const proof={tenant_id:tenantId,target_id:tenantId,target_type:'tenant',actor_identity_id:creator,identity_id:null,
  details:{invitationId,ownerMode:'invitation',ownerIdentityId:null,ownerMembershipId:null,modules:['core']}};
 const state={ready:true,proofs:[proof],calls:[],hashes:[],audits:[],now:at};
 const clock=()=>new Date(state.now);
 const session={async query(sql,values=[]){
  state.calls.push({sql,values});
  const reply=(...rows)=>({rows,rowCount:rows.length});
  if(['BEGIN','COMMIT','ROLLBACK'].includes(sql)||sql.includes('/*membership:lock*/'))return reply();
  if(sql.includes('lock_first_owner_workspace'))return reply({ready:state.ready});
  if(sql.includes('/*first-owner:proof*/'))return reply(...state.proofs);
  if(sql.includes('/*invitation:owner-issuer*/'))return reply();
  if(sql.includes('FROM wimblo_platform.invitations')){
   if(sql.includes('FOR UPDATE')){
    assert.equal(values[0],createHash('sha256').update(body.token).digest('hex'));
    return reply({...row,...state.locked});
   }
   return reply(row);
  }
  if(sql.includes('FROM wimblo_platform.global_identities'))return reply();
  if(sql.includes('INSERT INTO wimblo_platform.global_identities')){
   assert.deepEqual(values.slice(1,4),[email,'New Owner','encoded']);
   if(state.exists)return reply();
   return reply({identity_id:values[0],status:'active',normalized_email:email,password_hash:'encoded',security_version:1});
  }
  if(sql.includes('UPDATE wimblo_platform.invitations')){
   if(state.late)return reply();
   return reply({...row,status:'consumed',consumed_by:values[1],version:2});
  }
  if(sql.includes('INSERT INTO wimblo_platform.memberships')){
   assert.equal(values[1],tenantId);assert.equal(values[3],'owner');
   return reply({membership_id:values[0],tenant_id:tenantId,identity_id:values[2],role:values[3],status:'active',version:1});
  }
  if(sql.includes('INSERT INTO wimblo_platform.control_audit')){
   if(state.auditFailure)throw new Error('Synthetic audit outage');
   state.audits.push(values[3]);return reply();
  }
  assert.fail(sql);
 }};
 const repository=createControlRepository({pool:{withAdminSession:fn=>fn(session)},clock});
 const service=createIdentityService({repository,clock,invitationSecret:secret,
  passwordHash:async raw=>{state.hashes.push(raw);return 'encoded';},verifyPassword:async()=>assert.fail('No password reuse')});
 return {service,row,proof,issue,body,state,repository,accept:patch=>service.acceptFirstOwner({body:{...body,...patch}})};
}

test('a signed provisioning invitation creates a new owner with a locked, audited, digest-only transaction',async()=>{
 const {accept,state,body,row}=fixture();
 const result=await accept();
 assert.deepEqual(result.identity,{identityId:result.membership.identityId,status:'active',securityVersion:1});
 assert.equal(result.membership.tenantId,row.tenant_id);
 assert.equal(result.membership.role,'owner');
 assert.equal(state.hashes.at(-1),password);
 assert.equal(JSON.stringify(state.calls).includes(body.token),false);
 assert.equal(JSON.stringify(state.calls).includes(password),false);
 assert.deepEqual(state.audits,['identity.created','invitation.consumed','membership.created']);
 const queries=state.calls.map(q=>q.sql);
 const sequence=['BEGIN','membership:lock','lock_first_owner_workspace','FOR UPDATE','first-owner:proof','INSERT INTO wimblo_platform.global_identities','UPDATE wimblo_platform.invitations','INSERT INTO wimblo_platform.memberships','COMMIT'];
 let index=-1;
 for(const match of sequence){index=queries.findIndex((q,i)=>i>index&&q.includes(match));assert.notEqual(index,-1,match);}
});

test('unknown fields, malformed or blank credentials, and short passwords fail before any lookup',async()=>{
 const {accept,state}=fixture();
 for(const patch of [{role:'owner'},{tenantId:randomUUID()},{password:'a'.repeat(13)},{password:'a'.repeat(14)},{password:'😀'.repeat(10)},
  {password:' '.repeat(14)},{password:'a'.repeat(257)},{password:'abc\ud800'.repeat(5)},{email:'not an email'},{displayName:' '},{displayName:'Bad\nname'},{displayName:'x'.repeat(121)}])
  await assert.rejects(()=>accept(patch),{code:C.INVALID});
 assert.equal(state.calls.length,0);
 assert.equal(state.hashes.length,1,'only the authentication dummy hash is created');
});

test('other signed invitations and mismatched credentials do not enter first-owner acceptance',async()=>{
 const {accept,state,issue,body,service}=fixture();
 for(const token of [issue({role:'staff'}),issue({kind:'workspace-invitation-v1'}),issue({email:'someone@example.com'}),issue({expiresAt:at}),
  issue({expiresAt:'invalid'}),issue({invitationId:'x'}),issue({nonce:''}),issue({extra:true}),body.token+'x'])
  await assert.rejects(()=>accept({token}),unavailable);
 await assert.rejects(()=>service.acceptManagedInvitation({body}),unavailable);
 assert.equal(state.calls.length,0);
});

test('ordinary owner invitations cannot be used to accept a provisioning token',async()=>{
 const {repository,body,state}=fixture();
 await assert.rejects(()=>repository.acceptInvitationMembership({token:body.token,expectedVersion:1,identityId:randomUUID(),membershipId:randomUUID(),
  newIdentity:{email:body.email,displayName:body.displayName,passwordHash:'encoded'}}),unavailable);
 assert.equal(state.calls.some(q=>q.sql.includes('INSERT INTO')),false);
});

test('first-owner acceptance rechecks every signed claim and active state under lock',async()=>{
 for(const locked of [{role:'admin'},{normalized_email:'wrong@example.com'},{tenant_id:randomUUID()},
   {invitation_id:randomUUID()},{expires_at:'2026-12-09T00:00:00.000Z'},{created_by:randomUUID()},
   {status:'revoked'},{version:2},{consumed_by:randomUUID()}]){
  const {accept,state}=fixture();state.locked=locked;
  await assert.rejects(()=>accept(),unavailable);
  assert.equal(state.calls.at(-1).sql,'ROLLBACK');
  assert.equal(state.calls.some(q=>q.sql.includes('INSERT INTO')),false);
 }
});

test('first owner requires one matching tenant provisioning audit for this creator and invitation',async()=>{
 for(const change of [{target_id:randomUUID()},{target_type:'invitation'},{identity_id:randomUUID()},{actor_identity_id:randomUUID()},
  {mode:'existing_identity'},{invitationId:randomUUID()},{ownerIdentityId:randomUUID()},{ownerMembershipId:randomUUID()},{modules:['other']},{missing:true},{duplicate:true}]){
  const {accept,state,proof}=fixture();
  if(change.mode)proof.details.ownerMode=change.mode;
  else if(change.missing)state.proofs=[];
  else if(change.duplicate)state.proofs.push(proof);
  else Object.assign(Object.keys(change)[0].includes('_')?proof:proof.details,change);
  await assert.rejects(()=>accept(),unavailable);
  assert.equal(state.calls.at(-1).sql,'ROLLBACK');
  assert.equal(state.calls.some(q=>q.sql.includes('INSERT INTO')),false);
 }
});

test('inactive workspace, account collisions, late consumption and audit failures all roll back',async()=>{
 for(const condition of [{ready:false},{exists:true},{late:true},{auditFailure:true}]){
  const {state,accept}=fixture();Object.assign(state,condition);
  await assert.rejects(()=>accept(),condition.auditFailure?/audit outage/:unavailable);
  assert.equal(state.calls.at(-1).sql,'ROLLBACK');
 }
});
