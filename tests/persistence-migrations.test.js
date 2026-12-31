import test from 'node:test';
import assert from 'node:assert/strict';
import {
 MIGRATIONS,SCHEMA_VERSION,MIGRATION_LEDGER_TABLE,validateMigrations,planMigrations,applyMigrations,
 createPostgresPool,classifyError,applicationRoleGrants,TENANT_TABLES,TENANT_FOUNDATION_TABLES,
 PERSISTENCE_CODES
} from '../server/persistence/index.js';

const recorded=list=>list.map(m=>({version:m.version,name:m.name,checksum:m.checksum}));

test('migrations are contiguous, uniquely versioned, checksummed and forward-only',()=>{
 assert.equal(validateMigrations(),MIGRATIONS);
 assert.equal(SCHEMA_VERSION,MIGRATIONS.length);
 MIGRATIONS.forEach((entry,index)=>{
  assert.equal(entry.version,index+1);
  assert.match(entry.checksum,/^[a-f0-9]{64}$/);
  assert.ok(entry.statements.length);
  assert.equal(entry.down,undefined);
  assert.equal(entry.rollback,undefined);
  assert.ok(Object.isFrozen(entry));
 });
 assert.equal(new Set(MIGRATIONS.map(m=>m.checksum)).size,MIGRATIONS.length);
 assert.throws(()=>validateMigrations([MIGRATIONS[0],MIGRATIONS[2]]),/contiguous and ordered/);
 assert.throws(()=>validateMigrations([MIGRATIONS[0],MIGRATIONS[0]]),/contiguous and ordered/);
 assert.throws(()=>validateMigrations([]),/At least one migration/);
 assert.throws(()=>validateMigrations([{...MIGRATIONS[0],down:['DROP TABLE records']}]),/forward-only/);
 assert.throws(()=>validateMigrations([{...MIGRATIONS[0],statements:['  ']}]),/empty statement/);
});

test('a version 31 database upgrades only by appending the scheduled report migration',()=>{
 assert.equal(MIGRATIONS[30].checksum,'a31a22c32813355926853408449506d087dd0ce108e220b1d186381453b11938');
 const plan=planMigrations(recorded(MIGRATIONS.slice(0,31)),MIGRATIONS.slice(0,32));
 assert.deepEqual(plan.pending.map(entry=>[entry.version,entry.name]),[[32,'core-scheduled-report-snapshots']]);
});

test('a version 32 database appends only directory customization without rewriting schedules',()=>{
 assert.equal(MIGRATIONS[31].checksum,'8d19257decd490e850b53649e322a1bd2b4efc0ed14daac5a9ecd8997183fbba');
 const plan=planMigrations(recorded(MIGRATIONS.slice(0,32)),MIGRATIONS.slice(0,33));
 assert.deepEqual(plan.pending.map(entry=>[entry.version,entry.name]),[[33,'core-directory-customization']]);
});

test('version 43 adds immutable Sales quote drafts without changing the product catalog schema',()=>{
 assert.equal(MIGRATIONS[41].checksum,'3f0fa53b9b12b0389214188ce8bdef2eb78a2e629a77e1c1d7a34ac0e363d886');
 const plan=planMigrations(recorded(MIGRATIONS.slice(0,42)),MIGRATIONS.slice(0,43));
 assert.deepEqual(plan.pending.map(entry=>[entry.version,entry.name]),[[43,'sales-quote-drafts']]);
 assert.ok(TENANT_TABLES.indexOf('sales_quote_drafts')>TENANT_TABLES.indexOf('opportunities'));
});

test('version 42 adds tenant products without changing version 41 or broadening catalog access',()=>{
 assert.equal(MIGRATIONS[40].checksum,'7ecb6ae18923dfb4667c5ae397d7ac9b8b81f65229b53b96a434ff9589ed89ae');
 const plan=planMigrations(recorded(MIGRATIONS.slice(0,41)),MIGRATIONS.slice(0,42));
 assert.deepEqual(plan.pending.map(entry=>[entry.version,entry.name]),[[42,'sales-product-catalog']]);
 assert.ok(TENANT_TABLES.includes('sales_products'));
 const grants=applicationRoleGrants('wimblo_app');
 assert.deepEqual(grants.filter(sql=>sql.includes(' ON sales_products ')),[
  'REVOKE ALL PRIVILEGES ON sales_products FROM wimblo_app',
  'GRANT SELECT, INSERT ON sales_products TO wimblo_app',
  'GRANT UPDATE (name, unit_price_cents, status, version, updated_at) ON sales_products TO wimblo_app'
 ]);
});

