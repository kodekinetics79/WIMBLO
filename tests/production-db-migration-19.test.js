import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {MIGRATIONS,SCHEMA_VERSION,MIGRATION_LEDGER_TABLE,applyMigrations,planMigrations} from '../server/persistence/index.js';

const migration19=()=>MIGRATIONS.find(entry=>entry.version===19);
const squash=sql=>sql.replace(/\s+/g,' ').trim();
const statements19=()=>migration19().statements.map(squash);

test('migrations 19 through 115 follow version 18 and history 1-18 is untouched',()=>{
 assert.equal(SCHEMA_VERSION,115);
 assert.deepEqual(MIGRATIONS.map(entry=>entry.version),Array.from({length:115},(_,index)=>index+1));
 // Checksummed history: if anyone edits migrations 1-18 this digest changes (and planMigrations would refuse a live database).
 const digest=createHash('sha256').update(MIGRATIONS.slice(0,18).map(entry=>entry.checksum).join('\n')).digest('hex');
 assert.equal(digest,'310ac930da1fd0113d3eb6585b37aa3a9f9fbee8e5469787497ee4b1dd00c5e7');
 const upgrade=planMigrations(MIGRATIONS.slice(0,18).map(({version,name,checksum})=>({version,name,checksum})));
 assert.deepEqual(upgrade.pending.map(entry=>entry.version),[19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,75,76,77,78,79,80,81,82,83,84,85,86,87,88,89,90,91,92,93,94,95,96,97,98,99,100,101,102,103,104,105,106,107,108,109,110,111,112,113,114,115],'a v18 database upgrades by applying exactly migrations 19 through 98');
});

test('party_events.actor_identity_id gains the sibling membership FK as NOT VALID and keeps NULL actors legal',()=>{
 const sql=statements19();
 const fk=sql.find(statement=>statement.startsWith('ALTER TABLE party_events ADD CONSTRAINT'));
 assert.ok(fk,'a party_events constraint is expected');
 assert.match(fk,/FOREIGN KEY \(tenant_id, actor_identity_id\) REFERENCES wimblo_platform\.memberships\(tenant_id, identity_id\) ON DELETE RESTRICT NOT VALID$/);
 // Existing rows are append-only (trigger) and cannot be corrected, so validation must never run in the migration.
 assert.equal(sql.some(statement=>/VALIDATE CONSTRAINT party_events_/.test(statement)),false);
 // Nothing may make the nullable column mandatory: a NULL actor stays allowed (FK is MATCH SIMPLE).
 assert.equal(sql.some(statement=>/party_events.*(SET NOT NULL|MATCH FULL)/.test(statement)),false);
 const sibling=MIGRATIONS.find(entry=>entry.version===14).statements.join('\n');
 assert.match(sibling,/FOREIGN KEY \(tenant_id, owner_identity_id\) REFERENCES wimblo_platform\.memberships\(tenant_id, identity_id\) ON DELETE RESTRICT/);
 const original=MIGRATIONS.find(entry=>entry.version===13).statements.find(statement=>statement.startsWith('CREATE TABLE party_events'));
 assert.match(original,/actor_identity_id uuid,/,'the column stays nullable');
});

test('gift money carries an explicit currency, added without a table rewrite and validated safely',()=>{
 const sql=statements19();
 for(const table of ['gift_ledger','gift_allocations']){
  assert.ok(sql.includes(`ALTER TABLE ${table} ADD COLUMN currency char(3) NOT NULL DEFAULT 'USD'`),`${table} column`);
  const add=sql.findIndex(statement=>statement.startsWith(`ALTER TABLE ${table} ADD CONSTRAINT ${table}_currency_check CHECK (currency ~ '^[A-Z]{3}$') NOT VALID`));
  const validate=sql.indexOf(`ALTER TABLE ${table} VALIDATE CONSTRAINT ${table}_currency_check`);
  assert.ok(add>=0,`${table} check constraint`);
  assert.ok(validate>add,`${table} constraint is validated after it is added`);
  assert.ok(sql.indexOf(`ALTER TABLE ${table} ADD COLUMN currency char(3) NOT NULL DEFAULT 'USD'`)<add);
 }
});

test('duplicate-data guards are partial unique indexes scoped by tenant first',()=>{
 const sql=statements19();
 assert.ok(sql.includes("CREATE UNIQUE INDEX contact_points_one_primary ON contact_points(tenant_id, party_id, type) WHERE is_primary AND status = 'active'"));
 assert.ok(sql.includes("CREATE UNIQUE INDEX relationships_active_unique ON relationships(tenant_id, from_party_id, to_party_id, type) WHERE status = 'active'"));
});

test('only the two exact-duplicate indexes are dropped; the three-column stage key and unreviewed indexes stay',()=>{
 const sql=statements19();
 const drops=sql.filter(statement=>/^DROP /.test(statement));
 assert.deepEqual(drops,['DROP INDEX IF EXISTS contact_points_tenant_normalized','DROP INDEX IF EXISTS pipeline_stages_view']);
 // The dropped indexes really are duplicates of constraint indexes created earlier.
 const earlier=MIGRATIONS.slice(0,18).flatMap(entry=>entry.statements).map(squash).join('\n');
 assert.match(earlier,/UNIQUE \(tenant_id, type, normalized_value\)/);
 assert.match(earlier,/CREATE INDEX contact_points_tenant_normalized ON contact_points\(tenant_id, type, normalized_value\)/);
 assert.match(earlier,/UNIQUE \(tenant_id, pipeline_id, position\)/);
 assert.match(earlier,/CREATE INDEX pipeline_stages_view ON pipeline_stages\(tenant_id, pipeline_id, position\)/);
 assert.match(earlier,/UNIQUE \(tenant_id, pipeline_id, stage_id\)/);
 const text=sql.join('\n');
 assert.doesNotMatch(text,/leads_qualification|opportunities_owner_status|pipeline_stages_tenant_id_pipeline_id_stage_id/);
});

