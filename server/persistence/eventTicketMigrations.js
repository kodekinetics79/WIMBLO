// W11: priced event tickets (89). A price belongs to the ticket type and never changes. A credit lowers what one
// registration owes. Money received by hand for a registration shares payment_offline_events with dues. No ticket money
// enters gift totals.
import {driftCheck,patchFunction,repin} from './partyMergeMigrations.js';

// The newest version of each payment, in one sorted pass. A subquery that looks each row up again plans well on a small
// table and takes minutes once a reused plan meets a large one. OFFSET 0 keeps the pass fenced.
const latest=where=>`SELECT DISTINCT ON (e.payment_id) e.payment_id,e.status,e.amount_minor,e.returned_minor,e.currency,e.currency_scale
  FROM public.payment_offline_events e WHERE ${where}
  ORDER BY e.payment_id,e.version DESC OFFSET 0`;
const ofTerm=(tenant,enrollment,version)=>latest(`e.tenant_id=${tenant} AND e.enrollment_id=${enrollment} AND e.term_version=${version}`);
const ofRegistration=(tenant,event,registration)=>latest(`e.tenant_id=${tenant} AND e.kind='registration' AND e.event_id=${event} AND e.registration_id=${registration}`);

const prices=`ALTER TABLE event_ticket_types
  ADD COLUMN price_minor bigint NOT NULL DEFAULT 0 CHECK (price_minor BETWEEN 0 AND 9007199254740991),
  ADD COLUMN currency text,
  ADD COLUMN currency_scale smallint,
  ADD CONSTRAINT event_ticket_price
    CHECK ((price_minor=0)=(currency IS NULL) AND (currency IS NULL)=(currency_scale IS NULL))`;

// The pairs money may have are the ones dues and payments already allow. The rule is copied from the dues table, so the
// list is not written out again. It passes a free ticket, whose currency and scale are null.
const currencyPairs=`DO $do$
 DECLARE pairs text;
 BEGIN
  SELECT pg_get_constraintdef(oid) INTO STRICT pairs FROM pg_constraint
   WHERE conrelid='public.membership_dues'::regclass AND contype='c' AND pg_get_constraintdef(oid) LIKE '%currency_scale%';
  EXECUTE format('ALTER TABLE public.event_ticket_types ADD CONSTRAINT event_ticket_currency_pair %s',pairs);
 END $do$`;

// One currency per event. The rule does not depend on the order rows arrive in, so it also holds on restore.
const ticketCurrency=`CREATE FUNCTION public.wimblo_crm_event_ticket_currency() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 BEGIN
  IF EXISTS(SELECT 1 FROM public.event_ticket_types t WHERE t.tenant_id=NEW.tenant_id AND t.event_id=NEW.event_id
      AND t.currency IS NOT NULL AND (t.currency,t.currency_scale) IS DISTINCT FROM (NEW.currency,NEW.currency_scale)) THEN
   RAISE EXCEPTION 'An event sells tickets in one currency' USING ERRCODE='23514',CONSTRAINT='event_ticket_conflict';
  END IF;
  RETURN NULL;
 END $fn$`;

const credits=`CREATE TABLE event_registration_credits(
  tenant_id uuid NOT NULL,
  event_id uuid NOT NULL,
  registration_id uuid NOT NULL,
  version integer NOT NULL CHECK (version>=1),
  action text NOT NULL CHECK (action IN ('credit','reverse')),
  reverses_version integer,
  amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
  reason text NOT NULL,
  actor_identity_id uuid NOT NULL,
  request_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
  PRIMARY KEY (tenant_id,event_id,registration_id,version),
  UNIQUE (tenant_id,request_id),
  UNIQUE (tenant_id,event_id,registration_id,reverses_version),
  CHECK ((action='reverse')=(reverses_version IS NOT NULL)),
  CHECK (reverses_version<version),
  CHECK (reason=btrim(reason,U&' \\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\202F\\205F\\3000')
    AND char_length(reason) BETWEEN 3 AND 500 AND reason !~ U&'[[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'),
  FOREIGN KEY (tenant_id,event_id,registration_id) REFERENCES event_registrations(tenant_id,event_id,registration_id),
  FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,request_id) REFERENCES event_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
 )`;

