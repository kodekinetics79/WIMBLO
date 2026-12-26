// Migration 86: contact permissions and do-not-contact. The marketing history now also holds phone and postal
// answers, a hold covers a whole person including merged records, and the marketing guards refuse held people.
import {driftCheck,patchFunction,repin} from './partyMergeMigrations.js';

const CAMPAIGN='public.wimblo_crm_marketing_campaign_guard()';
const RUN='public.wimblo_crm_marketing_run_guard()';
const DECISION='public.wimblo_crm_marketing_guard()';
const SOURCE='public.wimblo_crm_marketing_source_guard()';
const REVERSAL='public.wimblo_crm_import_assert_party_reversible(uuid,uuid)';

const PRIOR='SELECT e.* INTO prior FROM public.marketing_contact_events e WHERE';
// A yes recorded while held would make the person reachable the moment the hold is lifted.
const HELD_YES=`IF NOT restoring AND NEW.action='grant' AND (public.wimblo_crm_party_group(NEW.party_id))[1] IN (SELECT public.wimblo_crm_held_parties()) THEN
     RAISE EXCEPTION 'This person is marked do not contact' USING ERRCODE='23514',CONSTRAINT='marketing_consent_conflict';
    END IF;

    ${PRIOR}`;
const PAYMENT_CHECK='OR public.wimblo_crm_import_payment_dependency(requested_party)';

const EMAIL_SHAPE="'^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'";
const LIVE_GRANT="AND d.action='grant' AND d.contact_version=c.version AND d.party_id=p.party_id";
const NOT_HELD=`${LIVE_GRANT}\n        AND p.party_id NOT IN (SELECT public.wimblo_crm_held_parties())`;

const MODULE_ON="NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='marketing' AND state='enabled' FOR SHARE)";
const ACCESS_BEFORE=`IF actor IS DISTINCT FROM NEW.actor_identity_id OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
       OR ${MODULE_ON} THEN`;
// Staff may only record a no. A yes or a no on one contact needs core alone; everything else still needs Marketing.
const ACCESS_AFTER=`IF actor IS DISTINCT FROM NEW.actor_identity_id OR NOT coalesce(public.wimblo_crm_customization_role(actor) IN ('owner','admin')
         OR public.wimblo_crm_customization_role(actor)='staff' AND decision='withdraw',false)
       OR coalesce(decision,'') NOT IN ('grant','withdraw') AND ${MODULE_ON} THEN`;

// Each "before" text occurs exactly once in its function at version 85; the PostgreSQL test proves it.
export const CONTACT_PERMISSION_PATCHES=Object.freeze([
 [CAMPAIGN,LIVE_GRANT,NOT_HELD],
 [RUN,LIVE_GRANT,NOT_HELD],
 [DECISION,'prior record; source record; active_email boolean;',`prior record; source record; active_email boolean;
    decision text:=CASE WHEN TG_LEVEL<>'ROW' THEN NULL WHEN TG_TABLE_NAME='marketing_contact_events' THEN to_jsonb(NEW)->>'action'
      WHEN to_jsonb(NEW)->'result' ? 'contactId' THEN to_jsonb(NEW)->'result'->>'action' END;`],
 [DECISION,ACCESS_BEFORE,ACCESS_AFTER],
 [DECISION,'SELECT c.version AS contact_version,','SELECT c.type,c.version AS contact_version,'],
 // One replacement: each patch must leave a function that compiles.
 [DECISION,`AND c.normalized_value ~ ${EMAIL_SHAPE}\n`,`AND (c.type<>'email' OR c.normalized_value ~ ${EMAIL_SHAPE})\n`],
 [DECISION,"AND c.type='email' AND (p.status<>'merged'","AND c.type IN ('email','phone','address') AND (p.status<>'merged'"],
 [DECISION,"(NEW.action='grant' AND NOT source.is_primary)","(NEW.action='grant' AND source.type='email' AND NOT source.is_primary)"],
 [DECISION,'Marketing decision requires active administrator access','Contact decision requires active access'],
 [DECISION,PRIOR,HELD_YES],
 [SOURCE,"IF OLD.type='email' OR NEW.type='email' THEN","IF OLD.type IN ('email','phone','address') OR NEW.type IN ('email','phone','address') THEN"],
 // A hold is history of its own, so an import that created the person can no longer be undone.
 [REVERSAL,PAYMENT_CHECK,`${PAYMENT_CHECK}
      OR EXISTS (SELECT 1 FROM public.party_contact_holds WHERE tenant_id=requested_tenant AND party_id=requested_party)`]
].map(patch=>Object.freeze(patch)));

