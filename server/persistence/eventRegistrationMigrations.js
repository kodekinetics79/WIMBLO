// Public event registration (100): an event's public page, what a member of the public asked for, and what the provider
// later said about the money. The public request and the provider event have no signed-in person and no CRM record is made
// for them. A row holds its own seat until staff add it to the event as an ordinary registration, choosing the person.
import {line} from './onlineGivingMigrations.js';
import {driftCheck,patchFunction,repin} from './partyMergeMigrations.js';

const TABLES=['event_public_pages','event_online_registrations','event_online_events'];
const providerId=column=>`CHECK (${column} ~ '^[A-Za-z0-9_]{1,255}$')`;
const moduleOn=key=>`EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='${key}' AND state='enabled' FOR SHARE)`;
// What Stripe takes as hundredths.
const chargeable=t=>`${t}.currency_scale=2 AND ${t}.currency NOT IN ('ISK','UGX')`;

const pages=`CREATE TABLE event_public_pages(
  tenant_id uuid NOT NULL,
  event_id uuid NOT NULL,
  public_slug text NOT NULL CHECK (public_slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(public_slug) BETWEEN 8 AND 80),
  status text NOT NULL CHECK (status IN ('open','closed')),
  daily_limit integer NOT NULL DEFAULT 200 CHECK (daily_limit BETWEEN 1 AND 10000),
  version integer NOT NULL DEFAULT 1 CHECK (version>=1),
  actor_identity_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(created_at)),
  updated_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(updated_at)),
  PRIMARY KEY (tenant_id,event_id),
  UNIQUE (public_slug),
  FOREIGN KEY (tenant_id,event_id) REFERENCES event_sessions(tenant_id,event_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
 )`;

// held: priced and unpaid, a seat until held_until, or for as long as its payment page may still be open. confirmed: a
// seat. full: paid after the seat had gone, or after it was released. review: refunded in full, waiting for staff. released:
// the seat was given back. Only the first two hold a seat. A partial refund or a dispute changes the money, not the status.
const registrations=`CREATE TABLE event_online_registrations(
  tenant_id uuid NOT NULL,
  online_id uuid NOT NULL,
  event_id uuid NOT NULL,
  ticket_type_id uuid NOT NULL,
  name text NOT NULL ${line('name',1,200)},
  email text NOT NULL ${line('email',3,254)} CHECK (email ~ '^[^[:space:]@]+@[^[:space:]@]+$'),
  amount_minor bigint NOT NULL CHECK (amount_minor>=0),
  currency text,
  currency_scale smallint,
  status text NOT NULL CHECK (status IN ('held','confirmed','full','review','released')),
  held_until timestamptz CHECK (isfinite(held_until)),
  request_key uuid NOT NULL,
  provider text CHECK (provider='stripe'),
  provider_account_id text,
  session_id text ${providerId('session_id')},
  provider_reference text ${providerId('provider_reference')},
  refunded_minor bigint NOT NULL DEFAULT 0 CHECK (refunded_minor>=0),
  disputed boolean NOT NULL DEFAULT false,
  registration_id uuid,
  dismissed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(created_at)),
  PRIMARY KEY (tenant_id,online_id),
  UNIQUE (tenant_id,request_key),
  UNIQUE (tenant_id,online_id,provider,provider_account_id),
  UNIQUE (tenant_id,provider,session_id),
  UNIQUE (tenant_id,provider,provider_reference),
  UNIQUE (tenant_id,event_id,registration_id),
  CHECK ((amount_minor=0)=(currency IS NULL) AND (currency IS NULL)=(currency_scale IS NULL)),
  CHECK ((amount_minor=0)=(provider IS NULL) AND (provider IS NULL)=(provider_account_id IS NULL) AND (amount_minor=0)=(held_until IS NULL)),
  CHECK (status<>'held' OR amount_minor>0),
  CHECK (registration_id IS NULL OR status IN ('confirmed','review','released')),
  CHECK (refunded_minor<=amount_minor AND (refunded_minor=0 AND NOT disputed OR provider_reference IS NOT NULL)),
  FOREIGN KEY (tenant_id,event_id) REFERENCES event_public_pages(tenant_id,event_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,event_id,ticket_type_id) REFERENCES event_ticket_types(tenant_id,event_id,ticket_type_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,provider,provider_account_id) REFERENCES giving_accounts(tenant_id,provider,provider_account_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,event_id,registration_id) REFERENCES event_registrations(tenant_id,event_id,registration_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED
 )`;

