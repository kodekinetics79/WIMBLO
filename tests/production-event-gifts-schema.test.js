import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

const history=MIGRATIONS.slice(0,89).map(({version,name,checksum})=>({version,name,checksum}));

test('90 follows 89',()=>{
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,90));
 assert.deepEqual(pending.map(row=>[row.version,row.name]),[[90,'crm-event-gifts']]);
});

test('event gift links are installed tenant isolated and insert only',()=>{
 const sql=(MIGRATIONS[89]?.statements??[]).join('\n');
 for(const fragment of ['wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=90',
  'CREATE TABLE event_gift_links(','PRIMARY KEY (tenant_id,gift_id,version)','UNIQUE (tenant_id,request_id)',
  'CHECK (linked=(version%2=1))','CHECK (linked=(reason IS NULL))','REFERENCES fundraising_gifts(tenant_id,gift_id)',
  'REFERENCES event_sessions(tenant_id,event_id)','REFERENCES event_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED',
  'CREATE INDEX event_gift_links_event ON event_gift_links(tenant_id,event_id)',
  'ALTER TABLE event_gift_links ENABLE ROW LEVEL SECURITY','ALTER TABLE event_gift_links FORCE ROW LEVEL SECURITY',
  'CREATE POLICY event_gift_links_tenant_isolation',
  'CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON event_gift_links',
  'CREATE TRIGGER event_gift_link_guard BEFORE INSERT OR UPDATE OR DELETE ON event_gift_links',
  'CREATE CONSTRAINT TRIGGER event_gift_link_receipt AFTER INSERT ON event_gift_links DEFERRABLE INITIALLY DEFERRED',
  'wimblo_crm_event_gift_in_use(NEW.gift_id)',
  'REVOKE ALL ON FUNCTION public.wimblo_crm_event_gift_link_guard() FROM PUBLIC'])
  assert.ok(sql.includes(fragment),fragment);
 assert.ok(!sql.includes('wimblo_crm_event_gift_exclusion'),'a linked gift stays editable');
 assert.ok(TENANT_TABLES.indexOf('event_gift_links')>TENANT_TABLES.indexOf('event_registration_credits'));
 assert.ok(TENANT_TABLES.indexOf('event_gift_links')>TENANT_TABLES.indexOf('fundraising_gifts'));
 assert.deepEqual(applicationRoleGrants('wimblo_app').filter(row=>row.includes('event_gift_links')),[
  'REVOKE ALL PRIVILEGES ON event_gift_links FROM wimblo_app','GRANT SELECT, INSERT ON event_gift_links TO wimblo_app'
 ]);
 assert.ok(!controlPlaneRoleGrants('wimblo_control').some(row=>row.startsWith('GRANT')&&row.includes('event_gift_links')));
});
