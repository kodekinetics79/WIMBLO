import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {
  PERSISTENCE_CODES,
  applicationRoleGrants,
  applyMigrations,
  createPostgresPool
} from '../../server/persistence/index.js';
import {createFundraisingReceiptService,buildReceiptSnapshot,receiptSnapshotSha256} from '../../server/production/fundraisingReceipts.js';
import {createFundraisingStatementService} from '../../server/production/fundraisingStatements.js';
import {createFundraisingReconciliationService} from '../../server/production/fundraisingReconciliation.js';
import {createAnnualReceiptService} from '../../server/production/fundraisingAnnualReceipts.js';
import {createFundraisingSummary} from '../../server/production/fundraisingSummary.js';
import {createFundraisingDocumentService} from '../../server/production/fundraisingDocuments.js';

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
const tenantC=randomUUID(),actorC=randomUUID(),partyC=randomUUID(),designationC=randomUUID();
const policyInput={jurisdictionCode:'US-CA',receiptWording:'Synthetic receipt wording for tests only.',statementWording:'Synthetic statement wording for tests only.',
  statementTitle:'Giving statement',includeReceiptedGifts:true,effectiveFrom:'2026-01-01',approvalReference:'SYNTHETIC-TEST-1',approved:true};
const approvePolicy=(tenant,actor,extra={})=>service.approveReceiptPolicy({...caller(tenant,actor,'owner'),...policyInput,expectedVersion:0,...extra});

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
async function seedGift(tenant,{partyId,designationId,actor,giftId=randomUUID(),amountCents=10000,giftDate=GIFT_DATE,giftType='cash',method='check',split=null}){
  await fixture.owner.withTransaction(tenant,async session=>{
      await session.query(
        `INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id,idempotency_key,request_sha256)
         VALUES($1,$2,$3,$4,$5,'USD',$9,$10,$6,$7,$8)`,
        [tenant,giftId,partyId,giftDate,amountCents,actor,`receipt-it-${giftId}`,'0'.repeat(64),giftType,method]
      );
      for(const [fund,part] of split??[[designationId,amountCents]])
        await session.query('INSERT INTO fundraising_gift_allocations(tenant_id,gift_id,designation_id,amount_cents,currency) VALUES($1,$2,$3,$4,\'USD\')',[tenant,giftId,fund,part]);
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
    await session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region,status) VALUES($1,'Receipts C','north-america','us-east-1','us-east-1','active')",[tenantC]);
    await session.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,'receipts-c@example.invalid','C','x')",[actorC]);
    await session.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'owner','active')",[randomUUID(),tenantC,actorC]);
  });
    for(const [tenant,party,designation] of [[tenantA,partyA,designationA],[tenantB,partyB,designationB],[tenantC,partyC,designationC]]){
      await fixture.owner.withTransaction(tenant,async session=>{
      await session.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Ada Lovelace')",[tenant,party]);
      await session.query("INSERT INTO people(tenant_id,party_id,first_name,last_name) VALUES($1,$2,'Ada','Lovelace')",[tenant,party]);
      await session.query("INSERT INTO fundraising_settings(tenant_id,base_currency) VALUES($1,'USD')",[tenant]);
      await session.query("INSERT INTO fundraising_designations(tenant_id,designation_id,name,department,account_code) VALUES($1,$2,'General fund','Development','4000')",[tenant,designation]);
      });
    }
  tenantPool=fixture.makeTenantPool();
  service=createFundraisingReceiptService({tenantPool,moduleService:{authorize:async()=>({allowed:true})}});
  for(const [tenant,actor] of [[tenantA,actorA],[tenantB,actorB],[tenantC,actorC]]){
    await service.approveReceiptProfile({...caller(tenant,actor,'owner'),organizationName:'Hope Foundation',address:'1 Main St',taxIdentifier:'12-3456789',signatureLabel:'Treasurer',customFooter:'',approved:true,expectedProfileVersion:0});
    // Tenant C starts with no policy; the policy tests approve its versions.
    if(tenant!==tenantC)await approvePolicy(tenant,actor);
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

// A receipt as an earlier release left it: no policy in the snapshot. The owner role seeds it, the way a restore does.
async function seedLegacyReceipt({status='prepared'}={}){
  const giftId=await seedGift(tenantC,{partyId:partyC,designationId:designationC,actor:actorC});
  const profile=await service.getReceiptProfile(caller(tenantC,actorC));
  const snapshot=buildReceiptSnapshot({profile,party:{partyId:partyC,displayName:'Ada Lovelace',partyType:'person'},
    gift:{giftId,partyId:partyC,giftDate:GIFT_DATE,amountCents:10000,currency:'USD',giftType:'cash',paymentMethod:'check',status:'posted',externalRef:null},
    allocations:[{designationId:designationC,amountCents:10000}],request:{giftId,profileVersion:1,noncashDescription:null,benefitsDescription:null,benefitValueCents:null,...cashExtras}});
  const receiptId=randomUUID(),hash=receiptSnapshotSha256(snapshot);
  await fixture.owner.withTransaction(tenantC,async session=>{
    await session.query(`INSERT INTO fundraising_receipts(tenant_id,receipt_id,gift_id,party_id,status,profile_version,snapshot,snapshot_sha256,monetary_cents,currency,prepared_by_identity_id,created_at)
      VALUES($1,$2,$3,$4,'prepared',1,$5::jsonb,$6,10000,'USD',$7,now())`,[tenantC,receiptId,giftId,partyC,JSON.stringify(snapshot),hash,actorC]);
    if(status==='issued')await session.query(`UPDATE fundraising_receipts SET status='issued',receipt_number='R-900',issue_date=$3::date,issue_channel='print',printed=true,hand_signed=true,issued_by_identity_id=$4,version=2 WHERE tenant_id=$1 AND receipt_id=$2`,[tenantC,receiptId,ISSUE_DATE,actorC]);
  });
  return {receiptId,giftId,snapshotSha256:hash,version:1};
}
const directIssue=receiptId=>tenantPool.withTransaction(tenantC,session=>session.query(
  `UPDATE fundraising_receipts SET status='issued',receipt_number='R-901',issue_date=$3::date,issue_channel='print',printed=true,hand_signed=true,issued_by_identity_id=$4,version=version+1 WHERE tenant_id=$1 AND receipt_id=$2`,
  [tenantC,receiptId,ISSUE_DATE,actorC]));
const policyRefusal=error=>error.code===PERSISTENCE_CODES.CONFLICT&&/policy/i.test(error.message);

test('without an approved policy nothing is prepared or issued, not even by direct SQL, and a future-dated policy is not in force',async()=>{
  const legacy=await seedLegacyReceipt(),giftId=await seedGift(tenantC,{partyId:partyC,designationId:designationC,actor:actorC});
  await assert.rejects(prepareFor(tenantC,actorC,giftId),policyRefusal);
  await assert.rejects(issueFor(tenantC,actorC,legacy),policyRefusal);
  await assert.rejects(directIssue(legacy.receiptId),policyRefusal);
  await assert.rejects(tenantPool.withTransaction(tenantC,session=>session.query(
    `INSERT INTO fundraising_receipts(tenant_id,receipt_id,gift_id,party_id,status,profile_version,snapshot,snapshot_sha256,monetary_cents,currency,receipt_number,issue_date,issue_channel,printed,hand_signed,issued_by_identity_id,prepared_by_identity_id,created_at)
     SELECT tenant_id,$3,gift_id,party_id,'issued',profile_version,snapshot,snapshot_sha256,monetary_cents,currency,'R-902',$4::date,'print',true,true,prepared_by_identity_id,prepared_by_identity_id,now()
     FROM fundraising_receipts WHERE tenant_id=$1 AND receipt_id=$2`,[tenantC,legacy.receiptId,randomUUID(),ISSUE_DATE])),policyRefusal);
  await assert.rejects(service.approveReceiptPolicy({...caller(tenantC,actorC,'admin'),...policyInput,expectedVersion:0}),{code:PERSISTENCE_CODES.ISOLATION});
  await approvePolicy(tenantC,actorC,{effectiveFrom:'2999-01-01'});
  const future=await service.getReceiptPolicy(caller(tenantC,actorC,'viewer'));
  assert.equal(future.policy,null);
  assert.deepEqual(future.history.map(item=>item.policyVersion),[1]);
  await assert.rejects(prepareFor(tenantC,actorC,giftId),policyRefusal);
  await assert.rejects(directIssue(legacy.receiptId),policyRefusal);
  await assert.rejects(approvePolicy(tenantC,actorC),{code:PERSISTENCE_CODES.CONFLICT});
});

test('the policy in force is bound into the receipt, an older policy no longer issues, and older issued receipts stay readable',async()=>{
  const old=await seedLegacyReceipt({status:'issued'});
  const second=await approvePolicy(tenantC,actorC,{expectedVersion:1,receiptWording:'Second wording.'});
  assert.equal(second.policyVersion,2);
  const giftId=await seedGift(tenantC,{partyId:partyC,designationId:designationC,actor:actorC});
  const stale=await prepareFor(tenantC,actorC,giftId);
  assert.equal(stale.snapshot.policy.version,2);
  assert.equal(stale.snapshot.policy.wording,'Second wording.');
  await approvePolicy(tenantC,actorC,{expectedVersion:2,receiptWording:'Third wording.'});
  await assert.rejects(issueFor(tenantC,actorC,stale),policyRefusal);
  await assert.rejects(directIssue(stale.receiptId),policyRefusal);
  const fresh=await prepareFor(tenantC,actorC,giftId),issued=await issueFor(tenantC,actorC,fresh);
  assert.equal(issued.status,'issued');
  assert.equal(issued.snapshot.policy.version,3);
  const read=await service.getReceipt({...caller(tenantC,actorC),receiptId:old.receiptId});
  assert.equal(read.status,'issued');
  assert.equal(read.snapshot.policy,undefined);
  assert.equal((await service.voidReceipt({...caller(tenantC,actorC),receiptId:old.receiptId,expectedVersion:2,reason:'Test void'})).status,'voided');
});

test('policy rows stay inside their tenant and the application role cannot change them',async()=>{
  const count=(tenant,of)=>tenantPool.withTenantSession(tenant,session=>session.query('SELECT count(*)::int AS n FROM fundraising_receipt_policies WHERE tenant_id=$1',[of])).then(result=>result.rows[0].n);
  assert.equal(await count(tenantA,tenantA),1);
  assert.equal(await count(tenantC,tenantA),0);
  await assert.rejects(tenantPool.withTransaction(tenantC,session=>session.query(
    `INSERT INTO fundraising_receipt_policies(tenant_id,policy_version,jurisdiction_code,receipt_wording,statement_wording,statement_title,include_receipted_gifts,effective_from,approval_reference,approved_by_identity_id,approved_at)
     VALUES($1,9,'US','x','x','x',true,current_date,'x',$2,now())`,[tenantA,actorA])),{code:PERSISTENCE_CODES.ISOLATION});
  const change='UPDATE fundraising_receipt_policies SET receipt_wording=$1';
  await assert.rejects(tenantPool.withTransaction(tenantA,session=>session.query(change,['changed'])),{code:PERSISTENCE_CODES.ISOLATION});
  await assert.rejects(fixture.owner.withTransaction(tenantA,session=>session.query(change,['changed'])),/append-only/);
});

// ---- giving statements (migration 79) -------------------------------------------------------------------------------
const statements=()=>createFundraisingStatementService({tenantPool,moduleService:{authorize:async()=>({allowed:true})}});
// Each scenario gets its own donor, so gifts from other tests never change its totals.
async function newDonor(tenant){
  const partyId=randomUUID();
  await fixture.owner.withTransaction(tenant,async session=>{
    await session.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Grace Hopper')",[tenant,partyId]);
    await session.query("INSERT INTO people(tenant_id,party_id,first_name,last_name) VALUES($1,$2,'Grace','Hopper')",[tenant,partyId]);
  });
  return partyId;
}
const gift=(partyId,extra={})=>seedGift(tenantA,{partyId,designationId:designationA,actor:actorA,...extra});
const wantedFor=(partyId,extra={})=>({...caller(tenantA,actorA,'owner'),partyId,basis:'calendar',year:2026,...extra});
const issueStatement=(wanted,previewSha256,requestId=randomUUID())=>statements().issueStatement({...wanted,previewSha256,requestId});
const conflictSaying=message=>({code:PERSISTENCE_CODES.CONFLICT,message});

test('concurrent issues leave one statement, a repeated request replays it and a reused request id is refused',async()=>{
  const partyId=await newDonor(tenantA);
  await gift(partyId,{amountCents:2501});await gift(partyId,{amountCents:1});
  const wanted=wantedFor(partyId),preview=await statements().previewStatement(wanted);
  assert.deepEqual(preview.blockers,[]);
  assert.equal(preview.snapshot.cashCents,2502);
  const requests=Array.from({length:6},()=>randomUUID());
  const results=await Promise.allSettled(requests.map(id=>issueStatement(wanted,preview.previewSha256,id)));
  const won=results.map((result,index)=>({result,id:requests[index]})).filter(item=>item.result.status==='fulfilled');
  assert.equal(won.length,1);
  for(const lost of results.filter(result=>result.status==='rejected')){
    assert.equal(lost.reason.code,PERSISTENCE_CODES.CONFLICT);
    assert.match(lost.reason.message,/already issued/);
  }
  const statement=won[0].result.value.statement;
  assert.equal(won[0].result.value.replayed,false);
  const again=await issueStatement(wanted,preview.previewSha256,won[0].id);
  assert.equal(again.replayed,true);
  assert.equal(again.statement.statementId,statement.statementId);
  await assert.rejects(()=>issueStatement(wantedFor(partyId,{year:2025}),preview.previewSha256,won[0].id),conflictSaying(/already used/));
  const [stored]=await ownerRows('SELECT count(*)::int AS n,max(cash_cents)::int AS cents FROM fundraising_giving_statements WHERE tenant_id=$1 AND party_id=$2',[tenantA,partyId]);
  assert.deepEqual(stored,{n:1,cents:2502});
  const [lines]=await ownerRows('SELECT count(*)::int AS n,sum(amount_cents)::int AS cents FROM fundraising_giving_statement_gifts WHERE statement_id=$1',[statement.statementId]);
  assert.deepEqual(lines,{n:2,cents:2502});
  const events=await ownerRows("SELECT action,details FROM fundraising_events WHERE target_type='statement' AND target_id=$1",[statement.statementId]);
  assert.deepEqual(events.map(event=>event.action),['statement.issued']);
  const [policyEvent]=await ownerRows("SELECT count(*)::int AS n FROM fundraising_events WHERE tenant_id=$1 AND action='receipt_policy.approved'",[tenantA]);
  assert.ok(policyEvent.n>=1,'policy approval is recorded');
  assert.equal(/Grace|2502/.test(JSON.stringify(events[0].details)),false,'audit details carry no names or amounts');
});

test('a changed gift blocks the issue, and a later refund marks the statement out of date until it is reissued',async()=>{
  const partyId=await newDonor(tenantA),wanted=wantedFor(partyId);
  const first=await gift(partyId,{amountCents:5000});
  const before=await statements().previewStatement(wanted);
  const added=await gift(partyId,{amountCents:700});
  await assert.rejects(()=>issueStatement(wanted,before.previewSha256),conflictSaying(/Preview the statement again/));
  const preview=await statements().previewStatement(wanted);
  const {statement}=await issueStatement(wanted,preview.previewSha256);
  const read=id=>statements().getStatement({...caller(tenantA,actorA,'viewer'),statementId:id});
  assert.equal((await read(statement.statementId)).stale,false);
  await fixture.owner.withTransaction(tenantA,session=>session.query(
    "UPDATE fundraising_gifts SET status='refunded',refund_date='2026-02-01',status_changed_at=now(),status_reason='Synthetic refund',version=2 WHERE tenant_id=$1 AND gift_id=$2",[tenantA,added]));
  const stale=await read(statement.statementId);
  assert.equal(stale.stale,true);
  assert.equal(stale.statement.cashCents,5700,'the issued statement never changes');

  const corrected=await statements().previewStatement(wanted);
  assert.deepEqual(corrected.blockers.map(blocker=>blocker.code),['ALREADY_ISSUED']);
  const replacement=await statements().reissueStatement({...wanted,statementId:statement.statementId,requestId:randomUUID(),previewSha256:corrected.previewSha256,reasonCode:'gift_changed'});
  assert.equal(replacement.statement.priorStatementId,statement.statementId);
  assert.equal(replacement.statement.cashCents,5000);
  assert.equal((await read(replacement.statement.statementId)).stale,false);
  const old=await read(statement.statementId);
  assert.equal(old.statement.status,'voided');
  assert.equal(old.statement.voidReasonCode,'gift_changed');
  assert.equal(old.stale,false);
  const history=await ownerRows("SELECT action FROM fundraising_events WHERE target_type='statement' AND target_id=ANY($1::uuid[])",[[statement.statementId,replacement.statement.statementId]]);
  assert.deepEqual(history.map(event=>event.action).sort(),['statement.issued','statement.reissued']);
  await statements().voidStatement({...wanted,statementId:replacement.statement.statementId,reasonCode:'other'});
  const [voidEvent]=await ownerRows("SELECT count(*)::int AS n FROM fundraising_events WHERE target_id=$1 AND action='statement.voided'",[replacement.statement.statementId]);
  assert.equal(voidEvent.n,1);
  await assert.rejects(()=>statements().voidStatement({...wanted,statementId:statement.statementId,reasonCode:'other'}),conflictSaying(/already voided/));
  assert.ok(first);
});

test('a fiscal statement follows the reviewed fiscal assignment and goes out of date when it moves',async()=>{
  const partyId=await newDonor(tenantA),wanted=wantedFor(partyId,{basis:'fiscal',year:2025});
  // 15 January 2026 falls in the fiscal year that began in July 2025.
  const moved=await gift(partyId,{amountCents:900});await gift(partyId,{amountCents:100});
  const preview=await statements().previewStatement(wanted);
  assert.deepEqual(preview.snapshot.period,{start:'2025-07-01',end:'2026-06-30',label:'2025–2026'});
  assert.equal(preview.snapshot.cashCents,1000);
  const {statement}=await issueStatement(wanted,preview.previewSha256);
  await fixture.owner.withTransaction(tenantA,session=>session.query(
    `INSERT INTO fundraising_fiscal_assignments(tenant_id,assignment_id,gift_id,assignment_version,fiscal_start_year,fiscal_start_month,reason,assigned_by_identity_id)
     VALUES($1,$2,$3,1,2026,7,'Synthetic reassignment',$4)`,[tenantA,randomUUID(),moved,actorA]));
  assert.equal((await statements().getStatement({...wanted,statementId:statement.statementId})).stale,true);
  assert.equal((await statements().previewStatement(wantedFor(partyId,{basis:'fiscal',year:2026}))).snapshot.cashCents,900);
});

test('roles, tenants, merges and direct SQL cannot get round an issued statement',async()=>{
  const partyId=await newDonor(tenantA),wanted=wantedFor(partyId),other=await newDonor(tenantA);
  const mine=await gift(partyId,{amountCents:300}),theirs=await gift(other,{amountCents:300});
  const preview=await statements().previewStatement(wanted);
  await assert.rejects(()=>issueStatement({...wanted,actorRole:'viewer'},preview.previewSha256),{code:PERSISTENCE_CODES.ISOLATION});
  const review=(source,target)=>tenantPool.withTransaction(tenantA,async session=>{
    await session.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actorA]);
    return (await session.query('SELECT public.wimblo_crm_merge_review($1,$2) AS review',[source,target])).rows[0].review;
  });
  const {statement}=await issueStatement(wanted,preview.previewSha256);
  await assert.rejects(()=>statements().getStatement({...caller(tenantB,actorB,'owner'),statementId:statement.statementId}),{code:PERSISTENCE_CODES.NOT_FOUND});
  assert.deepEqual((await statements().listStatements({...caller(tenantB,actorB,'owner')})).statements,[]);
  assert.deepEqual((await statements().listStatements({...caller(tenantA,actorA,'viewer'),partyId})).statements.map(item=>item.statementId),[statement.statementId]);
  const visible=await tenantPool.withTenantSession(tenantB,session=>session.query('SELECT count(*)::int AS n FROM fundraising_giving_statement_gifts'));
  assert.equal(visible.rows[0].n,0);

  const direct=(sql,values)=>tenantPool.withTransaction(tenantA,session=>session.query(sql,values));
  for(const change of ['cash_cents=1','snapshot_sha256=repeat(\'0\',64)',"status='issued'"])
    await assert.rejects(()=>direct(`UPDATE fundraising_giving_statements SET ${change} WHERE tenant_id=$1 AND statement_id=$2`,[tenantA,statement.statementId]),change);
  await assert.rejects(()=>direct("INSERT INTO fundraising_giving_statement_gifts(tenant_id,statement_id,gift_id,amount_cents,currency) VALUES($1,$2,$3,300,'USD')",[tenantA,statement.statementId,theirs]),'another donor gift');
  // A statement keeps naming its donor even after the gift is corrected to someone else, so that donor cannot be merged away.
  await fixture.owner.withTransaction(tenantA,async session=>{
    await session.query("INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state) VALUES($1,'core','enabled') ON CONFLICT (tenant_id,module_key) DO UPDATE SET state='enabled'",[tenantA]);
    await session.query('UPDATE fundraising_gifts SET party_id=$3,version=version+1 WHERE tenant_id=$1 AND gift_id=$2',[tenantA,mine,other]);
  });
  const spare=await newDonor(tenantA),another=await newDonor(tenantA);
  await fixture.owner.withTransaction(tenantA,async session=>{
    for(const id of [partyId,spare,another]) await session.query("INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,party_id) VALUES($1,$2,'party',$2) ON CONFLICT DO NOTHING",[tenantA,id]);
  });
  assert.equal((await review(spare,another)).eligible,true,'donors without history can be merged');
  assert.equal((await review(partyId,spare)).eligible,false,'a donor with a statement cannot be merged');
  const definitions=await ownerRows("SELECT bool_and(strpos(pg_get_functiondef(oid),'fundraising_giving_statements')>0) AS all_refer FROM pg_proc WHERE proname IN ('wimblo_crm_merge_review','wimblo_crm_import_assert_party_reversible','wimblo_crm_merge_validate_restore')");
  assert.equal(definitions[0].all_refer,true,'merge review, import reversal and restore validation all know about statements');

  // Without an approved policy the preview says so, nothing can be issued, and direct SQL is refused too.
  const bare=randomUUID(),bareActor=randomUUID();
  await fixture.owner.withAdminSession(async session=>{
    await session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region,status) VALUES($1,'Receipts D','north-america','us-east-1','us-east-1','active')",[bare]);
    await session.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,'receipts-d@example.invalid','D','x')",[bareActor]);
    await session.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'owner','active')",[randomUUID(),bare,bareActor]);
  });
  const barePartyId=await newDonor(bare),bareWanted={...caller(bare,bareActor,'owner'),partyId:barePartyId,basis:'calendar',year:2026};
  const blocked=await statements().previewStatement(bareWanted);
  assert.deepEqual(blocked.blockers.map(blocker=>blocker.code),['NO_POLICY','NO_PROFILE']);
  assert.equal(blocked.snapshot,null);
  await assert.rejects(()=>issueStatement(bareWanted,'0'.repeat(64)),conflictSaying(/approved a receipt policy|approve a receipt policy/));
  await assert.rejects(()=>tenantPool.withTransaction(bare,session=>session.query(
    `INSERT INTO fundraising_giving_statements(tenant_id,statement_id,party_id,basis,year,fiscal_start_month,currency,policy_version,profile_version,snapshot,snapshot_sha256,gifts_sha256,cash_cents,gift_count,request_id,request_sha256,issued_by_identity_id,issued_at)
     VALUES($1,$2,$3,'calendar',2026,7,'USD',1,1,'{}',repeat('0',64),repeat('0',64),0,1,$4,repeat('0',64),$5,now())`,[bare,randomUUID(),barePartyId,randomUUID(),bareActor])),{code:PERSISTENCE_CODES.CONFLICT,message:/approved receipt policy in force/});
});

