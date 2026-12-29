// Migration 103: donations another system reports with the workspace's machine credential. They live beside the online
// donations and carry who reported them. They are "reported" until staff record or dismiss them; the table itself holds both
// apart from "paid". A credential may send donations only once an owner allows it, so none that exists can.
import {driftCheck,patchFunction,repin} from './partyMergeMigrations.js';
import {line} from './onlineGivingMigrations.js';

const moduleOn=key=>`EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='${key}' AND state='enabled' FOR SHARE)`;

export const customConnectionMigrations=migration=>[
 migration(103,'crm-custom-connection',[
  driftCheck('custom connection'),
  // No rule ties it to "enabled": a release that does not know the column must still be able to revoke.
  `ALTER TABLE crm_connections ADD COLUMN donations_enabled boolean NOT NULL DEFAULT false`,
  `ALTER TABLE online_donations
   ALTER COLUMN page_id DROP NOT NULL,
   ALTER COLUMN provider_account_id DROP NOT NULL,
   ADD COLUMN reported_by text ${line('reported_by',1,80)},
   ADD COLUMN reported_id text CHECK (reported_id ~ '^[!-~]{1,100}$'),
   ADD COLUMN reported_method text CHECK (reported_method IN ('credit_card','ach','check','cash')),
   DROP CONSTRAINT online_donations_status_check,
   ADD CONSTRAINT online_donations_status_check CHECK (status IN ('reserved','paid','review','reported','dismissed')),
   ADD CONSTRAINT online_donations_reported_shape CHECK (CASE WHEN provider='custom'
    THEN page_id IS NULL AND provider_account_id IS NULL AND monthly_id IS NULL AND provider_reference IS NULL AND session_id IS NOT NULL
     AND reported_by IS NOT NULL AND reported_id IS NOT NULL AND reported_method IS NOT NULL AND status IN ('reserved','reported','dismissed')
    ELSE page_id IS NOT NULL AND provider_account_id IS NOT NULL
     AND reported_by IS NULL AND reported_id IS NULL AND reported_method IS NULL AND status NOT IN ('reported','dismissed') END),
   -- A donation page already holds its donations to the base currency; a reported donation has no page.
   ADD CONSTRAINT online_donations_base_currency FOREIGN KEY (tenant_id,currency) REFERENCES fundraising_settings(tenant_id,base_currency) ON DELETE RESTRICT`,
  `ALTER TABLE online_donation_events
   ALTER COLUMN provider_account_id DROP NOT NULL,
   DROP CONSTRAINT online_donation_events_outcome_check,
   ADD CONSTRAINT online_donation_events_outcome_check CHECK (outcome IN ('paid','review','reported')),
   DROP CONSTRAINT online_donation_events_check1,
   ADD CONSTRAINT online_donation_events_dated CHECK ((outcome IN ('paid','reported'))=(provider_paid_at IS NOT NULL)),
   ADD CONSTRAINT online_donation_events_reported CHECK ((provider='custom')=(outcome='reported') AND (provider='custom')=(provider_account_id IS NULL)),
   -- The existing key to the donation holds the account too, so it does not check a row without one.
   ADD CONSTRAINT online_donation_events_donation FOREIGN KEY (tenant_id,donation_id) REFERENCES online_donations(tenant_id,donation_id) ON DELETE RESTRICT`,
  patchFunction('public.wimblo_crm_online_donation_guard()','IF NEW.monthly_id IS NOT NULL THEN',`IF NEW.provider='custom' THEN
    IF NOT public.wimblo_crm_connection_enabled() OR NOT ${moduleOn('payments')}
      OR NOT ${moduleOn('fundraising')} THEN
     RAISE EXCEPTION 'Reported donations are not available' USING ERRCODE='42501';
    END IF;
    IF NEW.status<>'reserved' OR NEW.reserved_at IS DISTINCT FROM transaction_timestamp() THEN
     RAISE EXCEPTION 'A reported donation starts without a status' USING ERRCODE='23514',CONSTRAINT='online_giving_conflict';
    END IF;
    RETURN NEW;
   END IF;
   IF NEW.monthly_id IS NOT NULL THEN`),
  patchFunction('public.wimblo_crm_online_donation_guard()',"(('reserved','paid'),('reserved','review'),('paid','review'))","(('reserved','paid'),('reserved','review'),('paid','review'),('reserved','reported'),('reported','dismissed'))"),
  // Dismissing is a signed-in administrator's decision, and there is nothing to dismiss once the gift exists.
  patchFunction('public.wimblo_crm_online_donation_guard()','IF (OLD.session_id IS NOT NULL AND NEW.session_id',`IF NEW.status='dismissed' AND OLD.status<>'dismissed' AND (coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
     OR NOT ${moduleOn('payments')}
     OR EXISTS(SELECT 1 FROM public.fundraising_gifts g WHERE g.tenant_id=NEW.tenant_id AND g.idempotency_key='online:'||NEW.session_id)) THEN
    RAISE EXCEPTION 'Only an administrator can dismiss a report, and only before it is recorded' USING ERRCODE='23514',CONSTRAINT='online_giving_conflict';
   END IF;
   IF (OLD.session_id IS NOT NULL AND NEW.session_id`),
  // A dismissed donation keeps the event that reported it.
  patchFunction('public.wimblo_crm_online_donation_guard()','e.outcome=NEW.status)',"e.outcome=CASE NEW.status WHEN 'dismissed' THEN 'reported' ELSE NEW.status END)"),
  patchFunction('public.wimblo_crm_online_donation_event_guard()',"donation.status NOT IN (NEW.outcome,'review')","donation.status NOT IN (NEW.outcome,'review',CASE NEW.outcome WHEN 'reported' THEN 'dismissed' ELSE NEW.outcome END)"),
  // Recording reads the donation first and saves the gift after, so a dismissal can come in between.
  `CREATE FUNCTION public.wimblo_crm_dismissed_donation_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   BEGIN
    IF EXISTS(SELECT 1 FROM public.online_donations d WHERE d.tenant_id=NEW.tenant_id AND d.provider='custom'
      AND d.session_id=substr(NEW.idempotency_key,8) AND d.status='dismissed') THEN
     RAISE EXCEPTION 'A dismissed donation cannot be recorded' USING ERRCODE='23514',CONSTRAINT='online_giving_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_dismissed_donation_guard() FROM PUBLIC`,
  `CREATE TRIGGER dismissed_donation_guard BEFORE INSERT ON fundraising_gifts FOR EACH ROW
    WHEN (starts_with(NEW.idempotency_key,'online:custom_')) EXECUTE FUNCTION public.wimblo_crm_dismissed_donation_guard()`,
  // A release still running from before this migration rotates and revokes without naming the column.
  `CREATE FUNCTION public.wimblo_crm_connection_donations_off() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   BEGIN
    NEW.donations_enabled:=false;
    RETURN NEW;
   END $fn$`,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_connection_donations_off() FROM PUBLIC`,
  `CREATE TRIGGER connection_donations_off BEFORE UPDATE ON crm_connections FOR EACH ROW
    WHEN (NEW.donations_enabled AND (NEW.credential_id IS DISTINCT FROM OLD.credential_id OR NOT NEW.enabled))
    EXECUTE FUNCTION public.wimblo_crm_connection_donations_off()`,
  repin(103)
 ])
];
