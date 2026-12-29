// Grant spending and outcomes (104). Spending and outcome updates are only added to: a mistake is a full reversal plus a new entry.
// The guard repeats the service rules so that no other writer can overspend an award.
import {driftCheck,patchFunction,repin} from './partyMergeMigrations.js';

const actorKey=column=>`FOREIGN KEY (tenant_id,${column}) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT`;
const grantKey='FOREIGN KEY (tenant_id,grant_id) REFERENCES grant_applications(tenant_id,grant_id)';
const documentKey='FOREIGN KEY (tenant_id,grant_id,document_id) REFERENCES grant_documents(tenant_id,grant_id,document_id)';
const bounded=(column,max)=>`char_length(btrim(${column})) BETWEEN 1 AND ${max}`;

const tables=[
 `CREATE TABLE grant_expenditures(
  tenant_id uuid NOT NULL,
  expenditure_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  currency char(3) NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents<>0 AND amount_cents BETWEEN -1000000000000 AND 1000000000000),
  spent_on date NOT NULL CHECK (isfinite(spent_on)),
  category text NOT NULL CHECK (${bounded('category',120)}),
  description text NOT NULL CHECK (${bounded('description',2000)}),
  document_id uuid,
  reverses_id uuid,
  reason text CHECK (${bounded('reason',2000)}),
  actor_identity_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,expenditure_id),
  UNIQUE (tenant_id,grant_id,expenditure_id),
  UNIQUE (tenant_id,reverses_id),
  CHECK ((reverses_id IS NULL AND amount_cents>0 AND reason IS NULL) OR (reverses_id IS NOT NULL AND amount_cents<0 AND reason IS NOT NULL)),
  FOREIGN KEY (tenant_id,grant_id,currency) REFERENCES grant_applications(tenant_id,grant_id,currency),
  FOREIGN KEY (tenant_id,grant_id,reverses_id) REFERENCES grant_expenditures(tenant_id,grant_id,expenditure_id),
  ${documentKey},
  ${actorKey('actor_identity_id')}
 )`,
 `CREATE TABLE grant_outcomes(
  tenant_id uuid NOT NULL,
  outcome_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  name text NOT NULL CHECK (${bounded('name',250)}),
  unit text NOT NULL CHECK (${bounded('unit',40)}),
  target_value numeric(18,4) NOT NULL CHECK (target_value BETWEEN 0 AND 10000000000),
  retired_at timestamptz,
  created_by_identity_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,outcome_id),
  UNIQUE (tenant_id,grant_id,outcome_id),
  ${grantKey},
  ${actorKey('created_by_identity_id')}
 )`,
 `CREATE TABLE grant_outcome_updates(
  tenant_id uuid NOT NULL,
  update_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  outcome_id uuid NOT NULL,
  as_of date NOT NULL CHECK (isfinite(as_of)),
  value numeric(18,4) NOT NULL CHECK (value BETWEEN 0 AND 10000000000),
  note text CHECK (${bounded('note',2000)}),
  document_id uuid,
  actor_identity_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,update_id),
  FOREIGN KEY (tenant_id,grant_id,outcome_id) REFERENCES grant_outcomes(tenant_id,grant_id,outcome_id),
  ${documentKey},
  ${actorKey('actor_identity_id')}
 )`
];

