// Online giving, first slice (94): a workspace's connected provider account, its public giving pages, what a supporter
// started to give, and what the provider later said about it. The public request and the provider event have no signed-in
// person, so donations and events are guarded by what they must match instead. Nothing here names a CRM record, a payment
// or a gift, and no guard on those tables changes.
import {driftCheck,patchFunction,repin} from './partyMergeMigrations.js';

const TABLES=['giving_accounts','giving_pages','online_donations','online_donation_events'];
export const line=(column,min,max)=>`CHECK (${column}=btrim(${column},U&' \\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\202F\\205F\\3000')
    AND char_length(${column}) BETWEEN ${min} AND ${max} AND ${column} !~ U&'[[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]')`;
const providerId=column=>`CHECK (${column} ~ '^[A-Za-z0-9_]{1,255}$')`;
const moduleOn=key=>`EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='${key}' AND state='enabled' FOR SHARE)`;

const accounts=`CREATE TABLE giving_accounts(
  tenant_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider='stripe'),
  provider_account_id text NOT NULL CHECK (provider_account_id ~ '^acct_[A-Za-z0-9]{1,64}$'),
  actor_identity_id uuid NOT NULL,
  connected_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(connected_at)),
  PRIMARY KEY (tenant_id,provider),
  -- One account for several charities would pool their money.
  UNIQUE (provider,provider_account_id),
  UNIQUE (tenant_id,provider,provider_account_id),
  FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
 )`;

// daily_limit counts the donations started on the page in any 24 hours. It slows card testing down.
const pages=`CREATE TABLE giving_pages(
  tenant_id uuid NOT NULL,
  page_id uuid NOT NULL,
  public_slug text NOT NULL CHECK (public_slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(public_slug) BETWEEN 3 AND 80),
  title text NOT NULL ${line('title',1,120)},
  designation_id uuid,
  currency char(3) NOT NULL,
  minimum_minor bigint NOT NULL CHECK (minimum_minor>=100),
  maximum_minor bigint NOT NULL CHECK (maximum_minor<=99999999),
  daily_limit integer NOT NULL CHECK (daily_limit BETWEEN 1 AND 10000),
  status text NOT NULL CHECK (status IN ('open','closed')),
  version integer NOT NULL DEFAULT 1 CHECK (version>=1),
  actor_identity_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(created_at)),
  updated_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(updated_at)),
  PRIMARY KEY (tenant_id,page_id),
  UNIQUE (public_slug),
  UNIQUE (tenant_id,page_id,currency),
  CHECK (minimum_minor<=maximum_minor),
  CONSTRAINT giving_pages_two_decimals CHECK (currency NOT IN ('BIF','CLP','DJF','GNF','ISK','JPY','KMF','KRW','PYG','RWF','UGX','UYI','VND','VUV','XAF','XOF','XPF',
   'BHD','IQD','JOD','KWD','LYD','OMR','TND','CLF','UYW')),
  FOREIGN KEY (tenant_id,currency) REFERENCES fundraising_settings(tenant_id,base_currency) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,designation_id) REFERENCES fundraising_designations(tenant_id,designation_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
 )`;

const donations=`CREATE TABLE online_donations(
  tenant_id uuid NOT NULL,
  donation_id uuid NOT NULL,
  page_id uuid NOT NULL,
  provider text NOT NULL,
  provider_account_id text NOT NULL,
  donor_name text NOT NULL ${line('donor_name',1,200)},
  donor_email text NOT NULL ${line('donor_email',3,254)} CHECK (donor_email ~ '^[^[:space:]@]+@[^[:space:]@]+$'),
  amount_minor bigint NOT NULL CHECK (amount_minor>0),
  currency char(3) NOT NULL,
  status text NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved','paid','review')),
  session_id text ${providerId('session_id')},
  provider_reference text ${providerId('provider_reference')},
  reserved_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(reserved_at)),
  PRIMARY KEY (tenant_id,donation_id),
  UNIQUE (tenant_id,donation_id,provider,provider_account_id),
  UNIQUE (tenant_id,provider,session_id),
  UNIQUE (tenant_id,provider,provider_reference),
  CHECK (status='reserved' OR session_id IS NOT NULL),
  CHECK (provider_reference IS NULL OR status<>'reserved'),
  CHECK (status<>'paid' OR provider_reference IS NOT NULL),
  FOREIGN KEY (tenant_id,page_id,currency) REFERENCES giving_pages(tenant_id,page_id,currency) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,provider,provider_account_id) REFERENCES giving_accounts(tenant_id,provider,provider_account_id) ON DELETE RESTRICT
 )`;

