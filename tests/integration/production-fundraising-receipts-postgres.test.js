import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {
  PERSISTENCE_CODES,
  applicationRoleGrants,
  applyMigrations,
  createPostgresPool
} from '../../server/persistence/index.js';
import {createFundraisingReceiptService} from '../../server/production/fundraisingReceipts.js';

// Real-Postgres proof for the receipt module: gapless per-tenant numbering, tenant-independent number series,
// one issued receipt per gift under concurrency, and the frozen snapshot trigger. It needs the same local server as the
// other integration tests (npm run verify:postgres-boundaries); an absent server makes every test here fail, never pass quietly.
// Column names follow docs/superpowers/plans/2026-12-11-fundraising-pack-v1.md section 1.
const BASE_URL=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const CONCURRENT_GIFTS=10;
const GIFT_DATE='2026-01-15',ISSUE_DATE='2026-01-20';

const identifier=value=>{
  if(!/^[a-z_][a-z0-9_]{0,62}$/.test(value))throw new Error(`Unsafe test identifier: ${value}`);
  return `"${value}"`;
};
const databaseUrl=(database,user,password)=>{
  const url=new URL(BASE_URL);
  url.pathname=`/${database}`;
  if(user)url.username=user;
  if(password)url.password=password;
  return url.toString();
};

let fixture,service,tenantPool;
const tenantA=randomUUID(),tenantB=randomUUID(),actorA=randomUUID(),actorB=randomUUID();
const partyA=randomUUID(),partyB=randomUUID(),designationA=randomUUID(),designationB=randomUUID();
const cashExtras={benefitsAssessment:'None provided',revenueClassification:'Contribution'};

async function disposableDatabase(){
  const parsed=new URL(BASE_URL);
  if(!['127.0.0.1','localhost','::1'].includes(parsed.hostname))throw new Error('Receipt integration tests require a loopback PostgreSQL server.');
  const stamp=`${process.pid}_${Date.now().toString(36)}_${randomUUID().slice(0,8)}`.toLowerCase();
  const database=`wimblo_receipts_${stamp}`,ownerRole=`wimblo_rcpt_owner_${stamp}`,tenantRole=`wimblo_rcpt_tenant_${stamp}`,password='wimblo-local-receipts';
  const admin=createPostgresPool({connectionString:BASE_URL,acquireAttempts:1,connectionTimeoutMs:3_000,applicationName:'wimblo-receipts-admin'});
  const pools=[];
  await admin.withAdminSession(async session=>{
    await session.query(`CREATE ROLE ${identifier(ownerRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE ROLE ${identifier(tenantRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(ownerRole)}`);
  });
  const owner=createPostgresPool({connectionString:databaseUrl(database,ownerRole,password),max:2,applicationName:'wimblo-receipts-owner'});
  pools.push(owner);
  return {
    owner,tenantRole,
    makeTenantPool(){const pool=createPostgresPool({connectionString:databaseUrl(database,tenantRole,password),max:8,applicationName:'wimblo-receipts-tenant'});pools.push(pool);return pool;},
    async cleanup(){
      for(const pool of pools.reverse())await pool.end().catch(()=>{});
      await admin.withAdminSession(async session=>{
        await session.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()',[database]);
        await session.query(`DROP DATABASE IF EXISTS ${identifier(database)}`);
        await session.query(`DROP ROLE IF EXISTS ${identifier(tenantRole)}`);
        await session.query(`DROP ROLE IF EXISTS ${identifier(ownerRole)}`);
      });
      await admin.end();
    }
  };
}

// Gift and allocations commit together because the allocation-sum constraint trigger is deferred to commit.
async function seedGift(tenant,{partyId,designationId,actor,giftId=randomUUID(),amountCents=10000}){
  await fixture.owner.withTransaction(tenant,async session=>{
      await session.query(
        `INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id,idempotency_key,request_sha256)
         VALUES($1,$2,$3,$4,$5,'USD','cash','check',$6,$7,$8)`,
        [tenant,giftId,partyId,GIFT_DATE,amountCents,actor,`receipt-it-${giftId}`,'0'.repeat(64)]
      );
      await session.query('INSERT INTO fundraising_gift_allocations(tenant_id,gift_id,designation_id,amount_cents,currency) VALUES($1,$2,$3,$4,\'USD\')',[tenant,giftId,designationId,amountCents]);
  });
  return giftId;
}
const caller=(tenant,actor,role='staff')=>({tenantId:tenant,actorRole:role,actorIdentityId:actor});
const prepareFor=(tenant,actor,giftId)=>service.prepareReceipt({...caller(tenant,actor),giftId,profileVersion:1,...cashExtras});
const issueFor=(tenant,actor,receipt)=>service.issueReceipt({...caller(tenant,actor),receiptId:receipt.receiptId,expectedVersion:receipt.version,snapshotSha256:receipt.snapshotSha256,issueDate:ISSUE_DATE,channel:'print',printed:true,handSigned:true});
const ownerRows=async(sql,values)=>(await fixture.owner.withAdminSession(session=>session.query(sql,values))).rows;

