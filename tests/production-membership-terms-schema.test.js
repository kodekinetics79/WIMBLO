import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

const requests='membership_requests',plans='membership_plans',terms='membership_terms';
test('program membership preserves test-only marketing and validates effective-dated history independently of login rights',()=>{
 const history=MIGRATIONS.slice(0,62).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'b24fac9ffe7cb3dd3fe2b4bcf1d85359d06fa85673b3ba9e164369bd7d8d52c8');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,63));
 assert.deepEqual(pending.map(row=>row.name),['membership-terms']);
 const sql=pending[0].statements.join('\n');
 for(const table of [requests,plans,terms]){
  for(const fragment of ['ALTER TABLE '+table+' FORCE ROW LEVEL SECURITY','BEFORE TRUNCATE ON '+table,
   'CREATE POLICY '+table+'_tenant_isolation','AFTER INSERT ON '+table+' DEFERRABLE INITIALLY DEFERRED'])
   assert.ok(sql.includes(fragment),fragment);
 }
 for(const fragment of ['PRIMARY KEY (tenant_id,plan_id,version)','PRIMARY KEY (tenant_id,enrollment_id,version)',
  'REFERENCES membership_requests(tenant_id,request_id)','REFERENCES membership_plans(tenant_id,plan_id,version)',
  'REFERENCES parties(tenant_id,party_id)','wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true',
  'max(version) FROM public.wimblo_schema_migrations)=63','wimblo_crm_customization_role',"module_key='membership'",
  'wimblo.actor_identity_id','membership_term_conflict',"'enrollmentId',NEW.enrollment_id","'planId',NEW.plan_id",
  "AT TIME ZONE 'UTC'",'lower(NEW.name)','prior.ends_on+1','first_day','access_end','NOT person.is_deceased',
  "NEW.action='cancel'","NEW.action='renew'","NEW.action='enroll'",'NEW.party_version','NEW.plan_version',
  "FROM public.membership_terms WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target)",
  "FROM public.membership_terms WHERE tenant_id=requested_tenant AND party_id=requested_party"])
  assert.ok(sql.includes(fragment),fragment);
 assert.doesNotMatch(sql,/\b(?:INSERT INTO|UPDATE|DELETE FROM) wimblo_platform\.memberships|INSERT INTO wimblo_platform\.durable_jobs|\b(?:outbox|price|payment|fee)\b/i);
});

test('program membership restores after CRM and permits only tenant reads and appends',()=>{
 const order=['parties',requests,plans,terms].map(table=>TENANT_TABLES.indexOf(table));
 assert.ok(order.every((position,index)=>position>=0&&(!index||position>order[index-1])));
 for(const table of [requests,plans,terms]){
  assert.deepEqual(applicationRoleGrants('wimblo_app').filter(sql=>sql.includes(table)),[
   'REVOKE ALL PRIVILEGES ON '+table+' FROM wimblo_app',
   'GRANT SELECT, INSERT ON '+table+' TO wimblo_app'
  ]);
  assert.ok(!controlPlaneRoleGrants('wimblo_control').some(sql=>sql.startsWith('GRANT')&&sql.includes(table)));
 }
});
