import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

const history=MIGRATIONS.slice(0,87).map(({version,name,checksum})=>({version,name,checksum}));

test('migration 88 adds hand-recorded payments after 87 without changing what came before',()=>{
 assert.equal(history.at(-1).checksum,'877e902690572d0691d86a2db9b1077e2ca7d42ad4ef1e3ee76752d972137857');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,88));
 assert.deepEqual(pending.map(row=>[row.version,row.name]),[[88,'crm-offline-payments']]);
});

test('offline payment history is insert only, tenant isolated and separate from providers',()=>{
 const sql=(MIGRATIONS[87]?.statements??[]).join('\n'),table=sql.match(/CREATE TABLE payment_offline_events\(([\s\S]*?)\n \)/)?.[1]??'';
 for(const column of ['tenant_id uuid NOT NULL','payment_id uuid NOT NULL','version integer NOT NULL','action text NOT NULL','status text NOT NULL',
  'kind text NOT NULL','enrollment_id uuid NOT NULL','term_version integer NOT NULL','dues_version integer NOT NULL','amount_minor bigint NOT NULL',
  'returned_minor bigint NOT NULL DEFAULT 0','currency text NOT NULL','currency_scale smallint NOT NULL','method text NOT NULL','reference text,',
  'received_on date NOT NULL','returned_on date','reason text','actor_identity_id uuid NOT NULL','request_id uuid NOT NULL','at timestamptz NOT NULL'])
  assert.ok(table.includes(column),column);
 for(const absent of ['provider','intent_id','settlement_id','party_id'])assert.ok(!table.includes(absent),absent);
 for(const fragment of ['wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true','max(version) FROM public.wimblo_schema_migrations)=88',
  'PRIMARY KEY (tenant_id,payment_id,version)','UNIQUE (tenant_id,request_id)',
  "action IN ('record','correct','return','void')","status IN ('received','void')","kind='dues'",
  'amount_minor BETWEEN 1 AND 9007199254740991',"method IN ('cash','cheque','transfer')","received_on>=DATE '2000-01-01'",
  'CHECK (returned_minor BETWEEN 0 AND amount_minor)',"CHECK (method='cash' OR reference IS NOT NULL)",
  "(action='record')=(version=1)","(action='void')=(status='void')",'(returned_minor=0)=(returned_on IS NULL)',
  'REFERENCES membership_dues(tenant_id,enrollment_id,term_version,version)','REFERENCES wimblo_platform.memberships(tenant_id,identity_id)',
  'REFERENCES payment_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED',
  'ON payment_offline_events(tenant_id,enrollment_id,term_version)',
  'ALTER TABLE payment_offline_events ENABLE ROW LEVEL SECURITY','ALTER TABLE payment_offline_events FORCE ROW LEVEL SECURITY',
  'CREATE POLICY payment_offline_events_tenant_isolation','CREATE POLICY payment_offline_events_administrator ON payment_offline_events AS RESTRICTIVE FOR SELECT',
  'CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON payment_offline_events',
  'CREATE TRIGGER payment_guard BEFORE INSERT OR UPDATE OR DELETE ON payment_offline_events',
  'CREATE CONSTRAINT TRIGGER payment_receipt AFTER INSERT ON payment_offline_events DEFERRABLE INITIALLY DEFERRED',
  'public.wimblo_crm_workspace_today()','public.wimblo_crm_payment_offline_guard()','SECURITY INVOKER SET search_path=pg_catalog',
  'payment_intent_conflict','public.wimblo_crm_payment_source_guard()',
  'public.payment_offline_events o WHERE o.tenant_id=NEW.tenant_id AND o.request_id=NEW.request_id',
  "'part_paid'",'REVOKE ALL ON FUNCTION public.wimblo_crm_workspace_today(),public.wimblo_crm_payment_offline_guard() FROM PUBLIC'])
  assert.ok(sql.includes(fragment),fragment);
 assert.ok(TENANT_TABLES.indexOf('payment_offline_events')>TENANT_TABLES.indexOf('payment_source_events'));
 assert.deepEqual(applicationRoleGrants('wimblo_app').filter(row=>row.includes('payment_offline_events')),[
  'REVOKE ALL PRIVILEGES ON payment_offline_events FROM wimblo_app','GRANT SELECT, INSERT ON payment_offline_events TO wimblo_app'
 ]);
 assert.ok(applicationRoleGrants('wimblo_app').some(row=>row.startsWith('GRANT EXECUTE')&&row.includes('public.wimblo_crm_workspace_today()')));
 assert.ok(!controlPlaneRoleGrants('wimblo_control').some(row=>row.startsWith('GRANT')&&row.includes('payment_offline_events')));
});
