// Access grants record the membership version they were made at. A restore drill must rebuild them through the
// real PostgreSQL triggers, so they are made here through the production API at a version above 1.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool,createPostgresRepository,createTenantBackup} from '../../server/persistence/index.js';
import {runRestoreDrill} from '../../scripts/restore-drill.mjs';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url)),KEY='d'.repeat(64);
const GRANTS=['event_helper_access','membership_access_events','volunteer_self_access'];

async function login(t,origin,{email,password,secret}){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
 assert.equal(verified.status(),200);
 const {csrfToken}=await verified.json();
 return async(url,data,expected=201)=>{
  const response=await client.post(url,{data,headers:{'X-CSRF-Token':csrfToken}}),body=await response.json();
  assert.equal(response.status(),expected,url+' '+JSON.stringify(body));
  return body;
 };
}

test('a restore drill rebuilds event, member and volunteer access granted at a membership version above 1',async t=>{
 const {accounts,origin,tenantPool,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeVolunteer:true,includeEvents:true,includeMembership:true,includeStaff:true,includeHelper:true});
 const {tenantId,helper}=accounts.desktop,identityId=helper.identityId,key=()=>({requestId:randomUUID()});
 // Two role changes' worth of revisions each time, so no grant is made at version 1.
 const sourceUrl=localDatabaseUrl();sourceUrl.pathname='/'+database;
 const setup=createPostgresPool({connectionString:sourceUrl.toString(),max:1,acquireAttempts:1});
 t.after(()=>setup.end());
 const revise=()=>setup.withAdminSession(session=>session.query('UPDATE wimblo_platform.memberships SET version=version+2 WHERE tenant_id=$1 AND identity_id=$2',[tenantId,identityId]));
 await revise();
 const owner=await login(t,origin,accounts.desktop.owner),staff=await login(t,origin,accounts.desktop.staff);
 const reason='Restore drill access';

 const {eventId}=await owner('/api/events',{...key(),name:'Open day',location:'Hall',startsAt:'2099-08-12T09:00:00.000Z',endsAt:'2099-08-12T17:00:00.000Z',capacity:10,ticketTypes:[{name:'General',capacity:10}]});
 await owner(`/api/events/${eventId}/helpers`,{...key(),expectedVersion:0,identityId,assigned:true,reason},200);

 const person=async name=>(await owner('/api/crm/people',{firstName:name,lastName:'Local',displayName:name+' Local',status:'active'})).party.partyId;
 const {planId}=await owner('/api/membership/plans',{...key(),expectedVersion:0,name:'Annual',description:'Annual',active:true,graceDays:0},200);
 const {enrollmentId}=await staff('/api/membership/enrollments',{...key(),partyId:await person('Bea'),partyVersion:1,planId,planVersion:1,startsOn:'2026-01-01',endsOn:'2099-01-01',reason},200);
 await owner(`/api/membership/enrollments/${enrollmentId}/access`,{...key(),expectedVersion:0,expectedTermVersion:1,identityId,assigned:true,reason},200);

 await revise();
 const {opportunityId}=await owner('/api/volunteer/opportunities',{...key(),name:'Packing day',location:'Hall',description:'Packing'});
 await owner(`/api/volunteer/opportunities/${opportunityId}/access`,{...key(),identityId,partyId:await person('Ada'),expectedVersion:0,assigned:true,reason},200);

 const source=await tenantPool.withTenantSession(tenantId,async session=>{
  const found={};
  for(const table of GRANTS)found[table]=(await session.query(`SELECT membership_version FROM ${table} WHERE tenant_id=$1`,[tenantId])).rows.map(row=>row.membership_version);
  return found;
 });
 assert.deepEqual(source,{event_helper_access:[3],membership_access_events:[3],volunteer_self_access:[5]});

 const repository=await createPostgresRepository({pool:tenantPool,tenantId,ensureTenant:false});
 const {archive}=await createTenantBackup({repository,encryptionKey:KEY});

 const drill='drill_'+randomUUID().replaceAll('-','');
 const admin=createPostgresPool({connectionString:localDatabaseUrl().toString(),max:1,acquireAttempts:1});
 const url=localDatabaseUrl();url.pathname='/'+drill;
 await admin.withAdminSession(session=>session.query(`CREATE DATABASE ${drill}`));
 const restored=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
 t.after(async()=>{await restored.end();await admin.withAdminSession(session=>session.query(`DROP DATABASE ${drill} WITH (FORCE)`));await admin.end();});

 const result=await runRestoreDrill({write:()=>{},storageFactory:()=>({readVersion:async()=>archive}),
  env:{NODE_ENV:'production',DRILL_CONFIRM:'RESTORE_INTO_DISPOSABLE_DATABASE',DRILL_DATABASE_URL:url.toString(),BACKUP_ENCRYPTION_KEY:KEY,DRILL_TENANT_ID:tenantId,DRILL_OBJECT_KEY:'backups/object'}});
 assert.equal(result.verified,true);
 assert.notEqual(database,drill);
 await restored.withTransaction(tenantId,async session=>{
  for(const table of GRANTS)assert.deepEqual((await session.query(`SELECT membership_version FROM ${table} WHERE tenant_id=$1`,[tenantId])).rows.map(row=>row.membership_version),source[table],table);
 });
});
