import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createIdentityService} from '../server/production/identityService.js';
import {PersistenceError,PERSISTENCE_CODES} from '../server/persistence/index.js';

const instant='2026-11-11T15:00:00.000Z';
const clock=()=>new Date(instant);
const passwordHash=async password=>`adaptive:${password}`;
const verifyPassword=async(password,encoded)=>encoded===`adaptive:${password}`;
const invitationSecret='identity-invitation-secret-32-bytes-minimum';

function memoryRepository(){
  const identities=new Map(),memberships=new Map();
  const missing=()=>{throw new PersistenceError(PERSISTENCE_CODES.NOT_FOUND,'missing');};
  return {
    identities,memberships,
    async createIdentity(input){const row={identityId:input.identityId,normalizedEmail:input.email,displayName:input.displayName,passwordHash:input.passwordHash,status:'active',securityVersion:1};identities.set(row.identityId,row);return {...row};},
    async findIdentityByEmail(){return null;},
    async getIdentity(id){const row=identities.get(id);return row?{...row}:missing();},
    async changeIdentity(){return missing();},
    async createMembership(input){const row={membershipId:input.membershipId,tenantId:input.tenantId,identityId:input.identityId,role:input.role,status:'active',version:1};memberships.set(row.membershipId,row);return {...row};},
    async listMemberships(identityId,{status=null}={}){return [...memberships.values()].filter(row=>row.identityId===identityId&&(!status||row.status===status)).map(row=>({...row}));},
    async listTenantMemberships(tenantId,{status=null}={}){return [...memberships.values()].filter(row=>row.tenantId===tenantId&&(!status||row.status===status)).map(row=>({...row}));},
    async getInvitation(){return missing();}
  };
}

async function seeded(){
  const repository=memoryRepository();
  const ownerId=randomUUID(),tenantId=randomUUID();
  await repository.createIdentity({identityId:ownerId,email:'owner@example.com',displayName:'Owner',passwordHash:'adaptive:owner-pass'});
  await repository.createMembership({membershipId:randomUUID(),tenantId,identityId:ownerId,role:'owner'});
  const service=createIdentityService({repository,passwordHash,verifyPassword,invitationSecret,clock});
  return {repository,service,ownerId,tenantId};
}

test('assignment catalog returns only active tenant members and assignment-safe identity fields',async()=>{
 const {repository,service,ownerId,tenantId}=await seeded(),staffId=randomUUID(),suspendedId=randomUUID(),otherTenant=randomUUID();
 await repository.createIdentity({identityId:staffId,email:'staff@example.com',displayName:'Staff Person',passwordHash:'adaptive:secret-staff'});
 await repository.createIdentity({identityId:suspendedId,email:'suspended@example.com',displayName:'Suspended Person',passwordHash:'adaptive:secret-suspended'});
 await repository.createMembership({membershipId:randomUUID(),tenantId,identityId:staffId,role:'staff'});
 const suspended=await repository.createMembership({membershipId:randomUUID(),tenantId,identityId:suspendedId,role:'staff'});repository.memberships.get(suspended.membershipId).status='suspended';
 const members=await service.listAssignmentMembers({actorIdentityId:ownerId,tenantId});
 assert.equal(members[0].identityId,ownerId);
 assert.deepEqual(members.map(item=>item.identityId).sort(),[ownerId,staffId].sort());
 assert.deepEqual(Object.keys(members[0]).sort(),['displayName','identityId','role']);
 assert.doesNotMatch(JSON.stringify(members),/password|email|security|membershipId/i);
 await assert.rejects(()=>service.listAssignmentMembers({actorIdentityId:ownerId,tenantId:otherTenant}),error=>error.code===PERSISTENCE_CODES.ISOLATION);
});
