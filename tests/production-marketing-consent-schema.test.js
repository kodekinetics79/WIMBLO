import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

const requests='marketing_requests',events='marketing_contact_events';
test('marketing decisions bind an exact email contact version and preserve the previously certified reminder schema',()=>{
 const history=MIGRATIONS.slice(0,58).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'d5347dc8540eb5eb3889545ebab319231b01a1de65800942b960fbda83417ff1');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,59));
 assert.deepEqual(pending.map(row=>row.name),['marketing-consent']);
 const sql=pending[0].statements.join('\n');
 for(const table of [requests,events]){
  for(const fragment of ['ALTER TABLE '+table+' FORCE ROW LEVEL SECURITY','BEFORE TRUNCATE ON '+table,
   'AFTER INSERT ON '+table+' DEFERRABLE INITIALLY DEFERRED','CREATE POLICY '+table+'_tenant_isolation'])
   assert.ok(sql.includes(fragment),fragment);
 }
 for(const fragment of ['PRIMARY KEY (tenant_id,contact_id,version)','UNIQUE (tenant_id,request_id)',
  'REFERENCES contact_points(tenant_id,contact_id,party_id)','REFERENCES marketing_requests(tenant_id,request_id)',
  'wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=59',
  'wimblo_crm_customization_role',"module_key='marketing'",'wimblo.actor_identity_id','marketing_consent_conflict',
  'BEFORE UPDATE ON contact_points','NEW.import_retired_at IS DISTINCT FROM OLD.import_retired_at',
  'NEW.version<=OLD.version',"OLD.type='email' OR NEW.type='email'","c.normalized_value !~ U&","NEW.normalized_value",'NEW.display_value','prior.contact_version=NEW.contact_version',
  "c.type='email'","c.status='active'","p.status='active'",'NOT person.is_deceased','FOR UPDATE OF c,p',
  "NEW.action='suppress'","NEW.action='release'","'contactId',NEW.contact_id"])
  assert.ok(sql.includes(fragment),fragment);
 assert.doesNotMatch(sql,/\b(?:durable_jobs|crm_tasks|crm_notices|volunteer_reminder_preferences)\b/i);
});

test('marketing history is append-only and restore loads existing parties, contacts and receipts before decisions',()=>{
 const order=['parties','contact_points',requests,events].map(table=>TENANT_TABLES.indexOf(table));
 assert.ok(order.every((position,index)=>position>=0&&(!index||position>order[index-1])));
 for(const table of [requests,events]){
  assert.deepEqual(applicationRoleGrants('wimblo_app').filter(sql=>sql.includes(table)),[
   'REVOKE ALL PRIVILEGES ON '+table+' FROM wimblo_app',
   'GRANT SELECT, INSERT ON '+table+' TO wimblo_app'
  ]);
  assert.ok(!controlPlaneRoleGrants('wimblo_control').some(sql=>sql.startsWith('GRANT')&&sql.includes(table)));
 }
});
