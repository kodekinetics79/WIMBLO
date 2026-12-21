import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

test('private grant evidence follows schema 48 and binds an immutable upload to a document and encrypted object',()=>{
 const previous=MIGRATIONS.slice(0,48).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(previous.at(-1).checksum,'415a901c63f99b17d9f519439466b3a3fdcd9707bd66fdf06cba810a665e9594');
 const {pending}=planMigrations(previous,MIGRATIONS.slice(0,49));
 assert.deepEqual(pending.map(entry=>entry.name),['grants-evidence-files']);
 const sql=pending[0].statements.join('\n');
 for(const fragment of ['PRIMARY KEY (tenant_id,document_id)','UNIQUE (tenant_id,request_id)','UNIQUE (tenant_id,object_id)',
  'FOREIGN KEY (tenant_id,actor_identity_id)','FOREIGN KEY (tenant_id,grant_id,document_id)','FOREIGN KEY (tenant_id,object_id,object_revision)',
  'FORCE ROW LEVEL SECURITY','WITH CHECK (tenant_id = wimblo_current_tenant())','BEFORE UPDATE OR DELETE','BEFORE TRUNCATE',
  'wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=49',
  'wimblo.actor_identity_id','wimblo_crm_customization_role',"module_key='grants'","d.visibility='staff'",
  "o.state='active'","o.custody='application-managed-key'","o.encryption_algorithm='AES-256-GCM'",
  'o.sha256=NEW.sha256','d.sha256=NEW.sha256','d.added_by_identity_id=NEW.actor_identity_id',
  'DEFERRABLE INITIALLY DEFERRED','BEFORE UPDATE ON object_metadata','grantfile_'])
   assert.ok(sql.includes(fragment),fragment);
});

test('grant evidence restores after its dependencies with read and insert access only',()=>{
 const table='grant_evidence_files';
 for(const dependency of ['grant_documents','object_metadata'])assert.ok(TENANT_TABLES.indexOf(table)>TENANT_TABLES.indexOf(dependency));
 assert.deepEqual(applicationRoleGrants('wimblo_app').filter(sql=>sql.includes(table)),[
  'REVOKE ALL PRIVILEGES ON grant_evidence_files FROM wimblo_app',
  'GRANT SELECT, INSERT ON grant_evidence_files TO wimblo_app'
 ]);
 assert.equal(controlPlaneRoleGrants('wimblo_control').some(sql=>sql.startsWith('GRANT')&&sql.includes(table)),false);
});
