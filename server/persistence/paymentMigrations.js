// Internal payment tracking. Keep all recorded migrations stable on subsequent upgrades.
export function paymentMigrations(migration){
 return [
 migration(69,'payment-intents',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing payment-intents' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE payment_requests(
    tenant_id uuid NOT NULL,
    request_id uuid NOT NULL,
    actor_identity_id uuid NOT NULL,
    request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
    result jsonb NOT NULL CHECK (jsonb_typeof(result)='object' AND octet_length(result::text)<=2048
      AND result @> jsonb_build_object('requestId',request_id,'replayed',false)),
    at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
    PRIMARY KEY (tenant_id,request_id),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
   )`,
  `CREATE TABLE payment_intents(
    tenant_id uuid NOT NULL,
    intent_id uuid NOT NULL,
    version integer NOT NULL CHECK (version>0),
    party_id uuid NOT NULL,
    party_version integer NOT NULL CHECK (party_version>0),
    amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
    currency text NOT NULL,
    currency_scale smallint NOT NULL,
    status text NOT NULL CHECK (status IN ('prepared','cancelled','simulated')),
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
    PRIMARY KEY (tenant_id,intent_id,version),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,party_id) REFERENCES parties(tenant_id,party_id),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES payment_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED,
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
  `CREATE INDEX payment_party_history ON payment_intents(tenant_id,party_id,intent_id)`,
  `CREATE INDEX payment_creation ON payment_intents(tenant_id,at DESC,intent_id) WHERE version=1`,
  `CREATE TABLE payment_events(
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    intent_id uuid NOT NULL,
    intent_version integer NOT NULL,
    type text NOT NULL CHECK (type='capture'),
    amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
    currency text NOT NULL,
    currency_scale smallint NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL CHECK (isfinite(at) AND at=date_trunc('milliseconds',at)),
    PRIMARY KEY (tenant_id,event_id),
    UNIQUE (tenant_id,intent_id,type),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,intent_id,intent_version) REFERENCES payment_intents(tenant_id,intent_id,version) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY (tenant_id,request_id) REFERENCES payment_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
   )`,
  `CREATE FUNCTION public.wimblo_crm_payment_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    prior record; party record; receipt jsonb;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Payment history is immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Payment tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF TG_WHEN='AFTER' THEN
     IF TG_TABLE_NAME='payment_requests' THEN
      IF NOT EXISTS(SELECT 1 FROM public.payment_intents i WHERE i.tenant_id=NEW.tenant_id AND i.request_id=NEW.request_id) THEN
       RAISE EXCEPTION 'Payment receipt requires its history' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
      END IF;
      RETURN NULL;
     END IF;
     IF TG_TABLE_NAME='payment_events' THEN
      IF NOT restoring THEN RETURN NULL; END IF;
     ELSE
      receipt:=jsonb_build_object('requestId',NEW.request_id,'intentId',NEW.intent_id,'version',NEW.version,'status',NEW.status,'replayed',false);
      IF NOT EXISTS(SELECT 1 FROM public.payment_requests r WHERE r.tenant_id=NEW.tenant_id AND r.request_id=NEW.request_id
        AND r.actor_identity_id=NEW.actor_identity_id AND r.at=NEW.at AND r.result=receipt) THEN
       RAISE EXCEPTION 'Payment requires its matching receipt' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
      END IF;
      IF NEW.status='simulated' AND NOT EXISTS(SELECT 1 FROM public.payment_events e WHERE e.tenant_id=NEW.tenant_id
        AND e.intent_id=NEW.intent_id AND e.intent_version=NEW.version AND e.type='capture'
        AND e.amount_minor=NEW.amount_minor AND e.currency=NEW.currency AND e.currency_scale=NEW.currency_scale AND e.request_id=NEW.request_id) THEN
       RAISE EXCEPTION 'Payment requires its matching simulated capture' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
      END IF;
      IF NOT restoring THEN RETURN NULL; END IF;
     END IF;
    ELSIF restoring THEN
     -- Defer historical checks until every revision, event and receipt is loaded.
     RETURN NEW;
    ELSE
     IF coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
       OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='payments' AND state='enabled' FOR SHARE) THEN
      RAISE EXCEPTION 'Payments require current administrator access' USING ERRCODE='42501';
     END IF;
     -- Event time is supplied by the verified test adapter, independent of transaction time.
     IF TG_TABLE_NAME<>'payment_events' THEN
      IF actor IS DISTINCT FROM NEW.actor_identity_id THEN RAISE EXCEPTION 'Payment actor mismatch' USING ERRCODE='42501'; END IF;
      IF date_trunc('milliseconds',NEW.at) IS DISTINCT FROM date_trunc('milliseconds',transaction_timestamp()) THEN
       RAISE EXCEPTION 'Use the current transaction time for payments' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
      END IF;
      IF TG_TABLE_NAME='payment_requests' THEN RETURN NEW; END IF;
     END IF;
    END IF;

    IF TG_TABLE_NAME='payment_events' THEN
     IF NOT EXISTS(SELECT 1 FROM public.payment_intents i WHERE i.tenant_id=NEW.tenant_id AND i.intent_id=NEW.intent_id
        AND i.version=NEW.intent_version AND i.status='simulated' AND i.amount_minor=NEW.amount_minor
        AND i.currency=NEW.currency AND i.currency_scale=NEW.currency_scale AND i.request_id=NEW.request_id
        AND (restoring OR (i.actor_identity_id=actor AND i.xmin=pg_current_xact_id()::xid))) THEN
      RAISE EXCEPTION 'Capture requires its matching simulated payment' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
     END IF;
     RETURN NEW;
    END IF;

    SELECT i.* INTO prior FROM public.payment_intents i WHERE i.tenant_id=NEW.tenant_id AND i.intent_id=NEW.intent_id
      AND (NOT restoring OR i.version<NEW.version) ORDER BY i.version DESC LIMIT 1;
    IF NEW.version<>coalesce(prior.version,0)+1 OR (NEW.version=1)<>(NEW.status='prepared')
      OR (NEW.version>1 AND (prior.status<>'prepared' OR NEW.at<prior.at OR NEW.party_id<>prior.party_id
       OR NEW.party_version<>prior.party_version OR NEW.amount_minor<>prior.amount_minor
       OR NEW.currency<>prior.currency OR NEW.currency_scale<>prior.currency_scale)) THEN
     RAISE EXCEPTION 'Invalid payment intent revision' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
    END IF;
    SELECT p.version,p.status,p.import_retired_at,((p.party_type='person' AND NOT person.is_deceased)
       OR (p.party_type='organization' AND org.party_id IS NOT NULL)) AS available INTO party
      FROM public.parties p LEFT JOIN public.people person USING(tenant_id,party_id)
      LEFT JOIN public.organizations org USING(tenant_id,party_id)
      WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id FOR SHARE OF p;
    IF party.version IS NULL OR party.version<NEW.party_version OR party.status='merged' OR party.import_retired_at IS NOT NULL
      OR (NOT restoring AND NEW.status<>'cancelled' AND (party.version<>NEW.party_version OR party.status<>'active' OR party.available IS DISTINCT FROM true)) THEN
     RAISE EXCEPTION 'Payment requires its current eligible party' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
  ...['payment_requests','payment_intents','payment_events'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
   // Unbound tenant sessions support archive recovery and verified event replay.
   // Definer checks must see dependencies even when the module is unavailable.
   `CREATE POLICY ${table}_administrator ON ${table} AS RESTRICTIVE FOR SELECT USING(
     nullif(current_setting('wimblo.actor_identity_id',true),'') IS NULL OR
     current_user=(SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid='public.${table}'::regclass) OR
     ((SELECT public.wimblo_crm_customization_role(nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid)) IN ('owner','admin')
      AND EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=public.wimblo_current_tenant()
       AND module_key='payments' AND state IN ('enabled','suspended','retiring'))))`,
   `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
   `CREATE TRIGGER payment_guard BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_payment_guard()`,
   `CREATE TRIGGER payment_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_payment_guard()`,
   `CREATE CONSTRAINT TRIGGER payment_receipt AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED
     FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_payment_guard()`
  ]),
  // Import reversal runs with invoker rights. Never expose a hidden row or
  // mistake a restricted administrator-only read for a missing dependency.
  `CREATE FUNCTION public.wimblo_crm_import_payment_dependency(requested_party uuid) RETURNS boolean
   LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
    SELECT EXISTS (SELECT 1 FROM public.payment_intents WHERE tenant_id=public.wimblo_current_tenant() AND party_id=requested_party)
   $fn$`,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_import_payment_dependency(uuid) FROM PUBLIC`,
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
       OR EXISTS(SELECT 1 FROM public.payment_intents WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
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
      OR public.wimblo_crm_import_payment_dependency(requested_party)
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
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=69 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(70,'payment-adjustments',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing payment-adjustments' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  // Existing captures remain revision two. Later test events each
  // consume exactly one new revision, with no change to prior history.
  `ALTER TABLE payment_events
    DROP CONSTRAINT payment_events_tenant_id_intent_id_type_key,
    DROP CONSTRAINT payment_events_type_check,
    ADD CONSTRAINT payment_event_kind CHECK ((intent_version=2 AND type='capture') OR
      (intent_version>2 AND type IN ('refund','dispute','release','loss'))),
    ADD CONSTRAINT payment_event_revision UNIQUE (tenant_id,intent_id,intent_version)`,
  `CREATE OR REPLACE FUNCTION public.wimblo_crm_payment_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    prior record; party record; receipt jsonb;
    prior_count bigint; available numeric; disputed numeric;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Payment history is immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Payment tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF TG_WHEN='AFTER' THEN
     IF TG_TABLE_NAME='payment_requests' THEN
      IF NOT EXISTS(SELECT 1 FROM public.payment_intents i WHERE i.tenant_id=NEW.tenant_id AND i.request_id=NEW.request_id) THEN
       RAISE EXCEPTION 'Payment receipt requires its history' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
      END IF;
      RETURN NULL;
     END IF;
     IF TG_TABLE_NAME='payment_events' THEN
      IF NOT restoring THEN RETURN NULL; END IF;
     ELSE
      receipt:=jsonb_build_object('requestId',NEW.request_id,'intentId',NEW.intent_id,'version',NEW.version,'status',NEW.status,'replayed',false);
      IF NOT EXISTS(SELECT 1 FROM public.payment_requests r WHERE r.tenant_id=NEW.tenant_id AND r.request_id=NEW.request_id
        AND r.actor_identity_id=NEW.actor_identity_id AND r.at=NEW.at AND r.result=receipt) THEN
       RAISE EXCEPTION 'Payment requires its matching receipt' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
      END IF;
      IF NEW.status='simulated' AND NOT EXISTS(SELECT 1 FROM public.payment_events e WHERE e.tenant_id=NEW.tenant_id
        AND e.intent_id=NEW.intent_id AND e.intent_version=NEW.version
        AND (NEW.version>2 OR (e.type='capture' AND e.amount_minor=NEW.amount_minor))
        AND e.currency=NEW.currency AND e.currency_scale=NEW.currency_scale AND e.request_id=NEW.request_id) THEN
       IF NEW.version>2 THEN
        RAISE EXCEPTION 'Payment requires its matching adjustment' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
       END IF;
       RAISE EXCEPTION 'Payment requires its matching simulated capture' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
      END IF;
      IF NOT restoring THEN RETURN NULL; END IF;
     END IF;
    ELSIF restoring THEN
     -- Defer historical checks until every revision, event and receipt is loaded.
     RETURN NEW;
    ELSE
     IF coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
       OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='payments' AND state='enabled' FOR SHARE) THEN
      RAISE EXCEPTION 'Payments require current administrator access' USING ERRCODE='42501';
     END IF;
     -- Event time is supplied by the verified test adapter, independent of transaction time.
     IF TG_TABLE_NAME<>'payment_events' THEN
      IF actor IS DISTINCT FROM NEW.actor_identity_id THEN RAISE EXCEPTION 'Payment actor mismatch' USING ERRCODE='42501'; END IF;
      IF date_trunc('milliseconds',NEW.at) IS DISTINCT FROM date_trunc('milliseconds',transaction_timestamp()) THEN
       RAISE EXCEPTION 'Use the current transaction time for payments' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
      END IF;
      IF TG_TABLE_NAME='payment_requests' THEN RETURN NEW; END IF;
     END IF;
    END IF;

    IF TG_TABLE_NAME='payment_events' THEN
     IF NOT EXISTS(SELECT 1 FROM public.payment_intents i WHERE i.tenant_id=NEW.tenant_id AND i.intent_id=NEW.intent_id
        AND i.version=NEW.intent_version AND i.status='simulated'
        AND (NEW.intent_version>2 OR i.amount_minor=NEW.amount_minor)
        AND i.currency=NEW.currency AND i.currency_scale=NEW.currency_scale AND i.request_id=NEW.request_id
        AND (restoring OR (i.actor_identity_id=actor AND i.xmin=pg_current_xact_id()::xid))) THEN
      RAISE EXCEPTION 'Event requires its matching simulated payment' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
     END IF;
     IF NEW.intent_version>2 THEN
      -- Only earlier revisions contribute, including during unordered recovery.
      -- A loss consumes an existing hold. Only a release restores availability.
      SELECT count(*),
        coalesce(sum(CASE e.type WHEN 'capture' THEN e.amount_minor WHEN 'release' THEN e.amount_minor
          WHEN 'refund' THEN -e.amount_minor WHEN 'dispute' THEN -e.amount_minor ELSE 0 END),0),
        coalesce(sum(CASE e.type WHEN 'dispute' THEN e.amount_minor WHEN 'release' THEN -e.amount_minor
          WHEN 'loss' THEN -e.amount_minor ELSE 0 END),0)
       INTO prior_count,available,disputed
       FROM public.payment_events e WHERE e.tenant_id=NEW.tenant_id AND e.intent_id=NEW.intent_id AND e.intent_version<NEW.intent_version;
      IF prior_count<>NEW.intent_version-2
        OR (NEW.type IN ('refund','dispute') AND NEW.amount_minor>available)
        OR (NEW.type='dispute' AND disputed<>0)
        OR (NEW.type IN ('release','loss') AND NEW.amount_minor<>disputed) THEN
       RAISE EXCEPTION 'Invalid simulated payment adjustment balance' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
      END IF;
     END IF;
     RETURN NEW;
    END IF;

    SELECT i.* INTO prior FROM public.payment_intents i WHERE i.tenant_id=NEW.tenant_id AND i.intent_id=NEW.intent_id
      AND (NOT restoring OR i.version<NEW.version) ORDER BY i.version DESC LIMIT 1;
    IF NEW.version<>coalesce(prior.version,0)+1 OR (NEW.version=1)<>(NEW.status='prepared')
      OR (NEW.version=2 AND prior.status<>'prepared')
      OR (NEW.version>2 AND (prior.status<>'simulated' OR NEW.status<>'simulated'))
      OR (NEW.version>1 AND (NEW.at<prior.at OR NEW.party_id<>prior.party_id
       OR NEW.party_version<>prior.party_version OR NEW.amount_minor<>prior.amount_minor
       OR NEW.currency<>prior.currency OR NEW.currency_scale<>prior.currency_scale)) THEN
     RAISE EXCEPTION 'Invalid payment intent revision' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
    END IF;
    SELECT p.version,p.status,p.import_retired_at,((p.party_type='person' AND NOT person.is_deceased)
       OR (p.party_type='organization' AND org.party_id IS NOT NULL)) AS available INTO party
      FROM public.parties p LEFT JOIN public.people person USING(tenant_id,party_id)
      LEFT JOIN public.organizations org USING(tenant_id,party_id)
      WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id FOR SHARE OF p;
    IF party.version IS NULL OR party.version<NEW.party_version OR party.status='merged' OR party.import_retired_at IS NOT NULL
      OR (NOT restoring AND NEW.version<=2 AND NEW.status<>'cancelled' AND (party.version<>NEW.party_version OR party.status<>'active' OR party.available IS DISTINCT FROM true)) THEN
     RAISE EXCEPTION 'Payment requires its current eligible party' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=70 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(71,'payment-settlements',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing payment-settlements' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE payment_settlements(
    tenant_id uuid NOT NULL,
    settlement_id uuid NOT NULL,
    version integer NOT NULL CHECK (version>=1),
    action text NOT NULL CHECK (action IN ('create','match','unmatch','post')),
    status text NOT NULL CHECK (status IN ('unmatched','matched','posted')),
    intent_id uuid,
    intent_version integer,
    currency text NOT NULL,
    currency_scale smallint NOT NULL,
    gross_minor bigint NOT NULL CHECK (gross_minor BETWEEN 1 AND 9007199254740991),
    fee_minor bigint NOT NULL CHECK (fee_minor BETWEEN 0 AND 9007199254740991),
    refund_minor bigint NOT NULL CHECK (refund_minor BETWEEN 0 AND 9007199254740991),
    loss_minor bigint NOT NULL CHECK (loss_minor BETWEEN 0 AND 9007199254740991),
    net_minor bigint NOT NULL CHECK (net_minor BETWEEN 0 AND 9007199254740991),
    posting_id uuid,
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
    PRIMARY KEY (tenant_id,settlement_id,version),
    UNIQUE (tenant_id,request_id),
    UNIQUE (tenant_id,posting_id),
    FOREIGN KEY (tenant_id,intent_id,intent_version) REFERENCES payment_intents(tenant_id,intent_id,version),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES payment_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED,
    CHECK (net_minor=gross_minor-fee_minor-refund_minor-loss_minor),
    CHECK ((status='unmatched')=(intent_id IS NULL) AND (intent_id IS NULL)=(intent_version IS NULL)),
    CHECK ((status='posted')=(posting_id IS NOT NULL)),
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
  `CREATE INDEX payment_settlement_matches ON payment_settlements(tenant_id,intent_id,intent_version) WHERE intent_id IS NOT NULL`,
  `CREATE INDEX payment_settlement_creation ON payment_settlements(tenant_id,at DESC,settlement_id) WHERE version=1`,
  `CREATE TABLE payment_postings(
    tenant_id uuid NOT NULL,
    posting_id uuid NOT NULL,
    settlement_id uuid NOT NULL,
    settlement_version integer NOT NULL,
    intent_id uuid NOT NULL,
    intent_version integer NOT NULL,
    currency text NOT NULL,
    currency_scale smallint NOT NULL,
    net_minor bigint NOT NULL CHECK (net_minor BETWEEN 0 AND 9007199254740991),
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
    PRIMARY KEY (tenant_id,posting_id),
    UNIQUE (tenant_id,intent_id),
    UNIQUE (tenant_id,settlement_id),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,settlement_id,settlement_version) REFERENCES payment_settlements(tenant_id,settlement_id,version),
    FOREIGN KEY (tenant_id,intent_id,intent_version) REFERENCES payment_intents(tenant_id,intent_id,version),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES payment_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
   )`,
  `CREATE OR REPLACE FUNCTION public.wimblo_crm_payment_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    prior record; party record; receipt jsonb;
    prior_count bigint; available numeric; disputed numeric;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Payment history is immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Payment tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF TG_WHEN='AFTER' THEN
     IF TG_TABLE_NAME='payment_requests' THEN
      IF NOT EXISTS(SELECT 1 FROM public.payment_intents i WHERE i.tenant_id=NEW.tenant_id AND i.request_id=NEW.request_id)
        AND NOT EXISTS(SELECT 1 FROM public.payment_settlements s WHERE s.tenant_id=NEW.tenant_id AND s.request_id=NEW.request_id) THEN
       RAISE EXCEPTION 'Payment receipt requires its history' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
      END IF;
      RETURN NULL;
     END IF;
     IF TG_TABLE_NAME='payment_events' THEN
      IF NOT restoring THEN RETURN NULL; END IF;
     ELSE
      receipt:=jsonb_build_object('requestId',NEW.request_id,'intentId',NEW.intent_id,'version',NEW.version,'status',NEW.status,'replayed',false);
      IF NOT EXISTS(SELECT 1 FROM public.payment_requests r WHERE r.tenant_id=NEW.tenant_id AND r.request_id=NEW.request_id
        AND r.actor_identity_id=NEW.actor_identity_id AND r.at=NEW.at AND r.result=receipt) THEN
       RAISE EXCEPTION 'Payment requires its matching receipt' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
      END IF;
      IF NEW.status='simulated' AND NOT EXISTS(SELECT 1 FROM public.payment_events e WHERE e.tenant_id=NEW.tenant_id
        AND e.intent_id=NEW.intent_id AND e.intent_version=NEW.version
        AND (NEW.version>2 OR (e.type='capture' AND e.amount_minor=NEW.amount_minor))
        AND e.currency=NEW.currency AND e.currency_scale=NEW.currency_scale AND e.request_id=NEW.request_id) THEN
       IF NEW.version>2 THEN
        RAISE EXCEPTION 'Payment requires its matching adjustment' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
       END IF;
       RAISE EXCEPTION 'Payment requires its matching simulated capture' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
      END IF;
      IF NOT restoring THEN RETURN NULL; END IF;
     END IF;
    ELSIF restoring THEN
     -- Defer historical checks until every revision, event and receipt is loaded.
     RETURN NEW;
    ELSE
     IF coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
       OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='payments' AND state='enabled' FOR SHARE) THEN
      RAISE EXCEPTION 'Payments require current administrator access' USING ERRCODE='42501';
     END IF;
     -- Event time is supplied by the verified test adapter, independent of transaction time.
     IF TG_TABLE_NAME<>'payment_events' THEN
      IF actor IS DISTINCT FROM NEW.actor_identity_id THEN RAISE EXCEPTION 'Payment actor mismatch' USING ERRCODE='42501'; END IF;
      IF date_trunc('milliseconds',NEW.at) IS DISTINCT FROM date_trunc('milliseconds',transaction_timestamp()) THEN
       RAISE EXCEPTION 'Use the current transaction time for payments' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
      END IF;
      IF TG_TABLE_NAME='payment_requests' THEN RETURN NEW; END IF;
     END IF;
    END IF;

    IF TG_TABLE_NAME='payment_events' THEN
     IF NOT EXISTS(SELECT 1 FROM public.payment_intents i WHERE i.tenant_id=NEW.tenant_id AND i.intent_id=NEW.intent_id
        AND i.version=NEW.intent_version AND i.status='simulated'
        AND (NEW.intent_version>2 OR i.amount_minor=NEW.amount_minor)
        AND i.currency=NEW.currency AND i.currency_scale=NEW.currency_scale AND i.request_id=NEW.request_id
        AND (restoring OR (i.actor_identity_id=actor AND i.xmin=pg_current_xact_id()::xid))) THEN
      RAISE EXCEPTION 'Event requires its matching simulated payment' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
     END IF;
     IF NEW.intent_version>2 THEN
      -- Only earlier revisions contribute, including during unordered recovery.
      -- A loss consumes an existing hold. Only a release restores availability.
      SELECT count(*),
        coalesce(sum(CASE e.type WHEN 'capture' THEN e.amount_minor WHEN 'release' THEN e.amount_minor
          WHEN 'refund' THEN -e.amount_minor WHEN 'dispute' THEN -e.amount_minor ELSE 0 END),0),
        coalesce(sum(CASE e.type WHEN 'dispute' THEN e.amount_minor WHEN 'release' THEN -e.amount_minor
          WHEN 'loss' THEN -e.amount_minor ELSE 0 END),0)
       INTO prior_count,available,disputed
       FROM public.payment_events e WHERE e.tenant_id=NEW.tenant_id AND e.intent_id=NEW.intent_id AND e.intent_version<NEW.intent_version;
      IF prior_count<>NEW.intent_version-2
        OR (NEW.type IN ('refund','dispute') AND NEW.amount_minor>available)
        OR (NEW.type='dispute' AND disputed<>0)
        OR (NEW.type IN ('release','loss') AND NEW.amount_minor<>disputed) THEN
       RAISE EXCEPTION 'Invalid simulated payment adjustment balance' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
      END IF;
     END IF;
     RETURN NEW;
    END IF;

    SELECT i.* INTO prior FROM public.payment_intents i WHERE i.tenant_id=NEW.tenant_id AND i.intent_id=NEW.intent_id
      AND (NOT restoring OR i.version<NEW.version) ORDER BY i.version DESC LIMIT 1;
    IF NEW.version<>coalesce(prior.version,0)+1 OR (NEW.version=1)<>(NEW.status='prepared')
      OR (NEW.version=2 AND prior.status<>'prepared')
      OR (NEW.version>2 AND (prior.status<>'simulated' OR NEW.status<>'simulated'))
      OR (NEW.version>1 AND (NEW.at<prior.at OR NEW.party_id<>prior.party_id
       OR NEW.party_version<>prior.party_version OR NEW.amount_minor<>prior.amount_minor
       OR NEW.currency<>prior.currency OR NEW.currency_scale<>prior.currency_scale)) THEN
     RAISE EXCEPTION 'Invalid payment intent revision' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
    END IF;
    -- Later corrections require every preceding match to have been
    -- explicitly released, including when historical rows arrive unordered.
    IF NEW.version>2 AND EXISTS(
      SELECT 1 FROM public.payment_settlements m
      WHERE m.tenant_id=NEW.tenant_id AND m.intent_id=NEW.intent_id AND m.action='match'
        AND m.intent_version<NEW.version AND NOT EXISTS(
         SELECT 1 FROM public.payment_settlements u WHERE u.tenant_id=m.tenant_id AND u.settlement_id=m.settlement_id
          AND u.version=m.version+1 AND u.action='unmatch' AND u.at<=NEW.at)) THEN
     RAISE EXCEPTION 'Payment intent is locked for reconciliation' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
    END IF;
    SELECT p.version,p.status,p.import_retired_at,((p.party_type='person' AND NOT person.is_deceased)
       OR (p.party_type='organization' AND org.party_id IS NOT NULL)) AS available INTO party
      FROM public.parties p LEFT JOIN public.people person USING(tenant_id,party_id)
      LEFT JOIN public.organizations org USING(tenant_id,party_id)
      WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id FOR SHARE OF p;
    IF party.version IS NULL OR party.version<NEW.party_version OR party.status='merged' OR party.import_retired_at IS NOT NULL
      OR (NOT restoring AND NEW.version<=2 AND NEW.status<>'cancelled' AND (party.version<>NEW.party_version OR party.status<>'active' OR party.available IS DISTINCT FROM true)) THEN
     RAISE EXCEPTION 'Payment requires its current eligible party' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
  `CREATE FUNCTION public.wimblo_crm_payment_settlement_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    prior record; captured record; receipt jsonb; released_at timestamptz;
    event_count bigint; refunded numeric; lost numeric; disputed numeric;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Settlement history is immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Settlement tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF TG_WHEN='AFTER' THEN
     IF TG_TABLE_NAME='payment_settlements' THEN
      receipt:=jsonb_build_object('requestId',NEW.request_id,'settlementId',NEW.settlement_id,'version',NEW.version,
       'status',NEW.status,'postingId',NEW.posting_id,'replayed',false);
      IF NOT EXISTS(SELECT 1 FROM public.payment_requests r WHERE r.tenant_id=NEW.tenant_id AND r.request_id=NEW.request_id
        AND r.actor_identity_id=NEW.actor_identity_id AND r.at=NEW.at AND r.result=receipt) THEN
       RAISE EXCEPTION 'Settlement requires its matching receipt' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
      END IF;
      IF NEW.action='post' AND NOT EXISTS(SELECT 1 FROM public.payment_postings p
        WHERE p.tenant_id=NEW.tenant_id AND p.settlement_id=NEW.settlement_id AND p.settlement_version=NEW.version
          AND p.posting_id=NEW.posting_id AND p.request_id=NEW.request_id) THEN
       RAISE EXCEPTION 'Settlement requires its matching posting' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
      END IF;
     END IF;
     IF NOT restoring THEN RETURN NULL; END IF;
    ELSIF restoring THEN
     RETURN NEW;
    ELSE
     IF NEW.actor_identity_id IS DISTINCT FROM actor OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
       OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='payments' AND state='enabled' FOR SHARE) THEN
      RAISE EXCEPTION 'Settlement requires current administrator access' USING ERRCODE='42501';
     END IF;
     IF date_trunc('milliseconds',NEW.at) IS DISTINCT FROM date_trunc('milliseconds',transaction_timestamp()) THEN
      RAISE EXCEPTION 'Use the current transaction time for settlements' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
     END IF;
    END IF;

    IF TG_TABLE_NAME='payment_postings' THEN
     IF NOT EXISTS(SELECT 1 FROM public.payment_settlements s WHERE s.tenant_id=NEW.tenant_id AND s.settlement_id=NEW.settlement_id
       AND s.version=NEW.settlement_version AND s.status='posted' AND s.posting_id=NEW.posting_id
       AND s.intent_id=NEW.intent_id AND s.intent_version=NEW.intent_version AND s.net_minor=NEW.net_minor
       AND s.currency=NEW.currency AND s.currency_scale=NEW.currency_scale AND s.at=NEW.at
       AND s.actor_identity_id=NEW.actor_identity_id AND s.request_id=NEW.request_id
       AND (restoring OR s.xmin=pg_current_xact_id()::xid)) THEN
      RAISE EXCEPTION 'Posting must match its settlement' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
     END IF;
     RETURN NEW;
    END IF;

    SELECT s.* INTO prior FROM public.payment_settlements s WHERE s.tenant_id=NEW.tenant_id AND s.settlement_id=NEW.settlement_id
      AND (NOT restoring OR s.version<NEW.version) ORDER BY s.version DESC LIMIT 1;
    IF NEW.version<>coalesce(prior.version,0)+1 OR (NEW.version=1)<>(NEW.action='create')
      OR NEW.at<prior.at OR NEW.currency<>prior.currency OR NEW.currency_scale<>prior.currency_scale
      OR NEW.gross_minor<>prior.gross_minor OR NEW.fee_minor<>prior.fee_minor OR NEW.refund_minor<>prior.refund_minor
      OR NEW.loss_minor<>prior.loss_minor OR NEW.net_minor<>prior.net_minor
      OR (NEW.action='create' AND NEW.status<>'unmatched')
      OR (NEW.action='match' AND (prior.status<>'unmatched' OR NEW.status<>'matched'))
      OR (NEW.action='unmatch' AND (prior.status<>'matched' OR NEW.status<>'unmatched'))
      OR (NEW.action='post' AND (prior.status<>'matched' OR NEW.status<>'posted'
        OR NEW.intent_id IS DISTINCT FROM prior.intent_id OR NEW.intent_version IS DISTINCT FROM prior.intent_version)) THEN
     RAISE EXCEPTION 'Invalid settlement revision' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
    END IF;
    IF NEW.action IN ('create','unmatch') THEN RETURN NEW; END IF;

    -- A match holds its exact intent version until an explicit unmatch.
    -- Posting keeps the hold permanently. Replay checks each past interval,
    -- including ones superseded by a later adjustment or a different match.
    IF restoring AND NEW.action='match' THEN
     SELECT u.at INTO released_at FROM public.payment_settlements u
      WHERE u.tenant_id=NEW.tenant_id AND u.settlement_id=NEW.settlement_id AND u.version=NEW.version+1 AND u.action='unmatch';
    END IF;
    SELECT i.* INTO captured FROM public.payment_intents i WHERE i.tenant_id=NEW.tenant_id
      AND i.intent_id=NEW.intent_id AND i.version=NEW.intent_version;
    IF captured.version IS NULL OR captured.status<>'simulated' OR NEW.at<captured.at
      OR captured.amount_minor<>NEW.gross_minor OR captured.currency<>NEW.currency OR captured.currency_scale<>NEW.currency_scale
      OR EXISTS(SELECT 1 FROM public.payment_intents i WHERE i.tenant_id=NEW.tenant_id AND i.intent_id=NEW.intent_id
        AND i.version>NEW.intent_version AND (released_at IS NULL OR i.at<released_at)) THEN
     RAISE EXCEPTION 'Settlement must match the current simulated intent' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
    END IF;
    IF NEW.action='match' AND EXISTS(
      SELECT 1 FROM public.payment_settlements m WHERE m.tenant_id=NEW.tenant_id AND m.intent_id=NEW.intent_id
        AND m.action='match' AND m.settlement_id<>NEW.settlement_id AND (released_at IS NULL OR m.at<released_at)
        AND NOT EXISTS(SELECT 1 FROM public.payment_settlements u WHERE u.tenant_id=m.tenant_id
          AND u.settlement_id=m.settlement_id AND u.version=m.version+1 AND u.action='unmatch' AND u.at<=NEW.at)) THEN
     RAISE EXCEPTION 'Payment intent is already matched' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
    END IF;
    SELECT count(*),coalesce(sum(e.amount_minor) FILTER (WHERE e.type='refund'),0),
      coalesce(sum(e.amount_minor) FILTER (WHERE e.type='loss'),0),
      coalesce(sum(CASE e.type WHEN 'dispute' THEN e.amount_minor WHEN 'release' THEN -e.amount_minor
        WHEN 'loss' THEN -e.amount_minor ELSE 0 END),0)
     INTO event_count,refunded,lost,disputed FROM public.payment_events e
     WHERE e.tenant_id=NEW.tenant_id AND e.intent_id=NEW.intent_id AND e.intent_version<=NEW.intent_version;
    IF event_count<>NEW.intent_version-1 OR disputed<>0 OR refunded<>NEW.refund_minor OR lost<>NEW.loss_minor THEN
     RAISE EXCEPTION 'Settlement does not reconcile to simulation history' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
  ...['payment_settlements','payment_postings'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
   // Unbound tenant sessions support archive recovery and verified event replay.
   `CREATE POLICY ${table}_administrator ON ${table} AS RESTRICTIVE FOR SELECT USING(
     nullif(current_setting('wimblo.actor_identity_id',true),'') IS NULL OR
     current_user=(SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid='public.${table}'::regclass) OR
     ((SELECT public.wimblo_crm_customization_role(nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid)) IN ('owner','admin')
      AND EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=public.wimblo_current_tenant()
       AND module_key='payments' AND state IN ('enabled','suspended','retiring'))))`,
   `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
   `CREATE TRIGGER payment_guard BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_payment_settlement_guard()`,
   `CREATE TRIGGER payment_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_payment_settlement_guard()`,
   `CREATE CONSTRAINT TRIGGER payment_receipt AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED
     FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_payment_settlement_guard()`
  ]),
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=71 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(72,'payment-sources',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing payment-sources' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE payment_source_events(
    tenant_id uuid NOT NULL,
    settlement_id uuid NOT NULL,
    version integer NOT NULL CHECK (version>=1),
    kind text NOT NULL CHECK (kind IN ('gift','dues')),
    gift_id uuid,
    enrollment_id uuid,
    term_version integer,
    source_version integer NOT NULL CHECK (source_version>=1),
    linked boolean NOT NULL,
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
    PRIMARY KEY (tenant_id,settlement_id,version),
    UNIQUE (tenant_id,request_id),
    CHECK ((kind='gift' AND gift_id IS NOT NULL AND enrollment_id IS NULL AND term_version IS NULL)
        OR (kind='dues' AND gift_id IS NULL AND enrollment_id IS NOT NULL AND term_version IS NOT NULL)),
    FOREIGN KEY (tenant_id,settlement_id) REFERENCES payment_postings(tenant_id,settlement_id),
    FOREIGN KEY (tenant_id,gift_id) REFERENCES fundraising_gifts(tenant_id,gift_id),
    FOREIGN KEY (tenant_id,enrollment_id,term_version,source_version) REFERENCES membership_dues(tenant_id,enrollment_id,term_version,version),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES payment_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
   )`,
  `CREATE INDEX payment_source_gifts ON payment_source_events(tenant_id,gift_id) WHERE linked AND kind='gift'`,
  `CREATE INDEX payment_source_dues ON payment_source_events(tenant_id,enrollment_id,term_version) WHERE linked AND kind='dues'`,
  `CREATE FUNCTION public.wimblo_crm_payment_source_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    prior record; posted record; g record; released_at timestamptz;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Payment source history is immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Payment source tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF TG_TABLE_NAME='payment_requests' THEN
     IF NOT EXISTS(SELECT 1 FROM public.payment_intents i WHERE i.tenant_id=NEW.tenant_id AND i.request_id=NEW.request_id)
       AND NOT EXISTS(SELECT 1 FROM public.payment_settlements s WHERE s.tenant_id=NEW.tenant_id AND s.request_id=NEW.request_id)
       AND NOT EXISTS(SELECT 1 FROM public.payment_source_events l WHERE l.tenant_id=NEW.tenant_id AND l.request_id=NEW.request_id) THEN
      RAISE EXCEPTION 'Payment receipt requires its history' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
     END IF;
     RETURN NULL;
    END IF;
    IF TG_WHEN='AFTER' THEN
     IF NOT EXISTS(SELECT 1 FROM public.payment_requests r WHERE r.tenant_id=NEW.tenant_id AND r.request_id=NEW.request_id
       AND r.actor_identity_id=NEW.actor_identity_id AND r.at=NEW.at AND r.result=jsonb_build_object(
        'requestId',NEW.request_id,'settlementId',NEW.settlement_id,'version',NEW.version,'linked',NEW.linked,'replayed',false)) THEN
      RAISE EXCEPTION 'Source comparison requires its matching receipt' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
     END IF;
     IF NOT restoring THEN RETURN NULL; END IF;
    ELSIF restoring THEN
     RETURN NEW;
    ELSE
     IF NEW.actor_identity_id IS DISTINCT FROM actor OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
       OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='payments' AND state='enabled' FOR SHARE)
       OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id
         AND module_key=CASE WHEN NEW.kind='dues' THEN 'membership' ELSE 'fundraising' END AND state='enabled' FOR SHARE) THEN
      RAISE EXCEPTION 'Source comparison requires administrator and module access' USING ERRCODE='42501';
     END IF;
     IF date_trunc('milliseconds',NEW.at) IS DISTINCT FROM date_trunc('milliseconds',transaction_timestamp()) THEN
      RAISE EXCEPTION 'Use the current transaction time for comparisons' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
     END IF;
    END IF;

    SELECT m.* INTO prior FROM public.payment_source_events m WHERE m.tenant_id=NEW.tenant_id AND m.settlement_id=NEW.settlement_id
     AND (NOT restoring OR m.version<NEW.version) ORDER BY m.version DESC LIMIT 1;
    IF NEW.version<>coalesce(prior.version,0)+1 OR NEW.at<prior.at OR NEW.linked=coalesce(prior.linked,false)
       OR (NOT NEW.linked AND (NEW.kind,NEW.gift_id,NEW.enrollment_id,NEW.term_version,NEW.source_version)
        IS DISTINCT FROM (prior.kind,prior.gift_id,prior.enrollment_id,prior.term_version,prior.source_version)) THEN
     RAISE EXCEPTION 'Invalid payment source revision' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
    END IF;
    -- Unlink only the exact prior snapshot, even after source deactivation.
    IF NOT NEW.linked THEN RETURN NEW; END IF;
    SELECT s.gross_minor,s.currency,s.currency_scale,i.party_id INTO posted FROM public.payment_postings p
     JOIN public.payment_settlements s ON s.tenant_id=p.tenant_id AND s.settlement_id=p.settlement_id AND s.version=p.settlement_version
     JOIN public.payment_intents i ON i.tenant_id=p.tenant_id AND i.intent_id=p.intent_id AND i.version=p.intent_version
     WHERE p.tenant_id=NEW.tenant_id AND p.settlement_id=NEW.settlement_id AND p.at<=NEW.at
       AND s.status='posted' AND s.refund_minor=0 AND s.loss_minor=0;
    IF posted.party_id IS NULL OR (NOT restoring AND NOT EXISTS(
      SELECT 1 FROM public.parties p LEFT JOIN public.people person USING(tenant_id,party_id)
       LEFT JOIN public.organizations org USING(tenant_id,party_id)
       WHERE p.tenant_id=NEW.tenant_id AND p.party_id=posted.party_id AND p.status='active' AND p.import_retired_at IS NULL
        AND ((p.party_type='person' AND NOT person.is_deceased) OR (p.party_type='organization' AND org.party_id IS NOT NULL))
       FOR SHARE OF p)) THEN
     RAISE EXCEPTION 'Comparison requires an eligible posting and payer' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
    END IF;

    IF NEW.kind='gift' THEN
     SELECT f.* INTO g FROM public.fundraising_gifts f WHERE f.tenant_id=NEW.tenant_id AND f.gift_id=NEW.gift_id FOR SHARE;
     -- A later gift revision may be voided, refunded or edited. Do not
     -- infer that its updated values were present in the historical gift.
     IF posted.currency_scale<>2 OR g.version IS NULL OR g.version<NEW.source_version
       OR ((NOT restoring OR g.version=NEW.source_version) AND (g.version<>NEW.source_version OR g.status<>'posted'
        OR g.gift_type IN ('in_kind','fee_payment') OR g.payment_method='in_kind'
        OR g.gift_date>(NEW.at AT TIME ZONE 'UTC')::date OR g.party_id<>posted.party_id
        OR g.amount_cents<>posted.gross_minor OR g.currency<>posted.currency)) THEN
      RAISE EXCEPTION 'Payment comparison requires an eligible matching gift' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
     END IF;
    ELSIF NOT EXISTS(SELECT 1 FROM public.membership_dues d JOIN public.membership_terms term
       ON term.tenant_id=d.tenant_id AND term.enrollment_id=d.enrollment_id AND term.version=d.term_version
       WHERE d.tenant_id=NEW.tenant_id AND d.enrollment_id=NEW.enrollment_id AND d.term_version=NEW.term_version
        AND d.version=NEW.source_version AND d.at<=NEW.at AND d.status='assessed' AND term.party_id=posted.party_id
        AND d.amount_minor=posted.gross_minor AND d.currency=posted.currency AND d.currency_scale=posted.currency_scale)
      OR EXISTS(SELECT 1 FROM public.membership_dues n WHERE n.tenant_id=NEW.tenant_id AND n.enrollment_id=NEW.enrollment_id
        AND n.term_version=NEW.term_version AND n.version>NEW.source_version AND (NOT restoring OR n.at<NEW.at))
      OR EXISTS(SELECT 1 FROM public.membership_terms t WHERE t.tenant_id=NEW.tenant_id AND t.enrollment_id=NEW.enrollment_id
        AND t.action='cancel' AND (NOT restoring OR t.at<NEW.at)) THEN
     RAISE EXCEPTION 'Payment comparison requires an eligible matching assessment' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
    END IF;

    IF restoring THEN
     SELECT u.at INTO released_at FROM public.payment_source_events u WHERE u.tenant_id=NEW.tenant_id
       AND u.settlement_id=NEW.settlement_id AND u.version=NEW.version+1 AND NOT u.linked;
    END IF;
    IF EXISTS(SELECT 1 FROM public.payment_source_events m WHERE m.tenant_id=NEW.tenant_id AND m.linked
       AND m.settlement_id<>NEW.settlement_id AND (released_at IS NULL OR m.at<released_at)
       AND ((NEW.kind='gift' AND m.kind='gift' AND m.gift_id=NEW.gift_id)
         OR (NEW.kind='dues' AND m.kind='dues' AND m.enrollment_id=NEW.enrollment_id AND m.term_version=NEW.term_version))
       AND NOT EXISTS(SELECT 1 FROM public.payment_source_events u WHERE u.tenant_id=m.tenant_id
        AND u.settlement_id=m.settlement_id AND u.version=m.version+1 AND NOT u.linked AND u.at<=NEW.at)) THEN
     RAISE EXCEPTION 'Source is already linked to a posting' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
  `DROP TRIGGER payment_receipt ON payment_requests`,
  `CREATE CONSTRAINT TRIGGER payment_receipt AFTER INSERT ON payment_requests DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_payment_source_guard()`,
  // A stale comparison must not silently become current again. These
  // fields also bind the version shown before the first comparison.
  `CREATE FUNCTION public.wimblo_crm_payment_gift_revision() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   BEGIN
    IF NEW.version<OLD.version OR (NEW.version=OLD.version AND
       (NEW.tenant_id,NEW.gift_id,NEW.party_id,NEW.gift_date,NEW.amount_cents,NEW.currency,NEW.gift_type,NEW.payment_method,NEW.status)
        IS DISTINCT FROM
       (OLD.tenant_id,OLD.gift_id,OLD.party_id,OLD.gift_date,OLD.amount_cents,OLD.currency,OLD.gift_type,OLD.payment_method,OLD.status)) THEN
     RAISE EXCEPTION 'Gift changes require a new version' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
  `CREATE TRIGGER payment_gift_revision BEFORE UPDATE ON fundraising_gifts FOR EACH ROW
    EXECUTE FUNCTION public.wimblo_crm_payment_gift_revision()`,
  // Prevent a void or cancellation that started before the comparison from
  // acquiring the shared gate later and invalidating its historical ordering.
  // A suspended Payments module must not hide those rows from this check.
  `CREATE FUNCTION public.wimblo_crm_payment_dues_chronology() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   DECLARE affected_term integer;
   BEGIN
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Membership tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF TG_TABLE_NAME='membership_dues' THEN affected_term:=NEW.term_version; END IF;
    IF EXISTS(SELECT 1 FROM public.payment_source_events m
       WHERE m.tenant_id=NEW.tenant_id AND m.enrollment_id=NEW.enrollment_id AND m.kind='dues' AND m.linked
        AND (affected_term IS NULL OR m.term_version=affected_term) AND m.at>NEW.at) THEN
     RAISE EXCEPTION 'Membership changed during comparison' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_payment_dues_chronology() FROM PUBLIC`,
  `CREATE TRIGGER payment_dues_chronology BEFORE INSERT ON membership_dues FOR EACH ROW
    WHEN (NEW.status='void') EXECUTE FUNCTION public.wimblo_crm_payment_dues_chronology()`,
  `CREATE TRIGGER payment_term_chronology BEFORE INSERT ON membership_terms FOR EACH ROW
    WHEN (NEW.action='cancel') EXECUTE FUNCTION public.wimblo_crm_payment_dues_chronology()`,
  ...['payment_source_events'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
   // Unbound tenant sessions support archive recovery and verified event replay.
   `CREATE POLICY ${table}_administrator ON ${table} AS RESTRICTIVE FOR SELECT USING(
     nullif(current_setting('wimblo.actor_identity_id',true),'') IS NULL OR
     current_user=(SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid='public.${table}'::regclass) OR
     ((SELECT public.wimblo_crm_customization_role(nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid)) IN ('owner','admin')
      AND EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=public.wimblo_current_tenant()
       AND module_key='payments' AND state IN ('enabled','suspended','retiring'))))`,
   `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
   `CREATE TRIGGER payment_guard BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_payment_source_guard()`,
   `CREATE TRIGGER payment_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_payment_source_guard()`,
   `CREATE CONSTRAINT TRIGGER payment_receipt AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED
     FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_payment_source_guard()`
  ]),
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=72 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ])
 ];
}