// object_id is what the provider's event is about: the checkout session, or the charge once the donation has one.
const events=`CREATE TABLE online_donation_events(
  tenant_id uuid NOT NULL,
  provider text NOT NULL,
  provider_event_id text NOT NULL ${providerId('provider_event_id')},
  event_type text NOT NULL CHECK (event_type ~ '^[a-z0-9_.]{1,100}$'),
  provider_account_id text NOT NULL,
  donation_id uuid NOT NULL,
  object_id text NOT NULL ${providerId('object_id')},
  outcome text NOT NULL CHECK (outcome IN ('paid','review')),
  provider_reference text ${providerId('provider_reference')},
  body_sha256 text NOT NULL CHECK (body_sha256 ~ '^[0-9a-f]{64}$'),
  at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
  -- When the provider took the money. It dates the gift; an event can arrive days later.
  provider_paid_at timestamptz CHECK (isfinite(provider_paid_at)),
  PRIMARY KEY (tenant_id,provider,provider_event_id),
  CHECK ((outcome='paid')=(provider_reference IS NOT NULL)),
  CHECK ((outcome='paid')=(provider_paid_at IS NOT NULL)),
  FOREIGN KEY (tenant_id,donation_id,provider,provider_account_id) REFERENCES online_donations(tenant_id,donation_id,provider,provider_account_id) ON DELETE RESTRICT
 )`;

const start=`actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
  restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));`;
const sameTenant=`IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
   RAISE EXCEPTION 'Online giving tenant mismatch' USING ERRCODE='42501';
  END IF;`;
const refuse=(message,constraint='online_giving_conflict')=>`RAISE EXCEPTION '${message}' USING ERRCODE='23514',CONSTRAINT='${constraint}';`;

// Accounts and pages: an owner or administrator, named on the row, with both modules on.
const setupGuard=`CREATE FUNCTION public.wimblo_crm_giving_setup_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  ${start}
 BEGIN
  IF TG_OP NOT IN ('INSERT','UPDATE') OR (TG_OP='UPDATE' AND TG_TABLE_NAME='giving_accounts') THEN
   RAISE EXCEPTION 'Online giving setup cannot be removed or replaced' USING ERRCODE='42501';
  END IF;
  ${sameTenant}
  IF restoring AND TG_OP='INSERT' THEN RETURN NEW; END IF;
  IF NEW.actor_identity_id IS DISTINCT FROM actor OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
    OR NOT ${moduleOn('payments')}
    OR NOT ${moduleOn('fundraising')} THEN
   RAISE EXCEPTION 'Online giving setup requires administrator and module access' USING ERRCODE='42501';
  END IF;
  IF TG_TABLE_NAME='giving_accounts' THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' THEN
   IF NEW.version<>1 THEN ${refuse('A new giving page starts at version 1')} END IF;
  ELSE
   IF (NEW.tenant_id,NEW.page_id,NEW.public_slug,NEW.currency,NEW.created_at) IS DISTINCT FROM (OLD.tenant_id,OLD.page_id,OLD.public_slug,OLD.currency,OLD.created_at) THEN
    RAISE EXCEPTION 'The address and currency of a giving page cannot change' USING ERRCODE='42501';
   END IF;
   IF NEW.version<>OLD.version+1 THEN ${refuse('The giving page has changed')} END IF;
  END IF;
  IF NEW.status='open' AND NEW.designation_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.fundraising_designations d
    WHERE d.tenant_id=NEW.tenant_id AND d.designation_id=NEW.designation_id AND d.status='active') THEN
   ${refuse('An open giving page requires an active designation')}
  END IF;
  RETURN NEW;
 END $fn$`;