before(async()=>{
  fixture=await disposableDatabase();
  await fixture.owner.withAdminSession(session=>applyMigrations(session));
  for(const sql of applicationRoleGrants(fixture.tenantRole))await fixture.owner.withAdminSession(session=>session.query(sql));
  await fixture.owner.withAdminSession(async session=>{
    await session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region,status) VALUES($1,'Receipts A','north-america','us-east-1','us-east-1','active'),($2,'Receipts B','north-america','us-east-1','us-east-1','active')",[tenantA,tenantB]);
    await session.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,'receipts-a@example.invalid','A','x'),($2,'receipts-b@example.invalid','B','x')",[actorA,actorB]);
    await session.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'owner','active'),($4,$5,$6,'owner','active')",[randomUUID(),tenantA,actorA,randomUUID(),tenantB,actorB]);
  });
    for(const [tenant,party,designation] of [[tenantA,partyA,designationA],[tenantB,partyB,designationB]]){
      await fixture.owner.withTransaction(tenant,async session=>{
      await session.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Ada Lovelace')",[tenant,party]);
      await session.query("INSERT INTO people(tenant_id,party_id,first_name,last_name) VALUES($1,$2,'Ada','Lovelace')",[tenant,party]);
      await session.query("INSERT INTO fundraising_settings(tenant_id,base_currency) VALUES($1,'USD')",[tenant]);
      await session.query("INSERT INTO fundraising_designations(tenant_id,designation_id,name,department,account_code) VALUES($1,$2,'General fund','Development','4000')",[tenant,designation]);
      });
    }
  tenantPool=fixture.makeTenantPool();
  service=createFundraisingReceiptService({tenantPool,moduleService:{authorize:async()=>({allowed:true})}});
  for(const [tenant,actor] of [[tenantA,actorA],[tenantB,actorB]]){
    await service.approveReceiptProfile({...caller(tenant,actor,'owner'),organizationName:'Hope Foundation',address:'1 Main St',taxIdentifier:'12-3456789',signatureLabel:'Treasurer',customFooter:'',approved:true,expectedProfileVersion:0});
  }
});

after(async()=>{await fixture?.cleanup();});

test('concurrent issues draw a gapless per-tenant number series and a second tenant restarts at one',async()=>{
  const gifts=await Promise.all(Array.from({length:CONCURRENT_GIFTS},()=>seedGift(tenantA,{partyId:partyA,designationId:designationA,actor:actorA})));
  const prepared=[];
  for(const giftId of gifts)prepared.push(await prepareFor(tenantA,actorA,giftId));
  const issued=await Promise.all(prepared.map(receipt=>issueFor(tenantA,actorA,receipt)));
  const expected=Array.from({length:CONCURRENT_GIFTS},(_,index)=>`R-${String(index+1).padStart(8,'0')}`);
  assert.deepEqual(issued.map(r=>r.receiptNumber).sort(),expected,'numbers must be exactly 1..N with no gaps or repeats');
  const [counter]=await ownerRows('SELECT next_number::int AS next_number,prefix FROM fundraising_receipt_counters WHERE tenant_id=$1',[tenantA]);
  assert.deepEqual(counter,{next_number:CONCURRENT_GIFTS+1,prefix:'R-'});

  const giftB=await seedGift(tenantB,{partyId:partyB,designationId:designationB,actor:actorB});
  const first=await issueFor(tenantB,actorB,await prepareFor(tenantB,actorB,giftB));
  assert.equal(first.receiptNumber,'R-00000001','receipt numbers are unique per tenant, not globally');
  const duplicates=await ownerRows("SELECT receipt_number,count(*)::int AS n FROM fundraising_receipts WHERE status='issued' GROUP BY receipt_number HAVING count(*)>1 ORDER BY receipt_number");
  assert.deepEqual(duplicates.map(r=>r.receipt_number),['R-00000001'],'only the cross-tenant R-00000001 may repeat');
  const sameTenantNumbers=await ownerRows('SELECT receipt_number FROM fundraising_receipts WHERE tenant_id=$1 AND receipt_number IS NOT NULL ORDER BY receipt_number',[tenantB]);
  assert.deepEqual(sameTenantNumbers.map(r=>r.receipt_number),['R-00000001']);
});

test('a rolled back issue does not burn a receipt number',async()=>{
  const giftId=await seedGift(tenantB,{partyId:partyB,designationId:designationB,actor:actorB});
  const receipt=await prepareFor(tenantB,actorB,giftId);
  const [before]=await ownerRows('SELECT next_number::int AS next_number FROM fundraising_receipt_counters WHERE tenant_id=$1',[tenantB]);
  await assert.rejects(()=>service.issueReceipt({...caller(tenantB,actorB),receiptId:receipt.receiptId,expectedVersion:receipt.version,snapshotSha256:'f'.repeat(64),issueDate:ISSUE_DATE,channel:'print',printed:true,handSigned:true}),error=>error.code===PERSISTENCE_CODES.CONFLICT);
  const [after]=await ownerRows('SELECT next_number::int AS next_number FROM fundraising_receipt_counters WHERE tenant_id=$1',[tenantB]);
  assert.equal(after.next_number,before.next_number);
  const issued=await issueFor(tenantB,actorB,receipt);
  assert.equal(issued.receiptNumber,`R-${String(before.next_number).padStart(8,'0')}`);
});