const creditGuard=`CREATE FUNCTION public.wimblo_crm_event_credit_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
  restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
  previous timestamptz; price bigint; credited numeric;
 BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Event credit history is immutable' USING ERRCODE='42501'; END IF;
  IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
   RAISE EXCEPTION 'Event credit tenant mismatch' USING ERRCODE='42501';
  END IF;
  IF TG_WHEN='AFTER' THEN
   IF NOT EXISTS(SELECT 1 FROM public.event_requests r WHERE r.tenant_id=NEW.tenant_id AND r.request_id=NEW.request_id
     AND r.actor_identity_id=NEW.actor_identity_id AND r.created_at=NEW.at AND r.result=jsonb_build_object(
      'requestId',NEW.request_id,'eventId',NEW.event_id,'registrationId',NEW.registration_id,'version',NEW.version,'action',NEW.action,'replayed',false)) THEN
    RAISE EXCEPTION 'Event credit requires its matching receipt' USING ERRCODE='23514',CONSTRAINT='event_ticket_conflict';
   END IF;
   IF NOT restoring THEN RETURN NULL; END IF;
  ELSIF restoring THEN
   -- A restore loads versions in any order; the deferred trigger checks them once all are present.
   RETURN NEW;
  ELSE
   IF NEW.actor_identity_id IS DISTINCT FROM actor OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
     OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='events' AND state='enabled' FOR SHARE) THEN
    RAISE EXCEPTION 'Event credit requires administrator and module access' USING ERRCODE='42501';
   END IF;
   IF date_trunc('milliseconds',NEW.at) IS DISTINCT FROM date_trunc('milliseconds',transaction_timestamp()) THEN
    RAISE EXCEPTION 'Use the current transaction time for credits' USING ERRCODE='23514',CONSTRAINT='event_ticket_conflict';
   END IF;
   -- The event may be open or closed. Only a restore meets a registration that was cancelled afterwards.
   PERFORM 1 FROM public.event_registrations WHERE tenant_id=NEW.tenant_id AND event_id=NEW.event_id
    AND registration_id=NEW.registration_id AND status IN ('confirmed','checked_in') FOR SHARE;
   IF NOT FOUND THEN
    RAISE EXCEPTION 'Event credit requires a confirmed or checked-in registration' USING ERRCODE='23514',CONSTRAINT='event_ticket_conflict';
   END IF;
  END IF;

  IF NEW.version>1 THEN
   SELECT c.at INTO previous FROM public.event_registration_credits c WHERE c.tenant_id=NEW.tenant_id AND c.event_id=NEW.event_id
    AND c.registration_id=NEW.registration_id AND c.version=NEW.version-1;
  END IF;
  IF (NEW.version=1 AND NEW.action<>'credit') OR (NEW.version>1 AND (previous IS NULL OR NEW.at<previous)) THEN
   RAISE EXCEPTION 'Invalid event credit revision' USING ERRCODE='23514',CONSTRAINT='event_ticket_conflict';
  END IF;
  SELECT t.price_minor INTO price FROM public.event_registrations r
   JOIN public.event_ticket_types t ON t.tenant_id=r.tenant_id AND t.event_id=r.event_id AND t.ticket_type_id=r.ticket_type_id
   WHERE r.tenant_id=NEW.tenant_id AND r.event_id=NEW.event_id AND r.registration_id=NEW.registration_id;
  SELECT coalesce(sum(CASE c.action WHEN 'credit' THEN c.amount_minor ELSE -c.amount_minor END),0) INTO credited
   FROM public.event_registration_credits c WHERE c.tenant_id=NEW.tenant_id AND c.event_id=NEW.event_id
    AND c.registration_id=NEW.registration_id AND c.version<NEW.version;
  credited:=credited+CASE NEW.action WHEN 'credit' THEN NEW.amount_minor ELSE -NEW.amount_minor END;
  IF coalesce(price,0)=0 OR credited<0 OR credited>price THEN
   RAISE EXCEPTION 'Event credits stay between nothing and the ticket price' USING ERRCODE='23514',CONSTRAINT='event_ticket_conflict';
  END IF;
  IF NEW.action='reverse' AND NOT EXISTS(SELECT 1 FROM public.event_registration_credits c WHERE c.tenant_id=NEW.tenant_id
      AND c.event_id=NEW.event_id AND c.registration_id=NEW.registration_id AND c.version=NEW.reverses_version
      AND c.action='credit' AND c.amount_minor=NEW.amount_minor) THEN
   RAISE EXCEPTION 'A reversal names one credit and its amount' USING ERRCODE='23514',CONSTRAINT='event_ticket_conflict';
  END IF;
  RETURN NEW;
 END $fn$`;

