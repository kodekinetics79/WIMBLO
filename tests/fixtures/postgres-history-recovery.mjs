import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createPostgresRepository,createTenantBackup,restoreTenantBackup,readBackupManifest,verifyRestore} from '../../server/persistence/index.js';
import {createFundraisingRepository} from '../../server/production/fundraisingRepository.js';
import {createSensitiveAuditService} from '../../server/production/sensitiveAuditService.js';

const quote=value=>'"'+value.replaceAll('"','""')+'"';
const relation=value=>value.split('.').map(quote).join('.');
// Independent recovery contract: these are separately represented legacy rows or control-plane
// prerequisites, NOT imports of TENANT_TABLES or the repository's recovery inventory.
const SEPARATE_TABLES=new Set(['tenants','records','users','settings','audit_entries','gift_ledger','gift_allocations',
 'wimblo_platform.core_roles','wimblo_platform.core_teams','wimblo_platform.core_team_members',
 'wimblo_platform.memberships','wimblo_platform.invitations','wimblo_platform.opaque_sessions','wimblo_platform.control_audit',
 // Operator-held controls, like suspension: a workspace's own role cannot read them, so its backup does not carry them.
 'wimblo_platform.tenant_function_controls',
 // Sign-in set-up belongs to the control plane, like memberships: a workspace backup never carries provider secrets or domain claims.
 'wimblo_platform.sso_connections','wimblo_platform.sso_domains','wimblo_platform.sso_identity_links','wimblo_platform.sso_sign_ins','wimblo_platform.sso_challenges']);
const KEY='d'.repeat(64);
const HISTORY=['fundraising_gift_adjustments','wimblo_platform.sensitive_audit'];
async function rowsOf(pool,table,tenantId){
 return pool.withAdminSession(async s=>(await s.query(`SELECT row_to_json(t)::text AS row FROM ${relation(table)} t WHERE tenant_id=$1 ORDER BY row_to_json(t)::text COLLATE "C"`,[tenantId])).rows.map(r=>r.row));
}
async function triggers(pool){
 return pool.withAdminSession(async s=>(await s.query(`SELECT tgrelid::regclass::text AS relation,tgname,tgenabled FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1,2`)).rows);
}

