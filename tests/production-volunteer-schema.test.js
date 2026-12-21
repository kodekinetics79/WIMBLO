import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

const tables=['volunteer_opportunities','volunteer_shifts','volunteer_signups','volunteer_activities','volunteer_requests'];
test('volunteer scheduling upgrades 54 without changing sponsorship history or allowing overlapping signups',()=>{
 const history=MIGRATIONS.slice(0,54).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'fcad6f2db741027c9950bb655cb909c81e3348085146e3dd8860003d0d0b048c');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,55));
 assert.deepEqual(pending.map(row=>row.name),['volunteer-scheduling']);
 const sql=pending[0].statements.join('\n');
 for(const table of tables){
  for(const fragment of ['ALTER TABLE '+table+' FORCE ROW LEVEL SECURITY','BEFORE TRUNCATE ON '+table,
   'CREATE POLICY '+table+'_tenant_isolation','BEFORE INSERT OR UPDATE OR DELETE ON '+table])
   assert.ok(sql.includes(fragment),fragment);
 }
 for(const fragment of ['PRIMARY KEY (tenant_id,opportunity_id,shift_id,signup_id)','wimblo_crm_customization_role',
  'REFERENCES volunteer_shifts(tenant_id,opportunity_id,shift_id)','REFERENCES people(tenant_id,party_id)',
  'wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=55',
  'public.volunteer_signups WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target)',
  'public.volunteer_signups WHERE tenant_id=requested_tenant AND party_id=requested_party',
  'volunteer_scheduling_conflict','FOR UPDATE','DEFERRABLE INITIALLY DEFERRED',"module_key='volunteer'",
  'prior.starts_at<slot.ends_at AND prior.ends_at>slot.starts_at','ORDER BY w.queue_number',
  'NOT person.is_deceased','p.import_retired_at IS NULL','occupied>=slot.capacity','Promote eligible waiting volunteers before completing cancellation'])
  assert.ok(sql.includes(fragment),fragment);
});

test('volunteer schedule and attendance identities cannot be rewritten by either runtime role',()=>{
 const app=applicationRoleGrants('wimblo_app'),control=controlPlaneRoleGrants('wimblo_control');
 let previous=TENANT_TABLES.indexOf('people');
 for(const table of tables){
  const index=TENANT_TABLES.indexOf(table);
  assert.ok(previous>=0 && index>previous,table);
  previous=index;
  const grants=['REVOKE ALL PRIVILEGES ON '+table+' FROM wimblo_app','GRANT SELECT, INSERT ON '+table+' TO wimblo_app'];
  if(table==='volunteer_opportunities')grants.push('GRANT UPDATE (status, version, closed_at) ON volunteer_opportunities TO wimblo_app');
  if(table==='volunteer_signups')grants.push('GRANT UPDATE (status, version, cancelled_at, cancellation_reason) ON volunteer_signups TO wimblo_app');
  assert.deepEqual(app.filter(sql=>sql.includes(table)),grants);
  assert.ok(!control.some(sql=>sql.startsWith('GRANT')&&sql.includes(table)));
 }
});