const events=`CREATE TABLE event_online_events(
  tenant_id uuid NOT NULL,
  provider text NOT NULL,
  provider_event_id text NOT NULL ${providerId('provider_event_id')},
  event_type text NOT NULL CHECK (event_type ~ '^[a-z0-9_.]{1,100}$'),
  provider_account_id text NOT NULL,
  online_id uuid NOT NULL,
  object_id text NOT NULL ${providerId('object_id')},
  outcome text NOT NULL CHECK (outcome IN ('paid','review')),
  provider_reference text ${providerId('provider_reference')},
  body_sha256 text NOT NULL CHECK (body_sha256 ~ '^[0-9a-f]{64}$'),
  at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
  provider_paid_at timestamptz CHECK (isfinite(provider_paid_at)),
  PRIMARY KEY (tenant_id,provider,provider_event_id),
  CHECK ((outcome='paid')=(provider_reference IS NOT NULL)),
  CHECK ((outcome='paid')=(provider_paid_at IS NOT NULL)),
  FOREIGN KEY (tenant_id,online_id,provider,provider_account_id) REFERENCES event_online_registrations(tenant_id,online_id,provider,provider_account_id) ON DELETE RESTRICT
 )`;

// An overdue hold with a payment page keeps its seat until the provider says that page is closed: the buyer may have paid.
export const seatHeld=`registration_id IS NULL AND (status='confirmed' OR status='held' AND (session_id IS NOT NULL OR held_until>transaction_timestamp()))`;
const seats=`CREATE FUNCTION public.wimblo_crm_event_online_seats(p_event uuid,p_ticket uuid,p_except uuid)
  RETURNS TABLE(total integer,ticket integer) LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   SELECT count(*)::integer,(count(*) FILTER (WHERE ticket_type_id=p_ticket))::integer FROM public.event_online_registrations
   WHERE tenant_id=public.wimblo_current_tenant() AND event_id=p_event AND online_id IS DISTINCT FROM p_except AND ${seatHeld}
  $fn$`;
const paidOnline=`CREATE FUNCTION public.wimblo_crm_event_paid_online(p_event uuid,p_registration uuid) RETURNS bigint
  LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   SELECT coalesce(sum(amount_minor-refunded_minor),0)::bigint FROM public.event_online_registrations
   WHERE tenant_id=public.wimblo_current_tenant() AND event_id=p_event AND registration_id=p_registration AND status IN ('confirmed','review') AND provider_reference IS NOT NULL
  $fn$`;

const start=`actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
  restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));`;
const sameTenant=`IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
   RAISE EXCEPTION 'Event registration tenant mismatch' USING ERRCODE='42501';
  END IF;`;
const refuse=(message,constraint='event_online_conflict')=>`RAISE EXCEPTION '${message}' USING ERRCODE='23514',CONSTRAINT='${constraint}';`;

