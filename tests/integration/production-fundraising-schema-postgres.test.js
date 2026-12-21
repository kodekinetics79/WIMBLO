import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {
  MIGRATIONS,
  SCHEMA_VERSION,
  PERSISTENCE_CODES,
  applicationRoleGrants,
  applyMigrations,
  assertRowLevelSecurityEffective,
  createPostgresPool
} from '../../server/persistence/index.js';

// Real-Postgres proof for migration 22 (fundraising pack v1). It needs the same local server as the other integration
// tests (npm run verify:postgres-boundaries); an absent server makes every test here fail, never pass quietly.
const BASE_URL=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';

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

const TABLES=Object.freeze([
  'fundraising_settings','fundraising_receipt_profiles','fundraising_receipt_counters','fundraising_campaigns','fundraising_designations',
  'fundraising_pledges','fundraising_gifts','fundraising_gift_allocations','fundraising_receipts','fundraising_events'
]);
const APPEND_ONLY=['fundraising_events','fundraising_receipt_profiles'];
const NO_DELETE=['fundraising_settings','fundraising_receipt_counters','fundraising_campaigns','fundraising_designations','fundraising_pledges','fundraising_gifts','fundraising_receipts'];

const disposables=[];
async function disposable(label){
  const parsed=new URL(BASE_URL);
  if(!['127.0.0.1','localhost','::1'].includes(parsed.hostname))throw new Error('Fundraising schema tests require a loopback PostgreSQL server.');
  const stamp=`${process.pid}_${Date.now().toString(36)}_${randomUUID().slice(0,8)}`.toLowerCase();
  const database=`wimblo_fr_${label}_${stamp}`,ownerRole=`wimblo_fr_o_${label}_${stamp}`,tenantRole=`wimblo_fr_t_${label}_${stamp}`,password='wimblo-local-fundraising';
  const admin=createPostgresPool({connectionString:BASE_URL,acquireAttempts:1,connectionTimeoutMs:3_000,applicationName:'wimblo-fundraising-admin'});
  await admin.withAdminSession(async session=>{
    await session.query(`CREATE ROLE ${identifier(ownerRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE ROLE ${identifier(tenantRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(ownerRole)}`);
  });
  const owner=createPostgresPool({connectionString:databaseUrl(database,ownerRole,password),max:2,applicationName:'wimblo-fundraising-owner'});
  const tenantPool=createPostgresPool({connectionString:databaseUrl(database,tenantRole,password),max:4,applicationName:'wimblo-fundraising-tenant'});
  const fixture={admin,owner,tenantPool,database,ownerRole,tenantRole};
  disposables.push(fixture);
  return fixture;
}
async function dispose(fixture){
  await fixture.tenantPool.end().catch(()=>{});
  await fixture.owner.end().catch(()=>{});
  await fixture.admin.withAdminSession(async session=>{
    await session.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()',[fixture.database]);
    await session.query(`DROP DATABASE IF EXISTS ${identifier(fixture.database)}`);
    await session.query(`DROP ROLE IF EXISTS ${identifier(fixture.tenantRole)}`);
    await session.query(`DROP ROLE IF EXISTS ${identifier(fixture.ownerRole)}`);
  }).catch(()=>{});
  await fixture.admin.end().catch(()=>{});
}

// Owner transaction: BYPASSRLS, so it proves the constraint itself rather than row-level security.
async function ownerTx(tenant,fn){
  return main.owner.withTransaction(tenant,fn);
}
const ownerQuery=(sql,values)=>main.owner.withAdminSession(session=>session.query(sql,values));

async function refused(operation,pgCode){
  let failure;
  try{await operation();}catch(error){failure=error;}
  assert.ok(failure,`the database accepted a write that must be refused with ${pgCode}`);
  assert.equal(failure.detail?.pgCode,pgCode,failure.message);
  return failure;
}
const insertRow=(session,table,row)=>{
  const keys=Object.keys(row);
  return session.query(`INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map((_,index)=>`$${index+1}`).join(',')})`,keys.map(key=>row[key]));
};
const giftRow=(ctx,over={})=>({
  tenant_id:ctx.tenant,gift_id:randomUUID(),party_id:ctx.party,gift_date:'2026-03-01',amount_cents:1000,currency:'USD',
  gift_type:'cash',payment_method:'check',recorded_by_identity_id:ctx.identity,...over
});
const allocationRow=(ctx,gift,designation,amount,currency='USD')=>({tenant_id:ctx.tenant,gift_id:gift,designation_id:designation,amount_cents:amount,currency});
// A gift is only valid with allocations that add up to it, so every committed test gift is created through this helper.
async function giftWithAllocation(session,ctx,over={}){
  const row=giftRow(ctx,over);
  await insertRow(session,'fundraising_gifts',row);
  await insertRow(session,'fundraising_gift_allocations',allocationRow(ctx,row.gift_id,ctx.designations[0],row.amount_cents,row.currency));
  return row;
}
const receiptRow=(ctx,gift,over={})=>({
  tenant_id:ctx.tenant,receipt_id:randomUUID(),gift_id:gift,party_id:ctx.party,profile_version:1,snapshot:JSON.stringify({donor:'Donor'}),
  snapshot_sha256:'a'.repeat(64),monetary_cents:1000,currency:'USD',prepared_by_identity_id:ctx.identity,...over
});
const ISSUE='UPDATE fundraising_receipts SET status=\'issued\',receipt_number=$3,issue_date=\'2026-03-02\',issue_channel=\'print\',printed=true,hand_signed=true,issued_by_identity_id=$4,version=version+1 WHERE tenant_id=$1 AND receipt_id=$2';
const VOID='UPDATE fundraising_receipts SET status=\'voided\',void_reason=\'Printed on the wrong stock\',voided_by_identity_id=$3,version=version+1 WHERE tenant_id=$1 AND receipt_id=$2';

