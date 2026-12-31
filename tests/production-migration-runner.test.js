import test from 'node:test';
import assert from 'node:assert/strict';

const validEnv=()=>({
 NODE_ENV:'production',
 MIGRATION_DATABASE_URL:'postgresql://wimblo_migration_owner:migration-secret@db.example.test/neondb?sslmode=verify-full',
 DATABASE_URL:'postgresql://wimblo_tenant_runtime:tenant-secret@db.example.test/neondb?sslmode=verify-full',
 CONTROL_DATABASE_URL:'postgresql://wimblo_control_runtime:control-secret@db.example.test/neondb?sslmode=verify-full'
});

test('production migration runner applies the reviewed ledger and least-privilege grants before closing its pool',async()=>{
 const module=await import('../server/production/migrate.js').catch(()=>null);
 assert.ok(module?.runProductionMigration,'production migration runner is missing');
 const calls=[];
 const pool={
  async withAdminSession(fn){calls.push('session');return fn({query:async sql=>{calls.push(sql.includes('/*migrate:preflight*/')?'preflight':sql);return {rows:[]};}});},
  async end(){calls.push('close');}
 };
 const result=await module.runProductionMigration({
  env:validEnv(),
  poolFactory:options=>{assert.equal(options.applicationName,'wimblo-production-migration');assert.equal(options.max,1);return pool;},
  apply:async()=>{calls.push('migrate');return {currentVersion:22,targetVersion:22,applied:[{version:22}]};},
  hardenRoles:roles=>{assert.deepEqual(roles,{migration:'wimblo_migration_owner',tenant:'wimblo_tenant_runtime',control:'wimblo_control_runtime'});return ['REVOKE broad','ALTER defaults'];},
  applicationGrants:role=>{assert.equal(role,'wimblo_tenant_runtime');return ['GRANT tenant'];},
  controlGrants:role=>{assert.equal(role,'wimblo_control_runtime');return ['GRANT control'];},
  verifyOwners:async()=>{calls.push('verify-owners');return {functions:4,ownersBypassRls:true};},
  verifyPrivileges:async(_session,roles)=>{calls.push('verify-privileges');assert.equal(roles.tenant,'wimblo_tenant_runtime');return {roles:2,leastPrivilege:true};}
 });
 assert.deepEqual(calls,['session','preflight','migrate','BEGIN','REVOKE broad','ALTER defaults','GRANT tenant','GRANT control','verify-owners','verify-privileges','COMMIT','close']);
 assert.deepEqual(result,{schemaVersion:22,appliedVersions:[22],tenantRole:'wimblo_tenant_runtime',controlRole:'wimblo_control_runtime',securityDefinerFunctions:4,runtimeRolesVerified:2});
 assert.doesNotMatch(JSON.stringify(result),/secret|postgresql:/);
});

test('production migration runner refuses unsafe role reuse and closes after a migration failure',async()=>{
 const module=await import('../server/production/migrate.js').catch(()=>null);
 assert.ok(module?.runProductionMigration,'production migration runner is missing');
 const {runProductionMigration}=module;
 await assert.rejects(()=>runProductionMigration({env:{...validEnv(),CONTROL_DATABASE_URL:'postgresql://wimblo_tenant_runtime:other-secret@db.example.test/neondb?sslmode=verify-full'}}),/three distinct database roles/);
 let closed=false;
 await assert.rejects(()=>runProductionMigration({
  env:validEnv(),
  poolFactory:()=>({withAdminSession:async fn=>fn({query:async()=>({rows:[]})}),end:async()=>{closed=true;}}),
  apply:async()=>{throw new Error('synthetic migration failure');}
 }),/synthetic migration failure/);
 assert.equal(closed,true);
});

