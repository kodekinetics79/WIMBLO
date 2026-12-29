// Grant spending and outcomes (104). Nothing here is edited: a spending mistake is a full reversal plus a new entry, and outcomes and
// results gain versions. The guards repeat the service rules so that no other writer can overspend an award or accept its own result.
import {driftCheck,patchFunction,repin} from './partyMergeMigrations.js';

const actorKey=column=>`FOREIGN KEY (tenant_id,${column}) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT`;
const grantKey='FOREIGN KEY (tenant_id,grant_id) REFERENCES grant_applications(tenant_id,grant_id)';
const documentKey='FOREIGN KEY (tenant_id,grant_id,document_id) REFERENCES grant_documents(tenant_id,grant_id,document_id)';
const bounded=(column,max)=>`char_length(btrim(${column})) BETWEEN 1 AND ${max}`;
const inUnit=column=>`${column} BETWEEN (CASE WHEN unit_kind='score' THEN -10000000000 ELSE 0 END) AND (CASE WHEN unit_kind='percent' THEN 100 ELSE 10000000000 END)`;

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
  version integer NOT NULL CHECK (version>=1),
  grant_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('define','revise','retire')),
  name text NOT NULL CHECK (${bounded('name',200)}),
  measure text NOT NULL CHECK (${bounded('measure',1000)}),
  unit_kind text NOT NULL CHECK (unit_kind IN ('count','hours','percent','score')),
  direction text NOT NULL CHECK (direction IN ('at_least','at_most')),
  baseline numeric(18,4) CHECK (${inUnit('baseline')}),
  target numeric(18,4) NOT NULL CHECK (${inUnit('target')}),
  target_date date NOT NULL CHECK (isfinite(target_date)),
  reason text CHECK (${bounded('reason',2000)}),
  actor_identity_id uuid NOT NULL,
  request_id uuid NOT NULL,
  request_sha256 char(64) NOT NULL CHECK (request_sha256 ~ '^[a-f0-9]{64}$'),
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,outcome_id,version),
  UNIQUE (tenant_id,grant_id,outcome_id,version),
  UNIQUE (tenant_id,request_id),
  CHECK ((action='define')=(version=1)),
  CHECK ((action='define')=(reason IS NULL)),
  ${grantKey},
  ${actorKey('actor_identity_id')}
 )`,
 `CREATE TABLE grant_outcome_results(
  tenant_id uuid NOT NULL,
  result_id uuid NOT NULL,
  version integer NOT NULL CHECK (version>=1),
  grant_id uuid NOT NULL,
  outcome_id uuid NOT NULL,
  outcome_version integer NOT NULL,
  action text NOT NULL CHECK (action IN ('submit','accept','reject','withdraw')),
  period_start date NOT NULL CHECK (isfinite(period_start)),
  period_end date NOT NULL CHECK (isfinite(period_end)),
  value numeric(18,4) NOT NULL CHECK (value BETWEEN -10000000000 AND 10000000000),
  method text NOT NULL CHECK (${bounded('method',1000)}),
  document_id uuid NOT NULL,
  reason text CHECK (${bounded('reason',2000)}),
  actor_identity_id uuid NOT NULL,
  request_id uuid NOT NULL,
  request_sha256 char(64) NOT NULL CHECK (request_sha256 ~ '^[a-f0-9]{64}$'),
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,result_id,version),
  UNIQUE (tenant_id,request_id),
  CHECK (period_end>=period_start),
  CHECK ((action='submit')=(version=1)),
  CHECK ((action IN ('reject','withdraw'))=(reason IS NOT NULL)),
  FOREIGN KEY (tenant_id,grant_id,outcome_id,outcome_version) REFERENCES grant_outcomes(tenant_id,grant_id,outcome_id,version),
  ${documentKey},
  ${actorKey('actor_identity_id')}
 )`
];

// A restore (table owner) reloads rows as they were.
const guard=`CREATE FUNCTION public.wimblo_grants_spending_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
  grant_row record;
  original record;
  net numeric;
 BEGIN
  IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN RAISE EXCEPTION 'Grant tenant mismatch' USING ERRCODE='42501'; END IF;
  IF current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN NEW; END IF;
  IF coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin','staff')
    OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='grants' AND state='enabled' FOR SHARE) THEN
   RAISE EXCEPTION 'Grant records require a writing role and the grants module' USING ERRCODE='42501';
  END IF;

  IF NEW.actor_identity_id IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Grant actor mismatch' USING ERRCODE='42501'; END IF;
  IF NEW.document_id IS NOT NULL THEN
   PERFORM 1 FROM public.grant_documents WHERE tenant_id=NEW.tenant_id AND grant_id=NEW.grant_id AND document_id=NEW.document_id
    AND visibility='staff' AND archived_at IS NULL FOR SHARE;
   IF NOT FOUND THEN RAISE EXCEPTION 'Only a current staff-visible document can be attached' USING ERRCODE='23514',CONSTRAINT='grant_spending_document'; END IF;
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
  IF NEW.spent_on>(now() AT TIME ZONE 'UTC')::date THEN RAISE EXCEPTION 'Spend date is in the future' USING ERRCODE='23514',CONSTRAINT='grant_spending_period'; END IF;
  SELECT coalesce(sum(amount_cents),0) INTO net FROM public.grant_expenditures WHERE tenant_id=NEW.tenant_id AND grant_id=NEW.grant_id;
  IF net+NEW.amount_cents>grant_row.awarded_cents THEN RAISE EXCEPTION 'Spending would exceed the award' USING ERRCODE='23514',CONSTRAINT='grant_spending_limit'; END IF;
  RETURN NEW;
 END $fn$`;

// The latest version of a result decides whether it still counts.
const live=(alias,actions)=>`${alias}.action IN (${actions}) AND NOT EXISTS(SELECT 1 FROM public.grant_outcome_results later
   WHERE later.tenant_id=${alias}.tenant_id AND later.result_id=${alias}.result_id AND later.version>${alias}.version)`;

// Every outcome and result row for a grant queues on the grant row, so the version, overlap and review checks see every earlier commit.
const outcomeGuard=`CREATE FUNCTION public.wimblo_grants_outcome_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
  actor_role text;
  grant_stage text;
  prior record;
  outcome record;
  submitter uuid;
  entry_facts text[]:=ARRAY['version','action','reason','actor_identity_id','request_id','request_sha256','at'];
 BEGIN
  IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN RAISE EXCEPTION 'Grant tenant mismatch' USING ERRCODE='42501'; END IF;
  IF current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN NEW; END IF;
  actor_role:=coalesce(public.wimblo_crm_customization_role(actor),'');
  IF actor_role NOT IN ('owner','admin','staff')
    OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='grants' AND state='enabled' FOR SHARE) THEN
   RAISE EXCEPTION 'Grant records require a writing role and the grants module' USING ERRCODE='42501';
  END IF;
  IF NEW.actor_identity_id IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Grant actor mismatch' USING ERRCODE='42501'; END IF;
  SELECT stage INTO grant_stage FROM public.grant_applications WHERE tenant_id=NEW.tenant_id AND grant_id=NEW.grant_id FOR UPDATE;

  IF TG_TABLE_NAME='grant_outcomes' THEN
   IF grant_stage IS NULL OR grant_stage NOT IN ('preparing','submitted','awarded') THEN
    RAISE EXCEPTION 'Outcomes change only while a grant is in preparation, submitted or awarded' USING ERRCODE='23514',CONSTRAINT='grant_outcome_conflict';
   END IF;
   IF NEW.action='retire' AND actor_role NOT IN ('owner','admin') THEN RAISE EXCEPTION 'Only an owner or admin retires an outcome' USING ERRCODE='42501'; END IF;
   SELECT * INTO prior FROM public.grant_outcomes WHERE tenant_id=NEW.tenant_id AND outcome_id=NEW.outcome_id ORDER BY version DESC LIMIT 1;
   IF NEW.version<>coalesce(prior.version,0)+1 THEN RAISE EXCEPTION 'The outcome changed' USING ERRCODE='23514',CONSTRAINT='grant_outcome_conflict'; END IF;
   IF NEW.version>1 AND (prior.action='retire' OR NEW.grant_id<>prior.grant_id OR NEW.unit_kind<>prior.unit_kind
     OR (NEW.action='retire' AND (to_jsonb(NEW)-entry_facts) IS DISTINCT FROM (to_jsonb(prior)-entry_facts))) THEN
    RAISE EXCEPTION 'This outcome cannot change that way' USING ERRCODE='23514',CONSTRAINT='grant_outcome_conflict';
   END IF;
   RETURN NEW;
  END IF;

  -- Rejecting or withdrawing stays possible once the award has ended, so a pending result is never stuck.
  IF NEW.action IN ('submit','accept') AND grant_stage IS DISTINCT FROM 'awarded' THEN RAISE EXCEPTION 'Outcome results need an awarded grant' USING ERRCODE='23514',CONSTRAINT='grant_outcome_conflict'; END IF;
  SELECT * INTO prior FROM public.grant_outcome_results WHERE tenant_id=NEW.tenant_id AND result_id=NEW.result_id ORDER BY version DESC LIMIT 1;
  IF NEW.version<>coalesce(prior.version,0)+1 THEN RAISE EXCEPTION 'The result changed' USING ERRCODE='23514',CONSTRAINT='grant_outcome_conflict'; END IF;
  IF NEW.action='submit' THEN
   SELECT version,action,unit_kind INTO outcome FROM public.grant_outcomes
    WHERE tenant_id=NEW.tenant_id AND grant_id=NEW.grant_id AND outcome_id=NEW.outcome_id ORDER BY version DESC LIMIT 1;
   IF outcome.version IS DISTINCT FROM NEW.outcome_version OR outcome.action='retire' THEN
    RAISE EXCEPTION 'A result is measured against the current outcome' USING ERRCODE='23514',CONSTRAINT='grant_outcome_conflict';
   END IF;
   IF (outcome.unit_kind<>'score' AND NEW.value<0) OR (outcome.unit_kind='percent' AND NEW.value>100) OR NEW.period_end>(now() AT TIME ZONE 'UTC')::date THEN
    RAISE EXCEPTION 'The result value or period is not possible' USING ERRCODE='23514',CONSTRAINT='grant_outcome_conflict';
   END IF;
   IF EXISTS(SELECT 1 FROM public.grant_outcome_results r WHERE r.tenant_id=NEW.tenant_id AND r.outcome_id=NEW.outcome_id
     AND r.period_start<=NEW.period_end AND r.period_end>=NEW.period_start AND ${live('r',"'submit','accept'")}) THEN
    RAISE EXCEPTION 'Another result already covers part of this period' USING ERRCODE='23514',CONSTRAINT='grant_outcome_conflict';
   END IF;
  ELSE
   IF (to_jsonb(NEW)-entry_facts) IS DISTINCT FROM (to_jsonb(prior)-entry_facts)
     OR NOT (prior.action='submit' OR (prior.action='accept' AND NEW.action='withdraw')) THEN
    RAISE EXCEPTION 'A review keeps the submitted result as it is' USING ERRCODE='23514',CONSTRAINT='grant_outcome_conflict';
   END IF;
   SELECT actor_identity_id INTO submitter FROM public.grant_outcome_results WHERE tenant_id=NEW.tenant_id AND result_id=NEW.result_id AND version=1;
   IF (NEW.action IN ('accept','reject') AND (actor_role NOT IN ('owner','admin') OR actor=submitter))
     OR (NEW.action='withdraw' AND prior.action='submit' AND actor<>submitter)
     OR (NEW.action='withdraw' AND prior.action='accept' AND actor_role NOT IN ('owner','admin')) THEN
    RAISE EXCEPTION 'Another owner or admin reviews a result' USING ERRCODE='42501';
   END IF;
  END IF;
  -- Only an upload that passed the scanner has a grant_evidence_files row.
  IF NEW.action IN ('submit','accept') THEN
   PERFORM 1 FROM public.grant_documents d
     JOIN public.grant_evidence_files f ON f.tenant_id=d.tenant_id AND f.grant_id=d.grant_id AND f.document_id=d.document_id
      AND f.object_id=d.object_id AND f.object_revision=d.object_revision AND f.sha256=d.sha256
     JOIN public.object_metadata o ON o.tenant_id=d.tenant_id AND o.object_id=d.object_id AND o.revision=d.object_revision AND o.sha256=d.sha256
    WHERE d.tenant_id=NEW.tenant_id AND d.grant_id=NEW.grant_id AND d.document_id=NEW.document_id AND d.source='object'
     AND d.archived_at IS NULL AND o.state='active' AND (d.visibility='staff' OR actor_role IN ('owner','admin'))
    FOR SHARE OF d,o;
   IF NOT FOUND THEN RAISE EXCEPTION 'A result needs current, scanned evidence stored on this grant' USING ERRCODE='23514',CONSTRAINT='grant_outcome_conflict'; END IF;
  END IF;
  RETURN NEW;
 END $fn$`;

const evidenceGuard=`CREATE FUNCTION public.wimblo_grants_evidence_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 BEGIN
  IF EXISTS(SELECT 1 FROM public.grant_expenditures e WHERE e.tenant_id=NEW.tenant_id AND e.grant_id=NEW.grant_id AND e.document_id=NEW.document_id
    AND NOT EXISTS(SELECT 1 FROM public.grant_expenditures r WHERE r.tenant_id=e.tenant_id AND r.reverses_id=e.expenditure_id)) THEN
   RAISE EXCEPTION 'This document supports recorded spending' USING ERRCODE='23514',CONSTRAINT='grant_spending_document';
  END IF;
  IF EXISTS(SELECT 1 FROM public.grant_outcome_results r WHERE r.tenant_id=NEW.tenant_id AND r.grant_id=NEW.grant_id AND r.document_id=NEW.document_id
    AND ${live('r',"'submit','accept'")}) THEN
   RAISE EXCEPTION 'This document is the evidence of an outcome result' USING ERRCODE='23514',CONSTRAINT='grant_outcome_conflict';
  END IF;
  RETURN NEW;
 END $fn$`;

// Amending or rescinding an award may not leave more spent than awarded, a standing entry outside the award period, or accepted results without an award.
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
  IF OLD.stage='awarded' AND NEW.stage='submitted' AND EXISTS(SELECT 1 FROM public.grant_outcome_results r WHERE r.tenant_id=NEW.tenant_id AND r.grant_id=NEW.grant_id
    AND ${live('r',"'accept'")}) THEN
   RAISE EXCEPTION 'Accepted outcome results keep this award in place' USING ERRCODE='23514',CONSTRAINT='grant_outcome_conflict';
  END IF;
  RETURN NEW;
 END $fn$`;