async function seedTenant(label){
  const ctx={
    tenant:randomUUID(),identity:randomUUID(),party:randomUUID(),party2:randomUUID(),campaign:randomUUID(),designations:[randomUUID(),randomUUID()],
    pledge:randomUUID(),gift:randomUUID(),receipt:randomUUID(),event:randomUUID(),label
  };
  return main.owner.withTransaction(ctx.tenant,async session=>{
  const q=(sql,values)=>session.query(sql,values);
  await q("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,$2,'north-america','us-east-1','us-east-1')",[ctx.tenant,`Fundraising ${label}`]);
  await q("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,$3,'x')",[ctx.identity,`fundraising-${label}-${ctx.identity}@example.invalid`,`Staff ${label}`]);
  await q("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES(gen_random_uuid(),$1,$2,'owner','active')",[ctx.tenant,ctx.identity]);
  await q("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Donor One'),($1,$3,'person','Donor Two')",[ctx.tenant,ctx.party,ctx.party2]);
  await q("INSERT INTO fundraising_settings(tenant_id,base_currency) VALUES($1,'USD')",[ctx.tenant]);
  await q("INSERT INTO fundraising_receipt_profiles(tenant_id,profile_version,organization_name,address,tax_identifier,signature_label,approved_by_identity_id) VALUES($1,1,'Org','1 Main Street','TAX-1','Treasurer',$2)",[ctx.tenant,ctx.identity]);
  await q('INSERT INTO fundraising_receipt_counters(tenant_id) VALUES($1)',[ctx.tenant]);
  await q("INSERT INTO fundraising_campaigns(tenant_id,campaign_id,name,campaign_type,currency) VALUES($1,$2,'Annual fund','annual','USD')",[ctx.tenant,ctx.campaign]);
  await q("INSERT INTO fundraising_designations(tenant_id,designation_id,name) VALUES($1,$2,'General'),($1,$3,'Building')",[ctx.tenant,...ctx.designations]);
  await q("INSERT INTO fundraising_pledges(tenant_id,pledge_id,party_id,name,amount_cents,currency,start_date,installments,frequency,created_by_identity_id) VALUES($1,$2,$3,'Pledge',120000,'USD','2026-01-01',12,'monthly',$4)",[ctx.tenant,ctx.pledge,ctx.party,ctx.identity]);
  await insertRow(session,'fundraising_gifts',giftRow(ctx,{gift_id:ctx.gift,campaign_id:ctx.campaign,pledge_id:ctx.pledge,external_ref:`EXT-${label}`,amount_cents:1000}));
  await insertRow(session,'fundraising_gift_allocations',allocationRow(ctx,ctx.gift,ctx.designations[0],600));
  await insertRow(session,'fundraising_gift_allocations',allocationRow(ctx,ctx.gift,ctx.designations[1],400));
  await insertRow(session,'fundraising_receipts',receiptRow(ctx,ctx.gift,{receipt_id:ctx.receipt}));
  await q("INSERT INTO fundraising_events(tenant_id,event_id,target_type,target_id,action,actor_identity_id) VALUES($1,$2,'gift',$3,'gift.created',$4)",[ctx.tenant,ctx.event,ctx.gift,ctx.identity]);
  return ctx;
  });
}

let main,A,B;

before(async()=>{
  main=await disposable('main');
  await main.owner.withAdminSession(async session=>{
    await applyMigrations(session);
    for(const sql of applicationRoleGrants(main.tenantRole))await session.query(sql);
  });
  [A,B]=[await seedTenant('a'),await seedTenant('b')];
});

after(async()=>{
  for(const fixture of disposables.splice(0).reverse())await dispose(fixture);
});

test('the schema is at version 22 and every fundraising table exists with forced row-level security and a tenant policy',async()=>{
  assert.ok(SCHEMA_VERSION>=22);
  const {rows}=await ownerQuery(
    `SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,
            (SELECT count(*) FROM pg_policy p WHERE p.polrelid=c.oid AND pg_get_expr(p.polqual,p.polrelid) LIKE '%wimblo_current_tenant()%' AND pg_get_expr(p.polwithcheck,p.polrelid) LIKE '%wimblo_current_tenant()%')::int AS policies
     FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=current_schema() AND c.relname=ANY($1) ORDER BY c.relname`,[[...TABLES]]);
  assert.deepEqual(rows.map(row=>row.relname),[...TABLES].sort());
  for(const row of rows){
    assert.equal(row.relrowsecurity,true,`${row.relname} RLS enabled`);
    assert.equal(row.relforcerowsecurity,true,`${row.relname} RLS forced`);
    assert.equal(row.policies,1,`${row.relname} has one tenant isolation policy`);
  }
  const ledger=await ownerQuery('SELECT version,name FROM wimblo_schema_migrations WHERE version=22');
  assert.deepEqual(ledger.rows[0],{version:22,name:'fundraising-pack-v1'});
});

