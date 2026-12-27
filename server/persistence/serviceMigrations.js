import {driftCheck,patchFunction,repin} from './partyMergeMigrations.js';

// Service queues and cases. Keep all recorded migrations stable on subsequent upgrades.
export function serviceMigrations(migration){
 return [
 migration(66,'service-cases',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing service-cases' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE service_requests(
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
  `CREATE TABLE service_queues(
    tenant_id uuid NOT NULL,
    queue_id uuid NOT NULL,
    version integer NOT NULL CHECK (version>=1),
    name text NOT NULL CHECK (name=btrim(name,U&' \\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\202F\\205F\\3000') AND char_length(name) BETWEEN 1 AND 120
      AND name !~ U&'[[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'),
    description text NOT NULL CHECK (description=btrim(description,U&' \\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\202F\\205F\\3000') AND char_length(description) BETWEEN 0 AND 500
      AND description !~ U&'[[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'),
    active boolean NOT NULL,
    PRIMARY KEY (tenant_id,queue_id,version),
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES service_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
   )`,
  `CREATE INDEX service_queue_names ON service_queues(tenant_id,lower(name),queue_id,version) WHERE active`,
  `CREATE TABLE service_cases(
    tenant_id uuid NOT NULL,
    case_id uuid NOT NULL,
    version integer NOT NULL CHECK (version>=1),
    action text NOT NULL CHECK (action IN ('create','assign','move','wait','resume','close','reopen')),
    queue_id uuid NOT NULL,
    queue_version integer NOT NULL,
    party_id uuid NOT NULL,
    party_version integer NOT NULL CHECK (party_version>=1),
    subject text NOT NULL CHECK (subject=btrim(subject,U&' \\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\202F\\205F\\3000') AND char_length(subject) BETWEEN 1 AND 160
      AND subject !~ U&'[[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'),
    status text NOT NULL CHECK (status IN ('open','waiting','closed')),
    owner_identity_id uuid,
    reason text NOT NULL CHECK (reason=btrim(reason,U&' \\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\202F\\205F\\3000') AND char_length(reason) BETWEEN 3 AND 500
      AND reason !~ U&'[[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'),
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
    PRIMARY KEY (tenant_id,case_id,version),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,queue_id,queue_version) REFERENCES service_queues(tenant_id,queue_id,version),
    FOREIGN KEY (tenant_id,party_id) REFERENCES parties(tenant_id,party_id),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,owner_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES service_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
   )`,
  `CREATE INDEX service_party_history ON service_cases(tenant_id,party_id,case_id)`,
  `CREATE INDEX service_queue_history ON service_cases(tenant_id,queue_id,queue_version,at)`,
  `CREATE FUNCTION public.wimblo_crm_service_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    actor_role text; prior record; receipt jsonb; selected_queue record; party record; expected_status text;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Service history is immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Service tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF TG_WHEN='AFTER' THEN
     IF TG_TABLE_NAME='service_requests' THEN
      IF NOT EXISTS(SELECT 1 FROM public.service_queues q WHERE q.tenant_id=NEW.tenant_id AND q.request_id=NEW.request_id)
        AND NOT EXISTS(SELECT 1 FROM public.service_cases c WHERE c.tenant_id=NEW.tenant_id AND c.request_id=NEW.request_id) THEN
       RAISE EXCEPTION 'Service receipt requires its history' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
      END IF;
      RETURN NULL;
     END IF;
     receipt:=jsonb_build_object('requestId',NEW.request_id,'version',NEW.version,'replayed',false);
     IF TG_TABLE_NAME='service_queues' THEN
      receipt:=receipt||jsonb_build_object('queueId',NEW.queue_id,'active',NEW.active);
     ELSE
      receipt:=receipt||jsonb_build_object('caseId',NEW.case_id,'action',NEW.action);
     END IF;
     IF NOT EXISTS(SELECT 1 FROM public.service_requests r WHERE r.tenant_id=NEW.tenant_id AND r.request_id=NEW.request_id
       AND r.actor_identity_id=NEW.actor_identity_id AND r.at=NEW.at AND r.result=receipt) THEN
      RAISE EXCEPTION 'Service history requires its matching receipt' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
     END IF;
     IF NOT restoring THEN RETURN NULL; END IF;
    ELSIF restoring THEN
     -- Validate unordered revisions only once the complete archive is loaded.
     RETURN NEW;
    ELSE
     actor_role:=coalesce(public.wimblo_crm_customization_role(actor),'');
     IF actor IS DISTINCT FROM NEW.actor_identity_id OR actor_role NOT IN ('owner','admin','staff')
       OR (TG_TABLE_NAME='service_queues' AND actor_role='staff')
       OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='service' AND state='enabled' FOR SHARE) THEN
      RAISE EXCEPTION 'Service requires current authorized access' USING ERRCODE='42501';
     END IF;
     IF date_trunc('milliseconds',NEW.at) IS DISTINCT FROM date_trunc('milliseconds',transaction_timestamp()) THEN
      RAISE EXCEPTION 'Use the current transaction time for service changes' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
     END IF;
     IF TG_TABLE_NAME='service_requests' THEN RETURN NEW; END IF;
    END IF;

    IF TG_TABLE_NAME='service_queues' THEN
     SELECT q.* INTO prior FROM public.service_queues q WHERE q.tenant_id=NEW.tenant_id AND q.queue_id=NEW.queue_id
       AND (NOT restoring OR q.version<NEW.version) ORDER BY q.version DESC LIMIT 1;
     IF NEW.version<>coalesce(prior.version,0)+1 OR (NEW.version=1 AND NOT NEW.active) OR NEW.at<prior.at
        OR (NEW.name,NEW.description,NEW.active) IS NOT DISTINCT FROM (prior.name,prior.description,prior.active)
        OR EXISTS(SELECT 1 FROM public.service_cases c WHERE c.tenant_id=NEW.tenant_id AND c.queue_id=NEW.queue_id
          AND c.queue_version<NEW.version AND c.at>NEW.at) THEN
      RAISE EXCEPTION 'Invalid service queue revision' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
     END IF;
     IF NEW.active AND NOT EXISTS(SELECT 1 FROM public.service_queues q WHERE q.tenant_id=NEW.tenant_id
        AND q.queue_id=NEW.queue_id AND q.version>NEW.version) AND EXISTS(
       SELECT 1 FROM public.service_queues q WHERE q.tenant_id=NEW.tenant_id AND q.queue_id<>NEW.queue_id
        AND q.active AND lower(q.name)=lower(NEW.name) AND NOT EXISTS(
         SELECT 1 FROM public.service_queues n WHERE n.tenant_id=q.tenant_id AND n.queue_id=q.queue_id AND n.version>q.version)) THEN
      RAISE EXCEPTION 'An active queue already uses this name' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
     END IF;
     RETURN NEW;
    END IF;

    SELECT q.* INTO selected_queue FROM public.service_queues q WHERE q.tenant_id=NEW.tenant_id
     AND q.queue_id=NEW.queue_id AND q.version=NEW.queue_version;
    IF selected_queue.version IS NULL OR selected_queue.at>NEW.at
      OR (NEW.action IN ('create','move') AND NOT selected_queue.active)
      OR EXISTS(SELECT 1 FROM public.service_queues q WHERE q.tenant_id=NEW.tenant_id AND q.queue_id=NEW.queue_id
        AND q.version>NEW.queue_version AND (NOT restoring OR q.at<NEW.at)) THEN
     RAISE EXCEPTION 'Queue has changed or cannot accept this case' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
    END IF;
    SELECT p.version,p.status,p.import_retired_at,((p.party_type='person' AND NOT person.is_deceased)
       OR (p.party_type='organization' AND org.party_id IS NOT NULL)) AS available INTO party
      FROM public.parties p LEFT JOIN public.people person USING(tenant_id,party_id)
      LEFT JOIN public.organizations org USING(tenant_id,party_id)
      WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id FOR SHARE OF p;
    IF party.version IS NULL OR party.version<NEW.party_version OR party.status='merged' OR party.import_retired_at IS NOT NULL
      OR (NOT restoring AND (party.version<>NEW.party_version
       OR (NEW.action IN ('create','reopen') AND (party.status<>'active' OR party.available IS DISTINCT FROM true)))) THEN
     RAISE EXCEPTION 'Case requires its current eligible party' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
    END IF;

    SELECT c.* INTO prior FROM public.service_cases c WHERE c.tenant_id=NEW.tenant_id AND c.case_id=NEW.case_id
      AND (NOT restoring OR c.version<NEW.version) ORDER BY c.version DESC LIMIT 1;
    IF NEW.version<>coalesce(prior.version,0)+1 OR (NEW.action='create')<>(NEW.version=1)
      OR NEW.party_id<>prior.party_id OR NEW.party_version<prior.party_version OR NEW.subject<>prior.subject OR NEW.at<prior.at
      OR (NEW.version>1 AND (NEW.action='move')<>(NEW.queue_id<>prior.queue_id))
      OR (NEW.queue_id=prior.queue_id AND NEW.queue_version<prior.queue_version)
      OR (NEW.action='assign')<>(NEW.owner_identity_id IS DISTINCT FROM prior.owner_identity_id) THEN
     RAISE EXCEPTION 'Case revision does not match the current record' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
    END IF;
    IF NOT restoring AND NEW.action='assign' AND NEW.owner_identity_id IS NOT NULL
      AND coalesce(public.wimblo_crm_customization_role(NEW.owner_identity_id),'') NOT IN ('owner','admin','staff') THEN
     RAISE EXCEPTION 'Case assignment requires an active team member' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
    END IF;
    expected_status:=CASE
     WHEN NEW.action='create' THEN 'open'
     WHEN NEW.action='reopen' AND prior.status='closed' THEN 'open'
     WHEN NEW.action='wait' AND prior.status='open' THEN 'waiting'
     WHEN NEW.action='resume' AND prior.status='waiting' THEN 'open'
     WHEN NEW.action='close' AND prior.status IN ('open','waiting') THEN 'closed'
     WHEN NEW.action IN ('assign','move') AND prior.status IN ('open','waiting') THEN prior.status
    END;
    IF NEW.status IS DISTINCT FROM expected_status THEN
     RAISE EXCEPTION 'Invalid service case transition' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
  ...['service_requests','service_queues','service_cases'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
   `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
   `CREATE TRIGGER service_guard BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_service_guard()`,
   `CREATE TRIGGER service_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_service_guard()`,
   `CREATE CONSTRAINT TRIGGER service_receipt AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED
     FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_service_guard()`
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
       OR EXISTS(SELECT 1 FROM public.service_cases WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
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
      OR EXISTS (SELECT 1 FROM public.service_cases WHERE tenant_id=requested_tenant AND party_id=requested_party)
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
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=66 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(67,'service-deadlines',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing service-deadlines' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `ALTER TABLE service_cases
    ADD COLUMN due_at timestamptz CHECK (due_at IS NULL OR (
      due_at BETWEEN timestamptz '0001-01-01 00:00:00.000+00' AND timestamptz '9999-12-31 23:59:59.999+00'
      AND due_at=date_trunc('milliseconds',due_at))),
    ADD COLUMN escalated boolean NOT NULL DEFAULT false,
    DROP CONSTRAINT service_cases_action_check,
    ADD CONSTRAINT service_cases_action_check CHECK (action IN (
      'create','assign','move','wait','resume','close','reopen','deadline','escalate','resolve-escalation'))`,
  `CREATE OR REPLACE FUNCTION public.wimblo_crm_service_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    actor_role text; prior record; receipt jsonb; selected_queue record; party record; expected_status text;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Service history is immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Service tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF TG_WHEN='AFTER' THEN
     IF TG_TABLE_NAME='service_requests' THEN
      IF NOT EXISTS(SELECT 1 FROM public.service_queues q WHERE q.tenant_id=NEW.tenant_id AND q.request_id=NEW.request_id)
        AND NOT EXISTS(SELECT 1 FROM public.service_cases c WHERE c.tenant_id=NEW.tenant_id AND c.request_id=NEW.request_id) THEN
       RAISE EXCEPTION 'Service receipt requires its history' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
      END IF;
      RETURN NULL;
     END IF;
     receipt:=jsonb_build_object('requestId',NEW.request_id,'version',NEW.version,'replayed',false);
     IF TG_TABLE_NAME='service_queues' THEN
      receipt:=receipt||jsonb_build_object('queueId',NEW.queue_id,'active',NEW.active);
     ELSE
      receipt:=receipt||jsonb_build_object('caseId',NEW.case_id,'action',NEW.action);
     END IF;
     IF NOT EXISTS(SELECT 1 FROM public.service_requests r WHERE r.tenant_id=NEW.tenant_id AND r.request_id=NEW.request_id
       AND r.actor_identity_id=NEW.actor_identity_id AND r.at=NEW.at AND r.result=receipt) THEN
      RAISE EXCEPTION 'Service history requires its matching receipt' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
     END IF;
     IF NOT restoring THEN RETURN NULL; END IF;
    ELSIF restoring THEN
     -- Validate unordered revisions only once the complete archive is loaded.
     RETURN NEW;
    ELSE
     actor_role:=coalesce(public.wimblo_crm_customization_role(actor),'');
     IF actor IS DISTINCT FROM NEW.actor_identity_id OR actor_role NOT IN ('owner','admin','staff')
       OR (TG_TABLE_NAME='service_queues' AND actor_role='staff')
       OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='service' AND state='enabled' FOR SHARE) THEN
      RAISE EXCEPTION 'Service requires current authorized access' USING ERRCODE='42501';
     END IF;
     IF date_trunc('milliseconds',NEW.at) IS DISTINCT FROM date_trunc('milliseconds',transaction_timestamp()) THEN
      RAISE EXCEPTION 'Use the current transaction time for service changes' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
     END IF;
     IF TG_TABLE_NAME='service_requests' THEN RETURN NEW; END IF;
    END IF;

    IF TG_TABLE_NAME='service_queues' THEN
     SELECT q.* INTO prior FROM public.service_queues q WHERE q.tenant_id=NEW.tenant_id AND q.queue_id=NEW.queue_id
       AND (NOT restoring OR q.version<NEW.version) ORDER BY q.version DESC LIMIT 1;
     IF NEW.version<>coalesce(prior.version,0)+1 OR (NEW.version=1 AND NOT NEW.active) OR NEW.at<prior.at
        OR (NEW.name,NEW.description,NEW.active) IS NOT DISTINCT FROM (prior.name,prior.description,prior.active)
        OR EXISTS(SELECT 1 FROM public.service_cases c WHERE c.tenant_id=NEW.tenant_id AND c.queue_id=NEW.queue_id
          AND c.queue_version<NEW.version AND c.at>NEW.at) THEN
      RAISE EXCEPTION 'Invalid service queue revision' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
     END IF;
     IF NEW.active AND NOT EXISTS(SELECT 1 FROM public.service_queues q WHERE q.tenant_id=NEW.tenant_id
        AND q.queue_id=NEW.queue_id AND q.version>NEW.version) AND EXISTS(
       SELECT 1 FROM public.service_queues q WHERE q.tenant_id=NEW.tenant_id AND q.queue_id<>NEW.queue_id
        AND q.active AND lower(q.name)=lower(NEW.name) AND NOT EXISTS(
         SELECT 1 FROM public.service_queues n WHERE n.tenant_id=q.tenant_id AND n.queue_id=q.queue_id AND n.version>q.version)) THEN
      RAISE EXCEPTION 'An active queue already uses this name' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
     END IF;
     RETURN NEW;
    END IF;

    SELECT q.* INTO selected_queue FROM public.service_queues q WHERE q.tenant_id=NEW.tenant_id
     AND q.queue_id=NEW.queue_id AND q.version=NEW.queue_version;
    IF selected_queue.version IS NULL OR selected_queue.at>NEW.at
      OR (NEW.action IN ('create','move') AND NOT selected_queue.active)
      OR EXISTS(SELECT 1 FROM public.service_queues q WHERE q.tenant_id=NEW.tenant_id AND q.queue_id=NEW.queue_id
        AND q.version>NEW.queue_version AND (NOT restoring OR q.at<NEW.at)) THEN
     RAISE EXCEPTION 'Queue has changed or cannot accept this case' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
    END IF;
    SELECT p.version,p.status,p.import_retired_at,((p.party_type='person' AND NOT person.is_deceased)
       OR (p.party_type='organization' AND org.party_id IS NOT NULL)) AS available INTO party
      FROM public.parties p LEFT JOIN public.people person USING(tenant_id,party_id)
      LEFT JOIN public.organizations org USING(tenant_id,party_id)
      WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id FOR SHARE OF p;
    IF party.version IS NULL OR party.version<NEW.party_version OR party.status='merged' OR party.import_retired_at IS NOT NULL
      OR (NOT restoring AND (party.version<>NEW.party_version
       OR (NEW.action IN ('create','reopen') AND (party.status<>'active' OR party.available IS DISTINCT FROM true)))) THEN
     RAISE EXCEPTION 'Case requires its current eligible party' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
    END IF;

    SELECT c.* INTO prior FROM public.service_cases c WHERE c.tenant_id=NEW.tenant_id AND c.case_id=NEW.case_id
      AND (NOT restoring OR c.version<NEW.version) ORDER BY c.version DESC LIMIT 1;
    IF NEW.version<>coalesce(prior.version,0)+1 OR (NEW.action='create')<>(NEW.version=1)
      OR NEW.party_id<>prior.party_id OR NEW.party_version<prior.party_version OR NEW.subject<>prior.subject OR NEW.at<prior.at
      OR (NEW.version>1 AND (NEW.action='move')<>(NEW.queue_id<>prior.queue_id))
      OR (NEW.queue_id=prior.queue_id AND NEW.queue_version<prior.queue_version)
      OR (NEW.action='assign')<>(NEW.owner_identity_id IS DISTINCT FROM prior.owner_identity_id) THEN
     RAISE EXCEPTION 'Case revision does not match the current record' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
    END IF;
    IF NOT restoring AND NEW.action='assign' AND NEW.owner_identity_id IS NOT NULL
      AND coalesce(public.wimblo_crm_customization_role(NEW.owner_identity_id),'') NOT IN ('owner','admin','staff') THEN
     RAISE EXCEPTION 'Case assignment requires an active team member' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
    END IF;
    expected_status:=CASE
     WHEN NEW.action='create' THEN 'open'
     WHEN NEW.action='reopen' AND prior.status='closed' THEN 'open'
     WHEN NEW.action='wait' AND prior.status='open' THEN 'waiting'
     WHEN NEW.action='resume' AND prior.status='waiting' THEN 'open'
     WHEN NEW.action='close' AND prior.status IN ('open','waiting') THEN 'closed'
     WHEN NEW.action IN ('assign','move','deadline','escalate','resolve-escalation') AND prior.status IN ('open','waiting') THEN prior.status
    END;
    IF NEW.status IS DISTINCT FROM expected_status THEN
     RAISE EXCEPTION 'Invalid service case transition' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
    END IF;
    -- A staff deadline is an explicit instant. Waiting does not pause it.
    -- Closure retains the deadline for history and reopening starts afresh.
    IF (CASE
      WHEN NEW.action IN ('create','reopen') THEN NEW.due_at IS NOT NULL OR NEW.escalated
      WHEN NEW.action='deadline' THEN NEW.due_at IS NOT DISTINCT FROM prior.due_at OR NEW.escalated<>prior.escalated
      WHEN NEW.action='escalate' THEN prior.escalated OR NOT NEW.escalated OR NEW.due_at IS DISTINCT FROM prior.due_at
      WHEN NEW.action='resolve-escalation' THEN NOT prior.escalated OR NEW.escalated OR NEW.due_at IS DISTINCT FROM prior.due_at
      WHEN NEW.action='close' THEN NEW.escalated OR NEW.due_at IS DISTINCT FROM prior.due_at
      ELSE (NEW.due_at,NEW.escalated) IS DISTINCT FROM (prior.due_at,prior.escalated)
     END) THEN
     RAISE EXCEPTION 'Invalid service deadline or escalation change' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=67 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(68,'service-tasks',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing service-tasks' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE service_case_tasks(
    tenant_id uuid NOT NULL,
    case_id uuid NOT NULL,
    case_version integer NOT NULL,
    task_id uuid NOT NULL,
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
    PRIMARY KEY (tenant_id,case_id),
    UNIQUE (tenant_id,task_id),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,case_id,case_version) REFERENCES service_cases(tenant_id,case_id,version) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,task_id) REFERENCES crm_tasks(tenant_id,task_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES service_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
   )`,
  `ALTER TABLE service_case_tasks ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE service_case_tasks FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY service_case_tasks_tenant_isolation ON service_case_tasks USING (tenant_id=wimblo_current_tenant()) WITH CHECK (tenant_id=wimblo_current_tenant())`,
  `CREATE FUNCTION public.wimblo_crm_service_task_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    assignee uuid;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Service case task links are immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Service task tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF TG_TABLE_NAME='service_requests' THEN
     IF NOT EXISTS(SELECT 1 FROM public.service_queues q WHERE q.tenant_id=NEW.tenant_id AND q.request_id=NEW.request_id)
       AND NOT EXISTS(SELECT 1 FROM public.service_cases c WHERE c.tenant_id=NEW.tenant_id AND c.request_id=NEW.request_id)
       AND NOT EXISTS(SELECT 1 FROM public.service_case_tasks f WHERE f.tenant_id=NEW.tenant_id AND f.request_id=NEW.request_id) THEN
      RAISE EXCEPTION 'Service receipt requires its history' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
     END IF;
     RETURN NULL;
    END IF;
    IF TG_WHEN='AFTER' THEN
     IF NOT EXISTS(SELECT 1 FROM public.service_requests r WHERE r.tenant_id=NEW.tenant_id AND r.request_id=NEW.request_id
       AND r.actor_identity_id=NEW.actor_identity_id AND r.at=NEW.at AND r.result=jsonb_build_object('requestId',NEW.request_id,
        'caseId',NEW.case_id,'taskId',NEW.task_id,'version',NEW.case_version,'replayed',false)) THEN
      RAISE EXCEPTION 'Service task requires its matching receipt' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
     END IF;
     RETURN NULL;
    END IF;
    IF NOT restoring THEN
     IF actor IS DISTINCT FROM NEW.actor_identity_id OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin','staff')
       OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='service' AND state='enabled' FOR SHARE) THEN
      RAISE EXCEPTION 'Service task requires active staff access' USING ERRCODE='42501';
     END IF;
     IF date_trunc('milliseconds',NEW.at) IS DISTINCT FROM date_trunc('milliseconds',transaction_timestamp()) THEN
      RAISE EXCEPTION 'Use the current transaction time for service tasks' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
     END IF;
    END IF;

    -- Preserve the original creator and subject on recovery, even after a
    -- subsequent case closure, owner change, task edit or completion.
    SELECT t.owner_identity_id INTO assignee FROM public.service_cases c
     JOIN public.crm_tasks t ON t.tenant_id=c.tenant_id AND t.subject_id=c.party_id AND t.task_id=NEW.task_id
     JOIN public.crm_subjects s ON s.tenant_id=t.tenant_id AND s.subject_id=t.subject_id AND s.subject_type='party' AND s.party_id=c.party_id
     JOIN public.parties p ON p.tenant_id=c.tenant_id AND p.party_id=c.party_id
     LEFT JOIN public.people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
     LEFT JOIN public.organizations org ON org.tenant_id=p.tenant_id AND org.party_id=p.party_id
     WHERE c.tenant_id=NEW.tenant_id AND c.case_id=NEW.case_id AND c.version=NEW.case_version AND c.status<>'closed' AND c.at<=NEW.at
      AND NOT EXISTS(SELECT 1 FROM public.service_cases n WHERE n.tenant_id=c.tenant_id AND n.case_id=c.case_id
        AND n.version>c.version AND (NOT restoring OR n.at<NEW.at))
      AND NOT EXISTS(SELECT 1 FROM public.event_follow_ups f WHERE f.tenant_id=t.tenant_id AND f.task_id=t.task_id)
      AND EXISTS(SELECT 1 FROM public.crm_task_events e WHERE e.tenant_id=t.tenant_id AND e.task_id=t.task_id
        AND e.action='created' AND e.subject_id=t.subject_id AND e.actor_identity_id=NEW.actor_identity_id
        AND (restoring OR e.xmin=pg_current_xact_id()::xid))
      AND (restoring OR (p.status='active' AND p.import_retired_at IS NULL
        AND ((p.party_type='person' AND NOT person.is_deceased) OR (p.party_type='organization' AND org.party_id IS NOT NULL))
        AND t.xmin=pg_current_xact_id()::xid AND t.version=1 AND t.status='open' AND t.details IS NULL AND t.reminder_at IS NULL
        AND t.due_at BETWEEN timestamptz '0001-01-01 00:00:00.000+00' AND timestamptz '9999-12-31 23:59:59.999+00'
        AND t.due_at=date_trunc('milliseconds',t.due_at) AND char_length(btrim(t.title)) BETWEEN 1 AND 120
        AND t.title !~ U&'[[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'))
     FOR SHARE OF t,p;
    IF NOT FOUND OR (NOT restoring AND coalesce(public.wimblo_crm_customization_role(assignee),'') NOT IN ('owner','admin','staff')) THEN
     RAISE EXCEPTION 'A current case and matching Core task are required' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
  `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON service_case_tasks FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
  `CREATE TRIGGER service_task_guard BEFORE INSERT OR UPDATE OR DELETE ON service_case_tasks FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_service_task_guard()`,
  `CREATE TRIGGER service_task_no_truncate BEFORE TRUNCATE ON service_case_tasks FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_service_task_guard()`,
  `CREATE CONSTRAINT TRIGGER service_task_receipt AFTER INSERT ON service_case_tasks DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_service_task_guard()`,
  `DROP TRIGGER service_receipt ON service_requests`,
  `CREATE CONSTRAINT TRIGGER service_receipt AFTER INSERT ON service_requests DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_service_task_guard()`,
  `CREATE FUNCTION public.wimblo_crm_service_task_source() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   BEGIN
    IF TG_TABLE_NAME='service_cases' THEN
     -- The transaction clock can predate a link committed by a faster writer.
     IF EXISTS(SELECT 1 FROM public.service_case_tasks f WHERE f.tenant_id=NEW.tenant_id AND f.case_id=NEW.case_id
       AND f.case_version<NEW.version AND f.at>NEW.at) THEN
      RAISE EXCEPTION 'Service case changed during this transaction' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
     END IF;
    ELSIF TG_TABLE_NAME='event_follow_ups' THEN
     IF EXISTS(SELECT 1 FROM public.service_case_tasks f WHERE f.tenant_id=NEW.tenant_id AND f.task_id=NEW.task_id) THEN
      RAISE EXCEPTION 'Core task already belongs to a service case' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
     END IF;
    ELSIF EXISTS(SELECT 1 FROM public.service_case_tasks f WHERE f.tenant_id=OLD.tenant_id AND f.task_id=OLD.task_id) THEN
     IF NEW.subject_id IS DISTINCT FROM OLD.subject_id OR (NEW.owner_identity_id IS DISTINCT FROM OLD.owner_identity_id
       AND coalesce(public.wimblo_crm_customization_role(NEW.owner_identity_id),'') NOT IN ('owner','admin','staff')) THEN
      RAISE EXCEPTION 'Service task requires its original subject and eligible owner' USING ERRCODE='23514',CONSTRAINT='service_case_conflict';
     END IF;
    END IF;
    RETURN NEW;
   END $fn$`,
  `CREATE TRIGGER service_task_timeline BEFORE INSERT ON service_cases FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_service_task_source()`,
  `CREATE TRIGGER service_task_exclusive BEFORE INSERT ON event_follow_ups FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_service_task_source()`,
  `CREATE TRIGGER service_task_owner BEFORE UPDATE OF owner_identity_id,subject_id ON crm_tasks FOR EACH ROW
    WHEN (OLD.owner_identity_id IS DISTINCT FROM NEW.owner_identity_id OR OLD.subject_id IS DISTINCT FROM NEW.subject_id)
    EXECUTE FUNCTION public.wimblo_crm_service_task_source()`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=68 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ])
 ];
}

// Queue response targets: a new or reopened case is due target_hours after that event, or has no due time.
// Patches the guard in place so the merged-person rules added by migration 85 stay.
export const serviceTargetMigrations=migration=>[
 migration(91,'service-response-targets',[
  driftCheck('service response targets'),
  'ALTER TABLE service_queues ADD COLUMN target_hours integer CHECK (target_hours BETWEEN 1 AND 8760)',
  patchFunction('public.wimblo_crm_service_guard()',
   '(NEW.name,NEW.description,NEW.active) IS NOT DISTINCT FROM (prior.name,prior.description,prior.active)',
   '(NEW.name,NEW.description,NEW.active,NEW.target_hours) IS NOT DISTINCT FROM (prior.name,prior.description,prior.active,prior.target_hours)'),
  // make_interval is strict, so a queue without a target still requires no due time.
  patchFunction('public.wimblo_crm_service_guard()',
   "WHEN NEW.action IN ('create','reopen') THEN NEW.due_at IS NOT NULL OR NEW.escalated",
   "WHEN NEW.action IN ('create','reopen') THEN NEW.due_at IS DISTINCT FROM date_trunc('milliseconds',NEW.at)+make_interval(hours=>selected_queue.target_hours) OR NEW.escalated"),
  repin(91)
 ])
];
