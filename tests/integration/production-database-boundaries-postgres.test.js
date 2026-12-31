import {runtimeRoleHardeningStatements,assertRuntimeRoleHardening} from '../../server/production/migrate.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {canonicalJson,sha256} from '../../server/persistence/contract.js';
import {
  MIGRATIONS,
  SCHEMA_VERSION,
  TENANT_FOUNDATION_TABLES,
  PERSISTENCE_CODES,
  applicationRoleGrants,
  applyMigrations,
  controlPlaneRoleGrants,
  createPostgresPool,
  createPostgresRepository,
  createTenantBackup,
  restoreTenantBackup,
  verifyRestore
} from '../../server/persistence/index.js';
import {createFundraisingReceiptService} from '../../server/production/fundraisingReceipts.js';
import {createFundraisingStatementService} from '../../server/production/fundraisingStatements.js';
import {createFundraisingDocumentService} from '../../server/production/fundraisingDocuments.js';
import {createCrmReportScheduleService} from '../../server/production/crmReportScheduleService.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createCrmRepository} from '../../server/production/crmRepository.js';
import {certifyProductionPools} from '../../server/production/startupChecks.js';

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

async function disposableDatabase({bypassRls}){
  const parsed=new URL(BASE_URL);
  if(!['127.0.0.1','localhost','::1'].includes(parsed.hostname))throw new Error('Database boundary tests require a loopback PostgreSQL server.');
  const stamp=`${process.pid}_${Date.now().toString(36)}_${randomUUID().slice(0,8)}`.toLowerCase();
  const database=`wimblo_boundary_${stamp}`;
  const ownerRole=`wimblo_owner_${stamp}`;
  const tenantRole=`wimblo_tenant_${stamp}`;
  const controlRole=`wimblo_control_${stamp}`;
  const password='wimblo-local-boundary';
  const admin=createPostgresPool({connectionString:BASE_URL,acquireAttempts:1,connectionTimeoutMs:3_000,applicationName:'wimblo-boundary-admin'});
  const pools=[];
  await admin.withAdminSession(async session=>{
    await session.query(`CREATE ROLE ${identifier(ownerRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE ${bypassRls?'BYPASSRLS':'NOBYPASSRLS'} PASSWORD '${password}'`);
    await session.query(`CREATE ROLE ${identifier(tenantRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE ROLE ${identifier(controlRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);
    await session.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(ownerRole)}`);
  });
  const owner=createPostgresPool({connectionString:databaseUrl(database,ownerRole,password),max:2,applicationName:'wimblo-boundary-owner'});
  pools.push(owner);
  return {
    database,ownerRole,tenantRole,controlRole,password,owner,
    makeTenantPool(){const pool=createPostgresPool({connectionString:databaseUrl(database,tenantRole,password),max:2,applicationName:'wimblo-boundary-tenant'});pools.push(pool);return pool;},
    makeControlPool(){const pool=createPostgresPool({connectionString:databaseUrl(database,controlRole,password),max:2,applicationName:'wimblo-boundary-control'});pools.push(pool);return pool;},
    async cleanup(){
      for(const pool of pools.reverse())await pool.end().catch(()=>{});
      await admin.withAdminSession(async session=>{
        await session.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()',[database]);
        await session.query(`DROP DATABASE IF EXISTS ${identifier(database)}`);
        await session.query(`DROP ROLE IF EXISTS ${identifier(tenantRole)}`);
        await session.query(`DROP ROLE IF EXISTS ${identifier(controlRole)}`);
        await session.query(`DROP ROLE IF EXISTS ${identifier(ownerRole)}`);
      });
      await admin.end();
    }
  };
}

test('migration 41 keeps legacy scope unknown and freezes scope with ready work results',async t=>{
 const fixture=await disposableDatabase({bypassRls:true});
 t.after(()=>fixture.cleanup());
 const tenant=randomUUID(),actor=randomUUID(),legacy=randomUUID(),tasks=randomUUID(),activities=randomUUID(),parties=randomUUID();
 const result=dataset=>({dataset,rows:[],truncated:false});
 await fixture.owner.withAdminSession(async s=>{
  await applyMigrations(s,{list:MIGRATIONS.slice(0,40)});
  await s.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Scopes','us-ca','us-east-1','us-east-1')",[tenant]);
  await s.query("INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state,enabled_at) VALUES($1,'core','enabled',now())",[tenant]);
  await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Owner','x')",[actor,actor+'@example.test']);
  await s.query("INSERT INTO wimblo_platform.memberships(tenant_id,membership_id,identity_id,role) VALUES($1,$2,$3,'owner')",[tenant,randomUUID(),actor]);
 });
 await fixture.owner.withTransaction(tenant,async s=>{
  for(const [id,dataset] of [[legacy,'tasks'],[tasks,'tasks'],[activities,'activities'],[parties,'parties']]){
   await s.query("INSERT INTO crm_saved_reports(tenant_id,report_id,name,dataset,definition,owner_identity_id) VALUES($1,$2,$3,$3,'{}',$4)",[tenant,id,dataset,actor]);
   await s.query(`INSERT INTO crm_report_schedules(tenant_id,schedule_id,report_id,report_version,owner_identity_id,due_at,created_at)
     VALUES($1,$2,$2,1,$3,now(),now()-interval '1 day')`,[tenant,id,actor]);
  }
  await s.query("UPDATE crm_report_schedules SET status='ready',result=$2,completed_at=now(),updated_at=now(),version=2 WHERE schedule_id=$1",[legacy,result('tasks')]);
 });
 await fixture.owner.withAdminSession(async s=>{
  await s.query('CREATE TABLE unexpected_scope_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
  await assert.rejects(()=>applyMigrations(s),/Resolve schema drift/);
  await s.query('DROP TABLE unexpected_scope_link');
  assert.deepEqual((await applyMigrations(s,{list:MIGRATIONS.slice(0,41)})).applied.map(m=>m.version),[41]);
  assert.deepEqual((await applyMigrations(s,{list:MIGRATIONS.slice(0,42)})).applied.map(m=>m.version),[42]);
  assert.deepEqual((await applyMigrations(s,{list:MIGRATIONS.slice(0,43)})).applied.map(m=>m.version),[43]);
  assert.deepEqual((await applyMigrations(s)).applied.map(m=>m.version),[44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,75,76,77,78,79,80,81,82,83,84,85,86,87,88,89,90,91,92,93,94,95,96,97,98,99,100,101,102,103,104,105,106,107,108,109,110,111,112,113,114,115]);
  for(const sql of applicationRoleGrants(fixture.tenantRole))await s.query(sql);
 });
 const pool=fixture.makeTenantPool();
 const query=(sql,params)=>pool.withTransaction(tenant,s=>s.query(sql,params));
 const invalid=fn=>assert.rejects(fn,error=>error.detail?.pgCode==='23514');
 assert.deepEqual((await query('SELECT result,work_scope FROM crm_report_schedules WHERE schedule_id=$1',[legacy])).rows,[{result:result('tasks'),work_scope:null}]);
 const publish=(id,dataset,scope)=>query(`UPDATE crm_report_schedules SET status='ready',result=$2,work_scope=$3,
   completed_at=now(),updated_at=now(),version=2 WHERE schedule_id=$1 RETURNING work_scope`,[id,result(dataset),scope]);
 await invalid(()=>publish(tasks,'tasks','all'));
 await invalid(()=>publish(parties,'parties','party'));
 await invalid(()=>query("UPDATE crm_report_schedules SET status='failed',work_scope='sales',completed_at=now(),updated_at=now(),version=2 WHERE schedule_id=$1",[activities]));
 for(const [id,dataset,scope] of [[tasks,'tasks','party'],[activities,'activities','sales'],[parties,'parties',null]])
  assert.deepEqual((await publish(id,dataset,scope)).rows,[{work_scope:scope}]);
 for(const id of [legacy,activities])
  await invalid(()=>query("UPDATE crm_report_schedules SET work_scope='party' WHERE schedule_id=$1",[id]));
});

test('migration 40 keeps reusable Manager roles local to control and the correct active staff',async t=>{
 const fixture=await disposableDatabase({bypassRls:true});
 t.after(()=>fixture.cleanup());
 const tenant=randomUUID(),other=randomUUID(),actor=randomUUID(),role=randomUUID();
 const owner=(query,params)=>fixture.owner.withAdminSession(s=>s.query(query,params));
 await fixture.owner.withAdminSession(s=>applyMigrations(s,{list:MIGRATIONS.slice(0,39)}));
 for(const id of [tenant,other])
  await owner("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Roles','us-ca','us-east-1','us-east-1')",[id]);
 await owner("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Staff','x')",[actor,actor+'@example.test']);
 for(const id of [tenant,other])
  await owner("INSERT INTO wimblo_platform.memberships(tenant_id,membership_id,identity_id,role,core_profile,core_title,core_export) VALUES($1,$2,$3,'staff','manager','Legacy',true)",[id,randomUUID(),actor]);
 await fixture.owner.withAdminSession(s=>applyMigrations(s));
 for(const sql of [...applicationRoleGrants(fixture.tenantRole),...controlPlaneRoleGrants(fixture.controlRole)])await owner(sql);
 const tenantPool=fixture.makeTenantPool(),controlPool=fixture.makeControlPool();
 const control=(query,params)=>controlPool.withAdminSession(s=>s.query(query,params));
 const certify=()=>certifyProductionPools({tenantPool,controlPool});
 await certify();
 await assert.rejects(()=>tenantPool.withTenantSession(tenant,s=>s.query('SELECT * FROM wimblo_platform.core_roles')),/permission denied/);
 await assert.rejects(()=>control('DELETE FROM wimblo_platform.core_roles'),/permission denied/);
 await owner(`GRANT DELETE ON wimblo_platform.core_roles TO ${identifier(fixture.controlRole)}`);
 await assert.rejects(certify,/core_roles/);
 await owner(`REVOKE DELETE ON wimblo_platform.core_roles FROM ${identifier(fixture.controlRole)}`);
 const profile=async()=> (await control('SELECT core_role_id,core_profile,core_title,core_bulk,core_export FROM wimblo_platform.memberships WHERE tenant_id=$1',[tenant])).rows[0];
 assert.deepEqual(await profile(),{core_role_id:null,core_profile:'manager',core_title:'Legacy',core_bulk:false,core_export:true});
 const create=(tenantId,name,roleId=randomUUID(),version=1)=>control('INSERT INTO wimblo_platform.core_roles(tenant_id,role_id,name,core_bulk,version) VALUES($1,$2,$3,true,$4)',[tenantId,roleId,name,version]);
 const invalid=fn=>assert.rejects(fn,{code:PERSISTENCE_CODES.INVALID});
 await create(tenant,'Équipe',role);
 await create(other,'Équipe');
 await assert.rejects(()=>create(tenant,'e\u0301QUIPE'),{code:PERSISTENCE_CODES.CONFLICT});
 for(const name of ['',' Leading','Bad\nValue','x'.repeat(61)])await invalid(()=>create(tenant,name));
 await invalid(()=>create(tenant,'Wrong version',randomUUID(),2));
 const assign=(scope,canExport=false)=>control("UPDATE wimblo_platform.memberships SET core_role_id=$2,core_profile='manager',core_title='Équipe',core_bulk=true,core_export=$3,version=version+1 WHERE tenant_id=$1",[scope,role,canExport]);
 await invalid(()=>assign(other));
 await invalid(()=>assign(tenant,true));
 await assign(tenant);
 assert.deepEqual(await profile(),{core_role_id:role,core_profile:'manager',core_title:'Équipe',core_bulk:true,core_export:false});
 const edit=sql=>control('UPDATE wimblo_platform.core_roles SET '+sql+' WHERE tenant_id=$1 AND role_id=$2',[tenant,role]);
 await invalid(()=>edit('archived=true,version=version+1'));
 await invalid(()=>control("UPDATE wimblo_platform.memberships SET core_export=true WHERE tenant_id=$1",[tenant]));
 const reset=async sql=>{
  await control("UPDATE wimblo_platform.memberships SET "+sql+",version=version+1 WHERE tenant_id=$1",[tenant]);
  assert.deepEqual(await profile(),{core_role_id:null,core_profile:'member',core_title:null,core_bulk:false,core_export:false});
 };
 await reset("status='suspended'");
 await invalid(()=>assign(tenant));
 await reset("status='active'");
 await assign(tenant);
 await reset("role='admin'");
 await invalid(()=>assign(tenant));
 await reset("role='staff'");
 await invalid(()=>edit('archived=true'));
 await edit('archived=true,version=version+1');
 await invalid(()=>assign(tenant));
});

test('migration 39 grants only control a transaction lock on live Core workspaces',async t=>{
 const fixture=await disposableDatabase({bypassRls:true});
 t.after(()=>fixture.cleanup());
 const tenant=randomUUID();
 await fixture.owner.withAdminSession(async s=>{
  await applyMigrations(s);
  for(const sql of runtimeRoleHardeningStatements({migration:fixture.ownerRole,tenant:fixture.tenantRole,control:fixture.controlRole}))await s.query(sql);
  for(const sql of [...applicationRoleGrants(fixture.tenantRole),...controlPlaneRoleGrants(fixture.controlRole)])await s.query(sql);
  await assertRuntimeRoleHardening(s,{tenant:fixture.tenantRole,control:fixture.controlRole});
  await s.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Owner','us-ca','us-east-1','us-east-1')",[tenant]);
 });
 const tenantPool=fixture.makeTenantPool(),control=fixture.makeControlPool();
 const lock=async(s,id=tenant)=>(await s.query('SELECT wimblo_platform.lock_first_owner_workspace($1) AS ok',[id])).rows[0].ok;
 await assert.rejects(()=>tenantPool.withTenantSession(tenant,s=>lock(s)),error=>error.detail?.pgCode==='42501');
 await assert.rejects(()=>control.withAdminSession(s=>s.query('SELECT * FROM tenants')),error=>error.detail?.pgCode==='42501');
 await assert.rejects(()=>control.withAdminSession(s=>s.query('SELECT * FROM wimblo_platform.tenant_modules')),error=>error.detail?.pgCode==='42501');
 assert.equal(await control.withAdminSession(s=>lock(s,randomUUID())),false);
 assert.equal(await control.withAdminSession(s=>lock(s)),false);
 await fixture.owner.withAdminSession(s=>s.query("INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state,enabled_at) VALUES($1,'core','enabled',now())",[tenant]));
 const probe=(table,mode)=>fixture.owner.withAdminSession(s=>s.query(`SELECT 1 FROM ${table} WHERE tenant_id=$1 FOR ${mode} NOWAIT`,[tenant]));
 await control.withAdminSession(async s=>{
  await s.query('BEGIN');
  try{
   assert.equal(await lock(s),true);
   await assert.rejects(()=>probe('tenants','KEY SHARE'),error=>error.detail?.pgCode==='55P03');
   await assert.rejects(()=>probe('wimblo_platform.tenant_modules','UPDATE'),error=>error.detail?.pgCode==='55P03');
  }finally{await s.query('ROLLBACK');}
 });
 assert.equal((await probe('tenants','KEY SHARE')).rowCount,1);
 assert.equal((await probe('wimblo_platform.tenant_modules','UPDATE')).rowCount,1);
});

test('migration 38 preserves one-time schedules and proves complete, immutable UTC series',async t=>{
 const fixture=await disposableDatabase({bypassRls:true});
 t.after(()=>fixture.cleanup());
 const tenant=randomUUID(),actor=randomUUID(),report=randomUUID(),single=randomUUID(),series=randomUUID();
 await fixture.owner.withAdminSession(async s=>{
  await applyMigrations(s,{list:MIGRATIONS.slice(0,37)});
  await s.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Series','us-ca','us-east-1','us-east-1')",[tenant]);
  await s.query("INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state,enabled_at) VALUES($1,'core','enabled',now())",[tenant]);
  await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Owner','x')",[actor,actor+'@example.test']);
  await s.query("INSERT INTO wimblo_platform.memberships(tenant_id,membership_id,identity_id,role) VALUES($1,$2,$3,'owner')",[tenant,randomUUID(),actor]);
 });
 const snapshot=async s=>(await s.query('SELECT to_jsonb(r) AS snapshot FROM crm_report_schedules r WHERE tenant_id=$1 AND schedule_id=$2',[tenant,single])).rows[0].snapshot;
 const previous=await fixture.owner.withTransaction(tenant,async s=>{
  await s.query("INSERT INTO crm_saved_reports(tenant_id,report_id,name,dataset,definition,owner_identity_id) VALUES($1,$2,'Runs','parties','{}',$3)",[tenant,report,actor]);
  await s.query("INSERT INTO crm_report_schedules(tenant_id,schedule_id,report_id,report_version,owner_identity_id,due_at) VALUES($1,$2,$3,1,$4,'2100-01-01T00:00Z')",[tenant,single,report,actor]);
  return snapshot(s);
 });
 await fixture.owner.withAdminSession(async s=>{
  await applyMigrations(s);
  for(const sql of applicationRoleGrants(fixture.tenantRole))await s.query(sql);
 });
 const pool=fixture.makeTenantPool();
 assert.deepEqual(await pool.withTenantSession(tenant,snapshot),{...previous,series_id:null,series_index:null,series_count:null,frequency:null,work_scope:null});
 const insert=rows=>pool.withTransaction(tenant,async s=>{
  await s.query("SET LOCAL TIME ZONE 'America/New_York'");
  for(const [idx,day,n=3,freq='monthly'] of rows)
   await s.query(`INSERT INTO crm_report_schedules(tenant_id,schedule_id,report_id,report_version,owner_identity_id,due_at,series_id,series_index,series_count,frequency)
    VALUES($1,gen_random_uuid(),$2,1,$3,$4,$5,$6,$7,$8)`,[tenant,report,actor,'2096-'+day+'T14:00Z',series,idx,n,freq]);
  await s.query('SET CONSTRAINTS ALL IMMEDIATE');
 });
 const jan=[1,'01-31'],feb=[2,'02-29'],mar=[3,'03-31'];
 for(const rows of [[jan],[[null,'01-31']],[[1,'01-31',1]],[[1,'01-31',13]],[[1,'01-31',2,'yearly']],
  [jan,feb,[3,'03-29']],[jan,[2,'02-29',3,'daily'],mar],[jan,[2,'02-29',2],mar]])
  await assert.rejects(()=>insert(rows),error=>error.detail?.pgCode==='23514');
 await assert.rejects(()=>insert([jan,[1,'02-29'],mar]),error=>error.detail?.pgCode==='23505');
 await insert([mar,jan,feb]); // A logical restore need not insert in date order.
 const cancel="UPDATE crm_report_schedules SET status='cancelled',version=2,completed_at=now(),updated_at=now()";
 const where=" WHERE tenant_id=$1 AND series_id=$2 AND series_index=1";
 for(const [db,code] of [[pool,'42501'],[fixture.owner,'23514']])
  await assert.rejects(()=>db.withTransaction(tenant,s=>s.query(cancel+",frequency='weekly'"+where,[tenant,series])),error=>error.detail?.pgCode===code);
 assert.equal((await pool.withTransaction(tenant,s=>s.query(cancel+where,[tenant,series]))).rowCount,1);
});

test('migration 36 preserves prior merge receipts and does not make tombstone state writable',async t=>{
 const fixture=await disposableDatabase({bypassRls:true});
 t.after(()=>fixture.cleanup());
 const tenant=randomUUID(),actor=randomUUID(),source=randomUUID(),target=randomUUID(),merge=randomUUID();
 await fixture.owner.withAdminSession(async s=>{
  await applyMigrations(s,{list:MIGRATIONS.slice(0,35)});
  await s.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Upgrade','us-ca','us-east-1','us-east-1')",[tenant]);
  await s.query("INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state,enabled_at) VALUES($1,'core','enabled',now())",[tenant]);
  await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Owner','x')",[actor,actor+'@example.test']);
  await s.query("INSERT INTO wimblo_platform.memberships(tenant_id,membership_id,identity_id,role) VALUES($1,$2,$3,'owner')",[tenant,randomUUID(),actor]);
 });
 const snapshots=async s=>(await s.query('SELECT source_snapshot,target_snapshot FROM crm_party_merges WHERE tenant_id=$1',[tenant])).rows;
 const original=await fixture.owner.withTransaction(tenant,async s=>{
  await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true),set_config('wimblo.audit_transaction_key',$2,true)",[actor,merge]);
  for(const id of [source,target]){
   await s.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Prior constituent')",[tenant,id]);
   await s.query("INSERT INTO people(tenant_id,party_id,first_name,last_name) VALUES($1,$2,'Prior','Constituent')",[tenant,id]);
   await s.query("INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,party_id) VALUES($1,$2,'party',$2)",[tenant,id]);
  }
  await s.query(`SELECT public.wimblo_crm_merge_commit($1,public.wimblo_crm_merge_review($2,$3),
   'Prior reviewed merge','before-upgrade',repeat('a',64),repeat('b',64))`,[merge,source,target]);
  await s.query('SELECT public.wimblo_crm_merge_validate_restore()');
  return snapshots(s);
 });
 assert.equal(Object.hasOwn(original[0].source_snapshot.party,'import_retired_at'),false);
 await fixture.owner.withAdminSession(async s=>{
  await applyMigrations(s);
  for(const ddl of applicationRoleGrants(fixture.tenantRole))await s.query(ddl);
 });
 await fixture.owner.withTransaction(tenant,async s=>{
  assert.deepEqual(await snapshots(s),original);
  await s.query('SELECT public.wimblo_crm_merge_validate_restore()');
 });
 const pool=fixture.makeTenantPool();
 await assert.rejects(()=>pool.withTransaction(tenant,s=>s.query('DELETE FROM crm_import_reversals WHERE tenant_id=$1',[tenant])),/permission denied/);
});

test('migration 34 constrains staff delegation, resets changed roles and keeps teams private',async t=>{
 const fixture=await disposableDatabase({bypassRls:true});
 t.after(()=>fixture.cleanup());
 const tenant=randomUUID(),other=randomUUID(),staff=randomUUID(),foreign=randomUUID(),team=randomUUID();
 const owner=(query,params)=>fixture.owner.withAdminSession(s=>s.query(query,params));
 await fixture.owner.withAdminSession(s=>applyMigrations(s,{list:MIGRATIONS.slice(0,33)}));
 for(const [id,identity] of [[tenant,staff],[other,foreign]]){
  await owner("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Teams','us-ca','us-east-1','us-east-1')",[id]);
  await owner("INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state,enabled_at) VALUES($1,'core','enabled',now())",[id]);
  await owner("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Staff','x')",[identity,identity+'@example.test']);
  await owner("INSERT INTO wimblo_platform.memberships(tenant_id,membership_id,identity_id,role) VALUES($1,$2,$3,'staff')",[id,randomUUID(),identity]);
 }
 const upgrade=await fixture.owner.withAdminSession(s=>applyMigrations(s,{list:MIGRATIONS.slice(0,34)}));
 assert.deepEqual(upgrade.applied.map(m=>m.version),[34]);
 await fixture.owner.withAdminSession(s=>applyMigrations(s));
 for(const sql of [...applicationRoleGrants(fixture.tenantRole),...controlPlaneRoleGrants(fixture.controlRole)])await owner(sql);
 const tenantPool=fixture.makeTenantPool(),controlPool=fixture.makeControlPool();
 const control=(query,params)=>controlPool.withAdminSession(s=>s.query(query,params));
 const certify=()=>certifyProductionPools({tenantPool,controlPool});
 await certify();
 for(const relation of ['core_teams','core_team_members']){
  await assert.rejects(()=>tenantPool.withTenantSession(tenant,s=>s.query('SELECT * FROM wimblo_platform.'+relation)),/permission denied/);
  await owner(`GRANT SELECT(team_id) ON wimblo_platform.${relation} TO ${identifier(fixture.tenantRole)}`);
  await assert.rejects(certify,/core_team/);
  await owner(`REVOKE SELECT(team_id) ON wimblo_platform.${relation} FROM ${identifier(fixture.tenantRole)}`);
 }
 await owner(`GRANT DELETE ON wimblo_platform.core_teams TO ${identifier(fixture.controlRole)}`);
 await assert.rejects(certify,/core_teams/);
 await owner(`REVOKE DELETE ON wimblo_platform.core_teams FROM ${identifier(fixture.controlRole)}`);
 await certify();
 const createTeam=(id,name,teamId=randomUUID())=>control("INSERT INTO wimblo_platform.core_teams(tenant_id,team_id,name) VALUES($1,$2,$3)",[id,teamId,name]);
 await createTeam(tenant,'Sales',team);
 await createTeam(other,'SALES');
 await assert.rejects(()=>createTeam(tenant,'sales'),{code:PERSISTENCE_CODES.CONFLICT});
 for(const name of ['',' Sales','Unit\nA','a'.repeat(81)])await assert.rejects(()=>createTeam(tenant,name),{code:PERSISTENCE_CODES.INVALID});
 const add=(id,identity)=>control('INSERT INTO wimblo_platform.core_team_members(tenant_id,team_id,identity_id) VALUES($1,$2,$3)',[id,team,identity]);
 await assert.rejects(()=>add(tenant,foreign),{code:PERSISTENCE_CODES.INVALID});
 await assert.rejects(()=>add(other,foreign),{code:PERSISTENCE_CODES.INVALID});
 await add(tenant,staff);
 await assert.rejects(()=>add(tenant,staff),{code:PERSISTENCE_CODES.CONFLICT});
 await control('DELETE FROM wimblo_platform.core_team_members WHERE tenant_id=$1 AND team_id=$2 AND identity_id=$3',[tenant,team,staff]);
 await assert.rejects(()=>control('DELETE FROM wimblo_platform.core_teams WHERE tenant_id=$1',[tenant]),/permission denied/);
 const profile=async()=> (await control('SELECT core_profile,core_bulk,core_export,core_title FROM wimblo_platform.memberships WHERE tenant_id=$1',[tenant])).rows[0];
 const safe={core_profile:'member',core_bulk:false,core_export:false,core_title:null};
 const change=assignment=>control('UPDATE wimblo_platform.memberships SET '+assignment+',version=version+1 WHERE tenant_id=$1',[tenant]);
 assert.deepEqual(await profile(),safe);
 for(const invalid of ["core_profile='owner'","core_bulk=true","core_title='Chief'","core_profile='manager',core_title=repeat('a',61)"])
  await assert.rejects(()=>change(invalid),{code:PERSISTENCE_CODES.INVALID});
 const granted=(capability,version=2,actor=staff,scope=tenant)=>tenantPool.withTransaction(scope,async s=>{
  await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
  return (await s.query('SELECT public.wimblo_crm_manager_granted($1,$2,$3) AS granted',[staff,version,capability])).rows[0].granted;
 });
 await change("core_profile='manager',core_export=true,core_title='Regional lead'");
 assert.equal(await granted('export'),true);
 assert.equal(await granted('bulk'),false);
 assert.equal(await granted('export',1),false);
 assert.equal(await granted('export',2,foreign),false);
 assert.equal(await granted('export',2,staff,other),false);
 assert.equal(await granted('unknown'),false);
 await owner("UPDATE wimblo_platform.tenant_modules SET state='suspended' WHERE tenant_id=$1 AND module_key='core'",[tenant]);
 assert.equal(await granted('export'),false);
 await owner("UPDATE wimblo_platform.tenant_modules SET state='enabled' WHERE tenant_id=$1 AND module_key='core'",[tenant]);
 await change("status='suspended'");
 assert.deepEqual(await profile(),safe);
 await assert.rejects(()=>change("core_profile='manager'"),{code:PERSISTENCE_CODES.INVALID});
 await change("status='active'");
 assert.deepEqual(await profile(),safe);
 await change("core_profile='manager',core_bulk=true");
 assert.equal(await granted('bulk',5),true);
 await change("role='admin'");
 assert.deepEqual(await profile(),safe);
 await assert.rejects(()=>change("core_profile='manager'"),{code:PERSISTENCE_CODES.INVALID});
});

test('migration 35 queues atomic ID-only notices and restricts tenant writes to delivery fields',async t=>{
 const fixture=await disposableDatabase({bypassRls:true});
 t.after(()=>fixture.cleanup());
 const tenant=randomUUID(),other=randomUUID(),party=randomUUID(),credential=randomUUID();
 const owner=(sql,params)=>fixture.owner.withAdminSession(s=>s.query(sql,params));
 await fixture.owner.withAdminSession(s=>applyMigrations(s));
 for(const sql of [...applicationRoleGrants(fixture.tenantRole),...controlPlaneRoleGrants(fixture.controlRole)])await owner(sql);
 const tenantPool=fixture.makeTenantPool(),controlPool=fixture.makeControlPool();
 const run=(sql,params,id=tenant)=>tenantPool.withTransaction(id,s=>s.query(sql,params));
 const count=async()=> (await run('SELECT count(*)::int AS n FROM crm_notices')).rows[0].n;
 for(const id of [tenant,other])await owner("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Connection','us-ca','us-east-1','us-east-1')",[id]);
 assert.equal((await run('SELECT public.wimblo_crm_connection_enabled() AS enabled')).rows[0].enabled,false);
 await owner("INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state,enabled_at) VALUES($1,'core','enabled',now())",[tenant]);
 assert.equal((await run('SELECT public.wimblo_crm_connection_enabled() AS enabled')).rows[0].enabled,true);
 const issue="INSERT INTO crm_connections(tenant_id,credential_id,key_hash,enabled,notices_enabled,expires_at) VALUES($1,$2,$3,true,true,now()+interval '1 day')";
 await assert.rejects(()=>run(issue,[tenant,credential,'secret']),{code:PERSISTENCE_CODES.INVALID});
 await run(issue,[tenant,credential,'a'.repeat(64)]);
 await assert.rejects(()=>run(issue,[other,credential,'b'.repeat(64)]),/row-level security/);
 await assert.rejects(()=>run("UPDATE crm_connections SET enabled=false,notices_enabled=false"),{code:PERSISTENCE_CODES.INVALID});
 const insert="INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Private')";
 await assert.rejects(()=>tenantPool.withTransaction(tenant,async s=>{
  await s.query(insert,[tenant,party]);
  throw new Error('Synthetic failure after notice insertion');
 }),/Synthetic failure/);
 assert.equal(await count(),0);
 await run(insert,[tenant,party]);
 const event=(await run('SELECT * FROM crm_notices')).rows[0];
 assert.deepEqual(Object.keys(event).sort(),['attempts','credential_id','event_id','next_at','occurred_at','party_id','status','tenant_id','version']);
 assert.equal(event.credential_id,credential);assert.equal(event.party_id,party);
 assert.equal(event.status,'pending');assert.equal(event.attempts,0);
 await run("UPDATE parties SET display_name=display_name,version=version+1");
 assert.equal(await count(),1);
 await run("UPDATE parties SET display_name='New',version=version+1");
 assert.equal(await count(),2);
 await run("UPDATE crm_connections SET expires_at=now()-interval '1 second'");
 await run("UPDATE parties SET display_name='After expiry',version=version+1");
 assert.equal(await count(),2);
 await run("UPDATE crm_connections SET expires_at=now()+interval '1 day',notices_enabled=false");
 await run("UPDATE parties SET display_name='Opted out',version=version+1");
 assert.equal(await count(),2);
 await run("UPDATE crm_connections SET enabled=false,key_hash=NULL");
 await run("UPDATE parties SET display_name='Revoked',version=version+1");
 assert.equal(await count(),2);
 for(const table of ['crm_connections','crm_notices']){
  assert.equal((await run('SELECT * FROM '+table,[],other)).rows.length,0);
  await assert.rejects(()=>controlPool.withTenantSession(tenant,s=>s.query('SELECT * FROM '+table)),/permission denied/);
  await assert.rejects(()=>run('DELETE FROM '+table),/permission denied/);
 }
 await assert.rejects(()=>run("INSERT INTO crm_notices SELECT * FROM crm_notices"),/permission denied/);
 await assert.rejects(()=>run("UPDATE crm_notices SET party_id=gen_random_uuid()"),/permission denied/);
 assert.equal((await run("UPDATE crm_notices SET status='sent',attempts=1,next_at=NULL,version=version+1 WHERE event_id=$1",[event.event_id])).rowCount,1);
 await owner(`GRANT UPDATE(credential_id) ON crm_notices TO ${identifier(fixture.tenantRole)}`);
 await assert.rejects(()=>certifyProductionPools({tenantPool,controlPool}),/crm_notices.credential_id/);
});

