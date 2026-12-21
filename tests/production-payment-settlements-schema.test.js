import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';
import {salesScale} from '../shared/salesMoney.js';

test('simulated settlements reconcile exact captured amounts and freeze the intent until released',()=>{
 const history=MIGRATIONS.slice(0,70).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'4955661beb56e453eabb453ee8a149f430ac4048a02773a7cff49f6dd037a1bd');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,71));
 assert.deepEqual(pending.map(row=>row.name),['payment-settlements']);
 const sql=pending[0].statements.join('\n');
 for(const fragment of ['wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=71',
  'UNIQUE (tenant_id,intent_id)','UNIQUE (tenant_id,settlement_id)','PRIMARY KEY (tenant_id,posting_id)',
  'FOREIGN KEY (tenant_id,intent_id,intent_version)','REFERENCES payment_settlements(tenant_id,settlement_id,version)',
  'net_minor=gross_minor-fee_minor-refund_minor-loss_minor','gross_minor BETWEEN 1 AND 9007199254740991',
  'SECURITY INVOKER SET search_path=pg_catalog','payment_intent_conflict',"module_key='payments' AND state='enabled'",
  "NEW.action='match'","NEW.action='post'","NEW.action='unmatch'",'NEW.at<prior.at','NEW.at<captured.at',
  'prior.currency_scale','prior.gross_minor','prior.fee_minor','prior.refund_minor','prior.loss_minor','prior.net_minor',
  'disputed<>0','refunded<>NEW.refund_minor','lost<>NEW.loss_minor','captured.amount_minor<>NEW.gross_minor',
  "u.action='unmatch'",'u.at<=NEW.at','e.intent_version<=NEW.intent_version','i.version>NEW.intent_version',
  "'postingId',NEW.posting_id","'settlementId',NEW.settlement_id",'s.net_minor=NEW.net_minor',
  'r.result=receipt','r.actor_identity_id=NEW.actor_identity_id','r.at=NEW.at'])
  assert.ok(sql.includes(fragment),fragment);
 assert.doesNotMatch(sql,/\b(?:INSERT INTO|DELETE FROM|GRANT|DISABLE ROW LEVEL SECURITY|DROP POLICY|DROP TRIGGER|durable_jobs|outbox|payload|signature|secret|fundraising_gifts|membership_dues)\b/i);
});

test('the currency scale allowlist matches the shared sales contract without changing historical SQL at runtime',()=>{
 const definition=MIGRATIONS[70].statements.find(sql=>sql.startsWith('CREATE TABLE payment_settlements('));
 for(const scale of [0,2,3]){
  const codes=Intl.supportedValuesOf('currency').filter(code=>salesScale(code)===scale);
  const clause=definition.match(new RegExp('currency_scale='+scale+' AND currency IN [(]([^)]+)[)]'));
  assert.ok(clause,'scale '+scale);
  assert.deepEqual(clause[1].split(',').map(code=>code.trim().slice(1,-1)),codes);
 }
});

test('settlement archive restores in dependency order and administrator history allows only reads and appends',()=>{
 const sql=MIGRATIONS[70].statements.join('\n');
 let prior=TENANT_TABLES.indexOf('payment_events');
 for(const table of ['payment_settlements','payment_postings']){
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
