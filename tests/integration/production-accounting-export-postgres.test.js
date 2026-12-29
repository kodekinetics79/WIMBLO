// Accounting export against real PostgreSQL: each posted gift leaves once, later changes leave as new entries, and a batch never changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {applyMigrations,applicationRoleGrants,createPostgresPool} from '../../server/persistence/index.js';
import {createCrmRepository} from '../../server/production/crmRepository.js';
import {createFundraisingRepository} from '../../server/production/fundraisingRepository.js';
import {createFundraisingService} from '../../server/production/fundraisingService.js';
import {createAccountingExport} from '../../server/production/accountingExport.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createSensitiveAuditService} from '../../server/production/sensitiveAuditService.js';
import {runWithAuditSession} from '../../server/production/auditContext.js';

const baseValue=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const identifier=value=>{assert.match(value,/^[a-z_][a-z0-9_]{0,62}$/);return `"${value}"`;};
const allow={authorize:async()=>({allowed:true,state:'enabled'})};

async function fixture(t){
 const base=new URL(baseValue);assert.equal(base.hostname,'127.0.0.1');assert.equal(base.port,'57733');
 const stamp=`${process.pid}_${randomBytes(6).toString('hex')}`,ownerRole=`acct_o_${stamp}`,runtimeRole=`acct_t_${stamp}`,database=`acct_${stamp}`,password=randomBytes(24).toString('hex');
 const admin=createPostgresPool({connectionString:base.toString(),max:1,acquireAttempts:1}),pools=[];
 t.after(async()=>{
  for(const pool of pools)await pool.end().catch(()=>{});
  await admin.withAdminSession(async s=>{
   await s.query(`DROP DATABASE IF EXISTS ${identifier(database)} WITH (FORCE)`);
   await s.query(`DROP ROLE IF EXISTS ${identifier(runtimeRole)}`);await s.query(`DROP ROLE IF EXISTS ${identifier(ownerRole)}`);
  });
  await admin.end();
 });
 await admin.withAdminSession(async s=>{
  for(const [role,rls] of [[ownerRole,'BYPASSRLS'],[runtimeRole,'NOBYPASSRLS']])await s.query(`CREATE ROLE ${identifier(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE ${rls} PASSWORD '${password}'`);
  await s.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(ownerRole)}`);
 });
 const poolFor=role=>{const url=new URL(base);url.pathname=`/${database}`;url.username=role;url.password=password;
  const pool=createPostgresPool({connectionString:url.toString(),max:6,acquireAttempts:1});pools.push(pool);return pool;};
 const owner=poolFor(ownerRole);
 await owner.withAdminSession(async s=>{await applyMigrations(s);for(const grant of applicationRoleGrants(runtimeRole))await s.query(grant);});
 const tenantPool=poolFor(runtimeRole),auditService=createSensitiveAuditService({tenantPool}),moduleService=createModuleService({tenantPool});
 const crm=createCrmRepository({tenantPool,auditService}),statements=[];
 const fundraising=createFundraisingService({repository:createFundraisingRepository({tenantPool}),moduleService:allow});
 const exporter=createAccountingExport({tenantPool,moduleService:allow,clock:()=>new Date()});
 const world=async()=>{
  const T=randomUUID(),A=randomUUID(),des=randomUUID(),building=randomUUID();
  const context={tenantId:T,identityId:A,tenant:{status:'active'},membership:{status:'active',role:'owner',version:1}};
  const run=fn=>runWithAuditSession(context,fn);
  const input={tenantId:T,actorIdentityId:A,actorRole:'owner',auditSession:context};
  const tx=fn=>tenantPool.withTransaction(T,async s=>{await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[A]);return fn(s);});
  const q=(sql,v=[])=>tx(async s=>(await s.query(sql,v)).rows);
  await owner.withAdminSession(async s=>{
   await s.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Export fixture','north-america','us-east-1','us-east-1')",[T]);
   await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Actor','fixture')",[A,`${A}@example.invalid`]);
   await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'owner','active')",[randomUUID(),T,A]);
  });
  await run(()=>moduleService.enable({tenantId:T,code:'core',expectedVersion:0,reason:'Verify accounting export',actorIdentityId:A}));
  await owner.withAdminSession(s=>s.query("INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state) VALUES($1,'fundraising','enabled') ON CONFLICT DO NOTHING",[T]));
  await q("INSERT INTO fundraising_settings(tenant_id,base_currency,fiscal_year_start_month) VALUES($1,'USD',7)",[T]);
  await q("INSERT INTO fundraising_designations(tenant_id,designation_id,name,department,account_code) VALUES($1,$2,'General','Dev','4000')",[T,des]);
  await q("INSERT INTO fundraising_designations(tenant_id,designation_id,name) VALUES($1,$2,'=Building, \"new\"')",[T,building]);
  const person=async name=>(await run(()=>crm.createPerson({...input,displayName:name,firstName:'Retention',lastName:'Person'}))).partyId;
  const gift=(party,date,amount,type='cash',fund=des)=>run(()=>tx(async s=>{const id=randomUUID();
   await s.query("INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id) VALUES($1,$2,$3,$4,$5,'USD',$6,$7,$8)",[T,id,party,date,amount,type,type==='in_kind'?'in_kind':'check',A]);
   await s.query("INSERT INTO fundraising_gift_allocations VALUES($1,$2,$3,$4,'USD')",[T,id,fund,amount]);return id;}));
  const merge=async(source,target)=>{const [{r}]=await q('SELECT public.wimblo_crm_merge_review_v2($1,$2) r',[source,target]);assert.deepEqual(r.blockers,[],JSON.stringify(r.blockers));
   await q('SELECT public.wimblo_crm_merge_commit_v2($1,$2::jsonb,$3,$4,$5,$6)',[randomUUID(),JSON.stringify(r),'Reviewed these accidental duplicate records and confirmed the survivor',randomUUID(),'a'.repeat(64),'b'.repeat(64)]);};
  return {T,A,des,building,input,run,q,person,gift,merge};
 };
 return {fundraising,exporter,world,owner};
}


const rows=csv=>csv.trimEnd().split('\r\n');
const sum=(csv,column)=>rows(csv).slice(1).reduce((total,line)=>total+Math.round(Number(line.split(',')[column]||0)*100),0);
const entry=(date,account,debit,credit,type,id)=>new RegExp(`,${date},${account},${debit},${credit},USD,[^\\r]*,${type},[^\\r]*${id}`);

test('gifts export once; refunds, voids, corrections and fund changes follow as new entries; old batches never change',async t=>{
 const f=await fixture(t),w=await f.world(),other=await f.world();
 const actor={...w.input,actorName:'Pat Bookkeeper'};
 const make=(o={})=>f.exporter.createBatch({...actor,cashAccountCode:'1000',...o});
 const status=(o={})=>f.exporter.status({...w.input,...o});
 const donor=await w.person('Secret Donor');
 const plain=await w.gift(donor,'2025-03-01',12345),part=await w.gift(donor,'2025-03-02',10000),voided=await w.gift(donor,'2025-03-03',500),
  moved=await w.gift(donor,'2025-03-04',700);
 await w.gift(donor,'2025-03-05',999,'in_kind');await w.gift(donor,'2024-01-01',111);
 await other.gift(await other.person('Other Tenant'),'2025-03-01',424242);

 const before=await status({fromDate:'2025-01-01'});
 assert.equal(before.pending.gifts,4);assert.equal(before.pending.totalCents,23545);assert.deepEqual(before.unmappedFunds,[]);assert.deepEqual(before.batches,[]);

 const first=await make({fromDate:'2025-01-01'});
 assert.equal(first.batch.batchNumber,1);assert.equal(first.batch.giftCount,4);assert.equal(first.batch.totalCents,23545);assert.equal(first.batch.createdByName,'Pat Bookkeeper');
 assert.equal(first.filename,'accounting-export-batch-0001.csv');
 assert.equal(rows(first.csv)[0],'Batch,Journal no,Date,Account,Debit,Credit,Currency,Description,Reference,Entry type,Payment method,Gift date,Fund,Gift ID');
 assert.equal(rows(first.csv).length,9);
 assert.equal(sum(first.csv,4),23545);assert.equal(sum(first.csv,5),23545);
 assert.match(first.csv,entry('2025-03-01','1000','123\\.45','','gift',plain));
 assert.match(first.csv,entry('2025-03-01','4000','','123\\.45','gift',plain));
 assert.doesNotMatch(first.csv,/Secret Donor|9\.99|1\.11|4242/);

 // Nothing is sent twice.
 await assert.rejects(make(),/nothing new/i);
 assert.equal((await status()).pending.entries,0);
 assert.equal((await status()).fromDate,'2025-01-01');

 const today=(await w.q("SELECT (now() AT TIME ZONE 'UTC')::date::text AS d"))[0].d;
 await w.run(()=>f.fundraising.refundGift({...w.input,giftId:part,expectedVersion:1,reason:'Part returned',refundDate:'2025-04-10',requestId:randomUUID(),amountCents:3000,
  allocations:[{designationId:w.des,amountCents:7000}]}));
 await w.run(()=>f.fundraising.voidGift({...w.input,giftId:voided,expectedVersion:1,reason:'Entered twice'}));
 // Moved to a fund that has no account code yet: the export stops and names it.
 await w.run(()=>f.fundraising.correctGift({...w.input,giftId:moved,expectedVersion:1,reason:'Wrong fund',allocations:[{designationId:w.building,amountCents:700}]}));
 assert.deepEqual((await status()).unmappedFunds,['=Building, "new"']);
 await assert.rejects(make(),/account code/i);
 await w.q("UPDATE fundraising_designations SET account_code='=4100' WHERE tenant_id=$1 AND designation_id=$2",[w.T,w.building]);
 // Remapping a fund does not restate what was already sent; reversals use the code that was sent.
 await w.q("UPDATE fundraising_designations SET account_code='4999' WHERE tenant_id=$1 AND designation_id=$2",[w.T,w.des]);

 const second=await make({cashAccountCode:'1010'});
 assert.equal(second.batch.batchNumber,2);assert.equal(second.batch.giftCount,3);
 assert.equal(sum(second.csv,4),sum(second.csv,5));
 const text=second.csv;
 // Part refund: the old entry is reversed in full and what remains is posted, both on the refund date.
 assert.match(text,entry('2025-04-10','4000','100\\.00','','reversal',part));
 assert.match(text,entry('2025-04-10','4999','','70\\.00','adjustment',part));
 // Void: reversed only, dated the day it was voided, against the accounts first used.
 assert.match(text,entry(today,'1000','','5\\.00','reversal',voided));
 assert.doesNotMatch(text,new RegExp(`,adjustment,[^\\r]*${voided}`));
 // Fund change: out of the old fund, into the new one. Formula cells are neutralised.
 assert.match(text,entry(today,'4000','7\\.00','','reversal',moved));
 assert.match(text,entry(today,"'=4100",'','7\\.00','adjustment',moved));
 assert.ok(text.includes(`"'=Building, ""new""",${moved}`));
 assert.doesNotMatch(text,new RegExp(plain));

 // The first file is exactly what it was.
 const again=await f.exporter.download({...actor,batchId:first.batch.batchId});
 assert.equal(again.csv,first.csv);assert.equal(again.filename,first.filename);assert.equal(again.batch.sha256,first.batch.sha256);

 // A change to notes alone sends nothing; a date correction moves the gift between periods.
 await w.run(()=>f.fundraising.correctGift({...w.input,giftId:plain,expectedVersion:1,reason:'Note only',notes:'Thank you'}));
 assert.equal((await status()).pending.entries,0);
 await w.run(()=>f.fundraising.correctGift({...w.input,giftId:plain,expectedVersion:2,reason:'Wrong date',giftDate:'2024-12-31'}));
 const third=await make();
 assert.equal(third.batch.giftCount,1,'still exported although the new date is before the start date');
 assert.match(third.csv,entry(today,'4000','123\\.45','','reversal',plain));
 assert.match(third.csv,entry(today,'4999','','123\\.45','adjustment',plain));
 assert.ok(third.csv.includes(',2024-12-31,'));

 // Two people pressing the button at once produce one batch.
 await w.gift(donor,'2025-05-01',2500);
 const race=await Promise.allSettled([make(),make()]);
 assert.deepEqual(race.map(result=>result.status).sort(),['fulfilled','rejected']);

 // Who exported what and when, and every download.
 const events=await w.q("SELECT action,actor_identity_id FROM fundraising_events WHERE tenant_id=$1 AND target_type='accounting_export'",[w.T]);
 assert.equal(events.filter(e=>e.action==='accounting_export.created').length,4);
 assert.equal(events.filter(e=>e.action==='accounting_export.downloaded').length,1);
 assert.ok(events.every(e=>e.actor_identity_id===w.A));
 assert.equal((await status()).batches.length,4);

 // The record is append-only and belongs to one organization.
 for(const sql of ['UPDATE accounting_export_batches SET csv=$2 WHERE tenant_id=$1','UPDATE accounting_export_entries SET fund_account_code=$2 WHERE tenant_id=$1'])
  await assert.rejects(w.q(sql,[w.T,'x']));
 assert.deepEqual((await f.exporter.status(other.input)).batches,[]);
 await assert.rejects(f.exporter.download({...other.input,batchId:first.batch.batchId}),/not found/i);
 await assert.rejects(f.exporter.createBatch({...actor,actorRole:'staff',cashAccountCode:'1000'}),/owner or admin/i);
 await assert.rejects(f.exporter.status({...w.input,actorRole:'staff'}),/owner or admin/i);
});