test('migration execution refuses a non-bypassing owner before forced-RLS schema is installed',async()=>{
  const fixture=await disposableDatabase({bypassRls:false});
  try{
    await assert.rejects(()=>fixture.owner.withAdminSession(session=>applyMigrations(session)),error=>{
      assert.equal(error.code,PERSISTENCE_CODES.MIGRATION);
      assert.match(error.message,/migration owner/i);
      assert.match(error.message,/BYPASSRLS|superuser/);
      return true;
    });
    const version=await fixture.owner.withAdminSession(session=>session.query('SELECT COALESCE(MAX(version),0)::int AS version FROM wimblo_schema_migrations'));
    assert.ok(version.rows[0].version<5,'forced-RLS migration was applied before the owner preflight refused the role');
  }finally{
    await fixture.cleanup();
  }
});

test('bypassing migration owner upgrades populated schemas while runtime roles remain isolated',async t=>{
  const fixture=await disposableDatabase({bypassRls:true});
  try{
    const closedTenant=randomUUID(),activeTenant=randomUUID(),jobId=randomUUID();
    const actor=randomUUID(),assignee=randomUUID(),inactive=randomUUID(),crossTenantIdentity=randomUUID();
    const partyId=randomUUID(),taskId=randomUUID(),noteId=randomUUID(),objectId=`boundary-${randomUUID()}`;

    await fixture.owner.withAdminSession(session=>applyMigrations(session,{list:MIGRATIONS.slice(0,8)}));
    await fixture.owner.withAdminSession(async session=>{
      await session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region,status) VALUES($1,'Closing tenant','north-america','us-east-1','us-east-1','exited'),($2,'Active tenant','north-america','us-east-1','us-east-1','active')",[closedTenant,activeTenant]);
      await session.query("INSERT INTO wimblo_platform.durable_jobs(tenant_id,job_id,queue,kind,idempotency_key,payload,state) VALUES($1,$2,'default','boundary.job','boundary-job','{}','dead_lettered')",[closedTenant,jobId]);
      await session.query("INSERT INTO wimblo_platform.dead_letter_jobs(tenant_id,job_id,reason_code,reason_detail) VALUES($1,$2,'BOUNDARY','Boundary test')",[closedTenant,jobId]);
    });

    await fixture.owner.withAdminSession(session=>applyMigrations(session,{list:MIGRATIONS.slice(0,14)}));
    await fixture.owner.withAdminSession(async session=>{
      await session.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,'actor@example.invalid','Actor','x'),($2,'assignee@example.invalid','Assignee','x'),($3,'inactive@example.invalid','Inactive','x'),($4,'cross@example.invalid','Cross tenant','x')",[actor,assignee,inactive,crossTenantIdentity]);
      await session.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'owner','active'),($4,$2,$5,'staff','active'),($6,$2,$7,'staff','suspended'),($8,$9,$10,'owner','active')",[randomUUID(),activeTenant,actor,randomUUID(),assignee,randomUUID(),inactive,randomUUID(),closedTenant,crossTenantIdentity]);
      await session.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Existing customer')",[activeTenant,partyId]);
      await session.query("INSERT INTO people(tenant_id,party_id,first_name,last_name) VALUES($1,$2,'Existing','Customer')",[activeTenant,partyId]);
    });

    await fixture.owner.withAdminSession(async session=>{
      await applyMigrations(session,{list:MIGRATIONS.slice(0,31)});
      // A changed dependency graph must never become trusted just because the app upgrades.
      await session.query('CREATE TABLE unexpected_party_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      const failed=await session.query("SELECT max(version) AS version,to_regclass('public.crm_report_schedules') AS schedules FROM wimblo_schema_migrations");
      assert.deepEqual(failed.rows,[{version:31,schedules:null}]);
      await session.query('DROP TABLE unexpected_party_link');
      const upgrade=await applyMigrations(session,{list:MIGRATIONS.slice(0,32)});
      assert.deepEqual(upgrade.applied.map(entry=>entry.version),[32]);
      await session.query(`GRANT EXECUTE ON FUNCTION public.wimblo_crm_merge_review(uuid,uuid) TO ${identifier(fixture.tenantRole)}`);
      const customization=await applyMigrations(session,{list:MIGRATIONS.slice(0,33)});
      const oldReview=await session.query("SELECT has_function_privilege($1,'public.wimblo_crm_merge_review_v31(uuid,uuid)','EXECUTE') AS allowed",[fixture.tenantRole]);
      assert.equal(oldReview.rows[0].allowed,false);
      assert.deepEqual(customization.applied.map(entry=>entry.version),[33]);
      const teams=await applyMigrations(session,{list:MIGRATIONS.slice(0,34)});
      assert.deepEqual(teams.applied.map(entry=>entry.version),[34]);
      const connections=await applyMigrations(session,{list:MIGRATIONS.slice(0,35)});
      assert.deepEqual(connections.applied.map(entry=>entry.version),[35]);
      // Old imports have only a target UUID. The upgrade must keep that identity,
      // scope, version and source hash while validating its newly typed references.
      await session.query("SELECT set_config('wimblo.tenant_id',$1,false)",[activeTenant]);
      const priorBatch=randomUUID();
      await session.query(`INSERT INTO crm_import_batches(tenant_id,batch_id,idempotency_key,source_system,entity_type,source_sha256,mapping_sha256,preview_sha256,
        byte_count,row_count,valid_count,invalid_count,inserted_count,status,actor_identity_id,expires_at,committed_at)
        VALUES($1,$2,'prior','legacy','people',repeat('a',64),repeat('b',64),repeat('c',64),12,1,1,0,1,'committed',$3,now()+interval '1 day',now())`,[activeTenant,priorBatch,actor]);
      await session.query(`INSERT INTO crm_import_source_mappings(tenant_id,source_system,entity_type,external_key,target_subject_id,source_row_hash,target_version,last_batch_id)
        VALUES($1,'legacy','people','donor',$2,repeat('a',64),1,$3)`,[activeTenant,partyId,priorBatch]);
      await session.query("SELECT set_config('wimblo.tenant_id','',false)");
      const mappings=()=>session.query('SELECT to_jsonb(m) AS snapshot FROM crm_import_source_mappings m WHERE tenant_id=$1',[activeTenant]);
      const before=(await mappings()).rows[0].snapshot;
      const typed=await applyMigrations(session,{list:MIGRATIONS.slice(0,36)});
      assert.deepEqual(typed.applied.map(entry=>entry.version),[36]);
      assert.deepEqual((await mappings()).rows,[{snapshot:{...before,party_subject_id:partyId,person_target_id:partyId,
        organization_target_id:null,relationship_target_id:null,contact_target_id:null}}]);
      const custody=await applyMigrations(session,{list:MIGRATIONS.slice(0,37)});
      assert.deepEqual(custody.applied.map(entry=>entry.version),[37]);
      const recurring=await applyMigrations(session,{list:MIGRATIONS.slice(0,38)});
      assert.deepEqual(recurring.applied.map(entry=>entry.version),[38]);
      const ownership=await applyMigrations(session,{list:MIGRATIONS.slice(0,39)});
      assert.deepEqual(ownership.applied.map(entry=>entry.version),[39]);
      const reusable=await applyMigrations(session,{list:MIGRATIONS.slice(0,40)});
      assert.deepEqual(reusable.applied.map(entry=>entry.version),[40]);
      const scope=await applyMigrations(session,{list:MIGRATIONS.slice(0,41)});
      assert.deepEqual(scope.applied.map(entry=>entry.version),[41]);
      const v41=(await mappings()).rows;
      assert.equal(v41.length,1);
      await session.query('CREATE TABLE unexpected_catalog_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.deepEqual((await session.query("SELECT max(version) AS version,to_regclass('public.sales_products') AS catalog FROM wimblo_schema_migrations")).rows,[{version:41,catalog:null}]);
      await session.query('DROP TABLE unexpected_catalog_link');
      const catalog=await applyMigrations(session,{list:MIGRATIONS.slice(0,42)});
      assert.deepEqual(catalog.applied.map(entry=>entry.version),[42]);
      assert.deepEqual((await mappings()).rows,v41);
      assert.equal((await session.query('SELECT count(*)::int AS count FROM public.sales_products')).rows[0].count,0);
      assert.equal((await session.query('SELECT public.wimblo_crm_merge_inventory_ok() AS valid')).rows[0].valid,true);
      const itemId=randomUUID();
      await session.query("INSERT INTO sales_products(tenant_id,product_id,sku,name,kind,unit_price_cents,currency,created_by) VALUES($1,$2,'SEAT-42','Existing plan','service',6599,'USD',$3)",[activeTenant,itemId,actor]);
      const product=()=>session.query("SELECT to_jsonb(p)-'currency_scale' AS row FROM sales_products p WHERE tenant_id=$1 AND product_id=$2",[activeTenant,itemId]);
      const v42=(await product()).rows;
      assert.equal(v42.length,1);
      await session.query('CREATE TABLE unexpected_quote_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.deepEqual((await session.query("SELECT max(version) AS version,to_regclass('public.sales_quote_drafts') AS drafts FROM wimblo_schema_migrations")).rows,[{version:42,drafts:null}]);
      await session.query('DROP TABLE unexpected_quote_link');
      const drafts=await applyMigrations(session,{list:MIGRATIONS.slice(0,43)});
      assert.deepEqual(drafts.applied.map(entry=>entry.version),[43]);
      const boardId=randomUUID(),firstStage=randomUUID(),secondStage=randomUUID();
      await session.query("INSERT INTO pipelines(tenant_id,pipeline_id,name) VALUES($1,$2,'Existing board')",[activeTenant,boardId]);
      await session.query("INSERT INTO pipeline_stages(tenant_id,pipeline_id,stage_id,name,kind,position,probability) VALUES($1,$2,$3,'One','open',1,10),($1,$2,$4,'Two','open',2,50)",[activeTenant,boardId,firstStage,secondStage]);
      const stages=async()=>(await session.query('SELECT * FROM pipeline_stages WHERE tenant_id=$1 AND pipeline_id=$2 ORDER BY position',[activeTenant,boardId])).rows;
      const v43=await stages();
      assert.equal(v43.length,2);
      await session.query('CREATE TABLE unexpected_stage_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      await session.query('DROP TABLE unexpected_stage_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,44)})).applied.map(entry=>entry.version),[44]);
      await session.query('CREATE TABLE unexpected_target_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.sales_team_targets') AS targets")).rows[0].targets,null);
      await session.query('DROP TABLE unexpected_target_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,45)})).applied.map(entry=>entry.version),[45]);
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,46)})).applied.map(entry=>entry.version),[46]);
      await session.query('CREATE TABLE unexpected_import_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.fundraising_gift_imports') AS imports")).rows[0].imports,null);
      await session.query('DROP TABLE unexpected_import_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,47)})).applied.map(entry=>entry.version),[47]);
      await session.query('CREATE TABLE unexpected_recognition_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.fundraising_recognition_events') AS history")).rows[0].history,null);
      await session.query('DROP TABLE unexpected_recognition_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,48)})).applied.map(entry=>entry.version),[48]);
      await session.query('CREATE TABLE unexpected_evidence_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.grant_evidence_files') AS files")).rows[0].files,null);
      await session.query('DROP TABLE unexpected_evidence_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,49)})).applied.map(entry=>entry.version),[49]);
      await session.query('CREATE TABLE unexpected_gift_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      await session.query('DROP TABLE unexpected_gift_link');
      // Reproduce a pre-50 overlap. The migration must preserve both claims until a reviewed correction.
      const donor=randomUUID(),designation=randomUUID(),pledge=randomUUID(),gift=randomUUID(),award=randomUUID(),link=randomUUID();
      await session.query('BEGIN');
      try{
       await session.query("SELECT set_config('wimblo.tenant_id',$1,true)",[activeTenant]);
       await session.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'organization','Prior foundation')",[activeTenant,donor]);
       await session.query("INSERT INTO organizations(tenant_id,party_id,legal_name) VALUES($1,$2,'Prior foundation')",[activeTenant,donor]);
       await session.query("INSERT INTO fundraising_settings(tenant_id,base_currency) VALUES($1,'USD')",[activeTenant]);
       await session.query("INSERT INTO fundraising_designations(tenant_id,designation_id,name) VALUES($1,$2,'Legacy')",[activeTenant,designation]);
       await session.query(`INSERT INTO fundraising_pledges(tenant_id,pledge_id,party_id,name,amount_cents,currency,start_date,installments,frequency,created_by_identity_id)
        VALUES($1,$2,$3,'Prior pledge',5000,'USD','2026-01-01',1,'annual',$4)`,[activeTenant,pledge,donor,actor]);
       await session.query(`INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,pledge_id,recorded_by_identity_id)
        VALUES($1,$2,$3,'2026-01-10',2000,'USD','grant','check',$4,$5)`,[activeTenant,gift,donor,pledge,actor]);
       await session.query("INSERT INTO fundraising_gift_allocations(tenant_id,gift_id,designation_id,amount_cents,currency) VALUES($1,$2,$3,2000,'USD')",[activeTenant,gift,designation]);
       await session.query(`INSERT INTO grant_applications(tenant_id,grant_id,funder_party_id,name,currency,requested_cents,application_deadline,created_by_identity_id,
        stage,submitted_on,decision_date,awarded_cents) VALUES($1,$2,$3,'Prior award','USD',5000,'2026-01-03',$4,'awarded','2026-01-01','2026-01-04',5000)`,[activeTenant,award,donor,actor]);
       await session.query(`INSERT INTO grant_gift_links(tenant_id,grant_id,link_id,gift_id,amount_cents_at_link,gift_date_at_link,currency,linked_by_identity_id)
        VALUES($1,$2,$3,$4,2000,'2026-01-10','USD',$5)`,[activeTenant,award,link,gift,actor]);
       await session.query('COMMIT');
      }catch(error){await session.query('ROLLBACK');throw error;}
      const claims=async()=>(await session.query(`SELECT to_jsonb(g) AS gift,to_jsonb(l) AS link FROM fundraising_gifts g
       JOIN grant_gift_links l USING(tenant_id,gift_id) WHERE l.tenant_id=$1 AND l.link_id=$2`,[activeTenant,link])).rows;
      const beforeRefusal=await claims();
      assert.equal(beforeRefusal.length,1);
      await assert.rejects(()=>applyMigrations(session),/Review active grant links on pledged gifts/);
      assert.deepEqual(await claims(),beforeRefusal);
      assert.deepEqual((await session.query("SELECT max(version) AS version,to_regprocedure('public.wimblo_grant_gift_snapshot_guard()') AS guard FROM wimblo_schema_migrations")).rows,[{version:49,guard:null}]);
      await session.query('BEGIN');
      try{
       await session.query("SELECT set_config('wimblo.tenant_id',$1,true)",[activeTenant]);
       await session.query("UPDATE grant_gift_links SET unlinked_at=now(),unlinked_by_identity_id=$3,unlink_reason='Reviewed overlap',version=version+1 WHERE tenant_id=$1 AND link_id=$2",[activeTenant,link,actor]);
       await session.query('COMMIT');
      }catch(error){await session.query('ROLLBACK');throw error;}
      const corrected=await claims();
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,50)})).applied.map(entry=>entry.version),[50]);
      await session.query('CREATE TABLE unexpected_event_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.event_sessions') AS entries")).rows[0].entries,null);
      await session.query('DROP TABLE unexpected_event_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,51)})).applied.map(entry=>entry.version),[51]);
      await session.query('CREATE TABLE unexpected_helper_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.event_helper_access') AS access")).rows[0].access,null);
      await session.query('DROP TABLE unexpected_helper_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,52)})).applied.map(entry=>entry.version),[52]);
      await session.query('CREATE TABLE unexpected_follow_up_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.event_follow_ups') AS links")).rows[0].links,null);
      await session.query('DROP TABLE unexpected_follow_up_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,53)})).applied.map(entry=>entry.version),[53]);
      await session.query('CREATE TABLE unexpected_sponsor_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.event_sponsorships') AS sponsors")).rows[0].sponsors,null);
      await session.query('DROP TABLE unexpected_sponsor_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,54)})).applied.map(entry=>entry.version),[54]);
      await session.query('CREATE TABLE unexpected_volunteer_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.volunteer_opportunities') AS schedules")).rows[0].schedules,null);
      await session.query('DROP TABLE unexpected_volunteer_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,55)})).applied.map(entry=>entry.version),[55]);
      await session.query('CREATE TABLE unexpected_volunteer_hours_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.volunteer_hour_events') AS hours")).rows[0].hours,null);
      await session.query('DROP TABLE unexpected_volunteer_hours_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,56)})).applied.map(entry=>entry.version),[56]);
      await session.query('CREATE TABLE unexpected_volunteer_access_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.volunteer_self_access') AS access")).rows[0].access,null);
      await session.query('DROP TABLE unexpected_volunteer_access_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,57)})).applied.map(entry=>entry.version),[57]);
      await session.query('CREATE TABLE unexpected_volunteer_reminder_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.volunteer_reminder_rules') AS rules")).rows[0].rules,null);
      await session.query('DROP TABLE unexpected_volunteer_reminder_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,58)})).applied.map(entry=>entry.version),[58]);
      await session.query('CREATE TABLE unexpected_marketing_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.marketing_contact_events') AS decisions")).rows[0].decisions,null);
      await session.query('DROP TABLE unexpected_marketing_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,59)})).applied.map(entry=>entry.version),[59]);
      await session.query('CREATE TABLE unexpected_marketing_definition_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.marketing_audiences') AS definitions")).rows[0].definitions,null);
      await session.query('DROP TABLE unexpected_marketing_definition_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,60)})).applied.map(entry=>entry.version),[60]);
      await session.query('CREATE TABLE unexpected_marketing_campaign_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.marketing_campaigns') AS campaigns")).rows[0].campaigns,null);
      await session.query('DROP TABLE unexpected_marketing_campaign_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,61)})).applied.map(entry=>entry.version),[61]);
      await session.query('CREATE TABLE unexpected_marketing_run_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.marketing_test_runs') AS runs")).rows[0].runs,null);
      await session.query('DROP TABLE unexpected_marketing_run_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,62)})).applied.map(entry=>entry.version),[62]);
      await session.query('CREATE TABLE unexpected_program_membership_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.membership_terms') AS terms")).rows[0].terms,null);
      await session.query('DROP TABLE unexpected_program_membership_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,63)})).applied.map(entry=>entry.version),[63]);
      await session.query('CREATE TABLE unexpected_member_access_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.membership_access_events') AS grants")).rows[0].grants,null);
      await session.query('DROP TABLE unexpected_member_access_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,64)})).applied.map(entry=>entry.version),[64]);
      await session.query('CREATE TABLE unexpected_dues_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.membership_dues') AS dues")).rows[0].dues,null);
      await session.query('DROP TABLE unexpected_dues_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,65)})).applied.map(entry=>entry.version),[65]);
      await session.query('CREATE TABLE unexpected_service_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.service_cases') AS cases")).rows[0].cases,null);
      await session.query('DROP TABLE unexpected_service_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,66)})).applied.map(entry=>entry.version),[66]);
      const legacyService={tenantId:activeTenant,actor,queueId:randomUUID(),name:'Legacy intake',legacy:true};
      const legacyCase={...legacyService,caseId:randomUUID(),partyId:randomUUID()};
      await session.query('BEGIN');
      try{
       await session.query("SELECT set_config('wimblo.tenant_id',$1,true)",[activeTenant]);
       await session.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Legacy inquiry')",[activeTenant,legacyCase.partyId]);
       await session.query("INSERT INTO people(tenant_id,party_id,first_name,last_name) VALUES($1,$2,'Legacy','Inquiry')",[activeTenant,legacyCase.partyId]);
       await recordServiceRevision(session,legacyService);
       await recordServiceRevision(session,legacyCase);
       await session.query('COMMIT');
      }catch(error){await session.query('ROLLBACK');throw error;}
      await session.query('CREATE TABLE unexpected_deadline_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT count(*)::int AS n FROM pg_attribute WHERE attrelid='public.service_cases'::regclass AND attname IN ('due_at','escalated')")).rows[0].n,0);
      await session.query('DROP TABLE unexpected_deadline_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,67)})).applied.map(entry=>entry.version),[67]);
      await session.query('CREATE TABLE unexpected_service_task_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.service_case_tasks') AS links")).rows[0].links,null);
      await session.query('DROP TABLE unexpected_service_task_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,68)})).applied.map(entry=>entry.version),[68]);
      await session.query('CREATE TABLE unexpected_payment_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.payment_intents') AS links")).rows[0].links,null);
      await session.query('DROP TABLE unexpected_payment_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,69)})).applied.map(entry=>entry.version),[69]);
      const legacyPayment={tenantId:activeTenant,actor,partyId:legacyCase.partyId,intentId:randomUUID()};
      await session.query('BEGIN');
      try{
       await session.query("SELECT set_config('wimblo.tenant_id',$1,true)",[activeTenant]);
       await recordPaymentRevision(session,legacyPayment);
       await recordPaymentRevision(session,{...legacyPayment,version:2,status:'simulated'});
       await session.query('COMMIT');
      }catch(error){await session.query('ROLLBACK');throw error;}
      const existingPayment=async()=> (await session.query(`SELECT to_jsonb(i) AS revision,to_jsonb(r) AS request,to_jsonb(e) AS event
       FROM payment_intents i JOIN payment_requests r USING(tenant_id,request_id)
       LEFT JOIN payment_events e ON e.tenant_id=i.tenant_id AND e.intent_id=i.intent_id AND e.intent_version=i.version
       WHERE i.tenant_id=$1 AND i.intent_id=$2 ORDER BY i.version`,[activeTenant,legacyPayment.intentId])).rows;
      const v69=await existingPayment();
      assert.equal(v69.length,2);
      assert.equal(v69[1].event.type,'capture');
      await session.query('CREATE TABLE unexpected_adjustment_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid='public.payment_events'::regclass AND conname='payment_event_revision'")).rows[0].n,0);
      await session.query('DROP TABLE unexpected_adjustment_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,70)})).applied.map(entry=>entry.version),[70]);
      assert.deepEqual(await existingPayment(),v69);
      await session.query('CREATE TABLE unexpected_settlement_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.payment_settlements') AS settlements")).rows[0].settlements,null);
      await session.query('DROP TABLE unexpected_settlement_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,71)})).applied.map(entry=>entry.version),[71]);
      await session.query('CREATE TABLE unexpected_source_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.payment_source_events') AS links")).rows[0].links,null);
      await session.query('DROP TABLE unexpected_source_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,72)})).applied.map(entry=>entry.version),[72]);
      await session.query('CREATE TABLE unexpected_intelligence_link(tenant_id uuid,party_id uuid,FOREIGN KEY(tenant_id,party_id) REFERENCES parties(tenant_id,party_id))');
      await assert.rejects(()=>applyMigrations(session),/Resolve schema drift/);
      assert.equal((await session.query("SELECT to_regclass('public.intelligence_policy_events') AS policy")).rows[0].policy,null);
      await session.query('DROP TABLE unexpected_intelligence_link');
      assert.deepEqual((await applyMigrations(session,{list:MIGRATIONS.slice(0,73)})).applied.map(entry=>entry.version),[73]);
      assert.deepEqual((await applyMigrations(session)).applied.map(entry=>entry.version),[74,75,76,77,78,79,80,81,82,83,84,85,86,87,88,89,90,91,92,93,94,95,96,97,98,99,100,101,102,103,104,105,106,107,108,109,110,111,112,113,114,115]);
      assert.equal((await session.query('SELECT count(*)::int AS n FROM intelligence_policy_events')).rows[0].n,0);
      assert.deepEqual(await existingPayment(),v69);
      const oldCase=await session.query('SELECT version,action,status,due_at,escalated FROM service_cases WHERE tenant_id=$1 AND case_id=$2',[activeTenant,legacyCase.caseId]);
      assert.deepEqual(oldCase.rows,[{version:1,action:'create',status:'open',due_at:null,escalated:false}]);
      assert.deepEqual(await claims(),corrected);
      assert.equal((await session.query('SELECT currency_scale FROM sales_products WHERE product_id=$1',[itemId])).rows[0].currency_scale,null);
      assert.deepEqual(await stages(),v43);
      await session.query('UPDATE pipeline_stages SET position=3-position,version=version+1 WHERE tenant_id=$1 AND pipeline_id=$2',[activeTenant,boardId]);
      assert.deepEqual((await stages()).map(row=>row.stage_id),[secondStage,firstStage]);
      await assert.rejects(()=>session.query('UPDATE pipeline_stages SET position=1 WHERE tenant_id=$1 AND pipeline_id=$2',[activeTenant,boardId]),{code:'PERSISTENCE_CONFLICT',message:/pipeline_stages_tenant_id_pipeline_id_position_key/});
      assert.deepEqual((await stages()).map(row=>row.stage_id),[secondStage,firstStage]);
      assert.deepEqual((await product()).rows,v42);
      assert.deepEqual((await mappings()).rows,v41);
      assert.equal((await session.query('SELECT count(*)::int AS count FROM public.sales_quote_drafts')).rows[0].count,0);
      const inventory=await session.query('SELECT public.wimblo_crm_merge_inventory_ok() AS valid');
      assert.equal(inventory.rows[0].valid,true);
    });
    assert.equal(SCHEMA_VERSION,115);
    const lifecycle=await fixture.owner.withAdminSession(session=>session.query('SELECT status,lifecycle_version FROM tenants WHERE tenant_id=$1',[closedTenant]));
    assert.deepEqual(lifecycle.rows[0],{status:'closed',lifecycle_version:2});
    const backfill=await fixture.owner.withAdminSession(session=>session.query('SELECT subject_type,party_id::text FROM crm_subjects WHERE tenant_id=$1 AND subject_id=$2',[activeTenant,partyId]));
    assert.deepEqual(backfill.rows[0],{subject_type:'party',party_id:partyId});

    for(const sql of applicationRoleGrants(fixture.tenantRole))await fixture.owner.withAdminSession(session=>session.query(sql));
    for(const sql of controlPlaneRoleGrants(fixture.controlRole))await fixture.owner.withAdminSession(session=>session.query(sql));
    const tenantPool=fixture.makeTenantPool(),controlPool=fixture.makeControlPool();
    const certified=await certifyProductionPools({tenantPool,controlPool});
    assert.equal(certified.schemaVersion,115);
    for(const table of ['marketing_contact_events','marketing_requests','marketing_audiences','marketing_templates','marketing_campaigns','marketing_recipients','marketing_test_runs','marketing_test_events',
     'membership_requests','membership_plans','membership_terms','membership_access_events','membership_renewal_requests','membership_dues',
     'service_requests','service_queues','service_cases','service_case_tasks',
     'payment_requests','payment_intents','payment_events','payment_settlements','payment_postings','payment_source_events','payment_offline_events','event_registration_credits','event_gift_links',
     'intelligence_requests','intelligence_policy_events']){
     const rights=await tenantPool.withTenantSession(activeTenant,s=>s.query(`SELECT
       has_table_privilege($1,'SELECT') AS can_read,has_table_privilege($1,'INSERT') AS can_insert,
       has_any_column_privilege($1,'UPDATE') AS can_edit,has_table_privilege($1,'DELETE') AS can_delete,
       has_table_privilege($1,'TRUNCATE') AS can_clear`,[table]));
     assert.deepEqual(rights.rows,[{can_read:true,can_insert:true,can_edit:false,can_delete:false,can_clear:false}]);
    }
    const volunteerRights=await tenantPool.withTenantSession(activeTenant,s=>s.query(`SELECT
      has_column_privilege('volunteer_opportunities','closed_at','UPDATE') AS can_close,
      has_column_privilege('volunteer_opportunities','location','UPDATE') AS can_move,
      has_any_column_privilege('volunteer_shifts','UPDATE') AS can_edit_shift,
      has_column_privilege('volunteer_signups','status','UPDATE') AS can_promote,
      has_column_privilege('volunteer_signups','party_id','UPDATE') AS can_reassign,
      has_column_privilege('volunteer_signups','queue_number','UPDATE') AS can_reorder,
      has_table_privilege('volunteer_signups','DELETE') AS can_delete,
      has_table_privilege('volunteer_activities','TRUNCATE') AS can_clear,
      has_any_column_privilege('volunteer_hour_events','UPDATE') AS can_edit_hours,
      has_table_privilege('volunteer_hour_events','DELETE') AS can_delete_hours,
      has_table_privilege('volunteer_hour_events','TRUNCATE') AS can_clear_hours,
      has_any_column_privilege('volunteer_self_access','UPDATE') AS can_edit_access,
      has_table_privilege('volunteer_self_access','DELETE') AS can_delete_access,
      has_table_privilege('volunteer_self_access','TRUNCATE') AS can_clear_access,
      has_any_column_privilege('volunteer_reminder_rules','UPDATE') AS can_edit_rules,
      has_table_privilege('volunteer_reminder_rules','DELETE') AS can_delete_rules,
      has_table_privilege('volunteer_reminder_rules','TRUNCATE') AS can_clear_rules,
      has_any_column_privilege('volunteer_reminder_preferences','UPDATE') AS can_edit_consent,
      has_table_privilege('volunteer_reminder_preferences','DELETE') AS can_delete_consent,
      has_table_privilege('volunteer_reminder_preferences','TRUNCATE') AS can_clear_consent,
      has_any_column_privilege('volunteer_requests','UPDATE') AS can_rewrite`));
    assert.deepEqual(volunteerRights.rows,[{can_close:true,can_move:false,can_edit_shift:false,can_promote:true,
      can_reassign:false,can_reorder:false,can_delete:false,can_clear:false,can_edit_hours:false,can_delete_hours:false,can_clear_hours:false,
      can_edit_access:false,can_delete_access:false,can_clear_access:false,can_edit_rules:false,can_delete_rules:false,can_clear_rules:false,
      can_edit_consent:false,can_delete_consent:false,can_clear_consent:false,can_rewrite:false}]);
    const eventRights=await tenantPool.withTenantSession(activeTenant,s=>s.query(`SELECT
      has_any_column_privilege('event_sponsorships','UPDATE') AS can_edit_sponsor,
      has_any_column_privilege('event_sponsorship_actions','UPDATE') AS can_edit_claims,
      has_table_privilege('event_sponsorship_actions','DELETE') AS can_delete_claims,
      has_any_column_privilege('event_follow_ups','UPDATE') AS can_edit_link,
      has_table_privilege('event_follow_ups','DELETE') AS can_delete_link,
      has_table_privilege('event_follow_ups','TRUNCATE') AS can_clear_links,
      has_any_column_privilege('event_helper_access','UPDATE') AS can_change_grants,
      has_table_privilege('event_helper_access','DELETE') AS can_erase_grants,
      has_column_privilege('event_registrations','status','UPDATE') AS can_promote,
      has_column_privilege('event_registrations','party_id','UPDATE') AS can_reassign,
      has_column_privilege('event_sessions','capacity','UPDATE') AS can_resize,
      has_any_column_privilege('event_requests','UPDATE') AS can_rewrite,
      has_table_privilege('event_activities','DELETE') AS can_delete,
      has_table_privilege('event_ticket_types','TRUNCATE') AS can_erase`));
    assert.deepEqual(eventRights.rows,[{can_edit_sponsor:false,can_edit_claims:false,can_delete_claims:false,can_edit_link:false,can_delete_link:false,can_clear_links:false,can_change_grants:false,can_erase_grants:false,can_promote:true,can_reassign:false,can_resize:false,can_rewrite:false,can_delete:false,can_erase:false}]);
    const importRights=await tenantPool.withTenantSession(activeTenant,s=>s.query(`SELECT
      has_table_privilege('fundraising_gift_imports','SELECT') AS can_read,
      has_table_privilege('fundraising_gift_imports','INSERT') AS can_insert,
      has_any_column_privilege('fundraising_gift_imports','UPDATE') AS can_change,
      has_table_privilege('fundraising_gift_imports','DELETE') AS can_delete,
      has_table_privilege('fundraising_gift_imports','TRUNCATE') AS can_truncate`));
    assert.deepEqual(importRights.rows,[{can_read:true,can_insert:true,can_change:false,can_delete:false,can_truncate:false}]);
    const draftRights=await tenantPool.withTenantSession(activeTenant,s=>s.query(`SELECT
      has_table_privilege('sales_quote_drafts','SELECT') AS can_read,
      has_table_privilege('sales_quote_drafts','INSERT') AS can_insert,
      has_any_column_privilege('sales_quote_drafts','UPDATE') AS can_change,
      has_table_privilege('sales_quote_drafts','DELETE') AS can_delete,
      has_table_privilege('sales_quote_drafts','TRUNCATE') AS can_truncate`));
    assert.deepEqual(draftRights.rows,[{can_read:true,can_insert:true,can_change:false,can_delete:false,can_truncate:false}]);
    const catalogRights=await tenantPool.withTenantSession(activeTenant,s=>s.query(`SELECT
      has_table_privilege('sales_products','INSERT') AS can_insert,
      has_column_privilege('sales_products','unit_price_cents','UPDATE') AS can_reprice,
      has_column_privilege('sales_products','sku','UPDATE') AS can_resku,
      has_column_privilege('sales_products','created_by','UPDATE') AS can_reassign,
      has_table_privilege('sales_products','DELETE') AS can_delete`));
    assert.deepEqual(catalogRights.rows,[{can_insert:true,can_reprice:true,can_resku:false,can_reassign:false,can_delete:false}]);
    // UUID matching in report filters and job subjects is case-insensitive.
    const probes=[
      ["INSERT INTO crm_saved_reports(tenant_id,report_id,name,dataset,definition,owner_identity_id) VALUES($1,$2,'Party filter','gifts',$3::jsonb,$4)",
        [activeTenant,randomUUID(),JSON.stringify({filters:{partyId:partyId.toUpperCase()}}),actor]],
      ["INSERT INTO wimblo_platform.durable_jobs(tenant_id,job_id,queue,kind,idempotency_key,payload,state) VALUES($1,$2,'default','boundary.job','upper-party',$3::jsonb,'dead_lettered')",
        [activeTenant,randomUUID(),JSON.stringify({subjectId:partyId.toUpperCase()})]]
    ];
    for(const [sql,args] of probes)await assert.rejects(()=>tenantPool.withTransaction(activeTenant,async session=>{
      await session.query(sql,args);
      await session.query('SELECT public.wimblo_crm_import_assert_party_reversible($1,$2)',[activeTenant,partyId]);
    }),error=>error.detail?.pgCode==='23514'&&/dependent records/.test(error.message));
    // An old mapping is not proof of reversal. Even a direct runtime write must
    // prove an immutable receipt and matching audit events in the same transaction.
    await assert.rejects(()=>tenantPool.withTransaction(activeTenant,async session=>{
      const result=await session.query("UPDATE parties SET status='inactive',import_retired_at=now(),version=version+1 WHERE tenant_id=$1 AND party_id=$2",[activeTenant,partyId]);
      assert.equal(result.rowCount,1);
      await session.query('SET CONSTRAINTS ALL IMMEDIATE');
    }),error=>error.detail?.pgCode==='23514'&&/matching reversal receipt/.test(error.message));

    await t.test('cancelled event history blocks both merge directions and import retirement',async()=>{
      const modules=createModuleService({tenantPool});
      for(const code of ['core','events'])await modules.enable({tenantId:activeTenant,code,expectedVersion:0,
       actorIdentityId:actor,reason:'Test cancelled registration history'});
      const run=fn=>tenantPool.withTransaction(activeTenant,async s=>{
       await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
       return fn(s);
      });
      // An import mapping alone excludes merging. Use an unmapped pair for merge
      // checks and the upgrade's mapped person for the separate retirement check.
      const participant=randomUUID(),other=randomUUID(),eventId=randomUUID(),ticket=randomUUID();
      await run(async s=>{
       for(const id of [participant,other]){
        await s.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Local attendee')",[activeTenant,id]);
        await s.query("INSERT INTO people(tenant_id,party_id,first_name,last_name) VALUES($1,$2,'Local','Attendee')",[activeTenant,id]);
        await s.query("INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,party_id) VALUES($1,$2,'party',$2)",[activeTenant,id]);
       }
       await s.query(`INSERT INTO event_sessions(tenant_id,event_id,name,location,starts_at,ends_at,capacity,created_by_identity_id)
        VALUES($1,$2,'History check','Room 2','2027-02-01T10:00:00Z','2027-02-01T11:00:00Z',2,$3)`,[activeTenant,eventId,actor]);
       await s.query("INSERT INTO event_ticket_types(tenant_id,event_id,ticket_type_id,name,capacity) VALUES($1,$2,$3,'General',2)",[activeTenant,eventId,ticket]);
      });
      const review=pair=>run(async s=>(await s.query('SELECT public.wimblo_crm_merge_review($1,$2) AS review',pair)).rows[0].review);
      const reversible=()=>run(s=>s.query('SELECT public.wimblo_crm_import_assert_party_reversible($1,$2)',[activeTenant,partyId]));
      const directions=[[participant,other],[other,participant]],before=[];
      for(const pair of directions){
       const result=await review(pair);
       assert.equal(result.eligible,true);
       before.push(result);
      }
      await reversible();
      await run(async s=>{
       for(const [id,position] of [[participant,1],[partyId,2]]){
        await s.query(`INSERT INTO event_registrations(tenant_id,event_id,registration_id,ticket_type_id,party_id,status,queue_number)
         VALUES($1,$2,$3,$4,$5,'confirmed',$6)`,[activeTenant,eventId,randomUUID(),ticket,id,position]);
       }
       const cancelled=await s.query(`UPDATE event_registrations SET status='cancelled',version=version+1,
        cancelled_at=now(),cancel_reason='Schedule conflict' WHERE tenant_id=$1 AND event_id=$2`,[activeTenant,eventId]);
       assert.equal(cancelled.rowCount,2);
      });
      for(const [index,pair] of directions.entries()){
       const current=await review(pair);
       assert.equal(current.inventory_ok,true);
       assert.equal(current.eligible,false);
       await assert.rejects(()=>run(s=>s.query(
        'SELECT public.wimblo_crm_merge_commit($1,$2::jsonb,$3,$4,$5,$6)',
        [randomUUID(),JSON.stringify(before[index]),'Previously eligible pair',randomUUID(),'a'.repeat(64),'b'.repeat(64)])),
        error=>error.detail?.pgCode==='23505'&&/Merge review changed/.test(error.message));
      }
      const blocked=error=>error.detail?.pgCode==='23514'&&/dependent records/.test(error.message);
      await assert.rejects(reversible,blocked);
      await assert.rejects(()=>run(s=>s.query(`UPDATE parties SET status='inactive',import_retired_at=now(),version=version+1
       WHERE tenant_id=$1 AND party_id=$2`,[activeTenant,partyId])),blocked);
      const kept=await run(s=>s.query(`SELECT count(*)::int AS retained FROM event_registrations r JOIN parties p USING(tenant_id,party_id)
       WHERE r.tenant_id=$1 AND r.event_id=$2 AND r.status='cancelled' AND p.status='active' AND p.import_retired_at IS NULL`,[activeTenant,eventId]));
      assert.equal(kept.rows[0].retained,2);
    });
    await t.test('sponsorship alone blocks both organization merge directions and retirement of a mapped sponsor',async()=>{
      await createModuleService({tenantPool}).enable({tenantId:activeTenant,code:'fundraising',expectedVersion:0,
       actorIdentityId:actor,reason:'Test sponsor history'});
      const run=fn=>tenantPool.withTransaction(activeTenant,async s=>{
       await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
       return fn(s);
      });
      const sponsor=randomUUID(),other=randomUUID(),mapped=randomUUID(),batch=randomUUID(),eventId=randomUUID();
      await run(async s=>{
       for(const id of [sponsor,other,mapped]){
        await s.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'organization','Local sponsor')",[activeTenant,id]);
        await s.query("INSERT INTO organizations(tenant_id,party_id,legal_name) VALUES($1,$2,'Local sponsor')",[activeTenant,id]);
        await s.query("INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,party_id) VALUES($1,$2,'party',$2)",[activeTenant,id]);
       }
       await s.query(`INSERT INTO crm_import_batches(tenant_id,batch_id,idempotency_key,source_system,entity_type,source_sha256,mapping_sha256,preview_sha256,
        byte_count,row_count,valid_count,invalid_count,inserted_count,status,actor_identity_id,expires_at,committed_at)
        VALUES($1,$2,'org-import','legacy','organizations',repeat('b',64),repeat('c',64),repeat('d',64),12,1,1,0,1,'committed',$3,now()+interval '1 day',now())`,[activeTenant,batch,actor]);
       await s.query(`INSERT INTO crm_import_source_mappings(tenant_id,source_system,entity_type,external_key,target_subject_id,source_row_hash,target_version,last_batch_id)
        VALUES($1,'legacy','organizations','sponsor',$2,repeat('a',64),1,$3)`,[activeTenant,mapped,batch]);
       await s.query(`INSERT INTO event_sessions(tenant_id,event_id,name,location,starts_at,ends_at,capacity,created_by_identity_id)
        VALUES($1,$2,'Sponsor check','Room 3','2027-02-01T10:00:00Z','2027-02-01T11:00:00Z',2,$3)`,[activeTenant,eventId,actor]);
      });
      const directions=[[sponsor,other],[other,sponsor]],prior=[];
      const review=pair=>run(async s=>(await s.query('SELECT public.wimblo_crm_merge_review($1,$2) AS review',pair)).rows[0].review);
      const reversible=()=>run(s=>s.query('SELECT public.wimblo_crm_import_assert_party_reversible($1,$2)',[activeTenant,mapped]));
      for(const pair of directions){
       prior.push(await review(pair));
       assert.equal(prior.at(-1).eligible,true);
      }
      await reversible();
      for(const id of [sponsor,mapped])await run(async s=>{
       const requestId=randomUUID(),sponsorshipId=randomUUID();
       await s.query(`INSERT INTO event_sponsorships(tenant_id,event_id,sponsorship_id,party_id,title,amount_cents,currency,benefits,actor_identity_id,request_id)
         VALUES($1,$2,$3,$4,'Booth',5000,'USD','["Logo"]',$5,$6)`,[activeTenant,eventId,sponsorshipId,id,actor,requestId]);
       await s.query(`INSERT INTO event_requests(tenant_id,request_id,actor_identity_id,request_sha256,result)
         VALUES($1,$2,$3,repeat('b',64),$4::jsonb)`,[activeTenant,requestId,actor,JSON.stringify({requestId,sponsorshipId,version:1,replayed:false})]);
      });
      for(const [index,pair] of directions.entries()){
       assert.equal((await review(pair)).eligible,false);
       await assert.rejects(()=>run(s=>s.query('SELECT public.wimblo_crm_merge_commit($1,$2::jsonb,$3,$4,$5,$6)',
        [randomUUID(),JSON.stringify(prior[index]),'Previously eligible sponsor',randomUUID(),'a'.repeat(64),'b'.repeat(64)])),
        error=>error.detail?.pgCode==='23505'&&/Merge review changed/.test(error.message));
      }
      const blocked=error=>error.detail?.pgCode==='23514'&&/dependent records/.test(error.message);
      await assert.rejects(reversible,blocked);
      await assert.rejects(()=>run(s=>s.query(`UPDATE parties SET status='inactive',import_retired_at=now(),version=version+1
       WHERE tenant_id=$1 AND party_id=$2`,[activeTenant,mapped])),blocked);
    });
    await t.test('cancelled payment intents prevent merges in either direction and import retirement',async()=>{
      await createModuleService({tenantPool}).enable({tenantId:activeTenant,code:'payments',expectedVersion:0,
       actorIdentityId:actor,reason:'Local payment records'});
      const run=fn=>tenantPool.withTransaction(activeTenant,async s=>{
       await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
       return fn(s);
      });
      const member=randomUUID(),other=randomUUID(),mapped=randomUUID(),batch=randomUUID();
      await run(async s=>{
       for(const id of [member,other,mapped]){
        await s.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Local member')",[activeTenant,id]);
        await s.query("INSERT INTO people(tenant_id,party_id,first_name,last_name) VALUES($1,$2,'Local','Member')",[activeTenant,id]);
        await s.query("INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,party_id) VALUES($1,$2,'party',$2)",[activeTenant,id]);
       }
       await s.query(`INSERT INTO crm_import_batches(tenant_id,batch_id,idempotency_key,source_system,entity_type,source_sha256,mapping_sha256,preview_sha256,
        byte_count,row_count,valid_count,invalid_count,inserted_count,status,actor_identity_id,expires_at,committed_at)
        VALUES($1,$2,'payment-intent-import','legacy','people',repeat('e',64),repeat('f',64),repeat('a',64),12,1,1,0,1,'committed',$3,now()+interval '1 day',now())`,[activeTenant,batch,actor]);
       await s.query(`INSERT INTO crm_import_source_mappings(tenant_id,source_system,entity_type,external_key,target_subject_id,source_row_hash,target_version,last_batch_id)
        VALUES($1,'legacy','people','payment-intent',$2,repeat('e',64),1,$3)`,[activeTenant,mapped,batch]);
      });
      const directions=[[member,other],[other,member]],prior=[];
      const review=pair=>run(async s=>(await s.query('SELECT public.wimblo_crm_merge_review($1,$2) AS review',pair)).rows[0].review);
      const reversible=()=>run(s=>s.query('SELECT public.wimblo_crm_import_assert_party_reversible($1,$2)',[activeTenant,mapped]));
      for(const pair of directions){
       prior.push(await review(pair));
       assert.equal(prior.at(-1).eligible,true);
      }
      await reversible();
      await run(async s=>{
       for(const partyId of [member,mapped]){
        const row={tenantId:activeTenant,actor,intentId:randomUUID(),partyId};
        await recordPaymentRevision(s,row);
        await recordPaymentRevision(s,{...row,version:2,status:'cancelled'});
       }
      });
      // Even a session whose role cannot read the payment history must
      // respect the dependency before retiring an imported party.
      await assert.rejects(()=>run(async s=>{
       await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[randomUUID()]);
       assert.equal((await s.query("SELECT 1 FROM payment_intents WHERE party_id=$1",[mapped])).rowCount,0);
       await s.query('SELECT public.wimblo_crm_import_assert_party_reversible($1,$2)',[activeTenant,mapped]);
      }),error=>error.detail?.pgCode==='23514'&&/dependent records/.test(error.message));
      for(const [index,pair] of directions.entries()){
       assert.equal((await review(pair)).eligible,false);
       await assert.rejects(()=>run(s=>s.query('SELECT public.wimblo_crm_merge_commit($1,$2::jsonb,$3,$4,$5,$6)',
        [randomUUID(),JSON.stringify(prior[index]),'Previously eligible member',randomUUID(),'a'.repeat(64),'b'.repeat(64)])),
        error=>error.detail?.pgCode==='23505'&&/Merge review changed/.test(error.message));
      }
      const blocked=error=>error.detail?.pgCode==='23514'&&/dependent records/.test(error.message);
      await assert.rejects(reversible,blocked);
      await assert.rejects(()=>run(s=>s.query(`UPDATE parties SET status='inactive',import_retired_at=now(),version=version+1
       WHERE tenant_id=$1 AND party_id=$2`,[activeTenant,mapped])),blocked);
    });
    await t.test('closed service cases prevent merges in either direction and import retirement',async()=>{
      await createModuleService({tenantPool}).enable({tenantId:activeTenant,code:'service',expectedVersion:0,
       actorIdentityId:actor,reason:'Local service records'});
      const run=fn=>tenantPool.withTransaction(activeTenant,async s=>{
       await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
       return fn(s);
      });
      const member=randomUUID(),other=randomUUID(),mapped=randomUUID(),batch=randomUUID();
      await run(async s=>{
       for(const id of [member,other,mapped]){
        await s.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Local member')",[activeTenant,id]);
        await s.query("INSERT INTO people(tenant_id,party_id,first_name,last_name) VALUES($1,$2,'Local','Member')",[activeTenant,id]);
        await s.query("INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,party_id) VALUES($1,$2,'party',$2)",[activeTenant,id]);
       }
       await s.query(`INSERT INTO crm_import_batches(tenant_id,batch_id,idempotency_key,source_system,entity_type,source_sha256,mapping_sha256,preview_sha256,
        byte_count,row_count,valid_count,invalid_count,inserted_count,status,actor_identity_id,expires_at,committed_at)
        VALUES($1,$2,'service-case-import','legacy','people',repeat('e',64),repeat('f',64),repeat('a',64),12,1,1,0,1,'committed',$3,now()+interval '1 day',now())`,[activeTenant,batch,actor]);
       await s.query(`INSERT INTO crm_import_source_mappings(tenant_id,source_system,entity_type,external_key,target_subject_id,source_row_hash,target_version,last_batch_id)
        VALUES($1,'legacy','people','service-case',$2,repeat('e',64),1,$3)`,[activeTenant,mapped,batch]);
      });
      const directions=[[member,other],[other,member]],prior=[];
      const review=pair=>run(async s=>(await s.query('SELECT public.wimblo_crm_merge_review($1,$2) AS review',pair)).rows[0].review);
      const reversible=()=>run(s=>s.query('SELECT public.wimblo_crm_import_assert_party_reversible($1,$2)',[activeTenant,mapped]));
      for(const pair of directions){
       prior.push(await review(pair));
       assert.equal(prior.at(-1).eligible,true);
      }
      await reversible();
      const base={tenantId:activeTenant,actor,queueId:randomUUID()};
      await run(s=>recordServiceRevision(s,base));
      // A queue change that started earlier cannot supersede a case written
      // by a later transaction that acquired the CRM gate first.
      await tenantPool.withTenantSession(activeTenant,async s=>{
       await s.query('BEGIN');
       try{
        await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
        await run(async writer=>{
         for(const partyId of [member,mapped]){
          const row={...base,partyId,caseId:randomUUID()};
          await recordServiceRevision(writer,row);
          await recordServiceRevision(writer,{...row,version:2,action:'close',status:'closed'});
         }
        });
        await assert.rejects(()=>recordServiceRevision(s,{...base,version:2,name:'Renamed intake'}),
         error=>error.code===PERSISTENCE_CODES.CONFLICT&&/Invalid service queue revision/.test(error.message));
       }finally{await s.query('ROLLBACK');}
      });
      await run(s=>recordServiceRevision(s,{...base,version:2,name:'Renamed intake'}));
      for(const [index,pair] of directions.entries()){
       assert.equal((await review(pair)).eligible,false);
       await assert.rejects(()=>run(s=>s.query('SELECT public.wimblo_crm_merge_commit($1,$2::jsonb,$3,$4,$5,$6)',
        [randomUUID(),JSON.stringify(prior[index]),'Previously eligible member',randomUUID(),'a'.repeat(64),'b'.repeat(64)])),
        error=>error.detail?.pgCode==='23505'&&/Merge review changed/.test(error.message));
      }
      const blocked=error=>error.detail?.pgCode==='23514'&&/dependent records/.test(error.message);
      await assert.rejects(reversible,blocked);
      await assert.rejects(()=>run(s=>s.query(`UPDATE parties SET status='inactive',import_retired_at=now(),version=version+1
       WHERE tenant_id=$1 AND party_id=$2`,[activeTenant,mapped])),blocked);
      const pending={...base,partyId:other,caseId:randomUUID(),queueVersion:2};
      await run(s=>recordServiceRevision(s,pending));
      const close=s=>recordServiceRevision(s,{...pending,version:2,action:'close',status:'closed'});
      // A case transaction that began before the link cannot supersede it
      // with an earlier timestamp once another writer has committed first.
      await tenantPool.withTenantSession(activeTenant,async s=>{
       await s.query('BEGIN');
       try{
        await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
        await run(async writer=>{
         const taskId=randomUUID(),requestId=randomUUID();
         await writer.query(`INSERT INTO crm_tasks(tenant_id,task_id,subject_id,title,owner_identity_id,due_at)
           VALUES($1,$2,$3,'Call back',$4,date_trunc('milliseconds',now())+interval '1 day')`,[activeTenant,taskId,other,actor]);
         await writer.query(`INSERT INTO crm_task_events(tenant_id,event_id,task_id,subject_id,action,actor_identity_id,occurred_at)
           VALUES($1,$2,$3,$4,'created',$5,now())`,[activeTenant,randomUUID(),taskId,other,actor]);
         await writer.query(`INSERT INTO service_case_tasks(tenant_id,case_id,case_version,task_id,actor_identity_id,request_id)
           VALUES($1,$2,1,$3,$4,$5)`,[activeTenant,pending.caseId,taskId,actor,requestId]);
         const result={requestId,caseId:pending.caseId,taskId,version:1,replayed:false};
         await writer.query(`INSERT INTO service_requests(tenant_id,request_id,actor_identity_id,request_sha256,result)
           VALUES($1,$2,$3,repeat('f',64),$4)`,[activeTenant,requestId,actor,JSON.stringify(result)]);
        });
        await assert.rejects(()=>close(s),error=>error.code===PERSISTENCE_CODES.CONFLICT&&/Service case changed/.test(error.message));
       }finally{await s.query('ROLLBACK');}
      });
      await run(close);
    });
    await t.test('cancelled program terms prevent merges in either direction and import retirement',async()=>{
      await createModuleService({tenantPool}).enable({tenantId:activeTenant,code:'membership',expectedVersion:0,
       actorIdentityId:actor,reason:'Test member history'});
      const run=fn=>tenantPool.withTransaction(activeTenant,async s=>{
       await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
       return fn(s);
      });
      const member=randomUUID(),other=randomUUID(),mapped=randomUUID(),batch=randomUUID();
      await run(async s=>{
       for(const id of [member,other,mapped]){
        await s.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Local member')",[activeTenant,id]);
        await s.query("INSERT INTO people(tenant_id,party_id,first_name,last_name) VALUES($1,$2,'Local','Member')",[activeTenant,id]);
        await s.query("INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,party_id) VALUES($1,$2,'party',$2)",[activeTenant,id]);
       }
       await s.query(`INSERT INTO crm_import_batches(tenant_id,batch_id,idempotency_key,source_system,entity_type,source_sha256,mapping_sha256,preview_sha256,
        byte_count,row_count,valid_count,invalid_count,inserted_count,status,actor_identity_id,expires_at,committed_at)
        VALUES($1,$2,'program-member-import','legacy','people',repeat('e',64),repeat('f',64),repeat('a',64),12,1,1,0,1,'committed',$3,now()+interval '1 day',now())`,[activeTenant,batch,actor]);
       await s.query(`INSERT INTO crm_import_source_mappings(tenant_id,source_system,entity_type,external_key,target_subject_id,source_row_hash,target_version,last_batch_id)
        VALUES($1,'legacy','people','program-member',$2,repeat('e',64),1,$3)`,[activeTenant,mapped,batch]);
      });
      const directions=[[member,other],[other,member]],prior=[];
      const review=pair=>run(async s=>(await s.query('SELECT public.wimblo_crm_merge_review($1,$2) AS review',pair)).rows[0].review);
      const reversible=()=>run(s=>s.query('SELECT public.wimblo_crm_import_assert_party_reversible($1,$2)',[activeTenant,mapped]));
      for(const pair of directions){
       prior.push(await review(pair));
       assert.equal(prior.at(-1).eligible,true);
      }
      await reversible();
      await run(async s=>{
       const planId=randomUUID(),base={tenantId:activeTenant,actor,planId};
       await recordProgramRevision(s,base);
       const {rows:[interval]}=await s.query(`SELECT (now() AT TIME ZONE 'UTC')::date::text AS today`);
       for(const partyId of [member,mapped]){
        const term={...base,partyId,enrollmentId:randomUUID(),startsOn:interval.today,endsOn:interval.today};
        await recordProgramRevision(s,{...term,version:1,action:'enroll'});
        await recordProgramRevision(s,{...term,version:2,action:'cancel'});
       }
      });
      for(const [index,pair] of directions.entries()){
       assert.equal((await review(pair)).eligible,false);
       await assert.rejects(()=>run(s=>s.query('SELECT public.wimblo_crm_merge_commit($1,$2::jsonb,$3,$4,$5,$6)',
        [randomUUID(),JSON.stringify(prior[index]),'Previously eligible member',randomUUID(),'a'.repeat(64),'b'.repeat(64)])),
        error=>error.detail?.pgCode==='23505'&&/Merge review changed/.test(error.message));
      }
      const blocked=error=>error.detail?.pgCode==='23514'&&/dependent records/.test(error.message);
      await assert.rejects(reversible,blocked);
      await assert.rejects(()=>run(s=>s.query(`UPDATE parties SET status='inactive',import_retired_at=now(),version=version+1
       WHERE tenant_id=$1 AND party_id=$2`,[activeTenant,mapped])),blocked);
    });
    await t.test('an older staff or admin transaction cannot supersede newer private membership history',async()=>{
      const staff=randomUUID(),helper=randomUUID(),planId=randomUUID(),enrollmentId=randomUUID(),person=randomUUID();
      await fixture.owner.withAdminSession(async s=>{
       for(const [id,role] of [[staff,'staff'],[helper,'helper']]){
        await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Timeline test','x')",[id,id+'@example.invalid']);
        await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,$4,'active')",[randomUUID(),activeTenant,id,role]);
       }
      });
      const bind=(s,id)=>s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[id]);
      const write=(id,fn)=>tenantPool.withTransaction(activeTenant,async s=>{await bind(s,id);return fn(s);});
      const base={tenantId:activeTenant,actor,planId};
      const term={...base,partyId:person,enrollmentId,startsOn:'2000-01-01',endsOn:'9999-12-30'};
      await write(actor,async s=>{
       await s.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Timeline test')",[activeTenant,person]);
       await s.query("INSERT INTO people(tenant_id,party_id,first_name,last_name) VALUES($1,$2,'Timeline','Test')",[activeTenant,person]);
       await recordProgramRevision(s,{...base,name:'Timeline test plan'});
       await recordProgramRevision(s,{...term,action:'enroll'});
      });
      const receipt=(s,id,result)=>s.query(`INSERT INTO membership_requests(tenant_id,request_id,actor_identity_id,request_sha256,result)
       VALUES($1,$2,$3,repeat('a',64),$4)`,[activeTenant,result.requestId,id,JSON.stringify({enrollmentId,replayed:false,...result})]);
      const assess=()=>write(actor,async s=>{
       const requestId=randomUUID();
       await s.query(`INSERT INTO membership_dues(tenant_id,enrollment_id,term_version,version,enrollment_version,status,
        amount_minor,currency,currency_scale,reason,actor_identity_id,request_id)
        VALUES($1,$2,1,1,1,'assessed',1,'JPY',0,'Internal example',$3,$4)`,[activeTenant,enrollmentId,actor,requestId]);
       await receipt(s,actor,{requestId,version:1,termVersion:1,status:'assessed'});
      });
      const grant=async(s,assigned)=>{
       const requestId=randomUUID(),version=assigned?1:2;
       await s.query(`INSERT INTO membership_access_events(tenant_id,enrollment_id,identity_id,version,membership_version,
        term_version,assigned,reason,actor_identity_id,request_id)
        VALUES($1,$2,$3,$4,1,1,$5,'Timeline example',$6,$7)`,[activeTenant,enrollmentId,helper,version,assigned,actor,requestId]);
       await receipt(s,actor,{requestId,identityId:helper,version,assigned});
      };
      const request=(requested,version)=>write(helper,async s=>{
       const requestId=randomUUID();
       await s.query(`INSERT INTO membership_renewal_requests(tenant_id,enrollment_id,identity_id,assignment_version,
        term_version,version,requested,request_id) VALUES($1,$2,$3,1,1,$4,$5,$6)`,
        [activeTenant,enrollmentId,helper,version,requested,requestId]);
       await receipt(s,helper,{requestId,requestVersion:version,requested});
      });
      // Hold a transaction open before its first write, allowing the second
      // connection to take the CRM gate, write a decision and commit first.
      const race=(id,decision,change,pattern=/Membership history changed/)=>tenantPool.withTenantSession(activeTenant,async s=>{
       await s.query('BEGIN');
       try{
        await bind(s,id);
        await decision();
        if(id===staff)assert.equal((await s.query('SELECT * FROM membership_dues WHERE enrollment_id=$1',[enrollmentId])).rowCount,0);
        await assert.rejects(()=>change(s),error=>error.code===PERSISTENCE_CODES.CONFLICT&&pattern.test(error.message));
       }finally{await s.query('ROLLBACK');}
      });
      const cancel=s=>recordProgramRevision(s,{...term,actor:staff,version:2,action:'cancel'});
      await race(staff,assess,cancel);
      await race(staff,()=>write(actor,s=>grant(s,true)),cancel);
      await race(staff,()=>request(true,1),cancel);
      await race(actor,()=>request(false,2),s=>grant(s,false));
      await write(actor,s=>grant(s,false));
      await race(staff,()=>write(actor,async s=>{
       const settlementId=randomUUID();
       await recordSourcePosting(s,{tenantId:activeTenant,actor,partyId:person,settlementId,amount:1,currency:'JPY',scale:0});
       await recordSourceComparison(s,{tenantId:activeTenant,actor,settlementId,enrollmentId,termVersion:1,intentVersion:2,heldMinor:1});
      }),cancel,/Membership changed during comparison/);
      await write(staff,cancel);
    });
    await t.test('cancelled volunteer shifts prevent merges in either direction and import retirement',async()=>{
      await createModuleService({tenantPool}).enable({tenantId:activeTenant,code:'volunteer',expectedVersion:0,
       actorIdentityId:actor,reason:'Test volunteer history'});
      const run=fn=>tenantPool.withTransaction(activeTenant,async s=>{
       await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
       return fn(s);
      });
      const volunteer=randomUUID(),other=randomUUID(),mapped=randomUUID(),batch=randomUUID();
      await run(async s=>{
       for(const id of [volunteer,other,mapped]){
        await s.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Local volunteer')",[activeTenant,id]);
        await s.query("INSERT INTO people(tenant_id,party_id,first_name,last_name) VALUES($1,$2,'Local','Volunteer')",[activeTenant,id]);
        await s.query("INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,party_id) VALUES($1,$2,'party',$2)",[activeTenant,id]);
       }
       await s.query(`INSERT INTO crm_import_batches(tenant_id,batch_id,idempotency_key,source_system,entity_type,source_sha256,mapping_sha256,preview_sha256,
        byte_count,row_count,valid_count,invalid_count,inserted_count,status,actor_identity_id,expires_at,committed_at)
        VALUES($1,$2,'volunteer-import','legacy','people',repeat('e',64),repeat('f',64),repeat('a',64),12,1,1,0,1,'committed',$3,now()+interval '1 day',now())`,[activeTenant,batch,actor]);
       await s.query(`INSERT INTO crm_import_source_mappings(tenant_id,source_system,entity_type,external_key,target_subject_id,source_row_hash,target_version,last_batch_id)
        VALUES($1,'legacy','people','volunteer',$2,repeat('e',64),1,$3)`,[activeTenant,mapped,batch]);
      });
      const directions=[[volunteer,other],[other,volunteer]],prior=[];
      const review=pair=>run(async s=>(await s.query('SELECT public.wimblo_crm_merge_review($1,$2) AS review',pair)).rows[0].review);
      const reversible=()=>run(s=>s.query('SELECT public.wimblo_crm_import_assert_party_reversible($1,$2)',[activeTenant,mapped]));
      for(const pair of directions){
       prior.push(await review(pair));
       assert.equal(prior.at(-1).eligible,true);
      }
      await reversible();
      const receipt=await run(s=>seedVolunteerHistory(s,activeTenant,actor,[volunteer,mapped]));
      for(const [index,pair] of directions.entries()){
       assert.equal((await review(pair)).eligible,false);
       await assert.rejects(()=>run(s=>s.query('SELECT public.wimblo_crm_merge_commit($1,$2::jsonb,$3,$4,$5,$6)',
        [randomUUID(),JSON.stringify(prior[index]),'Previously eligible volunteer',randomUUID(),'a'.repeat(64),'b'.repeat(64)])),
        error=>error.detail?.pgCode==='23505'&&/Merge review changed/.test(error.message));
      }
      const blocked=error=>error.detail?.pgCode==='23514'&&/dependent records/.test(error.message);
      await assert.rejects(reversible,blocked);
      await assert.rejects(()=>run(s=>s.query(`UPDATE parties SET status='inactive',import_retired_at=now(),version=version+1
       WHERE tenant_id=$1 AND party_id=$2`,[activeTenant,mapped])),blocked);
      const retained=await run(s=>s.query(`SELECT status,version FROM volunteer_signups
       WHERE tenant_id=$1 AND opportunity_id=$2 ORDER BY queue_number`,[activeTenant,receipt.opportunityId]));
      assert.deepEqual(retained.rows,[{status:'cancelled',version:2},{status:'cancelled',version:3}]);
    });
    await t.test('revoked personal volunteer access protects a person without any signup from merge or import reversal',async()=>{
      const helper=randomUUID(),opportunityId=randomUUID(),personal=randomUUID(),other=randomUUID(),mapped=randomUUID(),batch=randomUUID();
      await fixture.owner.withAdminSession(async s=>{
       await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Local volunteer','x')",[helper,helper+'@example.invalid']);
       await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'helper','active')",[randomUUID(),activeTenant,helper]);
      });
      const run=fn=>tenantPool.withTransaction(activeTenant,async s=>{
       await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
       return fn(s);
      });
      await run(async s=>{
       for(const id of [personal,other,mapped]){
        await s.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Independent helper')",[activeTenant,id]);
        await s.query("INSERT INTO people(tenant_id,party_id,first_name,last_name) VALUES($1,$2,'Independent','Helper')",[activeTenant,id]);
        await s.query("INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,party_id) VALUES($1,$2,'party',$2)",[activeTenant,id]);
       }
       await s.query(`INSERT INTO crm_import_batches(tenant_id,batch_id,idempotency_key,source_system,entity_type,source_sha256,mapping_sha256,preview_sha256,
        byte_count,row_count,valid_count,invalid_count,inserted_count,status,actor_identity_id,expires_at,committed_at)
        VALUES($1,$2,'personal-access','legacy','people',repeat('d',64),repeat('e',64),repeat('b',64),12,1,1,0,1,'committed',$3,now()+interval '1 day',now())`,[activeTenant,batch,actor]);
       await s.query(`INSERT INTO crm_import_source_mappings(tenant_id,source_system,entity_type,external_key,target_subject_id,source_row_hash,target_version,last_batch_id)
        VALUES($1,'legacy','people','helper',$2,repeat('d',64),1,$3)`,[activeTenant,mapped,batch]);
       await s.query(`INSERT INTO volunteer_opportunities(tenant_id,opportunity_id,name,description,location,created_by_identity_id)
        VALUES($1,$2,'Greeting','Welcome visitors','Door',$3)`,[activeTenant,opportunityId,actor]);
       await s.query(`INSERT INTO volunteer_activities(tenant_id,opportunity_id,activity_id,actor_identity_id,action)
        VALUES($1,$2,$3,$4,'created')`,[activeTenant,opportunityId,randomUUID(),actor]);
      });
      const directions=[[personal,other],[other,personal]],prior=[];
      const review=pair=>run(async s=>(await s.query('SELECT public.wimblo_crm_merge_review($1,$2) AS review',pair)).rows[0].review);
      const reversible=()=>run(s=>s.query('SELECT public.wimblo_crm_import_assert_party_reversible($1,$2)',[activeTenant,mapped]));
      for(const pair of directions){
       prior.push(await review(pair));
       assert.equal(prior.at(-1).eligible,true);
      }
      await reversible();
      const access={tenantId:activeTenant,actor,identityId:helper,opportunityId};
      await run(async s=>{
       for(const [i,partyId] of [personal,mapped].entries()){
        await volunteerAccess(s,{...access,partyId,assigned:true,version:i*2+1});
        await volunteerAccess(s,{...access,partyId,assigned:false,version:i*2+2});
       }
      });
      for(const [index,pair] of directions.entries()){
       assert.equal((await review(pair)).eligible,false);
       await assert.rejects(()=>run(s=>s.query('SELECT public.wimblo_crm_merge_commit($1,$2::jsonb,$3,$4,$5,$6)',
        [randomUUID(),JSON.stringify(prior[index]),'Previously eligible helper',randomUUID(),'a'.repeat(64),'b'.repeat(64)])),
        error=>error.detail?.pgCode==='23505'&&/Merge review changed/.test(error.message));
      }
      const blocked=error=>error.detail?.pgCode==='23514'&&/dependent records/.test(error.message);
      await assert.rejects(reversible,blocked);
      await assert.rejects(()=>run(s=>s.query(`UPDATE parties SET status='inactive',import_retired_at=now(),version=version+1
       WHERE tenant_id=$1 AND party_id=$2`,[activeTenant,mapped])),blocked);
    });
    await t.test('marketing suppression stays with its CRM email across merge and import reversal attempts',async()=>{
      await createModuleService({tenantPool}).enable({tenantId:activeTenant,code:'marketing',expectedVersion:0,
       actorIdentityId:actor,reason:'Test permission history'});
      const run=fn=>tenantPool.withTransaction(activeTenant,async s=>{
       await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
       return fn(s);
      });
      const person=randomUUID(),other=randomUUID(),contactId=randomUUID(),batch=randomUUID();
      await run(async s=>{
       for(const id of [person,other]){
        await s.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Local recipient')",[activeTenant,id]);
        await s.query("INSERT INTO people(tenant_id,party_id,first_name,last_name) VALUES($1,$2,'Local','Recipient')",[activeTenant,id]);
        await s.query("INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,party_id) VALUES($1,$2,'party',$2)",[activeTenant,id]);
       }
      });
      const directions=[[person,other],[other,person]],prior=[];
      const review=pair=>run(async s=>(await s.query('SELECT public.wimblo_crm_merge_review($1,$2) AS review',pair)).rows[0].review);
      for(const pair of directions){
       prior.push(await review(pair));
       assert.equal(prior.at(-1).eligible,true);
      }
      await run(async s=>{
       await s.query(`INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value)
        VALUES($1,$2,$3,'email','permission@example.invalid','permission@example.invalid')`,[activeTenant,contactId,person]);
       await s.query(`INSERT INTO crm_import_batches(tenant_id,batch_id,idempotency_key,source_system,entity_type,source_sha256,mapping_sha256,preview_sha256,
        byte_count,row_count,valid_count,invalid_count,inserted_count,status,actor_identity_id,expires_at,committed_at)
        VALUES($1,$2,'marketing-contact','legacy','contacts',repeat('f',64),repeat('c',64),repeat('a',64),12,1,1,0,1,'committed',$3,now()+interval '1 day',now())`,[activeTenant,batch,actor]);
       await s.query(`INSERT INTO crm_import_source_mappings(tenant_id,source_system,entity_type,external_key,target_subject_id,source_row_hash,target_version,last_batch_id)
        VALUES($1,'legacy','contacts','permission',$2,repeat('f',64),1,$3)`,[activeTenant,contactId,batch]);
      });
      for(const [clause,value] of [['normalized_value','changed@example.invalid'],['display_value','Changed'],['party_id',other],['type','phone']]){
       await assert.rejects(()=>run(s=>s.query('UPDATE contact_points SET '+clause+'=$3 WHERE tenant_id=$1 AND contact_id=$2',
        [activeTenant,contactId,value])),error=>error.detail?.pgCode==='23514'&&/advance the contact version/.test(error.message));
      }
      await run(s=>recordMarketingDecision(s,{tenantId:activeTenant,actor,contactId,partyId:person,version:1,action:'suppress'}));
      for(const [index,pair] of directions.entries()){
       assert.equal((await review(pair)).eligible,false);
       await assert.rejects(()=>run(s=>s.query('SELECT public.wimblo_crm_merge_commit($1,$2::jsonb,$3,$4,$5,$6)',
        [randomUUID(),JSON.stringify(prior[index]),'Previously eligible recipient',randomUUID(),'a'.repeat(64),'b'.repeat(64)])),
        error=>error.detail?.pgCode==='23505'&&/Merge review changed/.test(error.message));
      }
      const blocked=error=>error.detail?.pgCode==='23514'&&/marketing history/.test(error.message);
      await assert.rejects(()=>run(s=>s.query(`UPDATE contact_points SET status='retired',import_retired_at=now(),version=version+1
       WHERE tenant_id=$1 AND contact_id=$2`,[activeTenant,contactId])),blocked);
      await assert.rejects(()=>run(s=>s.query('UPDATE contact_points SET party_id=$3,version=version+1 WHERE tenant_id=$1 AND contact_id=$2',
       [activeTenant,contactId,other])),blocked);
      const kept=await run(s=>s.query(`SELECT c.party_id,c.status,e.consent,e.suppressed FROM contact_points c
       JOIN marketing_contact_events e USING(tenant_id,contact_id,party_id) WHERE c.tenant_id=$1 AND c.contact_id=$2`,[activeTenant,contactId]));
      assert.deepEqual(kept.rows,[{party_id:person,status:'active',consent:'withdrawn',suppressed:true}]);
    });
    const state=await controlPool.withAdminSession(session=>session.query('SELECT status,lifecycle_version FROM wimblo_platform.tenant_state($1)',[closedTenant]));
    assert.deepEqual(state.rows[0],{status:'closed',lifecycle_version:2});
    const runnable=await controlPool.withAdminSession(session=>session.query('SELECT tenant_id::text FROM wimblo_platform.runnable_tenant_ids()'));
    assert.deepEqual(runnable.rows,[{tenant_id:activeTenant}]);
    const deadLetters=await controlPool.withAdminSession(session=>session.query('SELECT wimblo_platform.dead_letter_count()::int AS count'));
    assert.equal(deadLetters.rows[0].count,1);

    const membership=async(tenant,identity)=>tenantPool.withTenantSession(activeTenant,session=>session.query('SELECT wimblo_platform.active_membership($1,$2) AS active',[tenant,identity]));
    assert.equal((await membership(activeTenant,actor)).rows[0].active,true);
    assert.equal((await membership(activeTenant,inactive)).rows[0].active,false);
    assert.equal((await membership(closedTenant,crossTenantIdentity)).rows[0].active,false);
    const role=async(tenant,identity)=>tenantPool.withTenantSession(activeTenant,session=>session.query('SELECT wimblo_platform.membership_role(requested.tenant_id,$2::uuid) AS role FROM (SELECT $1::uuid AS tenant_id) AS requested',[tenant,identity]));
    assert.equal((await role(activeTenant,actor)).rows[0].role,'owner');
    assert.equal((await role(activeTenant,inactive)).rows[0].role,null,'a suspended member has no role');
    assert.equal((await role(closedTenant,crossTenantIdentity)).rows[0].role,null,'another tenant never resolves');
    await assert.rejects(()=>tenantPool.withTenantSession(activeTenant,session=>session.query('SELECT identity_id FROM wimblo_platform.memberships')),/permission denied/);

    await tenantPool.withTransaction(activeTenant,session=>session.query("INSERT INTO object_metadata(tenant_id,object_id,revision,object_key,provider,bucket,namespace,region,residency_profile,custody,content_type,size_bytes,sha256,ciphertext_sha256,encryption_algorithm,encryption_key_id,state) VALUES($1,$2,1,$3,'memory','private','crm','us-east-1','north-america','provider-managed-key','application/pdf',10,$4,$4,'AES-256-GCM','boundary','active')",[activeTenant,objectId,`tenants/${activeTenant}/crm/${objectId}`,'a'.repeat(64)]));
    const repository=createCrmRepository({tenantPool});
    const activity=await repository.createActivity({tenantId:activeTenant,subjectId:partyId,actorIdentityId:actor,activityType:'call',summary:'Boundary call'});
    assert.equal(activity.actorIdentityId,actor);
    const task=await repository.createTask({tenantId:activeTenant,taskId,subjectId:partyId,title:'Boundary task',ownerIdentityId:assignee,actorIdentityId:actor});
    assert.equal(task.ownerIdentityId,assignee);
    const note=await repository.createNote({tenantId:activeTenant,noteId,subjectId:partyId,title:'Boundary note',body:'Verified',actorIdentityId:actor});
    assert.equal(note.noteId,noteId);
    const attachment=await repository.linkAttachment({tenantId:activeTenant,subjectId:partyId,objectId,objectRevision:1,fileName:'boundary.pdf',actorIdentityId:actor});
    assert.equal(attachment.actorIdentityId,actor);
    const owned=await repository.changeSubjectOwner({tenantId:activeTenant,subjectId:partyId,newOwnerIdentityId:assignee,expectedVersion:1,actorIdentityId:actor});
    assert.equal(owned.ownerIdentityId,assignee);

    for(const operation of [
      ()=>repository.createActivity({tenantId:activeTenant,subjectId:partyId,actorIdentityId:inactive,activityType:'call',summary:'Inactive actor'}),
      ()=>repository.createTask({tenantId:activeTenant,subjectId:partyId,title:'Cross tenant owner',ownerIdentityId:crossTenantIdentity,actorIdentityId:actor}),
      ()=>repository.changeSubjectOwner({tenantId:activeTenant,subjectId:partyId,newOwnerIdentityId:inactive,expectedVersion:2,actorIdentityId:actor})
    ])await assert.rejects(operation,error=>error.code===PERSISTENCE_CODES.ISOLATION);

    await fixture.owner.withAdminSession(session=>session.query(`GRANT SELECT(identity_id) ON wimblo_platform.memberships TO ${identifier(fixture.tenantRole)}`));
    await assert.rejects(()=>certifyProductionPools({tenantPool,controlPool}),error=>{
      assert.equal(error.code,PERSISTENCE_CODES.ISOLATION);
      assert.match(error.message,/memberships/);
      return true;
    });
    await fixture.owner.withAdminSession(session=>session.query(`REVOKE SELECT(identity_id) ON wimblo_platform.memberships FROM ${identifier(fixture.tenantRole)}`));
    await fixture.owner.withAdminSession(session=>session.query(`GRANT MAINTAIN ON wimblo_platform.memberships TO ${identifier(fixture.tenantRole)}`));
    await assert.rejects(()=>certifyProductionPools({tenantPool,controlPool}),error=>{
      assert.equal(error.code,PERSISTENCE_CODES.ISOLATION);
      assert.match(error.message,/memberships/);
      return true;
    });
    await fixture.owner.withAdminSession(session=>session.query(`REVOKE MAINTAIN ON wimblo_platform.memberships FROM ${identifier(fixture.tenantRole)}`));
    await fixture.owner.withAdminSession(session=>session.query(`GRANT TRIGGER ON wimblo_platform.memberships TO ${identifier(fixture.tenantRole)}`));
    await assert.rejects(()=>certifyProductionPools({tenantPool,controlPool}),error=>{
      assert.equal(error.code,PERSISTENCE_CODES.ISOLATION);
      assert.match(error.message,/memberships/);
      return true;
    });
    await fixture.owner.withAdminSession(session=>session.query(`REVOKE TRIGGER ON wimblo_platform.memberships FROM ${identifier(fixture.tenantRole)}`));
    await fixture.owner.withAdminSession(session=>session.query(`GRANT EXECUTE ON FUNCTION wimblo_platform.tenant_state(uuid) TO ${identifier(fixture.tenantRole)}`));
    await assert.rejects(()=>certifyProductionPools({tenantPool,controlPool}),error=>{
      assert.equal(error.code,PERSISTENCE_CODES.ISOLATION);
      assert.match(error.message,/tenant_state/);
      return true;
    });
  }finally{
    await fixture.cleanup();
  }
});

async function recordSourcePosting(s,{tenantId,actor,partyId,settlementId,amount,currency,scale,at=null}){
 const intentId=randomUUID(),postingId=randomUUID(),fee=amount>1?1:0,net=amount-fee;
 const base={tenantId,actor,partyId,intentId,amount,currency,scale,at};
 await recordPaymentRevision(s,base);
 await recordPaymentRevision(s,{...base,version:2,status:'simulated'});
 for(const [version,action,status] of [[1,'create','unmatched'],[2,'match','matched'],[3,'post','posted']]){
  const requestId=randomUUID(),reference=version===3?postingId:null;
  await s.query(`INSERT INTO payment_settlements(tenant_id,settlement_id,version,action,status,intent_id,intent_version,
     currency,currency_scale,gross_minor,fee_minor,refund_minor,loss_minor,net_minor,posting_id,actor_identity_id,request_id,at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,0,0,$12,$13,$14,$15,coalesce($16::timestamptz,now()))`,
    [tenantId,settlementId,version,action,status,version===1?null:intentId,version===1?null:2,currency,scale,
     amount,fee,net,reference,actor,requestId,at]);
  if(reference)await s.query(`INSERT INTO payment_postings(tenant_id,posting_id,settlement_id,settlement_version,
     intent_id,intent_version,currency,currency_scale,net_minor,actor_identity_id,request_id,at)
    VALUES($1,$2,$3,$4,$5,2,$6,$7,$8,$9,$10,coalesce($11::timestamptz,now()))`,
    [tenantId,postingId,settlementId,version,intentId,currency,scale,net,actor,requestId,at]);
  const result={requestId,settlementId,version,status,postingId:reference,replayed:false};
  await s.query(`INSERT INTO payment_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,at)
    VALUES($1,$2,$3,repeat('a',64),$4,coalesce($5::timestamptz,now()))`,[tenantId,requestId,actor,JSON.stringify(result),at]);
 }
}

async function recordSourceComparison(s,{tenantId,actor,settlementId,giftId=null,enrollmentId=null,
 termVersion=null,sourceVersion=1,version=1,linked=true,at=null,wrongReceipt=false,intentVersion=null,heldMinor=null}){
 const requestId=randomUUID(),result={requestId,settlementId,version,linked,replayed:false};
 await s.query(`INSERT INTO payment_source_events(tenant_id,settlement_id,version,kind,gift_id,enrollment_id,
    term_version,source_version,linked,actor_identity_id,request_id,at,intent_version,held_minor)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,coalesce($12::timestamptz,now()),$13,$14)`,
   [tenantId,settlementId,version,giftId?'gift':'dues',giftId,enrollmentId,termVersion,sourceVersion,linked,actor,requestId,at,intentVersion,heldMinor]);
 if(wrongReceipt)result.linked=!linked;
 await s.query(`INSERT INTO payment_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,at)
   VALUES($1,$2,$3,repeat('e',64),$4,coalesce($5::timestamptz,now()))`,[tenantId,requestId,actor,JSON.stringify(result),at]);
 return result;
}

async function recordPaymentRevision(s,{tenantId,actor,partyId,intentId,version=1,status='prepared',partyVersion=1,
 at=null,amount=9007199254740991,eventId=randomUUID(),eventAmount=amount,currency='KWD',scale=3,eventType='capture',noCapture=false,extraCapture=false,wrongReceipt=false}){
 const requestId=randomUUID();
 await s.query(`INSERT INTO payment_intents(tenant_id,intent_id,version,party_id,party_version,amount_minor,currency,
   currency_scale,status,actor_identity_id,request_id,at)
   VALUES($1,$2,$3,$4,$5,$6,$11,$12,$7,$8,$9,coalesce($10::timestamptz,now()))`,
   [tenantId,intentId,version,partyId,partyVersion,amount,status,actor,requestId,at,currency,scale]);
 if((status==='simulated'&&!noCapture)||extraCapture){
  await s.query(`INSERT INTO payment_events(tenant_id,event_id,intent_id,intent_version,type,amount_minor,currency,
    currency_scale,request_id,at) VALUES($1,$2,$3,$4,$7,$5,$8,$9,$6,'2025-01-18T10:01:22.843Z')`,
    [tenantId,eventId,intentId,version,eventAmount,requestId,eventType,currency,scale]);
 }
 const result={requestId,intentId,version,status,replayed:false};
 if(wrongReceipt)result.extra='not allowed';
 await s.query(`INSERT INTO payment_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,at)
   VALUES($1,$2,$3,repeat('e',64),$4,coalesce($5::timestamptz,now()))`,[tenantId,requestId,actor,JSON.stringify(result),at]);
 return result;
}

async function recordServiceRevision(s,{tenantId,actor,queueId,version=1,name='Intake',active=true,at=null,
 caseId,partyId,queueVersion=1,action='create',status='open',owner=null,subject='Local inquiry',wrongReceipt=false,dueAt=null,escalated=false,legacy=false}){
 const requestId=randomUUID(),result={requestId,version,replayed:false};
 if(!caseId){
  await s.query(`INSERT INTO service_queues(tenant_id,queue_id,version,name,description,active,actor_identity_id,request_id,at)
   VALUES($1,$2,$3,$4,'Local team',$5,$6,$7,coalesce($8::timestamptz,now()))`,
   [tenantId,queueId,version,name,active,actor,requestId,at]);
  Object.assign(result,{queueId,active});
 }else{
  await s.query(`INSERT INTO service_cases(tenant_id,case_id,version,action,queue_id,queue_version,party_id,party_version,
    subject,status,owner_identity_id,reason,actor_identity_id,request_id,at${legacy?'':',due_at,escalated'})
    VALUES($1,$2,$3,$4,$5,$6,$7,1,$8,$9,$10,'Local history',$11,$12,coalesce($13::timestamptz,now())${legacy?'':',$14,$15'})`,
   [tenantId,caseId,version,action,queueId,queueVersion,partyId,subject,status,owner,actor,requestId,at,...(legacy?[]:[dueAt,escalated])]);
  Object.assign(result,{caseId,action});
 }
 if(wrongReceipt)result.version++;
 await s.query(`INSERT INTO service_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,at)
  VALUES($1,$2,$3,repeat('d',64),$4,coalesce($5::timestamptz,now()))`,[tenantId,requestId,actor,JSON.stringify(result),at]);
}

async function recordProgramRevision(s,{tenantId,actor,planId,version=1,name='Local access',active=true,at=null,
 enrollmentId,action,partyId,startsOn,endsOn,planVersion=1,wrongReceipt=false}){
 const requestId=randomUUID();
 const result={requestId,version,replayed:false};
 if(!enrollmentId){
  await s.query(`INSERT INTO membership_plans(tenant_id,plan_id,version,name,description,active,actor_identity_id,request_id,at)
    VALUES($1,$2,$3,$4,'Local program',$5,$6,$7,coalesce($8::timestamptz,now()))`,
   [tenantId,planId,version,name,active,actor,requestId,at]);
  Object.assign(result,{planId,active});
 }else{
  await s.query(`INSERT INTO membership_terms(tenant_id,enrollment_id,version,action,plan_id,plan_version,party_id,party_version,
    starts_on,ends_on,reason,actor_identity_id,request_id,at)
    VALUES($1,$2,$3,$4,$5,$6,$7,1,$8,$9,'Local history',$10,$11,coalesce($12::timestamptz,now()))`,
   [tenantId,enrollmentId,version,action,planId,planVersion,partyId,startsOn,endsOn,actor,requestId,at]);
  Object.assign(result,{enrollmentId,action});
 }
 if(wrongReceipt)result.version++;
 await s.query(`INSERT INTO membership_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,at)
  VALUES($1,$2,$3,repeat('a',64),$4,coalesce($5::timestamptz,now()))`,[tenantId,requestId,actor,JSON.stringify(result),at]);
}

async function recordMarketingDecision(session,{tenantId,partyId,contactId,actor,version,action,contactVersion=1,extra={}}){
 const requestId=randomUUID(),reason='Local evidence '+version;
 await session.query(`INSERT INTO marketing_contact_events(tenant_id,contact_id,party_id,version,contact_version,party_version,
   action,consent,suppressed,reason,actor_identity_id,request_id)
  VALUES($1,$2,$3,$4,$5,1,$6,$7,$8,$9,$10,$11)`,[tenantId,contactId,partyId,version,contactVersion,action,
  action==='grant'?'granted':'withdrawn',action==='suppress',reason,actor,requestId]);
 const result={requestId,contactId,version,action,replayed:false,...extra};
 await session.query(`INSERT INTO marketing_requests(tenant_id,request_id,actor_identity_id,request_sha256,result)
  VALUES($1,$2,$3,repeat('e',64),$4::jsonb)`,[tenantId,requestId,actor,JSON.stringify(result)]);
}

async function volunteerAccess(session,{tenantId,actor,identityId,partyId,opportunityId,version,assigned,membershipVersion=1}){
 const requestId=randomUUID(),result={requestId,opportunityId,identityId,version,assigned,replayed:false};
 await session.query(`INSERT INTO volunteer_self_access
  (tenant_id,opportunity_id,identity_id,party_id,version,membership_version,assigned,reason,actor_identity_id,request_id)
  VALUES($1,$2,$3,$4,$5,$9,$6,'Individual shift access',$7,$8)`,[tenantId,opportunityId,identityId,partyId,version,assigned,actor,requestId,membershipVersion]);
 await session.query(`INSERT INTO volunteer_requests(tenant_id,request_id,actor_identity_id,request_sha256,result)
  VALUES($1,$2,$3,repeat('d',64),$4::jsonb)`,[tenantId,requestId,actor,JSON.stringify(result)]);
}

async function seedVolunteerHistory(session,tenantId,actor,partyIds){
 const opportunityId=randomUUID(),shiftId=randomUUID(),requestId=randomUUID(),signupIds=partyIds.map(()=>randomUUID());
 const record=(action,shift=null,signup=null)=>session.query(
  `INSERT INTO volunteer_activities(tenant_id,opportunity_id,activity_id,shift_id,signup_id,actor_identity_id,action)
   VALUES($1,$2,$3,$4,$5,$6,$7)`,[tenantId,opportunityId,randomUUID(),shift,signup,actor,action]);
 await session.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
 await session.query(`INSERT INTO volunteer_opportunities(tenant_id,opportunity_id,name,description,location,created_by_identity_id)
  VALUES($1,$2,'Open day','Help visitors find their way','Entrance',$3)`,[tenantId,opportunityId,actor]);
 await record('created');
 await session.query(`INSERT INTO volunteer_shifts(tenant_id,opportunity_id,shift_id,name,starts_at,ends_at,capacity,created_by_identity_id)
  VALUES($1,$2,$3,'Morning','2026-02-01T11:00:00Z','2026-02-01T12:00:00Z',1,$4)`,[tenantId,opportunityId,shiftId,actor]);
 await record('shift_added',shiftId);
 for(const [index,partyId] of partyIds.entries()){
  const status=index?'waitlisted':'confirmed',signupId=signupIds[index];
  const entry=await session.query(`INSERT INTO volunteer_signups(tenant_id,opportunity_id,shift_id,signup_id,party_id,status,created_by_identity_id)
    VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING queue_number::int AS place`,[tenantId,opportunityId,shiftId,signupId,partyId,status,actor]);
  assert.equal(entry.rows[0].place,index+1);
  await record(status,shiftId,signupId);
 }
 const result={requestId,opportunityId,shiftId,signupId:signupIds[0],status:'confirmed',replayed:false};
 await session.query(`INSERT INTO volunteer_requests(tenant_id,request_id,actor_identity_id,request_sha256,result)
  VALUES($1,$2,$3,repeat('b',64),$4::jsonb)`,[tenantId,requestId,actor,JSON.stringify(result)]);
 for(const [index,id] of signupIds.entries()){
  const ids=[tenantId,opportunityId,shiftId,id];
  if(index){
   await session.query(`UPDATE volunteer_signups SET status='confirmed',version=version+1
     WHERE tenant_id=$1 AND opportunity_id=$2 AND shift_id=$3 AND signup_id=$4`,ids);
   await record('promoted',shiftId,id);
  }
  await session.query(`UPDATE volunteer_signups SET status='cancelled',cancelled_at=now(),cancellation_reason='Unavailable',version=version+1
    WHERE tenant_id=$1 AND opportunity_id=$2 AND shift_id=$3 AND signup_id=$4`,ids);
  await record('cancelled',shiftId,id);
 }
 await session.query("UPDATE volunteer_opportunities SET status='closed',version=2,closed_at=now() WHERE tenant_id=$1 AND opportunity_id=$2",[tenantId,opportunityId]);
 await record('closed');
 return result;
}

const CRM_RECOVERY_TABLES=Object.freeze([
 'parties','people','organizations','contact_points','relationships','party_events',
 'sales_products','pipelines','pipeline_stages','leads','opportunities','opportunity_stage_events','sales_quote_drafts','sales_team_targets',
 'crm_subjects','crm_activities','crm_tasks','crm_task_events','crm_notes','crm_note_revisions','crm_attachment_links','crm_ownership_events',
 'crm_connections','crm_notices','crm_field_definitions','crm_party_profiles','crm_directory_views','crm_saved_reports','crm_report_schedules','crm_import_batches','crm_import_source_mappings','crm_import_reversals'
]);
const EXCLUDED_RECOVERY_TABLES=Object.freeze([
 'tenants','records','users','settings','audit_entries','gift_ledger','gift_allocations',
 'wimblo_platform.core_roles','wimblo_platform.core_teams','wimblo_platform.core_team_members','wimblo_platform.global_identities','wimblo_platform.memberships','wimblo_platform.module_catalog','wimblo_platform.control_audit'
]);


test('schema 29 protects sensitive audit facts from truncate and owner tampering and restricts direct runtime DML',async()=>{
 const fixture=await disposableDatabase({bypassRls:true});
 try{
  await fixture.owner.withAdminSession(session=>applyMigrations(session));
  for(const sql of applicationRoleGrants(fixture.tenantRole))await fixture.owner.withAdminSession(session=>session.query(sql));
  const tenantId=randomUUID(),actorId=randomUUID();
  await fixture.owner.withAdminSession(async session=>{
   await session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Audit tenant','north-america','us-east-1','us-east-1')",[tenantId]);
   await session.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Audit actor','x')",[actorId,`audit-${fixture.database}@example.invalid`]);
   await session.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'owner','active')",[randomUUID(),tenantId,actorId]);
   await session.query("INSERT INTO wimblo_platform.sensitive_audit(transaction_key,tenant_id,actor_identity_id,action,target_type,target_id,details) VALUES('00000000-0000-4000-8000-000000000701',$1,$2,'financial.gift.created','gift',$3,'{}')",[tenantId,actorId,randomUUID()]);
  });
  const tenantPool=fixture.makeTenantPool();
  await assert.rejects(()=>tenantPool.withTransaction(tenantId,session=>session.query('TRUNCATE wimblo_platform.sensitive_audit')),/append-only|permission/i);
  await assert.rejects(()=>tenantPool.withTransaction(tenantId,session=>session.query("INSERT INTO wimblo_platform.sensitive_audit(transaction_key,tenant_id,actor_identity_id,action,target_type,target_id,details) VALUES('00000000-0000-4000-8000-000000000702',$1,$2,'forged','gift',$3,'{}')",[tenantId,actorId,randomUUID()])),/permission|trusted|context/i);
  await assert.rejects(()=>fixture.owner.withAdminSession(session=>session.query("UPDATE wimblo_platform.sensitive_audit SET action='tampered' WHERE transaction_key='00000000-0000-4000-8000-000000000701'")),/append-only/i);
  await assert.rejects(()=>fixture.owner.withAdminSession(session=>session.query('TRUNCATE wimblo_platform.sensitive_audit')),/append-only/i);
  const grants=await fixture.owner.withAdminSession(session=>session.query("SELECT privilege_type FROM information_schema.role_table_grants WHERE table_schema='wimblo_platform' AND table_name='sensitive_audit' AND grantee=$1",[fixture.tenantRole]));
  assert.deepEqual(grants.rows.map(row=>row.privilege_type).sort(),['SELECT']);
 } finally { await fixture.cleanup(); }
});

test('tenant logical backup restores and verifies every production CRM and foundation table',async()=>{
 const source=await disposableDatabase({bypassRls:true}),target=await disposableDatabase({bypassRls:true});
 try{
  await source.owner.withAdminSession(session=>applyMigrations(session));
  await target.owner.withAdminSession(session=>applyMigrations(session));
  for(const sql of applicationRoleGrants(source.tenantRole))await source.owner.withAdminSession(session=>session.query(sql));
  for(const sql of applicationRoleGrants(target.tenantRole))await target.owner.withAdminSession(session=>session.query(sql));
  const sourcePool=source.makeTenantPool(),targetPool=target.makeTenantPool(),tenantId=randomUUID(),partyId=randomUUID(),identityId=randomUUID();
  const pipelineId=randomUUID(),stageId=randomUUID(),leadId=randomUUID(),opportunityId=randomUUID(),moduleEventId=randomUUID(),taskId=randomUUID(),reportId=randomUUID();
  const productId=randomUUID(),creator=randomUUID(),quoteCreator=randomUUID(),openStage=randomUUID();
  const drafts=[1,2].map(quantity=>({
   version:quantity,request_id:randomUUID(),opportunity_version:1,owner_version:1,
   lines:[{productId,productVersion:1,sku:'SUPPORT-100',name:'Annual support',kind:'service',unitPriceCents:12345,quantity,lineTotalCents:12345*quantity}],
   total_cents:String(12345*quantity),currency:'CAD',created_by:quoteCreator
  }));
  const addCreator=(session,id)=>session.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Sales specialist','x')",[id,id+'@example.invalid']);
  const addMembership=(session,id)=>session.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'admin','active')",[randomUUID(),tenantId,id]);
  const fieldId=randomUUID(),viewId=randomUUID(),values={[fieldId]:false},tags=['New member','Follow "up"'],lists=['Local'];
  const view={type:'person',tag:tags[0],list:lists[0],search:'Recovered'};
  const reportDefinition={dataset:'parties',columns:['displayName'],filters:[{field:'status',operator:'eq',value:'active'}]};
  const workReportId=randomUUID(),workId=randomUUID(),workResult={dataset:'tasks',rows:[{title:'Follow up'}],truncated:false};
  const seriesId=randomUUID(),readyId=randomUUID(),pendingId=randomUUID(),snapshot={dataset:'parties',rows:[{displayName:'Recovered customer'}],truncated:false};
  const jsonVariants=[
   {kind:'array',value:['retained',{nested:[1,true,null]}]},
   {kind:'string',value:'retained string'},
   {kind:'number',value:42.5},
   {kind:'boolean',value:false},
   {kind:'null',value:null}
  ].map((item,index)=>({...item,moduleKey:['marketing','service','events','membership','grants'][index],moduleEventId:randomUUID(),partyEventId:randomUUID(),opportunityEventId:randomUUID(),taskEventId:randomUUID(),taskAction:['created','updated','completed','reopened','cancelled'][index]}));
  const jobPayloadCases=[
   {kind:'object',payload:{subject:{id:partyId,kind:'party'},attempts:[{number:1,outcome:'retained'}],flags:{nested:true}}},
   {kind:'array',payload:['retained',{nested:[1,true,null]}]},
   {kind:'string',payload:'retained string'},
   {kind:'number',payload:42.5},
   {kind:'boolean',payload:true},
   {kind:'null',payload:null}
  ].map(item=>({...item,jobId:randomUUID()}));
  const jobId=jobPayloadCases[0].jobId;
  await source.owner.withAdminSession(async session=>{
   await session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'CRM recovery source','north-america','us-east-1','us-east-1')",[tenantId]);
   await session.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Recovery owner','x')",[identityId,`recovery-${source.database}@example.invalid`]);
   await session.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'owner','active')",[randomUUID(),tenantId,identityId]);
  });
  for(const id of [creator,quoteCreator]){
   await source.owner.withAdminSession(async session=>{await addCreator(session,id);await addMembership(session,id);});
   await target.owner.withAdminSession(session=>addCreator(session,id));
  }
  await target.owner.withAdminSession(session=>session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'CRM recovery target','north-america','us-east-1','us-east-1')",[tenantId]));
  const sourceRepository=await createPostgresRepository({pool:sourcePool,tenantId,tenant:{name:'CRM recovery source'},ensureTenant:false});
  const targetRepository=await createPostgresRepository({pool:target.owner,tenantId,tenant:{name:'CRM recovery target'},ensureTenant:false,requireRowLevelSecurity:false,allowOwnerRestore:true});
  const teamId=randomUUID(),targetRequestId=randomUUID();
  await source.owner.withAdminSession(async s=>{
   await s.query("INSERT INTO wimblo_platform.core_teams(tenant_id,team_id,name) VALUES($1,$2,'Historic sales')",[tenantId,teamId]);
   await s.query(`INSERT INTO sales_team_targets(tenant_id,team_id,team_name,team_version,member_ids,month,currency,target_cents,version,request_id,actor_identity_id)
    VALUES($1,$2,'Historic sales',1,$3,'2027-01-01','CAD',320099,1,$4,$5)`,[tenantId,teamId,[creator],targetRequestId,identityId]);
  });
  // Seed historical evidence before notices are enabled. Keep the funder out of the active-party schedule.
  const funderId=randomUUID();
  await sourcePool.withTransaction(tenantId,async s=>{
   await s.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name,status) VALUES($1,$2,'organization','Recovery funder','inactive')",[tenantId,funderId]);
   await s.query("INSERT INTO organizations(tenant_id,party_id,legal_name) VALUES($1,$2,'Recovery funder')",[tenantId,funderId]);
  });
  const credential=randomUUID();
  await sourcePool.withTransaction(tenantId,s=>s.query("INSERT INTO crm_connections(tenant_id,credential_id,key_hash,enabled,notices_enabled,expires_at) VALUES($1,$2,$3,true,true,now()+interval '1 day')",[tenantId,credential,'c'.repeat(64)]));
  await sourcePool.withTransaction(tenantId,async session=>{
   await session.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Recovered customer')",[tenantId,partyId]);
   await session.query("INSERT INTO people(tenant_id,party_id,first_name,last_name) VALUES($1,$2,'Recovered','Customer')",[tenantId,partyId]);
   await session.query("INSERT INTO sales_products(tenant_id,product_id,sku,name,kind,unit_price_cents,currency,created_by) VALUES($1,$2,'SUPPORT-100','Annual support','service',12345,'CAD',$3)",[tenantId,productId,creator]);
   await session.query("INSERT INTO pipelines(tenant_id,pipeline_id,name,is_default) VALUES($1,$2,'Recovery pipeline',true)",[tenantId,pipelineId]);
   await session.query("INSERT INTO pipeline_stages(tenant_id,stage_id,pipeline_id,name,kind,position,probability) VALUES($1,$2,$3,'Won','won',2,100),($1,$4,$3,'Discovery','open',1,50)",[tenantId,stageId,pipelineId,openStage]);
   await session.query("INSERT INTO leads(tenant_id,lead_id,party_id,pipeline_id,stage_id,source,status,owner_identity_id,expected_value_cents,currency,probability,expected_close_date) VALUES($1,$2,$3,$4,$5,'recovery','qualified',$6,12500,'CAD',50,'2026-12-01')",[tenantId,leadId,partyId,pipelineId,openStage,identityId]);
   await session.query("INSERT INTO opportunities(tenant_id,opportunity_id,party_id,pipeline_id,stage_id,lead_id,name,amount_cents,currency,probability,expected_close_date,status,owner_identity_id) VALUES($1,$2,$3,$4,$5,$6,'Recovered opportunity',12500,'CAD',50,'2026-12-01','open',$7)",[tenantId,opportunityId,partyId,pipelineId,openStage,leadId,identityId]);
   await session.query("UPDATE leads SET status='converted',converted_opportunity_id=$3 WHERE tenant_id=$1 AND lead_id=$2",[tenantId,leadId,opportunityId]);
   for(const row of drafts)await session.query(`INSERT INTO sales_quote_drafts(tenant_id,opportunity_id,version,request_id,opportunity_version,owner_version,lines,total_cents,currency,created_by)
    VALUES($1,$2,$3,$4,1,1,$5::jsonb,$6,'CAD',$7)`,[tenantId,opportunityId,row.version,row.request_id,JSON.stringify(row.lines),row.total_cents,quoteCreator]);
   // A later close, product repricing and archival must not rewrite the quoted terms.
   await session.query("UPDATE opportunities SET status='won',stage_id=$2,probability=100,version=version+1 WHERE tenant_id=$1 AND opportunity_id=$3",[tenantId,stageId,opportunityId]);
   await session.query("UPDATE sales_products SET status='archived',unit_price_cents=34567,version=version+1,updated_at=now() WHERE tenant_id=$1 AND product_id=$2",[tenantId,productId]);
   await session.query("INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,party_id,owner_identity_id) VALUES($1,$2,'party',$2,$3)",[tenantId,partyId,identityId]);
   await session.query("INSERT INTO crm_tasks(tenant_id,task_id,subject_id,title,owner_identity_id) VALUES($1,$2,$3,'JSON restore task',$4)",[tenantId,taskId,partyId,identityId]);
   await session.query("INSERT INTO crm_saved_reports(tenant_id,report_id,name,dataset,definition,owner_identity_id) VALUES($1,$2,'JSON restore report','parties',$3::jsonb,$4)",[tenantId,reportId,JSON.stringify(reportDefinition),identityId]);
   await session.query("INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state,enabled_at) VALUES($1,'core','enabled',now())",[tenantId]);
   await session.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[identityId]);
   await session.query("INSERT INTO crm_field_definitions(tenant_id,field_id,label,field_type,owner_identity_id) VALUES($1,$2,'Contacted','boolean',$3)",[tenantId,fieldId,identityId]);
   await session.query('INSERT INTO crm_party_profiles(tenant_id,party_id,tags,lists,updated_by_identity_id) VALUES($1,$2,$3,$4,$5)',[tenantId,partyId,tags,lists,identityId]);
   await session.query('UPDATE crm_party_profiles SET field_values=$3::jsonb,version=version+1 WHERE tenant_id=$1 AND party_id=$2',[tenantId,partyId,JSON.stringify(values)]);
   await session.query("INSERT INTO crm_directory_views(tenant_id,view_id,name,definition,owner_identity_id) VALUES($1,$2,'My local contacts',$3::jsonb,$4)",[tenantId,viewId,JSON.stringify(view),identityId]);
   await session.query(`INSERT INTO crm_report_schedules(tenant_id,schedule_id,report_id,report_version,owner_identity_id,due_at,created_at,updated_at)
    VALUES ($1,$2,$4,1,$5,now(),now()-interval '1 day',now()-interval '1 day'),($1,$3,$4,1,$5,now()+interval '1 day',now(),now())`,[tenantId,readyId,pendingId,reportId,identityId]);
   await session.query(`INSERT INTO crm_report_schedules(tenant_id,schedule_id,report_id,report_version,owner_identity_id,due_at,series_id,series_index,series_count,frequency)
    SELECT $1,gen_random_uuid(),$2,1,$3,now()+idx*interval '168 hours',$4,idx,2,'weekly' FROM generate_series(1,2) idx`,[tenantId,reportId,identityId,seriesId]);
   await session.query("UPDATE crm_report_schedules SET status='cancelled',completed_at=now(),updated_at=now(),version=2 WHERE tenant_id=$1 AND series_id=$2",[tenantId,seriesId]);
   await session.query("UPDATE crm_report_schedules SET status='ready',result=$3::jsonb,completed_at=now(),updated_at=now(),version=2 WHERE tenant_id=$1 AND schedule_id=$2",[tenantId,readyId,JSON.stringify(snapshot)]);
   await session.query("INSERT INTO crm_saved_reports(tenant_id,report_id,name,dataset,definition,owner_identity_id) VALUES($1,$2,'Work restore report','tasks',$3::jsonb,$4)",
    [tenantId,workReportId,JSON.stringify({dataset:'tasks',columns:['title'],filters:[]}),identityId]);
   await session.query(`INSERT INTO crm_report_schedules(tenant_id,schedule_id,report_id,report_version,owner_identity_id,due_at,created_at)
    VALUES($1,$2,$3,1,$4,now(),now()-interval '1 day')`,[tenantId,workId,workReportId,identityId]);
   await session.query("UPDATE crm_report_schedules SET status='ready',result=$3::jsonb,work_scope='sales',completed_at=now(),updated_at=now(),version=2 WHERE tenant_id=$1 AND schedule_id=$2",[tenantId,workId,JSON.stringify(workResult)]);
   await session.query("INSERT INTO wimblo_platform.module_events(tenant_id,event_id,module_key,event_type,actor_identity_id,details) VALUES($1,$2,'core','enabled',$3,'{\"reason\":\"recovery\"}')",[tenantId,moduleEventId,identityId]);
   for(const item of jsonVariants){
    const value=JSON.stringify(item.value);
    await session.query("INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state,config) VALUES($1,$2,'disabled',$3::jsonb)",[tenantId,item.moduleKey,value]);
    await session.query("INSERT INTO wimblo_platform.module_events(tenant_id,event_id,module_key,event_type,actor_identity_id,details) VALUES($1,$2,$3,$4,$5,$6::jsonb)",[tenantId,item.moduleEventId,item.moduleKey,`json-${item.kind}`,identityId,value]);
    await session.query("INSERT INTO party_events(tenant_id,event_id,target_type,target_id,action,actor_identity_id,details) VALUES($1,$2,'party',$3,$4,$5,$6::jsonb)",[tenantId,item.partyEventId,partyId,`json-${item.kind}`,identityId,value]);
    await session.query("INSERT INTO opportunity_stage_events(tenant_id,event_id,opportunity_id,pipeline_id,to_stage_id,action,actor_identity_id,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)",[tenantId,item.opportunityEventId,opportunityId,pipelineId,stageId,`json-${item.kind}`,identityId,value]);
    await session.query("INSERT INTO crm_task_events(tenant_id,event_id,task_id,subject_id,action,actor_identity_id,details,occurred_at) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,now())",[tenantId,item.taskEventId,taskId,partyId,item.taskAction,identityId,value]);
   }
   for(const [index,item] of jobPayloadCases.entries())await session.query(
    "INSERT INTO wimblo_platform.durable_jobs(tenant_id,job_id,queue,kind,idempotency_key,payload,state,attempts) VALUES($1,$2,'default','recovery.job',$3,$4::jsonb,$5,$6)",
    [tenantId,item.jobId,`recovery-foundation-${item.kind}`,JSON.stringify(item.payload),index===0?'dead_lettered':'ready',index===0?1:0]);
   await session.query("INSERT INTO wimblo_platform.durable_job_attempts(tenant_id,job_id,attempt,worker_id,started_at,finished_at,outcome,error_code,error_detail) VALUES($1,$2,1,'recovery-worker',now(),now(),'dead_lettered','RECOVERY_TEST','retained')",[tenantId,jobId]);
   await session.query("INSERT INTO wimblo_platform.dead_letter_jobs(tenant_id,job_id,reason_code,reason_detail) VALUES($1,$2,'RECOVERY_TEST','retained')",[tenantId,jobId]);
  });
  const eventId=randomUUID(),ticketId=randomUUID(),registrationId=randomUUID(),requestId=randomUUID();
  const eventReceipt={requestId,eventId,registrationId,alreadyCheckedIn:false,replayed:false},helper=randomUUID();
  const followUp={eventId,registrationId,taskId:randomUUID(),requestId:randomUUID(),replayed:false};
  for(const database of [source,target])await database.owner.withAdminSession(async s=>{
   await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Local helper','x')",[helper,helper+'@example.invalid']);
   await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'helper','active')",[randomUUID(),tenantId,helper]);
  });
  await sourcePool.withTransaction(tenantId,async s=>{
   await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[identityId]);
   await s.query("UPDATE wimblo_platform.tenant_modules SET state='enabled',enabled_at=now() WHERE tenant_id=$1 AND module_key='events'",[tenantId]);
   await s.query(`INSERT INTO event_sessions(tenant_id,event_id,name,location,starts_at,ends_at,capacity,created_by_identity_id)
    VALUES($1,$2,'Recovery workshop','Room 1','2026-01-01T10:00:00Z','2026-01-01T12:00:00Z',1,$3)`,[tenantId,eventId,identityId]);
   await s.query("INSERT INTO event_ticket_types(tenant_id,event_id,ticket_type_id,name,capacity) VALUES($1,$2,$3,'General',1)",[tenantId,eventId,ticketId]);
   await s.query(`INSERT INTO event_registrations(tenant_id,event_id,registration_id,ticket_type_id,party_id,status,queue_number)
    VALUES($1,$2,$3,$4,$5,'confirmed',1)`,[tenantId,eventId,registrationId,ticketId,partyId]);
   const authorize=async(version,assigned)=>{
    const id=randomUUID();
    await s.query(`INSERT INTO event_helper_access(tenant_id,event_id,identity_id,version,membership_version,assigned,reason,actor_identity_id,request_id)
     VALUES($1,$2,$3,$4,1,$5,'Local shift',$6,$7)`,[tenantId,eventId,helper,version,assigned,identityId,id]);
    await s.query(`INSERT INTO event_requests(tenant_id,request_id,actor_identity_id,request_sha256,result)
     VALUES($1,$2,$3,repeat('a',64),$4::jsonb)`,[tenantId,id,identityId,JSON.stringify({requestId:id,identityId:helper,assigned,version,replayed:false})]);
   };
   const record=async(action,actor)=>s.query(`INSERT INTO event_activities(tenant_id,event_id,activity_id,registration_id,action,actor_identity_id)
     VALUES($1,$2,$3,$4,$5,$6)`,[tenantId,eventId,randomUUID(),['registered','checked_in'].includes(action)?registrationId:null,action,actor]);
   await record('created',identityId);
   await record('registered',identityId);
   await authorize(1,true);
   await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true),set_config('wimblo.event_assignment_version','1',true)",[helper]);
   await s.query("UPDATE event_registrations SET status='checked_in',checked_in_at=now(),version=2 WHERE tenant_id=$1 AND event_id=$2 AND registration_id=$3",[tenantId,eventId,registrationId]);
   await record('checked_in',helper);
   await s.query(`INSERT INTO event_requests(tenant_id,request_id,actor_identity_id,request_sha256,result)
     VALUES($1,$2,$3,repeat('c',64),$4::jsonb)`,[tenantId,requestId,helper,JSON.stringify(eventReceipt)]);
   await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[identityId]);
   await s.query("UPDATE event_sessions SET status='closed',version=2 WHERE tenant_id=$1 AND event_id=$2",[tenantId,eventId]);
   await record('closed',identityId);
   await authorize(2,false);
   await s.query(`INSERT INTO crm_tasks(tenant_id,task_id,subject_id,title,owner_identity_id,due_at)
    VALUES($1,$2,$3,'Review attendance',$4,now())`,[tenantId,followUp.taskId,partyId,identityId]);
   await s.query(`INSERT INTO crm_task_events(tenant_id,event_id,task_id,subject_id,action,actor_identity_id,occurred_at)
    VALUES($1,$2,$3,$4,'created',$5,now())`,[tenantId,randomUUID(),followUp.taskId,partyId,identityId]);
   await s.query(`INSERT INTO event_follow_ups(tenant_id,event_id,registration_id,task_id,actor_identity_id,request_id)
    VALUES($1,$2,$3,$4,$5,$6)`,[tenantId,eventId,registrationId,followUp.taskId,identityId,followUp.requestId]);
   await s.query(`INSERT INTO event_requests(tenant_id,request_id,actor_identity_id,request_sha256,result)
    VALUES($1,$2,$3,repeat('f',64),$4::jsonb)`,[tenantId,followUp.requestId,identityId,JSON.stringify(followUp)]);
   await s.query(`UPDATE crm_tasks SET status='completed',completed_at=now(),version=2,due_at=NULL
    WHERE tenant_id=$1 AND task_id=$2`,[tenantId,followUp.taskId]);
   await s.query(`INSERT INTO crm_task_events(tenant_id,event_id,task_id,subject_id,action,actor_identity_id,occurred_at)
    VALUES($1,$2,$3,$4,'completed',$5,now())`,[tenantId,randomUUID(),followUp.taskId,partyId,identityId]);
   await s.query("UPDATE wimblo_platform.tenant_modules SET state='disabled',enabled_at=NULL WHERE tenant_id=$1 AND module_key='events'",[tenantId]);
  });
  const batchId=randomUUID(),giftId=randomUUID(),designationId=randomUUID();
  const imported={batchId,giftIds:[giftId],count:1,totalCents:501,currency:'CAD',committed:true,replayed:false,
   reviewToken:'e'.repeat(64),receiptCount:0,pledges:[],designations:[{designationId,name:'General',amountCents:501}],
   rows:[{externalRef:'G-1',partyId,donorName:'Recovered customer',giftDate:'2026-01-02',amountCents:501,
    paymentMethod:'cash',designationId,designationName:'General',pledgeId:null}]};
  await sourcePool.withTransaction(tenantId,async s=>{
   await s.query("INSERT INTO fundraising_settings(tenant_id,base_currency) VALUES($1,'CAD')",[tenantId]);
   await s.query("INSERT INTO fundraising_designations(tenant_id,designation_id,name) VALUES($1,$2,'General')",[tenantId,designationId]);
   await s.query(`INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,
    external_ref,idempotency_key,request_sha256,recorded_by_identity_id)
    VALUES($1,$2,$3,'2026-01-02',501,'CAD','cash','cash','G-1','gift-import:'||encode(sha256(convert_to('G-1','UTF8')),'hex'),repeat('a',64),$4)`,[tenantId,giftId,partyId,identityId]);
   await s.query("INSERT INTO fundraising_gift_allocations(tenant_id,gift_id,designation_id,amount_cents,currency) VALUES($1,$2,$3,501,'CAD')",[tenantId,giftId,designationId]);
  });
  await source.owner.withAdminSession(s=>s.query(`INSERT INTO fundraising_gift_imports(tenant_id,batch_id,actor_identity_id,source_sha256,review_token,summary)
    VALUES($1,$2,$3,repeat('b',64),$4,$5::jsonb)`,[tenantId,batchId,identityId,imported.reviewToken,JSON.stringify(imported)]));
  // A giving statement and its replacement: the restore reloads both, in either order.
  const allowed={authorize:async()=>({allowed:true})},fundraiser={tenantId,actorRole:'owner',actorIdentityId:identityId};
  const receiptDesk=createFundraisingReceiptService({tenantPool:sourcePool,moduleService:allowed}),statementDesk=createFundraisingStatementService({tenantPool:sourcePool,moduleService:allowed});
  await receiptDesk.approveReceiptProfile({...fundraiser,organizationName:'Recovery trust',address:'1 Example Road',taxIdentifier:'SYN-1',signatureLabel:'Treasurer',customFooter:'',approved:true,expectedProfileVersion:0});
  await receiptDesk.approveReceiptPolicy({...fundraiser,jurisdictionCode:'US-CA',receiptWording:'Synthetic.',statementWording:'Synthetic.',statementTitle:'Giving statement',includeReceiptedGifts:true,effectiveFrom:'2026-01-01',approvalReference:'SYN-1',approved:true,expectedVersion:0});
  const wanted={...fundraiser,partyId,basis:'calendar',year:2026},preview=await statementDesk.previewStatement(wanted);
  const {statement:firstStatement}=await statementDesk.issueStatement({...wanted,requestId:randomUUID(),previewSha256:preview.previewSha256});
  const {statement:secondStatement}=await statementDesk.reissueStatement({...wanted,statementId:firstStatement.statementId,requestId:randomUUID(),previewSha256:preview.previewSha256,reasonCode:'wording_error'});
  // The stored PDF bytes of an issued document must come back from a restore unchanged.
  const documentDesk=createFundraisingDocumentService({tenantPool:sourcePool,moduleService:allowed});
  const storedPdf=await documentDesk.downloadPdf({...fundraiser,kind:'statement',documentId:secondStatement.statementId});
  const recognitionId=randomUUID();
  await source.owner.withAdminSession(s=>s.query(`INSERT INTO fundraising_recognition_events(
    tenant_id,gift_id,revision,recognition_id,request_id,actor_identity_id,action,party_id,kind,reason,expected_gift_version)
    VALUES($1,$2,1,$3,$4,$5,'grant',$6,'in_honor',NULL,1),($1,$2,2,$3,$7,$5,'withdraw',$6,'in_honor','Correction',1)`,
   [tenantId,giftId,recognitionId,randomUUID(),identityId,partyId,randomUUID()]));
  const grantId=randomUUID(),documentId=randomUUID(),fileId='grantfile_'+randomUUID();
  await sourcePool.withTransaction(tenantId,async s=>{
   await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[identityId]);
   await s.query("UPDATE wimblo_platform.tenant_modules SET state='enabled',enabled_at=now() WHERE tenant_id=$1 AND module_key='grants'",[tenantId]);
   await s.query(`INSERT INTO grant_applications(tenant_id,grant_id,funder_party_id,name,currency,requested_cents,application_deadline,created_by_identity_id)
    VALUES($1,$2,$3,'Recovery grant','CAD',5000,'2027-06-01',$4)`,[tenantId,grantId,funderId,identityId]);
   await s.query(`INSERT INTO object_metadata(tenant_id,object_id,revision,object_key,provider,bucket,namespace,region,residency_profile,custody,
    content_type,size_bytes,sha256,ciphertext_sha256,encryption_algorithm,encryption_key_id,provider_version,state)
    VALUES($1,$2,1,$3,'memory','private','grants','us-east-1','north-america','application-managed-key',
     'application/pdf',32,repeat('a',64),repeat('b',64),'AES-256-GCM','test-key','test-version','active')`,[tenantId,fileId,'grants/'+fileId]);
   await s.query(`INSERT INTO grant_documents(tenant_id,grant_id,document_id,added_by_identity_id,object_id,object_revision,source,
    title,category,doc_status,evidence_date,visibility,file_name,content_type,size_bytes,sha256,integrity_basis)
    VALUES($1,$2,$3,$4,$5,1,'object','Proposal','proposal','draft','2026-01-01','admin','proposal.pdf','application/pdf',32,repeat('a',64),'object_catalog')`,
    [tenantId,grantId,documentId,identityId,fileId]);
   // Simulate supported historical drift: a refund after the grant was linked.
   const awardGift=randomUUID();
   await s.query(`INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id)
    VALUES($1,$2,$3,'2026-01-03',3000,'CAD','grant','check',$4)`,[tenantId,awardGift,funderId,identityId]);
   await s.query("INSERT INTO fundraising_gift_allocations(tenant_id,gift_id,designation_id,amount_cents,currency) VALUES($1,$2,$3,3000,'CAD')",[tenantId,awardGift,designationId]);
   await s.query(`INSERT INTO grant_gift_links(tenant_id,grant_id,link_id,gift_id,amount_cents_at_link,gift_date_at_link,currency,linked_by_identity_id)
    VALUES($1,$2,$3,$4,3000,'2026-01-03','CAD',$5)`,[tenantId,grantId,randomUUID(),awardGift,identityId]);
   await s.query(`UPDATE fundraising_gifts SET status='refunded',refund_date='2026-01-07',status_changed_at=now(),
    status_reason='Returned by recipient',version=version+1 WHERE tenant_id=$1 AND gift_id=$2`,[tenantId,awardGift]);
   await s.query(`INSERT INTO grant_evidence_files(tenant_id,grant_id,document_id,actor_identity_id,object_id,object_revision,request_id,request_sha256,sha256,scan_engine)
    VALUES($1,$2,$3,$4,$5,1,$6,repeat('c',64),repeat('a',64),'synthetic')`,[tenantId,grantId,documentId,identityId,fileId,randomUUID()]);
   await s.query("UPDATE grant_documents SET archived_at=now(),archived_by_identity_id=$3,archive_reason='Superseded',version=version+1 WHERE tenant_id=$1 AND document_id=$2",[tenantId,documentId,identityId]);
   await s.query("UPDATE wimblo_platform.tenant_modules SET state='disabled',enabled_at=NULL WHERE tenant_id=$1 AND module_key='grants'",[tenantId]);
  });
  // Source archive has a closed event, inactive sponsor and refunded gift. Owner restore accepts
  // those historical facts and validates the chain even when the action rows arrive out of order.
  const sponsorshipId=randomUUID(),sponsorGift=randomUUID(),benefits=['Booth','Logo on banner'];
  await source.owner.withAdminSession(async s=>{
   await s.query('BEGIN');
   try{
    await s.query("SELECT set_config('wimblo.tenant_id',$1,true)",[tenantId]);
    await s.query(`INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id)
     VALUES($1,$2,$3,'2026-02-01',2200,'CAD','sponsorship','check',$4)`,[tenantId,sponsorGift,funderId,identityId]);
    await s.query("INSERT INTO fundraising_gift_allocations(tenant_id,gift_id,designation_id,amount_cents,currency) VALUES($1,$2,$3,2200,'CAD')",[tenantId,sponsorGift,designationId]);
    await s.query(`UPDATE fundraising_gifts SET status='refunded',refund_date='2026-03-01',status_changed_at=now(),
     status_reason='Sponsor withdrew',version=2 WHERE tenant_id=$1 AND gift_id=$2`,[tenantId,sponsorGift]);
    const receipt=async version=>{
     const id=randomUUID();
     await s.query(`INSERT INTO event_requests(tenant_id,request_id,actor_identity_id,request_sha256,result)
      VALUES($1,$2,$3,repeat('e',64),$4::jsonb)`,[tenantId,id,identityId,JSON.stringify({requestId:id,sponsorshipId,version,replayed:false})]);
     return id;
    };
    await s.query(`INSERT INTO event_sponsorships(tenant_id,event_id,sponsorship_id,party_id,title,amount_cents,currency,benefits,actor_identity_id,request_id)
      VALUES($1,$2,$3,$4,'Booth',5000,'CAD',$5::jsonb,$6,$7)`,[tenantId,eventId,sponsorshipId,funderId,JSON.stringify(benefits),identityId,await receipt(1)]);
    await s.query(`INSERT INTO event_sponsorship_actions(tenant_id,event_id,sponsorship_id,version,action,benefit_index,completed,actor_identity_id,request_id)
      VALUES($1,$2,$3,3,'benefit',0,true,$4,$5)`,[tenantId,eventId,sponsorshipId,identityId,await receipt(3)]);
    await s.query(`INSERT INTO event_sponsorship_actions(tenant_id,event_id,sponsorship_id,version,action,gift_id,gift_version,amount_cents,gift_date,actor_identity_id,request_id)
      VALUES($1,$2,$3,2,'link',$4,1,2200,'2026-02-01',$5,$6)`,[tenantId,eventId,sponsorshipId,sponsorGift,identityId,await receipt(2)]);
    await s.query('COMMIT');
   }catch(error){await s.query('ROLLBACK');throw error;}
  });
  const volunteerReceipt=await sourcePool.withTransaction(tenantId,async s=>{
   await s.query("INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state,enabled_at) VALUES($1,'volunteer','enabled',now())",[tenantId]);
   const result=await seedVolunteerHistory(s,tenantId,identityId,[partyId]);
   await s.query("UPDATE wimblo_platform.tenant_modules SET state='disabled',enabled_at=NULL WHERE tenant_id=$1 AND module_key='volunteer'",[tenantId]);
   return result;
  });
  // Exercise owner-only replay with an already cancelled signup and disabled Volunteer.
  // The last submission changed actor. The reviewer must differ from that actor, even on reversal.
  const hours=[
   {version:1,action:'submitted',minutes:45,actor:identityId,reason:null},
   {version:2,action:'rejected',minutes:45,actor:creator,reason:'Check finish time'},
   {version:3,action:'submitted',minutes:50,actor:creator,reason:null},
   {version:4,action:'approved',minutes:50,actor:identityId,reason:null},
   {version:5,action:'reversed',minutes:50,actor:identityId,reason:'Duplicate paper entry'}
  ];
  const restoreHours=entries=>source.owner.withTransaction(tenantId,async s=>{
   const {opportunityId,shiftId,signupId}=volunteerReceipt;
   for(const {version,action,minutes,actor,reason} of [...entries].reverse()){
    const requestId=randomUUID(),status=action==='submitted'?'pending':action;
    const result={requestId,opportunityId,signupId,version,status,replayed:false};
    await s.query(`INSERT INTO volunteer_hour_events(tenant_id,opportunity_id,shift_id,signup_id,version,action,starts_at,
     ends_at,minutes,actor_identity_id,reason,request_id)
     VALUES($1,$2,$3,$4,$5,$6,'2026-02-01T11:00:00Z',$7::timestamptz,$8,$9,$10,$11)`,
     [tenantId,opportunityId,shiftId,signupId,version,action,'2026-02-01T11:'+minutes+':00Z',minutes,actor,reason,requestId]);
    await s.query(`INSERT INTO volunteer_requests(tenant_id,request_id,actor_identity_id,request_sha256,result)
     VALUES($1,$2,$3,repeat('a',64),$4::jsonb)`,[tenantId,requestId,actor,JSON.stringify(result)]);
   }
   await s.query('SET CONSTRAINTS ALL IMMEDIATE');
  });
  await assert.rejects(()=>restoreHours(hours.slice(0,4)),/Cancelled signup has incompatible service history/);
  await assert.rejects(()=>restoreHours(hours.map(row=>row.version===5?{...row,actor:creator}:row)),/Another person must review/);
  await assert.rejects(()=>restoreHours(hours.map(row=>row.version===5?{...row,minutes:49}:row)),/cannot change submitted hours/);
  await restoreHours(hours);
  const accessScope={tenantId,actor:identityId,identityId:helper,partyId,opportunityId:volunteerReceipt.opportunityId};
  // Check historical grants against the actual membership version before they can be replayed.
  await assert.rejects(()=>source.owner.withTransaction(tenantId,async s=>{
   await volunteerAccess(s,{...accessScope,version:1,assigned:true,membershipVersion:2});
   await s.query('SET CONSTRAINTS ALL IMMEDIATE');
  }),/Restore the matching membership history/);
  await source.owner.withTransaction(tenantId,async s=>{
   await volunteerAccess(s,{...accessScope,version:2,assigned:false});
   await volunteerAccess(s,{...accessScope,version:1,assigned:true});
   await s.query('SET CONSTRAINTS ALL IMMEDIATE');
  });
  // A closed past shift and a revoked grant must retain their exact disabled rule and withdrawn consent.
  const restoreReminders=({assignment=1,wrongReceipt=false,duplicate=false}={})=>source.owner.withTransaction(tenantId,async s=>{
   const {opportunityId,shiftId}=volunteerReceipt;
   const receipt=async(actor,result)=>s.query(`INSERT INTO volunteer_requests(tenant_id,request_id,actor_identity_id,request_sha256,result)
     VALUES($1,$2,$3,repeat('c',64),$4::jsonb)`,[tenantId,result.requestId,actor,JSON.stringify(result)]);
   for(const version of [2,1]){
    const enabled=version===1,ruleId=randomUUID(),personalId=randomUUID();
    await s.query(`INSERT INTO volunteer_reminder_rules(tenant_id,opportunity_id,shift_id,version,enabled,lead_minutes,actor_identity_id,request_id)
      VALUES($1,$2,$3,$4,$5,180,$6,$7)`,[tenantId,opportunityId,shiftId,version,enabled,identityId,ruleId]);
    await receipt(identityId,{requestId:ruleId,opportunityId,shiftId,version,enabled,leadMinutes:wrongReceipt?181:180,replayed:false});
    await s.query(`INSERT INTO volunteer_reminder_preferences(tenant_id,opportunity_id,identity_id,assignment_version,version,enabled,request_id)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,[tenantId,opportunityId,helper,assignment,version,enabled||duplicate,personalId]);
    await receipt(helper,{requestId:personalId,opportunityId,version,enabled:enabled||duplicate,replayed:false});
   }
   await s.query('SET CONSTRAINTS ALL IMMEDIATE');
  });
  await assert.rejects(()=>restoreReminders({assignment:2}),/consent cannot belong to a revocation/);
  await assert.rejects(()=>restoreReminders({wrongReceipt:true}),/reminder requires its matching receipt/);
  await assert.rejects(()=>restoreReminders({duplicate:true}),/different reminder preference/);
  await restoreReminders();
  // Keep the decision chain even after a CRM edit invalidated the original grant.
  const marketingEmail=randomUUID();
  await sourcePool.withTransaction(tenantId,s=>s.query(`INSERT INTO contact_points
   (tenant_id,contact_id,party_id,type,normalized_value,display_value,is_primary,version)
   VALUES($1,$2,$3,'email','changed@example.invalid','changed@example.invalid',true,2)`,[tenantId,marketingEmail,partyId]));
  const decisions=['grant','suppress','release','grant'];
  const restoreMarketing=(actions,extra={})=>source.owner.withTransaction(tenantId,async s=>{
   for(let i=actions.length-1;i>=0;i--){
    await recordMarketingDecision(s,{tenantId,actor:identityId,partyId,contactId:marketingEmail,
     version:i+1,action:actions[i],extra});
   }
   await s.query('SET CONSTRAINTS ALL IMMEDIATE');
  });
  await assert.rejects(()=>restoreMarketing(['suppress','grant']),/Refresh email permission/);
  await assert.rejects(()=>restoreMarketing(decisions,{reason:'Never belongs on a receipt'}),/requires its matching receipt/);
  await restoreMarketing(decisions);
  const audienceId=randomUUID(),templateId=randomUUID(),originalBody='A sample\n2 < 3';
  const audiences=[
   {version:1,party_type:'all',tag:null,list_name:null},
   {version:2,party_type:'person',tag:'Donors > 500',list_name:'< 250'}
  ];
  const templates=[
   {version:1,body:originalBody,status:'draft'},
   {version:2,body:originalBody,status:'approved'},
   {version:3,body:'Revised sample',status:'draft'}
  ];
  const restoreDefinitions=({duplicate=false,tampered=false,wrongReceipt=false,invalidTag,invalidList}={})=>source.owner.withTransaction(tenantId,async s=>{
   const receipt=async result=>s.query(`INSERT INTO marketing_requests(tenant_id,request_id,actor_identity_id,request_sha256,result)
     VALUES($1,$2,$3,repeat('d',64),$4)`,[tenantId,result.requestId,identityId,JSON.stringify({...result,replayed:false})]);
   for(const {version,party_type,tag,list_name} of [...audiences].reverse()){
    const requestId=randomUUID();
    await s.query(`INSERT INTO marketing_audiences(tenant_id,audience_id,version,name,party_type,tag,list_name,actor_identity_id,request_id)
      VALUES($1,$2,$3,'Community',$4,$5,$6,$7,$8)`,[tenantId,audienceId,version,duplicate?'all':party_type,
      duplicate?null:invalidTag??tag,duplicate?null:invalidList??list_name,identityId,requestId]);
    await receipt({requestId,audienceId,version});
   }
   for(const {version,body,status} of [...templates].reverse()){
    const requestId=randomUUID();
    await s.query(`INSERT INTO marketing_templates(tenant_id,template_id,version,name,subject,body,status,actor_identity_id,request_id)
      VALUES($1,$2,$3,'Community','Updates',$4,$5,$6,$7)`,[tenantId,templateId,version,
      tampered&&version===2?'Unreviewed':body,status,identityId,requestId]);
    await receipt({requestId,templateId,version,status:wrongReceipt?'draft':status});
   }
   await s.query('SET CONSTRAINTS ALL IMMEDIATE');
  });
  for(const invalid of ['Donors,Members','<b>Markup</b>','Two\twords']){
   for(const field of ['invalidTag','invalidList']){
    await assert.rejects(()=>restoreDefinitions({[field]:invalid}),error=>error.detail?.pgCode==='23514');
   }
  }
  await assert.rejects(()=>restoreDefinitions({duplicate:true}),/must change the latest definition/);
  await assert.rejects(()=>restoreDefinitions({tampered:true}),/exact draft/);
  await assert.rejects(()=>restoreDefinitions({wrongReceipt:true}),/requires its matching receipt/);
  await restoreDefinitions();
  // The approved snapshot predates a withdrawal, a contact edit and a
  // template revision. Restore from frozen facts, never today's recipients.
  const campaignId=randomUUID(),campaignHeader={audienceId,version:2};
  const historical={partyId,partyName:'Recovered customer',partyVersion:1,contactId:marketingEmail,
   contactVersion:1,email:'previous@example.invalid',consent:'granted',consentVersion:1,profileVersion:1};
  const digestFor=facts=>sha256(canonicalJson(campaignHeader)+'\n'+canonicalJson(facts)+'\n');
  const restoreCampaign=({tampered=false,missing=false,wrongReceipt=false,overrides={},unapproved=false}={})=>
   source.owner.withTransaction(tenantId,async s=>{
    const facts={...historical,...overrides};
    for(const version of [3,2,1]){
     const requestId=randomUUID(),status=version===2?'approved':'draft';
     const recipientCount=version===2?1:null,sourceDigest=version===2?digestFor(facts):null;
     await s.query(`INSERT INTO marketing_campaigns(tenant_id,campaign_id,version,name,audience_id,audience_version,
       template_id,template_version,status,recipient_count,source_digest,actor_identity_id,request_id)
       VALUES($1,$2,$3,'Local campaign',$4,2,$5,$6,$7,$8,$9,$10,$11)`,
      [tenantId,campaignId,version,audienceId,templateId,unapproved?1:2,status,recipientCount,sourceDigest,identityId,requestId]);
     const result={requestId,campaignId,version,status,recipientCount,sourceDigest:wrongReceipt?null:sourceDigest,replayed:false};
     await s.query(`INSERT INTO marketing_requests(tenant_id,request_id,actor_identity_id,request_sha256,result)
       VALUES($1,$2,$3,repeat('c',64),$4)`,[tenantId,requestId,identityId,JSON.stringify(result)]);
    }
    if(!missing)await s.query(`INSERT INTO marketing_recipients(tenant_id,campaign_id,campaign_version,position,
      party_id,party_name,party_version,contact_id,email,contact_version,consent_version,profile_version)
      VALUES($1,$2,2,1,$3,$4,$5,$6,$7,1,$8,$9)`,
     [tenantId,campaignId,partyId,facts.partyName,facts.partyVersion,marketingEmail,tampered?'wrong@example.invalid':facts.email,facts.consentVersion,facts.profileVersion]);
    await s.query('SET CONSTRAINTS ALL IMMEDIATE');
   });
  for(const invalid of [{tampered:true},{missing:true},{overrides:{consentVersion:2}},
   {overrides:{partyName:'Invented name'}},{overrides:{partyVersion:2}},
   {overrides:{profileVersion:2}},{overrides:{profileVersion:3}}])
   await assert.rejects(()=>restoreCampaign(invalid),/Campaign snapshot does not match/);
  await assert.rejects(()=>restoreCampaign({unapproved:true}),/approved template/);
  await assert.rejects(()=>restoreCampaign({wrongReceipt:true}),/Campaign requires its matching receipt/);
  await restoreCampaign();
  // An old simulation may refer to a superseded campaign and withdrawn
  // contact. Its one verified completion still records zero messages sent.
  const simulation={tenantId,campaignId,version:2,runId:randomUUID(),simulatedCount:1,
   eventId:randomUUID(),kind:'simulation_completed',at:'2026-11-10T14:15:16.987Z'};
  const eventDigest=sha256(canonicalJson(simulation));
  const restoreSimulation=({missing=false,sent=0,tampered=false,digest=digestFor(historical),version=2}={})=>
   source.owner.withTransaction(tenantId,async s=>{
    const requestId=randomUUID();
    const {runId,eventId,simulatedCount,kind,at}=simulation;
    await s.query(`INSERT INTO marketing_test_runs(tenant_id,run_id,campaign_id,campaign_version,simulated_count,
       source_digest,actor_identity_id,request_id,at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
     [tenantId,runId,campaignId,version,simulatedCount,digest,identityId,requestId,'2026-11-10T14:15:16.981Z']);
    if(!missing)await s.query(`INSERT INTO marketing_test_events(tenant_id,event_id,run_id,kind,payload_sha256,at)
      VALUES($1,$2,$3,$4,$5,$6)`,[tenantId,tampered?randomUUID():eventId,runId,kind,eventDigest,at]);
    const result={requestId,campaignId,version,runId,simulatedCount,sent,replayed:false};
    await s.query(`INSERT INTO marketing_requests(tenant_id,request_id,actor_identity_id,request_sha256,result)
      VALUES($1,$2,$3,repeat('b',64),$4)`,[tenantId,requestId,identityId,JSON.stringify(result)]);
    await s.query('SET CONSTRAINTS ALL IMMEDIATE');
   });
  await assert.rejects(()=>restoreSimulation({version:3}),/exact approved snapshot/);
  await assert.rejects(()=>restoreSimulation({digest:'0'.repeat(64)}),/exact approved snapshot/);
  await assert.rejects(()=>restoreSimulation({tampered:true}),/event does not match/);
  await assert.rejects(()=>restoreSimulation({missing:true}),/matching event and zero-send receipt/);
  await assert.rejects(()=>restoreSimulation({sent:1}),/matching event and zero-send receipt/);
  await restoreSimulation();
  const programPlan=randomUUID(),termId=randomUUID(),nextId=randomUUID();
  const restoreTerms=({overlap=false,gap=false,wrongReceipt=false,wrongCopy=false,duplicate=false}={})=>
   source.owner.withTransaction(tenantId,async s=>{
    const write=revision=>recordProgramRevision(s,{tenantId,actor:identityId,planId:programPlan,partyId,...revision});
    // Restore unordered names and terms. A later retirement leaves the original decisions intact.
    await write({version:3,name:'Revised plan',active:false,at:'2024-05-30T10:00:00Z'});
    await write({version:1,at:'2024-01-01T10:00:00Z'});
    await write({version:2,name:'Revised plan',at:'2024-02-01T10:00:00Z'});
    const latest={enrollmentId:termId,planVersion:2,startsOn:'2024-03-01',endsOn:'2024-06-30'};
    await write({...latest,version:3,action:'cancel',at:'2024-04-03T00:30:00Z',planVersion:wrongCopy?1:2});
    await write({enrollmentId:termId,version:1,action:'enroll',at:'2024-01-01T12:00:00Z',startsOn:'2024-01-01',endsOn:'2024-02-29'});
    await write({...latest,version:2,action:'renew',at:'2024-02-29T23:15:00Z',startsOn:gap?'2024-03-02':latest.startsOn});
    await write({enrollmentId:nextId,version:1,action:'enroll',planVersion:2,at:'2024-04-03T01:00:00Z',
     startsOn:overlap?'2024-04-02':'2024-04-03',endsOn:'2024-05-31',wrongReceipt});
    if(duplicate){
     await write({planId:randomUUID(),name:'Active duplicate',at:'2024-06-01T00:00:00Z'});
     await write({planId:randomUUID(),name:'ACTIVE DUPLICATE',at:'2024-06-02T00:00:00Z'});
    }
    await s.query('SET CONSTRAINTS ALL IMMEDIATE');
   });
  await assert.rejects(()=>restoreTerms({duplicate:true}),/active membership plan already uses/);
  await assert.rejects(()=>restoreTerms({gap:true}),/term transition/);
  await assert.rejects(()=>restoreTerms({wrongCopy:true}),/term transition/);
  await assert.rejects(()=>restoreTerms({overlap:true}),/overlaps another enrollment/);
  await assert.rejects(()=>restoreTerms({wrongReceipt:true}),/requires its matching receipt/);
  await restoreTerms();
  // An old request remains private history after a term change and access revocation.
  const restoreMemberAccess=({membershipVersion=1,assignmentVersion=1,duplicate=false,wrongReceipt=false,late=false}={})=>
   source.owner.withTransaction(tenantId,async s=>{
    const receipt=(actor,at,result)=>s.query(`INSERT INTO membership_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,at)
      VALUES($1,$2,$3,repeat('f',64),$4,$5)`,[tenantId,result.requestId,actor,JSON.stringify({...result,replayed:false}),at]);
    for(const [version,termVersion,assigned,at] of [[2,3,false,'2024-04-10T00:00:00Z'],[1,1,true,'2024-01-03T00:00:00Z']]){
     const requestId=randomUUID();
     await s.query(`INSERT INTO membership_access_events(tenant_id,enrollment_id,identity_id,version,membership_version,
       term_version,assigned,reason,actor_identity_id,request_id,at)
       VALUES($1,$2,$3,$4,$5,$6,$7,'Personal access',$8,$9,$10)`,
      [tenantId,termId,helper,version,membershipVersion,termVersion,assigned,identityId,requestId,at]);
     await receipt(identityId,at,{requestId,enrollmentId:termId,identityId:helper,assigned,version});
    }
    for(const [version,requested,at] of [[2,duplicate,late?'2024-03-02T00:00:00Z':'2024-01-10T00:00:00Z'],[1,true,'2024-01-09T00:00:00Z']]){
     const requestId=randomUUID();
     await s.query(`INSERT INTO membership_renewal_requests(tenant_id,enrollment_id,identity_id,assignment_version,
       term_version,version,requested,request_id,at) VALUES($1,$2,$3,$4,1,$5,$6,$7,$8)`,
      [tenantId,termId,helper,assignmentVersion,version,requested,requestId,at]);
     await receipt(helper,at,{requestId,enrollmentId:termId,requested,requestVersion:wrongReceipt?3:version});
    }
    await s.query('SET CONSTRAINTS ALL IMMEDIATE');
   });
  await assert.rejects(()=>restoreMemberAccess({membershipVersion:2}),/matching helper membership/);
  await assert.rejects(()=>restoreMemberAccess({assignmentVersion:2}),/matching grant/);
  await assert.rejects(()=>restoreMemberAccess({duplicate:true}),/Renewal request has changed/);
  await assert.rejects(()=>restoreMemberAccess({late:true}),/Membership term has changed/);
  await assert.rejects(()=>restoreMemberAccess({wrongReceipt:true}),/access requires its matching receipt/);
  // Re-enabling Core or the suspended identity must never expose two
  // simultaneous grants for the same enrollment after recovery.
  for(const gate of ['core','identity']){
   await assert.rejects(()=>source.owner.withTransaction(tenantId,async s=>{
    const other=randomUUID(),at='2024-04-07T00:00:00Z';
    await s.query(`INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash,status)
     VALUES($1,$2,'Other helper','x',$3)`,[other,other+'@example.invalid',gate==='identity'?'suspended':'active']);
    await s.query(`INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status)
     VALUES($1,$2,$3,'helper','active')`,[randomUUID(),tenantId,other]);
    if(gate==='core')await s.query("UPDATE wimblo_platform.tenant_modules SET state='suspended' WHERE tenant_id=$1 AND module_key='core'",[tenantId]);
    for(const member of [other,helper]){
     const requestId=randomUUID();
     await s.query(`INSERT INTO membership_access_events(tenant_id,enrollment_id,identity_id,version,membership_version,
       term_version,assigned,reason,actor_identity_id,request_id,at)
       VALUES($1,$2,$3,1,1,1,true,'Access conflict',$4,$5,$6)`,[tenantId,nextId,member,identityId,requestId,at]);
     const result={requestId,enrollmentId:nextId,identityId:member,assigned:true,version:1,replayed:false};
     await s.query(`INSERT INTO membership_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,at)
       VALUES($1,$2,$3,repeat('a',64),$4,$5)`,[tenantId,requestId,identityId,JSON.stringify(result),at]);
    }
    await s.query('SET CONSTRAINTS ALL IMMEDIATE');
   }),/Revoke the prior membership assignment first/);
  }
  await restoreMemberAccess();
  // These are internal assessment facts only. The earlier term was voided
  // after cancellation, while the renewal retains its separate amount.
  const duesFacts=[
   {termVersion:1,version:1,enrollmentVersion:1,status:'assessed',amount:'9007199254740991',currency:'KWD',scale:3,at:'2024-01-12T10:00:00Z'},
   {termVersion:1,version:2,enrollmentVersion:3,status:'void',amount:'9007199254740991',currency:'KWD',scale:3,at:'2024-06-01T10:00:00Z'},
   {termVersion:2,version:1,enrollmentVersion:2,status:'assessed',amount:'123',currency:'JPY',scale:0,at:'2024-03-01T10:00:00Z'}
  ];
  const restoreDues=({voidChanges={},renewalChanges={},wrongReceipt=false}={})=>source.owner.withTransaction(tenantId,async s=>{
   for(const row of [{...duesFacts[1],...voidChanges},{...duesFacts[2],...renewalChanges},duesFacts[0]]){
    const {termVersion,version,enrollmentVersion,status,amount,currency,scale,at}=row;
    const requestId=randomUUID(),result={requestId,enrollmentId:termId,termVersion,version,status,replayed:false};
    if(wrongReceipt)result.amountMinor=Number(amount);
    await s.query(`INSERT INTO membership_dues(tenant_id,enrollment_id,term_version,version,enrollment_version,status,
       amount_minor,currency,currency_scale,reason,actor_identity_id,request_id,at,due_on)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'Internal record',$10,$11,$12,$12::timestamptz::date)`,
     [tenantId,termId,termVersion,version,enrollmentVersion,status,amount,currency,scale,identityId,requestId,at]);
    await s.query(`INSERT INTO membership_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,at)
       VALUES($1,$2,$3,repeat('d',64),$4,$5)`,[tenantId,requestId,identityId,JSON.stringify(result),at]);
   }
   await s.query('SET CONSTRAINTS ALL IMMEDIATE');
  });
  await assert.rejects(()=>restoreDues({voidChanges:{amount:'9007199254740990'}}),/void the exact assessment/);
  await assert.rejects(()=>restoreDues({voidChanges:{currency:'BHD'}}),/void the exact assessment/);
  await assert.rejects(()=>restoreDues({voidChanges:{enrollmentVersion:2}}),/Enrollment changed/);
  await assert.rejects(()=>restoreDues({renewalChanges:{enrollmentVersion:3,at:'2024-04-05T10:00:00Z'}}),/uncancelled enrollment/);
  await assert.rejects(()=>restoreDues({wrongReceipt:true}),/require their matching receipt/);
  await restoreDues();
  // Restore out of order. A closed service case retains its original queue
  // revision and past owner after routing and queue retirement.
  const intakeQueue=randomUUID(),reviewQueue=randomUUID(),recoveryCaseId=randomUUID();
  const targetTime='2025-02-07T08:09:10.123Z';
  const attention=(version,action,status,dueAt,escalated)=>({
   version,action,status,dueAt,escalated,queueId:reviewQueue,queueVersion:2,owner:identityId,at:`2025-01-${version+2}T11:00:00Z`
  });
  const serviceHistory=[
   {version:1,action:'create',status:'open',queueId:intakeQueue,queueVersion:1,owner:null,at:'2025-01-02T10:00:00Z'},
   {version:2,action:'assign',status:'open',queueId:intakeQueue,queueVersion:1,owner:identityId,at:'2025-01-03T10:00:00Z'},
   {version:3,action:'wait',status:'waiting',queueId:intakeQueue,queueVersion:1,owner:identityId,at:'2025-01-04T10:00:00Z'},
   {version:4,action:'move',status:'waiting',queueId:reviewQueue,queueVersion:1,owner:identityId,at:'2025-01-05T10:00:00Z'},
   {version:5,action:'resume',status:'open',queueId:reviewQueue,queueVersion:2,owner:identityId,at:'2025-01-07T10:00:00Z'},
   {version:6,action:'close',status:'closed',queueId:reviewQueue,queueVersion:2,owner:identityId,at:'2025-01-08T10:00:00Z'},
   {version:7,action:'reopen',status:'open',queueId:reviewQueue,queueVersion:2,owner:identityId,at:'2025-01-09T10:00:00Z'},
   {version:8,action:'close',status:'closed',queueId:reviewQueue,queueVersion:2,owner:identityId,at:'2025-01-10T10:00:00Z'},
   attention(9,'reopen','open',null,false),
   attention(10,'deadline','open',targetTime,false),
   attention(11,'escalate','open',targetTime,true),
   attention(12,'wait','waiting',targetTime,true),
   attention(13,'resolve-escalation','waiting',targetTime,false),
   attention(14,'escalate','waiting',targetTime,true),
   attention(15,'close','closed',targetTime,false),
   attention(16,'reopen','open',null,false)
  ].map(row=>({dueAt:null,escalated:false,...row}));
  const restoreService=({change={},revision=4,duplicate=false,raced=false}={})=>source.owner.withTransaction(tenantId,async s=>{
   const save=row=>recordServiceRevision(s,{tenantId,actor:identityId,...row});
   await save({queueId:reviewQueue,version:2,name:'Prior review',active:false,at:raced?'2025-01-05T09:00:00Z':'2025-01-06T10:00:00Z'});
   await save({queueId:reviewQueue,name:'Review',at:'2025-01-01T10:00:00Z'});
   await save({queueId:intakeQueue,name:'Intake',at:'2025-01-01T10:00:00Z'});
   if(duplicate)await save({queueId:randomUUID(),name:'INTAKE',at:'2025-01-01T10:30:00Z'});
   for(const row of [...serviceHistory].reverse())await save({caseId:recoveryCaseId,partyId,...row,...(row.version===revision?change:{})});
   await s.query('SET CONSTRAINTS ALL IMMEDIATE');
  });
  await assert.rejects(()=>restoreService({duplicate:true}),/active queue already uses/);
  await assert.rejects(()=>restoreService({raced:true}),/Invalid service queue revision/);
  await assert.rejects(()=>restoreService({change:{owner:null}}),/Case revision does not match/);
  await assert.rejects(()=>restoreService({change:{subject:'Changed'}}),/Case revision does not match/);
  await assert.rejects(()=>restoreService({change:{status:'open'}}),/Invalid service case transition/);
  await assert.rejects(()=>restoreService({change:{wrongReceipt:true}}),/requires its matching receipt/);
  for(const [revision,change] of [[10,{dueAt:null}],[11,{escalated:false}],[12,{dueAt:null}],
    [13,{escalated:true}],[15,{escalated:true}],[16,{dueAt:targetTime}]]){
   await assert.rejects(()=>restoreService({revision,change}),/Invalid service deadline or escalation change/);
  }
  await restoreService();
  const serviceLink={caseId:recoveryCaseId,version:12,taskId:randomUUID(),requestId:randomUUID(),replayed:false};
  const restoreCaseTask=({version=12,at='2025-01-14T14:30:00Z',wrongReceipt=false,wrongCreator=false,eventTask=false}={})=>
   source.owner.withTransaction(tenantId,async s=>{
    const linkedId=eventTask?followUp.taskId:serviceLink.taskId;
    if(!eventTask){
     // A legitimate later Core edit need not preserve the task's initial state.
     await s.query(`INSERT INTO crm_tasks(tenant_id,task_id,subject_id,title,details,status,owner_identity_id,
       due_at,completed_at,version,created_at,updated_at)
       VALUES($1,$2,$3,'Updated Core task','Updated notes','completed',$4,NULL,'2025-01-17T00:00:00Z',2,$5,'2025-01-17T00:00:00Z')`,
      [tenantId,linkedId,partyId,identityId,at]);
     await s.query(`INSERT INTO crm_task_events(tenant_id,event_id,task_id,subject_id,action,actor_identity_id,occurred_at)
       VALUES($1,$2,$3,$4,'created',$5,$6),($1,$7,$3,$4,'completed',$8,'2025-01-17T00:00:00Z')`,
      [tenantId,randomUUID(),linkedId,partyId,wrongCreator?helper:identityId,at,randomUUID(),identityId]);
    }
    await s.query(`INSERT INTO service_case_tasks(tenant_id,case_id,case_version,task_id,actor_identity_id,request_id,at)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,[tenantId,recoveryCaseId,version,linkedId,identityId,serviceLink.requestId,at]);
    const result={...serviceLink,taskId:linkedId,version:wrongReceipt?version+1:version};
    await s.query(`INSERT INTO service_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,at)
      VALUES($1,$2,$3,repeat('c',64),$4,$5)`,[tenantId,serviceLink.requestId,identityId,JSON.stringify(result),at]);
    await s.query('SET CONSTRAINTS ALL IMMEDIATE');
   });
  for(const invalid of [{wrongCreator:true},{eventTask:true},{version:11},{version:15,at:'2025-01-17T15:00:00Z'}])
   await assert.rejects(()=>restoreCaseTask(invalid),/current case and matching Core task/);
  await assert.rejects(()=>restoreCaseTask({wrongReceipt:true}),/matching receipt/);
  await restoreCaseTask();
  // Recovery must accept an out-of-order revision stream. A simulated
  // capture retains its own precise test timestamp and original amount.
  const capturedIntent=randomUUID(),cancelledIntent=randomUUID(),captureId=randomUUID();
  const restorePayment=({change={},initial={},cancelled=false}={})=>source.owner.withTransaction(tenantId,async s=>{
   const base={tenantId,actor:identityId,partyId,intentId:cancelled?cancelledIntent:capturedIntent};
   const final=await recordPaymentRevision(s,{...base,version:2,status:cancelled?'cancelled':'simulated',
    eventId:captureId,at:'2025-01-18T10:01:22.000Z',...change});
   await recordPaymentRevision(s,{...base,at:'2025-01-18T10:00:00.000Z',...initial});
   await s.query('SET CONSTRAINTS ALL IMMEDIATE');
   return final;
  });
  await assert.rejects(()=>restorePayment({change:{wrongReceipt:true}}),/requires its matching receipt/);
  await assert.rejects(()=>restorePayment({change:{noCapture:true}}),/matching simulated capture/);
  await assert.rejects(()=>restorePayment({change:{eventAmount:12}}),/matching simulated capture/);
  await assert.rejects(()=>restorePayment({change:{amount:12}}),/Invalid payment intent revision/);
  await assert.rejects(()=>restorePayment({change:{at:'2025-01-18T09:00:00Z'}}),/Invalid payment intent revision/);
  await assert.rejects(()=>restorePayment({change:{partyVersion:2147483647},initial:{partyVersion:2147483647}}),/current eligible party/);
  await assert.rejects(()=>restorePayment({cancelled:true,change:{extraCapture:true}}),/matching simulated payment/);
  const capturedReceipt=await restorePayment(),cancelledReceipt=await restorePayment({cancelled:true});
  // A release restores the entire hold. A loss consumes the hold permanently.
  // Repeated partial refunds use the same original currency and amount after recovery.
  const adjustments=[
   ['refund',37],['dispute',50],['refund',26],['release',50],
   ['dispute',20],['loss',20],['refund',9007199254740908]
  ].map(([eventType,eventAmount],offset)=>({version:offset+3,eventType,eventAmount,eventId:randomUUID()}));
  const restoreAdjustments=rows=>source.owner.withTransaction(tenantId,async s=>{
   const receipts=[];
   for(const row of [...rows].reverse())receipts.unshift(await recordPaymentRevision(s,{
    tenantId,actor:identityId,partyId,intentId:capturedIntent,at:'2025-01-18T10:02:00.000Z',status:'simulated',...row
   }));
   await s.query('SET CONSTRAINTS ALL IMMEDIATE');
   return receipts;
  });
  const invalidAdjustment=(index,change)=>[...adjustments.slice(0,index),{...adjustments[index],...change}];
  for(const rows of [
   invalidAdjustment(0,{eventType:'loss'}),
   invalidAdjustment(2,{eventType:'dispute'}),
   invalidAdjustment(2,{eventAmount:9007199254740905}),
   invalidAdjustment(3,{eventAmount:49}),
   invalidAdjustment(4,{eventType:'release'}),
   invalidAdjustment(5,{eventAmount:21}),
   invalidAdjustment(6,{eventAmount:9007199254740909})
  ])await assert.rejects(()=>restoreAdjustments(rows),/Invalid simulated payment adjustment balance/);
  await assert.rejects(()=>restoreAdjustments(invalidAdjustment(0,{wrongReceipt:true})),/requires its matching receipt/);
  await assert.rejects(()=>restoreAdjustments(invalidAdjustment(0,{noCapture:true})),/requires its matching adjustment/);
  await assert.rejects(()=>restoreAdjustments(invalidAdjustment(0,{amount:50})),/Invalid payment intent revision/);
  await assert.rejects(()=>restoreAdjustments(invalidAdjustment(0,{intentId:cancelledIntent})),/Invalid payment intent revision/);
  const adjustmentReceipts=await restoreAdjustments(adjustments);
  // An intent may be matched and released before its first correction,
  // then matched again after the test refund and loss history is complete.
  const originalSettlement=randomUUID(),finalSettlement=randomUUID(),postingId=randomUUID();
  const restoreSettlement=({settlementId=finalSettlement,intentVersion=9,fee=0,refund=9007199254740971,loss=20,
   steps=[['create','10:03:00'],['match','10:04:00'],['unmatch','10:05:00'],['match','10:06:00'],['post','10:07:00']],
   wrongPosting=false,missingPosting=false,wrongReceipt=false}={})=>source.owner.withTransaction(tenantId,async s=>{
   const gross=9007199254740991,net=gross-fee-refund-loss,receipts=[];
   for(let version=steps.length;version>0;version--){
    const [action,time]=steps[version-1],at='2025-01-18T'+time+'Z',requestId=randomUUID();
    const status=action==='post'?'posted':action==='match'?'matched':'unmatched';
    const linked=status!=='unmatched',reference=action==='post'?postingId:null;
    await s.query(`INSERT INTO payment_settlements(tenant_id,settlement_id,version,action,status,intent_id,intent_version,
       currency,currency_scale,gross_minor,fee_minor,refund_minor,loss_minor,net_minor,posting_id,actor_identity_id,request_id,at)
      VALUES($1,$2,$3,$4,$5,$6,$7,'KWD',3,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [tenantId,settlementId,version,action,status,linked?capturedIntent:null,linked?intentVersion:null,
       gross,fee,refund,loss,net,reference,identityId,requestId,at]);
    if(reference&&!missingPosting)await s.query(`INSERT INTO payment_postings(tenant_id,posting_id,settlement_id,
       settlement_version,intent_id,intent_version,currency,currency_scale,net_minor,actor_identity_id,request_id,at)
      VALUES($1,$2,$3,$4,$5,$6,'KWD',3,$7,$8,$9,$10)`,
      [tenantId,postingId,settlementId,version,capturedIntent,intentVersion,wrongPosting?net+1:net,identityId,requestId,at]);
    const result={requestId,settlementId,version,status,postingId:wrongReceipt?null:reference,replayed:false};
    await s.query(`INSERT INTO payment_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,at)
      VALUES($1,$2,$3,repeat('b',64),$4,$5)`,[tenantId,requestId,identityId,JSON.stringify(result),at]);
    receipts.unshift(result);
   }
   await s.query('SET CONSTRAINTS ALL IMMEDIATE');
   return receipts;
  });
  const releasedMatch={settlementId:originalSettlement,intentVersion:2,refund:0,loss:0,fee:24,
   steps:[['create','10:01:23'],['match','10:01:24'],['unmatch','10:01:46']]};
  await assert.rejects(()=>restoreSettlement({...releasedMatch,steps:[...releasedMatch.steps.slice(0,2),['unmatch','10:02:01']]}),
   /current simulated intent/);
  await restoreSettlement(releasedMatch);
  await assert.rejects(()=>restoreSettlement({...releasedMatch,settlementId:randomUUID()}),/already matched/);
  await assert.rejects(()=>restoreSettlement({loss:19}),/does not reconcile/);
  await assert.rejects(()=>restoreSettlement({wrongPosting:true}),/Posting must match/);
  await assert.rejects(()=>restoreSettlement({missingPosting:true}),/matching posting/);
  await assert.rejects(()=>restoreSettlement({wrongReceipt:true}),/matching receipt/);
  await assert.rejects(()=>restoreSettlement({intentVersion:4,refund:37,loss:0,
   steps:[['create','10:02:00'],['match','10:02:00'],['unmatch','10:02:00']]}),/does not reconcile/);
  const settlementReceipts=await restoreSettlement();
  await assert.rejects(()=>restoreSettlement({settlementId:randomUUID(),steps:[['create','10:08:00'],['match','10:08:01']]}),
   /already matched/);
  // Keep comparisons to the then-current assessment and sponsorship
  // after cancellation, void or refund. No new gift or program fact.
  const duesPosting=randomUUID(),giftPosting=randomUUID(),legacyPosting=randomUUID();
  const comparisonPostings=[
   {settlementId:duesPosting,partyId,amount:9007199254740991,currency:'KWD',scale:3,at:'2024-01-14T10:00:00Z'},
   {settlementId:giftPosting,partyId,amount:501,currency:'CAD',scale:2,at:'2025-12-30T10:00:00Z'},
   {settlementId:legacyPosting,partyId:funderId,amount:2200,currency:'CAD',scale:2,at:'2026-02-03T10:00:00Z'}
  ];
  await source.owner.withTransaction(tenantId,async s=>{
   for(const row of comparisonPostings)await recordSourcePosting(s,{tenantId,actor:identityId,...row});
  });
  const comparisonHistory=[
   {settlementId:duesPosting,enrollmentId:termId,termVersion:1,at:'2024-01-15T10:00:00Z'},
   {settlementId:giftPosting,giftId,at:'2026-01-03T10:00:00Z'},
   {settlementId:giftPosting,giftId,version:2,linked:false,at:'2026-01-05T10:00:00Z'},
   {settlementId:legacyPosting,giftId:sponsorGift,at:'2026-02-04T10:00:00Z'}
  ];
  const restoreComparisons=rows=>source.owner.withTransaction(tenantId,async s=>{
   const results=[];
   for(const row of [...rows].reverse())results.unshift(await recordSourceComparison(s,{tenantId,actor:identityId,...row}));
   await s.query('SET CONSTRAINTS ALL IMMEDIATE');
   return results;
  });
  const [duesLink,giftLink,giftUnlink,sponsorLink]=comparisonHistory;
  await assert.rejects(()=>restoreComparisons([{...duesLink,at:'2024-04-10T10:00:00Z'}]),/eligible matching assessment/);
  await assert.rejects(()=>restoreComparisons([{...duesLink,sourceVersion:2,at:'2024-06-10T10:00:00Z'}]),/eligible matching assessment/);
  // Dated 2 January: a workspace ahead of UTC may be one day on, never two.
  await assert.rejects(()=>restoreComparisons([{...giftLink,at:'2025-12-31T11:00:00Z'}]),/eligible matching gift/);
  await assert.rejects(()=>restoreComparisons([{...giftLink,settlementId:finalSettlement}]),/amount still held/);
  await assert.rejects(()=>restoreComparisons([{...giftLink,wrongReceipt:true}]),/matching receipt/);
  await assert.rejects(()=>restoreComparisons([giftLink,{...giftUnlink,sourceVersion:2}]),/Invalid payment source revision/);
  for(const sourceVersion of [2,3])await assert.rejects(()=>restoreComparisons([{...sponsorLink,sourceVersion}]),/eligible matching gift/);
  const comparisonReceipts=await restoreComparisons(comparisonHistory);
  // Restore the revocation before its opt-in. There is no task snapshot
  // or recommendation in either the decision history or the exact receipt.
  const policyDecisions=[
   {version:1,enabled:true,at:'2025-01-09T09:12:34.567Z',requestId:randomUUID()},
   {version:2,enabled:false,at:'2025-01-09T09:12:35.678Z',requestId:randomUUID()}
  ];
  const restorePolicy=({initial=true,change={},extra=false,orphan=false}={})=>source.owner.withTransaction(tenantId,async s=>{
   for(const row of [{...policyDecisions[1],...change},...(initial?[policyDecisions[0]]:[])]){
    const {version,enabled,requestId,at}=row;
    if(!orphan)await s.query(`INSERT INTO intelligence_policy_events(tenant_id,version,enabled,actor_identity_id,request_id,at)
      VALUES($1,$2,$3,$4,$5,$6)`,[tenantId,version,enabled,identityId,requestId,at]);
    const result={requestId,version,enabled,replayed:false};
    if(extra)result.title='Unexpected task data';
    await s.query(`INSERT INTO intelligence_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,at)
      VALUES($1,$2,$3,repeat('e',64),$4,$5)`,[tenantId,requestId,identityId,JSON.stringify(result),at]);
   }
   await s.query('SET CONSTRAINTS ALL IMMEDIATE');
  });
  await assert.rejects(()=>restorePolicy({initial:false}),/Invalid intelligence policy revision/);
  await assert.rejects(()=>restorePolicy({initial:false,change:{version:1}}),/Invalid intelligence policy revision/);
  await assert.rejects(()=>restorePolicy({change:{enabled:true}}),/Invalid intelligence policy revision/);
  await assert.rejects(()=>restorePolicy({change:{at:'2025-01-09T09:12:34.566Z'}}),/Invalid intelligence policy revision/);
  await assert.rejects(()=>restorePolicy({extra:true}),/matching receipt/);
  await assert.rejects(()=>restorePolicy({orphan:true}),/receipt requires its decision/);
  await restorePolicy();
  const backup=await createTenantBackup({repository:sourceRepository,encryptionKey:'d'.repeat(64),now:()=> '2026-11-11T12:00:00.000Z'});
  assert.ok(backup.manifest.digest.tenantData,'CRM tenant-table digest is missing from the backup manifest');
  for(const table of CRM_RECOVERY_TABLES)assert.ok(Object.hasOwn(backup.manifest.digest.tenantData,table),`${table} is absent from the backup manifest`);
  for(const table of TENANT_FOUNDATION_TABLES)assert.ok(Object.hasOwn(backup.manifest.digest.tenantData,table),`${table} is absent from the backup manifest`);
  for(const table of EXCLUDED_RECOVERY_TABLES)assert.equal(Object.hasOwn(backup.manifest.digest.tenantData,table),false,`${table} crossed its explicit backup boundary`);
  assert.equal(backup.manifest.digest.tenantData.parties.count,2);
  assert.equal(backup.manifest.digest.tenantData.sales_products.count,1);
  assert.equal(backup.manifest.digest.tenantData.sales_quote_drafts.count,drafts.length);
  assert.equal(backup.manifest.digest.tenantData.crm_notices.count,1);
  const live=await sourcePool.withTenantSession(tenantId,s=>s.query('SELECT enabled,key_hash,status FROM crm_connections JOIN crm_notices USING(tenant_id,credential_id)'));
  assert.deepEqual(live.rows,[{enabled:true,key_hash:'c'.repeat(64),status:'pending'}]);
  assert.equal(backup.manifest.digest.tenantData.crm_report_schedules.count,5);
  for(const table of TENANT_FOUNDATION_TABLES){
   const expected=table==='wimblo_platform.durable_jobs'?jobPayloadCases.length:
    table==='wimblo_platform.tenant_modules'?jsonVariants.length+2:
    table==='wimblo_platform.module_events'?jsonVariants.length+1:1;
   assert.equal(backup.manifest.digest.tenantData[table].count,expected,`${table} source rows were not captured`);
  }
  let targetFactoryCalls=0;
  await assert.rejects(()=>restoreTenantBackup({
   archive:backup.archive,encryptionKey:'d'.repeat(64),expectedTenantId:tenantId,
   createTargetRepository:()=>{targetFactoryCalls++;return targetRepository;}
  }),/control-plane prerequisite validation.*required/i);
  assert.equal(targetFactoryCalls,0,'restore target was opened before required control-plane validation');
  const validateTargetControlPlane=async requirements=>target.owner.withAdminSession(async session=>{
   const identities=await session.query('SELECT identity_id::text FROM wimblo_platform.global_identities WHERE identity_id=ANY($1::uuid[])',[requirements.identityIds]);
   const memberships=await session.query('SELECT identity_id::text FROM wimblo_platform.memberships WHERE tenant_id=$1 AND identity_id=ANY($2::uuid[])',[requirements.tenantId,requirements.membershipIdentityIds]);
   const teams=await session.query('SELECT team_id FROM wimblo_platform.core_teams WHERE tenant_id=$1 AND team_id=ANY($2::uuid[])',[requirements.tenantId,requirements.teamIds]);
   return {identityIds:identities.rows.map(row=>row.identity_id),membershipIdentityIds:memberships.rows.map(row=>row.identity_id),teamIds:teams.rows.map(row=>row.team_id)};
  });
  await target.owner.withAdminSession(session=>session.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Recovery owner','x')",[identityId,`recovery-${target.database}@example.invalid`]));
  await assert.rejects(()=>restoreTenantBackup({
   archive:backup.archive,encryptionKey:'d'.repeat(64),expectedTenantId:tenantId,
   validateControlPlanePrerequisites:validateTargetControlPlane,
   createTargetRepository:()=>{targetFactoryCalls++;return targetRepository;}
  }),/membership/i);
  assert.equal(targetFactoryCalls,0,'restore target was opened with incomplete control-plane prerequisites');
  const untouched=await targetPool.withTenantSession(tenantId,session=>session.query('SELECT count(*)::int AS count FROM parties'));
  assert.equal(untouched.rows[0].count,0,'failed prerequisite validation partially restored tenant rows');
  await target.owner.withAdminSession(session=>session.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'owner','active')",[randomUUID(),tenantId,identityId]));
  // Each specialist is referenced by one table only. Require both memberships
  // before opening a restore target, even when all other prerequisites exist.
  for(const id of [creator,quoteCreator]){
   await assert.rejects(()=>restoreTenantBackup({
    archive:backup.archive,encryptionKey:'d'.repeat(64),expectedTenantId:tenantId,
    validateControlPlanePrerequisites:requirements=>{
     assert.ok(requirements.membershipIdentityIds.includes(id),'Missing Sales creator in restore prerequisites');
     return validateTargetControlPlane(requirements);
    },
    createTargetRepository:()=>{targetFactoryCalls++;return targetRepository;}
   }),/membership/i);
   assert.equal(targetFactoryCalls,0,'missing Sales creator must stop restore before opening a target');
   await target.owner.withAdminSession(session=>addMembership(session,id));
  }
  await assert.rejects(()=>restoreTenantBackup({
   archive:backup.archive,encryptionKey:'d'.repeat(64),expectedTenantId:tenantId,validateControlPlanePrerequisites:validateTargetControlPlane,
   createTargetRepository:()=>{targetFactoryCalls++;return targetRepository;}
  }),/team/i);
  assert.equal(targetFactoryCalls,0);
  await target.owner.withAdminSession(s=>s.query("INSERT INTO wimblo_platform.core_teams(tenant_id,team_id,name,archived) VALUES($1,$2,'Archived sales',true)",[tenantId,teamId]));
  const restored=await restoreTenantBackup({
   archive:backup.archive,encryptionKey:'d'.repeat(64),expectedTenantId:tenantId,closeTarget:false,
   validateControlPlanePrerequisites:validateTargetControlPlane,
   createTargetRepository:()=>{targetFactoryCalls++;return targetRepository;}
  });
  assert.equal(targetFactoryCalls,1);
  try{
   assert.equal(restored.verification.verified,true);
   const pdfRow=await target.owner.withTransaction(tenantId,x=>x.query('SELECT content,content_sha256 FROM fundraising_document_files WHERE tenant_id=$1 AND document_id=$2',[tenantId,secondStatement.statementId]));
   assert.equal(pdfRow.rows[0].content_sha256,storedPdf.contentSha256);
   assert.deepEqual(pdfRow.rows[0].content,storedPdf.content);
   await assert.rejects(()=>target.owner.withTransaction(tenantId,x=>x.query("UPDATE fundraising_document_files SET renderer_version='x' WHERE tenant_id=$1",[tenantId])),/append-only/);
   const evidence=await verifyRestore({manifest:backup.manifest,source:sourceRepository,restored:restored.repository});
   assert.equal(evidence.verified,true);
   assert.equal(evidence.tenantData.parties.count,2);
   assert.equal(evidence.tenantData.fundraising_gift_imports.count,1);
   assert.equal(evidence.tenantData.fundraising_recognition_events.count,2);
   assert.equal(evidence.tenantData.fundraising_giving_statements.count,2);
   assert.equal(evidence.tenantData.fundraising_giving_statement_gifts.count,2);
   assert.equal(evidence.tenantData.grant_evidence_files.count,1);
   assert.equal(evidence.tenantData.grant_gift_links.count,1);
   for(const table of ['event_sessions','event_registrations','event_ticket_types'])assert.equal(evidence.tenantData[table].count,1);
   assert.equal(evidence.tenantData.event_activities.count,4);
   assert.equal(evidence.tenantData.event_requests.count,7);
   for(const table of ['volunteer_opportunities','volunteer_shifts','volunteer_signups'])
    assert.equal(evidence.tenantData[table].count,1,table);
   assert.equal(evidence.tenantData.volunteer_activities.count,5);
   assert.equal(evidence.tenantData.payment_intents.count,4+adjustments.length+2*comparisonPostings.length);
   assert.equal(evidence.tenantData.payment_requests.count,4+adjustments.length+8+5*comparisonPostings.length+comparisonHistory.length);
   assert.equal(evidence.tenantData.payment_events.count,1+adjustments.length+1*comparisonPostings.length);
   const recoveredPayments=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT i.status,i.amount_minor::text AS amount,i.currency,i.currency_scale,e.event_id,e.type,
      to_char(e.at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,r.result
      FROM payment_intents i JOIN payment_requests r USING(tenant_id,request_id)
      LEFT JOIN payment_events e ON e.tenant_id=i.tenant_id AND e.intent_id=i.intent_id AND e.intent_version=i.version
      WHERE i.tenant_id=$1 AND i.intent_id IN ($2,$3) AND i.version=2 ORDER BY i.status`,[tenantId,capturedIntent,cancelledIntent]));
   const recoveredAmount={amount:'9007199254740991',currency:'KWD',currency_scale:3};
   assert.deepEqual(recoveredPayments.rows,[
    {...recoveredAmount,status:'cancelled',event_id:null,type:null,at:null,result:cancelledReceipt},
    {...recoveredAmount,status:'simulated',event_id:captureId,type:'capture',at:'2025-01-18T10:01:22.843Z',result:capturedReceipt}
   ]);
   const recoveredAdjustments=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT i.version,e.type AS "eventType",e.amount_minor::text AS "eventAmount",e.event_id AS "eventId",r.result
      FROM payment_intents i JOIN payment_requests r USING(tenant_id,request_id)
      JOIN payment_events e ON e.tenant_id=i.tenant_id AND e.intent_id=i.intent_id AND e.intent_version=i.version
      WHERE i.tenant_id=$1 AND i.intent_id=$2 AND i.version>2 ORDER BY i.version`,[tenantId,capturedIntent]));
   assert.deepEqual(recoveredAdjustments.rows,adjustments.map((row,index)=>({
    ...row,eventAmount:String(row.eventAmount),result:adjustmentReceipts[index]
   })));
   assert.equal(evidence.tenantData.payment_settlements.count,8+3*comparisonPostings.length);
   assert.equal(evidence.tenantData.payment_postings.count,1+1*comparisonPostings.length);
   const recoveredSettlements=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT s.action,s.intent_version,p.posting_id,p.net_minor::text AS net,r.result
      FROM payment_settlements s JOIN payment_requests r USING(tenant_id,request_id)
      LEFT JOIN payment_postings p ON p.tenant_id=s.tenant_id AND p.posting_id=s.posting_id
      WHERE s.tenant_id=$1 AND s.settlement_id=$2 ORDER BY s.version`,[tenantId,finalSettlement]));
   assert.deepEqual(recoveredSettlements.rows,settlementReceipts.map((result,index)=>({
    action:['create','match','unmatch','match','post'][index],intent_version:result.status==='unmatched'?null:9,
    posting_id:result.postingId,net:result.postingId?'0':null,result
   })));
   assert.equal(evidence.tenantData.intelligence_requests.count,2);
   assert.equal(evidence.tenantData.intelligence_policy_events.count,2);
   const restoredPolicy=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT p.version,p.enabled,p.actor_identity_id AS actor,
      to_char(p.at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,r.result
      FROM intelligence_policy_events p JOIN intelligence_requests r USING(tenant_id,request_id)
      WHERE p.tenant_id=$1 ORDER BY p.version`,[tenantId]));
   assert.deepEqual(restoredPolicy.rows,policyDecisions.map(({version,enabled,at,requestId})=>({
    version,enabled,at,actor:identityId,result:{requestId,version,enabled,replayed:false}
   })));
   for(const sql of ['UPDATE intelligence_policy_events SET enabled=true','DELETE FROM intelligence_policy_events',
     'UPDATE intelligence_requests SET result=result','DELETE FROM intelligence_requests',
     'TRUNCATE intelligence_policy_events,intelligence_requests']){
    await assert.rejects(()=>target.owner.withTransaction(tenantId,s=>s.query(sql)),
     error=>error.detail?.pgCode==='42501'&&/immutable/i.test(error.message));
   }
   assert.equal(evidence.tenantData.payment_source_events.count,comparisonHistory.length);
   const restoredComparisons=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT l.kind,l.enrollment_id,l.gift_id,l.term_version,l.source_version,l.linked,r.result
      FROM payment_source_events l JOIN payment_requests r USING(tenant_id,request_id)
      WHERE l.tenant_id=$1 ORDER BY l.at`,[tenantId]));
   assert.deepEqual(restoredComparisons.rows,comparisonHistory.map((row,index)=>({
    kind:row.giftId?'gift':'dues',enrollment_id:row.enrollmentId??null,gift_id:row.giftId??null,term_version:row.termVersion??null,
    source_version:1,linked:row.linked??true,result:comparisonReceipts[index]
   })));
   for(const sql of ['UPDATE payment_source_events SET linked=linked','DELETE FROM payment_source_events','TRUNCATE payment_source_events']){
    await assert.rejects(()=>target.owner.withTransaction(tenantId,s=>s.query(sql)),
     error=>error.detail?.pgCode==='42501'&&/immutable/i.test(error.message));
   }
   for(const sql of ['UPDATE payment_settlements SET net_minor=net_minor','DELETE FROM payment_settlements',
     'UPDATE payment_postings SET net_minor=net_minor','DELETE FROM payment_postings',
     'TRUNCATE payment_source_events,payment_postings,payment_settlements']){
    await assert.rejects(()=>target.owner.withTransaction(tenantId,s=>s.query(sql)),
     error=>error.detail?.pgCode==='42501'&&/immutable/i.test(error.message));
   }
   for(const sql of ['UPDATE payment_intents SET status=status','DELETE FROM payment_intents',
     'UPDATE payment_events SET type=type','DELETE FROM payment_events',
     'UPDATE payment_requests SET result=result','DELETE FROM payment_requests',
     'TRUNCATE payment_source_events,payment_postings,payment_settlements,payment_events,payment_intents,payment_requests,payment_offline_events']){
    await assert.rejects(()=>target.owner.withTransaction(tenantId,s=>s.query(sql)),
     error=>error.detail?.pgCode==='42501'&&/immutable/i.test(error.message));
   }
   assert.equal(evidence.tenantData.service_queues.count,3);
   assert.equal(evidence.tenantData.service_cases.count,serviceHistory.length);
   assert.equal(evidence.tenantData.service_requests.count,4+serviceHistory.length);
   assert.equal(evidence.tenantData.service_case_tasks.count,1);
   const restoredCaseTask=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT f.case_version,t.subject_id,t.title,t.details,t.status,t.version,t.due_at,r.result FROM service_case_tasks f
      JOIN crm_tasks t USING(tenant_id,task_id) JOIN service_requests r USING(tenant_id,request_id)
      WHERE f.tenant_id=$1 AND f.case_id=$2`,[tenantId,recoveryCaseId]));
   assert.deepEqual(restoredCaseTask.rows,[{case_version:12,subject_id:partyId,title:'Updated Core task',details:'Updated notes',
     status:'completed',version:2,due_at:null,result:serviceLink}]);
   const recoveredService=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT c.version,c.action,c.status,c.queue_id AS "queueId",c.queue_version AS "queueVersion",
       c.owner_identity_id AS owner,q.name,r.result->>'action' AS receipt,
       to_char(c.due_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "dueAt",c.escalated
     FROM service_cases c JOIN service_queues q ON q.tenant_id=c.tenant_id AND q.queue_id=c.queue_id AND q.version=c.queue_version
     JOIN service_requests r ON r.tenant_id=c.tenant_id AND r.request_id=c.request_id
     WHERE c.tenant_id=$1 AND c.case_id=$2 ORDER BY c.version`,[tenantId,recoveryCaseId]));
   assert.deepEqual(recoveredService.rows,serviceHistory.map(({at,...row})=>({...row,receipt:row.action,
    name:row.queueId===intakeQueue?'Intake':row.queueVersion===1?'Review':'Prior review'})));
   for(const sql of ['UPDATE service_cases SET status=status','DELETE FROM service_cases',
     'UPDATE service_queues SET active=false','DELETE FROM service_queues',
     'UPDATE service_requests SET result=result','DELETE FROM service_requests',
     'UPDATE service_case_tasks SET case_version=case_version','DELETE FROM service_case_tasks',
     'TRUNCATE service_case_tasks,service_cases,service_queues,service_requests']){
    await assert.rejects(()=>target.owner.withTransaction(tenantId,s=>s.query(sql)),
     error=>error.detail?.pgCode==='42501'&&/immutable/i.test(error.message));
   }
   assert.equal(evidence.tenantData.membership_plans.count,3);
   assert.equal(evidence.tenantData.membership_terms.count,4);
   assert.equal(evidence.tenantData.membership_requests.count,11+duesFacts.length);
   assert.equal(evidence.tenantData.membership_dues.count,duesFacts.length);
   const duesHistory=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT d.term_version AS "termVersion",d.version,d.enrollment_version AS "enrollmentVersion",d.status,
      d.amount_minor::text AS amount,d.currency,d.currency_scale AS scale,q.result->>'status' AS receipt
     FROM membership_dues d JOIN membership_requests q USING(tenant_id,request_id)
     WHERE d.tenant_id=$1 AND d.enrollment_id=$2 ORDER BY d.term_version,d.version`,[tenantId,termId]));
   assert.deepEqual(duesHistory.rows,duesFacts.map(({at,...row})=>({...row,receipt:row.status})));
   assert.equal(evidence.tenantData.membership_access_events.count,2);
   assert.equal(evidence.tenantData.membership_renewal_requests.count,2);
   const privateHistory=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT r.version,r.requested,r.term_version,r.assignment_version,a.assigned,q.result->>'requested' AS receipt
     FROM membership_renewal_requests r JOIN membership_access_events a ON a.tenant_id=r.tenant_id
      AND a.enrollment_id=r.enrollment_id AND a.identity_id=r.identity_id AND a.version=r.assignment_version
     JOIN membership_requests q ON q.tenant_id=r.tenant_id AND q.request_id=r.request_id AND q.actor_identity_id=r.identity_id
     WHERE r.tenant_id=$1 AND r.enrollment_id=$2 ORDER BY r.version`,[tenantId,termId]));
   assert.deepEqual(privateHistory.rows,[true,false].map((requested,index)=>({
     version:index+1,requested,term_version:1,assignment_version:1,assigned:true,receipt:String(requested)
   })));
   const termHistory=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT t.version,t.action,p.name,t.starts_on::text AS starts,t.ends_on::text AS ends,q.result->>'action' AS receipt
     FROM membership_terms t JOIN membership_plans p ON p.tenant_id=t.tenant_id AND p.plan_id=t.plan_id AND p.version=t.plan_version
     JOIN membership_requests q ON q.tenant_id=t.tenant_id AND q.request_id=t.request_id
     WHERE t.tenant_id=$1 AND t.enrollment_id=$2 ORDER BY t.version`,[tenantId,termId]));
   assert.deepEqual(termHistory.rows,[
    {version:1,action:'enroll',name:'Local access',starts:'2024-01-01',ends:'2024-02-29',receipt:'enroll'},
    {version:2,action:'renew',name:'Revised plan',starts:'2024-03-01',ends:'2024-06-30',receipt:'renew'},
    {version:3,action:'cancel',name:'Revised plan',starts:'2024-03-01',ends:'2024-06-30',receipt:'cancel'}
   ]);
   for(const sql of ['UPDATE membership_plans SET active=false','DELETE FROM membership_plans',
     'UPDATE membership_terms SET reason=reason','DELETE FROM membership_terms',
     'UPDATE membership_requests SET result=result','DELETE FROM membership_requests',
     'UPDATE membership_access_events SET assigned=false','DELETE FROM membership_access_events',
     'UPDATE membership_renewal_requests SET requested=false','DELETE FROM membership_renewal_requests',
     'UPDATE membership_dues SET amount_minor=1','DELETE FROM membership_dues',
     'TRUNCATE payment_source_events,payment_offline_events,membership_dues,membership_renewal_requests,membership_access_events,membership_terms,membership_plans,membership_requests']){
    await assert.rejects(()=>target.owner.withTransaction(tenantId,s=>s.query(sql)),
     error=>error.detail?.pgCode==='42501'&&/immutable/i.test(error.message));
   }
   assert.equal(evidence.tenantData.marketing_contact_events.count,decisions.length);
   assert.equal(evidence.tenantData.marketing_requests.count,decisions.length+audiences.length+templates.length+3+1);
   assert.equal(evidence.tenantData.marketing_test_runs.count,1);
   assert.equal(evidence.tenantData.marketing_test_events.count,1);
   const restoredSimulation=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT r.campaign_version,r.simulated_count,e.event_id,e.kind,e.payload_sha256,q.result->>'sent' AS sent
     FROM marketing_test_runs r JOIN marketing_test_events e USING(tenant_id,run_id)
     JOIN marketing_requests q USING(tenant_id,request_id) WHERE r.tenant_id=$1 AND r.run_id=$2`,[tenantId,simulation.runId]));
   assert.deepEqual(restoredSimulation.rows,[{campaign_version:2,simulated_count:1,event_id:simulation.eventId,
    kind:'simulation_completed',payload_sha256:eventDigest,sent:'0'}]);
   assert.equal(evidence.tenantData.marketing_campaigns.count,3);
   assert.equal(evidence.tenantData.marketing_recipients.count,1);
   const approvedSnapshot=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT m.status,m.version,m.recipient_count,m.source_digest,r.position,r.party_name,r.email,
       r.consent_version,r.profile_version,c.normalized_value AS current_email
     FROM marketing_campaigns m JOIN marketing_recipients r ON r.tenant_id=m.tenant_id
       AND r.campaign_id=m.campaign_id AND r.campaign_version=m.version
     JOIN contact_points c ON c.tenant_id=r.tenant_id AND c.contact_id=r.contact_id
     WHERE m.tenant_id=$1 AND m.campaign_id=$2`,[tenantId,campaignId]));
   assert.deepEqual(approvedSnapshot.rows,[{status:'approved',version:2,recipient_count:1,source_digest:digestFor(historical),
    position:1,party_name:historical.partyName,email:historical.email,consent_version:1,profile_version:1,current_email:'changed@example.invalid'}]);
   assert.equal(evidence.tenantData.marketing_audiences.count,audiences.length);
   assert.equal(evidence.tenantData.marketing_templates.count,templates.length);
   const restoredAudiences=await targetPool.withTenantSession(tenantId,s=>s.query(
    'SELECT version,party_type,tag,list_name FROM marketing_audiences WHERE tenant_id=$1 AND audience_id=$2 ORDER BY version',[tenantId,audienceId]));
   const restoredTemplates=await targetPool.withTenantSession(tenantId,s=>s.query(
    'SELECT version,body,status FROM marketing_templates WHERE tenant_id=$1 AND template_id=$2 ORDER BY version',[tenantId,templateId]));
   assert.deepEqual(restoredAudiences.rows,audiences);
   assert.deepEqual(restoredTemplates.rows,templates);
   const permissions=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT e.action,e.consent,e.suppressed,e.contact_version,c.version AS current_version,q.result->>'action' AS receipt
     FROM marketing_contact_events e JOIN contact_points c USING(tenant_id,contact_id,party_id)
     JOIN marketing_requests q USING(tenant_id,request_id)
     WHERE e.tenant_id=$1 AND e.contact_id=$2 ORDER BY e.version`,[tenantId,marketingEmail]));
   assert.deepEqual(permissions.rows,decisions.map(action=>({action,consent:action==='grant'?'granted':'withdrawn',
    suppressed:action==='suppress',contact_version:1,current_version:2,receipt:action})));
   for(const sql of ['UPDATE marketing_contact_events SET reason=reason','DELETE FROM marketing_contact_events',
    'UPDATE marketing_requests SET result=result','DELETE FROM marketing_requests',
    'UPDATE marketing_audiences SET name=name','DELETE FROM marketing_audiences',
    'UPDATE marketing_templates SET status=status','DELETE FROM marketing_templates',
    'UPDATE marketing_campaigns SET name=name','DELETE FROM marketing_campaigns',
    'UPDATE marketing_recipients SET email=email','DELETE FROM marketing_recipients',
    'UPDATE marketing_test_runs SET simulated_count=2','DELETE FROM marketing_test_runs',
    'UPDATE marketing_test_events SET kind=kind','DELETE FROM marketing_test_events',
    'TRUNCATE marketing_contact_events,marketing_requests,marketing_audiences,marketing_templates,marketing_campaigns,marketing_recipients,marketing_test_runs,marketing_test_events,marketing_sends,marketing_deliveries,sms_campaigns,sms_messages']){
    await assert.rejects(()=>target.owner.withTransaction(tenantId,s=>s.query(sql)),
     error=>error.detail?.pgCode==='42501'&&/immutable/i.test(error.message));
   }
   assert.equal(evidence.tenantData.volunteer_requests.count,1+hours.length+2+4);
   assert.equal(evidence.tenantData.volunteer_reminder_rules.count,2);
   assert.equal(evidence.tenantData.volunteer_reminder_preferences.count,2);
   const reminders=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT r.version,r.enabled AS active_rule,r.lead_minutes,p.enabled AS consent,p.assignment_version
     FROM volunteer_reminder_rules r JOIN volunteer_reminder_preferences p USING(tenant_id,opportunity_id,version)
     WHERE r.tenant_id=$1 AND r.opportunity_id=$2 AND r.shift_id=$3 AND p.identity_id=$4 ORDER BY r.version`,
    [tenantId,volunteerReceipt.opportunityId,volunteerReceipt.shiftId,helper]));
   assert.deepEqual(reminders.rows,[{version:1,active_rule:true,lead_minutes:180,consent:true,assignment_version:1},
    {version:2,active_rule:false,lead_minutes:180,consent:false,assignment_version:1}]);
   for(const table of ['volunteer_reminder_rules','volunteer_reminder_preferences']){
    for(const sql of ['UPDATE '+table+' SET enabled=false','DELETE FROM '+table,'TRUNCATE '+table]){
     await assert.rejects(()=>target.owner.withTransaction(tenantId,s=>s.query(sql)),
      error=>error.detail?.pgCode==='42501'&&/immutable/i.test(error.message));
    }
   }
   assert.equal(evidence.tenantData.volunteer_self_access.count,2);
   const personalHistory=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT version,assigned,membership_version,party_id FROM volunteer_self_access
     WHERE tenant_id=$1 AND opportunity_id=$2 AND identity_id=$3 ORDER BY version`,
    [tenantId,volunteerReceipt.opportunityId,helper]));
   assert.deepEqual(personalHistory.rows,[{version:1,assigned:true,membership_version:1,party_id:partyId},
    {version:2,assigned:false,membership_version:1,party_id:partyId}]);
   // The preference FK rejects a standalone truncate before PostgreSQL runs the history guard.
   await assert.rejects(()=>target.owner.withTransaction(tenantId,s=>s.query('TRUNCATE volunteer_self_access')),
    error=>error.detail?.pgCode==='0A000'&&/foreign key/i.test(error.message));
   for(const sql of ['UPDATE volunteer_self_access SET assigned=false','DELETE FROM volunteer_self_access',
    'TRUNCATE volunteer_self_access, volunteer_reminder_preferences']){
    await assert.rejects(()=>target.owner.withTransaction(tenantId,s=>s.query(sql)),
     error=>error.detail?.pgCode==='42501'&&/immutable/i.test(error.message));
   }
   assert.equal(evidence.tenantData.volunteer_hour_events.count,hours.length);
   const restoredHours=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT version,action,minutes,actor_identity_id AS actor,reason FROM volunteer_hour_events
     WHERE tenant_id=$1 AND opportunity_id=$2 AND shift_id=$3 AND signup_id=$4 ORDER BY version`,
    [tenantId,volunteerReceipt.opportunityId,volunteerReceipt.shiftId,volunteerReceipt.signupId]));
   assert.deepEqual(restoredHours.rows,hours);
   for(const sql of ['UPDATE volunteer_hour_events SET minutes=minutes','DELETE FROM volunteer_hour_events','TRUNCATE volunteer_hour_events']){
    await assert.rejects(()=>target.owner.withTransaction(tenantId,s=>s.query(sql)),
     error=>error.detail?.pgCode==='42501'&&/immutable/i.test(error.message));
   }
   const volunteerHistory=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT o.status AS opportunity,v.status AS signup,v.queue_number::int AS position,v.cancellation_reason,q.result
     FROM volunteer_opportunities o JOIN volunteer_signups v USING(tenant_id,opportunity_id)
     JOIN volunteer_requests q ON q.tenant_id=o.tenant_id AND q.request_id=$3
     WHERE o.tenant_id=$1 AND o.opportunity_id=$2`,[tenantId,volunteerReceipt.opportunityId,volunteerReceipt.requestId]));
   assert.deepEqual(volunteerHistory.rows,[{opportunity:'closed',signup:'cancelled',position:1,
    cancellation_reason:'Unavailable',result:volunteerReceipt}]);
   assert.equal(evidence.tenantData.event_sponsorships.count,1);
   assert.equal(evidence.tenantData.event_sponsorship_actions.count,2);
   const sponsorHistory=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT e.benefits,a.version,a.action,a.completed,a.amount_cents::int AS amount,g.status
     FROM event_sponsorships e JOIN event_sponsorship_actions a USING (tenant_id,event_id,sponsorship_id)
     LEFT JOIN fundraising_gifts g ON g.tenant_id=a.tenant_id AND g.gift_id=a.gift_id
     WHERE e.tenant_id=$1 AND e.sponsorship_id=$2 ORDER BY a.version`,[tenantId,sponsorshipId]));
   assert.deepEqual(sponsorHistory.rows,[
    {benefits,version:2,action:'link',completed:null,amount:2200,status:'refunded'},
    {benefits,version:3,action:'benefit',completed:true,amount:null,status:null}
   ]);
   assert.equal(evidence.tenantData.event_follow_ups.count,1);
   const recoveredFollowUp=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT t.subject_id,t.status,t.version,t.due_at,q.result FROM event_follow_ups f
     JOIN crm_tasks t USING(tenant_id,task_id) JOIN event_requests q USING(tenant_id,request_id)
     WHERE f.tenant_id=$1 AND f.event_id=$2 AND f.registration_id=$3`,[tenantId,eventId,registrationId]));
   assert.deepEqual(recoveredFollowUp.rows,[{subject_id:partyId,status:'completed',version:2,due_at:null,result:followUp}]);
   assert.equal(evidence.tenantData.event_helper_access.count,2);
   const historyAccess=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT version,assigned,membership_version FROM event_helper_access
     WHERE tenant_id=$1 AND event_id=$2 AND identity_id=$3 ORDER BY version`,[tenantId,eventId,helper]));
   assert.deepEqual(historyAccess.rows,[{version:1,assigned:true,membership_version:1},{version:2,assigned:false,membership_version:1}]);
   const recoveredEvent=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT e.status AS event_state,r.status AS registration_state,r.queue_number::text AS position,q.result
     FROM event_sessions e JOIN event_registrations r USING(tenant_id,event_id)
     JOIN event_requests q ON q.tenant_id=e.tenant_id AND q.request_id=$3
     WHERE e.tenant_id=$1 AND e.event_id=$2`,[tenantId,eventId,requestId]));
   assert.deepEqual(recoveredEvent.rows,[{event_state:'closed',registration_state:'checked_in',position:'1',result:eventReceipt}]);
   const recoveredAward=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT g.status,l.amount_cents_at_link::int AS amount FROM grant_gift_links l JOIN fundraising_gifts g USING(tenant_id,gift_id)
      WHERE l.tenant_id=$1 AND l.grant_id=$2 AND l.unlinked_at IS NULL`,[tenantId,grantId]));
   assert.deepEqual(recoveredAward.rows,[{status:'refunded',amount:3000}]);
   const files=await targetPool.withTenantSession(tenantId,s=>s.query(
    `SELECT f.object_id,f.scan_engine,d.visibility,d.archive_reason FROM grant_evidence_files f
     JOIN grant_documents d USING(tenant_id,grant_id,document_id) WHERE f.document_id=$1`,[documentId]));
   assert.deepEqual(files.rows,[{object_id:fileId,scan_engine:'synthetic',visibility:'admin',archive_reason:'Superseded'}]);
   for(const sql of ['UPDATE grant_evidence_files SET sha256=sha256','DELETE FROM grant_evidence_files','TRUNCATE grant_evidence_files']){
    await assert.rejects(()=>target.owner.withAdminSession(s=>s.query(sql)),/append-only/);
   }
   await assert.rejects(()=>targetPool.withTransaction(tenantId,s=>s.query(
    "UPDATE object_metadata SET sha256=repeat('d',64) WHERE object_id=$1",[fileId])),/object identity is immutable/);
   await targetPool.withTransaction(tenantId,s=>s.query(
    'SELECT * FROM wimblo_platform.object_lifecycle_update($1,$2,1,NULL,NULL,true,NULL,NULL)',[tenantId,fileId]));
   const history=await targetPool.withTenantSession(tenantId,s=>s.query(
    'SELECT action,reason FROM fundraising_recognition_events WHERE recognition_id=$1 ORDER BY revision',[recognitionId]));
   assert.deepEqual(history.rows,[{action:'grant',reason:null},{action:'withdraw',reason:'Correction'}]);
   for(const sql of ['UPDATE fundraising_recognition_events SET reason=reason','DELETE FROM fundraising_recognition_events','TRUNCATE fundraising_recognition_events']){
    await assert.rejects(()=>target.owner.withAdminSession(s=>s.query(sql)),/append-only/);
   }
   const recoveredBatch=await targetPool.withTenantSession(tenantId,s=>s.query('SELECT summary FROM fundraising_gift_imports WHERE batch_id=$1',[batchId]));
   assert.deepEqual(recoveredBatch.rows,[{summary:imported}]);
   for(const sql of ['UPDATE fundraising_gift_imports SET summary=summary','DELETE FROM fundraising_gift_imports','TRUNCATE fundraising_gift_imports']){
    await assert.rejects(()=>target.owner.withAdminSession(s=>s.query(sql)),/append-only/);
   }
   assert.equal(evidence.tenantData.sales_team_targets.count,1);
   const quotas=await targetPool.withTenantSession(tenantId,s=>s.query('SELECT request_id,member_ids,target_cents,team_name FROM sales_team_targets'));
   assert.deepEqual(quotas.rows,[{request_id:targetRequestId,member_ids:[creator],target_cents:'320099',team_name:'Historic sales'}]);
   assert.equal(evidence.tenantData.sales_products.count,1);
   assert.equal(evidence.tenantData.sales_quote_drafts.count,drafts.length);
   const quoteRows=await targetPool.withTenantSession(tenantId,s=>s.query(`SELECT version,request_id,opportunity_version,owner_version,lines,total_cents::text,currency,created_by
    FROM sales_quote_drafts WHERE opportunity_id=$1 ORDER BY version`,[opportunityId]));
   assert.deepEqual(quoteRows.rows,drafts);
   const validity=await targetPool.withTenantSession(tenantId,s=>s.query(`SELECT
    bool_and(wimblo_sales_lines_valid(lines,total_cents)) AS valid,
    bool_or(wimblo_sales_lines_valid(lines,total_cents+1)) AS accepts_mismatch
    FROM sales_quote_drafts WHERE opportunity_id=$1`,[opportunityId]));
   assert.deepEqual(validity.rows,[{valid:true,accepts_mismatch:false}]);
   // Exercise triggers as the disposable restore owner, independently of tenant grants.
   for(const sql of ['UPDATE sales_quote_drafts SET version=version','DELETE FROM sales_quote_drafts','TRUNCATE sales_quote_drafts']){
    await assert.rejects(()=>target.owner.withTransaction(tenantId,s=>s.query(sql)),
     error=>error.detail?.pgCode==='23514'&&/immutable/i.test(error.message));
   }
   const recovered=await targetPool.withTenantSession(tenantId,s=>s.query('SELECT product_id,sku,name,kind,unit_price_cents::text,currency,status,version,created_by FROM sales_products'));
   assert.deepEqual(recovered.rows,[{product_id:productId,sku:'SUPPORT-100',name:'Annual support',kind:'service',unit_price_cents:'34567',currency:'CAD',status:'archived',version:2,created_by:creator}]);
   const inventory=await target.owner.withAdminSession(s=>s.query('SELECT public.wimblo_crm_merge_inventory_ok() AS valid'));
   assert.equal(inventory.rows[0].valid,true);
   const offline=await targetPool.withTenantSession(tenantId,s=>s.query('SELECT enabled,key_hash,notices_enabled,credential_id,party_id,status,next_at FROM crm_connections JOIN crm_notices USING(tenant_id,credential_id)'));
   assert.deepEqual(offline.rows,[{enabled:false,key_hash:null,notices_enabled:false,credential_id:credential,party_id:partyId,status:'cancelled',next_at:null}]);
   const rows=await targetPool.withTenantSession(tenantId,session=>session.query(`SELECT
    (SELECT count(*) FROM parties)::int AS parties,
    (SELECT count(*) FROM people)::int AS people,
    (SELECT count(*) FROM crm_subjects)::int AS subjects,
    (SELECT count(*) FROM leads WHERE status='converted')::int AS converted_leads,
    (SELECT count(*) FROM opportunities WHERE lead_id=$1)::int AS linked_opportunities,
    (SELECT count(*) FROM wimblo_platform.tenant_modules)::int AS tenant_modules,
    (SELECT count(*) FROM wimblo_platform.module_events)::int AS module_events,
    (SELECT count(*) FROM wimblo_platform.durable_jobs)::int AS durable_jobs,
    (SELECT count(*) FROM wimblo_platform.durable_job_attempts)::int AS durable_job_attempts,
    (SELECT count(*) FROM wimblo_platform.dead_letter_jobs)::int AS dead_letter_jobs`,[leadId]));
   assert.deepEqual(rows.rows[0],{parties:2,people:1,subjects:1,converted_leads:1,linked_opportunities:1,tenant_modules:jsonVariants.length+2,module_events:jsonVariants.length+1,durable_jobs:jobPayloadCases.length,durable_job_attempts:1,dead_letter_jobs:1});
   const restoredJobs=await targetPool.withTenantSession(tenantId,session=>session.query('SELECT job_id::text,payload FROM wimblo_platform.durable_jobs ORDER BY idempotency_key'));
   const payloadById=new Map(restoredJobs.rows.map(row=>[row.job_id,row.payload]));
   for(const item of jobPayloadCases)assert.deepEqual(payloadById.get(item.jobId),item.payload,`${item.kind} JSON payload changed during restore`);
   const jsonRows=await targetPool.withTenantSession(tenantId,session=>session.query(`SELECT 'module_config' AS source,module_key AS key,config AS value FROM wimblo_platform.tenant_modules WHERE module_key=ANY($1)
    UNION ALL SELECT 'module_event',event_id::text,details FROM wimblo_platform.module_events WHERE event_id=ANY($2::uuid[])
    UNION ALL SELECT 'party_event',event_id::text,details FROM party_events WHERE event_id=ANY($3::uuid[])
    UNION ALL SELECT 'opportunity_event',event_id::text,details FROM opportunity_stage_events WHERE event_id=ANY($4::uuid[])
    UNION ALL SELECT 'task_event',event_id::text,details FROM crm_task_events WHERE event_id=ANY($5::uuid[])`,[
     jsonVariants.map(item=>item.moduleKey),jsonVariants.map(item=>item.moduleEventId),jsonVariants.map(item=>item.partyEventId),jsonVariants.map(item=>item.opportunityEventId),jsonVariants.map(item=>item.taskEventId)]));
   const restoredJson=new Map(jsonRows.rows.map(row=>[`${row.source}:${row.key}`,row.value]));
   for(const item of jsonVariants)for(const [source,key] of [['module_config',item.moduleKey],['module_event',item.moduleEventId],['party_event',item.partyEventId],['opportunity_event',item.opportunityEventId],['task_event',item.taskEventId]])
    assert.deepEqual(restoredJson.get(`${source}:${key}`),item.value,`${source} ${item.kind} JSON changed during restore`);
   for(const id of [pendingId,readyId]){
    await assert.rejects(()=>targetPool.withTransaction(tenantId,session=>session.query(
     `INSERT INTO crm_report_schedules(tenant_id,schedule_id,report_id,report_version,owner_identity_id,due_at,created_at,updated_at)
      SELECT tenant_id,gen_random_uuid(),report_id,report_version,owner_identity_id,due_at,created_at,created_at
      FROM crm_report_schedules WHERE tenant_id=$1 AND schedule_id=$2`,[tenantId,id])),error=>error.detail?.pgCode==='23505');
   }
   const schedules=await targetPool.withTenantSession(tenantId,session=>session.query('SELECT schedule_id,status,version,result,work_scope,result IS NULL AS empty FROM crm_report_schedules WHERE series_id IS NULL ORDER BY status,work_scope NULLS FIRST'));
   assert.deepEqual(schedules.rows,[
    {schedule_id:pendingId,status:'pending',version:1,result:null,work_scope:null,empty:true},
    {schedule_id:readyId,status:'ready',version:2,result:snapshot,work_scope:null,empty:false},
    {schedule_id:workId,status:'ready',version:2,result:workResult,work_scope:'sales',empty:false}
   ]);
   await assert.rejects(()=>targetPool.withTransaction(tenantId,session=>session.query("UPDATE crm_report_schedules SET status='failed',result=NULL WHERE schedule_id=$1",[readyId])),error=>error.detail?.pgCode==='23514');
   await targetPool.withTransaction(tenantId,async session=>{
    await session.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[identityId]);
    const profile=await session.query('SELECT field_values,tags,lists,version,updated_by_identity_id FROM crm_party_profiles WHERE tenant_id=$1 AND party_id=$2',[tenantId,partyId]);
    assert.deepEqual(profile.rows,[{field_values:values,tags,lists,version:2,updated_by_identity_id:identityId}]);
    const savedView=await session.query('SELECT definition,version,state FROM crm_directory_views WHERE tenant_id=$1 AND owner_identity_id=$2 AND view_id=$3',[tenantId,identityId,viewId]);
    assert.deepEqual(savedView.rows,[{definition:view,version:1,state:'active'}]);
   });
   await assert.rejects(()=>targetPool.withTransaction(tenantId,async session=>{
    await session.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[identityId]);
    return session.query('UPDATE crm_party_profiles SET field_values=$3::jsonb,version=version+1 WHERE tenant_id=$1 AND party_id=$2',[tenantId,partyId,JSON.stringify({[fieldId]:'false'})]);
   }),error=>error.detail?.pgCode==='23514');
   const restoredReport=await targetPool.withTenantSession(tenantId,session=>session.query('SELECT definition FROM crm_saved_reports WHERE report_id=$1',[reportId]));
   assert.deepEqual(restoredReport.rows[0].definition,reportDefinition);

   const actor={tenantId,actorIdentityId:identityId,actorRole:'owner'};
   const moduleService=createModuleService({tenantPool:targetPool});
   const service=createCrmReportScheduleService({tenantPool:targetPool,moduleService});
   const prior=await service.readResult({...actor,scheduleId:readyId});
   assert.deepEqual(prior.result,{...snapshot,columns:reportDefinition.columns});
   await assert.rejects(()=>service.readResult({...actor,scheduleId:pendingId}),{code:PERSISTENCE_CODES.CONFLICT});
   const {schedules:listed}=await service.listSchedules(actor);
   const recoveredSeries=listed.filter(row=>row.seriesId===seriesId).sort((a,b)=>a.seriesIndex-b.seriesIndex);
   assert.deepEqual(recoveredSeries.map(row=>[row.seriesIndex,row.seriesCount,row.frequency,row.status]),[
    [1,2,'weekly','cancelled'],[2,2,'weekly','cancelled']
   ]);
   const pending=listed.find(row=>row.scheduleId===pendingId);
   assert.equal(Object.hasOwn(pending,'seriesId'),false);
   let now=Date.parse(pending.dueAt)-1000;
   const worker=createCrmReportScheduleService({tenantPool:targetPool,moduleService,clock:()=>new Date(now)});
   assert.deepEqual(await worker.runDue({tenantId}),{ready:0,failed:0});

   // A changed source distinguishes fresh execution from replaying the old snapshot.
   await targetPool.withTransaction(tenantId,session=>session.query(
    "UPDATE parties SET display_name='Updated after restore',version=version+1,updated_at=now() WHERE tenant_id=$1 AND party_id=$2",[tenantId,partyId]));
   now+=2000;
   assert.deepEqual(await worker.runDue({tenantId}),{ready:1,failed:0});
   const prepared=await service.readResult({...actor,scheduleId:pendingId});
   assert.equal(prepared.schedule.version,2);
   assert.deepEqual(prepared.result,{dataset:'parties',columns:['displayName'],rows:[{displayName:'Updated after restore'}],truncated:false});
   assert.deepEqual(await worker.runDue({tenantId}),{ready:0,failed:0});
   assert.deepEqual(await service.readResult({...actor,scheduleId:pendingId}),prepared);
   assert.deepEqual(await service.readResult({...actor,scheduleId:readyId}),prior);
  }finally{await restored.repository.close();}
 }finally{
  await Promise.all([source.cleanup(),target.cleanup()]);
 }
});