const pageGuard=`CREATE FUNCTION public.wimblo_crm_event_page_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  ${start}
 BEGIN
  IF TG_OP NOT IN ('INSERT','UPDATE') THEN RAISE EXCEPTION 'A public event page cannot be removed' USING ERRCODE='42501'; END IF;
  ${sameTenant}
  IF restoring AND TG_OP='INSERT' THEN RETURN NEW; END IF;
  IF NEW.actor_identity_id IS DISTINCT FROM actor OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
    OR NOT ${moduleOn('events')} THEN
   RAISE EXCEPTION 'A public event page requires administrator and module access' USING ERRCODE='42501';
  END IF;
  IF TG_OP='INSERT' THEN
   IF NEW.version<>1 THEN ${refuse('A new public page starts at version 1')} END IF;
  ELSIF (NEW.tenant_id,NEW.event_id,NEW.public_slug,NEW.created_at) IS DISTINCT FROM (OLD.tenant_id,OLD.event_id,OLD.public_slug,OLD.created_at)
    OR NEW.version<>OLD.version+1 THEN
   ${refuse('The public page has changed')}
  END IF;
  IF NEW.status='open' AND EXISTS(SELECT 1 FROM public.event_ticket_types t WHERE t.tenant_id=NEW.tenant_id AND t.event_id=NEW.event_id AND t.price_minor>0)
    AND NOT (${moduleOn('payments')}
     AND EXISTS(SELECT 1 FROM public.giving_accounts a WHERE a.tenant_id=NEW.tenant_id)
     AND NOT EXISTS(SELECT 1 FROM public.event_ticket_types t WHERE t.tenant_id=NEW.tenant_id AND t.event_id=NEW.event_id AND t.price_minor>0 AND NOT (${chargeable('t')}))) THEN
   ${refuse('Priced tickets need a connected payment account and a two decimal currency','event_page_payments')}
  END IF;
  RETURN NEW;
 END $fn$`;