// Reconciliation uses 2019 gifts only, so the other tests' gifts never enter its totals.
const allow={authorize:async()=>({allowed:true})};
const reconcile=(extra={})=>createFundraisingReconciliationService({tenantPool,moduleService:allow}).exportReconciliation({...caller(tenantA,actorA,'owner'),basis:'calendar',year:2019,...extra});
const csvRows=csv=>{const [header,...lines]=csv.trimEnd().split('\r\n'),names=header.split(',');return lines.map(line=>Object.fromEntries(line.split(',').map((value,index)=>[names[index],value])));};
const sum=(rows,test)=>rows.filter(test).reduce((total,row)=>total+Number(row.amount_cents),0);

test('reconciliation matches the giving summary to the cent, repeats byte for byte and reports a receipt on an unposted gift, a differing receipt amount and an out-of-date statement',async()=>{
  const partyId=await newDonor(tenantA),old={giftDate:'2019-03-15'};
  const receipted=await gift(partyId,{...old,amountCents:1001});
  await gift(partyId,{...old,amountCents:2002,giftType:'employee_giving',method:'payroll'});
  const plain=await gift(partyId,{...old,giftDate:'2019-09-01',amountCents:303});
  await gift(partyId,{...old,amountCents:5000,giftType:'in_kind',method:'in_kind'});
  await gift(partyId,{...old,amountCents:70,giftType:'fee_payment'});
  const refunded=await gift(partyId,{...old,amountCents:9999});
  await fixture.owner.withTransaction(tenantA,session=>session.query(
    "UPDATE fundraising_gifts SET status='refunded',refund_date='2019-04-01',status_changed_at=now(),status_reason='Synthetic refund',version=2 WHERE tenant_id=$1 AND gift_id=$2",[tenantA,refunded]));
  const issuedReceipt=await issueFor(tenantA,actorA,await prepareFor(tenantA,actorA,receipted));
  const annual=createAnnualReceiptService({tenantPool,moduleService:allow});
  const prepared=await annual.prepareAnnualReceipt({...caller(tenantA,actorA),partyId,calendarYear:2019,currency:'USD',profileVersion:1});
  await annual.issueAnnualReceipt({...caller(tenantA,actorA),annualReceiptId:prepared.annualReceiptId,expectedVersion:prepared.version,preparationDigest:prepared.snapshotSha256,issueDate:ISSUE_DATE,channel:'print',printed:true,handSigned:true});

  const first=await reconcile();
  assert.equal(first.manifest.status,'matched',JSON.stringify(first.manifest.exceptions));
  assert.deepEqual(first.manifest.totals,{giftCount:5,postedCashCents:3306,individuallyReceiptedCents:1001,annuallyReceiptedCents:2002,unreceiptedCents:303,inKindCents:5000,feeCents:70});
  const summary=await createFundraisingSummary({tenantPool,moduleService:allow}).summarize({tenantId:tenantA,actorRole:'owner',groupBy:'month',from:'2019-01-01',to:'2019-12-31'});
  assert.equal(summary.totals.cashCents,first.manifest.totals.postedCashCents);
  assert.equal(summary.totals.noncashCents,first.manifest.totals.inKindCents);
  const rows=csvRows(first.csv);
  assert.equal(sum(rows,row=>row.counted_as==='posted_cash'),3306);
  assert.equal(rows.length,first.manifest.rowCount);
  assert.equal(rows.find(row=>row.gift_id===receipted).receipt_number,issuedReceipt.receiptNumber);
  assert.ok(!rows.some(row=>row.gift_id===refunded),'a refunded gift without a receipt is not listed');
  assert.ok(first.csv.includes(partyId)&&!first.csv.includes('Hopper'),'party ids, never names');
  const again=await reconcile();
  assert.equal(again.csv,first.csv);assert.equal(again.manifest.csvSha256,first.manifest.csvSha256);

  const september=await reconcile({month:9});
  assert.equal(september.manifest.totals.postedCashCents,303);
  assert.deepEqual(csvRows(september.csv).map(row=>row.gift_id),[plain]);

  // A reviewed fiscal assignment moves a gift between fiscal years, as it does in the giving summary.
  await fixture.owner.withTransaction(tenantA,session=>session.query(
    `INSERT INTO fundraising_fiscal_assignments(tenant_id,assignment_id,gift_id,assignment_version,fiscal_start_year,fiscal_start_month,reason,assigned_by_identity_id)
     VALUES($1,$2,$3,1,2017,1,'Synthetic override',$4)`,[tenantA,randomUUID(),plain,actorA]));
  assert.equal((await reconcile({basis:'fiscal',year:2017})).manifest.totals.postedCashCents,303);

  // Every export is one snapshot: rows and totals agree while gifts are being posted.
  const [exports]=await Promise.all([Promise.all(Array.from({length:5},()=>reconcile())),Promise.all(Array.from({length:5},()=>gift(partyId,{...old,amountCents:11})))]);
  for(const item of exports)assert.equal(sum(csvRows(item.csv),row=>row.counted_as==='posted_cash'),item.manifest.totals.postedCashCents);

  const preview=await statements().previewStatement(wantedFor(partyId,{year:2019}));
  const {statement}=await issueStatement(wantedFor(partyId,{year:2019}),preview.previewSha256);
  await gift(partyId,{...old,amountCents:1});
  // The database locks a receipted gift, so a mismatch can only arrive as data, as from a damaged restore: the owner role
  // copies an issued receipt onto the refunded gift.
  await fixture.owner.withTransaction(tenantA,session=>session.query(
    `INSERT INTO fundraising_receipts(tenant_id,receipt_id,gift_id,party_id,status,receipt_number,profile_version,snapshot,snapshot_sha256,monetary_cents,currency,
       issue_date,issue_channel,printed,hand_signed,prepared_by_identity_id,issued_by_identity_id,version,created_at)
     SELECT tenant_id,$3,$4,party_id,status,'R-99999998',profile_version,snapshot,snapshot_sha256,monetary_cents,currency,
       issue_date,issue_channel,printed,hand_signed,prepared_by_identity_id,issued_by_identity_id,version,created_at
     FROM fundraising_receipts WHERE tenant_id=$1 AND receipt_id=$2`,[tenantA,issuedReceipt.receiptId,randomUUID(),refunded]));
  const broken=await reconcile();
  assert.equal(broken.manifest.status,'exceptions');
  assert.deepEqual(broken.manifest.exceptions.map(item=>[item.code,item.giftId??item.statementId]).sort(),[['receipt_amount_differs',refunded],['receipt_on_unposted_gift',refunded],['statement_out_of_date',statement.statementId]]);
  const flagged=csvRows(broken.csv);
  assert.equal(flagged.find(row=>row.gift_id===refunded).counted_as,'not_counted');
  assert.equal(flagged.find(row=>row.gift_id===refunded).exception,'receipt_on_unposted_gift;receipt_amount_differs');
  assert.equal(flagged.find(row=>row.statement_id===statement.statementId).exception,'statement_out_of_date');

  for(const role of ['staff','viewer'])await assert.rejects(()=>reconcile({actorRole:role}),{code:PERSISTENCE_CODES.ISOLATION});
  const otherTenant=await createFundraisingReconciliationService({tenantPool,moduleService:allow}).exportReconciliation({...caller(tenantB,actorB,'owner'),basis:'calendar',year:2019});
  assert.equal(otherTenant.manifest.rowCount,0);
});

