import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

const rules='volunteer_reminder_rules',preferences='volunteer_reminder_preferences';
test('reminders follow self-service history with distinct consent and scheduling receipts',()=>{
 const history=MIGRATIONS.slice(0,57).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'88fefe77d779f2aaca48531a50c08bcc4f843f54e83712561fe1d0dfe3013646');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,58));
 assert.deepEqual(pending.map(row=>row.name),['volunteer-reminders']);
 const sql=pending[0].statements.join('\n');
 for(const table of [rules,preferences]){
  for(const fragment of ['ALTER TABLE '+table+' FORCE ROW LEVEL SECURITY','BEFORE TRUNCATE ON '+table,
   'AFTER INSERT ON '+table+' DEFERRABLE INITIALLY DEFERRED','CREATE POLICY '+table+'_tenant_isolation'])
   assert.ok(sql.includes(fragment),fragment);
 }
 for(const fragment of ['PRIMARY KEY (tenant_id,opportunity_id,shift_id,version)',
  'PRIMARY KEY (tenant_id,opportunity_id,identity_id,assignment_version,version)',
  'REFERENCES volunteer_self_access(tenant_id,opportunity_id,identity_id,version)',
  'REFERENCES volunteer_shifts(tenant_id,opportunity_id,shift_id)','REFERENCES volunteer_requests(tenant_id,request_id)',
  'wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=58',
  'lead_minutes BETWEEN 1 AND 10080','wimblo_crm_event_helper_version','wimblo_crm_customization_role',
  'wimblo.volunteer_assignment_version','wimblo.volunteer_request_id','wimblo.actor_identity_id',
  'p.xmin=pg_current_xact_id()::xid','public.wimblo_crm_volunteer_guard()', "module_key='volunteer'",
  's.starts_at>clock_timestamp()','NOT person.is_deceased',"'leadMinutes',NEW.lead_minutes"])
  assert.ok(sql.includes(fragment),fragment);
 assert.doesNotMatch(sql,/\b(?:durable_jobs|crm_tasks|crm_notices)\b/i);
});

test('runtime roles preserve both reminder ledgers and restore their exact prerequisites first',()=>{
 for(const table of [rules,preferences]){
  for(const parent of ['volunteer_shifts','volunteer_requests','volunteer_self_access'])
   assert.ok(TENANT_TABLES.indexOf(parent)>=0&&TENANT_TABLES.indexOf(parent)<TENANT_TABLES.indexOf(table),parent);
  assert.deepEqual(applicationRoleGrants('wimblo_app').filter(sql=>sql.includes(table)),[
   'REVOKE ALL PRIVILEGES ON '+table+' FROM wimblo_app',
   'GRANT SELECT, INSERT ON '+table+' TO wimblo_app'
  ]);
  assert.ok(!controlPlaneRoleGrants('wimblo_control').some(sql=>sql.startsWith('GRANT')&&sql.includes(table)));
 }
});