// The award and document triggers run with the caller's rights, and the role grants are applied after this migration commits.
// Until then the running build still amends awards and archives documents, so its role may already read what those triggers read.
const triggerReads=`DO $ddl$
 DECLARE recipient name;
 BEGIN
  FOR recipient IN SELECT r.rolname FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) acl JOIN pg_roles r ON r.oid=acl.grantee
    WHERE c.oid='grant_applications'::regclass AND acl.privilege_type='SELECT' AND acl.grantee<>c.relowner LOOP
   EXECUTE format('GRANT SELECT ON grant_expenditures, grant_outcome_results TO %I',recipient);
  END LOOP;
 END $ddl$`;

const NAMES=['grant_expenditures','grant_outcomes','grant_outcome_results'];

export const grantSpendingMigrations=migration=>[
 migration(104,'grant-spending-outcomes',[
  driftCheck('grant spending'),
  ...tables,
  `CREATE INDEX grant_expenditures_grant ON grant_expenditures(tenant_id,grant_id,spent_on)`,
  `CREATE INDEX grant_outcomes_grant ON grant_outcomes(tenant_id,grant_id,outcome_id)`,
  `CREATE INDEX grant_outcome_results_outcome ON grant_outcome_results(tenant_id,grant_id,outcome_id,period_start)`,
  `CREATE INDEX grant_outcome_results_document ON grant_outcome_results(tenant_id,document_id)`,
  guard,
  outcomeGuard,
  evidenceGuard,
  floor,
  ...NAMES.flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
   `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
   `CREATE TRIGGER crm_merge_reference_guard BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_merge_reference_guard()`
  ]),
  ...NAMES.map(table=>`CREATE TRIGGER ${table}_append_only BEFORE UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION wimblo_grants_append_only()`),
  ...NAMES.map(table=>`CREATE TRIGGER ${table}_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION wimblo_grants_append_only()`),
  `CREATE TRIGGER grant_expenditures_guard BEFORE INSERT ON grant_expenditures FOR EACH ROW EXECUTE FUNCTION public.wimblo_grants_spending_guard()`,
  ...['grant_outcomes','grant_outcome_results'].map(table=>`CREATE TRIGGER ${table}_guard BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_grants_outcome_guard()`),
  `CREATE TRIGGER grant_documents_evidence BEFORE UPDATE ON grant_documents FOR EACH ROW WHEN (OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL)
    EXECUTE FUNCTION public.wimblo_grants_evidence_guard()`,
  `CREATE TRIGGER grant_applications_spending_floor BEFORE UPDATE ON grant_applications FOR EACH ROW EXECUTE FUNCTION public.wimblo_grants_spending_floor()`,
  `ALTER TABLE grant_events DROP CONSTRAINT grant_events_target_type_check, ADD CONSTRAINT grant_events_target_type_check
    CHECK (target_type IN ('application','milestone','document','gift_link','expenditure','outcome','result'))`,
  patchFunction('public.wimblo_crm_merge_reference_guard()',"'grant_documents','grant_milestones','grant_gift_links','grant_events'",
   "'grant_documents','grant_milestones','grant_gift_links','grant_events','grant_expenditures','grant_outcomes','grant_outcome_results'"),
  'REVOKE ALL ON FUNCTION public.wimblo_grants_spending_guard(),public.wimblo_grants_spending_floor(),public.wimblo_grants_outcome_guard(),public.wimblo_grants_evidence_guard() FROM PUBLIC',
  triggerReads,
  repin(104)
 ])
];
