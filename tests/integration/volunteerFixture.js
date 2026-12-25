import {randomUUID} from 'node:crypto';
import {applyMigrations,applicationRoleGrants,createPostgresPool} from '../../server/persistence/index.js';
import {createVolunteerRepository} from '../../server/production/volunteerRepository.js';
import {createVolunteerService} from '../../server/production/volunteerService.js';
import {createSensitiveAuditService} from '../../server/production/sensitiveAuditService.js';
import {runWithAuditSession} from '../../server/production/auditContext.js';
const base=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const quote=value=>`"${value}"`;
export async function volunteerFixture(){
 const url=new URL(base);if(!['127.0.0.1','localhost','[::1]'].includes(url.hostname))throw new Error('Volunteer tests require loopback PostgreSQL.');
 const suffix=`${process.pid}_${randomUUID().replaceAll('-','').slice(0,12)}`,database=`vol_${suffix}`,ownerRole=`vol_o_${suffix}`,tenantRole=`vol_t_${suffix}`,password='local-volunteer-test';
 const admin=createPostgresPool({connectionString:base,acquireAttempts:1,connectionTimeoutMs:3000});let owner,tenantPool;
 const cleanup=async()=>{
  await tenantPool?.end();await owner?.end();
  try{await admin.withAdminSession(async s=>{
   await s.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()',[database]);
   await s.query(`DROP DATABASE IF EXISTS ${quote(database)}`);await s.query(`DROP ROLE IF EXISTS ${quote(tenantRole)}`);await s.query(`DROP ROLE IF EXISTS ${quote(ownerRole)}`);
  });}finally{await admin.end();}
 };
 try{
  await admin.withAdminSession(async s=>{
   await s.query(`CREATE ROLE ${quote(ownerRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD '${password}'`);
   await s.query(`CREATE ROLE ${quote(tenantRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);
   await s.query(`CREATE DATABASE ${quote(database)} OWNER ${quote(ownerRole)}`);
  });
  const connection=user=>{const target=new URL(base);target.pathname=`/${database}`;target.username=user;target.password=password;return target.toString();};
  owner=createPostgresPool({connectionString:connection(ownerRole),max:2});tenantPool=createPostgresPool({connectionString:connection(tenantRole),max:6});
  await owner.withAdminSession(async s=>{await applyMigrations(s);for(const sql of applicationRoleGrants(tenantRole))await s.query(sql);});
  const clock=()=>new Date('2026-12-18T18:00:00Z');
  const repository=createVolunteerRepository({tenantPool,auditService:createSensitiveAuditService({tenantPool,clock}),clock});
  // This isolates the candidate pack while the production admission catalog stays unavailable.
  const service=createVolunteerService({repository,moduleService:{authorize:async()=>({allowed:true,state:'enabled'})},clock});
  const world=async()=>{
   const tenantId=randomUUID(),actorIdentityId=randomUUID(),partyId=randomUUID(),otherPartyId=randomUUID();
   await owner.withAdminSession(async s=>{
    await s.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Volunteer test','us-ca','us-east-1','us-east-1')",[tenantId]);
    await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Owner','test-only')",[actorIdentityId,`${actorIdentityId}@example.test`]);
    await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'owner','active')",[randomUUID(),tenantId,actorIdentityId]);
    await s.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Volunteer'),($1,$3,'person','Second volunteer')",[tenantId,partyId,otherPartyId]);
   });
   const context={tenantId,actorIdentityId,actorRole:'owner'};
   const session={tenantId,identityId:actorIdentityId,tenant:{status:'active'},membership:{status:'active',role:'owner'}};
   return {...context,partyId,otherPartyId,session,call:(method,input={})=>runWithAuditSession(session,()=>service[method]({...context,...input}))};
  };
  return {admin,owner,tenantPool,service,world,cleanup};
 }catch(error){await cleanup().catch(()=>{});throw error;}
}