test('version 41 records work scope without inferring scope for prior snapshots',()=>{
 assert.equal(MIGRATIONS[39].checksum,'069755a53bfd140df2bd024b176a58dea620778014e4b7363941f7632a3d9fd1');
 const plan=planMigrations(recorded(MIGRATIONS.slice(0,40)),MIGRATIONS.slice(0,41));
 assert.deepEqual(plan.pending.map(entry=>[entry.version,entry.name]),[[41,'core-scheduled-report-work-scope']]);
 const sql=plan.pending[0].statements.join(' ');
 assert.match(sql,/ADD COLUMN work_scope text/);
 assert.doesNotMatch(sql,/UPDATE (public\.)?crm_report_schedules/i);
});

test('version 40 adds control-only reusable Manager roles without modifying prior migrations',()=>{
 assert.equal(MIGRATIONS[38].checksum,'12a384443d76bb07acccdce7e4f9e8d4e1f6732db4892c4b61f27a5494497a6b');
 const plan=planMigrations(recorded(MIGRATIONS.slice(0,39)),MIGRATIONS.slice(0,40));
 assert.deepEqual(plan.pending.map(entry=>[entry.version,entry.name]),[[40,'core-reusable-manager-roles']]);
});

test('version 39 adds control-only owner workspace locking without modifying prior migrations',()=>{
 assert.equal(MIGRATIONS[37].checksum,'dec328a818d9c21303df0c5dd0a5cb166a0614623ed5e5241e0436389ff7b8f9');
 const plan=planMigrations(recorded(MIGRATIONS.slice(0,38)),MIGRATIONS.slice(0,39));
 assert.deepEqual(plan.pending.map(entry=>[entry.version,entry.name]),[[39,'core-first-owner-workspace-lock']]);
});

test('version 38 adds bounded UTC schedule series without modifying prior migrations',()=>{
 assert.equal(MIGRATIONS[36].checksum,'efcdc38776b99c14ed783d30c546ab3be776d66be2da71e940b0865fe4f32fc2');
 const plan=planMigrations(recorded(MIGRATIONS.slice(0,37)),MIGRATIONS.slice(0,38));
 assert.deepEqual(plan.pending.map(entry=>[entry.version,entry.name]),[[38,'core-bounded-report-series']]);
});

test('version 37 adds durable deletion confirmation without modifying prior migrations',()=>{
 assert.equal(MIGRATIONS[35].checksum,'48f8a05ce6b305559674eafc1e81756692476bbdeaf834d16a99f73459fe4491');
 const plan=planMigrations(recorded(MIGRATIONS.slice(0,36)),MIGRATIONS.slice(0,37));
 assert.deepEqual(plan.pending.map(entry=>[entry.version,entry.name]),[[37,'object-deletion-durable-confirmation']]);
});

test('version 36 appends typed imports and protected reversal history without rewriting prior schemas',()=>{
 assert.equal(MIGRATIONS[34].checksum,'51a74227989af8fae5508f2e8d5c7973487d65025634310e19c58a3ba606afee');
 const plan=planMigrations(recorded(MIGRATIONS.slice(0,35)),MIGRATIONS.slice(0,36));
 assert.deepEqual(plan.pending.map(entry=>[entry.version,entry.name]),[[36,'core-typed-imports-and-reviewed-reversal']]);
 const grants=applicationRoleGrants('wimblo_app');
 assert.ok(grants.includes('GRANT SELECT, INSERT ON crm_import_reversals TO wimblo_app'));
 assert.ok(grants.includes('GRANT EXECUTE ON FUNCTION public.wimblo_crm_import_assert_party_reversible(uuid,uuid) TO wimblo_app'));
 assert.ok(grants.includes('GRANT EXECUTE ON FUNCTION public.wimblo_crm_import_payment_dependency(uuid) TO wimblo_app'));
 assert.ok(grants.includes('GRANT EXECUTE ON FUNCTION wimblo_platform.can_reverse_import(uuid,uuid) TO wimblo_app'));
 assert.ok(!grants.some(sql=>sql.startsWith('GRANT')&&sql.includes('crm_import_reversals')&&/UPDATE|DELETE|TRUNCATE/.test(sql)));
});

