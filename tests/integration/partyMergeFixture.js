// Shared fixture for the migration 85 merge suites. Copied from production-merge-events-volunteers-postgres.test.js.
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {MIGRATIONS,applyMigrations,applicationRoleGrants,createPostgresPool,createPostgresRepository,createTenantBackup,readBackupManifest} from '../../server/persistence/index.js';
import {createCrmRepository} from '../../server/production/crmRepository.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createSensitiveAuditService} from '../../server/production/sensitiveAuditService.js';
import {runWithAuditSession} from '../../server/production/auditContext.js';

export const baseValue=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
export const identifier=value=>{assert.match(value,/^[a-z_][a-z0-9_]{0,62}$/);return `"${value}"`;};
export const reason='Reviewed these accidental duplicate records and confirmed the survivor';
export const DUE='2030-01-01T09:00:00.000Z';
export const H='a'.repeat(64),H2='b'.repeat(64);
export const COMMIT='SELECT public.wimblo_crm_merge_commit_v2($1,$2::jsonb,$3,$4,$5,$6) m';
export const pgCode=error=>error.detail?.pgCode??error.code;
export const code=(expected,constraint)=>error=>pgCode(error)===expected&&(!constraint||error.detail?.constraint===constraint);
export const TERMINAL=code('23505','crm_merge_terminal_reference');
export const merged=survivorPartyId=>error=>error.status===409&&error.detail?.survivorPartyId===survivorPartyId;
// Refused with no hint of the other record.
export const hidden=error=>error.status===409&&error.detail?.survivorPartyId===undefined;
export const day=(offset,hour)=>new Date(Date.UTC(2026,11,1+offset,hour)).toISOString();
export const PAST=-200,FUTURE=200;

