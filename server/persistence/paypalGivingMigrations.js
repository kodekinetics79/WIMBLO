// PayPal giving (110): a charity connects its own PayPal REST app. Donations, monthly gifts and provider events use the
// tables of online giving (94, 95); only the connection differs. The client secret is stored encrypted and never leaves in
// a backup. Sandbox only, decided by the code that calls PayPal.
// To renumber: change VERSION here and the version-pinned tests.
import {line} from './onlineGivingMigrations.js';
import {driftCheck,patchFunction,repin} from './partyMergeMigrations.js';

const VERSION=110;
const providerId=(table,column)=>`ALTER TABLE ${table} DROP CONSTRAINT ${table}_${column}_check,
   ADD CONSTRAINT ${table}_${column}_check CHECK (${column} ~ '^[A-Za-z0-9_-]{1,255}$')`;
const moduleOn=key=>`EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='${key}' AND state='enabled' FOR SHARE)`;

const apps=`CREATE TABLE giving_paypal_apps(
  tenant_id uuid NOT NULL,
  provider text NOT NULL DEFAULT 'paypal' CHECK (provider='paypal'),
  provider_account_id text NOT NULL,
  client_id text NOT NULL ${line('client_id',10,200)} CHECK (client_id ~ '^[A-Za-z0-9_-]+$'),
  client_secret_sealed text CHECK (client_secret_sealed ~ '^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$' AND char_length(client_secret_sealed)<=1000),
  webhook_id text CHECK (webhook_id ~ '^[A-Za-z0-9_-]{1,255}$'),
  version integer NOT NULL DEFAULT 1 CHECK (version>=1),
  actor_identity_id uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(updated_at)),
  PRIMARY KEY (tenant_id),
  -- One app for several charities would pool their money.
  UNIQUE (client_id),
  -- Both or neither: a restored workspace has neither until the keys are entered again.
  CHECK ((client_secret_sealed IS NULL)=(webhook_id IS NULL)),
  FOREIGN KEY (tenant_id,provider,provider_account_id) REFERENCES giving_accounts(tenant_id,provider,provider_account_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
 )`;

const guard=`CREATE FUNCTION public.wimblo_crm_paypal_app_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
  restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
 BEGIN
  IF TG_OP NOT IN ('INSERT','UPDATE') THEN RAISE EXCEPTION 'A PayPal connection cannot be removed' USING ERRCODE='42501'; END IF;
  IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN RAISE EXCEPTION 'Online giving tenant mismatch' USING ERRCODE='42501'; END IF;
  IF restoring AND TG_OP='INSERT' THEN RETURN NEW; END IF;
  IF NEW.actor_identity_id IS DISTINCT FROM actor OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
    OR NOT ${moduleOn('payments')}
    OR NOT ${moduleOn('fundraising')} THEN
   RAISE EXCEPTION 'Online giving setup requires administrator and module access' USING ERRCODE='42501';
  END IF;
  IF TG_OP='INSERT' THEN
   IF NEW.client_secret_sealed IS NULL OR NEW.version<>1 THEN
    RAISE EXCEPTION 'A new PayPal connection has its secret and starts at version 1' USING ERRCODE='23514',CONSTRAINT='online_giving_conflict';
   END IF;
   RETURN NEW;
  END IF;
  IF (NEW.tenant_id,NEW.provider,NEW.provider_account_id) IS DISTINCT FROM (OLD.tenant_id,OLD.provider,OLD.provider_account_id)
    OR NEW.version<>OLD.version+1 OR (NEW.client_secret_sealed IS NULL AND NEW.client_id<>OLD.client_id) THEN
   RAISE EXCEPTION 'The PayPal connection has changed' USING ERRCODE='23514',CONSTRAINT='online_giving_conflict';
  END IF;
  -- Disconnecting would leave monthly gifts that nobody here could stop.
  IF NEW.client_secret_sealed IS NULL AND EXISTS(SELECT 1 FROM public.online_monthly_gifts m
     WHERE m.tenant_id=NEW.tenant_id AND m.provider='paypal' AND m.state IN ('active','failing')) THEN
   RAISE EXCEPTION 'Monthly gifts are still running' USING ERRCODE='23514',CONSTRAINT='giving_paypal_running';
  END IF;
  -- A checkout this recent may still be paid, and only the app that opened it can learn of that.
  IF (NEW.client_secret_sealed IS NULL OR NEW.client_id<>OLD.client_id) AND (EXISTS(SELECT 1 FROM public.online_donations d WHERE d.tenant_id=NEW.tenant_id AND d.provider='paypal'
      AND d.status='reserved' AND d.session_id IS NOT NULL AND d.reserved_at>now()-interval '6 hours')
    OR EXISTS(SELECT 1 FROM public.online_monthly_gifts m WHERE m.tenant_id=NEW.tenant_id AND m.provider='paypal' AND m.state='started' AND m.started_at>now()-interval '6 hours')) THEN
   RAISE EXCEPTION 'A recent checkout may still be paid' USING ERRCODE='23514',CONSTRAINT='giving_paypal_pending';
  END IF;
  -- Refunds and monthly gifts are read with the app that took them, so it stays once money has been taken through it. A
  -- checkout that nobody finished holds nothing.
  IF NEW.client_id<>OLD.client_id AND (EXISTS(SELECT 1 FROM public.online_donations d WHERE d.tenant_id=NEW.tenant_id AND d.provider='paypal' AND d.status IN ('paid','review'))
    OR EXISTS(SELECT 1 FROM public.online_monthly_gifts m WHERE m.tenant_id=NEW.tenant_id AND m.provider='paypal' AND m.state<>'started')) THEN
   RAISE EXCEPTION 'The PayPal app cannot be replaced once money has been taken through it' USING ERRCODE='23514',CONSTRAINT='online_giving_conflict';
  END IF;
  RETURN NEW;
 END $fn$`;

