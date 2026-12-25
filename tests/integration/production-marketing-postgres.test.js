import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {applyMigrations,applicationRoleGrants,createPostgresPool,PERSISTENCE_CODES} from '../../server/persistence/index.js';
import {createMarketingRepository} from '../../server/production/marketingRepository.js';
import {createMarketingProvider} from '../../server/production/providers/marketingProvider.js';
import {createMarketingService} from '../../server/production/marketingService.js';
import {createSensitiveAuditService} from '../../server/production/sensitiveAuditService.js';
import {runWithAuditSession} from '../../server/production/auditContext.js';

const BASE_URL=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
let fixture;
const tenantA=randomUUID(),tenantB=randomUUID(),identityA=randomUUID(),identityB=randomUUID(),partyA=randomUUID(),partyB=randomUUID();
const identifier=value=>{if(!/^[a-z_][a-z0-9_]{0,62}$/.test(value))throw new Error('unsafe identifier');return `"${value}"`;};
const databaseUrl=(base,name,user,password)=>{const url=new URL(base);url.pathname=`/${name}`;if(user)url.username=user;if(password)url.password=password;return url.toString();};
const auditSession=(tenantId,identityId,role='owner')=>({tenantId,identityId,identity:{identityId},tenant:{status:'active'},membership:{status:'active',role},mfaVerifiedAt:new Date().toISOString()});