// One donor's year with every kind of money the module has to keep apart (W03 acceptance rule 1). Its gifts are dated 2018; one is
// moved into fiscal 2016-2017 (July to June), so no other test may date a gift between July 2016 and June 2017.
test('a mixed year reconciles to the cent across gifts, both kinds of receipt, the statement and the giving summary',async()=>{
  const partyId=await newDonor(tenantA),old={giftDate:'2018-03-15'},second=randomUUID();
  await fixture.owner.withTransaction(tenantA,session=>session.query(
    "INSERT INTO fundraising_designations(tenant_id,designation_id,name,department,account_code) VALUES($1,$2,'Library fund','Development','4010')",[tenantA,second]));
  const receipted=await gift(partyId,{...old,amountCents:1001});
  const split=await gift(partyId,{...old,amountCents:4000,split:[[designationA,2500],[second,1500]]});
  await gift(partyId,{...old,amountCents:2002,giftType:'employee_giving',method:'payroll'});
  await gift(partyId,{...old,amountCents:5000,giftType:'in_kind',method:'in_kind'});
  await gift(partyId,{...old,amountCents:70,giftType:'fee_payment'});
  const refunded=await gift(partyId,{...old,amountCents:9999});
  await fixture.owner.withTransaction(tenantA,session=>session.query(
    "UPDATE fundraising_gifts SET status='refunded',refund_date='2018-04-01',status_changed_at=now(),status_reason='Synthetic refund',version=2 WHERE tenant_id=$1 AND gift_id=$2",[tenantA,refunded]));
  const voided=await gift(partyId,{...old,amountCents:8888});
  await fixture.owner.withTransaction(tenantA,session=>session.query(
    "UPDATE fundraising_gifts SET status='voided',status_changed_at=now(),status_reason='Synthetic void',version=2 WHERE tenant_id=$1 AND gift_id=$2",[tenantA,voided]));
  const moved=await gift(partyId,{giftDate:'2018-09-01',amountCents:303});
  await fixture.owner.withTransaction(tenantA,session=>session.query(
    `INSERT INTO fundraising_fiscal_assignments(tenant_id,assignment_id,gift_id,assignment_version,fiscal_start_year,fiscal_start_month,reason,assigned_by_identity_id)
     VALUES($1,$2,$3,1,2016,7,'Synthetic override',$4)`,[tenantA,randomUUID(),moved,actorA]));
  // Receipt history: an individual receipt that was voided and replaced, and an annual employee receipt.
  const first=await issueFor(tenantA,actorA,await prepareFor(tenantA,actorA,receipted));
  await service.voidReceipt({...caller(tenantA,actorA),receiptId:first.receiptId,expectedVersion:first.version,reason:'Synthetic correction'});
  const replacement=await issueFor(tenantA,actorA,await service.reissueReceipt({...caller(tenantA,actorA),receiptId:first.receiptId,reason:'Synthetic replacement',profileVersion:1,...cashExtras}));
  const annual=createAnnualReceiptService({tenantPool,moduleService:allow});
  const prepared=await annual.prepareAnnualReceipt({...caller(tenantA,actorA),partyId,calendarYear:2018,currency:'USD',profileVersion:1});
  await annual.issueAnnualReceipt({...caller(tenantA,actorA),annualReceiptId:prepared.annualReceiptId,expectedVersion:prepared.version,preparationDigest:prepared.snapshotSha256,issueDate:ISSUE_DATE,channel:'print',printed:true,handSigned:true});

  const wanted=wantedFor(partyId,{year:2018});
  const preview=await statements().previewStatement(wanted);
  const {statement}=await issueStatement(wanted,preview.previewSha256);

  const calendar=await reconcile({year:2018});
  assert.equal(calendar.manifest.status,'matched',JSON.stringify(calendar.manifest.exceptions));
  assert.deepEqual(calendar.manifest.totals,{giftCount:6,postedCashCents:7306,individuallyReceiptedCents:1001,annuallyReceiptedCents:2002,unreceiptedCents:4303,inKindCents:5000,feeCents:70});
  const rows=csvRows(calendar.csv);
  assert.deepEqual(rows.filter(row=>row.gift_id===split).map(row=>row.amount_cents),['4000'],'a split gift is one row, counted once');
  assert.equal(rows.find(row=>row.gift_id===receipted).receipt_number,replacement.receiptNumber,'the replacement, not the voided receipt');
  assert.equal(rows.filter(row=>row.gift_id===voided||row.gift_id===refunded).length,0,'voided and refunded gifts are not listed');
  assert.equal(statement.cashCents,calendar.manifest.totals.postedCashCents,'statement cash');
  assert.equal(statement.snapshot.lines.filter(line=>line.giftId===voided||line.giftId===refunded).length,0,'nor on the statement');
  assert.equal(statement.snapshot.lines.filter(line=>line.giftId===split).length,1);
  assert.equal(statement.snapshot.lines.find(line=>line.giftId===split).allocations.length,2);

  const summary=createFundraisingSummary({tenantPool,moduleService:allow});
  const summarized=(groupBy,extra={})=>summary.summarize({tenantId:tenantA,actorRole:'owner',groupBy,from:'2018-01-01',to:'2018-12-31',...extra});
  const byMonth=await summarized('month');
  assert.deepEqual([byMonth.totals.cashCents,byMonth.totals.noncashCents],[7306,5000]);
  const funds=(await summarized('designation')).rows;
  assert.equal(funds.reduce((total,fund)=>total+fund.cashCents,0),7306,'split parts add up to the cash total');
  assert.equal(funds.find(group=>group.key===second).cashCents,1500);
  // The reviewed fiscal assignment moves the gift in both places.
  const fiscal=await reconcile({basis:'fiscal',year:2016});
  assert.equal(fiscal.manifest.totals.postedCashCents,303);
  assert.equal((await summarized('fiscal_year',{from:undefined,to:undefined})).rows.find(row=>row.key==='2016–2017').cashCents,303);
  assert.equal((await reconcile({year:2018})).manifest.csvSha256,calendar.manifest.csvSha256);
});

