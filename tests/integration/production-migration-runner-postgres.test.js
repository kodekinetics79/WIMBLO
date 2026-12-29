import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createPostgresPool,SCHEMA_VERSION} from '../../server/persistence/index.js';
import {runProductionMigration,assertRuntimeRoleHardening} from '../../server/production/migrate.js';

// Explicit opt-in command, like the other integration files: no missing-database skip.
// Only the transport is adapted for the disposable loopback server. The real runner's
// config validation, migrations, hardening, grants and both verifiers all execute.
const BASE_URL=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const loopback=url=>assert.ok(['127.0.0.1','localhost','[::1]'].includes(url.hostname),'Migration runner integration requires loopback PostgreSQL.');
const identifier=value=>{assert.match(value,/^[a-z_][a-z0-9_]{0,62}$/);return `"${value}"`;};

test('actual production migration runner grants least privilege and succeeds again with three distinct PostgreSQL roles',async t=>{
 const base=new URL(BASE_URL);loopback(base);
 assert.equal(base.searchParams.has('host'),false);assert.equal(base.searchParams.has('port'),false);
 const suffix=`${process.pid}_${randomUUID().replaceAll('-','').slice(0,12)}`;
 const database=`wimblo_migrate_${suffix}`,roles={migration:`wimblo_mo_${suffix}`,tenant:`wimblo_mt_${suffix}`,control:`wimblo_mc_${suffix}`};
 const password=randomUUID(),createdRoles=[],pools=[];
 let databaseCreated=false;
 const admin=createPostgresPool({connectionString:base.toString(),max:1,acquireAttempts:1,connectionTimeoutMs:3000,applicationName:'wimblo-migration-test-admin'});
 t.after(async()=>{
  try{
   await Promise.all(pools.map(pool=>pool.end()));
   await admin.withAdminSession(async session=>{
    if(databaseCreated)await session.query(`DROP DATABASE ${identifier(database)} WITH (FORCE)`);
    for(const role of createdRoles.reverse())await session.query(`DROP ROLE ${identifier(role)}`);
   });
  }finally{await admin.end();}
 });
 await admin.withAdminSession(async session=>{
  for(const [kind,role] of Object.entries(roles)){
   await session.query(`CREATE ROLE ${identifier(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION ${kind==='migration'?'BYPASSRLS':'NOBYPASSRLS'} PASSWORD '${password}'`);
   createdRoles.push(role);
  }
  await session.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(roles.migration)}`);
  databaseCreated=true;
 });
 const connectionFor=(role,{production=false}={})=>{
  const url=new URL(base);url.pathname=`/${database}`;url.username=role;url.password=password;
  url.searchParams.set('sslmode',production?'verify-full':'disable');return url.toString();
 };
 const env={NODE_ENV:'production',MIGRATION_DATABASE_URL:connectionFor(roles.migration,{production:true}),DATABASE_URL:connectionFor(roles.tenant,{production:true}),CONTROL_DATABASE_URL:connectionFor(roles.control,{production:true})};
 const poolFactory=options=>{
  const url=new URL(options.connectionString);loopback(url);
  assert.equal(url.pathname,`/${database}`);assert.equal(url.username,roles.migration);
  assert.equal(url.searchParams.get('sslmode'),'verify-full');
  // The local test server has no TLS certificate; this exception exists only in
  // this test adapter and is not evidence of production TLS validation.
  url.searchParams.set('sslmode','disable');
  return createPostgresPool({...options,connectionString:url.toString()});
 };
 const first=await runProductionMigration({env,poolFactory});
 assert.equal(first.schemaVersion,SCHEMA_VERSION);
 assert.deepEqual(first.appliedVersions,Array.from({length:SCHEMA_VERSION},(_,i)=>i+1));
 assert.equal(first.runtimeRolesVerified,2);
 assert.equal(first.tenantRole,roles.tenant);assert.equal(first.controlRole,roles.control);
 const connect=role=>{const pool=createPostgresPool({connectionString:connectionFor(role),max:1});pools.push(pool);return pool;};
 const owner=connect(roles.migration),tenant=connect(roles.tenant),control=connect(roles.control);
 const signatures=['wimblo_platform.append_sensitive_audit(uuid,text,text,text,jsonb)','wimblo_platform.membership_role(uuid,uuid)'];
 for(const [pool,role,expected] of [[tenant,roles.tenant,true],[control,roles.control,false]]){
  await pool.withAdminSession(async session=>{
   const {rows:[identity]}=await session.query('SELECT current_user AS role');assert.equal(identity.role,role);
   const {rows}=await session.query("SELECT signature,has_function_privilege(current_user,signature,'EXECUTE') AS executable FROM unnest($1::text[]) required(signature)",[signatures]);
   assert.equal(rows.length,2);for(const row of rows)assert.equal(row.executable,expected,row.signature);
  });
 }
 // Real catalog negatives: required grants remain required, and the control role
 // cannot inherit the sensitive tenant capability. Re-running repairs both cases.
 await owner.withAdminSession(async session=>{
  for(const signature of signatures){
   await session.query(`REVOKE EXECUTE ON FUNCTION ${signature} FROM ${identifier(roles.tenant)}`);
   await assert.rejects(()=>assertRuntimeRoleHardening(session,roles),error=>error.message.includes(`${signature} required EXECUTE missing`));
   await session.query(`GRANT EXECUTE ON FUNCTION ${signature} TO ${identifier(roles.tenant)}`);
  }
  await session.query(`GRANT EXECUTE ON FUNCTION ${signatures[0]} TO ${identifier(roles.control)}`);
  await assert.rejects(()=>assertRuntimeRoleHardening(session,roles),/unexpected EXECUTE/);
 });
 // Run again beside a connected app: straight after each blanket revoke, the app must still have its access.
 const seen=[];
 const watched=options=>{
  const pool=poolFactory(options);
  return {...pool,end:()=>pool.end(),withAdminSession:fn=>pool.withAdminSession(session=>fn({query:async(sql,values)=>{
   const result=await session.query(sql,values);
   if(sql.startsWith('REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public'))
    seen.push(await tenant.withAdminSession(async live=>(await live.query("SELECT has_table_privilege(current_user,'public.tenants','SELECT') AS ok")).rows[0].ok));
   return result;
  }}))};
 };
 const repeated=await runProductionMigration({env,poolFactory:watched});
 assert.deepEqual(repeated,{...first,appliedVersions:[]});
 assert.deepEqual(seen,[true,true]);
 await control.withAdminSession(async session=>{
  const {rows:[row]}=await session.query("SELECT has_function_privilege(current_user,$1,'EXECUTE') AS executable",[signatures[0]]);
  assert.equal(row.executable,false,'repeat run must remove the extra control grant');
 });
 await owner.withAdminSession(async session=>{
  assert.deepEqual(await assertRuntimeRoleHardening(session,roles),{roles:2,leastPrivilege:true});
 });
});
