// Text messaging (110): each workspace's own provider settings, an append-only record of who agreed to be texted,
// text campaigns, and one row per message. The database asks the consent and daily-limit questions again at the moment
// a message is claimed for sending, so no code path can send without them.
// To renumber: change VERSION here and the version-pinned tests.
import {driftCheck,patchFunction,repin} from './partyMergeMigrations.js';

const VERSION=110;
const PAYMENT_CHECK='OR public.wimblo_crm_import_payment_dependency(requested_party)';
export const TEXTING_PATCHES=Object.freeze([['public.wimblo_crm_import_assert_party_reversible(uuid,uuid)',PAYMENT_CHECK,`${PAYMENT_CHECK}
      OR EXISTS (SELECT 1 FROM public.sms_messages WHERE tenant_id=requested_tenant AND party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.sms_consent_events WHERE tenant_id=requested_tenant AND party_id=requested_party)`]]);

const PHONE=column=>`CHECK (${column} ~ '^\\+[1-9][0-9]{6,14}$')`;
const member=column=>`FOREIGN KEY (tenant_id,${column}) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT`;
const who=`FOREIGN KEY (tenant_id,party_id) REFERENCES parties(tenant_id,party_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,contact_id) REFERENCES contact_points(tenant_id,contact_id) ON DELETE RESTRICT`;
const TABLES=[
 `CREATE TABLE sms_settings(
    tenant_id uuid NOT NULL,
    enabled boolean NOT NULL DEFAULT false,
    account_sid text CHECK (account_sid ~ '^AC[0-9a-fA-F]{32}$'),
    token_cipher text CHECK (char_length(token_cipher)<=1000),
    from_number text ${PHONE('from_number')},
    messaging_service_sid text CHECK (messaging_service_sid ~ '^MG[0-9a-fA-F]{32}$'),
    country_code text NOT NULL DEFAULT '1' CHECK (country_code ~ '^[1-9][0-9]{0,2}$'),
    quiet_start integer NOT NULL DEFAULT 1260 CHECK (quiet_start BETWEEN 0 AND 1439),
    quiet_end integer NOT NULL DEFAULT 540 CHECK (quiet_end BETWEEN 0 AND 1439),
    daily_limit integer NOT NULL DEFAULT 200 CHECK (daily_limit BETWEEN 1 AND 100000),
    price_micros integer NOT NULL DEFAULT 8300 CHECK (price_micros BETWEEN 0 AND 10000000),
    help_reply text CHECK (char_length(help_reply) BETWEEN 1 AND 320),
    version integer NOT NULL DEFAULT 1 CHECK (version>=1),
    -- The account and token just replaced or disconnected. They can still prove an incoming STOP.
    prior_account_sid text CHECK (prior_account_sid ~ '^AC[0-9a-fA-F]{32}$'),
    prior_token_cipher text CHECK (char_length(prior_token_cipher)<=1000),
    actor_identity_id uuid NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(updated_at)),
    PRIMARY KEY (tenant_id),
    CHECK (NOT enabled OR (account_sid IS NOT NULL AND token_cipher IS NOT NULL AND (from_number IS NOT NULL OR messaging_service_sid IS NOT NULL))),
    FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    ${member('actor_identity_id')}
   )`,
 // The history for one number. The latest answer on the number decides; a yes belongs to the person who gave it.
 `CREATE TABLE sms_consent_events(
    tenant_id uuid NOT NULL,
    phone text NOT NULL ${PHONE('phone')},
    version integer NOT NULL CHECK (version>=1),
    action text NOT NULL CHECK (action IN ('grant','withdraw')),
    source text NOT NULL CHECK (source IN ('staff','keyword','provider')),
    reason text NOT NULL CHECK (reason=btrim(reason) AND char_length(reason) BETWEEN 1 AND 300),
    party_id uuid,
    contact_id uuid,
    actor_identity_id uuid,
    at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
    PRIMARY KEY (tenant_id,phone,version),
    CHECK ((source='staff')=(actor_identity_id IS NOT NULL)),
    CHECK (source<>'staff' OR party_id IS NOT NULL),
    ${who},
    ${member('actor_identity_id')}
   )`,
 `CREATE TABLE sms_campaigns(
    tenant_id uuid NOT NULL,
    campaign_id uuid NOT NULL,
    name text NOT NULL CHECK (name=btrim(name) AND char_length(name) BETWEEN 1 AND 100),
    audience_id uuid NOT NULL,
    audience_version integer NOT NULL,
    body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 1600),
    recipient_count integer NOT NULL CHECK (recipient_count>=1),
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
    PRIMARY KEY (tenant_id,campaign_id),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,audience_id,audience_version) REFERENCES marketing_audiences(tenant_id,audience_id,version),
    ${member('actor_identity_id')}
   )`,
 `CREATE TABLE sms_messages(
    tenant_id uuid NOT NULL,
    message_id uuid NOT NULL,
    direction text NOT NULL CHECK (direction IN ('out','in')),
    phone text NOT NULL ${PHONE('phone')},
    party_id uuid,
    contact_id uuid,
    campaign_id uuid,
    body text NOT NULL CHECK (char_length(body)<=1600),
    segments integer NOT NULL CHECK (segments>=0),
    status text NOT NULL CHECK (status IN ('queued','attempted','sent','delivered','undelivered','failed','not_sent','unconfirmed','skipped','received')),
    reason text CHECK (reason IN ('held','inactive','withdrawn','unknown','restored')),
    provider_sid text CHECK (provider_sid ~ '^[A-Za-z0-9]{1,64}$'),
    error_code integer,
    actor_identity_id uuid,
    request_id uuid,
    created_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(created_at)),
    attempted_at timestamptz CHECK (isfinite(attempted_at)),
    updated_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(updated_at)),
    read_at timestamptz CHECK (isfinite(read_at)),
    PRIMARY KEY (tenant_id,message_id),
    CHECK ((direction='in')=(status='received') AND (direction='in')=(actor_identity_id IS NULL)),
    CHECK ((status='skipped')=(reason IS NOT NULL)),
    CHECK (direction='in' OR body<>''),
    ${who},
    FOREIGN KEY (tenant_id,campaign_id) REFERENCES sms_campaigns(tenant_id,campaign_id),
    ${member('actor_identity_id')}
   )`,
 `CREATE UNIQUE INDEX sms_messages_request ON sms_messages(tenant_id,request_id) WHERE request_id IS NOT NULL`,
 `CREATE UNIQUE INDEX sms_messages_provider ON sms_messages(tenant_id,provider_sid) WHERE provider_sid IS NOT NULL`,
 `CREATE UNIQUE INDEX sms_messages_campaign ON sms_messages(tenant_id,campaign_id,phone) WHERE campaign_id IS NOT NULL`,
 `CREATE INDEX sms_messages_thread ON sms_messages(tenant_id,phone,created_at DESC)`,
 `CREATE INDEX sms_messages_party ON sms_messages(tenant_id,party_id,created_at DESC)`,
 `CREATE INDEX sms_messages_attempted ON sms_messages(tenant_id,attempted_at) WHERE attempted_at IS NOT NULL`
];
const NAMES=['sms_settings','sms_consent_events','sms_campaigns','sms_messages'];
const secure=name=>[
 `ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY`,
 `ALTER TABLE ${name} FORCE ROW LEVEL SECURITY`,
 `CREATE POLICY ${name}_tenant_isolation ON ${name} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
 `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${name} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
 `CREATE TRIGGER sms_guard BEFORE INSERT OR UPDATE OR DELETE ON ${name} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_sms_guard()`,
 `CREATE TRIGGER sms_no_truncate BEFORE TRUNCATE ON ${name} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_sms_guard()`
];

