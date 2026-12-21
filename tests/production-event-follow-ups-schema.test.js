import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

test('event follow-up migration preserves helper history and binds a checked-in attendee to one CRM task',()=>{
 const history=MIGRATIONS.slice(0,52).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'2b7cd5f3a1473297ae50ddfd539695a547cb43022d6881c35f914dbe1f2af262');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,53));
 assert.deepEqual(pending.map(row=>row.name),['event-follow-ups']);
 const sql=pending[0].statements.join('\n');
 for(const fragment of ['PRIMARY KEY (tenant_id,event_id,registration_id)','UNIQUE (tenant_id,request_id)','UNIQUE (tenant_id,task_id)',
  'FOREIGN KEY (tenant_id,event_id,registration_id)','FOREIGN KEY (tenant_id,task_id)','FOREIGN KEY (tenant_id,actor_identity_id)',
  'FOREIGN KEY (tenant_id,request_id)','DEFERRABLE INITIALLY DEFERRED','FORCE ROW LEVEL SECURITY',
  'WITH CHECK (tenant_id = wimblo_current_tenant())','BEFORE TRUNCATE ON event_follow_ups',
  'wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=53',
  "module_key='events'","r.status='checked_in'",'t.subject_id=r.party_id',"s.subject_type='party'",'s.party_id=r.party_id','is_deceased','import_retired_at',
  'BEFORE UPDATE OF owner_identity_id ON crm_tasks','OLD.owner_identity_id IS DISTINCT FROM NEW.owner_identity_id',
  'f.tenant_id=OLD.tenant_id AND f.task_id=OLD.task_id','wimblo_crm_customization_role(NEW.owner_identity_id)',
  'wimblo_crm_customization_role','crm_task_events',"action='created'","'taskId',NEW.task_id"])
  assert.ok(sql.includes(fragment),fragment);
});

test('follow-up links restore after their dependencies and are append-only for the tenant role',()=>{
 const table='event_follow_ups';
 for(const parent of ['event_registrations','crm_tasks','crm_task_events','event_requests']){
  assert.ok(TENANT_TABLES.indexOf(parent)>=0 && TENANT_TABLES.indexOf(parent)<TENANT_TABLES.indexOf(table),parent);
 }
 assert.deepEqual(applicationRoleGrants('wimblo_app').filter(sql=>sql.includes(table)),[
  'REVOKE ALL PRIVILEGES ON event_follow_ups FROM wimblo_app',
  'GRANT SELECT, INSERT ON event_follow_ups TO wimblo_app'
 ]);
 assert.ok(!controlPlaneRoleGrants('wimblo_control').some(sql=>sql.startsWith('GRANT')&&sql.includes(table)));
});