test('two concurrent issues for one gift produce exactly one issued receipt and consume one number',async()=>{
  const giftId=await seedGift(tenantA,{partyId:partyA,designationId:designationA,actor:actorA});
  const one=await prepareFor(tenantA,actorA,giftId),two=await prepareFor(tenantA,actorA,giftId);
  const [before]=await ownerRows('SELECT next_number::int AS next_number FROM fundraising_receipt_counters WHERE tenant_id=$1',[tenantA]);
  const results=await Promise.allSettled([issueFor(tenantA,actorA,one),issueFor(tenantA,actorA,two)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  const loser=results.find(r=>r.status==='rejected');
  assert.equal(loser.reason.code,PERSISTENCE_CODES.CONFLICT);
  const issued=await ownerRows("SELECT receipt_id FROM fundraising_receipts WHERE tenant_id=$1 AND gift_id=$2 AND status='issued'",[tenantA,giftId]);
  assert.equal(issued.length,1);
  const [after]=await ownerRows('SELECT next_number::int AS next_number FROM fundraising_receipt_counters WHERE tenant_id=$1',[tenantA]);
  assert.equal(after.next_number,before.next_number+1,'the losing issue must not consume a number');
});

test('the partial unique index refuses a second issued receipt for a gift even when the service is bypassed',async()=>{
  const giftId=await seedGift(tenantA,{partyId:partyA,designationId:designationA,actor:actorA});
  const first=await prepareFor(tenantA,actorA,giftId),second=await prepareFor(tenantA,actorA,giftId);
  await issueFor(tenantA,actorA,first);
  await assert.rejects(
    ()=>fixture.owner.withTransaction(tenantA,session=>session.query(
      "UPDATE fundraising_receipts SET status='issued',receipt_number='R-99999999',issue_date=$3::date,issue_channel='print',printed=true,hand_signed=true,issued_by_identity_id=$4 WHERE tenant_id=$1 AND receipt_id=$2",
      [tenantA,second.receiptId,ISSUE_DATE,actorA]
    )),
    error=>error.code===PERSISTENCE_CODES.CONFLICT||error.detail?.pgCode==='23505'||error.code==='23505'
  );
  const [row]=await ownerRows('SELECT status FROM fundraising_receipts WHERE tenant_id=$1 AND receipt_id=$2',[tenantA,second.receiptId]);
  assert.equal(row.status,'prepared');
});

test('the frozen-field trigger refuses edits to the snapshot, its hash, links and an assigned number',async()=>{
  const giftId=await seedGift(tenantA,{partyId:partyA,designationId:designationA,actor:actorA});
  const prepared=await prepareFor(tenantA,actorA,giftId);
  const tamper=(receiptId,assignment,value)=>tenantPool.withTransaction(tenantA,session=>session.query(`UPDATE fundraising_receipts SET ${assignment} WHERE tenant_id=$1 AND receipt_id=$2`,[tenantA,receiptId,...(value===undefined?[]:[value])]));
  await assert.rejects(()=>tamper(prepared.receiptId,"snapshot='{}'::jsonb"));
  await assert.rejects(()=>tamper(prepared.receiptId,'snapshot_sha256=$3','e'.repeat(64)));
  await assert.rejects(()=>tamper(prepared.receiptId,'gift_id=$3',randomUUID()));
  await assert.rejects(()=>tamper(prepared.receiptId,'party_id=$3',randomUUID()));
  await assert.rejects(()=>tamper(prepared.receiptId,'prior_receipt_id=$3',randomUUID()));
  const issued=await issueFor(tenantA,actorA,prepared);
  await assert.rejects(()=>tamper(issued.receiptId,"receipt_number='R-00000999'"));
  await assert.rejects(()=>tamper(issued.receiptId,'receipt_number=NULL'));
  const [row]=await ownerRows('SELECT receipt_number,snapshot_sha256,snapshot FROM fundraising_receipts WHERE tenant_id=$1 AND receipt_id=$2',[tenantA,issued.receiptId]);
  assert.equal(row.receipt_number,issued.receiptNumber);assert.equal(row.snapshot_sha256,prepared.snapshotSha256);assert.deepEqual(row.snapshot,prepared.snapshot);
  const voided=await service.voidReceipt({...caller(tenantA,actorA),receiptId:issued.receiptId,expectedVersion:issued.version,reason:'Integration void'});
  assert.equal(voided.status,'voided');assert.equal(voided.receiptNumber,issued.receiptNumber,'void keeps the retained number');
});