// Why this number may not be texted, or NULL when it may. The one place that answers, for the app and the trigger.
// A contact must be an active phone number of a current, living, not held person. With no person named (a number
// nobody had when it wrote in), nobody who holds the number now may be held, inactive or deceased.
const block=`CREATE FUNCTION public.wimblo_crm_sms_block(p_phone text,p_party uuid,p_contact uuid) RETURNS text LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $fn$
 DECLARE tenant uuid:=public.wimblo_current_tenant(); refused integer; digits text; code text; national text; holder uuid;
 BEGIN
  IF p_party IS NOT NULL THEN
   IF (public.wimblo_crm_party_group(p_party))[1] IN (SELECT public.wimblo_crm_held_parties()) THEN RETURN 'held'; END IF;
   IF NOT EXISTS(SELECT 1 FROM public.parties p LEFT JOIN public.people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
     WHERE p.tenant_id=tenant AND p.party_id=(public.wimblo_crm_party_group(p_party))[1] AND p.status='active' AND p.import_retired_at IS NULL AND person.is_deceased IS NOT TRUE) THEN
    RETURN 'inactive';
   END IF;
  ELSE
   digits:=substr(p_phone,2);
   code:=coalesce((SELECT s.country_code FROM public.sms_settings s WHERE s.tenant_id=tenant),'1');
   national:=CASE WHEN left(digits,length(code))=code THEN substr(digits,length(code)+1) ELSE digits END;
   FOR holder IN SELECT (public.wimblo_crm_party_group(c.party_id))[1] FROM public.contact_points c WHERE c.tenant_id=tenant AND c.type='phone'
     AND c.status='active' AND c.import_retired_at IS NULL AND regexp_replace(c.normalized_value,'[^0-9]','','g')=ANY(ARRAY[digits,national,'0'||national,'00'||digits]) LOOP
    IF holder IN (SELECT public.wimblo_crm_held_parties()) THEN RETURN 'held'; END IF;
    IF NOT EXISTS(SELECT 1 FROM public.parties p LEFT JOIN public.people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
      WHERE p.tenant_id=tenant AND p.party_id=holder AND p.status='active' AND p.import_retired_at IS NULL AND person.is_deceased IS NOT TRUE) THEN
     RETURN 'inactive';
    END IF;
   END LOOP;
  END IF;
  IF p_contact IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.contact_points c WHERE c.tenant_id=tenant AND c.contact_id=p_contact
    AND c.party_id=p_party AND c.type='phone' AND c.status='active' AND c.import_retired_at IS NULL) THEN RETURN 'inactive'; END IF;
  SELECT coalesce(max(e.version),0) INTO refused FROM public.sms_consent_events e WHERE e.tenant_id=tenant AND e.phone=p_phone AND e.action='withdraw';
  IF EXISTS(SELECT 1 FROM public.sms_consent_events e WHERE e.tenant_id=tenant AND e.phone=p_phone AND e.action='grant' AND e.version>refused
    AND (p_party IS NULL AND e.party_id IS NULL OR p_party IS NOT NULL AND e.party_id=ANY(public.wimblo_crm_party_group(p_party)))) THEN
   RETURN NULL;
  END IF;
  RETURN CASE WHEN refused>0 THEN 'withdrawn' ELSE 'unknown' END;
 END $fn$`;

