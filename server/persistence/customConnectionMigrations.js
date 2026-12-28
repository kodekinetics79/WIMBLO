// Migration 103: donations another system reports with the workspace's machine credential. They live beside the online
// donations and carry who reported them. Their one status, "reported", is held apart from "paid" by the table itself, and
// no guard on gifts or payments changes.
import {driftCheck,patchFunction,repin} from './partyMergeMigrations.js';
import {line} from './onlineGivingMigrations.js';

const moduleOn=key=>`EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='${key}' AND state='enabled' FOR SHARE)`;

export const customConnectionMigrations=migration=>[
 migration(103,'crm-custom-connection',[
  driftCheck('custom connection'),
  `ALTER TABLE online_donations
   ALTER COLUMN page_id DROP NOT NULL,
   ALTER COLUMN provider_account_id DROP NOT NULL,
   ADD COLUMN reported_by text ${line('reported_by',1,80)},
   ADD COLUMN reported_id text CHECK (reported_id ~ '^[!-~]{1,100}$'),
   ADD COLUMN reported_method text CHECK (reported_method IN ('credit_card','ach','check','cash')),
   DROP CONSTRAINT online_donations_status_check,
   ADD CONSTRAINT online_donations_status_check CHECK (status IN ('reserved','paid','review','reported')),
   ADD CONSTRAINT online_donations_reported_shape CHECK (CASE WHEN provider='custom'
    THEN page_id IS NULL AND provider_account_id IS NULL AND monthly_id IS NULL AND provider_reference IS NULL AND session_id IS NOT NULL
     AND reported_by IS NOT NULL AND reported_id IS NOT NULL AND reported_method IS NOT NULL AND status IN ('reserved','reported')
    ELSE page_id IS NOT NULL AND provider_account_id IS NOT NULL
     AND reported_by IS NULL AND reported_id IS NULL AND reported_method IS NULL AND status<>'reported' END),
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
  patchFunction('public.wimblo_crm_online_donation_guard()',"(('reserved','paid'),('reserved','review'),('paid','review'))","(('reserved','paid'),('reserved','review'),('paid','review'),('reserved','reported'))"),
  repin(103)
 ])
];
