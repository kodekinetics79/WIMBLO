import {createHash} from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MIGRATIONS,
  SCHEMA_VERSION,
  applyMigrations,
  planMigrations,
  applicationRoleGrants,
  controlPlaneRoleGrants,
  assertControlPlaneRole,
  CONTROL_PLANE_TABLES,
  poolFromEnv,
  controlPoolFromEnv,
  PERSISTENCE_CODES
} from '../server/persistence/index.js';

const ORIGINAL_CHECKSUMS=Object.freeze([
  '194da6b1d34e0222d4d4262a0afba19a5a979cf7c4f9f40bf2c52a5eb6657734',
  '02b4b3d09150b3397995310320438c050d317d731ea8fe663cdaa837fbd06d38',
  '5d6858c40d44f019546b4fcf78f2a95ce5b63419fe9931906a538755bcaaf53f',
  'db2763d6f81c477733b851d648c947de4a6d11eda98b6f00e81d6c1236b705a5',
  'c02504c89be96556ffaa2080ffa37d47c050a772c8c445e1a90b7f1ecb144c5d'
]);

const recorded=list=>list.map(({version,name,checksum})=>({version,name,checksum}));

test('production foundation appends contiguous migrations without rewriting versions 1 through 5',()=>{
  assert.equal(SCHEMA_VERSION,115);
  assert.deepEqual(MIGRATIONS.map(entry=>entry.version),[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,75,76,77,78,79,80,81,82,83,84,85,86,87,88,89,90,91,92,93,94,95,96,97,98,99,100,101,102,103,104,105,106,107,108,109,110,111,112,113,114,115]);
  assert.deepEqual(MIGRATIONS.slice(0,5).map(entry=>entry.checksum),ORIGINAL_CHECKSUMS);

  const plan=planMigrations(recorded(MIGRATIONS.slice(0,5)));
  assert.equal(plan.currentVersion,5);
  assert.equal(plan.targetVersion,115);
  assert.deepEqual(plan.pending.map(entry=>entry.version),[6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,75,76,77,78,79,80,81,82,83,84,85,86,87,88,89,90,91,92,93,94,95,96,97,98,99,100,101,102,103,104,105,106,107,108,109,110,111,112,113,114,115]);
});

test('migration 34 keeps all earlier versions and grants team access only to the control role',()=>{
 const previous=recorded(MIGRATIONS.slice(0,33));
 assert.equal(createHash('sha256').update(JSON.stringify(previous)).digest('hex'),'bdbfb480821286821d56293dccddb599b5eb015078b7d85f81fd2955c1410e44');
 assert.deepEqual(planMigrations(previous,MIGRATIONS.slice(0,34)).pending.map(({version,name})=>[version,name]),[[34,'core-teams-and-permission-profiles']]);
 const tenant=applicationRoleGrants('tenant_runtime'),control=controlPlaneRoleGrants('control_runtime');
 assert.ok(control.includes('GRANT SELECT, INSERT, UPDATE ON wimblo_platform.core_teams TO control_runtime'));
 assert.ok(control.includes('GRANT SELECT, INSERT, DELETE ON wimblo_platform.core_team_members TO control_runtime'));
 assert.ok(tenant.includes('GRANT EXECUTE ON FUNCTION public.wimblo_crm_manager_granted(uuid,integer,text) TO tenant_runtime'));
 for(const table of ['wimblo_platform.core_teams','wimblo_platform.core_team_members']){
  assert.ok(CONTROL_PLANE_TABLES.includes(table));
  assert.ok(!tenant.some(sql=>sql.startsWith('GRANT ')&&sql.includes(table)));
 }
});

test('reusable roles grant only select, insert and update to control',()=>{
 const tenant=applicationRoleGrants('tenant_runtime'),control=controlPlaneRoleGrants('control_runtime');
 assert.ok(CONTROL_PLANE_TABLES.includes('wimblo_platform.core_roles'));
 assert.deepEqual(control.filter(sql=>sql.startsWith('GRANT ')&&sql.includes('wimblo_platform.core_roles')),['GRANT SELECT, INSERT, UPDATE ON wimblo_platform.core_roles TO control_runtime']);
 assert.ok(!tenant.some(sql=>sql.startsWith('GRANT ')&&sql.includes('wimblo_platform.core_roles')));
});

test('a failed production-foundation migration rolls back without recording its ledger row',async()=>{
  const executed=[];
  const session={async query(text){
    const sql=text.trim();
    executed.push(sql);
    if(sql.startsWith('SELECT version'))return {rows:recorded(MIGRATIONS.slice(0,5))};
    if(sql.startsWith('CREATE TABLE wimblo_platform.memberships'))throw Object.assign(new Error('synthetic foundation DDL failure'),{code:'42601'});
    return {rows:[],rowCount:0};
  }};

  await assert.rejects(()=>applyMigrations(session),error=>{
    assert.equal(error.code,PERSISTENCE_CODES.MIGRATION);
    assert.match(error.message,/Migration 6/);
    assert.match(error.message,/rolled back/);
    return true;
  });
  assert.ok(executed.includes('ROLLBACK'));
  assert.equal(executed.some(sql=>sql.startsWith('INSERT INTO wimblo_schema_migrations')&&sql.includes('VALUES($1,$2,$3)')),false);
});

