// Donor retention against real PostgreSQL: who is retained, new, reactivated and lapsed, and which gifts count.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {applyMigrations,applicationRoleGrants,createPostgresPool} from '../../server/persistence/index.js';
import {createCrmRepository} from '../../server/production/crmRepository.js';
import {createFundraisingRepository} from '../../server/production/fundraisingRepository.js';
import {createFundraisingService} from '../../server/production/fundraisingService.js';
import {createFundraisingRetention} from '../../server/production/fundraisingRetention.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createSensitiveAuditService} from '../../server/production/sensitiveAuditService.js';
import {runWithAuditSession} from '../../server/production/auditContext.js';

const baseValue=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const identifier=value=>{assert.match(value,/^[a-z_][a-z0-9_]{0,62}$/);return `"${value}"`;};
const allow={authorize:async()=>({allowed:true,state:'enabled'})};

async function fixture(t){
 const base=new URL(baseValue);assert.equal(base.hostname,'127.0.0.1');assert.equal(base.port,'57733');
 const stamp=`${process.pid}_${randomBytes(6).toString('hex')}`,ownerRole=`retain_o_${stamp}`,runtimeRole=`retain_t_${stamp}`,database=`retain_${stamp}`,password=randomBytes(24).toString('hex');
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
 const recorded={withTransaction:(tenant,fn,options)=>tenantPool.withTransaction(tenant,session=>fn({query:(sql,values)=>{statements.push({sql,values});return session.query(sql,values);}}),options)};
 const fundraising=createFundraisingService({repository:createFundraisingRepository({tenantPool}),moduleService:allow,
  retention:createFundraisingRetention({tenantPool:recorded,moduleService:allow,clock:()=>new Date('2026-12-27T12:00:00Z')})});

 const world=async()=>{
  const T=randomUUID(),A=randomUUID(),des=randomUUID();
  const context={tenantId:T,identityId:A,tenant:{status:'active'},membership:{status:'active',role:'owner',version:1}};
  const run=fn=>runWithAuditSession(context,fn);
  const input={tenantId:T,actorIdentityId:A,actorRole:'owner',auditSession:context};
  const tx=fn=>tenantPool.withTransaction(T,async s=>{await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[A]);return fn(s);});
  const q=(sql,v=[])=>tx(async s=>(await s.query(sql,v)).rows);
  await owner.withAdminSession(async s=>{
   await s.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Retention fixture','north-america','us-east-1','us-east-1')",[T]);
   await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Actor','fixture')",[A,`${A}@example.invalid`]);
   await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'owner','active')",[randomUUID(),T,A]);
  });
  await run(()=>moduleService.enable({tenantId:T,code:'core',expectedVersion:0,reason:'Verify donor retention',actorIdentityId:A}));
  await owner.withAdminSession(s=>s.query("INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state) VALUES($1,'fundraising','enabled') ON CONFLICT DO NOTHING",[T]));
  await q("INSERT INTO fundraising_settings(tenant_id,base_currency,fiscal_year_start_month) VALUES($1,'USD',7)",[T]);
  await q("INSERT INTO fundraising_designations(tenant_id,designation_id,name,department,account_code) VALUES($1,$2,'General','Dev','4000')",[T,des]);
  const person=async name=>(await run(()=>crm.createPerson({...input,displayName:name,firstName:'Retention',lastName:'Person'}))).partyId;
  const gift=(party,date,amount,type='cash')=>run(()=>tx(async s=>{const id=randomUUID();
   await s.query("INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id) VALUES($1,$2,$3,$4,$5,'USD',$6,$7,$8)",[T,id,party,date,amount,type,type==='in_kind'?'in_kind':'check',A]);
   await s.query("INSERT INTO fundraising_gift_allocations VALUES($1,$2,$3,$4,'USD')",[T,id,des,amount]);return id;}));
  const merge=async(source,target)=>{const [{r}]=await q('SELECT public.wimblo_crm_merge_review_v2($1,$2) r',[source,target]);assert.deepEqual(r.blockers,[],JSON.stringify(r.blockers));
   await q('SELECT public.wimblo_crm_merge_commit_v2($1,$2::jsonb,$3,$4,$5,$6)',[randomUUID(),JSON.stringify(r),'Reviewed these accidental duplicate records and confirmed the survivor',randomUUID(),'a'.repeat(64),'b'.repeat(64)]);};
  return {T,A,des,input,run,q,person,gift,merge};
 };
 return {fundraising,world,statements};
}

const group=(donors,priorCashCents,cashCents,priorNoncashCents=0,noncashCents=0)=>({donors,priorCashCents,priorNoncashCents,cashCents,noncashCents});

