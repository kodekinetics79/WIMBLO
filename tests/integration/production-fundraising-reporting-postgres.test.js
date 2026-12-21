import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {applicationRoleGrants,applyMigrations,createPostgresPool} from '../../server/persistence/index.js';
import {createCrmReportingService} from '../../server/production/crmReportingService.js';
import {createFundraisingSummary} from '../../server/production/fundraisingSummary.js';

// Real-Postgres proof for the fundraising gifts report and giving summary: tenant isolation and plain-date semantics
// under a session time zone far from UTC. It needs the same local server as the other integration tests
// (npm run verify:postgres-boundaries); an absent server makes every test here fail, never pass quietly.
const BASE_URL=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const ZONE='Pacific/Kiritimati';

const identifier=value=>{
  if(!/^[a-z_][a-z0-9_]{0,62}$/.test(value))throw new Error(`Unsafe test identifier: ${value}`);
  return `"${value}"`;
};
const databaseUrl=(database,user,password,options)=>{
  const url=new URL(BASE_URL);
  url.pathname=`/${database}`;
  if(user)url.username=user;
  if(password)url.password=password;
  if(options)url.searchParams.set('options',options);
  return url.toString();
};

let fixture;
const tenantA=randomUUID(),tenantB=randomUUID(),identity=randomUUID();
const partyA1=randomUUID(),partyA2=randomUUID(),partyB1=randomUUID();
const designationA1=randomUUID(),designationA2=randomUUID(),designationB=randomUUID(),campaignA=randomUUID();
const allow={authorize:async()=>({allowed:true})};

async function seedGift(tenant,{partyId,designations,giftDate,createdAt,giftType='cash',status='posted',externalRef=null,campaignId=null}){
  const giftId=randomUUID(),amountCents=designations.reduce((sum,[,cents])=>sum+cents,0);
  const paymentMethod=giftType==='in_kind'?'in_kind':'check',closed=status!=='posted';
  // The gift and its allocations commit together because the allocation-sum trigger is deferred to commit.
  await fixture.owner.withTransaction(tenant,async session=>{
    await session.query(
      `INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,status,status_reason,status_changed_at,campaign_id,external_ref,idempotency_key,request_sha256,recorded_by_identity_id,created_at,updated_at)
       VALUES($1,$2,$3,$4::date,$5,'USD',$6,$7,$8,$9,$10::timestamptz,$11,$12,$13,$14,$15,$10::timestamptz,$10::timestamptz)`,
      [tenant,giftId,partyId,giftDate,amountCents,giftType,paymentMethod,status,closed?'seeded':null,createdAt,campaignId,externalRef,`seed-${giftId}`,'a'.repeat(64),identity]);
    for(const [designationId,cents] of designations)
      await session.query("INSERT INTO fundraising_gift_allocations(tenant_id,gift_id,designation_id,amount_cents,currency) VALUES($1,$2,$3,$4,'USD')",[tenant,giftId,designationId,cents]);
  });
  return giftId;
}