// Grants on objects an earlier version does not have yet; migrate() applies them.
const SINCE_86=/party_contact_holds|wimblo_crm_held_parties/;
const SINCE_87=/wimblo_crm_payment_(due|status)/;
const SINCE_88=/payment_offline_events|wimblo_crm_workspace_today/;
const SINCE_89=/event_registration_credits/;
const SINCE_90=/event_gift_links/;
const SINCE_94=/giving_(accounts|pages?\b|account_tenant)|online_donation/;
const SINCE_95=/giving_page_account|online_monthly_gifts/;
const SINCE_96=/accounting_export_/;
const SINCE_97=/crm_household/;
const SINCE_98=/marketing_sends|marketing_deliveries|wimblo_crm_giving_match|wimblo_crm_unsubscribe_proof/;
const SINCE_100=/event_public_pages|event_online|wimblo_crm_event_(page|paid_online)/;
const SINCE_101=/donor_(portal|sign_ins|sessions|party|email|proof)/;
const SINCE_102=/crm_automation_/;
const SINCE_105=/grant_expenditures|grant_outcomes|grant_outcome_results/;
const SINCE_107=/opportunity_gift_links/;
const SINCE_108=/workspace_operator_actions/;
const SINCE_109=/volunteer_application|wimblo_crm_volunteer_page/;
const SINCE_112=/\bai_(settings|usage)\b/;
const SINCE_113=/\bsms_|wimblo_crm_sms_/;
const SINCE_114=/quickbooks_/;
const SINCE_115=/crm_api_|crm_webhook/;
// upTo leaves the source on an earlier version; migrate() then brings it forward. The second database exists only once a
// restore check calls restoreTarget(). Push onto closing whatever must stop before the databases are dropped.
export async function mergeFixture(t,{upTo}={}){
 const base=new URL(baseValue);assert.equal(base.hostname,'127.0.0.1');assert.equal(base.port,'57733');assert.equal(base.search,'');
 const stamp=`${process.pid}_${randomBytes(6).toString('hex')}`,ownerRole=`mergerest_o_${stamp}`,runtimeRole=`mergerest_t_${stamp}`;
 const source=`mergerest_source_${stamp}`,password=randomBytes(24).toString('hex');
 const admin=createPostgresPool({connectionString:base.toString(),max:1,acquireAttempts:1}),pools=[],roles=[],created=[],closing=[];
 t.after(async()=>{
  const errors=[],attempt=async fn=>{try{await fn();}catch(error){errors.push(error);}};
  for(const close of closing)await attempt(close);
  for(const pool of pools.reverse())await attempt(()=>pool.end());
  for(const database of created.reverse())await attempt(()=>admin.withAdminSession(s=>s.query(`DROP DATABASE ${identifier(database)} WITH (FORCE)`)));
  for(const role of roles.reverse())await attempt(()=>admin.withAdminSession(s=>s.query(`DROP ROLE ${identifier(role)}`)));
  await attempt(()=>admin.end());if(errors.length)throw new AggregateError(errors,'Merge modules fixture cleanup failed');
 });
 const createDatabase=database=>admin.withAdminSession(async s=>{await s.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(ownerRole)}`);created.push(database);});
 await admin.withAdminSession(async s=>{
  for(const [role,rls] of [[ownerRole,'BYPASSRLS'],[runtimeRole,'NOBYPASSRLS']]){
   await s.query(`CREATE ROLE ${identifier(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE ${rls} PASSWORD '${password}'`);roles.push(role);
  }
 });
 await createDatabase(source);
 const poolFor=(database,role)=>{const url=new URL(base);url.pathname=`/${database}`;url.username=role;url.password=password;
  const pool=createPostgresPool({connectionString:url.toString(),max:4,acquireAttempts:1});pools.push(pool);return pool;};
 const grant=async(s,version)=>{for(const sql of applicationRoleGrants(runtimeRole))if((!version||version>=86||!SINCE_86.test(sql))&&(!version||version>=87||!SINCE_87.test(sql))&&(!version||version>=88||!SINCE_88.test(sql))&&(!version||version>=89||!SINCE_89.test(sql))&&(!version||version>=90||!SINCE_90.test(sql))&&(!version||version>=94||!SINCE_94.test(sql))&&(!version||version>=95||!SINCE_95.test(sql))&&(!version||version>=96||!SINCE_96.test(sql))&&(!version||version>=97||!SINCE_97.test(sql))&&(!version||version>=98||!SINCE_98.test(sql))&&(!version||version>=100||!SINCE_100.test(sql))&&(!version||version>=101||!SINCE_101.test(sql))&&(!version||version>=102||!SINCE_102.test(sql))&&(!version||version>=105||!SINCE_105.test(sql))&&(!version||version>=107||!SINCE_107.test(sql))&&(!version||version>=108||!SINCE_108.test(sql))&&(!version||version>=109||!SINCE_109.test(sql))&&(!version||version>=110||!/giving_paypal_apps|wimblo_crm_giving_page_paypal/.test(sql))&&(!version||version>=112||!SINCE_112.test(sql))&&(!version||version>=113||!SINCE_113.test(sql))&&(!version||version>=114||!SINCE_114.test(sql))&&(!version||version>=115||!SINCE_115.test(sql)))await s.query(sql);};
 const migrated=async(database,version)=>{const pool=poolFor(database,ownerRole);
  await pool.withAdminSession(async s=>{await applyMigrations(s,version?{list:MIGRATIONS.filter(m=>m.version<=version)}:{});await grant(s,version);});return pool;};
 const owner=await migrated(source,upTo);
 let restoring;const restoreTarget=()=>restoring??=createDatabase(`mergerest_restore_${stamp}`).then(()=>migrated(`mergerest_restore_${stamp}`));
 const tenantPool=poolFor(source,runtimeRole);
 const clock=()=>new Date(),auditService=createSensitiveAuditService({tenantPool,clock});
 const moduleService=createModuleService({tenantPool}),repository=createCrmRepository({tenantPool,auditService,clock});
 const deps={tenantPool,moduleService,auditService,clock};
 const world=async({modules=['core','membership','service','payments','marketing','events','volunteer']}={})=>{
  const tenantId=randomUUID(),identityId=randomUUID(),helperId=randomUUID();
  await owner.withAdminSession(async s=>{
   await s.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Merge fixture','north-america','us-east-1','us-east-1')",[tenantId]);
   for(const [id,role] of [[identityId,'owner'],[helperId,'helper']]){
    await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Merge actor','fixture')",[id,`${id}@example.invalid`]);
    await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,$4,'active')",[randomUUID(),tenantId,id,role]);
   }
  });
  const context=(actor=identityId,role='owner',version=1)=>({tenantId,identityId:actor,tenant:{status:'active'},membership:{status:'active',role,version},recentAuthenticatedAt:new Date().toISOString()});
  const run=(fn,auth=context())=>runWithAuditSession(auth,()=>fn(auth));
  for(const module of modules)await run(()=>moduleService.enable({tenantId,code:module,expectedVersion:0,reason:'Verify merged people in the other modules',actorIdentityId:identityId}));
  await owner.withAdminSession(s=>s.query("INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state) VALUES($1,'fundraising','enabled')",[tenantId]));
  const helperVersion=(await owner.withAdminSession(s=>s.query('SELECT version FROM wimblo_platform.memberships WHERE tenant_id=$1 AND identity_id=$2',[tenantId,helperId]))).rows[0].version;
  const helperAuth=context(helperId,'helper',helperVersion);
  const controlRepository={listAssignmentMembers:async()=>[{identityId:helperId,role:'helper',displayName:'Helper'}]};
  const input=()=>({tenantId,actorIdentityId:identityId,actorRole:'owner',auditSession:context()});
  const person=(name='Merge Person')=>run(()=>repository.createPerson({...input(),displayName:name,firstName:'Merge',lastName:'Person'})).then(p=>p.partyId);
  const tx=fn=>tenantPool.withTransaction(tenantId,async s=>{await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[identityId]);return fn(s);});
  const q=(sql,values=[])=>tx(async s=>(await s.query(sql,values)).rows);
  const review=(a,b)=>q('SELECT public.wimblo_crm_merge_review_v2($1,$2) r',[a,b]).then(rows=>rows[0].r);
  const commit=r=>q(COMMIT,[randomUUID(),JSON.stringify(r),reason,randomUUID(),H,H2]).then(rows=>rows[0].m);
  const blockers=async(a,b)=>(await review(a,b)).blockers;
  const merge=async(a,b)=>{const r=await review(a,b);assert.deepEqual(r.blockers,[],JSON.stringify(r.blockers));await commit(r);};
  const partyVersion=id=>q('SELECT version FROM parties WHERE party_id=$1',[id]).then(rows=>rows[0].version);
  return {tenantId,identityId,helperId,helperAuth,controlRepository,context,input,run,person,tx,q,review,commit,blockers,merge,partyVersion};
 };
 // Every tenant transaction queues at the write gate, so writers are told apart by how many are waiting.
 const waitBlocked=async writers=>{
  const until=Date.now()+5000;
  while(Date.now()<until){
   const {rows:[row]}=await admin.withAdminSession(s=>s.query("SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname=$1 AND usename=$2 AND position('tenant:write-gate' in query)>0 AND cardinality(pg_blocking_pids(pid))>0",[source,runtimeRole]));
   if(row.waiting>=writers)return;await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.fail(`No actual PostgreSQL lock wait observed for ${writers} writers`);
 };
 const migrate=()=>owner.withAdminSession(async s=>{const applied=await applyMigrations(s);await grant(s);return applied;});
 return {upTo,migrate,owner,restoreTarget,closing,tenantPool,auditService,moduleService,repository,deps,world,waitBlocked};
}

export async function backup(f,tenantId){
 const source=await createPostgresRepository({pool:f.tenantPool,tenantId,ensureTenant:false}),key=randomBytes(32).toString('hex');
 const {dump}=readBackupManifest({archive:(await createTenantBackup({repository:source,encryptionKey:key})).archive,encryptionKey:key});
 const control=await f.owner.withAdminSession(async s=>({tenants:(await s.query('SELECT * FROM tenants WHERE tenant_id=$1',[tenantId])).rows,m:(await s.query('SELECT * FROM wimblo_platform.memberships WHERE tenant_id=$1',[tenantId])).rows,i:(await s.query('SELECT * FROM wimblo_platform.global_identities WHERE identity_id IN (SELECT identity_id FROM wimblo_platform.memberships WHERE tenant_id=$1)',[tenantId])).rows}));
 const restoreOwner=await f.restoreTarget();
 await restoreOwner.withAdminSession(async s=>{for(const [table,rows] of [['tenants',control.tenants],['wimblo_platform.global_identities',control.i],['wimblo_platform.memberships',control.m]])for(const row of rows){const k=Object.keys(row);await s.query(`INSERT INTO ${table}(${k.map(identifier).join(',')}) VALUES(${k.map((_,i)=>`$${i+1}`).join(',')})`,k.map(n=>row[n]));}});
 const target=await createPostgresRepository({pool:restoreOwner,tenantId,ensureTenant:false,requireRowLevelSecurity:false,allowOwnerRestore:true});
 return {dump,target};
}
export const restoresEqual=async({dump,target})=>{await target.importTenant(dump);const out=await target.exportTenant();for(const x of Object.keys(dump.tenantData))assert.deepEqual(out.tenantData[x],dump.tenantData[x],x);};
export const refusesDamaged=async({dump,target},damage,match)=>{const d=structuredClone(dump);damage(d.tenantData);await assert.rejects(()=>target.importTenant(d),match);};

// Money rows a test needs, written as the runtime role.
export async function funds(f,w){
 const designation=randomUUID(),T=w.tenantId,A=w.identityId;
 await w.q("INSERT INTO fundraising_settings(tenant_id,base_currency) VALUES($1,'USD')",[T]);
 await w.q("INSERT INTO fundraising_designations(tenant_id,designation_id,name,department,account_code) VALUES($1,$2,'General','Dev','4000')",[T,designation]);
 await w.q("INSERT INTO fundraising_receipt_policies(tenant_id,policy_version,jurisdiction_code,receipt_wording,statement_wording,statement_title,include_receipted_gifts,effective_from,approval_reference,approved_by_identity_id,approved_at) VALUES($1,1,'US','w','w','t',true,'2020-01-01','ref',$2,now())",[T,A]);
 await w.q("INSERT INTO fundraising_receipt_profiles(tenant_id,profile_version,organization_name,address,tax_identifier,signature_label,approved_by_identity_id) VALUES($1,1,'Org','Addr','12-3','Sig',$2)",[T,A]);
 const gift=(party,amount,type='cash')=>w.tx(async s=>{const id=randomUUID();await s.query("INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id) VALUES($1,$2,$3,'2025-03-01',$4,'USD',$5,'check',$6)",[T,id,party,amount,type,A]);await s.query("INSERT INTO fundraising_gift_allocations VALUES($1,$2,$3,$4,'USD')",[T,id,designation,amount]);return id;});
 const receipt=(giftId,party,amount)=>{const id=randomUUID();return w.q("INSERT INTO fundraising_receipts(tenant_id,receipt_id,gift_id,party_id,profile_version,snapshot,snapshot_sha256,monetary_cents,currency,prepared_by_identity_id) VALUES($1,$2,$3,$4,1,'{\"policy\":{\"version\":1}}',$5,$6,'USD',$7)",[T,id,giftId,party,H,amount,A]).then(()=>id);};
 return {gift,receipt};
}

