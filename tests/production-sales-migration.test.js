import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

test('migration 42 adds a tenant-scoped product and service catalog without rewriting existing history',()=>{
 const previous=MIGRATIONS.slice(0,41).map(({version,name,checksum})=>({version,name,checksum}));
 const pending=planMigrations(previous,MIGRATIONS.slice(0,42)).pending;
 assert.deepEqual(pending.map(m=>[m.version,m.name]),[[42,'sales-product-catalog']]);
 const sql=pending[0].statements.join('\n');
 for(const fragment of ['PRIMARY KEY (tenant_id,product_id)','UNIQUE (tenant_id,sku)','FOREIGN KEY (tenant_id,created_by)','unit_price_cents BETWEEN 0 AND 9007199254740991','FORCE ROW LEVEL SECURITY','WITH CHECK (tenant_id = wimblo_current_tenant())','wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=42'])assert.ok(sql.includes(fragment),fragment);
 assert.ok(TENANT_TABLES.includes('sales_products'));
 const grants=applicationRoleGrants('wimblo_app').filter(sql=>sql.includes('sales_products'));
 assert.deepEqual(grants,[
  'REVOKE ALL PRIVILEGES ON sales_products FROM wimblo_app',
  'GRANT SELECT, INSERT ON sales_products TO wimblo_app',
  'GRANT UPDATE (name, unit_price_cents, status, version, updated_at) ON sales_products TO wimblo_app'
 ]);
 assert.equal(controlPlaneRoleGrants('wimblo_control').some(sql=>sql.startsWith('GRANT')&&sql.includes('sales_products')),false);
});

test('migration 43 keeps tenant quote draft revisions append-only and checks snapshot arithmetic',()=>{
 const previous=MIGRATIONS.slice(0,42).map(({version,name,checksum})=>({version,name,checksum}));
 const pending=planMigrations(previous,MIGRATIONS.slice(0,43)).pending;
 assert.deepEqual(pending.map(m=>[m.version,m.name]),[[43,'sales-quote-drafts']]);
 const sql=pending[0].statements.join('\n');
 for(const fragment of ['PRIMARY KEY (tenant_id,opportunity_id,version)','UNIQUE (tenant_id,request_id)','FOREIGN KEY (tenant_id,created_by)','FOREIGN KEY (tenant_id,opportunity_id)','FORCE ROW LEVEL SECURITY','WITH CHECK (tenant_id = wimblo_current_tenant())','wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=43','BEFORE UPDATE OR DELETE','BEFORE TRUNCATE','wimblo_sales_lines_valid(lines,total_cents)'])assert.ok(sql.includes(fragment),fragment);
 assert.deepEqual(applicationRoleGrants('wimblo_app').filter(sql=>sql.includes('sales_quote_drafts')),['GRANT SELECT, INSERT ON sales_quote_drafts TO wimblo_app']);
 assert.equal(controlPlaneRoleGrants('wimblo_control').some(sql=>sql.startsWith('GRANT')&&sql.includes('sales_quote_drafts')),false);
});

test('migration 44 allows atomic stage swaps and preserves the quote schema history',()=>{
 const previous=MIGRATIONS.slice(0,43).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(previous.at(-1).checksum,'a05878326c68044a7a208b3b980e5e80ddc8a8db35fbce0c02cedb5e9d7ab98e');
 const pending=planMigrations(previous,MIGRATIONS.slice(0,44)).pending;
 assert.deepEqual(pending.map(m=>[m.version,m.name]),[[44,'sales-pipeline-stage-order']]);
 const sql=pending[0].statements.join('\n');
 for(const fragment of ['UNIQUE (tenant_id,pipeline_id,position) DEFERRABLE INITIALLY IMMEDIATE','wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=44'])assert.ok(sql.includes(fragment),fragment);
});
