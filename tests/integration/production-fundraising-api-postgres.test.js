import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {applyMigrations,applicationRoleGrants,createPostgresPool,PERSISTENCE_CODES} from '../../server/persistence/index.js';
import {createJobRepository} from '../../server/production/jobRepository.js';
import {createFundraisingRepository} from '../../server/production/fundraisingRepository.js';
import {createGiftBatch} from '../../src/production/giftBatch.js';

// Real-PostgreSQL checks for the fundraising core API. Like the other integration tests this needs a loopback server
// (WIMBLO_FOUNDATION_VERIFY_PG_URL) and fails, rather than skips, when none is reachable.
const BASE_URL=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const identifier=value=>{if(!/^[a-z_][a-z0-9_]{0,62}$/.test(value))throw new Error('unsafe generated identifier');return `"${value}"`;};
const databaseUrl=(database,user,password)=>{const url=new URL(BASE_URL);url.pathname=`/${database}`;if(user)url.username=user;if(password)url.password=password;return url.toString();};
const NOW='2026-06-15T12:00:00.000Z',clock=()=>new Date(NOW);

async function fixture(){
  const parsed=new URL(BASE_URL);
  if(!['127.0.0.1','localhost','::1'].includes(parsed.hostname))throw new Error('Fundraising integration tests require a loopback PostgreSQL server.');
  const stamp=`${process.pid}_${Date.now().toString(36)}_${randomUUID().slice(0,8)}`.toLowerCase(),database=`wimblo_fr_${stamp}`,ownerRole=`wimblo_fr_o_${stamp}`,tenantRole=`wimblo_fr_t_${stamp}`,password='wimblo-local-fundraising';
  const admin=createPostgresPool({connectionString:BASE_URL,acquireAttempts:1,connectionTimeoutMs:3_000,applicationName:'wimblo-fundraising-admin'}),pools=[];
  await admin.withAdminSession(async session=>{
    await session.query(`CREATE ROLE ${identifier(ownerRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE ROLE ${identifier(tenantRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(ownerRole)}`);
  });
  const owner=createPostgresPool({connectionString:databaseUrl(database,ownerRole,password),max:2,applicationName:'wimblo-fundraising-owner'});pools.push(owner);
  await owner.withAdminSession(async session=>{await applyMigrations(session);for(const sql of applicationRoleGrants(tenantRole))await session.query(sql);});
  const tenantPool=(max=8)=>{const pool=createPostgresPool({connectionString:databaseUrl(database,tenantRole,password),max,applicationName:'wimblo-fundraising-tenant'});pools.push(pool);return pool;};
  const world=async()=>{
    const tenantId=randomUUID(),identityId=randomUUID(),partyId=randomUUID();
    await owner.withAdminSession(async session=>{
      await session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Fundraising tenant','north-america','us-east-1','us-east-1')",[tenantId]);
      await session.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Actor','x')",[identityId,`actor-${identityId}@example.invalid`]);
      await session.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'owner','active')",[randomUUID(),tenantId,identityId]);
    });
    await owner.withTransaction(tenantId,async session=>{
      await session.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Ada Donor')",[tenantId,partyId]);
      await session.query("INSERT INTO people(tenant_id,party_id,first_name,last_name) VALUES($1,$2,'Ada','Donor')",[tenantId,partyId]);
    });
    return {tenantId,identityId,partyId};
  };
  return {owner,tenantPool,world,tenantRole,password,database,admin,
    async cleanup(){
      for(const pool of pools.reverse())await pool.end().catch(()=>{});
      await admin.withAdminSession(async session=>{
        await session.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()',[database]);
        await session.query(`DROP DATABASE IF EXISTS ${identifier(database)}`);await session.query(`DROP ROLE IF EXISTS ${identifier(tenantRole)}`);await session.query(`DROP ROLE IF EXISTS ${identifier(ownerRole)}`);
      });
      await admin.end();
    }};
}
const expectCode=async(label,promise,code)=>{let failure;try{await promise;}catch(error){failure=error;}assert.ok(failure,`${label} unexpectedly succeeded`);assert.equal(failure.code,code,`${label}: ${failure.message}`);};
const giftInput=(world,designationId,over={})=>({tenantId:world.tenantId,actorRole:'owner',actorIdentityId:world.identityId,partyId:world.partyId,giftDate:'2026-06-01',amountCents:30000,currency:'USD',giftType:'cash',paymentMethod:'check',allocations:[{designationId,amountCents:over.amountCents??30000}],...over});
async function seed(repo,world,{ackTask=false}={}){
  await repo.updateSettings({tenantId:world.tenantId,actorRole:'owner',actorIdentityId:world.identityId,baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:ackTask});
  const designation=await repo.createDesignation({tenantId:world.tenantId,actorRole:'owner',actorIdentityId:world.identityId,name:'General fund',accountCode:'4000'});
  return designation.designationId;
}