before(async()=>{
  const parsed=new URL(BASE_URL);
  if(!['127.0.0.1','localhost','::1'].includes(parsed.hostname))throw new Error('Fundraising reporting tests require a loopback PostgreSQL server.');
  const stamp=`${process.pid}_${Date.now().toString(36)}_${randomUUID().slice(0,8)}`.toLowerCase();
  const database=`wimblo_fundrpt_${stamp}`,ownerRole=`wimblo_fundrpt_o_${stamp}`,tenantRole=`wimblo_fundrpt_t_${stamp}`,password='wimblo-local-fundrpt';
  const admin=createPostgresPool({connectionString:BASE_URL,acquireAttempts:1,connectionTimeoutMs:3_000,applicationName:'wimblo-fundrpt-admin'});
  await admin.withAdminSession(async session=>{
    await session.query(`CREATE ROLE ${identifier(ownerRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE ROLE ${identifier(tenantRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(ownerRole)}`);
  });
  const owner=createPostgresPool({connectionString:databaseUrl(database,ownerRole,password),max:2,applicationName:'wimblo-fundrpt-owner'});
  // The tenant pool runs every session in a time zone 14 hours ahead of UTC, so any session-zone dependence moves a day boundary.
  const tenantPool=createPostgresPool({connectionString:databaseUrl(database,tenantRole,password,`-c TimeZone=${ZONE}`),max:2,applicationName:'wimblo-fundrpt-tenant'});
  fixture={admin,owner,tenantPool,database,ownerRole,tenantRole};
  await owner.withAdminSession(async session=>{
    await applyMigrations(session);
    for(const sql of applicationRoleGrants(tenantRole))await session.query(sql);
    const q=(sql,values)=>session.query(sql,values);
    await q("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Fund A','north-america','us-east-1','us-east-1'),($2,'Fund B','north-america','us-east-1','us-east-1')",[tenantA,tenantB]);
    await q("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,'fundrpt@example.invalid','Fund','x')",[identity]);
    await q("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES(gen_random_uuid(),$1::uuid,$2::uuid,'owner','active'),(gen_random_uuid(),$3::uuid,$2::uuid,'owner','active')",[tenantA,identity,tenantB]);
  });
    for(const [tenant,parties] of [[tenantA,[partyA1,partyA2]],[tenantB,[partyB1]]]){
      await owner.withTransaction(tenant,async session=>{
      const q=(sql,values)=>session.query(sql,values);
      await q("INSERT INTO fundraising_settings(tenant_id,base_currency,fiscal_year_start_month) VALUES($1,'USD',7)",[tenant]);
      for(const party of parties)await q("INSERT INTO parties(tenant_id,party_id,party_type,display_name,status) VALUES($1,$2::uuid,'person','Donor '||left($2::uuid::text,8),'active')",[tenant,party]);
      });
    }
    for(const [tenant,id,name] of [[tenantA,designationA1,'General'],[tenantA,designationA2,'Scholarships'],[tenantB,designationB,'Other tenant fund']])
      await owner.withTransaction(tenant,session=>session.query("INSERT INTO fundraising_designations(tenant_id,designation_id,name,department,account_code,description,status) VALUES($1,$2::uuid,$3,'Giving','4000','','active')",[tenant,id,name]));
  await owner.withTransaction(tenantA,async session=>{
    await session.query("INSERT INTO fundraising_campaigns(tenant_id,campaign_id,name,campaign_type,goal_cents,currency,start_date,status,description) VALUES($1,$2::uuid,'Spring appeal','annual',100000,'USD','2026-01-01','active','')",[tenantA,campaignA]);
  });
  // Tenant A: the 2026-03 window is bounded by gifts on 02-28 and 04-01; the 03-01 gift was created late on UTC 03-01 (already 03-02 in Kiritimati).
  await seedGift(tenantA,{partyId:partyA1,designations:[[designationA1,1000]],giftDate:'2026-02-28',createdAt:'2026-02-28T12:00:00Z'});
  await seedGift(tenantA,{partyId:partyA1,designations:[[designationA1,2000]],giftDate:'2026-03-01',createdAt:'2026-03-01T23:30:00Z',campaignId:campaignA});
  await seedGift(tenantA,{partyId:partyA2,designations:[[designationA2,500]],giftDate:'2026-03-31',createdAt:'2026-03-31T00:30:00Z',giftType:'in_kind'});
  await seedGift(tenantA,{partyId:partyA2,designations:[[designationA1,1000],[designationA2,3000]],giftDate:'2026-04-01',createdAt:'2026-04-01T00:00:00Z'});
  await seedGift(tenantA,{partyId:partyA1,designations:[[designationA1,700]],giftDate:'2026-03-15',createdAt:'2026-03-15T09:00:00Z',giftType:'fee_payment'});
  await seedGift(tenantA,{partyId:partyA1,designations:[[designationA1,9000]],giftDate:'2026-03-16',createdAt:'2026-03-16T09:00:00Z',status:'voided'});
  // Tenant B must never appear in tenant A's results, whatever the filter.
  await seedGift(tenantB,{partyId:partyB1,designations:[[designationB,123456]],giftDate:'2026-03-15',createdAt:'2026-03-15T10:00:00Z',externalRef:'B-ONLY'});
  await seedGift(tenantB,{partyId:partyB1,designations:[[designationB,99999]],giftDate:'2026-03-01',createdAt:'2026-03-01T10:00:00Z'});
});

