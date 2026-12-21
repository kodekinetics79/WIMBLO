import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

test('helper access follows the original event schema and binds each assignment to an active membership revision',()=>{
 const history=MIGRATIONS.slice(0,51).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'afcb453b43fee17a1f9c2645b75f1e715e801458b436c3d67d92a2f550d6d729');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,52));
 assert.deepEqual(pending.map(row=>row.name),['event-helper-access']);
 const sql=pending[0].statements.join('\n');
 for(const fragment of ['PRIMARY KEY (tenant_id,event_id,identity_id,version)','UNIQUE (tenant_id,request_id)',
  'FOREIGN KEY (tenant_id,event_id)','FOREIGN KEY (tenant_id,identity_id)','FOREIGN KEY (tenant_id,actor_identity_id)',
  'FOREIGN KEY (tenant_id,request_id)','DEFERRABLE INITIALLY DEFERRED','FORCE ROW LEVEL SECURITY',
  'WITH CHECK (tenant_id = wimblo_current_tenant())','BEFORE TRUNCATE ON event_helper_access',
  'wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=52',
  "m.role='helper'","i.status='active'","m.status='active'",'FOR SHARE OF t,m,i,c','wimblo.event_assignment_version',
  'membership_version','FOR UPDATE',"module_key='events'",'wimblo_crm_event_helper_version',
  "OLD.status<>'confirmed'","NEW.status<>'checked_in'","NEW.action<>'checked_in'"])
  assert.ok(sql.includes(fragment),fragment);
});

test('only the tenant runtime can read and append helper access or verify a helper membership',()=>{
 const table='event_helper_access',verify='public.wimblo_crm_event_helper_version(uuid)';
 assert.ok(TENANT_TABLES.indexOf(table)>TENANT_TABLES.indexOf('event_requests'));
 const app=applicationRoleGrants('wimblo_app');
 assert.deepEqual(app.filter(sql=>sql.includes(table)),[
  'REVOKE ALL PRIVILEGES ON event_helper_access FROM wimblo_app',
  'GRANT SELECT, INSERT ON event_helper_access TO wimblo_app'
 ]);
 assert.ok(app.includes('GRANT EXECUTE ON FUNCTION '+verify+' TO wimblo_app'));
 assert.ok(!controlPlaneRoleGrants('wimblo_control').some(sql=>sql.startsWith('GRANT')&&(sql.includes(table)||sql.includes(verify))));
});