test('concurrent gifts against one pledge can never take it past its pledged amount',async()=>{
  const f=await fixture();
  try{
    const world=await f.world(),pool=f.tenantPool(10),repo=createFundraisingRepository({tenantPool:pool,jobRepository:createJobRepository({tenantPool:pool,clock}),clock});
    const designationId=await seed(repo,world);
    const pledge=await repo.createPledge({tenantId:world.tenantId,actorRole:'owner',actorIdentityId:world.identityId,partyId:world.partyId,name:'Capital pledge',amountCents:100000,startDate:'2026-01-31',installments:4,frequency:'monthly'});
    const results=await Promise.allSettled(Array.from({length:6},(_,index)=>repo.createGift({...giftInput(world,designationId,{pledgeId:pledge.pledgeId}),idempotencyKey:`race-${index}`})));
    const accepted=results.filter(item=>item.status==='fulfilled'),refused=results.filter(item=>item.status==='rejected');
    assert.equal(accepted.length,3,'three gifts of 30000 fit in 100000');assert.equal(refused.length,3);
    for(const item of refused)assert.equal(item.reason.code,PERSISTENCE_CODES.CONFLICT);
    const total=await f.owner.withAdminSession(session=>session.query("SELECT COALESCE(SUM(amount_cents),0)::text AS total FROM fundraising_gifts WHERE tenant_id=$1 AND pledge_id=$2 AND status='posted'",[world.tenantId,pledge.pledgeId]));
    assert.ok(Number(total.rows[0].total)<=100000);assert.equal(Number(total.rows[0].total),90000);
    const view=await repo.getPledge(world.tenantId,pledge.pledgeId,{asOf:'2026-06-15'});assert.equal(view.receivedCents,90000);assert.equal(view.balanceCents,10000);
    // Voiding a gift reopens the balance, and the freed capacity can be used again.
    const first=accepted[0].value.gift;
    await repo.voidGift({tenantId:world.tenantId,actorRole:'owner',actorIdentityId:world.identityId,giftId:first.giftId,expectedVersion:first.version,reason:'entered twice'});
    await repo.createGift({...giftInput(world,designationId,{pledgeId:pledge.pledgeId}),idempotencyKey:'after-void'});
    await expectCode('over capacity again',repo.createGift({...giftInput(world,designationId,{pledgeId:pledge.pledgeId}),idempotencyKey:'over-again'}),PERSISTENCE_CODES.CONFLICT);
  }finally{await f.cleanup();}
});

test('a gift batch whose answer is lost records each gift once when posted again',async()=>{
  const f=await fixture();
  try{
    const world=await f.world(),pool=f.tenantPool(),repo=createFundraisingRepository({tenantPool:pool,jobRepository:createJobRepository({tenantPool:pool,clock}),clock});
    const designationId=await seed(repo,world);
    let sent=0;
    const batch=createGiftBatch({today:'2026-06-01',api:{async createGift(body,key){
      const result=await repo.createGift({...body,idempotencyKey:key,tenantId:world.tenantId,actorRole:'owner',actorIdentityId:world.identityId});
      if(++sent===2)throw Object.assign(new Error('lost'),{code:'NETWORK_ERROR'});
      return result.gift;
    }}});
    for(const [index,amount] of ['10.00','0.29','5.71'].entries()){
      if(index)batch.addRow();
      batch.setRow(batch.get().rows[index].id,{donor:{partyId:world.partyId,displayName:'Ada Donor'},amount,designationId});
    }
    await batch.post({currency:'USD'});
    assert.deepEqual(batch.get().rows.map(row=>row.status),['posted','unknown','draft']);
    await batch.post({currency:'USD'});
    assert.deepEqual(batch.get().rows.map(row=>row.status),['posted','posted','posted']);
    const {rows:[found]}=await f.owner.withAdminSession(session=>session.query('SELECT count(*)::int AS gifts,sum(amount_cents)::text AS total FROM fundraising_gifts WHERE tenant_id=$1',[world.tenantId]));
    assert.deepEqual(found,{gifts:3,total:'1600'});
  }finally{await f.cleanup();}
});

