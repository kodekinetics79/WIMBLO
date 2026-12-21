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