// Every tenant write queues at wimblo_crm_write_gate(), so the counts cannot race. A new request never passes people who
// are already waiting. Money that arrives takes a seat only if one is left.
const registrationGuard=`CREATE FUNCTION public.wimblo_crm_event_online_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  ${start}
  event record; page record; ticket record; taken record; held record;
 BEGIN
  IF TG_OP NOT IN ('INSERT','UPDATE') THEN RAISE EXCEPTION 'Public registrations cannot be removed' USING ERRCODE='42501'; END IF;
  ${sameTenant}
  IF restoring AND TG_OP='INSERT' THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' THEN
   IF NOT public.wimblo_crm_connection_enabled() OR NOT ${moduleOn('events')}
     OR (NEW.amount_minor>0 AND NOT ${moduleOn('payments')}) THEN
    RAISE EXCEPTION 'Event registration is not available' USING ERRCODE='42501';
   END IF;
   SELECT p.* INTO page FROM public.event_public_pages p WHERE p.tenant_id=NEW.tenant_id AND p.event_id=NEW.event_id;
   SELECT e.* INTO event FROM public.event_sessions e WHERE e.tenant_id=NEW.tenant_id AND e.event_id=NEW.event_id;
   SELECT t.* INTO ticket FROM public.event_ticket_types t WHERE t.tenant_id=NEW.tenant_id AND t.event_id=NEW.event_id AND t.ticket_type_id=NEW.ticket_type_id;
   IF page.status IS DISTINCT FROM 'open' OR event.status IS DISTINCT FROM 'open' OR event.ends_at<=transaction_timestamp() OR ticket.ticket_type_id IS NULL
     OR (NEW.amount_minor,NEW.currency,NEW.currency_scale) IS DISTINCT FROM (ticket.price_minor,ticket.currency,ticket.currency_scale)
     OR NEW.session_id IS NOT NULL OR NEW.provider_reference IS NOT NULL OR NEW.registration_id IS NOT NULL OR NEW.dismissed
     OR NEW.created_at IS DISTINCT FROM transaction_timestamp()
     OR NOT (CASE WHEN NEW.amount_minor=0 THEN NEW.status='confirmed'
       ELSE NEW.status='held' AND NEW.held_until=transaction_timestamp()+interval '45 minutes'
        AND EXISTS(SELECT 1 FROM public.giving_accounts a WHERE a.tenant_id=NEW.tenant_id AND a.provider=NEW.provider AND a.provider_account_id=NEW.provider_account_id) END) THEN
    ${refuse('A public registration requires an open page and the ticket price')}
   END IF;
   -- Against flooding, so it counts what costs the sender nothing and still takes room: free places and holds still
   -- running. Paid sales, released places and holds that ran out do not use it up.
   IF (SELECT count(*) FROM public.event_online_registrations r WHERE r.tenant_id=NEW.tenant_id AND r.event_id=NEW.event_id
     AND r.created_at>NEW.created_at-interval '24 hours' AND r.provider_reference IS NULL AND r.status<>'released'
     AND NOT (r.status='held' AND r.held_until<=transaction_timestamp()))>=page.daily_limit THEN
    ${refuse('The event has reached its daily limit','event_online_daily_limit')}
   END IF;
   SELECT count(*) AS total,count(*) FILTER (WHERE r.ticket_type_id=NEW.ticket_type_id) AS ticket INTO taken FROM public.event_registrations r
    WHERE r.tenant_id=NEW.tenant_id AND r.event_id=NEW.event_id AND r.status<>'cancelled';
   SELECT * INTO held FROM public.wimblo_crm_event_online_seats(NEW.event_id,NEW.ticket_type_id,NULL);
   IF taken.total+held.total>=event.capacity OR taken.ticket+held.ticket>=ticket.capacity THEN
    ${refuse('No place is left','event_online_full')}
   END IF;
   RETURN NEW;
  END IF;

  IF (to_jsonb(NEW)-ARRAY['status','session_id','provider_reference','registration_id','refunded_minor','disputed','dismissed']) IS DISTINCT FROM
     (to_jsonb(OLD)-ARRAY['status','session_id','provider_reference','registration_id','refunded_minor','disputed','dismissed']) THEN
   RAISE EXCEPTION 'What a registrant asked for cannot change' USING ERRCODE='42501';
  END IF;
  IF (NEW.session_id IS DISTINCT FROM OLD.session_id AND (OLD.session_id IS NOT NULL OR OLD.status<>'held'))
    OR (NEW.provider_reference IS DISTINCT FROM OLD.provider_reference AND (OLD.provider_reference IS NOT NULL OR NOT EXISTS(
      SELECT 1 FROM public.event_online_events e WHERE e.tenant_id=NEW.tenant_id AND e.online_id=NEW.online_id
       AND e.outcome='paid' AND e.provider_reference=NEW.provider_reference))) THEN
   ${refuse('Invalid public registration change')}
  END IF;
  -- Refunds and disputes come only with the provider's own event, and money sent back stays sent back.
  IF (NEW.refunded_minor,NEW.disputed) IS DISTINCT FROM (OLD.refunded_minor,OLD.disputed) AND (NEW.refunded_minor<OLD.refunded_minor
    OR NOT EXISTS(SELECT 1 FROM public.event_online_events e WHERE e.tenant_id=NEW.tenant_id AND e.online_id=NEW.online_id AND e.at=transaction_timestamp())) THEN
   ${refuse('A refund or dispute requires its provider event')}
  END IF;
  -- A registration added for the wrong person can be linked again once that record is cancelled.
  IF NEW.registration_id IS DISTINCT FROM OLD.registration_id AND (NEW.registration_id IS NULL OR OLD.dismissed
    OR OLD.registration_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.event_registrations x
      WHERE x.tenant_id=NEW.tenant_id AND x.event_id=NEW.event_id AND x.registration_id=OLD.registration_id AND x.status='cancelled')
    OR OLD.status<>'confirmed' OR NEW.status<>'confirmed'
    OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin','staff')) THEN
   ${refuse('Only staff add a confirmed registration to the event')}
  END IF;
  -- Taken off the staff list once its attendee is cancelled. It stays off, and on record.
  IF NEW.dismissed IS DISTINCT FROM OLD.dismissed AND (OLD.dismissed OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin','staff')
    OR NOT EXISTS(SELECT 1 FROM public.event_registrations x
      WHERE x.tenant_id=NEW.tenant_id AND x.event_id=NEW.event_id AND x.registration_id=NEW.registration_id AND x.status='cancelled')) THEN
   ${refuse('Only a cancelled attendee can be dismissed')}
  END IF;
  IF NEW.status=OLD.status THEN RETURN NEW; END IF;
  IF NEW.status='released' THEN
   -- With nobody signed in: only a hold whose payment page was never stored, or one past its time, which the service
   -- gives up once the provider says the page is closed.
   IF NOT (actor IS NULL AND OLD.status='held' AND (OLD.session_id IS NULL OR OLD.held_until<=transaction_timestamp()))
     AND (NOT (OLD.status='review' OR OLD.status IN ('held','confirmed','full') AND OLD.registration_id IS NULL)
      OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin','staff')) THEN
    ${refuse('Only staff release a place')}
   END IF;
  ELSIF NEW.status='review' THEN
   IF OLD.status NOT IN ('held','confirmed','full') OR NEW.refunded_minor<>NEW.amount_minor OR NEW.amount_minor=0 THEN
    ${refuse('Only a full refund puts a registration under review')}
   END IF;
  ELSIF (OLD.status,NEW.status) NOT IN (('held','confirmed'),('held','full'),('released','full'))
    OR NEW.provider_reference IS NULL THEN
   ${refuse('A paid status requires its provider event')}
  ELSIF NEW.status='confirmed' THEN
   SELECT e.* INTO event FROM public.event_sessions e WHERE e.tenant_id=NEW.tenant_id AND e.event_id=NEW.event_id;
   SELECT t.* INTO ticket FROM public.event_ticket_types t WHERE t.tenant_id=NEW.tenant_id AND t.event_id=NEW.event_id AND t.ticket_type_id=NEW.ticket_type_id;
   -- A hold keeps its place ahead of anyone who joined the waiting list since, also when the news of its payment is late.
   SELECT count(*) AS total,count(*) FILTER (WHERE r.ticket_type_id=NEW.ticket_type_id) AS ticket INTO taken FROM public.event_registrations r
    WHERE r.tenant_id=NEW.tenant_id AND r.event_id=NEW.event_id
     AND r.status IN ('confirmed','checked_in');
   SELECT * INTO held FROM public.wimblo_crm_event_online_seats(NEW.event_id,NEW.ticket_type_id,NEW.online_id);
   IF taken.total+held.total>=event.capacity OR taken.ticket+held.ticket>=ticket.capacity THEN
    ${refuse('No place is left','event_online_full')}
   END IF;
  END IF;
  RETURN NEW;
 END $fn$`;

