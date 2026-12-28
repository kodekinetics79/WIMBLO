// Migration 98: campaign email. An audience may filter by giving, a campaign is sent at most once, every message has a
// row before the provider is called, and the unsubscribe link in a message is the only proof its recipient needs.
import {driftCheck,patchFunction,repin} from './partyMergeMigrations.js';

// The recorded reason for an answer given with the link. The guard refuses it from anyone who does not hold the link.
export const UNSUBSCRIBE_REASON='Unsubscribed with the link in a campaign email';

const DECISION='public.wimblo_crm_marketing_guard()';
const MODULE_ON="EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='marketing' AND state='enabled' FOR SHARE)";
const LIST_FILTER="AND (audience.list_name IS NULL OR audience.list_name=ANY(profile.lists))\n        AND c.type='email' AND c.is_primary";
const GIVING_FILTER=LIST_FILTER.replace('\n',"\n        AND public.wimblo_crm_giving_match(p.party_id,audience.giving_rule,audience.giving_since,audience.giving_min_cents)\n");
const ACCESS_BEFORE=`IF actor IS DISTINCT FROM NEW.actor_identity_id OR NOT coalesce(public.wimblo_crm_customization_role(actor) IN ('owner','admin')
         OR public.wimblo_crm_customization_role(actor)='staff' AND decision='withdraw',false)
       OR coalesce(decision,'') NOT IN ('grant','withdraw') AND NOT ${MODULE_ON} THEN`;
const ACCESS_AFTER=`IF actor IS DISTINCT FROM NEW.actor_identity_id
       OR NOT (coalesce(decision,'')='withdraw' AND public.wimblo_crm_unsubscribe_proof(coalesce(to_jsonb(NEW)->>'contact_id',to_jsonb(NEW)->'result'->>'contactId')::uuid))
        AND (NOT coalesce(public.wimblo_crm_customization_role(actor) IN ('owner','admin')
          OR public.wimblo_crm_customization_role(actor)='staff' AND decision='withdraw',false)
         OR coalesce(decision,'') NOT IN ('grant','withdraw') AND NOT ${MODULE_ON}
         OR coalesce(to_jsonb(NEW)->>'reason','')='${UNSUBSCRIBE_REASON}') THEN`;
const LAST_RECEIPT='AND r.request_id=NEW.request_id AND r.actor_identity_id=NEW.actor_identity_id) THEN';

// Each "before" text occurs exactly once in its function; patchFunction refuses a missing one.
export const CAMPAIGN_SEND_PATCHES=Object.freeze([
 ['public.wimblo_crm_marketing_definition_guard()',`(NEW.name,NEW.party_type,NEW.tag,NEW.list_name)
       IS NOT DISTINCT FROM (prior.name,prior.party_type,prior.tag,prior.list_name)`,`(NEW.name,NEW.party_type,NEW.tag,NEW.list_name,NEW.giving_rule,NEW.giving_since,NEW.giving_min_cents)
       IS NOT DISTINCT FROM (prior.name,prior.party_type,prior.tag,prior.list_name,prior.giving_rule,prior.giving_since,prior.giving_min_cents)`],
 ['public.wimblo_crm_marketing_campaign_guard()',LIST_FILTER,GIVING_FILTER],
 ['public.wimblo_crm_marketing_run_guard()',LIST_FILTER,GIVING_FILTER],
 ['public.wimblo_crm_marketing_request_guard()',LAST_RECEIPT,LAST_RECEIPT.replace(' THEN',`
     AND NOT EXISTS(SELECT 1 FROM public.marketing_sends s WHERE s.tenant_id=NEW.tenant_id
       AND s.request_id=NEW.request_id AND s.actor_identity_id=NEW.actor_identity_id) THEN`)],
 [DECISION,ACCESS_BEFORE,ACCESS_AFTER]
].map(patch=>Object.freeze(patch)));

