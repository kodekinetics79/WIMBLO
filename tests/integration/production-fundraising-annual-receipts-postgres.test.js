import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {
  MIGRATIONS,
  PERSISTENCE_CODES,
  SCHEMA_VERSION,
  applicationRoleGrants,
  applyMigrations,
  createPostgresPool
} from '../../server/persistence/index.js';
import {createFundraisingReceiptService} from '../../server/production/fundraisingReceipts.js';
import {createAnnualReceiptService} from '../../server/production/fundraisingAnnualReceipts.js';

// Real-Postgres proof for annual employee receipts (migration 24): forced row-level security, tenant-safe keys, one issued annual receipt per
// party, year and currency under concurrency, one gapless number series shared with individual receipts, the overlap and totals backstops,
// the frozen and append-only history, and the upgrade from version 23 on a populated database. It needs the same local server as the other
// integration tests (npm run verify:postgres-boundaries); an absent server makes every test here fail, never pass quietly.
// NOTE: written against the migration text and never executed on a real server in the session that produced it.
const BASE_URL=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const YEAR=2025,GIFT_DATE='2025-03-15',ISSUE_DATE='2026-01-20';
const TABLES=['fundraising_annual_receipts','fundraising_annual_receipt_gifts'];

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
const pgCode=error=>error?.detail?.pgCode??error?.code;
const refused=async(operation,code)=>{
  await assert.rejects(operation,error=>{
    const actual=pgCode(error);
    assert.ok(actual===code||(code==='23505'&&error.code===PERSISTENCE_CODES.CONFLICT)||((code==='23514'||code==='23503')&&error.code===PERSISTENCE_CODES.INVALID),`expected ${code} but got ${error.code}/${actual}: ${error.message}`);
    return true;
  });
};

let fixture,individual,annual,tenantPool;
const tenantA=randomUUID(),tenantB=randomUUID(),actorA=randomUUID(),actorB=randomUUID();
const designationA=randomUUID(),designationB=randomUUID();
const cashExtras={benefitsAssessment:'None provided',revenueClassification:'Contribution'};
const caller=(tenant,actor,role='staff')=>({tenantId:tenant,actorRole:role,actorIdentityId:actor});