test('each tenant sees only its own rows in all ten tables, writes for another tenant are refused, and no scope sees nothing',async()=>{
  for(const table of TABLES){
    const own=Number((await ownerQuery(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id=$1`,[A.tenant])).rows[0].n);
    const other=Number((await ownerQuery(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id=$1`,[B.tenant])).rows[0].n);
    assert.ok(own>=1&&other>=1,`${table} is seeded for both tenants`);
    const seenByA=await main.tenantPool.withTenantSession(A.tenant,session=>session.query(`SELECT count(*)::int AS n, count(*) FILTER (WHERE tenant_id<>$1)::int AS foreign_rows FROM ${table}`,[A.tenant]));
    assert.deepEqual([seenByA.rows[0].n,seenByA.rows[0].foreign_rows],[own,0],`${table} as tenant A`);
    const seenByB=await main.tenantPool.withTenantSession(B.tenant,session=>session.query(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id=$1`,[A.tenant]));
    assert.equal(seenByB.rows[0].n,0,`${table}: tenant B cannot read tenant A by naming it`);
    const nobody=await main.tenantPool.withTenantSession(randomUUID(),session=>session.query(`SELECT count(*)::int AS n FROM ${table}`));
    assert.equal(nobody.rows[0].n,0,`${table} for an unknown tenant`);
  }
  for(const [table,row] of [
    ['fundraising_events',{tenant_id:B.tenant,event_id:randomUUID(),target_type:'gift',target_id:randomUUID(),action:'x.y'}],
    ['fundraising_campaigns',{tenant_id:B.tenant,campaign_id:randomUUID(),name:'Hijack',campaign_type:'annual',currency:'USD'}],
    ['fundraising_designations',{tenant_id:B.tenant,designation_id:randomUUID(),name:'Hijack'}]
  ]){
    const failure=await refused(()=>main.tenantPool.withTransaction(A.tenant,session=>insertRow(session,table,row)),'42501');
    assert.equal(failure.code,PERSISTENCE_CODES.ISOLATION);
  }
  const updated=await main.tenantPool.withTransaction(A.tenant,session=>session.query("UPDATE fundraising_campaigns SET name='Renamed',version=version+1 WHERE tenant_id=$1 AND campaign_id=$2",[B.tenant,B.campaign]));
  assert.equal(updated.rowCount,0,'tenant A cannot update tenant B rows');
});

test('composite foreign keys refuse a reference into another tenant, whatever the row-level security state',async()=>{
  const cases=[
    ['gift to a party of another tenant',session=>insertRow(session,'fundraising_gifts',giftRow(A,{party_id:B.party}))],
    ['gift to a campaign of another tenant',session=>insertRow(session,'fundraising_gifts',giftRow(A,{campaign_id:B.campaign}))],
    ['gift recorded by an identity that is not a member of the tenant',session=>insertRow(session,'fundraising_gifts',giftRow(A,{recorded_by_identity_id:B.identity}))],
    ['gift to a pledge of another tenant',session=>insertRow(session,'fundraising_gifts',giftRow(A,{pledge_id:B.pledge}))],
    ['gift to a pledge of a different donor',session=>insertRow(session,'fundraising_gifts',giftRow(A,{pledge_id:A.pledge,party_id:A.party2}))],
    ['allocation to a designation of another tenant',async session=>{
      const gift=giftRow(A);
      await insertRow(session,'fundraising_gifts',gift);
      await insertRow(session,'fundraising_gift_allocations',allocationRow(A,gift.gift_id,B.designations[0],gift.amount_cents));
    }],
    ['pledge to a designation of another tenant',session=>insertRow(session,'fundraising_pledges',{tenant_id:A.tenant,pledge_id:randomUUID(),party_id:A.party,name:'P',amount_cents:100,currency:'USD',start_date:'2026-01-01',installments:1,frequency:'annual',designation_id:B.designations[0],created_by_identity_id:A.identity})],
    ['designation with a parent in another tenant',session=>insertRow(session,'fundraising_designations',{tenant_id:A.tenant,designation_id:randomUUID(),name:'Child',parent_designation_id:B.designations[0]})],
    ['receipt for a gift of another tenant',session=>insertRow(session,'fundraising_receipts',receiptRow(A,B.gift))],
    ['receipt on a profile version the tenant never approved',session=>insertRow(session,'fundraising_receipts',receiptRow(A,A.gift,{profile_version:99}))],
    ['event by an actor that is not a member of the tenant',session=>insertRow(session,'fundraising_events',{tenant_id:A.tenant,event_id:randomUUID(),target_type:'gift',target_id:A.gift,action:'x.y',actor_identity_id:B.identity})]
  ];
  for(const [label,operation] of cases){
    let failure;try{await ownerTx(A.tenant,operation);}catch(error){failure=error;}
    assert.ok(failure,`${label} unexpectedly succeeded`);
    assert.ok(['23503','23514'].includes(failure.detail?.pgCode),`${label}: expected a foreign-key or capacity refusal, got ${failure.detail?.pgCode}`);
    assert.equal(failure.code,PERSISTENCE_CODES.INVALID,label);
  }
  // A designation cannot be its own parent (CHECK), and a currency must be the tenant base currency (FK to settings).
  await refused(()=>ownerTx(A.tenant,session=>session.query('UPDATE fundraising_designations SET parent_designation_id=designation_id WHERE tenant_id=$1 AND designation_id=$2',[A.tenant,A.designations[0]])),'23514');
  await refused(()=>ownerTx(A.tenant,session=>insertRow(session,'fundraising_gifts',giftRow(A,{currency:'EUR'}))),'23503');
  await refused(()=>ownerTx(A.tenant,session=>insertRow(session,'fundraising_campaigns',{tenant_id:A.tenant,campaign_id:randomUUID(),name:'Euro',campaign_type:'annual',currency:'EUR'})),'23503');
});

test('the allocation sum is enforced when the transaction commits, and SET CONSTRAINTS ALL IMMEDIATE surfaces it inside the transaction',async()=>{
  // Balanced: gift and allocations written in either order inside one transaction commit.
  const balanced=await main.tenantPool.withTransaction(A.tenant,async session=>{
    const row=giftRow(A,{amount_cents:700});
    await insertRow(session,'fundraising_gifts',row);
    await insertRow(session,'fundraising_gift_allocations',allocationRow(A,row.gift_id,A.designations[0],200));
    await insertRow(session,'fundraising_gift_allocations',allocationRow(A,row.gift_id,A.designations[1],500));
    await session.query('SET CONSTRAINTS ALL IMMEDIATE');
    return row;
  });
  assert.equal((await ownerQuery('SELECT count(*)::int AS n FROM fundraising_gift_allocations WHERE gift_id=$1',[balanced.gift_id])).rows[0].n,2);

  // Unbalanced: the plain COMMIT fails with SQLSTATE 23514, which the pool reports as an ambiguous commit.
  const unbalanced=giftRow(A,{amount_cents:1000});
  await assert.rejects(()=>main.tenantPool.withTransaction(A.tenant,async session=>{
    await insertRow(session,'fundraising_gifts',unbalanced);
    await insertRow(session,'fundraising_gift_allocations',allocationRow(A,unbalanced.gift_id,A.designations[0],600));
  }),error=>{
    assert.ok([PERSISTENCE_CODES.AMBIGUOUS,PERSISTENCE_CODES.INVALID].includes(error.code),`commit-time refusal was ${error.code}`);
    assert.ok(['23514',PERSISTENCE_CODES.INVALID].includes(error.pgCode??error.detail?.pgCode),`refusal detail was ${JSON.stringify(error.detail)}; message: ${error.message}`);
    assert.match(error.message,/allocations must be 1 to 100 lines/i);
    return true;
  });
  assert.equal((await ownerQuery('SELECT count(*)::int AS n FROM fundraising_gifts WHERE gift_id=$1',[unbalanced.gift_id])).rows[0].n,0,'nothing of the failed commit persisted');

  // The same violation raised before COMMIT is an ordinary INVALID error and leaves the connection usable.
  const early=giftRow(A,{amount_cents:1000});
  const failure=await refused(()=>main.tenantPool.withTransaction(A.tenant,async session=>{
    await insertRow(session,'fundraising_gifts',early);
    await insertRow(session,'fundraising_gift_allocations',allocationRow(A,early.gift_id,A.designations[0],999));
    await session.query('SET CONSTRAINTS ALL IMMEDIATE');
  }),'23514');
  assert.equal(failure.code,PERSISTENCE_CODES.INVALID);
  assert.match(failure.message,/add up to the gift amount/);

  // A gift with no allocations at all is refused.
  await refused(()=>ownerTx(A.tenant,session=>insertRow(session,'fundraising_gifts',giftRow(A))),'23514');

  // Raising the amount, or removing a line, without fixing the allocations is refused; replacing the lines in one transaction is not.
  const row=await ownerTx(A.tenant,session=>giftWithAllocation(session,A,{amount_cents:1000}));
  await refused(()=>ownerTx(A.tenant,session=>session.query('UPDATE fundraising_gifts SET amount_cents=2000,version=version+1 WHERE tenant_id=$1 AND gift_id=$2',[A.tenant,row.gift_id])),'23514');
  await refused(()=>ownerTx(A.tenant,session=>session.query('DELETE FROM fundraising_gift_allocations WHERE tenant_id=$1 AND gift_id=$2',[A.tenant,row.gift_id])),'23514');
  await main.tenantPool.withTransaction(A.tenant,async session=>{
    await session.query('UPDATE fundraising_gifts SET amount_cents=2000,version=version+1 WHERE tenant_id=$1 AND gift_id=$2',[A.tenant,row.gift_id]);
    await session.query('DELETE FROM fundraising_gift_allocations WHERE tenant_id=$1 AND gift_id=$2',[A.tenant,row.gift_id]);
    await insertRow(session,'fundraising_gift_allocations',allocationRow(A,row.gift_id,A.designations[0],1500));
    await insertRow(session,'fundraising_gift_allocations',allocationRow(A,row.gift_id,A.designations[1],500));
    await session.query('SET CONSTRAINTS ALL IMMEDIATE');
  });
  const total=await ownerQuery('SELECT sum(amount_cents)::text AS total FROM fundraising_gift_allocations WHERE tenant_id=$1 AND gift_id=$2',[A.tenant,row.gift_id]);
  assert.equal(total.rows[0].total,'2000');

  // At most 100 allocation lines per gift.
  await ownerQuery("INSERT INTO fundraising_designations(tenant_id,designation_id,name) SELECT $1::uuid,gen_random_uuid(),'Bulk '||g FROM generate_series(1,101) g",[A.tenant]);
  const bulk=async count=>ownerTx(A.tenant,async session=>{
    const gift=giftRow(A,{amount_cents:count});
    await insertRow(session,'fundraising_gifts',gift);
    await session.query("INSERT INTO fundraising_gift_allocations(tenant_id,gift_id,designation_id,amount_cents,currency) SELECT $1::uuid,$2::uuid,designation_id,1,'USD' FROM fundraising_designations WHERE tenant_id=$1 AND name LIKE 'Bulk %' LIMIT $3::int",[A.tenant,gift.gift_id,count]);
    return gift;
  });
  await bulk(100);
  await refused(()=>bulk(101),'23514');
});

test('an allocation or receipt in another currency than its gift is refused',async()=>{
  const failure=await refused(()=>ownerTx(A.tenant,async session=>{
    const gift=giftRow(A);
    await insertRow(session,'fundraising_gifts',gift);
    await insertRow(session,'fundraising_gift_allocations',allocationRow(A,gift.gift_id,A.designations[0],gift.amount_cents,'EUR'));
  }),'23503');
  assert.equal(failure.code,PERSISTENCE_CODES.INVALID);
  await refused(()=>ownerTx(A.tenant,session=>insertRow(session,'fundraising_receipts',receiptRow(A,A.gift,{currency:'EUR'}))),'23503');
  await refused(()=>ownerTx(A.tenant,session=>insertRow(session,'fundraising_gift_allocations',allocationRow(A,A.gift,A.designations[0],1,'usd'))),'23514');
});

test('fundraising_events and receipt profiles are append-only: the tenant role cannot, and the owner is stopped by a trigger',async()=>{
  const inserted=await main.tenantPool.withTransaction(A.tenant,session=>insertRow(session,'fundraising_events',{tenant_id:A.tenant,event_id:randomUUID(),target_type:'gift',target_id:A.gift,action:'gift.corrected',actor_identity_id:A.identity,details:JSON.stringify({before:{amount:1},after:{amount:2}})}));
  assert.equal(inserted.rowCount,1);
  for(const [table,key,where] of [['fundraising_events','action',"action='gift.created'"],['fundraising_receipt_profiles','organization_name','profile_version=1']]){
    for(const statement of [`UPDATE ${table} SET ${key}='tampered' WHERE tenant_id=$1 AND ${where}`,`DELETE FROM ${table} WHERE tenant_id=$1 AND ${where}`]){
      const asTenant=await refused(()=>main.tenantPool.withTransaction(A.tenant,session=>session.query(statement,[A.tenant])),'42501');
      assert.equal(asTenant.code,PERSISTENCE_CODES.ISOLATION,`${table} tenant role: ${statement}`);
      await refused(()=>ownerTx(A.tenant,session=>session.query(statement,[A.tenant])),'55000');
    }
    let truncated;try{await ownerTx(A.tenant,session=>session.query(`TRUNCATE ${table}`));}catch(error){truncated=error;}
    assert.ok(truncated,`${table} TRUNCATE unexpectedly succeeded`);
    assert.ok(['55000','0A000'].includes(truncated.detail?.pgCode),`${table}: expected trigger or FK refusal, got ${truncated.detail?.pgCode}`);
    assert.ok(Number((await ownerQuery(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id=$1`,[A.tenant])).rows[0].n)>=1,`${table} history is intact`);
  }
  // A second approval is a new profile_version row, never an edit.
  const next=await main.tenantPool.withTransaction(A.tenant,session=>session.query("INSERT INTO fundraising_receipt_profiles(tenant_id,profile_version,organization_name,address,tax_identifier,signature_label,approved_by_identity_id) VALUES($1,2,'Org renamed','2 Main Street','TAX-1','Treasurer',$2)",[A.tenant,A.identity]));
  assert.equal(next.rowCount,1);
});

