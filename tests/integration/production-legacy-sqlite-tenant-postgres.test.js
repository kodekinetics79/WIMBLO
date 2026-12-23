import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {applicationRoleGrants,applyMigrations,createPostgresPool,createSqliteRepository,migrateSqliteWorkspaceToPostgres,PERSISTENCE_CODES} from '../../server/persistence/index.js';

const BASE_URL=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const identifier=value=>{assert.match(value,/^[a-z_][a-z0-9_]{0,62}$/);return '"' + value + '"';};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

test('legacy SQLite copy requires a provisioned tenant and preserves the acknowledged existing-tenant copy',async t=>{
 const base=new URL(BASE_URL);
 assert.ok(['postgres:','postgresql:'].includes(base.protocol));
 assert.ok(['127.0.0.1','localhost','[::1]'].includes(base.hostname),'Legacy migration proof requires disposable loopback PostgreSQL.');
 assert.equal(base.search,'','Database overrides are prohibited in this integration test.');
 const suffix=process.pid+'_'+randomUUID().replaceAll('-','').slice(0,12);
 const dbName='wimblo_legacy_'+suffix, runtimeRole='wimblo_leg_rt_'+suffix;
 const password=randomUUID(), pools=[];
 let databaseCreated=false, roleCreated=false;
 const admin=createPostgresPool({connectionString:base.toString(),max:1,acquireAttempts:1,connectionTimeoutMs:3000});
 const directory=await mkdtemp(join(tmpdir(),'wimblo-legacy-tenant-'));
 t.after(async()=>{
  try{
   for(const pool of pools)await pool.end();
   await admin.withAdminSession(async session=>{
    if(databaseCreated)await session.query('DROP DATABASE '+identifier(dbName)+' WITH (FORCE)');
    if(roleCreated)await session.query('DROP ROLE '+identifier(runtimeRole));
   });
  }finally{await admin.end();await rm(directory,{recursive:true,force:true});}
 });
 await admin.withAdminSession(async session=>{
  await session.query('CREATE ROLE '+identifier(runtimeRole)+' LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '+ "'"+password+"'");
  roleCreated=true;
  await session.query('CREATE DATABASE '+identifier(dbName));
  databaseCreated=true;
 });
 const connect=(runtime=false)=>{
  const url=new URL(base);url.pathname='/'+dbName;
  if(runtime){url.username=runtimeRole;url.password=password;}
  const pool=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1,connectionTimeoutMs:3000});
  pools.push(pool);return pool;
 };
 const owner=connect(),runtime=connect(true);
 await owner.withAdminSession(async session=>{
  await applyMigrations(session);
  for(const grant of applicationRoleGrants(runtimeRole))await session.query(grant);
 });
 const tenantId=randomUUID(), sqlitePath=join(directory,'legacy.sqlite');
 const legacy=createSqliteRepository({tenantId,dbPath:sqlitePath});
 try{
  legacy.putSettings({organizationName:'Synthetic legacy donor workspace',fiscalStartMonth:7});
  legacy.putUser({id:'legacy-admin',name:'Test Operator',email:'legacy@synthetic.invalid',role:'admin',passwordHash:'synthetic',active:1,version:1});
  legacy.createRecord('constituents',{id:'legacy-donor',name:'Test Donor',type:'Individual',version:1});
  legacy.writeFinancialBatch({gift:{id:'legacy-gift',constituentId:'legacy-donor',date:'2025-01-02',amount:1999,status:'Posted',allocations:[{designationId:'legacy-fund',amount:1999}],version:1},audit:{actor:'legacy',action:'create_gift'}});
 }finally{legacy.close();}
 const extra=new DatabaseSync(sqlitePath);
 try{extra.exec("CREATE TABLE legacy_only(id TEXT PRIMARY KEY); INSERT INTO legacy_only VALUES('fixture')");}
 finally{extra.close();}
 const originalSha=sha(await readFile(sqlitePath));
 const options={sqlitePath,tenantId,acknowledgeUnconvertedTables:['legacy_only'],tenant:{name:'Source metadata only'}};
 const counts=async()=>owner.withAdminSession(async session=>{
  const result={};
  for(const table of ['tenants','records','users','settings','audit_entries','gift_ledger','gift_allocations']){
   const {rows:[row]}=await session.query('SELECT count(*)::int AS n FROM '+table+' WHERE tenant_id=$1',[tenantId]);
   result[table]=row.n;
  }
  return result;
 });
 const empty={tenants:0,records:0,users:0,settings:0,audit_entries:0,gift_ledger:0,gift_allocations:0};
 await t.test('dry run is read-only, without a PostgreSQL connection',async()=>{
  const evidence=await migrateSqliteWorkspaceToPostgres({...options,dryRun:true});
  assert.equal(evidence.dryRun,true);
  assert.equal(evidence.verified,false);
  assert.deepEqual(await counts(),empty);
 });
 await t.test('the privileged database owner remains prohibited and creates no tenant',async()=>{
  await assert.rejects(()=>migrateSqliteWorkspaceToPostgres({...options,pool:owner}),{code:PERSISTENCE_CODES.ISOLATION});
  assert.deepEqual(await counts(),empty);
 });
 await t.test('authorized runtime receives NOT_FOUND for a missing tenant, not an attempted registration',async()=>{
  await assert.rejects(()=>migrateSqliteWorkspaceToPostgres({...options,pool:runtime}),{code:PERSISTENCE_CODES.NOT_FOUND,message:'The target tenant has not been provisioned.'});
  assert.deepEqual(await counts(),empty);
 });
 await t.test('an acknowledged existing-tenant copy still verifies, preserving target registration',async()=>{
  await owner.withAdminSession(session=>session.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Approved target','us-ca','us-east-1','us-east-1')",[tenantId]));
  await assert.rejects(()=>migrateSqliteWorkspaceToPostgres({...options,pool:runtime,acknowledgeUnconvertedTables:[]}),{code:PERSISTENCE_CODES.MIGRATION});
  const evidence=await migrateSqliteWorkspaceToPostgres({...options,pool:runtime});
  assert.equal(evidence.verified,true);
  assert.equal(evidence.financialEqual,true);
  assert.deepEqual(evidence.idDifferences,[]);
  assert.deepEqual(evidence.digestDifferences,[]);
  assert.deepEqual(evidence.acknowledgedUnconvertedTables,['legacy_only']);
  const {rows:[row]}=await owner.withAdminSession(session=>session.query('SELECT name,residency_profile FROM tenants WHERE tenant_id=$1',[tenantId]));
  assert.deepEqual(row,{name:'Approved target',residency_profile:'us-ca'});
  assert.equal(sha(await readFile(sqlitePath)),originalSha);
 });
});
