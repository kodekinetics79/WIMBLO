import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,SCHEMA_VERSION} from '../server/persistence/migrations.js';
import {TENANT_TABLES,applicationRoleGrants} from '../server/persistence/roles.js';
import {CAPABILITY_CATALOG} from '../server/production/moduleService.js';

const VERSION=30, NAME='events-production-pack';
const TABLES=Object.freeze([
 'events','event_ticket_types','event_registrations','event_registration_attendees','event_waitlist_entries',
 'event_tickets','event_helper_assignments','event_checkins','event_checkin_reversals','event_sponsorship_levels',
 'event_sponsorships','event_sponsorship_benefits','event_payment_links','event_tasks','event_events'
]);
const APPEND_ONLY=Object.freeze(['event_checkins','event_checkin_reversals','event_events']);
const migration=()=>MIGRATIONS.find(item=>item.version===VERSION);
const sql=()=>migration()?.statements.join('\n')??'';

test('Events is a contiguous forward migration 30 with typed tenant tables and no edits to 1-29',()=>{
 assert.equal(SCHEMA_VERSION,30);
 assert.deepEqual(MIGRATIONS.map(item=>item.version),Array.from({length:30},(_,index)=>index+1));
 assert.equal(migration()?.name,NAME);
 const text=sql();
 for(const table of TABLES)assert.match(text,new RegExp(`CREATE TABLE ${table}\\(`),table);
 for(const table of TABLES){
  assert.match(text,new RegExp(`CREATE TABLE ${table}\\(\\s*tenant_id uuid NOT NULL REFERENCES tenants\\(tenant_id\\) ON DELETE RESTRICT`),`${table} tenant_id first`);
  assert.ok(TENANT_TABLES.includes(table),`${table} runtime table`);
 }
 assert.match(text,/capacity integer NOT NULL CHECK \(capacity > 0/);
 assert.match(text,/price_cents bigint NOT NULL CHECK \(price_cents BETWEEN 0/);
 assert.match(text,/amount_cents bigint NOT NULL CHECK \(amount_cents BETWEEN 1/);
 assert.match(text,/version integer NOT NULL DEFAULT 1 CHECK \(version >= 1\)/);
 for(const table of APPEND_ONLY){
  assert.match(text,new RegExp(`CREATE TABLE ${table}\\([^;]*version integer NOT NULL DEFAULT 1`),`${table} has version`);
  assert.match(text,new RegExp(`CREATE TRIGGER ${table}_append_only BEFORE UPDATE OR DELETE ON ${table}`),`${table} row history guard`);
  assert.match(text,new RegExp(`CREATE TRIGGER ${table}_no_truncate BEFORE TRUNCATE ON ${table}`),`${table} truncate guard`);
 }
 for(const table of TABLES.slice(0,-1)){
  assert.match(text,new RegExp(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`),`${table} forced RLS`);
  assert.match(text,new RegExp(`CREATE POLICY ${table}_tenant_isolation ON ${table} USING \\(tenant_id=wimblo_current_tenant\\(\\)\\) WITH CHECK \\(tenant_id=wimblo_current_tenant\\(\\)\\)`),`${table} policy`);
 }
 assert.match(text,/UNIQUE \(tenant_id, event_id, registration_id\)/);
 assert.match(text,/UNIQUE \(tenant_id, event_id, attendee_id\)/);
 assert.match(text,/UNIQUE \(tenant_id, event_id, ticket_type_id\)/);
 assert.match(text,/UNIQUE \(tenant_id, event_id, level_id\)/);
 assert.match(text,/FOREIGN KEY \(tenant_id, event_id, registration_id\) REFERENCES event_registrations\(tenant_id, event_id, registration_id\)/);
 assert.match(text,/FOREIGN KEY \(tenant_id, event_id, ticket_type_id\) REFERENCES event_ticket_types\(tenant_id, event_id, ticket_type_id\)/);
 assert.match(text,/UNIQUE INDEX event_payment_links_one_active_gift ON event_payment_links\(tenant_id, gift_id\) WHERE unlinked_at IS NULL/);
 assert.match(text,/UNIQUE INDEX event_tickets_one_active_attendee ON event_tickets\(tenant_id, attendee_id\) WHERE status = 'issued'/);
 assert.match(text,/UNIQUE INDEX event_helpers_one_active_assignment ON event_helper_assignments\(tenant_id, event_id, identity_id\) WHERE revoked_at IS NULL/);
 assert.match(text,/CREATE TRIGGER event_events_sensitive_audit/);
});

test('runtime grants are least privilege and Events evidence is admitted only after the complete slice exists',()=>{
 const grants=applicationRoleGrants('wimblo_test_tenant');
 for(const table of APPEND_ONLY)assert.ok(grants.includes(`GRANT SELECT, INSERT ON ${table} TO wimblo_test_tenant`),`${table} append-only grant`);
 assert.ok(grants.some(item=>/^GRANT SELECT, INSERT, UPDATE ON event_registrations /.test(item)));
 assert.ok(grants.some(item=>/^GRANT SELECT, INSERT, UPDATE ON events /.test(item)));
 const events=CAPABILITY_CATALOG.find(item=>item.code==='events');
 assert.equal(events.implementationStatus,'available');
 assert.deepEqual(events.dependencies,['core']);
 assert.ok(events.implementation.migrations.includes('30'));
 assert.ok(events.implementation.routes.includes('/api/events/*'));
 assert.ok(events.implementation.tables.includes('events'));
 assert.ok(events.implementation.ui.includes('src/production/EventsWorkspace.jsx'));
 assert.equal(events.implementation.e2e,'tests/e2e/product.spec.mjs');
});
