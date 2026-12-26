// W05-M: money a person received by hand (cash, cheque or bank transfer) against one membership term (88). Kept apart
// from provider payments: no intent, settlement or posting. Every change adds a full snapshot; nothing is rewritten.
import {driftCheck,patchFunction,repin} from './partyMergeMigrations.js';

const table=`CREATE TABLE payment_offline_events(
  tenant_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  version integer NOT NULL CHECK (version>=1),
  action text NOT NULL CHECK (action IN ('record','correct','return','void')),
  status text NOT NULL CHECK (status IN ('received','void')),
  kind text NOT NULL CHECK (kind='dues'),
  enrollment_id uuid NOT NULL,
  term_version integer NOT NULL,
  dues_version integer NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
  returned_minor bigint NOT NULL DEFAULT 0,
  currency text NOT NULL,
  currency_scale smallint NOT NULL,
  method text NOT NULL CHECK (method IN ('cash','cheque','transfer')),
  reference text,
  received_on date NOT NULL CHECK (isfinite(received_on) AND received_on>=DATE '2000-01-01'),
  returned_on date,
  reason text,
  actor_identity_id uuid NOT NULL,
  request_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
  PRIMARY KEY (tenant_id,payment_id,version),
  UNIQUE (tenant_id,request_id),
  CHECK (returned_minor BETWEEN 0 AND amount_minor),
  CHECK ((returned_minor=0)=(returned_on IS NULL) AND (returned_on IS NULL OR returned_on>=received_on)),
  CHECK (method='cash' OR reference IS NOT NULL),
  CHECK ((action='record')=(version=1) AND (action='record')=(reason IS NULL) AND (action='void')=(status='void')),
  CHECK (reference=btrim(reference,U&' \\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\202F\\205F\\3000')
    AND char_length(reference) BETWEEN 1 AND 80 AND reference !~ U&'[[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'),
  CHECK (reason=btrim(reason,U&' \\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\202F\\205F\\3000')
    AND char_length(reason) BETWEEN 3 AND 500 AND reason !~ U&'[[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'),
  FOREIGN KEY (tenant_id,enrollment_id,term_version,dues_version) REFERENCES membership_dues(tenant_id,enrollment_id,term_version,version),
  FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,request_id) REFERENCES payment_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
 )`;

// "Today" for dates a person types, in the workspace time zone. The guard and the service both ask here.
const workspaceToday=`CREATE FUNCTION public.wimblo_crm_workspace_today() RETURNS date LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE zone text;
 BEGIN
  SELECT config->>'displayTimezone' INTO zone FROM wimblo_platform.tenant_modules WHERE tenant_id=public.wimblo_current_tenant() AND module_key='core';
  BEGIN
   RETURN (transaction_timestamp() AT TIME ZONE coalesce(nullif(zone,''),'UTC'))::date;
  EXCEPTION WHEN invalid_parameter_value THEN
   RETURN (transaction_timestamp() AT TIME ZONE 'UTC')::date;
  END;
 END $fn$`;

