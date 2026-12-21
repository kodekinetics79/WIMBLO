import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,planMigrations} from '../server/persistence/index.js';

test('service deadlines upgrade queue-only history in place without inventing deadlines or escalation',()=>{
 const history=MIGRATIONS.slice(0,66).map(({version,name,checksum})=>({version,name,checksum}));
 assert.equal(history.at(-1).checksum,'64ea9add41fc3c092dd48ed907ca3da384b6312befb20b856b64b1b77eb1545f');
 const {pending}=planMigrations(history,MIGRATIONS.slice(0,67));
 assert.deepEqual(pending.map(row=>row.name),['service-deadlines']);
 const sql=pending[0].statements.join('\n');
 for(const fragment of ['ALTER TABLE service_cases','ADD COLUMN due_at timestamptz','ADD COLUMN escalated boolean NOT NULL DEFAULT false',
  "date_trunc('milliseconds',due_at)",'0001-01-01','9999-12-31','wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true',
  'max(version) FROM public.wimblo_schema_migrations)=67','CREATE OR REPLACE FUNCTION public.wimblo_crm_service_guard()',
  'wimblo_crm_customization_role(NEW.owner_identity_id)',"module_key='service'",'service_case_conflict','q.at<NEW.at','c.at>NEW.at',
  'NEW.due_at IS NOT DISTINCT FROM prior.due_at','NEW.escalated','prior.escalated',"prior.status IN ('open','waiting')",
  "NEW.action='deadline'","NEW.action='escalate'","NEW.action='resolve-escalation'"])
  assert.ok(sql.includes(fragment),fragment);
 assert.doesNotMatch(sql,/\b(?:UPDATE|DELETE FROM|INSERT INTO) service_cases|durable_jobs|crm_notices|crm_tasks/i);
});
