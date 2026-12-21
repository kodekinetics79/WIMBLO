import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

test('recognition follows schema 47 and protects gift, party and actor history without recording money',()=>{
 const previous=MIGRATIONS.slice(0,47).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(previous.at(-1).checksum,'d4cf93162ab6a00c5101bd11aca2e2a010d10396097e31f12f08af5a069d727d');
 const {pending}=planMigrations(previous,MIGRATIONS.slice(0,48));
 assert.deepEqual(pending.map(entry=>entry.name),['fundraising-recognition']);
 const sql=pending[0].statements.join('\n');
 for(const fragment of ['PRIMARY KEY (tenant_id,gift_id,revision)','UNIQUE (tenant_id,request_id)','UNIQUE (tenant_id,recognition_id,action)',
  'FOREIGN KEY (tenant_id,actor_identity_id)','FOREIGN KEY (tenant_id,party_id)','FOREIGN KEY (tenant_id,gift_id)',
  'FORCE ROW LEVEL SECURITY','WITH CHECK (tenant_id = wimblo_current_tenant())','BEFORE UPDATE OR DELETE','BEFORE TRUNCATE',
  'wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=48',
  'wimblo.actor_identity_id','wimblo_crm_customization_role','wimblo_crm_merge_review','wimblo_crm_import_assert_party_reversible',
  'NEW.revision+outstanding+1>100','NEW.kind=\'soft_credit\'','g.gift_type','p.import_retired_at IS NULL'])
  assert.ok(sql.includes(fragment),fragment);
 const table=pending[0].statements.find(sql=>sql.startsWith('CREATE TABLE fundraising_recognition_events'));
 assert.doesNotMatch(table,/amount|currency|receipt|payable|tax/i);
});

test('recognition restores after gifts and is append-only for the tenant runtime',()=>{
 const table='fundraising_recognition_events';
 assert.ok(TENANT_TABLES.indexOf(table)>TENANT_TABLES.indexOf('fundraising_gifts'));
 assert.deepEqual(applicationRoleGrants('wimblo_app').filter(sql=>sql.includes(table)),[
  'REVOKE ALL PRIVILEGES ON fundraising_recognition_events FROM wimblo_app',
  'GRANT SELECT, INSERT ON fundraising_recognition_events TO wimblo_app'
 ]);
 assert.equal(controlPlaneRoleGrants('wimblo_control').some(sql=>sql.startsWith('GRANT')&&sql.includes(table)),false);
});
