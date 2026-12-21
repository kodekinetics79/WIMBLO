import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {MIGRATIONS} from '../server/persistence/migrations.js';
import {createCrmRepository} from '../server/production/crmRepository.js';

test('generic party creation and update cannot claim a merge before any database write',async()=>{
 let calls=0;const db={withTransaction:async()=>{calls++;throw Error('Must refuse before database access');},withTenantSession:async()=>{}};
 const repo=createCrmRepository({tenantPool:db}),base={tenantId:randomUUID(),actorIdentityId:randomUUID(),partyId:randomUUID(),status:'merged',displayName:'Original',expectedVersion:1};
 for(const run of [()=>repo.createPerson({...base,firstName:'Original',lastName:'Person'}),()=>repo.createOrganization({...base,legalName:'Original organization'}),()=>repo.updateParty(base)])await assert.rejects(run,error=>error.status===400);
 assert.equal(calls,0);
});
test('catalog fingerprint handles PostgreSQL char fields and incoming foreign keys from every namespace',()=>{
 const sql=MIGRATIONS.find(row=>row.version===31).statements.find(sql=>sql.startsWith('CREATE FUNCTION wimblo_crm_merge_inventory_fingerprint'));
 assert.match(sql,/t\.tgenabled::text/);
 assert.match(sql,/WITH RECURSIVE protected_graph/);
 assert.match(sql,/k\.confrelid=g\.oid/);
 assert.match(sql,/incoming-fk:/);
});
test('restore validation is owner-only with no runtime bypass and verifies lineage history',()=>{
 const statements=MIGRATIONS.find(row=>row.version===31).statements;
 const sql=statements.find(sql=>sql.startsWith('CREATE FUNCTION wimblo_crm_merge_validate_restore'));
 assert.ok(sql);assert.match(sql,/SECURITY INVOKER/);assert.match(sql,/current_user/);
 for(const invariant of ['source_snapshot','target_snapshot','source_subject_version','party.merged','party.merge_received','party.merge.committed','crm_merge_restore_invalid'])assert.ok(sql.includes(invariant),invariant);
 assert.ok(statements.includes('REVOKE ALL ON FUNCTION public.wimblo_crm_merge_validate_restore() FROM PUBLIC'));
});
test('restore checks semantic timestamps, surviving subtype, and terminal references without freezing survivor edits',()=>{
 const sql=MIGRATIONS.find(row=>row.version===31).statements.find(sql=>sql.startsWith('CREATE FUNCTION wimblo_crm_merge_validate_restore'));
 assert.match(sql,/source_subtype->>'created_at'\)::timestamptz/);
 assert.match(sql,/source_subject->>'created_at'\)::timestamptz/);
 assert.match(sql,/source_now->>'created_at'\)::timestamptz/);
 assert.match(sql,/jsonb_typeof\(target_subtype\)='object'/);
 assert.match(sql,/target_now->>'version'\)::integer>=entry\.target_version/);
 assert.match(sql,/unsupported reference/);assert.match(sql,/unsupported logical reference/);
 assert.doesNotMatch(sql,/wimblo_crm_merge_inventory_ok\(/);
});
test('migration 31 installs tenant ledger, statement gate and terminal-reference guards without runtime bypass flags',()=>{
 const migration=MIGRATIONS.find(row=>row.version===31);assert.ok(migration,'Migration 31 must exist');
 const sql=migration.statements.join('\n');
 for(const pattern of [/CREATE TABLE crm_party_merges/,/FORCE ROW LEVEL SECURITY/,/wimblo_crm_write_gate/,/BEFORE INSERT OR UPDATE OR DELETE/,/FOR EACH STATEMENT/,/crm_merge_reference_guard/,/crm_merge_party_guard/,/crm_merge_ledger_guard/,/crm_document_scans/,/crm_import_source_mappings/,/grant_gift_links/,/fundraising_gifts/,/pg_constraint/,/REVOKE ALL ON FUNCTION/])assert.match(sql,pattern);
 assert.doesNotMatch(sql,/current_setting\('wimblo\.(merge_bypass|restore_mode)/);
});