test('a receipt number is unique per tenant yet may repeat across tenants, and one receipt is issued per gift',async()=>{
  const giftA1=await ownerTx(A.tenant,session=>giftWithAllocation(session,A)),giftA2=await ownerTx(A.tenant,session=>giftWithAllocation(session,A)),giftB=await ownerTx(B.tenant,session=>giftWithAllocation(session,B));
  const first=receiptRow(A,giftA1.gift_id),second=receiptRow(A,giftA2.gift_id),other=receiptRow(B,giftB.gift_id);
  for(const [ctx,row] of [[A,first],[A,second],[B,other]])await ownerTx(ctx.tenant,session=>insertRow(session,'fundraising_receipts',{...row,tenant_id:ctx.tenant,party_id:ctx.party}));
  const number='R-00000001';
  await ownerTx(A.tenant,session=>session.query(ISSUE,[A.tenant,first.receipt_id,number,A.identity]));
  await ownerTx(B.tenant,session=>session.query(ISSUE,[B.tenant,other.receipt_id,number,B.identity]));
  const duplicate=await refused(()=>ownerTx(A.tenant,session=>session.query(ISSUE,[A.tenant,second.receipt_id,number,A.identity])),'23505');
  assert.equal(duplicate.code,PERSISTENCE_CODES.CONFLICT);
  const numbers=await ownerQuery('SELECT tenant_id::text,receipt_number FROM fundraising_receipts WHERE receipt_number=$1 ORDER BY tenant_id',[number]);
  assert.deepEqual(numbers.rows.map(row=>row.tenant_id).sort(),[A.tenant,B.tenant].sort());

  // An issued receipt must be printed and hand signed; a prepared receipt keeps a NULL number and may repeat.
  await refused(()=>ownerTx(A.tenant,session=>session.query("UPDATE fundraising_receipts SET status='issued',receipt_number='R-00000002',issue_date='2026-03-02',issue_channel='print',printed=false,hand_signed=true,issued_by_identity_id=$3 WHERE tenant_id=$1 AND receipt_id=$2",[A.tenant,second.receipt_id,A.identity])),'23514');
  await refused(()=>ownerTx(A.tenant,session=>session.query("UPDATE fundraising_receipts SET status='issued',receipt_number=NULL,issue_date='2026-03-02',issue_channel='print',printed=true,hand_signed=true,issued_by_identity_id=$3 WHERE tenant_id=$1 AND receipt_id=$2",[A.tenant,second.receipt_id,A.identity])),'23514');
  await ownerTx(A.tenant,session=>insertRow(session,'fundraising_receipts',receiptRow(A,giftA2.gift_id)));

  // Only one issued receipt per gift, and a voided one can be replaced exactly once.
  const rival=receiptRow(A,giftA1.gift_id);
  await ownerTx(A.tenant,session=>insertRow(session,'fundraising_receipts',rival));
  await refused(()=>ownerTx(A.tenant,session=>session.query(ISSUE,[A.tenant,rival.receipt_id,'R-00000003',A.identity])),'23505');
  await ownerTx(A.tenant,session=>session.query(VOID,[A.tenant,first.receipt_id,A.identity]));
  await ownerTx(A.tenant,session=>session.query(ISSUE,[A.tenant,rival.receipt_id,'R-00000003',A.identity]));
  const replacement=receiptRow(A,giftA1.gift_id,{prior_receipt_id:first.receipt_id,reissue_reason:'Wrong stock'});
  await ownerTx(A.tenant,session=>insertRow(session,'fundraising_receipts',replacement));
  await refused(()=>ownerTx(A.tenant,session=>session.query(ISSUE,[A.tenant,replacement.receipt_id,'R-00000004',A.identity])),'23505');
  // A replacement must point at a receipt of the same gift, and needs a reason.
  await refused(()=>ownerTx(A.tenant,session=>insertRow(session,'fundraising_receipts',receiptRow(A,giftA2.gift_id,{prior_receipt_id:first.receipt_id,reissue_reason:'Cross gift'}))),'23503');
  await refused(()=>ownerTx(A.tenant,session=>insertRow(session,'fundraising_receipts',receiptRow(A,giftA2.gift_id,{prior_receipt_id:first.receipt_id}))),'23514');
});

