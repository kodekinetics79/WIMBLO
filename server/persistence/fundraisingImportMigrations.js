// Forward-only extension of migration 47. Existing batches keep the original
// scalar designation shape; split batches conserve exact immutable allocation facts.
export const fundraisingImportMigrations=migration=>[
 migration(74,'fundraising-gift-import-split-allocations',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'Resolve schema drift before extending fundraising-gift-imports' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE OR REPLACE FUNCTION public.wimblo_gift_import_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    doc jsonb; ids text[]; n integer; total numeric; source_row jsonb; parts jsonb; allocations jsonb;
   BEGIN
    IF TG_OP<>'INSERT' THEN
     RAISE EXCEPTION 'Gift import history is append-only' USING ERRCODE='23514';
    END IF;
    IF NOT restoring AND (
      NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() OR
      NEW.actor_identity_id IS DISTINCT FROM nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid OR
      coalesce(public.wimblo_crm_customization_role(NEW.actor_identity_id),'') NOT IN ('owner','admin') OR
      NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='fundraising' AND state='enabled' FOR SHARE)
    ) THEN RAISE EXCEPTION 'Gift import requires an active administrator' USING ERRCODE='42501'; END IF;
    doc:=NEW.summary;
    IF (doc @> jsonb_build_object('batchId',NEW.batch_id,'reviewToken',NEW.review_token,'committed',true,'replayed',false,'receiptCount',0)
      AND doc - ARRAY['batchId','reviewToken','committed','replayed','receiptCount','currency','count','totalCents','rows','designations','pledges','giftIds']='{}'::jsonb
      AND doc->>'currency' ~ '^[A-Z]{3}$' AND jsonb_typeof(doc->'giftIds')='array'
      AND jsonb_typeof(doc->'rows')='array' AND jsonb_typeof(doc->'designations')='array' AND jsonb_typeof(doc->'pledges')='array'
     ) IS NOT TRUE THEN RAISE EXCEPTION 'Invalid gift import summary' USING ERRCODE='23514'; END IF;
    ids:=ARRAY(SELECT jsonb_array_elements_text(doc->'giftIds'));
    n:=cardinality(ids);
    IF n NOT BETWEEN 1 AND 100 OR jsonb_array_length(doc->'rows')<>n OR doc->'count' IS DISTINCT FROM to_jsonb(n)
     OR (SELECT count(DISTINCT id) FROM unnest(ids) id)<>n
     OR EXISTS(SELECT 1 FROM public.fundraising_gift_imports b WHERE b.tenant_id=NEW.tenant_id AND (b.summary->'giftIds') ?| ids)
    THEN RAISE EXCEPTION 'Invalid or repeated gift import references' USING ERRCODE='23514'; END IF;

    -- Validate historical allocation facts on fresh insert and restore.
    -- The restore branch never treats the possibly corrected live ledger as the original snapshot.
    FOR source_row IN SELECT value FROM jsonb_array_elements(doc->'rows') LOOP
     IF jsonb_typeof(source_row) IS DISTINCT FROM 'object' OR
        jsonb_typeof(source_row->'amountCents') IS DISTINCT FROM 'number'
      THEN RAISE EXCEPTION 'Invalid gift import row' USING ERRCODE='23514'; END IF;
     IF (source_row->>'amountCents')::numeric NOT BETWEEN 1 AND 1000000000000 OR
        (source_row->>'amountCents')::numeric<>trunc((source_row->>'amountCents')::numeric)
      THEN RAISE EXCEPTION 'Invalid gift import row amount' USING ERRCODE='23514'; END IF;
     IF (source_row ? 'campaignId') IS DISTINCT FROM (source_row ? 'campaignName') OR
       (source_row ? 'campaignId' AND (coalesce(source_row->>'campaignId','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' OR
        jsonb_typeof(source_row->'campaignName') IS DISTINCT FROM 'string' OR coalesce(btrim(source_row->>'campaignName'),'')=''))
       THEN RAISE EXCEPTION 'Invalid gift import campaign' USING ERRCODE='23514'; END IF;
     IF source_row ? 'allocations' THEN
      IF jsonb_typeof(source_row->'allocations') IS DISTINCT FROM 'array' OR source_row ? 'designationId' OR
       source_row ? 'designationName' OR source_row->'pledgeId' IS DISTINCT FROM 'null'::jsonb
       THEN RAISE EXCEPTION 'Invalid split gift import shape' USING ERRCODE='23514'; END IF;
      parts:=source_row->'allocations';
      IF jsonb_array_length(parts) NOT BETWEEN 2 AND 100 THEN
       RAISE EXCEPTION 'Invalid split gift allocation count' USING ERRCODE='23514'; END IF;
     ELSE
      parts:=jsonb_build_array(jsonb_build_object('designationId',source_row->'designationId','name',source_row->'designationName','amountCents',source_row->'amountCents'));
     END IF;
     IF EXISTS(SELECT 1 FROM jsonb_array_elements(parts) a WHERE jsonb_typeof(a) IS DISTINCT FROM 'object'
       OR a - ARRAY['designationId','name','amountCents'] <> '{}'::jsonb
       OR coalesce(a->>'designationId','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR jsonb_typeof(a->'name') IS DISTINCT FROM 'string' OR coalesce(btrim(a->>'name'),'')=''
       OR jsonb_typeof(a->'amountCents') IS DISTINCT FROM 'number')
      THEN RAISE EXCEPTION 'Invalid gift import allocation facts' USING ERRCODE='23514'; END IF;
     IF EXISTS(SELECT 1 FROM jsonb_array_elements(parts) a WHERE (a->>'amountCents')::numeric NOT BETWEEN 1 AND 1000000000000
        OR (a->>'amountCents')::numeric<>trunc((a->>'amountCents')::numeric)) OR
        (SELECT count(DISTINCT a->>'designationId') FROM jsonb_array_elements(parts) a)<>jsonb_array_length(parts) OR
        (SELECT sum((a->>'amountCents')::numeric) FROM jsonb_array_elements(parts) a) IS DISTINCT FROM (source_row->>'amountCents')::numeric OR
        EXISTS(SELECT 1 FROM (SELECT a->>'designationId' AS id,lag(a->>'designationId') OVER(ORDER BY seq) AS previous
         FROM jsonb_array_elements(parts) WITH ORDINALITY AS item(a,seq)) ordered WHERE previous>=id)
      THEN RAISE EXCEPTION 'Gift import allocations do not add up exactly' USING ERRCODE='23514'; END IF;
    END LOOP;

    SELECT jsonb_agg(jsonb_build_object('seq',seq,'designationId',a->'designationId','name',a->'name','amountCents',a->'amountCents')) INTO allocations
     FROM jsonb_array_elements(doc->'rows') WITH ORDINALITY AS item(r,seq)
     CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN r ? 'allocations' THEN r->'allocations'
       ELSE jsonb_build_array(jsonb_build_object('designationId',r->'designationId','name',r->'designationName','amountCents',r->'amountCents')) END) a;

    SELECT sum((r->>'amountCents')::numeric) INTO total FROM jsonb_array_elements(doc->'rows') r;
    IF total IS NULL OR doc->'totalCents' IS DISTINCT FROM to_jsonb(total) OR
     EXISTS(SELECT 1 FROM jsonb_array_elements(doc->'rows') WITH ORDINALITY AS item(r,seq)
      LEFT JOIN public.fundraising_gifts g ON g.tenant_id=NEW.tenant_id AND g.gift_id=ids[seq]::uuid
      WHERE g.gift_id IS NULL OR ids[seq] IS DISTINCT FROM g.gift_id::text OR g.recorded_by_identity_id<>NEW.actor_identity_id
       OR g.idempotency_key IS DISTINCT FROM 'gift-import:'||encode(sha256(convert_to(r->>'externalRef','UTF8')),'hex')
       OR g.currency IS DISTINCT FROM doc->>'currency' OR r->>'externalRef' IS NULL
       -- Historical gifts can be adjusted, reassigned or voided after import.
       OR (NOT restoring AND (g.version<>1 OR g.status<>'posted' OR g.gift_type<>'cash'
        OR g.external_ref IS DISTINCT FROM r->>'externalRef' OR g.party_id::text IS DISTINCT FROM r->>'partyId' OR to_char(g.gift_date,'YYYY-MM-DD') IS DISTINCT FROM r->>'giftDate'
        OR g.pledge_id::text IS DISTINCT FROM r->>'pledgeId' OR g.payment_method IS DISTINCT FROM r->>'paymentMethod'
        OR g.campaign_id::text IS DISTINCT FROM r->>'campaignId'
        OR (g.campaign_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.fundraising_campaigns c
         WHERE c.tenant_id=g.tenant_id AND c.campaign_id=g.campaign_id AND c.name=r->>'campaignName'))
        OR g.amount_cents IS DISTINCT FROM (r->>'amountCents')::numeric
        OR EXISTS(SELECT 1 FROM public.fundraising_receipts x WHERE x.tenant_id=g.tenant_id AND x.gift_id=g.gift_id)
        OR EXISTS(SELECT 1 FROM public.fundraising_annual_receipt_gifts x WHERE x.tenant_id=g.tenant_id AND x.gift_id=g.gift_id))))
    THEN RAISE EXCEPTION 'Gift import does not reconcile to posted gifts' USING ERRCODE='23514'; END IF;
    IF NOT restoring AND EXISTS(
      WITH expected AS (SELECT ids[(a->>'seq')::int]::uuid AS gift_id,(a->>'designationId')::uuid AS designation_id,a->>'name' AS name,(a->>'amountCents')::numeric AS cents
        FROM jsonb_array_elements(allocations) a),
      recorded AS (SELECT a.gift_id,a.designation_id,d.name,a.amount_cents::numeric AS cents FROM public.fundraising_gift_allocations a
       JOIN public.fundraising_designations d ON d.tenant_id=a.tenant_id AND d.designation_id=a.designation_id
       WHERE a.tenant_id=NEW.tenant_id AND a.gift_id=ANY(ids::uuid[]) AND a.currency=doc->>'currency')
      (SELECT * FROM expected EXCEPT ALL SELECT * FROM recorded) UNION ALL (SELECT * FROM recorded EXCEPT ALL SELECT * FROM expected)
     ) THEN RAISE EXCEPTION 'Gift import does not reconcile to posted allocations' USING ERRCODE='23514'; END IF;
    IF EXISTS(SELECT 1 FROM jsonb_array_elements(doc->'designations') d WHERE jsonb_typeof(d) IS DISTINCT FROM 'object'
       OR jsonb_typeof(d->'name') IS DISTINCT FROM 'string' OR coalesce(btrim(d->>'name'),'')=''
       OR coalesce(d->>'designationId','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR jsonb_typeof(d->'amountCents') IS DISTINCT FROM 'number')
      OR (SELECT count(DISTINCT d->>'designationId') FROM jsonb_array_elements(doc->'designations') d)<>jsonb_array_length(doc->'designations')
     THEN RAISE EXCEPTION 'Invalid gift import designation summary' USING ERRCODE='23514'; END IF;
    IF EXISTS(
      WITH expected AS (SELECT a->>'designationId' AS id,a->>'name' AS name,sum((a->>'amountCents')::numeric) AS cents FROM jsonb_array_elements(allocations) a GROUP BY 1,2),
      reported AS (SELECT d->>'designationId' AS id,d->>'name' AS name,(d->>'amountCents')::numeric AS cents FROM jsonb_array_elements(doc->'designations') d)
      (SELECT * FROM expected EXCEPT ALL SELECT * FROM reported) UNION ALL (SELECT * FROM reported EXCEPT ALL SELECT * FROM expected)
    ) THEN RAISE EXCEPTION 'Gift import designation totals differ' USING ERRCODE='23514'; END IF;
    IF EXISTS(
      WITH expected AS (SELECT r->>'pledgeId' AS id,sum((r->>'amountCents')::numeric) AS cents FROM jsonb_array_elements(doc->'rows') r WHERE r->>'pledgeId' IS NOT NULL GROUP BY 1),
      reported AS (SELECT p->>'pledgeId' AS id,(p->>'beforeCents')::numeric-(p->>'afterCents')::numeric AS cents FROM jsonb_array_elements(doc->'pledges') p)
      (SELECT * FROM expected EXCEPT ALL SELECT * FROM reported) UNION ALL (SELECT * FROM reported EXCEPT ALL SELECT * FROM expected)
    ) THEN RAISE EXCEPTION 'Gift import pledge totals differ' USING ERRCODE='23514'; END IF;
    RETURN NEW;
   END $fn$`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=74 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(75,'fundraising-historical-pledge-imports',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'Resolve schema drift before installing historical pledge imports' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `ALTER TABLE public.fundraising_pledges
    ADD COLUMN import_source_sha256 text,
    ADD COLUMN import_external_ref text,
    ADD COLUMN import_idempotency_key text,
    ADD COLUMN pledge_request_sha256 text,
    ADD CONSTRAINT fundraising_pledge_import_shape CHECK(
      (import_source_sha256 IS NULL AND import_external_ref IS NULL AND import_idempotency_key IS NULL AND pledge_request_sha256 IS NULL)
      OR (import_source_sha256 ~ '^[a-f0-9]{64}$' AND pledge_request_sha256 ~ '^[a-f0-9]{64}$'
        AND char_length(import_external_ref) BETWEEN 1 AND 200 AND char_length(import_idempotency_key) BETWEEN 1 AND 200
        AND import_idempotency_key='pledge-import:'||import_external_ref))`,
  `CREATE UNIQUE INDEX fundraising_pledge_import_source_uidx ON public.fundraising_pledges(tenant_id,import_source_sha256)
    WHERE import_source_sha256 IS NOT NULL`,
  `CREATE UNIQUE INDEX fundraising_pledge_import_reference_uidx ON public.fundraising_pledges(tenant_id,import_external_ref)
    WHERE import_external_ref IS NOT NULL`,
  `CREATE UNIQUE INDEX fundraising_pledge_import_key_uidx ON public.fundraising_pledges(tenant_id,import_idempotency_key)
    WHERE import_idempotency_key IS NOT NULL`,
  `CREATE FUNCTION public.wimblo_historical_pledge_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
   BEGIN
    IF TG_OP='INSERT' AND NEW.import_source_sha256 IS NOT NULL THEN
     IF NOT restoring AND (
       NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() OR
       coalesce(public.wimblo_crm_customization_role(NEW.created_by_identity_id),'') NOT IN ('owner','admin') OR
       NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='fundraising' AND state='enabled' FOR SHARE)
     ) THEN RAISE EXCEPTION 'Historical pledge import requires an active administrator' USING ERRCODE='42501'; END IF;
     IF NEW.status<>'active' OR NOT EXISTS(SELECT 1 FROM public.parties p WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id AND p.status='active')
       OR (NEW.designation_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.fundraising_designations d WHERE d.tenant_id=NEW.tenant_id AND d.designation_id=NEW.designation_id AND d.status='active'))
       OR (NEW.campaign_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.fundraising_campaigns c WHERE c.tenant_id=NEW.tenant_id AND c.campaign_id=NEW.campaign_id))
     THEN RAISE EXCEPTION 'Historical pledge references are unavailable' USING ERRCODE='23514'; END IF;
    ELSIF TG_OP='UPDATE' AND (OLD.import_source_sha256 IS DISTINCT FROM NEW.import_source_sha256 OR OLD.import_external_ref IS DISTINCT FROM NEW.import_external_ref
      OR OLD.import_idempotency_key IS DISTINCT FROM NEW.import_idempotency_key OR OLD.pledge_request_sha256 IS DISTINCT FROM NEW.pledge_request_sha256) THEN
     RAISE EXCEPTION 'Historical pledge provenance is immutable' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
   END $fn$`,
  `CREATE TRIGGER historical_pledge_validate BEFORE INSERT OR UPDATE ON public.fundraising_pledges FOR EACH ROW EXECUTE FUNCTION public.wimblo_historical_pledge_guard()`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=75 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(76,'fundraising-historical-pledge-trusted-actor',[
  // Migration 75 checked tenant and administrator role but did not bind the
  // claimed creator to the transaction actor. Keep it checksum-pinned and repair
  // the guard forward using the same trusted-context contract as migration 74.
  `CREATE OR REPLACE FUNCTION public.wimblo_historical_pledge_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
   BEGIN
    IF TG_OP='INSERT' AND NEW.import_source_sha256 IS NOT NULL THEN
     IF NOT restoring AND (
       NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() OR
       NEW.created_by_identity_id IS DISTINCT FROM nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid OR
       coalesce(public.wimblo_crm_customization_role(NEW.created_by_identity_id),'') NOT IN ('owner','admin') OR
       NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='fundraising' AND state='enabled' FOR SHARE)
     ) THEN RAISE EXCEPTION 'Historical pledge import requires an active administrator' USING ERRCODE='42501'; END IF;
     IF NEW.status<>'active' OR NOT EXISTS(SELECT 1 FROM public.parties p WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id AND p.status='active')
       OR (NEW.designation_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.fundraising_designations d WHERE d.tenant_id=NEW.tenant_id AND d.designation_id=NEW.designation_id AND d.status='active'))
       OR (NEW.campaign_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.fundraising_campaigns c WHERE c.tenant_id=NEW.tenant_id AND c.campaign_id=NEW.campaign_id))
     THEN RAISE EXCEPTION 'Historical pledge references are unavailable' USING ERRCODE='23514'; END IF;
    ELSIF TG_OP='UPDATE' AND (OLD.created_by_identity_id IS DISTINCT FROM NEW.created_by_identity_id
      OR OLD.import_source_sha256 IS DISTINCT FROM NEW.import_source_sha256 OR OLD.import_external_ref IS DISTINCT FROM NEW.import_external_ref
      OR OLD.import_idempotency_key IS DISTINCT FROM NEW.import_idempotency_key OR OLD.pledge_request_sha256 IS DISTINCT FROM NEW.pledge_request_sha256) THEN
     RAISE EXCEPTION 'Historical pledge provenance and creator are immutable' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
   END $fn$`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=76 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(77,'fundraising-ledger-guard-repair',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'Resolve schema drift before repairing the fundraising ledger guards' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  // A bounced cheque on a cancelled or over-filled pledge must still be voidable, refundable and correctable downwards.
  `CREATE OR REPLACE FUNCTION wimblo_pledge_linked_gift_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    DECLARE
     v_pledge record;
     v_received bigint;
     v_adds boolean:=true;
    BEGIN
     IF NEW.pledge_id IS NULL OR NEW.status<>'posted' THEN RETURN NEW; END IF;
     IF TG_OP='UPDATE' THEN
      v_adds:=NEW.pledge_id IS DISTINCT FROM OLD.pledge_id OR NEW.party_id<>OLD.party_id OR NEW.currency<>OLD.currency
       OR NEW.amount_cents>OLD.amount_cents OR OLD.status<>'posted';
     END IF;
     SELECT party_id,currency,amount_cents,status INTO v_pledge FROM public.fundraising_pledges WHERE tenant_id=NEW.tenant_id AND pledge_id=NEW.pledge_id;
     IF NOT FOUND THEN RAISE EXCEPTION 'Pledge was not found' USING ERRCODE='23503'; END IF;
     IF v_adds AND v_pledge.status='cancelled' THEN
      RAISE EXCEPTION 'A cancelled pledge cannot receive a gift' USING ERRCODE='23514',CONSTRAINT='fundraising_gift_pledge_capacity';
     END IF;
     IF NEW.party_id<>v_pledge.party_id OR NEW.currency<>v_pledge.currency THEN
      RAISE EXCEPTION 'A pledge gift must match donor and currency' USING ERRCODE='23514',CONSTRAINT='fundraising_gift_pledge_capacity';
     END IF;
     SELECT COALESCE(sum(amount_cents),0) INTO v_received FROM public.fundraising_gifts
      WHERE tenant_id=NEW.tenant_id AND pledge_id=NEW.pledge_id AND status='posted' AND gift_id<>NEW.gift_id;
     IF v_adds AND v_received+NEW.amount_cents>v_pledge.amount_cents THEN
      RAISE EXCEPTION 'A pledge cannot receive more than its committed amount' USING ERRCODE='23514',CONSTRAINT='fundraising_gift_pledge_capacity';
     END IF;
     RETURN NEW;
    END
   $fn$`,
  // Check the changed gift only; a gift that no longer exists has nothing to balance.
  `CREATE OR REPLACE FUNCTION wimblo_fundraising_allocations_balance() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    DECLARE
     v_tenant uuid;
     v_gift uuid;
     v_old_tenant uuid;
     v_old_gift uuid;
    BEGIN
     IF TG_OP<>'DELETE' THEN v_tenant:=NEW.tenant_id; v_gift:=NEW.gift_id; END IF;
     IF TG_OP<>'INSERT' THEN v_old_tenant:=OLD.tenant_id; v_old_gift:=OLD.gift_id; END IF;
     IF EXISTS (
      SELECT 1 FROM public.fundraising_gifts g
      LEFT JOIN public.fundraising_gift_allocations a ON a.tenant_id=g.tenant_id AND a.gift_id=g.gift_id
      WHERE (g.tenant_id=v_tenant AND g.gift_id=v_gift) OR (g.tenant_id=v_old_tenant AND g.gift_id=v_old_gift)
      GROUP BY g.tenant_id,g.gift_id,g.amount_cents
      HAVING count(a.gift_id)<1 OR count(a.gift_id)>100 OR COALESCE(sum(a.amount_cents),0)<>g.amount_cents
     ) THEN
      RAISE EXCEPTION 'Gift allocations must be 1 to 100 lines that add up to the gift amount' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_gift_allocations_balance';
     END IF;
     RETURN NULL;
    END
   $fn$`,
  // One legacy export file holds many pledges. Reference and idempotency key stay unique.
  `DROP INDEX public.fundraising_pledge_import_source_uidx`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=77 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ])
];