const offlinePayments=`ALTER TABLE payment_offline_events
  DROP CONSTRAINT payment_offline_events_kind_check,
  ADD CONSTRAINT payment_offline_events_kind_check CHECK (kind IN ('dues','registration')),
  ALTER COLUMN enrollment_id DROP NOT NULL, ALTER COLUMN term_version DROP NOT NULL, ALTER COLUMN dues_version DROP NOT NULL,
  ADD COLUMN event_id uuid, ADD COLUMN registration_id uuid,
  ADD CONSTRAINT payment_offline_source CHECK (CASE kind
    WHEN 'dues' THEN num_nonnulls(enrollment_id,term_version,dues_version)=3 AND num_nonnulls(event_id,registration_id)=0
    ELSE num_nonnulls(enrollment_id,term_version,dues_version)=0 AND num_nonnulls(event_id,registration_id)=2 END),
  ADD FOREIGN KEY (tenant_id,event_id,registration_id) REFERENCES event_registrations(tenant_id,event_id,registration_id)`;

const offlineGuard=(before,after)=>patchFunction('public.wimblo_crm_payment_offline_guard()',before,after);
const guardPatches=[
 // A paused module takes no new payment: Events for a registration, Membership for dues.
 offlineGuard("module_key='membership' AND state='enabled' FOR SHARE",
  "module_key=CASE WHEN NEW.kind='registration' THEN 'events' ELSE 'membership' END AND state='enabled' FOR SHARE"),
 // Version 1 names a priced ticket in the same currency, or an assessment.
 offlineGuard(`IF NOT EXISTS(SELECT 1 FROM public.membership_dues d WHERE d.tenant_id=NEW.tenant_id AND d.enrollment_id=NEW.enrollment_id
       AND d.term_version=NEW.term_version AND d.version=NEW.dues_version AND d.status='assessed' AND d.currency=NEW.currency
       AND d.currency_scale=NEW.currency_scale AND d.at<=NEW.at) THEN`,
 `IF (CASE WHEN NEW.kind='registration' THEN NOT EXISTS(SELECT 1 FROM public.event_registrations r
       JOIN public.event_ticket_types t ON t.tenant_id=r.tenant_id AND t.event_id=r.event_id AND t.ticket_type_id=r.ticket_type_id
       WHERE r.tenant_id=NEW.tenant_id AND r.event_id=NEW.event_id AND r.registration_id=NEW.registration_id
        AND t.price_minor>0 AND t.currency=NEW.currency AND t.currency_scale=NEW.currency_scale)
     ELSE NOT EXISTS(SELECT 1 FROM public.membership_dues d WHERE d.tenant_id=NEW.tenant_id AND d.enrollment_id=NEW.enrollment_id
       AND d.term_version=NEW.term_version AND d.version=NEW.dues_version AND d.status='assessed' AND d.currency=NEW.currency
       AND d.currency_scale=NEW.currency_scale AND d.at<=NEW.at) END) THEN`),
 offlineGuard(`(NEW.kind,NEW.enrollment_id,NEW.term_version,NEW.dues_version,NEW.currency,NEW.currency_scale)
       IS DISTINCT FROM (prior.kind,prior.enrollment_id,prior.term_version,prior.dues_version,prior.currency,prior.currency_scale)`,
 `(NEW.kind,NEW.enrollment_id,NEW.term_version,NEW.dues_version,NEW.event_id,NEW.registration_id,NEW.currency,NEW.currency_scale)
       IS DISTINCT FROM (prior.kind,prior.enrollment_id,prior.term_version,prior.dues_version,prior.event_id,prior.registration_id,prior.currency,prior.currency_scale)`),
 offlineGuard("public.wimblo_crm_payment_due('dues',NEW.enrollment_id,NEW.term_version::text)",
  'public.wimblo_crm_payment_due(NEW.kind,coalesce(NEW.event_id,NEW.enrollment_id),coalesce(NEW.registration_id::text,NEW.term_version::text))'),
 // What the source already holds, read by its own key.
 offlineGuard(`SELECT coalesce(sum(o.amount_minor-o.returned_minor),0),coalesce(bool_or((o.currency,o.currency_scale) IS DISTINCT FROM (NEW.currency,NEW.currency_scale)),false)
    INTO held,mixed FROM (${ofTerm('NEW.tenant_id','NEW.enrollment_id','NEW.term_version')}) o
    WHERE o.payment_id<>NEW.payment_id AND o.status='received' AND o.amount_minor>o.returned_minor;`,
 `IF NEW.kind='registration' THEN
    SELECT coalesce(sum(o.amount_minor-o.returned_minor),0),coalesce(bool_or((o.currency,o.currency_scale) IS DISTINCT FROM (NEW.currency,NEW.currency_scale)),false)
     INTO held,mixed FROM (${ofRegistration('NEW.tenant_id','NEW.event_id','NEW.registration_id')}) o
     WHERE o.payment_id<>NEW.payment_id AND o.status='received' AND o.amount_minor>o.returned_minor;
   ELSE
    SELECT coalesce(sum(o.amount_minor-o.returned_minor),0),coalesce(bool_or((o.currency,o.currency_scale) IS DISTINCT FROM (NEW.currency,NEW.currency_scale)),false)
     INTO held,mixed FROM (${ofTerm('NEW.tenant_id','NEW.enrollment_id','NEW.term_version')}) o
     WHERE o.payment_id<>NEW.payment_id AND o.status='received' AND o.amount_minor>o.returned_minor;
   END IF;`),
 // The version of the amount owed is a dues rule. A check-in between opening and saving must not refuse a payment.
 offlineGuard("OR (NEW.action='record' AND owed.source_version IS DISTINCT FROM NEW.dues_version)",
  "OR (NEW.kind='dues' AND NEW.action='record' AND owed.source_version IS DISTINCT FROM NEW.dues_version)")
];

