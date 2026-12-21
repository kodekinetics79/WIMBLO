import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

const campaigns='marketing_campaigns',recipients='marketing_recipients';
test('campaigns pin approved definitions, exact consent revisions and a complete ordered snapshot',()=>{
 const history=MIGRATIONS.slice(0,60).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'f39aa132e7bb557da1a579c1dc4b4473a9e6c4aec77956ea276b151da53301bc');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,61));
 assert.deepEqual(pending.map(row=>row.name),['marketing-campaigns']);
 const sql=pending[0].statements.join('\n');
 for(const table of [campaigns,recipients]){
  for(const fragment of ['ALTER TABLE '+table+' FORCE ROW LEVEL SECURITY','BEFORE TRUNCATE ON '+table,
   'CREATE POLICY '+table+'_tenant_isolation','BEFORE INSERT OR UPDATE OR DELETE ON '+table])
   assert.ok(sql.includes(fragment),fragment);
 }
 for(const fragment of ['PRIMARY KEY (tenant_id,campaign_id,version)','PRIMARY KEY (tenant_id,campaign_id,campaign_version,position)',
  'UNIQUE (tenant_id,campaign_id,campaign_version,contact_id)','UNIQUE (tenant_id,campaign_id,campaign_version,party_id)',
  'REFERENCES marketing_requests(tenant_id,request_id)','REFERENCES marketing_templates(tenant_id,template_id,version)',
  'REFERENCES marketing_audiences(tenant_id,audience_id,version)','REFERENCES marketing_contact_events(tenant_id,contact_id,version)',
  'wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=61',
  'wimblo_crm_customization_role',"module_key='marketing'",'wimblo.actor_identity_id','marketing_campaign_conflict',
  'AFTER INSERT ON marketing_campaigns DEFERRABLE INITIALLY DEFERRED','NEW.version<>coalesce(prior.version,0)+1',
  "prior.status IS DISTINCT FROM 'draft'","NEW.status='approved'","'campaignId',NEW.campaign_id",
  "d.action='grant'","c.type='email'",'c.is_primary','r.profile_version','sha256(convert_to(',
  'p.version>=r.party_version','p.display_name=r.party_name','profile.version>=r.profile_version',
  'row_number() OVER (ORDER BY r.party_id)','actual_count<>NEW.recipient_count','actual_digest IS DISTINCT FROM NEW.source_digest'])
  assert.ok(sql.includes(fragment),fragment);
 assert.doesNotMatch(sql,/\b(?:durable_jobs|crm_tasks|crm_notices|volunteer_reminder_preferences)\b/i);
});

test('campaigns and snapshots restore after their sources and remain append-only',()=>{
 const order=['marketing_requests','marketing_contact_events','marketing_audiences','marketing_templates',campaigns,recipients].map(table=>TENANT_TABLES.indexOf(table));
 assert.ok(order.every((position,index)=>position>=0&&(!index||position>order[index-1])));
 for(const table of [campaigns,recipients]){
  assert.deepEqual(applicationRoleGrants('wimblo_app').filter(sql=>sql.includes(table)),[
   'REVOKE ALL PRIVILEGES ON '+table+' FROM wimblo_app',
   'GRANT SELECT, INSERT ON '+table+' TO wimblo_app'
  ]);
  assert.ok(!controlPlaneRoleGrants('wimblo_control').some(sql=>sql.startsWith('GRANT')&&sql.includes(table)));
 }
});
