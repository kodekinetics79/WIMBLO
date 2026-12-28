// Migration 101: the donor portal. A donor proves an email address with a single-use emailed link; the session holds that
// address and nothing else, and the person it belongs to is worked out again on every request. Only hashes of the link
// and session secrets are stored.
import {line} from './onlineGivingMigrations.js';
import {driftCheck,patchFunction,repin} from './partyMergeMigrations.js';
import {UNSUBSCRIBE_REASON} from './campaignSendMigrations.js';

// The recorded reason for an email choice the donor made in the portal. It reads as the donor's own act in the history.
export const DONOR_REASON='Chosen by the donor in the donor portal';

const TABLES=['donor_portals','donor_sign_ins','donor_sessions','donor_portal_events'];
const email=`email text NOT NULL ${line('email',3,254)} CHECK (email=lower(email) AND email ~ '^[^[:space:]@]+@[^[:space:]@]+$')`;
const hash=column=>`${column} text NOT NULL CHECK (${column} ~ '^[0-9a-f]{64}$')`;
const sha=value=>`encode(sha256(convert_to(${value},'UTF8')),'hex')`;

const portals=`CREATE TABLE donor_portals(
  tenant_id uuid NOT NULL,
  public_slug text NOT NULL CHECK (public_slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(public_slug) BETWEEN 8 AND 80),
  status text NOT NULL CHECK (status IN ('open','closed')),
  version integer NOT NULL DEFAULT 1 CHECK (version>=1),
  actor_identity_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(created_at)),
  updated_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(updated_at)),
  PRIMARY KEY (tenant_id),
  UNIQUE (public_slug),
  FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
 )`;

const signIns=`CREATE TABLE donor_sign_ins(
  tenant_id uuid NOT NULL,
  link_id uuid NOT NULL,
  ${email},
  ${hash('token_sha256')},
  created_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(created_at)),
  expires_at timestamptz NOT NULL CHECK (isfinite(expires_at)),
  used_at timestamptz CHECK (isfinite(used_at)),
  PRIMARY KEY (tenant_id,link_id),
  UNIQUE (tenant_id,token_sha256),
  CHECK (expires_at>created_at),
  FOREIGN KEY (tenant_id) REFERENCES donor_portals(tenant_id) ON DELETE RESTRICT
 )`;

const sessions=`CREATE TABLE donor_sessions(
  tenant_id uuid NOT NULL,
  session_id uuid NOT NULL,
  link_id uuid NOT NULL,
  ${email},
  ${hash('token_sha256')},
  created_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(created_at)),
  expires_at timestamptz NOT NULL CHECK (isfinite(expires_at)),
  ended_at timestamptz CHECK (isfinite(ended_at)),
  PRIMARY KEY (tenant_id,session_id),
  UNIQUE (tenant_id,link_id),
  UNIQUE (tenant_id,token_sha256),
  CHECK (expires_at>created_at),
  FOREIGN KEY (tenant_id,link_id) REFERENCES donor_sign_ins(tenant_id,link_id) ON DELETE RESTRICT
 )`;

// What a donor did, for the organisation. The session row says which proven address did it.
const events=`CREATE TABLE donor_portal_events(
  tenant_id uuid NOT NULL,
  event_id uuid NOT NULL,
  session_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('monthly_stop','receipt_download','email_allowed','email_stopped')),
  record_id uuid,
  at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(at)),
  PRIMARY KEY (tenant_id,event_id),
  FOREIGN KEY (tenant_id,session_id) REFERENCES donor_sessions(tenant_id,session_id) ON DELETE RESTRICT
 )`;

// The one public fact: which organisation a portal address belongs to, while it is open.
const publicPortal=`CREATE FUNCTION public.wimblo_crm_donor_portal(p_slug text) RETURNS TABLE(tenant_id uuid,name text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   SELECT p.tenant_id,t.name FROM public.donor_portals p JOIN public.tenants t ON t.tenant_id=p.tenant_id AND t.status='active'
   WHERE p.public_slug=p_slug AND p.status='open'
    AND EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules m WHERE m.tenant_id=p.tenant_id AND m.module_key='fundraising' AND m.state='enabled')
  $fn$`;

// The person behind an address: exactly one current record holds it, and that record is a living, active person.
// Anything else, a second record or an organisation included, is nobody.
const donorParty=`CREATE FUNCTION public.wimblo_crm_donor_party(p_email text) RETURNS uuid LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   SELECT p.party_id FROM (
     SELECT array_agg(DISTINCT (public.wimblo_crm_party_group(c.party_id))[1]) AS ids FROM public.contact_points c
     WHERE c.tenant_id=public.wimblo_current_tenant() AND c.type='email' AND c.status='active' AND c.import_retired_at IS NULL
      AND lower(c.normalized_value)=p_email) found
   JOIN public.parties p ON p.tenant_id=public.wimblo_current_tenant() AND p.party_id=found.ids[1]
   JOIN public.people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
   WHERE cardinality(found.ids)=1 AND p.party_type='person' AND p.status='active' AND p.import_retired_at IS NULL AND NOT person.is_deceased
  $fn$`;

