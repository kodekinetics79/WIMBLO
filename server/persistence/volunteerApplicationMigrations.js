// Volunteer applications (109): a public "apply to volunteer" page, and what members of the public sent through it. The
// public request has no signed-in person and no CRM record is made for it. Staff approve it onto a person they choose or
// create, or decline it, which removes what the applicant wrote.
// To renumber: change VERSION here and the version-pinned tests.
import {line} from './onlineGivingMigrations.js';
import {driftCheck,patchFunction,repin} from './partyMergeMigrations.js';

const VERSION=109;
const TABLES=['volunteer_application_pages','volunteer_applications'];
const PAYMENT_CHECK='OR public.wimblo_crm_import_payment_dependency(requested_party)';
export const VOLUNTEER_PATCHES=Object.freeze([['public.wimblo_crm_import_assert_party_reversible(uuid,uuid)',PAYMENT_CHECK,`${PAYMENT_CHECK}
      OR EXISTS (SELECT 1 FROM public.volunteer_applications WHERE tenant_id=requested_tenant AND party_id=requested_party)`]]);

const pages=`CREATE TABLE volunteer_application_pages(
  tenant_id uuid NOT NULL,
  public_slug text NOT NULL CHECK (public_slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(public_slug) BETWEEN 8 AND 80),
  status text NOT NULL CHECK (status IN ('open','closed')),
  daily_limit integer NOT NULL DEFAULT 100 CHECK (daily_limit BETWEEN 1 AND 10000),
  version integer NOT NULL DEFAULT 1 CHECK (version>=1),
  actor_identity_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(created_at)),
  updated_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(updated_at)),
  PRIMARY KEY (tenant_id),
  UNIQUE (public_slug),
  FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
 )`;

// new: waiting for staff. approved: linked to a person; an owner or administrator may later remove what was sent.
// declined: only the fact that someone applied and was declined is left. The checks below hold that nothing the applicant
// wrote remains in a declined or removed row.
const applications=`CREATE TABLE volunteer_applications(
  tenant_id uuid NOT NULL,
  application_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('new','approved','declined')),
  first_name text ${line('first_name',1,80)},
  last_name text ${line('last_name',1,100)},
  email text ${line('email',3,254)} CHECK (email=lower(email) AND email ~ '^[^[:space:]@]+@[^[:space:]@]+$'),
  phone text ${line('phone',6,40)},
  message text CHECK (char_length(message) BETWEEN 1 AND 1000),
  created_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(created_at)),
  consented_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(consented_at)),
  party_id uuid,
  decided_by_identity_id uuid,
  decided_at timestamptz CHECK (isfinite(decided_at)),
  PRIMARY KEY (tenant_id,application_id),
  CHECK (CASE status WHEN 'new' THEN num_nulls(first_name,last_name,email)=0 WHEN 'declined' THEN num_nulls(first_name,last_name,email)=3
   ELSE num_nulls(first_name,last_name,email) IN (0,3) END),
  CHECK (first_name IS NOT NULL OR (phone IS NULL AND message IS NULL)),
  CHECK ((status='approved')=(party_id IS NOT NULL)),
  CHECK (num_nulls(decided_by_identity_id,decided_at)=CASE WHEN status='new' THEN 2 ELSE 0 END),
  FOREIGN KEY (tenant_id) REFERENCES volunteer_application_pages(tenant_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,party_id) REFERENCES parties(tenant_id,party_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,decided_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
 )`;

// The one public fact: which organisation an application address belongs to, while it is open.
const publicPage=`CREATE FUNCTION public.wimblo_crm_volunteer_page(p_slug text) RETURNS TABLE(tenant_id uuid,name text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   SELECT p.tenant_id,t.name FROM public.volunteer_application_pages p JOIN public.tenants t ON t.tenant_id=p.tenant_id AND t.status='active'
   WHERE p.public_slug=p_slug AND p.status='open'
    AND EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules m WHERE m.tenant_id=p.tenant_id AND m.module_key='volunteer' AND m.state='enabled')
  $fn$`;

const start=`actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
  restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));`;
const sameTenant=`IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
   RAISE EXCEPTION 'Volunteer application tenant mismatch' USING ERRCODE='42501';
  END IF;`;
const moduleOn=`EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='volunteer' AND state='enabled' FOR SHARE)`;
const refuse=(message,constraint='volunteer_apply_conflict')=>`RAISE EXCEPTION '${message}' USING ERRCODE='23514',CONSTRAINT='${constraint}';`;

const pageGuard=`CREATE FUNCTION public.wimblo_crm_volunteer_page_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  ${start}
 BEGIN
  IF TG_OP NOT IN ('INSERT','UPDATE') THEN RAISE EXCEPTION 'A volunteer application page cannot be removed' USING ERRCODE='42501'; END IF;
  ${sameTenant}
  IF restoring AND TG_OP='INSERT' THEN RETURN NEW; END IF;
  IF NEW.actor_identity_id IS DISTINCT FROM actor OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
    OR NOT ${moduleOn} THEN
   RAISE EXCEPTION 'A volunteer application page requires administrator and module access' USING ERRCODE='42501';
  END IF;
  IF TG_OP='INSERT' THEN
   IF NEW.version<>1 THEN ${refuse('A new application page starts at version 1')} END IF;
  ELSIF (NEW.tenant_id,NEW.created_at) IS DISTINCT FROM (OLD.tenant_id,OLD.created_at)
    OR NEW.version<>OLD.version+1 THEN
   ${refuse('The application page has changed')}
  END IF;
  RETURN NEW;
 END $fn$`;