// One guard for the three tables. A restore (table owner) reloads rows as they were.
const guard=`CREATE FUNCTION public.wimblo_grants_spending_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
  grant_row record;
  original record;
  net numeric;
 BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Grant records are never deleted' USING ERRCODE='42501'; END IF;
  IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN RAISE EXCEPTION 'Grant tenant mismatch' USING ERRCODE='42501'; END IF;
  IF current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN NEW; END IF;
  IF coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin','staff')
    OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='grants' AND state='enabled' FOR SHARE) THEN
   RAISE EXCEPTION 'Grant records require a writing role and the grants module' USING ERRCODE='42501';
  END IF;

  IF TG_TABLE_NAME='grant_outcomes' THEN
   PERFORM 1 FROM public.grant_applications WHERE tenant_id=NEW.tenant_id AND grant_id=NEW.grant_id AND stage NOT IN ('declined','closed') FOR SHARE;
   IF NOT FOUND THEN RAISE EXCEPTION 'Outcomes cannot change on a declined or closed grant' USING ERRCODE='23514',CONSTRAINT='grant_outcome_rule'; END IF;
   IF TG_OP='UPDATE' AND coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin') THEN
    RAISE EXCEPTION 'Only an owner or admin retires an outcome' USING ERRCODE='42501';
   END IF;
   IF TG_OP='INSERT' THEN
    IF NEW.created_by_identity_id IS DISTINCT FROM actor OR NEW.retired_at IS NOT NULL THEN RAISE EXCEPTION 'Invalid new outcome' USING ERRCODE='23514',CONSTRAINT='grant_outcome_rule'; END IF;
   ELSIF OLD.retired_at IS NOT NULL OR NEW.retired_at IS NULL OR (to_jsonb(NEW)-'retired_at') IS DISTINCT FROM (to_jsonb(OLD)-'retired_at') THEN
    RAISE EXCEPTION 'An outcome can only be retired, once' USING ERRCODE='23514',CONSTRAINT='grant_outcome_rule';
   END IF;
   RETURN NEW;
  END IF;

  IF NEW.actor_identity_id IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Grant actor mismatch' USING ERRCODE='42501'; END IF;
  IF NEW.document_id IS NOT NULL THEN
   PERFORM 1 FROM public.grant_documents WHERE tenant_id=NEW.tenant_id AND grant_id=NEW.grant_id AND document_id=NEW.document_id
    AND visibility='staff' AND archived_at IS NULL FOR SHARE;
   IF NOT FOUND THEN RAISE EXCEPTION 'Only a current staff-visible document can be attached' USING ERRCODE='23514',CONSTRAINT='grant_spending_document'; END IF;
  END IF;

  IF TG_TABLE_NAME='grant_outcome_updates' THEN
   PERFORM 1 FROM public.grant_applications WHERE tenant_id=NEW.tenant_id AND grant_id=NEW.grant_id AND stage='awarded' FOR SHARE;
   IF NOT FOUND THEN RAISE EXCEPTION 'Outcome updates need an awarded grant' USING ERRCODE='23514',CONSTRAINT='grant_outcome_rule'; END IF;
   PERFORM 1 FROM public.grant_outcomes WHERE tenant_id=NEW.tenant_id AND outcome_id=NEW.outcome_id AND retired_at IS NULL FOR SHARE;
   IF NOT FOUND THEN RAISE EXCEPTION 'This outcome is retired' USING ERRCODE='23514',CONSTRAINT='grant_outcome_rule'; END IF;
   RETURN NEW;
  END IF;

  -- Every spending row for a grant queues on the grant row, so the total below includes every earlier commit.
  SELECT stage,awarded_cents,award_period_start,award_period_end INTO grant_row FROM public.grant_applications
   WHERE tenant_id=NEW.tenant_id AND grant_id=NEW.grant_id FOR UPDATE;
  IF NEW.reverses_id IS NOT NULL THEN
   SELECT amount_cents,spent_on,category,reverses_id INTO original FROM public.grant_expenditures
    WHERE tenant_id=NEW.tenant_id AND grant_id=NEW.grant_id AND expenditure_id=NEW.reverses_id;
   IF coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin') THEN
    RAISE EXCEPTION 'Only an owner or admin reverses spending' USING ERRCODE='42501';
   END IF;
   IF grant_row.stage NOT IN ('awarded','closed') OR original IS NULL OR original.reverses_id IS NOT NULL OR NEW.amount_cents<>-original.amount_cents
     OR NEW.spent_on<>original.spent_on OR NEW.category<>original.category THEN
    RAISE EXCEPTION 'A reversal must match its original entry in full' USING ERRCODE='23514',CONSTRAINT='grant_spending_reversal';
   END IF;
   RETURN NEW;
  END IF;
  IF grant_row.stage IS DISTINCT FROM 'awarded' THEN RAISE EXCEPTION 'Spending needs an awarded grant' USING ERRCODE='23514',CONSTRAINT='grant_spending_stage'; END IF;
  IF NEW.spent_on<grant_row.award_period_start OR NEW.spent_on>grant_row.award_period_end THEN
   RAISE EXCEPTION 'Spend date is outside the award period' USING ERRCODE='23514',CONSTRAINT='grant_spending_period';
  END IF;
  SELECT coalesce(sum(amount_cents),0) INTO net FROM public.grant_expenditures WHERE tenant_id=NEW.tenant_id AND grant_id=NEW.grant_id;
  IF net+NEW.amount_cents>grant_row.awarded_cents THEN RAISE EXCEPTION 'Spending would exceed the award' USING ERRCODE='23514',CONSTRAINT='grant_spending_limit'; END IF;
  RETURN NEW;
 END $fn$`;