test('a gift committed while the export is being read never splits its rows from its totals',async()=>{
  const partyId=await newDonor(tenantA);
  await gift(partyId,{giftDate:'2012-05-01',amountCents:500});
  let posted=0;
  // Posts a gift, committed, right after the export has read its gift rows and before it asks for the database total.
  const interrupting={...tenantPool,withTransaction:(tenant,work,options)=>tenantPool.withTransaction(tenant,session=>work({...session,query:async(sql,values)=>{
    const result=await session.query(sql,values);
    if(!posted&&sql.includes('own.receipt_number AS own_number')){posted++;await gift(partyId,{giftDate:'2012-05-02',amountCents:11});}
    return result;
  }}),options)};
  const during=await createFundraisingReconciliationService({tenantPool:interrupting,moduleService:allow}).exportReconciliation({...caller(tenantA,actorA,'owner'),basis:'calendar',year:2012});
  assert.equal(posted,1);
  assert.equal(during.manifest.status,'matched',JSON.stringify(during.manifest.exceptions));
  assert.equal(during.manifest.totals.postedCashCents,500);
  assert.equal(sum(csvRows(during.csv),row=>row.counted_as==='posted_cash'),500);
  assert.equal((await reconcile({year:2012})).manifest.totals.postedCashCents,511);
});

