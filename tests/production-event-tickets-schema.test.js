import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

const history=MIGRATIONS.slice(0,88).map(({version,name,checksum})=>({version,name,checksum}));

test('89 follows 88, whose checksum is unchanged',()=>{
 assert.equal(history.at(-1).checksum,'73d33aff41c05655b0966655130eb5b1c13a3251004fabca566cf437ea3f5984');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,89));
 assert.deepEqual(pending.map(row=>[row.version,row.name]),[[89,'crm-event-ticket-payments']]);
});

test('ticket prices, credits and registration payments are installed tenant isolated and insert only',()=>{
 const sql=(MIGRATIONS[88]?.statements??[]).join('\n');
 for(const fragment of ['wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=89',
  'ADD COLUMN price_minor bigint NOT NULL DEFAULT 0','ADD CONSTRAINT event_ticket_currency_pair','CREATE TABLE event_registration_credits(',
  'ALTER TABLE event_registration_credits ENABLE ROW LEVEL SECURITY','ALTER TABLE event_registration_credits FORCE ROW LEVEL SECURITY',
  'CREATE POLICY event_registration_credits_tenant_isolation',
  'CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON event_registration_credits',
  'CREATE TRIGGER event_credit_guard BEFORE INSERT OR UPDATE OR DELETE ON event_registration_credits',
  'CREATE CONSTRAINT TRIGGER event_credit_receipt AFTER INSERT ON event_registration_credits DEFERRABLE INITIALLY DEFERRED',
  "DROP CONSTRAINT payment_offline_events_kind_check","kind IN ('dues','registration')",'payment_offline_source','payment_offline_registrations','event_registrations_by_id','plan_cache_mode=force_custom_plan',
  'REVOKE ALL ON FUNCTION public.wimblo_crm_event_ticket_currency(),public.wimblo_crm_event_credit_guard() FROM PUBLIC'])
  assert.ok(sql.includes(fragment),fragment);
 assert.ok(!sql.includes('wimblo_crm_event_guard'),'the event guard stays untouched');
 assert.ok(TENANT_TABLES.indexOf('event_registration_credits')>TENANT_TABLES.indexOf('event_sponsorship_actions'));
 assert.deepEqual(applicationRoleGrants('wimblo_app').filter(row=>row.includes('event_registration_credits')),[
  'REVOKE ALL PRIVILEGES ON event_registration_credits FROM wimblo_app','GRANT SELECT, INSERT ON event_registration_credits TO wimblo_app'
 ]);
 assert.ok(!controlPlaneRoleGrants('wimblo_control').some(row=>row.startsWith('GRANT')&&row.includes('event_registration_credits')));
});