export const paypalGivingMigrations=migration=>[
 migration(VERSION,'crm-paypal-giving',[
  driftCheck('paypal giving'),
  `ALTER TABLE giving_accounts DROP CONSTRAINT giving_accounts_provider_check, DROP CONSTRAINT giving_accounts_provider_account_id_check,
   ADD CONSTRAINT giving_accounts_provider_check CHECK (provider IN ('stripe','paypal')),
   ADD CONSTRAINT giving_accounts_provider_account_id_check CHECK (CASE provider WHEN 'stripe' THEN provider_account_id ~ '^acct_[A-Za-z0-9]{1,64}$'
    ELSE provider_account_id='pp_'||replace(tenant_id::text,'-','') END)`,
  // PayPal's references have hyphens: subscriptions are I-..., events WH-...
  providerId('online_donations','session_id'),providerId('online_donations','provider_reference'),
  providerId('online_donation_events','provider_event_id'),providerId('online_donation_events','object_id'),providerId('online_donation_events','provider_reference'),
  providerId('online_monthly_gifts','subscription_id'),
  apps,guard,
  'ALTER TABLE giving_paypal_apps ENABLE ROW LEVEL SECURITY',
  'ALTER TABLE giving_paypal_apps FORCE ROW LEVEL SECURITY',
  'CREATE POLICY giving_paypal_apps_tenant_isolation ON giving_paypal_apps USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())',
  // As for the other giving tables: no actor is the public request, the provider event or a backup.
  `CREATE POLICY giving_paypal_apps_administrator ON giving_paypal_apps AS RESTRICTIVE FOR SELECT USING(
    nullif(current_setting('wimblo.actor_identity_id',true),'') IS NULL OR
    current_user=(SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid='public.giving_paypal_apps'::regclass) OR
    ((SELECT public.wimblo_crm_customization_role(nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid)) IN ('owner','admin')
     AND EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=public.wimblo_current_tenant()
      AND module_key='payments' AND state IN ('enabled','suspended','retiring'))))`,
  'CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON giving_paypal_apps FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()',
  'CREATE TRIGGER online_giving_guard BEFORE INSERT OR UPDATE OR DELETE ON giving_paypal_apps FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_paypal_app_guard()',
  'CREATE TRIGGER online_giving_no_truncate BEFORE TRUNCATE ON giving_paypal_apps FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_paypal_app_guard()',
  // Stripe's own lookup must not answer with a PayPal account, and PayPal gets its own.
  patchFunction('public.wimblo_crm_giving_page_account(text)','ON a.tenant_id=p.tenant_id WHERE',"ON a.tenant_id=p.tenant_id AND a.provider='stripe' WHERE"),
  `CREATE FUNCTION public.wimblo_crm_giving_page_paypal(p_slug text) RETURNS text
   LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
    SELECT a.provider_account_id FROM public.giving_pages p JOIN public.giving_accounts a ON a.tenant_id=p.tenant_id AND a.provider='paypal' WHERE p.public_slug=p_slug
   $fn$`,
  // Event tickets are paid through Stripe only.
  patchFunction('public.wimblo_crm_event_page_guard()','a WHERE a.tenant_id=NEW.tenant_id)',"a WHERE a.tenant_id=NEW.tenant_id AND a.provider='stripe')"),
  'REVOKE ALL ON FUNCTION public.wimblo_crm_paypal_app_guard(),public.wimblo_crm_giving_page_paypal(text) FROM PUBLIC',
  repin(VERSION)
 ])
];
