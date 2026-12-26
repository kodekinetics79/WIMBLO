// W05-A: money taken back after a payment is posted (87). The posted settlement never changes; a payment can be
// refunded, disputed or lost afterwards, and a linked source follows what is still held.
import {driftCheck,patchFunction,repin} from './partyMergeMigrations.js';

// Before posting, a live match holds the payment. Afterwards changes are open again, never dated before the posting, nor
// before a source comparison that did not count them: a restore tells the two apart by date.
const paymentGuard=patchFunction('public.wimblo_crm_payment_guard()','IF NEW.version>2 AND EXISTS(',
`IF NEW.version>2 AND EXISTS(SELECT 1 FROM public.payment_postings p WHERE p.tenant_id=NEW.tenant_id
       AND p.intent_id=NEW.intent_id AND p.intent_version<NEW.version AND p.at>NEW.at) THEN
     RAISE EXCEPTION 'Payment changes cannot be dated before the posting' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
    END IF;
    IF NEW.version>2 AND EXISTS(SELECT 1 FROM public.payment_postings p JOIN public.payment_source_events m
       ON m.tenant_id=p.tenant_id AND m.settlement_id=p.settlement_id WHERE p.tenant_id=NEW.tenant_id
       AND p.intent_id=NEW.intent_id AND m.linked AND m.intent_version<NEW.version AND m.at>NEW.at) THEN
     RAISE EXCEPTION 'Payment changes cannot be dated before a source comparison' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
    END IF;
    IF NEW.version>2 AND NOT EXISTS(SELECT 1 FROM public.payment_postings p WHERE p.tenant_id=NEW.tenant_id
       AND p.intent_id=NEW.intent_id AND p.intent_version<NEW.version) AND EXISTS(`);

// A restore loads every payment version first; the ones that came after the posting do not undo the match or the post.
const settlementGuard=patchFunction('public.wimblo_crm_payment_settlement_guard()','AND (released_at IS NULL OR i.at<released_at)',
`AND (released_at IS NULL OR i.at<released_at) AND NOT (restoring AND EXISTS(SELECT 1 FROM public.payment_postings p
         WHERE p.tenant_id=NEW.tenant_id AND p.intent_id=NEW.intent_id AND p.intent_version=NEW.intent_version AND i.at>=p.at))`);

// What one source is owed now. The caller's row security applies; the tenant filter also holds for the status reader.
const paymentDue=`CREATE FUNCTION public.wimblo_crm_payment_due(p_kind text,p_id uuid,p_part text)
 RETURNS TABLE(party_id uuid,due_minor bigint,currency text,currency_scale smallint,source_version integer,linkable boolean)
 LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 #variable_conflict use_column
 DECLARE tenant uuid:=public.wimblo_current_tenant(); zone text; today date;
 BEGIN
  IF p_kind='gift' THEN
   SELECT config->>'displayTimezone' INTO zone FROM wimblo_platform.tenant_modules WHERE tenant_id=tenant AND module_key='core';
   BEGIN
    today:=(transaction_timestamp() AT TIME ZONE coalesce(nullif(zone,''),'UTC'))::date;
   EXCEPTION WHEN invalid_parameter_value THEN
    today:=(transaction_timestamp() AT TIME ZONE 'UTC')::date;
   END;
   RETURN QUERY SELECT g.party_id,(CASE WHEN g.status='posted' THEN g.amount_cents ELSE 0 END)::bigint,g.currency::text,2::smallint,g.version::integer,
     (g.status='posted' AND g.gift_type NOT IN ('in_kind','fee_payment') AND g.payment_method<>'in_kind' AND g.gift_date<=today)
    FROM public.fundraising_gifts g WHERE g.tenant_id=tenant AND g.gift_id=p_id;
  ELSIF p_kind='dues' AND p_part ~ '^[1-9][0-9]{0,8}$' THEN
   RETURN QUERY SELECT t.party_id,(CASE WHEN d.status='assessed' AND NOT c.cancelled THEN d.amount_minor ELSE 0 END)::bigint,
     d.currency::text,d.currency_scale::smallint,d.version::integer,
     (d.status='assessed' AND t.action IN ('enroll','renew') AND NOT c.cancelled)
    FROM public.membership_terms t
    CROSS JOIN LATERAL (SELECT a.status,a.amount_minor,a.currency,a.currency_scale,a.version FROM public.membership_dues a
      WHERE a.tenant_id=tenant AND a.enrollment_id=t.enrollment_id AND a.term_version=t.version ORDER BY a.version DESC LIMIT 1) d
    CROSS JOIN LATERAL (SELECT EXISTS(SELECT 1 FROM public.membership_terms x
      WHERE x.tenant_id=tenant AND x.enrollment_id=t.enrollment_id AND x.action='cancel') AS cancelled) c
    WHERE t.tenant_id=tenant AND t.enrollment_id=p_id AND t.version=p_part::integer;
  END IF;
 END $fn$`;