test('idempotency keys are unique per tenant, replay returns the original and a different body conflicts',async()=>{
  const f=await fixture();
  try{
    const a=await f.world(),b=await f.world(),pool=f.tenantPool(),repo=createFundraisingRepository({tenantPool:pool,jobRepository:createJobRepository({tenantPool:pool,clock}),clock});
    const designationA=await seed(repo,a),designationB=await seed(repo,b);
    const first=await repo.createGift({...giftInput(a,designationA),idempotencyKey:'shared-key'});
    assert.equal(first.created,true);
    const replay=await repo.createGift({...giftInput(a,designationA),idempotencyKey:'shared-key'});
    assert.equal(replay.created,false);assert.equal(replay.gift.giftId,first.gift.giftId);
    await expectCode('same key, different body',repo.createGift({...giftInput(a,designationA,{amountCents:30001}),idempotencyKey:'shared-key'}),PERSISTENCE_CODES.CONFLICT);
    // The same key in another tenant is a different request and a different gift.
    const other=await repo.createGift({...giftInput(b,designationB),idempotencyKey:'shared-key'});
    assert.equal(other.created,true);assert.notEqual(other.gift.giftId,first.gift.giftId);
    // Concurrent requests with one key produce exactly one gift.
    const raced=await Promise.all(Array.from({length:5},()=>repo.createGift({...giftInput(a,designationA,{amountCents:12345}),idempotencyKey:'concurrent-key'})));
    assert.equal(new Set(raced.map(item=>item.gift.giftId)).size,1);assert.equal(raced.filter(item=>item.created).length,1);
    const count=await f.owner.withAdminSession(session=>session.query("SELECT count(*)::int AS n FROM fundraising_gifts WHERE tenant_id=$1 AND idempotency_key='concurrent-key'",[a.tenantId]));assert.equal(count.rows[0].n,1);
  }finally{await f.cleanup();}
});

test('rolling back gift creation leaves no gift, allocation, event or acknowledgement job behind',async()=>{
  const f=await fixture();
  try{
    const world=await f.world(),pool=f.tenantPool(),realJobs=createJobRepository({tenantPool:pool,clock});
    const repo=createFundraisingRepository({tenantPool:pool,jobRepository:realJobs,clock}),designationId=await seed(repo,world,{ackTask:true});
    const ok=await repo.createGift({...giftInput(world,designationId),idempotencyKey:'with-job'});
    const jobs=await f.owner.withAdminSession(session=>session.query("SELECT kind,idempotency_key,payload FROM wimblo_platform.durable_jobs WHERE tenant_id=$1 AND kind='fundraising.acknowledgement_task'",[world.tenantId]));
    assert.equal(jobs.rowCount,1);assert.equal(jobs.rows[0].idempotency_key,`fundraising.ack-task:${ok.gift.giftId}`);
    assert.deepEqual(jobs.rows[0].payload,{giftId:ok.gift.giftId,partyId:world.partyId,giftVersion:1});
    // The job is enqueued for real, then the transaction fails: both must disappear together.
    const failingJobs={enqueueInTransaction:async(session,job)=>{await realJobs.enqueueInTransaction(session,job);throw new Error('simulated failure after enqueue');}};
    const failing=createFundraisingRepository({tenantPool:pool,jobRepository:failingJobs,clock});
    await assert.rejects(failing.createGift({...giftInput(world,designationId),idempotencyKey:'rolled-back'}),/simulated failure/);
    const leftovers=await f.owner.withAdminSession(async session=>({
      gifts:(await session.query("SELECT count(*)::int AS n FROM fundraising_gifts WHERE tenant_id=$1 AND idempotency_key='rolled-back'",[world.tenantId])).rows[0].n,
      allocations:(await session.query('SELECT count(*)::int AS n FROM fundraising_gift_allocations WHERE tenant_id=$1',[world.tenantId])).rows[0].n,
      events:(await session.query("SELECT count(*)::int AS n FROM fundraising_events WHERE tenant_id=$1 AND action='gift.created'",[world.tenantId])).rows[0].n,
      jobs:(await session.query("SELECT count(*)::int AS n FROM wimblo_platform.durable_jobs WHERE tenant_id=$1 AND kind='fundraising.acknowledgement_task'",[world.tenantId])).rows[0].n
    }));
    assert.deepEqual(leftovers,{gifts:0,allocations:1,events:1,jobs:1},'only the committed gift remains');
  }finally{await f.cleanup();}
});