// The live app keeps serving while this runs: a revoke that commits on its own would leave it without access.
test('production migration runner rolls permission changes back when any of them fails',async()=>{
 const {runProductionMigration}=await import('../server/production/migrate.js');
 const calls=[];
 await assert.rejects(()=>runProductionMigration({
  env:validEnv(),
  poolFactory:()=>({withAdminSession:async fn=>fn({query:async sql=>{if(sql.includes('/*migrate:preflight*/'))return {rows:[]};calls.push(sql);if(sql==='GRANT tenant')throw new Error('synthetic grant failure');return {rows:[]};}}),end:async()=>{}}),
  apply:async()=>({currentVersion:22,applied:[]}),
  hardenRoles:()=>['REVOKE broad'],applicationGrants:()=>['GRANT tenant'],controlGrants:()=>['GRANT control']
 }),/synthetic grant failure/);
 assert.deepEqual(calls,['BEGIN','REVOKE broad','GRANT tenant','ROLLBACK']);
});

test('production migration runner refuses runtime URLs for a different database target before connecting',async()=>{
 const {runProductionMigration}=await import('../server/production/migrate.js');
 for(const DATABASE_URL of [
  'postgresql://wimblo_tenant_runtime:tenant-secret@other-db.example.test/neondb?sslmode=verify-full',
  'postgresql://wimblo_tenant_runtime:tenant-secret@db.example.test/otherdb?sslmode=verify-full'
 ])await assert.rejects(()=>runProductionMigration({
  env:{...validEnv(),DATABASE_URL},
  poolFactory:()=>{throw new Error('pool should not start');}
 }),/same database authority and name/);
});

test('runtime hardening requires only the exact tenant and control function capabilities',async()=>{
 const {assertRuntimeRoleHardening}=await import('../server/production/migrate.js');
 const roles={tenant:'wimblo_tenant_runtime',control:'wimblo_control_runtime'};
 const baseRows=[
  [{role_name:roles.tenant,rolsuper:false,rolbypassrls:false,rolcreatedb:false,rolcreaterole:false,rolreplication:false},{role_name:roles.control,rolsuper:false,rolbypassrls:false,rolcreatedb:false,rolcreaterole:false,rolreplication:false}],
  [{role_name:roles.tenant,can_create:false},{role_name:roles.control,can_create:false}],[],[],
  [
   {role_name:roles.tenant,signature:'public.wimblo_current_tenant()'},
   {role_name:roles.tenant,signature:'wimblo_platform.can_reverse_import(uuid,uuid)'},
   {role_name:roles.tenant,signature:'wimblo_platform.workspace_operator_actions()'},
   {role_name:roles.tenant,signature:'wimblo_platform.active_membership(uuid,uuid)'},
   {role_name:roles.tenant,signature:'wimblo_platform.append_sensitive_audit(uuid,text,text,text,jsonb)'},
   {role_name:roles.tenant,signature:'wimblo_platform.membership_role(uuid,uuid)'},
   {role_name:roles.tenant,signature:'wimblo_platform.object_lifecycle_update(uuid,text,integer,text,text,boolean,date,timestamp with time zone)'},
   {role_name:roles.control,signature:'wimblo_platform.lock_first_owner_workspace(uuid)'},
   {role_name:roles.control,signature:'wimblo_platform.tenant_state(uuid)'},
   {role_name:roles.control,signature:'wimblo_platform.runnable_tenant_ids()'},
   {role_name:roles.control,signature:'wimblo_platform.due_tenant_ids(text[],boolean,boolean)'},
   {role_name:roles.control,signature:'wimblo_platform.dead_letter_count()'},
   {role_name:roles.control,signature:'wimblo_platform.function_controls(uuid)'},
   {role_name:roles.control,signature:'wimblo_platform.platform_set_function_control(uuid,uuid,text,text,text)'},
   {role_name:roles.control,signature:'wimblo_platform.platform_workspaces(uuid)'},
   {role_name:roles.control,signature:'wimblo_platform.platform_set_workspace_status(uuid,uuid,integer,text,text)'},
   {role_name:roles.control,signature:'wimblo_platform.platform_workspace_members(uuid,uuid,text)'},
   {role_name:roles.control,signature:'wimblo_platform.platform_member_action(uuid,text,uuid,uuid,text,text)'}
  ]
 ];
 let index=0;
 const session={query:async(sql)=>{if(index===4)assert.match(sql,/to_regprocedure\('public\.wimblo_current_tenant\(\)'\)/);return {rows:baseRows[index++]};}};
 assert.deepEqual(await assertRuntimeRoleHardening(session,roles),{roles:2,leastPrivilege:true});

 for(const signature of ['wimblo_platform.lock_first_owner_workspace(uuid)','wimblo_platform.can_reverse_import(uuid,uuid)','public.wimblo_current_tenant()','wimblo_platform.append_sensitive_audit(uuid,text,text,text,jsonb)','wimblo_platform.membership_role(uuid,uuid)']){
  index=0;
  const missingSession={query:async()=>({rows:index===4?baseRows[index++].filter(row=>row.signature!==signature):baseRows[index++]})};
  await assert.rejects(()=>assertRuntimeRoleHardening(missingSession,roles),error=>error.message.includes(`${signature} required EXECUTE missing`));
 }

 for(const extra of [
  {role_name:roles.control,signature:'wimblo_platform.append_sensitive_audit(uuid,text,text,text,jsonb)'},
  {role_name:roles.tenant,signature:'wimblo_platform.tenant_state(uuid)'}
 ]){
  index=0;
  const excessiveSession={query:async()=>({rows:index===4?[...baseRows[index++],extra]:baseRows[index++]})};
  await assert.rejects(()=>assertRuntimeRoleHardening(excessiveSession,roles),error=>error.message.includes(`${extra.role_name} ${extra.signature} unexpected EXECUTE`));
 }
});

