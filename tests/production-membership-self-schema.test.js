import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

const grants='membership_access_events',requests='membership_renewal_requests';
test('private renewal requests require the exact active helper, enrollment, term and grant',()=>{
 const history=MIGRATIONS.slice(0,63).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'27db4ffefb0d72314cc7acd0c69817e8632071cbfc8f05308db48e8a357c9023');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,64));
 assert.deepEqual(pending.map(row=>row.name),['membership-self']);
 const sql=pending[0].statements.join('\n');
 for(const table of [grants,requests]){
  for(const fragment of ['ALTER TABLE '+table+' FORCE ROW LEVEL SECURITY','BEFORE TRUNCATE ON '+table,
   'CREATE POLICY '+table+'_tenant_isolation','AFTER INSERT ON '+table+' DEFERRABLE INITIALLY DEFERRED'])
   assert.ok(sql.includes(fragment),fragment);
 }
 for(const fragment of ['PRIMARY KEY (tenant_id,enrollment_id,identity_id,version)',
  'PRIMARY KEY (tenant_id,enrollment_id,identity_id,assignment_version,term_version,version)',
  'REFERENCES membership_requests(tenant_id,request_id)','REFERENCES membership_terms(tenant_id,enrollment_id,version)',
  'REFERENCES membership_access_events(tenant_id,enrollment_id,identity_id,version)',
  'wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=64',
  'wimblo_crm_customization_role',"module_key='membership'",'wimblo.actor_identity_id','wimblo_crm_event_helper_version',
  'membership_term_conflict',"'requestVersion',NEW.version","'assigned',NEW.assigned","AT TIME ZONE 'UTC'",
  'm.version>=NEW.membership_version','NEW.term_version','NEW.assignment_version','NOT person.is_deceased',
  'term.ends_on','term.party_id','prior.requested','prior.assigned','NEW.requested','NEW.membership_version'])
  assert.ok(sql.includes(fragment),fragment);
 const lookup='public.wimblo_crm_membership_assigned_version(uuid,uuid)';
 assert.ok(sql.includes('REVOKE ALL ON FUNCTION '+lookup+' FROM PUBLIC'));
 assert.ok(applicationRoleGrants('wimblo_app').includes('GRANT EXECUTE ON FUNCTION '+lookup+' TO wimblo_app'));
 assert.ok(!controlPlaneRoleGrants('wimblo_control').some(s=>s.startsWith('GRANT')&&s.includes(lookup)));
 assert.ok(sql.includes('IF NOT NEW.assigned THEN'));
 const guard=sql.slice(sql.indexOf('CREATE FUNCTION public.wimblo_crm_membership_exclusivity_guard()'),sql.indexOf('REVOKE ALL ON FUNCTION public.wimblo_crm_membership_exclusivity_guard()'));
 for(const fragment of ['SECURITY DEFINER SET search_path=pg_catalog','public.wimblo_current_tenant()', 'm.version=NEW.membership_version',
  "m.role='helper'","other_member.role='helper'",'other_member.version=a.membership_version','t.party_id<>member_party'])
  assert.ok(guard.includes(fragment),fragment);
 assert.doesNotMatch(guard,/tenant_modules|global_identities|event_helper_version/);
 assert.doesNotMatch(sql,/\b(?:INSERT INTO|UPDATE|DELETE FROM) (?:wimblo_platform\.memberships|membership_terms|membership_plans)|\b(?:durable_jobs|outbox|price|payment|fee)\b/i);
});

test('access and request histories restore after terms and allow only tenant reads and appends',()=>{
 const order=['membership_requests','membership_terms',grants,requests].map(table=>TENANT_TABLES.indexOf(table));
 assert.ok(order.every((position,index)=>position>=0&&(!index||position>order[index-1])));
 for(const table of [grants,requests]){
  assert.deepEqual(applicationRoleGrants('wimblo_app').filter(sql=>sql.includes(table)),[
   'REVOKE ALL PRIVILEGES ON '+table+' FROM wimblo_app',
   'GRANT SELECT, INSERT ON '+table+' TO wimblo_app'
  ]);
  assert.ok(!controlPlaneRoleGrants('wimblo_control').some(sql=>sql.startsWith('GRANT')&&sql.includes(table)));
 }
});