test('foundation migrations create control identity, module, job and lifecycle boundaries with forced tenant isolation',()=>{
  const byVersion=new Map(MIGRATIONS.map(entry=>[entry.version,entry.statements.join('\n')]));
  const identity=byVersion.get(6);
  for(const table of ['global_identities','memberships','invitations','opaque_sessions','mfa_settings','mfa_recovery_codes','mfa_challenges','control_audit']){
    assert.match(identity,new RegExp(`CREATE TABLE wimblo_platform\\.${table}\\b`),table);
  }
  assert.match(identity,/control_audit_no_update/);
  assert.match(identity,/control_audit_no_delete/);

  const modules=byVersion.get(7);
  for(const table of ['tenant_modules','module_events']){
    assert.match(modules,new RegExp(`ALTER TABLE wimblo_platform\\.${table} ENABLE ROW LEVEL SECURITY`));
    assert.match(modules,new RegExp(`ALTER TABLE wimblo_platform\\.${table} FORCE ROW LEVEL SECURITY`));
    assert.match(modules,new RegExp(`CREATE POLICY ${table}_tenant_isolation`));
  }

  const jobs=byVersion.get(8);
  for(const table of ['durable_jobs','durable_job_attempts','dead_letter_jobs']){
    assert.match(jobs,new RegExp(`ALTER TABLE wimblo_platform\\.${table} ENABLE ROW LEVEL SECURITY`));
    assert.match(jobs,new RegExp(`ALTER TABLE wimblo_platform\\.${table} FORCE ROW LEVEL SECURITY`));
  }
  assert.match(jobs,/UNIQUE \(tenant_id, idempotency_key\)/);

  const lifecycle=byVersion.get(9);
  for(const status of ['active','suspended','export_pending','deletion_scheduled','legal_hold','closed'])assert.match(lifecycle,new RegExp(`'${status}'`));
  assert.match(lifecycle,/retention_until/);
  assert.match(lifecycle,/lifecycle_version/);
  assert.match(lifecycle,/NOT VALID/);
  assert.match(lifecycle,/VALIDATE CONSTRAINT/);
  assert.match(lifecycle,/status <> 'deletion_scheduled' OR deletion_scheduled_at IS NOT NULL/);

  const queueIndexes=byVersion.get(10);
  assert.match(queueIndexes,/durable_jobs_due_claim_v2[\s\S]*tenant_id, queue, available_at[\s\S]*WHERE state IN \('ready','retry_wait'\)/);
  assert.match(queueIndexes,/durable_jobs_expired_claim_v2[\s\S]*tenant_id, queue, lease_expires_at[\s\S]*WHERE state = 'leased'/);

  const workerTenants=byVersion.get(11);
  assert.match(workerTenants,/FUNCTION wimblo_platform\.runnable_tenant_ids\(\)/);
  assert.match(workerTenants,/SECURITY DEFINER/);
  assert.match(workerTenants,/WHERE t\.status='active'/);
  assert.match(workerTenants,/REVOKE ALL ON FUNCTION wimblo_platform\.runnable_tenant_ids\(\) FROM PUBLIC/);

  const readiness=byVersion.get(12);
  assert.match(readiness,/FUNCTION wimblo_platform\.dead_letter_count\(\)/);
  assert.match(readiness,/SECURITY DEFINER/);
  assert.match(readiness,/count\(\*\)/);
  assert.match(readiness,/REVOKE ALL ON FUNCTION wimblo_platform\.dead_letter_count\(\) FROM PUBLIC/);
});

test('tenant and control-plane grants are distinct, least-privilege and identifier-safe',async()=>{
  const tenant=applicationRoleGrants('wimblo_app');
  const control=controlPlaneRoleGrants('wimblo_control');
  assert.ok(tenant.some(sql=>sql.includes('wimblo_platform.tenant_modules')));
  assert.ok(tenant.some(sql=>sql.includes('wimblo_platform.durable_jobs')));
  assert.ok(control.includes('GRANT USAGE ON SCHEMA wimblo_platform TO wimblo_control'));
  assert.ok(control.some(sql=>sql.includes('wimblo_platform.global_identities')));
  assert.ok(control.some(sql=>sql.includes('runnable_tenant_ids()')));
  assert.ok(control.some(sql=>sql.includes('dead_letter_count()')));
  for(const table of ['tenant_modules','module_events','durable_jobs','durable_job_attempts','dead_letter_jobs']){
    const qualified=`wimblo_platform.${table}`;
    assert.ok(control.includes(`REVOKE ALL PRIVILEGES ON ${qualified} FROM wimblo_control`),table);
    assert.equal(control.some(sql=>sql.startsWith('GRANT SELECT, INSERT, UPDATE, DELETE')&&sql.includes(qualified)),false,table);
  }
  assert.equal(control.some(sql=>/^GRANT /.test(sql)&&/\b(records|gift_ledger|gift_allocations|object_metadata)\b/.test(sql)),false);
  assert.equal([...tenant,...control].some(sql=>/GRANT ALL|SUPERUSER|BYPASSRLS/.test(sql)),false);
  assert.throws(()=>controlPlaneRoleGrants('unsafe role'),/lower-case identifier/);

  await assert.rejects(()=>assertControlPlaneRole({
    async query(){return {rows:[{name:'postgres',rolsuper:true,rolbypassrls:false}]};}
  }),error=>{
    assert.equal(error.code,PERSISTENCE_CODES.ISOLATION);
    assert.match(error.message,/superuser/i);
    return true;
  });
});

