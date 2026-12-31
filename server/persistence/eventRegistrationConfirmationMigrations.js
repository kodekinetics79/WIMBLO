// Migration 113: a free place can wait for the link emailed to the registrant. The hold keeps only the hash of the link's
// secret, lasts 30 minutes and then frees its place like any hold without a payment page. A free place without a hash is
// still confirmed at once: that is how it works while email is not set up, and what the running release does during a deploy.
import {driftCheck,patchFunction,repin} from './partyMergeMigrations.js';

const guard='public.wimblo_crm_event_online_guard()';

export const eventRegistrationConfirmationMigrations=migration=>[
 migration(113,'event-registration-email-confirmation',[
  driftCheck('free place confirmation'),
  // _check1 tied the hold to a price and _check2 allowed a hold only on a priced ticket.
  `ALTER TABLE event_online_registrations
   ADD COLUMN confirmation_sha256 text CHECK (confirmation_sha256 ~ '^[0-9a-f]{64}$'),
   ADD CONSTRAINT event_online_registrations_confirmation UNIQUE (tenant_id,confirmation_sha256),
   DROP CONSTRAINT event_online_registrations_check1,
   DROP CONSTRAINT event_online_registrations_check2,
   ADD CONSTRAINT event_online_registrations_payment CHECK ((amount_minor=0)=(provider IS NULL) AND (provider IS NULL)=(provider_account_id IS NULL)
    AND (amount_minor>0 OR session_id IS NULL)),
   ADD CONSTRAINT event_online_registrations_hold CHECK ((held_until IS NOT NULL)=(amount_minor>0 OR confirmation_sha256 IS NOT NULL)
    AND (amount_minor=0 OR confirmation_sha256 IS NULL) AND (status<>'held' OR held_until IS NOT NULL))`,
  patchFunction(guard,"CASE WHEN NEW.amount_minor=0 THEN NEW.status='confirmed'",`CASE WHEN NEW.amount_minor=0 THEN
        NEW.status='confirmed' AND NEW.confirmation_sha256 IS NULL
        OR NEW.status='held' AND NEW.confirmation_sha256 IS NOT NULL AND NEW.held_until=transaction_timestamp()+interval '30 minutes'`),
  patchFunction(guard,`OR NEW.provider_reference IS NULL THEN
   `,`OR (CASE WHEN NEW.amount_minor>0 THEN NEW.provider_reference IS NULL
      ELSE (OLD.status,NEW.status)<>('held','confirmed') OR OLD.held_until<=transaction_timestamp() END) THEN
   `),
  repin(113)
 ])
];