export const contactPermissionMigrations=migration=>[
 migration(86,'crm-contact-permissions',[
 driftCheck('contact permissions'),
 `CREATE TABLE party_contact_holds(
    tenant_id uuid NOT NULL,
    party_id uuid NOT NULL,
    version integer NOT NULL CHECK (version>=1),
    held boolean NOT NULL,
    reason text NOT NULL CHECK (reason=btrim(reason) AND char_length(reason) BETWEEN 3 AND 500 AND reason !~ '[[:cntrl:]]'),
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,party_id,version),
    UNIQUE (tenant_id,request_id,party_id),
    FOREIGN KEY (tenant_id,party_id) REFERENCES parties(tenant_id,party_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
   )`,
 `ALTER TABLE party_contact_holds ENABLE ROW LEVEL SECURITY`,
 `ALTER TABLE party_contact_holds FORCE ROW LEVEL SECURITY`,
 `CREATE POLICY party_contact_holds_tenant_isolation ON party_contact_holds USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
 `CREATE FUNCTION public.wimblo_crm_contact_hold_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    actor_role text;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Contact hold history is immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Contact hold tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF TG_WHEN='BEFORE' THEN
     -- A logical archive may hold the rows in any order; the deferred check below proves the chain.
     IF current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN NEW; END IF;
     actor_role:=public.wimblo_crm_customization_role(actor);
     IF actor IS DISTINCT FROM NEW.actor_identity_id OR NOT coalesce(actor_role IN ('owner','admin') OR actor_role='staff' AND NEW.held,false) THEN
      RAISE EXCEPTION 'Contact hold requires active access' USING ERRCODE='42501';
     END IF;
     IF NEW.held AND EXISTS(SELECT 1 FROM public.parties p WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id AND p.status='merged') THEN
      RAISE EXCEPTION 'Use the current record' USING ERRCODE='23514',CONSTRAINT='party_contact_hold_conflict';
     END IF;
    END IF;
    IF (NEW.version=1 AND NOT NEW.held) OR (NEW.version>1 AND NOT EXISTS(SELECT 1 FROM public.party_contact_holds h
      WHERE h.tenant_id=NEW.tenant_id AND h.party_id=NEW.party_id AND h.version=NEW.version-1 AND h.held<>NEW.held)) THEN
     RAISE EXCEPTION 'Refresh the contact hold' USING ERRCODE='23514',CONSTRAINT='party_contact_hold_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
 `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON party_contact_holds FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
 `CREATE TRIGGER contact_hold_guard BEFORE INSERT OR UPDATE OR DELETE ON party_contact_holds FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_contact_hold_guard()`,
 `CREATE CONSTRAINT TRIGGER contact_hold_chain AFTER INSERT ON party_contact_holds DEFERRABLE INITIALLY DEFERRED
   FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_contact_hold_guard()`,
 // Every current record whose group holds anyone whose latest answer is a hold. It never returns NULL.
 // The latest row per person comes from one sorted pass: a self anti-join is quadratic on old table statistics.
 // Only a merged-away record needs its group looked up; everyone else is their own current record.
 `CREATE FUNCTION public.wimblo_crm_held_parties() RETURNS SETOF uuid LANGUAGE sql STABLE SET search_path=pg_catalog AS $fn$
   SELECT DISTINCT CASE WHEN l.party_id IN (SELECT m.source_party_id FROM public.crm_party_merges m WHERE m.tenant_id=public.wimblo_current_tenant())
     THEN (public.wimblo_crm_party_group(l.party_id))[1] ELSE l.party_id END FROM (
    SELECT DISTINCT ON (h.party_id) h.party_id,h.held FROM public.party_contact_holds h
    WHERE h.tenant_id=public.wimblo_current_tenant() ORDER BY h.party_id,h.version DESC) l
   WHERE l.held $fn$`,
 `REVOKE ALL ON FUNCTION public.wimblo_crm_contact_hold_guard(), public.wimblo_crm_held_parties() FROM PUBLIC`,
 ...CONTACT_PERMISSION_PATCHES.map(([signature,before,after])=>patchFunction(signature,before,after)),
 repin(86)
 ])
];
