import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

test('a case links exactly one fresh Core task for its own party, writer and current revision',()=>{
 const history=MIGRATIONS.slice(0,67).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'52049f72c9cf6fdc8b5598c163ce96be359dc10ec8e4c818c0f6a42e8dac5ccd');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,68));
 assert.deepEqual(pending.map(row=>row.name),['service-tasks']);
 const sql=pending[0].statements.join('\n');
 for(const fragment of ['ALTER TABLE service_case_tasks FORCE ROW LEVEL SECURITY','BEFORE TRUNCATE ON service_case_tasks',
  'CREATE POLICY service_case_tasks_tenant_isolation','AFTER INSERT ON service_case_tasks DEFERRABLE INITIALLY DEFERRED',
  'PRIMARY KEY (tenant_id,case_id)','UNIQUE (tenant_id,task_id)','UNIQUE (tenant_id,request_id)',
  'REFERENCES service_cases(tenant_id,case_id,version)','REFERENCES service_requests(tenant_id,request_id)',
  'REFERENCES crm_tasks(tenant_id,task_id)','wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true',
  'max(version) FROM public.wimblo_schema_migrations)=68','wimblo_crm_customization_role',"module_key='service'",
  'service_case_conflict',"'version',NEW.case_version","'taskId',NEW.task_id",'t.subject_id=c.party_id',
  "c.status<>'closed'",'c.at<=NEW.at','n.at<NEW.at','f.at>NEW.at','NOT person.is_deceased',
  't.xmin=pg_current_xact_id()::xid','e.xmin=pg_current_xact_id()::xid','t.details IS NULL','t.reminder_at IS NULL',
  "e.action='created'",'e.actor_identity_id=NEW.actor_identity_id','public.event_follow_ups'])
  assert.ok(sql.includes(fragment),fragment);
 assert.doesNotMatch(sql,/\b(?:INSERT INTO|UPDATE|DELETE FROM) (?:wimblo_platform\.durable_jobs|crm_tasks|crm_notices|service_cases)\b/i);
});

test('case links restore after task history and permit only tenant reads and appends',()=>{
 const order=['crm_tasks','crm_task_events','service_requests','service_cases','service_case_tasks'].map(table=>TENANT_TABLES.indexOf(table));
 assert.ok(order.every((position,index)=>position>=0&&(!index||position>order[index-1])));
 assert.deepEqual(applicationRoleGrants('wimblo_app').filter(sql=>sql.includes('service_case_tasks')),[
  'REVOKE ALL PRIVILEGES ON service_case_tasks FROM wimblo_app',
  'GRANT SELECT, INSERT ON service_case_tasks TO wimblo_app'
 ]);
 assert.ok(!controlPlaneRoleGrants('wimblo_control').some(sql=>sql.startsWith('GRANT')&&sql.includes('service_case_tasks')));
});
