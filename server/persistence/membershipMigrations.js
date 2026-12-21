// Ordered program membership upgrades. Keep the statements stable across releases.
export function membershipMigrations(migration){
 return [
 migration(63,'membership-terms',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing membership-terms' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE membership_requests(
    tenant_id uuid NOT NULL,
    request_id uuid NOT NULL,
    actor_identity_id uuid NOT NULL,
    request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
    result jsonb NOT NULL CHECK (jsonb_typeof(result)='object' AND octet_length(result::text)<=2048
      AND result @> jsonb_build_object('requestId',request_id,'replayed',false)),
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,request_id),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
   )`,
  `CREATE TABLE membership_plans(
    tenant_id uuid NOT NULL,
    plan_id uuid NOT NULL,
    version integer NOT NULL CHECK (version>=1),
    name text NOT NULL CHECK (name=btrim(name,U&' \\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\202F\\205F\\3000') AND char_length(name) BETWEEN 1 AND 120
      AND name !~ U&'[[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'),
    description text NOT NULL CHECK (description=btrim(description,U&' \\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\202F\\205F\\3000') AND char_length(description) BETWEEN 0 AND 500
      AND description !~ U&'[[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'),
    active boolean NOT NULL,
    PRIMARY KEY (tenant_id,plan_id,version),
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES membership_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
   )`,
  `CREATE INDEX membership_plan_names ON membership_plans(tenant_id,lower(name),plan_id,version) WHERE active`,
  `CREATE TABLE membership_terms(
    tenant_id uuid NOT NULL,
    enrollment_id uuid NOT NULL,
    version integer NOT NULL CHECK (version>=1),
    action text NOT NULL CHECK (action IN ('enroll','renew','cancel')),
    plan_id uuid NOT NULL,
    plan_version integer NOT NULL,
    party_id uuid NOT NULL,
    party_version integer NOT NULL CHECK (party_version>=1),
    starts_on date NOT NULL,
    ends_on date NOT NULL,
    reason text NOT NULL CHECK (reason=btrim(reason,U&' \\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\202F\\205F\\3000') AND char_length(reason) BETWEEN 3 AND 500
      AND reason !~ U&'[[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'),
    PRIMARY KEY (tenant_id,enrollment_id,version),
    CHECK (starts_on>=date '0001-01-01' AND starts_on<=ends_on AND ends_on<=date '9999-12-31'),
    FOREIGN KEY (tenant_id,plan_id,plan_version) REFERENCES membership_plans(tenant_id,plan_id,version),
    FOREIGN KEY (tenant_id,party_id) REFERENCES parties(tenant_id,party_id),
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES membership_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
   )`,
  `CREATE INDEX membership_term_coverage ON membership_terms(tenant_id,party_id,plan_id,enrollment_id,version DESC)`,
  `CREATE FUNCTION public.wimblo_crm_membership_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    actor_role text; prior record; receipt jsonb; plan record; party record;
    event_day date; first_day date; access_end date;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Program membership history is immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Program membership tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF TG_WHEN='AFTER' THEN
     IF TG_TABLE_NAME='membership_requests' THEN
      IF NOT EXISTS(SELECT 1 FROM public.membership_plans p WHERE p.tenant_id=NEW.tenant_id AND p.request_id=NEW.request_id)
        AND NOT EXISTS(SELECT 1 FROM public.membership_terms t WHERE t.tenant_id=NEW.tenant_id AND t.request_id=NEW.request_id) THEN
       RAISE EXCEPTION 'Program membership receipt requires its history' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
      END IF;
      RETURN NULL;
     END IF;
     receipt:=jsonb_build_object('requestId',NEW.request_id,'version',NEW.version,'replayed',false);
     IF TG_TABLE_NAME='membership_plans' THEN
      receipt:=receipt||jsonb_build_object('planId',NEW.plan_id,'active',NEW.active);
     ELSE
      receipt:=receipt||jsonb_build_object('enrollmentId',NEW.enrollment_id,'action',NEW.action);
     END IF;
     IF NOT EXISTS(SELECT 1 FROM public.membership_requests q WHERE q.tenant_id=NEW.tenant_id AND q.request_id=NEW.request_id
       AND q.actor_identity_id=NEW.actor_identity_id AND q.at=NEW.at AND q.result=receipt) THEN
      RAISE EXCEPTION 'Program membership history requires its matching receipt' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
     END IF;
     IF NOT restoring THEN RETURN NULL; END IF;
    ELSIF restoring THEN
     -- Validate unordered revisions only once the complete archive is loaded.
     RETURN NEW;
    ELSE
     actor_role:=coalesce(public.wimblo_crm_customization_role(actor),'');
     IF actor IS DISTINCT FROM NEW.actor_identity_id OR actor_role NOT IN ('owner','admin','staff')
       OR (TG_TABLE_NAME='membership_plans' AND actor_role='staff')
       OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='membership' AND state='enabled' FOR SHARE) THEN
      RAISE EXCEPTION 'Program membership requires current authorized access' USING ERRCODE='42501';
     END IF;
     IF date_trunc('milliseconds',NEW.at) IS DISTINCT FROM date_trunc('milliseconds',transaction_timestamp()) THEN
      RAISE EXCEPTION 'Use the current transaction time for membership changes' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
     END IF;
     IF TG_TABLE_NAME='membership_requests' THEN RETURN NEW; END IF;
    END IF;

    IF TG_TABLE_NAME='membership_plans' THEN
     SELECT p.* INTO prior FROM public.membership_plans p WHERE p.tenant_id=NEW.tenant_id AND p.plan_id=NEW.plan_id
      AND (NOT restoring OR p.version<NEW.version) ORDER BY p.version DESC LIMIT 1;
     IF NEW.version<>coalesce(prior.version,0)+1 OR (NEW.version=1 AND NOT NEW.active)
       OR (NEW.name,NEW.description,NEW.active) IS NOT DISTINCT FROM (prior.name,prior.description,prior.active) THEN
      RAISE EXCEPTION 'Invalid membership plan revision' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
     END IF;
     IF NEW.active AND NOT EXISTS(SELECT 1 FROM public.membership_plans p WHERE p.tenant_id=NEW.tenant_id
       AND p.plan_id=NEW.plan_id AND p.version>NEW.version) AND EXISTS(
      SELECT 1 FROM public.membership_plans p WHERE p.tenant_id=NEW.tenant_id AND p.plan_id<>NEW.plan_id
       AND p.active AND lower(p.name)=lower(NEW.name) AND NOT EXISTS(
        SELECT 1 FROM public.membership_plans n WHERE n.tenant_id=p.tenant_id AND n.plan_id=p.plan_id AND n.version>p.version)) THEN
      RAISE EXCEPTION 'An active membership plan already uses this name' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
     END IF;
     RETURN NEW;
    END IF;

    event_day:=(NEW.at AT TIME ZONE 'UTC')::date;
    SELECT t.* INTO prior FROM public.membership_terms t WHERE t.tenant_id=NEW.tenant_id AND t.enrollment_id=NEW.enrollment_id
      AND (NOT restoring OR t.version<NEW.version) ORDER BY t.version DESC LIMIT 1;
    IF NEW.version<>coalesce(prior.version,0)+1 OR (NEW.action='enroll')<>(NEW.version=1)
      OR prior.action='cancel' OR prior.plan_id<>NEW.plan_id OR prior.party_id<>NEW.party_id
      OR (prior.at AT TIME ZONE 'UTC')::date>event_day
      OR (NEW.action='renew' AND (NEW.starts_on<>prior.ends_on+1 OR event_day>prior.ends_on+1
        OR NEW.plan_version<prior.plan_version OR NEW.party_version<prior.party_version))
      OR (NEW.action='cancel' AND (event_day>prior.ends_on OR
        (NEW.starts_on,NEW.ends_on,NEW.plan_version,NEW.party_version) IS DISTINCT FROM
        (prior.starts_on,prior.ends_on,prior.plan_version,prior.party_version))) THEN
     RAISE EXCEPTION 'Invalid membership term transition' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
    END IF;

    -- Cancellation preserves the exact original term, even if the plan
    -- was retired or the member has since become inactive.
    SELECT p.* INTO plan FROM public.membership_plans p WHERE p.tenant_id=NEW.tenant_id AND p.plan_id=NEW.plan_id
     AND (NOT (restoring OR NEW.action='cancel') OR p.version=NEW.plan_version) ORDER BY p.version DESC LIMIT 1;
    SELECT p.version,p.status,p.import_retired_at,((p.party_type='person' AND NOT person.is_deceased)
      OR (p.party_type='organization' AND org.party_id IS NOT NULL)) AS available INTO party
     FROM public.parties p LEFT JOIN public.people person USING(tenant_id,party_id)
     LEFT JOIN public.organizations org USING(tenant_id,party_id)
     WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id FOR SHARE OF p;
    IF plan.version IS DISTINCT FROM NEW.plan_version OR plan.active IS DISTINCT FROM true
       OR party.version IS NULL OR party.version<NEW.party_version OR party.status='merged' OR party.import_retired_at IS NOT NULL
       OR (NOT restoring AND NEW.action<>'cancel' AND (party.version<>NEW.party_version
         OR party.status<>'active' OR party.available IS DISTINCT FROM true)) THEN
     RAISE EXCEPTION 'Membership requires its eligible party and plan revision' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
    END IF;
    IF restoring AND EXISTS(SELECT 1 FROM public.membership_terms t WHERE t.tenant_id=NEW.tenant_id
      AND t.enrollment_id=NEW.enrollment_id AND t.version>NEW.version) THEN RETURN NEW; END IF;

    -- Contiguous terms form one interval. The cancellation day is excluded.
    -- Cancelling a scheduled enrollment may leave no covered days at all.
    first_day:=NEW.starts_on;
    IF NEW.version>1 THEN
     SELECT t.starts_on INTO first_day FROM public.membership_terms t WHERE t.tenant_id=NEW.tenant_id
      AND t.enrollment_id=NEW.enrollment_id AND t.version=1;
    END IF;
    access_end:=CASE WHEN NEW.action='cancel' THEN event_day ELSE NEW.ends_on+1 END;
    IF first_day<access_end AND EXISTS(
     WITH heads AS (
      SELECT DISTINCT ON (t.enrollment_id) t.enrollment_id,
        CASE WHEN t.action='cancel' THEN (t.at AT TIME ZONE 'UTC')::date ELSE t.ends_on+1 END AS until_day
       FROM public.membership_terms t WHERE t.tenant_id=NEW.tenant_id AND t.plan_id=NEW.plan_id
        AND t.party_id=NEW.party_id AND t.enrollment_id<>NEW.enrollment_id
       ORDER BY t.enrollment_id,t.version DESC
     )
     SELECT 1 FROM heads h JOIN public.membership_terms f ON f.tenant_id=NEW.tenant_id
      AND f.enrollment_id=h.enrollment_id AND f.version=1
     WHERE f.starts_on<h.until_day AND first_day<h.until_day AND f.starts_on<access_end
    ) THEN
     RAISE EXCEPTION 'Membership coverage overlaps another enrollment' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
  ...['membership_requests','membership_plans','membership_terms'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
   `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
   `CREATE TRIGGER membership_guard BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_membership_guard()`,
   `CREATE TRIGGER membership_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_membership_guard()`,
   `CREATE CONSTRAINT TRIGGER membership_receipt AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED
     FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_membership_guard()`
  ]),
  `CREATE OR REPLACE FUNCTION wimblo_crm_merge_review(p_source uuid,p_target uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   DECLARE review jsonb;
   BEGIN
    review:=public.wimblo_crm_merge_review_v31(p_source,p_target);
    IF EXISTS(SELECT 1 FROM public.event_registrations WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
       OR EXISTS(SELECT 1 FROM public.event_sponsorships WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
       OR EXISTS(SELECT 1 FROM public.volunteer_signups WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
       OR EXISTS(SELECT 1 FROM public.volunteer_self_access WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
       OR EXISTS(SELECT 1 FROM public.membership_terms WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
       OR EXISTS(SELECT 1 FROM public.crm_party_profiles WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
       OR EXISTS(SELECT 1 FROM public.fundraising_recognition_events WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target) AND action='grant') THEN
     RETURN review||jsonb_build_object('eligible',false);
    END IF;
    RETURN review;
   END $fn$`,
  `CREATE OR REPLACE FUNCTION wimblo_crm_import_assert_party_reversible(requested_tenant uuid,requested_party uuid) RETURNS void
   LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $fn$
    DECLARE parent_status text; retired_at timestamptz;
    BEGIN
     IF current_setting('transaction_isolation')<>'read committed' THEN
      RAISE EXCEPTION 'Import retirement requires read committed isolation' USING ERRCODE='23514';
     END IF;
     SELECT status,import_retired_at INTO parent_status,retired_at FROM parties
      WHERE tenant_id=requested_tenant AND party_id=requested_party FOR UPDATE;
     IF NOT FOUND OR parent_status<>'active' OR retired_at IS NOT NULL THEN
      RAISE EXCEPTION 'Import retirement requires an active party' USING ERRCODE='23514';
     END IF;
     IF EXISTS (SELECT 1 FROM relationships WHERE tenant_id=requested_tenant AND (from_party_id=requested_party OR to_party_id=requested_party))
      OR EXISTS (SELECT 1 FROM crm_subjects s WHERE s.tenant_id=requested_tenant AND s.party_id=requested_party AND s.owner_identity_id IS NOT NULL)
      ${['contact_points','leads','opportunities','fundraising_pledges','fundraising_gifts','fundraising_recognition_events','fundraising_receipts','fundraising_annual_receipts','crm_party_profiles'].map(table=>
        `OR EXISTS (SELECT 1 FROM ${table} WHERE tenant_id=requested_tenant AND party_id=requested_party)`).join('\n      ')}
      ${['crm_activities','crm_tasks','crm_task_events','crm_notes','crm_note_revisions','crm_attachment_links','crm_ownership_events','crm_documents','crm_document_scans'].map(table=>
        `OR EXISTS (SELECT 1 FROM ${table} d JOIN crm_subjects s USING (tenant_id,subject_id) WHERE d.tenant_id=requested_tenant AND s.party_id=requested_party)`).join('\n      ')}
      OR EXISTS (SELECT 1 FROM public.event_registrations WHERE tenant_id=requested_tenant AND party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.event_sponsorships WHERE tenant_id=requested_tenant AND party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.volunteer_signups WHERE tenant_id=requested_tenant AND party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.volunteer_self_access WHERE tenant_id=requested_tenant AND party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.membership_terms WHERE tenant_id=requested_tenant AND party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.grant_applications WHERE tenant_id=requested_tenant AND funder_party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.crm_party_merges WHERE tenant_id=requested_tenant AND (source_party_id=requested_party OR target_party_id=requested_party))
      OR EXISTS (SELECT 1 FROM public.crm_saved_reports WHERE tenant_id=requested_tenant AND strpos(lower(definition::text),requested_party::text)>0)
      OR EXISTS (SELECT 1 FROM wimblo_platform.durable_jobs WHERE tenant_id=requested_tenant AND strpos(lower(payload::text),requested_party::text)>0)
      OR (SELECT count(*) FROM public.crm_import_source_mappings WHERE tenant_id=requested_tenant AND party_subject_id=requested_party)<>1
     THEN
      RAISE EXCEPTION 'Import retirement refused: party has dependent records or ownership history' USING ERRCODE='23514';
     END IF;
    END
   $fn$`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=63 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(64,'membership-self',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing membership-self' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE membership_access_events(
    tenant_id uuid NOT NULL,
    enrollment_id uuid NOT NULL,
    identity_id uuid NOT NULL,
    version integer NOT NULL CHECK (version>=1),
    membership_version integer NOT NULL CHECK (membership_version>=1),
    term_version integer NOT NULL,
    assigned boolean NOT NULL,
    reason text NOT NULL CHECK (reason=btrim(reason,U&' \\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\202F\\205F\\3000') AND char_length(reason) BETWEEN 3 AND 500
      AND reason !~ U&'[[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'),
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
    PRIMARY KEY (tenant_id,enrollment_id,identity_id,version),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,enrollment_id,term_version) REFERENCES membership_terms(tenant_id,enrollment_id,version),
    FOREIGN KEY (tenant_id,identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES membership_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
   )`,
  `CREATE INDEX membership_helper_grants ON membership_access_events(tenant_id,identity_id,enrollment_id,version DESC)`,
  `CREATE TABLE membership_renewal_requests(
    tenant_id uuid NOT NULL,
    enrollment_id uuid NOT NULL,
    identity_id uuid NOT NULL,
    assignment_version integer NOT NULL,
    term_version integer NOT NULL,
    version integer NOT NULL CHECK (version>=1),
    requested boolean NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
    PRIMARY KEY (tenant_id,enrollment_id,identity_id,assignment_version,term_version,version),
    FOREIGN KEY (tenant_id,enrollment_id,identity_id,assignment_version)
      REFERENCES membership_access_events(tenant_id,enrollment_id,identity_id,version),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,enrollment_id,term_version) REFERENCES membership_terms(tenant_id,enrollment_id,version),
    FOREIGN KEY (tenant_id,identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES membership_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
   )`,
  // Expose only an existing assignment's current helper revision. A temporary
  // suspension cannot authorize access, but the administrator can still revoke.
  `CREATE FUNCTION public.wimblo_crm_membership_assigned_version(p_enrollment uuid,p_identity uuid) RETURNS integer
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   DECLARE
    tenant uuid:=public.wimblo_current_tenant();
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    assigned_version integer;
   BEGIN
    IF coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin') OR NOT EXISTS(
       SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=tenant AND module_key='membership'
        AND state IN ('enabled','suspended','retiring') FOR SHARE) THEN RETURN NULL; END IF;
    SELECT m.version INTO assigned_version FROM wimblo_platform.memberships m
     JOIN public.membership_access_events a ON a.tenant_id=m.tenant_id AND a.identity_id=m.identity_id
     WHERE m.tenant_id=tenant AND m.identity_id=p_identity AND m.role='helper'
       AND a.enrollment_id=p_enrollment AND a.membership_version=m.version AND a.assigned
       AND NOT EXISTS(SELECT 1 FROM public.membership_access_events n WHERE n.tenant_id=tenant AND n.enrollment_id=p_enrollment
          AND n.identity_id=p_identity AND n.version>a.version) FOR SHARE OF m;
    RETURN assigned_version;
   END $fn$`,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_membership_assigned_version(uuid,uuid) FROM PUBLIC`,
  // Recheck the complete ledger, including unordered archive rows. Compare
  // persisted helper revisions even when a temporary gate hides either grant.
  `CREATE FUNCTION public.wimblo_crm_membership_exclusivity_guard() RETURNS trigger
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   DECLARE member_party uuid;
   BEGIN
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Membership access tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF NOT NEW.assigned OR EXISTS(SELECT 1 FROM public.membership_access_events n WHERE n.tenant_id=NEW.tenant_id
       AND n.enrollment_id=NEW.enrollment_id AND n.identity_id=NEW.identity_id AND n.version>NEW.version)
      OR NOT EXISTS(SELECT 1 FROM wimblo_platform.memberships m WHERE m.tenant_id=NEW.tenant_id AND m.identity_id=NEW.identity_id
       AND m.role='helper' AND m.version=NEW.membership_version FOR SHARE) THEN RETURN NULL; END IF;
    SELECT t.party_id INTO member_party FROM public.membership_terms t WHERE t.tenant_id=NEW.tenant_id
      AND t.enrollment_id=NEW.enrollment_id AND t.version=NEW.term_version;
    IF EXISTS(SELECT 1 FROM public.membership_access_events a
       JOIN public.membership_terms t ON t.tenant_id=a.tenant_id AND t.enrollment_id=a.enrollment_id AND t.version=a.term_version
       JOIN wimblo_platform.memberships other_member ON other_member.tenant_id=a.tenant_id AND other_member.identity_id=a.identity_id
       WHERE a.tenant_id=NEW.tenant_id AND a.assigned AND other_member.role='helper' AND other_member.version=a.membership_version
        AND ((a.enrollment_id=NEW.enrollment_id AND a.identity_id<>NEW.identity_id)
          OR (a.identity_id=NEW.identity_id AND t.party_id<>member_party))
        AND NOT EXISTS(SELECT 1 FROM public.membership_access_events n WHERE n.tenant_id=a.tenant_id
          AND n.enrollment_id=a.enrollment_id AND n.identity_id=a.identity_id AND n.version>a.version) FOR SHARE OF other_member) THEN
     RAISE EXCEPTION 'Revoke the prior membership assignment first' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
    END IF;
    RETURN NULL;
   END $fn$`,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_membership_exclusivity_guard() FROM PUBLIC`,
  `CREATE CONSTRAINT TRIGGER membership_exclusivity AFTER INSERT ON membership_access_events DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_membership_exclusivity_guard()`,
  `CREATE FUNCTION public.wimblo_crm_membership_self_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    prior record; term record; assignment record; writer uuid; receipt jsonb;
    event_day date; require_active boolean; helper_version integer;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Membership access history is immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Membership access tenant mismatch' USING ERRCODE='42501';
    END IF;

    -- Keep the administrative receipt rules intact. A helper can record a
    -- receipt only for a personal request already validated in this transaction.
    IF TG_TABLE_NAME='membership_requests' THEN
     IF TG_WHEN='AFTER' THEN
      IF NOT EXISTS(SELECT 1 FROM public.membership_plans p WHERE p.tenant_id=NEW.tenant_id AND p.request_id=NEW.request_id)
       AND NOT EXISTS(SELECT 1 FROM public.membership_terms t WHERE t.tenant_id=NEW.tenant_id AND t.request_id=NEW.request_id)
       AND NOT EXISTS(SELECT 1 FROM public.membership_access_events a WHERE a.tenant_id=NEW.tenant_id AND a.request_id=NEW.request_id)
       AND NOT EXISTS(SELECT 1 FROM public.membership_renewal_requests r WHERE r.tenant_id=NEW.tenant_id AND r.request_id=NEW.request_id) THEN
       RAISE EXCEPTION 'Program membership receipt requires its history' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
      END IF;
      RETURN NULL;
     END IF;
     IF restoring THEN RETURN NEW; END IF;
     IF actor IS DISTINCT FROM NEW.actor_identity_id OR (coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin','staff')
       AND (public.wimblo_crm_event_helper_version(actor) IS NULL OR NOT EXISTS(
        SELECT 1 FROM public.membership_renewal_requests r WHERE r.tenant_id=NEW.tenant_id
         AND r.request_id=NEW.request_id AND r.identity_id=actor))) THEN
      RAISE EXCEPTION 'Program membership receipt is unauthorized' USING ERRCODE='42501';
     END IF;
    ELSIF TG_WHEN='AFTER' THEN
     receipt:=jsonb_build_object('requestId',NEW.request_id,'enrollmentId',NEW.enrollment_id,'replayed',false);
     IF TG_TABLE_NAME='membership_access_events' THEN
      writer:=NEW.actor_identity_id;
      receipt:=receipt||jsonb_build_object('identityId',NEW.identity_id,'assigned',NEW.assigned,'version',NEW.version);
      IF restoring AND NOT EXISTS(SELECT 1 FROM wimblo_platform.memberships m WHERE m.tenant_id=NEW.tenant_id
        AND m.identity_id=NEW.identity_id AND m.version>=NEW.membership_version FOR SHARE) THEN
       RAISE EXCEPTION 'Restore the matching helper membership before program access' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
      END IF;
     ELSE
      writer:=NEW.identity_id;
      receipt:=receipt||jsonb_build_object('requested',NEW.requested,'requestVersion',NEW.version);
     END IF;
     IF NOT EXISTS(SELECT 1 FROM public.membership_requests q WHERE q.tenant_id=NEW.tenant_id AND q.request_id=NEW.request_id
       AND q.actor_identity_id=writer AND q.at=NEW.at AND q.result=receipt) THEN
      RAISE EXCEPTION 'Member access requires its matching receipt' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
     END IF;
     IF NOT restoring THEN RETURN NULL; END IF;
    ELSIF restoring THEN RETURN NEW;
    END IF;

    IF NOT restoring THEN
     IF NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='membership' AND state='enabled' FOR SHARE) THEN
      RAISE EXCEPTION 'Program membership is unavailable' USING ERRCODE='42501';
     END IF;
     IF date_trunc('milliseconds',NEW.at) IS DISTINCT FROM date_trunc('milliseconds',transaction_timestamp()) THEN
      RAISE EXCEPTION 'Use the current transaction time for membership changes' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
     END IF;
     IF TG_TABLE_NAME='membership_requests' THEN RETURN NEW; END IF;
     helper_version:=public.wimblo_crm_event_helper_version(NEW.identity_id);
     IF TG_TABLE_NAME='membership_access_events' THEN
      IF NOT NEW.assigned THEN
       helper_version:=public.wimblo_crm_membership_assigned_version(NEW.enrollment_id,NEW.identity_id);
      END IF;
      IF actor IS DISTINCT FROM NEW.actor_identity_id OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
        OR helper_version IS DISTINCT FROM NEW.membership_version THEN
       RAISE EXCEPTION 'Administrator and current helper required' USING ERRCODE='42501';
      END IF;
     ELSIF actor IS DISTINCT FROM NEW.identity_id OR helper_version IS NULL THEN
      RAISE EXCEPTION 'Current member helper required' USING ERRCODE='42501';
     END IF;
    END IF;

    event_day:=(NEW.at AT TIME ZONE 'UTC')::date;
    require_active:=true;
    IF TG_TABLE_NAME='membership_access_events' THEN require_active:=NEW.assigned; END IF;
    SELECT t.*,first_term.starts_on AS effective_start INTO term FROM public.membership_terms t
     JOIN public.membership_terms first_term ON first_term.tenant_id=t.tenant_id AND first_term.enrollment_id=t.enrollment_id AND first_term.version=1
     WHERE t.tenant_id=NEW.tenant_id AND t.enrollment_id=NEW.enrollment_id AND t.version=NEW.term_version;
    IF term.version IS NULL OR term.at>NEW.at OR EXISTS(SELECT 1 FROM public.membership_terms t WHERE t.tenant_id=NEW.tenant_id
       AND t.enrollment_id=NEW.enrollment_id AND t.version>NEW.term_version AND (NOT restoring OR t.at<NEW.at))
      OR (require_active AND (term.action='cancel' OR event_day NOT BETWEEN term.effective_start AND term.ends_on)) THEN
     RAISE EXCEPTION 'Membership term has changed or is not active' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
    END IF;
    PERFORM 1 FROM public.parties p JOIN public.people person USING(tenant_id,party_id)
     WHERE p.tenant_id=NEW.tenant_id AND p.party_id=term.party_id AND p.party_type='person'
      AND p.status<>'merged' AND p.import_retired_at IS NULL AND (restoring OR NOT require_active OR (p.status='active' AND NOT person.is_deceased))
     FOR SHARE OF p,person;
    IF NOT FOUND THEN
     RAISE EXCEPTION 'Personal membership requires an eligible person' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
    END IF;

    IF TG_TABLE_NAME='membership_access_events' THEN
     SELECT a.* INTO prior FROM public.membership_access_events a WHERE a.tenant_id=NEW.tenant_id AND a.enrollment_id=NEW.enrollment_id
       AND a.identity_id=NEW.identity_id AND (NOT restoring OR a.version<NEW.version) ORDER BY a.version DESC LIMIT 1;
     IF NEW.version<>coalesce(prior.version,0)+1 OR NEW.membership_version<prior.membership_version
       OR NEW.term_version<prior.term_version OR NEW.at<prior.at
       OR NEW.assigned=coalesce(prior.assigned AND prior.membership_version=NEW.membership_version,false) THEN
      RAISE EXCEPTION 'Membership assignment has changed' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
     END IF;
     -- A person may have several plans. Changing people requires explicit
     -- revocation, including an expired or cancelled enrollment.
     IF NEW.assigned AND NOT restoring AND EXISTS(
       SELECT 1 FROM public.membership_access_events a JOIN public.membership_terms t ON t.tenant_id=a.tenant_id
        AND t.enrollment_id=a.enrollment_id AND t.version=a.term_version
       WHERE a.tenant_id=NEW.tenant_id AND a.assigned
        AND ((a.enrollment_id=NEW.enrollment_id AND a.identity_id<>NEW.identity_id)
          OR (a.identity_id=NEW.identity_id AND t.party_id<>term.party_id))
        AND a.membership_version=public.wimblo_crm_membership_assigned_version(a.enrollment_id,a.identity_id)
        AND NOT EXISTS(SELECT 1 FROM public.membership_access_events n WHERE n.tenant_id=a.tenant_id AND n.enrollment_id=a.enrollment_id
          AND n.identity_id=a.identity_id AND n.version>a.version)) THEN
      RAISE EXCEPTION 'Revoke the prior membership assignment first' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
     END IF;
     RETURN NEW;
    END IF;

    SELECT a.* INTO assignment FROM public.membership_access_events a WHERE a.tenant_id=NEW.tenant_id AND a.enrollment_id=NEW.enrollment_id
      AND a.identity_id=NEW.identity_id AND (NOT restoring OR a.version=NEW.assignment_version) ORDER BY a.version DESC LIMIT 1;
    IF NOT restoring AND (assignment.assigned IS DISTINCT FROM true OR assignment.membership_version IS DISTINCT FROM helper_version) THEN
     RAISE EXCEPTION 'Current membership assignment required' USING ERRCODE='42501';
    END IF;
    IF assignment.version IS DISTINCT FROM NEW.assignment_version OR assignment.assigned IS DISTINCT FROM true
       OR assignment.term_version>NEW.term_version OR assignment.at>NEW.at OR (restoring AND EXISTS(
         SELECT 1 FROM public.membership_access_events n WHERE n.tenant_id=NEW.tenant_id AND n.enrollment_id=NEW.enrollment_id
          AND n.identity_id=NEW.identity_id AND n.version>NEW.assignment_version AND n.at<NEW.at)) THEN
     RAISE EXCEPTION 'Renewal request requires the matching grant' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
    END IF;
    IF NEW.requested AND (term.ends_on=date '9999-12-31' OR (NOT restoring AND NOT (
       SELECT p.active FROM public.membership_plans p WHERE p.tenant_id=NEW.tenant_id AND p.plan_id=term.plan_id
         ORDER BY p.version DESC LIMIT 1))) THEN
     RAISE EXCEPTION 'This membership cannot request renewal' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
    END IF;
    SELECT r.* INTO prior FROM public.membership_renewal_requests r WHERE r.tenant_id=NEW.tenant_id
      AND r.enrollment_id=NEW.enrollment_id AND r.identity_id=NEW.identity_id AND r.assignment_version=NEW.assignment_version
      AND r.term_version=NEW.term_version AND (NOT restoring OR r.version<NEW.version) ORDER BY r.version DESC LIMIT 1;
    IF NEW.version<>coalesce(prior.version,0)+1 OR NEW.requested=coalesce(prior.requested,false) OR NEW.at<prior.at THEN
     RAISE EXCEPTION 'Renewal request has changed' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
  `DROP TRIGGER membership_guard ON membership_requests`,
  `DROP TRIGGER membership_receipt ON membership_requests`,
  `CREATE TRIGGER membership_guard BEFORE INSERT OR UPDATE OR DELETE ON membership_requests FOR EACH ROW
    EXECUTE FUNCTION public.wimblo_crm_membership_self_guard()`,
  `CREATE CONSTRAINT TRIGGER membership_receipt AFTER INSERT ON membership_requests DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_membership_self_guard()`,
  ...['membership_access_events','membership_renewal_requests'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
   `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
   `CREATE TRIGGER membership_self_guard BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_membership_self_guard()`,
   `CREATE TRIGGER membership_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_membership_self_guard()`,
   `CREATE CONSTRAINT TRIGGER membership_receipt AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED
     FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_membership_self_guard()`
  ]),
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=64 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(65,'membership-dues',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing membership-dues' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  // Pin the sales currency contract at migration time. An ICU update cannot
  // silently rewrite an already installed currency check or its checksum.
  `CREATE TABLE membership_dues(
    tenant_id uuid NOT NULL,
    enrollment_id uuid NOT NULL,
    term_version integer NOT NULL,
    version integer NOT NULL CHECK (version>=1),
    enrollment_version integer NOT NULL CHECK (enrollment_version>=term_version),
    status text NOT NULL CHECK (status IN ('assessed','void')),
    amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
    currency text NOT NULL,
    currency_scale smallint NOT NULL,
    reason text NOT NULL CHECK (reason=btrim(reason,U&' \\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\202F\\205F\\3000') AND char_length(reason) BETWEEN 3 AND 500
      AND reason !~ U&'[[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'),
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
    PRIMARY KEY (tenant_id,enrollment_id,term_version,version),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,enrollment_id,term_version) REFERENCES membership_terms(tenant_id,enrollment_id,version),
    FOREIGN KEY (tenant_id,enrollment_id,enrollment_version) REFERENCES membership_terms(tenant_id,enrollment_id,version),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES membership_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED,
    CHECK ((currency_scale=0 AND currency IN ('CLP','JPY','KRW','VND')) OR
     (currency_scale=2 AND currency IN ('AED','AMD','ANG','AOA','ARS','AUD','AWG','AZN','BAM','BBD','BDT','BGN','BMD','BND','BOB','BRL',
       'BSD','BTN','BWP','BYN','BZD','CAD','CDF','CHF','CNY','CRC','CUC','CUP','CVE','CZK','DKK','DOP',
       'DZD','EGP','ERN','ETB','EUR','FJD','FKP','GBP','GEL','GHS','GIP','GMD','GTQ','GYD','HKD','HNL',
       'HRK','HTG','ILS','INR','JMD','KES','KGS','KHR','KYD','KZT','LKR','LRD','LSL','MAD','MDL','MKD',
       'MNT','MOP','MRU','MUR','MVR','MWK','MXN','MYR','MZN','NAD','NGN','NIO','NOK','NPR','NZD','PAB',
       'PEN','PGK','PHP','PLN','QAR','RON','RSD','RUB','SAR','SBD','SCR','SDG','SEK','SGD','SHP','SLE',
       'SRD','SSP','STN','SVC','SZL','THB','TJS','TMT','TOP','TRY','TTD','TWD','TZS','UAH','USD','UYU',
       'UZS','VES','WST','XCD','XCG','XDR','XSU','ZAR','ZMW','ZWG','ZWL')) OR
     (currency_scale=3 AND currency IN ('BHD','JOD','KWD','LYD','OMR','TND')))
   )`,
  `ALTER TABLE membership_dues ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE membership_dues FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY membership_dues_tenant_isolation ON membership_dues USING (tenant_id=wimblo_current_tenant()) WITH CHECK (tenant_id=wimblo_current_tenant())`,
  // An unbound tenant archive includes all history. Actor-bound reads require
  // current administrator authority, including when the module is read-only.
  `CREATE POLICY membership_dues_administrator ON membership_dues AS RESTRICTIVE FOR SELECT USING(
    nullif(current_setting('wimblo.actor_identity_id',true),'') IS NULL OR
     ((SELECT public.wimblo_crm_customization_role(nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid)) IN ('owner','admin')
      AND EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=public.wimblo_current_tenant()
       AND module_key='membership' AND state IN ('enabled','suspended','retiring'))))`,
  `CREATE FUNCTION public.wimblo_crm_membership_dues_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    prior record; enrollment record;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Membership dues are immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Membership dues tenant mismatch' USING ERRCODE='42501';
    END IF;

    IF TG_TABLE_NAME='membership_requests' THEN
     -- Only registered commands can reserve a request key. Each command
     -- also checks its exact receipt, actor and timestamp at commit.
     IF NOT EXISTS(SELECT 1 FROM public.membership_plans p WHERE p.tenant_id=NEW.tenant_id AND p.request_id=NEW.request_id)
       AND NOT EXISTS(SELECT 1 FROM public.membership_terms t WHERE t.tenant_id=NEW.tenant_id AND t.request_id=NEW.request_id)
       AND NOT EXISTS(SELECT 1 FROM public.membership_access_events a WHERE a.tenant_id=NEW.tenant_id AND a.request_id=NEW.request_id)
       AND NOT EXISTS(SELECT 1 FROM public.membership_renewal_requests r WHERE r.tenant_id=NEW.tenant_id AND r.request_id=NEW.request_id)
       AND NOT EXISTS(SELECT 1 FROM public.membership_dues d WHERE d.tenant_id=NEW.tenant_id AND d.request_id=NEW.request_id) THEN
      RAISE EXCEPTION 'Program membership receipt requires its history' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
     END IF;
     RETURN NULL;
    END IF;

    IF TG_WHEN='AFTER' THEN
     IF NOT EXISTS(SELECT 1 FROM public.membership_requests q WHERE q.tenant_id=NEW.tenant_id AND q.request_id=NEW.request_id
       AND q.actor_identity_id=NEW.actor_identity_id AND q.at=NEW.at AND q.result=jsonb_build_object('requestId',NEW.request_id,
        'enrollmentId',NEW.enrollment_id,'termVersion',NEW.term_version,'version',NEW.version,'status',NEW.status,'replayed',false)) THEN
      RAISE EXCEPTION 'Membership dues require their matching receipt' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
     END IF;
     IF NOT restoring THEN RETURN NULL; END IF;
    ELSIF restoring THEN
     -- Validate unordered historical decisions after their terms are loaded.
     RETURN NEW;
    ELSE
     IF actor IS DISTINCT FROM NEW.actor_identity_id OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
       OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='membership' AND state='enabled' FOR SHARE) THEN
      RAISE EXCEPTION 'Membership dues require administrator access' USING ERRCODE='42501';
     END IF;
     IF date_trunc('milliseconds',NEW.at) IS DISTINCT FROM date_trunc('milliseconds',transaction_timestamp()) THEN
      RAISE EXCEPTION 'Use the current transaction time for membership dues' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
     END IF;
    END IF;

    SELECT t.* INTO enrollment FROM public.membership_terms t
      WHERE t.tenant_id=NEW.tenant_id AND t.enrollment_id=NEW.enrollment_id AND t.version=NEW.enrollment_version;
    IF enrollment.version IS NULL OR enrollment.at>NEW.at
      OR NOT EXISTS(SELECT 1 FROM public.membership_terms s WHERE s.tenant_id=NEW.tenant_id AND s.enrollment_id=NEW.enrollment_id
        AND s.version=NEW.term_version AND s.action IN ('enroll','renew') AND s.at<=NEW.at)
      OR EXISTS(SELECT 1 FROM public.membership_terms t WHERE t.tenant_id=NEW.tenant_id AND t.enrollment_id=NEW.enrollment_id
        AND t.version>NEW.enrollment_version AND (NOT restoring OR t.at<NEW.at)) THEN
     RAISE EXCEPTION 'Enrollment changed or dues target is not a term' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
    END IF;
    IF NEW.status='assessed' THEN
     IF enrollment.action='cancel' OR (NOT restoring AND NOT EXISTS(
        SELECT 1 FROM public.parties p LEFT JOIN public.people person USING(tenant_id,party_id)
         LEFT JOIN public.organizations org USING(tenant_id,party_id)
         WHERE p.tenant_id=NEW.tenant_id AND p.party_id=enrollment.party_id AND p.status='active' AND p.import_retired_at IS NULL
          AND ((p.party_type='person' AND NOT person.is_deceased) OR (p.party_type='organization' AND org.party_id IS NOT NULL))
         FOR SHARE OF p)) THEN
      RAISE EXCEPTION 'Assessment requires an uncancelled enrollment and active member' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
     END IF;
    END IF;

    SELECT d.* INTO prior FROM public.membership_dues d WHERE d.tenant_id=NEW.tenant_id
      AND d.enrollment_id=NEW.enrollment_id AND d.term_version=NEW.term_version
      AND (NOT restoring OR d.version<NEW.version) ORDER BY d.version DESC LIMIT 1;
    IF NEW.version<>coalesce(prior.version,0)+1 OR NEW.status=prior.status
       OR NEW.at<prior.at OR NEW.enrollment_version<prior.enrollment_version
       OR (NEW.status='void' AND (prior.status IS DISTINCT FROM 'assessed'
        OR (NEW.amount_minor,NEW.currency,NEW.currency_scale) IS DISTINCT FROM (prior.amount_minor,prior.currency,prior.currency_scale))) THEN
     RAISE EXCEPTION 'Dues decision must assess an open term or void the exact assessment'
       USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
  // Transaction time is fixed before the CRM gate is acquired. A writer
  // that enters late cannot supersede a decision made after its own clock.
  // Checking only older versions also supports unordered historical restores.
  // The trigger must see dues even when the term writer is restricted to staff.
  `CREATE FUNCTION public.wimblo_crm_membership_timeline_guard() RETURNS trigger
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   BEGIN
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Membership timeline tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF NEW.version=1 THEN RETURN NEW; END IF;
    IF TG_TABLE_NAME='membership_terms' THEN
     IF EXISTS(SELECT 1 FROM public.membership_dues d WHERE d.tenant_id=NEW.tenant_id
         AND d.enrollment_id=NEW.enrollment_id AND d.enrollment_version<NEW.version AND d.at>NEW.at)
       OR EXISTS(SELECT 1 FROM public.membership_access_events a WHERE a.tenant_id=NEW.tenant_id
         AND a.enrollment_id=NEW.enrollment_id AND a.term_version<NEW.version AND a.at>NEW.at)
       OR EXISTS(SELECT 1 FROM public.membership_renewal_requests r WHERE r.tenant_id=NEW.tenant_id
         AND r.enrollment_id=NEW.enrollment_id AND r.term_version<NEW.version AND r.at>NEW.at) THEN
      RAISE EXCEPTION 'Membership history changed during this transaction' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
     END IF;
    ELSIF EXISTS(SELECT 1 FROM public.membership_renewal_requests r WHERE r.tenant_id=NEW.tenant_id
        AND r.enrollment_id=NEW.enrollment_id AND r.identity_id=NEW.identity_id
        AND r.assignment_version<NEW.version AND r.at>NEW.at) THEN
     RAISE EXCEPTION 'Membership history changed during this transaction' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_membership_timeline_guard() FROM PUBLIC`,
  `CREATE TRIGGER membership_timeline_guard BEFORE INSERT ON membership_terms FOR EACH ROW
    EXECUTE FUNCTION public.wimblo_crm_membership_timeline_guard()`,
  `CREATE TRIGGER membership_timeline_guard BEFORE INSERT ON membership_access_events FOR EACH ROW
    EXECUTE FUNCTION public.wimblo_crm_membership_timeline_guard()`,
  `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON membership_dues FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
  `CREATE TRIGGER membership_dues_guard BEFORE INSERT OR UPDATE OR DELETE ON membership_dues FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_membership_dues_guard()`,
  `CREATE TRIGGER membership_dues_no_truncate BEFORE TRUNCATE ON membership_dues FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_membership_dues_guard()`,
  `CREATE CONSTRAINT TRIGGER membership_receipt AFTER INSERT ON membership_dues DEFERRABLE INITIALLY DEFERRED
     FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_membership_dues_guard()`,
  `DROP TRIGGER membership_receipt ON membership_requests`,
  `CREATE CONSTRAINT TRIGGER membership_receipt AFTER INSERT ON membership_requests DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_membership_dues_guard()`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=65 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ])
 ];
}
