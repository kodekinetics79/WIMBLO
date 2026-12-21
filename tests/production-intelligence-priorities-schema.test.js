import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

test('explicit policy decisions require administrator access, current version and matching receipt',()=>{
 const history=MIGRATIONS.slice(0,72).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'aacbc438a120831cda200722dfdc8b106e2d75a8838a8f5faae02b9501e18a52');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,73));
 assert.deepEqual(pending.map(row=>row.name),['intelligence-priorities']);
 const sql=pending[0].statements.join('\n');
 for(const fragment of ['wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=73',
  'PRIMARY KEY (tenant_id,version)','UNIQUE (tenant_id,request_id)','REFERENCES intelligence_requests(tenant_id,request_id)',
  'SECURITY INVOKER SET search_path=pg_catalog','intelligence_policy_conflict',"module_key='intelligence' AND state='enabled'",
  "NOT IN ('owner','admin')","IN ('owner','admin','staff')",'NEW.at<prior.at','NEW.enabled=coalesce(prior.enabled,false)',
  'NEW.version<>coalesce(prior.version,0)+1','r.actor_identity_id=NEW.actor_identity_id','r.at=NEW.at',
  "'enabled',NEW.enabled","'version',NEW.version","'replayed',false"])
  assert.ok(sql.includes(fragment),fragment);
 assert.doesNotMatch(sql,/\b(?:INSERT INTO|DELETE FROM|crm_tasks|crm_task_events|task_id|proof|contact_points|durable_jobs|outbox|payload|signature|secret)\b/i);
});

test('policy archive restores in dependency order and administrator history allows only reads and appends',()=>{
 const sql=MIGRATIONS[72].statements.join('\n');
 let prior=TENANT_TABLES.indexOf('payment_source_events');
 for(const table of ['intelligence_requests','intelligence_policy_events']){
  const position=TENANT_TABLES.indexOf(table);
  assert.ok(position>prior);
  prior=position;
  for(const fragment of ['ALTER TABLE '+table+' FORCE ROW LEVEL SECURITY','BEFORE TRUNCATE ON '+table,
   'CREATE POLICY '+table+'_tenant_isolation','CREATE POLICY '+table+'_access ON '+table+' AS RESTRICTIVE FOR SELECT',
   'AFTER INSERT ON '+table+' DEFERRABLE INITIALLY DEFERRED'])assert.ok(sql.includes(fragment),fragment);
  assert.deepEqual(applicationRoleGrants('wimblo_app').filter(row=>row.includes(table)),[
   'REVOKE ALL PRIVILEGES ON '+table+' FROM wimblo_app','GRANT SELECT, INSERT ON '+table+' TO wimblo_app'
  ]);
  assert.ok(!controlPlaneRoleGrants('wimblo_control').some(row=>row.startsWith('GRANT')&&row.includes(table)));
 }
});
