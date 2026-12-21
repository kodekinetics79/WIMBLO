import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

const tables=['event_sessions','event_ticket_types','event_registrations','event_activities','event_requests'];
test('Events follows the verified Grants schema and guards existing party history',()=>{
 const recorded=MIGRATIONS.slice(0,50).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(recorded.at(-1).checksum,'92c84402903517beb9ee904c62d1c702aa86f845bb7016ea730f22a520e6c47b');
 const {pending}=planMigrations(recorded,MIGRATIONS.slice(0,51));
 assert.deepEqual(pending.map(m=>m.name),['events-registration']);
 const sql=pending[0].statements.join('\n');
 for(const table of tables){
  assert.ok(sql.includes('CREATE TABLE '+table+'('));
  assert.ok(sql.includes('ALTER TABLE '+table+' FORCE ROW LEVEL SECURITY'));
  assert.ok(sql.includes('CREATE POLICY '+table+'_tenant_isolation ON '+table));
  assert.ok(sql.includes('BEFORE TRUNCATE ON '+table));
 }
 for(const required of ['wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=51',
  'wimblo_crm_merge_review','wimblo_crm_import_assert_party_reversible','FROM public.event_registrations',
  'FOREIGN KEY (tenant_id,event_id,ticket_type_id)','FOREIGN KEY (tenant_id,event_id,registration_id)',
  'REFERENCES people(tenant_id,party_id)','event_registrations_active_party','UNIQUE (tenant_id,event_id,queue_number)',
  'wimblo_crm_merge_statement_guard','wimblo_crm_customization_role','wimblo.actor_identity_id',"module_key='events'",
  'p.import_retired_at IS NULL','NOT person.is_deceased','FOR UPDATE','NEW.version<>OLD.version+1'])
  assert.ok(sql.includes(required),required);
});

test('Events restores parents first, prevents deletion and grants only required state changes',()=>{
 let previous=TENANT_TABLES.indexOf('people');
 const grants=applicationRoleGrants('events_app'),control=controlPlaneRoleGrants('events_control');
 for(const table of tables){
  assert.ok(TENANT_TABLES.indexOf(table)>previous,table);
  previous=TENANT_TABLES.indexOf(table);
  const expected=['GRANT SELECT, INSERT ON '+table+' TO events_app'];
  if(table==='event_sessions')expected.push('GRANT UPDATE (status, version) ON event_sessions TO events_app');
  if(table==='event_registrations')expected.push('GRANT UPDATE (status, version, checked_in_at, cancelled_at, cancel_reason) ON event_registrations TO events_app');
  assert.ok(grants.includes('REVOKE ALL PRIVILEGES ON '+table+' FROM events_app'));
  assert.deepEqual(grants.filter(sql=>sql.startsWith('GRANT')&&sql.includes(' ON '+table+' ')),expected);
  assert.equal(control.some(sql=>sql.startsWith('GRANT')&&sql.includes(' ON '+table+' ')),false);
 }
});