// Amending or rescinding an award may not leave more spent than awarded, or a standing entry outside the award period.
const floor=`CREATE FUNCTION public.wimblo_grants_spending_floor() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 BEGIN
  IF NEW.awarded_cents IS DISTINCT FROM OLD.awarded_cents AND coalesce(NEW.awarded_cents,0)<
    (SELECT coalesce(sum(amount_cents),0) FROM public.grant_expenditures WHERE tenant_id=NEW.tenant_id AND grant_id=NEW.grant_id) THEN
   RAISE EXCEPTION 'The award cannot be less than the amount spent' USING ERRCODE='23514',CONSTRAINT='grant_spending_limit';
  END IF;
  IF (NEW.award_period_start,NEW.award_period_end) IS DISTINCT FROM (OLD.award_period_start,OLD.award_period_end) AND EXISTS(
    SELECT 1 FROM public.grant_expenditures e WHERE e.tenant_id=NEW.tenant_id AND e.grant_id=NEW.grant_id AND e.reverses_id IS NULL
     AND (e.spent_on<NEW.award_period_start OR e.spent_on>NEW.award_period_end)
     AND NOT EXISTS(SELECT 1 FROM public.grant_expenditures r WHERE r.tenant_id=e.tenant_id AND r.reverses_id=e.expenditure_id)) THEN
   RAISE EXCEPTION 'Recorded spending is outside the new award period' USING ERRCODE='23514',CONSTRAINT='grant_spending_period';
  END IF;
  RETURN NEW;
 END $fn$`;

const NAMES=['grant_expenditures','grant_outcomes','grant_outcome_updates'];
const APPEND_ONLY=['grant_expenditures','grant_outcome_updates'];

export const grantSpendingMigrations=migration=>[
 migration(104,'grant-spending-outcomes',[
  driftCheck('grant spending'),
  ...tables,
  `CREATE INDEX grant_expenditures_grant ON grant_expenditures(tenant_id,grant_id,spent_on)`,
  `CREATE INDEX grant_outcomes_grant ON grant_outcomes(tenant_id,grant_id,created_at)`,
  `CREATE INDEX grant_outcome_updates_outcome ON grant_outcome_updates(tenant_id,outcome_id,as_of)`,
  guard,
  floor,
  ...NAMES.flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
   `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
   `CREATE TRIGGER crm_merge_reference_guard BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_merge_reference_guard()`
  ]),
  ...APPEND_ONLY.map(table=>`CREATE TRIGGER ${table}_append_only BEFORE UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION wimblo_grants_append_only()`),
  ...NAMES.map(table=>`CREATE TRIGGER ${table}_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION wimblo_grants_append_only()`),
  `CREATE TRIGGER grant_expenditures_guard BEFORE INSERT ON grant_expenditures FOR EACH ROW EXECUTE FUNCTION public.wimblo_grants_spending_guard()`,
  `CREATE TRIGGER grant_outcomes_guard BEFORE INSERT OR UPDATE OR DELETE ON grant_outcomes FOR EACH ROW EXECUTE FUNCTION public.wimblo_grants_spending_guard()`,
  `CREATE TRIGGER grant_outcome_updates_guard BEFORE INSERT ON grant_outcome_updates FOR EACH ROW EXECUTE FUNCTION public.wimblo_grants_spending_guard()`,
  `CREATE TRIGGER grant_applications_spending_floor BEFORE UPDATE ON grant_applications FOR EACH ROW EXECUTE FUNCTION public.wimblo_grants_spending_floor()`,
  `ALTER TABLE grant_events DROP CONSTRAINT grant_events_target_type_check, ADD CONSTRAINT grant_events_target_type_check
    CHECK (target_type IN ('application','milestone','document','gift_link','expenditure','outcome'))`,
  patchFunction('public.wimblo_crm_merge_reference_guard()',"'grant_documents','grant_milestones','grant_gift_links','grant_events'",
   "'grant_documents','grant_milestones','grant_gift_links','grant_events','grant_expenditures','grant_outcomes','grant_outcome_updates'"),
  'REVOKE ALL ON FUNCTION public.wimblo_grants_spending_guard(),public.wimblo_grants_spending_floor() FROM PUBLIC',
  repin(104)
 ])
];