export async function verifyPopulatedHistoryRecovery({owner,restoreOwner,tenantPool,restoreTenantPool}){
 const tenantId=randomUUID(),identityId=randomUUID(),partyId=randomUUID(),manager=randomUUID();
 const rosters=['wimblo_platform.memberships','wimblo_platform.core_roles','wimblo_platform.core_teams','wimblo_platform.core_team_members'];
 const targetRoster={};
 for(const pool of [owner,restoreOwner])await pool.withAdminSession(async s=>{
  await s.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Recovery fixture','north-america','us-east-1','us-east-1')",[tenantId]);
  await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Recovery actor','fixture')",[identityId,`${identityId}@example.invalid`]);
  await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'owner','active')",[randomUUID(),tenantId,identityId]);
  // Team assignments belong to the same control database as memberships.
  // Seed different rosters to verify a tenant restore cannot transplant access.
  const role=randomUUID(),title=pool===owner?'Origin role':'Destination role',exportsAllowed=pool===owner;
  await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Recovery manager','fixture')",[manager,`${manager}@example.invalid`]);
  await s.query('INSERT INTO wimblo_platform.core_roles(tenant_id,role_id,name,core_export) VALUES($1,$2,$3,$4)',[tenantId,role,title,exportsAllowed]);
  await s.query(`INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status,core_profile,core_title,core_role_id,core_export)
   VALUES($1,$2,$3,'staff','active','manager',$4,$5,$6)`,[randomUUID(),tenantId,manager,title,role,exportsAllowed]);
  const teamId=randomUUID();
  await s.query("INSERT INTO wimblo_platform.core_teams(tenant_id,team_id,name) VALUES($1,$2,$3)",[tenantId,teamId,pool===owner?'Origin':'Destination']);
  await s.query("INSERT INTO wimblo_platform.core_team_members(tenant_id,team_id,identity_id) VALUES($1,$2,$3)",[tenantId,teamId,identityId]);
 });
 for(const table of rosters)targetRoster[table]=await rowsOf(restoreOwner,table,tenantId);
 await owner.withTransaction(tenantId,async s=>{
  await s.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Recovery donor')",[tenantId,partyId]);
 });
 await owner.withAdminSession(async s=>{
  // Exercise exact bigint identity preservation, beyond the JavaScript safe-integer range.
  await s.query("SELECT setval('wimblo_platform.sensitive_audit_audit_id_seq',9007199254741000)");
 });
 const sessionProvider=()=>({tenantId,identityId,tenant:{status:'active'},membership:{status:'active'}});
 const audit=createSensitiveAuditService({tenantPool,sessionProvider});
 const fr=createFundraisingRepository({tenantPool,auditService:audit,clock:()=>new Date('2026-12-18T12:00:00.000Z')});
 const actor={tenantId,actorIdentityId:identityId,actorRole:'owner'};
 await fr.updateSettings({...actor,baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false});
 const designation=await fr.createDesignation({...actor,name:'Recovery fund'});
 const {gift}=await fr.createGift({...actor,partyId,giftDate:'2026-12-01',amountCents:25000,currency:'USD',giftType:'cash',paymentMethod:'check',allocations:[{designationId:designation.designationId,amountCents:25000}],idempotencyKey:'recovery-gift'});
 const corrected=await fr.correctGift({...actor,giftId:gift.giftId,expectedVersion:gift.version,amountCents:28000,allocations:[{designationId:designation.designationId,amountCents:28000}],reason:'Correct original amount'});
 await fr.refundGift({...actor,giftId:gift.giftId,expectedVersion:corrected.gift.version,refundDate:'2026-12-15',reason:'Requested refund'});
 const correlation=randomUUID();
 await tenantPool.withTransaction(tenantId,async s=>{
  await audit.recordInTransaction(s,{...actor,transactionKey:correlation,action:'export.report.generated',targetType:'report',targetId:'recovery-report',details:{columns:['amount','refund'],filters:{status:'refunded'},rows:1}});
  await audit.recordInTransaction(s,{...actor,transactionKey:correlation,action:'export.report.downloaded',targetType:'report',targetId:'recovery-report',details:{format:'csv'}});
 });
 // An exact microsecond timestamp must not be truncated by pg's Date conversion during export.
 await owner.withTransaction(tenantId,s=>s.query(`INSERT INTO wimblo_platform.sensitive_audit(transaction_key,tenant_id,actor_identity_id,action,target_type,target_id,details,at)
 VALUES($1,$2,$3,'export.report.generated','report','microsecond-report','{"nested":{"items":[1,"two",null]}}','2026-12-18T12:00:00.123456Z')`,[randomUUID(),tenantId,identityId]));
 const source=await createPostgresRepository({pool:tenantPool,tenantId,ensureTenant:false});
 const backup=await createTenantBackup({repository:source,encryptionKey:KEY});
 const {dump}=readBackupManifest({archive:backup.archive,encryptionKey:KEY});
 const {rows:catalog}=await owner.withAdminSession(s=>s.query(`SELECT CASE WHEN n.nspname='public' THEN c.relname ELSE n.nspname||'.'||c.relname END AS name
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid
 WHERE n.nspname IN ('public','wimblo_platform') AND c.relkind='r' AND a.attname='tenant_id' AND NOT a.attisdropped ORDER BY 1`));
 const inventory=catalog.map(r=>r.name).filter(name=>!SEPARATE_TABLES.has(name)).sort();
 assert.deepEqual(Object.keys(dump.tenantData).sort(),inventory,'backup covers independently discovered tenant tables');
 const original={};
 for(const table of inventory)original[table]=await rowsOf(owner,table,tenantId);
 assert.equal(original[HISTORY[0]].length,2);
 assert.deepEqual(dump.tenantData[HISTORY[0]].map(r=>r.kind).sort(),['correction','refund']);
 assert.ok(dump.tenantData[HISTORY[1]].some(r=>r.action==='export.report.generated'));
 assert.equal(dump.tenantData[HISTORY[1]].filter(r=>r.transaction_key===correlation).length,2);
 assert.ok(BigInt(dump.tenantData[HISTORY[1]][0].audit_id)>BigInt(Number.MAX_SAFE_INTEGER));
 const makeTarget=()=>createPostgresRepository({pool:restoreOwner,tenantId,ensureTenant:false,requireRowLevelSecurity:false,allowOwnerRestore:true});
 const baselineTriggers=await triggers(restoreOwner);
 const target=await makeTarget();
 // Runtime cannot opt in to owner restore, even with a forged restore-mode GUC.
 const runtime=await createPostgresRepository({pool:restoreTenantPool,tenantId,ensureTenant:false,allowOwnerRestore:true});
 await assert.rejects(runtime.importTenant(dump),/table owner/);
 const unauthorizedOwner=await createPostgresRepository({pool:restoreOwner,tenantId,ensureTenant:false,requireRowLevelSecurity:false});
 await assert.rejects(unauthorizedOwner.importTenant(dump),/explicitly enabled owner/);
 for(const table of HISTORY){
  const incomplete=structuredClone(dump);delete incomplete.tenantData[table];
  await assert.rejects(target.importTenant(incomplete),/missing recovery inventory/);
 }
 const unknown=structuredClone(dump);unknown.tenantData.unrecognized_history=[];
 await assert.rejects(target.importTenant(unknown),/unknown recovery inventory/);
 await restoreOwner.withAdminSession(s=>s.query('ALTER TABLE fundraising_events DISABLE TRIGGER fundraising_events_sensitive_audit'));
 await assert.rejects(target.importTenant(dump),/enabled audit mirror/);
 await restoreOwner.withAdminSession(s=>s.query('ALTER TABLE fundraising_events ENABLE TRIGGER fundraising_events_sensitive_audit'));
 assert.deepEqual(await triggers(restoreOwner),baselineTriggers);
 const broken=structuredClone(dump);broken.tenantData[HISTORY[1]][0].actor_identity_id=randomUUID();
 await assert.rejects(target.importTenant(broken),/foreign key/i);
 assert.deepEqual(await triggers(restoreOwner),baselineTriggers,'failed restore rolls back trigger DDL');
 for(const table of inventory)assert.deepEqual(await rowsOf(restoreOwner,table,tenantId),[],'failed restore leaves no rows: '+table);
 const restored=await restoreTenantBackup({archive:backup.archive,encryptionKey:KEY,expectedTenantId:tenantId,createTargetRepository:makeTarget,
  validateControlPlanePrerequisites:async()=>({identityIds:[identityId],membershipIdentityIds:[identityId]})});
 assert.equal(restored.verification.verified,true);
 for(const table of rosters){
  assert.equal(Object.hasOwn(dump.tenantData,table),false);
  assert.deepEqual(await rowsOf(restoreOwner,table,tenantId),targetRoster[table],'preserved control-plane roster: '+table);
  await assert.rejects(restoreTenantPool.withTransaction(tenantId,s=>s.query('SELECT * FROM '+relation(table))),/permission/i);
 }
 await verifyRestore({manifest:backup.manifest,source,restored:target});
 for(const table of inventory)assert.deepEqual(await rowsOf(restoreOwner,table,tenantId),original[table],`exact independent row equality: ${table}`);
 assert.deepEqual(await triggers(restoreOwner),baselineTriggers,'successful restore re-enables all original guards');
 await assert.rejects(target.importTenant(dump),/not empty/);
 // Runtime UPDATE/DELETE/TRUNCATE and trigger disable remain forbidden even with restore_mode.
 for(const table of HISTORY)for(const sql of [
  `UPDATE ${relation(table)} SET tenant_id=tenant_id WHERE tenant_id=$1`,
  `DELETE FROM ${relation(table)} WHERE tenant_id=$1`,
  `TRUNCATE ${relation(table)}`,
  `ALTER TABLE ${relation(table)} DISABLE TRIGGER USER`
 ])await assert.rejects(restoreTenantPool.withTransaction(tenantId,async s=>{
  await s.query("SELECT set_config('wimblo.restore_mode','true',true)");
  await s.query(sql,sql.includes('$1')?[tenantId]:[]);
 }),/permission|owner|append.only/i);
 await assert.rejects(restoreTenantPool.withTransaction(tenantId,s=>s.query(`INSERT INTO wimblo_platform.sensitive_audit(audit_id,transaction_key,tenant_id,actor_identity_id,action,target_type,target_id) OVERRIDING SYSTEM VALUE VALUES(1,$1,$2,$3,'forged','report','forged')`,[randomUUID(),tenantId,identityId])),/permission/i);
 for(const table of HISTORY)assert.deepEqual(await rowsOf(restoreOwner,table,tenantId),original[table]);
 // Next runtime append must use a fresh ID, and a new domain event must mirror exactly once.
 const afterAudit=createSensitiveAuditService({tenantPool:restoreTenantPool,sessionProvider});
 const appended=await restoreTenantPool.withTransaction(tenantId,s=>afterAudit.recordInTransaction(s,{...actor,action:'export.report.generated',targetType:'report',targetId:'after-restore'}));
 const highest=dump.tenantData[HISTORY[1]].reduce((max,r)=>BigInt(r.audit_id)>max?BigInt(r.audit_id):max,0n);
 assert.ok(BigInt(appended.audit_id)>highest,'identity sequence advances beyond restored IDs');
 await restoreTenantPool.withTransaction(tenantId,async s=>{
  await afterAudit.assertActor(s,tenantId,identityId);
  await s.query("INSERT INTO fundraising_events(tenant_id,event_id,target_type,target_id,action,actor_identity_id,details) VALUES($1,$2,'gift',$3,'recovery.checked',$4,'{}')",[tenantId,randomUUID(),gift.giftId,identityId]);
 });
 assert.equal((await rowsOf(restoreOwner,HISTORY[1],tenantId)).length,original[HISTORY[1]].length+2,'mirror resumes without duplicate restore entries');
 return {tables:inventory.length,adjustments:2,sensitiveAudit:original[HISTORY[1]].length,exactRows:true,rollback:true,runtimeTamperResistance:true};
}