async function disposableDatabase(){
  const parsed=new URL(BASE_URL);
  if(!['127.0.0.1','localhost','::1'].includes(parsed.hostname))throw new Error('Annual receipt integration tests require a loopback PostgreSQL server.');
  const stamp=`${process.pid}_${Date.now().toString(36)}_${randomUUID().slice(0,8)}`.toLowerCase();
  const database=`wimblo_annual_${stamp}`,ownerRole=`wimblo_ann_owner_${stamp}`,tenantRole=`wimblo_ann_tenant_${stamp}`,password='wimblo-local-annual';
  const admin=createPostgresPool({connectionString:BASE_URL,acquireAttempts:1,connectionTimeoutMs:3_000,applicationName:'wimblo-annual-admin'});
  const pools=[];
  await admin.withAdminSession(async session=>{
    await session.query(`CREATE ROLE ${identifier(ownerRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE ROLE ${identifier(tenantRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(ownerRole)}`);
  });
  const owner=createPostgresPool({connectionString:databaseUrl(database,ownerRole,password),max:2,applicationName:'wimblo-annual-owner'});
  pools.push(owner);
  return {
    owner,tenantRole,
    makeTenantPool(){const pool=createPostgresPool({connectionString:databaseUrl(database,tenantRole,password),max:8,applicationName:'wimblo-annual-tenant'});pools.push(pool);return pool;},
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

const ownerRows=async(sql,values)=>(await fixture.owner.withAdminSession(session=>session.query(sql,values))).rows;
async function seedTenantBase(session){
  await session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region,status) VALUES($1,'Annual A','north-america','us-east-1','us-east-1','active'),($2,'Annual B','north-america','us-east-1','us-east-1','active')",[tenantA,tenantB]);
  await session.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,'annual-a@example.invalid','A','x'),($2,'annual-b@example.invalid','B','x')",[actorA,actorB]);
  await session.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'owner','active'),($4,$5,$6,'owner','active')",[randomUUID(),tenantA,actorA,randomUUID(),tenantB,actorB]);
  for(const [tenant,designation] of [[tenantA,designationA],[tenantB,designationB]]){
    await session.query("INSERT INTO fundraising_settings(tenant_id,base_currency) VALUES($1,'USD')",[tenant]);
    await session.query("INSERT INTO fundraising_designations(tenant_id,designation_id,name,department,account_code) VALUES($1,$2,'General fund','Development','4000')",[tenant,designation]);
  }
}
async function seedParty(tenant,name='Ada Lovelace'){
  const partyId=randomUUID();
  await fixture.owner.withTransaction(tenant,async session=>{
    await session.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person',$3)",[tenant,partyId,name]);
    await session.query("INSERT INTO people(tenant_id,party_id,first_name,last_name) VALUES($1,$2,'Ada','Lovelace')",[tenant,partyId]);
  });
  return partyId;
}
// Gift and allocations commit together because the allocation-sum constraint trigger is deferred to commit.
async function seedGift(tenant,{partyId,actor,designationId,amountCents=2500,giftDate=GIFT_DATE,giftType='employee_giving',paymentMethod='payroll'}){
  const giftId=randomUUID();
  await fixture.owner.withTransaction(tenant,async session=>{
      await session.query(
        `INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id,idempotency_key,request_sha256)
         VALUES($1,$2,$3,$4,$5,'USD',$6,$7,$8,$9,$10)`,
        [tenant,giftId,partyId,giftDate,amountCents,giftType,paymentMethod,actor,`annual-it-${giftId}`,'0'.repeat(64)]
      );
      await session.query("INSERT INTO fundraising_gift_allocations(tenant_id,gift_id,designation_id,amount_cents,currency) VALUES($1,$2,$3,$4,'USD')",[tenant,giftId,designationId,amountCents]);
  });
  return giftId;
}
const seedPayrollParty=async(tenant,actor,designationId,gifts=2)=>{
  const partyId=await seedParty(tenant);
  const giftIds=[];
  for(let index=0;index<gifts;index++)giftIds.push(await seedGift(tenant,{partyId,actor,designationId,amountCents:2500+index,giftDate:`2025-0${index+1}-15`}));
  return {partyId,giftIds};
};
const prepareAnnual=(tenant,actor,partyId)=>annual.prepareAnnualReceipt({...caller(tenant,actor),partyId,calendarYear:YEAR,currency:'USD',profileVersion:1});
const issueAnnual=(tenant,actor,receipt,over={})=>annual.issueAnnualReceipt({...caller(tenant,actor),annualReceiptId:receipt.annualReceiptId,expectedVersion:receipt.version,preparationDigest:receipt.snapshotSha256,issueDate:ISSUE_DATE,channel:'print',printed:true,handSigned:true,...over});
const approveProfile=tenant=>individual.approveReceiptProfile({...caller(tenant,tenant===tenantA?actorA:actorB,'owner'),organizationName:'Hope Foundation',address:'1 Main St',taxIdentifier:'12-3456789',signatureLabel:'Treasurer',customFooter:'',approved:true,expectedProfileVersion:0});

const approvePolicy=tenant=>individual.approveReceiptPolicy({...caller(tenant,tenant===tenantA?actorA:actorB,'owner'),...{jurisdictionCode:'US-CA',receiptWording:'Synthetic receipt wording for tests only.',statementWording:'Synthetic statement wording for tests only.',
  statementTitle:'Giving statement',includeReceiptedGifts:true,effectiveFrom:'2026-01-01',approvalReference:'SYNTHETIC-TEST-1',approved:true,expectedVersion:0}});

before(async()=>{
  fixture=await disposableDatabase();
  await fixture.owner.withAdminSession(session=>applyMigrations(session));
  for(const sql of applicationRoleGrants(fixture.tenantRole))await fixture.owner.withAdminSession(session=>session.query(sql));
  await fixture.owner.withAdminSession(seedTenantBase);
  tenantPool=fixture.makeTenantPool();
  const moduleService={authorize:async()=>({allowed:true})};
  individual=createFundraisingReceiptService({tenantPool,moduleService});
  annual=createAnnualReceiptService({tenantPool,moduleService});
  await approveProfile(tenantA);
  await approveProfile(tenantB);
});
after(async()=>{await fixture?.cleanup();});