// A free ticket returns no row. A waitlisted or cancelled registration owes nothing. No provider payment links to one.
const paymentDue=patchFunction('public.wimblo_crm_payment_due(text,uuid,text)',
 "ELSIF p_kind='dues' AND p_part ~ '^[1-9][0-9]{0,8}$' THEN",
 `ELSIF p_kind='registration' AND p_part ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
   RETURN QUERY SELECT r.party_id,
     (CASE WHEN r.status IN ('confirmed','checked_in') THEN t.price_minor-c.credited ELSE 0 END)::bigint,
     t.currency,t.currency_scale,r.version::integer,false
    -- Looked up by its own id first. Without statistics any index that starts (tenant_id,event_id) looks as good as the
    -- primary key, and reads every registration of the event.
    FROM (SELECT x.* FROM public.event_registrations x WHERE x.tenant_id=tenant AND x.registration_id=p_part::uuid OFFSET 0) r
    JOIN public.event_ticket_types t ON t.tenant_id=r.tenant_id AND t.event_id=r.event_id AND t.ticket_type_id=r.ticket_type_id
    CROSS JOIN LATERAL (SELECT coalesce(sum(CASE x.action WHEN 'credit' THEN x.amount_minor ELSE -x.amount_minor END),0) AS credited
      FROM public.event_registration_credits x
      WHERE x.tenant_id=tenant AND x.event_id=r.event_id AND x.registration_id=r.registration_id) c
    WHERE r.event_id=p_id AND t.price_minor>0;
  ELSIF p_kind='dues' AND p_part ~ '^[1-9][0-9]{0,8}$' THEN`);