test('a statement is refused for a donor with nothing to list, a merged donor or too many gifts',async()=>{
  const wanted=partyId=>wantedFor(partyId,{year:2014});
  const preview=partyId=>statements().previewStatement(wanted(partyId));
  const codes=async partyId=>(await preview(partyId)).blockers.map(blocker=>blocker.code);
  // Each attempt sends the hash of a real preview, so only the named blocker can be what refuses it.
  const refused=(partyId,previewSha256,message)=>{
    assert.match(previewSha256,/^[0-9a-f]{64}$/);
    return assert.rejects(()=>issueStatement(wanted(partyId),previewSha256),conflictSaying(message));
  };
  const empty=await newDonor(tenantA);
  assert.deepEqual(await codes(empty),['NO_ELIGIBLE_GIFTS']);
  await refused(empty,(await preview(empty)).previewSha256,'There are no posted gifts to list for this year.');

  const merged=await newDonor(tenantA);
  await gift(merged,{giftDate:'2014-03-01',amountCents:100});
  const beforeMerge=(await preview(merged)).previewSha256;
  // A real merge needs a reviewed lineage; the disposable database forces the status the statement service reads.
  await fixture.owner.withTransaction(tenantA,async session=>{
    await session.query('ALTER TABLE parties DISABLE TRIGGER USER');
    await session.query("UPDATE parties SET status='merged' WHERE tenant_id=$1 AND party_id=$2",[tenantA,merged]);
    await session.query('ALTER TABLE parties ENABLE TRIGGER USER');
  });
  assert.deepEqual(await codes(merged),['PARTY_MERGED']);
  await refused(merged,beforeMerge,'This donor record was merged. Select the surviving record.');

  const busy=await newDonor(tenantA);
  const many=(from,to)=>fixture.owner.withTransaction(tenantA,async session=>{
    const {rows}=await session.query(
      `INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id,idempotency_key,request_sha256)
       SELECT $1,gen_random_uuid(),$2,'2014-03-01',1,'USD','cash','check',$3,'receipt-it-many-'||n,repeat('0',64) FROM generate_series($4::int,$5::int) n RETURNING gift_id`,[tenantA,busy,actorA,from,to]);
    await session.query(
      `INSERT INTO fundraising_gift_allocations(tenant_id,gift_id,designation_id,amount_cents,currency)
       SELECT $1,gift_id,$2,1,'USD' FROM unnest($3::uuid[]) AS added(gift_id)`,[tenantA,designationA,rows.map(row=>row.gift_id)]);
  });
  await many(1,2000);
  const atTheLimit=await preview(busy);
  assert.deepEqual(atTheLimit.blockers,[]);
  await many(2001,2001);
  assert.deepEqual(await codes(busy),['TOO_MANY_GIFTS']);
  await refused(busy,atTheLimit.previewSha256,'This donor has too many gifts in this year for one statement.');
  assert.equal((await ownerRows('SELECT count(*)::int AS n FROM fundraising_giving_statements WHERE party_id=ANY($1::uuid[])',[[empty,merged,busy]]))[0].n,0);
});