test('donor retention counts each legal donor once from posted gifts of the two years',async t=>{
 const f=await fixture(t),w=await f.world(),other=await f.world();
 const report=(o={})=>f.fundraising.donorRetention({...w.input,basis:'calendar',year:2025,...o});
 const keeps=await w.person('Keeps Giving'),fresh=await w.person('New Donor'),back=await w.person('Came Back'),lost=await w.person('Lost Donor'),small=await w.person('Small Lost'),
  voided=await w.person('Voided Only'),earlier=await w.person('Merged Earlier'),now=await w.person('Merged Now'),fee=await w.person('Fee Only'),future=await w.person('Future Only');
 await w.gift(keeps,'2024-01-01',100);await w.gift(keeps,'2025-12-31',250);
 await w.gift(fresh,'2025-01-01',400);
 await w.gift(back,'2022-05-05',10);await w.gift(back,'2025-05-05',20);
 await w.gift(lost,'2024-02-01',500);await w.gift(lost,'2024-11-09',700,'in_kind');
 const partly=await w.gift(small,'2024-03-03',90);
 await w.run(()=>f.fundraising.refundGift({...w.input,giftId:partly,expectedVersion:1,reason:'Part returned',refundDate:'2025-01-02',requestId:randomUUID(),amountCents:30,
  allocations:[{designationId:w.des,amountCents:60}]}));
 const gone=await w.gift(voided,'2025-06-06',999);await w.run(()=>f.fundraising.voidGift({...w.input,giftId:gone,expectedVersion:1,reason:'Entered twice'}));
 const returned=await w.gift(voided,'2024-06-06',888);await w.run(()=>f.fundraising.refundGift({...w.input,giftId:returned,expectedVersion:1,reason:'Returned',refundDate:'2025-01-02'}));
 await w.gift(earlier,'2024-07-07',1000);await w.gift(now,'2025-07-07',2000);await w.merge(earlier,now);
 await w.gift(fee,'2024-08-08',50,'fee_payment');
 await w.gift(future,'2026-01-01',60);
 await other.gift(await other.person('Other Tenant'),'2024-01-01',123456);

 const result=await report();
 assert.equal(result.currency,'USD');assert.equal(result.year,2025);assert.equal(result.yearLabel,'2025');assert.equal(result.priorYearLabel,'2024');assert.equal(result.inProgress,false);
 assert.deepEqual(result.groups,{
  retained:group(2,1100,2250),
  new:group(1,0,400),
  reactivated:group(1,0,20),
  lapsed:group(2,560,0,700,0)
 });
 // Gave last year: keeps, the merged donor, lost and small. Two of the four gave again.
 assert.equal(result.priorDonors,4);assert.equal(result.retentionRatePercent,50);
 assert.deepEqual(result.lapsed,{total:2,limit:25,offset:0,rows:[
  {partyId:lost,displayName:'Lost Donor',lastGiftDate:'2024-11-09',priorCashCents:500,priorNoncashCents:700},
  {partyId:small,displayName:'Small Lost',lastGiftDate:'2024-03-03',priorCashCents:60,priorNoncashCents:0}
 ]});
 const second=await report({limit:1,offset:1});
 assert.deepEqual(second.lapsed.rows.map(row=>row.partyId),[small]);assert.equal(second.lapsed.total,2);
 assert.deepEqual((await report({offset:5})).lapsed.rows,[]);

 // The fiscal year starts in July: 2024-07-07 and 2025-05-05 both fall in the year starting 2024.
 const fiscal=await report({basis:'fiscal',year:2024});
 assert.equal(fiscal.yearLabel,'2024–2025');assert.equal(fiscal.priorYearLabel,'2023–2024');
 assert.equal(fiscal.groups.reactivated.donors,1,'Came Back gave in fiscal 2021 and 2024');
 assert.equal(fiscal.groups.retained.donors,1,'Lost Donor gave in February and November 2024, two fiscal years');
 // A reviewed fiscal assignment moves a gift, as it does in the giving summary.
 const moved=await w.gift(fresh,'2024-06-30',5);
 await w.run(()=>f.fundraising.assignGiftFiscalYear({...w.input,giftId:moved,expectedVersion:1,fiscalStartYear:2021,reason:'Belongs to the earlier campaign year'}));
 assert.equal((await report({basis:'fiscal',year:2024})).groups.reactivated.donors,2);

 // The reviewed assignment is looked up once per gift, not once for every use of the gift's year.
 f.statements.length=0;await report({basis:'fiscal',year:2024});
 const queries=f.statements.filter(({sql})=>sql.includes('fundraising_gifts'));assert.equal(queries.length,2);
 const lookups=node=>(node['Relation Name']==='fundraising_fiscal_assignments'?1:0)+(node.Plans??[]).reduce((sum,child)=>sum+lookups(child),0);
 for(const {sql,values} of queries){
  const [row]=await w.q(`EXPLAIN (FORMAT JSON) ${sql}`,values);
  assert.equal(lookups(row['QUERY PLAN'][0].Plan),1);
 }

 // Another organization sees only its own donors.
 const theirs=await f.fundraising.donorRetention({...other.input,basis:'calendar',year:2025});
 assert.deepEqual(theirs.lapsed.rows.map(row=>row.displayName),['Other Tenant']);assert.equal(theirs.retentionRatePercent,0);

 // The default year is the current one.
 const current=await f.fundraising.donorRetention({...w.input,basis:'calendar'});
 assert.equal(current.year,2026);assert.equal(current.inProgress,true);
});