const sourceGuard=`CREATE OR REPLACE FUNCTION public.wimblo_crm_payment_source_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
  restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
  prior record; posted record; g record; due record; released_at timestamptz;
  held numeric; disputed numeric; latest integer; amount numeric;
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
     OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='payments' AND state='enabled' FOR SHARE) THEN
    RAISE EXCEPTION 'Source comparison requires administrator and module access' USING ERRCODE='42501';
   END IF;
   -- A paused source module takes no new link, but an existing one can still be released.
   IF NEW.linked AND NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id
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
  SELECT s.gross_minor,s.refund_minor,s.loss_minor,s.currency,s.currency_scale,i.party_id,i.intent_id,i.version AS intent_version
   INTO posted FROM public.payment_postings p
   JOIN public.payment_settlements s ON s.tenant_id=p.tenant_id AND s.settlement_id=p.settlement_id AND s.version=p.settlement_version
   JOIN public.payment_intents i ON i.tenant_id=p.tenant_id AND i.intent_id=p.intent_id AND i.version=p.intent_version
   WHERE p.tenant_id=NEW.tenant_id AND p.settlement_id=NEW.settlement_id AND p.at<=NEW.at AND s.status='posted';
  IF posted.party_id IS NULL THEN
   RAISE EXCEPTION 'Comparison requires an eligible posting and payer' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
  END IF;

  IF NEW.intent_version IS NULL THEN
   -- Only a row written before migration 87 has no held amount.
   IF NOT restoring OR posted.refund_minor<>0 OR posted.loss_minor<>0 THEN
    RAISE EXCEPTION 'Comparison requires the amount still held' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
   END IF;
   amount:=posted.gross_minor;
  ELSE
   SELECT coalesce(sum(CASE e.type WHEN 'capture' THEN e.amount_minor WHEN 'refund' THEN -e.amount_minor
       WHEN 'loss' THEN -e.amount_minor ELSE 0 END),0),
     coalesce(sum(CASE e.type WHEN 'dispute' THEN e.amount_minor WHEN 'release' THEN -e.amount_minor
       WHEN 'loss' THEN -e.amount_minor ELSE 0 END),0),
     max(e.intent_version)
    INTO held,disputed,latest FROM public.payment_events e
    WHERE e.tenant_id=NEW.tenant_id AND e.intent_id=posted.intent_id AND (NOT restoring OR e.intent_version<=NEW.intent_version);
   IF NEW.intent_version<posted.intent_version OR latest IS DISTINCT FROM NEW.intent_version OR disputed<>0 OR held IS DISTINCT FROM NEW.held_minor::numeric
     OR EXISTS(SELECT 1 FROM public.payment_intents i WHERE i.tenant_id=NEW.tenant_id AND i.intent_id=posted.intent_id
        AND ((i.version<=NEW.intent_version AND i.at>NEW.at) OR (i.version>NEW.intent_version AND i.at<NEW.at))) THEN
    RAISE EXCEPTION 'Comparison requires the amount still held' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
   END IF;
   amount:=held;
  END IF;

  IF NOT restoring THEN
   IF NOT EXISTS(SELECT 1 FROM public.parties p WHERE p.tenant_id=NEW.tenant_id
       AND p.party_id=(public.wimblo_crm_party_group(posted.party_id))[1] AND p.status<>'merged' AND p.import_retired_at IS NULL
       FOR SHARE OF p) THEN
    RAISE EXCEPTION 'Comparison requires an eligible posting and payer' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
   END IF;
   IF NEW.kind='gift' THEN
    PERFORM 1 FROM public.fundraising_gifts f WHERE f.tenant_id=NEW.tenant_id AND f.gift_id=NEW.gift_id FOR SHARE;
   END IF;
   SELECT * INTO due FROM public.wimblo_crm_payment_due(NEW.kind,coalesce(NEW.gift_id,NEW.enrollment_id),NEW.term_version::text);
   IF due.party_id IS NULL OR due.linkable IS DISTINCT FROM true OR due.source_version<>NEW.source_version
     OR due.due_minor<>amount OR due.currency<>posted.currency OR due.currency_scale<>posted.currency_scale
     OR NOT public.wimblo_crm_same_person(due.party_id,posted.party_id)
     OR (NEW.kind='dues' AND EXISTS(SELECT 1 FROM public.membership_dues d WHERE d.tenant_id=NEW.tenant_id AND d.enrollment_id=NEW.enrollment_id
        AND d.term_version=NEW.term_version AND d.version=NEW.source_version AND d.at>NEW.at)) THEN
    RAISE EXCEPTION 'Payment comparison requires an eligible matching source' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
   END IF;
  ELSIF NEW.kind='gift' THEN
   SELECT f.* INTO g FROM public.fundraising_gifts f WHERE f.tenant_id=NEW.tenant_id AND f.gift_id=NEW.gift_id;
   -- A later gift revision may be voided, refunded or edited. Do not infer that its updated values were present
   -- in the historical gift. The workspace time zone may have changed since, so allow one day beyond UTC.
   IF posted.currency_scale<>2 OR g.version IS NULL OR g.version<NEW.source_version
     OR (g.version=NEW.source_version AND (g.status<>'posted' OR g.gift_type IN ('in_kind','fee_payment') OR g.payment_method='in_kind'
       OR g.gift_date>(NEW.at AT TIME ZONE 'UTC')::date+1 OR NOT public.wimblo_crm_same_person(g.party_id,posted.party_id)
       OR g.amount_cents<>amount OR g.currency<>posted.currency)) THEN
    RAISE EXCEPTION 'Payment comparison requires an eligible matching gift' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
   END IF;
  ELSIF NOT EXISTS(SELECT 1 FROM public.membership_dues d JOIN public.membership_terms term
     ON term.tenant_id=d.tenant_id AND term.enrollment_id=d.enrollment_id AND term.version=d.term_version
     WHERE d.tenant_id=NEW.tenant_id AND d.enrollment_id=NEW.enrollment_id AND d.term_version=NEW.term_version
      AND d.version=NEW.source_version AND d.at<=NEW.at AND d.status='assessed' AND public.wimblo_crm_same_person(term.party_id,posted.party_id)
      AND d.amount_minor=amount AND d.currency=posted.currency AND d.currency_scale=posted.currency_scale)
    OR EXISTS(SELECT 1 FROM public.membership_dues n WHERE n.tenant_id=NEW.tenant_id AND n.enrollment_id=NEW.enrollment_id
      AND n.term_version=NEW.term_version AND n.version>NEW.source_version AND n.at<NEW.at)
    OR EXISTS(SELECT 1 FROM public.membership_terms t WHERE t.tenant_id=NEW.tenant_id AND t.enrollment_id=NEW.enrollment_id
      AND t.action='cancel' AND t.at<NEW.at) THEN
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
 END $fn$`;

