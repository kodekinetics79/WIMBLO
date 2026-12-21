import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

test('source links compare posted simulations to exact dues or gift revisions without applying funds',()=>{
 const history=MIGRATIONS.slice(0,71).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'8540700bb59cb352609724741eed489c3cdd88db5d537de1a93d9b9c0b588e3d');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,72));
 assert.deepEqual(pending.map(row=>row.name),['payment-sources']);
 const sql=pending[0].statements.join('\n');
 for(const fragment of ['wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=72',
  'PRIMARY KEY (tenant_id,settlement_id,version)','REFERENCES payment_postings(tenant_id,settlement_id)',
  'REFERENCES membership_dues(tenant_id,enrollment_id,term_version,version)','REFERENCES fundraising_gifts(tenant_id,gift_id)',
  'SECURITY INVOKER SET search_path=pg_catalog','payment_intent_conflict',"module_key='payments' AND state='enabled'",
  "NEW.kind='dues'","NEW.kind='gift'",'NEW.at<prior.at','prior.gift_id','prior.enrollment_id','prior.term_version','prior.source_version',
  's.refund_minor=0','s.loss_minor=0','s.gross_minor','p.at<=NEW.at','NOT person.is_deceased',
  "g.gift_type IN ('in_kind','fee_payment')","g.payment_method='in_kind'","g.gift_date>(NEW.at AT TIME ZONE 'UTC')::date",
  'BEFORE UPDATE ON fundraising_gifts','NEW.version<OLD.version','NEW.version=OLD.version','NEW.gift_date','OLD.payment_method',
  'g.amount_cents<>posted.gross_minor','posted.currency_scale<>2',"d.status='assessed'",'d.amount_minor=posted.gross_minor',
  "t.action='cancel'",'m.at>NEW.at','u.at<=NEW.at','r.actor_identity_id=NEW.actor_identity_id','r.at=NEW.at',
  "'linked',NEW.linked","'settlementId',NEW.settlement_id"])
  assert.ok(sql.includes(fragment),fragment);
 assert.doesNotMatch(sql,/\b(?:INSERT INTO|DELETE FROM|UPDATE) (?:public\.)?(?:fundraising_gifts|membership_dues|membership_terms|payment_postings)\b|\b(?:durable_jobs|outbox|payload|signature|secret)\b/i);
});

test('source archive restores in dependency order and administrator history allows only reads and appends',()=>{
 const sql=MIGRATIONS[71].statements.join('\n');
 let prior=TENANT_TABLES.indexOf('payment_postings');
 for(const table of ['payment_source_events']){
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