// Every tenant write queues at wimblo_crm_write_gate(), so the count for the daily limit cannot race.
const donationGuard=`CREATE FUNCTION public.wimblo_crm_online_donation_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  ${start}
  page record;
 BEGIN
  IF TG_OP NOT IN ('INSERT','UPDATE') THEN RAISE EXCEPTION 'Online donations cannot be removed' USING ERRCODE='42501'; END IF;
  ${sameTenant}
  IF TG_WHEN='AFTER' THEN
   IF NOT restoring THEN RETURN NULL; END IF;
  ELSIF TG_OP='INSERT' THEN
   -- A restore loads the finished row before its events; the deferred trigger checks it once all are present.
   IF restoring THEN RETURN NEW; END IF;
   IF NOT public.wimblo_crm_connection_enabled() OR NOT ${moduleOn('payments')}
     OR NOT ${moduleOn('fundraising')} THEN
    RAISE EXCEPTION 'Online giving is not available' USING ERRCODE='42501';
   END IF;
   SELECT p.* INTO page FROM public.giving_pages p WHERE p.tenant_id=NEW.tenant_id AND p.page_id=NEW.page_id;
   IF page.status IS DISTINCT FROM 'open' OR NEW.currency IS DISTINCT FROM page.currency
     OR NEW.amount_minor NOT BETWEEN page.minimum_minor AND page.maximum_minor
     OR NEW.status<>'reserved' OR NEW.session_id IS NOT NULL OR NEW.provider_reference IS NOT NULL
     OR NEW.reserved_at IS DISTINCT FROM transaction_timestamp()
     OR NOT EXISTS(SELECT 1 FROM public.giving_accounts a WHERE a.tenant_id=NEW.tenant_id AND a.provider=NEW.provider AND a.provider_account_id=NEW.provider_account_id) THEN
    ${refuse('A donation requires an open page, its limits and the connected account')}
   END IF;
   IF (SELECT count(*) FROM public.online_donations d WHERE d.tenant_id=NEW.tenant_id AND d.page_id=NEW.page_id
     AND d.reserved_at>NEW.reserved_at-interval '24 hours')>=page.daily_limit THEN
    ${refuse('The giving page has reached its daily limit','online_giving_daily_limit')}
   END IF;
   RETURN NEW;
  ELSE
   IF (to_jsonb(NEW)-ARRAY['session_id','provider_reference','status']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['session_id','provider_reference','status']) THEN
    RAISE EXCEPTION 'What a supporter started to give cannot change' USING ERRCODE='42501';
   END IF;
   IF (OLD.session_id IS NOT NULL AND NEW.session_id IS DISTINCT FROM OLD.session_id)
     OR (OLD.provider_reference IS NOT NULL AND NEW.provider_reference IS DISTINCT FROM OLD.provider_reference)
     OR (NEW.status<>OLD.status AND (OLD.status,NEW.status) NOT IN (('reserved','paid'),('reserved','review'),('paid','review'))) THEN
    ${refuse('Invalid online donation change')}
   END IF;
  END IF;

  IF (NEW.status<>'reserved' AND NOT EXISTS(SELECT 1 FROM public.online_donation_events e
      WHERE e.tenant_id=NEW.tenant_id AND e.donation_id=NEW.donation_id AND e.outcome=NEW.status))
    OR (NEW.provider_reference IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.online_donation_events e
      WHERE e.tenant_id=NEW.tenant_id AND e.donation_id=NEW.donation_id AND e.outcome='paid' AND e.provider_reference=NEW.provider_reference)) THEN
   ${refuse('An online donation status requires its provider event')}
  END IF;
  RETURN NEW;
 END $fn$`;

