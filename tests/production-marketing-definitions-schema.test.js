import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

const requests='marketing_requests',audiences='marketing_audiences',templates='marketing_templates';
test('saved audiences and approved plain-text revisions preserve the certified consent migration',()=>{
 const history=MIGRATIONS.slice(0,59).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'8cb8b29273189917d4fc14e1368ed2f768888937a6fd44d2d223510013b2db7a');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,60));
 assert.deepEqual(pending.map(row=>row.name),['marketing-definitions']);
 const sql=pending[0].statements.join('\n');
 for(const table of [audiences,templates]){
  for(const fragment of ['ALTER TABLE '+table+' FORCE ROW LEVEL SECURITY','BEFORE TRUNCATE ON '+table,
   'AFTER INSERT ON '+table+' DEFERRABLE INITIALLY DEFERRED','CREATE POLICY '+table+'_tenant_isolation'])
   assert.ok(sql.includes(fragment),fragment);
 }
 for(const fragment of ['PRIMARY KEY (tenant_id,audience_id,version)','PRIMARY KEY (tenant_id,template_id,version)',
  'UNIQUE (tenant_id,request_id)','REFERENCES marketing_requests(tenant_id,request_id)',
  'wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=60',
  'wimblo_crm_customization_role',"module_key='marketing'",'wimblo.actor_identity_id','marketing_definition_conflict',
  'AFTER INSERT ON marketing_requests DEFERRABLE INITIALLY DEFERRED','FROM public.marketing_contact_events',
  'q.result=receipt',"'audienceId',NEW.audience_id","'templateId',NEW.template_id",
  'NEW.version<>coalesce(prior.version,0)+1','prior.list_name',"prior.status IS DISTINCT FROM 'draft'",
  "NEW.status='approved'","NEW.status='draft'",'prior.subject','prior.body',
  "body !~ '<[/!?A-Za-z][^>]*>'",'char_length(body) BETWEEN 1 AND 10000'])
  assert.ok(sql.includes(fragment),fragment);
 for(const field of ['tag','list_name']){
  assert.ok(sql.includes(field+" !~ U&'[,[:cntrl:]"),field+' rejects comma-separated and control-bearing input');
  assert.ok(sql.includes(field+" !~ '<[/!?A-Za-z][^>]*>'"),field+' accepts comparators and rejects markup');
 }
 for(const field of ['name','subject'])assert.ok(sql.includes(field+" !~ U&'[<>[:cntrl:]"));
 assert.doesNotMatch(sql,/\b(?:durable_jobs|crm_tasks|crm_notices|volunteer_reminder_preferences)\b/i);
});

test('definition history is append-only and restore loads its receipts first',()=>{
 const order=[requests,audiences,templates].map(table=>TENANT_TABLES.indexOf(table));
 assert.ok(order.every((position,index)=>position>=0&&(!index||position>order[index-1])));
 for(const table of [audiences,templates]){
  assert.deepEqual(applicationRoleGrants('wimblo_app').filter(sql=>sql.includes(table)),[
   'REVOKE ALL PRIVILEGES ON '+table+' FROM wimblo_app',
   'GRANT SELECT, INSERT ON '+table+' TO wimblo_app'
  ]);
  assert.ok(!controlPlaneRoleGrants('wimblo_control').some(sql=>sql.startsWith('GRANT')&&sql.includes(table)));
 }
});
