import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

test('volunteer self-service preserves the hours schema and gates each personal action on current scoped access',()=>{
 const history=MIGRATIONS.slice(0,56).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'114c03d059c9bba5ee18e9e0e88995b8d25599cf204f38bb38c9d63d436f112e');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,57));
 assert.deepEqual(pending.map(row=>row.name),['volunteer-self-access']);
 const sql=pending[0].statements.join('\n');
 for(const fragment of ['PRIMARY KEY (tenant_id,opportunity_id,identity_id,version)','UNIQUE (tenant_id,request_id)',
  'REFERENCES volunteer_opportunities(tenant_id,opportunity_id)','REFERENCES people(tenant_id,party_id)',
  'REFERENCES volunteer_requests(tenant_id,request_id)','wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true',
  'max(version) FROM public.wimblo_schema_migrations)=57','ALTER TABLE volunteer_self_access FORCE ROW LEVEL SECURITY',
  'WITH CHECK (tenant_id = wimblo_current_tenant())','BEFORE TRUNCATE ON volunteer_self_access',
  'public.volunteer_self_access WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target)',
  'public.volunteer_self_access WHERE tenant_id=requested_tenant AND party_id=requested_party',
  'm.version>=NEW.membership_version','wimblo_crm_event_helper_version','wimblo.volunteer_assignment_version','wimblo.volunteer_request_id',
  'AFTER INSERT ON volunteer_activities DEFERRABLE INITIALLY DEFERRED','s.starts_at>clock_timestamp()',
  'q.xmin=pg_current_xact_id()::xid',"module_key='volunteer'",'NOT person.is_deceased','ORDER BY w.queue_number',
  'prior.starts_at<slot.ends_at AND prior.ends_at>slot.starts_at','occupied>=slot.capacity'])
  assert.ok(sql.includes(fragment),fragment);
 assert.doesNotMatch(sql,/\bFROM (?:public\.)?event_helper_access\b/i);
});

test('personal access grants are append-only and restore after the opportunity and receipt',()=>{
 const table='volunteer_self_access';
 for(const parent of ['people','volunteer_opportunities','volunteer_requests'])
  assert.ok(TENANT_TABLES.indexOf(parent)>=0&&TENANT_TABLES.indexOf(parent)<TENANT_TABLES.indexOf(table),parent);
 assert.deepEqual(applicationRoleGrants('wimblo_app').filter(sql=>sql.includes(table)),[
  'REVOKE ALL PRIVILEGES ON volunteer_self_access FROM wimblo_app',
  'GRANT SELECT, INSERT ON volunteer_self_access TO wimblo_app'
 ]);
 assert.ok(!controlPlaneRoleGrants('wimblo_control').some(sql=>sql.startsWith('GRANT')&&sql.includes(table)));
});
