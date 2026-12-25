import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const base='/api/fundraising';
const sha256=value=>createHash('sha256').update(value).digest('hex');

async function fixture(t){
 const {origin,accounts,tenantPool,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeFundraising:true});
 const {desktop:a}=accounts,{tenantId}=a;
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email:a.owner.email,password:a.owner.password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(a.owner.secret)}});
 assert.equal(verified.status(),200);
 const {csrfToken}=await verified.json();
 const call=async(url,data,expected=200,method=data?'POST':'GET')=>{
  const response=await client.fetch(url,{method,data,headers:{'X-CSRF-Token':csrfToken,'Idempotency-Key':randomUUID()}});
  const body=await response.json();
  assert.equal(response.status(),expected,method+' '+url+' '+JSON.stringify(body));
  return body;
 };
 await call(base+'/settings',{baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,expectedVersion:0},200,'PUT');
 const {party:{partyId}}=await call('/api/crm/people',{firstName:'Led',lastName:'Ger',displayName:'Led Ger',status:'active'},201);
 const {designation:{designationId}}=await call(base+'/designations',{name:'Community fund',accountCode:'4000'},201);
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const write=(sql,...params)=>tenantPool.withTransaction(tenantId,db=>db.query(sql,[tenantId,...params]));
 const pledge=async(amountCents=10000)=>(await call(base+'/pledges',{partyId,name:'Annual pledge',amountCents,startDate:'2025-01-01',installments:4,frequency:'quarterly',designationId},201)).pledge.pledgeId;
 const gift=async(amountCents,{pledgeId=null,expected=201}={})=>(await call(base+'/gifts',{partyId,giftDate:'2025-07-05',amountCents,currency:'USD',giftType:'cash',
  paymentMethod:'check',giftKind:pledgeId?'pledge_payment':'one_time',pledgeId,allocations:[{designationId,amountCents}]},expected)).gift;
 const correct=(g,change,expected=200)=>call(`${base}/gifts/${g.giftId}/corrections`,{expectedVersion:g.version,reason:'Bank correction',...change},expected);
 const admin=async action=>{
  const url=localDatabaseUrl();url.pathname='/'+database;
  const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
  try{return await db.withTransaction(tenantId,action);}finally{await db.end();}
 };
 return {call,tenantPool,tenantId,partyId,designationId,rows,write,pledge,gift,correct,admin};
}