test('without an approved policy the preview says so, preparing is refused and direct SQL cannot issue',async()=>{
  const {partyId}=await seedPayrollParty(tenantA,actorA,designationA);
  const preview=await annual.previewAnnualReceipt({...caller(tenantA,actorA,'viewer'),partyId,calendarYear:YEAR});
  assert.deepEqual(preview.blockers.map(blocker=>blocker.code),['NO_POLICY']);
  await assert.rejects(prepareAnnual(tenantA,actorA,partyId),{code:PERSISTENCE_CODES.CONFLICT,message:/approve a receipt policy/});
  const receiptId=randomUUID();
  await assert.rejects(tenantPool.withTransaction(tenantA,session=>session.query(
    `INSERT INTO fundraising_annual_receipts(tenant_id,annual_receipt_id,party_id,calendar_year,currency,status,receipt_number,profile_version,snapshot,snapshot_sha256,monetary_cents,gift_count,
       issue_date,issue_channel,printed,hand_signed,prepared_by_identity_id,issued_by_identity_id)
     VALUES($1,$2,$3,$4,'USD','issued','R-DIRECT-1',1,'{"policy":{"version":1}}',$5,100,1,current_date,'print',true,true,$6,$6)`,
    [tenantA,receiptId,partyId,YEAR,'a'.repeat(64),actorA])),{code:PERSISTENCE_CODES.CONFLICT,message:/approved receipt policy in force/});
  await approvePolicy(tenantA);
  await approvePolicy(tenantB);
  const receipt=await prepareAnnual(tenantA,actorA,partyId);
  assert.equal(receipt.snapshot.policy.version,1);
  assert.equal((await issueAnnual(tenantA,actorA,receipt)).status,'issued');
});

test('both tables exist at the current schema version with forced row-level security, one tenant policy each, and no delete grant',async()=>{
  assert.ok(SCHEMA_VERSION>=24);
  const rows=await ownerRows(
    `SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,
            (SELECT count(*) FROM pg_policy p WHERE p.polrelid=c.oid AND pg_get_expr(p.polqual,p.polrelid) LIKE '%wimblo_current_tenant()%' AND pg_get_expr(p.polwithcheck,p.polrelid) LIKE '%wimblo_current_tenant()%')::int AS policies
     FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=current_schema() AND c.relname=ANY($1) ORDER BY c.relname`,[TABLES]);
  assert.deepEqual(rows.map(row=>row.relname),[...TABLES].sort());
  for(const row of rows){
    assert.equal(row.relrowsecurity,true,`${row.relname} RLS enabled`);
    assert.equal(row.relforcerowsecurity,true,`${row.relname} RLS forced`);
    assert.equal(row.policies,1,`${row.relname} has one tenant isolation policy`);
  }
  const [ledger]=await ownerRows('SELECT version,name FROM wimblo_schema_migrations WHERE version=24');
  assert.deepEqual(ledger,{version:24,name:'fundraising-annual-receipts'});
  const grants=await ownerRows("SELECT table_name,privilege_type FROM information_schema.role_table_grants WHERE grantee=$1 AND table_name=ANY($2) AND privilege_type IN ('DELETE','TRUNCATE')",[fixture.tenantRole,TABLES]);
  assert.deepEqual(grants,[],'the application role can never delete annual receipts or their gift rows');
});

