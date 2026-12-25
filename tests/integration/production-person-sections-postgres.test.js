import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {applyMigrations,applicationRoleGrants,createPostgresPool} from '../../server/persistence/index.js';
import {createCrmRepository} from '../../server/production/crmRepository.js';
import {createCrmMergeService} from '../../server/production/crmMergeService.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createSensitiveAuditService} from '../../server/production/sensitiveAuditService.js';
import {runWithAuditSession} from '../../server/production/auditContext.js';
import {resolveParty} from '../../server/production/partyGroup.js';
import {installPersonSectionRoutes} from '../../server/production/personSections.js';

const baseValue=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const identifier=value=>{assert.match(value,/^[a-z_][a-z0-9_]{0,62}$/);return `"${value}"`;};
const reason='Reviewed these accidental duplicate records and confirmed the survivor';

async function fixture(t){
 const base=new URL(baseValue);assert.equal(base.hostname,'127.0.0.1');assert.equal(base.port,'57733');assert.equal(base.search,'');
 const stamp=`${process.pid}_${randomBytes(6).toString('hex')}`,ownerRole=`person_o_${stamp}`,runtimeRole=`person_t_${stamp}`;
 const databases=[`person_source_${stamp}`,`person_restore_${stamp}`],password=randomBytes(24).toString('hex');
 const admin=createPostgresPool({connectionString:base.toString(),max:1,acquireAttempts:1}),pools=[],roles=[],created=[];
 t.after(async()=>{
  const errors=[],attempt=async fn=>{try{await fn();}catch(error){errors.push(error);}};
  for(const pool of pools.reverse())await attempt(()=>pool.end());
  for(const database of created.reverse())await attempt(()=>admin.withAdminSession(s=>s.query(`DROP DATABASE ${identifier(database)} WITH (FORCE)`)));
  for(const role of roles.reverse())await attempt(()=>admin.withAdminSession(s=>s.query(`DROP ROLE ${identifier(role)}`)));
  await attempt(()=>admin.end());if(errors.length)throw new AggregateError(errors,'Person fixture cleanup failed');
 });
 await admin.withAdminSession(async s=>{
  for(const [role,rls] of [[ownerRole,'BYPASSRLS'],[runtimeRole,'NOBYPASSRLS']]){
   await s.query(`CREATE ROLE ${identifier(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE ${rls} PASSWORD '${password}'`);roles.push(role);
  }
  for(const database of databases){await s.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(ownerRole)}`);created.push(database);}
 });
 const poolFor=(database,role)=>{const url=new URL(base);url.pathname=`/${database}`;url.username=role;url.password=password;
  const pool=createPostgresPool({connectionString:url.toString(),max:4,acquireAttempts:1});pools.push(pool);return pool;};
 const [owner,restoreOwner]=databases.map(database=>poolFor(database,ownerRole));
 for(const pool of [owner,restoreOwner])await pool.withAdminSession(async s=>{await applyMigrations(s);for(const grant of applicationRoleGrants(runtimeRole))await s.query(grant);});
 const tenantPool=poolFor(databases[0],runtimeRole),restoreTenantPool=poolFor(databases[1],runtimeRole);
 let instant=Date.now();const clock=()=>new Date(instant),auditService=createSensitiveAuditService({tenantPool,clock});
 const moduleService=createModuleService({tenantPool}),repository=createCrmRepository({tenantPool,auditService,clock});
 const reviewSecret=randomBytes(48).toString('hex'),service=createCrmMergeService({tenantPool,moduleService,auditService,reviewSecret,clock});
 const world=async()=>{
  const tenantId=randomUUID(),identityId=randomUUID(),otherId=randomUUID(),viewerId=randomUUID();
  await owner.withAdminSession(async s=>{
   await s.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Merge fixture','north-america','us-east-1','us-east-1')",[tenantId]);
   for(const [id,role] of [[identityId,'owner'],[otherId,'owner'],[viewerId,'viewer']]){
    await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Merge actor','fixture')",[id,`${id}@example.invalid`]);
    await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,$4,'active')",[randomUUID(),tenantId,id,role]);
   }
  });
  const context=(actor=identityId,role='owner')=>({tenantId,identityId:actor,tenant:{status:'active'},membership:{status:'active',role,version:1}});
  const input=(actor=identityId,role='owner')=>({tenantId,actorIdentityId:actor,actorRole:role,auditSession:context(actor,role)});
  const run=(fn,actor=identityId,role='owner')=>runWithAuditSession(context(actor,role),fn);
  await run(()=>moduleService.enable({tenantId,code:'core',expectedVersion:0,reason:'Verify typed duplicate and merge behavior',actorIdentityId:identityId}));
  const person=(name='Merge Person')=>run(()=>repository.createPerson({...input(),displayName:name,firstName:'Merge',lastName:'Person'}));
  const organization=(name='Merge Organization')=>run(()=>repository.createOrganization({...input(),displayName:name,legalName:name}));
  const pair=async()=>{const source=await person(),target=await person();return {source,target};};
  const preview=({source,target},extra={})=>run(()=>service.preview({...input(),sourcePartyId:source.partyId,targetPartyId:target.partyId,sourceVersion:source.version,targetVersion:target.version,...extra}));
  const commit=(review,idempotencyKey=randomUUID(),extra={})=>run(()=>service.commit({...input(),reviewedToken:review.reviewedToken,reason,idempotencyKey,...extra}));
  return {tenantId,identityId,otherId,viewerId,context,input,run,person,organization,pair,preview,commit};
 };
 return {tenantPool,moduleService,world};
}

test('a person resolves to the surviving record inside one tenant and lists sections by role and module state',async t=>{
 const f=await fixture(t),w=await f.world(),other=await f.world();
 const source=await w.person('Ana Diaz'),target=await w.person('Ana Diaz'),company=await w.organization();
 const resolve=(tenantId,partyId)=>f.tenantPool.withTenantSession(tenantId,session=>resolveParty(session,tenantId,partyId));
 assert.deepEqual(await resolve(w.tenantId,source.partyId),{survivorId:source.partyId,partyType:'person',ids:[source.partyId],merged:false});
 await w.commit(await w.preview({source,target}));
 const merged=await resolve(w.tenantId,source.partyId);
 assert.equal(merged.survivorId,target.partyId);
 assert.equal(merged.merged,true);
 assert.deepEqual([...merged.ids].sort(),[source.partyId,target.partyId].sort());
 assert.deepEqual((await resolve(w.tenantId,target.partyId)).merged,false);
 assert.equal(await resolve(other.tenantId,source.partyId),null);
 assert.equal(await resolve(other.tenantId,randomUUID()),null);

 let handler;
 installPersonSectionRoutes({get:(path,guard,last)=>{handler=last;}},{tenantPool:f.tenantPool,moduleService:f.moduleService,requireTenantSession:(req,res,next)=>next()});
 const call=async(tenantId,partyId,role)=>{let body;await handler({params:{partyId},productionSession:{tenantId,membership:{role}}},{json:value=>{body=value;},status(){return this;}});return body;};
 const viewer=await call(w.tenantId,source.partyId,'viewer');
 assert.deepEqual(viewer.party,{partyId:target.partyId,requestedPartyId:source.partyId,merged:true});
 // Only Core is enabled in this tenant, so every other module is unavailable rather than empty.
 assert.deepEqual(viewer.sections.filter(item=>item.state==='available').map(item=>item.key),['overview','timeline']);
 assert.ok(!viewer.sections.some(item=>['service','payments','memberships','grants'].includes(item.key)));
 assert.ok((await call(w.tenantId,company.partyId,'viewer')).sections.some(item=>item.key==='grants'));
 await assert.rejects(()=>call(other.tenantId,target.partyId,'owner'),{code:'PERSISTENCE_NOT_FOUND',message:'Party was not found.'});
});