test('migration 77 repairs the pledge gift guard, the allocation balance scope and historical source reuse',async t=>{
 const {call,tenantPool,tenantId,partyId,designationId,rows,write,pledge,gift,correct,admin}=await fixture(t);
 const giftCheck=error=>error.detail?.pgCode==='23514';

 await t.test('a bounced cheque on a cancelled pledge can be voided, refunded or corrected but never added or increased',async()=>{
  const pledgeId=await pledge();
  const bounced=await gift(1000,{pledgeId}),refunded=await gift(1100,{pledgeId}),reduced=await gift(1200,{pledgeId}),loose=await gift(500);
  await write("UPDATE fundraising_pledges SET status='cancelled',version=version+1 WHERE tenant_id=$1 AND pledge_id=$2",pledgeId);
  await call(`${base}/gifts/${bounced.giftId}/void`,{expectedVersion:bounced.version,reason:'Cheque bounced'});
  await call(`${base}/gifts/${refunded.giftId}/refund`,{expectedVersion:refunded.version,reason:'Returned',refundDate:'2025-07-20'});
  const {gift:smaller}=await correct(reduced,{amountCents:900,allocations:[{designationId,amountCents:900}]});
  const {gift:noted}=await correct(smaller,{notes:'Bank fee withheld'});
  await correct(noted,{amountCents:1300,allocations:[{designationId,amountCents:1300}]},400);
  await correct(loose,{pledgeId,giftKind:'pledge_payment'},400);
  await gift(100,{pledgeId,expected:400});
  await assert.rejects(write("UPDATE fundraising_gifts SET pledge_id=$3 WHERE tenant_id=$1 AND gift_id=$2",loose.giftId,pledgeId),giftCheck);
  await assert.rejects(write("UPDATE fundraising_gifts SET status='posted' WHERE tenant_id=$1 AND gift_id=$2",bounced.giftId),giftCheck);
  assert.deepEqual((await rows('SELECT status,amount_cents::int AS amount FROM fundraising_gifts WHERE tenant_id=$1 AND pledge_id=$2 ORDER BY amount_cents',pledgeId)),
   [{status:'posted',amount:900},{status:'voided',amount:1000},{status:'refunded',amount:1100}]);
 });

 await t.test('an already over-filled pledge lets a gift be reduced but nothing be added',async()=>{
  const pledgeId=await pledge();
  const first=await gift(6000,{pledgeId}),second=await gift(4000,{pledgeId}),loose=await gift(500),gone=await gift(300,{pledgeId:await pledge()});
  // A legacy state: the pledge holds more than its committed amount.
  await write('UPDATE fundraising_pledges SET amount_cents=8000,version=version+1 WHERE tenant_id=$1 AND pledge_id=$2',pledgeId);
  const {gift:smaller}=await correct(first,{amountCents:5500,allocations:[{designationId,amountCents:5500}]});
  await correct(smaller,{amountCents:5600,allocations:[{designationId,amountCents:5600}]},409);
  await correct(loose,{pledgeId,giftKind:'pledge_payment'},409);
  await assert.rejects(write('UPDATE fundraising_gifts SET amount_cents=amount_cents+1 WHERE tenant_id=$1 AND gift_id=$2',smaller.giftId),giftCheck,'increase');
  await assert.rejects(write('UPDATE fundraising_gifts SET pledge_id=$3 WHERE tenant_id=$1 AND gift_id=$2',gone.giftId,pledgeId),giftCheck,'move onto the pledge');
  await call(`${base}/gifts/${second.giftId}/void`,{expectedVersion:second.version,reason:'Cheque bounced'});
  await write('UPDATE fundraising_pledges SET amount_cents=5000,version=version+1 WHERE tenant_id=$1 AND pledge_id=$2',pledgeId);
  await assert.rejects(write("UPDATE fundraising_gifts SET status='posted' WHERE tenant_id=$1 AND gift_id=$2",second.giftId),giftCheck,'re-post');
 });

 await t.test('allocation balance is checked for the changed gift only, with the same guarantees',async()=>{
  const broken=await gift(700),healthy=await gift(800);
  // Corrupt one unrelated gift as a restore would, with the constraint triggers bypassed.
  await admin(async session=>{
   await session.query("SET LOCAL session_replication_role='replica'");
   await session.query('UPDATE fundraising_gift_allocations SET amount_cents=1 WHERE tenant_id=$1 AND gift_id=$2',[tenantId,broken.giftId]);
  });
  await correct(healthy,{amountCents:850,allocations:[{designationId,amountCents:850}]});
  // The operator's query and repair, as written in the runbook.
  const [,find]=(await readFile(root+'docs/operations/FUNDRAISING-PACK-V1.md','utf8')).match(/```sql\n(SELECT g\.gift_id[\s\S]*?)```/)??[];
  assert.ok(find,'the runbook carries the unbalanced-gift query');
  const unbalanced=()=>tenantPool.withTenantSession(tenantId,async db=>(await db.query(find)).rows.map(row=>row.gift_id));
  assert.deepEqual(await unbalanced(),[broken.giftId]);
  await correct(broken,{allocations:[{designationId,amountCents:700}]});
  assert.deepEqual(await unbalanced(),[]);
  const balanced=error=>error.detail?.pgCode==='23514';
  await write("INSERT INTO fundraising_designations(tenant_id,designation_id,name) SELECT $1,gen_random_uuid(),'Line '||n FROM generate_series(1,101) n");
  const other=(await rows("SELECT designation_id FROM fundraising_designations WHERE tenant_id=$1 AND name='Line 1'"))[0].designation_id;
  const clear='DELETE FROM fundraising_gift_allocations WHERE tenant_id=$1 AND gift_id=$2';
  await assert.rejects(write("INSERT INTO fundraising_gift_allocations(tenant_id,gift_id,designation_id,amount_cents,currency) VALUES($1,$2,$3,5,'USD')",healthy.giftId,other),balanced,'wrong sum');
  await assert.rejects(write('UPDATE fundraising_gift_allocations SET amount_cents=amount_cents+1 WHERE tenant_id=$1 AND gift_id=$2',healthy.giftId),balanced,'changed sum');
  await assert.rejects(write(clear,healthy.giftId),balanced,'no lines');
  await assert.rejects(tenantPool.withTransaction(tenantId,async db=>{
   await db.query(clear,[tenantId,healthy.giftId]);
   await db.query(`INSERT INTO fundraising_gift_allocations(tenant_id,gift_id,designation_id,amount_cents,currency)
    SELECT $1,$2,designation_id,CASE WHEN row_number() OVER()=1 THEN 750 ELSE 1 END,'USD' FROM fundraising_designations WHERE tenant_id=$1 AND name LIKE 'Line %'`,[tenantId,healthy.giftId]);
  }),balanced,'101 lines');
  const donor=await gift(600);
  await assert.rejects(write('UPDATE fundraising_gift_allocations SET gift_id=$3,designation_id=$4 WHERE tenant_id=$1 AND gift_id=$2',donor.giftId,healthy.giftId,other),balanced,'moving a line breaks both gifts');
 });

 await t.test('one legacy export file supports many historical pledges while references stay unique',async()=>{
  const source=sha256('legacy export '+tenantId),terms={partyId,name:'Legacy pledge',amountCents:4000,startDate:'2023-01-31',installments:4,frequency:'quarterly',designationId,importSourceSha256:source};
  const first=(await call(base+'/pledge-imports',{...terms,externalRef:'OLD-1'},201)).pledge;
  const second=(await call(base+'/pledge-imports',{...terms,externalRef:'OLD-2'},201)).pledge;
  assert.notEqual(first.pledgeId,second.pledgeId);
  await call(base+'/pledge-imports',{...terms,externalRef:'OLD-1',amountCents:4001},409);
  await call(base+'/pledge-imports',{...terms,externalRef:'OLD-1',importSourceSha256:sha256('another file')},409);
  const paid=await gift(1000,{pledgeId:first.pledgeId});
  const replay=(await call(base+'/pledge-imports',{...terms,externalRef:'OLD-1'})).pledge;
  const read=(await call(`${base}/pledges/${first.pledgeId}`)).pledge;
  assert.ok(paid.giftId);
  assert.equal(replay.replayed,true);
  assert.equal(replay.receivedCents,1000);
  assert.equal(replay.balanceCents,3000);
  assert.ok(replay.schedule.length);
  assert.deepEqual(replay,{...read,replayed:true});
 });
});