test('control startup assertion proves every runtime sequence and function privilege',async()=>{
 const calls=[];
 const session={async query(sql,values=[]){
  calls.push(sql);
  if(sql.includes('/*role:unprotected-reach*/'))return {rows:[]};
  if(sql.includes('/*role:operator-grant*/'))return {rows:[{writable:false}]};
  if(sql.includes('/*role:audit-grant*/'))return {rows:[{rewritable:false}]};
  if(sql.includes('FROM pg_roles'))return {rows:[{name:'wimblo_control',rolsuper:false,rolbypassrls:false}]};
  if(sql.includes('has_schema_privilege'))return {rows:[{usable:true}]};
  if(sql.includes('information_schema.tables')&&sql.includes("table_schema = 'wimblo_platform'")){return {rows:CONTROL_PLANE_TABLES.map(table=>({table_name:table,can_select:true,can_insert:true,can_update:table!=='wimblo_platform.core_team_members',can_delete:!['wimblo_platform.core_teams','wimblo_platform.core_roles'].includes(table),administrative:false}))};}
  if(sql.includes('information_schema.tables'))return {rows:[]};
  if(sql.includes('has_sequence_privilege'))return {rows:[{usable:true}]};
  if(sql.includes('has_function_privilege'))return {rows:[{signature:'wimblo_platform.tenant_state(uuid)',executable:true},{signature:'wimblo_platform.runnable_tenant_ids()',executable:true},{signature:'wimblo_platform.dead_letter_count()',executable:true},{signature:'wimblo_platform.lock_first_owner_workspace(uuid)',executable:true},{signature:'wimblo_platform.function_controls(uuid)',executable:true},{signature:'wimblo_platform.platform_set_function_control(uuid,uuid,text,text,text)',executable:true},{signature:'wimblo_platform.platform_workspaces(uuid)',executable:true},{signature:'wimblo_platform.platform_set_workspace_status(uuid,uuid,integer,text,text)',executable:true},{signature:'wimblo_platform.platform_workspace_members(uuid,uuid,text)',executable:true},{signature:'wimblo_platform.platform_member_action(uuid,text,uuid,uuid,text,text)',executable:true}]};
  throw new Error(`unexpected assertion query: ${sql} ${values.length}`);
 }};
 await assertControlPlaneRole(session);
 assert.ok(calls.some(sql=>sql.includes('has_sequence_privilege')));
 assert.ok(calls.some(sql=>sql.includes('has_function_privilege')));
});

test('tenant and control pools consume separate explicit TLS connection URLs',async()=>{
  const env={
    NODE_ENV:'production',
    DATABASE_URL:'postgres://wimblo_app:tenant-secret@db.invalid/wimblo?sslmode=verify-full',
    CONTROL_DATABASE_URL:'postgres://wimblo_control:control-secret@db.invalid/wimblo?sslmode=verify-full'
  };
  const tenant=poolFromEnv(env,{acquireAttempts:1});
  const control=controlPoolFromEnv(env,{acquireAttempts:1});
  try{
    assert.equal(tenant.config.connectionString,'[redacted]');
    assert.equal(control.config.connectionString,'[redacted]');
    assert.equal(control.config.applicationName,'wimblo-control-plane');
  }finally{
    await Promise.all([tenant.end(),control.end()]);
  }
  assert.throws(()=>controlPoolFromEnv({...env,CONTROL_DATABASE_URL:''}),/CONTROL_DATABASE_URL is required/);
  assert.throws(()=>controlPoolFromEnv({...env,CONTROL_DATABASE_URL:'postgres://wimblo_control:x@db.invalid/wimblo'}),/CONTROL_DATABASE_URL must authenticate.*sslmode=verify-full/);
});

test('every migration from 31 re-pins the merge inventory to its own version, or duplicate merge stops working',()=>{
 for(const {version,statements} of MIGRATIONS.filter(entry=>entry.version>=31))
  assert.match(statements.join('\n'),new RegExp(`FROM public\\.wimblo_schema_migrations\\)=${version} AND public\\.wimblo_crm_merge_inventory_fingerprint`),`migration ${version}`);
});
