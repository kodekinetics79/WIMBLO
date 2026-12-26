// C1: merge people and keep their history: groups (81), writes on retained people (82), the new merge, which no runtime role may run yet (83),
// events and volunteering (84), membership, service, payments, marketing, reminders and lead conversion (85).
// Every migration here opens with the merge-inventory drift check and re-pins it to its own number.
export const driftCheck=area=>`DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'Resolve schema drift before extending ${area}' USING ERRCODE='23514';
    END IF;
   END $ddl$`;
export const repin=version=>`DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=${version} AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`;
export const patchFunction=(signature,before,after)=>`DO $ddl$ DECLARE original text:=pg_get_functiondef('${signature}'::regprocedure); updated text; BEGIN
    updated:=replace(original,$before$${before}$before$,$after$${after}$after$);
    IF original=updated THEN RAISE EXCEPTION 'Unexpected definition of ${signature.split('(')[0]}' USING ERRCODE='23514'; END IF;
    EXECUTE updated;
   END $ddl$`;
export const partyMergeMigrations=migration=>[
 migration(81,'crm-merged-person-groups',[
 driftCheck('merged person groups'),
 // Survivor first, then every record merged into it. An unknown, unmerged or foreign ID returns only itself.
 `CREATE FUNCTION public.wimblo_crm_party_group(p uuid) RETURNS uuid[] LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $function$
   DECLARE tenant uuid:=public.wimblo_current_tenant(); members uuid[]; layer uuid[]; up uuid:=p; next_id uuid; seen uuid[]:=ARRAY[p];
   BEGIN
    LOOP
     SELECT m.target_party_id INTO next_id FROM public.crm_party_merges m WHERE m.tenant_id=tenant AND m.source_party_id=up;
     EXIT WHEN next_id IS NULL;
     IF next_id=ANY(seen) THEN RAISE EXCEPTION 'Merge lineage contains a loop' USING ERRCODE='23514',CONSTRAINT='crm_merge_lineage_loop'; END IF;
     seen:=seen||next_id; up:=next_id;
    END LOOP;
    members:=ARRAY[up]; layer:=members;
    LOOP
     layer:=ARRAY(SELECT m.source_party_id FROM public.crm_party_merges m WHERE m.tenant_id=tenant AND m.target_party_id=ANY(layer) ORDER BY m.source_party_id);
     EXIT WHEN cardinality(layer)=0;
     members:=members||layer;
    END LOOP;
    RETURN members;
   END $function$`,
 `CREATE FUNCTION public.wimblo_crm_same_person(a uuid,b uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $function$
   SELECT a=b OR (a IS NOT NULL AND b IS NOT NULL AND b=ANY(public.wimblo_crm_party_group(a))) $function$`,
 `CREATE FUNCTION public.wimblo_crm_party_survivors() RETURNS TABLE(party_id uuid,survivor_party_id uuid) LANGUAGE sql STABLE SET search_path=pg_catalog AS $function$
   SELECT m.source_party_id,(public.wimblo_crm_party_group(m.source_party_id))[1] FROM public.crm_party_merges m WHERE m.tenant_id=public.wimblo_current_tenant() $function$`,
 `ALTER TABLE crm_party_merges DROP CONSTRAINT crm_party_merges_policy_version_check, ADD CONSTRAINT crm_party_merges_policy_version_check CHECK (policy_version IN ('unreferenced-v1','history-v2'))`,
 `ALTER TABLE fundraising_gifts ADD CONSTRAINT fundraising_gifts_pledge_fkey FOREIGN KEY (tenant_id,pledge_id) REFERENCES fundraising_pledges(tenant_id,pledge_id) ON DELETE RESTRICT NOT VALID`,
 `ALTER TABLE fundraising_gifts VALIDATE CONSTRAINT fundraising_gifts_pledge_fkey`,
 `ALTER TABLE fundraising_gifts DROP CONSTRAINT fundraising_gifts_tenant_id_pledge_id_party_id_fkey`,
 `ALTER TABLE fundraising_pledges DROP CONSTRAINT fundraising_pledges_tenant_id_pledge_id_party_id_key`,
 patchFunction('public.wimblo_pledge_linked_gift_guard()','IF NEW.party_id<>v_pledge.party_id OR','IF NOT public.wimblo_crm_same_person(NEW.party_id,v_pledge.party_id) OR'),
 patchFunction('public.wimblo_fundraising_annual_gift_guard()','IF v_gift.party_id <> v_receipt.party_id OR','IF NOT public.wimblo_crm_same_person(v_gift.party_id,v_receipt.party_id) OR'),
 patchFunction('public.wimblo_giving_statement_gift_check()','ON g.tenant_id=s.tenant_id AND g.party_id=s.party_id','ON g.tenant_id=s.tenant_id AND public.wimblo_crm_same_person(g.party_id,s.party_id)'),
 patchFunction('public.wimblo_grant_gift_snapshot_guard()','gift.party_id IS DISTINCT FROM funder OR','public.wimblo_crm_same_person(gift.party_id,funder) IS DISTINCT FROM true OR'),
 patchFunction('public.wimblo_crm_recognition_guard()',"(NEW.kind='soft_credit' AND NEW.party_id=gift.party_id) OR","(NEW.kind='soft_credit' AND public.wimblo_crm_same_person(NEW.party_id,gift.party_id)) OR"),
 patchFunction('public.wimblo_crm_recognition_guard()',"AND p.status='active' AND p.import_retired_at IS NULL FOR SHARE)","AND p.status<>'merged' AND p.import_retired_at IS NULL FOR SHARE)"),
 patchFunction('public.wimblo_crm_recognition_guard()','AND e.gift_id=NEW.gift_id AND e.party_id=NEW.party_id AND e.kind=NEW.kind\n         AND','AND e.gift_id=NEW.gift_id AND (e.party_id=NEW.party_id OR (NOT restoring AND public.wimblo_crm_same_person(e.party_id,NEW.party_id))) AND e.kind=NEW.kind\n         AND'),
 patchFunction('public.wimblo_crm_recognition_guard()','Recognition requires an eligible gift and active party','Recognition requires an eligible gift and party'),
 // The dropped key tied every gift to its pledge's donor, whatever the gift's status; the guard must check before it skips unposted gifts.
 patchFunction('public.wimblo_pledge_linked_gift_guard()',"IF NEW.pledge_id IS NULL OR NEW.status<>'posted' THEN RETURN NEW; END IF;",`IF NEW.pledge_id IS NULL THEN RETURN NEW; END IF;
   SELECT party_id INTO v_pledge FROM public.fundraising_pledges WHERE tenant_id=NEW.tenant_id AND pledge_id=NEW.pledge_id;
   IF NOT FOUND THEN RAISE EXCEPTION 'Pledge was not found' USING ERRCODE='23503'; END IF;
   IF NOT public.wimblo_crm_same_person(NEW.party_id,v_pledge.party_id) THEN RAISE EXCEPTION 'A pledge gift must match donor and currency' USING ERRCODE='23514',CONSTRAINT='fundraising_gift_pledge_capacity'; END IF;
   IF NEW.status<>'posted' THEN RETURN NEW; END IF;`),
 // A survivor statement lists the whole group, so an earlier record's issued statement must be voided first.
 `CREATE FUNCTION public.wimblo_giving_statement_group_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $function$
   BEGIN
    IF current_user<>pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) AND EXISTS(SELECT 1 FROM public.fundraising_giving_statements s
      WHERE s.tenant_id=NEW.tenant_id AND s.party_id=ANY(public.wimblo_crm_party_group(NEW.party_id)) AND s.party_id<>NEW.party_id
       AND s.basis=NEW.basis AND s.year=NEW.year AND s.currency=NEW.currency AND s.status='issued') THEN
     RAISE EXCEPTION 'An earlier record of this person already has a statement for this year' USING ERRCODE='23505',CONSTRAINT='giving_statement_group_issued';
    END IF;
    RETURN NEW;
   END $function$`,
 `CREATE TRIGGER giving_statement_group_guard BEFORE INSERT ON fundraising_giving_statements FOR EACH ROW EXECUTE FUNCTION public.wimblo_giving_statement_group_guard()`,
 patchFunction('public.wimblo_crm_merge_inventory_fingerprint()','wimblo_crm_%','wimblo_%'),
 `REVOKE ALL ON FUNCTION public.wimblo_crm_party_group(uuid),public.wimblo_crm_same_person(uuid,uuid),public.wimblo_crm_party_survivors(),public.wimblo_giving_statement_group_guard() FROM PUBLIC`,
 repin(81)
 ]),
 migration(82,'crm-merged-person-writes',[
 driftCheck('merged person writes'),
 `CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_reference_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'wimblo_platform'
AS $function$
   DECLARE r jsonb; tenant uuid:=public.wimblo_current_tenant(); ids uuid[]; before_ids uuid[]:='{}'; id uuid; subject_ids uuid[]; own boolean; frozen boolean; continues boolean; entry public.crm_party_merges%ROWTYPE;
   BEGIN
    own:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid='public.crm_party_merges'::regclass));
    IF TG_TABLE_NAME IN ('people','organizations','crm_subjects') AND TG_OP IN ('UPDATE','DELETE') THEN
     IF (TG_OP='DELETE' OR OLD.party_id IS DISTINCT FROM NEW.party_id OR (to_jsonb(OLD)->'subject_id') IS DISTINCT FROM (to_jsonb(NEW)->'subject_id'))
       AND EXISTS(SELECT 1 FROM public.crm_party_merges WHERE tenant_id=tenant AND target_party_id=OLD.party_id) THEN
      RAISE EXCEPTION 'Merge survivor identity cannot change' USING ERRCODE='23505',CONSTRAINT='crm_merge_terminal_reference';
     END IF;
    END IF;
    -- No terminal references exist in this tenant yet. Keep tenant and grant link checks.
    IF TG_TABLE_NAME<>'grant_gift_links' AND NOT EXISTS(SELECT 1 FROM public.parties WHERE tenant_id=tenant AND status='merged') THEN
     IF (TG_OP<>'INSERT' AND OLD.tenant_id IS DISTINCT FROM tenant) OR (TG_OP<>'DELETE' AND NEW.tenant_id IS DISTINCT FROM tenant) THEN RAISE EXCEPTION 'Tenant write refused' USING ERRCODE='42501'; END IF;
     IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
    END IF;
    IF TG_TABLE_NAME='crm_subjects' AND TG_OP='UPDATE' AND own THEN
     SELECT * INTO entry FROM public.crm_party_merges WHERE tenant_id=tenant AND source_party_id=OLD.party_id;
     IF entry.merge_id IS NOT NULL AND NEW.version=entry.source_subject_version AND OLD.version=entry.source_subject_expected_version AND (to_jsonb(NEW)-ARRAY['version','updated_at'])=(to_jsonb(OLD)-ARRAY['version','updated_at']) THEN RETURN NEW; END IF;
    END IF;
    -- The retained identity never changes; restore compares it with the reviewed snapshot.
    frozen:=TG_TABLE_NAME IN ('people','organizations','crm_party_profiles');
    IF TG_TABLE_NAME='crm_subjects' AND TG_OP<>'INSERT' THEN frozen:=OLD.party_id IS NOT NULL; END IF;
    -- These rows continue a record that already exists. Everything else inserted for a merged person starts something new.
    continues:=TG_OP='INSERT' AND TG_TABLE_NAME IN ('opportunity_stage_events','crm_task_events','crm_note_revisions','crm_document_revisions',
      'fundraising_gift_allocations','fundraising_gift_adjustments','fundraising_fiscal_assignments','fundraising_receipts','fundraising_annual_receipt_gifts','fundraising_giving_statement_gifts','fundraising_events',
      'grant_documents','grant_milestones','grant_gift_links','grant_events');
    FOR r IN SELECT value FROM jsonb_array_elements(CASE WHEN TG_OP='INSERT' THEN jsonb_build_array(to_jsonb(NEW)) WHEN TG_OP='DELETE' THEN jsonb_build_array(to_jsonb(OLD)) ELSE jsonb_build_array(to_jsonb(OLD),to_jsonb(NEW)) END) LOOP
     IF (r->>'tenant_id')::uuid IS DISTINCT FROM tenant THEN RAISE EXCEPTION 'Tenant write refused' USING ERRCODE='42501'; END IF;
     IF TG_OP='INSERT' THEN
      -- A replacement annual receipt stays with the person of the receipt it replaces (the prior-receipt key proves it).
      IF TG_TABLE_NAME='fundraising_annual_receipts' AND r->>'prior_receipt_id' IS NOT NULL THEN continues:=true;
      ELSIF TG_TABLE_NAME='party_events' AND r->>'target_type'<>'party' THEN continues:=true; END IF;
     END IF;
     ids:=ARRAY[(r->>'party_id')::uuid,(r->>'from_party_id')::uuid,(r->>'to_party_id')::uuid,(r->>'funder_party_id')::uuid];
     subject_ids:=ARRAY[(r->>'subject_id')::uuid,(r->>'target_subject_id')::uuid];
     IF TG_TABLE_NAME='crm_document_revisions' THEN subject_ids:=subject_ids||ARRAY(SELECT subject_id FROM public.crm_documents WHERE tenant_id=tenant AND document_id=(r->>'document_id')::uuid); END IF;
     IF TG_TABLE_NAME='durable_jobs' THEN
      ids:=ids||ARRAY(SELECT party_id FROM public.parties WHERE tenant_id=tenant AND status='merged' AND strpos((r->'payload')::text,party_id::text)>0);
      IF (r->'payload'->>'subjectId') ~* '^[0-9a-f]{8}-[0-9a-f-]{27}$' THEN subject_ids:=array_append(subject_ids,(r->'payload'->>'subjectId')::uuid); END IF;
     END IF;
     ids:=ids||ARRAY(SELECT COALESCE(s.party_id,l.party_id,o.party_id) FROM public.crm_subjects s LEFT JOIN public.leads l ON l.tenant_id=s.tenant_id AND l.lead_id=s.lead_id LEFT JOIN public.opportunities o ON o.tenant_id=s.tenant_id AND o.opportunity_id=s.opportunity_id WHERE s.tenant_id=tenant AND s.subject_id=ANY(subject_ids)
      -- Work on a retained lead or opportunity continues; new work on the retained person's own page does not.
      AND (TG_OP<>'INSERT' OR s.party_id IS NOT NULL OR TG_TABLE_NAME='crm_import_source_mappings' OR NOT EXISTS(SELECT 1 FROM public.crm_party_merges m WHERE m.tenant_id=tenant AND m.policy_version='history-v2' AND m.source_party_id=COALESCE(l.party_id,o.party_id))));
     IF r ? 'gift_id' THEN ids:=ids||ARRAY(SELECT party_id FROM public.fundraising_gifts WHERE tenant_id=tenant AND gift_id=(r->>'gift_id')::uuid); END IF;
     IF r ? 'annual_receipt_id' THEN ids:=ids||ARRAY(SELECT party_id FROM public.fundraising_annual_receipts WHERE tenant_id=tenant AND annual_receipt_id=(r->>'annual_receipt_id')::uuid); END IF;
     IF r ? 'grant_id' THEN ids:=ids||ARRAY(SELECT funder_party_id FROM public.grant_applications WHERE tenant_id=tenant AND grant_id=(r->>'grant_id')::uuid); END IF;
     IF TG_TABLE_NAME='grant_gift_links' AND NOT EXISTS(SELECT 1 FROM public.fundraising_gifts WHERE tenant_id=tenant AND gift_id=(r->>'gift_id')::uuid) THEN RAISE EXCEPTION 'Referenced record is unavailable' USING ERRCODE='23503',CONSTRAINT='crm_merge_logical_reference'; END IF;
     IF TG_TABLE_NAME='opportunity_stage_events' THEN ids:=ids||ARRAY(SELECT party_id FROM public.opportunities WHERE tenant_id=tenant AND opportunity_id=(r->>'opportunity_id')::uuid); END IF;
     IF TG_TABLE_NAME='crm_saved_reports' THEN ids:=ids||ARRAY(SELECT party_id FROM public.parties WHERE tenant_id=tenant AND status='merged' AND strpos((r->'definition')::text,party_id::text)>0); END IF;
     IF TG_TABLE_NAME='party_events' THEN
      IF own AND r->>'action'='party.merged' AND EXISTS(SELECT 1 FROM public.crm_party_merges WHERE tenant_id=tenant AND source_party_id=(r->>'target_id')::uuid AND merge_id=(r->'details'->>'mergeId')::uuid AND actor_identity_id=(r->>'actor_identity_id')::uuid) THEN CONTINUE; END IF;
      IF r->>'target_type'='party' THEN ids:=array_append(ids,(r->>'target_id')::uuid);
      ELSIF r->>'target_type'='contact' THEN ids:=ids||ARRAY(SELECT party_id FROM public.contact_points WHERE tenant_id=tenant AND contact_id=(r->>'target_id')::uuid);
      ELSIF r->>'target_type'='relationship' THEN ids:=ids||ARRAY(SELECT unnest(ARRAY[from_party_id,to_party_id]) FROM public.relationships WHERE tenant_id=tenant AND relationship_id=(r->>'target_id')::uuid); END IF;
     END IF;
     IF TG_TABLE_NAME='fundraising_events' THEN
      IF r->>'target_type'='gift' THEN ids:=ids||ARRAY(SELECT party_id FROM public.fundraising_gifts WHERE tenant_id=tenant AND gift_id=(r->>'target_id')::uuid);
      ELSIF r->>'target_type'='pledge' THEN ids:=ids||ARRAY(SELECT party_id FROM public.fundraising_pledges WHERE tenant_id=tenant AND pledge_id=(r->>'target_id')::uuid);
      ELSIF r->>'target_type'='receipt' THEN ids:=ids||ARRAY(SELECT party_id FROM public.fundraising_receipts WHERE tenant_id=tenant AND receipt_id=(r->>'target_id')::uuid); END IF;
     END IF;
     FOR id IN SELECT DISTINCT value FROM unnest(ids) value WHERE value IS NOT NULL ORDER BY value LOOP
      IF EXISTS(SELECT 1 FROM public.parties WHERE tenant_id=tenant AND party_id=id AND status='merged')
        AND NOT (NOT frozen AND EXISTS(SELECT 1 FROM public.crm_party_merges WHERE tenant_id=tenant AND source_party_id=id AND policy_version='history-v2')
         AND (continues OR TG_OP='UPDATE' AND (r=to_jsonb(OLD) OR id=ANY(before_ids)))) THEN
       RAISE EXCEPTION 'Retained merged identity cannot receive changes' USING ERRCODE='23505',CONSTRAINT='crm_merge_terminal_reference';
      END IF;
      IF TG_OP='DELETE' AND TG_TABLE_NAME IN ('people','organizations') AND EXISTS(SELECT 1 FROM public.crm_party_merges WHERE tenant_id=tenant AND id IN(source_party_id,target_party_id)) THEN RAISE EXCEPTION 'Retained merged subtype cannot be deleted' USING ERRCODE='23505',CONSTRAINT='crm_merge_terminal_reference'; END IF;
     END LOOP;
     before_ids:=array_remove(ids,NULL); -- a NULL here would turn the refusal below into "unknown", which passes
    END LOOP;
    -- A retained record keeps every merged ID it names; moving it to someone else changes the retained history.
    IF TG_OP='UPDATE' AND EXISTS(SELECT 1 FROM unnest(ARRAY['party_id','from_party_id','to_party_id','funder_party_id','subject_id','target_subject_id']) k
      JOIN public.parties p ON p.tenant_id=tenant AND p.party_id=(to_jsonb(OLD)->>k)::uuid AND p.status='merged'
      WHERE to_jsonb(NEW)->>k IS DISTINCT FROM to_jsonb(OLD)->>k) THEN
     RAISE EXCEPTION 'Retained merged identity cannot receive changes' USING ERRCODE='23505',CONSTRAINT='crm_merge_terminal_reference';
    END IF;
    -- Reopening an ended relationship starts it again.
    IF TG_TABLE_NAME='relationships' AND TG_OP='UPDATE' THEN
     IF NEW.status='active' AND OLD.status<>'active' AND EXISTS(SELECT 1 FROM public.crm_party_merges WHERE tenant_id=tenant AND source_party_id IN(NEW.from_party_id,NEW.to_party_id)) THEN
      RAISE EXCEPTION 'Retained merged identity cannot receive changes' USING ERRCODE='23505',CONSTRAINT='crm_merge_terminal_reference';
     END IF;
    END IF;
    IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
   END $function$`,
 `CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_validate_restore()
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'wimblo_platform'
AS $function$
   DECLARE tenant uuid; entry public.crm_party_merges%ROWTYPE; snap jsonb; expected_id uuid; expected_party_version integer; expected_subject_version integer; source_now jsonb; source_subtype jsonb; source_subject jsonb; target_now jsonb; target_subtype jsonb; target_subject jsonb; reference_table text; reference_column text; has_reference boolean;
   BEGIN
    IF current_user<>pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid='public.crm_party_merges'::regclass)) THEN RAISE EXCEPTION 'Merge restore validation requires the table owner' USING ERRCODE='42501'; END IF;
    tenant:=public.wimblo_current_tenant();
    PERFORM public.wimblo_crm_write_gate();
    IF EXISTS(SELECT 1 FROM (SELECT source_party_id AS id FROM public.crm_party_merges WHERE tenant_id=tenant) p GROUP BY id HAVING count(*)<>1) THEN
     RAISE EXCEPTION 'Restored merge participation is inconsistent' USING ERRCODE='23514',CONSTRAINT='crm_merge_restore_invalid';
    END IF;
    -- Legacy merged records have no typed events. Typed history always needs its receipt.
    IF EXISTS(SELECT 1 FROM public.party_events e WHERE e.tenant_id=tenant AND e.action IN ('party.merged','party.merge_received')
      AND NOT EXISTS(SELECT 1 FROM public.crm_party_merges m WHERE m.tenant_id=e.tenant_id AND m.merge_id::text=e.details->>'mergeId'
       AND e.target_id=CASE WHEN e.action='party.merged' THEN m.source_party_id ELSE m.target_party_id END))
     OR EXISTS(SELECT 1 FROM wimblo_platform.sensitive_audit a WHERE a.tenant_id=tenant AND a.action='party.merge.committed'
      AND NOT EXISTS(SELECT 1 FROM public.crm_party_merges m WHERE m.tenant_id=a.tenant_id AND m.merge_id=a.transaction_key AND m.source_party_id::text=a.target_id)) THEN
     RAISE EXCEPTION 'Restored merge history has no matching receipt' USING ERRCODE='23514',CONSTRAINT='crm_merge_restore_invalid';
    END IF;
    -- Only a merge with history keeps the source's profile; the older merge refused a source that had one.
    IF EXISTS(SELECT 1 FROM public.crm_party_profiles f JOIN public.parties p ON p.tenant_id=f.tenant_id AND p.party_id=f.party_id WHERE f.tenant_id=tenant AND p.status='merged'
      AND NOT EXISTS(SELECT 1 FROM public.crm_party_merges m WHERE m.tenant_id=tenant AND m.source_party_id=f.party_id AND m.policy_version='history-v2')) THEN
     RAISE EXCEPTION 'Restored merged person cannot have a profile' USING ERRCODE='23514',CONSTRAINT='crm_merge_restore_invalid';
    END IF;
    FOR entry IN SELECT * FROM public.crm_party_merges WHERE tenant_id=tenant ORDER BY merge_id LOOP
     IF NOT EXISTS(SELECT 1 FROM wimblo_platform.memberships WHERE tenant_id=tenant AND identity_id=entry.actor_identity_id) THEN RAISE EXCEPTION 'Restored merge actor is missing' USING ERRCODE='23514',CONSTRAINT='crm_merge_restore_invalid'; END IF;
     FOR snap,expected_id,expected_party_version,expected_subject_version IN VALUES
      (entry.source_snapshot,entry.source_party_id,entry.source_expected_version,entry.source_subject_expected_version),
      (entry.target_snapshot,entry.target_party_id,entry.target_expected_version,entry.target_subject_expected_version)
     LOOP
      IF NOT COALESCE(
       jsonb_typeof(snap->'party')='object' AND jsonb_typeof(snap->'subtype')='object' AND jsonb_typeof(snap->'subject')='object' AND
       snap->'party'->>'tenant_id'=tenant::text AND snap->'subtype'->>'tenant_id'=tenant::text AND snap->'subject'->>'tenant_id'=tenant::text AND
       snap->'party'->>'party_id'=expected_id::text AND snap->'subtype'->>'party_id'=expected_id::text AND snap->'subject'->>'party_id'=expected_id::text AND snap->'subject'->>'subject_id'=expected_id::text AND
       snap->'party'->>'status'='active' AND snap->'party'->>'party_type' IN('person','organization') AND snap->'subject'->>'subject_type'='party' AND
       (entry.policy_version='history-v2' OR snap->'subject'->'owner_identity_id'='null'::jsonb) AND snap->'subject'->'lead_id'='null'::jsonb AND snap->'subject'->'opportunity_id'='null'::jsonb AND
       snap->'party'->>'version'=expected_party_version::text AND snap->'subject'->>'version'=expected_subject_version::text,false)
      THEN RAISE EXCEPTION 'Restored merge snapshots are inconsistent' USING ERRCODE='23514',CONSTRAINT='crm_merge_restore_invalid'; END IF;
     END LOOP;
     SELECT to_jsonb(p),CASE WHEN p.party_type='person' THEN to_jsonb(pe) ELSE to_jsonb(o) END,to_jsonb(s) INTO source_now,source_subtype,source_subject FROM public.parties p LEFT JOIN public.people pe ON pe.tenant_id=p.tenant_id AND pe.party_id=p.party_id LEFT JOIN public.organizations o ON o.tenant_id=p.tenant_id AND o.party_id=p.party_id LEFT JOIN public.crm_subjects s ON s.tenant_id=p.tenant_id AND s.party_id=p.party_id WHERE p.tenant_id=tenant AND p.party_id=entry.source_party_id;
     SELECT to_jsonb(p),CASE WHEN p.party_type='person' THEN to_jsonb(pe) ELSE to_jsonb(o) END,to_jsonb(s) INTO target_now,target_subtype,target_subject FROM public.parties p LEFT JOIN public.people pe ON pe.tenant_id=p.tenant_id AND pe.party_id=p.party_id LEFT JOIN public.organizations o ON o.tenant_id=p.tenant_id AND o.party_id=p.party_id LEFT JOIN public.crm_subjects s ON s.tenant_id=p.tenant_id AND s.party_id=p.party_id WHERE p.tenant_id=tenant AND p.party_id=entry.target_party_id;
     IF NOT COALESCE(
      entry.source_snapshot->'party'->>'party_type'=entry.target_snapshot->'party'->>'party_type' AND
      source_now->>'status'='merged' AND source_now->>'version'=entry.source_version::text AND source_subject->>'version'=entry.source_subject_version::text AND
      (source_now->>'updated_at')::timestamptz=entry.created_at AND (source_subject->>'updated_at')::timestamptz=entry.created_at AND
      (source_now-ARRAY['status','version','created_at','updated_at'])=((jsonb_build_object('import_retired_at',NULL::text) || (entry.source_snapshot->'party'))-ARRAY['status','version','created_at','updated_at']) AND (source_now->>'created_at')::timestamptz=(entry.source_snapshot->'party'->>'created_at')::timestamptz AND
      (source_subtype-ARRAY['created_at','updated_at'])=((entry.source_snapshot->'subtype')-ARRAY['created_at','updated_at']) AND (source_subtype->>'created_at')::timestamptz=(entry.source_snapshot->'subtype'->>'created_at')::timestamptz AND (source_subtype->>'updated_at')::timestamptz=(entry.source_snapshot->'subtype'->>'updated_at')::timestamptz AND
      (source_subject-ARRAY['version','created_at','updated_at'])=((entry.source_snapshot->'subject')-ARRAY['version','created_at','updated_at']) AND (source_subject->>'created_at')::timestamptz=(entry.source_snapshot->'subject'->>'created_at')::timestamptz AND
      jsonb_typeof(target_subtype)='object' AND
      (target_now->>'status'<>'merged' OR EXISTS(SELECT 1 FROM public.crm_party_merges later WHERE later.tenant_id=tenant AND later.source_party_id=entry.target_party_id AND later.created_at>entry.created_at AND later.source_expected_version>=entry.target_version)) AND target_now->>'party_type'=entry.target_snapshot->'party'->>'party_type' AND (target_now->>'version')::integer>=entry.target_version AND
      target_subject->>'subject_id'=entry.target_party_id::text AND target_subject->>'subject_type'=entry.target_snapshot->'subject'->>'subject_type' AND (target_subject->>'version')::integer>=entry.target_subject_version AND
      entry.source_version=entry.source_expected_version+1 AND entry.target_version=entry.target_expected_version+1 AND entry.source_subject_version=entry.source_subject_expected_version+1 AND entry.target_subject_version=entry.target_subject_expected_version+1,false)
     THEN RAISE EXCEPTION 'Restored merge identities or versions are inconsistent' USING ERRCODE='23514',CONSTRAINT='crm_merge_restore_invalid'; END IF;
     IF entry.policy_version='unreferenced-v1' THEN
     FOR reference_table,reference_column IN VALUES
      ('contact_points','party_id'),('relationships','from_party_id'),('relationships','to_party_id'),('leads','party_id'),('opportunities','party_id'),
      ('crm_import_source_mappings','target_subject_id'),('crm_activities','subject_id'),('crm_tasks','subject_id'),('crm_task_events','subject_id'),('crm_notes','subject_id'),('crm_note_revisions','subject_id'),('crm_attachment_links','subject_id'),('crm_ownership_events','subject_id'),('crm_documents','subject_id'),('crm_document_scans','subject_id'),
      ('fundraising_pledges','party_id'),('fundraising_gifts','party_id'),('fundraising_receipts','party_id'),('fundraising_annual_receipts','party_id'),('fundraising_giving_statements','party_id'),('grant_applications','funder_party_id')
     LOOP
      EXECUTE format('SELECT EXISTS(SELECT 1 FROM public.%I WHERE tenant_id=$1 AND %I=$2)',reference_table,reference_column) INTO has_reference USING tenant,entry.source_party_id;
      IF has_reference THEN RAISE EXCEPTION 'Restored merged source has an unsupported reference' USING ERRCODE='23514',CONSTRAINT='crm_merge_restore_invalid'; END IF;
     END LOOP;
     IF EXISTS(SELECT 1 FROM public.crm_saved_reports WHERE tenant_id=tenant AND strpos(definition::text,entry.source_party_id::text)>0) OR EXISTS(SELECT 1 FROM wimblo_platform.durable_jobs WHERE tenant_id=tenant AND strpos(payload::text,entry.source_party_id::text)>0) THEN RAISE EXCEPTION 'Restored merged source has an unsupported logical reference' USING ERRCODE='23514',CONSTRAINT='crm_merge_restore_invalid'; END IF;
     ELSIF (SELECT to_jsonb(f) FROM public.crm_party_profiles f WHERE f.tenant_id=tenant AND f.party_id=entry.source_party_id)-ARRAY['created_at','updated_at'] IS DISTINCT FROM (CASE jsonb_typeof(entry.source_snapshot->'profile') WHEN 'object' THEN (entry.source_snapshot->'profile')-ARRAY['created_at','updated_at'] END) THEN
      RAISE EXCEPTION 'Restored merged profile changed' USING ERRCODE='23514',CONSTRAINT='crm_merge_restore_invalid';
     END IF;
     IF NOT EXISTS(SELECT 1 FROM public.party_events WHERE tenant_id=tenant AND target_type='party' AND target_id=entry.source_party_id AND action='party.merged' AND actor_identity_id=entry.actor_identity_id AND at=entry.created_at AND details=jsonb_build_object('mergeId',entry.merge_id,'targetPartyId',entry.target_party_id,'reason',entry.reason)) OR
        NOT EXISTS(SELECT 1 FROM public.party_events WHERE tenant_id=tenant AND target_type='party' AND target_id=entry.target_party_id AND action='party.merge_received' AND actor_identity_id=entry.actor_identity_id AND at=entry.created_at AND details=jsonb_build_object('mergeId',entry.merge_id,'sourcePartyId',entry.source_party_id,'reason',entry.reason)) OR
        NOT EXISTS(SELECT 1 FROM wimblo_platform.sensitive_audit WHERE tenant_id=tenant AND transaction_key=entry.merge_id AND target_type='party' AND target_id=entry.source_party_id::text AND action='party.merge.committed' AND actor_identity_id=entry.actor_identity_id AND details=jsonb_build_object('mergeId',entry.merge_id,'sourcePartyId',entry.source_party_id,'targetPartyId',entry.target_party_id,'reason',entry.reason,'policy',entry.policy_version))
     THEN RAISE EXCEPTION 'Restored merge history is incomplete' USING ERRCODE='23514',CONSTRAINT='crm_merge_restore_invalid'; END IF;
    END LOOP;
   END $function$`,
 repin(82)
 ]),
 migration(83,'crm-merge-with-history',[
 driftCheck('merge with history'),
 `CREATE FUNCTION public.wimblo_crm_merge_unready(p_ids uuid[]) RETURNS text[] LANGUAGE sql STABLE SET search_path=pg_catalog AS $function$
   -- Modules whose database guards do not yet accept a merged person. Each module's own slice removes its line.
   SELECT coalesce(array_agg(module ORDER BY module),'{}') FROM (
    SELECT 'events' AS module WHERE EXISTS(SELECT 1 FROM public.event_registrations WHERE tenant_id=public.wimblo_current_tenant() AND party_id=ANY(p_ids)) OR EXISTS(SELECT 1 FROM public.event_sponsorships WHERE tenant_id=public.wimblo_current_tenant() AND party_id=ANY(p_ids))
    UNION ALL SELECT 'volunteering' WHERE EXISTS(SELECT 1 FROM public.volunteer_signups WHERE tenant_id=public.wimblo_current_tenant() AND party_id=ANY(p_ids)) OR EXISTS(SELECT 1 FROM public.volunteer_self_access WHERE tenant_id=public.wimblo_current_tenant() AND party_id=ANY(p_ids))
    UNION ALL SELECT 'membership' WHERE EXISTS(SELECT 1 FROM public.membership_terms WHERE tenant_id=public.wimblo_current_tenant() AND party_id=ANY(p_ids))
    UNION ALL SELECT 'service' WHERE EXISTS(SELECT 1 FROM public.service_cases WHERE tenant_id=public.wimblo_current_tenant() AND party_id=ANY(p_ids))
    UNION ALL SELECT 'payments' WHERE EXISTS(SELECT 1 FROM public.payment_intents WHERE tenant_id=public.wimblo_current_tenant() AND party_id=ANY(p_ids))
    UNION ALL SELECT 'marketing' WHERE EXISTS(SELECT 1 FROM public.marketing_recipients WHERE tenant_id=public.wimblo_current_tenant() AND party_id=ANY(p_ids)) OR EXISTS(SELECT 1 FROM public.marketing_contact_events e JOIN public.contact_points c USING(tenant_id,contact_id) WHERE e.tenant_id=public.wimblo_current_tenant() AND c.party_id=ANY(p_ids))
   ) found $function$`,
 `CREATE FUNCTION public.wimblo_crm_merge_review_v2(p_source uuid,p_target uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $function$
   DECLARE tenant uuid:=public.wimblo_current_tenant(); auth jsonb; snaps jsonb[]:='{}'; snap jsonb; source jsonb; target jsonb; side uuid; ids uuid[]:=ARRAY[p_source,p_target];
    source_group uuid[]; target_group uuid[]; blockers text[]:='{}'; inventory boolean;
   BEGIN
    auth:=public.wimblo_crm_merge_authorize(NULLIF(current_setting('wimblo.actor_identity_id',true),'')::uuid,true);
    PERFORM party_id FROM public.parties WHERE tenant_id=tenant AND party_id=ANY(ids) ORDER BY party_id FOR UPDATE;
    PERFORM subject_id FROM public.crm_subjects WHERE tenant_id=tenant AND party_id=ANY(ids) ORDER BY subject_id FOR UPDATE;
    PERFORM party_id FROM public.crm_party_profiles WHERE tenant_id=tenant AND party_id=ANY(ids) ORDER BY party_id FOR UPDATE;
    FOREACH side IN ARRAY ids LOOP
     SELECT jsonb_build_object('party',to_jsonb(p),'subtype',CASE WHEN p.party_type='person' THEN to_jsonb(pe) ELSE to_jsonb(o) END,'subject',to_jsonb(s),'profile',to_jsonb(f)) INTO snap
      FROM public.parties p LEFT JOIN public.people pe ON pe.tenant_id=p.tenant_id AND pe.party_id=p.party_id LEFT JOIN public.organizations o ON o.tenant_id=p.tenant_id AND o.party_id=p.party_id
       LEFT JOIN public.crm_subjects s ON s.tenant_id=p.tenant_id AND s.party_id=p.party_id LEFT JOIN public.crm_party_profiles f ON f.tenant_id=p.tenant_id AND f.party_id=p.party_id
      WHERE p.tenant_id=tenant AND p.party_id=side;
     snaps:=array_append(snaps,snap);
    END LOOP;
    source:=snaps[1]; target:=snaps[2];
    IF source IS NULL OR target IS NULL OR p_source=p_target THEN RETURN jsonb_build_object('source_snapshot',source,'target_snapshot',target,'eligible',false,'policy','history-v2'); END IF;
    inventory:=public.wimblo_crm_merge_inventory_ok();
    source_group:=public.wimblo_crm_party_group(p_source); target_group:=public.wimblo_crm_party_group(p_target);
    IF source->'party'->>'status'<>'active' OR target->'party'->>'status'<>'active' OR source->'party'->>'import_retired_at' IS NOT NULL OR target->'party'->>'import_retired_at' IS NOT NULL THEN blockers:=blockers||'NOT_ACTIVE'::text; END IF;
    IF source->'party'->>'party_type'<>target->'party'->>'party_type' THEN blockers:=blockers||'TYPE_MISMATCH'::text; END IF;
    IF jsonb_typeof(source->'subtype')<>'object' OR jsonb_typeof(target->'subtype')<>'object' OR source->'subject'->>'subject_id' IS DISTINCT FROM p_source::text OR target->'subject'->>'subject_id' IS DISTINCT FROM p_target::text THEN blockers:=blockers||'RECORD_INCOMPLETE'::text; END IF;
    IF source->'subtype'->'is_deceased' IS DISTINCT FROM target->'subtype'->'is_deceased' THEN blockers:=blockers||'DECEASED_MISMATCH'::text; END IF;
    IF EXISTS(SELECT 1 FROM public.relationships r WHERE r.tenant_id=tenant AND r.status='active' AND r.import_retired_at IS NULL AND (r.from_party_id=ANY(source_group) AND r.to_party_id=ANY(target_group) OR r.from_party_id=ANY(target_group) AND r.to_party_id=ANY(source_group))) THEN blockers:=blockers||'RELATIONSHIP_ACTIVE'::text; END IF;
    IF EXISTS(SELECT 1 FROM public.crm_party_profiles f WHERE f.tenant_id=tenant AND f.party_id=p_source) AND (
      (SELECT count(DISTINCT normalize(lower(v),NFC)) FROM public.crm_party_profiles f,unnest(f.tags) v WHERE f.tenant_id=tenant AND f.party_id=ANY(ids))>50 OR
      (SELECT count(DISTINCT normalize(lower(v),NFC)) FROM public.crm_party_profiles f,unnest(f.lists) v WHERE f.tenant_id=tenant AND f.party_id=ANY(ids))>50) THEN blockers:=blockers||'PROFILE_LIMIT'::text; END IF;
    blockers:=blockers||ARRAY(SELECT 'MODULE_NOT_READY:'||m FROM unnest(public.wimblo_crm_merge_unready(source_group||target_group)) m);
    RETURN jsonb_build_object('source_snapshot',source,'target_snapshot',target,'blockers',to_jsonb(blockers),'eligible',inventory AND cardinality(blockers)=0,'inventory_ok',inventory,
     'membership_version',auth->'membershipVersion','module_version',auth->'moduleVersion','policy','history-v2');
   END $function$`,
 `CREATE FUNCTION public.wimblo_crm_merge_commit_v2(p_merge uuid,p_review jsonb,p_reason text,p_key text,p_request_sha text,p_review_sha text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $function$
   DECLARE tenant uuid:=public.wimblo_current_tenant(); actor uuid:=NULLIF(current_setting('wimblo.actor_identity_id',true),'')::uuid; auth jsonb; fresh jsonb; saved public.crm_party_merges%ROWTYPE; source uuid; target uuid; stamp timestamptz:=clock_timestamp(); n integer;
    s public.crm_party_profiles%ROWTYPE; t public.crm_party_profiles%ROWTYPE; audit wimblo_platform.sensitive_audit; intended jsonb; new_tags text[]; new_lists text[]; new_fields jsonb;
   BEGIN
    auth:=public.wimblo_crm_merge_authorize(actor,true);
    IF p_merge IS NULL OR p_review IS NULL OR p_reason IS NULL OR char_length(btrim(p_reason)) NOT BETWEEN 10 AND 1000 OR p_key IS NULL OR char_length(p_key) NOT BETWEEN 1 AND 200 OR p_request_sha IS NULL OR p_request_sha !~ '^[a-f0-9]{64}$' OR p_review_sha IS NULL OR p_review_sha !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'Reviewed merge input is invalid' USING ERRCODE='23514'; END IF;
    SELECT * INTO saved FROM public.crm_party_merges WHERE tenant_id=tenant AND idempotency_key=p_key;
    IF saved.merge_id IS NOT NULL THEN
     IF saved.actor_identity_id<>actor THEN RAISE EXCEPTION 'Merge receipt unavailable' USING ERRCODE='42501'; END IF;
     IF saved.request_sha256<>p_request_sha OR saved.reason<>btrim(p_reason) OR saved.review_sha256<>p_review_sha THEN RAISE EXCEPTION 'Merge identity was reused' USING ERRCODE='23505'; END IF;
     RETURN to_jsonb(saved);
    END IF;
    source:=(p_review->'source_snapshot'->'party'->>'party_id')::uuid; target:=(p_review->'target_snapshot'->'party'->>'party_id')::uuid;
    fresh:=public.wimblo_crm_merge_review_v2(source,target);
    IF fresh IS DISTINCT FROM p_review OR fresh->>'eligible' IS DISTINCT FROM 'true' OR fresh->>'inventory_ok' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'Merge review changed; review again' USING ERRCODE='23505',CONSTRAINT='crm_merge_stale_review'; END IF;
    -- The survivor's profile is current data: its values win, blanks are filled, tags and lists are combined.
    SELECT * INTO s FROM public.crm_party_profiles WHERE tenant_id=tenant AND party_id=source;
    IF s.party_id IS NOT NULL THEN
     SELECT * INTO t FROM public.crm_party_profiles WHERE tenant_id=tenant AND party_id=target;
     new_fields:=s.field_values||coalesce(t.field_values,'{}'::jsonb);
     new_tags:=coalesce(t.tags,'{}')||ARRAY(SELECT v FROM unnest(s.tags) WITH ORDINALITY x(v,i) WHERE NOT EXISTS(SELECT 1 FROM unnest(coalesce(t.tags,'{}')) k WHERE normalize(lower(k),NFC)=normalize(lower(v),NFC)) ORDER BY i);
     new_lists:=coalesce(t.lists,'{}')||ARRAY(SELECT v FROM unnest(s.lists) WITH ORDINALITY x(v,i) WHERE NOT EXISTS(SELECT 1 FROM unnest(coalesce(t.lists,'{}')) k WHERE normalize(lower(k),NFC)=normalize(lower(v),NFC)) ORDER BY i);
     IF t.party_id IS NULL THEN
      IF new_fields<>'{}'::jsonb OR cardinality(new_tags)>0 OR cardinality(new_lists)>0 THEN
       INSERT INTO public.crm_party_profiles(tenant_id,party_id,field_values,tags,lists,updated_by_identity_id,version,created_at,updated_at) VALUES(tenant,target,new_fields,new_tags,new_lists,actor,1,stamp,stamp);
      END IF;
     ELSIF (new_fields,new_tags,new_lists) IS DISTINCT FROM (t.field_values,t.tags,t.lists) THEN
      UPDATE public.crm_party_profiles SET field_values=new_fields,tags=new_tags,lists=new_lists,updated_by_identity_id=actor,version=version+1,updated_at=stamp WHERE tenant_id=tenant AND party_id=target;
     END IF;
    END IF;
    INSERT INTO public.crm_party_merges(tenant_id,merge_id,source_party_id,target_party_id,actor_identity_id,source_snapshot,target_snapshot,source_expected_version,target_expected_version,source_subject_expected_version,target_subject_expected_version,source_version,target_version,source_subject_version,target_subject_version,membership_version,policy_version,reason,idempotency_key,request_sha256,review_sha256,created_at)
    VALUES(tenant,p_merge,source,target,actor,fresh->'source_snapshot',fresh->'target_snapshot',(fresh->'source_snapshot'->'party'->>'version')::integer,(fresh->'target_snapshot'->'party'->>'version')::integer,(fresh->'source_snapshot'->'subject'->>'version')::integer,(fresh->'target_snapshot'->'subject'->>'version')::integer,(fresh->'source_snapshot'->'party'->>'version')::integer+1,(fresh->'target_snapshot'->'party'->>'version')::integer+1,(fresh->'source_snapshot'->'subject'->>'version')::integer+1,(fresh->'target_snapshot'->'subject'->>'version')::integer+1,(auth->>'membershipVersion')::integer,'history-v2',btrim(p_reason),p_key,p_request_sha,p_review_sha,stamp) RETURNING * INTO saved;
    UPDATE public.parties SET status=CASE WHEN party_id=source THEN 'merged' ELSE status END,version=version+1,updated_at=stamp WHERE tenant_id=tenant AND party_id=ANY(ARRAY[source,target]); GET DIAGNOSTICS n=ROW_COUNT;
    IF n<>2 THEN RAISE EXCEPTION 'Merge parties changed' USING ERRCODE='23505'; END IF;
    UPDATE public.crm_subjects SET version=version+1,updated_at=stamp WHERE tenant_id=tenant AND party_id=ANY(ARRAY[source,target]); GET DIAGNOSTICS n=ROW_COUNT;
    IF n<>2 THEN RAISE EXCEPTION 'Merge subjects changed' USING ERRCODE='23505'; END IF;
    INSERT INTO public.party_events(tenant_id,event_id,target_type,target_id,action,actor_identity_id,details,at) VALUES
     (tenant,gen_random_uuid(),'party',source,'party.merged',actor,jsonb_build_object('mergeId',p_merge,'targetPartyId',target,'reason',btrim(p_reason)),stamp),
     (tenant,gen_random_uuid(),'party',target,'party.merge_received',actor,jsonb_build_object('mergeId',p_merge,'sourcePartyId',source,'reason',btrim(p_reason)),stamp);
    -- The append keeps whatever is already under this key, so compare what it returns with what was meant.
    intended:=jsonb_build_object('mergeId',p_merge,'sourcePartyId',source,'targetPartyId',target,'reason',btrim(p_reason),'policy','history-v2');
    audit:=wimblo_platform.append_sensitive_audit(p_merge,'party.merge.committed','party',source::text,intended);
    IF audit.actor_identity_id IS DISTINCT FROM actor OR audit.details IS DISTINCT FROM intended THEN
     RAISE EXCEPTION 'Merge audit record does not match' USING ERRCODE='23505',CONSTRAINT='crm_merge_audit_conflict';
    END IF;
    RETURN to_jsonb(saved);
   END $function$`,
 `REVOKE ALL ON FUNCTION public.wimblo_crm_merge_unready(uuid[]),public.wimblo_crm_merge_review_v2(uuid,uuid),public.wimblo_crm_merge_commit_v2(uuid,jsonb,text,text,text,text) FROM PUBLIC`,
 repin(83)
 ]),
 // Events and volunteering accept a merged person, and four gaps the earlier slices left are closed.
 // Restore checks the policy label against the snapshots. A backup in which someone forged both cannot be detected.
 migration(84,'crm-merge-events-volunteering',[
 driftCheck('merged person events and volunteering'),
 patchFunction("public.wimblo_crm_event_guard()",
  "p.party_id=NEW.party_id\n            AND p.status<>'merged' AND p.import_retired_at IS NULL",
  "p.party_id=(public.wimblo_crm_party_group(NEW.party_id))[1]\n            AND p.status<>'merged' AND p.import_retired_at IS NULL"),
 patchFunction("public.wimblo_crm_event_guard()",
  "WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id AND p.party_type='person'",
  "WHERE p.tenant_id=NEW.tenant_id AND p.party_id=CASE WHEN TG_OP='UPDATE' THEN (public.wimblo_crm_party_group(NEW.party_id))[1] ELSE NEW.party_id END AND p.party_type='person'"),
 patchFunction("public.wimblo_crm_event_guard()",
  "    IF TG_OP='INSERT' OR NEW.status IN ('confirmed','checked_in') THEN",
  "    IF TG_OP='INSERT' AND EXISTS(SELECT 1 FROM public.event_registrations r WHERE r.tenant_id=NEW.tenant_id AND r.event_id=NEW.event_id\n       AND r.status<>'cancelled' AND r.party_id<>NEW.party_id AND r.party_id=ANY(public.wimblo_crm_party_group(NEW.party_id))) THEN\n     RAISE EXCEPTION 'This person is already registered under an earlier record' USING ERRCODE='23505',CONSTRAINT='event_registrations_active_party';\n    END IF;\n    IF TG_OP='INSERT' OR NEW.status IN ('confirmed','checked_in') THEN"),
 patchFunction("public.wimblo_crm_event_sponsorship_guard()",
  "p.party_id=sponsor AND p.party_type='organization'",
  "p.party_id=CASE WHEN restoring OR operation<>'create' THEN (public.wimblo_crm_party_group(sponsor))[1] ELSE sponsor END AND p.party_type='organization'"),
 patchFunction("public.wimblo_crm_event_sponsorship_guard()",
  "IF gift.party_id<>sponsor OR",
  "IF NOT public.wimblo_crm_same_person(gift.party_id,sponsor) OR"),
 patchFunction("public.wimblo_crm_event_sponsorship_receipt()",
  "AND g.party_id=agreement.party_id AND g.gift_type='sponsorship'",
  "AND public.wimblo_crm_same_person(g.party_id,agreement.party_id) AND g.gift_type='sponsorship'"),
 patchFunction("public.wimblo_crm_event_follow_up_guard()",
  "t.tenant_id=r.tenant_id AND t.subject_id=r.party_id",
  "t.tenant_id=r.tenant_id AND t.task_id=NEW.task_id AND public.wimblo_crm_same_person(t.subject_id,r.party_id)"),
 patchFunction("public.wimblo_crm_event_follow_up_guard()",
  "s.party_id=r.party_id",
  "s.party_id=t.subject_id"),
 patchFunction("public.wimblo_crm_event_follow_up_guard()",
  "p.party_id=r.party_id",
  "p.party_id=t.subject_id"),
 patchFunction("public.wimblo_crm_volunteer_guard()",
  "(NEW.status='cancelled' AND OLD.party_id=self_party)",
  "(NEW.status='cancelled' AND public.wimblo_crm_same_person(OLD.party_id,self_party))"),
 patchFunction("public.wimblo_crm_volunteer_guard()",
  "AND NEW.status='confirmed' AND OLD.party_id<>self_party)",
  "AND NEW.status='confirmed' AND NOT public.wimblo_crm_same_person(OLD.party_id,self_party))"),
 patchFunction("public.wimblo_crm_volunteer_guard()",
  "(self_entry.party_id=self_party AND NEW.action=self_entry.status",
  "(public.wimblo_crm_same_person(self_entry.party_id,self_party) AND NEW.action=self_entry.status"),
 patchFunction("public.wimblo_crm_volunteer_guard()",
  "(self_entry.party_id<>self_party AND NEW.action='promoted'",
  "(NOT public.wimblo_crm_same_person(self_entry.party_id,self_party) AND NEW.action='promoted'"),
 patchFunction("public.wimblo_crm_volunteer_guard()",
  "OR self_entry.party_id<>self_party OR NEW.result",
  "OR NOT public.wimblo_crm_same_person(self_entry.party_id,self_party) OR NEW.result"),
 patchFunction("public.wimblo_crm_volunteer_guard()",
  "WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id AND p.party_type='person'",
  "WHERE p.tenant_id=NEW.tenant_id AND p.party_id=CASE WHEN TG_OP='UPDATE' OR restoring THEN (public.wimblo_crm_party_group(NEW.party_id))[1] ELSE NEW.party_id END AND p.party_type='person'"),
 patchFunction("public.wimblo_crm_volunteer_guard()",
  "v.party_id=NEW.party_id AND v.status<>'cancelled'",
  "v.party_id=ANY(CASE WHEN restoring THEN ARRAY[NEW.party_id] ELSE public.wimblo_crm_party_group(NEW.party_id) END) AND v.status<>'cancelled'"),
 patchFunction("public.wimblo_crm_volunteer_guard()",
  "p.party_id=w.party_id",
  "p.party_id=(public.wimblo_crm_party_group(w.party_id))[1]"),
 patchFunction("public.wimblo_crm_volunteer_history()",
  "public.volunteer_signups w JOIN public.parties p USING(tenant_id,party_id)\n           JOIN public.people person USING(tenant_id,party_id) WHERE",
  "public.volunteer_signups w JOIN public.parties p ON p.tenant_id=w.tenant_id AND p.party_id=(public.wimblo_crm_party_group(w.party_id))[1]\n           JOIN public.people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id WHERE"),
 patchFunction("public.wimblo_crm_volunteer_hours_guard()",
  "p.party_id=reservation.party_id",
  "p.party_id=(public.wimblo_crm_party_group(reservation.party_id))[1]"),
 patchFunction("public.wimblo_crm_volunteer_access_guard()",
  "p.party_id=NEW.party_id AND p.party_type='person'",
  "p.party_id=CASE WHEN restoring OR NOT NEW.assigned THEN (public.wimblo_crm_party_group(NEW.party_id))[1] ELSE NEW.party_id END AND p.party_type='person'"),
 patchFunction("public.wimblo_crm_volunteer_access_guard()",
  "a.party_id=NEW.party_id AND a.identity_id<>NEW.identity_id",
  "a.party_id=ANY(CASE WHEN restoring THEN ARRAY[NEW.party_id] ELSE public.wimblo_crm_party_group(NEW.party_id) END) AND a.identity_id<>NEW.identity_id"),
 patchFunction("public.wimblo_crm_merge_reference_guard()",
  "'crm_note_revisions','crm_document_revisions',\n",
  "'crm_note_revisions','crm_document_revisions','crm_document_scans',\n"),
 patchFunction("public.wimblo_crm_merge_reference_guard()",
  "    -- Reopening an ended relationship starts it again.",
  "    -- Work on a retained person's lead or opportunity cannot be moved to another page either.\n    IF TG_OP='UPDATE' AND EXISTS(SELECT 1 FROM unnest(ARRAY['subject_id','target_subject_id']) k\n      JOIN public.crm_subjects s ON s.tenant_id=tenant AND s.subject_id=(to_jsonb(OLD)->>k)::uuid\n      LEFT JOIN public.leads l ON l.tenant_id=s.tenant_id AND l.lead_id=s.lead_id\n      LEFT JOIN public.opportunities o ON o.tenant_id=s.tenant_id AND o.opportunity_id=s.opportunity_id\n      JOIN public.parties p ON p.tenant_id=tenant AND p.party_id=COALESCE(l.party_id,o.party_id) AND p.status='merged'\n      WHERE to_jsonb(NEW)->>k IS DISTINCT FROM to_jsonb(OLD)->>k) THEN\n     RAISE EXCEPTION 'Retained merged identity cannot receive changes' USING ERRCODE='23505',CONSTRAINT='crm_merge_terminal_reference';\n    END IF;\n    -- Reopening an ended relationship starts it again."),
 patchFunction("public.wimblo_crm_merge_validate_restore()",
  "     IF entry.policy_version='unreferenced-v1' THEN\n",
  "     -- The label alone decides which checks run, so the snapshots must agree with it: only the merge with history records a profile key.\n     IF (entry.source_snapshot ? 'profile') IS DISTINCT FROM (entry.policy_version='history-v2') OR (entry.target_snapshot ? 'profile') IS DISTINCT FROM (entry.policy_version='history-v2') THEN\n      RAISE EXCEPTION 'Restored merge policy does not match its snapshots' USING ERRCODE='23514',CONSTRAINT='crm_merge_restore_invalid';\n     END IF;\n     IF entry.policy_version='unreferenced-v1' THEN\n"),
 patchFunction("public.wimblo_crm_merge_review_v2(uuid,uuid)",
  "    blockers:=blockers||ARRAY(SELECT 'MODULE_NOT_READY:'",
  "    IF EXISTS(SELECT 1 FROM public.event_registrations a JOIN public.event_registrations b ON b.tenant_id=a.tenant_id AND b.event_id=a.event_id\n      JOIN public.event_sessions e ON e.tenant_id=a.tenant_id AND e.event_id=a.event_id\n      WHERE a.tenant_id=tenant AND a.party_id=ANY(source_group) AND b.party_id=ANY(target_group) AND a.status<>'cancelled' AND b.status<>'cancelled'\n       AND e.status='open' AND NOT (a.status='checked_in' AND b.status='checked_in')) THEN blockers:=blockers||'EVENT_REGISTRATION_CONFLICT'::text; END IF;\n    IF EXISTS(SELECT 1 FROM public.volunteer_signups a JOIN public.volunteer_shifts x USING(tenant_id,opportunity_id,shift_id)\n      JOIN (public.volunteer_signups b JOIN public.volunteer_shifts y USING(tenant_id,opportunity_id,shift_id)) ON b.tenant_id=a.tenant_id AND y.starts_at<x.ends_at AND y.ends_at>x.starts_at\n      WHERE a.tenant_id=tenant AND a.party_id=ANY(source_group) AND b.party_id=ANY(target_group) AND a.status<>'cancelled' AND b.status<>'cancelled'\n       AND (greatest(x.ends_at,y.ends_at)>now() OR a.status='waitlisted' OR b.status='waitlisted')) THEN blockers:=blockers||'VOLUNTEER_SHIFT_CONFLICT'::text; END IF;\n    IF EXISTS(SELECT 1 FROM public.volunteer_self_access a JOIN public.volunteer_opportunities o ON o.tenant_id=a.tenant_id AND o.opportunity_id=a.opportunity_id AND o.status='open'\n      JOIN wimblo_platform.memberships m ON m.tenant_id=a.tenant_id AND m.identity_id=a.identity_id AND m.role='helper' AND m.status='active' AND m.version=a.membership_version\n      WHERE a.tenant_id=tenant AND a.party_id=ANY(source_group) AND a.assigned AND NOT EXISTS(SELECT 1 FROM public.volunteer_self_access n\n       WHERE n.tenant_id=a.tenant_id AND n.opportunity_id=a.opportunity_id AND n.identity_id=a.identity_id AND n.version>a.version)) THEN blockers:=blockers||'VOLUNTEER_ACCESS_ACTIVE'::text; END IF;\n    blockers:=blockers||ARRAY(SELECT 'MODULE_NOT_READY:'"),
 "CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_unready(p_ids uuid[]) RETURNS text[] LANGUAGE sql STABLE SET search_path=pg_catalog AS $function$\n   -- Modules whose database guards do not yet accept a merged person. Each module's own slice removes its line.\n   SELECT coalesce(array_agg(module ORDER BY module),'{}') FROM (\n    SELECT 'membership' AS module WHERE EXISTS(SELECT 1 FROM public.membership_terms WHERE tenant_id=public.wimblo_current_tenant() AND party_id=ANY(p_ids))\n    UNION ALL SELECT 'service' AS module WHERE EXISTS(SELECT 1 FROM public.service_cases WHERE tenant_id=public.wimblo_current_tenant() AND party_id=ANY(p_ids))\n    UNION ALL SELECT 'payments' AS module WHERE EXISTS(SELECT 1 FROM public.payment_intents WHERE tenant_id=public.wimblo_current_tenant() AND party_id=ANY(p_ids))\n    UNION ALL SELECT 'marketing' WHERE EXISTS(SELECT 1 FROM public.marketing_recipients WHERE tenant_id=public.wimblo_current_tenant() AND party_id=ANY(p_ids)) OR EXISTS(SELECT 1 FROM public.marketing_contact_events e JOIN public.contact_points c USING(tenant_id,contact_id) WHERE e.tenant_id=public.wimblo_current_tenant() AND c.party_id=ANY(p_ids))\n   ) found $function$",
 "CREATE FUNCTION public.wimblo_fundraising_receipt_person() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $function$\n   BEGIN\n    -- A gift's donor can be corrected unless its receipt is issued, so restored prepared and voided receipts may name the earlier donor.\n    -- Issuing checks the donor again; other status changes leave the receipt's person as it was.\n    IF TG_OP='UPDATE' AND NEW.status<>'issued' THEN RETURN NEW; END IF;\n    IF NEW.status<>'issued' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN NEW; END IF;\n    IF NOT EXISTS(SELECT 1 FROM public.fundraising_gifts g WHERE g.tenant_id=NEW.tenant_id AND g.gift_id=NEW.gift_id AND g.party_id=NEW.party_id) THEN\n     RAISE EXCEPTION 'A receipt must name the person of its gift' USING ERRCODE='23514',CONSTRAINT='fundraising_receipt_person';\n    END IF;\n    RETURN NEW;\n   END $function$",
 "CREATE TRIGGER fundraising_receipt_person BEFORE INSERT OR UPDATE OF status ON fundraising_receipts FOR EACH ROW EXECUTE FUNCTION public.wimblo_fundraising_receipt_person()",
 "REVOKE ALL ON FUNCTION public.wimblo_fundraising_receipt_person() FROM PUBLIC",
 repin(84)
 ]),
 migration(85,'crm-merge-other-modules',[
 driftCheck('merged people in the other modules'),
patchFunction("public.wimblo_crm_membership_guard()",
 "SELECT p.version,p.status,p.import_retired_at,",
 "SELECT own.version,p.status,p.import_retired_at,"),
patchFunction("public.wimblo_crm_membership_guard()",
 "FROM public.parties p LEFT JOIN public.people person USING(tenant_id,party_id)",
 "FROM public.parties own JOIN public.parties p ON p.tenant_id=own.tenant_id AND p.party_id=CASE WHEN restoring OR NEW.version>1 THEN (public.wimblo_crm_party_group(own.party_id))[1] ELSE own.party_id END\n     LEFT JOIN public.people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id"),
patchFunction("public.wimblo_crm_membership_guard()",
 "LEFT JOIN public.organizations org USING(tenant_id,party_id)",
 "LEFT JOIN public.organizations org ON org.tenant_id=p.tenant_id AND org.party_id=p.party_id"),
patchFunction("public.wimblo_crm_membership_guard()",
 "WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id FOR SHARE OF p",
 "WHERE own.tenant_id=NEW.tenant_id AND own.party_id=NEW.party_id FOR SHARE OF own,p"),
patchFunction("public.wimblo_crm_membership_guard()",
 "    IF first_day<access_end AND EXISTS(",
 "    -- An earlier record of this person counts only against the days being added, so kept history never stops a renewal or a cancellation.\n    IF NOT restoring AND NEW.action<>'cancel' AND EXISTS(\n     SELECT 1 FROM (SELECT DISTINCT ON (t.enrollment_id) t.enrollment_id,\n        CASE WHEN t.action='cancel' THEN (t.at AT TIME ZONE 'UTC')::date ELSE t.ends_on+1 END AS until_day\n       FROM public.membership_terms t WHERE t.tenant_id=NEW.tenant_id AND t.plan_id=NEW.plan_id\n        AND t.party_id<>NEW.party_id AND t.party_id=ANY(public.wimblo_crm_party_group(NEW.party_id))\n       ORDER BY t.enrollment_id,t.version DESC) h\n      JOIN public.membership_terms f ON f.tenant_id=NEW.tenant_id AND f.enrollment_id=h.enrollment_id AND f.version=1\n     WHERE f.starts_on<h.until_day AND NEW.starts_on<h.until_day AND f.starts_on<NEW.ends_on+1) THEN\n     RAISE EXCEPTION 'Membership coverage overlaps another enrollment' USING ERRCODE='23514',CONSTRAINT='membership_term_conflict';\n    END IF;\n    IF first_day<access_end AND EXISTS("),
patchFunction("public.wimblo_crm_membership_self_guard()",
 "p.party_id=term.party_id AND p.party_type='person'",
 "p.party_id=(public.wimblo_crm_party_group(term.party_id))[1] AND p.party_type='person'"),
patchFunction("public.wimblo_crm_membership_self_guard()",
 "t.party_id<>term.party_id",
 "NOT public.wimblo_crm_same_person(t.party_id,term.party_id)"),
patchFunction("public.wimblo_crm_membership_exclusivity_guard()",
 "t.party_id<>member_party",
 "NOT public.wimblo_crm_same_person(t.party_id,member_party)"),
patchFunction("public.wimblo_crm_membership_dues_guard()",
 "p.party_id=enrollment.party_id AND p.status='active'",
 "p.party_id=(public.wimblo_crm_party_group(enrollment.party_id))[1] AND p.status='active'"),
patchFunction("public.wimblo_crm_service_guard()",
 "SELECT p.version,p.status,p.import_retired_at,",
 "SELECT own.version,p.status,p.import_retired_at,"),
patchFunction("public.wimblo_crm_service_guard()",
 "FROM public.parties p LEFT JOIN public.people person USING(tenant_id,party_id)",
 "FROM public.parties own JOIN public.parties p ON p.tenant_id=own.tenant_id AND p.party_id=CASE WHEN restoring OR NEW.version>1 THEN (public.wimblo_crm_party_group(own.party_id))[1] ELSE own.party_id END\n     LEFT JOIN public.people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id"),
patchFunction("public.wimblo_crm_service_guard()",
 "LEFT JOIN public.organizations org USING(tenant_id,party_id)",
 "LEFT JOIN public.organizations org ON org.tenant_id=p.tenant_id AND org.party_id=p.party_id"),
patchFunction("public.wimblo_crm_service_guard()",
 "WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id FOR SHARE OF p",
 "WHERE own.tenant_id=NEW.tenant_id AND own.party_id=NEW.party_id FOR SHARE OF own,p"),
patchFunction("public.wimblo_crm_service_task_guard()",
 "t.subject_id=c.party_id AND t.task_id=NEW.task_id",
 "t.task_id=NEW.task_id AND public.wimblo_crm_same_person(t.subject_id,c.party_id)"),
patchFunction("public.wimblo_crm_service_task_guard()",
 "s.party_id=c.party_id",
 "s.party_id=t.subject_id"),
patchFunction("public.wimblo_crm_service_task_guard()",
 "p.party_id=c.party_id",
 "p.party_id=t.subject_id"),
patchFunction("public.wimblo_crm_payment_guard()",
 "SELECT p.version,p.status,p.import_retired_at,",
 "SELECT own.version,p.status,p.import_retired_at,"),
patchFunction("public.wimblo_crm_payment_guard()",
 "FROM public.parties p LEFT JOIN public.people person USING(tenant_id,party_id)",
 "FROM public.parties own JOIN public.parties p ON p.tenant_id=own.tenant_id AND p.party_id=CASE WHEN restoring OR NEW.version>1 THEN (public.wimblo_crm_party_group(own.party_id))[1] ELSE own.party_id END\n     LEFT JOIN public.people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id"),
patchFunction("public.wimblo_crm_payment_guard()",
 "LEFT JOIN public.organizations org USING(tenant_id,party_id)",
 "LEFT JOIN public.organizations org ON org.tenant_id=p.tenant_id AND org.party_id=p.party_id"),
patchFunction("public.wimblo_crm_payment_guard()",
 "WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id FOR SHARE OF p",
 "WHERE own.tenant_id=NEW.tenant_id AND own.party_id=NEW.party_id FOR SHARE OF own,p"),
patchFunction("public.wimblo_crm_payment_source_guard()",
 "p.party_id=posted.party_id AND p.status='active'",
 "p.party_id=(public.wimblo_crm_party_group(posted.party_id))[1] AND p.status='active'"),
patchFunction("public.wimblo_crm_payment_source_guard()",
 "g.party_id<>posted.party_id",
 "NOT public.wimblo_crm_same_person(g.party_id,posted.party_id)"),
patchFunction("public.wimblo_crm_payment_source_guard()",
 "term.party_id=posted.party_id",
 "public.wimblo_crm_same_person(term.party_id,posted.party_id)"),
patchFunction("public.wimblo_crm_marketing_guard()",
 "AND c.type='email' AND p.status<>'merged' FOR UPDATE OF c,p",
 "AND c.type='email' AND (p.status<>'merged' OR (restoring OR NEW.action IN ('withdraw','suppress'))\n        AND EXISTS(SELECT 1 FROM public.crm_party_merges m WHERE m.tenant_id=p.tenant_id AND m.source_party_id=p.party_id)) FOR UPDATE OF c,p"),
// Starting from the merge group and fencing with OFFSET 0 works the group out once per recipient whatever the table
// statistics say. Starting from contact_points can work it out for every recipient and address pair.
patchFunction("public.wimblo_crm_marketing_campaign_guard()",
 "AND d.action='grant' AND d.contact_version=c.version AND d.party_id=p.party_id",
 "AND d.action='grant' AND d.contact_version=c.version AND d.party_id=p.party_id\n        AND NOT EXISTS(SELECT 1 FROM unnest(public.wimblo_crm_party_group(p.party_id)) AS member(party_id)\n          JOIN LATERAL (SELECT c2.tenant_id,c2.contact_id FROM public.contact_points c2 WHERE c2.tenant_id=p.tenant_id AND c2.type='email'\n            AND c2.party_id=member.party_id AND member.party_id<>p.party_id OFFSET 0) oc ON true\n          JOIN LATERAL (SELECT e.action,e.at FROM public.marketing_contact_events e WHERE e.tenant_id=oc.tenant_id AND e.contact_id=oc.contact_id\n            AND e.action IN ('grant','withdraw','suppress') ORDER BY e.version DESC LIMIT 1) w ON true\n          WHERE w.action<>'grant' AND w.at>=d.at)"),
patchFunction("public.wimblo_crm_marketing_run_guard()",
 "AND d.action='grant' AND d.contact_version=c.version AND d.party_id=p.party_id",
 "AND d.action='grant' AND d.contact_version=c.version AND d.party_id=p.party_id\n        AND NOT EXISTS(SELECT 1 FROM unnest(public.wimblo_crm_party_group(p.party_id)) AS member(party_id)\n          JOIN LATERAL (SELECT c2.tenant_id,c2.contact_id FROM public.contact_points c2 WHERE c2.tenant_id=p.tenant_id AND c2.type='email'\n            AND c2.party_id=member.party_id AND member.party_id<>p.party_id OFFSET 0) oc ON true\n          JOIN LATERAL (SELECT e.action,e.at FROM public.marketing_contact_events e WHERE e.tenant_id=oc.tenant_id AND e.contact_id=oc.contact_id\n            AND e.action IN ('grant','withdraw','suppress') ORDER BY e.version DESC LIMIT 1) w ON true\n          WHERE w.action<>'grant' AND w.at>=d.at)"),
patchFunction("public.wimblo_crm_merge_reference_guard()",
 "      ELSIF TG_TABLE_NAME='party_events' AND r->>'target_type'<>'party' THEN continues:=true; END IF;",
 "      ELSIF TG_TABLE_NAME='party_events' AND r->>'target_type'<>'party' THEN continues:=true;\n      -- A reminder for a task that already exists continues that task.\n      ELSIF TG_TABLE_NAME='durable_jobs' AND r->>'kind'='crm.task_reminder' AND EXISTS(SELECT 1 FROM public.crm_tasks t\n        WHERE t.tenant_id=tenant AND t.task_id::text=r->'payload'->>'taskId' AND t.subject_id::text=r->'payload'->>'subjectId') THEN continues:=true; END IF;"),
patchFunction("public.wimblo_crm_merge_review_v2(uuid,uuid)",
 "    blockers:=blockers||ARRAY(SELECT 'MODULE_NOT_READY:'",
 "    IF EXISTS(WITH cover AS (SELECT DISTINCT ON (t.enrollment_id) t.enrollment_id,t.plan_id,t.party_id,f.starts_on,\n        CASE WHEN t.action='cancel' THEN (t.at AT TIME ZONE 'UTC')::date ELSE t.ends_on+1 END AS until_day\n       FROM public.membership_terms t JOIN public.membership_terms f ON f.tenant_id=t.tenant_id AND f.enrollment_id=t.enrollment_id AND f.version=1\n       WHERE t.tenant_id=tenant AND t.party_id=ANY(source_group||target_group) ORDER BY t.enrollment_id,t.version DESC)\n      SELECT 1 FROM cover a JOIN cover b ON b.plan_id=a.plan_id AND a.party_id=ANY(source_group) AND b.party_id=ANY(target_group)\n      WHERE a.starts_on<b.until_day AND b.starts_on<a.until_day AND a.starts_on<a.until_day AND b.starts_on<b.until_day\n       AND least(a.until_day,b.until_day)>(now() AT TIME ZONE 'UTC')::date) THEN blockers:=blockers||'MEMBERSHIP_OVERLAP'::text; END IF;\n    IF EXISTS(SELECT 1 FROM public.membership_access_events a\n      JOIN public.membership_terms t ON t.tenant_id=a.tenant_id AND t.enrollment_id=a.enrollment_id AND t.version=a.term_version\n      JOIN wimblo_platform.memberships m ON m.tenant_id=a.tenant_id AND m.identity_id=a.identity_id AND m.role='helper' AND m.status='active' AND m.version=a.membership_version\n      WHERE a.tenant_id=tenant AND t.party_id=ANY(source_group) AND a.assigned AND NOT EXISTS(SELECT 1 FROM public.membership_access_events n\n       WHERE n.tenant_id=a.tenant_id AND n.enrollment_id=a.enrollment_id AND n.identity_id=a.identity_id AND n.version>a.version)) THEN blockers:=blockers||'MEMBER_ACCESS_ACTIVE'::text; END IF;\n    blockers:=blockers||ARRAY(SELECT 'MODULE_NOT_READY:'"),
"CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_unready(p_ids uuid[]) RETURNS text[] LANGUAGE sql STABLE SET search_path=pg_catalog AS $function$\n   -- Every module now accepts a merged person. A new module with person rows adds a line here until its guards do.\n   SELECT '{}'::text[] $function$",
 repin(85)
 ])
];