// Events are taken whatever became of the page or the modules since: the money has already moved.
const eventGuard=`CREATE FUNCTION public.wimblo_crm_event_online_event_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
  made record;
 BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Provider event history is immutable' USING ERRCODE='42501'; END IF;
  ${sameTenant}
  IF restoring THEN RETURN NEW; END IF;
  SELECT r.* INTO made FROM public.event_online_registrations r WHERE r.tenant_id=NEW.tenant_id AND r.online_id=NEW.online_id;
  IF made.online_id IS NULL OR (NEW.provider,NEW.provider_account_id) IS DISTINCT FROM (made.provider,made.provider_account_id)
    OR (NEW.object_id IS DISTINCT FROM made.session_id AND (NEW.outcome='paid' OR NEW.object_id IS DISTINCT FROM made.provider_reference))
    OR (NEW.outcome='paid' AND made.provider_reference IS NOT NULL AND NEW.provider_reference IS DISTINCT FROM made.provider_reference)
    OR NEW.at IS DISTINCT FROM transaction_timestamp() THEN
   ${refuse('A provider event must match its registration and connected account')}
  END IF;
  RETURN NEW;
 END $fn$`;

// Run before the workspace is known, so it reads past row security. An unknown, closed or unavailable page is no row.
const publicPage=`CREATE FUNCTION public.wimblo_crm_event_page(p_slug text)
  RETURNS TABLE(tenant_id uuid,event_id uuid,name text,location text,starts_at timestamptz,ends_at timestamptz,account text,tickets jsonb)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   SELECT e.tenant_id,e.event_id,e.name,e.location,e.starts_at,e.ends_at,a.provider_account_id,
    (SELECT jsonb_agg(jsonb_build_object('ticketTypeId',t.ticket_type_id,'name',t.name,'priceMinor',t.price_minor,'currency',t.currency,'currencyScale',t.currency_scale,
       'available',greatest(least(t.capacity-r.ticket-o.ticket,e.capacity-r.total-o.total),0)) ORDER BY t.name,t.ticket_type_id)
     FROM public.event_ticket_types t
     CROSS JOIN LATERAL (SELECT count(*)::integer AS total,(count(*) FILTER (WHERE x.ticket_type_id=t.ticket_type_id))::integer AS ticket
       FROM public.event_registrations x WHERE x.tenant_id=e.tenant_id AND x.event_id=e.event_id AND x.status<>'cancelled') r
     CROSS JOIN LATERAL (SELECT count(*)::integer AS total,(count(*) FILTER (WHERE x.ticket_type_id=t.ticket_type_id))::integer AS ticket
       FROM public.event_online_registrations x WHERE x.tenant_id=e.tenant_id AND x.event_id=e.event_id AND ${seatHeld}) o
     WHERE t.tenant_id=e.tenant_id AND t.event_id=e.event_id
      AND (t.price_minor=0 OR a.provider_account_id IS NOT NULL AND ${chargeable('t')} AND EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules m
        WHERE m.tenant_id=e.tenant_id AND m.module_key='payments' AND m.state='enabled')))
   FROM public.event_public_pages p
   JOIN public.tenants n ON n.tenant_id=p.tenant_id AND n.status='active'
   JOIN public.event_sessions e ON e.tenant_id=p.tenant_id AND e.event_id=p.event_id AND e.status='open' AND e.ends_at>transaction_timestamp()
   LEFT JOIN public.giving_accounts a ON a.tenant_id=p.tenant_id AND a.provider='stripe'
   WHERE p.public_slug=p_slug AND p.status='open'
    AND (SELECT count(*) FROM wimblo_platform.tenant_modules m WHERE m.tenant_id=p.tenant_id AND m.module_key IN ('core','events') AND m.state='enabled')=2
  $fn$`;