test('a tenant sees only its own annual receipts and a cross-tenant gift row is refused by the composite foreign key (23503)',async()=>{
  const a=await seedPayrollParty(tenantA,actorA,designationA),b=await seedPayrollParty(tenantB,actorB,designationB);
  const receiptA=await prepareAnnual(tenantA,actorA,a.partyId),receiptB=await prepareAnnual(tenantB,actorB,b.partyId);
  const listA=await annual.listAnnualReceipts({...caller(tenantA,actorA,'viewer')});
  assert.ok(listA.annualReceipts.some(r=>r.annualReceiptId===receiptA.annualReceiptId));
  assert.ok(listA.annualReceipts.every(r=>r.annualReceiptId!==receiptB.annualReceiptId),'tenant B receipts are invisible to tenant A');
  await assert.rejects(()=>annual.getAnnualReceipt({...caller(tenantA,actorA,'viewer'),annualReceiptId:receiptB.annualReceiptId}),error=>error.code===PERSISTENCE_CODES.NOT_FOUND);
  const visible=await tenantPool.withTenantSession(tenantA,async session=>(await session.query('SELECT count(*)::int AS n FROM fundraising_annual_receipts')).rows[0].n);
  assert.equal(visible,(await ownerRows('SELECT count(*)::int AS n FROM fundraising_annual_receipts WHERE tenant_id=$1',[tenantA]))[0].n,'row-level security hides every other tenant row');
  // Tenant B's receipt pointing at tenant A's gift: the composite (tenant_id, gift_id, currency) key has no such gift in tenant B.
  await refused(()=>fixture.owner.withTransaction(tenantB,session=>session.query(
    "INSERT INTO fundraising_annual_receipt_gifts(tenant_id,annual_receipt_id,gift_id,amount_cents,currency) VALUES($1,$2,$3,2500,'USD')",[tenantB,receiptB.annualReceiptId,a.giftIds[0]])),'23503');
  // The same for the party key.
  await refused(()=>fixture.owner.withTransaction(tenantB,session=>session.query(
    `INSERT INTO fundraising_annual_receipts(tenant_id,annual_receipt_id,party_id,calendar_year,currency,profile_version,snapshot,snapshot_sha256,monetary_cents,gift_count,prepared_by_identity_id)
     VALUES($1,$2,$3,$4,'USD',1,'{}'::jsonb,$5,100,1,$6)`,[tenantB,randomUUID(),a.partyId,YEAR,'a'.repeat(64),actorB])),'23503');
});

test('concurrent issues draw one gapless number series shared by annual and individual receipts',async()=>{
  const parties=[];
  for(let index=0;index<5;index++)parties.push(await seedPayrollParty(tenantA,actorA,designationA));
  const prepared=[];
  for(const party of parties)prepared.push(await prepareAnnual(tenantA,actorA,party.partyId));
  // An individual receipt on an unrelated cash gift draws from the same counter while the annual issues run.
  const cashParty=await seedParty(tenantA,'Cash Donor');
  const cashGift=await seedGift(tenantA,{partyId:cashParty,actor:actorA,designationId:designationA,giftType:'cash',paymentMethod:'check',giftDate:'2026-01-10'});
  const cashReceipt=await individual.prepareReceipt({...caller(tenantA,actorA),giftId:cashGift,profileVersion:1,...cashExtras});
  const [startRow]=await ownerRows('SELECT COALESCE((SELECT next_number::int FROM fundraising_receipt_counters WHERE tenant_id=$1),1) AS next_number',[tenantA]);
  const settled=await Promise.allSettled([
    ...prepared.map(receipt=>issueAnnual(tenantA,actorA,receipt)),
    individual.issueReceipt({...caller(tenantA,actorA),receiptId:cashReceipt.receiptId,expectedVersion:cashReceipt.version,snapshotSha256:cashReceipt.snapshotSha256,issueDate:ISSUE_DATE,channel:'print',printed:true,handSigned:true})
  ]);
  assert.deepEqual(settled.map(entry=>entry.status),Array(6).fill('fulfilled'),settled.filter(entry=>entry.status==='rejected').map(entry=>entry.reason?.message).join('; '));
  const numbers=settled.map(entry=>entry.value.receiptNumber).sort();
  const expected=Array.from({length:6},(_,index)=>`R-${String(startRow.next_number+index).padStart(8,'0')}`);
  assert.deepEqual(numbers,expected,'numbers are exactly consecutive across both kinds of receipt');
  const [counter]=await ownerRows('SELECT next_number::int AS next_number FROM fundraising_receipt_counters WHERE tenant_id=$1',[tenantA]);
  assert.equal(counter.next_number,startRow.next_number+6);
  const duplicates=await ownerRows(
    `SELECT receipt_number FROM (SELECT receipt_number FROM fundraising_receipts WHERE tenant_id=$1 AND receipt_number IS NOT NULL UNION ALL SELECT receipt_number FROM fundraising_annual_receipts WHERE tenant_id=$1 AND receipt_number IS NOT NULL) n GROUP BY receipt_number HAVING count(*)>1`,[tenantA]);
  assert.deepEqual(duplicates,[],'no number is used twice across the two receipt tables');
});

