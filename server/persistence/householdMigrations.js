// Migration 97: households. A person is in at most one current household, counted across every record merged into them.
// Leaving ends the row; nothing is removed. Gifts are untouched: a household total is only ever read from its members' gifts.
import {driftCheck,patchFunction,repin} from './partyMergeMigrations.js';

const TEXT=column=>`${column} text NOT NULL CHECK (${column}=btrim(${column}) AND char_length(${column}) BETWEEN 1 AND 200 AND ${column} !~ '[[:cntrl:]]')`;
const PAYMENT_CHECK='OR public.wimblo_crm_import_payment_dependency(requested_party)';
const MODULES_CHECK="    blockers:=blockers||ARRAY(SELECT 'MODULE_NOT_READY:'";

// Each "before" text occurs exactly once in its function; patchFunction refuses anything else.
export const HOUSEHOLD_PATCHES=Object.freeze([
 // Household history keeps the import that created the person.
 ['public.wimblo_crm_import_assert_party_reversible(uuid,uuid)',PAYMENT_CHECK,`${PAYMENT_CHECK}
      OR EXISTS (SELECT 1 FROM public.crm_household_members WHERE tenant_id=requested_tenant AND party_id=requested_party)`],
 // Two different households cannot become one person's. The same household, or only one side in one, is fine.
 ['public.wimblo_crm_merge_review_v2(uuid,uuid)',MODULES_CHECK,`    IF EXISTS(SELECT 1 FROM public.crm_household_members s JOIN public.crm_household_members t
       ON t.tenant_id=s.tenant_id AND t.household_id<>s.household_id
      WHERE s.tenant_id=tenant AND s.party_id=ANY(source_group) AND s.left_at IS NULL
       AND t.party_id=ANY(target_group) AND t.left_at IS NULL) THEN blockers:=blockers||'HOUSEHOLD_CONFLICT'::text; END IF;
${MODULES_CHECK}`]
].map(patch=>Object.freeze(patch)));

const table=name=>[
 `ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY`,
 `ALTER TABLE ${name} FORCE ROW LEVEL SECURITY`,
 `CREATE POLICY ${name}_tenant_isolation ON ${name} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`
];
const triggers=name=>[
 `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${name} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
 `CREATE TRIGGER household_guard BEFORE INSERT OR UPDATE OR DELETE ON ${name} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_household_guard()`
];

export const householdMigrations=migration=>[
 migration(97,'crm-households',[
 driftCheck('households'),
 `CREATE TABLE crm_households(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    household_id uuid NOT NULL,
    ${TEXT('name')},
    ${TEXT('salutation')},
    version integer NOT NULL DEFAULT 1 CHECK (version>=1),
    created_by_identity_id uuid NOT NULL,
    updated_by_identity_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,household_id),
    FOREIGN KEY (tenant_id,created_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,updated_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
   )`,
 `CREATE TABLE crm_household_members(
    tenant_id uuid NOT NULL,
    membership_id uuid NOT NULL,
    household_id uuid NOT NULL,
    party_id uuid NOT NULL,
    joined_by_identity_id uuid NOT NULL,
    joined_at timestamptz NOT NULL DEFAULT now(),
    left_by_identity_id uuid,
    left_at timestamptz,
    PRIMARY KEY (tenant_id,membership_id),
    FOREIGN KEY (tenant_id,household_id) REFERENCES crm_households(tenant_id,household_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,party_id) REFERENCES parties(tenant_id,party_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,joined_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,left_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    CHECK ((left_at IS NULL)=(left_by_identity_id IS NULL) AND (left_at IS NULL OR left_at>=joined_at))
   )`,
 `CREATE UNIQUE INDEX crm_household_members_current ON crm_household_members(tenant_id,party_id) WHERE left_at IS NULL`,
 `CREATE INDEX crm_household_members_household ON crm_household_members(tenant_id,household_id) WHERE left_at IS NULL`,
 ...table('crm_households'),...table('crm_household_members'),
 `CREATE FUNCTION public.wimblo_crm_household_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
   BEGIN
    IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Household history is kept' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN RAISE EXCEPTION 'Household tenant mismatch' USING ERRCODE='42501'; END IF;
    -- A logical restore by the table owner writes the rows as they were.
    IF TG_OP='INSERT' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN NEW; END IF;
    IF coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin','staff') THEN
     RAISE EXCEPTION 'Household changes require active access' USING ERRCODE='42501';
    END IF;
    IF TG_TABLE_NAME='crm_households' THEN
     IF TG_OP='INSERT' AND (NEW.version<>1 OR NEW.created_by_identity_id<>actor OR NEW.updated_by_identity_id<>actor)
       OR TG_OP='UPDATE' AND (NEW.version<>OLD.version+1 OR NEW.updated_by_identity_id<>actor OR NEW.updated_at<OLD.updated_at
        OR (NEW.tenant_id,NEW.household_id,NEW.created_by_identity_id,NEW.created_at) IS DISTINCT FROM (OLD.tenant_id,OLD.household_id,OLD.created_by_identity_id,OLD.created_at)) THEN
      RAISE EXCEPTION 'Refresh the household' USING ERRCODE='23514',CONSTRAINT='crm_household_conflict';
     END IF;
     RETURN NEW;
    END IF;
    IF TG_OP='UPDATE' THEN
     IF OLD.left_at IS NOT NULL OR NEW.left_at IS NULL OR NEW.left_by_identity_id IS DISTINCT FROM actor
       OR (NEW.tenant_id,NEW.membership_id,NEW.household_id,NEW.party_id,NEW.joined_by_identity_id,NEW.joined_at)
        IS DISTINCT FROM (OLD.tenant_id,OLD.membership_id,OLD.household_id,OLD.party_id,OLD.joined_by_identity_id,OLD.joined_at) THEN
      RAISE EXCEPTION 'Household history can only be ended' USING ERRCODE='23514',CONSTRAINT='crm_household_conflict';
     END IF;
     RETURN NEW;
    END IF;
    IF NEW.left_at IS NOT NULL OR NEW.joined_by_identity_id<>actor
      OR NOT EXISTS(SELECT 1 FROM public.parties p WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id
       AND p.party_type='person' AND p.status='active' AND p.import_retired_at IS NULL)
      OR EXISTS(SELECT 1 FROM public.crm_household_members m WHERE m.tenant_id=NEW.tenant_id AND m.left_at IS NULL
       AND m.party_id=ANY(public.wimblo_crm_party_group(NEW.party_id))) THEN
     RAISE EXCEPTION 'This person cannot join a household' USING ERRCODE='23514',CONSTRAINT='crm_household_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
 `REVOKE ALL ON FUNCTION public.wimblo_crm_household_guard() FROM PUBLIC`,
 ...triggers('crm_households'),...triggers('crm_household_members'),
 ...HOUSEHOLD_PATCHES.map(([signature,before,after])=>patchFunction(signature,before,after)),
 repin(97)
 ])
];