// Places held by the public count against the capacity staff register into.
const staffCapacity=patchFunction('public.wimblo_crm_event_guard()',
 "IF (NEW.status='confirmed') IS DISTINCT FROM (occupied<seats AND ticket_occupied<ticket_seats) THEN",
 `SELECT occupied+o.total,ticket_occupied+o.ticket INTO occupied,ticket_occupied FROM public.wimblo_crm_event_online_seats(NEW.event_id,NEW.ticket_type_id,NULL) o;
     IF (NEW.status='confirmed') IS DISTINCT FROM (occupied<seats AND ticket_occupied<ticket_seats) THEN`);
// Closing an event ends new registration, not the duty to people who registered: staff can still add them, and cancel
// one they added.
const addAfterClosing=patchFunction('public.wimblo_crm_event_guard()',
 "WHERE tenant_id=NEW.tenant_id AND event_id=NEW.event_id AND status='open' FOR UPDATE;",
 `WHERE tenant_id=NEW.tenant_id AND event_id=NEW.event_id AND (status='open' OR TG_TABLE_NAME='event_registrations' AND (TG_OP='INSERT' OR to_jsonb(NEW)->>'status'='cancelled')
      AND EXISTS(SELECT 1 FROM public.event_online_registrations o WHERE o.tenant_id=NEW.tenant_id AND o.event_id=NEW.event_id AND o.registration_id=(to_jsonb(NEW)->>'registration_id')::uuid)) FOR UPDATE;`);