// The address proven by the session secret this transaction holds, or nothing.
const donorEmail=`CREATE FUNCTION public.wimblo_crm_donor_email() RETURNS text LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   SELECT s.email FROM public.donor_sessions s JOIN public.donor_portals p ON p.tenant_id=s.tenant_id AND p.status='open'
   WHERE s.tenant_id=public.wimblo_current_tenant() AND s.ended_at IS NULL AND s.expires_at>transaction_timestamp()
    AND coalesce(current_setting('wimblo.donor_session',true),'')<>''
    AND s.token_sha256=${sha("current_setting('wimblo.donor_session',true)")}
  $fn$`;

// The signed-in donor's own answer: a no for any email contact of their person, a yes only for the address they proved.
const donorProof=`CREATE FUNCTION public.wimblo_crm_donor_proof(contact uuid,decision text) RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   SELECT EXISTS(SELECT 1 FROM public.contact_points c WHERE c.tenant_id=public.wimblo_current_tenant() AND c.contact_id=contact AND c.type='email'
     AND (decision='withdraw' OR decision='grant' AND lower(c.normalized_value)=public.wimblo_crm_donor_email())
     AND (public.wimblo_crm_party_group(c.party_id))[1]=public.wimblo_crm_donor_party(public.wimblo_crm_donor_email()))
  $fn$`;

const start=`restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));`;
const sameTenant=`IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
   RAISE EXCEPTION 'Donor portal tenant mismatch' USING ERRCODE='42501';
  END IF;`;
const refuse=(message,constraint='donor_portal_conflict')=>`RAISE EXCEPTION '${message}' USING ERRCODE='23514',CONSTRAINT='${constraint}';`;
const open=`EXISTS(SELECT 1 FROM public.donor_portals p WHERE p.tenant_id=NEW.tenant_id AND p.status='open')`;
const guardFunction=(name,removal,body,declare='')=>`CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  ${start}${declare}
 BEGIN
  IF TG_OP NOT IN ('INSERT','UPDATE') THEN RAISE EXCEPTION '${removal}' USING ERRCODE='42501'; END IF;
  ${sameTenant}
  IF restoring AND TG_OP='INSERT' THEN RETURN NEW; END IF;
  ${body}
  RETURN NEW;
 END $fn$`;

const portalGuard=guardFunction('wimblo_crm_donor_portal_guard','The donor portal cannot be removed',`
  IF NEW.actor_identity_id IS DISTINCT FROM actor OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
    OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='fundraising' AND state='enabled' FOR SHARE) THEN
   RAISE EXCEPTION 'The donor portal requires administrator and module access' USING ERRCODE='42501';
  END IF;
  IF TG_OP='INSERT' THEN
   IF NEW.version<>1 THEN ${refuse('A new donor portal starts at version 1')} END IF;
  ELSIF (NEW.tenant_id,NEW.public_slug,NEW.created_at) IS DISTINCT FROM (OLD.tenant_id,OLD.public_slug,OLD.created_at) OR NEW.version<>OLD.version+1 THEN
   ${refuse('The donor portal has changed')}
  END IF;`,`
  actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;`);

// Every tenant write queues at the write gate, so the count cannot race.
const signInGuard=guardFunction('wimblo_crm_donor_sign_in_guard','Sign-in links are kept',`
  IF TG_OP='INSERT' THEN
   IF NOT ${open} OR NEW.used_at IS NOT NULL OR NEW.created_at IS DISTINCT FROM transaction_timestamp()
     OR NEW.expires_at IS DISTINCT FROM transaction_timestamp()+interval '15 minutes' THEN
    ${refuse('A sign-in link needs an open portal and lasts fifteen minutes')}
   END IF;
   IF (SELECT count(*) FILTER (WHERE s.created_at>NEW.created_at-interval '15 minutes')>=3 OR count(*)>=20
     FROM public.donor_sign_ins s WHERE s.tenant_id=NEW.tenant_id AND s.email=NEW.email AND s.created_at>NEW.created_at-interval '24 hours') THEN
    ${refuse('Too many sign-in links for this address','donor_link_limit')}
   END IF;
  ELSIF (to_jsonb(NEW)-'used_at') IS DISTINCT FROM (to_jsonb(OLD)-'used_at') OR OLD.used_at IS NOT NULL
    OR NEW.used_at IS DISTINCT FROM transaction_timestamp() OR OLD.expires_at<=transaction_timestamp() OR NOT ${open} THEN
   ${refuse('This sign-in link cannot be used')}
  END IF;`);