// Events are taken whatever became of the page or the modules since: the money has already moved.
const eventGuard=`CREATE FUNCTION public.wimblo_crm_online_donation_event_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
  donation record;
 BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Provider event history is immutable' USING ERRCODE='42501'; END IF;
  ${sameTenant}
  IF TG_WHEN='BEFORE' AND restoring THEN RETURN NEW; END IF;
  SELECT d.* INTO donation FROM public.online_donations d WHERE d.tenant_id=NEW.tenant_id AND d.donation_id=NEW.donation_id;
  IF donation.donation_id IS NULL OR (NEW.provider,NEW.provider_account_id) IS DISTINCT FROM (donation.provider,donation.provider_account_id)
    OR (NEW.object_id IS DISTINCT FROM donation.session_id AND (NEW.outcome='paid' OR NEW.object_id IS DISTINCT FROM donation.provider_reference))
    OR (NEW.outcome='paid' AND donation.provider_reference IS NOT NULL AND NEW.provider_reference IS DISTINCT FROM donation.provider_reference)
    OR (TG_WHEN='BEFORE' AND NEW.at IS DISTINCT FROM transaction_timestamp()) THEN
   ${refuse('A provider event must match its donation and connected account')}
  END IF;
  IF TG_WHEN='AFTER' AND (donation.status NOT IN (NEW.outcome,'review')
    OR (NEW.outcome='paid' AND NEW.provider_reference IS DISTINCT FROM donation.provider_reference)) THEN
   ${refuse('A provider event must mark its donation')}
  END IF;
  RETURN NEW;
 END $fn$`;

// Run before the workspace is known, so they read past row security. An unknown, closed or unavailable page is no row.
const publicPage=`CREATE FUNCTION public.wimblo_crm_giving_page(p_slug text)
  RETURNS TABLE(tenant_id uuid,title text,currency text,minimum_minor bigint,maximum_minor bigint)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   SELECT p.tenant_id,p.title,p.currency::text,p.minimum_minor,p.maximum_minor
   FROM public.giving_pages p JOIN public.tenants t ON t.tenant_id=p.tenant_id AND t.status='active'
   WHERE p.public_slug=p_slug AND p.status='open'
    AND EXISTS(SELECT 1 FROM public.giving_accounts a WHERE a.tenant_id=p.tenant_id)
    AND (SELECT count(*) FROM wimblo_platform.tenant_modules m WHERE m.tenant_id=p.tenant_id
     AND m.module_key IN ('core','payments','fundraising') AND m.state='enabled')=3
  $fn$`;
const accountTenant=`CREATE FUNCTION public.wimblo_crm_giving_account_tenant(p_provider text,p_account text) RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   SELECT a.tenant_id FROM public.giving_accounts a WHERE a.provider=p_provider AND a.provider_account_id=p_account
  $fn$`;

// Monthly gifts (95): what a supporter promised, and the state the provider last gave for it. Each charge is an online
// donation of its own. A gift that was never paid stays 'started' and has no subscription.
const monthlyGifts=`CREATE TABLE online_monthly_gifts(
  tenant_id uuid NOT NULL,
  monthly_id uuid NOT NULL,
  page_id uuid NOT NULL,
  provider text NOT NULL,
  provider_account_id text NOT NULL,
  donor_name text NOT NULL ${line('donor_name',1,200)},
  donor_email text NOT NULL ${line('donor_email',3,254)} CHECK (donor_email ~ '^[^[:space:]@]+@[^[:space:]@]+$'),
  amount_minor bigint NOT NULL CHECK (amount_minor>0),
  currency char(3) NOT NULL,
  state text NOT NULL DEFAULT 'started' CHECK (state IN ('started','active','failing','stopped')),
  subscription_id text ${providerId('subscription_id')},
  version integer NOT NULL DEFAULT 1 CHECK (version>=1),
  started_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(started_at)),
  state_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(state_at)),
  PRIMARY KEY (tenant_id,monthly_id),
  UNIQUE (tenant_id,provider,subscription_id),
  UNIQUE (tenant_id,monthly_id,page_id,provider,provider_account_id,currency),
  CHECK ((state='started')=(subscription_id IS NULL)),
  FOREIGN KEY (tenant_id,page_id,currency) REFERENCES giving_pages(tenant_id,page_id,currency) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,provider,provider_account_id) REFERENCES giving_accounts(tenant_id,provider,provider_account_id) ON DELETE RESTRICT
 )`;