test('two concurrent issues of one annual receipt produce one issued receipt and consume one number; a second issued receipt per party and year hits the partial unique index (23505)',async()=>{
  const {partyId}=await seedPayrollParty(tenantA,actorA,designationA);
  const receipt=await prepareAnnual(tenantA,actorA,partyId);
  const [before]=await ownerRows('SELECT COALESCE((SELECT next_number::int FROM fundraising_receipt_counters WHERE tenant_id=$1),1) AS next_number',[tenantA]);
  const results=await Promise.allSettled([issueAnnual(tenantA,actorA,receipt),issueAnnual(tenantA,actorA,receipt)]);
  assert.equal(results.filter(entry=>entry.status==='fulfilled').length,1);
  assert.equal(results.find(entry=>entry.status==='rejected').reason.code,PERSISTENCE_CODES.CONFLICT);
  const [after]=await ownerRows('SELECT next_number::int AS next_number FROM fundraising_receipt_counters WHERE tenant_id=$1',[tenantA]);
  assert.equal(after.next_number,before.next_number+1,'the losing issue consumes no number');
  // Bypass the service: a forged prepared receipt for the same party, year and currency, covering a newer gift, cannot be issued while the first stays issued.
  const newer=await seedGift(tenantA,{partyId,actor:actorA,designationId:designationA,amountCents:700,giftDate:'2025-11-15'});
  const forged=randomUUID();
  await fixture.owner.withTransaction(tenantA,async session=>{
    await session.query(
      `INSERT INTO fundraising_annual_receipts(tenant_id,annual_receipt_id,party_id,calendar_year,currency,profile_version,snapshot,snapshot_sha256,monetary_cents,gift_count,prepared_by_identity_id)
       VALUES($1,$2,$3,$4,'USD',1,'{}'::jsonb,$5,700,1,$6)`,[tenantA,forged,partyId,YEAR,'b'.repeat(64),actorA]);
    await session.query("INSERT INTO fundraising_annual_receipt_gifts(tenant_id,annual_receipt_id,gift_id,amount_cents,currency) VALUES($1,$2,$3,700,'USD')",[tenantA,forged,newer]);
  });
  await refused(()=>fixture.owner.withTransaction(tenantA,session=>session.query(
    "UPDATE fundraising_annual_receipts SET status='issued',receipt_number='R-99999998',issue_date=$3::date,issue_channel='print',printed=true,hand_signed=true,issued_by_identity_id=$4 WHERE tenant_id=$1 AND annual_receipt_id=$2",[tenantA,forged,ISSUE_DATE,actorA])),'23505');
});

