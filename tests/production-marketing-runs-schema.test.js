import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

const runs='marketing_test_runs',events='marketing_test_events';
test('test simulations require one exact current snapshot, event and zero-send receipt',()=>{
 const history=MIGRATIONS.slice(0,61).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'37d045f1b133382f13ee1a34e5757182aa8eccb74c5a37deb87b6a93eb233101');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,62));
 assert.deepEqual(pending.map(row=>row.name),['marketing-runs']);
 const sql=pending[0].statements.join('\n');
 for(const table of [runs,events]){
  for(const fragment of ['ALTER TABLE '+table+' FORCE ROW LEVEL SECURITY','BEFORE TRUNCATE ON '+table,
   'CREATE POLICY '+table+'_tenant_isolation','BEFORE INSERT OR UPDATE OR DELETE ON '+table])
   assert.ok(sql.includes(fragment),fragment);
 }
 for(const fragment of ['PRIMARY KEY (tenant_id,run_id)','PRIMARY KEY (tenant_id,event_id)',
  'UNIQUE (tenant_id,campaign_id,campaign_version)','UNIQUE (tenant_id,run_id)',
  'REFERENCES marketing_requests(tenant_id,request_id)','REFERENCES marketing_campaigns(tenant_id,campaign_id,version)',
  'REFERENCES marketing_test_runs(tenant_id,run_id)','wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true',
  'max(version) FROM public.wimblo_schema_migrations)=62','wimblo_crm_customization_role',"module_key='marketing'",
  'wimblo.actor_identity_id','marketing_run_conflict','AFTER INSERT ON marketing_test_runs DEFERRABLE INITIALLY DEFERRED',
  "'simulation_completed'","'sent',0","'runId',NEW.run_id","'simulatedCount',NEW.simulated_count",
  'sha256(convert_to(','campaign.source_digest','campaign.recipient_count','campaign.template_version','campaign.audience_version'])
  assert.ok(sql.includes(fragment),fragment);
 // The recheck compares every frozen fact with the full live set, using
 // the same joins and exact profile criteria as approval in migration 61.
 const approval=MIGRATIONS[60].statements.find(s=>s.includes('WITH eligible AS ('));
 const query=approval.slice(approval.indexOf('WITH eligible AS ('),approval.indexOf('    ) THEN',approval.indexOf('WITH eligible AS (')));
 assert.ok(sql.includes(query.replace('campaign_version=NEW.version','campaign_version=NEW.campaign_version')));
 assert.doesNotMatch(sql,/\b(?:durable_jobs|outbox|signature|payload|secret|credentials)\b/i);
});

test('test run and event histories are read-only after insert and restore after approved snapshots',()=>{
 const order=['marketing_requests','marketing_campaigns','marketing_recipients',runs,events].map(table=>TENANT_TABLES.indexOf(table));
 assert.ok(order.every((position,index)=>position>=0&&(!index||position>order[index-1])));
 for(const table of [runs,events]){
  assert.deepEqual(applicationRoleGrants('wimblo_app').filter(sql=>sql.includes(table)),[
   'REVOKE ALL PRIVILEGES ON '+table+' FROM wimblo_app',
   'GRANT SELECT, INSERT ON '+table+' TO wimblo_app'
  ]);
  assert.ok(!controlPlaneRoleGrants('wimblo_control').some(sql=>sql.startsWith('GRANT')&&sql.includes(table)));
 }
});