test('version 35 adds only tenant connections and ID-only notices after version 34',()=>{
 assert.equal(MIGRATIONS[33].checksum,'fd151d37279f473b5c57aa47b60c0e10ebdc6497b22e47fa9a356fde0021a225');
 const plan=planMigrations(recorded(MIGRATIONS.slice(0,34)),MIGRATIONS.slice(0,35));
 assert.deepEqual(plan.pending.map(entry=>[entry.version,entry.name]),[[35,'core-connections-and-outbound-notices']]);
 const grants=applicationRoleGrants('wimblo_app');
 assert.ok(grants.includes('GRANT SELECT ON crm_notices TO wimblo_app'));
 assert.ok(grants.includes('GRANT UPDATE (status, attempts, next_at, version) ON crm_notices TO wimblo_app'));
 assert.ok(grants.includes('GRANT EXECUTE ON FUNCTION public.wimblo_crm_connection_enabled() TO wimblo_app'));
 assert.ok(!grants.some(sql=>sql.startsWith('GRANT')&&sql.includes('crm_notices')&&/INSERT|DELETE/.test(sql)));
});

test('a migration whose statements changed after it was applied is refused, naming both checksums',()=>{
 const applied=recorded(MIGRATIONS);
 assert.deepEqual(planMigrations(applied).pending,[]);
 const drifted=applied.map((row,index)=>index===2?{...row,checksum:'0'.repeat(64)}:row);
 assert.throws(()=>planMigrations(drifted),error=>{
  assert.equal(error.code,PERSISTENCE_CODES.MIGRATION);
  assert.match(error.message,/changed after it was applied/);
  assert.match(error.message,new RegExp(MIGRATIONS[2].checksum));
  return true;
 });
 assert.throws(()=>planMigrations(applied.map((row,i)=>i===0?{...row,name:'renamed'}:row)),/renamed after it was applied/);
});

test('a database ahead of the build, or with a gap, is refused instead of guessed at',()=>{
 assert.throws(()=>planMigrations([...recorded(MIGRATIONS),{version:SCHEMA_VERSION+1,name:'future',checksum:'f'.repeat(64)}]),error=>{
  assert.equal(error.code,PERSISTENCE_CODES.MIGRATION);
  assert.match(error.message,/ahead of this build/);
  return true;
 });
 assert.throws(()=>planMigrations([recorded(MIGRATIONS)[0],recorded(MIGRATIONS)[2]]),/non-contiguous/);
});

test('an empty database plans every migration in order and nothing is applied without being asked',async()=>{
 const plan=planMigrations([]);
 assert.equal(plan.currentVersion,0);
 assert.equal(plan.targetVersion,SCHEMA_VERSION);
 assert.deepEqual(plan.pending.map(p=>p.version),MIGRATIONS.map(m=>m.version));

 const statements=[];
 const session={async query(text,values){statements.push(text.trim());return text.includes('SELECT version')?{rows:[]}:{rows:[],rowCount:0,values};}};
 const dry=await applyMigrations(session,{dryRun:true});
 assert.equal(dry.dryRun,true);
 assert.deepEqual(dry.applied,[]);
 // A dry run creates the ledger and reads it; it never executes a migration.
 assert.equal(statements.filter(s=>s.startsWith('CREATE TABLE tenants')).length,0);
 assert.ok(statements[0].includes(MIGRATION_LEDGER_TABLE));
});

test('each migration commits with its own ledger row, and a failure rolls that migration back',async()=>{
 const executed=[];
 const failing=new Set(['CREATE TABLE gift_ledger']);
 const session={async query(text){
  const sql=text.trim();executed.push(sql);
  if(sql.startsWith('SELECT version'))return {rows:[]};
  if([...failing].some(f=>sql.startsWith(f)))throw Object.assign(new Error('synthetic DDL failure'),{code:'42601'});
  return {rows:[],rowCount:0};
 }};
 await assert.rejects(()=>applyMigrations(session),error=>{
  assert.equal(error.code,PERSISTENCE_CODES.MIGRATION);
  assert.match(error.message,/Migration 2 \(financial-ledger-projection-in-integer-cents\) failed and was rolled back/);
  return true;
 });
 assert.ok(executed.includes('ROLLBACK'),'the failed migration must be rolled back');
 // Migration 1 committed with its ledger row; migration 2 recorded nothing.
 const ledgerInserts=executed.filter(s=>s.startsWith(`INSERT INTO ${MIGRATION_LEDGER_TABLE}`));
 assert.equal(ledgerInserts.length,1);
 assert.equal(executed.filter(s=>s==='COMMIT').length,1);
});