test('the issue backstop refuses overlapping gifts (fundraising_annual_receipts_gift_overlap_check) and mismatched totals (fundraising_annual_receipts_totals_check) with 23514',async()=>{
  const {partyId,giftIds}=await seedPayrollParty(tenantA,actorA,designationA);
  const receipt=await prepareAnnual(tenantA,actorA,partyId);
  // A raw individual receipt already issued for one of the gifts, inserted past the service guards.
  await fixture.owner.withTransaction(tenantA,session=>session.query(
    `INSERT INTO fundraising_receipts(tenant_id,receipt_id,gift_id,party_id,status,receipt_number,profile_version,snapshot,snapshot_sha256,monetary_cents,currency,issue_date,issue_channel,printed,hand_signed,prepared_by_identity_id,issued_by_identity_id)
     VALUES($1,$2,$3,$4,'issued','R-RAW-OVERLAP',1,'{}'::jsonb,$5,2500,'USD',$6::date,'print',true,true,$7,$7)`,[tenantA,randomUUID(),giftIds[0],partyId,'c'.repeat(64),ISSUE_DATE,actorA]));
  const issueRaw=()=>fixture.owner.withTransaction(tenantA,session=>session.query(
    "UPDATE fundraising_annual_receipts SET status='issued',receipt_number='R-RAW-ANNUAL',issue_date=$3::date,issue_channel='print',printed=true,hand_signed=true,issued_by_identity_id=$4 WHERE tenant_id=$1 AND annual_receipt_id=$2",[tenantA,receipt.annualReceiptId,ISSUE_DATE,actorA]));
  await assert.rejects(issueRaw,error=>{assert.equal(pgCode(error),'23514');assert.match(`${error.message} ${JSON.stringify(error.detail??{})}`,/fundraising_annual_receipts_gift_overlap_check|covered by another issued receipt/);return true;});
  // The service refuses the same overlap with a conflict before the database is asked.
  await assert.rejects(()=>issueAnnual(tenantA,actorA,receipt),error=>error.code===PERSISTENCE_CODES.CONFLICT);

  const second=await seedPayrollParty(tenantA,actorA,designationA);
  const clean=await prepareAnnual(tenantA,actorA,second.partyId);
  // Totals drift: an eligible gift row is appended after preparation, so the stored count and total no longer match the gift rows.
  const late=await seedGift(tenantA,{partyId:second.partyId,actor:actorA,designationId:designationA,amountCents:300,giftDate:'2025-12-15'});
  await fixture.owner.withTransaction(tenantA,session=>session.query("INSERT INTO fundraising_annual_receipt_gifts(tenant_id,annual_receipt_id,gift_id,amount_cents,currency) VALUES($1,$2,$3,300,'USD')",[tenantA,clean.annualReceiptId,late]));
  await assert.rejects(()=>fixture.owner.withTransaction(tenantA,session=>session.query(
    "UPDATE fundraising_annual_receipts SET status='issued',receipt_number='R-RAW-TOTALS',issue_date=$3::date,issue_channel='print',printed=true,hand_signed=true,issued_by_identity_id=$4 WHERE tenant_id=$1 AND annual_receipt_id=$2",[tenantA,clean.annualReceiptId,ISSUE_DATE,actorA])),
  error=>{assert.equal(pgCode(error),'23514');assert.match(`${error.message} ${JSON.stringify(error.detail??{})}`,/fundraising_annual_receipts_totals_check|must match its count and total/);return true;});
  const [row]=await ownerRows('SELECT status,receipt_number FROM fundraising_annual_receipts WHERE tenant_id=$1 AND annual_receipt_id=$2',[tenantA,clean.annualReceiptId]);
  assert.deepEqual(row,{status:'prepared',receipt_number:null});
  await assert.rejects(()=>issueAnnual(tenantA,actorA,clean),error=>error.code===PERSISTENCE_CODES.CONFLICT,'the service also refuses: the gift set changed since preparation');
});

test('only eligible payroll gifts can be attached (fundraising_annual_receipt_gifts_eligible_check) and only to a prepared receipt',async()=>{
  const {partyId,giftIds}=await seedPayrollParty(tenantA,actorA,designationA,1);
  const receipt=await prepareAnnual(tenantA,actorA,partyId);
  const cashGift=await seedGift(tenantA,{partyId,actor:actorA,designationId:designationA,giftType:'cash',paymentMethod:'check'});
  const otherYear=await seedGift(tenantA,{partyId,actor:actorA,designationId:designationA,giftDate:'2024-03-15'});
  const otherParty=await seedGift(tenantA,{partyId:await seedParty(tenantA,'Someone Else'),actor:actorA,designationId:designationA});
  const attach=(giftId,amount=2500,annualReceiptId=receipt.annualReceiptId)=>fixture.owner.withTransaction(tenantA,session=>session.query(
    "INSERT INTO fundraising_annual_receipt_gifts(tenant_id,annual_receipt_id,gift_id,amount_cents,currency) VALUES($1,$2,$3,$4,'USD')",[tenantA,annualReceiptId,giftId,amount]));
  for(const giftId of [cashGift,otherYear,otherParty])await assert.rejects(()=>attach(giftId),error=>{assert.equal(pgCode(error),'23514');return true;});
  await assert.rejects(()=>attach(giftIds[0],9999),error=>pgCode(error)==='23514','the stored amount must equal the gift amount');
  const issued=await issueAnnual(tenantA,actorA,receipt);
  const extra=await seedGift(tenantA,{partyId,actor:actorA,designationId:designationA,giftDate:'2025-06-15'});
  await assert.rejects(()=>attach(extra,2500,issued.annualReceiptId),error=>{assert.equal(pgCode(error),'23514');return true;});
});