// A session comes only from the link this very transaction used.
const sessionGuard=guardFunction('wimblo_crm_donor_session_guard','Sessions are kept',`
  IF TG_OP='INSERT' THEN
   IF NEW.ended_at IS NOT NULL OR NEW.created_at IS DISTINCT FROM transaction_timestamp()
     OR NEW.expires_at IS DISTINCT FROM transaction_timestamp()+interval '1 hour'
     OR NOT EXISTS(SELECT 1 FROM public.donor_sign_ins s WHERE s.tenant_id=NEW.tenant_id AND s.link_id=NEW.link_id
       AND s.email=NEW.email AND s.used_at=transaction_timestamp()) THEN
    ${refuse('A session starts from a sign-in link')}
   END IF;
  ELSIF (to_jsonb(NEW)-'ended_at') IS DISTINCT FROM (to_jsonb(OLD)-'ended_at') OR OLD.ended_at IS NOT NULL
    OR NEW.ended_at IS DISTINCT FROM transaction_timestamp() THEN
   ${refuse('A session can only be ended')}
  END IF;`);

const eventGuard=guardFunction('wimblo_crm_donor_event_guard','Donor portal history is immutable',`
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Donor portal history is immutable' USING ERRCODE='42501'; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.donor_sessions s WHERE s.tenant_id=NEW.tenant_id AND s.session_id=NEW.session_id
    AND public.wimblo_crm_donor_email() IS NOT NULL AND s.token_sha256=${sha("current_setting('wimblo.donor_session',true)")}) THEN
   RAISE EXCEPTION 'A donor action requires the donor session' USING ERRCODE='42501';
  END IF;`);

const DECISION='public.wimblo_crm_marketing_guard()';
const HOLD='public.wimblo_crm_contact_hold_guard()';
const HOLD_CURRENT="IF NEW.held AND EXISTS(SELECT 1 FROM public.parties p";
const CONTACT="coalesce(to_jsonb(NEW)->>'contact_id',to_jsonb(NEW)->'result'->>'contactId')::uuid";
export const DONOR_PORTAL_PATCHES=Object.freeze([
 // A signed-in donor may say yes or no for their own address.
 [DECISION,"AND (NOT coalesce(public.wimblo_crm_customization_role(actor) IN ('owner','admin')",
  `AND NOT (coalesce(decision,'') IN ('grant','withdraw') AND public.wimblo_crm_donor_proof(${CONTACT},decision))
        AND (NOT coalesce(public.wimblo_crm_customization_role(actor) IN ('owner','admin')`],
 // Nobody else may record an answer as the donor's own.
 [DECISION,`OR coalesce(to_jsonb(NEW)->>'reason','')='${UNSUBSCRIBE_REASON}') THEN`,
  `OR coalesce(to_jsonb(NEW)->>'reason','') IN ('${UNSUBSCRIBE_REASON}','${DONOR_REASON}')) THEN`],
 // A hold is a member's act, so it cannot carry the words that mark an answer as the person's own.
 [HOLD,HOLD_CURRENT,`IF NEW.reason IN ('${UNSUBSCRIBE_REASON}','${DONOR_REASON}') THEN
      RAISE EXCEPTION 'These words are kept for the answer a person gives' USING ERRCODE='42501';
     END IF;
     ${HOLD_CURRENT}`]
].map(patch=>Object.freeze(patch)));

const protect=table=>[
 `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
 `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
 `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
 `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`
];
const guard=(name,table,fn)=>[
 `CREATE TRIGGER ${name} BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.${fn}()`,
 `CREATE TRIGGER ${name}_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.${fn}()`
];

export const donorPortalMigrations=migration=>[
 migration(101,'donor-portal',[
  driftCheck('the donor portal'),
  portals,signIns,sessions,events,
  `CREATE INDEX donor_sign_ins_recent ON donor_sign_ins(tenant_id,email,created_at)`,
  publicPortal,donorParty,donorEmail,donorProof,portalGuard,signInGuard,sessionGuard,eventGuard,
  ...TABLES.flatMap(protect),
  ...guard('donor_portal_guard','donor_portals','wimblo_crm_donor_portal_guard'),
  ...guard('donor_sign_in_guard','donor_sign_ins','wimblo_crm_donor_sign_in_guard'),
  ...guard('donor_session_guard','donor_sessions','wimblo_crm_donor_session_guard'),
  ...guard('donor_event_guard','donor_portal_events','wimblo_crm_donor_event_guard'),
  `REVOKE ALL ON FUNCTION public.wimblo_crm_donor_portal(text),public.wimblo_crm_donor_party(text),public.wimblo_crm_donor_email(),
    public.wimblo_crm_donor_proof(uuid,text),public.wimblo_crm_donor_portal_guard(),public.wimblo_crm_donor_sign_in_guard(),
    public.wimblo_crm_donor_session_guard(),public.wimblo_crm_donor_event_guard() FROM PUBLIC`,
  ...DONOR_PORTAL_PATCHES.map(([signature,before,after])=>patchFunction(signature,before,after)),
  repin(101)
 ])
];
