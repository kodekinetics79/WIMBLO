import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

test('volunteer service is recorded in exact minutes and independently reviewed without rewriting scheduling history',()=>{
 const history=MIGRATIONS.slice(0,55).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'829566e1433d7cb8deb01ee1ee6a35d42081bfb1de667ce6d5fc98b0ad110c98');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,56));
 assert.deepEqual(pending.map(row=>row.name),['volunteer-hours']);
 const sql=pending[0].statements.join('\n');
 for(const fragment of ['PRIMARY KEY (tenant_id,opportunity_id,shift_id,signup_id,version)','UNIQUE (tenant_id,request_id)',
  'REFERENCES volunteer_signups(tenant_id,opportunity_id,shift_id,signup_id)','REFERENCES volunteer_requests(tenant_id,request_id)',
  'wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=56',
  'ALTER TABLE volunteer_hour_events FORCE ROW LEVEL SECURITY','WITH CHECK (tenant_id = wimblo_current_tenant())',
  'BEFORE TRUNCATE ON volunteer_hour_events','wimblo_crm_customization_role',"module_key='volunteer'",
  'BEFORE UPDATE OF status ON volunteer_signups','FOR UPDATE OF v','AFTER INSERT ON volunteer_hour_events DEFERRABLE INITIALLY DEFERRED',
  'volunteer_hours_conflict',"date_trunc('minute',NEW.starts_at,'UTC')","date_trunc('minute',NEW.ends_at,'UTC')",
  'extract(epoch FROM NEW.ends_at-NEW.starts_at)','NEW.ends_at>clock_timestamp()','NOT person.is_deceased',
  'submitter=NEW.actor_identity_id',"NEW.action='reversed'","prior.action<>'approved'","'signupId',NEW.signup_id"])
  assert.ok(sql.includes(fragment),fragment);
});

test('service records restore after signup history and receipts with append-only tenant grants',()=>{
 const table='volunteer_hour_events';
 for(const parent of ['volunteer_signups','volunteer_activities','volunteer_requests'])
  assert.ok(TENANT_TABLES.indexOf(parent)>=0&&TENANT_TABLES.indexOf(parent)<TENANT_TABLES.indexOf(table),parent);
 assert.deepEqual(applicationRoleGrants('wimblo_app').filter(sql=>sql.includes(table)),[
  'REVOKE ALL PRIVILEGES ON volunteer_hour_events FROM wimblo_app',
  'GRANT SELECT, INSERT ON volunteer_hour_events TO wimblo_app'
 ]);
 assert.ok(!controlPlaneRoleGrants('wimblo_control').some(sql=>sql.startsWith('GRANT')&&sql.includes(table)));
});
