// Migration 102: three fixed automation rules an owner or administrator switches on, each creating follow-up tasks.
// The ledger says which gift, payment failure or membership period already has its task, so a retry or a second
// process cannot make another one.
import {driftCheck,repin} from './partyMergeMigrations.js';

const TABLES=['crm_automation_rules','crm_automation_tasks'];
const RULES="('gift_thank_you','payment_failed','membership_lapsing')";

const rules=`CREATE TABLE crm_automation_rules(
  tenant_id uuid NOT NULL,
  rule text NOT NULL CHECK (rule IN ${RULES}),
  enabled boolean NOT NULL,
  assignee_identity_id uuid NOT NULL,
  minimum_cents bigint CHECK (minimum_cents BETWEEN 0 AND 100000000000),
  days_before integer CHECK (days_before BETWEEN 1 AND 120),
  version integer NOT NULL DEFAULT 1 CHECK (version>=1),
  actor_identity_id uuid NOT NULL,
  enabled_at timestamptz CHECK (isfinite(enabled_at)),
  updated_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(updated_at)),
  PRIMARY KEY (tenant_id,rule),
  CHECK ((rule='gift_thank_you')=(minimum_cents IS NOT NULL)),
  CHECK ((rule='membership_lapsing')=(days_before IS NOT NULL)),
  CHECK (enabled=(enabled_at IS NOT NULL)),
  FOREIGN KEY (tenant_id,assignee_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
 )`;

const ledger=`CREATE TABLE crm_automation_tasks(
  tenant_id uuid NOT NULL,
  rule text NOT NULL,
  source_key text NOT NULL CHECK (char_length(source_key) BETWEEN 1 AND 100),
  task_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(created_at)),
  PRIMARY KEY (tenant_id,rule,source_key),
  FOREIGN KEY (tenant_id,rule) REFERENCES crm_automation_rules(tenant_id,rule) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,task_id) REFERENCES crm_tasks(tenant_id,task_id) ON DELETE RESTRICT
 )`;

const start=`restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
  actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;`;
const administrator=`IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
   RAISE EXCEPTION 'Automation tenant mismatch' USING ERRCODE='42501';
  END IF;
  IF restoring AND TG_OP='INSERT' THEN RETURN NEW; END IF;
  IF coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin') THEN
   RAISE EXCEPTION 'Automation requires administrator access' USING ERRCODE='42501';
  END IF;`;

// The start time is the database's own, so a rule switched on now can never reach back into history.
const ruleGuard=`CREATE FUNCTION public.wimblo_crm_automation_rule_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  ${start}
 BEGIN
  IF TG_OP NOT IN ('INSERT','UPDATE') THEN RAISE EXCEPTION 'Automation rules are kept' USING ERRCODE='42501'; END IF;
  ${administrator}
  IF NEW.actor_identity_id IS DISTINCT FROM actor THEN
   RAISE EXCEPTION 'A rule records who saved it' USING ERRCODE='42501';
  END IF;
  IF (TG_OP='INSERT' AND NEW.version<>1) OR (TG_OP='UPDATE'
    AND ((NEW.tenant_id,NEW.rule) IS DISTINCT FROM (OLD.tenant_id,OLD.rule) OR NEW.version<>OLD.version+1)) THEN
   RAISE EXCEPTION 'The automation rule has changed' USING ERRCODE='23514',CONSTRAINT='crm_automation_conflict';
  END IF;
  NEW.updated_at:=transaction_timestamp();
  IF NOT NEW.enabled THEN NEW.enabled_at:=NULL;
  ELSIF TG_OP='UPDATE' AND OLD.enabled THEN NEW.enabled_at:=OLD.enabled_at;
  ELSE NEW.enabled_at:=transaction_timestamp();
  END IF;
  RETURN NEW;
 END $fn$`;

const ledgerGuard=`CREATE FUNCTION public.wimblo_crm_automation_task_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  ${start}
 BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Automation history is immutable' USING ERRCODE='42501'; END IF;
  ${administrator}
  RETURN NEW;
 END $fn$`;

const protect=table=>[
 `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
 `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
 `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
 `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`
];
const guard=(name,table,fn)=>[
 `CREATE TRIGGER ${name} BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.${fn}()`,
 `CREATE TRIGGER ${name}_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.${fn}()`
];

export const AUTOMATION_TABLES=Object.freeze(TABLES);
export const automationMigrations=migration=>[
 migration(102,'automation',[
  driftCheck('automation'),
  rules,ledger,ruleGuard,ledgerGuard,
  ...TABLES.flatMap(protect),
  // The sweep reads only recently recorded gifts and soon-ending terms.
  `CREATE INDEX crm_automation_gift_scan ON fundraising_gifts(tenant_id,created_at) WHERE status='posted'`,
  `CREATE INDEX crm_automation_term_ends ON membership_terms(tenant_id,ends_on)`,
  ...guard('automation_rule_guard','crm_automation_rules','wimblo_crm_automation_rule_guard'),
  ...guard('automation_task_guard','crm_automation_tasks','wimblo_crm_automation_task_guard'),
  `REVOKE ALL ON FUNCTION public.wimblo_crm_automation_rule_guard(),public.wimblo_crm_automation_task_guard() FROM PUBLIC`,
  repin(102)
 ])
];