async function createFixture(){
  const parsed=new URL(BASE_URL);assert.equal(parsed.hostname,'127.0.0.1');
  const stamp=`${process.pid}_${Date.now().toString(36)}_${randomUUID().slice(0,8)}`.toLowerCase(),database=`wimblo_marketing_${stamp}`,tenantRole=`wimblo_marketing_t_${stamp}`,password='wimblo-local-marketing';
  const admin=createPostgresPool({connectionString:BASE_URL,acquireAttempts:1,connectionTimeoutMs:3000});
  await admin.withAdminSession(async session=>{await session.query(`CREATE ROLE ${identifier(tenantRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);await session.query(`CREATE DATABASE ${identifier(database)}`);});
  const owner=createPostgresPool({connectionString:databaseUrl(BASE_URL,database),max:2}),tenantPool=createPostgresPool({connectionString:databaseUrl(BASE_URL,database,tenantRole,password),max:4});

  const resource={admin,owner,tenantPool,database,tenantRole,async cleanup(){await tenantPool.end().catch(()=>{});await owner.end().catch(()=>{});await admin.withAdminSession(async session=>{await session.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()',[database]);await session.query(`DROP DATABASE IF EXISTS ${identifier(database)}`);await session.query(`DROP ROLE IF EXISTS ${identifier(tenantRole)}`);});await admin.end();}};
  try {
  await owner.withAdminSession(async session=>{await applyMigrations(session);for(const sql of applicationRoleGrants(tenantRole))await session.query(sql);});
  await owner.withAdminSession(async session=>{
    await session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Marketing A','north-america','us-east-1','us-east-1'),($2,'Marketing B','north-america','us-east-1','us-east-1')",[tenantA,tenantB]);
    await session.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$3,'Marketing A','x'),($2,$4,'Marketing B','x')",[identityA,identityB,`ma-${stamp}@example.invalid`,`mb-${stamp}@example.invalid`]);
    await session.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'owner','active'),($4,$5,$6,'owner','active')",[randomUUID(),tenantA,identityA,randomUUID(),tenantB,identityB]);
    await session.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name,status) VALUES($1,$2,'person','Marketing donor A','active'),($3,$4,'person','Marketing donor B','active')",[tenantA,partyA,tenantB,partyB]);
    await session.query("INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value,is_primary,status) VALUES($1,gen_random_uuid(),$2,'email','marketing.donor@example.test','marketing.donor@example.test',true,'active'),($3,gen_random_uuid(),$4,'email','other.marketing@example.test','other.marketing@example.test',true,'active')",[tenantA,partyA,tenantB,partyB]);
  });
  return resource;
  } catch(error) { await resource.cleanup(); throw error; }
}
before(async()=>{fixture=await createFixture();});
after(async()=>{await fixture?.cleanup();});
const serviceFor=(provider=createMarketingProvider())=>{const auditService=createSensitiveAuditService({tenantPool:fixture.tenantPool});const repository=createMarketingRepository({tenantPool:fixture.tenantPool,auditService});const moduleService={authorize:async({code})=>({allowed:true,state:'enabled',code})};const raw=createMarketingService({repository,moduleService,provider,giftReader:{getGift:async()=>null}});const service=Object.fromEntries(Object.entries(raw).map(([key,fn])=>[key,input=>runWithAuditSession(input.auditSession,()=>fn(input))]));return {repository,service,auditService};};
const baseContext=(tenantId=tenantA,actorIdentityId=identityA,actorRole='owner')=>({tenantId,actorIdentityId,actorRole,auditSession:auditSession(tenantId,actorIdentityId,actorRole)});

test('audiences, templates, consent, suppressions and recipient snapshots are tenant isolated, versioned and immutable',async()=>{
  assert.equal(await fixture.owner.withAdminSession(session=>session.query("SELECT max(version)::int AS n FROM wimblo_schema_migrations")).then(r=>r.rows[0].n),32);
  const {service}=serviceFor(),ctx=baseContext();
  const audience=await service.createAudience({...ctx,name:'Current donors',criteria:{partyStatus:'active',partyType:'person'}});
  assert.equal(audience.version,1);
  const template=await service.createTemplate({...ctx,name:'Annual appeal',channel:'Email',purpose:'Marketing',subject:'A message for {{display_name}}',bodyText:'Hello {{display_name}}'});
  assert.equal(template.revision,1);
  await service.recordConsent({...ctx,partyId:partyA,channel:'Email',purpose:'Marketing',address:'marketing.donor@example.test',status:'granted',source:'Web form',basis:'Explicit marketing opt-in'});
  const preview=await service.previewAudience({...ctx,audienceId:audience.audienceId,audienceVersion:1});
  assert.equal(preview.matchedCount,1);assert.equal(preview.eligibleCount,1);assert.equal(preview.excludedCount,0);
  const campaign=await service.createCampaign({...ctx,name:'Annual appeal send',audienceId:audience.audienceId,audienceVersion:1,templateId:template.templateId,templateRevision:1,channel:'Email',purpose:'Marketing'});
  const prepared=await service.prepareCampaign({...ctx,campaignId:campaign.campaignId,expectedVersion:1});
  assert.equal(prepared.campaign.status,'prepared');assert.equal(prepared.recipientCount,1);
  await assert.rejects(()=>service.updateAudience({...ctx,audienceId:audience.audienceId,expectedVersion:1,name:'Changed after snapshot',criteria:{partyStatus:'active'}}),/snapshot|prepared/i);
  await assert.rejects(()=>fixture.tenantPool.withTransaction(tenantA,session=>session.query("UPDATE marketing_campaign_recipients SET address='changed@example.test' WHERE tenant_id=$1",[tenantA])),/append-only|permission/i);
  const b=serviceFor(),bctx=baseContext(tenantB,identityB,'owner');const hidden=await b.service.overview(bctx);assert.equal(hidden.audiences.length,0);assert.equal(hidden.campaigns.length,0);
  await assert.rejects(()=>b.service.getCampaign({...bctx,campaignId:campaign.campaignId}),error=>error.code===PERSISTENCE_CODES.NOT_FOUND);
});

test('provider-disabled execution rechecks sources, records one honest audit fact and makes no provider call',async()=>{
  const {service}=serviceFor(),ctx=baseContext();
  const audience=await service.createAudience({...ctx,name:'Second audience',criteria:{partyStatus:'active'}});
  const template=await service.createTemplate({...ctx,name:'Second template',channel:'Email',purpose:'Marketing',subject:'Hello {{display_name}}',bodyText:'Hello {{display_name}}'});
  await service.recordConsent({...ctx,partyId:partyA,channel:'Email',purpose:'Marketing',address:'marketing.donor@example.test',status:'granted',source:'Web form',basis:'Explicit marketing opt-in'});
  const campaign=await service.createCampaign({...ctx,name:'Second campaign',audienceId:audience.audienceId,audienceVersion:1,templateId:template.templateId,templateRevision:1,channel:'Email',purpose:'Marketing'});
  await service.prepareCampaign({...ctx,campaignId:campaign.campaignId,expectedVersion:1});
  const result=await service.executeCampaign({...ctx,campaignId:campaign.campaignId,expectedVersion:2,idempotencyKey:'disabled-exec',reason:'Board-approved reviewed execution',confirmed:true});
  assert.equal(result.execution.status,'provider_disabled');assert.equal(result.execution.deliveryClaimed,false);
  const audits=await fixture.tenantPool.withTenantSession(tenantA,session=>session.query("SELECT count(*)::int AS n FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action='marketing.campaign.provider_disabled'",[tenantA]));
  assert.equal(audits.rows[0].n,1);
  const deliveries=await fixture.tenantPool.withTenantSession(tenantA,session=>session.query("SELECT count(*)::int AS n FROM marketing_deliveries WHERE tenant_id=$1 AND campaign_id=$2",[tenantA,campaign.campaignId]));
  assert.equal(deliveries.rows[0].n,0);
});

test('suppression and stale consent block execution, provider events replay once, and attribution remains non-revenue',async()=>{
  const {service}=serviceFor(),ctx=baseContext();
  const audience=await service.createAudience({...ctx,name:'Third audience',criteria:{partyStatus:'active'}});
  const template=await service.createTemplate({...ctx,name:'Third template',channel:'Email',purpose:'Marketing',subject:'Hello {{display_name}}',bodyText:'Hello {{display_name}}'});
  await service.recordConsent({...ctx,partyId:partyA,channel:'Email',purpose:'Marketing',address:'marketing.donor@example.test',status:'granted',source:'Web form',basis:'Explicit marketing opt-in'});
  const campaign=await service.createCampaign({...ctx,name:'Third campaign',audienceId:audience.audienceId,audienceVersion:1,templateId:template.templateId,templateRevision:1,channel:'Email',purpose:'Marketing'});
  const prepared=await service.prepareCampaign({...ctx,campaignId:campaign.campaignId,expectedVersion:1});
  await service.recordSuppression({...ctx,partyId:partyA,channel:'Email',purpose:'Marketing',address:'marketing.donor@example.test',reason:'Complaint'});
  await assert.rejects(()=>service.executeCampaign({...ctx,campaignId:campaign.campaignId,expectedVersion:2,idempotencyKey:'blocked-exec',reason:'Board-approved send',confirmed:true}),/consent|suppression|stale/i);
  const event={...ctx,provider:'test-provider',providerEventId:'evt-sticky-1',eventType:'unsubscribed',occurredAt:'2026-12-18T12:00:00.000Z',bodyDigest:'b'.repeat(64),verified:true};
  const first=await service.recordProviderEvent(event);assert.equal(first.replayed,false);
  const replay=await service.recordProviderEvent(event);assert.equal(replay.replayed,true);
  await assert.rejects(()=>service.recordProviderEvent({...event,bodyDigest:'c'.repeat(64)}),error=>error.code===PERSISTENCE_CODES.CONFLICT);
  const consent=await service.listConsent({...ctx,partyId:partyA,address:'marketing.donor@example.test',channel:'Email',purpose:'Marketing'});
  assert.equal(consent.current.status,'withdrawn');
  await assert.rejects(()=>service.linkAttribution({...ctx,actorRole:'staff',campaignId:campaign.campaignId,recipientId:prepared.recipients[0]?.recipientId??randomUUID(),giftId:randomUUID(),reason:'Reviewed response'}),/gift|fundraising|not found/i);
  await assert.rejects(()=>fixture.owner.withAdminSession(session=>session.query('TRUNCATE communication_suppressions')),/append-only/i);
});