test('the statement list gives 25 at a time and continues from its cursor',async()=>{
  for(let n=0;n<26;n++){
    const partyId=await newDonor(tenantB);
    await seedGift(tenantB,{partyId,designationId:designationB,actor:actorB,giftDate:'2013-03-01',amountCents:100});
    const wanted={...caller(tenantB,actorB,'owner'),partyId,basis:'calendar',year:2013};
    await issueStatement(wanted,(await statements().previewStatement(wanted)).previewSha256);
  }
  const list=extra=>statements().listStatements({...caller(tenantB,actorB,'viewer'),year:2013,status:'issued',...extra});
  const first=await list({}),second=await list({cursor:first.nextCursor});
  assert.deepEqual([first.statements.length,second.statements.length,second.nextCursor],[25,1,null]);
  assert.equal(new Set([...first.statements,...second.statements].map(item=>item.statementId)).size,26);
});

// ---- stored PDF files (migration 80) --------------------------------------------------------------------------------
const documents=()=>createFundraisingDocumentService({tenantPool,moduleService:{authorize:async()=>({allowed:true})}});
const download=(kind,documentId,extra={})=>documents().downloadPdf({...caller(tenantA,actorA),kind,documentId,...extra});
const storedFiles=documentId=>ownerRows('SELECT content_sha256,size_bytes,snapshot_sha256,renderer_version FROM fundraising_document_files WHERE document_id=$1',[documentId]);