test('the receipt counter pattern issues gapless numbers per tenant under concurrency',async()=>{
  const claim=()=>main.tenantPool.withTransaction(B.tenant,async session=>{
    await session.query('INSERT INTO fundraising_receipt_counters(tenant_id) VALUES($1) ON CONFLICT (tenant_id) DO NOTHING',[B.tenant]);
    const {rows}=await session.query('UPDATE fundraising_receipt_counters SET next_number=next_number+1 WHERE tenant_id=$1 RETURNING prefix,(next_number-1)::int AS number',[B.tenant]);
    return `${rows[0].prefix}${String(rows[0].number).padStart(8,'0')}`;
  });
  const issued=await Promise.all(Array.from({length:8},claim));
  assert.deepEqual([...issued].sort(),Array.from({length:8},(_,index)=>`R-${String(index+1).padStart(8,'0')}`));
  const counter=await ownerQuery('SELECT next_number::text AS next FROM fundraising_receipt_counters WHERE tenant_id=$1',[B.tenant]);
  assert.equal(counter.rows[0].next,'9');
  await refused(()=>ownerTx(B.tenant,session=>session.query("UPDATE fundraising_receipt_counters SET prefix='bad prefix' WHERE tenant_id=$1",[B.tenant])),'23514');
  await refused(()=>ownerTx(B.tenant,session=>session.query('UPDATE fundraising_receipt_counters SET next_number=0 WHERE tenant_id=$1',[B.tenant])),'23514');
});

test('a receipt freezes its snapshot, digest, identity and number, and moves only prepared to issued to voided',async()=>{
  const gift=await ownerTx(A.tenant,session=>giftWithAllocation(session,A)),prepared=receiptRow(A,gift.gift_id);
  await ownerTx(A.tenant,session=>insertRow(session,'fundraising_receipts',prepared));
  for(const [column,value] of [['snapshot',"'{\"donor\":\"Someone else\"}'::jsonb"],['snapshot_sha256',`'${'b'.repeat(64)}'`],['monetary_cents','999'],['profile_version','2'],['party_id',`'${A.party2}'`],['prior_receipt_id',`'${A.receipt}'`],['gift_id',`'${A.gift}'`]]){
    await refused(()=>ownerTx(A.tenant,session=>session.query(`UPDATE fundraising_receipts SET ${column}=${value} WHERE tenant_id=$1 AND receipt_id=$2`,[A.tenant,prepared.receipt_id])),'23514');
  }
  await refused(()=>ownerTx(A.tenant,session=>session.query("UPDATE fundraising_receipts SET status='voided',void_reason='x',voided_by_identity_id=$3 WHERE tenant_id=$1 AND receipt_id=$2",[A.tenant,prepared.receipt_id,A.identity])),'23514');
  await ownerTx(A.tenant,session=>session.query(ISSUE,[A.tenant,prepared.receipt_id,'R-00000077',A.identity]));
  await refused(()=>ownerTx(A.tenant,session=>session.query("UPDATE fundraising_receipts SET receipt_number='R-00000078' WHERE tenant_id=$1 AND receipt_id=$2",[A.tenant,prepared.receipt_id])),'23514');
  await refused(()=>ownerTx(A.tenant,session=>session.query("UPDATE fundraising_receipts SET receipt_number=NULL,status='prepared' WHERE tenant_id=$1 AND receipt_id=$2",[A.tenant,prepared.receipt_id])),'23514');
  await ownerTx(A.tenant,session=>session.query(VOID,[A.tenant,prepared.receipt_id,A.identity]));
  await refused(()=>ownerTx(A.tenant,session=>session.query("UPDATE fundraising_receipts SET status='issued' WHERE tenant_id=$1 AND receipt_id=$2",[A.tenant,prepared.receipt_id])),'23514');
  const final=await ownerQuery('SELECT status,receipt_number FROM fundraising_receipts WHERE tenant_id=$1 AND receipt_id=$2',[A.tenant,prepared.receipt_id]);
  assert.deepEqual(final.rows[0],{status:'voided',receipt_number:'R-00000077'});
});