// Codes only, for the people who can already read the source module. No amounts, payer or settlement leave here.
const paymentStatus=`CREATE FUNCTION public.wimblo_crm_payment_status(p_kind text,p_ids uuid[],p_parts text[])
 RETURNS TABLE(id uuid,part text,status text)
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
 #variable_conflict use_column
 DECLARE
  tenant uuid:=public.wimblo_current_tenant();
  role text; payments_on boolean;
 BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('gift','dues') OR p_ids IS NULL OR p_parts IS NULL
    OR cardinality(p_ids)<>cardinality(p_parts) OR cardinality(p_ids)>100 THEN
   RAISE EXCEPTION 'Invalid payment status request' USING ERRCODE='22023';
  END IF;
  role:=coalesce(public.wimblo_crm_customization_role(nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid),'');
  IF tenant IS NULL OR role NOT IN ('owner','admin','staff','viewer') OR (p_kind='dues' AND role NOT IN ('owner','admin'))
    OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules m WHERE m.tenant_id=tenant
      AND m.module_key=CASE WHEN p_kind='dues' THEN 'membership' ELSE 'fundraising' END
      AND m.state IN ('enabled','suspended','retiring')) THEN
   RAISE EXCEPTION 'Payment status is unavailable' USING ERRCODE='42501';
  END IF;
  payments_on:=EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules m WHERE m.tenant_id=tenant AND m.module_key='payments' AND m.state='enabled');
  RETURN QUERY SELECT asked.id,asked.part,CASE
     WHEN NOT payments_on THEN 'unavailable'
     WHEN linked.settlement_id IS NULL THEN CASE WHEN due.due_minor>0 THEN 'unpaid' ELSE 'nothing_due' END
     WHEN money.disputed>0 THEN 'disputed'
     WHEN money.currency<>due.currency OR money.currency_scale<>due.currency_scale THEN 'review'
     WHEN money.held>due.due_minor THEN 'refund_due'
     WHEN money.held<due.due_minor THEN 'review'
     WHEN due.due_minor>0 THEN 'paid'
     ELSE 'settled_zero' END
   FROM unnest(p_ids,p_parts) AS asked(id,part)
   CROSS JOIN LATERAL (SELECT * FROM public.wimblo_crm_payment_due(p_kind,asked.id,asked.part) OFFSET 0) due
   LEFT JOIN LATERAL (
     SELECT e.settlement_id FROM public.payment_source_events e WHERE p_kind='gift' AND e.tenant_id=tenant AND e.linked AND e.kind='gift'
       AND e.gift_id=asked.id AND NOT EXISTS(SELECT 1 FROM public.payment_source_events n
        WHERE n.tenant_id=e.tenant_id AND n.settlement_id=e.settlement_id AND n.version>e.version)
     UNION ALL
     SELECT e.settlement_id FROM public.payment_source_events e WHERE p_kind='dues' AND e.tenant_id=tenant AND e.linked AND e.kind='dues'
       AND e.enrollment_id=asked.id AND e.term_version=(CASE WHEN asked.part ~ '^[1-9][0-9]{0,8}$' THEN asked.part::integer END)
       AND NOT EXISTS(SELECT 1 FROM public.payment_source_events n
        WHERE n.tenant_id=e.tenant_id AND n.settlement_id=e.settlement_id AND n.version>e.version)
     LIMIT 1) linked ON true
   LEFT JOIN LATERAL (
     SELECT o.currency,o.currency_scale,
       sum(CASE e.type WHEN 'capture' THEN e.amount_minor WHEN 'refund' THEN -e.amount_minor WHEN 'loss' THEN -e.amount_minor ELSE 0 END) AS held,
       sum(CASE e.type WHEN 'dispute' THEN e.amount_minor WHEN 'release' THEN -e.amount_minor WHEN 'loss' THEN -e.amount_minor ELSE 0 END) AS disputed
     FROM public.payment_postings o JOIN public.payment_events e ON e.tenant_id=tenant AND e.intent_id=o.intent_id
     WHERE o.tenant_id=tenant AND o.settlement_id=linked.settlement_id
     GROUP BY o.currency,o.currency_scale) money ON true;
 END $fn$`;

export const paymentAfterPostingMigrations=migration=>[
 migration(87,'crm-payments-after-posting',[
  driftCheck('payments after posting'),
  // Rows written before this migration keep both empty and stay under the old restore check.
  `ALTER TABLE payment_source_events
    ADD COLUMN intent_version integer CHECK (intent_version>=2),
    ADD COLUMN held_minor bigint CHECK (held_minor BETWEEN 1 AND 9007199254740991),
    ADD CONSTRAINT payment_source_held CHECK ((intent_version IS NULL)=(held_minor IS NULL) AND (linked OR intent_version IS NULL))`,
  paymentGuard,
  settlementGuard,
  paymentDue,
  sourceGuard,
  paymentStatus,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_payment_due(text,uuid,text),public.wimblo_crm_payment_status(text,uuid[],text[]) FROM PUBLIC`,
  repin(87)
 ])
];