test('frozen fields and append-only history: snapshot, hash, totals, number and the gift rows cannot be changed (fundraising_annual_receipt_frozen, 55000)',async()=>{
  const {partyId}=await seedPayrollParty(tenantA,actorA,designationA);
  const prepared=await prepareAnnual(tenantA,actorA,partyId);
  const tamper=(id,assignment,value)=>tenantPool.withTransaction(tenantA,session=>session.query(`UPDATE fundraising_annual_receipts SET ${assignment} WHERE tenant_id=$1 AND annual_receipt_id=$2`,[tenantA,id,...(value===undefined?[]:[value])]));
  await assert.rejects(()=>tamper(prepared.annualReceiptId,"snapshot='{}'::jsonb"),error=>pgCode(error)==='23514');
  await assert.rejects(()=>tamper(prepared.annualReceiptId,'snapshot_sha256=$3','e'.repeat(64)),error=>pgCode(error)==='23514');
  await assert.rejects(()=>tamper(prepared.annualReceiptId,'monetary_cents=1'),error=>pgCode(error)==='23514');
  await assert.rejects(()=>tamper(prepared.annualReceiptId,'calendar_year=2024'),error=>pgCode(error)==='23514');
  await assert.rejects(()=>tamper(prepared.annualReceiptId,'party_id=$3',randomUUID()),error=>pgCode(error)==='23514'||pgCode(error)==='23503');
  const issued=await issueAnnual(tenantA,actorA,prepared);
  await assert.rejects(()=>tamper(issued.annualReceiptId,"receipt_number='R-00000999'"),error=>pgCode(error)==='23514');
  await assert.rejects(()=>tamper(issued.annualReceiptId,'receipt_number=NULL'),error=>pgCode(error)==='23514');
  await assert.rejects(()=>tamper(issued.annualReceiptId,"status='prepared'"),error=>pgCode(error)==='23514','no status moves backwards');
  const [row]=await ownerRows('SELECT receipt_number,snapshot_sha256 FROM fundraising_annual_receipts WHERE tenant_id=$1 AND annual_receipt_id=$2',[tenantA,issued.annualReceiptId]);
  assert.equal(row.receipt_number,issued.receiptNumber);assert.equal(row.snapshot_sha256,prepared.snapshotSha256);
  // The gift rows are append-only: even the owner role cannot change or remove them.
  await assert.rejects(()=>fixture.owner.withTransaction(tenantA,session=>session.query('UPDATE fundraising_annual_receipt_gifts SET amount_cents=1 WHERE tenant_id=$1 AND annual_receipt_id=$2',[tenantA,issued.annualReceiptId])),error=>pgCode(error)==='55000');
  await assert.rejects(()=>fixture.owner.withTransaction(tenantA,session=>session.query('DELETE FROM fundraising_annual_receipt_gifts WHERE tenant_id=$1 AND annual_receipt_id=$2',[tenantA,issued.annualReceiptId])),error=>pgCode(error)==='55000');
  await assert.rejects(()=>fixture.owner.withTransaction(tenantA,session=>session.query('TRUNCATE fundraising_annual_receipt_gifts')),error=>pgCode(error)==='55000');
  const voided=await annual.voidAnnualReceipt({...caller(tenantA,actorA),annualReceiptId:issued.annualReceiptId,expectedVersion:issued.version,reason:'Integration void'});
  assert.equal(voided.status,'voided');assert.equal(voided.receiptNumber,issued.receiptNumber,'void keeps the retained number');
});

