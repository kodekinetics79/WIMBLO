import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

test('historical gift imports upgrade schema 46 with protected batch receipts and no source copy',()=>{
 const previous=MIGRATIONS.slice(0,46).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(previous.at(-1).checksum,'e9149f02815e8d8952e2e245810dee91fe4122b8b6f344a842a6c4ae61fd7f17');
 const {pending}=planMigrations(previous,MIGRATIONS.slice(0,47));
 assert.deepEqual(pending.map(entry=>entry.name),['fundraising-gift-imports']);
 const sql=pending[0].statements.join('\n');
 for(const fragment of ['PRIMARY KEY (tenant_id,batch_id)','UNIQUE (tenant_id,source_sha256)','FOREIGN KEY (tenant_id,actor_identity_id)',
  'FORCE ROW LEVEL SECURITY','WITH CHECK (tenant_id = wimblo_current_tenant())','BEFORE UPDATE OR DELETE','BEFORE TRUNCATE',
  'wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=47',
  'wimblo.actor_identity_id','fundraising_gift_allocations','recorded_by_identity_id','totalCents','gift-import:'])
   assert.ok(sql.includes(fragment),fragment);
 assert.doesNotMatch(sql,/\bsource\s+text/);
});

test('import summaries restore after gifts and allocations and can only be appended and read by the tenant runtime',()=>{
 const table='fundraising_gift_imports';
 assert.ok(TENANT_TABLES.indexOf(table)>TENANT_TABLES.indexOf('fundraising_gift_allocations'));
 assert.deepEqual(applicationRoleGrants('wimblo_app').filter(sql=>sql.includes(table)),[
  'REVOKE ALL PRIVILEGES ON fundraising_gift_imports FROM wimblo_app',
  'GRANT SELECT, INSERT ON fundraising_gift_imports TO wimblo_app'
 ]);
 assert.equal(controlPlaneRoleGrants('wimblo_control').some(sql=>sql.startsWith('GRANT')&&sql.includes(table)),false);
});

test('historical pledge actors are repaired forward against the trusted session',()=>{
 const original=MIGRATIONS.find(entry=>entry.version===75);
 assert.equal(original.name,'fundraising-historical-pledge-imports');
 const repair=MIGRATIONS.find(entry=>entry.version===76);
 assert.equal(repair.name,'fundraising-historical-pledge-trusted-actor');
 const sql=repair.statements.join('\n');
 for(const fragment of ['CREATE OR REPLACE FUNCTION public.wimblo_historical_pledge_guard',
  "NEW.created_by_identity_id IS DISTINCT FROM nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid",
  'OLD.created_by_identity_id IS DISTINCT FROM NEW.created_by_identity_id',
  'Historical pledge provenance and creator are immutable',
  'wimblo_crm_customization_role','fundraising','state=\'enabled\'','NOT restoring']){
  assert.ok(sql.includes(fragment),fragment);
 }
});

test('forward split migration 74 leaves the original import guard checksum and schema 73 unchanged',()=>{
 const old=MIGRATIONS.slice(0,73).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(old[46].checksum,'d4cf93162ab6a00c5101bd11aca2e2a010d10396097e31f12f08af5a069d727d');
 assert.equal(old.at(-1).checksum,'e85615fa8384f0a21dcb39c6f3047430b2a52f4daccfd494e4f642ccd491f138');
 const {pending}=planMigrations(old,MIGRATIONS.slice(0,74));
 assert.deepEqual(pending.map(x=>[x.version,x.name]),[[74,'fundraising-gift-import-split-allocations']]);
 const sql=pending[0].statements.join('\n');
 for(const fragment of ['CREATE OR REPLACE FUNCTION public.wimblo_gift_import_guard','SECURITY INVOKER SET search_path=pg_catalog',
  "TG_OP<>'INSERT'","current_user=pg_get_userbyid","wimblo.actor_identity_id",'wimblo_crm_customization_role','fundraising_gift_imports b',
  'source_row','allocations','count(DISTINCT','NOT restoring','EXCEPT ALL','public.fundraising_gift_allocations',
  'public.fundraising_annual_receipt_gifts','max(version) FROM public.wimblo_schema_migrations)=74'])
   assert.ok(sql.includes(fragment),fragment);
 assert.doesNotMatch(sql,/DISABLE TRIGGER|NO FORCE ROW LEVEL SECURITY|DROP TRIGGER|ALTER TABLE .* NO FORCE|CREATE TABLE/i);
});