test('tenant isolation is part of the schema: every tenant table is enabled, forced and policied',()=>{
 const isolation=MIGRATIONS.find(m=>m.name==='forced-row-level-tenant-isolation');
 assert.ok(isolation,'a tenant isolation migration must exist');
 const statements=MIGRATIONS.flatMap(m=>m.statements);
 for(const table of TENANT_TABLES){
  assert.ok(statements.includes(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`),`${table} row level security`);
  assert.ok(statements.includes(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`),`${table} forced row level security`);
  assert.ok(statements.some(s=>s.startsWith(`CREATE POLICY ${table}_tenant_isolation`)&&s.includes('wimblo_current_tenant()')),`${table} tenant policy`);
 }
 // The scoping function must refuse an unset scope rather than defaulting to one.
 const foundation=MIGRATIONS[0].statements.join('\n');
 assert.match(foundation,/RAISE EXCEPTION 'wimblo\.tenant_id is not set/);
 // Tenant-scoped keys and constraints, not merely a filtered column.
 assert.match(foundation,/PRIMARY KEY \(tenant_id, collection, record_id\)/);
 assert.match(foundation,/CREATE UNIQUE INDEX users_tenant_email ON users\(tenant_id, lower\(email\)\)/);
 // Audit stays append-only on this store as it is on SQLite.
 assert.match(foundation,/CREATE TRIGGER audit_entries_no_update/);
 assert.match(foundation,/CREATE TRIGGER audit_entries_no_delete/);
});

test('the schema carries the access paths search and reporting depend on, and exact-cent constraints',()=>{
 const indexes=MIGRATIONS.flatMap(m=>m.statements).filter(s=>s.startsWith('CREATE INDEX')||s.startsWith('CREATE UNIQUE INDEX'));
 assert.ok(indexes.some(s=>/records_tenant_search_trgm .*gin .*gin_trgm_ops/.test(s)),'a search index');
 assert.ok(indexes.some(s=>/gift_ledger_reporting/.test(s)),'a gift reporting index');
 assert.ok(indexes.some(s=>/gift_allocations_designation/.test(s)),'a designation reporting index');
 const financial=MIGRATIONS[1].statements.join('\n');
 assert.match(financial,/amount_cents bigint NOT NULL CHECK \(amount_cents >= 0\)/);
 assert.match(financial,/amount_cents bigint NOT NULL CHECK \(amount_cents > 0\)/);
 assert.match(financial,/REFERENCES records\(tenant_id, collection, record_id\) ON DELETE CASCADE/);
});

test('the application role receives only the grants it needs, and its name is validated',()=>{
 const grants=applicationRoleGrants('wimblo_app');
 // tenants and object_metadata are narrowed (REVOKE + SELECT; REVOKE + SELECT,INSERT + column UPDATE): see production-db-roles.test.js.
 // One grant per tenant/foundation table, plus schema usage, the narrowed tenants/object_metadata/sensitive_audit/sales_products
 // grant blocks and the required runtime functions and migration-ledger read.
 const applications=['volunteer_application_pages','volunteer_applications'];
 const events=['event_sessions','event_ticket_types','event_registrations','event_activities','event_requests','event_helper_access','event_follow_ups','event_sponsorships','event_sponsorship_actions','event_registration_credits','event_gift_links'];
 const volunteers=['volunteer_opportunities','volunteer_shifts','volunteer_signups','volunteer_activities','volunteer_requests','volunteer_hour_events','volunteer_self_access','volunteer_reminder_rules','volunteer_reminder_preferences'];
 const intelligence=['intelligence_requests','intelligence_policy_events'];
 const payments=['payment_requests','payment_intents','payment_events','payment_settlements','payment_postings','payment_source_events','payment_offline_events'];
 const giving=['giving_accounts','giving_paypal_apps','giving_pages','online_monthly_gifts','online_donations','online_donation_events'];
 const registration=['event_public_pages','event_online_registrations','event_online_events'];
 const donor=['donor_portals','donor_sign_ins','donor_sessions','donor_portal_events'];
 const service=['service_requests','service_queues','service_cases','service_case_tasks'];
 const membership=['membership_requests','membership_plans','membership_terms','membership_access_events','membership_renewal_requests','membership_dues'];
 const marketing=['marketing_requests','marketing_contact_events','marketing_audiences','marketing_templates','marketing_campaigns','marketing_recipients','marketing_test_runs','marketing_test_events','marketing_sends'];
 // Events and Volunteer grant column updates on two tables each, online giving on four. Online giving also has three lookups, campaign email two. Marketing records are append-only.
 assert.equal(grants.length,TENANT_TABLES.length+TENANT_FOUNDATION_TABLES.length+24+20+events.length+volunteers.length+marketing.length+membership.length+service.length+payments.length+giving.length+intelligence.length+18
  // Public registration: three narrowed tables, column updates on two of them and three functions.
  +registration.length+2+3
  // Donor portal: four narrowed tables, column updates on three of them and four functions.
  +donor.length+3+4
  // Automation: two narrowed tables and one column update grant.
  +2+1
  // Opportunity gift links: one narrowed table.
  +1
  // What operators did to this workspace's users: one function.
  +1
  // Volunteer applications: two narrowed tables, column updates on both and one public lookup.
  +2+2+1
  // AI help: two narrowed tables and a column update on each.
  +2+2
  // Texting: one function (the block check the service asks before sending).
  // API keys: the function that says whether a key's maker has changed.
  +1
  +1);
 assert.ok(grants.includes('GRANT USAGE ON SCHEMA wimblo_platform TO wimblo_app'));
 const texting={appendOnly:['sms_consent_events','sms_campaigns'],noDelete:['sms_settings','sms_messages']};
 for(const table of TENANT_TABLES.filter(name=>!['tenants','object_metadata','crm_party_merges','crm_report_schedules','crm_notices','sales_products'].includes(name))){
  const expected=[...events,...volunteers,...marketing,...membership,...service,...payments,...giving,...registration,...donor,...applications,'ai_settings','ai_usage','crm_automation_rules','crm_automation_tasks',...texting.appendOnly,...intelligence,'grant_evidence_files','fundraising_recognition_events','fundraising_gift_imports','sales_team_targets','sales_quote_drafts','crm_import_reversals','crm_field_definitions','crm_document_scans','crm_document_revisions','party_events','opportunity_stage_events','crm_activities','crm_task_events','crm_note_revisions','crm_attachment_links','crm_ownership_events','fundraising_events','fundraising_receipt_profiles','grant_events','grant_expenditures','grant_outcomes','grant_outcome_results','fundraising_annual_receipt_gifts','fundraising_giving_statement_gifts','fundraising_gift_adjustments','fundraising_receipt_policies','fundraising_document_files','party_contact_holds','accounting_export_batches','accounting_export_entries','opportunity_gift_links'].includes(table)
   ?`GRANT SELECT, INSERT ON ${table} TO wimblo_app`
   :['crm_api_keys','crm_webhooks','quickbooks_connections','quickbooks_postings',...texting.noDelete,'marketing_deliveries','crm_households','crm_household_members','crm_connections','crm_party_profiles','crm_directory_views','crm_documents','crm_subjects','crm_tasks','crm_notes','crm_saved_reports','crm_import_batches','crm_import_source_mappings','fundraising_settings','fundraising_receipt_counters','fundraising_campaigns','fundraising_designations','fundraising_pledges','fundraising_gifts','fundraising_receipts','grant_applications','grant_documents','grant_milestones','grant_gift_links','fundraising_annual_receipts','fundraising_fiscal_assignments','fundraising_giving_statements'].includes(table)
    ?`GRANT SELECT, INSERT, UPDATE ON ${table} TO wimblo_app`
    :`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO wimblo_app`;
  assert.ok(grants.includes(expected),table);
 }
 for(const sql of ['REVOKE ALL PRIVILEGES ON crm_report_schedules','GRANT SELECT, INSERT ON crm_report_schedules','GRANT UPDATE (status, result, work_scope, completed_at, updated_at, version) ON crm_report_schedules','GRANT EXECUTE ON FUNCTION public.wimblo_crm_schedule_role(uuid)'])
  assert.ok(grants.includes(sql+' '+(sql.startsWith('REVOKE')?'FROM':'TO')+' wimblo_app'),sql);
 for(const table of TENANT_FOUNDATION_TABLES)assert.ok(grants.includes(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO wimblo_app`));
 assert.ok(grants.includes('GRANT EXECUTE ON FUNCTION wimblo_platform.active_membership(uuid,uuid) TO wimblo_app'));
 assert.ok(grants.includes('GRANT EXECUTE ON FUNCTION wimblo_platform.membership_role(uuid,uuid) TO wimblo_app'));
 assert.ok(grants.includes('GRANT EXECUTE ON FUNCTION wimblo_platform.object_lifecycle_update(uuid,text,integer,text,text,boolean,date,timestamptz) TO wimblo_app'));
 assert.ok(grants.includes('GRANT EXECUTE ON FUNCTION public.wimblo_crm_customization_role(uuid) TO wimblo_app'));
 assert.ok(grants.includes('GRANT EXECUTE ON FUNCTION public.wimblo_current_tenant() TO wimblo_app'));
 assert.ok(grants.includes(`GRANT SELECT ON ${MIGRATION_LEDGER_TABLE} TO wimblo_app`));
 assert.equal(grants.some(g=>/GRANT ALL|SUPERUSER|BYPASSRLS/.test(g)),false);
 for(const bad of ['Robert; DROP TABLE records','wimblo app','','1role'])assert.throws(()=>applicationRoleGrants(bad),/lower-case identifier/);
});

test('pool configuration is validated and never discovers a database implicitly',async()=>{
 assert.throws(()=>createPostgresPool({}),/explicit connection string or host/);
 assert.throws(()=>createPostgresPool({host:'127.0.0.1',acquireAttempts:50}),/must not exceed 10 attempts/);
 assert.throws(()=>createPostgresPool({host:'127.0.0.1',statementTimeoutMs:0}),/statementTimeoutMs must be a positive integer/);
 assert.throws(()=>createPostgresPool({host:'127.0.0.1',max:-1}),/max must be a positive integer/);
 const pool=createPostgresPool({host:'127.0.0.1',port:1,database:'unused',acquireAttempts:1});
 try{
  assert.equal(pool.config.password,undefined);
  assert.equal(pool.stats.circuitOpen,false);
 }finally{await pool.end();}
});

test('failure classification separates refusal, timeout, isolation and ambiguity from ordinary errors',()=>{
 const cases=[
  [{code:'57014',message:'canceling statement due to statement timeout'},PERSISTENCE_CODES.TIMEOUT],
  [{message:'Query read timeout'},PERSISTENCE_CODES.TIMEOUT],
  [{code:'42501',message:'permission denied'},PERSISTENCE_CODES.ISOLATION],
  [{message:'wimblo.tenant_id is not set'},PERSISTENCE_CODES.ISOLATION],
  [{code:'23505',message:'duplicate key'},PERSISTENCE_CODES.CONFLICT],
  [{code:'23514',message:'check constraint'},PERSISTENCE_CODES.INVALID],
  [{code:'23503',message:'foreign key'},PERSISTENCE_CODES.INVALID],
  [{code:'ECONNREFUSED',message:'connect ECONNREFUSED'},PERSISTENCE_CODES.UNAVAILABLE],
  [{code:'57P01',message:'admin shutdown'},PERSISTENCE_CODES.UNAVAILABLE],
  [{message:'Connection terminated unexpectedly'},PERSISTENCE_CODES.UNAVAILABLE],
  [{code:PERSISTENCE_CODES.NOT_FOUND,message:'a boundary error from caller code'},PERSISTENCE_CODES.NOT_FOUND]
 ];
 for(const [error,expected] of cases)assert.equal(classifyError(error).code,expected,error.message);
 // Only a connection failure that proves no statement ran may be retried.
 assert.equal(classifyError({code:'ECONNREFUSED',message:'x'}).detail.retryable,true);
 assert.notEqual(classifyError({message:'Connection terminated unexpectedly'}).detail.retryable,true);
 assert.notEqual(classifyError({code:'23505',message:'x'}).detail.retryable,true);
});