const monthlyGuard=`CREATE FUNCTION public.wimblo_crm_monthly_gift_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
  page record;
 BEGIN
  IF TG_OP NOT IN ('INSERT','UPDATE') THEN RAISE EXCEPTION 'Monthly gifts cannot be removed' USING ERRCODE='42501'; END IF;
  ${sameTenant}
  IF TG_OP='UPDATE' THEN
   IF (to_jsonb(NEW)-ARRAY['subscription_id','state','state_at','version']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['subscription_id','state','state_at','version']) THEN
    RAISE EXCEPTION 'What a supporter promised cannot change' USING ERRCODE='42501';
   END IF;
   IF OLD.state='stopped' OR NEW.state IN ('started',OLD.state) OR NEW.version<>OLD.version+1 OR NEW.state_at IS DISTINCT FROM transaction_timestamp()
     OR (OLD.subscription_id IS NOT NULL AND NEW.subscription_id IS DISTINCT FROM OLD.subscription_id) THEN
    ${refuse('Invalid monthly gift change')}
   END IF;
   RETURN NEW;
  END IF;
  IF restoring THEN RETURN NEW; END IF;
  IF NOT public.wimblo_crm_connection_enabled() OR NOT ${moduleOn('payments')}
    OR NOT ${moduleOn('fundraising')} THEN
   RAISE EXCEPTION 'Online giving is not available' USING ERRCODE='42501';
  END IF;
  SELECT p.* INTO page FROM public.giving_pages p WHERE p.tenant_id=NEW.tenant_id AND p.page_id=NEW.page_id;
  IF page.status IS DISTINCT FROM 'open' OR NEW.currency IS DISTINCT FROM page.currency
    OR NEW.amount_minor NOT BETWEEN page.minimum_minor AND page.maximum_minor
    OR NEW.state<>'started' OR NEW.version<>1
    OR NEW.started_at IS DISTINCT FROM transaction_timestamp() OR NEW.state_at IS DISTINCT FROM transaction_timestamp() THEN
   ${refuse('A monthly gift requires an open page and its limits')}
  END IF;
  IF (SELECT count(*) FROM public.online_donations d WHERE d.tenant_id=NEW.tenant_id AND d.page_id=NEW.page_id
     AND d.monthly_id IS NULL AND d.reserved_at>NEW.started_at-interval '24 hours')
    +(SELECT count(*) FROM public.online_monthly_gifts m WHERE m.tenant_id=NEW.tenant_id AND m.page_id=NEW.page_id
     AND m.started_at>NEW.started_at-interval '24 hours')>=page.daily_limit THEN
   ${refuse('The giving page has reached its daily limit','online_giving_daily_limit')}
  END IF;
  RETURN NEW;
 END $fn$`;
// Where a supporter goes to stop a monthly gift. It answers for closed pages and suspended workspaces too: the charges go on.
const pageAccount=`CREATE FUNCTION public.wimblo_crm_giving_page_account(p_slug text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   SELECT a.provider_account_id FROM public.giving_pages p JOIN public.giving_accounts a ON a.tenant_id=p.tenant_id WHERE p.public_slug=p_slug
  $fn$`;

const guards={giving_accounts:'giving_setup_guard',giving_pages:'giving_setup_guard',online_donations:'online_donation_guard',online_donation_events:'online_donation_event_guard',
 online_monthly_gifts:'monthly_gift_guard'};
