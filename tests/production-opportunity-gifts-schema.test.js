import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';
import {salesScale} from '../shared/salesMoney.js';

const added=MIGRATIONS.find(item=>item.name==='crm-opportunity-gifts');

test('the opportunity gift links follow the latest earlier migration',()=>{
 assert.ok(added,'migration is registered');
 const before=MIGRATIONS.slice(0,added.version-1).map(({version,name,checksum})=>({version,name,checksum}));
 const {pending}=planMigrations(before,MIGRATIONS.slice(0,added.version));
 assert.deepEqual(pending.map(row=>row.name),['crm-opportunity-gifts']);
});

test('links are installed tenant isolated, insert only and tied to records in the same tenant',()=>{
 const sql=(added?.statements??[]).join('\n');
 for(const fragment of ['CREATE TABLE opportunity_gift_links(','PRIMARY KEY (tenant_id,record_id,version)','UNIQUE (tenant_id,request_id)',
  'CHECK (num_nonnulls(gift_id,pledge_id)=1)','CHECK (record_id=coalesce(gift_id,pledge_id))',
  'CHECK (linked=(version%2=1))','CHECK (linked=(reason IS NULL))',
  'REFERENCES opportunities(tenant_id,opportunity_id)','REFERENCES fundraising_gifts(tenant_id,gift_id)',
  'REFERENCES fundraising_pledges(tenant_id,pledge_id)','REFERENCES wimblo_platform.memberships(tenant_id,identity_id)',
  'ALTER TABLE opportunity_gift_links ENABLE ROW LEVEL SECURITY','ALTER TABLE opportunity_gift_links FORCE ROW LEVEL SECURITY',
  'CREATE POLICY opportunity_gift_links_tenant_isolation',
  'CREATE TRIGGER crm_merge_write_gate BEFORE INSERT',
  'CREATE TRIGGER opportunity_gift_link_guard BEFORE INSERT',
  "module_key='sales'","module_key='fundraising'",
  'REVOKE ALL ON FUNCTION public.wimblo_crm_opportunity_gift_link_guard() FROM PUBLIC'])
  assert.ok(sql.includes(fragment),fragment);
 assert.ok(TENANT_TABLES.indexOf('opportunity_gift_links')>TENANT_TABLES.indexOf('opportunities'));
 assert.ok(TENANT_TABLES.indexOf('opportunity_gift_links')>TENANT_TABLES.indexOf('fundraising_pledges'));
 assert.deepEqual(applicationRoleGrants('wimblo_app').filter(row=>row.includes('opportunity_gift_links')),[
  'REVOKE ALL PRIVILEGES ON opportunity_gift_links FROM wimblo_app','GRANT SELECT, INSERT ON opportunity_gift_links TO wimblo_app'
 ]);
 assert.ok(!controlPlaneRoleGrants('wimblo_control').some(row=>row.startsWith('GRANT')&&row.includes('opportunity_gift_links')));
});

test('the database refuses exactly the currencies Sales does not count in hundredths',()=>{
 const sql=added.statements.join('\n');
 const listed=[...sql.match(/asked\.currency IN \(([^)]*)\)/)[1].matchAll(/'([A-Z]{3})'/g)].map(match=>match[1]).sort();
 assert.deepEqual(listed,Intl.supportedValuesOf('currency').filter(code=>salesScale(code)!==2).sort());
});