// Money paid online is paid: it lowers what is owed, so it cannot be collected again by hand.
const paymentDue=patchFunction('public.wimblo_crm_payment_due(text,uuid,text)',
 "(CASE WHEN r.status IN ('confirmed','checked_in') THEN t.price_minor-c.credited ELSE 0 END)::bigint",
 `(CASE WHEN r.status IN ('confirmed','checked_in') THEN greatest(t.price_minor-c.credited-public.wimblo_crm_event_paid_online(r.event_id,r.registration_id),0) ELSE 0 END)::bigint`);
const dueCall='CROSS JOIN LATERAL (SELECT * FROM public.wimblo_crm_payment_due(p_kind,asked.id,asked.part) OFFSET 0) due';
const paymentStatus=[
 patchFunction('public.wimblo_crm_payment_status(text,uuid[],text[])',dueCall,`${dueCall}
   LEFT JOIN LATERAL (
     SELECT bool_or(o.status='review' OR o.disputed) AS review,
       coalesce(sum(o.amount_minor-o.refunded_minor) FILTER (WHERE o.status IN ('confirmed','review') AND o.provider_reference IS NOT NULL),0) AS paid,
       bool_or(r.status='cancelled' OR EXISTS(SELECT 1 FROM public.event_registration_credits c WHERE c.tenant_id=tenant AND c.event_id=r.event_id
         AND c.registration_id=r.registration_id HAVING sum(CASE c.action WHEN 'credit' THEN c.amount_minor ELSE -c.amount_minor END)>0)) AS over
     FROM public.event_online_registrations o JOIN public.event_registrations r
       ON r.tenant_id=o.tenant_id AND r.event_id=o.event_id AND r.registration_id=o.registration_id
     WHERE p_kind='registration' AND o.tenant_id=tenant AND o.event_id=asked.id
       AND o.registration_id=(CASE WHEN asked.part ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN asked.part::uuid END)) online ON true`),
 patchFunction('public.wimblo_crm_payment_status(text,uuid[],text[])',"WHEN NOT payments_on THEN 'unavailable'",`WHEN NOT payments_on THEN 'unavailable'
     WHEN online.review THEN 'review'
     WHEN online.paid>0 THEN CASE WHEN online.over OR coalesce(offline.held,0)>0 THEN 'refund_due' ELSE 'paid' END`)
];

const protect=table=>[
 `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
 `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
 `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
 `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`
];
const guard=(name,table,fn)=>[
 `CREATE TRIGGER ${name} BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.${fn}()`,
 `CREATE TRIGGER ${name}_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.${fn}()`
];

export const eventRegistrationMigrations=migration=>[
 migration(100,'crm-public-event-registration',[
  driftCheck('public event registration'),
  pages,registrations,events,
  `CREATE INDEX event_online_registrations_event ON event_online_registrations(tenant_id,event_id,created_at)`,
  seats,paidOnline,pageGuard,registrationGuard,eventGuard,publicPage,
  ...TABLES.flatMap(protect),
  ...guard('event_page_guard','event_public_pages','wimblo_crm_event_page_guard'),
  ...guard('event_online_guard','event_online_registrations','wimblo_crm_event_online_guard'),
  ...guard('event_online_event_guard','event_online_events','wimblo_crm_event_online_event_guard'),
  staffCapacity,
  addAfterClosing,
  paymentDue,
  ...paymentStatus,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_event_online_seats(uuid,uuid,uuid),public.wimblo_crm_event_paid_online(uuid,uuid),
   public.wimblo_crm_event_page_guard(),public.wimblo_crm_event_online_guard(),public.wimblo_crm_event_online_event_guard(),public.wimblo_crm_event_page(text) FROM PUBLIC`,
  repin(100)
 ])
];
