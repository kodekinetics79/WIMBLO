import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

const requests='service_requests',queues='service_queues',cases='service_cases';
test('service cases preserve the membership schema and bind each decision to its queue, owner and CRM party',()=>{
 const history=MIGRATIONS.slice(0,65).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'0fbe86a5ed896d6a5a77e6e90564a0d257b4cee10e1e9b947ef143c28bd3a737');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,66));
 assert.deepEqual(pending.map(row=>row.name),['service-cases']);
 const sql=pending[0].statements.join('\n');
 for(const table of [requests,queues,cases]){
  for(const fragment of ['ALTER TABLE '+table+' FORCE ROW LEVEL SECURITY','BEFORE TRUNCATE ON '+table,
   'CREATE POLICY '+table+'_tenant_isolation','AFTER INSERT ON '+table+' DEFERRABLE INITIALLY DEFERRED'])
   assert.ok(sql.includes(fragment),fragment);
 }
 for(const fragment of ['PRIMARY KEY (tenant_id,queue_id,version)','PRIMARY KEY (tenant_id,case_id,version)',
  'REFERENCES service_requests(tenant_id,request_id)','REFERENCES service_queues(tenant_id,queue_id,version)',
  'REFERENCES parties(tenant_id,party_id)','wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true',
  'max(version) FROM public.wimblo_schema_migrations)=66','wimblo_crm_customization_role(NEW.owner_identity_id)',"module_key='service'",
  'wimblo.actor_identity_id','service_case_conflict',"'caseId',NEW.case_id","'queueId',NEW.queue_id",
  'lower(NEW.name)','prior.at','c.at>NEW.at','q.at<NEW.at','NOT person.is_deceased','NEW.subject','prior.owner_identity_id',
  'NEW.party_version','NEW.queue_version','prior.status','NEW.status',
  'FROM public.service_cases WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target)',
  'FROM public.service_cases WHERE tenant_id=requested_tenant AND party_id=requested_party'])
  assert.ok(sql.includes(fragment),fragment);
 for(const action of ['create','assign','move','wait','resume','close','reopen'])
  assert.ok(sql.includes("NEW.action='"+action+"'"),action);
 assert.doesNotMatch(sql,/\b(?:INSERT INTO|UPDATE|DELETE FROM) (?:wimblo_platform\.durable_jobs|crm_tasks|crm_notices|wimblo_platform\.memberships)\b/i);
});

test('queues and cases restore after CRM and permit only tenant reads and appends',()=>{
 const order=['parties',requests,queues,cases].map(table=>TENANT_TABLES.indexOf(table));
 assert.ok(order.every((position,index)=>position>=0&&(!index||position>order[index-1])));
 for(const table of [requests,queues,cases]){
  assert.deepEqual(applicationRoleGrants('wimblo_app').filter(sql=>sql.includes(table)),[
   'REVOKE ALL PRIVILEGES ON '+table+' FROM wimblo_app',
   'GRANT SELECT, INSERT ON '+table+' TO wimblo_app'
  ]);
  assert.ok(!controlPlaneRoleGrants('wimblo_control').some(sql=>sql.startsWith('GRANT')&&sql.includes(table)));
 }
});