test('gifts, history and donor summaries never cross tenants, including under a far-east session time zone',async()=>{
  const f=await fixture();
  try{
    const a=await f.world(),b=await f.world();
    await f.admin.withAdminSession(session=>session.query(`ALTER ROLE ${identifier(f.tenantRole)} SET TimeZone='Pacific/Kiritimati'`));
    const pool=f.tenantPool(),repo=createFundraisingRepository({tenantPool:pool,jobRepository:createJobRepository({tenantPool:pool,clock}),clock});
    const designationA=await seed(repo,a),designationB=await seed(repo,b);
    const zone=await pool.withTenantSession(a.tenantId,session=>session.query('SHOW TimeZone'));assert.equal(zone.rows[0].TimeZone,'Pacific/Kiritimati');
    const giftA=(await repo.createGift({...giftInput(a,designationA,{giftDate:'2026-06-30',amountCents:70000}),idempotencyKey:'a-1'})).gift;
    await repo.createGift({...giftInput(b,designationB,{giftDate:'2026-06-30',amountCents:99900}),idempotencyKey:'b-1'});
    await expectCode('tenant B reading tenant A gift',repo.getGift(b.tenantId,giftA.giftId),PERSISTENCE_CODES.NOT_FOUND);
    assert.equal((await repo.listGifts(b.tenantId,{partyId:a.partyId})).gifts.length,0);
    assert.deepEqual((await repo.listGifts(a.tenantId,{})).gifts.map(item=>item.giftId),[giftA.giftId]);
    await expectCode('tenant B summarising tenant A donor',repo.getDonorSummary(b.tenantId,a.partyId,{asOf:'2026-06-30'}),PERSISTENCE_CODES.NOT_FOUND);
    // A June 30 gift belongs to the 2025-2026 fiscal year whatever the session zone is.
    const summary=await repo.getDonorSummary(a.tenantId,a.partyId,{asOf:'2026-06-30'});
    assert.equal(summary.lifetimeCents,70000);assert.equal(summary.currentFiscalYear.label,'2025–2026');assert.equal(summary.currentFiscalYear.totalCents,70000);assert.equal(summary.previousFiscalYear.totalCents,0);
    const next=await repo.getDonorSummary(a.tenantId,a.partyId,{asOf:'2026-07-01'});assert.equal(next.currentFiscalYear.totalCents,0);assert.equal(next.previousFiscalYear.totalCents,70000);
    // Row-level security refuses the cross-tenant read even for a hand-written statement.
    const rls=await pool.withTenantSession(b.tenantId,session=>session.query('SELECT gift_id FROM fundraising_gifts WHERE tenant_id=$1',[a.tenantId]));assert.equal(rls.rowCount,0);
    await expectCode('tenant B voiding tenant A gift',repo.voidGift({tenantId:b.tenantId,actorRole:'owner',actorIdentityId:b.identityId,giftId:giftA.giftId,expectedVersion:1,reason:'cross tenant'}),PERSISTENCE_CODES.NOT_FOUND);
    await expectCode('tenant A actor writing in tenant B',repo.createGift({...giftInput(b,designationB),actorIdentityId:a.identityId,idempotencyKey:'b-2'}),PERSISTENCE_CODES.ISOLATION);
  }finally{await f.cleanup();}
});
