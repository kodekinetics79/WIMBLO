import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,SCHEMA_VERSION,validateMigrations} from '../server/persistence/migrations.js';
import {applicationRoleGrants} from '../server/persistence/roles.js';

const byVersion=version=>MIGRATIONS.find(entry=>entry.version===version);
const all=migration=>migration.statements.join('\n');

test('membership and service occupy reserved migrations 33 and 34 without changing the applied prefix',()=>{
  assert.ok(SCHEMA_VERSION>=34);
  assert.deepEqual(MIGRATIONS.slice(0,29).map(entry=>entry.version),Array.from({length:29},(_,index)=>index+1));
  assert.deepEqual(byVersion(29).name,'sensitive-audit-completeness-and-tamper-resistance');
  assert.equal(byVersion(33)?.name,'membership-production-pack');
  assert.equal(byVersion(34)?.name,'service-production-pack');
  assert.doesNotThrow(()=>validateMigrations());
});

test('membership table set has tenant-led keys, exact versioning and no destructive foreign keys',()=>{
  const sql=all(byVersion(33));
  for(const table of ['membership_plans','membership_plan_versions','membership_terms','membership_status_events','membership_renewal_offers','membership_payment_links','membership_events']){
    assert.match(sql,new RegExp(`CREATE TABLE ${table}\\(`),table);
    assert.match(sql,new RegExp(`CREATE TABLE ${table}\\(\\s*tenant_id uuid NOT NULL`),`${table} tenant first`);
  }
  for(const table of ['membership_plans','membership_plan_versions','membership_terms','membership_renewal_offers','membership_payment_links']){
    const block=sql.match(new RegExp(`CREATE TABLE ${table}\\(([\\s\\S]*?)\\n\\s*\\)`))?.[1]??'';
    assert.match(block,/version integer NOT NULL DEFAULT 1 CHECK \(version >= 1\)/,table);
  }
  assert.match(sql,/PRIMARY KEY \(tenant_id, plan_id, version\)/);
  assert.match(sql,/REFERENCES membership_plans\(tenant_id, plan_id\)/);
  assert.match(sql,/REFERENCES parties\(tenant_id, party_id\)/);
  assert.match(sql,/REFERENCES wimblo_platform\.memberships\(tenant_id, identity_id\)/);
  assert.doesNotMatch(sql,/ON DELETE CASCADE/,'membership history uses RESTRICT/append-only');
});

test('membership enforces no overlapping current terms and explicit accepted renewal',()=>{
  const sql=all(byVersion(33));
  assert.match(sql,/membership_active_term_exclusion/);
  assert.match(sql,/EXCLUDE USING gist/);
  assert.match(sql,/status IN \('current','grace'\)/);
  assert.match(sql,/tstzrange|daterange/);
  assert.match(sql,/membership_renewal_offers/);
  assert.match(sql,/status IN \('offered','accepted','declined','expired'\)/);
  assert.match(sql,/membership_renewal_acceptance_guard/);
  assert.match(sql,/explicit authorized renewal acceptance/i);
  assert.match(sql,/membership_payment_links/);
  assert.match(sql,/reconciliation_status IN \('pending','applied','rejected'\)/);
  assert.match(sql,/membership_payment_link_requires_reconciliation/);
  assert.doesNotMatch(sql,/payment.*(?:renew|accept).*automatic/i);
});

test('service table set pins policy versions, assignments, internal notes and SLA evidence',()=>{
  const sql=all(byVersion(34));
  for(const table of ['service_queues','service_sla_policies','service_cases','service_case_assignments','service_case_notes','service_case_sla_events','service_case_events']){
    assert.match(sql,new RegExp(`CREATE TABLE ${table}\\(`),table);
    assert.match(sql,new RegExp(`CREATE TABLE ${table}\\(\\s*tenant_id uuid NOT NULL`),`${table} tenant first`);
  }
  assert.match(sql,/pinned_sla_policy_id uuid NOT NULL/);
  assert.match(sql,/FOREIGN KEY \(tenant_id, pinned_sla_policy_id, pinned_sla_policy_version\) REFERENCES service_sla_policies\(tenant_id, sla_policy_id, version\)/);
  assert.match(sql,/visibility IN \('internal','customer'\)/);
  assert.match(sql,/assignment_sequence bigint NOT NULL/);
  assert.match(sql,/service_case_sla_events/);
  assert.match(sql,/internal notes never appear in member-facing projections/i);
});

test('service transition graph and active-assignee backstop are database-enforced',()=>{
  const sql=all(byVersion(34));
  assert.match(sql,/open.*in_progress.*waiting.*resolved.*closed/s);
  assert.match(sql,/waiting_reason/);
  assert.match(sql,/resolution/);
  assert.match(sql,/reopened_from_status/);
  assert.match(sql,/membership_role\(/);
  assert.match(sql,/membership_role\(requested\.tenant_id/);
  assert.match(sql,/service_case_transition_guard/);
  assert.match(sql,/service_case_assignment_guard/);
  assert.match(sql,/first_response_due_at >= opened_at AND resolution_due_at >= first_response_due_at/);
});

test('both packs force RLS and grant append-only history only SELECT and INSERT',()=>{
  const sql=`${all(byVersion(33))}\n${all(byVersion(34))}`;
  const tables=['membership_plans','membership_plan_versions','membership_terms','membership_status_events','membership_renewal_offers','membership_payment_links','membership_events',
    'service_queues','service_sla_policies','service_cases','service_case_assignments','service_case_notes','service_case_sla_events','service_case_events'];
  for(const table of tables){
    assert.match(sql,new RegExp(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`),table);
    assert.match(sql,new RegExp(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`),table);
    assert.match(sql,new RegExp(`CREATE POLICY ${table}_tenant_isolation ON ${table}`),table);
  }
  for(const table of ['membership_status_events','membership_events','service_case_assignments','service_case_sla_events','service_case_events'])assert.match(sql,new RegExp(`${table}.*append.only|append.only.*${table}`,'s'),table);
  for(const name of ['membership_status_events','membership_events','service_case_assignments','service_case_sla_events','service_case_events'])assert.ok(sql.includes(`${name}_no_delete`),`${name} delete guard`);
});

test('application grants route membership/service tables through append-only and mutable allowlists',()=>{
  const grants=applicationRoleGrants('wimblo_app').join('\n');
  for(const table of ['membership_plans','membership_plan_versions','membership_terms','membership_renewal_offers','membership_payment_links','service_queues','service_sla_policies','service_cases','service_case_notes'])assert.match(grants,new RegExp(`GRANT SELECT, INSERT, UPDATE ON ${table}`),table);
  for(const table of ['membership_status_events','membership_events','service_case_assignments','service_case_sla_events','service_case_events'])assert.match(grants,new RegExp(`GRANT SELECT, INSERT ON ${table}`),table);
  assert.doesNotMatch(grants,/GRANT (?:ALL|SELECT, INSERT, UPDATE, DELETE) ON (?:membership|service)_/);
});