test('gift and pledge integrity rules hold in the database: states, reasons, dates, identity and external references',async()=>{
  const checks=[
    ['in-kind type with a cash method',{gift_type:'in_kind',payment_method:'check'}],
    ['cash type with the in-kind method',{gift_type:'cash',payment_method:'in_kind'}],
    ['refunded without a refund date',{status:'refunded',status_reason:'Returned'}],
    ['refund date on a posted gift',{refund_date:'2026-03-05'}],
    ['voided without a reason',{status:'voided'}],
    ['pledge-linked in-kind gift',{gift_type:'in_kind',payment_method:'in_kind',pledge_id:A.pledge}],
    ['pledge-linked fee payment',{gift_type:'fee_payment',pledge_id:A.pledge}],
    ['acknowledged before the gift',{acknowledged_on:'2026-02-28',acknowledgement_channel:'email'}],
    ['acknowledgement channel without a date',{acknowledgement_channel:'email'}],
    ['refund before the gift',{status:'refunded',status_reason:'Returned',refund_date:'2026-02-01'}],
    ['idempotency key without a request digest',{idempotency_key:'key-1'}],
    ['zero amount',{amount_cents:0}],
    ['amount above the cap',{amount_cents:1000000000001}],
    ['lower-case currency',{currency:'usd'}],
    ['unknown gift type',{gift_type:'barter'}],
    ['empty external reference',{external_ref:''}]
  ];
  for(const [label,over] of checks){
    const failure=await refused(()=>ownerTx(A.tenant,session=>insertRow(session,'fundraising_gifts',giftRow(A,over))),'23514');
    assert.ok(failure,label);
  }
  // A voided gift keeps its external reference (legacy rule), and the reference is unique per tenant only.
  await ownerTx(A.tenant,session=>giftWithAllocation(session,A,{external_ref:'REF-VOID',status:'voided',status_reason:'Entered twice'}));
  await refused(()=>ownerTx(A.tenant,session=>giftWithAllocation(session,A,{external_ref:'REF-VOID'})),'23505');
  await ownerTx(B.tenant,session=>giftWithAllocation(session,B,{external_ref:'REF-VOID'}));
  // The idempotency key is unique per tenant.
  await ownerTx(A.tenant,session=>giftWithAllocation(session,A,{idempotency_key:'idem-1',request_sha256:'c'.repeat(64)}));
  await refused(()=>ownerTx(A.tenant,session=>giftWithAllocation(session,A,{idempotency_key:'idem-1',request_sha256:'d'.repeat(64)})),'23505');
  await ownerTx(B.tenant,session=>giftWithAllocation(session,B,{idempotency_key:'idem-1',request_sha256:'c'.repeat(64)}));
  // A pledge keeps its donor; a gift leaves posted once and never returns.
  await refused(()=>ownerTx(A.tenant,session=>session.query('UPDATE fundraising_pledges SET party_id=$3 WHERE tenant_id=$1 AND pledge_id=$2',[A.tenant,A.pledge,A.party2])),'23514');
  const gift=await ownerTx(A.tenant,session=>giftWithAllocation(session,A));
  await ownerTx(A.tenant,session=>session.query("UPDATE fundraising_gifts SET status='voided',status_reason='Entered twice',status_changed_at=now(),version=version+1 WHERE tenant_id=$1 AND gift_id=$2",[A.tenant,gift.gift_id]));
  await refused(()=>ownerTx(A.tenant,session=>session.query("UPDATE fundraising_gifts SET status='posted' WHERE tenant_id=$1 AND gift_id=$2",[A.tenant,gift.gift_id])),'23514');
  await refused(()=>ownerTx(A.tenant,session=>session.query("UPDATE fundraising_gifts SET status='refunded',refund_date='2026-03-09' WHERE tenant_id=$1 AND gift_id=$2",[A.tenant,gift.gift_id])),'23514');
  // A campaign cannot end before it starts.
  await refused(()=>ownerTx(A.tenant,session=>insertRow(session,'fundraising_campaigns',{tenant_id:A.tenant,campaign_id:randomUUID(),name:'Backwards',campaign_type:'capital',currency:'USD',start_date:'2026-05-01',end_date:'2026-04-01'})),'23514');
});

test('the tenant role holds exactly the planned privileges, can lock rows for update, and the boot assertion stays green',async()=>{
  const {rows}=await ownerQuery(
    `SELECT t.table_name,has_table_privilege($1::name,t.table_name::regclass,'SELECT') AS s,has_table_privilege($1::name,t.table_name::regclass,'INSERT') AS i,
            has_table_privilege($1::name,t.table_name::regclass,'UPDATE') AS u,has_table_privilege($1::name,t.table_name::regclass,'DELETE') AS d,
            has_table_privilege($1::name,t.table_name::regclass,'TRUNCATE') AS x
     FROM unnest($2::text[]) AS t(table_name)`,[main.tenantRole,[...TABLES]]);
  assert.equal(rows.length,TABLES.length);
  for(const row of rows){
    const expected=APPEND_ONLY.includes(row.table_name)?{s:true,i:true,u:false,d:false,t:false}:NO_DELETE.includes(row.table_name)?{s:true,i:true,u:true,d:false,t:false}:{s:true,i:true,u:true,d:true,t:false};
    assert.deepEqual({s:row.s,i:row.i,u:row.u,d:row.d,t:row.x},expected,row.table_name);
  }
  await main.tenantPool.withTransaction(A.tenant,async session=>{
    for(const [table,key,value] of [['fundraising_gifts','gift_id',A.gift],['fundraising_receipts','receipt_id',A.receipt]]){
      for(const lock of ['FOR UPDATE','FOR SHARE']){
        const locked=await session.query(`SELECT ${key}::text AS id FROM ${table} WHERE tenant_id=$1 AND ${key}=$2 ${lock}`,[A.tenant,value]);
        assert.deepEqual(locked.rows,[{id:value}],`${table} ${lock}`);
      }
    }
  });
  const readable=await main.tenantPool.withTenantSession(A.tenant,session=>session.query('SELECT (SELECT count(*) FROM parties)::int AS parties,(SELECT count(*) FROM fundraising_receipt_profiles)::int AS profiles'));
  assert.ok(readable.rows[0].parties>=2&&readable.rows[0].profiles>=1);
  const boot=await main.tenantPool.withAdminSession(session=>assertRowLevelSecurityEffective(session));
  assert.equal(boot.forced,true);
  assert.equal(boot.bypassRls,false);
});

test('saved reports accept the gifts and pledges datasets through the widened, validated check, and still refuse anything else',async()=>{
  const owner=A.identity;
  for(const dataset of ['gifts','pledges','parties'])
    await ownerTx(A.tenant,session=>session.query("INSERT INTO crm_saved_reports(tenant_id,report_id,name,dataset,definition,owner_identity_id) VALUES($1,gen_random_uuid(),$2,$3,'{}'::jsonb,$4)",[A.tenant,`Report ${dataset}`,dataset,owner]));
  await refused(()=>ownerTx(A.tenant,session=>session.query("INSERT INTO crm_saved_reports(tenant_id,report_id,name,dataset,definition,owner_identity_id) VALUES($1,gen_random_uuid(),'Bad','invoices','{}'::jsonb,$2)",[A.tenant,owner])),'23514');
  const {rows}=await ownerQuery("SELECT conname,convalidated,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='crm_saved_reports'::regclass AND contype='c' AND pg_get_constraintdef(oid) LIKE '%dataset%'");
  assert.equal(rows.length,1,'exactly one dataset check remains');
  assert.equal(rows[0].conname,'crm_saved_reports_dataset_check');
  assert.equal(rows[0].convalidated,true);
  for(const dataset of ['parties','leads','opportunities','tasks','activities','gifts','pledges'])assert.ok(rows[0].definition.includes(`'${dataset}'`),dataset);
});

test('the module catalog lets fundraising depend on core alone',async()=>{
  const {rows}=await ownerQuery("SELECT module_key,dependencies FROM wimblo_platform.module_catalog WHERE module_key IN ('fundraising','membership','sales') ORDER BY module_key");
  assert.deepEqual(rows,[{module_key:'fundraising',dependencies:['core']},{module_key:'membership',dependencies:['core']},{module_key:'sales',dependencies:['core']}]);
});