after(async()=>{
  if(!fixture)return;
  await fixture.tenantPool.end().catch(()=>{});
  await fixture.owner.end().catch(()=>{});
  await fixture.admin.withAdminSession(async session=>{
    await session.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()',[fixture.database]);
    await session.query(`DROP DATABASE IF EXISTS ${identifier(fixture.database)}`);
    await session.query(`DROP ROLE IF EXISTS ${identifier(fixture.tenantRole)}`);
    await session.query(`DROP ROLE IF EXISTS ${identifier(fixture.ownerRole)}`);
  }).catch(()=>{});
  await fixture.admin.end().catch(()=>{});
});

const reporting=()=>createCrmReportingService({tenantPool:fixture.tenantPool,moduleService:allow});
const summary=()=>createFundraisingSummary({tenantPool:fixture.tenantPool,moduleService:allow});
const amounts=result=>result.rows.map(row=>row.amountCents).sort((a,b)=>a-b);

test('the tenant pool really runs in a time zone far from UTC',async()=>{
  const {rows:[row]}=await fixture.tenantPool.withTenantSession(tenantA,session=>session.query('SHOW TimeZone'));
  assert.equal(row.TimeZone,ZONE);
});

test('a gifts report returns only the requesting tenant rows, whatever the filter',async()=>{
  const service=reporting();
  const all=await service.executeReport({tenantId:tenantA,actorRole:'owner',definition:{dataset:'gifts',columns:['amountCents','status']}});
  assert.deepEqual(amounts(all),[500,700,1000,2000,4000,9000]);
  const byOtherParty=await service.executeReport({tenantId:tenantA,actorRole:'owner',definition:{dataset:'gifts',columns:['amountCents'],filters:[{field:'partyId',operator:'eq',value:partyB1}]}});
  assert.equal(byOtherParty.rows.length,0);
  const byOtherRef=await service.executeReport({tenantId:tenantA,actorRole:'owner',definition:{dataset:'gifts',columns:['amountCents'],filters:[{field:'externalRef',operator:'contains',value:'B-ONLY'}]}});
  assert.equal(byOtherRef.rows.length,0);
  const other=await service.executeReport({tenantId:tenantB,actorRole:'owner',definition:{dataset:'gifts',columns:['amountCents','externalRef']}});
  assert.deepEqual(amounts(other),[99999,123456]);
  const pledges=await service.executeReport({tenantId:tenantA,actorRole:'owner',definition:{dataset:'pledges',columns:['name']}});
  assert.equal(pledges.rows.length,0);
});

test('gift date ranges and filters are plain calendar dates, not shifted by the session time zone',async()=>{
  const service=reporting();
  const ranged=await service.executeReport({tenantId:tenantA,actorRole:'owner',definition:{dataset:'gifts',columns:['giftDate','amountCents'],dateRange:{from:'2026-03-01',to:'2026-03-31'},sort:{field:'giftDate',direction:'asc'}}});
  assert.deepEqual(ranged.rows.map(row=>[row.giftDate,row.amountCents]),[['2026-03-01',2000],['2026-03-15',700],['2026-03-16',9000],['2026-03-31',500]]);
  const first=await service.executeReport({tenantId:tenantA,actorRole:'owner',definition:{dataset:'gifts',columns:['giftDate','amountCents'],filters:[{field:'giftDate',operator:'eq',value:'2026-03-01'}]}});
  assert.deepEqual(first.rows.map(row=>[row.giftDate,row.amountCents]),[['2026-03-01',2000]]);
  const dashboard=await service.dashboard({tenantId:tenantA,actorRole:'owner',dataset:'gifts',from:'2026-03-01',to:'2026-03-31'});
  assert.equal(dashboard.total,4);
  const edge=await service.dashboard({tenantId:tenantA,actorRole:'owner',dataset:'gifts',from:'2026-03-31',to:'2026-03-31'});
  assert.equal(edge.total,1);
});