test('donor summary and the fiscal-year report agree when a gift is reassigned into the previous year',async t=>{
 const {call,partyId,gift}=await fixture(t);
 await gift(700);
 const moved=await gift(900);
 await call(`${base}/gifts/${moved.giftId}/fiscal-assignment`,{expectedVersion:moved.version,fiscalStartYear:2024,reason:'Belongs to the earlier appeal'});
 const {summary:donor}=await call(`${base}/parties/${partyId}/summary?asOf=2025-08-01`);
 const {summary:report}=await call(base+'/summary?groupBy=fiscal_year');
 const byYear=Object.fromEntries(report.rows.map(row=>[row.label,row.totalCents]));
 assert.deepEqual(byYear,{'2024–2025':900,'2025–2026':700});
 assert.equal(donor.currentFiscalYear.totalCents,byYear[donor.currentFiscalYear.label]);
 assert.equal(donor.previousFiscalYear.totalCents,byYear[donor.previousFiscalYear.label]);
 assert.equal((await call(`${base}/parties/${partyId}/summary?asOf=2025-07-04`)).summary.lifetimeCents,0,'the overall as-of date still bounds every total');
});

test('void and refund with an issued individual receipt conflict without side effects and succeed once it is voided',async t=>{
 const {call,gift,rows}=await fixture(t);
 await call(base+'/receipt-profile',{organizationName:'Local Test Foundation',address:'1 Example Street',taxIdentifier:'00-0000000',
  signatureLabel:'Fixture treasurer',customFooter:'Test only',approved:true,expectedProfileVersion:0},201);
 await call(base+'/receipt-policy',{jurisdictionCode:'US-CA',receiptWording:'Synthetic receipt wording for tests only.',statementWording:'Synthetic statement wording for tests only.',
   statementTitle:'Giving statement',includeReceiptedGifts:true,effectiveFrom:'2025-01-01',approvalReference:'SYNTHETIC-TEST-1',approved:true,expectedVersion:0},201);
 const state=giftId=>rows(`SELECT g.status,g.version,
  (SELECT count(*)::int FROM fundraising_events e WHERE e.tenant_id=$1 AND e.target_id=g.gift_id) AS events,
  (SELECT count(*)::int FROM fundraising_gift_adjustments a WHERE a.tenant_id=$1 AND a.gift_id=g.gift_id) AS adjustments
  FROM fundraising_gifts g WHERE g.tenant_id=$1 AND g.gift_id=$2`,giftId);
 for(const [action,extra,status] of [['void',{},'voided'],['refund',{refundDate:'2025-07-20'},'refunded']]){
  const g=await gift(900);
  const {receipt:prepared}=await call(base+'/receipts',{giftId:g.giftId,profileVersion:1,benefitsAssessment:'None provided',revenueClassification:'Contribution'},201);
  const url=base+'/receipts/'+prepared.receiptId;
  const {receipt:issued}=await call(url+'/issue',{expectedVersion:prepared.version,snapshotSha256:prepared.snapshotSha256,
   issueDate:'2025-07-06',channel:'print',printed:true,handSigned:true});
  const before=await state(g.giftId),command={expectedVersion:before[0].version,reason:'Returned',...extra};
  await call(`${base}/gifts/${g.giftId}/${action}`,command,409);
  assert.deepEqual(await state(g.giftId),before,action+' changed nothing');
  await call(url+'/void',{expectedVersion:issued.version,reason:'Release the gift'});
  await call(`${base}/gifts/${g.giftId}/${action}`,command);
  assert.equal((await state(g.giftId))[0].status,status);
 }
});
