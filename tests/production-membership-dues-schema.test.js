import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';
import {salesScale} from '../shared/salesMoney.js';

test('internal dues bind the assessment, exact void, source term, latest enrollment and actor',()=>{
 const history=MIGRATIONS.slice(0,64).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'edef20c47e26aa3e92846841cd24d81ac8c73df108374613792e698395c16fb9');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,65));
 assert.deepEqual(pending.map(row=>row.name),['membership-dues']);
 const sql=pending[0].statements.join('\n');
 for(const fragment of ['ALTER TABLE membership_dues FORCE ROW LEVEL SECURITY','BEFORE TRUNCATE ON membership_dues',
  'CREATE POLICY membership_dues_tenant_isolation','AS RESTRICTIVE FOR SELECT','AFTER INSERT ON membership_dues DEFERRABLE INITIALLY DEFERRED',
  'PRIMARY KEY (tenant_id,enrollment_id,term_version,version)','REFERENCES membership_requests(tenant_id,request_id)',
  'FOREIGN KEY (tenant_id,enrollment_id,term_version)','FOREIGN KEY (tenant_id,enrollment_id,enrollment_version)',
  'wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=65',
  'wimblo_crm_customization_role',"module_key='membership'",'wimblo.actor_identity_id',"NOT IN ('owner','admin')",
  'membership_term_conflict',"'termVersion',NEW.term_version","'status',NEW.status",'amount_minor bigint','9007199254740991',
  'NEW.enrollment_version','prior.currency_scale','prior.amount_minor',"NEW.status='void'","NEW.status='assessed'","NOT person.is_deceased"])
  assert.ok(sql.includes(fragment),fragment);
 assert.doesNotMatch(sql,/\b(?:INSERT INTO|UPDATE|DELETE FROM) (?:wimblo_platform\.memberships|membership_terms|membership_plans)|\b(?:durable_jobs|outbox|fundraising_gifts|fundraising_receipts)\b/i);
});

test('term version changes cannot predate prior dues or private membership decisions',()=>{
 const statements=MIGRATIONS[64].statements;
 const guard=statements.find(sql=>sql.startsWith('CREATE FUNCTION public.wimblo_crm_membership_timeline_guard()'));
 assert.ok(guard);
 for(const fragment of ['SECURITY DEFINER SET search_path=pg_catalog','public.wimblo_current_tenant()',
  'FROM public.membership_dues d','d.enrollment_version<NEW.version','d.at>NEW.at',
  'FROM public.membership_access_events a','a.term_version<NEW.version','a.at>NEW.at',
  'FROM public.membership_renewal_requests r','r.term_version<NEW.version','r.at>NEW.at',
  'r.identity_id=NEW.identity_id','r.assignment_version<NEW.version',
  'membership_term_conflict'])assert.ok(guard.includes(fragment),fragment);
 assert.ok(statements.some(sql=>sql.includes('BEFORE INSERT ON membership_terms')&&sql.includes('membership_timeline_guard()')));
 assert.ok(statements.some(sql=>sql.includes('BEFORE INSERT ON membership_access_events')&&sql.includes('membership_timeline_guard()')));
 assert.ok(statements.includes('REVOKE ALL ON FUNCTION public.wimblo_crm_membership_timeline_guard() FROM PUBLIC'));
});

test('the currency scale allowlist matches the shared sales contract without changing historical SQL at runtime',()=>{
 const definition=MIGRATIONS[64].statements.find(sql=>sql.startsWith('CREATE TABLE membership_dues('));
 for(const scale of [0,2,3]){
  const codes=Intl.supportedValuesOf('currency').filter(code=>salesScale(code)===scale);
  const clause=definition.match(new RegExp('currency_scale='+scale+' AND currency IN [(]([^)]+)[)]'));
  assert.ok(clause,'scale '+scale);
  assert.deepEqual(clause[1].split(',').map(code=>code.trim().slice(1,-1)),codes);
 }
});

test('internal dues restore after enrollment history and allow only tenant reads and appends',()=>{
 const order=['membership_requests','membership_terms','membership_dues'].map(table=>TENANT_TABLES.indexOf(table));
 assert.ok(order.every((position,index)=>position>=0&&(!index||position>order[index-1])));
 assert.deepEqual(applicationRoleGrants('wimblo_app').filter(sql=>sql.includes('membership_dues')),[
  'REVOKE ALL PRIVILEGES ON membership_dues FROM wimblo_app',
  'GRANT SELECT, INSERT ON membership_dues TO wimblo_app'
 ]);
 assert.ok(!controlPlaneRoleGrants('wimblo_control').some(sql=>sql.startsWith('GRANT')&&sql.includes('membership_dues')));
});
