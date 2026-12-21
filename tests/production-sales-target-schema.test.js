import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

test('sales target revisions upgrade schema 44 without rewriting the earlier migrations',()=>{
 const previous=MIGRATIONS.slice(0,44).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(previous.at(-1).checksum,'61d7f61bd7e214adb290cdfdc034449d1dd68ea4dccd72c26c79af16d04a327a');
 const {pending}=planMigrations(previous,MIGRATIONS.slice(0,45));
 assert.deepEqual(pending.map(m=>[m.version,m.name]),[[45,'sales-team-targets']]);
 const sql=pending[0].statements.join('\n');
 for(const fragment of ['PRIMARY KEY (tenant_id,team_id,month,currency,version)','UNIQUE (tenant_id,request_id)',
  'FOREIGN KEY (tenant_id,actor_identity_id)','FOREIGN KEY (tenant_id,team_id)','target_cents BETWEEN 1 AND 9007199254740991',
  'FORCE ROW LEVEL SECURITY','WITH CHECK (tenant_id = wimblo_current_tenant())','BEFORE UPDATE OR DELETE','BEFORE TRUNCATE',
  'wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=45',
  'SECURITY DEFINER SET search_path=pg_catalog','REVOKE ALL ON FUNCTION public.wimblo_sales_teams() FROM PUBLIC',
  't.tenant_id=public.wimblo_current_tenant()','NOT t.archived',"m.role IN ('staff','admin')"])assert.ok(sql.includes(fragment),fragment);
});

test('target grants allow appends and a tenant roster lookup without direct team privileges',()=>{
 const app=applicationRoleGrants('wimblo_app');
 assert.ok(TENANT_TABLES.includes('sales_team_targets'));
 assert.deepEqual(app.filter(sql=>sql.startsWith('GRANT')&&sql.includes('sales_team_targets')),['GRANT SELECT, INSERT ON sales_team_targets TO wimblo_app']);
 assert.ok(app.includes('GRANT EXECUTE ON FUNCTION public.wimblo_sales_teams() TO wimblo_app'));
 assert.equal(app.some(sql=>sql.startsWith('GRANT')&&sql.includes('wimblo_platform.core_team')),false);
 assert.equal(controlPlaneRoleGrants('wimblo_control').some(sql=>sql.startsWith('GRANT')&&/sales_team_targets|wimblo_sales_teams/.test(sql)),false);
});