test('the first PDF of an issued receipt is stored once and every later download returns those bytes',async()=>{
  const partyId=await newDonor(tenantA),giftId=await gift(partyId,{amountCents:1234});
  const prepared=await prepareFor(tenantA,actorA,giftId);
  await assert.rejects(()=>download('receipt',prepared.receiptId),conflictSaying(/issued/));
  const issued=await issueFor(tenantA,actorA,prepared);
  // Concurrent first downloads: one stored file, one hash.
  const first=await Promise.all(Array.from({length:6},()=>download('receipt',issued.receiptId)));
  assert.equal(new Set(first.map(file=>file.contentSha256)).size,1);
  assert.ok(first.every(file=>file.content.equals(first[0].content)));
  assert.equal(first[0].content.subarray(0,5).toString(),'%PDF-');
  assert.equal(first[0].contentSha256,createHash('sha256').update(first[0].content).digest('hex'));
  assert.equal(first[0].filename,`receipt-${issued.receiptNumber}.pdf`);
  const [stored,...others]=await storedFiles(issued.receiptId);
  assert.deepEqual([others.length,stored.content_sha256,Number(stored.size_bytes),stored.snapshot_sha256],[0,first[0].contentSha256,first[0].content.length,issued.snapshotSha256]);
  const events=await ownerRows("SELECT action,target_type,details FROM fundraising_events WHERE target_id=$1 AND action='document.pdf_downloaded'",[issued.receiptId]);
  assert.equal(events.length,6);
  assert.deepEqual(events[0].details,{documentKind:'receipt',contentSha256:first[0].contentSha256,rendererVersion:stored.renderer_version});
  await assert.rejects(()=>download('receipt',issued.receiptId,{actorRole:'viewer'}),{code:PERSISTENCE_CODES.ISOLATION});
  await assert.rejects(()=>documents().downloadPdf({...caller(tenantB,actorB,'owner'),kind:'receipt',documentId:issued.receiptId}),{code:PERSISTENCE_CODES.NOT_FOUND});
  await service.voidReceipt({...caller(tenantA,actorA),receiptId:issued.receiptId,expectedVersion:issued.version,reason:'Synthetic void'});
  await assert.rejects(()=>download('receipt',issued.receiptId),conflictSaying(/voided/));
});

test('annual receipts and statements have their own files; a stale or voided statement has none to give',async()=>{
  const partyId=await newDonor(tenantA);
  await gift(partyId,{amountCents:2000,giftType:'employee_giving',method:'payroll',giftDate:'2025-05-01'});
  const annuals=createAnnualReceiptService({tenantPool,moduleService:{authorize:async()=>({allowed:true})}});
  const draft=await annuals.prepareAnnualReceipt({...caller(tenantA,actorA),partyId,calendarYear:2025,profileVersion:1});
  const annual=await annuals.issueAnnualReceipt({...caller(tenantA,actorA),annualReceiptId:draft.annualReceiptId,expectedVersion:draft.version,preparationDigest:draft.snapshotSha256,issueDate:ISSUE_DATE,channel:'print',printed:true,handSigned:true});
  const yearly=await download('annual_receipt',annual.annualReceiptId);
  assert.equal(yearly.content.subarray(0,5).toString(),'%PDF-');

  await gift(partyId,{amountCents:300});
  const wanted=wantedFor(partyId),preview=await statements().previewStatement(wanted);
  const {statement}=await issueStatement(wanted,preview.previewSha256);
  const file=await download('statement',statement.statementId,{actorRole:'staff'});
  assert.notEqual(file.contentSha256,yearly.contentSha256);
  await gift(partyId,{amountCents:1});
  await assert.rejects(()=>download('statement',statement.statementId),conflictSaying(/out of date/));
  await statements().voidStatement({...caller(tenantA,actorA),statementId:statement.statementId,reasonCode:'gift_changed'});
  await assert.rejects(()=>download('statement',statement.statementId),conflictSaying(/voided/));
  assert.equal((await storedFiles(statement.statementId)).length,1,'the stored file is kept');

  // Direct SQL cannot change a stored file or add one for a document that is not issued.
  await assert.rejects(()=>tenantPool.withTenantSession(tenantA,session=>session.query('UPDATE fundraising_document_files SET renderer_version=$1',['x'])));
  await assert.rejects(()=>tenantPool.withTransaction(tenantA,session=>session.query(
    `INSERT INTO fundraising_document_files(tenant_id,document_kind,document_id,snapshot_sha256,renderer_version,content,content_sha256,size_bytes,created_by_identity_id,created_at)
     VALUES($1,'receipt',$2,$3,'x',decode('00','hex'),encode(sha256(decode('00','hex')),'hex'),1,$4,now())`,[tenantA,randomUUID(),'a'.repeat(64),actorA])));
  const seen=await tenantPool.withTenantSession(tenantB,session=>session.query('SELECT count(*)::int AS n FROM fundraising_document_files'));
  assert.equal(seen.rows[0].n,0);
});