// Every tenant write queues at wimblo_crm_write_gate(), so the counts cannot race. The daily limit counts what arrived in
// the last day and is still waiting, so deciding makes room. It is checked before the per-address limit, so a full day
// answers every address alike; an address keeps at most three waiting and the next one is dropped with the same reply.
// What remains: someone who knows an address can take its three places, and a caller able to fill the day's limit could
// infer that an address already has three waiting, because a dropped one takes no room.
const applicationGuard=`CREATE FUNCTION public.wimblo_crm_volunteer_application_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
 DECLARE
  ${start}
  page record;
 BEGIN
  IF TG_OP NOT IN ('INSERT','UPDATE') THEN RAISE EXCEPTION 'Volunteer applications cannot be removed' USING ERRCODE='42501'; END IF;
  ${sameTenant}
  IF restoring AND TG_OP='INSERT' THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' THEN
   IF NOT public.wimblo_crm_connection_enabled() OR NOT ${moduleOn} THEN
    RAISE EXCEPTION 'Volunteer applications are not available' USING ERRCODE='42501';
   END IF;
   SELECT p.* INTO page FROM public.volunteer_application_pages p WHERE p.tenant_id=NEW.tenant_id;
   IF page.status IS DISTINCT FROM 'open' OR NEW.status<>'new'
     OR NEW.created_at IS DISTINCT FROM transaction_timestamp() OR NEW.consented_at IS DISTINCT FROM transaction_timestamp() THEN
    ${refuse('An application requires an open page')}
   END IF;
   IF (SELECT count(*) FROM public.volunteer_applications a WHERE a.tenant_id=NEW.tenant_id AND a.status='new'
     AND a.created_at>NEW.created_at-interval '24 hours')>=page.daily_limit THEN
    ${refuse('The page has reached its daily limit','volunteer_apply_daily_limit')}
   END IF;
   IF (SELECT count(*) FROM public.volunteer_applications a WHERE a.tenant_id=NEW.tenant_id AND a.status='new' AND a.email=NEW.email)>=3 THEN
    RETURN NULL;
   END IF;
   RETURN NEW;
  END IF;

  -- The one change to a decided application: removing what an approved applicant sent.
  IF OLD.status='approved' THEN
   IF coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin') OR NOT ${moduleOn} THEN
    RAISE EXCEPTION 'Removing applicant details requires administrator and module access' USING ERRCODE='42501';
   END IF;
   IF OLD.email IS NULL OR num_nonnulls(NEW.first_name,NEW.last_name,NEW.email,NEW.phone,NEW.message)<>0
     OR (NEW.tenant_id,NEW.application_id,NEW.status,NEW.created_at,NEW.consented_at,NEW.party_id,NEW.decided_by_identity_id,NEW.decided_at)
      IS DISTINCT FROM (OLD.tenant_id,OLD.application_id,OLD.status,OLD.created_at,OLD.consented_at,OLD.party_id,OLD.decided_by_identity_id,OLD.decided_at) THEN
    ${refuse('The application was already decided')}
   END IF;
   RETURN NEW;
  END IF;
  IF NEW.decided_by_identity_id IS DISTINCT FROM actor OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin','staff')
    OR NOT ${moduleOn} THEN
   RAISE EXCEPTION 'Deciding an application requires staff and module access' USING ERRCODE='42501';
  END IF;
  IF OLD.status<>'new' OR NEW.status NOT IN ('approved','declined')
    OR (NEW.tenant_id,NEW.application_id,NEW.created_at,NEW.consented_at) IS DISTINCT FROM (OLD.tenant_id,OLD.application_id,OLD.created_at,OLD.consented_at)
    OR NEW.decided_at IS DISTINCT FROM transaction_timestamp()
    OR (NEW.status='approved' AND (NEW.first_name,NEW.last_name,NEW.email,NEW.phone,NEW.message) IS DISTINCT FROM (OLD.first_name,OLD.last_name,OLD.email,OLD.phone,OLD.message)) THEN
   ${refuse('The application was already decided')}
  END IF;
  IF NEW.status='approved' THEN
   PERFORM 1 FROM public.parties p JOIN public.people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
   WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id AND p.party_type='person' AND p.status='active'
    AND p.import_retired_at IS NULL AND NOT person.is_deceased
   FOR SHARE OF p,person;
   IF NOT FOUND THEN ${refuse('Approval requires an active person')} END IF;
  END IF;
  RETURN NEW;
 END $fn$`;

const protect=table=>[
 `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
 `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
 `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
 `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`
];

export const volunteerApplicationMigrations=migration=>[
 migration(VERSION,'crm-volunteer-applications',[
  driftCheck('volunteer applications'),
  pages,applications,
  `CREATE INDEX volunteer_applications_waiting ON volunteer_applications(tenant_id,email) WHERE status='new'`,
  `CREATE INDEX volunteer_applications_listed ON volunteer_applications(tenant_id,status,created_at,application_id)`,
  publicPage,pageGuard,applicationGuard,
  ...TABLES.flatMap(protect),
  `CREATE TRIGGER volunteer_page_guard BEFORE INSERT OR UPDATE OR DELETE ON volunteer_application_pages FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_volunteer_page_guard()`,
  `CREATE TRIGGER volunteer_application_guard BEFORE INSERT OR UPDATE OR DELETE ON volunteer_applications FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_volunteer_application_guard()`,
  ...['wimblo_crm_volunteer_page(text)','wimblo_crm_volunteer_page_guard()','wimblo_crm_volunteer_application_guard()']
   .map(signature=>`REVOKE ALL ON FUNCTION public.${signature} FROM PUBLIC`),
  // Reversing an import must not retire a person an approved application is linked to.
  ...VOLUNTEER_PATCHES.map(patch=>patchFunction(...patch)),
  repin(VERSION)
 ])
];