// Codes only, for the people who can already read the source module. No amounts, payer or settlement leave here.
const paymentStatus=`CREATE OR REPLACE FUNCTION public.wimblo_crm_payment_status(p_kind text,p_ids uuid[],p_parts text[])
 RETURNS TABLE(id uuid,part text,status text)
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET plan_cache_mode=force_custom_plan AS $fn$
 #variable_conflict use_column
 DECLARE
  tenant uuid:=public.wimblo_current_tenant();
  role text; payments_on boolean;
 BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('gift','dues','registration') OR p_ids IS NULL OR p_parts IS NULL
    OR cardinality(p_ids)<>cardinality(p_parts) OR cardinality(p_ids)>100 THEN
   RAISE EXCEPTION 'Invalid payment status request' USING ERRCODE='22023';
  END IF;
  role:=coalesce(public.wimblo_crm_customization_role(nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid),'');
  IF tenant IS NULL OR role NOT IN ('owner','admin','staff','viewer') OR (p_kind='dues' AND role NOT IN ('owner','admin'))
    OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules m WHERE m.tenant_id=tenant
      AND m.module_key=CASE p_kind WHEN 'dues' THEN 'membership' WHEN 'registration' THEN 'events' ELSE 'fundraising' END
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
     -- Each branch has null keys for the other kind, so each reads by its own key before anything is added up.
     FROM ((${ofTerm('tenant',"(CASE WHEN p_kind='dues' THEN asked.id END)","(CASE WHEN p_kind='dues' AND asked.part ~ '^[1-9][0-9]{0,8}$' THEN asked.part::integer END)")})
       UNION ALL
       (${ofRegistration('tenant',"(CASE WHEN p_kind='registration' THEN asked.id END)","(CASE WHEN p_kind='registration' AND asked.part ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN asked.part::uuid END)")})) h
     WHERE h.status='received' AND h.amount_minor>h.returned_minor
     OFFSET 0) offline ON true;
 END $fn$`;

export const eventTicketMigrations=migration=>[
 migration(89,'crm-event-ticket-payments',[
  driftCheck('priced event tickets'),
  prices,
  currencyPairs,
  ticketCurrency,
  `CREATE TRIGGER event_ticket_currency AFTER INSERT ON event_ticket_types FOR EACH ROW WHEN (NEW.currency IS NOT NULL) EXECUTE FUNCTION public.wimblo_crm_event_ticket_currency()`,
  credits,
  creditGuard,
  `ALTER TABLE event_registration_credits ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE event_registration_credits FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY event_registration_credits_tenant_isolation ON event_registration_credits USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
  `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON event_registration_credits FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
  `CREATE TRIGGER event_credit_guard BEFORE INSERT OR UPDATE OR DELETE ON event_registration_credits FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_event_credit_guard()`,
  `CREATE CONSTRAINT TRIGGER event_credit_receipt AFTER INSERT ON event_registration_credits DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_event_credit_guard()`,
  offlinePayments,
  `CREATE INDEX payment_offline_registrations ON payment_offline_events(tenant_id,event_id,registration_id) WHERE kind='registration'`,
  ...guardPatches,
  `CREATE INDEX event_registrations_by_id ON event_registrations(tenant_id,registration_id)`,
  paymentDue,
  paymentStatus,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_event_ticket_currency(),public.wimblo_crm_event_credit_guard() FROM PUBLIC`,
  repin(89)
 ])
];