const guard=`CREATE FUNCTION public.wimblo_crm_payment_offline_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
  restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
  prior record; owed record; today date; held numeric; mixed boolean;
 BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Offline payment history is immutable' USING ERRCODE='42501'; END IF;
  IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
   RAISE EXCEPTION 'Offline payment tenant mismatch' USING ERRCODE='42501';
  END IF;
  IF TG_WHEN='AFTER' THEN
   IF NOT EXISTS(SELECT 1 FROM public.payment_requests r WHERE r.tenant_id=NEW.tenant_id AND r.request_id=NEW.request_id
     AND r.actor_identity_id=NEW.actor_identity_id AND r.at=NEW.at AND r.result=jsonb_build_object(
      'requestId',NEW.request_id,'paymentId',NEW.payment_id,'version',NEW.version,'status',NEW.status,'replayed',false)) THEN
    RAISE EXCEPTION 'Offline payment requires its matching receipt' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
   END IF;
   IF NOT restoring THEN RETURN NULL; END IF;
  ELSIF restoring THEN
   -- A restore loads versions in any order; the deferred trigger checks them once all are present.
   RETURN NEW;
  ELSE
   IF NEW.actor_identity_id IS DISTINCT FROM actor OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
     OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='payments' AND state='enabled' FOR SHARE) THEN
    RAISE EXCEPTION 'Offline payment requires administrator and module access' USING ERRCODE='42501';
   END IF;
   -- A paused Membership module takes no new payment, but mistakes can still be fixed.
   IF NEW.action='record' AND NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='membership' AND state='enabled' FOR SHARE) THEN
    RAISE EXCEPTION 'Offline payment requires administrator and module access' USING ERRCODE='42501';
   END IF;
   IF date_trunc('milliseconds',NEW.at) IS DISTINCT FROM date_trunc('milliseconds',transaction_timestamp()) THEN
    RAISE EXCEPTION 'Use the current transaction time for payments' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
   END IF;
  END IF;

  SELECT o.* INTO prior FROM public.payment_offline_events o WHERE o.tenant_id=NEW.tenant_id AND o.payment_id=NEW.payment_id
   AND (NOT restoring OR o.version=NEW.version-1) ORDER BY o.version DESC LIMIT 1;
  IF NEW.version=1 THEN
   IF prior.version IS NOT NULL OR NEW.returned_minor<>0 THEN
    RAISE EXCEPTION 'Invalid offline payment revision' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
   END IF;
   IF NOT EXISTS(SELECT 1 FROM public.membership_dues d WHERE d.tenant_id=NEW.tenant_id AND d.enrollment_id=NEW.enrollment_id
       AND d.term_version=NEW.term_version AND d.version=NEW.dues_version AND d.status='assessed' AND d.currency=NEW.currency
       AND d.currency_scale=NEW.currency_scale AND d.at<=NEW.at) THEN
    RAISE EXCEPTION 'Offline payment requires its assessment' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
   END IF;
  ELSIF prior.version IS DISTINCT FROM NEW.version-1 OR prior.status<>'received' OR NEW.at<prior.at
     OR (NEW.kind,NEW.enrollment_id,NEW.term_version,NEW.dues_version,NEW.currency,NEW.currency_scale)
       IS DISTINCT FROM (prior.kind,prior.enrollment_id,prior.term_version,prior.dues_version,prior.currency,prior.currency_scale)
     OR (NEW.action='correct' AND (prior.returned_minor<>0 OR NEW.returned_minor<>0
       OR (NEW.amount_minor,NEW.method,NEW.reference,NEW.received_on) IS NOT DISTINCT FROM (prior.amount_minor,prior.method,prior.reference,prior.received_on)))
     OR (NEW.action='return' AND (NEW.returned_minor<=prior.returned_minor OR NEW.returned_on<prior.returned_on
       OR (NEW.amount_minor,NEW.method,NEW.reference,NEW.received_on) IS DISTINCT FROM (prior.amount_minor,prior.method,prior.reference,prior.received_on)))
     OR (NEW.action='void' AND (NEW.amount_minor,NEW.returned_minor,NEW.method,NEW.reference,NEW.received_on,NEW.returned_on)
       IS DISTINCT FROM (prior.amount_minor,prior.returned_minor,prior.method,prior.reference,prior.received_on,prior.returned_on)) THEN
   RAISE EXCEPTION 'Invalid offline payment revision' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
  END IF;

  -- The workspace time zone may have changed since a restored row, so allow one day beyond UTC.
  today:=CASE WHEN restoring THEN (NEW.at AT TIME ZONE 'UTC')::date+1 ELSE public.wimblo_crm_workspace_today() END;
  IF NEW.received_on>today OR NEW.returned_on>today THEN
   RAISE EXCEPTION 'Offline payment dates cannot be after today' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
  END IF;

  -- What is owed is checked when money is added, and never again on restore: dues, links and other payments change
  -- independently afterwards, so a correct archive would be refused.
  IF NOT restoring AND (NEW.action='record' OR (NEW.action='correct' AND NEW.amount_minor>prior.amount_minor)) THEN
   SELECT * INTO owed FROM public.wimblo_crm_payment_due('dues',NEW.enrollment_id,NEW.term_version::text);
   SELECT coalesce(sum(o.amount_minor-o.returned_minor),0),coalesce(bool_or((o.currency,o.currency_scale) IS DISTINCT FROM (NEW.currency,NEW.currency_scale)),false)
    INTO held,mixed FROM public.payment_offline_events o
    WHERE o.tenant_id=NEW.tenant_id AND o.enrollment_id=NEW.enrollment_id AND o.term_version=NEW.term_version AND o.payment_id<>NEW.payment_id
     AND o.status='received' AND o.amount_minor>o.returned_minor
     AND NOT EXISTS(SELECT 1 FROM public.payment_offline_events n WHERE n.tenant_id=o.tenant_id AND n.payment_id=o.payment_id AND n.version>o.version);
   IF owed.party_id IS NULL OR owed.currency IS DISTINCT FROM NEW.currency OR owed.currency_scale IS DISTINCT FROM NEW.currency_scale
     OR (NEW.action='record' AND owed.source_version IS DISTINCT FROM NEW.dues_version) OR mixed OR held+NEW.amount_minor>owed.due_minor
     OR EXISTS(SELECT 1 FROM public.payment_source_events l WHERE l.tenant_id=NEW.tenant_id AND l.kind='dues' AND l.linked
       AND l.enrollment_id=NEW.enrollment_id AND l.term_version=NEW.term_version
       AND NOT EXISTS(SELECT 1 FROM public.payment_source_events n WHERE n.tenant_id=l.tenant_id AND n.settlement_id=l.settlement_id AND n.version>l.version)) THEN
    RAISE EXCEPTION 'Offline payment requires an amount still owed' USING ERRCODE='23514',CONSTRAINT='payment_intent_conflict';
   END IF;
  END IF;
  RETURN NEW;
 END $fn$`;