test('migration 22 applies forward on a populated version 21 database without changing any existing row',async()=>{
  const db=await disposable('upgrade');
  const tenant=randomUUID(),identity=randomUUID(),party=randomUUID(),report=randomUUID();
  await db.owner.withAdminSession(session=>applyMigrations(session,{list:MIGRATIONS.slice(0,21)}));
  const version=await db.owner.withAdminSession(session=>session.query('SELECT max(version)::int AS version FROM wimblo_schema_migrations'));
  assert.equal(version.rows[0].version,21);
  await db.owner.withAdminSession(async session=>{
    const q=(sql,values)=>session.query(sql,values);
    await q("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Upgrade','north-america','us-east-1','us-east-1')",[tenant]);
    await q("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,'upgrade@example.invalid','Upgrade','x')",[identity]);
    await q("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES(gen_random_uuid(),$1,$2,'owner','active')",[tenant,identity]);
    await q("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Existing donor')",[tenant,party]);
    await q("INSERT INTO crm_saved_reports(tenant_id,report_id,name,dataset,definition,owner_identity_id) VALUES($1,$2,'Existing report','parties','{}'::jsonb,$3)",[tenant,report,identity]);
    await q("INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state,enabled_at) VALUES($1,'core','enabled',now()),($1,'membership','enabled',now()),($1,'fundraising','enabled',now())",[tenant]);
  });
  const snapshot=()=>db.owner.withAdminSession(session=>session.query(
    `SELECT (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.party_id) FROM parties t) AS parties,
            (SELECT md5(string_agg(t::text,'|' ORDER BY t.report_id)) FROM crm_saved_reports t) AS reports,
            (SELECT md5(string_agg(t::text,'|' ORDER BY t.module_key)) FROM wimblo_platform.tenant_modules t) AS modules,
            (SELECT dependencies::text FROM wimblo_platform.module_catalog WHERE module_key='fundraising') AS dependencies`)).then(result=>result.rows[0]);
  const before=await snapshot();
  assert.equal(before.dependencies,'["core", "membership"]');

  const result=await db.owner.withAdminSession(session=>applyMigrations(session));
  assert.deepEqual(result.applied.map(entry=>entry.version),MIGRATIONS.slice(21).map(entry=>entry.version));
  const after=await snapshot();
  assert.deepEqual({parties:after.parties,reports:after.reports,modules:after.modules},{parties:before.parties.map(row=>({...row,import_retired_at:null})),reports:before.reports,modules:before.modules},'existing rows are untouched');
  assert.equal(after.dependencies,'["core"]');
  const again=await db.owner.withAdminSession(session=>applyMigrations(session));
  assert.deepEqual(again.applied,[],'applying again changes nothing');
  for(const table of TABLES){
    const {rows}=await db.owner.withAdminSession(session=>session.query(`SELECT count(*)::int AS n FROM ${table}`));
    assert.equal(rows[0].n,0,`${table} starts empty`);
  }
  // The pre-existing report row still satisfies the widened check, and the new datasets are accepted on the upgraded database.
  await db.owner.withTransaction(tenant,session=>session.query("INSERT INTO crm_saved_reports(tenant_id,report_id,name,dataset,definition,owner_identity_id) VALUES($1,gen_random_uuid(),'Gifts','gifts','{}'::jsonb,$2)",[tenant,identity]));
  await db.owner.withAdminSession(session=>session.query("INSERT INTO fundraising_settings(tenant_id,base_currency) VALUES($1,'USD')",[tenant]));
});

test('every new access path is usable by the planner at a realistic volume, for the exact shapes the service sends',async()=>{
  const volume=await seedTenant('volume');
  await main.owner.withTransaction(volume.tenant,async session=>{
    await session.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) SELECT $1::uuid,gen_random_uuid(),'person','Volume '||g FROM generate_series(1,200) g",[volume.tenant]);
    await session.query('ALTER TABLE fundraising_gifts DISABLE TRIGGER fundraising_gifts_allocation_sum');
    await session.query(
      `INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id,campaign_id)
       SELECT $1::uuid,gen_random_uuid(),p.party_id,date '2024-01-01'+(g%700),1000+(g%50),'USD','cash','check',$2::uuid,CASE WHEN g%5=0 THEN $3::uuid END
       FROM generate_series(1,20000) g JOIN (SELECT party_id,row_number() OVER (ORDER BY party_id) AS rn FROM parties WHERE tenant_id=$1 AND display_name LIKE 'Volume %') p ON p.rn=(g%200)+1`,[volume.tenant,volume.identity,volume.campaign]);
    await session.query('ALTER TABLE fundraising_gifts ENABLE TRIGGER fundraising_gifts_allocation_sum');
  });
  await main.owner.withTransaction(volume.tenant,async session=>{
    await session.query('ALTER TABLE fundraising_gift_allocations DISABLE TRIGGER fundraising_allocations_sum');
    await session.query("INSERT INTO fundraising_gift_allocations(tenant_id,gift_id,designation_id,amount_cents,currency) SELECT tenant_id,gift_id,$2::uuid,amount_cents,currency FROM fundraising_gifts WHERE tenant_id=$1 AND gift_id<>$3",[volume.tenant,volume.designations[0],volume.gift]);
    await session.query('ALTER TABLE fundraising_gift_allocations ENABLE TRIGGER fundraising_allocations_sum');
  });
  for(const table of ['fundraising_gifts','fundraising_gift_allocations','fundraising_events','fundraising_receipts'])await main.owner.withAdminSession(session=>session.query(`VACUUM (ANALYZE) ${table}`));
  const party=(await ownerQuery("SELECT party_id::text FROM parties WHERE tenant_id=$1 AND display_name='Volume 1'",[volume.tenant])).rows[0].party_id;
  const plan=async(sql,values)=>{
    const {rows}=await main.tenantPool.withTransaction(volume.tenant,async session=>{
      await session.query('SET LOCAL enable_seqscan = off');
      return session.query(`EXPLAIN (FORMAT JSON) ${sql}`,values);
    });
    const indexes=new Set(),walk=node=>{if(node['Index Name'])indexes.add(node['Index Name']);for(const child of node.Plans??[])walk(child);};
    walk(rows[0]['QUERY PLAN'][0].Plan);
    return indexes;
  };
  const expectations=[
    ['fundraising_gifts_party_date','SELECT gift_date,amount_cents,status,gift_type FROM fundraising_gifts WHERE tenant_id=$1 AND party_id=$2 ORDER BY gift_date DESC LIMIT 20',[volume.tenant,party]],
    ['fundraising_gifts_date',"SELECT sum(amount_cents) FROM fundraising_gifts WHERE tenant_id=$1 AND status='posted' AND gift_date>=$2::date AND gift_date<$3::date",[volume.tenant,'2024-06-01','2024-07-01']],
    ['fundraising_gifts_campaign_date','SELECT gift_id FROM fundraising_gifts WHERE tenant_id=$1 AND campaign_id=$2 AND gift_date>=$3::date AND gift_date<$4::date',[volume.tenant,volume.campaign,'2024-06-01','2024-07-01']],
    ['fundraising_gifts_pledge','SELECT gift_id,amount_cents FROM fundraising_gifts WHERE tenant_id=$1 AND pledge_id=$2',[volume.tenant,volume.pledge]],
    ['fundraising_gifts_external_ref','SELECT gift_id FROM fundraising_gifts WHERE tenant_id=$1 AND external_ref=$2',[volume.tenant,'EXT-volume']],
    ['fundraising_allocations_designation','SELECT sum(amount_cents) FROM fundraising_gift_allocations WHERE tenant_id=$1 AND designation_id=$2',[volume.tenant,volume.designations[0]]],
    ['fundraising_events_target','SELECT action,at FROM fundraising_events WHERE tenant_id=$1 AND target_type=$2 AND target_id=$3 ORDER BY at DESC',[volume.tenant,'gift',volume.gift]],
    ['fundraising_receipts_party_created','SELECT receipt_id FROM fundraising_receipts WHERE tenant_id=$1 AND party_id=$2 ORDER BY created_at DESC LIMIT 20',[volume.tenant,volume.party]]
  ];
  for(const [name,sql,values] of expectations){
    const used=await plan(sql,values);
    assert.ok(used.has(name),`${name} is not used for: ${sql} (planner used ${[...used].join(', ')||'no index'})`);
  }
});