test('gift currency is backfilled by a default that is dropped in the same migration, so a writer that omits currency fails',()=>{
 const sql=statements19();
 for(const table of ['gift_ledger','gift_allocations']){
  const add=sql.indexOf(`ALTER TABLE ${table} ADD COLUMN currency char(3) NOT NULL DEFAULT 'USD'`),drop=sql.indexOf(`ALTER TABLE ${table} ALTER COLUMN currency DROP DEFAULT`);
  assert.ok(add>=0&&drop>add,`${table}: default backfills existing rows, then is dropped`);
 }
});

test('migration 19 is expand-first: no table, column, rename or type change is destructive',()=>{
 const text=statements19().join('\n');
 // Dropping a column DEFAULT changes no stored data, so it is the one ALTER COLUMN allowed.
 assert.doesNotMatch(text.replace(/ALTER COLUMN \w+ DROP DEFAULT/g,''),/DROP (TABLE|COLUMN|CONSTRAINT)|RENAME|ALTER COLUMN|TRUNCATE|DELETE FROM|UPDATE /);
 assert.doesNotMatch(text,/CONCURRENTLY/,'migrations run inside a transaction, where CONCURRENTLY is illegal');
});

test('every migration transaction begins with a bounded lock wait before any DDL',async()=>{
 const log=[];
 const session={async query(text){
  const sql=text.trim();log.push(sql);
  if(sql.includes('FROM pg_roles'))return {rows:[{name:'owner',rolsuper:false,rolbypassrls:true}]};
  if(sql.startsWith('SELECT version'))return {rows:[]};
  return {rows:[],rowCount:0};
 }};
 const result=await applyMigrations(session);
 assert.equal(result.applied.length,MIGRATIONS.length);
 const begins=log.reduce((all,sql,index)=>sql==='BEGIN'?[...all,index]:all,[]);
 assert.equal(begins.length,MIGRATIONS.length);
 for(const index of begins){
  assert.equal(log[index+1],"SET LOCAL lock_timeout = '3s'",'lock_timeout must be the first statement inside the transaction');
  assert.notEqual(log[index+2]?.startsWith('SET LOCAL lock_timeout'),true);
 }
 // SET LOCAL is runner behaviour, not migration text, so it cannot alter any checksum.
 assert.equal(MIGRATIONS.some(entry=>entry.statements.some(statement=>/lock_timeout/.test(statement))),false);
 // Ledger row and COMMIT still close each transaction.
 assert.equal(log.filter(sql=>sql.startsWith(`INSERT INTO ${MIGRATION_LEDGER_TABLE}`)).length,MIGRATIONS.length);
 assert.equal(log.filter(sql=>sql==='COMMIT').length,MIGRATIONS.length);
});

test('a lock-timeout failure rolls the migration back and records nothing for it',async()=>{
 const log=[];
 const session={async query(text){
  const sql=text.trim();log.push(sql);
  if(sql.includes('FROM pg_roles'))return {rows:[{name:'owner',rolsuper:false,rolbypassrls:true}]};
  if(sql.startsWith('SELECT version'))return {rows:MIGRATIONS.slice(0,18).map(({version,name,checksum})=>({version,name,checksum}))};
  if(sql.startsWith('ALTER TABLE party_events ADD CONSTRAINT'))throw Object.assign(new Error('canceling statement due to lock timeout'),{code:'55P03'});
  return {rows:[],rowCount:0};
 }};
 await assert.rejects(()=>applyMigrations(session),/Migration 19 \(.+\) failed and was rolled back: canceling statement due to lock timeout/);
 assert.ok(log.includes('ROLLBACK'));
 assert.equal(log.some(sql=>sql.startsWith(`INSERT INTO ${MIGRATION_LEDGER_TABLE}`)),false);
});

test('migration 20 puts object lifecycle rules in a tenant-scoped definer function that PUBLIC cannot execute',()=>{
 const sql=MIGRATIONS.find(entry=>entry.version===20).statements.map(squash);
 const fn=sql.find(statement=>statement.startsWith('CREATE FUNCTION wimblo_platform.object_lifecycle_update'));
 assert.ok(fn,'function is created');
 assert.match(fn,/SECURITY DEFINER SET search_path = pg_catalog, public/);
 assert.match(fn,/requested_tenant IS DISTINCT FROM public\.wimblo_current_tenant\(\)/,'tenant scope is checked inside the function');
 for(const rule of ['A deleted revision cannot change','Retention can be extended but not shortened','Illegal object state transition','legal hold or inside its retention window'])assert.ok(fn.includes(rule),rule);
 assert.ok(sql.some(statement=>/^REVOKE ALL ON FUNCTION wimblo_platform\.object_lifecycle_update\(.*\) FROM PUBLIC$/.test(statement)));
});
