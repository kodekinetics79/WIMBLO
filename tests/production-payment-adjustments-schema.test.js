import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

test('each simulation revision has one typed event, exact receipt and conserved prior balances',()=>{
 const history=MIGRATIONS.slice(0,69).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'55c1ebca2e3258bd75e20e017396da823caa3414baa5ed3086597f0977c85e93');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,70));
 assert.deepEqual(pending.map(row=>row.name),['payment-adjustments']);
 const sql=pending[0].statements.join('\n');
 for(const fragment of ['wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=70',
  'UNIQUE (tenant_id,intent_id,intent_version)',"type IN ('refund','dispute','release','loss')",
  "intent_version=2 AND type='capture'",'SECURITY INVOKER SET search_path=pg_catalog','payment_intent_conflict',
  'NEW.at<prior.at','prior.party_version','prior.currency_scale','prior.amount_minor',"prior.status<>'simulated'",
  'i.request_id=NEW.request_id','i.actor_identity_id=actor','i.xmin=pg_current_xact_id()::xid','e.intent_version<NEW.intent_version',
  'prior_count<>NEW.intent_version-2','NEW.amount_minor>available','NEW.amount_minor<>disputed',
  "NEW.type='dispute' AND disputed<>0","NEW.version<=2 AND NEW.status<>'cancelled'",
  'r.result=receipt','r.actor_identity_id=NEW.actor_identity_id','r.at=NEW.at','e.request_id=NEW.request_id'])
  assert.ok(sql.includes(fragment),fragment);
 assert.doesNotMatch(sql,/\b(?:INSERT INTO|DELETE FROM|TRUNCATE|GRANT|DISABLE ROW LEVEL SECURITY|DROP POLICY|DROP TRIGGER|durable_jobs|outbox|payload|signature|secret)\b/i);
});

test('adjustments preserve existing administrator-only tenant history and append-only grants',()=>{
 const sql=MIGRATIONS[69].statements.join('\n');
 assert.match(sql,/NOT IN \('owner','admin'\)/);
 assert.ok(sql.includes("module_key='payments' AND state='enabled'"));
 for(const table of ['payment_requests','payment_intents','payment_events']){
  assert.deepEqual(applicationRoleGrants('wimblo_app').filter(row=>row.includes(table)),[
   'REVOKE ALL PRIVILEGES ON '+table+' FROM wimblo_app','GRANT SELECT, INSERT ON '+table+' TO wimblo_app'
  ]);
  assert.ok(!controlPlaneRoleGrants('wimblo_control').some(row=>row.startsWith('GRANT')&&row.includes(table)));
 }
});