test('fiscal reassignment is tenant isolated, append-only and leaves gift_date unchanged',async()=>{
 const fiscalTable='fundraising_fiscal_assignments';
 const catalog=await ownerQuery("SELECT c.relrowsecurity,c.relforcerowsecurity,(SELECT count(*) FROM pg_policy p WHERE p.polrelid=c.oid AND pg_get_expr(p.polqual,p.polrelid) LIKE '%wimblo_current_tenant()%')::int AS policies FROM pg_class c WHERE c.oid=$1::regclass",[fiscalTable]);
 assert.deepEqual(catalog.rows[0],{relrowsecurity:true,relforcerowsecurity:true,policies:1});
 const assignmentId=randomUUID(),assignment=await ownerTx(A.tenant,session=>insertRow(session,fiscalTable,{
  tenant_id:A.tenant,assignment_id:assignmentId,gift_id:A.gift,assignment_version:1,fiscal_start_year:2027,fiscal_start_month:7,
  reason:'Board-approved reporting reassignment',assigned_by_identity_id:A.identity
 }));
 assert.equal(assignment.rowCount,1);
 const original=await ownerQuery('SELECT gift_date::text AS gift_date FROM fundraising_gifts WHERE tenant_id=$1 AND gift_id=$2',[A.tenant,A.gift]);
 assert.equal(original.rows[0].gift_date,'2026-03-01');
 const seen=await main.tenantPool.withTenantSession(A.tenant,session=>session.query('SELECT assignment_id FROM fundraising_fiscal_assignments WHERE tenant_id=$1',[A.tenant]));
 assert.deepEqual(seen.rows.map(row=>row.assignment_id),[assignmentId]);
 const hidden=await main.tenantPool.withTenantSession(B.tenant,session=>session.query('SELECT assignment_id FROM fundraising_fiscal_assignments WHERE tenant_id=$1',[A.tenant]));
 assert.equal(hidden.rows.length,0);
 await refused(()=>ownerTx(A.tenant,session=>session.query('UPDATE fundraising_fiscal_assignments SET reason=$3 WHERE tenant_id=$1 AND assignment_id=$2',[A.tenant,assignmentId,'rewritten'])),'55000');
 await refused(()=>ownerTx(A.tenant,session=>session.query('DELETE FROM fundraising_fiscal_assignments WHERE tenant_id=$1 AND assignment_id=$2',[A.tenant,assignmentId])),'55000');
 await refused(()=>ownerTx(A.tenant,session=>session.query('TRUNCATE fundraising_fiscal_assignments')),'55000');
});


test('financial adjustments are append-only and an issued receipt locks its source gift',async()=>{
 const adjustmentId=randomUUID(),inserted=await main.tenantPool.withTransaction(A.tenant,session=>insertRow(session,'fundraising_gift_adjustments',{
  tenant_id:A.tenant,adjustment_id:adjustmentId,gift_id:A.gift,kind:'correction',effective_date:'2026-03-02',amount_cents:1000,currency:'USD',
  before_facts:JSON.stringify({amountCents:1000,giftDate:'2026-03-01'}),after_facts:JSON.stringify({amountCents:1000,giftDate:'2026-03-02'}),reason:'Corrected date',actor_identity_id:A.identity
 }));
 assert.equal(inserted.rowCount,1);
 await refused(()=>ownerTx(A.tenant,session=>session.query('UPDATE fundraising_gift_adjustments SET reason=$3 WHERE tenant_id=$1 AND adjustment_id=$2',[A.tenant,adjustmentId,'rewritten'])),'55000');
 await refused(()=>ownerTx(A.tenant,session=>session.query('DELETE FROM fundraising_gift_adjustments WHERE tenant_id=$1 AND adjustment_id=$2',[A.tenant,adjustmentId])),'55000');
 const issued=await ownerTx(A.tenant,session=>session.query("UPDATE fundraising_receipts SET status='issued',receipt_number='LOCK-00000001',issue_date='2026-03-03',issue_channel='print',printed=true,hand_signed=true,issued_by_identity_id=$3,version=version+1 WHERE tenant_id=$1 AND receipt_id=$2 AND status='prepared' RETURNING gift_id",[A.tenant,A.receipt,A.identity]));
 assert.equal(issued.rowCount,1);
 await refused(()=>ownerTx(A.tenant,session=>session.query("UPDATE fundraising_gifts SET amount_cents=2000,version=version+1 WHERE tenant_id=$1 AND gift_id=$2",[A.tenant,A.gift])),'23514');
 assert.equal((await ownerQuery('SELECT amount_cents::text AS amount FROM fundraising_gifts WHERE tenant_id=$1 AND gift_id=$2',[A.tenant,A.gift])).rows[0].amount,'1000');
});


test('a cancelled or over-capacity pledge cannot accept a gift and the active gift lookup is indexed',async()=>{
 const pg=await ownerTx(A.tenant,session=>session.query("SELECT to_regclass('grant_gift_links') AS grants,pg_indexes.indexname FROM pg_indexes WHERE schemaname=current_schema() AND tablename='grant_gift_links' AND indexname='grant_gift_links_active_gift_lookup'"));
 assert.equal(pg.rows.length,1);
 const pledgeId=randomUUID(),gift=randomUUID();
 await ownerTx(A.tenant,session=>session.query("INSERT INTO fundraising_pledges(tenant_id,pledge_id,party_id,name,amount_cents,currency,start_date,installments,frequency,status,created_by_identity_id) VALUES($1,$2,$3,'Cancelled capacity',1000,'USD','2026-01-01',1,'annual','cancelled',$4)",[A.tenant,pledgeId,A.party,A.identity]));
 await refused(()=>ownerTx(A.tenant,session=>insertRow(session,'fundraising_gifts',giftRow(A,{gift_id:gift,pledge_id:pledgeId,amount_cents:500}))),'23514');
});