const table=name=>[
 `ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY`,
 `ALTER TABLE ${name} FORCE ROW LEVEL SECURITY`,
 `CREATE POLICY ${name}_tenant_isolation ON ${name} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`
];
const triggers=(name,guard)=>[
 `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${name} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
 `CREATE TRIGGER marketing_guard BEFORE INSERT OR UPDATE OR DELETE ON ${name} FOR EACH ROW EXECUTE FUNCTION public.${guard}()`,
 `CREATE TRIGGER marketing_no_truncate BEFORE TRUNCATE ON ${name} FOR EACH STATEMENT EXECUTE FUNCTION public.${guard}()`
];
const CONFLICT="USING ERRCODE='23514',CONSTRAINT='marketing_send_conflict'";
const PLAIN=(column,max)=>`${column}=btrim(${column}) AND char_length(${column}) BETWEEN 1 AND ${max}`;

export const campaignSendMigrations=migration=>[
 migration(98,'marketing-campaign-email',[
 driftCheck('campaign email'),
 `ALTER TABLE marketing_audiences ADD COLUMN giving_rule text, ADD COLUMN giving_since date, ADD COLUMN giving_min_cents bigint,
   ADD CONSTRAINT marketing_audiences_giving CHECK (
    (giving_rule IS NULL AND giving_since IS NULL AND giving_min_cents IS NULL)
    OR (giving_rule IS NOT NULL AND giving_rule IN ('gave','lapsed') AND giving_min_cents IS NOT NULL AND giving_min_cents BETWEEN 1 AND 100000000000
     AND (giving_rule='gave' OR giving_since IS NOT NULL) AND (giving_since IS NULL OR isfinite(giving_since))))`,
 // Posted money gifts in the base currency, over every record merged into this person. Fees and in-kind gifts do not count.
 // The high cost makes PostgreSQL ask the cheap questions first.
 `CREATE FUNCTION public.wimblo_crm_giving_match(party uuid,rule text,since date,minimum bigint) RETURNS boolean LANGUAGE sql STABLE COST 5000 SET search_path=pg_catalog AS $fn$
   SELECT CASE WHEN rule IS NULL THEN true ELSE (
    SELECT CASE rule
     WHEN 'gave' THEN coalesce(sum(g.amount_cents) FILTER (WHERE since IS NULL OR g.gift_date>=since),0)>=minimum
     WHEN 'lapsed' THEN coalesce(sum(g.amount_cents) FILTER (WHERE g.gift_date<since),0)>=minimum AND NOT coalesce(bool_or(g.gift_date>=since),false)
     ELSE false END
    FROM public.fundraising_gifts g JOIN public.fundraising_settings s ON s.tenant_id=g.tenant_id AND s.base_currency=g.currency
    WHERE g.tenant_id=public.wimblo_current_tenant() AND g.party_id=ANY(public.wimblo_crm_party_group(party))
     AND g.status='posted' AND g.gift_type NOT IN ('fee_payment','in_kind')) END $fn$`,
 `CREATE TABLE marketing_sends(
    tenant_id uuid NOT NULL,
    send_id uuid NOT NULL,
    campaign_id uuid NOT NULL,
    campaign_version integer NOT NULL,
    recipient_count integer NOT NULL CHECK (recipient_count>=1),
    sender_name text NOT NULL CHECK (${PLAIN('sender_name',100)} AND sender_name !~ '[[:cntrl:]<>"\\\\]'),
    postal_address text NOT NULL CHECK (${PLAIN('postal_address',300)} AND replace(postal_address,chr(10),'') !~ '[[:cntrl:]]'),
    reply_to text NOT NULL CHECK (char_length(reply_to) BETWEEN 3 AND 320 AND reply_to ~ '^[^[:space:]@,<>]+@[^[:space:]@,<>]+[.][^[:space:]@,<>]+$'),
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,send_id),
    -- Whatever its version, a campaign is sent once.
    UNIQUE (tenant_id,campaign_id),
    UNIQUE (tenant_id,send_id,campaign_id,campaign_version),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,campaign_id,campaign_version) REFERENCES marketing_campaigns(tenant_id,campaign_id,version),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES marketing_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
   )`,
 // attempted: the provider may have it. Only not_sent, a clear no from the provider, may be tried again.
 `CREATE TABLE marketing_deliveries(
    tenant_id uuid NOT NULL,
    send_id uuid NOT NULL,
    campaign_id uuid NOT NULL,
    campaign_version integer NOT NULL,
    position integer NOT NULL,
    status text NOT NULL CHECK (status IN ('skipped','attempted','sent','refused','not_sent','unconfirmed')),
    reason text CHECK (reason IN ('held','inactive','suppressed','withdrawn','withdrawn_earlier','unknown','changed')),
    unsubscribe_sha256 text CHECK (unsubscribe_sha256 ~ '^[0-9a-f]{64}$'),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts>=0),
    attempted_at timestamptz,
    finished_at timestamptz,
    unsubscribed_at timestamptz,
    PRIMARY KEY (tenant_id,send_id,position),
    FOREIGN KEY (tenant_id,send_id,campaign_id,campaign_version) REFERENCES marketing_sends(tenant_id,send_id,campaign_id,campaign_version),
    FOREIGN KEY (tenant_id,campaign_id,campaign_version,position) REFERENCES marketing_recipients(tenant_id,campaign_id,campaign_version,position),
    CHECK ((status='skipped')=(reason IS NOT NULL) AND (status='attempted')=(finished_at IS NULL)),
    CHECK ((attempts>0)=(unsubscribe_sha256 IS NOT NULL) AND (attempts>0)=(attempted_at IS NOT NULL) AND (status='skipped' OR attempts>0)),
    CHECK (unsubscribed_at IS NULL OR attempts>0)
   )`,
 `CREATE UNIQUE INDEX marketing_deliveries_unsubscribe ON marketing_deliveries(tenant_id,unsubscribe_sha256) WHERE unsubscribe_sha256 IS NOT NULL`,
 ...table('marketing_sends'),...table('marketing_deliveries'),
 // True only while the transaction holds the secret of a message that went to this contact, or to the address this contact has now.
 `CREATE FUNCTION public.wimblo_crm_unsubscribe_proof(contact uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $fn$
   SELECT coalesce(current_setting('wimblo.unsubscribe_token',true),'')<>'' AND EXISTS(
    SELECT 1 FROM public.marketing_deliveries d
    JOIN public.marketing_recipients r ON r.tenant_id=d.tenant_id AND r.campaign_id=d.campaign_id AND r.campaign_version=d.campaign_version AND r.position=d.position
    JOIN public.contact_points c ON c.tenant_id=d.tenant_id AND c.contact_id=contact AND c.type='email'
    WHERE d.tenant_id=public.wimblo_current_tenant() AND (c.contact_id=r.contact_id OR c.normalized_value=r.email)
     AND d.unsubscribe_sha256=encode(sha256(convert_to(current_setting('wimblo.unsubscribe_token',true),'UTF8')),'hex')) $fn$`,
 `CREATE FUNCTION public.wimblo_crm_marketing_send_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    campaign record;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Campaign sends are immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN RAISE EXCEPTION 'Campaign send tenant mismatch' USING ERRCODE='42501'; END IF;
    IF TG_WHEN='AFTER' THEN
     IF NOT EXISTS(SELECT 1 FROM public.marketing_requests q WHERE q.tenant_id=NEW.tenant_id AND q.request_id=NEW.request_id
       AND q.actor_identity_id=NEW.actor_identity_id AND q.result=jsonb_build_object('requestId',NEW.request_id,'campaignId',NEW.campaign_id,
       'version',NEW.campaign_version,'sendId',NEW.send_id,'recipientCount',NEW.recipient_count,'replayed',false)) THEN
      RAISE EXCEPTION 'Campaign send requires its matching receipt' ${CONFLICT};
     END IF;
    ELSIF restoring THEN RETURN NEW;
    ELSIF actor IS DISTINCT FROM NEW.actor_identity_id OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin') OR NOT ${MODULE_ON} THEN
     RAISE EXCEPTION 'Sending requires active administrator access' USING ERRCODE='42501';
    END IF;
    SELECT m.* INTO campaign FROM public.marketing_campaigns m WHERE m.tenant_id=NEW.tenant_id AND m.campaign_id=NEW.campaign_id AND m.version=NEW.campaign_version;
    IF campaign.status IS DISTINCT FROM 'approved' OR campaign.recipient_count IS DISTINCT FROM NEW.recipient_count OR NOT restoring AND (
      EXISTS(SELECT 1 FROM public.marketing_campaigns m WHERE m.tenant_id=NEW.tenant_id AND m.campaign_id=NEW.campaign_id AND m.version>NEW.campaign_version)
      OR EXISTS(SELECT 1 FROM public.marketing_audiences a WHERE a.tenant_id=NEW.tenant_id AND a.audience_id=campaign.audience_id AND a.version>campaign.audience_version)
      OR EXISTS(SELECT 1 FROM public.marketing_templates t WHERE t.tenant_id=NEW.tenant_id AND t.template_id=campaign.template_id AND t.version>campaign.template_version)) THEN
     RAISE EXCEPTION 'Only a current approved campaign can be sent' ${CONFLICT};
    END IF;
    RETURN NEW;
   END $fn$`,
 `CREATE FUNCTION public.wimblo_crm_marketing_delivery_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    recipient record; earlier integer:=0; earlier_token text;
   BEGIN
    IF TG_OP IN ('DELETE','TRUNCATE') THEN RAISE EXCEPTION 'Delivery history is kept' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN RAISE EXCEPTION 'Delivery tenant mismatch' USING ERRCODE='42501'; END IF;
    -- A logical restore by the table owner writes the rows as they were.
    IF TG_OP='INSERT' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN NEW; END IF;
    IF TG_OP='UPDATE' THEN
     IF (NEW.tenant_id,NEW.send_id,NEW.campaign_id,NEW.campaign_version,NEW.position) IS DISTINCT FROM (OLD.tenant_id,OLD.send_id,OLD.campaign_id,OLD.campaign_version,OLD.position) THEN
      RAISE EXCEPTION 'A delivery keeps its recipient' ${CONFLICT};
     END IF;
     IF NEW.unsubscribed_at IS DISTINCT FROM OLD.unsubscribed_at THEN
      IF OLD.unsubscribed_at IS NOT NULL OR (to_jsonb(NEW)-'unsubscribed_at') IS DISTINCT FROM (to_jsonb(OLD)-'unsubscribed_at')
        OR OLD.unsubscribe_sha256 IS DISTINCT FROM encode(sha256(convert_to(coalesce(current_setting('wimblo.unsubscribe_token',true),''),'UTF8')),'hex') THEN
       RAISE EXCEPTION 'Unsubscribing requires the link' USING ERRCODE='42501';
      END IF;
      RETURN NEW;
     END IF;
     -- The answer to an attempt. It is recorded even if the sender has lost access since.
     IF OLD.status='attempted' THEN
      IF NEW.status NOT IN ('sent','refused','not_sent','unconfirmed') OR (NEW.unsubscribe_sha256,NEW.attempts,NEW.attempted_at) IS DISTINCT FROM (OLD.unsubscribe_sha256,OLD.attempts,OLD.attempted_at) THEN
       RAISE EXCEPTION 'An attempt can only be answered' ${CONFLICT};
      END IF;
      RETURN NEW;
     END IF;
     IF OLD.status<>'not_sent' THEN RAISE EXCEPTION 'This delivery is final' ${CONFLICT}; END IF;
     earlier:=OLD.attempts; earlier_token:=OLD.unsubscribe_sha256;
    END IF;
    IF coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin') OR NOT ${MODULE_ON} THEN
     RAISE EXCEPTION 'Sending requires active administrator access' USING ERRCODE='42501';
    END IF;
    IF NEW.status='skipped' AND NEW.attempts=earlier THEN RETURN NEW; END IF;
    IF NEW.status<>'attempted' OR NEW.attempts<>earlier+1 OR NEW.unsubscribe_sha256 IS NOT DISTINCT FROM earlier_token OR NEW.unsubscribed_at IS NOT NULL THEN
     RAISE EXCEPTION 'A message starts as one new attempt' ${CONFLICT};
    END IF;
    -- The last word on permission: the same yes, to the same address, at this moment.
    SELECT c.party_id INTO recipient FROM public.marketing_recipients r
     JOIN public.contact_points c ON c.tenant_id=r.tenant_id AND c.contact_id=r.contact_id AND c.version=r.contact_version
      AND c.status='active' AND c.import_retired_at IS NULL AND c.normalized_value=r.email
     JOIN LATERAL (SELECT e.* FROM public.marketing_contact_events e WHERE e.tenant_id=c.tenant_id AND e.contact_id=c.contact_id
      ORDER BY e.version DESC LIMIT 1) d ON d.action='grant' AND d.contact_version=c.version
     WHERE r.tenant_id=NEW.tenant_id AND r.campaign_id=NEW.campaign_id AND r.campaign_version=NEW.campaign_version AND r.position=NEW.position;
    IF NOT FOUND OR (public.wimblo_crm_party_group(recipient.party_id))[1] IN (SELECT public.wimblo_crm_held_parties()) THEN
     RAISE EXCEPTION 'This person may not be emailed' ${CONFLICT};
    END IF;
    RETURN NEW;
   END $fn$`,
 `REVOKE ALL ON FUNCTION public.wimblo_crm_giving_match(uuid,text,date,bigint),public.wimblo_crm_unsubscribe_proof(uuid),
   public.wimblo_crm_marketing_send_guard(),public.wimblo_crm_marketing_delivery_guard() FROM PUBLIC`,
 ...triggers('marketing_sends','wimblo_crm_marketing_send_guard'),...triggers('marketing_deliveries','wimblo_crm_marketing_delivery_guard'),
 `CREATE CONSTRAINT TRIGGER marketing_receipt AFTER INSERT ON marketing_sends DEFERRABLE INITIALLY DEFERRED
   FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_marketing_send_guard()`,
 ...CAMPAIGN_SEND_PATCHES.map(([signature,before,after])=>patchFunction(signature,before,after)),
 repin(98)
 ])
];
