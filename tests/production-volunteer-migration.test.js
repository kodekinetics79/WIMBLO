import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {MIGRATIONS,SCHEMA_VERSION} from '../server/persistence/migrations.js';
import {TENANT_TABLES,applicationRoleGrants} from '../server/persistence/roles.js';

const TABLES=Object.freeze([
 'volunteer_profiles','volunteer_profile_skills','volunteer_opportunities','volunteer_shifts',
 'volunteer_reservations','volunteer_reservation_events','volunteer_access_links',
 'volunteer_attendance_claims','volunteer_claim_decisions','volunteer_time_entries',
 'volunteer_consent_events','volunteer_reminders','volunteer_reminder_outcomes','volunteer_events'
]);
const APPEND_ONLY=Object.freeze([
 'volunteer_reservation_events','volunteer_claim_decisions','volunteer_time_entries',
 'volunteer_consent_events','volunteer_reminder_outcomes','volunteer_events'
]);

test('migration 31 is the Volunteer pack and remains after the reserved version 30',()=>{
  const migration=MIGRATIONS.find(item=>item.version===31);
  assert.ok(migration,'migration 31 exists');
  assert.equal(migration.name,'volunteer-pack-v1');
  assert.ok(SCHEMA_VERSION>=31);
  assert.deepEqual(MIGRATIONS.map(item=>item.version),Array.from({length:SCHEMA_VERSION},(_,index)=>index+1));
});

test('every Volunteer table is tenant-keyed, forced under RLS, granted explicitly and never anonymously deletable',()=>{
  const migration=MIGRATIONS.find(item=>item.version===31),sql=migration.statements.join('\n');
  for(const table of TABLES){
    assert.match(sql,new RegExp(`CREATE TABLE ${table}\\(`),`${table} is created`);
    assert.match(sql,new RegExp(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`),`${table} enables RLS`);
    assert.match(sql,new RegExp(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`),`${table} forces RLS`);
    assert.match(sql,new RegExp(`CREATE POLICY ${table}_tenant_isolation ON ${table} USING \\(tenant_id = wimblo_current_tenant\\(\\)\\) WITH CHECK \\(tenant_id = wimblo_current_tenant\\(\\)\\)`),`${table} has one tenant policy`);
    assert.match(sql,new RegExp(`ALTER TABLE ${table} ADD CONSTRAINT ${table}_tenant_key UNIQUE\\(tenant_id,`),`${table} exposes a tenant-composite key`);
    assert.match(sql,new RegExp(`FOREIGN KEY \\(tenant_id,`),`${table} has a tenant-composite reference`);
    assert.ok(TENANT_TABLES.includes(table),`${table} belongs to the runtime tenant role ledger`);
    assert.doesNotMatch(sql,new RegExp(`GRANT [^;]*DELETE ON ${table} TO wimblo_runtime`),`${table} grants no DELETE`);
  }
  for(const table of APPEND_ONLY){
    assert.match(sql,new RegExp(`CREATE TRIGGER ${table}_append_only`),`${table} has a database append-only guard`);
  }
  const grants=applicationRoleGrants('wimblo_runtime');
  assert.ok(grants.some(statement=>statement.includes('volunteer_profiles')),'runtime grants include Volunteer');
  const source=readFileSync(new URL('../server/persistence/roles.js',import.meta.url),'utf8');
  assert.match(source,/volunteer_reservations/);
  assert.match(source,/volunteer_time_entries/);
});

test('the schema carries the required versions, stable waitlist order, hashed links and non-cardinality PII boundaries',()=>{
  const sql=MIGRATIONS.find(item=>item.version===31).statements.join('\n');
  for(const table of ['volunteer_profiles','volunteer_opportunities','volunteer_shifts','volunteer_reservations','volunteer_access_links','volunteer_attendance_claims','volunteer_reminders']){
    assert.match(sql,new RegExp(`CREATE TABLE ${table}\\([\\s\\S]*?version integer NOT NULL DEFAULT 1 CHECK \\(version >= 1\\)`),`${table} version`);
  }
  assert.match(sql,/waitlist_position bigint/);
  assert.match(sql,/CREATE UNIQUE INDEX volunteer_reservation_waitlist_order ON volunteer_reservations\(tenant_id,shift_id,waitlist_position\) WHERE status='waitlisted'/);
  assert.match(sql,/token_hash char\(64\) NOT NULL UNIQUE/);
  assert.doesNotMatch(sql,/\btoken\s+text/);
  assert.match(sql,/CREATE UNIQUE INDEX volunteer_reservations_one_active_status/);
  assert.match(sql,/CREATE TRIGGER volunteer_claim_decision_no_hours/);
  assert.match(sql,/CREATE TRIGGER volunteer_shift_range/);
  assert.match(sql,/status text NOT NULL DEFAULT 'pending' CHECK/);
  assert.match(sql,/outcome IN \('queued','suppressed','retryable_failure','terminal_failure','delivered'\)/);
});