const guard=`CREATE FUNCTION public.wimblo_crm_sms_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
  restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
  role text; sent integer; allowance integer; claiming boolean;
 BEGIN
  IF TG_OP NOT IN ('INSERT','UPDATE') THEN RAISE EXCEPTION 'Texting history is kept' USING ERRCODE='42501'; END IF;
  IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN RAISE EXCEPTION 'Texting tenant mismatch' USING ERRCODE='42501'; END IF;
  IF restoring AND TG_OP='INSERT' THEN RETURN NEW; END IF;
  role:=coalesce(public.wimblo_crm_customization_role(actor),'');
  IF TG_TABLE_NAME='sms_settings' THEN
   IF NEW.actor_identity_id IS DISTINCT FROM actor OR role NOT IN ('owner','admin') THEN
    RAISE EXCEPTION 'Texting settings require active administrator access' USING ERRCODE='42501';
   END IF;
   RETURN NEW;
  END IF;
  IF TG_TABLE_NAME='sms_campaigns' THEN
   IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Texting history is immutable' USING ERRCODE='42501'; END IF;
   IF NEW.actor_identity_id IS DISTINCT FROM actor OR role NOT IN ('owner','admin') THEN
    RAISE EXCEPTION 'Text campaigns require active administrator access' USING ERRCODE='42501';
   END IF;
   RETURN NEW;
  END IF;
  IF TG_TABLE_NAME='sms_consent_events' THEN
   IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Texting history is immutable' USING ERRCODE='42501'; END IF;
   -- A message from the person may answer without a signed-in member. A member records only their own entry.
   IF NEW.source='staff' AND (NEW.actor_identity_id IS DISTINCT FROM actor OR role NOT IN ('owner','admin','staff')) THEN
    RAISE EXCEPTION 'Recording consent requires active access' USING ERRCODE='42501';
   END IF;
   -- After the person's own STOP (or the provider's opt-out) only their START brings texts back.
   IF NEW.source='staff' AND NEW.action='grant' AND EXISTS(SELECT 1 FROM public.sms_consent_events w
     WHERE w.tenant_id=NEW.tenant_id AND w.phone=NEW.phone AND w.action='withdraw' AND w.source<>'staff'
      AND NOT EXISTS(SELECT 1 FROM public.sms_consent_events s WHERE s.tenant_id=w.tenant_id AND s.phone=w.phone
       AND s.action='grant' AND s.source='keyword' AND s.version>w.version)) THEN
    RAISE EXCEPTION 'Only the person can opt back in' USING ERRCODE='23514',CONSTRAINT='sms_stopped';
   END IF;
   RETURN NEW;
  END IF;
  IF TG_OP='UPDATE' THEN
   IF (to_jsonb(NEW)-'{status,reason,provider_sid,error_code,attempted_at,updated_at,read_at}'::text[])
     IS DISTINCT FROM (to_jsonb(OLD)-'{status,reason,provider_sid,error_code,attempted_at,updated_at,read_at}'::text[]) THEN
    RAISE EXCEPTION 'A message keeps what it said and to whom' USING ERRCODE='23514',CONSTRAINT='sms_conflict';
   END IF;
   IF OLD.status<>NEW.status AND NOT (
      OLD.status IN ('queued','not_sent') AND NEW.status IN ('attempted','skipped')
      OR OLD.status='attempted' AND NEW.status IN ('sent','delivered','undelivered','failed','not_sent','unconfirmed')
      OR OLD.status='sent' AND NEW.status IN ('delivered','undelivered','failed')
      OR OLD.status='unconfirmed' AND NEW.status IN ('sent','delivered','undelivered','failed')) THEN
    RAISE EXCEPTION 'This message cannot move to that state' USING ERRCODE='23514',CONSTRAINT='sms_conflict';
   END IF;
   claiming:=NEW.status='attempted' AND OLD.status<>'attempted';
  ELSE
   IF NEW.direction='out' AND (NEW.actor_identity_id IS DISTINCT FROM actor OR role NOT IN ('owner','admin','staff')
      OR NEW.campaign_id IS NOT NULL AND role NOT IN ('owner','admin') OR NEW.status NOT IN ('queued','attempted','skipped')) THEN
    RAISE EXCEPTION 'Sending requires active access' USING ERRCODE='42501';
   END IF;
   claiming:=NEW.status='attempted';
  END IF;
  IF NOT claiming THEN RETURN NEW; END IF;
  IF role NOT IN ('owner','admin','staff') OR NEW.campaign_id IS NOT NULL AND role NOT IN ('owner','admin') OR NEW.attempted_at IS NULL THEN
   RAISE EXCEPTION 'Sending requires active access' USING ERRCODE='42501';
  END IF;
  IF public.wimblo_crm_sms_block(NEW.phone,NEW.party_id,NEW.contact_id) IS NOT NULL THEN
   RAISE EXCEPTION 'This number may not be texted' USING ERRCODE='23514',CONSTRAINT='sms_consent';
  END IF;
  SELECT s.daily_limit INTO allowance FROM public.sms_settings s WHERE s.tenant_id=NEW.tenant_id AND s.enabled;
  IF NOT FOUND THEN RAISE EXCEPTION 'Texting is turned off' USING ERRCODE='23514',CONSTRAINT='sms_conflict'; END IF;
  SELECT count(*) INTO sent FROM public.sms_messages m WHERE m.tenant_id=NEW.tenant_id AND m.attempted_at>NEW.attempted_at-interval '24 hours'
   AND m.status NOT IN ('queued','skipped','not_sent') AND m.message_id<>NEW.message_id;
  IF sent>=allowance THEN RAISE EXCEPTION 'The daily text limit is reached' USING ERRCODE='23514',CONSTRAINT='sms_daily_limit'; END IF;
  RETURN NEW;
 END $fn$`;

export const textingMigrations=migration=>[
 migration(VERSION,'text-messaging',[
  driftCheck('text messaging'),
  ...TABLES,
  block,guard,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_sms_block(text,uuid,uuid),public.wimblo_crm_sms_guard() FROM PUBLIC`,
  ...NAMES.flatMap(secure),
  ...TEXTING_PATCHES.map(([signature,before,after])=>patchFunction(signature,before,after)),
  repin(VERSION)
 ])
];