test('timestamp filters on gifts keep UTC day boundaries under a UTC+14 session',async()=>{
  const service=reporting();
  const created=await service.executeReport({tenantId:tenantA,actorRole:'owner',definition:{dataset:'gifts',columns:['amountCents'],filters:[{field:'createdAt',operator:'eq',value:'2026-03-01'}]}});
  assert.deepEqual(amounts(created),[2000]);
  const next=await service.executeReport({tenantId:tenantA,actorRole:'owner',definition:{dataset:'gifts',columns:['amountCents'],filters:[{field:'createdAt',operator:'eq',value:'2026-03-02'}]}});
  assert.deepEqual(amounts(next),[]);
});

test('the giving summary is tenant-bound, posted-only and excludes fee payments unless requested',async()=>{
  const service=summary();
  const byMonth=await service.summarize({tenantId:tenantA,actorRole:'viewer',groupBy:'month'});
  assert.equal(byMonth.currency,'USD');
  assert.deepEqual(byMonth.rows.map(row=>[row.key,row.giftCount,row.cashCents,row.noncashCents,row.totalCents]),[['2026-02',1,1000,0,1000],['2026-03',2,2000,500,2500],['2026-04',1,4000,0,4000]]);
  assert.deepEqual(byMonth.totals,{giftCount:4,donorCount:2,cashCents:7000,noncashCents:500,totalCents:7500});
  const withFees=await service.summarize({tenantId:tenantA,actorRole:'viewer',groupBy:'month',includeFees:true});
  assert.deepEqual(withFees.rows.find(row=>row.key==='2026-03'),{key:'2026-03',label:'2026-03',giftCount:3,donorCount:2,cashCents:2700,noncashCents:500,totalCents:3200});
  const other=await service.summarize({tenantId:tenantB,actorRole:'viewer',groupBy:'month'});
  assert.deepEqual(other.rows.map(row=>[row.key,row.totalCents]),[['2026-03',223455]]);
});

test('summary date bounds are plain dates, so boundary-day gifts are in and neighbouring days are out',async()=>{
  const service=summary();
  const march=await service.summarize({tenantId:tenantA,actorRole:'viewer',groupBy:'month',from:'2026-03-01',to:'2026-03-31'});
  assert.deepEqual(march.rows.map(row=>[row.key,row.totalCents]),[['2026-03',2500]]);
  assert.equal(march.from,'2026-03-01');assert.equal(march.to,'2026-03-31');
  const lastDay=await service.summarize({tenantId:tenantA,actorRole:'viewer',groupBy:'month',from:'2026-03-31',to:'2026-03-31'});
  assert.deepEqual(lastDay.totals,{giftCount:1,donorCount:1,cashCents:0,noncashCents:500,totalCents:500});
});

test('fiscal year, campaign and designation groupings agree with the posted total',async()=>{
  const service=summary();
  const fiscal=await service.summarize({tenantId:tenantA,actorRole:'viewer',groupBy:'fiscal_year'});
  assert.deepEqual(fiscal.rows.map(row=>[row.key,row.cashCents,row.noncashCents]),[['2025–2026',7000,500]]);
  const campaigns=await service.summarize({tenantId:tenantA,actorRole:'viewer',groupBy:'campaign'});
  assert.deepEqual(campaigns.rows.map(row=>[row.key,row.label,row.cashCents,row.noncashCents]),[['none','No campaign',5000,500],[campaignA,'Spring appeal',2000,0]]);
  const designations=await service.summarize({tenantId:tenantA,actorRole:'viewer',groupBy:'designation'});
  const byLabel=Object.fromEntries(designations.rows.map(row=>[row.label,row]));
  assert.deepEqual([byLabel.General.giftCount,byLabel.General.cashCents,byLabel.General.noncashCents],[3,4000,0]);
  assert.deepEqual([byLabel.Scholarships.giftCount,byLabel.Scholarships.cashCents,byLabel.Scholarships.noncashCents],[2,3000,500]);
  assert.equal(designations.rows.length,2);
  assert.equal(designations.rows.reduce((sum,row)=>sum+row.totalCents,0),designations.totals.totalCents);
});
