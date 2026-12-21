import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';
import {salesScale} from '../shared/salesMoney.js';

test('intent transitions bind an eligible party, immutable amount, exact receipt and one local capture',()=>{
 const history=MIGRATIONS.slice(0,68).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'76dea4ecc5eee1275749acd2f84e0d73f99c2f775544d8bd6fdc68cec5f25abd');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,69));
 assert.deepEqual(pending.map(row=>row.name),['payment-intents']);
 const sql=pending[0].statements.join('\n');
 for(const fragment of ['PRIMARY KEY (tenant_id,intent_id,version)','REFERENCES payment_requests(tenant_id,request_id)',
  'REFERENCES payment_intents(tenant_id,intent_id,version)','UNIQUE (tenant_id,intent_id,type)',
  'wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=69',
  'wimblo_crm_customization_role',"module_key='payments'",'wimblo.actor_identity_id',"NOT IN (\'owner\',\'admin\')",
  'payment_intent_conflict',"'intentId',NEW.intent_id","'status',NEW.status",'amount_minor bigint','9007199254740991',
  'NEW.at<prior.at','prior.party_version','prior.currency_scale','prior.amount_minor','NOT person.is_deceased',
  'public.wimblo_crm_import_payment_dependency(requested_party)','REVOKE ALL ON FUNCTION public.wimblo_crm_import_payment_dependency(uuid)',
  'party_id IN(p_source,p_target)','party_id=requested_party',"NEW.status='simulated'","e.type='capture'",
  'e.amount_minor=NEW.amount_minor','e.currency_scale=NEW.currency_scale','e.request_id=NEW.request_id'])
  assert.ok(sql.includes(fragment),fragment);
 assert.doesNotMatch(sql.split("CREATE OR REPLACE FUNCTION wimblo_crm_merge_review")[0],/\b(?:INSERT INTO|UPDATE|DELETE FROM) (?:wimblo_platform\.memberships|membership_dues|membership_terms|fundraising_gifts)|\b(?:durable_jobs|outbox|payload|signature|secret|checkout_url|card_number|bank_account)\b/i);
});

test('the currency scale allowlist matches the shared sales contract without changing historical SQL at runtime',()=>{
 const definition=MIGRATIONS[68].statements.find(sql=>sql.startsWith('CREATE TABLE payment_intents('));
 for(const scale of [0,2,3]){
  const codes=Intl.supportedValuesOf('currency').filter(code=>salesScale(code)===scale);
  const clause=definition.match(new RegExp('currency_scale='+scale+' AND currency IN [(]([^)]+)[)]'));
  assert.ok(clause,'scale '+scale);
  assert.deepEqual(clause[1].split(',').map(code=>code.trim().slice(1,-1)),codes);
 }
});

test('payment archive restores in dependency order and administrator history allows only reads and appends',()=>{
 const sql=MIGRATIONS[68].statements.join('\n');
 let prior=TENANT_TABLES.indexOf('parties');
 for(const table of ['payment_requests','payment_intents','payment_events']){
  const position=TENANT_TABLES.indexOf(table);
  assert.ok(position>prior);
  prior=position;
  for(const fragment of ['ALTER TABLE '+table+' FORCE ROW LEVEL SECURITY','BEFORE TRUNCATE ON '+table,
   'CREATE POLICY '+table+'_tenant_isolation','CREATE POLICY '+table+'_administrator ON '+table+' AS RESTRICTIVE FOR SELECT',
   'AFTER INSERT ON '+table+' DEFERRABLE INITIALLY DEFERRED'])assert.ok(sql.includes(fragment),fragment);
  assert.deepEqual(applicationRoleGrants('wimblo_app').filter(row=>row.includes(table)),[
   'REVOKE ALL PRIVILEGES ON '+table+' FROM wimblo_app','GRANT SELECT, INSERT ON '+table+' TO wimblo_app'
  ]);
  assert.ok(!controlPlaneRoleGrants('wimblo_control').some(row=>row.startsWith('GRANT')&&row.includes(table)));
 }
});