test('customization constraints preserve field types, versioned profiles and personal views',async()=>{
 const fixture=await disposableDatabase({bypassRls:true});
 try{
  const tenant=randomUUID(),owner=randomUUID(),viewer=randomUUID(),party=randomUUID(),inactive=randomUUID();
  const fields={text:randomUUID(),date:randomUUID(),number:randomUUID(),boolean:randomUUID()};
  await fixture.owner.withAdminSession(async session=>{
   await applyMigrations(session);
   for(const grant of applicationRoleGrants(fixture.tenantRole))await session.query(grant);
   await session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Customization','us-ca','us-east-1','us-east-1')",[tenant]);
   for(const [id,role] of [[owner,'owner'],[viewer,'viewer']]){
    await session.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Editor','x')",[id,id+'@example.test']);
    await session.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,$4,'active')",[randomUUID(),tenant,id,role]);
   }
   await session.query("INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state,enabled_at) VALUES($1,'core','enabled',now())",[tenant]);
  });
  const pool=fixture.makeTenantPool();
  const run=(sql,params=[],actor=owner)=>pool.withTransaction(tenant,async session=>{
   await session.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
   return session.query(sql,params);
  });
  const rejects=(fn,code='23514')=>assert.rejects(fn,error=>error.detail?.pgCode===code);
  await run("INSERT INTO parties(tenant_id,party_id,party_type,display_name,status) VALUES($1,$2,'person','Active','active'),($1,$3,'person','Inactive','inactive')",[tenant,party,inactive]);
  await rejects(()=>run("SELECT public.wimblo_crm_merge_review_v31($1,$2)",[party,inactive]),'42501');
  const createField=(label,type,id,actor=owner)=>run('INSERT INTO crm_field_definitions(tenant_id,field_id,label,field_type,owner_identity_id) VALUES($1,$2,$3,$4,$5)',[tenant,id,label,type,actor],actor);
  await rejects(()=>createField('Unauthorized','text',randomUUID(),viewer),'42501');
  for(const [type,id] of Object.entries(fields))await createField(type,type,id);
  await rejects(()=>createField('TEXT','text',randomUUID()),'23505');
  await run("INSERT INTO crm_field_definitions(tenant_id,field_id,label,field_type,owner_identity_id) SELECT $1,gen_random_uuid(),'Field '||n,'text',$2 FROM generate_series(5,50) n",[tenant,owner]);
  await rejects(()=>createField('Beyond the cap','text',randomUUID()));
  const save=(values,tags=[],lists=[],id=party,actor=owner)=>run(
   `INSERT INTO crm_party_profiles(tenant_id,party_id,field_values,tags,lists,updated_by_identity_id)
    VALUES($1,$2,$3::jsonb,$4,$5,$6) ON CONFLICT(tenant_id,party_id) DO UPDATE SET
    field_values=EXCLUDED.field_values,tags=EXCLUDED.tags,lists=EXCLUDED.lists,version=crm_party_profiles.version+1 RETURNING version`,
   [tenant,id,JSON.stringify(values),tags,lists,actor],actor);
  for(const invalid of [{[randomUUID()]:true},{[fields.date]:'2025-02-29'},{[fields.boolean]:1},{[fields.number]:'12'},{[fields.number]:9007199254740992},{[fields.text]:'x'.repeat(501)}])
   await rejects(()=>save(invalid));
  await rejects(()=>save({},['Team','TEAM']));
  await rejects(()=>save({},['Not,one']));
  await rejects(()=>save({},['café','cafe\u0301']));
  await rejects(()=>save({},[],[' trailing ']));
  await rejects(()=>save({},Array.from({length:51},(_,i)=>String(i))));
  await rejects(()=>save({},['Test'],[],party,viewer),'42501');
  await rejects(()=>save({},['Test'],[],inactive),'23505');
  await rejects(()=>save({}));
  const valid={[fields.date]:'2024-02-29',[fields.boolean]:false,[fields.text]:'Saved',[fields.number]:0.25};
  assert.deepEqual((await save(valid,['Blue'],['Friends'])).rows,[{version:1}]);
  assert.deepEqual((await save({})).rows,[{version:2}],'Clearing a previously populated profile preserves its version history');
  const addView=(name,definition={})=>run('INSERT INTO crm_directory_views(tenant_id,view_id,owner_identity_id,name,definition) VALUES($1,$2,$3,$4,$5::jsonb)',[tenant,randomUUID(),viewer,name,JSON.stringify(definition)],viewer);
  await rejects(()=>addView('Invalid',{partyId:party}));
  await addView('People',{type:'person'});
  await rejects(()=>addView('PEOPLE'),'23505');
  assert.deepEqual((await run('SELECT view_id FROM crm_directory_views')).rows,[]);
  assert.equal((await run("UPDATE crm_directory_views SET state='archived',version=version+1 WHERE owner_identity_id=$1",[viewer])).rowCount,0);
  await rejects(()=>run("INSERT INTO crm_directory_views(tenant_id,view_id,owner_identity_id,name,definition) VALUES($1,gen_random_uuid(),$2,'Other','{}')",[tenant,viewer]),'42501');
  await run("UPDATE crm_directory_views SET state='archived',version=version+1 WHERE owner_identity_id=$1",[viewer],viewer);
  await addView('People');
  await run("INSERT INTO crm_directory_views(tenant_id,view_id,owner_identity_id,name,definition) SELECT $1,gen_random_uuid(),$2,'View '||n,'{}'::jsonb FROM generate_series(2,50) n",[tenant,viewer],viewer);
  await rejects(()=>addView('Over capacity'));
 }finally{await fixture.cleanup();}
});