// The GitHub workflow's log is public: no host, role name or row value may reach it.
test('on GitHub Actions the runner prints versions and identifiers, never names or messages',async()=>{
 const {runProductionMigration,successReport,failureLine}=await import('../server/production/migrate.js');
 const {applyMigrations,MIGRATIONS,classifyError}=await import('../server/persistence/index.js');
 const env={GITHUB_ACTIONS:'true'};
 const result={schemaVersion:95,appliedVersions:[95],tenantRole:'wimblo_tenant_runtime',controlRole:'wimblo_control_runtime',securityDefinerFunctions:4,runtimeRolesVerified:2};
 assert.deepEqual(successReport(result,env),{schemaVersion:95,appliedVersions:[95]});
 assert.equal(successReport(result,{}),result);

 const rejected=Object.assign(new Error('invalid input syntax for type uuid: "donor@private.example"'),{code:'22P02',constraint:'donors_pkey'});
 const [first]=MIGRATIONS;
 const failed=await applyMigrations({query:async sql=>{if(sql===first.statements[0])throw classifyError(rejected);return {rows:sql.includes('rolsuper')?[{rolsuper:true}]:[]};}},{list:[first]}).catch(error=>error);
 const line=failureLine(failed,env);
 assert.match(line,new RegExp(`Migration 1 \\(${first.name}\\)`));
 assert.match(line,/22P02/);
 assert.match(line,/donors_pkey/);
 assert.doesNotMatch(line,/donor@private/);
 assert.match(failureLine(failed,{}),/donor@private/);

 const unreachable=Object.assign(new Error('getaddrinfo ENOTFOUND db.private.example'),{code:'ENOTFOUND'});
 assert.match(failureLine(unreachable,env),/ENOTFOUND/);
 assert.doesNotMatch(failureLine(unreachable,env),/private/);
 assert.doesNotMatch(failureLine(new Error('Production migration refused before changing the schema: wimblo_tenant_runtime owns schema x.'),env),/wimblo_tenant_runtime/);
 assert.match(failureLine(new Error('Production migration refused before changing the schema: wimblo_tenant_runtime owns schema x.'),env),/refused before changing the schema/);

 const sslmode=await runProductionMigration({env:{...validEnv(),DATABASE_URL:'postgresql://u:p@db.example.test/neondb?sslmode=require'}}).catch(error=>error);
 assert.match(failureLine(sslmode,env),/DATABASE_URL must authenticate.*sslmode=verify-full/);
});
