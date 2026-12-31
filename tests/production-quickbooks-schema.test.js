import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

const added=MIGRATIONS.find(item=>item.name==='crm-quickbooks');
const tables=['quickbooks_connections','quickbooks_account_maps','quickbooks_customers','quickbooks_postings'];

test('the QuickBooks tables follow the latest earlier migration',()=>{
 assert.ok(added,'migration is registered');
 const before=MIGRATIONS.slice(0,added.version-1).map(({version,name,checksum})=>({version,name,checksum}));
 const {pending}=planMigrations(before,MIGRATIONS.slice(0,added.version));
 assert.deepEqual(pending.map(row=>row.name),['crm-quickbooks']);
});

test('they are tenant isolated, gated against merges and closed to the control plane',()=>{
 const sql=(added?.statements??[]).join('\n');
 for(const table of tables){
  for(const fragment of [`CREATE TABLE ${table}(`,`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,`CREATE POLICY ${table}_tenant_isolation`])
   assert.ok(sql.includes(fragment),fragment);
  assert.ok(TENANT_TABLES.includes(table),table);
  assert.ok(!controlPlaneRoleGrants('wimblo_control').some(row=>row.startsWith('GRANT')&&row.includes(table)),table);
 }
 assert.ok(sql.includes("(status='connected')=(token_cipher IS NOT NULL)"));
 // A connection and what was sent are history: they are never deleted by the application.
 for(const table of ['quickbooks_connections','quickbooks_postings'])
  assert.ok(!applicationRoleGrants('wimblo_app').some(row=>row.startsWith('GRANT')&&row.includes(table)&&row.includes('DELETE')),table);
});