test('a statement issued while a refund is in flight never stands as current with the refunded gift',async()=>{
  const refund=(session,giftId)=>session.query(
    "UPDATE fundraising_gifts SET status='refunded',refund_date='2026-02-01',status_changed_at=now(),status_reason='Synthetic refund',version=2 WHERE tenant_id=$1 AND gift_id=$2",[tenantA,giftId]);
  const scenario=async()=>{
    const partyId=await newDonor(tenantA),wanted=wantedFor(partyId);
    await gift(partyId,{amountCents:400});
    const refunded=await gift(partyId,{amountCents:100});
    return {wanted,refunded,preview:await statements().previewStatement(wanted)};
  };

  // The refund has written but not committed when the issue starts, so the issue must wait and then see it.
  const held=await scenario();
  let commit,written;
  const hold=new Promise(resolve=>{commit=resolve;}),applied=new Promise(resolve=>{written=resolve;});
  const refunding=tenantPool.withTransaction(tenantA,async session=>{await refund(session,held.refunded);written();await hold;});
  await applied;
  const issuing=issueStatement(held.wanted,held.preview.previewSha256).then(value=>({value}),error=>({error}));
  let waiting=0;
  for(let attempt=0;attempt<300&&!waiting;attempt++){
    [{n:waiting}]=await ownerRows('SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())');
    if(!waiting)await new Promise(resolve=>setTimeout(resolve,10));
  }
  commit();await refunding;
  const outcome=await issuing;
  assert.equal(waiting,1,'the issue waited for the refund at the write gate');
  assert.equal(outcome.error?.code,PERSISTENCE_CODES.CONFLICT);
  assert.match(outcome.error.message,/Preview the statement again/);

  // Started together, either order is allowed; a statement that was issued first must then read as out of date.
  for(let round=0;round<6;round++){
    const raced=await scenario();
    const start=[()=>issueStatement(raced.wanted,raced.preview.previewSha256),()=>tenantPool.withTransaction(tenantA,session=>refund(session,raced.refunded))];
    if(round%2)start.reverse();
    const settled=await Promise.allSettled(start.map(run=>run()));
    if(round%2)settled.reverse();
    const [issue,refunded]=settled;
    assert.equal(refunded.status,'fulfilled',refunded.reason?.message);
    if(issue.status==='rejected'){assert.match(issue.reason.message,/Preview the statement again/);continue;}
    const read=await statements().getStatement({...raced.wanted,statementId:issue.value.statement.statementId});
    assert.equal(read.stale,true,'issued before the refund, so it is now out of date');
  }
});

// ---- receipt email ---------------------------------------------------------------------------------------------------
// Tenant tables refuse even the owner without a tenant scope.
const tenantRows=async(sql,values)=>(await fixture.owner.withTransaction(tenantA,session=>session.query(sql,values))).rows;
const addEmail=async(partyId,address,primary)=>{
  const contactId=randomUUID();
  await tenantRows("INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value,is_primary) VALUES($1,$2,$3,'email',$4,$4,$5)",[tenantA,contactId,partyId,address,primary]);
  return contactId;
};

test('an issued receipt is emailed to the confirmed address on file, recorded without the address, three times a day at most',async()=>{
  const sent=[],outbox=createFundraisingDocumentService({tenantPool,moduleService:{authorize:async()=>({allowed:true})},deliver:async message=>{sent.push(message);}});
  const partyId=await newDonor(tenantA),giftId=await gift(partyId,{amountCents:4321});
  const issued=await issueFor(tenantA,actorA,await prepareFor(tenantA,actorA,giftId));
  const about={...caller(tenantA,actorA),kind:'receipt',documentId:issued.receiptId};
  const none={contactId:null,contactVersion:null,email:null,reason:'none'};
  assert.deepEqual(await outbox.recipient(about),none);

  const first=`first-${partyId}@example.org`,second=`second-${partyId}@example.org`;
  await addEmail(partyId,first,false);
  const other=await addEmail(partyId,second,false);
  assert.deepEqual(await outbox.recipient(about),none,'two addresses and no primary is no address');
  await tenantRows('UPDATE contact_points SET is_primary=true WHERE tenant_id=$1 AND contact_id=$2',[tenantA,other]);
  assert.deepEqual(await outbox.recipient(about),{contactId:other,contactVersion:1,email:second});
  await assert.rejects(()=>outbox.email({...about,contactId:other,contactVersion:2}),conflictSaying(/changed/));

  await assert.rejects(()=>outbox.email({...about,contactId:randomUUID(),contactVersion:1}),conflictSaying(/changed/));
  await assert.rejects(()=>outbox.recipient({...caller(tenantB,actorB,'owner'),kind:'receipt',documentId:issued.receiptId}),{code:PERSISTENCE_CODES.NOT_FOUND});
  // Concurrent sends share one daily allowance.
  const results=await Promise.allSettled(Array.from({length:5},()=>outbox.email({...about,contactId:other,contactVersion:1})));
  assert.equal(results.filter(result=>result.status==='fulfilled').length,3);
  assert.ok(results.filter(result=>result.status==='rejected').every(result=>/today/.test(result.reason.message)));
  assert.equal(sent.length,3);assert.ok(sent.every(message=>message.email===second&&message.content.subarray(0,5).toString()==='%PDF-'));

  const events=await tenantRows("SELECT action,details FROM fundraising_events WHERE target_id=$1 AND action LIKE 'document.email%' ORDER BY action",[issued.receiptId]);
  assert.deepEqual(events.map(event=>event.action),[...Array(3).fill('document.email_requested'),...Array(3).fill('document.emailed')]);
  assert.ok(!JSON.stringify(events).includes('@'),'history holds the contact, never the address');
  const audited=await tenantRows("SELECT count(*)::int AS count FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND target_id::text=$2 AND action='financial.document.emailed'",[tenantA,issued.receiptId]);
  assert.equal(audited[0].count,3,'the outcome reaches the sensitive audit too');

  await tenantRows('UPDATE people SET is_deceased=true WHERE tenant_id=$1 AND party_id=$2',[tenantA,partyId]);
  assert.deepEqual(await outbox.recipient(about),{...none,reason:'deceased'});
});