test('void, reissue and the issued-gift freeze work end to end on a real database; the freed gifts return to the individual flow',async()=>{
  const {partyId,giftIds}=await seedPayrollParty(tenantA,actorA,designationA);
  const first=await issueAnnual(tenantA,actorA,await prepareAnnual(tenantA,actorA,partyId));
  // The individual flow refuses a gift that sits in an issued annual receipt.
  await assert.rejects(()=>individual.prepareReceipt({...caller(tenantA,actorA),giftId:giftIds[0],profileVersion:1,...cashExtras}),error=>error.code===PERSISTENCE_CODES.CONFLICT);
  const voided=await annual.voidAnnualReceipt({...caller(tenantA,actorA),annualReceiptId:first.annualReceiptId,expectedVersion:first.version,reason:'Wrong employee address'});
  const replacement=await annual.reissueAnnualReceipt({...caller(tenantA,actorA),annualReceiptId:voided.annualReceiptId,expectedVersion:voided.version,reason:'Corrected',profileVersion:1});
  assert.equal(replacement.priorReceiptId,first.annualReceiptId);assert.equal(replacement.status,'prepared');
  const issuedReplacement=await issueAnnual(tenantA,actorA,replacement);
  assert.notEqual(issuedReplacement.receiptNumber,first.receiptNumber,'a replacement draws a new number; the voided number stays retired');
  const detail=await annual.getAnnualReceipt({...caller(tenantA,actorA,'viewer'),annualReceiptId:issuedReplacement.annualReceiptId});
  assert.deepEqual(detail.gifts.map(gift=>gift.giftId).sort(),[...giftIds].sort());
  assert.ok(detail.events.length>=1);
});

test('upgrade from version 23 on a populated database leaves every existing row untouched and adds two empty tables',async()=>{
  const database=await disposableDatabase();
  try{
    const tenant=randomUUID(),actor=randomUUID(),party=randomUUID(),designation=randomUUID(),gift=randomUUID();
    await database.owner.withAdminSession(session=>applyMigrations(session,{list:MIGRATIONS.slice(0,23)}));
    await database.owner.withAdminSession(async session=>{
      await session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region,status) VALUES($1,'Upgrade','north-america','us-east-1','us-east-1','active')",[tenant]);
      await session.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,'upgrade@example.invalid','U','x')",[actor]);
      await session.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'owner','active')",[randomUUID(),tenant,actor]);
      await session.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Existing')",[tenant,party]);
      await session.query("INSERT INTO people(tenant_id,party_id,first_name,last_name) VALUES($1,$2,'Ex','Isting')",[tenant,party]);
      await session.query("INSERT INTO fundraising_settings(tenant_id,base_currency) VALUES($1,'USD')",[tenant]);
      await session.query("INSERT INTO fundraising_designations(tenant_id,designation_id,name,department,account_code) VALUES($1,$2,'General','Development','4000')",[tenant,designation]);
      await session.query('BEGIN');
      await session.query("INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id,idempotency_key,request_sha256) VALUES($1,$2,$3,'2025-03-15',2500,'USD','employee_giving','payroll',$4,'upgrade-1',$5)",[tenant,gift,party,actor,'0'.repeat(64)]);
      await session.query("INSERT INTO fundraising_gift_allocations(tenant_id,gift_id,designation_id,amount_cents,currency) VALUES($1,$2,$3,2500,'USD')",[tenant,gift,designation]);
      await session.query('COMMIT');
    });
    const snapshot=()=>database.owner.withAdminSession(session=>session.query(
      `SELECT (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.party_id) FROM parties t) AS parties,
              (SELECT md5(string_agg(t::text,'|' ORDER BY t.gift_id)) FROM fundraising_gifts t) AS gifts,
              (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.membership_id) FROM wimblo_platform.memberships t) AS memberships`)).then(result=>result.rows[0]);
    const before=await snapshot();
    const result=await database.owner.withAdminSession(session=>applyMigrations(session));
    assert.deepEqual(result.applied.map(entry=>entry.version),Array.from({length:SCHEMA_VERSION-23},(_,index)=>24+index));
    // Compare every original value and the exact v34 and v40 defaults. A whole-row hash
    // necessarily changes when the new permission columns are added.
    const expected=before.memberships.map(row=>({...row,core_profile:'member',core_export:false,core_bulk:false,core_title:null,core_role_id:null}));
    assert.deepEqual(await snapshot(),{...before,parties:before.parties.map(row=>({...row,import_retired_at:null})),memberships:expected},'existing data is preserved without new grants');
    const again=await database.owner.withAdminSession(session=>applyMigrations(session));
    assert.deepEqual(again.applied,[],'applying again changes nothing');
    for(const table of TABLES){
      const {rows}=await database.owner.withAdminSession(session=>session.query(`SELECT count(*)::int AS n FROM ${table}`));
      assert.equal(rows[0].n,0,`${table} starts empty`);
    }
  }finally{
    await database.cleanup();
  }
});