const protect=table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
   // No actor is the public request, the provider event or a backup. A signed-in person must be an owner or administrator.
   `CREATE POLICY ${table}_administrator ON ${table} AS RESTRICTIVE FOR SELECT USING(
    nullif(current_setting('wimblo.actor_identity_id',true),'') IS NULL OR
    current_user=(SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid='public.${table}'::regclass) OR
    ((SELECT public.wimblo_crm_customization_role(nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid)) IN ('owner','admin')
     AND EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=public.wimblo_current_tenant()
      AND module_key='payments' AND state IN ('enabled','suspended','retiring'))))`,
   `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
   `CREATE TRIGGER online_giving_guard BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_${guards[table]}()`,
   `CREATE TRIGGER online_giving_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_${guards[table]}()`
];

export const onlineGivingMigrations=migration=>[
 migration(94,'crm-online-giving',[
  driftCheck('online giving'),
  accounts,pages,donations,events,
  `CREATE INDEX online_donations_page ON online_donations(tenant_id,page_id,reserved_at)`,
  `CREATE INDEX online_donation_events_donation ON online_donation_events(tenant_id,donation_id)`,
  setupGuard,donationGuard,eventGuard,publicPage,accountTenant,
  ...TABLES.flatMap(protect),
  ...['online_donations','online_donation_events'].map(table=>`CREATE CONSTRAINT TRIGGER online_giving_evidence AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_${guards[table]}()`),
  `REVOKE ALL ON FUNCTION public.wimblo_crm_giving_setup_guard(),public.wimblo_crm_online_donation_guard(),public.wimblo_crm_online_donation_event_guard(),
   public.wimblo_crm_giving_page(text),public.wimblo_crm_giving_account_tenant(text,text) FROM PUBLIC`,
  repin(94)
 ]),
 migration(95,'crm-monthly-gifts',[
  driftCheck('monthly gifts'),
  monthlyGifts,
  `CREATE INDEX online_monthly_gifts_page ON online_monthly_gifts(tenant_id,page_id,started_at)`,
  `ALTER TABLE online_donations ADD COLUMN monthly_id uuid,
   ADD FOREIGN KEY (tenant_id,monthly_id,page_id,provider,provider_account_id,currency) REFERENCES online_monthly_gifts(tenant_id,monthly_id,page_id,provider,provider_account_id,currency) ON DELETE RESTRICT`,
  `CREATE INDEX online_donations_monthly ON online_donations(tenant_id,monthly_id) WHERE monthly_id IS NOT NULL`,
  monthlyGuard,pageAccount,
  ...protect('online_monthly_gifts'),
  // A monthly charge has already been taken, so it needs its promise and nothing from the page.
  patchFunction('public.wimblo_crm_online_donation_guard()','IF NOT public.wimblo_crm_connection_enabled() OR NOT',`IF NEW.monthly_id IS NOT NULL THEN
    IF NEW.status<>'reserved' OR NEW.session_id IS NULL OR NEW.provider_reference IS NOT NULL OR NEW.reserved_at IS DISTINCT FROM transaction_timestamp()
      OR NOT EXISTS(SELECT 1 FROM public.online_monthly_gifts m WHERE m.tenant_id=NEW.tenant_id AND m.monthly_id=NEW.monthly_id
       AND m.donor_name=NEW.donor_name AND m.donor_email=NEW.donor_email) THEN
     ${refuse('A monthly charge requires its monthly gift')}
    END IF;
    RETURN NEW;
   END IF;
   IF NOT public.wimblo_crm_connection_enabled() OR NOT`),
  patchFunction('public.wimblo_crm_online_donation_guard()',"AND d.reserved_at>NEW.reserved_at-interval '24 hours')>=page.daily_limit",`AND d.monthly_id IS NULL AND d.reserved_at>NEW.reserved_at-interval '24 hours')
     +(SELECT count(*) FROM public.online_monthly_gifts m WHERE m.tenant_id=NEW.tenant_id AND m.page_id=NEW.page_id AND m.started_at>NEW.reserved_at-interval '24 hours')>=page.daily_limit`),
  `REVOKE ALL ON FUNCTION public.wimblo_crm_monthly_gift_guard(),public.wimblo_crm_giving_page_account(text) FROM PUBLIC`,
  repin(95)
 ])
];
