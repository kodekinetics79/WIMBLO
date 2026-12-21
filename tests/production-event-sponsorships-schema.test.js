import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

test('sponsorship ledger follows version 53 and preserves closed events, historic links and the configured currency',()=>{
 const history=MIGRATIONS.slice(0,53).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'34078dc0c160587e4be3fdca045de7f197b9478d6d89ed23304b8184e9eb1a91');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,54));
 assert.deepEqual(pending.map(row=>row.name),['event-sponsorships']);
 const sql=pending[0].statements.join('\n');
 for(const table of ['event_sponsorships','event_sponsorship_actions']){
  for(const fragment of ['ALTER TABLE '+table+' FORCE ROW LEVEL SECURITY','BEFORE TRUNCATE ON '+table,
   'AFTER INSERT ON '+table+' DEFERRABLE INITIALLY DEFERRED','CREATE POLICY '+table+'_tenant_isolation'])
   assert.ok(sql.includes(fragment),fragment);
 }
 for(const fragment of ['PRIMARY KEY (tenant_id,event_id,sponsorship_id,version)','UNIQUE (tenant_id,request_id)',
  'REFERENCES fundraising_settings(tenant_id,base_currency)','REFERENCES organizations(tenant_id,party_id)',
  'REFERENCES fundraising_gifts(tenant_id,gift_id)','wimblo_crm_customization_role','FOR UPDATE',
  'wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=54',
  'public.event_sponsorships WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target)',
  'public.event_sponsorships WHERE tenant_id=requested_tenant AND party_id=requested_party',
  'event_sponsorship_gift_exclusive','event_sponsorship_ineligible','public.grant_gift_links',
  'public.wimblo_crm_event_gift_in_use','BEFORE UPDATE ON public.fundraising_gifts',
  "module_key='fundraising'","module_key='events'","'sponsorshipId',NEW.sponsorship_id"])
  assert.ok(sql.includes(fragment),fragment);
});

test('sponsors and actions restore after financial dependencies, tenant appends only and control plane has no gift probe',()=>{
 const app=applicationRoleGrants('wimblo_app'),control=controlPlaneRoleGrants('wimblo_control');
 for(const table of ['event_sponsorships','event_sponsorship_actions']){
  for(const parent of ['organizations','event_sessions','event_requests','fundraising_settings','fundraising_gifts','grant_gift_links'])
   assert.ok(TENANT_TABLES.indexOf(parent)>=0&&TENANT_TABLES.indexOf(parent)<TENANT_TABLES.indexOf(table),parent);
  assert.deepEqual(app.filter(sql=>sql.includes(table)),[
   'REVOKE ALL PRIVILEGES ON '+table+' FROM wimblo_app','GRANT SELECT, INSERT ON '+table+' TO wimblo_app'
  ]);
  assert.ok(!control.some(sql=>sql.startsWith('GRANT')&&sql.includes(table)));
 }
 assert.ok(TENANT_TABLES.indexOf('event_sponsorships')<TENANT_TABLES.indexOf('event_sponsorship_actions'));
 const probe='public.wimblo_crm_event_gift_in_use(uuid)';
 assert.ok(app.includes('GRANT EXECUTE ON FUNCTION '+probe+' TO wimblo_app'));
 assert.ok(!control.some(sql=>sql.startsWith('GRANT')&&sql.includes(probe)));
});