// Without this a payment_requests row written for an offline payment is refused at commit.
const sourceGuard=patchFunction('public.wimblo_crm_payment_source_guard()',
 'AND NOT EXISTS(SELECT 1 FROM public.payment_source_events l WHERE l.tenant_id=NEW.tenant_id AND l.request_id=NEW.request_id) THEN',
 `AND NOT EXISTS(SELECT 1 FROM public.payment_source_events l WHERE l.tenant_id=NEW.tenant_id AND l.request_id=NEW.request_id)
     AND NOT EXISTS(SELECT 1 FROM public.payment_offline_events o WHERE o.tenant_id=NEW.tenant_id AND o.request_id=NEW.request_id) THEN`);

// A term holding hand-recorded money takes no provider payment. Candidates, review and the link guard all read linkable.
const paymentDue=patchFunction('public.wimblo_crm_payment_due(text,uuid,text)',
 `(d.status='assessed' AND t.action IN ('enroll','renew') AND NOT c.cancelled)`,
 `(d.status='assessed' AND t.action IN ('enroll','renew') AND NOT c.cancelled
      AND NOT EXISTS(SELECT 1 FROM public.payment_offline_events o WHERE o.tenant_id=tenant AND o.enrollment_id=t.enrollment_id
        AND o.term_version=t.version AND o.status='received' AND o.amount_minor>o.returned_minor
        AND NOT EXISTS(SELECT 1 FROM public.payment_offline_events n WHERE n.tenant_id=o.tenant_id AND n.payment_id=o.payment_id AND n.version>o.version)))`);

// Codes only, for the people who can already read the source module. No amounts, payer or settlement leave here.
const paymentStatus=`CREATE OR REPLACE FUNCTION public.wimblo_crm_payment_status(p_kind text,p_ids uuid[],p_parts text[])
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
     WHEN linked.settlement_id IS NULL AND coalesce(offline.held,0)=0 THEN CASE WHEN due.due_minor>0 THEN 'unpaid' ELSE 'nothing_due' END
     WHEN money.disputed>0 THEN 'disputed'
     WHEN money.currency<>due.currency OR money.currency_scale<>due.currency_scale THEN 'review'
     WHEN offline.held>0 AND (offline.currencies>1 OR offline.currency<>due.currency OR offline.currency_scale<>due.currency_scale) THEN 'review'
     WHEN coalesce(money.held,0)+coalesce(offline.held,0)>due.due_minor THEN 'refund_due'
     WHEN linked.settlement_id IS NULL AND offline.held<due.due_minor THEN 'part_paid'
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
     GROUP BY o.currency,o.currency_scale) money ON true
   LEFT JOIN LATERAL (
     SELECT sum(h.amount_minor-h.returned_minor) AS held,count(DISTINCT (h.currency,h.currency_scale)) AS currencies,
       min(h.currency) AS currency,min(h.currency_scale) AS currency_scale
     FROM public.payment_offline_events h WHERE p_kind='dues' AND h.tenant_id=tenant AND h.enrollment_id=asked.id
       AND h.term_version=(CASE WHEN asked.part ~ '^[1-9][0-9]{0,8}$' THEN asked.part::integer END)
       AND h.status='received' AND h.amount_minor>h.returned_minor
       AND NOT EXISTS(SELECT 1 FROM public.payment_offline_events n WHERE n.tenant_id=h.tenant_id AND n.payment_id=h.payment_id AND n.version>h.version)
     OFFSET 0) offline ON true;
 END $fn$`;

export const paymentOfflineMigrations=migration=>[
 migration(88,'crm-offline-payments',[
  driftCheck('offline payments'),
  table,
  `CREATE INDEX payment_offline_dues ON payment_offline_events(tenant_id,enrollment_id,term_version)`,
  workspaceToday,
  guard,
  `ALTER TABLE payment_offline_events ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE payment_offline_events FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY payment_offline_events_tenant_isolation ON payment_offline_events USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
  `CREATE POLICY payment_offline_events_administrator ON payment_offline_events AS RESTRICTIVE FOR SELECT USING(
    nullif(current_setting('wimblo.actor_identity_id',true),'') IS NULL OR
    current_user=(SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid='public.payment_offline_events'::regclass) OR
    ((SELECT public.wimblo_crm_customization_role(nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid)) IN ('owner','admin')
     AND EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=public.wimblo_current_tenant()
      AND module_key='payments' AND state IN ('enabled','suspended','retiring'))))`,
  `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON payment_offline_events FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
  `CREATE TRIGGER payment_guard BEFORE INSERT OR UPDATE OR DELETE ON payment_offline_events FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_payment_offline_guard()`,
  `CREATE CONSTRAINT TRIGGER payment_receipt AFTER INSERT ON payment_offline_events DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_payment_offline_guard()`,
  sourceGuard,
  paymentDue,
  paymentStatus,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_workspace_today(),public.wimblo_crm_payment_offline_guard() FROM PUBLIC`,
  repin(88)
 ])
];
