// Explicit, ordered, forward-only PostgreSQL migrations.
//
// Rules this module enforces, in code, not by convention:
//   1. Versions are contiguous integers starting at 1. A gap is refused.
//   2. Every migration carries a checksum over its exact statements. If a
//      migration that has already been applied is edited, the next run refuses
//      to start rather than silently diverging.
//   3. Migrations are forward-only. There is no down path, by design: a
//      reversal is a new forward migration written and reviewed deliberately.
//   4. Nothing migrates implicitly. applyMigrations() has to be called on
//      purpose; a repository that finds an unmigrated or differently-versioned
//      database refuses to open rather than migrating it on connect.
//   5. Tenant isolation is part of the schema, not of the calling code:
//      tenant-scoped primary keys and constraints, plus forced row-level
//      security bound to the wimblo.tenant_id session setting.

import {membershipMigrations} from './membershipMigrations.js';
import {serviceMigrations,serviceTargetMigrations} from './serviceMigrations.js';
import {membershipGraceMigrations} from './membershipGraceMigrations.js';
import {paymentMigrations} from './paymentMigrations.js';
import {intelligenceMigrations} from './intelligenceMigrations.js';
import {fundraisingImportMigrations} from './fundraisingImportMigrations.js';
import {fundraisingReceiptMigrations} from './fundraisingReceiptMigrations.js';
import {partyMergeMigrations} from './partyMergeMigrations.js';
import {contactPermissionMigrations} from './contactPermissionMigrations.js';
import {paymentAfterPostingMigrations} from './paymentAfterPostingMigrations.js';
import {paymentOfflineMigrations} from './paymentOfflineMigrations.js';
import {eventTicketMigrations} from './eventTicketMigrations.js';
import {eventGiftMigrations} from './eventGiftMigrations.js';
import {onlineGivingMigrations} from './onlineGivingMigrations.js';
import {accountingExportMigrations} from './accountingExportMigrations.js';
import {householdMigrations} from './householdMigrations.js';
import {campaignSendMigrations} from './campaignSendMigrations.js';
import {importLimitMigrations} from './importLimitMigrations.js';
import {eventRegistrationMigrations} from './eventRegistrationMigrations.js';
import {donorPortalMigrations} from './donorPortalMigrations.js';
import {automationMigrations} from './automationMigrations.js';
import {customConnectionMigrations} from './customConnectionMigrations.js';
import {eventWaitlistCapacityMigrations} from './eventWaitlistCapacityMigrations.js';
import {grantSpendingMigrations} from './grantSpendingMigrations.js';
import {publicApiMigrations} from './publicApiMigrations.js';
import {volunteerApplicationMigrations} from './volunteerApplicationMigrations.js';
import {paypalGivingMigrations} from './paypalGivingMigrations.js';
import {ssoMigrations} from './ssoMigrations.js';
import {aiAssistantMigrations} from './aiAssistantMigrations.js';
import {textingMigrations} from './textingMigrations.js';
import {quickbooksMigrations} from './quickbooksMigrations.js';
import {opportunityGiftMigrations} from './opportunityGiftMigrations.js';
import {platformMigrations} from './platformMigrations.js';
import {functionControlMigrations} from './functionControlMigrations.js';
import {platformMemberMigrations} from './platformMemberMigrations.js';
import {PERSISTENCE_CODES,persistenceFail,sha256,canonicalJson} from './contract.js';

const migration=(version,name,statements)=>Object.freeze({version,name,statements:Object.freeze(statements.map(s=>s.trim())),checksum:sha256(canonicalJson([version,name,statements.map(s=>s.trim().replace(/\s+/g,' '))]))});

export const MIGRATION_LEDGER_TABLE='wimblo_schema_migrations';

// The ledger is itself an explicit statement, executed only inside
// applyMigrations(). Opening a connection never creates it.
export const MIGRATION_LEDGER_DDL=`CREATE TABLE IF NOT EXISTS ${MIGRATION_LEDGER_TABLE}(
 version integer PRIMARY KEY,
 name text NOT NULL,
 checksum char(64) NOT NULL,
 applied_at timestamptz NOT NULL DEFAULT now(),
 applied_by text NOT NULL DEFAULT current_user
)`;

const TENANT_TABLES=['tenants','records','users','settings','audit_entries','gift_ledger','gift_allocations','object_metadata'];

export const MIGRATIONS=Object.freeze([
 migration(1,'foundation-tenants-records-users-settings-audit',[
  `CREATE FUNCTION wimblo_current_tenant() RETURNS uuid LANGUAGE plpgsql STABLE AS $fn$
   DECLARE value text;
   BEGIN
    value := current_setting('wimblo.tenant_id', true);
    IF value IS NULL OR value = '' THEN
     RAISE EXCEPTION 'wimblo.tenant_id is not set; every statement must declare its tenant scope' USING ERRCODE = '42501';
    END IF;
    RETURN value::uuid;
   END
  $fn$`,
  `CREATE TABLE tenants(
    tenant_id uuid PRIMARY KEY,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
    residency_profile text NOT NULL,
    database_region text NOT NULL,
    storage_region text NOT NULL,
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','exited')),
    created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE records(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    collection text NOT NULL CHECK (collection ~ '^[a-z][A-Za-z0-9]{0,63}$'),
    record_id text NOT NULL CHECK (record_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
    seq bigint GENERATED ALWAYS AS IDENTITY,
    data text NOT NULL,
    search_text text NOT NULL,
    checksum char(64) NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, collection, record_id)
   )`,
  `CREATE INDEX records_tenant_collection_seq ON records(tenant_id, collection, seq)`,
  `CREATE TABLE users(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    user_id text NOT NULL,
    name text NOT NULL,
    email text NOT NULL CHECK (char_length(email) BETWEEN 3 AND 320),
    role text NOT NULL CHECK (role IN ('admin','staff','viewer')),
    password_hash text NOT NULL,
    active boolean NOT NULL DEFAULT true,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    PRIMARY KEY (tenant_id, user_id)
   )`,
  `CREATE UNIQUE INDEX users_tenant_email ON users(tenant_id, lower(email))`,
  `CREATE TABLE settings(
    tenant_id uuid PRIMARY KEY REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    data text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE audit_entries(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    audit_id bigint GENERATED ALWAYS AS IDENTITY,
    actor text NOT NULL,
    action text NOT NULL,
    collection text,
    record_id text,
    at timestamptz NOT NULL DEFAULT now(),
    details text NOT NULL DEFAULT '{}',
    PRIMARY KEY (tenant_id, audit_id)
   )`,
  `CREATE INDEX audit_entries_tenant_recent ON audit_entries(tenant_id, audit_id DESC)`,
  `CREATE FUNCTION wimblo_audit_append_only() RETURNS trigger LANGUAGE plpgsql AS $fn$
   BEGIN
    RAISE EXCEPTION 'Audit is append-only';
   END
  $fn$`,
  `CREATE TRIGGER audit_entries_no_update BEFORE UPDATE ON audit_entries FOR EACH ROW EXECUTE FUNCTION wimblo_audit_append_only()`,
  `CREATE TRIGGER audit_entries_no_delete BEFORE DELETE ON audit_entries FOR EACH ROW EXECUTE FUNCTION wimblo_audit_append_only()`
 ]),
 migration(2,'financial-ledger-projection-in-integer-cents',[
  `CREATE TABLE gift_ledger(
    tenant_id uuid NOT NULL,
    gift_id text NOT NULL,
    collection text NOT NULL DEFAULT 'gifts' CHECK (collection = 'gifts'),
    gift_date date NOT NULL,
    amount_cents bigint NOT NULL CHECK (amount_cents >= 0),
    status text NOT NULL CHECK (status IN ('Posted','Voided')),
    campaign_id text,
    constituent_id text,
    school_year text,
    PRIMARY KEY (tenant_id, gift_id),
    FOREIGN KEY (tenant_id, collection, gift_id) REFERENCES records(tenant_id, collection, record_id) ON DELETE CASCADE
   )`,
  `CREATE TABLE gift_allocations(
    tenant_id uuid NOT NULL,
    gift_id text NOT NULL,
    designation_id text NOT NULL,
    amount_cents bigint NOT NULL CHECK (amount_cents > 0),
    PRIMARY KEY (tenant_id, gift_id, designation_id),
    FOREIGN KEY (tenant_id, gift_id) REFERENCES gift_ledger(tenant_id, gift_id) ON DELETE CASCADE
   )`
 ]),
 // The search index is deliberately composite — (tenant_id, collection,
 // search_text gin_trgm_ops) via btree_gin — rather than a plain trigram index
 // on search_text alone. Reason, found by running the plan against a real
 // server rather than by assuming: under row-level security PostgreSQL will not
 // evaluate a non-leakproof qual before the security qual, and LIKE (~~) is not
 // leakproof. A trigram-only index is therefore never used by the application
 // role, whatever its size. The composite index still restricts the scan to one
 // tenant and collection through leakproof equality, so search cost is bounded
 // by the tenant's own rows instead of the whole table, and the trigram portion
 // is additionally usable by an administrative role for which RLS is not in
 // force. scripts/postgres-verify.mjs proves both halves of that statement.
 migration(3,'search-and-reporting-access-paths',[
  `CREATE EXTENSION IF NOT EXISTS pg_trgm`,
  `CREATE EXTENSION IF NOT EXISTS btree_gin`,
  `CREATE INDEX records_tenant_search_trgm ON records USING gin (tenant_id, collection, search_text gin_trgm_ops)`,
  `CREATE INDEX gift_ledger_reporting ON gift_ledger(tenant_id, status, gift_date) INCLUDE (amount_cents)`,
  `CREATE INDEX gift_ledger_campaign ON gift_ledger(tenant_id, campaign_id, gift_date)`,
  `CREATE INDEX gift_ledger_constituent ON gift_ledger(tenant_id, constituent_id, gift_date)`,
  `CREATE INDEX gift_allocations_designation ON gift_allocations(tenant_id, designation_id) INCLUDE (amount_cents)`
 ]),
 migration(4,'private-object-metadata-retention-and-custody',[
  `CREATE TABLE object_metadata(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    object_id text NOT NULL,
    revision integer NOT NULL CHECK (revision >= 1),
    object_key text NOT NULL,
    provider text NOT NULL CHECK (provider IN ('s3','memory')),
    bucket text NOT NULL,
    namespace text NOT NULL,
    region text NOT NULL,
    residency_profile text NOT NULL,
    custody text NOT NULL CHECK (custody IN ('provider-managed-key','customer-managed-key','application-managed-key')),
    content_type text NOT NULL,
    size_bytes bigint NOT NULL CHECK (size_bytes > 0),
    sha256 char(64) NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
    ciphertext_sha256 char(64) NOT NULL CHECK (ciphertext_sha256 ~ '^[a-f0-9]{64}$'),
    encryption_algorithm text NOT NULL,
    encryption_key_id text NOT NULL,
    provider_version text,
    state text NOT NULL CHECK (state IN ('staged','active','deletion_requested','deleted')),
    legal_hold boolean NOT NULL DEFAULT false,
    retain_until date,
    created_at timestamptz NOT NULL DEFAULT now(),
    state_changed_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    CHECK ((state = 'deleted') = (deleted_at IS NOT NULL)),
    PRIMARY KEY (tenant_id, object_id, revision)
   )`,
  `CREATE UNIQUE INDEX object_metadata_key ON object_metadata(tenant_id, object_key)`,
  `CREATE INDEX object_metadata_state ON object_metadata(tenant_id, state, retain_until)`
 ]),
 migration(5,'forced-row-level-tenant-isolation',
  TENANT_TABLES.flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`
  ])
 ),
 migration(6,'platform-identities-memberships-sessions-and-mfa',[
  `CREATE SCHEMA IF NOT EXISTS wimblo_platform`,
  `CREATE TABLE wimblo_platform.global_identities(
    identity_id uuid PRIMARY KEY,
    normalized_email text NOT NULL CHECK (normalized_email = lower(btrim(normalized_email)) AND char_length(normalized_email) BETWEEN 3 AND 320),
    display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 200),
    password_hash text NOT NULL,
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','closed')),
    security_version integer NOT NULL DEFAULT 1 CHECK (security_version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (normalized_email)
   )`,
  `CREATE TABLE wimblo_platform.memberships(
    membership_id uuid NOT NULL UNIQUE,
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    identity_id uuid NOT NULL REFERENCES wimblo_platform.global_identities(identity_id) ON DELETE RESTRICT,
    role text NOT NULL CHECK (role IN ('owner','admin','staff','viewer','helper')),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','revoked')),
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, identity_id)
   )`,
  `CREATE INDEX memberships_identity ON wimblo_platform.memberships(identity_id, status)`,
  `CREATE TABLE wimblo_platform.invitations(
    invitation_id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    token_hash char(64) NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
    normalized_email text NOT NULL CHECK (normalized_email = lower(btrim(normalized_email)) AND char_length(normalized_email) BETWEEN 3 AND 320),
    role text NOT NULL CHECK (role IN ('owner','admin','staff','viewer','helper')),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','consumed','revoked','expired')),
    created_by uuid NOT NULL REFERENCES wimblo_platform.global_identities(identity_id) ON DELETE RESTRICT,
    consumed_by uuid REFERENCES wimblo_platform.global_identities(identity_id) ON DELETE RESTRICT,
    expires_at timestamptz NOT NULL,
    consumed_at timestamptz,
    revoked_at timestamptz,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((status = 'consumed') = (consumed_at IS NOT NULL)),
    CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
   )`,
  `CREATE INDEX invitations_tenant_status ON wimblo_platform.invitations(tenant_id, status, expires_at)`,
  `CREATE TABLE wimblo_platform.opaque_sessions(
    token_hash char(64) PRIMARY KEY CHECK (token_hash ~ '^[a-f0-9]{64}$'),
    csrf_hash char(64) NOT NULL CHECK (csrf_hash ~ '^[a-f0-9]{64}$'),
    tenant_id uuid NOT NULL,
    identity_id uuid NOT NULL,
    membership_version integer NOT NULL CHECK (membership_version >= 1),
    security_version integer NOT NULL CHECK (security_version >= 1),
    mfa_verified_at timestamptz,
    recent_authenticated_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    FOREIGN KEY (tenant_id, identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE CASCADE
   )`,
  `CREATE INDEX opaque_sessions_identity ON wimblo_platform.opaque_sessions(identity_id, expires_at) WHERE revoked_at IS NULL`,
  `CREATE TABLE wimblo_platform.mfa_settings(
    identity_id uuid PRIMARY KEY REFERENCES wimblo_platform.global_identities(identity_id) ON DELETE CASCADE,
    state text NOT NULL CHECK (state IN ('required','enrolling','active','recovery_required','disabled')),
    secret_ciphertext text,
    enrolled_at timestamptz,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (state NOT IN ('active','recovery_required') OR enrolled_at IS NOT NULL)
   )`,
  `CREATE TABLE wimblo_platform.mfa_recovery_codes(
    identity_id uuid NOT NULL REFERENCES wimblo_platform.global_identities(identity_id) ON DELETE CASCADE,
    code_hash char(64) NOT NULL CHECK (code_hash ~ '^[a-f0-9]{64}$'),
    created_at timestamptz NOT NULL DEFAULT now(),
    used_at timestamptz,
    PRIMARY KEY (identity_id, code_hash)
   )`,
  `CREATE TABLE wimblo_platform.mfa_challenges(
    challenge_id uuid PRIMARY KEY,
    identity_id uuid NOT NULL REFERENCES wimblo_platform.global_identities(identity_id) ON DELETE CASCADE,
    purpose text NOT NULL CHECK (purpose IN ('enrollment','sign_in','recovery','step_up')),
    challenge_hash char(64) NOT NULL CHECK (challenge_hash ~ '^[a-f0-9]{64}$'),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 10),
    expires_at timestamptz NOT NULL,
    completed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX mfa_challenges_identity ON wimblo_platform.mfa_challenges(identity_id, expires_at) WHERE completed_at IS NULL`,
  `CREATE TABLE wimblo_platform.control_audit(
    audit_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant_id uuid REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    identity_id uuid REFERENCES wimblo_platform.global_identities(identity_id) ON DELETE RESTRICT,
    actor_identity_id uuid REFERENCES wimblo_platform.global_identities(identity_id) ON DELETE RESTRICT,
    action text NOT NULL CHECK (char_length(action) BETWEEN 1 AND 120),
    target_type text NOT NULL CHECK (char_length(target_type) BETWEEN 1 AND 80),
    target_id text NOT NULL CHECK (char_length(target_id) BETWEEN 1 AND 200),
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE FUNCTION wimblo_platform.control_audit_append_only() RETURNS trigger LANGUAGE plpgsql AS $fn$
   BEGIN
    RAISE EXCEPTION 'Control audit is append-only';
   END
  $fn$`,
  `CREATE TRIGGER control_audit_no_update BEFORE UPDATE ON wimblo_platform.control_audit FOR EACH ROW EXECUTE FUNCTION wimblo_platform.control_audit_append_only()`,
  `CREATE TRIGGER control_audit_no_delete BEFORE DELETE ON wimblo_platform.control_audit FOR EACH ROW EXECUTE FUNCTION wimblo_platform.control_audit_append_only()`
 ]),
 migration(7,'capability-catalog-and-tenant-modules',[
  `CREATE TABLE wimblo_platform.module_catalog(
    module_key text PRIMARY KEY CHECK (module_key ~ '^[a-z][a-z0-9_-]{1,63}$'),
    display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 120),
    contract_version integer NOT NULL CHECK (contract_version >= 1),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','deprecated','retired')),
    dependencies jsonb NOT NULL DEFAULT '[]'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  `INSERT INTO wimblo_platform.module_catalog(module_key,display_name,contract_version,dependencies) VALUES
    ('core','CRM Core',1,'[]'::jsonb),('sales','Sales',1,'["core"]'::jsonb),('marketing','Marketing',1,'["core"]'::jsonb),
    ('service','Service',1,'["core"]'::jsonb),('events','Events',1,'["core"]'::jsonb),('membership','Membership',1,'["core"]'::jsonb),
    ('fundraising','Fundraising',1,'["core","membership"]'::jsonb),('grants','Grants',1,'["core"]'::jsonb),('volunteer','Volunteer',1,'["core"]'::jsonb),
    ('payments','Payments',1,'["core"]'::jsonb),('intelligence','Intelligence',1,'["core"]'::jsonb)`,
  `CREATE TABLE wimblo_platform.tenant_modules(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    module_key text NOT NULL REFERENCES wimblo_platform.module_catalog(module_key) ON DELETE RESTRICT,
    state text NOT NULL CHECK (state IN ('disabled','enabled','suspended','retiring')),
    config jsonb NOT NULL DEFAULT '{}'::jsonb,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    enabled_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, module_key)
   )`,
  `CREATE TABLE wimblo_platform.module_events(
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    module_key text NOT NULL,
    event_type text NOT NULL CHECK (char_length(event_type) BETWEEN 1 AND 120),
    actor_identity_id uuid REFERENCES wimblo_platform.global_identities(identity_id) ON DELETE RESTRICT,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, event_id),
    FOREIGN KEY (tenant_id, module_key) REFERENCES wimblo_platform.tenant_modules(tenant_id, module_key) ON DELETE RESTRICT
   )`,
  `ALTER TABLE wimblo_platform.tenant_modules ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE wimblo_platform.tenant_modules FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY tenant_modules_tenant_isolation ON wimblo_platform.tenant_modules USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
  `ALTER TABLE wimblo_platform.module_events ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE wimblo_platform.module_events FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY module_events_tenant_isolation ON wimblo_platform.module_events USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`
 ]),
 migration(8,'durable-jobs-attempts-and-dead-letter-state',[
  `CREATE TABLE wimblo_platform.durable_jobs(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    job_id uuid NOT NULL,
    queue text NOT NULL CHECK (queue ~ '^[a-z][a-z0-9_-]{0,63}$'),
    kind text NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_.:-]{0,127}$'),
    idempotency_key text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 200),
    payload jsonb NOT NULL,
    state text NOT NULL DEFAULT 'ready' CHECK (state IN ('ready','leased','retry_wait','completed','dead_lettered','cancelled')),
    priority smallint NOT NULL DEFAULT 0 CHECK (priority BETWEEN -100 AND 100),
    available_at timestamptz NOT NULL DEFAULT now(),
    lease_owner text,
    lease_expires_at timestamptz,
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 25),
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz,
    PRIMARY KEY (tenant_id, job_id),
    UNIQUE (tenant_id, idempotency_key),
    CHECK ((state = 'leased') = (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL))
   )`,
  `CREATE INDEX durable_jobs_claim ON wimblo_platform.durable_jobs(queue, state, available_at, priority DESC)`,
  `CREATE TABLE wimblo_platform.durable_job_attempts(
    tenant_id uuid NOT NULL,
    job_id uuid NOT NULL,
    attempt integer NOT NULL CHECK (attempt >= 1),
    worker_id text NOT NULL,
    started_at timestamptz NOT NULL,
    finished_at timestamptz,
    outcome text CHECK (outcome IN ('completed','retry','dead_lettered','cancelled')),
    error_code text,
    error_detail text,
    PRIMARY KEY (tenant_id, job_id, attempt),
    FOREIGN KEY (tenant_id, job_id) REFERENCES wimblo_platform.durable_jobs(tenant_id, job_id) ON DELETE RESTRICT
   )`,
  `CREATE TABLE wimblo_platform.dead_letter_jobs(
    tenant_id uuid NOT NULL,
    job_id uuid NOT NULL,
    dead_lettered_at timestamptz NOT NULL DEFAULT now(),
    reason_code text NOT NULL,
    reason_detail text NOT NULL,
    reviewed_at timestamptz,
    reviewed_by uuid REFERENCES wimblo_platform.global_identities(identity_id) ON DELETE RESTRICT,
    resolution text,
    PRIMARY KEY (tenant_id, job_id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES wimblo_platform.durable_jobs(tenant_id, job_id) ON DELETE RESTRICT
   )`,
  `ALTER TABLE wimblo_platform.durable_jobs ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE wimblo_platform.durable_jobs FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY durable_jobs_tenant_isolation ON wimblo_platform.durable_jobs USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
  `ALTER TABLE wimblo_platform.durable_job_attempts ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE wimblo_platform.durable_job_attempts FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY durable_job_attempts_tenant_isolation ON wimblo_platform.durable_job_attempts USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
  `ALTER TABLE wimblo_platform.dead_letter_jobs ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE wimblo_platform.dead_letter_jobs FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY dead_letter_jobs_tenant_isolation ON wimblo_platform.dead_letter_jobs USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`
 ]),
 migration(9,'tenant-lifecycle-retention-and-versioning',[
  `ALTER TABLE tenants ADD COLUMN retention_until timestamptz`,
  `ALTER TABLE tenants ADD COLUMN deletion_scheduled_at timestamptz`,
  `ALTER TABLE tenants ADD COLUMN lifecycle_version integer NOT NULL DEFAULT 1 CHECK (lifecycle_version >= 1)`,
  `ALTER TABLE tenants ADD CONSTRAINT tenants_status_expand_check CHECK (status IN ('active','suspended','exited','export_pending','deletion_scheduled','legal_hold','closed')) NOT VALID`,
  `ALTER TABLE tenants VALIDATE CONSTRAINT tenants_status_expand_check`,
  `ALTER TABLE tenants DROP CONSTRAINT tenants_status_check`,
  `UPDATE tenants SET status = 'closed', lifecycle_version = lifecycle_version + 1 WHERE status = 'exited'`,
  `ALTER TABLE tenants DROP CONSTRAINT tenants_status_expand_check`,
  `ALTER TABLE tenants ADD CONSTRAINT tenants_status_check CHECK (status IN ('active','suspended','export_pending','deletion_scheduled','legal_hold','closed')) NOT VALID`,
  `ALTER TABLE tenants VALIDATE CONSTRAINT tenants_status_check`,
  `ALTER TABLE tenants ADD CONSTRAINT tenants_lifecycle_dates_check CHECK (status <> 'deletion_scheduled' OR deletion_scheduled_at IS NOT NULL) NOT VALID`,
  `ALTER TABLE tenants VALIDATE CONSTRAINT tenants_lifecycle_dates_check`,
  `CREATE FUNCTION wimblo_platform.tenant_state(requested_tenant uuid) RETURNS TABLE(tenant_id uuid,status text,lifecycle_version integer)
   LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
    SELECT t.tenant_id,t.status,t.lifecycle_version FROM public.tenants t WHERE t.tenant_id=requested_tenant
   $fn$`,
  `REVOKE ALL ON FUNCTION wimblo_platform.tenant_state(uuid) FROM PUBLIC`
 ]),
 migration(10,'durable-job-claim-access-paths',[
  `CREATE INDEX durable_jobs_due_claim_v2 ON wimblo_platform.durable_jobs(tenant_id, queue, available_at, priority DESC, created_at, job_id) WHERE state IN ('ready','retry_wait')`,
  `CREATE INDEX durable_jobs_expired_claim_v2 ON wimblo_platform.durable_jobs(tenant_id, queue, lease_expires_at, job_id) WHERE state = 'leased'`
 ]),
 migration(11,'worker-runnable-tenant-boundary',[
  `CREATE FUNCTION wimblo_platform.runnable_tenant_ids() RETURNS TABLE(tenant_id uuid)
   LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
    SELECT t.tenant_id FROM public.tenants t WHERE t.status='active' ORDER BY t.tenant_id
   $fn$`,
  `REVOKE ALL ON FUNCTION wimblo_platform.runnable_tenant_ids() FROM PUBLIC`
 ]),
 migration(12,'readiness-dead-letter-aggregate',[
  `CREATE FUNCTION wimblo_platform.dead_letter_count() RETURNS bigint
   LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, wimblo_platform AS $fn$
    SELECT count(*)::bigint FROM wimblo_platform.dead_letter_jobs
   $fn$`,
  `REVOKE ALL ON FUNCTION wimblo_platform.dead_letter_count() FROM PUBLIC`
 ]),
 migration(13,'canonical-party-person-organization-contact-relationships',[
  `CREATE TABLE parties(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    party_id uuid NOT NULL,
    party_type text NOT NULL CHECK (party_type IN ('person','organization')),
    display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 200),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive','merged')),
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, party_id)
   )`,
  `CREATE TABLE people(
    tenant_id uuid NOT NULL,
    party_id uuid NOT NULL,
    first_name text NOT NULL CHECK (char_length(first_name) BETWEEN 1 AND 120),
    middle_name text CHECK (char_length(middle_name) BETWEEN 1 AND 120),
    last_name text NOT NULL CHECK (char_length(last_name) BETWEEN 1 AND 160),
    preferred_name text CHECK (char_length(preferred_name) BETWEEN 1 AND 160),
    birth_date date,
    is_deceased boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, party_id),
    FOREIGN KEY (tenant_id, party_id) REFERENCES parties(tenant_id, party_id) ON DELETE CASCADE
   )`,
  `CREATE TABLE organizations(
    tenant_id uuid NOT NULL,
    party_id uuid NOT NULL,
    legal_name text NOT NULL CHECK (char_length(legal_name) BETWEEN 1 AND 240),
    domain text CHECK (char_length(domain) BETWEEN 1 AND 253),
    industry text CHECK (char_length(industry) BETWEEN 1 AND 120),
    employee_count integer CHECK (employee_count >= 0),
    founded_on date,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, party_id),
    FOREIGN KEY (tenant_id, party_id) REFERENCES parties(tenant_id, party_id) ON DELETE CASCADE
   )`,
  `CREATE FUNCTION wimblo_party_subtype_matches() RETURNS trigger LANGUAGE plpgsql AS $fn$
    DECLARE parent_type text;
    BEGIN
     SELECT party_type INTO parent_type FROM parties WHERE tenant_id=NEW.tenant_id AND party_id=NEW.party_id;
     IF parent_type IS NULL THEN
      RAISE EXCEPTION 'Party subtype has no parent party' USING ERRCODE='23503';
     END IF;
     IF TG_TABLE_NAME='people' AND parent_type <> 'person' THEN
      RAISE EXCEPTION 'Person subtype requires a person party' USING ERRCODE='23514';
     END IF;
     IF TG_TABLE_NAME='organizations' AND parent_type <> 'organization' THEN
      RAISE EXCEPTION 'Organization subtype requires an organization party' USING ERRCODE='23514';
     END IF;
     RETURN NEW;
    END
   $fn$`,
  `CREATE TRIGGER people_party_type_matches BEFORE INSERT ON people FOR EACH ROW EXECUTE FUNCTION wimblo_party_subtype_matches()`,
  `CREATE TRIGGER organizations_party_type_matches BEFORE INSERT ON organizations FOR EACH ROW EXECUTE FUNCTION wimblo_party_subtype_matches()`,
  `CREATE FUNCTION wimblo_party_type_immutable() RETURNS trigger LANGUAGE plpgsql AS $fn$
    BEGIN
     IF NEW.party_type <> OLD.party_type THEN
      RAISE EXCEPTION 'Party type is immutable' USING ERRCODE='23514';
     END IF;
     RETURN NEW;
    END
   $fn$`,
  `CREATE TRIGGER party_type_immutable BEFORE UPDATE OF party_type ON parties FOR EACH ROW EXECUTE FUNCTION wimblo_party_type_immutable()`,
  `CREATE TABLE contact_points(
    tenant_id uuid NOT NULL,
    contact_id uuid NOT NULL,
    party_id uuid NOT NULL,
    type text NOT NULL CHECK (type IN ('email','phone','address','website')),
    normalized_value text NOT NULL CHECK (char_length(normalized_value) BETWEEN 1 AND 320),
    display_value text NOT NULL CHECK (char_length(display_value) BETWEEN 1 AND 500),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','invalid','retired')),
    is_primary boolean NOT NULL DEFAULT false,
    verified_at timestamptz,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, contact_id),
    UNIQUE (tenant_id, type, normalized_value),
    FOREIGN KEY (tenant_id, party_id) REFERENCES parties(tenant_id, party_id) ON DELETE CASCADE
   )`,
  `CREATE TABLE relationships(
    tenant_id uuid NOT NULL,
    relationship_id uuid NOT NULL,
    from_party_id uuid NOT NULL,
    to_party_id uuid NOT NULL,
    type text NOT NULL CHECK (type IN ('employee','owner','member','parent','partner','other')),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','ended','merged')),
    effective_from date NOT NULL,
    effective_to date,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, relationship_id),
    FOREIGN KEY (tenant_id, from_party_id) REFERENCES parties(tenant_id, party_id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, to_party_id) REFERENCES parties(tenant_id, party_id) ON DELETE CASCADE,
    CHECK (from_party_id <> to_party_id),
    CHECK (effective_to IS NULL OR effective_to >= effective_from)
   )`,
  `CREATE TABLE party_events(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    event_id uuid NOT NULL,
    target_type text NOT NULL CHECK (target_type IN ('party','contact','relationship')),
    target_id uuid NOT NULL,
    action text NOT NULL CHECK (char_length(action) BETWEEN 1 AND 120),
    actor_identity_id uuid,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, event_id)
   )`,
  `CREATE FUNCTION wimblo_party_event_append_only() RETURNS trigger LANGUAGE plpgsql AS $fn$
    BEGIN
     RAISE EXCEPTION 'Party event history is append-only';
    END
   $fn$`,
  `CREATE TRIGGER party_event_no_update BEFORE UPDATE ON party_events FOR EACH ROW EXECUTE FUNCTION wimblo_party_event_append_only()`,
  `CREATE TRIGGER party_event_no_delete BEFORE DELETE ON party_events FOR EACH ROW EXECUTE FUNCTION wimblo_party_event_append_only()`,
  `CREATE INDEX parties_tenant_name ON parties(tenant_id, display_name, party_id)`,
  `CREATE INDEX contact_points_tenant_normalized ON contact_points(tenant_id, type, normalized_value)`,
  `CREATE INDEX contact_points_party ON contact_points(tenant_id, party_id, type, is_primary DESC)`,
  `CREATE INDEX relationships_from ON relationships(tenant_id, from_party_id, status)`,
  `CREATE INDEX relationships_to ON relationships(tenant_id, to_party_id, status)`,
  `CREATE INDEX party_events_target ON party_events(tenant_id, target_type, target_id, at DESC)`,
  ...['parties','people','organizations','contact_points','relationships','party_events'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`
  ])
 ]),
 migration(14,'production-crm-pipelines-leads-and-opportunities',[
  `CREATE TABLE pipelines(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    pipeline_id uuid NOT NULL,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
    is_default boolean NOT NULL DEFAULT false,
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','retired')),
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, pipeline_id)
   )`,
  `CREATE UNIQUE INDEX pipelines_one_default ON pipelines(tenant_id) WHERE is_default`,
  `CREATE TABLE pipeline_stages(
    tenant_id uuid NOT NULL,
    stage_id uuid NOT NULL,
    pipeline_id uuid NOT NULL,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 and 160),
    kind text NOT NULL CHECK (kind IN ('open','won','lost')),
    position integer NOT NULL CHECK (position BETWEEN 1 AND 100),
    probability integer NOT NULL CHECK (probability BETWEEN 0 AND 100),
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, stage_id),
    FOREIGN KEY (tenant_id, pipeline_id) REFERENCES pipelines(tenant_id, pipeline_id) ON DELETE CASCADE,
    UNIQUE (tenant_id, pipeline_id, position),
    UNIQUE (tenant_id, pipeline_id, stage_id)
   )`,
  `CREATE INDEX pipeline_stages_view ON pipeline_stages(tenant_id, pipeline_id, position)`,
  `CREATE TABLE leads(
    tenant_id uuid NOT NULL,
    lead_id uuid NOT NULL,
    party_id uuid NOT NULL,
    pipeline_id uuid NOT NULL,
    stage_id uuid NOT NULL,
    source text NOT NULL CHECK (char_length(source) BETWEEN 1 AND 120),
    status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','working','qualified','converted','disqualified')),
    owner_identity_id uuid,
    expected_value_cents bigint NOT NULL CHECK (expected_value_cents >= 0 AND expected_value_cents <= 9007199254740991),
    currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    probability integer NOT NULL CHECK (probability BETWEEN 0 AND 100),
    expected_close_date date NOT NULL,
    converted_opportunity_id uuid,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((status = 'converted') = (converted_opportunity_id IS NOT NULL)),
    PRIMARY KEY (tenant_id, lead_id),
    FOREIGN KEY (tenant_id, party_id) REFERENCES parties(tenant_id, party_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, pipeline_id) REFERENCES pipelines(tenant_id, pipeline_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, pipeline_id, stage_id) REFERENCES pipeline_stages(tenant_id, pipeline_id, stage_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, owner_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT
   )`,
  `CREATE INDEX leads_qualification ON leads(tenant_id, status, probability, expected_value_cents)`,
  `CREATE TABLE opportunities(
    tenant_id uuid NOT NULL,
    opportunity_id uuid NOT NULL,
    party_id uuid NOT NULL,
    pipeline_id uuid NOT NULL,
    stage_id uuid NOT NULL,
    lead_id uuid,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
    amount_cents bigint NOT NULL CHECK (amount_cents >= 0 AND amount_cents <= 9007199254740991),
    currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    probability integer NOT NULL CHECK (probability BETWEEN 0 AND 100),
    expected_close_date date NOT NULL,
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','won','lost')),
    owner_identity_id uuid,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, opportunity_id),
    FOREIGN KEY (tenant_id, party_id) REFERENCES parties(tenant_id, party_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, pipeline_id) REFERENCES pipelines(tenant_id, pipeline_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, pipeline_id, stage_id) REFERENCES pipeline_stages(tenant_id, pipeline_id, stage_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, lead_id) REFERENCES leads(tenant_id, lead_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, owner_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT,
    UNIQUE (tenant_id, lead_id),
    UNIQUE (tenant_id, pipeline_id, opportunity_id)
   )`,
  `ALTER TABLE leads ADD CONSTRAINT leads_converted_opportunity_fk
    FOREIGN KEY (tenant_id, converted_opportunity_id) REFERENCES opportunities(tenant_id, opportunity_id) ON DELETE RESTRICT`,
  `CREATE INDEX opportunities_owner_status ON opportunities(tenant_id, owner_identity_id, status, expected_close_date)`,
  `CREATE INDEX opportunities_forecast ON opportunities(tenant_id, expected_close_date) INCLUDE (amount_cents, probability, currency)`,
  `CREATE TABLE opportunity_stage_events(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    event_id uuid NOT NULL,
    opportunity_id uuid NOT NULL,
    pipeline_id uuid NOT NULL,
    from_stage_id uuid,
    to_stage_id uuid,
    action text NOT NULL CHECK (char_length(action) BETWEEN 1 AND 120),
    actor_identity_id uuid,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, event_id),
    FOREIGN KEY (tenant_id, pipeline_id, opportunity_id) REFERENCES opportunities(tenant_id, pipeline_id, opportunity_id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, pipeline_id, from_stage_id) REFERENCES pipeline_stages(tenant_id, pipeline_id, stage_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, pipeline_id, to_stage_id) REFERENCES pipeline_stages(tenant_id, pipeline_id, stage_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT
   )`,
  `CREATE INDEX opportunity_stage_events_view ON opportunity_stage_events(tenant_id, opportunity_id, at DESC)`,
  `CREATE FUNCTION wimblo_opportunity_stage_event_append_only() RETURNS trigger LANGUAGE plpgsql AS $fn$
    BEGIN
     RAISE EXCEPTION 'Opportunity stage history is append-only';
    END
   $fn$`,
  `CREATE TRIGGER opportunity_stage_event_no_update BEFORE UPDATE ON opportunity_stage_events FOR EACH ROW EXECUTE FUNCTION wimblo_opportunity_stage_event_append_only()`,
  `CREATE TRIGGER opportunity_stage_event_no_delete BEFORE DELETE ON opportunity_stage_events FOR EACH ROW EXECUTE FUNCTION wimblo_opportunity_stage_event_append_only()`,
  ...['pipelines','pipeline_stages','leads','opportunities','opportunity_stage_events'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`
  ])
 ]),
 migration(15,'production-crm-work-and-timeline',[
  `CREATE TABLE crm_subjects(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    subject_id uuid NOT NULL,
    subject_type text NOT NULL CHECK (subject_type IN ('party','lead','opportunity')),
    party_id uuid,
    lead_id uuid,
    opportunity_id uuid,
    owner_identity_id uuid,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, subject_id),
    CHECK ((subject_type='party' AND party_id IS NOT NULL AND lead_id IS NULL AND opportunity_id IS NULL)
      OR (subject_type='lead' AND party_id IS NULL AND lead_id IS NOT NULL AND opportunity_id IS NULL)
      OR (subject_type='opportunity' AND party_id IS NULL AND lead_id IS NULL AND opportunity_id IS NOT NULL)),
    FOREIGN KEY (tenant_id, party_id) REFERENCES parties(tenant_id, party_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, lead_id) REFERENCES leads(tenant_id, lead_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, opportunity_id) REFERENCES opportunities(tenant_id, opportunity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, owner_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT,
    UNIQUE (tenant_id, party_id),
    UNIQUE (tenant_id, lead_id),
    UNIQUE (tenant_id, opportunity_id)
   )`,
  `INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,party_id,created_at,updated_at)
   SELECT tenant_id,party_id,'party',party_id,created_at,updated_at FROM parties`,
  `INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,lead_id,owner_identity_id,created_at,updated_at)
   SELECT tenant_id,lead_id,'lead',lead_id,owner_identity_id,created_at,updated_at FROM leads`,
  `INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,opportunity_id,owner_identity_id,created_at,updated_at)
   SELECT tenant_id,opportunity_id,'opportunity',opportunity_id,owner_identity_id,created_at,updated_at FROM opportunities`,
  `CREATE FUNCTION wimblo_crm_subject_identity_immutable() RETURNS trigger LANGUAGE plpgsql AS $fn$
    BEGIN
     IF NEW.subject_type IS DISTINCT FROM OLD.subject_type OR NEW.party_id IS DISTINCT FROM OLD.party_id OR NEW.lead_id IS DISTINCT FROM OLD.lead_id OR NEW.opportunity_id IS DISTINCT FROM OLD.opportunity_id THEN
      RAISE EXCEPTION 'CRM subject identity is immutable' USING ERRCODE='23514';
     END IF;
     RETURN NEW;
    END
   $fn$`,
  `CREATE TRIGGER crm_subject_identity_immutable BEFORE UPDATE OF subject_type,party_id,lead_id,opportunity_id ON crm_subjects FOR EACH ROW EXECUTE FUNCTION wimblo_crm_subject_identity_immutable()`,
  `CREATE TABLE crm_activities(
    tenant_id uuid NOT NULL,
    activity_id uuid NOT NULL,
    subject_id uuid NOT NULL,
    activity_type text NOT NULL CHECK (activity_type IN ('call','meeting','email','message','other')),
    summary text NOT NULL CHECK (char_length(summary) BETWEEN 1 AND 500),
    outcome text CHECK (outcome IS NULL OR char_length(outcome) BETWEEN 1 AND 2000),
    actor_identity_id uuid NOT NULL,
    occurred_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, activity_id),
    FOREIGN KEY (tenant_id, subject_id) REFERENCES crm_subjects(tenant_id, subject_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT
   )`,
  `CREATE TABLE crm_tasks(
    tenant_id uuid NOT NULL,
    task_id uuid NOT NULL,
    subject_id uuid NOT NULL,
    title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 300),
    details text CHECK (details IS NULL OR char_length(details) BETWEEN 1 AND 4000),
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','completed','cancelled')),
    owner_identity_id uuid NOT NULL,
    due_at timestamptz,
    reminder_at timestamptz,
    completed_at timestamptz,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, task_id),
    CHECK ((status = 'completed') = (completed_at IS NOT NULL)),
    FOREIGN KEY (tenant_id, subject_id) REFERENCES crm_subjects(tenant_id, subject_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, owner_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT,
    UNIQUE (tenant_id, subject_id, task_id)
   )`,
  `CREATE TABLE crm_task_events(
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    task_id uuid NOT NULL,
    subject_id uuid NOT NULL,
    action text NOT NULL CHECK (action IN ('created','updated','completed','reopened','cancelled')),
    actor_identity_id uuid NOT NULL,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    occurred_at timestamptz NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, event_id),
    FOREIGN KEY (tenant_id, subject_id, task_id) REFERENCES crm_tasks(tenant_id, subject_id, task_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT
   )`,
  `CREATE TABLE crm_notes(
    tenant_id uuid NOT NULL,
    note_id uuid NOT NULL,
    subject_id uuid NOT NULL,
    title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 300),
    current_revision integer NOT NULL DEFAULT 1 CHECK (current_revision >= 1),
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, note_id),
    FOREIGN KEY (tenant_id, subject_id) REFERENCES crm_subjects(tenant_id, subject_id) ON DELETE RESTRICT,
    UNIQUE (tenant_id, subject_id, note_id)
   )`,
  `CREATE TABLE crm_note_revisions(
    tenant_id uuid NOT NULL,
    note_id uuid NOT NULL,
    revision integer NOT NULL CHECK (revision >= 1),
    subject_id uuid NOT NULL,
    body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 10000),
    actor_identity_id uuid NOT NULL,
    occurred_at timestamptz NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, note_id, revision),
    FOREIGN KEY (tenant_id, subject_id, note_id) REFERENCES crm_notes(tenant_id, subject_id, note_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT
   )`,
  `CREATE TABLE crm_attachment_links(
    tenant_id uuid NOT NULL,
    link_id uuid NOT NULL,
    subject_id uuid NOT NULL,
    object_id text NOT NULL,
    object_revision integer NOT NULL CHECK (object_revision >= 1),
    file_name text NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 255),
    content_type text NOT NULL CHECK (char_length(content_type) BETWEEN 1 AND 200),
    size_bytes bigint NOT NULL CHECK (size_bytes > 0),
    actor_identity_id uuid NOT NULL,
    occurred_at timestamptz NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, link_id),
    FOREIGN KEY (tenant_id, subject_id) REFERENCES crm_subjects(tenant_id, subject_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, object_id, object_revision) REFERENCES object_metadata(tenant_id, object_id, revision) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT,
    UNIQUE (tenant_id, subject_id, object_id, object_revision)
   )`,
  `CREATE TABLE crm_ownership_events(
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    subject_id uuid NOT NULL,
    from_owner_identity_id uuid,
    to_owner_identity_id uuid,
    actor_identity_id uuid NOT NULL,
    occurred_at timestamptz NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, event_id),
    CHECK (from_owner_identity_id IS DISTINCT FROM to_owner_identity_id),
    FOREIGN KEY (tenant_id, subject_id) REFERENCES crm_subjects(tenant_id, subject_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, from_owner_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, to_owner_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT
   )`,
  `CREATE INDEX crm_subjects_type ON crm_subjects(tenant_id, subject_type, subject_id)`,
  `CREATE INDEX crm_activities_timeline ON crm_activities(tenant_id, subject_id, occurred_at DESC, activity_id DESC)`,
  `CREATE INDEX crm_tasks_worklist ON crm_tasks(tenant_id, owner_identity_id, status, due_at, task_id) WHERE status IN ('open','in_progress')`,
  `CREATE INDEX crm_task_events_timeline ON crm_task_events(tenant_id, subject_id, occurred_at DESC, event_id DESC)`,
  `CREATE INDEX crm_note_revisions_timeline ON crm_note_revisions(tenant_id, subject_id, occurred_at DESC, note_id DESC, revision DESC)`,
  `CREATE INDEX crm_attachment_links_timeline ON crm_attachment_links(tenant_id, subject_id, occurred_at DESC, link_id DESC)`,
  `CREATE INDEX crm_ownership_events_timeline ON crm_ownership_events(tenant_id, subject_id, occurred_at DESC, event_id DESC)`,
  `CREATE FUNCTION wimblo_crm_work_append_only() RETURNS trigger LANGUAGE plpgsql AS $fn$
    BEGIN RAISE EXCEPTION 'CRM work history is append-only'; END
   $fn$`,
  ...[
   ['crm_activities','crm_activity_append_only'],
   ['crm_task_events','crm_task_event_append_only'],
   ['crm_note_revisions','crm_note_revision_append_only'],
   ['crm_attachment_links','crm_attachment_link_append_only'],
   ['crm_ownership_events','crm_ownership_event_append_only']
  ].flatMap(([table,name])=>[
   `CREATE TRIGGER ${name}_update BEFORE UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION wimblo_crm_work_append_only()`,
   `CREATE TRIGGER ${name}_delete BEFORE DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION wimblo_crm_work_append_only()`
  ]),
  ...['crm_subjects','crm_activities','crm_tasks','crm_task_events','crm_notes','crm_note_revisions','crm_attachment_links','crm_ownership_events'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`
  ])
 ]),
 migration(16,'governed-crm-reporting-import-and-export',[
  `CREATE TABLE crm_saved_reports(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    report_id uuid NOT NULL,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
    kind text NOT NULL DEFAULT 'report' CHECK (kind IN ('view','report')),
    dataset text NOT NULL CHECK (dataset IN ('parties','leads','opportunities','tasks','activities')),
    definition jsonb NOT NULL,
    schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version = 1),
    state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','archived')),
    owner_identity_id uuid NOT NULL,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, report_id),
    CHECK (jsonb_typeof(definition)='object' AND octet_length(definition::text) <= 16384),
    FOREIGN KEY (tenant_id, owner_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT
   )`,
  `CREATE INDEX crm_saved_reports_active ON crm_saved_reports(tenant_id, updated_at DESC, report_id) WHERE state='active'`,
  `CREATE TABLE crm_import_batches(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    batch_id uuid NOT NULL,
    idempotency_key text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 200),
    source_system text NOT NULL CHECK (char_length(source_system) BETWEEN 1 AND 120),
    entity_type text NOT NULL CHECK (entity_type = 'people'),
    source_sha256 char(64) NOT NULL CHECK (source_sha256 ~ '^[a-f0-9]{64}$'),
    mapping_sha256 char(64) NOT NULL CHECK (mapping_sha256 ~ '^[a-f0-9]{64}$'),
    preview_sha256 char(64) NOT NULL CHECK (preview_sha256 ~ '^[a-f0-9]{64}$'),
    byte_count integer NOT NULL CHECK (byte_count BETWEEN 1 AND 1048576),
    row_count integer NOT NULL CHECK (row_count BETWEEN 0 AND 5000),
    valid_count integer NOT NULL CHECK (valid_count >= 0),
    invalid_count integer NOT NULL CHECK (invalid_count >= 0),
    inserted_count integer NOT NULL DEFAULT 0 CHECK (inserted_count >= 0),
    updated_count integer NOT NULL DEFAULT 0 CHECK (updated_count >= 0),
    unchanged_count integer NOT NULL DEFAULT 0 CHECK (unchanged_count >= 0),
    status text NOT NULL DEFAULT 'previewed' CHECK (status IN ('previewed','committed','expired')),
    actor_identity_id uuid NOT NULL,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    expires_at timestamptz NOT NULL,
    committed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, batch_id),
    UNIQUE (tenant_id, idempotency_key),
    CHECK (row_count = valid_count + invalid_count),
    CHECK ((status='previewed' AND committed_at IS NULL AND valid_count=inserted_count+updated_count+unchanged_count)
      OR (status='committed' AND committed_at IS NOT NULL AND invalid_count=0 AND row_count=inserted_count+updated_count+unchanged_count)
      OR (status='expired' AND committed_at IS NULL)),
    CHECK (expires_at > created_at),
    FOREIGN KEY (tenant_id, actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT
   )`,
  `CREATE INDEX crm_import_batches_status ON crm_import_batches(tenant_id, status, created_at DESC, batch_id)`,
  `CREATE TABLE crm_import_source_mappings(
    tenant_id uuid NOT NULL,
    source_system text NOT NULL CHECK (char_length(source_system) BETWEEN 1 AND 120),
    entity_type text NOT NULL CHECK (entity_type = 'people'),
    external_key text NOT NULL CHECK (char_length(external_key) BETWEEN 1 AND 300),
    target_subject_id uuid NOT NULL,
    source_row_hash char(64) NOT NULL CHECK (source_row_hash ~ '^[a-f0-9]{64}$'),
    target_version integer NOT NULL CHECK (target_version >= 1),
    last_batch_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, source_system, entity_type, external_key),
    FOREIGN KEY (tenant_id, target_subject_id) REFERENCES crm_subjects(tenant_id, subject_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, target_subject_id) REFERENCES people(tenant_id, party_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, last_batch_id) REFERENCES crm_import_batches(tenant_id, batch_id) ON DELETE RESTRICT
   )`,
  `CREATE INDEX crm_import_source_target ON crm_import_source_mappings(tenant_id, target_subject_id)`,
  `CREATE INDEX crm_import_source_batch ON crm_import_source_mappings(tenant_id, last_batch_id, external_key)`,
  `CREATE FUNCTION wimblo_crm_import_batch_committed_immutable() RETURNS trigger LANGUAGE plpgsql AS $fn$
    BEGIN
     IF OLD.status='committed' AND NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'Committed import batches are immutable' USING ERRCODE='23514'; END IF;
     RETURN NEW;
    END
   $fn$`,
  `CREATE TRIGGER crm_import_batch_committed_immutable BEFORE UPDATE ON crm_import_batches FOR EACH ROW EXECUTE FUNCTION wimblo_crm_import_batch_committed_immutable()`,
  ...['crm_saved_reports','crm_import_batches','crm_import_source_mappings'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`
  ])
  ]),
 migration(17,'tenant-bound-active-membership-predicate',[
  `CREATE FUNCTION wimblo_platform.active_membership(requested_tenant uuid,requested_identity uuid) RETURNS boolean
   LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, wimblo_platform AS $fn$
    SELECT requested_tenant = public.wimblo_current_tenant()
       AND EXISTS (
        SELECT 1 FROM wimblo_platform.memberships m
        WHERE m.tenant_id=requested_tenant AND m.identity_id=requested_identity AND m.status='active'
       )
   $fn$`,
  `REVOKE ALL ON FUNCTION wimblo_platform.active_membership(uuid,uuid) FROM PUBLIC`
 ]),
 migration(18,'durable-crm-task-reminder-history',[
  `ALTER TABLE crm_task_events ADD CONSTRAINT crm_task_events_action_expand_check CHECK (action IN ('created','updated','completed','reopened','cancelled','reminder_due')) NOT VALID`,
  `ALTER TABLE crm_task_events VALIDATE CONSTRAINT crm_task_events_action_expand_check`,
  `ALTER TABLE crm_task_events DROP CONSTRAINT crm_task_events_action_check`,
  `ALTER TABLE crm_task_events RENAME CONSTRAINT crm_task_events_action_expand_check TO crm_task_events_action_check`
 ]),
 // Migration 19: integrity guards found by the database audit. Written to be safe on a live database and on a
 // fresh install: nothing here rewrites a table, and the runner sets lock_timeout before the first statement.
 //
 //  * party_events is append-only by trigger, so a row that references a non-member actor can never be corrected
 //    afterwards. The actor FK is therefore added NOT VALID and is deliberately NOT validated here: it is enforced
 //    for every new row, legacy rows are left untouched, and a NULL actor stays legal (MATCH SIMPLE). Validate it
 //    later, out of band, with ALTER TABLE party_events VALIDATE CONSTRAINT party_events_actor_membership_fk once
 //    `SELECT 1 FROM party_events e WHERE e.actor_identity_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM
 //    wimblo_platform.memberships m WHERE m.tenant_id=e.tenant_id AND m.identity_id=e.actor_identity_id)` is empty.
 //  * Gift money gets an explicit currency. Existing rows are USD by construction (the legacy projection was
 //    single-currency), so the default is a metadata-only change and the CHECK validates safely after adding it.
 //    A composite gift->allocation currency FK is a follow-up once writers set currency on both tables.
 //  * The two unique indexes refuse duplicate data; they FAIL this migration (rolling it back) if a tenant already
 //    holds two active primary contacts of one type for a party, or two active relationships of the same type
 //    between the same ordered pair. Detect first with:
 //      SELECT tenant_id,party_id,type,count(*) FROM contact_points WHERE is_primary AND status='active' GROUP BY 1,2,3 HAVING count(*)>1;
 //      SELECT tenant_id,from_party_id,to_party_id,type,count(*) FROM relationships WHERE status='active' GROUP BY 1,2,3,4 HAVING count(*)>1;
 //    Nothing is auto-demoted or ended here: that would be a silent business-data change with no history event.
 //  * Two indexes are byte-for-byte duplicates of UNIQUE constraint indexes and only cost write amplification.
 //    pipeline_stages UNIQUE (tenant_id,pipeline_id,stage_id) is NOT touched: three-column FKs target it.
 //  * No trigram index on parties.display_name: under forced RLS the ILIKE '%term%' qual is not leakproof, so the
 //    trigram part is never an index condition for the application role (see migration 3), and the existing
 //    parties_tenant_name btree already bounds the scan to the tenant. It would add write cost for no gain.
 migration(19,'production-db-integrity-guards',[
  `ALTER TABLE party_events ADD CONSTRAINT party_events_actor_membership_fk FOREIGN KEY (tenant_id, actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT NOT VALID`,
  // The default only backfills existing rows; it is dropped straight away so a writer that forgets currency fails loudly instead of recording USD.
  `ALTER TABLE gift_ledger ADD COLUMN currency char(3) NOT NULL DEFAULT 'USD'`,
  `ALTER TABLE gift_ledger ALTER COLUMN currency DROP DEFAULT`,
  `ALTER TABLE gift_ledger ADD CONSTRAINT gift_ledger_currency_check CHECK (currency ~ '^[A-Z]{3}$') NOT VALID`,
  `ALTER TABLE gift_ledger VALIDATE CONSTRAINT gift_ledger_currency_check`,
  `ALTER TABLE gift_allocations ADD COLUMN currency char(3) NOT NULL DEFAULT 'USD'`,
  `ALTER TABLE gift_allocations ALTER COLUMN currency DROP DEFAULT`,
  `ALTER TABLE gift_allocations ADD CONSTRAINT gift_allocations_currency_check CHECK (currency ~ '^[A-Z]{3}$') NOT VALID`,
  `ALTER TABLE gift_allocations VALIDATE CONSTRAINT gift_allocations_currency_check`,
  // shortcut: plain CREATE UNIQUE INDEX blocks writes to the table while it builds (CONCURRENTLY cannot run inside the migration transaction). Fine while these CRM tables are small or new; build out of band before running this on a large live tenant.
  `CREATE UNIQUE INDEX contact_points_one_primary ON contact_points(tenant_id, party_id, type) WHERE is_primary AND status = 'active'`,
  `CREATE UNIQUE INDEX relationships_active_unique ON relationships(tenant_id, from_party_id, to_party_id, type) WHERE status = 'active'`,
  `DROP INDEX IF EXISTS contact_points_tenant_normalized`,
  `DROP INDEX IF EXISTS pipeline_stages_view`
 ]),
 // Migration 20: the owner-controlled path for object lifecycle. The tenant role cannot UPDATE state, legal_hold or
 // retain_until directly (roles.js), so every change to them goes through this function. The rules live here, in the
 // database, so no caller can skip them: nothing changes once deleted, retention only extends, and a revision under
 // hold or inside its retention window cannot enter deletion. NULL arguments mean "leave unchanged".
 migration(20,'object-lifecycle-owner-path',[
  `CREATE FUNCTION wimblo_platform.object_lifecycle_update(requested_tenant uuid,p_object_id text,p_revision integer,p_state text,p_provider_version text,p_legal_hold boolean,p_retain_until date,p_deleted_at timestamptz) RETURNS SETOF public.object_metadata
   LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
   DECLARE r public.object_metadata%ROWTYPE;
   BEGIN
    IF requested_tenant IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Tenant scope was missing or refused' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO r FROM public.object_metadata WHERE tenant_id = requested_tenant AND object_id = p_object_id AND revision = p_revision FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
    IF r.state = 'deleted' THEN RAISE EXCEPTION 'A deleted revision cannot change' USING ERRCODE = '23514'; END IF;
    IF p_retain_until IS NOT NULL AND r.retain_until IS NOT NULL AND p_retain_until < r.retain_until THEN
     RAISE EXCEPTION 'Retention can be extended but not shortened' USING ERRCODE = '23514';
    END IF;
    IF p_state IS NOT NULL AND p_state <> r.state THEN
     IF NOT ((r.state = 'staged' AND p_state = 'active') OR (r.state = 'active' AND p_state = 'deletion_requested') OR (r.state = 'deletion_requested' AND p_state = 'deleted')) THEN
      RAISE EXCEPTION 'Illegal object state transition % to %', r.state, p_state USING ERRCODE = '23514';
     END IF;
     IF p_state IN ('deletion_requested','deleted') AND (r.legal_hold OR r.retain_until > current_date) THEN
      RAISE EXCEPTION 'A revision under legal hold or inside its retention window cannot be deleted' USING ERRCODE = '23514';
     END IF;
    END IF;
    RETURN QUERY UPDATE public.object_metadata o SET
      state = COALESCE(p_state, o.state),
      state_changed_at = CASE WHEN p_state IS NOT NULL AND p_state <> o.state THEN now() ELSE o.state_changed_at END,
      provider_version = COALESCE(p_provider_version, o.provider_version),
      legal_hold = COALESCE(p_legal_hold, o.legal_hold),
      retain_until = COALESCE(p_retain_until, o.retain_until),
      deleted_at = COALESCE(p_deleted_at, o.deleted_at)
     WHERE o.tenant_id = requested_tenant AND o.object_id = p_object_id AND o.revision = p_revision RETURNING o.*;
   END
   $fn$`,
  `REVOKE ALL ON FUNCTION wimblo_platform.object_lifecycle_update(uuid,text,integer,text,text,boolean,date,timestamptz) FROM PUBLIC`
 ]),
 // Migration 21: hot-path indexes, each derived from a query the application really runs (file named above each index).
 // Every index leads with tenant_id: forced RLS adds tenant_id = wimblo_current_tenant() to every query.
 // These are plain CREATE INDEX statements (CONCURRENTLY cannot run inside the migration transaction), so each takes a
 // brief write lock on its table while it builds. That is fine at current volume; build large tenants out of band first.
 // Deliberately NOT added: trigram/GIN (ILIKE is not leakproof, so it is never an index condition under RLS), any index
 // for the durable job claim (durable_jobs_due_claim_v2 / durable_jobs_expired_claim_v2 already give a tenant+queue bounded
 // scan), timeline legs, relationships, parties by name, task worklist and saved reports (all already indexed), and FK
 // child indexes (no code path deletes a referenced CRM row, so a RESTRICT/CASCADE check never runs).
 // Date-range indexes cover an immutable column, so they never block HOT updates of the row.
 migration(21,'production-hot-path-indexes',[
  // crmRepository.js task:list keyset page: tenant + subject, newest first, cursor on (created_at, task_id).
  `CREATE INDEX crm_tasks_subject_recent ON crm_tasks(tenant_id, subject_id, created_at DESC, task_id DESC)`,
  // crmRepository.js note:list keyset page: tenant + subject, newest first, cursor on (created_at, note_id).
  `CREATE INDEX crm_notes_subject_recent ON crm_notes(tenant_id, subject_id, created_at DESC, note_id DESC)`,
  // crmRepository.js lead:list ordered by expected_close_date, lead_id (status is an optional filter) with offset paging.
  `CREATE INDEX leads_close_date ON leads(tenant_id, expected_close_date, lead_id)`,
  // crmReportingService.js dashboard/report dateRange count over parties.created_at for one tenant.
  `CREATE INDEX parties_created ON parties(tenant_id, created_at)`,
  // crmReportingService.js dashboard (default dataset) and report dateRange over opportunities.created_at for one tenant.
  `CREATE INDEX opportunities_created ON opportunities(tenant_id, created_at)`,
  // crmReportingService.js dashboard/report dateRange count over crm_activities.occurred_at across all subjects of a tenant.
  `CREATE INDEX crm_activities_occurred ON crm_activities(tenant_id, occurred_at)`
 ]),
 // Migration 22: fundraising pack v1 (docs/superpowers/plans/2026-12-11-fundraising-pack-v1.md). Expand-only: ten new
 // tenant tables, one widened CHECK on crm_saved_reports and one catalog row. Nothing existing is dropped or rewritten.
 //  * Why new tables: the legacy gift_ledger/gift_allocations projection has no pledges, receipts, counters, campaigns or
 //    event history and is still written by the legacy runtime, so it is not reused. Tenant-owned; kept as long as the tenant.
 //  * Every key and index leads with tenant_id; every table has forced RLS with the _tenant_isolation policy. RLS gives
 //    tenant isolation only: per-employee scope is enforced by the service.
 //  * Money is bigint minor units plus a currency that must equal the tenant base currency (FK to fundraising_settings).
 //  * Trigger functions are SECURITY INVOKER with a fixed search_path, so RLS applies to every read they make.
 //  * The allocation sum is a DEFERRABLE INITIALLY DEFERRED constraint trigger, so it fires at COMMIT. A COMMIT failure
 //    is reported by the pool as AMBIGUOUS_COMMIT, so a writer must run SET CONSTRAINTS ALL IMMEDIATE as the last
 //    statement of its transaction: the same SQLSTATE 23514 then surfaces inside the transaction as an INVALID error.
 //  * New tables are empty, so no NOT VALID/VALIDATE is used on them. The crm_saved_reports CHECK is widened with the
 //    expand pattern of migration 18 (the old list is a strict subset, so existing rows always satisfy the new one).
 //  * Deliberately unindexed foreign keys: designations/campaigns/memberships referenced by pledges and gifts (no code path
 //    deletes a referenced row, so a RESTRICT check never runs). Plain CREATE INDEX on empty tables takes no meaningful lock.
 migration(22,'fundraising-pack-v1',[
  `CREATE TABLE fundraising_settings(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    base_currency char(3) NOT NULL CHECK (base_currency ~ '^[A-Z]{3}$'),
    fiscal_year_start_month smallint NOT NULL DEFAULT 7 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
    acknowledgement_task_enabled boolean NOT NULL DEFAULT false,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id),
    UNIQUE (tenant_id, base_currency)
   )`,
  `CREATE TABLE fundraising_receipt_profiles(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    profile_version integer NOT NULL CHECK (profile_version >= 1),
    organization_name text NOT NULL CHECK (char_length(organization_name) BETWEEN 1 AND 250),
    address text NOT NULL CHECK (char_length(address) BETWEEN 1 AND 2000),
    tax_identifier text NOT NULL CHECK (char_length(tax_identifier) BETWEEN 1 AND 100),
    signature_label text NOT NULL CHECK (char_length(signature_label) BETWEEN 1 AND 250),
    custom_footer text CHECK (char_length(custom_footer) <= 4000),
    approved_by_identity_id uuid NOT NULL,
    approved_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, profile_version),
    FOREIGN KEY (tenant_id, approved_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT
   )`,
  `CREATE TABLE fundraising_receipt_counters(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    prefix text NOT NULL DEFAULT 'R-' CHECK (prefix ~ '^[A-Z0-9-]{1,10}$'),
    next_number bigint NOT NULL DEFAULT 1 CHECK (next_number >= 1 AND next_number <= 9007199254740991),
    PRIMARY KEY (tenant_id)
   )`,
  `CREATE TABLE fundraising_campaigns(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    campaign_id uuid NOT NULL,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 250),
    campaign_type text NOT NULL CHECK (campaign_type IN ('annual','capital','major_gifts','planned_giving','matching_gifts','peer_to_peer')),
    goal_cents bigint NOT NULL DEFAULT 0 CHECK (goal_cents >= 0 AND goal_cents <= 1000000000000),
    currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    start_date date,
    end_date date,
    status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','active','completed')),
    description text CHECK (char_length(description) <= 8000),
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, campaign_id),
    FOREIGN KEY (tenant_id, currency) REFERENCES fundraising_settings(tenant_id, base_currency) ON DELETE RESTRICT,
    CONSTRAINT fundraising_campaigns_dates_ordered CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date)
   )`,
  `CREATE TABLE fundraising_designations(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    designation_id uuid NOT NULL,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 250),
    department text CHECK (char_length(department) BETWEEN 1 AND 200),
    parent_designation_id uuid,
    account_code text CHECK (char_length(account_code) BETWEEN 1 AND 100),
    description text CHECK (char_length(description) <= 8000),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, designation_id),
    FOREIGN KEY (tenant_id, parent_designation_id) REFERENCES fundraising_designations(tenant_id, designation_id) ON DELETE RESTRICT,
    CONSTRAINT fundraising_designations_not_own_parent CHECK (parent_designation_id IS NULL OR parent_designation_id <> designation_id)
   )`,
  `CREATE TABLE fundraising_pledges(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    pledge_id uuid NOT NULL,
    party_id uuid NOT NULL,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 250),
    amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 1000000000000),
    currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    start_date date NOT NULL,
    installments integer NOT NULL CHECK (installments BETWEEN 1 AND 120),
    frequency text NOT NULL CHECK (frequency IN ('monthly','quarterly','annual')),
    designation_id uuid,
    campaign_id uuid,
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','cancelled')),
    notes text CHECK (char_length(notes) <= 8000),
    created_by_identity_id uuid NOT NULL,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, pledge_id),
    UNIQUE (tenant_id, pledge_id, party_id),
    FOREIGN KEY (tenant_id, party_id) REFERENCES parties(tenant_id, party_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, designation_id) REFERENCES fundraising_designations(tenant_id, designation_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, campaign_id) REFERENCES fundraising_campaigns(tenant_id, campaign_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, currency) REFERENCES fundraising_settings(tenant_id, base_currency) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, created_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT
   )`,
  `CREATE TABLE fundraising_gifts(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    gift_id uuid NOT NULL,
    party_id uuid NOT NULL,
    gift_date date NOT NULL,
    amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 1000000000000),
    currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    gift_type text NOT NULL CHECK (gift_type IN ('cash','in_kind','grant','fee_payment','employee_giving','sponsorship')),
    payment_method text NOT NULL CHECK (payment_method IN ('check','cash','credit_card','ach','payroll','in_kind')),
    gift_kind text NOT NULL DEFAULT 'one_time' CHECK (gift_kind IN ('one_time','recurring','pledge_payment','matching','planned')),
    status text NOT NULL DEFAULT 'posted' CHECK (status IN ('posted','voided','refunded')),
    status_reason text CHECK (char_length(status_reason) BETWEEN 1 AND 2000),
    status_changed_at timestamptz,
    refund_date date,
    campaign_id uuid,
    pledge_id uuid,
    external_ref text CHECK (char_length(external_ref) BETWEEN 1 AND 200),
    notes text CHECK (char_length(notes) <= 8000),
    acknowledged_on date,
    acknowledgement_channel text CHECK (acknowledgement_channel IN ('email','phone','meeting','post')),
    acknowledgement_notes text CHECK (char_length(acknowledgement_notes) <= 4000),
    idempotency_key text CHECK (char_length(idempotency_key) BETWEEN 1 AND 200),
    request_sha256 char(64) CHECK (request_sha256 ~ '^[a-f0-9]{64}$'),
    recorded_by_identity_id uuid NOT NULL,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, gift_id),
    UNIQUE (tenant_id, gift_id, currency),
    UNIQUE (tenant_id, idempotency_key),
    FOREIGN KEY (tenant_id, party_id) REFERENCES parties(tenant_id, party_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, campaign_id) REFERENCES fundraising_campaigns(tenant_id, campaign_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, pledge_id, party_id) REFERENCES fundraising_pledges(tenant_id, pledge_id, party_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, currency) REFERENCES fundraising_settings(tenant_id, base_currency) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, recorded_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT,
    CONSTRAINT fundraising_gifts_in_kind_matches_method CHECK ((gift_type = 'in_kind') = (payment_method = 'in_kind')),
    CONSTRAINT fundraising_gifts_refund_date_matches_status CHECK ((status = 'refunded') = (refund_date IS NOT NULL)),
    CONSTRAINT fundraising_gifts_reason_when_not_posted CHECK (status = 'posted' OR status_reason IS NOT NULL),
    CONSTRAINT fundraising_gifts_pledge_is_monetary CHECK (pledge_id IS NULL OR gift_type NOT IN ('in_kind','fee_payment')),
    CONSTRAINT fundraising_gifts_acknowledged_after_gift CHECK (acknowledged_on IS NULL OR acknowledged_on >= gift_date),
    CONSTRAINT fundraising_gifts_acknowledgement_complete CHECK (acknowledged_on IS NOT NULL OR (acknowledgement_channel IS NULL AND acknowledgement_notes IS NULL)),
    CONSTRAINT fundraising_gifts_refund_after_gift CHECK (refund_date IS NULL OR refund_date >= gift_date),
    CONSTRAINT fundraising_gifts_idempotency_pair CHECK ((idempotency_key IS NULL) = (request_sha256 IS NULL))
   )`,
  `CREATE TABLE fundraising_gift_allocations(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    gift_id uuid NOT NULL,
    designation_id uuid NOT NULL,
    amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 1000000000000),
    currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    PRIMARY KEY (tenant_id, gift_id, designation_id),
    FOREIGN KEY (tenant_id, gift_id, currency) REFERENCES fundraising_gifts(tenant_id, gift_id, currency) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, designation_id) REFERENCES fundraising_designations(tenant_id, designation_id) ON DELETE RESTRICT
   )`,
  `CREATE TABLE fundraising_receipts(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    receipt_id uuid NOT NULL,
    gift_id uuid NOT NULL,
    party_id uuid NOT NULL,
    status text NOT NULL DEFAULT 'prepared' CHECK (status IN ('prepared','issued','voided')),
    receipt_number text CHECK (char_length(receipt_number) BETWEEN 1 AND 40),
    profile_version integer NOT NULL,
    snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object' AND octet_length(snapshot::text) <= 1048576),
    snapshot_sha256 char(64) NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
    monetary_cents bigint NOT NULL CHECK (monetary_cents >= 0 AND monetary_cents <= 1000000000000),
    currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    issue_date date,
    issue_channel text CHECK (issue_channel IN ('print')),
    printed boolean NOT NULL DEFAULT false,
    hand_signed boolean NOT NULL DEFAULT false,
    prior_receipt_id uuid,
    reissue_reason text CHECK (char_length(reissue_reason) BETWEEN 1 AND 2000),
    void_reason text CHECK (char_length(void_reason) BETWEEN 1 AND 2000),
    prepared_by_identity_id uuid NOT NULL,
    issued_by_identity_id uuid,
    voided_by_identity_id uuid,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, receipt_id),
    UNIQUE (tenant_id, receipt_number),
    UNIQUE (tenant_id, receipt_id, gift_id),
    FOREIGN KEY (tenant_id, gift_id, currency) REFERENCES fundraising_gifts(tenant_id, gift_id, currency) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, party_id) REFERENCES parties(tenant_id, party_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, profile_version) REFERENCES fundraising_receipt_profiles(tenant_id, profile_version) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, prior_receipt_id, gift_id) REFERENCES fundraising_receipts(tenant_id, receipt_id, gift_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, prepared_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, issued_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, voided_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT,
    CONSTRAINT fundraising_receipts_number_matches_status CHECK ((status = 'prepared') = (receipt_number IS NULL)),
    CONSTRAINT fundraising_receipts_issued_is_printed_and_signed CHECK (status = 'prepared' OR (issue_channel = 'print' AND printed AND hand_signed AND issue_date IS NOT NULL AND issued_by_identity_id IS NOT NULL)),
    CONSTRAINT fundraising_receipts_void_reason_matches_status CHECK ((status = 'voided') = (void_reason IS NOT NULL)),
    CONSTRAINT fundraising_receipts_voided_by_matches_status CHECK ((status = 'voided') = (voided_by_identity_id IS NOT NULL)),
    CONSTRAINT fundraising_receipts_reissue_reason_matches_prior CHECK ((prior_receipt_id IS NULL) = (reissue_reason IS NULL)),
    CONSTRAINT fundraising_receipts_not_own_prior CHECK (prior_receipt_id IS NULL OR prior_receipt_id <> receipt_id)
   )`,
  `CREATE TABLE fundraising_events(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    event_id uuid NOT NULL,
    target_type text NOT NULL CHECK (target_type IN ('settings','campaign','designation','pledge','gift','receipt')),
    target_id uuid NOT NULL,
    action text NOT NULL CHECK (char_length(action) BETWEEN 1 AND 120),
    actor_identity_id uuid,
    details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object' AND octet_length(details::text) <= 262144),
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, event_id),
    FOREIGN KEY (tenant_id, actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT
   )`,
  // Indexes: each names the query it serves (fundraising plan sections 2, 3 and 5). All lead with tenant_id.
  // Donor giving history and donor summary (GET /gifts?partyId, /parties/:id/summary); also the party FK child check.
  `CREATE INDEX fundraising_gifts_party_date ON fundraising_gifts(tenant_id, party_id, gift_date DESC) INCLUDE (amount_cents, status, gift_type)`,
  // Date-range giving totals and the gifts report dataset; covering so a posted-total scan can be index-only.
  `CREATE INDEX fundraising_gifts_date ON fundraising_gifts(tenant_id, gift_date) INCLUDE (amount_cents, status, gift_type, campaign_id)`,
  // Campaign totals and GET /gifts?campaignId; also the campaign FK child check.
  `CREATE INDEX fundraising_gifts_campaign_date ON fundraising_gifts(tenant_id, campaign_id, gift_date) WHERE campaign_id IS NOT NULL`,
  // Pledge received total and schedule (linked gifts); also the pledge FK child check.
  `CREATE INDEX fundraising_gifts_pledge ON fundraising_gifts(tenant_id, pledge_id) WHERE pledge_id IS NOT NULL`,
  // Legacy rule: a non-empty external reference is unique per tenant, even on voided gifts.
  `CREATE UNIQUE INDEX fundraising_gifts_external_ref ON fundraising_gifts(tenant_id, external_ref) WHERE external_ref IS NOT NULL`,
  // Giving summary grouped by designation; also the designation FK child check.
  `CREATE INDEX fundraising_allocations_designation ON fundraising_gift_allocations(tenant_id, designation_id) INCLUDE (amount_cents)`,
  `CREATE INDEX fundraising_pledges_party ON fundraising_pledges(tenant_id, party_id)`,
  `CREATE INDEX fundraising_pledges_status_start ON fundraising_pledges(tenant_id, status, start_date)`,
  `CREATE INDEX fundraising_designations_parent ON fundraising_designations(tenant_id, parent_designation_id)`,
  `CREATE INDEX fundraising_designations_name ON fundraising_designations(tenant_id, name)`,
  `CREATE INDEX fundraising_campaigns_status_start ON fundraising_campaigns(tenant_id, status, start_date)`,
  // GET /receipts?partyId newest first; and the full receipt list of one gift (GET /gifts/:id), also the gift FK child check.
  `CREATE INDEX fundraising_receipts_party_created ON fundraising_receipts(tenant_id, party_id, created_at DESC)`,
  `CREATE INDEX fundraising_receipts_gift ON fundraising_receipts(tenant_id, gift_id)`,
  // At most one issued receipt per gift, and at most one issued replacement per voided receipt (partial, so history stays).
  `CREATE UNIQUE INDEX fundraising_receipts_one_issued_per_gift ON fundraising_receipts(tenant_id, gift_id) WHERE status = 'issued'`,
  `CREATE UNIQUE INDEX fundraising_receipts_one_issued_per_prior ON fundraising_receipts(tenant_id, prior_receipt_id) WHERE status = 'issued'`,
  // History of one gift, receipt or other target, newest first.
  `CREATE INDEX fundraising_events_target ON fundraising_events(tenant_id, target_type, target_id, at DESC)`,
  `CREATE FUNCTION wimblo_fundraising_append_only() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    BEGIN
     RAISE EXCEPTION 'Fundraising history is append-only' USING ERRCODE = '55000';
    END
   $fn$`,
  ...['fundraising_events','fundraising_receipt_profiles'].flatMap(table=>[
   `CREATE TRIGGER ${table}_append_only BEFORE UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_append_only()`,
   `CREATE TRIGGER ${table}_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION wimblo_fundraising_append_only()`
  ]),
  `CREATE FUNCTION wimblo_fundraising_pledge_party_immutable() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    BEGIN
     IF NEW.party_id IS DISTINCT FROM OLD.party_id THEN
      RAISE EXCEPTION 'A pledge donor cannot change' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_pledge_party_immutable';
     END IF;
     RETURN NEW;
    END
   $fn$`,
  `CREATE TRIGGER fundraising_pledge_party_immutable BEFORE UPDATE OF party_id ON fundraising_pledges FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_pledge_party_immutable()`,
  `CREATE FUNCTION wimblo_fundraising_gift_status_terminal() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    BEGIN
     IF OLD.status <> 'posted' AND NEW.status IS DISTINCT FROM OLD.status THEN
      RAISE EXCEPTION 'A voided or refunded gift is terminal' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_gift_status_terminal';
     END IF;
     RETURN NEW;
    END
   $fn$`,
  `CREATE TRIGGER fundraising_gift_status_terminal BEFORE UPDATE OF status ON fundraising_gifts FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_gift_status_terminal()`,
  `CREATE FUNCTION wimblo_fundraising_receipt_frozen() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    BEGIN
     IF NEW.gift_id IS DISTINCT FROM OLD.gift_id OR NEW.party_id IS DISTINCT FROM OLD.party_id
        OR NEW.prior_receipt_id IS DISTINCT FROM OLD.prior_receipt_id OR NEW.snapshot IS DISTINCT FROM OLD.snapshot
        OR NEW.snapshot_sha256 IS DISTINCT FROM OLD.snapshot_sha256 OR NEW.monetary_cents IS DISTINCT FROM OLD.monetary_cents
        OR NEW.currency IS DISTINCT FROM OLD.currency OR NEW.profile_version IS DISTINCT FROM OLD.profile_version THEN
      RAISE EXCEPTION 'A receipt snapshot and the facts it was built from are frozen' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_receipt_frozen';
     END IF;
     IF OLD.receipt_number IS NOT NULL AND NEW.receipt_number IS DISTINCT FROM OLD.receipt_number THEN
      RAISE EXCEPTION 'A receipt number is frozen once assigned' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_receipt_frozen';
     END IF;
     IF NEW.status IS DISTINCT FROM OLD.status
        AND NOT ((OLD.status = 'prepared' AND NEW.status = 'issued') OR (OLD.status = 'issued' AND NEW.status = 'voided')) THEN
      RAISE EXCEPTION 'Illegal receipt status transition % to %', OLD.status, NEW.status USING ERRCODE = '23514', CONSTRAINT = 'fundraising_receipt_frozen';
     END IF;
     RETURN NEW;
    END
   $fn$`,
  `CREATE TRIGGER fundraising_receipt_frozen BEFORE UPDATE ON fundraising_receipts FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_receipt_frozen()`,
  // Fires per changed row at COMMIT (see header). Re-checks both the old and the new gift when an allocation moves.
  `CREATE FUNCTION wimblo_fundraising_allocations_balance() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    DECLARE
     v_tenants uuid[];
     v_gifts uuid[];
     v_index integer;
     v_amount bigint;
     v_allocated numeric;
     v_count integer;
    BEGIN
     IF TG_OP = 'DELETE' THEN
      v_tenants := ARRAY[OLD.tenant_id];
      v_gifts := ARRAY[OLD.gift_id];
     ELSE
      v_tenants := ARRAY[NEW.tenant_id];
      v_gifts := ARRAY[NEW.gift_id];
      IF TG_OP = 'UPDATE' THEN
       IF OLD.tenant_id IS DISTINCT FROM NEW.tenant_id OR OLD.gift_id IS DISTINCT FROM NEW.gift_id THEN
        v_tenants := v_tenants || OLD.tenant_id;
        v_gifts := v_gifts || OLD.gift_id;
       END IF;
      END IF;
     END IF;
     FOR v_index IN 1..array_length(v_gifts, 1) LOOP
      SELECT g.amount_cents INTO v_amount FROM public.fundraising_gifts g WHERE g.tenant_id = v_tenants[v_index] AND g.gift_id = v_gifts[v_index];
      IF NOT FOUND THEN CONTINUE; END IF;
      SELECT COALESCE(sum(a.amount_cents), 0), count(*) INTO v_allocated, v_count
       FROM public.fundraising_gift_allocations a WHERE a.tenant_id = v_tenants[v_index] AND a.gift_id = v_gifts[v_index];
      IF v_count < 1 OR v_count > 100 OR v_allocated <> v_amount THEN
       RAISE EXCEPTION 'Gift allocations must be 1 to 100 lines that add up to the gift amount' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_gift_allocations_balance';
      END IF;
     END LOOP;
     RETURN NULL;
    END
   $fn$`,
  `CREATE CONSTRAINT TRIGGER fundraising_allocations_sum AFTER INSERT OR UPDATE OR DELETE ON fundraising_gift_allocations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_allocations_balance()`,
  `CREATE CONSTRAINT TRIGGER fundraising_gifts_allocation_sum AFTER INSERT OR UPDATE OF amount_cents ON fundraising_gifts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_allocations_balance()`,
  ...[
   'fundraising_settings','fundraising_receipt_profiles','fundraising_receipt_counters','fundraising_campaigns','fundraising_designations',
   'fundraising_pledges','fundraising_gifts','fundraising_gift_allocations','fundraising_receipts','fundraising_events'
  ].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`
  ]),
  // Report datasets 'gifts' and 'pledges'. Same expand pattern as migration 18; the column CHECK from migration 16 has the
  // PostgreSQL default name crm_saved_reports_dataset_check.
  `ALTER TABLE crm_saved_reports ADD CONSTRAINT crm_saved_reports_dataset_expand_check CHECK (dataset IN ('parties','leads','opportunities','tasks','activities','gifts','pledges')) NOT VALID`,
  `ALTER TABLE crm_saved_reports VALIDATE CONSTRAINT crm_saved_reports_dataset_expand_check`,
  `ALTER TABLE crm_saved_reports DROP CONSTRAINT crm_saved_reports_dataset_check`,
  `ALTER TABLE crm_saved_reports RENAME CONSTRAINT crm_saved_reports_dataset_expand_check TO crm_saved_reports_dataset_check`,
  // No membership pack exists, so a nonprofit could never enable fundraising. Packs already enabled are unaffected.
  `UPDATE wimblo_platform.module_catalog SET dependencies = '["core"]'::jsonb, updated_at = now() WHERE module_key = 'fundraising'`
 ]),
 // Migration 23: grants pack v1 (docs/superpowers/plans/2026-12-11-grants-pack-v1.md). Expand-only: five new tenant tables, one
 // definer lookup function, one widened CHECK on crm_saved_reports. Nothing existing is dropped or rewritten, and no row is written.
 //  * Funders are existing Organization parties (composite FK to organizations); no funder or party table exists here.
 //  * Fundraising is a soft reference: grant_gift_links.gift_id is a bare uuid with no foreign key, so grants never lock, alter or
 //    depend on a fundraising row and a gift can still be voided or refunded.
 //  * Currency is per grant. grant_gift_links carries (grant_id, currency) as a composite FK so a grant's currency cannot drift
 //    away from its links; funder and currency freeze once the grant leaves prospect/preparing (guard trigger).
 //  * Every key and index leads with tenant_id; every table has forced RLS with the _tenant_isolation policy. RLS gives tenant
 //    isolation only: per-role and admin-only visibility is enforced by the service and the repository.
 //  * Nothing is deleted: no table receives DELETE (roles.js) and every FK is RESTRICT. Evidence is archived, links are unlinked,
 //    grants are closed. grant_events is append-only by trigger (update, delete, truncate).
 //  * Trigger functions are SECURITY INVOKER with a fixed search_path, so RLS applies to every read they make. They raise 23514
 //    with a CONSTRAINT name (INVALID in the API), or 55000 for the append-only history (a bug; unmapped).
 //  * wimblo_platform.membership_role is the only SECURITY DEFINER object: the tenant role cannot read memberships and
 //    active_membership returns a boolean, but milestone owners must be owner/admin/staff. It is bound to the current tenant.
 //  * No constraint trigger is deferred, so no writer needs SET CONSTRAINTS ALL IMMEDIATE.
 //  * Deliberately unindexed foreign keys: memberships (actor columns) and object_metadata; no code path deletes a referenced row,
 //    so a RESTRICT check never runs. New tables are empty, so plain CREATE INDEX takes no meaningful lock.
 migration(23,'grants-pack-v1',[
  `CREATE TABLE grant_applications(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    grant_id uuid NOT NULL,
    funder_party_id uuid NOT NULL,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 250),
    currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    requested_cents bigint NOT NULL CHECK (requested_cents BETWEEN 0 AND 1000000000000),
    stage text NOT NULL DEFAULT 'prospect' CHECK (stage IN ('prospect','preparing','submitted','awarded','declined','closed')),
    application_deadline date NOT NULL,
    submitted_on date,
    decision_date date,
    awarded_cents bigint CHECK (awarded_cents BETWEEN 1 AND 1000000000000),
    award_period_start date,
    award_period_end date,
    external_ref text CHECK (char_length(external_ref) BETWEEN 1 AND 200),
    notes text CHECK (char_length(notes) <= 8000),
    created_by_identity_id uuid NOT NULL,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, grant_id),
    UNIQUE (tenant_id, grant_id, currency),
    FOREIGN KEY (tenant_id, funder_party_id) REFERENCES organizations(tenant_id, party_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, created_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT,
    CONSTRAINT grant_applications_award_stage_check CHECK (awarded_cents IS NULL OR stage IN ('awarded','closed')),
    CONSTRAINT grant_applications_awarded_requires_award_check CHECK (stage <> 'awarded' OR (awarded_cents IS NOT NULL AND decision_date IS NOT NULL)),
    CONSTRAINT grant_applications_submitted_check CHECK ((stage IN ('prospect','preparing') AND submitted_on IS NULL) OR (stage IN ('submitted','awarded','declined') AND submitted_on IS NOT NULL) OR stage = 'closed'),
    CONSTRAINT grant_applications_decision_check CHECK ((stage IN ('prospect','preparing','submitted') AND decision_date IS NULL) OR (stage IN ('awarded','declined') AND decision_date IS NOT NULL) OR stage = 'closed'),
    CONSTRAINT grant_applications_decision_order_check CHECK (decision_date IS NULL OR submitted_on IS NULL OR decision_date >= submitted_on),
    CONSTRAINT grant_applications_award_period_check CHECK ((award_period_start IS NULL AND award_period_end IS NULL) OR (awarded_cents IS NOT NULL AND award_period_start IS NOT NULL AND award_period_end IS NOT NULL AND award_period_end >= award_period_start))
   )`,
  `CREATE TABLE grant_documents(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    document_id uuid NOT NULL,
    grant_id uuid NOT NULL,
    title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 250),
    category text NOT NULL CHECK (category IN ('proposal','report','agreement','other')),
    doc_status text NOT NULL CHECK (doc_status IN ('draft','final','submitted')),
    evidence_date date NOT NULL,
    visibility text NOT NULL DEFAULT 'staff' CHECK (visibility IN ('staff','admin')),
    source text NOT NULL CHECK (source IN ('object','external')),
    object_id text,
    object_revision integer,
    external_location text CHECK (char_length(external_location) BETWEEN 1 AND 2000),
    file_name text CHECK (char_length(file_name) BETWEEN 1 AND 255),
    content_type text CHECK (char_length(content_type) BETWEEN 1 AND 200),
    size_bytes bigint CHECK (size_bytes >= 0),
    sha256 char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    integrity_basis text NOT NULL CHECK (integrity_basis IN ('object_catalog','staff_supplied')),
    supersedes_document_id uuid,
    added_by_identity_id uuid NOT NULL,
    archived_at timestamptz,
    archived_by_identity_id uuid,
    archive_reason text CHECK (char_length(archive_reason) BETWEEN 1 AND 2000),
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, document_id),
    UNIQUE (tenant_id, grant_id, document_id),
    FOREIGN KEY (tenant_id, grant_id) REFERENCES grant_applications(tenant_id, grant_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, object_id, object_revision) REFERENCES object_metadata(tenant_id, object_id, revision) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, grant_id, supersedes_document_id) REFERENCES grant_documents(tenant_id, grant_id, document_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, added_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, archived_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT,
    CONSTRAINT grant_documents_source_shape_check CHECK ((source = 'object' AND object_id IS NOT NULL AND object_revision IS NOT NULL AND external_location IS NULL AND integrity_basis = 'object_catalog') OR (source = 'external' AND object_id IS NULL AND object_revision IS NULL AND external_location IS NOT NULL AND integrity_basis = 'staff_supplied')),
    CONSTRAINT grant_documents_archive_check CHECK ((archived_at IS NULL AND archived_by_identity_id IS NULL AND archive_reason IS NULL) OR (archived_at IS NOT NULL AND archived_by_identity_id IS NOT NULL AND archive_reason IS NOT NULL)),
    CONSTRAINT grant_documents_supersedes_self_check CHECK (supersedes_document_id IS NULL OR supersedes_document_id <> document_id)
   )`,
  `CREATE TABLE grant_milestones(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    milestone_id uuid NOT NULL,
    grant_id uuid NOT NULL,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 250),
    kind text NOT NULL CHECK (kind IN ('application','report','agreement')),
    due_date date NOT NULL,
    owner_identity_id uuid NOT NULL,
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','completed')),
    reminder_days_before smallint CHECK (reminder_days_before BETWEEN 1 AND 90),
    completed_on date,
    completion_document_id uuid,
    completion_reference text CHECK (char_length(completion_reference) BETWEEN 1 AND 2000),
    completion_sha256 char(64) CHECK (completion_sha256 ~ '^[0-9a-f]{64}$'),
    completed_by_identity_id uuid,
    completed_at timestamptz,
    admin_only boolean NOT NULL DEFAULT false,
    created_by_identity_id uuid NOT NULL,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, milestone_id),
    FOREIGN KEY (tenant_id, grant_id) REFERENCES grant_applications(tenant_id, grant_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, grant_id, completion_document_id) REFERENCES grant_documents(tenant_id, grant_id, document_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, owner_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, completed_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, created_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT,
    CONSTRAINT grant_milestones_completion_check CHECK ((status = 'open' AND completed_on IS NULL AND completion_document_id IS NULL AND completion_reference IS NULL AND completion_sha256 IS NULL AND completed_by_identity_id IS NULL AND completed_at IS NULL) OR (status = 'completed' AND completed_on IS NOT NULL AND completion_document_id IS NOT NULL AND completion_reference IS NOT NULL AND completion_sha256 IS NOT NULL AND completed_by_identity_id IS NOT NULL AND completed_at IS NOT NULL))
   )`,
  `CREATE TABLE grant_gift_links(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    link_id uuid NOT NULL,
    grant_id uuid NOT NULL,
    currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    gift_id uuid NOT NULL,
    amount_cents_at_link bigint NOT NULL CHECK (amount_cents_at_link BETWEEN 1 AND 1000000000000),
    gift_date_at_link date NOT NULL,
    linked_by_identity_id uuid NOT NULL,
    linked_at timestamptz NOT NULL DEFAULT now(),
    unlinked_at timestamptz,
    unlinked_by_identity_id uuid,
    unlink_reason text CHECK (char_length(unlink_reason) BETWEEN 1 AND 2000),
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    PRIMARY KEY (tenant_id, link_id),
    FOREIGN KEY (tenant_id, grant_id, currency) REFERENCES grant_applications(tenant_id, grant_id, currency) ON DELETE RESTRICT ON UPDATE RESTRICT,
    FOREIGN KEY (tenant_id, linked_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, unlinked_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT,
    CONSTRAINT grant_gift_links_unlink_check CHECK ((unlinked_at IS NULL AND unlinked_by_identity_id IS NULL AND unlink_reason IS NULL) OR (unlinked_at IS NOT NULL AND unlinked_by_identity_id IS NOT NULL AND unlink_reason IS NOT NULL))
   )`,
  `CREATE TABLE grant_events(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    event_id uuid NOT NULL,
    grant_id uuid NOT NULL,
    target_type text NOT NULL CHECK (target_type IN ('application','milestone','document','gift_link')),
    target_id uuid NOT NULL,
    action text NOT NULL CHECK (char_length(action) BETWEEN 1 AND 120),
    actor_identity_id uuid NOT NULL,
    details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object' AND pg_column_size(details) <= 262144),
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, event_id),
    FOREIGN KEY (tenant_id, grant_id) REFERENCES grant_applications(tenant_id, grant_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT
   )`,
  // Indexes: each names the query it serves (grants plan sections 2 and 4). All lead with tenant_id.
  // GET /api/grants pipeline keyset list ordered by (application_deadline, grant_id).
  `CREATE INDEX grant_applications_deadline ON grant_applications(tenant_id, application_deadline, grant_id)`,
  // GET /api/grants?stage and the summary stage counts.
  `CREATE INDEX grant_applications_stage_deadline ON grant_applications(tenant_id, stage, application_deadline)`,
  // Grants of one funder (party page, funder filter); also the funder FK child check.
  `CREATE INDEX grant_applications_funder_deadline ON grant_applications(tenant_id, funder_party_id, application_deadline)`,
  // Document list on the grant detail page, newest first; also the grant FK child check.
  `CREATE INDEX grant_documents_grant_created ON grant_documents(tenant_id, grant_id, created_at DESC)`,
  // The same object revision cannot be registered twice on one grant.
  `CREATE UNIQUE INDEX grant_documents_object_revision ON grant_documents(tenant_id, grant_id, object_id, object_revision) WHERE source = 'object'`,
  // GET /api/grants/milestones calendar keyset list ordered by (due_date, milestone_id).
  `CREATE INDEX grant_milestones_due ON grant_milestones(tenant_id, due_date, milestone_id)`,
  // Milestones on the grant detail page and the close-out open-milestone check; also the grant FK child check.
  `CREATE INDEX grant_milestones_grant_due ON grant_milestones(tenant_id, grant_id, due_date)`,
  // "My open milestones" filter (ownerIdentityId with status open).
  `CREATE INDEX grant_milestones_owner_open ON grant_milestones(tenant_id, owner_identity_id, due_date) WHERE status = 'open'`,
  // One active grant per gift (a gift may be re-linked after an unlink).
  `CREATE UNIQUE INDEX grant_gift_links_active_gift ON grant_gift_links(tenant_id, gift_id) WHERE unlinked_at IS NULL`,
  // Active links of a grant: reconciliation, the award cap and the rescind check; also the grant FK child check.
  `CREATE INDEX grant_gift_links_active_grant ON grant_gift_links(tenant_id, grant_id) WHERE unlinked_at IS NULL`,
  // History panel of one grant, newest first; also the grant FK child check.
  `CREATE INDEX grant_events_grant_at ON grant_events(tenant_id, grant_id, at DESC)`,
  // History of one milestone, document or link, newest first.
  `CREATE INDEX grant_events_target ON grant_events(tenant_id, target_type, target_id, at DESC)`,
  `CREATE FUNCTION wimblo_grants_append_only() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    BEGIN
     RAISE EXCEPTION 'Grant history is append-only' USING ERRCODE = '55000';
    END
   $fn$`,
  `CREATE TRIGGER grant_events_append_only BEFORE UPDATE OR DELETE ON grant_events FOR EACH ROW EXECUTE FUNCTION wimblo_grants_append_only()`,
  `CREATE TRIGGER grant_events_no_truncate BEFORE TRUNCATE ON grant_events FOR EACH STATEMENT EXECUTE FUNCTION wimblo_grants_append_only()`,
  `CREATE FUNCTION wimblo_grants_application_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    BEGIN
     IF NEW.stage IS DISTINCT FROM OLD.stage AND NOT (
        (OLD.stage = 'prospect' AND NEW.stage IN ('preparing','submitted','closed'))
        OR (OLD.stage = 'preparing' AND NEW.stage IN ('prospect','submitted','closed'))
        OR (OLD.stage = 'submitted' AND NEW.stage IN ('preparing','awarded','declined','closed'))
        OR (OLD.stage = 'awarded' AND NEW.stage IN ('closed','submitted'))
        OR (OLD.stage = 'declined' AND NEW.stage IN ('submitted'))
        OR (OLD.stage = 'closed' AND NEW.stage IN ('preparing','awarded'))) THEN
      RAISE EXCEPTION 'Illegal grant stage transition % to %', OLD.stage, NEW.stage USING ERRCODE = '23514', CONSTRAINT = 'grant_applications_transition_check';
     END IF;
     IF OLD.stage NOT IN ('prospect','preparing') AND (NEW.funder_party_id IS DISTINCT FROM OLD.funder_party_id OR NEW.currency IS DISTINCT FROM OLD.currency) THEN
      RAISE EXCEPTION 'The funder and currency are frozen once a grant leaves prospect and preparing' USING ERRCODE = '23514', CONSTRAINT = 'grant_applications_frozen_check';
     END IF;
     IF NEW.created_by_identity_id IS DISTINCT FROM OLD.created_by_identity_id OR NEW.grant_id IS DISTINCT FROM OLD.grant_id THEN
      RAISE EXCEPTION 'A grant identity and creator are frozen' USING ERRCODE = '23514', CONSTRAINT = 'grant_applications_frozen_check';
     END IF;
     RETURN NEW;
    END
   $fn$`,
  `CREATE TRIGGER grant_applications_guard BEFORE UPDATE ON grant_applications FOR EACH ROW EXECUTE FUNCTION wimblo_grants_application_guard()`,
  `CREATE FUNCTION wimblo_grants_document_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    BEGIN
     IF OLD.archived_at IS NOT NULL THEN
      RAISE EXCEPTION 'An archived document cannot change' USING ERRCODE = '23514', CONSTRAINT = 'grant_documents_frozen_check';
     END IF;
     IF ROW(NEW.tenant_id, NEW.document_id, NEW.grant_id, NEW.title, NEW.category, NEW.doc_status, NEW.evidence_date, NEW.visibility, NEW.source, NEW.object_id, NEW.object_revision,
            NEW.external_location, NEW.file_name, NEW.content_type, NEW.size_bytes, NEW.sha256, NEW.integrity_basis, NEW.supersedes_document_id, NEW.added_by_identity_id, NEW.created_at)
        IS DISTINCT FROM
        ROW(OLD.tenant_id, OLD.document_id, OLD.grant_id, OLD.title, OLD.category, OLD.doc_status, OLD.evidence_date, OLD.visibility, OLD.source, OLD.object_id, OLD.object_revision,
            OLD.external_location, OLD.file_name, OLD.content_type, OLD.size_bytes, OLD.sha256, OLD.integrity_basis, OLD.supersedes_document_id, OLD.added_by_identity_id, OLD.created_at) THEN
      RAISE EXCEPTION 'A registered document is frozen; only archiving is allowed' USING ERRCODE = '23514', CONSTRAINT = 'grant_documents_frozen_check';
     END IF;
     RETURN NEW;
    END
   $fn$`,
  `CREATE TRIGGER grant_documents_guard BEFORE UPDATE ON grant_documents FOR EACH ROW EXECUTE FUNCTION wimblo_grants_document_guard()`,
  `CREATE FUNCTION wimblo_grants_milestone_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    BEGIN
     IF TG_OP = 'INSERT' THEN
      IF NEW.status <> 'open' THEN
       RAISE EXCEPTION 'A milestone is created open' USING ERRCODE = '23514', CONSTRAINT = 'grant_milestones_open_on_insert_check';
      END IF;
      RETURN NEW;
     END IF;
     IF NEW.grant_id IS DISTINCT FROM OLD.grant_id OR NEW.created_by_identity_id IS DISTINCT FROM OLD.created_by_identity_id THEN
      RAISE EXCEPTION 'A milestone grant and creator are frozen' USING ERRCODE = '23514', CONSTRAINT = 'grant_milestones_frozen_check';
     END IF;
     IF OLD.admin_only AND NOT NEW.admin_only THEN
      RAISE EXCEPTION 'An admin-only milestone stays admin-only' USING ERRCODE = '23514', CONSTRAINT = 'grant_milestones_admin_only_sticky_check';
     END IF;
     IF OLD.status = 'completed' AND NEW.status = 'completed' THEN
      RAISE EXCEPTION 'A completed milestone is frozen; reopen it first' USING ERRCODE = '23514', CONSTRAINT = 'grant_milestones_completed_frozen_check';
     END IF;
     IF NEW.status = 'completed' AND NOT NEW.admin_only AND EXISTS (SELECT 1 FROM public.grant_documents d WHERE d.tenant_id = NEW.tenant_id AND d.grant_id = NEW.grant_id AND d.document_id = NEW.completion_document_id AND d.visibility = 'admin') THEN
      RAISE EXCEPTION 'A milestone completed with admin evidence must be admin-only' USING ERRCODE = '23514', CONSTRAINT = 'grant_milestones_admin_evidence_check';
     END IF;
     RETURN NEW;
    END
   $fn$`,
  `CREATE TRIGGER grant_milestones_guard BEFORE INSERT OR UPDATE ON grant_milestones FOR EACH ROW EXECUTE FUNCTION wimblo_grants_milestone_guard()`,
  `CREATE FUNCTION wimblo_grants_gift_link_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    BEGIN
     IF OLD.unlinked_at IS NOT NULL THEN
      RAISE EXCEPTION 'An unlinked gift link cannot change' USING ERRCODE = '23514', CONSTRAINT = 'grant_gift_links_frozen_check';
     END IF;
     IF ROW(NEW.tenant_id, NEW.link_id, NEW.grant_id, NEW.currency, NEW.gift_id, NEW.amount_cents_at_link, NEW.gift_date_at_link, NEW.linked_by_identity_id, NEW.linked_at)
        IS DISTINCT FROM
        ROW(OLD.tenant_id, OLD.link_id, OLD.grant_id, OLD.currency, OLD.gift_id, OLD.amount_cents_at_link, OLD.gift_date_at_link, OLD.linked_by_identity_id, OLD.linked_at) THEN
      RAISE EXCEPTION 'A gift link is frozen; only unlinking is allowed' USING ERRCODE = '23514', CONSTRAINT = 'grant_gift_links_frozen_check';
     END IF;
     RETURN NEW;
    END
   $fn$`,
  `CREATE TRIGGER grant_gift_links_guard BEFORE UPDATE ON grant_gift_links FOR EACH ROW EXECUTE FUNCTION wimblo_grants_gift_link_guard()`,
  ...['grant_applications','grant_documents','grant_milestones','grant_gift_links','grant_events'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`
  ]),
  // Owner eligibility for milestones: the role of an active membership of the current tenant, else NULL. Same call shape as
  // migration 17: SELECT wimblo_platform.membership_role(requested.tenant_id,$2::uuid) FROM (SELECT $1::uuid AS tenant_id) AS requested.
  `CREATE FUNCTION wimblo_platform.membership_role(requested_tenant uuid, requested_identity uuid) RETURNS text
   LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, wimblo_platform AS $fn$
    SELECT m.role FROM wimblo_platform.memberships m
    WHERE requested_tenant = public.wimblo_current_tenant()
      AND m.tenant_id = requested_tenant AND m.identity_id = requested_identity AND m.status = 'active'
   $fn$`,
  `REVOKE ALL ON FUNCTION wimblo_platform.membership_role(uuid,uuid) FROM PUBLIC`,
  // Report datasets 'grants' and 'grant_milestones'. Same expand pattern as migration 22; the list there is a strict subset.
  `ALTER TABLE crm_saved_reports ADD CONSTRAINT crm_saved_reports_dataset_expand_check CHECK (dataset IN ('parties','leads','opportunities','tasks','activities','gifts','pledges','grants','grant_milestones')) NOT VALID`,
  `ALTER TABLE crm_saved_reports VALIDATE CONSTRAINT crm_saved_reports_dataset_expand_check`,
  `ALTER TABLE crm_saved_reports DROP CONSTRAINT crm_saved_reports_dataset_check`,
  `ALTER TABLE crm_saved_reports RENAME CONSTRAINT crm_saved_reports_dataset_expand_check TO crm_saved_reports_dataset_check`
 ]),
 // Migration 24: annual employee receipts (docs/superpowers/plans/2026-12-11-annual-employee-receipts.md). Expand-only: two new tenant
 // tables, three trigger functions. No existing table is altered and no row is written. fundraising_receipts.gift_id is NOT NULL and
 // names one gift, so a receipt covering many gifts cannot live there; it gets its own table and shares only the number counter.
 //  * One annual receipt = one party, one calendar year, one currency. The gifts it covers are append-only rows in
 //    fundraising_annual_receipt_gifts; the snapshot, totals and gift_count are frozen at insert (guard trigger) and the totals are
 //    re-proved against the gift rows when the receipt is issued.
 //  * Status prepared|issued|voided. A prepared receipt may be voided (a discarded draft keeps a NULL number); a number exists
 //    exactly from issue on. Only one issued receipt per (party, year, currency).
 //  * Every trigger is an immediate BEFORE row trigger, never deferred: a deferred failure at COMMIT is an ambiguous commit. The
 //    service-level locking (receipt, then its gifts FOR UPDATE in gift_id order) is the primary guard; the triggers are the backstop.
 //  * Trigger functions are SECURITY INVOKER with a fixed search_path, so RLS applies to every read they make. They raise 23514 with a
 //    CONSTRAINT name (INVALID in the API). No explicit CHECK name equals an inline column CHECK's automatic <table>_<column>_check
 //    name (PostgreSQL would refuse the whole migration with 42710).
 //  * Every key and index leads with tenant_id; both tables have forced RLS with the _tenant_isolation policy. No DELETE is granted.
 //  * Deliberately unindexed foreign keys: memberships (actor columns), profile versions and prior_receipt_id; no code path deletes a
 //    referenced row, so a RESTRICT check never runs. New tables are empty, so plain CREATE INDEX takes no meaningful lock.
 migration(24,'fundraising-annual-receipts',[
  `CREATE TABLE fundraising_annual_receipts(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    annual_receipt_id uuid NOT NULL,
    party_id uuid NOT NULL,
    calendar_year integer NOT NULL CHECK (calendar_year BETWEEN 1900 AND 9998),
    currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    status text NOT NULL DEFAULT 'prepared' CHECK (status IN ('prepared','issued','voided')),
    receipt_number text CHECK (char_length(receipt_number) BETWEEN 1 AND 40),
    profile_version integer NOT NULL,
    snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object' AND octet_length(snapshot::text) <= 1048576),
    snapshot_sha256 char(64) NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
    monetary_cents bigint NOT NULL CHECK (monetary_cents BETWEEN 0 AND 1000000000000),
    gift_count integer NOT NULL CHECK (gift_count BETWEEN 1 AND 10000),
    issue_date date,
    issue_channel text CHECK (issue_channel IN ('print')),
    printed boolean NOT NULL DEFAULT false,
    hand_signed boolean NOT NULL DEFAULT false,
    prior_receipt_id uuid,
    reissue_reason text CHECK (char_length(reissue_reason) BETWEEN 1 AND 2000),
    void_reason text CHECK (char_length(void_reason) BETWEEN 1 AND 2000),
    prepared_by_identity_id uuid NOT NULL,
    issued_by_identity_id uuid,
    voided_by_identity_id uuid,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, annual_receipt_id),
    UNIQUE (tenant_id, receipt_number),
    UNIQUE (tenant_id, annual_receipt_id, party_id, calendar_year, currency),
    FOREIGN KEY (tenant_id, party_id) REFERENCES parties(tenant_id, party_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, profile_version) REFERENCES fundraising_receipt_profiles(tenant_id, profile_version) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, prior_receipt_id, party_id, calendar_year, currency) REFERENCES fundraising_annual_receipts(tenant_id, annual_receipt_id, party_id, calendar_year, currency) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, prepared_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, issued_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, voided_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT,
    CONSTRAINT fundraising_annual_receipts_number_matches_status CHECK ((status = 'prepared' AND receipt_number IS NULL) OR (status = 'issued' AND receipt_number IS NOT NULL) OR status = 'voided'),
    CONSTRAINT fundraising_annual_receipts_issued_is_printed_and_signed CHECK (receipt_number IS NULL OR (issue_channel = 'print' AND printed AND hand_signed AND issue_date IS NOT NULL AND issued_by_identity_id IS NOT NULL)),
    CONSTRAINT fundraising_annual_receipts_number_matches_issue_date CHECK ((receipt_number IS NULL) = (issue_date IS NULL)),
    CONSTRAINT fundraising_annual_receipts_void_reason_matches_status CHECK ((status = 'voided') = (void_reason IS NOT NULL)),
    CONSTRAINT fundraising_annual_receipts_voided_by_matches_status CHECK ((status = 'voided') = (voided_by_identity_id IS NOT NULL)),
    CONSTRAINT fundraising_annual_receipts_reissue_reason_matches_prior CHECK ((prior_receipt_id IS NULL) = (reissue_reason IS NULL)),
    CONSTRAINT fundraising_annual_receipts_not_own_prior CHECK (prior_receipt_id IS NULL OR prior_receipt_id <> annual_receipt_id)
   )`,
  `CREATE TABLE fundraising_annual_receipt_gifts(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    annual_receipt_id uuid NOT NULL,
    gift_id uuid NOT NULL,
    amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 1000000000000),
    currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    PRIMARY KEY (tenant_id, annual_receipt_id, gift_id),
    FOREIGN KEY (tenant_id, annual_receipt_id) REFERENCES fundraising_annual_receipts(tenant_id, annual_receipt_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, gift_id, currency) REFERENCES fundraising_gifts(tenant_id, gift_id, currency) ON DELETE RESTRICT
   )`,
  // Indexes: each names the query it serves. All lead with tenant_id.
  // At most one issued annual receipt per party, calendar year and currency (partial, so voided history stays).
  `CREATE UNIQUE INDEX fundraising_annual_receipts_one_issued ON fundraising_annual_receipts(tenant_id, party_id, calendar_year, currency) WHERE status = 'issued'`,
  // GET /annual-receipts?partyId&calendarYear, the eligibility and duplicate pre-checks of prepare; also the party FK child check.
  `CREATE INDEX fundraising_annual_receipts_party_year ON fundraising_annual_receipts(tenant_id, party_id, calendar_year, created_at DESC)`,
  // GET /annual-receipts keyset-less newest-first list (optionally filtered by status).
  `CREATE INDEX fundraising_annual_receipts_created ON fundraising_annual_receipts(tenant_id, created_at DESC, annual_receipt_id DESC)`,
  // "Is this gift in an annual receipt": gift correct/void/refund freeze checks, individual receipt prepare/issue exclusion, the issue overlap backstop; also the gift FK child check.
  `CREATE INDEX fundraising_annual_receipt_gifts_gift ON fundraising_annual_receipt_gifts(tenant_id, gift_id)`,
  `CREATE FUNCTION wimblo_fundraising_annual_receipt_frozen() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    BEGIN
     IF NEW.annual_receipt_id IS DISTINCT FROM OLD.annual_receipt_id OR NEW.party_id IS DISTINCT FROM OLD.party_id OR NEW.calendar_year IS DISTINCT FROM OLD.calendar_year
        OR NEW.currency IS DISTINCT FROM OLD.currency OR NEW.prior_receipt_id IS DISTINCT FROM OLD.prior_receipt_id OR NEW.snapshot IS DISTINCT FROM OLD.snapshot
        OR NEW.snapshot_sha256 IS DISTINCT FROM OLD.snapshot_sha256 OR NEW.monetary_cents IS DISTINCT FROM OLD.monetary_cents OR NEW.gift_count IS DISTINCT FROM OLD.gift_count
        OR NEW.profile_version IS DISTINCT FROM OLD.profile_version THEN
      RAISE EXCEPTION 'An annual receipt snapshot and the facts it was built from are frozen' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_annual_receipt_frozen';
     END IF;
     IF NEW.receipt_number IS DISTINCT FROM OLD.receipt_number AND (OLD.receipt_number IS NOT NULL OR NOT (OLD.status = 'prepared' AND NEW.status = 'issued')) THEN
      RAISE EXCEPTION 'An annual receipt number is set only by issuing the receipt and is frozen once assigned' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_annual_receipt_frozen';
     END IF;
     IF OLD.receipt_number IS NOT NULL AND (NEW.issue_channel IS DISTINCT FROM OLD.issue_channel OR NEW.printed IS DISTINCT FROM OLD.printed OR NEW.hand_signed IS DISTINCT FROM OLD.hand_signed) THEN
      RAISE EXCEPTION 'An annual receipt issue channel and signature facts are frozen once issued' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_annual_receipt_frozen';
     END IF;
     IF OLD.issue_date IS NOT NULL AND (NEW.issue_date IS DISTINCT FROM OLD.issue_date OR NEW.issued_by_identity_id IS DISTINCT FROM OLD.issued_by_identity_id) THEN
      RAISE EXCEPTION 'An annual receipt issue date and issuer are frozen once issued' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_annual_receipt_frozen';
     END IF;
     IF NEW.status IS DISTINCT FROM OLD.status AND NOT ((OLD.status = 'prepared' AND NEW.status IN ('issued','voided')) OR (OLD.status = 'issued' AND NEW.status = 'voided')) THEN
      RAISE EXCEPTION 'Illegal annual receipt status transition % to %', OLD.status, NEW.status USING ERRCODE = '23514', CONSTRAINT = 'fundraising_annual_receipt_frozen';
     END IF;
     RETURN NEW;
    END
   $fn$`,
  `CREATE TRIGGER fundraising_annual_receipts_frozen BEFORE UPDATE ON fundraising_annual_receipts FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_annual_receipt_frozen()`,
  // Backstop for the service-level locking: runs inside the issuing UPDATE, so a violation is a normal 23514 and never an ambiguous commit.
  `CREATE FUNCTION wimblo_fundraising_annual_receipt_issue_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    DECLARE
     v_count bigint;
     v_total numeric;
    BEGIN
     IF EXISTS (SELECT 1 FROM public.fundraising_annual_receipt_gifts mine JOIN public.fundraising_annual_receipt_gifts other ON other.tenant_id = mine.tenant_id AND other.gift_id = mine.gift_id AND other.annual_receipt_id <> mine.annual_receipt_id JOIN public.fundraising_annual_receipts r ON r.tenant_id = other.tenant_id AND r.annual_receipt_id = other.annual_receipt_id AND r.status = 'issued' WHERE mine.tenant_id = NEW.tenant_id AND mine.annual_receipt_id = NEW.annual_receipt_id)
        OR EXISTS (SELECT 1 FROM public.fundraising_annual_receipt_gifts mine JOIN public.fundraising_receipts i ON i.tenant_id = mine.tenant_id AND i.gift_id = mine.gift_id AND i.status = 'issued' WHERE mine.tenant_id = NEW.tenant_id AND mine.annual_receipt_id = NEW.annual_receipt_id) THEN
      RAISE EXCEPTION 'A gift is already covered by another issued receipt' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_annual_receipts_gift_overlap_check';
     END IF;
     SELECT count(*), COALESCE(sum(g.amount_cents), 0) INTO v_count, v_total FROM public.fundraising_annual_receipt_gifts g WHERE g.tenant_id = NEW.tenant_id AND g.annual_receipt_id = NEW.annual_receipt_id;
     IF v_count <> NEW.gift_count OR v_total <> NEW.monetary_cents THEN
      RAISE EXCEPTION 'The gifts of an annual receipt must match its count and total' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_annual_receipts_totals_check';
     END IF;
     RETURN NEW;
    END
   $fn$`,
  `CREATE TRIGGER fundraising_annual_receipts_issue_guard BEFORE UPDATE OF status ON fundraising_annual_receipts FOR EACH ROW WHEN (OLD.status = 'prepared' AND NEW.status = 'issued') EXECUTE FUNCTION wimblo_fundraising_annual_receipt_issue_guard()`,
  // Every gift row is checked when it is inserted: receipt still prepared, and the gift is a posted payroll employee gift of the same party, year, currency and amount.
  `CREATE FUNCTION wimblo_fundraising_annual_gift_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    DECLARE
     v_receipt record;
     v_gift record;
    BEGIN
     SELECT r.status, r.party_id, r.calendar_year, r.currency INTO v_receipt FROM public.fundraising_annual_receipts r WHERE r.tenant_id = NEW.tenant_id AND r.annual_receipt_id = NEW.annual_receipt_id;
     IF NOT FOUND THEN
      RETURN NEW;
     END IF;
     IF v_receipt.status <> 'prepared' THEN
      RAISE EXCEPTION 'Gifts can only be added to a prepared annual receipt' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_annual_receipt_gifts_prepared_check';
     END IF;
     SELECT g.party_id, g.gift_date, g.currency, g.status, g.gift_type, g.payment_method, g.amount_cents INTO v_gift FROM public.fundraising_gifts g WHERE g.tenant_id = NEW.tenant_id AND g.gift_id = NEW.gift_id;
     IF NOT FOUND THEN
      RETURN NEW;
     END IF;
     IF v_gift.party_id <> v_receipt.party_id OR extract(year FROM v_gift.gift_date) <> v_receipt.calendar_year OR v_gift.currency <> v_receipt.currency OR NEW.currency <> v_receipt.currency
        OR v_gift.status <> 'posted' OR v_gift.gift_type <> 'employee_giving' OR v_gift.payment_method <> 'payroll' OR v_gift.amount_cents <> NEW.amount_cents THEN
      RAISE EXCEPTION 'The gift is not an eligible payroll gift of this recipient, year and currency' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_annual_receipt_gifts_eligible_check';
     END IF;
     RETURN NEW;
    END
   $fn$`,
  `CREATE TRIGGER fundraising_annual_receipt_gifts_guard BEFORE INSERT ON fundraising_annual_receipt_gifts FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_annual_gift_guard()`,
  `CREATE TRIGGER fundraising_annual_receipt_gifts_append_only BEFORE UPDATE OR DELETE ON fundraising_annual_receipt_gifts FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_append_only()`,
  `CREATE TRIGGER fundraising_annual_receipt_gifts_no_truncate BEFORE TRUNCATE ON fundraising_annual_receipt_gifts FOR EACH STATEMENT EXECUTE FUNCTION wimblo_fundraising_append_only()`,
  ...['fundraising_annual_receipts','fundraising_annual_receipt_gifts'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`
  ])
 ]),
 // Migration 25: fiscal attribution is an effective fact separate from the immutable transaction date. A gift can be
 // reassigned for reporting only by an owner/admin with a reason; prior assignments stay append-only.
 migration(25,'fundraising-fiscal-assignments',[
  `CREATE TABLE fundraising_fiscal_assignments(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    assignment_id uuid NOT NULL,
    gift_id uuid NOT NULL,
    assignment_version integer NOT NULL CHECK (assignment_version >= 1),
    fiscal_start_year integer NOT NULL CHECK (fiscal_start_year BETWEEN 1900 AND 9998),
    fiscal_start_month smallint NOT NULL CHECK (fiscal_start_month BETWEEN 1 AND 12),
    previous_assignment_id uuid,
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 3 AND 2000),
    assigned_by_identity_id uuid NOT NULL,
    assigned_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, assignment_id),
    UNIQUE (tenant_id, gift_id, assignment_version),
    UNIQUE (tenant_id, assignment_id, gift_id),
    FOREIGN KEY (tenant_id, gift_id) REFERENCES fundraising_gifts(tenant_id, gift_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, previous_assignment_id, gift_id) REFERENCES fundraising_fiscal_assignments(tenant_id, assignment_id, gift_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, assigned_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT,
    CONSTRAINT fundraising_fiscal_previous_not_self CHECK (previous_assignment_id IS NULL OR previous_assignment_id <> assignment_id),
    CONSTRAINT fundraising_fiscal_version_matches_previous CHECK ((previous_assignment_id IS NULL AND assignment_version = 1) OR (previous_assignment_id IS NOT NULL AND assignment_version > 1))
   )`,
  `CREATE INDEX fundraising_fiscal_assignments_gift ON fundraising_fiscal_assignments(tenant_id, gift_id, assignment_version DESC)`,
  `CREATE FUNCTION wimblo_fundraising_fiscal_assignments_append_only() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    BEGIN
     RAISE EXCEPTION 'Fiscal reassignment facts are append-only' USING ERRCODE = '55000', CONSTRAINT = 'fundraising_fiscal_assignments_append_only';
    END
   $fn$`,
  `CREATE TRIGGER fundraising_fiscal_assignments_append_only BEFORE UPDATE OR DELETE ON fundraising_fiscal_assignments FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_fiscal_assignments_append_only()`,
  `CREATE TRIGGER fundraising_fiscal_assignments_no_truncate BEFORE TRUNCATE ON fundraising_fiscal_assignments FOR EACH STATEMENT EXECUTE FUNCTION wimblo_fundraising_fiscal_assignments_append_only()`,
  `ALTER TABLE fundraising_fiscal_assignments ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE fundraising_fiscal_assignments FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY fundraising_fiscal_assignments_tenant_isolation ON fundraising_fiscal_assignments USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`
 ]),
  // Migration 26: replace quadratic row-trigger rescans with a deferred set validation. The database keeps the
 // guarantee; callers still validate before writing for a precise error.
 migration(26,'fundraising-set-based-allocation-balance',[
  `DROP TRIGGER IF EXISTS fundraising_allocations_sum ON fundraising_gift_allocations`,
  `DROP TRIGGER IF EXISTS fundraising_gifts_allocation_sum ON fundraising_gifts`,
  `DROP TRIGGER IF EXISTS fundraising_gifts_allocation_sum_delete ON fundraising_gifts`,
  `CREATE OR REPLACE FUNCTION wimblo_fundraising_allocations_balance() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    DECLARE
     v_bad record;
    BEGIN
     WITH totals AS (
      SELECT a.tenant_id,a.gift_id,g.amount_cents,COALESCE(sum(a.amount_cents),0) AS allocated_cents,count(*) AS allocation_count
      FROM public.fundraising_gift_allocations a
      JOIN public.fundraising_gifts g ON g.tenant_id=a.tenant_id AND g.gift_id=a.gift_id
      GROUP BY a.tenant_id,a.gift_id,g.amount_cents
     )
     SELECT * INTO v_bad FROM totals WHERE allocation_count > 100 OR allocated_cents <> amount_cents LIMIT 1;
     IF FOUND THEN
      RAISE EXCEPTION 'Gift allocations must be 1 to 100 lines that add up to the gift amount' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_gift_allocations_balance';
     END IF;
     IF TG_OP = 'DELETE' THEN
      IF EXISTS (SELECT 1 FROM public.fundraising_gifts g WHERE g.tenant_id=OLD.tenant_id AND g.gift_id=OLD.gift_id
                 AND NOT EXISTS (SELECT 1 FROM public.fundraising_gift_allocations a WHERE a.tenant_id=OLD.tenant_id AND a.gift_id=OLD.gift_id)) THEN
       RAISE EXCEPTION 'Gift allocations must be 1 to 100 lines that add up to the gift amount' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_gift_allocations_balance';
      END IF;
     END IF;
     RETURN NULL;
    END
   $fn$`,
  `CREATE OR REPLACE FUNCTION wimblo_fundraising_gift_requires_allocation() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    DECLARE
     v_allocated bigint;
     v_count integer;
    BEGIN
     SELECT COALESCE(sum(a.amount_cents),0),count(*) INTO v_allocated,v_count
      FROM public.fundraising_gift_allocations a WHERE a.tenant_id=NEW.tenant_id AND a.gift_id=NEW.gift_id;
     IF v_count < 1 OR v_count > 100 OR v_allocated <> NEW.amount_cents THEN
      RAISE EXCEPTION 'Gift allocations must be 1 to 100 lines that add up to the gift amount' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_gift_allocations_balance';
     END IF;
     RETURN NULL;
    END
   $fn$`,
  `CREATE CONSTRAINT TRIGGER fundraising_gifts_allocation_sum AFTER INSERT OR UPDATE OR DELETE ON fundraising_gifts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_gift_requires_allocation()`,
  `CREATE CONSTRAINT TRIGGER fundraising_allocations_sum AFTER INSERT OR UPDATE OR DELETE ON fundraising_gift_allocations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_allocations_balance()`
 ]),
 // Migration 27: financial truth history. Corrections, voids and refunds are append-only adjustment facts;
 // an issued individual or annual receipt locks the source gift against financial mutation.
 migration(27,'fundraising-financial-adjustments',[
  `CREATE TABLE fundraising_gift_adjustments(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    adjustment_id uuid NOT NULL,
    gift_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('correction','void','refund')),
    effective_date date NOT NULL,
    amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 1000000000000),
    currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    before_facts jsonb NOT NULL CHECK (jsonb_typeof(before_facts)='object'),
    after_facts jsonb NOT NULL CHECK (jsonb_typeof(after_facts)='object'),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 2000),
    actor_identity_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, adjustment_id),
    FOREIGN KEY (tenant_id, gift_id, currency) REFERENCES fundraising_gifts(tenant_id, gift_id, currency) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT
   )`,
  `CREATE INDEX fundraising_gift_adjustments_history ON fundraising_gift_adjustments(tenant_id, gift_id, created_at, adjustment_id)`,
  `CREATE FUNCTION wimblo_fundraising_gift_adjustment_append_only() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    BEGIN
     RAISE EXCEPTION 'Gift adjustments are append-only' USING ERRCODE = '55000', CONSTRAINT = 'fundraising_gift_adjustments_append_only';
    END
   $fn$`,
  `CREATE TRIGGER fundraising_gift_adjustments_append_only BEFORE UPDATE OR DELETE ON fundraising_gift_adjustments FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_gift_adjustment_append_only()`,
  `CREATE TRIGGER fundraising_gift_adjustments_no_truncate BEFORE TRUNCATE ON fundraising_gift_adjustments FOR EACH STATEMENT EXECUTE FUNCTION wimblo_fundraising_gift_adjustment_append_only()`,
  `CREATE FUNCTION wimblo_fundraising_issued_gift_lock() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    BEGIN
     IF ROW(NEW.party_id,NEW.gift_date,NEW.amount_cents,NEW.currency,NEW.gift_type,NEW.payment_method,NEW.gift_kind,NEW.campaign_id,NEW.pledge_id,NEW.status)
        IS DISTINCT FROM ROW(OLD.party_id,OLD.gift_date,OLD.amount_cents,OLD.currency,OLD.gift_type,OLD.payment_method,OLD.gift_kind,OLD.campaign_id,OLD.pledge_id,OLD.status)
        AND (EXISTS (SELECT 1 FROM public.fundraising_receipts r WHERE r.tenant_id=OLD.tenant_id AND r.gift_id=OLD.gift_id AND r.status='issued')
          OR EXISTS (SELECT 1 FROM public.fundraising_annual_receipts r JOIN public.fundraising_annual_receipt_gifts g ON g.tenant_id=r.tenant_id AND g.annual_receipt_id=r.annual_receipt_id WHERE r.tenant_id=OLD.tenant_id AND g.gift_id=OLD.gift_id AND r.status='issued')) THEN
      RAISE EXCEPTION 'A gift covered by an issued receipt is locked against financial changes' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_issued_gift_lock';
     END IF;
     RETURN NEW;
    END
   $fn$`,
  `CREATE TRIGGER fundraising_issued_gift_lock BEFORE UPDATE ON fundraising_gifts FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_issued_gift_lock()`,
  `ALTER TABLE fundraising_gift_adjustments ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE fundraising_gift_adjustments FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY fundraising_gift_adjustments_tenant_isolation ON fundraising_gift_adjustments USING (tenant_id=wimblo_current_tenant()) WITH CHECK (tenant_id=wimblo_current_tenant())`
 ]),
 // Migration 28: a pledge-linked gift is the canonical application of that gift to one pledge. Enforce donor,
 // currency, pledge state and committed capacity in the database. The lookup index supports cross-award uniqueness.
 migration(28,'financial-cross-link-integrity',[
  `CREATE FUNCTION wimblo_pledge_linked_gift_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    DECLARE v_pledge record; v_received bigint;
    BEGIN
     IF NEW.pledge_id IS NULL THEN RETURN NEW; END IF;
     SELECT party_id,currency,amount_cents,status INTO v_pledge FROM public.fundraising_pledges WHERE tenant_id=NEW.tenant_id AND pledge_id=NEW.pledge_id;
     IF NOT FOUND THEN RAISE EXCEPTION 'Pledge was not found' USING ERRCODE='23503'; END IF;
     IF v_pledge.status='cancelled' THEN RAISE EXCEPTION 'A cancelled pledge cannot receive a gift' USING ERRCODE='23514',CONSTRAINT='fundraising_gift_pledge_capacity'; END IF;
     IF NEW.party_id<>v_pledge.party_id OR NEW.currency<>v_pledge.currency THEN RAISE EXCEPTION 'A pledge gift must match donor and currency' USING ERRCODE='23514',CONSTRAINT='fundraising_gift_pledge_capacity'; END IF;
     SELECT COALESCE(sum(amount_cents),0) INTO v_received FROM public.fundraising_gifts WHERE tenant_id=NEW.tenant_id AND pledge_id=NEW.pledge_id AND status='posted' AND gift_id<>NEW.gift_id;
     IF v_received+NEW.amount_cents>v_pledge.amount_cents THEN RAISE EXCEPTION 'A pledge cannot receive more than its committed amount' USING ERRCODE='23514',CONSTRAINT='fundraising_gift_pledge_capacity'; END IF;
     RETURN NEW;
    END
   $fn$`,
  `CREATE TRIGGER fundraising_gift_pledge_capacity BEFORE INSERT OR UPDATE OF pledge_id,amount_cents,party_id,currency,status ON fundraising_gifts FOR EACH ROW EXECUTE FUNCTION wimblo_pledge_linked_gift_guard()`,
  `CREATE INDEX grant_gift_links_active_gift_lookup ON grant_gift_links(tenant_id,gift_id) WHERE unlinked_at IS NULL`
 ])
 ,migration(29,'sensitive-audit-completeness-and-tamper-resistance',[
  `CREATE TABLE wimblo_platform.sensitive_audit(
    audit_id bigint GENERATED ALWAYS AS IDENTITY,
    transaction_key uuid NOT NULL,
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    actor_identity_id uuid NOT NULL,
    action text NOT NULL CHECK (char_length(action) BETWEEN 1 AND 120),
    target_type text NOT NULL CHECK (char_length(target_type) BETWEEN 1 AND 80),
    target_id text NOT NULL CHECK (char_length(target_id) BETWEEN 1 AND 200),
    details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details)='object' AND octet_length(details::text)<=262144),
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, audit_id),
    UNIQUE (tenant_id, transaction_key, action, target_type, target_id),
    FOREIGN KEY (tenant_id, actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT
   )`,
  `CREATE INDEX sensitive_audit_recent ON wimblo_platform.sensitive_audit(tenant_id, audit_id DESC)`,
  `CREATE INDEX sensitive_audit_action_recent ON wimblo_platform.sensitive_audit(tenant_id, action, audit_id DESC)`,
  `ALTER TABLE wimblo_platform.sensitive_audit ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE wimblo_platform.sensitive_audit FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY sensitive_audit_tenant_isolation ON wimblo_platform.sensitive_audit USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
  `CREATE FUNCTION wimblo_platform.sensitive_audit_append_only() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, wimblo_platform AS $fn$
    BEGIN
     RAISE EXCEPTION 'Sensitive audit is append-only' USING ERRCODE='55000', CONSTRAINT='sensitive_audit_append_only';
    END
   $fn$`,
  `CREATE TRIGGER sensitive_audit_no_update BEFORE UPDATE ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION wimblo_platform.sensitive_audit_append_only()`,
  `CREATE TRIGGER sensitive_audit_no_delete BEFORE DELETE ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION wimblo_platform.sensitive_audit_append_only()`,
  `CREATE TRIGGER sensitive_audit_no_truncate BEFORE TRUNCATE ON wimblo_platform.sensitive_audit FOR EACH STATEMENT EXECUTE FUNCTION wimblo_platform.sensitive_audit_append_only()`,
  `CREATE FUNCTION wimblo_platform.append_sensitive_audit(p_transaction_key uuid,p_action text,p_target_type text,p_target_id text,p_details jsonb DEFAULT '{}'::jsonb)
   RETURNS wimblo_platform.sensitive_audit LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, wimblo_platform AS $fn$
    DECLARE requested_tenant uuid := public.wimblo_current_tenant(); requested_actor uuid;
     saved wimblo_platform.sensitive_audit%ROWTYPE;
    BEGIN
     requested_actor := NULLIF(current_setting('wimblo.actor_identity_id',true),'')::uuid;
     IF requested_actor IS NULL OR NOT wimblo_platform.active_membership(requested_tenant,requested_actor) THEN
      RAISE EXCEPTION 'Trusted actor context is missing or inactive' USING ERRCODE='42501';
     END IF;
     INSERT INTO wimblo_platform.sensitive_audit(transaction_key,tenant_id,actor_identity_id,action,target_type,target_id,details)
      VALUES(p_transaction_key,requested_tenant,requested_actor,p_action,p_target_type,p_target_id,COALESCE(p_details,'{}'::jsonb))
      ON CONFLICT (tenant_id,transaction_key,action,target_type,target_id) DO NOTHING
      RETURNING * INTO saved;
     IF saved.audit_id IS NULL THEN
      SELECT * INTO saved FROM wimblo_platform.sensitive_audit
       WHERE tenant_id=requested_tenant AND transaction_key=p_transaction_key AND action=p_action AND target_type=p_target_type AND target_id=p_target_id;
     END IF;
     RETURN saved;
    END
   $fn$`,
  `REVOKE ALL ON FUNCTION wimblo_platform.append_sensitive_audit(uuid,text,text,text,jsonb) FROM PUBLIC`,
  `CREATE FUNCTION wimblo_platform.mirror_sensitive_event() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, wimblo_platform AS $fn$
    DECLARE category text := TG_ARGV[0];
    BEGIN
     IF NEW.actor_identity_id IS NULL THEN RETURN NEW; END IF;
     IF COALESCE(current_setting('wimblo.restore_mode',true),'false') <> 'true' THEN
      IF NULLIF(current_setting('wimblo.actor_identity_id',true),'') IS NULL THEN RETURN NEW; END IF;
      IF NULLIF(current_setting('wimblo.actor_identity_id',true),'')::uuid IS DISTINCT FROM NEW.actor_identity_id THEN
       RAISE EXCEPTION 'Trusted actor context does not match event actor' USING ERRCODE='42501';
      END IF;
     END IF;
     EXECUTE
      'INSERT INTO wimblo_platform.sensitive_audit(transaction_key,tenant_id,actor_identity_id,action,target_type,target_id,details,at)
       VALUES(COALESCE(NULLIF(current_setting(''wimblo.audit_transaction_key'',true),'''')::uuid,gen_random_uuid()),$1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (tenant_id,transaction_key,action,target_type,target_id) DO NOTHING'
      USING NEW.tenant_id,NEW.actor_identity_id,
       category || '.' || COALESCE(to_jsonb(NEW)->>'action',to_jsonb(NEW)->>'event_type','changed'),
       COALESCE(to_jsonb(NEW)->>'target_type',TG_ARGV[1]),
       COALESCE(to_jsonb(NEW)->>'target_id',CASE WHEN TG_TABLE_NAME='wimblo_platform.module_events' THEN to_jsonb(NEW)->>'module_key' ELSE NEW.event_id::text END),
       jsonb_build_object('source','domain-event','sourceTable',TG_TABLE_NAME,'eventId',NEW.event_id,'sourceDetails',COALESCE(to_jsonb(NEW)->'details','{}'::jsonb)),
       COALESCE((to_jsonb(NEW)->>'at')::timestamptz,now());
     RETURN NEW;
    END
   $fn$`,
  `CREATE TRIGGER party_events_sensitive_audit AFTER INSERT ON party_events FOR EACH ROW EXECUTE FUNCTION wimblo_platform.mirror_sensitive_event('access','party')`,
  `CREATE TRIGGER fundraising_events_sensitive_audit AFTER INSERT ON fundraising_events FOR EACH ROW EXECUTE FUNCTION wimblo_platform.mirror_sensitive_event('financial','record')`,
  `CREATE TRIGGER grant_events_sensitive_audit AFTER INSERT ON grant_events FOR EACH ROW EXECUTE FUNCTION wimblo_platform.mirror_sensitive_event('grant','record')`,
  `CREATE TRIGGER module_events_sensitive_audit AFTER INSERT ON wimblo_platform.module_events FOR EACH ROW EXECUTE FUNCTION wimblo_platform.mirror_sensitive_event('access','module')`,
  `CREATE TRIGGER audit_entries_no_truncate BEFORE TRUNCATE ON audit_entries FOR EACH STATEMENT EXECUTE FUNCTION wimblo_audit_append_only()`,
  `CREATE TRIGGER control_audit_no_truncate BEFORE TRUNCATE ON wimblo_platform.control_audit FOR EACH STATEMENT EXECUTE FUNCTION wimblo_platform.control_audit_append_only()`,
  `CREATE TRIGGER party_event_no_truncate BEFORE TRUNCATE ON party_events FOR EACH STATEMENT EXECUTE FUNCTION wimblo_party_event_append_only()`,
  `CREATE TRIGGER opportunity_stage_event_no_truncate BEFORE TRUNCATE ON opportunity_stage_events FOR EACH STATEMENT EXECUTE FUNCTION wimblo_opportunity_stage_event_append_only()`,
  ...['crm_activities','crm_task_events','crm_note_revisions','crm_attachment_links','crm_ownership_events'].map(table=>`CREATE TRIGGER ${table}_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION wimblo_crm_work_append_only()`)
 ]),
 migration(30,'core-private-documents-revisions-and-scan-custody',[
  `CREATE TABLE crm_documents (
 tenant_id uuid NOT NULL, document_id uuid NOT NULL, subject_id uuid NOT NULL,
 access_scope text NOT NULL CHECK (access_scope IN ('tenant','administrators')),
 current_revision integer NOT NULL CHECK (current_revision > 0),
 version integer NOT NULL DEFAULT 1 CHECK (version > 0),
 legal_hold boolean NOT NULL DEFAULT false, retain_until date,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (tenant_id, document_id),
 FOREIGN KEY (tenant_id, subject_id) REFERENCES crm_subjects(tenant_id,subject_id) ON DELETE RESTRICT
)`,
  `CREATE TABLE crm_document_scans (
 tenant_id uuid NOT NULL, scan_id uuid NOT NULL, subject_id uuid NOT NULL,
 object_id text NOT NULL, object_revision integer NOT NULL CHECK (object_revision > 0),
 file_name text NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 180),
 status text NOT NULL CHECK (status IN ('pending','clean','quarantined','unavailable')),
 sha256 char(64) NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
 engine text CHECK (char_length(engine) BETWEEN 1 AND 120),
 actor_identity_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (tenant_id,scan_id),
 UNIQUE (tenant_id,object_id,object_revision,scan_id,status),
 CHECK (status NOT IN ('clean','quarantined') OR engine IS NOT NULL),
 FOREIGN KEY (tenant_id,subject_id) REFERENCES crm_subjects(tenant_id,subject_id) ON DELETE RESTRICT,
 FOREIGN KEY (tenant_id,object_id,object_revision) REFERENCES object_metadata(tenant_id,object_id,revision) ON DELETE RESTRICT,
 FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
)`,
  `CREATE INDEX crm_document_scans_subject_idx ON crm_document_scans(tenant_id,subject_id,created_at DESC)`,
  `ALTER TABLE crm_document_scans ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE crm_document_scans FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY crm_document_scans_tenant_isolation ON crm_document_scans USING (tenant_id=wimblo_current_tenant()) WITH CHECK (tenant_id=wimblo_current_tenant())`,
  `CREATE TABLE crm_document_revisions (
 tenant_id uuid NOT NULL, document_id uuid NOT NULL, revision integer NOT NULL CHECK (revision > 0),
 object_id text NOT NULL, object_revision integer NOT NULL CHECK (object_revision > 0),
 file_name text NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 180),
 access_scope text NOT NULL CHECK (access_scope IN ('tenant','administrators')),
 actor_identity_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (tenant_id,document_id,revision),
 UNIQUE (tenant_id,object_id,object_revision),
 FOREIGN KEY (tenant_id,document_id) REFERENCES crm_documents(tenant_id,document_id) ON DELETE RESTRICT,
 FOREIGN KEY (tenant_id,object_id,object_revision) REFERENCES object_metadata(tenant_id,object_id,revision) ON DELETE RESTRICT,
 FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
)`,
  `ALTER TABLE crm_documents ADD CONSTRAINT crm_documents_current_revision_fk FOREIGN KEY (tenant_id,document_id,current_revision) REFERENCES crm_document_revisions(tenant_id,document_id,revision) DEFERRABLE INITIALLY DEFERRED`,
  `CREATE INDEX crm_documents_subject_idx ON crm_documents(tenant_id,subject_id,created_at DESC,document_id)`,
  `ALTER TABLE crm_documents ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE crm_documents FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY crm_documents_tenant_isolation ON crm_documents USING (tenant_id=wimblo_current_tenant()) WITH CHECK (tenant_id=wimblo_current_tenant())`,
  `ALTER TABLE crm_document_revisions ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE crm_document_revisions FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY crm_document_revisions_tenant_isolation ON crm_document_revisions USING (tenant_id=wimblo_current_tenant()) WITH CHECK (tenant_id=wimblo_current_tenant())`,
  `CREATE FUNCTION wimblo_crm_document_history_immutable() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN RAISE EXCEPTION 'Document revision history is immutable' USING ERRCODE='42501'; END $fn$`,
  `CREATE TRIGGER crm_document_revision_no_change BEFORE UPDATE OR DELETE ON crm_document_revisions FOR EACH ROW EXECUTE FUNCTION wimblo_crm_document_history_immutable()`,
  `CREATE TRIGGER crm_document_revision_no_truncate BEFORE TRUNCATE ON crm_document_revisions FOR EACH STATEMENT EXECUTE FUNCTION wimblo_crm_document_history_immutable()`,
  `CREATE TRIGGER crm_document_no_delete BEFORE DELETE ON crm_documents FOR EACH ROW EXECUTE FUNCTION wimblo_crm_document_history_immutable()`,
  `CREATE TRIGGER crm_document_no_truncate BEFORE TRUNCATE ON crm_documents FOR EACH STATEMENT EXECUTE FUNCTION wimblo_crm_document_history_immutable()`,
  `ALTER TABLE crm_document_revisions ADD COLUMN scan_id uuid NOT NULL`,
  `ALTER TABLE crm_document_revisions ADD COLUMN scan_status text NOT NULL DEFAULT 'clean' CHECK (scan_status='clean')`,
  `ALTER TABLE crm_document_revisions ADD CONSTRAINT crm_document_revision_clean_scan_fk FOREIGN KEY (tenant_id,object_id,object_revision,scan_id,scan_status) REFERENCES crm_document_scans(tenant_id,object_id,object_revision,scan_id,status) ON DELETE RESTRICT`,
  `CREATE TRIGGER crm_document_scan_no_change BEFORE UPDATE OR DELETE ON crm_document_scans FOR EACH ROW EXECUTE FUNCTION wimblo_crm_document_history_immutable()`,
  `CREATE TRIGGER crm_document_scan_no_truncate BEFORE TRUNCATE ON crm_document_scans FOR EACH STATEMENT EXECUTE FUNCTION wimblo_crm_document_history_immutable()`
 ]),
 migration(31,'core-reviewed-unreferenced-party-merge',[
  `CREATE TABLE crm_party_merges(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    merge_id uuid NOT NULL,
    source_party_id uuid NOT NULL,
    target_party_id uuid NOT NULL,
    actor_identity_id uuid NOT NULL,
    source_snapshot jsonb NOT NULL CHECK (jsonb_typeof(source_snapshot)='object'),
    target_snapshot jsonb NOT NULL CHECK (jsonb_typeof(target_snapshot)='object'),
    source_expected_version integer NOT NULL CHECK (source_expected_version>0),
    target_expected_version integer NOT NULL CHECK (target_expected_version>0),
    source_subject_expected_version integer NOT NULL CHECK (source_subject_expected_version>0),
    target_subject_expected_version integer NOT NULL CHECK (target_subject_expected_version>0),
    source_version integer NOT NULL CHECK (source_version=source_expected_version+1),
    target_version integer NOT NULL CHECK (target_version=target_expected_version+1),
    source_subject_version integer NOT NULL CHECK (source_subject_version=source_subject_expected_version+1),
    target_subject_version integer NOT NULL CHECK (target_subject_version=target_subject_expected_version+1),
    membership_version integer NOT NULL CHECK (membership_version>0),
    policy_version text NOT NULL CHECK (policy_version='unreferenced-v1'),
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 10 AND 1000),
    idempotency_key text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 200),
    request_sha256 char(64) NOT NULL CHECK (request_sha256 ~ '^[a-f0-9]{64}$'),
    review_sha256 char(64) NOT NULL CHECK (review_sha256 ~ '^[a-f0-9]{64}$'),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,merge_id), UNIQUE(tenant_id,source_party_id), UNIQUE(tenant_id,idempotency_key),
    CHECK(source_party_id<>target_party_id),
    FOREIGN KEY(tenant_id,source_party_id) REFERENCES parties(tenant_id,party_id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,target_party_id) REFERENCES parties(tenant_id,party_id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
   )`,
  `CREATE INDEX crm_party_merges_target ON crm_party_merges(tenant_id,target_party_id)`,
  `ALTER TABLE crm_party_merges ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE crm_party_merges FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY crm_party_merges_tenant_isolation ON crm_party_merges USING(tenant_id=wimblo_current_tenant()) WITH CHECK(tenant_id=wimblo_current_tenant())`,
  `CREATE INDEX crm_merged_parties_by_tenant ON parties(tenant_id,party_id) WHERE status='merged'`,
  `CREATE FUNCTION wimblo_crm_write_gate() RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $fn$
   BEGIN
    IF current_setting('transaction_isolation')<>'read committed' THEN
     RAISE EXCEPTION 'CRM writes require READ COMMITTED and current-row validation' USING ERRCODE='42501';
    END IF;
    PERFORM pg_advisory_xact_lock(741131,hashtext(public.wimblo_current_tenant()::text));
   END $fn$`,
  `CREATE FUNCTION wimblo_crm_merge_statement_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $fn$
   BEGIN PERFORM public.wimblo_crm_write_gate(); RETURN NULL; END $fn$`,
  `CREATE FUNCTION wimblo_crm_merge_party_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $fn$
   DECLARE entry public.crm_party_merges%ROWTYPE;
   BEGIN
    IF TG_OP<>'DELETE' AND NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() OR TG_OP<>'INSERT' AND OLD.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN RAISE EXCEPTION 'Tenant write refused' USING ERRCODE='42501'; END IF;
    IF TG_OP='INSERT' THEN
     IF NEW.status='merged' THEN RAISE EXCEPTION 'A new party cannot claim a merge' USING ERRCODE='23514',CONSTRAINT='crm_merge_status_guard'; END IF; RETURN NEW;
    END IF;
    IF OLD.status='merged' THEN RAISE EXCEPTION 'Retained merged party cannot change' USING ERRCODE='23505',CONSTRAINT='crm_merge_terminal_reference'; END IF;
    IF TG_OP='UPDATE' AND NEW.status='merged' THEN
     IF current_user<>pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid='public.crm_party_merges'::regclass)) THEN RAISE EXCEPTION 'Only a reviewed merge can set this status' USING ERRCODE='23514',CONSTRAINT='crm_merge_status_guard'; END IF;
     SELECT * INTO entry FROM public.crm_party_merges WHERE tenant_id=OLD.tenant_id AND source_party_id=OLD.party_id;
     IF entry.merge_id IS NULL OR OLD.version<>entry.source_expected_version OR NEW.version<>entry.source_version OR (to_jsonb(NEW)-ARRAY['status','version','updated_at']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','version','updated_at']) THEN RAISE EXCEPTION 'Reviewed merge transition does not match lineage' USING ERRCODE='23514',CONSTRAINT='crm_merge_status_guard'; END IF;
    END IF;
    IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
   END $fn$`,
  `CREATE FUNCTION wimblo_crm_merge_ledger_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $fn$
   BEGIN
    IF TG_OP<>'INSERT' OR current_user<>pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid='public.crm_party_merges'::regclass)) THEN RAISE EXCEPTION 'Merge lineage is immutable and requires its guarded commit' USING ERRCODE='42501',CONSTRAINT='crm_merge_ledger_immutable'; END IF;
    RETURN NEW;
   END $fn$`,
  `CREATE FUNCTION wimblo_crm_merge_reference_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public,wimblo_platform AS $fn$
   DECLARE r jsonb; tenant uuid:=public.wimblo_current_tenant(); ids uuid[]; id uuid; subject_ids uuid[]; own boolean; entry public.crm_party_merges%ROWTYPE;
   BEGIN
    own:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid='public.crm_party_merges'::regclass));
    IF TG_TABLE_NAME IN ('people','organizations','crm_subjects') AND TG_OP IN ('UPDATE','DELETE') THEN
     IF (TG_OP='DELETE' OR OLD.party_id IS DISTINCT FROM NEW.party_id OR (to_jsonb(OLD)->'subject_id') IS DISTINCT FROM (to_jsonb(NEW)->'subject_id'))
       AND EXISTS(SELECT 1 FROM public.crm_party_merges WHERE tenant_id=tenant AND target_party_id=OLD.party_id) THEN
      RAISE EXCEPTION 'Merge survivor identity cannot change' USING ERRCODE='23505',CONSTRAINT='crm_merge_terminal_reference';
     END IF;
    END IF;
    -- No terminal references exist in this tenant yet. Keep tenant and grant link checks.
    IF TG_TABLE_NAME<>'grant_gift_links' AND NOT EXISTS(SELECT 1 FROM public.parties WHERE tenant_id=tenant AND status='merged') THEN
     IF (TG_OP<>'INSERT' AND OLD.tenant_id IS DISTINCT FROM tenant) OR (TG_OP<>'DELETE' AND NEW.tenant_id IS DISTINCT FROM tenant) THEN RAISE EXCEPTION 'Tenant write refused' USING ERRCODE='42501'; END IF;
     IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
    END IF;
    IF TG_TABLE_NAME='crm_subjects' AND TG_OP='UPDATE' AND own THEN
     SELECT * INTO entry FROM public.crm_party_merges WHERE tenant_id=tenant AND source_party_id=OLD.party_id;
     IF entry.merge_id IS NOT NULL AND NEW.version=entry.source_subject_version AND OLD.version=entry.source_subject_expected_version AND (to_jsonb(NEW)-ARRAY['version','updated_at'])=(to_jsonb(OLD)-ARRAY['version','updated_at']) THEN RETURN NEW; END IF;
    END IF;
    FOR r IN SELECT value FROM jsonb_array_elements(CASE WHEN TG_OP='INSERT' THEN jsonb_build_array(to_jsonb(NEW)) WHEN TG_OP='DELETE' THEN jsonb_build_array(to_jsonb(OLD)) ELSE jsonb_build_array(to_jsonb(OLD),to_jsonb(NEW)) END) LOOP
     IF (r->>'tenant_id')::uuid IS DISTINCT FROM tenant THEN RAISE EXCEPTION 'Tenant write refused' USING ERRCODE='42501'; END IF;
     ids:=ARRAY[(r->>'party_id')::uuid,(r->>'from_party_id')::uuid,(r->>'to_party_id')::uuid,(r->>'funder_party_id')::uuid];
     subject_ids:=ARRAY[(r->>'subject_id')::uuid,(r->>'target_subject_id')::uuid];
     IF TG_TABLE_NAME='crm_document_revisions' THEN subject_ids:=subject_ids||ARRAY(SELECT subject_id FROM public.crm_documents WHERE tenant_id=tenant AND document_id=(r->>'document_id')::uuid); END IF;
     IF TG_TABLE_NAME='durable_jobs' THEN
      ids:=ids||ARRAY(SELECT party_id FROM public.parties WHERE tenant_id=tenant AND status='merged' AND strpos((r->'payload')::text,party_id::text)>0);
      IF (r->'payload'->>'subjectId') ~* '^[0-9a-f]{8}-[0-9a-f-]{27}$' THEN subject_ids:=array_append(subject_ids,(r->'payload'->>'subjectId')::uuid); END IF;
     END IF;
     ids:=ids||ARRAY(SELECT COALESCE(s.party_id,l.party_id,o.party_id) FROM public.crm_subjects s LEFT JOIN public.leads l ON l.tenant_id=s.tenant_id AND l.lead_id=s.lead_id LEFT JOIN public.opportunities o ON o.tenant_id=s.tenant_id AND o.opportunity_id=s.opportunity_id WHERE s.tenant_id=tenant AND s.subject_id=ANY(subject_ids));
     IF r ? 'gift_id' THEN ids:=ids||ARRAY(SELECT party_id FROM public.fundraising_gifts WHERE tenant_id=tenant AND gift_id=(r->>'gift_id')::uuid); END IF;
     IF r ? 'annual_receipt_id' THEN ids:=ids||ARRAY(SELECT party_id FROM public.fundraising_annual_receipts WHERE tenant_id=tenant AND annual_receipt_id=(r->>'annual_receipt_id')::uuid); END IF;
     IF r ? 'grant_id' THEN ids:=ids||ARRAY(SELECT funder_party_id FROM public.grant_applications WHERE tenant_id=tenant AND grant_id=(r->>'grant_id')::uuid); END IF;
     IF TG_TABLE_NAME='grant_gift_links' AND NOT EXISTS(SELECT 1 FROM public.fundraising_gifts WHERE tenant_id=tenant AND gift_id=(r->>'gift_id')::uuid) THEN RAISE EXCEPTION 'Referenced record is unavailable' USING ERRCODE='23503',CONSTRAINT='crm_merge_logical_reference'; END IF;
     IF TG_TABLE_NAME='opportunity_stage_events' THEN ids:=ids||ARRAY(SELECT party_id FROM public.opportunities WHERE tenant_id=tenant AND opportunity_id=(r->>'opportunity_id')::uuid); END IF;
     IF TG_TABLE_NAME='crm_saved_reports' THEN ids:=ids||ARRAY(SELECT party_id FROM public.parties WHERE tenant_id=tenant AND status='merged' AND strpos((r->'definition')::text,party_id::text)>0); END IF;
     IF TG_TABLE_NAME='party_events' THEN
      IF own AND r->>'action'='party.merged' AND EXISTS(SELECT 1 FROM public.crm_party_merges WHERE tenant_id=tenant AND source_party_id=(r->>'target_id')::uuid AND merge_id=(r->'details'->>'mergeId')::uuid AND actor_identity_id=(r->>'actor_identity_id')::uuid) THEN CONTINUE; END IF;
      IF r->>'target_type'='party' THEN ids:=array_append(ids,(r->>'target_id')::uuid);
      ELSIF r->>'target_type'='contact' THEN ids:=ids||ARRAY(SELECT party_id FROM public.contact_points WHERE tenant_id=tenant AND contact_id=(r->>'target_id')::uuid);
      ELSIF r->>'target_type'='relationship' THEN ids:=ids||ARRAY(SELECT unnest(ARRAY[from_party_id,to_party_id]) FROM public.relationships WHERE tenant_id=tenant AND relationship_id=(r->>'target_id')::uuid); END IF;
     END IF;
     IF TG_TABLE_NAME='fundraising_events' THEN
      IF r->>'target_type'='gift' THEN ids:=ids||ARRAY(SELECT party_id FROM public.fundraising_gifts WHERE tenant_id=tenant AND gift_id=(r->>'target_id')::uuid);
      ELSIF r->>'target_type'='pledge' THEN ids:=ids||ARRAY(SELECT party_id FROM public.fundraising_pledges WHERE tenant_id=tenant AND pledge_id=(r->>'target_id')::uuid);
      ELSIF r->>'target_type'='receipt' THEN ids:=ids||ARRAY(SELECT party_id FROM public.fundraising_receipts WHERE tenant_id=tenant AND receipt_id=(r->>'target_id')::uuid); END IF;
     END IF;
     FOR id IN SELECT DISTINCT value FROM unnest(ids) value WHERE value IS NOT NULL ORDER BY value LOOP
      IF EXISTS(SELECT 1 FROM public.parties WHERE tenant_id=tenant AND party_id=id AND status='merged') THEN RAISE EXCEPTION 'Retained merged identity cannot receive changes' USING ERRCODE='23505',CONSTRAINT='crm_merge_terminal_reference'; END IF;
      IF TG_OP='DELETE' AND TG_TABLE_NAME IN ('people','organizations') AND EXISTS(SELECT 1 FROM public.crm_party_merges WHERE tenant_id=tenant AND id IN(source_party_id,target_party_id)) THEN RAISE EXCEPTION 'Retained merged subtype cannot be deleted' USING ERRCODE='23505',CONSTRAINT='crm_merge_terminal_reference'; END IF;
     END LOOP;
    END LOOP;
    IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
   END $fn$`,
  ...['parties','people','organizations','contact_points','relationships','party_events','leads','opportunities','opportunity_stage_events','crm_subjects','crm_activities','crm_tasks','crm_task_events','crm_notes','crm_note_revisions','crm_attachment_links','crm_ownership_events','crm_documents','crm_document_scans','crm_document_revisions','crm_import_batches','crm_import_source_mappings','crm_saved_reports','fundraising_pledges','fundraising_gifts','fundraising_gift_allocations','fundraising_receipts','fundraising_annual_receipts','fundraising_annual_receipt_gifts','fundraising_fiscal_assignments','fundraising_gift_adjustments','fundraising_events','grant_applications','grant_documents','grant_milestones','grant_gift_links','grant_events','crm_party_merges','wimblo_platform.durable_jobs'].map(table=>`CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION wimblo_crm_merge_statement_guard()`),
  ...['people','organizations','contact_points','relationships','party_events','leads','opportunities','opportunity_stage_events','crm_subjects','crm_activities','crm_tasks','crm_task_events','crm_notes','crm_note_revisions','crm_attachment_links','crm_ownership_events','crm_documents','crm_document_scans','crm_document_revisions','crm_import_source_mappings','crm_saved_reports','fundraising_pledges','fundraising_gifts','fundraising_gift_allocations','fundraising_receipts','fundraising_annual_receipts','fundraising_annual_receipt_gifts','fundraising_fiscal_assignments','fundraising_gift_adjustments','fundraising_events','grant_applications','grant_documents','grant_milestones','grant_gift_links','grant_events','wimblo_platform.durable_jobs'].map(table=>`CREATE TRIGGER crm_merge_reference_guard BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION wimblo_crm_merge_reference_guard()`),
  `CREATE TRIGGER crm_merge_party_guard BEFORE INSERT OR UPDATE OR DELETE ON parties FOR EACH ROW EXECUTE FUNCTION wimblo_crm_merge_party_guard()`,
  `CREATE TRIGGER crm_merge_ledger_guard BEFORE INSERT OR UPDATE OR DELETE ON crm_party_merges FOR EACH ROW EXECUTE FUNCTION wimblo_crm_merge_ledger_guard()`,
  `CREATE TRIGGER crm_merge_ledger_no_truncate BEFORE TRUNCATE ON crm_party_merges FOR EACH STATEMENT EXECUTE FUNCTION wimblo_crm_merge_ledger_guard()`,
  `CREATE FUNCTION wimblo_crm_merge_authorize(p_actor uuid,p_write boolean) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,wimblo_platform AS $fn$
   DECLARE tenant uuid:=public.wimblo_current_tenant(); m record; enabled record; tenant_status text;
   BEGIN
    PERFORM public.wimblo_crm_write_gate();
    IF p_actor IS NULL OR p_actor IS DISTINCT FROM NULLIF(current_setting('wimblo.actor_identity_id',true),'')::uuid THEN RAISE EXCEPTION 'Trusted actor context is required' USING ERRCODE='42501'; END IF;
    SELECT status INTO tenant_status FROM public.tenants WHERE tenant_id=tenant FOR SHARE;
    SELECT role,status,version INTO m FROM wimblo_platform.memberships WHERE tenant_id=tenant AND identity_id=p_actor FOR SHARE;
    SELECT state,version INTO enabled FROM wimblo_platform.tenant_modules WHERE tenant_id=tenant AND module_key='core' FOR SHARE;
    IF tenant_status IS DISTINCT FROM 'active' OR m.status IS DISTINCT FROM 'active' OR enabled.state IS DISTINCT FROM 'enabled' OR (p_write AND m.role NOT IN('owner','admin')) OR (NOT p_write AND m.role NOT IN('owner','admin','staff','viewer')) THEN RAISE EXCEPTION 'Current Core authorization refused' USING ERRCODE='42501'; END IF;
    RETURN jsonb_build_object('membershipVersion',m.version,'moduleVersion',enabled.version,'role',m.role);
   END $fn$`,
  `CREATE FUNCTION wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $fn$ SELECT false $fn$`,
  `CREATE FUNCTION wimblo_crm_merge_review(p_source uuid,p_target uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,wimblo_platform AS $fn$
   DECLARE tenant uuid:=public.wimblo_current_tenant(); auth jsonb; source jsonb; target jsonb; ids uuid[]:=ARRAY[p_source,p_target]; subject_ids uuid[]; eligible boolean:=false; inventory boolean;
   BEGIN
    auth:=public.wimblo_crm_merge_authorize(NULLIF(current_setting('wimblo.actor_identity_id',true),'')::uuid,true);
    PERFORM party_id FROM public.parties WHERE tenant_id=tenant AND party_id=ANY(ids) ORDER BY party_id FOR UPDATE;
    PERFORM subject_id FROM public.crm_subjects WHERE tenant_id=tenant AND party_id=ANY(ids) ORDER BY subject_id FOR UPDATE;
    SELECT jsonb_build_object('party',to_jsonb(p),'subtype',CASE WHEN p.party_type='person' THEN to_jsonb(pe) ELSE to_jsonb(o) END,'subject',to_jsonb(s)) INTO source FROM public.parties p LEFT JOIN public.people pe ON pe.tenant_id=p.tenant_id AND pe.party_id=p.party_id LEFT JOIN public.organizations o ON o.tenant_id=p.tenant_id AND o.party_id=p.party_id LEFT JOIN public.crm_subjects s ON s.tenant_id=p.tenant_id AND s.party_id=p.party_id WHERE p.tenant_id=tenant AND p.party_id=p_source;
    SELECT jsonb_build_object('party',to_jsonb(p),'subtype',CASE WHEN p.party_type='person' THEN to_jsonb(pe) ELSE to_jsonb(o) END,'subject',to_jsonb(s)) INTO target FROM public.parties p LEFT JOIN public.people pe ON pe.tenant_id=p.tenant_id AND pe.party_id=p.party_id LEFT JOIN public.organizations o ON o.tenant_id=p.tenant_id AND o.party_id=p.party_id LEFT JOIN public.crm_subjects s ON s.tenant_id=p.tenant_id AND s.party_id=p.party_id WHERE p.tenant_id=tenant AND p.party_id=p_target;
    inventory:=public.wimblo_crm_merge_inventory_ok();
    subject_ids:=ARRAY(SELECT subject_id FROM public.crm_subjects WHERE tenant_id=tenant AND party_id=ANY(ids));
    IF inventory AND p_source<>p_target AND source->'party'->>'status'='active' AND target->'party'->>'status'='active' AND source->'party'->>'party_type'=target->'party'->>'party_type' AND jsonb_typeof(source->'subtype')='object' AND jsonb_typeof(target->'subtype')='object' AND source->'subject'->>'subject_id'=p_source::text AND target->'subject'->>'subject_id'=p_target::text AND source->'subject'->>'owner_identity_id' IS NULL AND target->'subject'->>'owner_identity_id' IS NULL THEN
     eligible:=NOT(
      EXISTS(SELECT 1 FROM public.crm_party_merges WHERE tenant_id=tenant AND (source_party_id=ANY(ids) OR target_party_id=ANY(ids))) OR
      EXISTS(SELECT 1 FROM public.contact_points WHERE tenant_id=tenant AND party_id=ANY(ids)) OR
      EXISTS(SELECT 1 FROM public.relationships WHERE tenant_id=tenant AND (from_party_id=ANY(ids) OR to_party_id=ANY(ids))) OR
      EXISTS(SELECT 1 FROM public.leads WHERE tenant_id=tenant AND party_id=ANY(ids)) OR
      EXISTS(SELECT 1 FROM public.opportunities WHERE tenant_id=tenant AND party_id=ANY(ids)) OR
      EXISTS(SELECT 1 FROM public.crm_import_source_mappings WHERE tenant_id=tenant AND target_subject_id=ANY(subject_ids)) OR
      EXISTS(SELECT 1 FROM public.crm_activities WHERE tenant_id=tenant AND subject_id=ANY(subject_ids)) OR
      EXISTS(SELECT 1 FROM public.crm_tasks WHERE tenant_id=tenant AND subject_id=ANY(subject_ids)) OR
      EXISTS(SELECT 1 FROM public.crm_task_events WHERE tenant_id=tenant AND subject_id=ANY(subject_ids)) OR
      EXISTS(SELECT 1 FROM public.crm_notes WHERE tenant_id=tenant AND subject_id=ANY(subject_ids)) OR
      EXISTS(SELECT 1 FROM public.crm_note_revisions WHERE tenant_id=tenant AND subject_id=ANY(subject_ids)) OR
      EXISTS(SELECT 1 FROM public.crm_attachment_links WHERE tenant_id=tenant AND subject_id=ANY(subject_ids)) OR
      EXISTS(SELECT 1 FROM public.crm_ownership_events WHERE tenant_id=tenant AND subject_id=ANY(subject_ids)) OR
      EXISTS(SELECT 1 FROM public.crm_documents WHERE tenant_id=tenant AND subject_id=ANY(subject_ids)) OR
      EXISTS(SELECT 1 FROM public.crm_document_scans WHERE tenant_id=tenant AND subject_id=ANY(subject_ids)) OR
      EXISTS(SELECT 1 FROM public.fundraising_pledges WHERE tenant_id=tenant AND party_id=ANY(ids)) OR
      EXISTS(SELECT 1 FROM public.fundraising_gifts WHERE tenant_id=tenant AND party_id=ANY(ids)) OR
      EXISTS(SELECT 1 FROM public.fundraising_receipts WHERE tenant_id=tenant AND party_id=ANY(ids)) OR
      EXISTS(SELECT 1 FROM public.fundraising_annual_receipts WHERE tenant_id=tenant AND party_id=ANY(ids)) OR
      EXISTS(SELECT 1 FROM public.grant_applications WHERE tenant_id=tenant AND funder_party_id=ANY(ids)) OR
      EXISTS(SELECT 1 FROM public.crm_saved_reports WHERE tenant_id=tenant AND (strpos(definition::text,p_source::text)>0 OR strpos(definition::text,p_target::text)>0)) OR
      EXISTS(SELECT 1 FROM wimblo_platform.durable_jobs WHERE tenant_id=tenant AND (strpos(payload::text,p_source::text)>0 OR strpos(payload::text,p_target::text)>0))
     );
    END IF;
    RETURN jsonb_build_object('source_snapshot',source,'target_snapshot',target,'eligible',COALESCE(eligible,false),'inventory_ok',inventory,'membership_version',auth->'membershipVersion','module_version',auth->'moduleVersion','policy','unreferenced-v1');
   END $fn$`,
  `CREATE FUNCTION wimblo_crm_merge_commit(p_merge uuid,p_review jsonb,p_reason text,p_key text,p_request_sha text,p_review_sha text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,wimblo_platform AS $fn$
   DECLARE tenant uuid:=public.wimblo_current_tenant(); actor uuid:=NULLIF(current_setting('wimblo.actor_identity_id',true),'')::uuid; auth jsonb; fresh jsonb; saved public.crm_party_merges%ROWTYPE; source uuid; target uuid; stamp timestamptz:=clock_timestamp(); n integer;
   BEGIN
    auth:=public.wimblo_crm_merge_authorize(actor,true);
    IF p_merge IS NULL OR p_review IS NULL OR char_length(btrim(p_reason)) NOT BETWEEN 10 AND 1000 OR p_key IS NULL OR char_length(p_key) NOT BETWEEN 1 AND 200 OR p_request_sha !~ '^[a-f0-9]{64}$' OR p_review_sha !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'Reviewed merge input is invalid' USING ERRCODE='23514'; END IF;
    SELECT * INTO saved FROM public.crm_party_merges WHERE tenant_id=tenant AND idempotency_key=p_key;
    IF saved.merge_id IS NOT NULL THEN
     IF saved.actor_identity_id<>actor THEN RAISE EXCEPTION 'Merge receipt unavailable' USING ERRCODE='42501'; END IF;
     IF saved.request_sha256<>p_request_sha OR saved.reason<>btrim(p_reason) OR saved.review_sha256<>p_review_sha THEN RAISE EXCEPTION 'Merge identity was reused' USING ERRCODE='23505'; END IF;
     RETURN to_jsonb(saved);
    END IF;
    source:=(p_review->'source_snapshot'->'party'->>'party_id')::uuid; target:=(p_review->'target_snapshot'->'party'->>'party_id')::uuid;
    fresh:=public.wimblo_crm_merge_review(source,target);
    IF fresh IS DISTINCT FROM p_review OR fresh->>'eligible' IS DISTINCT FROM 'true' OR fresh->>'inventory_ok' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'Merge review changed; review again' USING ERRCODE='23505',CONSTRAINT='crm_merge_stale_review'; END IF;
    INSERT INTO public.crm_party_merges(tenant_id,merge_id,source_party_id,target_party_id,actor_identity_id,source_snapshot,target_snapshot,source_expected_version,target_expected_version,source_subject_expected_version,target_subject_expected_version,source_version,target_version,source_subject_version,target_subject_version,membership_version,policy_version,reason,idempotency_key,request_sha256,review_sha256,created_at)
    VALUES(tenant,p_merge,source,target,actor,fresh->'source_snapshot',fresh->'target_snapshot',(fresh->'source_snapshot'->'party'->>'version')::integer,(fresh->'target_snapshot'->'party'->>'version')::integer,(fresh->'source_snapshot'->'subject'->>'version')::integer,(fresh->'target_snapshot'->'subject'->>'version')::integer,(fresh->'source_snapshot'->'party'->>'version')::integer+1,(fresh->'target_snapshot'->'party'->>'version')::integer+1,(fresh->'source_snapshot'->'subject'->>'version')::integer+1,(fresh->'target_snapshot'->'subject'->>'version')::integer+1,(auth->>'membershipVersion')::integer,'unreferenced-v1',btrim(p_reason),p_key,p_request_sha,p_review_sha,stamp) RETURNING * INTO saved;
    UPDATE public.parties SET status=CASE WHEN party_id=source THEN 'merged' ELSE status END,version=version+1,updated_at=stamp WHERE tenant_id=tenant AND party_id=ANY(ARRAY[source,target]); GET DIAGNOSTICS n=ROW_COUNT;
    IF n<>2 THEN RAISE EXCEPTION 'Merge parties changed' USING ERRCODE='23505'; END IF;
    UPDATE public.crm_subjects SET version=version+1,updated_at=stamp WHERE tenant_id=tenant AND party_id=ANY(ARRAY[source,target]); GET DIAGNOSTICS n=ROW_COUNT;
    IF n<>2 THEN RAISE EXCEPTION 'Merge subjects changed' USING ERRCODE='23505'; END IF;
    INSERT INTO public.party_events(tenant_id,event_id,target_type,target_id,action,actor_identity_id,details,at) VALUES
     (tenant,gen_random_uuid(),'party',source,'party.merged',actor,jsonb_build_object('mergeId',p_merge,'targetPartyId',target,'reason',btrim(p_reason)),stamp),
     (tenant,gen_random_uuid(),'party',target,'party.merge_received',actor,jsonb_build_object('mergeId',p_merge,'sourcePartyId',source,'reason',btrim(p_reason)),stamp);
    PERFORM wimblo_platform.append_sensitive_audit(p_merge,'party.merge.committed','party',source::text,jsonb_build_object('mergeId',p_merge,'sourcePartyId',source,'targetPartyId',target,'reason',btrim(p_reason),'policy','unreferenced-v1'));
    RETURN to_jsonb(saved);
   END $fn$`,
  `CREATE FUNCTION wimblo_crm_merge_validate_restore() RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public,wimblo_platform AS $fn$
   DECLARE tenant uuid; entry public.crm_party_merges%ROWTYPE; snap jsonb; expected_id uuid; expected_party_version integer; expected_subject_version integer; source_now jsonb; source_subtype jsonb; source_subject jsonb; target_now jsonb; target_subtype jsonb; target_subject jsonb; reference_table text; reference_column text; has_reference boolean;
   BEGIN
    IF current_user<>pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid='public.crm_party_merges'::regclass)) THEN RAISE EXCEPTION 'Merge restore validation requires the table owner' USING ERRCODE='42501'; END IF;
    tenant:=public.wimblo_current_tenant();
    PERFORM public.wimblo_crm_write_gate();
    IF EXISTS(SELECT 1 FROM (SELECT source_party_id AS id FROM public.crm_party_merges WHERE tenant_id=tenant UNION ALL SELECT target_party_id FROM public.crm_party_merges WHERE tenant_id=tenant) p GROUP BY id HAVING count(*)<>1) THEN
     RAISE EXCEPTION 'Restored merge participation is inconsistent' USING ERRCODE='23514',CONSTRAINT='crm_merge_restore_invalid';
    END IF;
    -- Legacy merged records have no typed events. Typed history always needs its receipt.
    IF EXISTS(SELECT 1 FROM public.party_events e WHERE e.tenant_id=tenant AND e.action IN ('party.merged','party.merge_received')
      AND NOT EXISTS(SELECT 1 FROM public.crm_party_merges m WHERE m.tenant_id=e.tenant_id AND m.merge_id::text=e.details->>'mergeId'
       AND e.target_id=CASE WHEN e.action='party.merged' THEN m.source_party_id ELSE m.target_party_id END))
     OR EXISTS(SELECT 1 FROM wimblo_platform.sensitive_audit a WHERE a.tenant_id=tenant AND a.action='party.merge.committed'
      AND NOT EXISTS(SELECT 1 FROM public.crm_party_merges m WHERE m.tenant_id=a.tenant_id AND m.merge_id=a.transaction_key AND m.source_party_id::text=a.target_id)) THEN
     RAISE EXCEPTION 'Restored merge history has no matching receipt' USING ERRCODE='23514',CONSTRAINT='crm_merge_restore_invalid';
    END IF;
    FOR entry IN SELECT * FROM public.crm_party_merges WHERE tenant_id=tenant ORDER BY merge_id LOOP
     IF NOT EXISTS(SELECT 1 FROM wimblo_platform.memberships WHERE tenant_id=tenant AND identity_id=entry.actor_identity_id) THEN RAISE EXCEPTION 'Restored merge actor is missing' USING ERRCODE='23514',CONSTRAINT='crm_merge_restore_invalid'; END IF;
     FOR snap,expected_id,expected_party_version,expected_subject_version IN VALUES
      (entry.source_snapshot,entry.source_party_id,entry.source_expected_version,entry.source_subject_expected_version),
      (entry.target_snapshot,entry.target_party_id,entry.target_expected_version,entry.target_subject_expected_version)
     LOOP
      IF NOT COALESCE(
       jsonb_typeof(snap->'party')='object' AND jsonb_typeof(snap->'subtype')='object' AND jsonb_typeof(snap->'subject')='object' AND
       snap->'party'->>'tenant_id'=tenant::text AND snap->'subtype'->>'tenant_id'=tenant::text AND snap->'subject'->>'tenant_id'=tenant::text AND
       snap->'party'->>'party_id'=expected_id::text AND snap->'subtype'->>'party_id'=expected_id::text AND snap->'subject'->>'party_id'=expected_id::text AND snap->'subject'->>'subject_id'=expected_id::text AND
       snap->'party'->>'status'='active' AND snap->'party'->>'party_type' IN('person','organization') AND snap->'subject'->>'subject_type'='party' AND
       snap->'subject'->'owner_identity_id'='null'::jsonb AND snap->'subject'->'lead_id'='null'::jsonb AND snap->'subject'->'opportunity_id'='null'::jsonb AND
       snap->'party'->>'version'=expected_party_version::text AND snap->'subject'->>'version'=expected_subject_version::text,false)
      THEN RAISE EXCEPTION 'Restored merge snapshots are inconsistent' USING ERRCODE='23514',CONSTRAINT='crm_merge_restore_invalid'; END IF;
     END LOOP;
     SELECT to_jsonb(p),CASE WHEN p.party_type='person' THEN to_jsonb(pe) ELSE to_jsonb(o) END,to_jsonb(s) INTO source_now,source_subtype,source_subject FROM public.parties p LEFT JOIN public.people pe ON pe.tenant_id=p.tenant_id AND pe.party_id=p.party_id LEFT JOIN public.organizations o ON o.tenant_id=p.tenant_id AND o.party_id=p.party_id LEFT JOIN public.crm_subjects s ON s.tenant_id=p.tenant_id AND s.party_id=p.party_id WHERE p.tenant_id=tenant AND p.party_id=entry.source_party_id;
     SELECT to_jsonb(p),CASE WHEN p.party_type='person' THEN to_jsonb(pe) ELSE to_jsonb(o) END,to_jsonb(s) INTO target_now,target_subtype,target_subject FROM public.parties p LEFT JOIN public.people pe ON pe.tenant_id=p.tenant_id AND pe.party_id=p.party_id LEFT JOIN public.organizations o ON o.tenant_id=p.tenant_id AND o.party_id=p.party_id LEFT JOIN public.crm_subjects s ON s.tenant_id=p.tenant_id AND s.party_id=p.party_id WHERE p.tenant_id=tenant AND p.party_id=entry.target_party_id;
     IF NOT COALESCE(
      entry.source_snapshot->'party'->>'party_type'=entry.target_snapshot->'party'->>'party_type' AND
      source_now->>'status'='merged' AND source_now->>'version'=entry.source_version::text AND source_subject->>'version'=entry.source_subject_version::text AND
      (source_now->>'updated_at')::timestamptz=entry.created_at AND (source_subject->>'updated_at')::timestamptz=entry.created_at AND
      (source_now-ARRAY['status','version','created_at','updated_at'])=((entry.source_snapshot->'party')-ARRAY['status','version','created_at','updated_at']) AND (source_now->>'created_at')::timestamptz=(entry.source_snapshot->'party'->>'created_at')::timestamptz AND
      (source_subtype-ARRAY['created_at','updated_at'])=((entry.source_snapshot->'subtype')-ARRAY['created_at','updated_at']) AND (source_subtype->>'created_at')::timestamptz=(entry.source_snapshot->'subtype'->>'created_at')::timestamptz AND (source_subtype->>'updated_at')::timestamptz=(entry.source_snapshot->'subtype'->>'updated_at')::timestamptz AND
      (source_subject-ARRAY['version','created_at','updated_at'])=((entry.source_snapshot->'subject')-ARRAY['version','created_at','updated_at']) AND (source_subject->>'created_at')::timestamptz=(entry.source_snapshot->'subject'->>'created_at')::timestamptz AND
      jsonb_typeof(target_subtype)='object' AND
      target_now->>'status'<>'merged' AND target_now->>'party_type'=entry.target_snapshot->'party'->>'party_type' AND (target_now->>'version')::integer>=entry.target_version AND
      target_subject->>'subject_id'=entry.target_party_id::text AND target_subject->>'subject_type'=entry.target_snapshot->'subject'->>'subject_type' AND (target_subject->>'version')::integer>=entry.target_subject_version AND
      entry.source_version=entry.source_expected_version+1 AND entry.target_version=entry.target_expected_version+1 AND entry.source_subject_version=entry.source_subject_expected_version+1 AND entry.target_subject_version=entry.target_subject_expected_version+1,false)
     THEN RAISE EXCEPTION 'Restored merge identities or versions are inconsistent' USING ERRCODE='23514',CONSTRAINT='crm_merge_restore_invalid'; END IF;
     FOR reference_table,reference_column IN VALUES
      ('contact_points','party_id'),('relationships','from_party_id'),('relationships','to_party_id'),('leads','party_id'),('opportunities','party_id'),
      ('crm_import_source_mappings','target_subject_id'),('crm_activities','subject_id'),('crm_tasks','subject_id'),('crm_task_events','subject_id'),('crm_notes','subject_id'),('crm_note_revisions','subject_id'),('crm_attachment_links','subject_id'),('crm_ownership_events','subject_id'),('crm_documents','subject_id'),('crm_document_scans','subject_id'),
      ('fundraising_pledges','party_id'),('fundraising_gifts','party_id'),('fundraising_receipts','party_id'),('fundraising_annual_receipts','party_id'),('grant_applications','funder_party_id')
     LOOP
      EXECUTE format('SELECT EXISTS(SELECT 1 FROM public.%I WHERE tenant_id=$1 AND %I=$2)',reference_table,reference_column) INTO has_reference USING tenant,entry.source_party_id;
      IF has_reference THEN RAISE EXCEPTION 'Restored merged source has an unsupported reference' USING ERRCODE='23514',CONSTRAINT='crm_merge_restore_invalid'; END IF;
     END LOOP;
     IF EXISTS(SELECT 1 FROM public.crm_saved_reports WHERE tenant_id=tenant AND strpos(definition::text,entry.source_party_id::text)>0) OR EXISTS(SELECT 1 FROM wimblo_platform.durable_jobs WHERE tenant_id=tenant AND strpos(payload::text,entry.source_party_id::text)>0) THEN RAISE EXCEPTION 'Restored merged source has an unsupported logical reference' USING ERRCODE='23514',CONSTRAINT='crm_merge_restore_invalid'; END IF;
     IF NOT EXISTS(SELECT 1 FROM public.party_events WHERE tenant_id=tenant AND target_type='party' AND target_id=entry.source_party_id AND action='party.merged' AND actor_identity_id=entry.actor_identity_id AND at=entry.created_at AND details=jsonb_build_object('mergeId',entry.merge_id,'targetPartyId',entry.target_party_id,'reason',entry.reason)) OR
        NOT EXISTS(SELECT 1 FROM public.party_events WHERE tenant_id=tenant AND target_type='party' AND target_id=entry.target_party_id AND action='party.merge_received' AND actor_identity_id=entry.actor_identity_id AND at=entry.created_at AND details=jsonb_build_object('mergeId',entry.merge_id,'sourcePartyId',entry.source_party_id,'reason',entry.reason)) OR
        NOT EXISTS(SELECT 1 FROM wimblo_platform.sensitive_audit WHERE tenant_id=tenant AND transaction_key=entry.merge_id AND target_type='party' AND target_id=entry.source_party_id::text AND action='party.merge.committed' AND actor_identity_id=entry.actor_identity_id AND details=jsonb_build_object('mergeId',entry.merge_id,'sourcePartyId',entry.source_party_id,'targetPartyId',entry.target_party_id,'reason',entry.reason,'policy',entry.policy_version))
     THEN RAISE EXCEPTION 'Restored merge history is incomplete' USING ERRCODE='23514',CONSTRAINT='crm_merge_restore_invalid'; END IF;
    END LOOP;
   END $fn$`,
  `CREATE FUNCTION wimblo_crm_merge_inventory_fingerprint() RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $fn$
    WITH RECURSIVE protected_graph(oid) AS (
     SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE (n.nspname='public' AND c.relkind IN('r','p')) OR (n.nspname='wimblo_platform' AND c.relname='durable_jobs')
     UNION SELECT k.conrelid FROM pg_constraint k JOIN protected_graph g ON k.confrelid=g.oid WHERE k.contype='f'
    )
    SELECT md5(string_agg(entry,E'\\n' ORDER BY entry)) FROM (
     SELECT 'table:'||c.relname||':'||c.relrowsecurity||':'||c.relforcerowsecurity AS entry FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN('r','p')
     UNION ALL SELECT 'column:'||c.relname||':'||a.attname||':'||format_type(a.atttypid,a.atttypmod)||':'||a.attnotnull FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN('r','p') AND a.attnum>0 AND NOT a.attisdropped
     UNION ALL SELECT 'constraint:'||c.relname||':'||k.conname||':'||pg_get_constraintdef(k.oid) FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
     UNION ALL SELECT 'incoming-fk:'||n.nspname||':'||c.relname||':'||k.conname||':'||pg_get_constraintdef(k.oid)||':'||k.convalidated::text FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE k.contype='f' AND k.confrelid IN(SELECT oid FROM protected_graph)
     UNION ALL SELECT 'trigger:'||c.relname||':'||t.tgname||':'||t.tgenabled::text||':'||pg_get_triggerdef(t.oid) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE NOT t.tgisinternal AND (n.nspname='public' OR c.relname='durable_jobs' AND n.nspname='wimblo_platform')
     UNION ALL SELECT 'index:'||tablename||':'||indexname||':'||indexdef FROM pg_indexes WHERE schemaname='public'
     UNION ALL SELECT 'policy:'||tablename||':'||policyname||':'||COALESCE(qual,'')||':'||COALESCE(with_check,'') FROM pg_policies WHERE schemaname='public'
     UNION ALL SELECT 'function:'||p.proname||':'||pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname LIKE 'wimblo_crm_%' AND p.proname NOT IN('wimblo_crm_merge_inventory_ok','wimblo_crm_merge_inventory_fingerprint')
    ) inventory
   $fn$`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=31 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`,
  ...['wimblo_crm_write_gate()','wimblo_crm_merge_statement_guard()','wimblo_crm_merge_party_guard()','wimblo_crm_merge_reference_guard()','wimblo_crm_merge_ledger_guard()','wimblo_crm_merge_authorize(uuid,boolean)','wimblo_crm_merge_review(uuid,uuid)','wimblo_crm_merge_commit(uuid,jsonb,text,text,text,text)','wimblo_crm_merge_validate_restore()','wimblo_crm_merge_inventory_ok()','wimblo_crm_merge_inventory_fingerprint()'].map(signature=>`REVOKE ALL ON FUNCTION public.${signature} FROM PUBLIC`)
 ]),
 migration(32,'core-scheduled-report-snapshots',[
  // Refuse to bless any unrelated schema changes when refreshing the duplicate review inventory.
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'Resolve schema drift before installing scheduled reports' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE crm_report_schedules(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    schedule_id uuid NOT NULL,
    report_id uuid NOT NULL,
    report_version integer NOT NULL CHECK (report_version>0),
    owner_identity_id uuid NOT NULL,
    due_at timestamptz NOT NULL CHECK (isfinite(due_at)),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN('pending','ready','cancelled','failed')),
    result jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz,
    version integer NOT NULL DEFAULT 1,
    PRIMARY KEY (tenant_id,schedule_id),
    CONSTRAINT crm_report_schedule_unique_due UNIQUE (tenant_id,owner_identity_id,report_id,report_version,due_at),
    FOREIGN KEY (tenant_id,report_id) REFERENCES crm_saved_reports(tenant_id,report_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,owner_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    CHECK (due_at>created_at AND isfinite(created_at) AND isfinite(updated_at) AND updated_at>=created_at),
    CHECK ((status='pending' AND version=1 AND completed_at IS NULL)
        OR (status<>'pending' AND version=2 AND completed_at IS NOT NULL AND isfinite(completed_at) AND completed_at>=created_at AND updated_at=completed_at)),
    CHECK ((status='ready')=(result IS NOT NULL)),
    CHECK (status<>'ready' OR (completed_at>=due_at AND COALESCE(
       jsonb_typeof(result)='object' AND result ?& ARRAY['dataset','rows','truncated'] AND
       result-ARRAY['dataset','rows','truncated']='{}'::jsonb AND
       jsonb_typeof(result->'dataset')='string' AND jsonb_typeof(result->'truncated')='boolean' AND
       jsonb_typeof(result->'rows')='array' AND jsonb_array_length(result->'rows')<=1000 AND
       octet_length(result::text)<=10485760,false)))
   )`,
  `CREATE INDEX crm_report_schedules_due ON crm_report_schedules(tenant_id,due_at,schedule_id) WHERE status='pending'`,
  `CREATE INDEX crm_report_schedules_owner ON crm_report_schedules(tenant_id,owner_identity_id,created_at DESC,schedule_id)`,
  `CREATE INDEX crm_report_schedules_report ON crm_report_schedules(tenant_id,report_id)`,
  `ALTER TABLE crm_report_schedules ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE crm_report_schedules FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY crm_report_schedules_tenant_isolation ON crm_report_schedules USING (tenant_id=wimblo_current_tenant()) WITH CHECK (tenant_id=wimblo_current_tenant())`,
  // Hold eligibility stable through publication without granting tenant sessions access to memberships.
  `CREATE FUNCTION wimblo_crm_schedule_role(p_owner uuid) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   DECLARE tenant uuid:=public.wimblo_current_tenant(); current_role_name text;
   BEGIN
    PERFORM public.wimblo_crm_write_gate();
    SELECT m.role INTO current_role_name FROM public.tenants t
     JOIN wimblo_platform.memberships m ON m.tenant_id=t.tenant_id
     JOIN wimblo_platform.global_identities i ON i.identity_id=m.identity_id AND i.status='active'
     JOIN wimblo_platform.tenant_modules c ON c.tenant_id=t.tenant_id AND c.module_key='core'
     WHERE t.tenant_id=tenant AND t.status='active' AND m.identity_id=p_owner AND m.status='active'
       AND m.role IN('owner','admin') AND c.state='enabled'
     FOR SHARE OF t,m,i,c;
    RETURN current_role_name;
   END $fn$`,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_schedule_role(uuid) FROM PUBLIC`,
  `CREATE FUNCTION wimblo_crm_schedule_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE report record;
   BEGIN
    IF TG_OP IN ('DELETE','TRUNCATE') THEN
     RAISE EXCEPTION 'Scheduled report history cannot be deleted' USING ERRCODE='42501';
    END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Scheduled report tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF TG_OP='UPDATE' AND (OLD.status<>'pending' OR NEW.status='pending' OR
       (OLD.tenant_id,OLD.schedule_id,OLD.report_id,OLD.report_version,OLD.owner_identity_id,OLD.due_at,OLD.created_at)
        IS DISTINCT FROM (NEW.tenant_id,NEW.schedule_id,NEW.report_id,NEW.report_version,NEW.owner_identity_id,NEW.due_at,NEW.created_at)) THEN
     RAISE EXCEPTION 'Invalid scheduled report transition' USING ERRCODE='23514';
    END IF;
    SELECT dataset,version,state,kind INTO report FROM public.crm_saved_reports
     WHERE tenant_id=NEW.tenant_id AND report_id=NEW.report_id FOR SHARE;
    IF NOT FOUND OR report.version<NEW.report_version OR report.kind<>'report' OR
       (NEW.status='ready' AND report.version=NEW.report_version AND NEW.result->>'dataset' IS DISTINCT FROM report.dataset) THEN
     RAISE EXCEPTION 'Scheduled report reference is inconsistent' USING ERRCODE='23514';
    END IF;
    -- Owner-only restoration may replay completed rows, superseded reports and former owners.
    -- Foreign keys, version floors, tenant and result constraints still apply.
    IF TG_OP='INSERT' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN NEW; END IF;
    IF TG_OP='INSERT' AND NEW.status<>'pending' THEN
     RAISE EXCEPTION 'New scheduled reports must be pending' USING ERRCODE='23514';
    END IF;
    IF NEW.status IN('pending','ready') THEN
     IF public.wimblo_crm_schedule_role(NEW.owner_identity_id) IS NULL THEN
      RAISE EXCEPTION 'Current schedule authorization required' USING ERRCODE='42501';
     END IF;
     IF report.version<>NEW.report_version OR report.state<>'active' THEN
      RAISE EXCEPTION 'Saved report changed' USING ERRCODE='23505';
     END IF;
    END IF;
    RETURN NEW;
   END $fn$`,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_schedule_guard() FROM PUBLIC`,
  `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON crm_report_schedules FOR EACH STATEMENT EXECUTE FUNCTION wimblo_crm_merge_statement_guard()`,
  `CREATE TRIGGER crm_report_schedule_transition BEFORE INSERT OR UPDATE OR DELETE ON crm_report_schedules FOR EACH ROW EXECUTE FUNCTION wimblo_crm_schedule_guard()`,
  `CREATE TRIGGER crm_report_schedule_no_truncate BEFORE TRUNCATE ON crm_report_schedules FOR EACH STATEMENT EXECUTE FUNCTION wimblo_crm_schedule_guard()`,
  // A schedule references only a saved report and owner. A completed result is historical output,
  // never a live party reference. The saved definition remains covered by migration 31.
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=32 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(33,'core-directory-customization',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'Resolve schema drift before installing directory customization' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE crm_field_definitions(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    field_id uuid NOT NULL,
    label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 80 AND label=btrim(label) AND label !~ '[[:cntrl:]]'),
    field_type text NOT NULL CHECK (field_type IN ('text','number','date','boolean')),
    owner_identity_id uuid NOT NULL,
    version integer NOT NULL DEFAULT 1 CHECK (version=1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,field_id),
    FOREIGN KEY (tenant_id,owner_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
   )`,
  `CREATE UNIQUE INDEX crm_fields_label ON crm_field_definitions(tenant_id,normalize(lower(label),NFC))`,
  `CREATE TABLE crm_party_profiles(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    party_id uuid NOT NULL,
    field_values jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(field_values)='object' AND octet_length(field_values::text)<=160000),
    tags text[] NOT NULL DEFAULT '{}' CHECK (cardinality(tags)<=50 AND COALESCE(array_ndims(tags),1)=1),
    lists text[] NOT NULL DEFAULT '{}' CHECK (cardinality(lists)<=50 AND COALESCE(array_ndims(lists),1)=1),
    updated_by_identity_id uuid NOT NULL,
    version integer NOT NULL DEFAULT 1 CHECK (version>=1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,party_id),
    FOREIGN KEY (tenant_id,party_id) REFERENCES parties(tenant_id,party_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,updated_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
   )`,
  `CREATE INDEX crm_profile_tags ON crm_party_profiles USING gin(tags)`,
  `CREATE INDEX crm_profile_lists ON crm_party_profiles USING gin(lists)`,
  `CREATE TABLE crm_directory_views(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    view_id uuid NOT NULL,
    owner_identity_id uuid NOT NULL,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80 AND name=btrim(name) AND name !~ '[[:cntrl:]]'),
    definition jsonb NOT NULL CHECK (jsonb_typeof(definition)='object' AND octet_length(definition::text)<=4096),
    state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','archived')),
    version integer NOT NULL DEFAULT 1 CHECK (version>=1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,view_id),
    FOREIGN KEY (tenant_id,owner_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
   )`,
  `CREATE UNIQUE INDEX crm_directory_view_names ON crm_directory_views(tenant_id,owner_identity_id,normalize(lower(name),NFC)) WHERE state='active'`,
  `CREATE INDEX crm_directory_view_owner ON crm_directory_views(tenant_id,owner_identity_id,updated_at DESC,view_id) WHERE state='active'`,
  `CREATE FUNCTION wimblo_crm_customization_role(p_actor uuid) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   DECLARE tenant uuid:=public.wimblo_current_tenant(); actor_role text;
   BEGIN
    PERFORM public.wimblo_crm_write_gate();
    SELECT m.role INTO actor_role FROM public.tenants t
     JOIN wimblo_platform.memberships m ON m.tenant_id=t.tenant_id
     JOIN wimblo_platform.global_identities i ON i.identity_id=m.identity_id AND i.status='active'
     JOIN wimblo_platform.tenant_modules c ON c.tenant_id=t.tenant_id AND c.module_key='core'
     WHERE t.tenant_id=tenant AND t.status='active' AND m.identity_id=p_actor AND m.status='active'
       AND m.role IN('owner','admin','staff','viewer') AND c.state='enabled'
     FOR SHARE OF t,m,i,c;
    RETURN actor_role;
   END $fn$`,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_customization_role(uuid) FROM PUBLIC`,
  // The statement gate serializes row limits with profile and merge writes. Owner restore may
  // import a historical version and author, but never skips field validation or the merge guard.
  `CREATE FUNCTION wimblo_crm_customization_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    tenant uuid:=public.wimblo_current_tenant();
    actor uuid:=NULLIF(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=TG_OP='INSERT' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    actor_role text; field record; item text; group_values text[]; parsed_date date;
   BEGIN
    IF TG_OP IN ('DELETE','TRUNCATE') OR (TG_OP='UPDATE' AND TG_TABLE_NAME='crm_field_definitions') THEN
     RAISE EXCEPTION 'Directory history cannot be removed' USING ERRCODE='42501';
    END IF;
    IF NEW.tenant_id IS DISTINCT FROM tenant THEN RAISE EXCEPTION 'Tenant mismatch' USING ERRCODE='42501'; END IF;
    IF NOT restoring THEN
     actor_role:=public.wimblo_crm_customization_role(actor);
     IF actor_role IS NULL THEN RAISE EXCEPTION 'Active Core membership required' USING ERRCODE='42501'; END IF;
     IF TG_OP='INSERT' AND NEW.version<>1 OR TG_OP='UPDATE' AND
       (NEW.version<>OLD.version+1 OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.tenant_id<>OLD.tenant_id) THEN
      RAISE EXCEPTION 'Invalid customization version or identity' USING ERRCODE='23514';
     END IF;
    END IF;
    IF TG_TABLE_NAME='crm_field_definitions' THEN
     IF NOT restoring AND (actor_role NOT IN ('owner','admin') OR actor IS DISTINCT FROM NEW.owner_identity_id) THEN
      RAISE EXCEPTION 'Field administration requires a current administrator' USING ERRCODE='42501';
     END IF;
     IF (SELECT count(*) FROM public.crm_field_definitions WHERE tenant_id=tenant)>=50 THEN
      RAISE EXCEPTION 'The tenant field limit is 50' USING ERRCODE='23514';
     END IF;
    ELSIF TG_TABLE_NAME='crm_directory_views' THEN
     IF NOT restoring AND (actor IS DISTINCT FROM NEW.owner_identity_id OR (TG_OP='UPDATE' AND actor IS DISTINCT FROM OLD.owner_identity_id)) THEN
      RAISE EXCEPTION 'Personal view owner mismatch' USING ERRCODE='42501';
     END IF;
     IF TG_OP='UPDATE' AND (OLD.view_id<>NEW.view_id OR OLD.state='archived') OR
        TG_OP='INSERT' AND NOT restoring AND NEW.state<>'active' THEN
      RAISE EXCEPTION 'Invalid personal view transition' USING ERRCODE='23514';
     END IF;
     IF TG_OP='INSERT' AND NEW.state='active' AND (SELECT count(*) FROM public.crm_directory_views WHERE tenant_id=tenant AND owner_identity_id=NEW.owner_identity_id AND state='active')>=50 THEN
      RAISE EXCEPTION 'The active personal view limit is 50' USING ERRCODE='23514';
     END IF;
     FOR field IN SELECT key,value FROM jsonb_each(NEW.definition) LOOP
      item:=field.value#>>'{}';
      IF jsonb_typeof(field.value)<>'string' OR field.key NOT IN ('type','search','tag','list') OR
         field.key='type' AND item NOT IN ('person','organization') OR
         item<>btrim(item) OR item ~ '[[:cntrl:]]' OR char_length(item) NOT BETWEEN 1 AND (CASE WHEN field.key='search' THEN 200 ELSE 80 END) THEN
       RAISE EXCEPTION 'Invalid personal directory view' USING ERRCODE='23514';
      END IF;
     END LOOP;
    ELSE
     IF NOT restoring AND (actor_role='viewer' OR actor IS DISTINCT FROM NEW.updated_by_identity_id) THEN
      RAISE EXCEPTION 'A current profile editor is required' USING ERRCODE='42501';
     END IF;
     IF NOT restoring AND NOT EXISTS(SELECT 1 FROM public.parties WHERE tenant_id=tenant AND party_id=NEW.party_id AND status='active') THEN
      RAISE EXCEPTION 'Profiles require an active party' USING ERRCODE='23505';
     END IF;
     -- An upsert to clear a saved profile also fires BEFORE INSERT. Preserve that row's version.
     IF TG_OP='INSERT' AND NEW.version=1 AND NEW.field_values='{}'::jsonb AND cardinality(NEW.tags)=0 AND cardinality(NEW.lists)=0 AND
        NOT EXISTS(SELECT 1 FROM public.crm_party_profiles WHERE tenant_id=tenant AND party_id=NEW.party_id) THEN
      RAISE EXCEPTION 'An initial profile must have content' USING ERRCODE='23514';
     END IF;
     IF TG_OP='UPDATE' AND NEW.party_id<>OLD.party_id THEN RAISE EXCEPTION 'Profile party cannot change' USING ERRCODE='23514'; END IF;
     FOR group_values IN SELECT NEW.tags UNION ALL SELECT NEW.lists LOOP
      IF cardinality(group_values)>50 OR COALESCE(array_ndims(group_values),1)<>1 OR COALESCE(array_lower(group_values,1),1)<>1 OR
         EXISTS(SELECT 1 FROM unnest(group_values) v WHERE v IS NULL OR char_length(v) NOT BETWEEN 1 AND 80 OR v<>btrim(v) OR v ~ '[[:cntrl:],]') OR
         (SELECT count(DISTINCT normalize(lower(v),NFC)) FROM unnest(group_values) v)<>cardinality(group_values) THEN
       RAISE EXCEPTION 'Invalid or duplicate tag or list name' USING ERRCODE='23514';
      END IF;
     END LOOP;
     -- Definitions cannot be removed or retyped. At most 50 distinct tenant-owned keys are valid.
     FOR field IN SELECT kv.value,d.field_type FROM jsonb_each(NEW.field_values) kv
      LEFT JOIN public.crm_field_definitions d ON d.tenant_id=tenant AND d.field_id::text=kv.key LOOP
      item:=field.value#>>'{}';
      IF field.field_type IS NULL OR
         field.field_type='boolean' AND jsonb_typeof(field.value)<>'boolean' OR
         field.field_type='text' AND (jsonb_typeof(field.value)<>'string' OR char_length(item) NOT BETWEEN 1 AND 500 OR item<>btrim(item) OR item ~ '[[:cntrl:]]') OR
         field.field_type='number' AND jsonb_typeof(field.value)<>'number' OR
         field.field_type='date' AND (jsonb_typeof(field.value)<>'string' OR item !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$') THEN
       RAISE EXCEPTION 'Unknown or mistyped custom field' USING ERRCODE='23514';
      END IF;
      IF field.field_type='number' AND abs(item::numeric)>9007199254740991 THEN
       RAISE EXCEPTION 'Custom number exceeds the safe range' USING ERRCODE='23514';
      END IF;
      IF field.field_type='date' THEN
       BEGIN
        parsed_date:=item::date;
       EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format THEN
        RAISE EXCEPTION 'Invalid custom field calendar day' USING ERRCODE='23514';
       END;
      END IF;
     END LOOP;
    END IF;
    RETURN NEW;
   END $fn$`,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_customization_guard() FROM PUBLIC`,
  ...['crm_field_definitions','crm_party_profiles','crm_directory_views'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id=wimblo_current_tenant()) WITH CHECK (tenant_id=wimblo_current_tenant())`,
   `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION wimblo_crm_merge_statement_guard()`,
   `CREATE TRIGGER crm_profile_validate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION wimblo_crm_customization_guard()`,
   `CREATE TRIGGER crm_profile_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION wimblo_crm_customization_guard()`
  ]),
  // Actor-scoped directory requests see personal rows only. Tenant backup reads have no
  // actor context and must preserve every owner's views, including archived rows.
  `CREATE POLICY crm_directory_views_personal ON crm_directory_views AS RESTRICTIVE FOR SELECT USING (
    NULLIF(current_setting('wimblo.actor_identity_id',true),'') IS NULL OR
    owner_identity_id=NULLIF(current_setting('wimblo.actor_identity_id',true),'')::uuid)`,
  `CREATE TRIGGER crm_merge_reference_guard BEFORE INSERT OR UPDATE OR DELETE ON crm_party_profiles FOR EACH ROW EXECUTE FUNCTION wimblo_crm_merge_reference_guard()`,
  // Keep the original review logic private. Both the API preview and guarded commit call the
  // extended entry point, after taking the same transaction gate as profile writers.
  `ALTER FUNCTION public.wimblo_crm_merge_review(uuid,uuid) RENAME TO wimblo_crm_merge_review_v31`,
  `DO $ddl$ DECLARE recipient name; BEGIN
    FOR recipient IN SELECT DISTINCT r.rolname FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) acl
     JOIN pg_roles r ON r.oid=acl.grantee
     WHERE p.oid='public.wimblo_crm_merge_review_v31(uuid,uuid)'::regprocedure AND acl.grantee<>p.proowner LOOP
     EXECUTE format('REVOKE ALL ON FUNCTION public.wimblo_crm_merge_review_v31(uuid,uuid) FROM %I',recipient);
    END LOOP;
   END $ddl$`,
  `CREATE FUNCTION wimblo_crm_merge_review(p_source uuid,p_target uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   DECLARE review jsonb;
   BEGIN
    review:=public.wimblo_crm_merge_review_v31(p_source,p_target);
    IF EXISTS(SELECT 1 FROM public.crm_party_profiles WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target)) THEN
     RETURN review||jsonb_build_object('eligible',false);
    END IF;
    RETURN review;
   END $fn$`,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_merge_review(uuid,uuid) FROM PUBLIC`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=33 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(34,'core-teams-and-permission-profiles',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'Resolve schema drift before installing Core teams' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE wimblo_platform.core_teams(
    tenant_id uuid NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
    team_id uuid NOT NULL,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80 AND name !~ '(^[[:space:]]|[[:space:]]$|[[:cntrl:]])'),
    version integer NOT NULL DEFAULT 1 CHECK (version>=1),
    archived boolean NOT NULL DEFAULT false,
    PRIMARY KEY(tenant_id,team_id)
   )`,
  `CREATE UNIQUE INDEX core_team_names ON wimblo_platform.core_teams(tenant_id,normalize(lower(name),NFC))`,
  `CREATE TABLE wimblo_platform.core_team_members(
    tenant_id uuid NOT NULL,
    team_id uuid NOT NULL,
    identity_id uuid NOT NULL,
    PRIMARY KEY(tenant_id,team_id,identity_id),
    FOREIGN KEY(tenant_id,team_id) REFERENCES wimblo_platform.core_teams(tenant_id,team_id) ON DELETE RESTRICT,
    FOREIGN KEY(tenant_id,identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
   )`,
  `CREATE INDEX core_team_members_identity ON wimblo_platform.core_team_members(tenant_id,identity_id,team_id)`,
  `REVOKE ALL ON wimblo_platform.core_teams,wimblo_platform.core_team_members FROM PUBLIC`,
  `ALTER TABLE wimblo_platform.memberships
    ADD COLUMN core_profile text NOT NULL DEFAULT 'member' CHECK (core_profile IN ('member','manager')),
    ADD COLUMN core_export boolean NOT NULL DEFAULT false,
    ADD COLUMN core_bulk boolean NOT NULL DEFAULT false,
    ADD COLUMN core_title text CHECK (char_length(core_title) BETWEEN 1 AND 60 AND core_title !~ '(^[[:space:]]|[[:space:]]$|[[:cntrl:]])'),
    ADD CONSTRAINT core_profile_scope CHECK (
     (core_profile='manager' AND role='staff' AND status='active') OR
     (core_profile='member' AND NOT core_export AND NOT core_bulk AND core_title IS NULL)
    )`,
  `CREATE FUNCTION wimblo_platform.reset_core_profile() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   BEGIN
    NEW.core_profile:='member';
    NEW.core_export:=false;
    NEW.core_bulk:=false;
    NEW.core_title:=NULL;
    RETURN NEW;
   END $fn$`,
  `REVOKE ALL ON FUNCTION wimblo_platform.reset_core_profile() FROM PUBLIC`,
  `CREATE TRIGGER reset_core_profile BEFORE UPDATE OF role,status ON wimblo_platform.memberships
    FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role OR OLD.status IS DISTINCT FROM NEW.status)
    EXECUTE FUNCTION wimblo_platform.reset_core_profile()`,
  // Reuse the Core gate and row locks on the tenant, module, identity and membership until commit.
  `CREATE FUNCTION public.wimblo_crm_manager_granted(p_actor uuid,p_version integer,p_capability text) RETURNS boolean
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   BEGIN
    IF p_actor IS NULL OR p_actor::text IS DISTINCT FROM current_setting('wimblo.actor_identity_id',true) THEN RETURN false; END IF;
    IF public.wimblo_crm_customization_role(p_actor) IS DISTINCT FROM 'staff' THEN RETURN false; END IF;
    RETURN EXISTS(
     SELECT 1 FROM wimblo_platform.memberships m
     WHERE m.tenant_id=public.wimblo_current_tenant() AND m.identity_id=p_actor AND m.version=p_version
      AND m.core_profile='manager'
      AND CASE p_capability WHEN 'export' THEN m.core_export WHEN 'bulk' THEN m.core_bulk ELSE false END
    );
   END $fn$`,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_manager_granted(uuid,integer,text) FROM PUBLIC`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=34 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(35,'core-connections-and-outbound-notices',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'Resolve schema drift before installing Core connections' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE public.crm_connections(
    tenant_id uuid PRIMARY KEY REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
    credential_id uuid NOT NULL,
    key_hash text CHECK(key_hash ~ '^[a-f0-9]{64}$'),
    version integer NOT NULL DEFAULT 1 CHECK(version>=1),
    enabled boolean NOT NULL DEFAULT false,
    notices_enabled boolean NOT NULL DEFAULT false,
    updated_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL CHECK(isfinite(expires_at)),
    CHECK(enabled=(key_hash IS NOT NULL)),
    CHECK(enabled OR NOT notices_enabled)
   )`,
  // The IDs describe a historical event. Neither rotation nor party retirement rewrites its identity.
  `CREATE TABLE public.crm_notices(
    tenant_id uuid NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
    event_id uuid NOT NULL DEFAULT gen_random_uuid(),
    credential_id uuid NOT NULL,
    party_id uuid NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sent','failed','cancelled')),
    attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
    next_at timestamptz DEFAULT now(),
    version integer NOT NULL DEFAULT 1 CHECK(version>=1),
    PRIMARY KEY(tenant_id,event_id),
    CHECK(status<>'pending' OR next_at IS NOT NULL)
   )`,
  `CREATE INDEX crm_notices_due ON public.crm_notices(tenant_id,credential_id,next_at,event_id) WHERE status='pending'`,
  `CREATE INDEX crm_notices_history ON public.crm_notices(tenant_id,occurred_at DESC,event_id DESC)`,
  ...['crm_connections','crm_notices'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON public.${table} USING (tenant_id=public.wimblo_current_tenant()) WITH CHECK (tenant_id=public.wimblo_current_tenant())`
  ]),
  `CREATE FUNCTION public.wimblo_crm_connection_enabled() RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   BEGIN
    PERFORM public.wimblo_crm_write_gate();
    PERFORM 1 FROM public.tenants t JOIN wimblo_platform.tenant_modules c ON c.tenant_id=t.tenant_id
     WHERE t.tenant_id=public.wimblo_current_tenant() AND t.status='active' AND c.module_key='core' AND c.state='enabled'
     FOR SHARE OF t,c;
    RETURN FOUND;
   END $fn$`,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_connection_enabled() FROM PUBLIC`,
  // Only the party trigger may enqueue. Lock the current credential through commit so
  // concurrent rotation can never miss a previously queued event for the old credential.
  `CREATE FUNCTION public.wimblo_crm_queue_notice() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   DECLARE connection public.crm_connections%ROWTYPE;
   BEGIN
    IF TG_OP='UPDATE' AND (OLD.party_type,OLD.display_name,OLD.status) IS NOT DISTINCT FROM (NEW.party_type,NEW.display_name,NEW.status) THEN RETURN NEW; END IF;
    SELECT * INTO connection FROM public.crm_connections WHERE tenant_id=NEW.tenant_id FOR SHARE;
    IF FOUND AND connection.enabled AND connection.notices_enabled AND connection.expires_at>clock_timestamp() THEN
     INSERT INTO public.crm_notices(tenant_id,credential_id,party_id) VALUES(NEW.tenant_id,connection.credential_id,NEW.party_id);
    END IF;
    RETURN NEW;
   END $fn$`,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_queue_notice() FROM PUBLIC`,
  `CREATE TRIGGER crm_party_notice AFTER INSERT OR UPDATE OF party_type,display_name,status ON public.parties
    FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_queue_notice()`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=35 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(36,'core-typed-imports-and-reviewed-reversal',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'Resolve schema drift before installing typed imports' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  // Extend the existing importer. Old writer SQL and existing people mappings retain their record UUID.
  `ALTER TABLE crm_import_batches ADD CONSTRAINT crm_import_batches_type_expand_check CHECK (entity_type IN ('people','organizations','contacts','relationships')) NOT VALID`,
  `ALTER TABLE crm_import_batches VALIDATE CONSTRAINT crm_import_batches_type_expand_check`,
  `ALTER TABLE crm_import_batches DROP CONSTRAINT crm_import_batches_entity_type_check`,
  `ALTER TABLE crm_import_batches RENAME CONSTRAINT crm_import_batches_type_expand_check TO crm_import_batches_entity_type_check`,
  `ALTER TABLE crm_import_source_mappings ADD CONSTRAINT crm_import_mappings_type_expand_check CHECK (entity_type IN ('people','organizations','contacts','relationships')) NOT VALID`,
  `ALTER TABLE crm_import_source_mappings VALIDATE CONSTRAINT crm_import_mappings_type_expand_check`,
  `ALTER TABLE crm_import_source_mappings DROP CONSTRAINT crm_import_source_mappings_entity_type_check`,
  `ALTER TABLE crm_import_source_mappings RENAME CONSTRAINT crm_import_mappings_type_expand_check TO crm_import_source_mappings_entity_type_check`,
  // Every mapping's last batch must be in the same tenant, source and entity type.
  `ALTER TABLE crm_import_batches ADD CONSTRAINT crm_import_batches_source_kind_key UNIQUE (tenant_id,batch_id,source_system,entity_type)`,
  `ALTER TABLE crm_import_source_mappings ADD CONSTRAINT crm_import_mappings_batch_scope_fk FOREIGN KEY (tenant_id,last_batch_id,source_system,entity_type) REFERENCES crm_import_batches(tenant_id,batch_id,source_system,entity_type) ON DELETE RESTRICT`,
  `ALTER TABLE crm_import_source_mappings DROP CONSTRAINT crm_import_source_mappings_tenant_id_last_batch_id_fkey`,
  // Real nullable FK columns, not generated columns: ordinary logical exports/restores include the complete row.
  // The trigger derives them from the existing public identity and cannot retarget a mapped source key.
  `ALTER TABLE crm_import_source_mappings ADD COLUMN party_subject_id uuid, ADD COLUMN person_target_id uuid, ADD COLUMN organization_target_id uuid, ADD COLUMN contact_target_id uuid, ADD COLUMN relationship_target_id uuid`,
  `CREATE FUNCTION wimblo_crm_import_mapping_target() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $fn$
    BEGIN
     IF TG_OP='UPDATE' AND (NEW.tenant_id,NEW.source_system,NEW.entity_type,NEW.external_key,NEW.target_subject_id)
         IS DISTINCT FROM (OLD.tenant_id,OLD.source_system,OLD.entity_type,OLD.external_key,OLD.target_subject_id) THEN
      RAISE EXCEPTION 'An import mapping cannot move to another source key or target' USING ERRCODE='23514', CONSTRAINT='crm_import_mapping_target_immutable';
     END IF;
     NEW.party_subject_id := CASE WHEN NEW.entity_type IN ('people','organizations') THEN NEW.target_subject_id ELSE NULL END;
     NEW.person_target_id := CASE WHEN NEW.entity_type='people' THEN NEW.target_subject_id ELSE NULL END;
     NEW.organization_target_id := CASE WHEN NEW.entity_type='organizations' THEN NEW.target_subject_id ELSE NULL END;
     NEW.contact_target_id := CASE WHEN NEW.entity_type='contacts' THEN NEW.target_subject_id ELSE NULL END;
     NEW.relationship_target_id := CASE WHEN NEW.entity_type='relationships' THEN NEW.target_subject_id ELSE NULL END;
     RETURN NEW;
    END
   $fn$`,
  `CREATE TRIGGER crm_import_mapping_target BEFORE INSERT OR UPDATE ON crm_import_source_mappings FOR EACH ROW EXECUTE FUNCTION wimblo_crm_import_mapping_target()`,
  // Backfill from the old constrained people identity without changing historical source hashes or versions.
  // The global owner may bypass RLS, but the existing CRM write and merge gates
  // still require the exact tenant on every mapping update. Keep those triggers on.
  `DO $ddl$ DECLARE scope uuid; previous text:=current_setting('wimblo.tenant_id',true);
    BEGIN
     FOR scope IN SELECT DISTINCT tenant_id FROM public.crm_import_source_mappings ORDER BY 1 LOOP
      PERFORM set_config('wimblo.tenant_id',scope::text,true);
      UPDATE public.crm_import_source_mappings SET party_subject_id=target_subject_id, person_target_id=target_subject_id
       WHERE tenant_id=scope;
     END LOOP;
     PERFORM set_config('wimblo.tenant_id',COALESCE(previous,''),true);
    END $ddl$`,
  `ALTER TABLE crm_import_source_mappings ADD CONSTRAINT crm_import_mapping_typed_targets CHECK (
    party_subject_id IS NOT DISTINCT FROM CASE WHEN entity_type IN ('people','organizations') THEN target_subject_id ELSE NULL END
    AND person_target_id IS NOT DISTINCT FROM CASE WHEN entity_type='people' THEN target_subject_id ELSE NULL END
    AND organization_target_id IS NOT DISTINCT FROM CASE WHEN entity_type='organizations' THEN target_subject_id ELSE NULL END
    AND contact_target_id IS NOT DISTINCT FROM CASE WHEN entity_type='contacts' THEN target_subject_id ELSE NULL END
    AND relationship_target_id IS NOT DISTINCT FROM CASE WHEN entity_type='relationships' THEN target_subject_id ELSE NULL END
   )`,
  `ALTER TABLE crm_import_source_mappings ADD CONSTRAINT crm_import_mapping_subject_fk FOREIGN KEY (tenant_id,party_subject_id) REFERENCES crm_subjects(tenant_id,subject_id) ON DELETE RESTRICT`,
  `ALTER TABLE crm_import_source_mappings ADD CONSTRAINT crm_import_mapping_person_fk FOREIGN KEY (tenant_id,person_target_id) REFERENCES people(tenant_id,party_id) ON DELETE RESTRICT`,
  `ALTER TABLE crm_import_source_mappings ADD CONSTRAINT crm_import_mapping_organization_fk FOREIGN KEY (tenant_id,organization_target_id) REFERENCES organizations(tenant_id,party_id) ON DELETE RESTRICT`,
  `ALTER TABLE crm_import_source_mappings ADD CONSTRAINT crm_import_mapping_contact_fk FOREIGN KEY (tenant_id,contact_target_id) REFERENCES contact_points(tenant_id,contact_id) ON DELETE RESTRICT`,
  `ALTER TABLE crm_import_source_mappings ADD CONSTRAINT crm_import_mapping_relationship_fk FOREIGN KEY (tenant_id,relationship_target_id) REFERENCES relationships(tenant_id,relationship_id) ON DELETE RESTRICT`,
  // Drop the old people-only FKs only after their conditional replacements are validated.
  `ALTER TABLE crm_import_source_mappings DROP CONSTRAINT crm_import_source_mappings_tenant_id_target_subject_id_fkey, DROP CONSTRAINT crm_import_source_mappings_tenant_id_target_subject_id_fkey1`,
  // A distinct marker retains ordinary historical inactive/merged CRM semantics and permits exact restores.
  // It is not an independent business status; once set, the original row is a permanent tombstone.
  ...[['parties','inactive'],['contact_points','retired'],['relationships','ended']].map(([table,status])=>
   `ALTER TABLE ${table} ADD COLUMN import_retired_at timestamptz, ADD CONSTRAINT ${table}_import_retirement_status CHECK (import_retired_at IS NULL OR status='${status}')`),
  `CREATE TABLE crm_import_reversals(
    tenant_id uuid NOT NULL,
    batch_id uuid NOT NULL,
    idempotency_key text NOT NULL CHECK (char_length(btrim(idempotency_key)) BETWEEN 1 AND 200 AND char_length(idempotency_key)<=200),
    actor_identity_id uuid NOT NULL,
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 300 AND char_length(reason)<=300),
    reversed_count integer NOT NULL CHECK (reversed_count BETWEEN 1 AND 1000),
    receipt jsonb NOT NULL CHECK ((
     jsonb_typeof(receipt)='object' AND octet_length(receipt::text)<=4096
     AND receipt-ARRAY['batchId','entityType','reversedCount','reversedAt','requestSha256']='{}'::jsonb
     AND jsonb_typeof(receipt->'batchId')='string' AND receipt->>'batchId'=batch_id::text
     AND jsonb_typeof(receipt->'entityType')='string' AND receipt->>'entityType' IN ('people','organizations','contacts','relationships')
     AND jsonb_typeof(receipt->'reversedCount')='number' AND receipt->'reversedCount'=to_jsonb(reversed_count)
     AND jsonb_typeof(receipt->'reversedAt')='string' AND receipt->>'reversedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'
     AND jsonb_typeof(receipt->'requestSha256')='string' AND receipt->>'requestSha256' ~ '^[a-f0-9]{64}$'
    ) IS TRUE),
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((receipt->>'reversedAt')::timestamptz=created_at),
    PRIMARY KEY (tenant_id,batch_id),
    UNIQUE (tenant_id,idempotency_key),
    FOREIGN KEY (tenant_id,batch_id) REFERENCES crm_import_batches(tenant_id,batch_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
   )`,
  `CREATE FUNCTION wimblo_crm_import_reversal_receipt() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $fn$
    DECLARE proven boolean;
    BEGIN
     IF TG_OP<>'INSERT' THEN
      RAISE EXCEPTION 'Import reversal receipt is append-only' USING ERRCODE='23514';
     END IF;
     IF NOT EXISTS(SELECT 1 FROM crm_import_batches b WHERE b.tenant_id=NEW.tenant_id AND b.batch_id=NEW.batch_id AND
         b.status='committed' AND b.entity_type=NEW.receipt->>'entityType' AND b.inserted_count=NEW.reversed_count AND
         b.row_count=NEW.reversed_count AND b.updated_count=0 AND b.unchanged_count=0 AND b.invalid_count=0) THEN
      RAISE EXCEPTION 'Import reversal receipt requires a committed creation-only batch' USING ERRCODE='23514';
     END IF;
     -- A receipt cannot claim retirement solely from committed batch metadata. Its original
     -- typed mappings, actual timestamped tombstones, and both audit events must agree.
     -- The logical restore order inserts those rows before receipts, preserving the same proof.
     WITH mapped AS (
      SELECT m.*, b.actor_identity_id AS original_actor,
       CASE m.entity_type WHEN 'contacts' THEN 'contact' WHEN 'relationships' THEN 'relationship' ELSE 'party' END AS event_type,
       COALESCE(p.import_retired_at,c.import_retired_at,r.import_retired_at) AS retired_at,
       COALESCE(p.version,c.version,r.version) AS retired_version
      FROM crm_import_source_mappings m JOIN crm_import_batches b ON b.tenant_id=m.tenant_id AND b.batch_id=m.last_batch_id
      LEFT JOIN parties p ON p.tenant_id=m.tenant_id AND p.party_id=m.party_subject_id
      LEFT JOIN contact_points c ON c.tenant_id=m.tenant_id AND c.contact_id=m.contact_target_id
      LEFT JOIN relationships r ON r.tenant_id=m.tenant_id AND r.relationship_id=m.relationship_target_id
      WHERE m.tenant_id=NEW.tenant_id AND m.last_batch_id=NEW.batch_id
     )
     SELECT count(*)=NEW.reversed_count AND count(DISTINCT m.target_subject_id)=NEW.reversed_count AND count(*) FILTER (
      WHERE m.target_version=1 AND m.retired_version=2 AND m.retired_at=NEW.created_at
       AND EXISTS (SELECT 1 FROM party_events e WHERE e.tenant_id=m.tenant_id AND e.target_type=m.event_type AND e.target_id=m.target_subject_id
        AND e.action=m.event_type||'.created' AND e.actor_identity_id=m.original_actor
        AND e.details ? 'batchId' AND e.details->>'batchId'=NEW.batch_id::text AND e.details->>'sourceSystem'=m.source_system AND e.details->>'externalKey'=m.external_key)
       AND EXISTS (SELECT 1 FROM party_events e WHERE e.tenant_id=m.tenant_id AND e.target_type=m.event_type AND e.target_id=m.target_subject_id
        AND e.action='import.reversed' AND e.actor_identity_id=NEW.actor_identity_id AND e.at=NEW.created_at
        AND e.details ? 'batchId' AND e.details->>'batchId'=NEW.batch_id::text AND e.details->>'sourceSystem'=m.source_system AND e.details->>'externalKey'=m.external_key)
     )=NEW.reversed_count INTO proven FROM mapped m;
     IF NOT proven THEN
      RAISE EXCEPTION 'Import reversal receipt requires matching retired records and audit events' USING ERRCODE='23514';
     END IF;
     RETURN NEW;
    END
   $fn$`,
  `CREATE TRIGGER crm_import_reversal_receipt_guard BEFORE INSERT OR UPDATE OR DELETE ON crm_import_reversals FOR EACH ROW EXECUTE FUNCTION wimblo_crm_import_reversal_receipt()`,
  `ALTER TABLE crm_import_reversals ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE crm_import_reversals FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY crm_import_reversals_tenant_isolation ON crm_import_reversals USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
  `CREATE INDEX party_events_import_batch ON party_events(tenant_id,(details->>'batchId')) WHERE details ? 'batchId'`,
  `CREATE INDEX leads_import_retirement_party ON leads(tenant_id,party_id)`,
  `CREATE INDEX opportunities_import_retirement_party ON opportunities(tenant_id,party_id)`,
  // The read-committed transaction locks the parent exclusively before checking dependent rows.
  // Concurrent native dependency writes take shared parent locks, so either the dependency is visible
  // to this check or the subsequent writer sees the retirement tombstone. Refuse snapshot isolation,
  // which might miss a newly committed dependency even after acquiring the parent row lock.
  `CREATE FUNCTION wimblo_crm_import_assert_party_reversible(requested_tenant uuid,requested_party uuid) RETURNS void
   LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $fn$
    DECLARE parent_status text; retired_at timestamptz;
    BEGIN
     IF current_setting('transaction_isolation')<>'read committed' THEN
      RAISE EXCEPTION 'Import retirement requires read committed isolation' USING ERRCODE='23514';
     END IF;
     SELECT status,import_retired_at INTO parent_status,retired_at FROM parties
      WHERE tenant_id=requested_tenant AND party_id=requested_party FOR UPDATE;
     IF NOT FOUND OR parent_status<>'active' OR retired_at IS NOT NULL THEN
      RAISE EXCEPTION 'Import retirement requires an active party' USING ERRCODE='23514';
     END IF;
     IF EXISTS (SELECT 1 FROM relationships WHERE tenant_id=requested_tenant AND (from_party_id=requested_party OR to_party_id=requested_party))
      OR EXISTS (SELECT 1 FROM crm_subjects s WHERE s.tenant_id=requested_tenant AND s.party_id=requested_party AND s.owner_identity_id IS NOT NULL)
      ${['contact_points','leads','opportunities','fundraising_pledges','fundraising_gifts','fundraising_receipts','fundraising_annual_receipts','crm_party_profiles'].map(table=>
        `OR EXISTS (SELECT 1 FROM ${table} WHERE tenant_id=requested_tenant AND party_id=requested_party)`).join('\n      ')}
      ${['crm_activities','crm_tasks','crm_task_events','crm_notes','crm_note_revisions','crm_attachment_links','crm_ownership_events','crm_documents','crm_document_scans'].map(table=>
        `OR EXISTS (SELECT 1 FROM ${table} d JOIN crm_subjects s USING (tenant_id,subject_id) WHERE d.tenant_id=requested_tenant AND s.party_id=requested_party)`).join('\n      ')}
      OR EXISTS (SELECT 1 FROM public.grant_applications WHERE tenant_id=requested_tenant AND funder_party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.crm_party_merges WHERE tenant_id=requested_tenant AND (source_party_id=requested_party OR target_party_id=requested_party))
      OR EXISTS (SELECT 1 FROM public.crm_saved_reports WHERE tenant_id=requested_tenant AND strpos(lower(definition::text),requested_party::text)>0)
      OR EXISTS (SELECT 1 FROM wimblo_platform.durable_jobs WHERE tenant_id=requested_tenant AND strpos(lower(payload::text),requested_party::text)>0)
      OR (SELECT count(*) FROM public.crm_import_source_mappings WHERE tenant_id=requested_tenant AND party_subject_id=requested_party)<>1
     THEN
      RAISE EXCEPTION 'Import retirement refused: party has dependent records or ownership history' USING ERRCODE='23514';
     END IF;
    END
   $fn$`,
  `REVOKE ALL ON FUNCTION wimblo_crm_import_assert_party_reversible(uuid,uuid) FROM PUBLIC`,
  `CREATE FUNCTION wimblo_crm_import_retirement_immutable() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $fn$
    BEGIN
     IF OLD.import_retired_at IS NOT NULL THEN
      IF TG_OP='DELETE' THEN
       RAISE EXCEPTION 'Import retirement tombstone is immutable' USING ERRCODE='23514';
      END IF;
      IF NEW IS DISTINCT FROM OLD THEN
       RAISE EXCEPTION 'Import retirement tombstone is immutable' USING ERRCODE='23514';
      END IF;
      RETURN NEW;
     END IF;
     IF TG_OP='DELETE' THEN RETURN OLD; END IF;
     IF NEW.import_retired_at IS NOT NULL THEN
      IF OLD.status<>'active' OR NEW.version<>OLD.version+1 OR
       (to_jsonb(NEW)-ARRAY['status','import_retired_at','version','updated_at']) IS DISTINCT FROM
       (to_jsonb(OLD)-ARRAY['status','import_retired_at','version','updated_at']) THEN
       RAISE EXCEPTION 'Import retirement requires unchanged active record and next version' USING ERRCODE='23514';
      END IF;
      IF TG_TABLE_NAME='parties' THEN
       PERFORM wimblo_crm_import_assert_party_reversible(OLD.tenant_id,OLD.party_id);
      ELSIF TG_TABLE_NAME='contact_points' THEN
       IF OLD.is_primary OR OLD.verified_at IS NOT NULL THEN
        RAISE EXCEPTION 'Import retirement refused: contact is primary or verified' USING ERRCODE='23514';
       END IF;
      END IF;
     END IF;
     RETURN NEW;
    END
   $fn$`,
  ...['parties','contact_points','relationships'].map(table=>
   `CREATE TRIGGER ${table}_import_retirement_immutable BEFORE UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION wimblo_crm_import_retirement_immutable()`),
  // Retirement precedes the receipt in live transactions and in restore order.
  // Validate the opposite direction at commit so a bare tombstone cannot survive.
  `CREATE FUNCTION public.wimblo_crm_import_require_receipt() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $fn$
    DECLARE target uuid:=(to_jsonb(NEW)->>TG_ARGV[0])::uuid;
    BEGIN
     IF NEW.version<>2 OR NOT EXISTS (
      SELECT 1 FROM public.crm_import_source_mappings m JOIN public.crm_import_reversals r
       ON r.tenant_id=m.tenant_id AND r.batch_id=m.last_batch_id
      WHERE m.tenant_id=NEW.tenant_id AND m.target_subject_id=target AND m.target_version=1
        AND r.created_at=NEW.import_retired_at AND r.receipt->>'entityType'=m.entity_type
        AND CASE TG_TABLE_NAME WHEN 'parties' THEN m.party_subject_id WHEN 'contact_points' THEN m.contact_target_id
          WHEN 'relationships' THEN m.relationship_target_id END=target
     ) THEN
      RAISE EXCEPTION 'Import retirement requires a matching reversal receipt' USING ERRCODE='23514';
     END IF;
     RETURN NULL;
    END
   $fn$`,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_import_require_receipt() FROM PUBLIC`,
  ...[['parties','party_id'],['contact_points','contact_id'],['relationships','relationship_id']].map(([table,id])=>
   `CREATE CONSTRAINT TRIGGER ${table}_import_require_receipt AFTER INSERT OR UPDATE ON ${table}
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.import_retired_at IS NOT NULL)
    EXECUTE FUNCTION public.wimblo_crm_import_require_receipt('${id}')`),
  // The subtype is part of the same original record. Historical INSERTs during logical restore remain legal,
  // but runtime updates cannot rewrite a retired person's or organization's details.
  `CREATE FUNCTION wimblo_crm_import_retired_subtype_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $fn$
    DECLARE retired_at timestamptz;
    BEGIN
     SELECT p.import_retired_at INTO retired_at FROM parties p WHERE p.tenant_id=OLD.tenant_id AND p.party_id=OLD.party_id FOR SHARE;
     IF retired_at IS NOT NULL THEN
      RAISE EXCEPTION 'Import retirement subtype is immutable' USING ERRCODE='23514';
     END IF;
     IF TG_OP='DELETE' THEN RETURN OLD; END IF;
     IF (NEW.tenant_id,NEW.party_id) IS DISTINCT FROM (OLD.tenant_id,OLD.party_id) THEN
      SELECT p.import_retired_at INTO retired_at FROM parties p WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id FOR SHARE;
      IF retired_at IS NOT NULL THEN
       RAISE EXCEPTION 'Import retirement subtype is immutable' USING ERRCODE='23514';
      END IF;
     END IF;
     RETURN NEW;
    END
   $fn$`,
  ...['people','organizations'].map(table=>
   `CREATE TRIGGER ${table}_import_retired_subtype_guard BEFORE UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION wimblo_crm_import_retired_subtype_guard()`),
  // Foreign keys normally take KEY SHARE, which is compatible with non-key status updates. Explicit
  // FOR SHARE on referenced parties serializes these dependency writes against import retirement.
  `CREATE FUNCTION wimblo_crm_import_guard_party_reference() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $fn$
    DECLARE party_ids uuid[]; referenced_party uuid; retired_at timestamptz;
    BEGIN
     IF TG_TABLE_NAME='relationships' THEN
      IF TG_OP='UPDATE' AND (NEW.tenant_id,NEW.from_party_id,NEW.to_party_id) IS NOT DISTINCT FROM (OLD.tenant_id,OLD.from_party_id,OLD.to_party_id) THEN RETURN NEW; END IF;
      party_ids:=ARRAY[NEW.from_party_id,NEW.to_party_id];
     ELSIF TG_TABLE_NAME='grant_applications' THEN
      party_ids:=ARRAY[NEW.funder_party_id];
     ELSIF TG_TABLE_NAME='crm_subjects' THEN
      IF NEW.party_id IS NULL OR NEW.owner_identity_id IS NULL THEN RETURN NEW; END IF;
      IF TG_OP='UPDATE' AND (NEW.tenant_id,NEW.party_id,NEW.owner_identity_id) IS NOT DISTINCT FROM (OLD.tenant_id,OLD.party_id,OLD.owner_identity_id) THEN RETURN NEW; END IF;
      party_ids:=ARRAY[NEW.party_id];
     ELSIF TG_ARGV[0]='subject' THEN
      IF TG_OP='UPDATE' AND (NEW.tenant_id,NEW.subject_id) IS NOT DISTINCT FROM (OLD.tenant_id,OLD.subject_id) THEN RETURN NEW; END IF;
      SELECT s.party_id INTO referenced_party FROM crm_subjects s WHERE s.tenant_id=NEW.tenant_id AND s.subject_id=NEW.subject_id;
      party_ids:=ARRAY[referenced_party];
     ELSE
      IF TG_OP='UPDATE' AND (NEW.tenant_id,NEW.party_id) IS NOT DISTINCT FROM (OLD.tenant_id,OLD.party_id) THEN RETURN NEW; END IF;
      party_ids:=ARRAY[NEW.party_id];
     END IF;
     FOR retired_at IN SELECT p.import_retired_at FROM parties p WHERE p.tenant_id=NEW.tenant_id AND p.party_id=ANY(party_ids) ORDER BY p.party_id FOR SHARE
     LOOP
      IF retired_at IS NOT NULL THEN
       RAISE EXCEPTION 'Cannot attach new dependent records to an import-retired party' USING ERRCODE='23514';
      END IF;
     END LOOP;
     RETURN NEW;
    END
   $fn$`,
  ...['contact_points','leads','opportunities','fundraising_pledges','fundraising_gifts','fundraising_receipts','fundraising_annual_receipts','crm_party_profiles'].map(table=>
   `CREATE TRIGGER ${table}_import_retired_party_guard BEFORE INSERT OR UPDATE OF tenant_id,party_id ON ${table} FOR EACH ROW EXECUTE FUNCTION wimblo_crm_import_guard_party_reference()`),
  `CREATE TRIGGER grant_applications_import_retired_party_guard BEFORE INSERT OR UPDATE OF tenant_id,funder_party_id ON grant_applications FOR EACH ROW EXECUTE FUNCTION wimblo_crm_import_guard_party_reference()`,
  `CREATE TRIGGER relationships_import_retired_party_guard BEFORE INSERT OR UPDATE OF tenant_id,from_party_id,to_party_id ON relationships FOR EACH ROW EXECUTE FUNCTION wimblo_crm_import_guard_party_reference()`,
  `CREATE TRIGGER crm_subjects_import_retired_owner_guard BEFORE INSERT OR UPDATE OF tenant_id,party_id,owner_identity_id ON crm_subjects FOR EACH ROW EXECUTE FUNCTION wimblo_crm_import_guard_party_reference()`,
  ...['crm_activities','crm_tasks','crm_task_events','crm_notes','crm_note_revisions','crm_attachment_links','crm_ownership_events','crm_documents','crm_document_scans'].map(table=>
   `CREATE TRIGGER ${table}_import_retired_party_guard BEFORE INSERT OR UPDATE OF tenant_id,subject_id ON ${table} FOR EACH ROW EXECUTE FUNCTION wimblo_crm_import_guard_party_reference('subject')`),
  // Both writers already hold the same tenant write gate as retirement. Cover
  // indirect references in JSON too, including mixed-case UUIDs accepted by SQL.
  `CREATE INDEX parties_import_retired_ids ON parties(tenant_id,party_id) WHERE import_retired_at IS NOT NULL`,
  `CREATE FUNCTION public.wimblo_crm_import_guard_json_reference() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
    DECLARE body text:=lower((to_jsonb(NEW)->TG_ARGV[0])::text);
    BEGIN
     IF EXISTS (SELECT 1 FROM public.parties p WHERE p.tenant_id=NEW.tenant_id AND p.import_retired_at IS NOT NULL AND strpos(body,p.party_id::text)>0) THEN
      RAISE EXCEPTION 'Cannot attach new dependent records to an import-retired party' USING ERRCODE='23514';
     END IF;
     RETURN NEW;
    END
   $fn$`,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_import_guard_json_reference() FROM PUBLIC`,
  `CREATE TRIGGER crm_saved_reports_import_retired_party_guard BEFORE INSERT OR UPDATE OF tenant_id,definition ON crm_saved_reports FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_import_guard_json_reference('definition')`,
  `CREATE TRIGGER durable_jobs_import_retired_party_guard BEFORE INSERT OR UPDATE OF tenant_id,payload ON wimblo_platform.durable_jobs FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_import_guard_json_reference('payload')`,
  // A reviewed actor's active identity and owner/admin authority must remain current until transaction commit.
  // Runtime roles never gain direct access to the membership table.
  `CREATE FUNCTION wimblo_platform.can_reverse_import(requested_tenant uuid,requested_identity uuid) RETURNS boolean
   LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wimblo_platform, pg_temp AS $fn$
    BEGIN
     IF requested_tenant IS DISTINCT FROM public.wimblo_current_tenant() THEN RETURN false; END IF;
     PERFORM 1 FROM wimblo_platform.memberships m JOIN wimblo_platform.global_identities i ON i.identity_id=m.identity_id
      JOIN public.tenants t ON t.tenant_id=m.tenant_id AND t.status='active'
      WHERE m.tenant_id=requested_tenant AND m.identity_id=requested_identity
       AND i.status='active' AND m.status='active' AND m.role IN ('owner','admin') FOR SHARE OF m,i,t;
     RETURN FOUND;
    END
   $fn$`,
  `REVOKE ALL ON FUNCTION wimblo_platform.can_reverse_import(uuid,uuid) FROM PUBLIC`,
  // Schemas 31–35 captured merged sources before the retirement field existed.
  // Treat only its absence as JSON null, retaining full comparison of every other value.
  `DO $ddl$
   DECLARE original text:=pg_get_functiondef('public.wimblo_crm_merge_validate_restore()'::regprocedure);
    updated text;
   BEGIN
    updated:=replace(original,$before$((entry.source_snapshot->'party')-ARRAY['status','version','created_at','updated_at'])$before$,
      $after$((jsonb_build_object('import_retired_at',NULL::text) || (entry.source_snapshot->'party'))-ARRAY['status','version','created_at','updated_at'])$after$);
    IF original=updated THEN RAISE EXCEPTION 'Unexpected merge validator' USING ERRCODE='23514'; END IF;
    EXECUTE updated;
   END $ddl$`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=36 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(37,'object-deletion-durable-confirmation',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'Resolve schema drift before installing object-deletion-durable-confirmation' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `ALTER TABLE object_metadata ADD CONSTRAINT object_metadata_state_lifecycle_check CHECK (state IN ('staged','active','deletion_requested','deletion_confirming','deleted')) NOT VALID`,
  `ALTER TABLE object_metadata VALIDATE CONSTRAINT object_metadata_state_lifecycle_check`,
  `ALTER TABLE object_metadata DROP CONSTRAINT object_metadata_state_check`,
  `CREATE OR REPLACE FUNCTION wimblo_platform.object_lifecycle_update(requested_tenant uuid,p_object_id text,p_revision integer,p_state text,p_provider_version text,p_legal_hold boolean,p_retain_until date,p_deleted_at timestamptz) RETURNS SETOF public.object_metadata
   LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public SET TimeZone = 'UTC' AS $fn$
   DECLARE r public.object_metadata%ROWTYPE;
   BEGIN
    IF requested_tenant IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Tenant scope was missing or refused' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO r FROM public.object_metadata WHERE tenant_id = requested_tenant AND object_id = p_object_id AND revision = p_revision FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
    IF r.state = 'deleted' THEN
     IF p_state IN ('deletion_confirming','deleted') AND p_provider_version IS NULL AND p_legal_hold IS NULL AND p_retain_until IS NULL THEN
      RETURN NEXT r; RETURN;
     END IF;
     RAISE EXCEPTION 'A deleted revision cannot change' USING ERRCODE = '23514';
    END IF;
    IF r.state = 'deletion_confirming' AND (p_state IS NULL OR p_state NOT IN ('deletion_confirming','deleted') OR p_provider_version IS NOT NULL OR p_legal_hold IS NOT NULL OR p_retain_until IS NOT NULL) THEN
     RAISE EXCEPTION 'Deletion confirmation is in progress; object metadata and protection cannot change' USING ERRCODE = '23514';
    END IF;
    IF p_state IN ('deletion_confirming','deleted') AND (p_provider_version IS NOT NULL OR p_legal_hold IS NOT NULL OR p_retain_until IS NOT NULL) THEN
     RAISE EXCEPTION 'Deletion confirmation cannot change object metadata or protection' USING ERRCODE = '23514';
    END IF;
    IF p_retain_until IS NOT NULL AND r.retain_until IS NOT NULL AND p_retain_until < r.retain_until THEN
     RAISE EXCEPTION 'Retention can be extended but not shortened' USING ERRCODE = '23514';
    END IF;
    IF p_state IS NOT NULL AND p_state <> r.state THEN
     IF NOT ((r.state = 'staged' AND p_state = 'active') OR (r.state = 'active' AND p_state = 'deletion_requested') OR (r.state = 'deletion_requested' AND p_state = 'deletion_confirming') OR (r.state = 'deletion_confirming' AND p_state = 'deleted')) THEN
      RAISE EXCEPTION 'Illegal object state transition % to %', r.state, p_state USING ERRCODE = '23514';
     END IF;
     IF p_state IN ('deletion_requested','deletion_confirming','deleted') AND (r.legal_hold OR p_legal_hold IS TRUE OR r.retain_until > current_date OR p_retain_until > current_date) THEN
      RAISE EXCEPTION 'A revision under legal hold or inside its retention window cannot be deleted' USING ERRCODE = '23514';
     END IF;
    END IF;
    IF r.state = 'deletion_confirming' AND p_state = r.state THEN RETURN NEXT r; RETURN; END IF;
    IF p_deleted_at IS NOT NULL AND p_state IS DISTINCT FROM 'deleted' THEN
     RAISE EXCEPTION 'Only a confirmed deletion can record a deletion timestamp' USING ERRCODE = '23514';
    END IF;
    RETURN QUERY UPDATE public.object_metadata o SET
      state = COALESCE(p_state, o.state),
      state_changed_at = CASE WHEN p_state IS NOT NULL AND p_state <> o.state THEN now() ELSE o.state_changed_at END,
      provider_version = COALESCE(p_provider_version, o.provider_version),
      legal_hold = COALESCE(p_legal_hold, o.legal_hold),
      retain_until = COALESCE(p_retain_until, o.retain_until),
      deleted_at = CASE WHEN p_state = 'deleted' THEN now() ELSE o.deleted_at END
     WHERE o.tenant_id = requested_tenant AND o.object_id = p_object_id AND o.revision = p_revision RETURNING o.*;
   END
   $fn$`,
  `REVOKE ALL ON FUNCTION wimblo_platform.object_lifecycle_update(uuid,text,integer,text,text,boolean,date,timestamptz) FROM PUBLIC`,
  // Tenant bookkeeping fields were previously writable directly. Freeze the exact provider reference and tombstone
  // even on a direct UPDATE while a deletion is confirming, so retries cannot target different bytes.
  `CREATE FUNCTION public.wimblo_object_deletion_fence() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
   BEGIN
    IF OLD.state = 'deleted' AND NEW IS DISTINCT FROM OLD THEN
     RAISE EXCEPTION 'A deleted revision cannot change' USING ERRCODE = '23514';
    END IF;
    IF OLD.state = 'deletion_confirming' AND NEW IS DISTINCT FROM OLD AND NOT (NEW.state = 'deleted' AND
      (to_jsonb(NEW) - ARRAY['state','state_changed_at','deleted_at']) = (to_jsonb(OLD) - ARRAY['state','state_changed_at','deleted_at'])) THEN
     RAISE EXCEPTION 'Deletion confirmation is in progress; object metadata and protection cannot change' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
   END
   $fn$`,
  `REVOKE ALL ON FUNCTION public.wimblo_object_deletion_fence() FROM PUBLIC`,
  `CREATE TRIGGER object_deletion_confirmation_fence BEFORE UPDATE ON object_metadata FOR EACH ROW EXECUTE FUNCTION public.wimblo_object_deletion_fence()`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=37 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(38,'core-bounded-report-series',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'Resolve schema drift before installing core-bounded-report-series' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `ALTER TABLE crm_report_schedules
    ADD COLUMN series_id uuid, ADD COLUMN series_index integer, ADD COLUMN series_count integer, ADD COLUMN frequency text,
    ADD CONSTRAINT crm_report_schedule_series_shape CHECK (
     (series_id IS NULL AND series_index IS NULL AND series_count IS NULL AND frequency IS NULL)
     OR (series_id IS NOT NULL AND series_index IS NOT NULL AND series_count IS NOT NULL AND frequency IS NOT NULL
      AND series_count BETWEEN 2 AND 12 AND series_index BETWEEN 1 AND series_count AND frequency IN ('daily','weekly','monthly'))
    )`,
  `CREATE UNIQUE INDEX crm_report_schedule_series_run ON crm_report_schedules(tenant_id,series_id,series_index) WHERE series_id IS NOT NULL`,
  // Existing one-time schedules retain NULL series fields. The ordinary transition
  // guard keeps report, owner and due time fixed and already disallows deletion.
  `CREATE FUNCTION public.wimblo_crm_schedule_series_guard() RETURNS trigger
   LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog SET TimeZone='UTC' AS $fn$
   DECLARE first_run public.crm_report_schedules%ROWTYPE; valid boolean;
   BEGIN
    IF TG_OP='UPDATE' THEN
     IF (OLD.series_id,OLD.series_index,OLD.series_count,OLD.frequency) IS DISTINCT FROM
        (NEW.series_id,NEW.series_index,NEW.series_count,NEW.frequency) THEN
      RAISE EXCEPTION 'Schedule series membership cannot change' USING ERRCODE='23514';
     END IF;
     RETURN NEW;
    END IF;
    -- The tenant write gate serializes inserts. Require a complete series in the
    -- same transaction, even if logical restore inserted its rows out of order.
    SELECT * INTO first_run FROM public.crm_report_schedules
     WHERE tenant_id=NEW.tenant_id AND series_id=NEW.series_id AND series_index=1;
    IF NOT FOUND THEN RAISE EXCEPTION 'Schedule series requires a first run' USING ERRCODE='23514'; END IF;
    -- Compute from the first UTC date, so Jan 31 -> Feb 28/29 -> Mar 31.
    SELECT count(*)=first_run.series_count AND bool_and(
      (s.report_id,s.report_version,s.owner_identity_id,s.series_count,s.frequency)=
      (first_run.report_id,first_run.report_version,first_run.owner_identity_id,first_run.series_count,first_run.frequency)
      AND s.due_at=first_run.due_at+CASE first_run.frequency
       WHEN 'monthly' THEN make_interval(months=>s.series_index-1)
       WHEN 'weekly' THEN make_interval(weeks=>s.series_index-1)
       ELSE make_interval(days=>s.series_index-1) END)
     INTO valid FROM public.crm_report_schedules s WHERE s.tenant_id=NEW.tenant_id AND s.series_id=NEW.series_id;
    IF valid IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'Schedule series must contain all runs of one report, owner and frequency' USING ERRCODE='23514';
    END IF;
    RETURN NULL;
   END $fn$`,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_schedule_series_guard() FROM PUBLIC`,
  `CREATE TRIGGER crm_report_schedule_series_immutable BEFORE UPDATE ON crm_report_schedules
    FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_schedule_series_guard()`,
  `CREATE CONSTRAINT TRIGGER crm_report_schedule_series_complete AFTER INSERT ON crm_report_schedules
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.series_id IS NOT NULL)
    EXECUTE FUNCTION public.wimblo_crm_schedule_series_guard()`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=38 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(39,'core-first-owner-workspace-lock',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'Resolve schema drift before installing core-first-owner-workspace-lock' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  // The control path must re-check approval, issuer, membership count and
  // invitation in this same transaction. No runtime table grants are needed.
  `CREATE FUNCTION wimblo_platform.lock_first_owner_workspace(requested_tenant uuid) RETURNS boolean
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   BEGIN
    IF current_setting('transaction_isolation')<>'read committed' THEN
     RAISE EXCEPTION 'Workspace acceptance requires READ COMMITTED' USING ERRCODE='42501';
    END IF;
    -- Membership inserts take KEY SHARE via the tenant FK. Holding UPDATE here
    -- prevents a second owner from appearing after the acceptance check.
    PERFORM 1 FROM public.tenants t WHERE t.tenant_id=requested_tenant AND t.status='active' FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM 1 FROM wimblo_platform.tenant_modules m
     WHERE m.tenant_id=requested_tenant AND m.module_key='core' AND m.state='enabled' FOR SHARE;
    RETURN FOUND;
   END $fn$`,
  `REVOKE ALL ON FUNCTION wimblo_platform.lock_first_owner_workspace(uuid) FROM PUBLIC`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=39 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(40,'core-reusable-manager-roles',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'Resolve schema drift before installing core-reusable-manager-roles' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE wimblo_platform.core_roles(
    tenant_id uuid NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
    role_id uuid NOT NULL,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60 AND name !~ '(^[[:space:]]|[[:space:]]$|[[:cntrl:]])'),
    core_export boolean NOT NULL DEFAULT false,
    core_bulk boolean NOT NULL DEFAULT false,
    archived boolean NOT NULL DEFAULT false,
    version integer NOT NULL DEFAULT 1 CHECK (version>=1),
    PRIMARY KEY(tenant_id,role_id)
   )`,
  `CREATE UNIQUE INDEX core_role_names ON wimblo_platform.core_roles(tenant_id,normalize(lower(name),NFC))`,
  `REVOKE ALL ON wimblo_platform.core_roles FROM PUBLIC`,
  `ALTER TABLE wimblo_platform.memberships ADD COLUMN core_role_id uuid,
    ADD CONSTRAINT core_role_assignment FOREIGN KEY(tenant_id,core_role_id) REFERENCES wimblo_platform.core_roles(tenant_id,role_id) ON DELETE RESTRICT,
    ADD CONSTRAINT core_role_scope CHECK (core_role_id IS NULL OR (core_profile='manager' AND role='staff' AND status='active'))`,
  `CREATE INDEX memberships_assigned_roles ON wimblo_platform.memberships(tenant_id,core_role_id) WHERE core_role_id IS NOT NULL`,
  `CREATE OR REPLACE FUNCTION wimblo_platform.reset_core_profile() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   BEGIN
    NEW.core_profile:='member';
    NEW.core_export:=false;
    NEW.core_bulk:=false;
    NEW.core_title:=NULL;
    NEW.core_role_id:=NULL;
    RETURN NEW;
   END $fn$`,
  `CREATE FUNCTION wimblo_platform.validate_core_role() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   BEGIN
    IF TG_TABLE_NAME='memberships' THEN
     IF NEW.core_role_id IS NULL THEN RETURN NEW; END IF;
    END IF;
    IF current_setting('transaction_isolation')<>'read committed' THEN
     RAISE EXCEPTION 'Role changes require READ COMMITTED' USING ERRCODE='42501';
    END IF;
    IF TG_TABLE_NAME='memberships' THEN
     -- Block edits to the selected role until this assignment commits. A
     -- template cannot silently grant new permissions to existing assignees.
     PERFORM 1 FROM wimblo_platform.core_roles r
      WHERE r.tenant_id=NEW.tenant_id AND r.role_id=NEW.core_role_id AND NOT r.archived
       AND (r.name,r.core_export,r.core_bulk)=(NEW.core_title,NEW.core_export,NEW.core_bulk) FOR SHARE;
     IF NOT FOUND THEN RAISE EXCEPTION 'A Manager profile must match an active role' USING ERRCODE='23514'; END IF;
    ELSIF TG_OP='INSERT' THEN
     IF NEW.version<>1 THEN RAISE EXCEPTION 'A new role starts at version 1' USING ERRCODE='23514'; END IF;
    ELSE
     IF (NEW.tenant_id,NEW.role_id) IS DISTINCT FROM (OLD.tenant_id,OLD.role_id) OR NEW.version<>OLD.version+1 THEN
      RAISE EXCEPTION 'Invalid role identity or version' USING ERRCODE='23514';
     END IF;
     IF EXISTS (SELECT 1 FROM wimblo_platform.memberships WHERE tenant_id=OLD.tenant_id AND core_role_id=OLD.role_id) THEN
      RAISE EXCEPTION 'Assigned roles cannot be changed' USING ERRCODE='23514';
     END IF;
    END IF;
    RETURN NEW;
   END $fn$`,
  `REVOKE ALL ON FUNCTION wimblo_platform.validate_core_role() FROM PUBLIC`,
  `CREATE TRIGGER validate_core_role BEFORE INSERT OR UPDATE ON wimblo_platform.core_roles
    FOR EACH ROW EXECUTE FUNCTION wimblo_platform.validate_core_role()`,
  // PostgreSQL orders BEFORE triggers by name; reset_core_profile runs first.
  `CREATE TRIGGER validate_core_role BEFORE INSERT OR UPDATE OF tenant_id,role,status,core_profile,core_title,core_export,core_bulk,core_role_id ON wimblo_platform.memberships
    FOR EACH ROW EXECUTE FUNCTION wimblo_platform.validate_core_role()`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=40 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(41,'core-scheduled-report-work-scope',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'Resolve schema drift before installing core-scheduled-report-work-scope' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  // Legacy results have no reliable scope. Leave them unclassified, including on restore.
  `ALTER TABLE crm_report_schedules
    ADD COLUMN work_scope text,
    ADD CONSTRAINT crm_report_schedule_work_scope CHECK (
     work_scope IS NULL OR (work_scope IN ('party','sales') AND status='ready'
      AND result->>'dataset' IN ('tasks','activities'))
    )`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=41 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(42,'sales-product-catalog',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'Resolve schema drift before installing sales-product-catalog' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE sales_products(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    product_id uuid NOT NULL,
    sku text NOT NULL CHECK (sku ~ '^[A-Z0-9][A-Z0-9._-]{0,63}$'),
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 160 AND name=btrim(name) AND name !~ '[[:cntrl:]]'),
    kind text NOT NULL CHECK (kind IN ('product','service')),
    unit_price_cents bigint NOT NULL CHECK (unit_price_cents BETWEEN 0 AND 9007199254740991),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
    version integer NOT NULL DEFAULT 1 CHECK (version>=1),
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,product_id),
    UNIQUE (tenant_id,sku),
    FOREIGN KEY (tenant_id,created_by) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
   )`,
  `CREATE INDEX sales_products_status_sku ON sales_products(tenant_id,status,sku,product_id)`,
  `ALTER TABLE sales_products ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE sales_products FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY sales_products_tenant_isolation ON sales_products USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=42 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(43,'sales-quote-drafts',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'Resolve schema drift before installing sales-quote-drafts' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  // Validate the immutable snapshot alone. A catalog reprice or archive must never
  // change the result during a logical restore or make an older draft unreadable.
  `CREATE FUNCTION wimblo_sales_lines_valid(items jsonb,total bigint) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE STRICT SET search_path=pg_catalog AS $fn$
    DECLARE item jsonb; amount numeric:=0; quantity numeric; price numeric; seen uuid[]:='{}'; product uuid;
    BEGIN
     IF jsonb_typeof(items)<>'array' OR jsonb_array_length(items) NOT BETWEEN 1 AND 25 THEN RETURN false; END IF;
     FOR item IN SELECT value FROM jsonb_array_elements(items) LOOP
      IF jsonb_typeof(item)<>'object' OR NOT (item ?& ARRAY['productId','productVersion','sku','name','kind','unitPriceCents','quantity','lineTotalCents'])
       OR item-ARRAY['productId','productVersion','sku','name','kind','unitPriceCents','quantity','lineTotalCents']<>'{}'::jsonb
       OR jsonb_typeof(item->'productId')<>'string' OR jsonb_typeof(item->'productVersion')<>'number'
       OR jsonb_typeof(item->'sku')<>'string' OR jsonb_typeof(item->'name')<>'string' OR jsonb_typeof(item->'kind')<>'string'
       OR jsonb_typeof(item->'quantity')<>'number' OR jsonb_typeof(item->'unitPriceCents')<>'number'
       OR jsonb_typeof(item->'lineTotalCents')<>'number' OR item->>'kind' NOT IN ('product','service')
       OR item->>'sku' !~ '^[A-Z0-9][A-Z0-9._-]{0,63}$' OR char_length(item->>'name') NOT BETWEEN 1 AND 160
       OR item->>'productVersion' !~ '^[1-9][0-9]*$' THEN RETURN false; END IF;
      product:=(item->>'productId')::uuid;
      IF product=ANY(seen) THEN RETURN false; END IF;
      seen:=array_append(seen,product);
      quantity:=(item->>'quantity')::numeric;
      price:=(item->>'unitPriceCents')::numeric;
      IF quantity NOT BETWEEN 1 AND 10000 OR quantity<>trunc(quantity) OR price<0 OR price<>trunc(price)
       OR price*quantity<>(item->>'lineTotalCents')::numeric THEN RETURN false; END IF;
      amount:=amount+price*quantity;
     END LOOP;
     RETURN amount=total;
    EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN RETURN false;
    END $fn$`,
  `CREATE TABLE sales_quote_drafts(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    opportunity_id uuid NOT NULL,
    version integer NOT NULL CHECK(version>0),
    request_id uuid NOT NULL,
    opportunity_version integer NOT NULL CHECK(opportunity_version>0),
    owner_version integer NOT NULL CHECK(owner_version>0),
    lines jsonb NOT NULL,
    total_cents bigint NOT NULL CHECK(total_cents BETWEEN 0 AND 9007199254740991),
    currency text NOT NULL CHECK(currency ~ '^[A-Z]{3}$'),
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,opportunity_id,version),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,opportunity_id) REFERENCES opportunities(tenant_id,opportunity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,created_by) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    CHECK (wimblo_sales_lines_valid(lines,total_cents))
   )`,
  `ALTER TABLE sales_quote_drafts ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE sales_quote_drafts FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY sales_quote_drafts_tenant_isolation ON sales_quote_drafts USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
  `CREATE FUNCTION wimblo_quote_draft_immutable() RETURNS trigger LANGUAGE plpgsql AS $fn$
    BEGIN RAISE EXCEPTION 'Quote draft revisions are immutable' USING ERRCODE='23514'; END $fn$`,
  `CREATE TRIGGER sales_quote_immutable BEFORE UPDATE OR DELETE ON sales_quote_drafts FOR EACH ROW EXECUTE FUNCTION wimblo_quote_draft_immutable()`,
  `CREATE TRIGGER sales_quote_no_truncate BEFORE TRUNCATE ON sales_quote_drafts FOR EACH STATEMENT EXECUTE FUNCTION wimblo_quote_draft_immutable()`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=43 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(44,'sales-pipeline-stage-order',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'Resolve schema drift before installing sales-pipeline-stage-order' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `ALTER TABLE pipeline_stages
    DROP CONSTRAINT pipeline_stages_tenant_id_pipeline_id_position_key,
    ADD CONSTRAINT pipeline_stages_tenant_id_pipeline_id_position_key UNIQUE (tenant_id,pipeline_id,position) DEFERRABLE INITIALLY IMMEDIATE`,
  `CREATE INDEX leads_pipeline_close ON leads(tenant_id,pipeline_id,expected_close_date,lead_id)`,
  `CREATE INDEX opportunities_pipeline_close ON opportunities(tenant_id,pipeline_id,expected_close_date,opportunity_id)`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=44 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(45,'sales-team-targets',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'Resolve schema drift before installing sales-team-targets' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  // Only expose eligible IDs and team labels from this tenant. The app role
  // never receives direct access to Core memberships or identity records.
  `CREATE FUNCTION public.wimblo_sales_teams()
   RETURNS TABLE(team_id uuid,name text,version integer,member_ids uuid[])
   LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
    SELECT t.team_id,t.name,t.version,
      ARRAY(SELECT tm.identity_id FROM wimblo_platform.core_team_members tm
       JOIN wimblo_platform.memberships m ON m.tenant_id=tm.tenant_id AND m.identity_id=tm.identity_id
       JOIN wimblo_platform.global_identities i ON i.identity_id=m.identity_id
       WHERE tm.tenant_id=t.tenant_id AND tm.team_id=t.team_id
        AND m.status='active' AND i.status='active' AND m.role IN ('staff','admin')
       ORDER BY tm.identity_id)
    FROM wimblo_platform.core_teams t
    JOIN public.tenants a ON a.tenant_id=t.tenant_id AND a.status='active'
    JOIN wimblo_platform.tenant_modules c ON c.tenant_id=t.tenant_id AND c.module_key='core' AND c.state='enabled'
    JOIN wimblo_platform.tenant_modules s ON s.tenant_id=t.tenant_id AND s.module_key='sales' AND s.state IN ('enabled','suspended','retiring')
    WHERE t.tenant_id=public.wimblo_current_tenant() AND NOT t.archived
   $fn$`,
  `REVOKE ALL ON FUNCTION public.wimblo_sales_teams() FROM PUBLIC`,
  `CREATE TABLE sales_team_targets(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    team_id uuid NOT NULL,
    team_name text NOT NULL CHECK (char_length(team_name) BETWEEN 1 AND 80),
    team_version integer NOT NULL CHECK (team_version>0),
    member_ids uuid[] NOT NULL CHECK (array_ndims(member_ids)=1 AND cardinality(member_ids) BETWEEN 1 AND 500 AND array_position(member_ids,NULL) IS NULL),
    month date NOT NULL CHECK (month BETWEEN DATE '0001-01-01' AND DATE '9999-12-01' AND extract(day FROM month)=1),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    target_cents bigint NOT NULL CHECK (target_cents BETWEEN 1 AND 9007199254740991),
    version integer NOT NULL CHECK (version>0),
    request_id uuid NOT NULL,
    actor_identity_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,team_id,month,currency,version),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,team_id) REFERENCES wimblo_platform.core_teams(tenant_id,team_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
   )`,
  `CREATE INDEX sales_targets_month ON sales_team_targets(tenant_id,month,currency,team_id,version DESC)`,
  `ALTER TABLE sales_team_targets ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE sales_team_targets FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY sales_team_targets_tenant_isolation ON sales_team_targets USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
  `CREATE FUNCTION public.wimblo_sales_target_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE snapshot record;
   BEGIN
    IF TG_OP<>'INSERT' THEN
     RAISE EXCEPTION 'Sales target revisions are immutable' USING ERRCODE='23514';
    END IF;
    -- The restore owner must be able to import archived rosters and old revisions.
    IF current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN NEW; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() OR
       NEW.actor_identity_id::text IS DISTINCT FROM current_setting('wimblo.actor_identity_id',true) OR
       coalesce(public.wimblo_crm_customization_role(NEW.actor_identity_id),'') NOT IN ('owner','admin') OR
       NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='sales' AND state='enabled' FOR SHARE) THEN
     RAISE EXCEPTION 'Sales target administration is unavailable' USING ERRCODE='42501';
    END IF;
    SELECT * INTO snapshot FROM public.wimblo_sales_teams() WHERE team_id=NEW.team_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Sales team unavailable' USING ERRCODE='23514'; END IF;
    -- Changing a quota never changes its original team or eligible owner IDs.
    IF NEW.version>1 THEN
     SELECT team_name AS name,team_version AS version,member_ids INTO snapshot
      FROM public.sales_team_targets WHERE tenant_id=NEW.tenant_id AND team_id=NEW.team_id
       AND month=NEW.month AND currency=NEW.currency AND version=NEW.version-1;
    END IF;
    IF NOT FOUND OR snapshot.name IS DISTINCT FROM NEW.team_name OR snapshot.version IS DISTINCT FROM NEW.team_version
      OR snapshot.member_ids IS DISTINCT FROM NEW.member_ids THEN
     RAISE EXCEPTION 'Invalid target revision or roster' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
   END $fn$`,
  `CREATE TRIGGER sales_target_snapshot BEFORE INSERT ON sales_team_targets FOR EACH ROW EXECUTE FUNCTION public.wimblo_sales_target_guard()`,
  `CREATE TRIGGER sales_target_immutable BEFORE UPDATE OR DELETE ON sales_team_targets FOR EACH ROW EXECUTE FUNCTION public.wimblo_sales_target_guard()`,
  `CREATE TRIGGER sales_target_no_truncate BEFORE TRUNCATE ON sales_team_targets FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_sales_target_guard()`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=45 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(46,'sales-currency-scale',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'Resolve schema drift before installing sales-currency-scale' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE FUNCTION public.wimblo_keep_sales_units() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
    BEGIN
     IF NEW.currency IS DISTINCT FROM OLD.currency OR NEW.currency_scale IS DISTINCT FROM OLD.currency_scale THEN
      RAISE EXCEPTION 'Sales currency and unit cannot be changed' USING ERRCODE='23514';
     END IF;
     RETURN NEW;
    END $fn$`,
  ...['leads','opportunities'].map(table=>
   `CREATE TRIGGER preserve_sales_units BEFORE UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_keep_sales_units()`),
  // NULL retains the historical hundredths contract. No legacy values change.
  ...['leads','opportunities','sales_products','sales_quote_drafts','sales_team_targets'].map(table=>
   `ALTER TABLE ${table} ADD COLUMN currency_scale smallint
    CHECK (currency_scale IS NULL OR
      (currency_scale=0 AND currency IN ('JPY','KRW','VND','CLP')) OR
      (currency_scale=3 AND currency IN ('KWD','BHD','OMR','JOD','TND','LYD')))`),
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=46 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(47,'fundraising-gift-imports',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'Resolve schema drift before installing fundraising-gift-imports' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE fundraising_gift_imports(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    batch_id uuid NOT NULL,
    actor_identity_id uuid NOT NULL,
    source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[a-f0-9]{64}$'),
    review_token text NOT NULL CHECK (review_token ~ '^[a-f0-9]{64}$'),
    summary jsonb NOT NULL CHECK (jsonb_typeof(summary)='object' AND octet_length(summary::text)<=1048576),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,batch_id),
    UNIQUE (tenant_id,source_sha256),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
   )`,
  `ALTER TABLE fundraising_gift_imports ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE fundraising_gift_imports FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY fundraising_gift_imports_tenant_isolation ON fundraising_gift_imports USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
  `CREATE INDEX fundraising_import_gift_ids ON fundraising_gift_imports USING gin ((summary->'giftIds'))`,
  `CREATE FUNCTION public.wimblo_gift_import_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    doc jsonb; ids text[]; n integer; total numeric;
   BEGIN
    IF TG_OP<>'INSERT' THEN
     RAISE EXCEPTION 'Gift import history is append-only' USING ERRCODE='23514';
    END IF;
    IF NOT restoring AND (
      NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() OR
      NEW.actor_identity_id IS DISTINCT FROM nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid OR
      coalesce(public.wimblo_crm_customization_role(NEW.actor_identity_id),'') NOT IN ('owner','admin') OR
      NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='fundraising' AND state='enabled' FOR SHARE)
    ) THEN RAISE EXCEPTION 'Gift import requires an active administrator' USING ERRCODE='42501'; END IF;
    doc:=NEW.summary;
    IF (doc @> jsonb_build_object('batchId',NEW.batch_id,'reviewToken',NEW.review_token,'committed',true,'replayed',false,'receiptCount',0)
      AND doc - ARRAY['batchId','reviewToken','committed','replayed','receiptCount','currency','count','totalCents','rows','designations','pledges','giftIds']='{}'::jsonb
      AND doc->>'currency' ~ '^[A-Z]{3}$' AND jsonb_typeof(doc->'giftIds')='array'
      AND jsonb_typeof(doc->'rows')='array' AND jsonb_typeof(doc->'designations')='array' AND jsonb_typeof(doc->'pledges')='array'
     ) IS NOT TRUE THEN RAISE EXCEPTION 'Invalid gift import summary' USING ERRCODE='23514'; END IF;
    ids:=ARRAY(SELECT jsonb_array_elements_text(doc->'giftIds'));
    n:=cardinality(ids);
    IF n NOT BETWEEN 1 AND 100 OR jsonb_array_length(doc->'rows')<>n OR doc->'count' IS DISTINCT FROM to_jsonb(n)
     OR (SELECT count(DISTINCT id) FROM unnest(ids) id)<>n
     OR EXISTS(SELECT 1 FROM public.fundraising_gift_imports b WHERE b.tenant_id=NEW.tenant_id AND (b.summary->'giftIds') ?| ids)
    THEN RAISE EXCEPTION 'Invalid or repeated gift import references' USING ERRCODE='23514'; END IF;
    SELECT sum((r->>'amountCents')::numeric) INTO total FROM jsonb_array_elements(doc->'rows') r;
    IF total IS NULL OR doc->'totalCents' IS DISTINCT FROM to_jsonb(total) OR
     EXISTS(SELECT 1 FROM jsonb_array_elements(doc->'rows') WITH ORDINALITY AS item(r,seq)
      LEFT JOIN public.fundraising_gifts g ON g.tenant_id=NEW.tenant_id AND g.gift_id=ids[seq]::uuid
      LEFT JOIN public.fundraising_gift_allocations a ON a.tenant_id=g.tenant_id AND a.gift_id=g.gift_id AND a.designation_id=(r->>'designationId')::uuid
      WHERE g.gift_id IS NULL OR ids[seq] IS DISTINCT FROM g.gift_id::text OR g.recorded_by_identity_id<>NEW.actor_identity_id
       OR g.idempotency_key IS DISTINCT FROM 'gift-import:'||encode(sha256(convert_to(r->>'externalRef','UTF8')),'hex')
       OR g.currency IS DISTINCT FROM doc->>'currency' OR r->>'externalRef' IS NULL
       OR jsonb_typeof(r->'amountCents') IS DISTINCT FROM 'number' OR (r->>'amountCents')::numeric NOT BETWEEN 1 AND 1000000000000
       OR (r->>'amountCents')::numeric<>trunc((r->>'amountCents')::numeric)
       -- Historical gifts can be adjusted, reassigned or voided after import.
       OR (NOT restoring AND (g.version<>1 OR g.status<>'posted' OR g.gift_type<>'cash'
        OR g.external_ref IS DISTINCT FROM r->>'externalRef' OR g.party_id::text IS DISTINCT FROM r->>'partyId' OR to_char(g.gift_date,'YYYY-MM-DD') IS DISTINCT FROM r->>'giftDate'
        OR g.pledge_id::text IS DISTINCT FROM r->>'pledgeId' OR g.payment_method IS DISTINCT FROM r->>'paymentMethod'
        OR g.amount_cents IS DISTINCT FROM (r->>'amountCents')::numeric OR a.amount_cents IS DISTINCT FROM g.amount_cents
        OR EXISTS(SELECT 1 FROM public.fundraising_receipts x WHERE x.tenant_id=g.tenant_id AND x.gift_id=g.gift_id))))
    THEN RAISE EXCEPTION 'Gift import does not reconcile to posted gifts' USING ERRCODE='23514'; END IF;
    IF EXISTS(
      WITH expected AS (SELECT r->>'designationId' AS id,sum((r->>'amountCents')::numeric) AS cents FROM jsonb_array_elements(doc->'rows') r GROUP BY 1),
      reported AS (SELECT d->>'designationId' AS id,(d->>'amountCents')::numeric AS cents FROM jsonb_array_elements(doc->'designations') d)
      (SELECT * FROM expected EXCEPT ALL SELECT * FROM reported) UNION ALL (SELECT * FROM reported EXCEPT ALL SELECT * FROM expected)
    ) THEN RAISE EXCEPTION 'Gift import designation totals differ' USING ERRCODE='23514'; END IF;
    IF EXISTS(
      WITH expected AS (SELECT r->>'pledgeId' AS id,sum((r->>'amountCents')::numeric) AS cents FROM jsonb_array_elements(doc->'rows') r WHERE r->>'pledgeId' IS NOT NULL GROUP BY 1),
      reported AS (SELECT p->>'pledgeId' AS id,(p->>'beforeCents')::numeric-(p->>'afterCents')::numeric AS cents FROM jsonb_array_elements(doc->'pledges') p)
      (SELECT * FROM expected EXCEPT ALL SELECT * FROM reported) UNION ALL (SELECT * FROM reported EXCEPT ALL SELECT * FROM expected)
    ) THEN RAISE EXCEPTION 'Gift import pledge totals differ' USING ERRCODE='23514'; END IF;
    RETURN NEW;
   END $fn$`,
  `CREATE TRIGGER gift_import_validate BEFORE INSERT ON fundraising_gift_imports FOR EACH ROW EXECUTE FUNCTION public.wimblo_gift_import_guard()`,
  `CREATE TRIGGER gift_import_immutable BEFORE UPDATE OR DELETE ON fundraising_gift_imports FOR EACH ROW EXECUTE FUNCTION public.wimblo_gift_import_guard()`,
  `CREATE TRIGGER gift_import_no_truncate BEFORE TRUNCATE ON fundraising_gift_imports FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_gift_import_guard()`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=47 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(48,'fundraising-recognition',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing fundraising-recognition' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE fundraising_recognition_events(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    gift_id uuid NOT NULL,
    revision integer NOT NULL CHECK (revision BETWEEN 1 AND 100),
    recognition_id uuid NOT NULL,
    request_id uuid NOT NULL,
    actor_identity_id uuid NOT NULL,
    action text NOT NULL CHECK (action IN ('grant','withdraw')),
    party_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('soft_credit','in_honor','in_memory')),
    reason text,
    expected_gift_version integer NOT NULL CHECK (expected_gift_version>=1),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,gift_id,revision),
    UNIQUE (tenant_id,request_id),
    UNIQUE (tenant_id,recognition_id,action),
    CHECK ((action='grant' AND reason IS NULL) OR (action='withdraw' AND reason IS NOT NULL
      AND char_length(reason) BETWEEN 1 AND 500 AND reason !~ '(^[[:space:]]|[[:space:]]$|[[:cntrl:]])')),
    FOREIGN KEY (tenant_id,gift_id) REFERENCES fundraising_gifts(tenant_id,gift_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,party_id) REFERENCES parties(tenant_id,party_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
   )`,
  `ALTER TABLE fundraising_recognition_events ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE fundraising_recognition_events FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY fundraising_recognition_events_tenant_isolation ON fundraising_recognition_events
    USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
  `CREATE INDEX fundraising_recognition_party_history ON fundraising_recognition_events(tenant_id,party_id,created_at DESC,recognition_id DESC) WHERE action='grant'`,
  `CREATE FUNCTION public.wimblo_crm_recognition_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    gift record; prior integer; outstanding integer;
   BEGIN
    IF TG_OP<>'INSERT' THEN
     RAISE EXCEPTION 'Recognition history is append-only' USING ERRCODE='23514';
    END IF;
    -- The role check takes the same tenant write gate used by merge and import retirement.
    IF NOT restoring AND (
      NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() OR
      NEW.actor_identity_id IS DISTINCT FROM nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid OR
      coalesce(public.wimblo_crm_customization_role(NEW.actor_identity_id),'') NOT IN ('owner','admin','staff') OR
      NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='fundraising' AND state='enabled' FOR SHARE)
    ) THEN RAISE EXCEPTION 'Recognition requires an active staff member' USING ERRCODE='42501'; END IF;
    SELECT g.version,g.status,g.gift_type,g.party_id INTO gift FROM public.fundraising_gifts g
     WHERE g.tenant_id=NEW.tenant_id AND g.gift_id=NEW.gift_id FOR UPDATE;
    IF NOT FOUND OR NEW.expected_gift_version>gift.version OR (NOT restoring AND NEW.expected_gift_version<>gift.version) THEN
     RAISE EXCEPTION 'Recognition requires the current gift version' USING ERRCODE='23514';
    END IF;
    SELECT count(*),coalesce(sum(CASE action WHEN 'grant' THEN 1 ELSE -1 END),0) INTO prior,outstanding
      FROM public.fundraising_recognition_events WHERE tenant_id=NEW.tenant_id AND gift_id=NEW.gift_id;
    IF NEW.revision<>prior+1 THEN
     RAISE EXCEPTION 'Recognition revision must be consecutive' USING ERRCODE='23514';
    END IF;
    IF NEW.action='grant' THEN
     -- Each pending grant reserves a withdrawal, even after the gift or party becomes ineligible.
     IF NEW.revision+outstanding+1>100 THEN
      RAISE EXCEPTION 'Recognition history is at capacity' USING ERRCODE='23514';
     END IF;
     IF NOT restoring AND (gift.status<>'posted' OR gift.gift_type='fee_payment' OR
       (NEW.kind='soft_credit' AND NEW.party_id=gift.party_id) OR
       NOT EXISTS(SELECT 1 FROM public.parties p WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id
         AND p.status='active' AND p.import_retired_at IS NULL FOR SHARE)) THEN
      RAISE EXCEPTION 'Recognition requires an eligible gift and active party' USING ERRCODE='23514';
     END IF;
     IF EXISTS(SELECT 1 FROM public.fundraising_recognition_events e
       WHERE e.tenant_id=NEW.tenant_id AND e.gift_id=NEW.gift_id AND e.party_id=NEW.party_id AND e.kind=NEW.kind
         AND e.action='grant' AND NOT EXISTS(SELECT 1 FROM public.fundraising_recognition_events w
           WHERE w.tenant_id=e.tenant_id AND w.recognition_id=e.recognition_id AND w.action='withdraw')) THEN
      RAISE EXCEPTION 'Duplicate active recognition' USING ERRCODE='23505';
     END IF;
    ELSIF NOT EXISTS(SELECT 1 FROM public.fundraising_recognition_events e
      WHERE e.tenant_id=NEW.tenant_id AND e.gift_id=NEW.gift_id AND e.recognition_id=NEW.recognition_id
        AND e.party_id=NEW.party_id AND e.kind=NEW.kind AND e.action='grant') THEN
     RAISE EXCEPTION 'Withdrawal requires a matching recognition grant' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
   END $fn$`,
  `CREATE TRIGGER recognition_validate BEFORE INSERT ON fundraising_recognition_events FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_recognition_guard()`,
  `CREATE TRIGGER recognition_immutable BEFORE UPDATE OR DELETE ON fundraising_recognition_events FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_recognition_guard()`,
  `CREATE TRIGGER recognition_no_truncate BEFORE TRUNCATE ON fundraising_recognition_events FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_recognition_guard()`,
  // Recognition history must stay attached to its original party, even after withdrawal.
  `CREATE OR REPLACE FUNCTION wimblo_crm_merge_review(p_source uuid,p_target uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   DECLARE review jsonb;
   BEGIN
    review:=public.wimblo_crm_merge_review_v31(p_source,p_target);
    IF EXISTS(SELECT 1 FROM public.crm_party_profiles WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
       OR EXISTS(SELECT 1 FROM public.fundraising_recognition_events WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target) AND action='grant') THEN
     RETURN review||jsonb_build_object('eligible',false);
    END IF;
    RETURN review;
   END $fn$`,
  `CREATE OR REPLACE FUNCTION wimblo_crm_import_assert_party_reversible(requested_tenant uuid,requested_party uuid) RETURNS void
   LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $fn$
    DECLARE parent_status text; retired_at timestamptz;
    BEGIN
     IF current_setting('transaction_isolation')<>'read committed' THEN
      RAISE EXCEPTION 'Import retirement requires read committed isolation' USING ERRCODE='23514';
     END IF;
     SELECT status,import_retired_at INTO parent_status,retired_at FROM parties
      WHERE tenant_id=requested_tenant AND party_id=requested_party FOR UPDATE;
     IF NOT FOUND OR parent_status<>'active' OR retired_at IS NOT NULL THEN
      RAISE EXCEPTION 'Import retirement requires an active party' USING ERRCODE='23514';
     END IF;
     IF EXISTS (SELECT 1 FROM relationships WHERE tenant_id=requested_tenant AND (from_party_id=requested_party OR to_party_id=requested_party))
      OR EXISTS (SELECT 1 FROM crm_subjects s WHERE s.tenant_id=requested_tenant AND s.party_id=requested_party AND s.owner_identity_id IS NOT NULL)
      ${['contact_points','leads','opportunities','fundraising_pledges','fundraising_gifts','fundraising_recognition_events','fundraising_receipts','fundraising_annual_receipts','crm_party_profiles'].map(table=>
        `OR EXISTS (SELECT 1 FROM ${table} WHERE tenant_id=requested_tenant AND party_id=requested_party)`).join('\n      ')}
      ${['crm_activities','crm_tasks','crm_task_events','crm_notes','crm_note_revisions','crm_attachment_links','crm_ownership_events','crm_documents','crm_document_scans'].map(table=>
        `OR EXISTS (SELECT 1 FROM ${table} d JOIN crm_subjects s USING (tenant_id,subject_id) WHERE d.tenant_id=requested_tenant AND s.party_id=requested_party)`).join('\n      ')}
      OR EXISTS (SELECT 1 FROM public.grant_applications WHERE tenant_id=requested_tenant AND funder_party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.crm_party_merges WHERE tenant_id=requested_tenant AND (source_party_id=requested_party OR target_party_id=requested_party))
      OR EXISTS (SELECT 1 FROM public.crm_saved_reports WHERE tenant_id=requested_tenant AND strpos(lower(definition::text),requested_party::text)>0)
      OR EXISTS (SELECT 1 FROM wimblo_platform.durable_jobs WHERE tenant_id=requested_tenant AND strpos(lower(payload::text),requested_party::text)>0)
      OR (SELECT count(*) FROM public.crm_import_source_mappings WHERE tenant_id=requested_tenant AND party_subject_id=requested_party)<>1
     THEN
      RAISE EXCEPTION 'Import retirement refused: party has dependent records or ownership history' USING ERRCODE='23514';
     END IF;
    END
   $fn$`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=48 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(49,'grants-evidence-files',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing grants-evidence-files' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE grant_evidence_files(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    grant_id uuid NOT NULL,
    document_id uuid NOT NULL,
    request_id uuid NOT NULL,
    actor_identity_id uuid NOT NULL,
    object_id text NOT NULL CHECK (object_id ~ '^grantfile_[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'),
    object_revision integer NOT NULL CHECK (object_revision=1),
    request_sha256 char(64) NOT NULL CHECK (request_sha256 ~ '^[a-f0-9]{64}$'),
    sha256 char(64) NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
    scan_engine text NOT NULL CHECK (char_length(scan_engine) BETWEEN 1 AND 120 AND scan_engine ~ '[^[:space:]]' AND scan_engine !~ '[[:cntrl:]]'),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,document_id),
    UNIQUE (tenant_id,request_id),
    UNIQUE (tenant_id,object_id),
    FOREIGN KEY (tenant_id,grant_id,document_id) REFERENCES grant_documents(tenant_id,grant_id,document_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,object_id,object_revision) REFERENCES object_metadata(tenant_id,object_id,revision) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
   )`,
  `ALTER TABLE grant_evidence_files ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE grant_evidence_files FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY grant_evidence_files_tenant_isolation ON grant_evidence_files
    USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
  `CREATE FUNCTION public.wimblo_grant_evidence_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    actor_role text;
   BEGIN
    IF NOT restoring THEN
     actor_role:=public.wimblo_crm_customization_role(NEW.actor_identity_id);
     IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() OR
        NEW.actor_identity_id IS DISTINCT FROM nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid OR
        coalesce(actor_role,'') NOT IN ('owner','admin','staff') OR
        NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='grants' AND state='enabled' FOR SHARE)
     THEN RAISE EXCEPTION 'Grant evidence requires active staff access' USING ERRCODE='42501'; END IF;
    END IF;
    -- Only a freshly registered document may confer download access. Offline recovery
    -- replays immutable facts even if the original document was archived or deleted.
    IF NOT EXISTS(
     SELECT 1 FROM public.grant_documents d JOIN public.object_metadata o
       ON o.tenant_id=d.tenant_id AND o.object_id=d.object_id AND o.revision=d.object_revision
      WHERE d.tenant_id=NEW.tenant_id AND d.grant_id=NEW.grant_id AND d.document_id=NEW.document_id
       AND d.object_id=NEW.object_id AND d.object_revision=NEW.object_revision AND d.source='object'
       AND d.added_by_identity_id=NEW.actor_identity_id AND d.created_at=NEW.created_at
       AND d.sha256=NEW.sha256 AND o.sha256=NEW.sha256 AND d.size_bytes=o.size_bytes
       AND d.content_type=o.content_type AND btrim(d.file_name)<>''
       AND o.custody='application-managed-key' AND o.encryption_algorithm='AES-256-GCM' AND btrim(o.encryption_key_id)<>''
       AND char_length(o.provider_version) BETWEEN 1 AND 1024 AND lower(o.provider_version) NOT IN ('null','undefined')
       AND o.provider_version !~ '(^[[:space:]]|[[:space:]]$)'
       AND (restoring OR (d.xmin=pg_current_xact_id()::xid AND d.archived_at IS NULL AND o.state='active'
         AND (d.visibility='staff' OR actor_role IN ('owner','admin'))))
      FOR SHARE OF d,o
    ) THEN RAISE EXCEPTION 'Grant evidence must match a verified private object and its document' USING ERRCODE='23514'; END IF;
    RETURN NEW;
   END $fn$`,
  `CREATE TRIGGER grant_evidence_validate BEFORE INSERT ON grant_evidence_files FOR EACH ROW EXECUTE FUNCTION public.wimblo_grant_evidence_guard()`,
  `CREATE TRIGGER grant_evidence_immutable BEFORE UPDATE OR DELETE ON grant_evidence_files FOR EACH ROW EXECUTE FUNCTION public.wimblo_grants_append_only()`,
  `CREATE TRIGGER grant_evidence_no_truncate BEFORE TRUNCATE ON grant_evidence_files FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_grants_append_only()`,
  // A normal registration cannot reference the upload namespace. Allow owner recovery of
  // pre-existing references, which never become downloadable without an evidence receipt.
  `CREATE FUNCTION public.wimblo_grant_evidence_pair() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   BEGIN
    IF current_user<>pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) AND
       NOT EXISTS(SELECT 1 FROM public.grant_evidence_files f WHERE f.tenant_id=NEW.tenant_id
         AND f.document_id=NEW.document_id AND f.grant_id=NEW.grant_id AND f.object_id=NEW.object_id) THEN
     RAISE EXCEPTION 'Grant evidence requires a matching upload' USING ERRCODE='23514';
    END IF;
    RETURN NULL;
   END $fn$`,
  `CREATE CONSTRAINT TRIGGER grant_evidence_pair AFTER INSERT ON grant_documents DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (left(NEW.object_id,10)='grantfile_') EXECUTE FUNCTION public.wimblo_grant_evidence_pair()`,
  // Preserve exact object identity without interrupting retention, holds or deletion confirmation.
  `CREATE FUNCTION public.wimblo_grant_evidence_object_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE lifecycle text[]:=ARRAY['state','state_changed_at','legal_hold','retain_until','deleted_at'];
   BEGIN
    IF (to_jsonb(NEW)-lifecycle) IS DISTINCT FROM (to_jsonb(OLD)-lifecycle)
       AND EXISTS(SELECT 1 FROM public.grant_evidence_files f WHERE f.tenant_id=OLD.tenant_id
         AND f.object_id=OLD.object_id AND f.object_revision=OLD.revision) THEN
     RAISE EXCEPTION 'Published grant evidence object identity is immutable' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
   END $fn$`,
  `CREATE TRIGGER grant_evidence_object_guard BEFORE UPDATE ON object_metadata
    FOR EACH ROW WHEN (left(OLD.object_id,10)='grantfile_') EXECUTE FUNCTION public.wimblo_grant_evidence_object_guard()`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=49 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(50,'grants-pledge-exclusivity',[
  // Keep writes out between the legacy overlap check and trigger installation.
  `LOCK TABLE public.fundraising_gifts, public.grant_gift_links IN SHARE ROW EXCLUSIVE MODE`,
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing grants-pledge-exclusivity' USING ERRCODE='23514';
    END IF;
    IF EXISTS(SELECT 1 FROM public.grant_gift_links l
       JOIN public.fundraising_gifts g USING(tenant_id,gift_id)
       WHERE l.unlinked_at IS NULL AND g.pledge_id IS NOT NULL) THEN
      RAISE EXCEPTION 'Review active grant links on pledged gifts by tenant and gift ID. Resolve each overlap through an authorized unlink or pledge correction before retrying migration 50.'
        USING ERRCODE='23514',CONSTRAINT='grant_gift_pledge_exclusive';
    END IF;
   END $ddl$`,
  // A later refund or correction may legitimately differ from the original snapshot.
  // Validate only new active links. The restore owner may replay historical drift, never double allocation.
  `CREATE FUNCTION public.wimblo_grant_gift_snapshot_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE gift record; funder uuid;
   BEGIN
    SELECT a.funder_party_id INTO funder FROM public.grant_applications a
     WHERE a.tenant_id=NEW.tenant_id AND a.grant_id=NEW.grant_id FOR SHARE;
    SELECT g.party_id,g.gift_date,g.amount_cents,g.currency,g.gift_type,g.status,g.pledge_id INTO gift
     FROM public.fundraising_gifts g WHERE g.tenant_id=NEW.tenant_id AND g.gift_id=NEW.gift_id FOR UPDATE;
    IF gift.pledge_id IS NOT NULL THEN
     RAISE EXCEPTION 'A pledged gift cannot be linked to a grant' USING ERRCODE='23514',CONSTRAINT='grant_gift_pledge_exclusive';
    END IF;
    IF current_user<>pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) AND
       (gift.status IS DISTINCT FROM 'posted' OR gift.gift_type IS DISTINCT FROM 'grant' OR
        gift.party_id IS DISTINCT FROM funder OR gift.currency IS DISTINCT FROM NEW.currency OR
        gift.gift_date IS DISTINCT FROM NEW.gift_date_at_link OR gift.amount_cents IS DISTINCT FROM NEW.amount_cents_at_link) THEN
     RAISE EXCEPTION 'Refresh the gift and grant before linking' USING ERRCODE='23514',CONSTRAINT='grant_gift_snapshot_current';
    END IF;
    RETURN NULL;
   END $fn$`,
  `CREATE TRIGGER grant_gift_snapshot_current AFTER INSERT ON public.grant_gift_links
    FOR EACH ROW WHEN (NEW.unlinked_at IS NULL) EXECUTE FUNCTION public.wimblo_grant_gift_snapshot_guard()`,
  `CREATE FUNCTION public.wimblo_pledge_grant_exclusion() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   BEGIN
    IF EXISTS(SELECT 1 FROM public.grant_gift_links l
      WHERE l.tenant_id=NEW.tenant_id AND l.gift_id=NEW.gift_id AND l.unlinked_at IS NULL) THEN
     RAISE EXCEPTION 'A grant-linked gift cannot be applied to a pledge' USING ERRCODE='23514',CONSTRAINT='grant_gift_pledge_exclusive';
    END IF;
    RETURN NULL;
   END $fn$`,
  `CREATE TRIGGER grant_gift_pledge_exclusive AFTER INSERT OR UPDATE OF pledge_id,tenant_id,gift_id ON public.fundraising_gifts
    FOR EACH ROW WHEN (NEW.pledge_id IS NOT NULL) EXECUTE FUNCTION public.wimblo_pledge_grant_exclusion()`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=50 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(51,'events-registration',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing events-registration' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE event_sessions(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    event_id uuid NOT NULL,
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 160),
    location text NOT NULL CHECK (char_length(btrim(location)) BETWEEN 1 AND 200),
    starts_at timestamptz NOT NULL,
    ends_at timestamptz NOT NULL,
    capacity integer NOT NULL CHECK (capacity BETWEEN 1 AND 10000),
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
    version integer NOT NULL DEFAULT 1 CHECK (version=CASE status WHEN 'open' THEN 1 ELSE 2 END),
    created_by_identity_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (isfinite(starts_at) AND isfinite(ends_at) AND starts_at<ends_at),
    PRIMARY KEY (tenant_id,event_id),
    FOREIGN KEY (tenant_id,created_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
   )`,
  `CREATE INDEX event_sessions_schedule ON event_sessions(tenant_id,starts_at DESC,event_id)`,
  `CREATE TABLE event_ticket_types(
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    ticket_type_id uuid NOT NULL,
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
    capacity integer NOT NULL CHECK (capacity BETWEEN 1 AND 10000),
    PRIMARY KEY (tenant_id,event_id,ticket_type_id),
    FOREIGN KEY (tenant_id,event_id) REFERENCES event_sessions(tenant_id,event_id) ON DELETE RESTRICT
   )`,
  `CREATE UNIQUE INDEX event_ticket_types_name ON event_ticket_types(tenant_id,event_id,lower(btrim(name)))`,
  `CREATE TABLE event_registrations(
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    registration_id uuid NOT NULL,
    ticket_type_id uuid NOT NULL,
    party_id uuid NOT NULL,
    status text NOT NULL CHECK (status IN ('confirmed','waitlisted','checked_in','cancelled')),
    version integer NOT NULL DEFAULT 1 CHECK (version BETWEEN 1 AND 3),
    queue_number bigint NOT NULL CHECK (queue_number>0),
    created_at timestamptz NOT NULL DEFAULT now(),
    checked_in_at timestamptz,
    cancelled_at timestamptz,
    cancel_reason text,
    PRIMARY KEY (tenant_id,event_id,registration_id),
    UNIQUE (tenant_id,event_id,queue_number),
    FOREIGN KEY (tenant_id,event_id,ticket_type_id) REFERENCES event_ticket_types(tenant_id,event_id,ticket_type_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,party_id) REFERENCES people(tenant_id,party_id) ON DELETE RESTRICT,
    CHECK ((status='checked_in')=(checked_in_at IS NOT NULL)),
    CHECK ((status='cancelled')=(cancelled_at IS NOT NULL)),
    CHECK ((status='cancelled')=(cancel_reason IS NOT NULL)),
    CHECK (cancel_reason IS NULL OR char_length(btrim(cancel_reason)) BETWEEN 3 AND 500)
   )`,
  `CREATE UNIQUE INDEX event_registrations_active_party ON event_registrations(tenant_id,event_id,party_id) WHERE status<>'cancelled'`,
  `CREATE INDEX event_registrations_person ON event_registrations(tenant_id,party_id)`,
  `CREATE INDEX event_registrations_seats ON event_registrations(tenant_id,event_id,ticket_type_id) WHERE status IN ('confirmed','checked_in')`,
  `CREATE INDEX event_registrations_waiting ON event_registrations(tenant_id,event_id,queue_number) WHERE status='waitlisted'`,
  `CREATE TABLE event_activities(
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    activity_id uuid NOT NULL,
    registration_id uuid,
    action text NOT NULL CHECK (action IN ('created','registered','waitlisted','promoted','cancelled','checked_in','closed')),
    actor_identity_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,activity_id),
    FOREIGN KEY (tenant_id,event_id) REFERENCES event_sessions(tenant_id,event_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,event_id,registration_id) REFERENCES event_registrations(tenant_id,event_id,registration_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    CHECK ((registration_id IS NULL)=(action IN ('created','closed')))
   )`,
  `CREATE INDEX event_activities_history ON event_activities(tenant_id,event_id,at DESC,activity_id)`,
  `CREATE TABLE event_requests(
    tenant_id uuid NOT NULL,
    request_id uuid NOT NULL,
    actor_identity_id uuid NOT NULL,
    request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
    result jsonb NOT NULL CHECK (jsonb_typeof(result)='object' AND octet_length(result::text)<=2048),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,request_id),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
   )`,
  `CREATE FUNCTION public.wimblo_crm_event_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    actor_role text; seats integer; ticket_seats integer; occupied integer; ticket_occupied integer;
    restoring boolean:=TG_OP='INSERT' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
   BEGIN
    IF TG_OP IN ('DELETE','TRUNCATE') OR (TG_OP='UPDATE' AND TG_TABLE_NAME NOT IN ('event_sessions','event_registrations')) THEN
     RAISE EXCEPTION 'Event history is immutable' USING ERRCODE='42501';
    END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Event tenant mismatch' USING ERRCODE='42501';
    END IF;
    -- Restoring a closed event replays registrations for previously active people.
    -- A retired or merged party cannot have any registration, even in history.
    IF TG_TABLE_NAME='event_registrations' AND restoring THEN
     IF NOT EXISTS(SELECT 1 FROM public.parties p WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id
            AND p.status<>'merged' AND p.import_retired_at IS NULL) THEN
      RAISE EXCEPTION 'Event participant is no longer available' USING ERRCODE='23514';
     END IF;
    END IF;
    IF restoring THEN RETURN NEW; END IF;
    actor_role:=public.wimblo_crm_customization_role(actor);
    IF coalesce(actor_role,'') NOT IN ('owner','admin','staff') OR
       NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='events' AND state='enabled' FOR SHARE) THEN
     RAISE EXCEPTION 'Events write access is required' USING ERRCODE='42501';
    END IF;
    IF TG_TABLE_NAME='event_sessions' THEN
     IF TG_OP='INSERT' THEN
      IF NEW.created_by_identity_id IS DISTINCT FROM actor OR NEW.status<>'open' THEN
       RAISE EXCEPTION 'Event must open under the current actor' USING ERRCODE='42501';
      END IF;
     ELSE
      IF actor_role NOT IN ('owner','admin') THEN RAISE EXCEPTION 'An administrator must close the event' USING ERRCODE='42501'; END IF;
      IF OLD.status<>'open' OR NEW.status<>'closed' OR NEW.version<>OLD.version+1 OR
         (to_jsonb(NEW)-ARRAY['status','version']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','version']) THEN
       RAISE EXCEPTION 'Invalid event transition' USING ERRCODE='23514';
      END IF;
     END IF;
     RETURN NEW;
    END IF;
    IF TG_TABLE_NAME IN ('event_requests','event_activities') THEN
     IF NEW.actor_identity_id IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Event actor mismatch' USING ERRCODE='42501'; END IF;
     RETURN NEW;
    END IF;
    SELECT capacity INTO seats FROM public.event_sessions
     WHERE tenant_id=NEW.tenant_id AND event_id=NEW.event_id AND status='open' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'An open event is required' USING ERRCODE='23514'; END IF;
    IF TG_TABLE_NAME='event_ticket_types' THEN
     IF NEW.capacity>seats OR (SELECT count(*) FROM public.event_ticket_types WHERE tenant_id=NEW.tenant_id AND event_id=NEW.event_id)>=10 THEN
      RAISE EXCEPTION 'Ticket capacity or type limit exceeded' USING ERRCODE='23514';
     END IF;
     RETURN NEW;
    END IF;
    IF TG_OP='UPDATE' THEN
     IF NEW.version<>OLD.version+1 OR NOT ((OLD.status='confirmed' AND NEW.status IN ('cancelled','checked_in')) OR
        (OLD.status='waitlisted' AND NEW.status IN ('cancelled','confirmed'))) OR
        (to_jsonb(NEW)-ARRAY['status','version','cancelled_at','cancel_reason','checked_in_at']) IS DISTINCT FROM
        (to_jsonb(OLD)-ARRAY['status','version','cancelled_at','cancel_reason','checked_in_at']) THEN
      RAISE EXCEPTION 'Invalid registration transition' USING ERRCODE='23514';
     END IF;
    ELSIF NEW.version<>1 OR NEW.status NOT IN ('confirmed','waitlisted') OR NEW.queue_number<>
          (SELECT coalesce(max(queue_number),0)+1 FROM public.event_registrations WHERE tenant_id=NEW.tenant_id AND event_id=NEW.event_id) THEN
     RAISE EXCEPTION 'Invalid registration queue position or initial state' USING ERRCODE='23514';
    END IF;
    IF TG_OP='INSERT' OR NEW.status IN ('confirmed','checked_in') THEN
     IF NOT EXISTS(SELECT 1 FROM public.parties p JOIN public.people person USING(tenant_id,party_id)
       WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id AND p.party_type='person'
        AND p.status='active' AND p.import_retired_at IS NULL AND NOT person.is_deceased FOR SHARE OF p,person) THEN
      RAISE EXCEPTION 'Registration requires an active person' USING ERRCODE='23514';
     END IF;
    END IF;
    IF NEW.status IN ('confirmed','waitlisted') THEN
     SELECT capacity INTO ticket_seats FROM public.event_ticket_types
      WHERE tenant_id=NEW.tenant_id AND event_id=NEW.event_id AND ticket_type_id=NEW.ticket_type_id;
     IF NOT FOUND THEN RAISE EXCEPTION 'Ticket type does not belong to this event' USING ERRCODE='23503'; END IF;
     SELECT count(*),count(*) FILTER(WHERE ticket_type_id=NEW.ticket_type_id) INTO occupied,ticket_occupied
      FROM public.event_registrations WHERE tenant_id=NEW.tenant_id AND event_id=NEW.event_id AND status IN ('confirmed','checked_in');
     IF (NEW.status='confirmed') IS DISTINCT FROM (occupied<seats AND ticket_occupied<ticket_seats) THEN
      RAISE EXCEPTION 'Registration does not match remaining capacity' USING ERRCODE='23514';
     END IF;
    END IF;
    RETURN NEW;
   END $fn$`,
  ...['event_sessions','event_ticket_types','event_registrations','event_activities','event_requests'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
   `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
   `CREATE TRIGGER event_guard BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_event_guard()`,
   `CREATE TRIGGER event_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_event_guard()`
  ]),
  `CREATE OR REPLACE FUNCTION wimblo_crm_merge_review(p_source uuid,p_target uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   DECLARE review jsonb;
   BEGIN
    review:=public.wimblo_crm_merge_review_v31(p_source,p_target);
    IF EXISTS(SELECT 1 FROM public.event_registrations WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
       OR EXISTS(SELECT 1 FROM public.crm_party_profiles WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
       OR EXISTS(SELECT 1 FROM public.fundraising_recognition_events WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target) AND action='grant') THEN
     RETURN review||jsonb_build_object('eligible',false);
    END IF;
    RETURN review;
   END $fn$`,
  `CREATE OR REPLACE FUNCTION wimblo_crm_import_assert_party_reversible(requested_tenant uuid,requested_party uuid) RETURNS void
   LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $fn$
    DECLARE parent_status text; retired_at timestamptz;
    BEGIN
     IF current_setting('transaction_isolation')<>'read committed' THEN
      RAISE EXCEPTION 'Import retirement requires read committed isolation' USING ERRCODE='23514';
     END IF;
     SELECT status,import_retired_at INTO parent_status,retired_at FROM parties
      WHERE tenant_id=requested_tenant AND party_id=requested_party FOR UPDATE;
     IF NOT FOUND OR parent_status<>'active' OR retired_at IS NOT NULL THEN
      RAISE EXCEPTION 'Import retirement requires an active party' USING ERRCODE='23514';
     END IF;
     IF EXISTS (SELECT 1 FROM relationships WHERE tenant_id=requested_tenant AND (from_party_id=requested_party OR to_party_id=requested_party))
      OR EXISTS (SELECT 1 FROM crm_subjects s WHERE s.tenant_id=requested_tenant AND s.party_id=requested_party AND s.owner_identity_id IS NOT NULL)
      ${['contact_points','leads','opportunities','fundraising_pledges','fundraising_gifts','fundraising_recognition_events','fundraising_receipts','fundraising_annual_receipts','crm_party_profiles'].map(table=>
        `OR EXISTS (SELECT 1 FROM ${table} WHERE tenant_id=requested_tenant AND party_id=requested_party)`).join('\n      ')}
      ${['crm_activities','crm_tasks','crm_task_events','crm_notes','crm_note_revisions','crm_attachment_links','crm_ownership_events','crm_documents','crm_document_scans'].map(table=>
        `OR EXISTS (SELECT 1 FROM ${table} d JOIN crm_subjects s USING (tenant_id,subject_id) WHERE d.tenant_id=requested_tenant AND s.party_id=requested_party)`).join('\n      ')}
      OR EXISTS (SELECT 1 FROM public.event_registrations WHERE tenant_id=requested_tenant AND party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.grant_applications WHERE tenant_id=requested_tenant AND funder_party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.crm_party_merges WHERE tenant_id=requested_tenant AND (source_party_id=requested_party OR target_party_id=requested_party))
      OR EXISTS (SELECT 1 FROM public.crm_saved_reports WHERE tenant_id=requested_tenant AND strpos(lower(definition::text),requested_party::text)>0)
      OR EXISTS (SELECT 1 FROM wimblo_platform.durable_jobs WHERE tenant_id=requested_tenant AND strpos(lower(payload::text),requested_party::text)>0)
      OR (SELECT count(*) FROM public.crm_import_source_mappings WHERE tenant_id=requested_tenant AND party_subject_id=requested_party)<>1
     THEN
      RAISE EXCEPTION 'Import retirement refused: party has dependent records or ownership history' USING ERRCODE='23514';
     END IF;
    END
   $fn$`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=51 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(52,'event-helper-access',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing event-helper-access' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE event_helper_access(
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    identity_id uuid NOT NULL,
    version integer NOT NULL CHECK (version>=1),
    membership_version integer NOT NULL CHECK (membership_version>=1),
    assigned boolean NOT NULL,
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 3 AND 500),
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,event_id,identity_id,version),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,event_id) REFERENCES event_sessions(tenant_id,event_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES event_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
   )`,
  `CREATE INDEX event_helper_assignments ON event_helper_access(tenant_id,identity_id,event_id,version DESC)`,
  `ALTER TABLE event_helper_access ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE event_helper_access FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY event_helper_access_tenant_isolation ON event_helper_access USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
  // Use a dedicated predicate instead of expanding the roles admitted to CRM.
  `CREATE FUNCTION public.wimblo_crm_event_helper_version(p_identity uuid) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   DECLARE active_version integer;
   BEGIN
    PERFORM public.wimblo_crm_write_gate();
    SELECT m.version INTO active_version FROM public.tenants t
     JOIN wimblo_platform.memberships m ON m.tenant_id=t.tenant_id
     JOIN wimblo_platform.global_identities i ON i.identity_id=m.identity_id AND i.status='active'
     JOIN wimblo_platform.tenant_modules c ON c.tenant_id=t.tenant_id AND c.module_key='core'
     WHERE t.tenant_id=public.wimblo_current_tenant() AND t.status='active' AND c.state='enabled'
       AND m.identity_id=p_identity AND m.role='helper' AND m.status='active' FOR SHARE OF t,m,i,c;
    RETURN active_version;
   END $fn$`,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_event_helper_version(uuid) FROM PUBLIC`,
  `CREATE FUNCTION public.wimblo_crm_event_access_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    prior record; event_status text;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Helper assignment history is immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Event tenant mismatch' USING ERRCODE='42501';
    END IF;
    -- The owner may restore closed sessions and superseded assignments in any row order.
    IF current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN NEW; END IF;
    IF actor IS DISTINCT FROM NEW.actor_identity_id OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
       OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='events' AND state='enabled' FOR SHARE)
       OR public.wimblo_crm_event_helper_version(NEW.identity_id) IS DISTINCT FROM NEW.membership_version THEN
     RAISE EXCEPTION 'Current administrator and active helper are required' USING ERRCODE='42501';
    END IF;
    SELECT status INTO event_status FROM public.event_sessions WHERE tenant_id=NEW.tenant_id AND event_id=NEW.event_id FOR UPDATE;
    IF NOT FOUND OR (NEW.assigned AND event_status<>'open') THEN
     RAISE EXCEPTION 'An open event is required to assign helpers' USING ERRCODE='23514';
    END IF;
    SELECT version,assigned,membership_version INTO prior FROM public.event_helper_access
     WHERE tenant_id=NEW.tenant_id AND event_id=NEW.event_id AND identity_id=NEW.identity_id ORDER BY version DESC LIMIT 1;
    IF NEW.version<>coalesce(prior.version,0)+1 OR NEW.assigned=coalesce(prior.assigned AND prior.membership_version=NEW.membership_version,false) THEN
     RAISE EXCEPTION 'Helper assignment has changed' USING ERRCODE='23505';
    END IF;
    RETURN NEW;
   END $fn$`,
  `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON event_helper_access FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
  `CREATE TRIGGER event_access_guard BEFORE INSERT OR UPDATE OR DELETE ON event_helper_access FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_event_access_guard()`,
  `CREATE TRIGGER event_access_no_truncate BEFORE TRUNCATE ON event_helper_access FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_event_access_guard()`,
  `CREATE FUNCTION public.wimblo_crm_event_access_receipt() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.event_requests q WHERE q.tenant_id=NEW.tenant_id AND q.request_id=NEW.request_id
      AND q.actor_identity_id=NEW.actor_identity_id AND q.result=jsonb_build_object('requestId',NEW.request_id,
        'identityId',NEW.identity_id,'assigned',NEW.assigned,'version',NEW.version,'replayed',false)) THEN
     RAISE EXCEPTION 'Assignment must retain its matching request receipt' USING ERRCODE='23514';
    END IF;
    RETURN NULL;
   END $fn$`,
  `CREATE CONSTRAINT TRIGGER event_access_receipt AFTER INSERT ON event_helper_access DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_event_access_receipt()`,
  `CREATE OR REPLACE FUNCTION public.wimblo_crm_event_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    member_version integer; helper_event uuid;
    actor_role text; seats integer; ticket_seats integer; occupied integer; ticket_occupied integer;
    restoring boolean:=TG_OP='INSERT' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
   BEGIN
    IF TG_OP IN ('DELETE','TRUNCATE') OR (TG_OP='UPDATE' AND TG_TABLE_NAME NOT IN ('event_sessions','event_registrations')) THEN
     RAISE EXCEPTION 'Event history is immutable' USING ERRCODE='42501';
    END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Event tenant mismatch' USING ERRCODE='42501';
    END IF;
    -- Restoring a closed event replays registrations for previously active people.
    -- A retired or merged party cannot have any registration, even in history.
    IF TG_TABLE_NAME='event_registrations' AND restoring THEN
     IF NOT EXISTS(SELECT 1 FROM public.parties p WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id
            AND p.status<>'merged' AND p.import_retired_at IS NULL) THEN
      RAISE EXCEPTION 'Event participant is no longer available' USING ERRCODE='23514';
     END IF;
    END IF;
    IF restoring THEN RETURN NEW; END IF;
    actor_role:=public.wimblo_crm_customization_role(actor);
    IF actor_role IS NULL THEN
     member_version:=public.wimblo_crm_event_helper_version(actor);
     IF member_version IS NOT NULL THEN
      IF TG_TABLE_NAME='event_registrations' AND TG_OP='UPDATE' THEN
       IF OLD.status<>'confirmed' OR NEW.status<>'checked_in' THEN
        RAISE EXCEPTION 'Helpers can only check in confirmed attendees' USING ERRCODE='42501';
       END IF;
       helper_event:=NEW.event_id;
      ELSIF TG_TABLE_NAME='event_activities' THEN
       IF NEW.action<>'checked_in' OR NEW.actor_identity_id IS DISTINCT FROM actor OR
          NOT EXISTS(SELECT 1 FROM public.event_registrations r WHERE r.tenant_id=NEW.tenant_id AND r.event_id=NEW.event_id
           AND r.registration_id=NEW.registration_id AND r.status='checked_in' AND r.checked_in_at=NEW.at) OR
          EXISTS(SELECT 1 FROM public.event_activities a WHERE a.tenant_id=NEW.tenant_id AND a.event_id=NEW.event_id
           AND a.registration_id=NEW.registration_id AND a.action='checked_in') THEN
        RAISE EXCEPTION 'Helper activity must match the current check-in' USING ERRCODE='42501';
       END IF;
       helper_event:=NEW.event_id;
      ELSIF TG_TABLE_NAME='event_requests' THEN
       IF NEW.actor_identity_id IS DISTINCT FROM actor OR NOT EXISTS(
         SELECT 1 FROM public.event_registrations r
         WHERE r.tenant_id=NEW.tenant_id AND r.event_id=(NEW.result->>'eventId')::uuid
           AND r.registration_id=(NEW.result->>'registrationId')::uuid AND r.status='checked_in'
           AND NEW.result=jsonb_build_object('requestId',NEW.request_id,'eventId',r.event_id,'registrationId',r.registration_id,
             'alreadyCheckedIn',NEW.result->'alreadyCheckedIn','replayed',false)
           AND jsonb_typeof(NEW.result->'alreadyCheckedIn')='boolean'
           AND EXISTS(SELECT 1 FROM public.event_activities a WHERE a.tenant_id=r.tenant_id AND a.event_id=r.event_id
             AND a.registration_id=r.registration_id AND a.action='checked_in'
             AND (NEW.result->'alreadyCheckedIn'='true'::jsonb OR a.actor_identity_id=actor))) THEN
        RAISE EXCEPTION 'Helper receipt must match a check-in' USING ERRCODE='42501';
       END IF;
       helper_event:=(NEW.result->>'eventId')::uuid;
      ELSE
       RAISE EXCEPTION 'Helper action is unavailable' USING ERRCODE='42501';
      END IF;
      PERFORM 1 FROM public.event_sessions WHERE tenant_id=NEW.tenant_id AND event_id=helper_event AND status='open' FOR UPDATE;
      IF NOT FOUND OR NOT coalesce((
        SELECT h.assigned AND h.membership_version=member_version
          AND h.version::text=current_setting('wimblo.event_assignment_version',true)
        FROM public.event_helper_access h WHERE h.tenant_id=NEW.tenant_id AND h.event_id=helper_event AND h.identity_id=actor
        ORDER BY h.version DESC LIMIT 1),false) THEN
       RAISE EXCEPTION 'An active helper assignment is required' USING ERRCODE='42501';
      END IF;
      actor_role:='helper';
     END IF;
    END IF;
    IF coalesce(actor_role,'') NOT IN ('owner','admin','staff','helper') OR
       NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='events' AND state='enabled' FOR SHARE) THEN
     RAISE EXCEPTION 'Events write access is required' USING ERRCODE='42501';
    END IF;
    IF TG_TABLE_NAME='event_sessions' THEN
     IF TG_OP='INSERT' THEN
      IF NEW.created_by_identity_id IS DISTINCT FROM actor OR NEW.status<>'open' THEN
       RAISE EXCEPTION 'Event must open under the current actor' USING ERRCODE='42501';
      END IF;
     ELSE
      IF actor_role NOT IN ('owner','admin') THEN RAISE EXCEPTION 'An administrator must close the event' USING ERRCODE='42501'; END IF;
      IF OLD.status<>'open' OR NEW.status<>'closed' OR NEW.version<>OLD.version+1 OR
         (to_jsonb(NEW)-ARRAY['status','version']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','version']) THEN
       RAISE EXCEPTION 'Invalid event transition' USING ERRCODE='23514';
      END IF;
     END IF;
     RETURN NEW;
    END IF;
    IF TG_TABLE_NAME IN ('event_requests','event_activities') THEN
     IF NEW.actor_identity_id IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Event actor mismatch' USING ERRCODE='42501'; END IF;
     RETURN NEW;
    END IF;
    SELECT capacity INTO seats FROM public.event_sessions
     WHERE tenant_id=NEW.tenant_id AND event_id=NEW.event_id AND status='open' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'An open event is required' USING ERRCODE='23514'; END IF;
    IF TG_TABLE_NAME='event_ticket_types' THEN
     IF NEW.capacity>seats OR (SELECT count(*) FROM public.event_ticket_types WHERE tenant_id=NEW.tenant_id AND event_id=NEW.event_id)>=10 THEN
      RAISE EXCEPTION 'Ticket capacity or type limit exceeded' USING ERRCODE='23514';
     END IF;
     RETURN NEW;
    END IF;
    IF TG_OP='UPDATE' THEN
     IF NEW.version<>OLD.version+1 OR NOT ((OLD.status='confirmed' AND NEW.status IN ('cancelled','checked_in')) OR
        (OLD.status='waitlisted' AND NEW.status IN ('cancelled','confirmed'))) OR
        (to_jsonb(NEW)-ARRAY['status','version','cancelled_at','cancel_reason','checked_in_at']) IS DISTINCT FROM
        (to_jsonb(OLD)-ARRAY['status','version','cancelled_at','cancel_reason','checked_in_at']) THEN
      RAISE EXCEPTION 'Invalid registration transition' USING ERRCODE='23514';
     END IF;
    ELSIF NEW.version<>1 OR NEW.status NOT IN ('confirmed','waitlisted') OR NEW.queue_number<>
          (SELECT coalesce(max(queue_number),0)+1 FROM public.event_registrations WHERE tenant_id=NEW.tenant_id AND event_id=NEW.event_id) THEN
     RAISE EXCEPTION 'Invalid registration queue position or initial state' USING ERRCODE='23514';
    END IF;
    IF TG_OP='INSERT' OR NEW.status IN ('confirmed','checked_in') THEN
     IF NOT EXISTS(SELECT 1 FROM public.parties p JOIN public.people person USING(tenant_id,party_id)
       WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id AND p.party_type='person'
        AND p.status='active' AND p.import_retired_at IS NULL AND NOT person.is_deceased FOR SHARE OF p,person) THEN
      RAISE EXCEPTION 'Registration requires an active person' USING ERRCODE='23514';
     END IF;
    END IF;
    IF NEW.status IN ('confirmed','waitlisted') THEN
     SELECT capacity INTO ticket_seats FROM public.event_ticket_types
      WHERE tenant_id=NEW.tenant_id AND event_id=NEW.event_id AND ticket_type_id=NEW.ticket_type_id;
     IF NOT FOUND THEN RAISE EXCEPTION 'Ticket type does not belong to this event' USING ERRCODE='23503'; END IF;
     SELECT count(*),count(*) FILTER(WHERE ticket_type_id=NEW.ticket_type_id) INTO occupied,ticket_occupied
      FROM public.event_registrations WHERE tenant_id=NEW.tenant_id AND event_id=NEW.event_id AND status IN ('confirmed','checked_in');
     IF (NEW.status='confirmed') IS DISTINCT FROM (occupied<seats AND ticket_occupied<ticket_seats) THEN
      RAISE EXCEPTION 'Registration does not match remaining capacity' USING ERRCODE='23514';
     END IF;
    END IF;
    RETURN NEW;
   END $fn$`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=52 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(53,'event-follow-ups',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing event-follow-ups' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE event_follow_ups(
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    registration_id uuid NOT NULL,
    task_id uuid NOT NULL,
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,event_id,registration_id),
    UNIQUE (tenant_id,task_id),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,event_id,registration_id) REFERENCES event_registrations(tenant_id,event_id,registration_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,task_id) REFERENCES crm_tasks(tenant_id,task_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES event_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
   )`,
  `ALTER TABLE event_follow_ups ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE event_follow_ups FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY event_follow_ups_tenant_isolation ON event_follow_ups USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
  `CREATE FUNCTION public.wimblo_crm_event_follow_up_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    assignee uuid;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Event follow-up links are immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Event tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF NOT restoring AND (actor IS DISTINCT FROM NEW.actor_identity_id
       OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin','staff')
       OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='events' AND state='enabled' FOR SHARE)) THEN
     RAISE EXCEPTION 'Event follow-up requires active staff access' USING ERRCODE='42501';
    END IF;
    -- Restore keeps the original check-in, task subject and creator. The task and attendee may have changed since then.
    SELECT t.owner_identity_id INTO assignee FROM public.event_registrations r
     JOIN public.crm_tasks t ON t.tenant_id=r.tenant_id AND t.subject_id=r.party_id
     JOIN public.crm_subjects s ON s.tenant_id=t.tenant_id AND s.subject_id=t.subject_id AND s.subject_type='party' AND s.party_id=r.party_id
     JOIN public.parties p ON p.tenant_id=r.tenant_id AND p.party_id=r.party_id
     JOIN public.people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
     WHERE r.tenant_id=NEW.tenant_id AND r.event_id=NEW.event_id AND r.registration_id=NEW.registration_id
      AND r.status='checked_in' AND t.task_id=NEW.task_id
      AND EXISTS (SELECT 1 FROM public.crm_task_events e WHERE e.tenant_id=t.tenant_id AND e.task_id=t.task_id
        AND e.subject_id=t.subject_id AND e.action='created' AND e.actor_identity_id=NEW.actor_identity_id)
      AND (restoring OR (p.party_type='person' AND p.status='active' AND p.import_retired_at IS NULL AND NOT person.is_deceased
        AND t.version=1 AND t.status='open' AND t.reminder_at IS NULL AND t.due_at IS NOT NULL
        AND char_length(btrim(t.title)) BETWEEN 1 AND 200))
     FOR SHARE OF r,t,p,person;
    IF NOT FOUND OR (NOT restoring AND coalesce(public.wimblo_crm_customization_role(assignee),'') NOT IN ('owner','admin','staff')) THEN
     RAISE EXCEPTION 'A matching checked-in attendee and eligible CRM task are required' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
   END $fn$`,
  `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON event_follow_ups FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
  `CREATE TRIGGER event_follow_up_guard BEFORE INSERT OR UPDATE OR DELETE ON event_follow_ups FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_event_follow_up_guard()`,
  `CREATE TRIGGER event_follow_up_no_truncate BEFORE TRUNCATE ON event_follow_ups FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_event_follow_up_guard()`,
  `CREATE FUNCTION public.wimblo_crm_event_follow_up_owner() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   BEGIN
    IF EXISTS (SELECT 1 FROM public.event_follow_ups f WHERE f.tenant_id=OLD.tenant_id AND f.task_id=OLD.task_id) THEN
     IF coalesce(public.wimblo_crm_customization_role(NEW.owner_identity_id),'') NOT IN ('owner','admin','staff') THEN
      RAISE EXCEPTION 'Choose an active owner, admin or staff member for this event follow-up'
       USING ERRCODE='23514',CONSTRAINT='event_follow_up_owner_eligible';
     END IF;
    END IF;
    RETURN NEW;
   END $fn$`,
  `CREATE TRIGGER event_follow_up_owner BEFORE UPDATE OF owner_identity_id ON crm_tasks
    FOR EACH ROW WHEN (OLD.owner_identity_id IS DISTINCT FROM NEW.owner_identity_id)
    EXECUTE FUNCTION public.wimblo_crm_event_follow_up_owner()`,
  `CREATE FUNCTION public.wimblo_crm_event_follow_up_receipt() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.event_requests q WHERE q.tenant_id=NEW.tenant_id AND q.request_id=NEW.request_id
      AND q.actor_identity_id=NEW.actor_identity_id AND q.result=jsonb_build_object('requestId',NEW.request_id,
        'eventId',NEW.event_id,'registrationId',NEW.registration_id,'taskId',NEW.task_id,'replayed',false)) THEN
     RAISE EXCEPTION 'Event follow-up must retain its matching request receipt' USING ERRCODE='23514';
    END IF;
    RETURN NULL;
   END $fn$`,
  `CREATE CONSTRAINT TRIGGER event_follow_up_receipt AFTER INSERT ON event_follow_ups DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_event_follow_up_receipt()`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=53 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(54,'event-sponsorships',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing event-sponsorships' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  // Pin the two-decimal codes at migration time. Locale data updates must never change a recorded checksum.
  `CREATE TABLE event_sponsorships(
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    sponsorship_id uuid NOT NULL,
    party_id uuid NOT NULL,
    title text NOT NULL CHECK (title=btrim(title) AND char_length(title) BETWEEN 1 AND 160),
    amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 1000000000000),
    currency char(3) NOT NULL CHECK (currency IN (
     'AED','AMD','ANG','AOA','ARS','AUD','AWG','AZN','BAM','BBD','BDT','BGN','BMD','BND','BOB','BRL','BSD','BTN','BWP','BYN','BZD',
     'CAD','CDF','CHF','CNY','CRC','CUC','CUP','CVE','CZK','DKK','DOP','DZD','EGP','ERN','ETB','EUR','FJD','FKP','GBP','GEL','GHS',
     'GIP','GMD','GTQ','GYD','HKD','HNL','HRK','HTG','ILS','INR','JMD','KES','KGS','KHR','KYD','KZT','LKR','LRD','LSL','MAD','MDL',
     'MKD','MNT','MOP','MRU','MUR','MVR','MWK','MXN','MYR','MZN','NAD','NGN','NIO','NOK','NPR','NZD','PAB','PEN','PGK','PHP','PLN',
     'QAR','RON','RSD','RUB','SAR','SBD','SCR','SDG','SEK','SGD','SHP','SLE','SRD','SSP','STN','SVC','SZL','THB','TJS','TMT','TOP',
     'TRY','TTD','TWD','TZS','UAH','USD','UYU','UZS','VES','WST','XCD','XCG','XDR','XSU','ZAR','ZMW','ZWG','ZWL')),
    benefits jsonb NOT NULL CHECK (jsonb_typeof(benefits)='array' AND jsonb_array_length(benefits) BETWEEN 1 AND 20),
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,event_id,sponsorship_id),
    UNIQUE (tenant_id,sponsorship_id),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,event_id) REFERENCES event_sessions(tenant_id,event_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,party_id) REFERENCES organizations(tenant_id,party_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,currency) REFERENCES fundraising_settings(tenant_id,base_currency) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES event_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
   )`,
  `CREATE UNIQUE INDEX event_sponsorship_title ON event_sponsorships(tenant_id,event_id,party_id,lower(title))`,
  `CREATE INDEX event_sponsorship_party ON event_sponsorships(tenant_id,party_id)`,
  `CREATE TABLE event_sponsorship_actions(
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    sponsorship_id uuid NOT NULL,
    version integer NOT NULL CHECK (version>=2),
    action text NOT NULL CHECK (action IN ('benefit','link','unlink')),
    benefit_index integer CHECK (benefit_index BETWEEN 0 AND 19),
    completed boolean,
    gift_id uuid,
    gift_version integer CHECK (gift_version>0),
    amount_cents bigint CHECK (amount_cents BETWEEN 1 AND 1000000000000),
    gift_date date,
    reason text CHECK (reason=btrim(reason) AND char_length(reason) BETWEEN 3 AND 500),
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,event_id,sponsorship_id,version),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,event_id,sponsorship_id) REFERENCES event_sponsorships(tenant_id,event_id,sponsorship_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,gift_id) REFERENCES fundraising_gifts(tenant_id,gift_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES event_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED,
    CHECK ((action='benefit')=(benefit_index IS NOT NULL) AND (action='benefit')=(completed IS NOT NULL)
       AND (action='benefit')=(gift_id IS NULL) AND (action='benefit')=(gift_version IS NULL)
       AND (action='benefit')=(amount_cents IS NULL) AND (action='benefit')=(gift_date IS NULL)
       AND (action='unlink')=(reason IS NOT NULL))
   )`,
  `CREATE INDEX event_sponsorship_gifts ON event_sponsorship_actions(tenant_id,gift_id,sponsorship_id,version DESC) WHERE gift_id IS NOT NULL`,
  `CREATE FUNCTION public.wimblo_crm_event_gift_in_use(p_gift uuid) RETURNS boolean LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $fn$
    SELECT EXISTS (SELECT 1 FROM public.event_sponsorship_actions a
     WHERE a.tenant_id=public.wimblo_current_tenant() AND a.gift_id=p_gift AND a.action='link'
      AND NOT EXISTS(SELECT 1 FROM public.event_sponsorship_actions b WHERE b.tenant_id=a.tenant_id
       AND b.sponsorship_id=a.sponsorship_id AND b.gift_id=a.gift_id AND b.action='unlink' AND b.version>a.version))
   $fn$`,
  `REVOKE ALL ON FUNCTION public.wimblo_crm_event_gift_in_use(uuid) FROM PUBLIC`,
  `CREATE FUNCTION public.wimblo_crm_event_sponsorship_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    actor_role text; operation text; event_state text; sponsor uuid;
    agreement record; gift record; last_action record; latest integer; claimed numeric;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Sponsorship history is immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Sponsorship tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF TG_TABLE_NAME='event_sponsorships' THEN
     operation:='create';
     sponsor:=NEW.party_id;
     IF jsonb_typeof(NEW.benefits) IS DISTINCT FROM 'array' OR
        (SELECT count(DISTINCT lower(item #>> '{}')) FROM jsonb_array_elements(NEW.benefits) item
          WHERE jsonb_typeof(item)='string' AND (item #>> '{}')=btrim(item #>> '{}')
            AND char_length(item #>> '{}') BETWEEN 1 AND 160)<>jsonb_array_length(NEW.benefits) THEN
      RAISE EXCEPTION 'Supply distinct benefit names' USING ERRCODE='23514';
     END IF;
    ELSE
     operation:=NEW.action;
    END IF;
    IF NOT restoring THEN
     actor_role:=public.wimblo_crm_customization_role(actor);
     IF actor IS DISTINCT FROM NEW.actor_identity_id OR coalesce(actor_role,'') NOT IN ('owner','admin','staff')
        OR (actor_role='staff' AND operation<>'benefit')
        OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='events' AND state='enabled' FOR SHARE)
        OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='fundraising' AND state='enabled' FOR SHARE) THEN
      RAISE EXCEPTION 'Sponsorship action unavailable' USING ERRCODE='42501';
     END IF;
    END IF;
    SELECT status INTO event_state FROM public.event_sessions WHERE tenant_id=NEW.tenant_id AND event_id=NEW.event_id FOR UPDATE;
    IF NOT FOUND OR (NOT restoring AND operation='create' AND event_state<>'open') THEN
     RAISE EXCEPTION 'Sponsorships require an open event at creation' USING ERRCODE='23514',CONSTRAINT='event_sponsorship_ineligible';
    END IF;
    IF operation<>'create' THEN
     SELECT * INTO agreement FROM public.event_sponsorships WHERE tenant_id=NEW.tenant_id
      AND event_id=NEW.event_id AND sponsorship_id=NEW.sponsorship_id;
     sponsor:=agreement.party_id;
    END IF;
    PERFORM 1 FROM public.parties p WHERE p.tenant_id=NEW.tenant_id AND p.party_id=sponsor AND p.party_type='organization'
     AND p.import_retired_at IS NULL AND p.status<>'merged' AND (restoring OR operation='unlink' OR p.status='active') FOR SHARE;
    IF NOT FOUND THEN
     RAISE EXCEPTION 'Sponsor organization is unavailable' USING ERRCODE='23514',CONSTRAINT='event_sponsorship_ineligible';
    END IF;
    -- Restore can replay actions in any order. The deferred check verifies their final chain and active claims.
    IF operation='create' OR restoring THEN RETURN NEW; END IF;
    SELECT coalesce(max(version),1) INTO latest FROM public.event_sponsorship_actions
      WHERE tenant_id=NEW.tenant_id AND sponsorship_id=NEW.sponsorship_id;
    IF NEW.version<>latest+1 THEN
     RAISE EXCEPTION 'Refresh the sponsorship' USING ERRCODE='23514',CONSTRAINT='event_sponsorship_ineligible';
    END IF;
    IF operation='benefit' THEN
     IF NEW.benefit_index>=jsonb_array_length(agreement.benefits) OR NEW.completed=coalesce((
       SELECT completed FROM public.event_sponsorship_actions WHERE tenant_id=NEW.tenant_id
        AND sponsorship_id=NEW.sponsorship_id AND benefit_index=NEW.benefit_index ORDER BY version DESC LIMIT 1),false) THEN
      RAISE EXCEPTION 'Choose a benefit that needs updating' USING ERRCODE='23514',CONSTRAINT='event_sponsorship_ineligible';
     END IF;
     RETURN NEW;
    END IF;
    SELECT * INTO gift FROM public.fundraising_gifts WHERE tenant_id=NEW.tenant_id AND gift_id=NEW.gift_id FOR UPDATE;
    IF NOT FOUND OR NEW.gift_version<>gift.version OR NEW.amount_cents<>gift.amount_cents OR NEW.gift_date<>gift.gift_date THEN
     RAISE EXCEPTION 'Refresh the gift' USING ERRCODE='23514',CONSTRAINT='event_sponsorship_ineligible';
    END IF;
    IF operation='unlink' THEN
     SELECT * INTO last_action FROM public.event_sponsorship_actions WHERE tenant_id=NEW.tenant_id
       AND sponsorship_id=NEW.sponsorship_id AND gift_id=NEW.gift_id ORDER BY version DESC LIMIT 1;
     IF last_action.action IS DISTINCT FROM 'link' THEN
      RAISE EXCEPTION 'No matching link' USING ERRCODE='23514',CONSTRAINT='event_sponsorship_ineligible';
     END IF;
     RETURN NEW;
    END IF;
    IF gift.party_id<>sponsor OR gift.currency<>agreement.currency OR gift.status<>'posted' OR gift.gift_type<>'sponsorship'
       OR gift.gift_kind<>'one_time' OR gift.pledge_id IS NOT NULL OR public.wimblo_crm_event_gift_in_use(NEW.gift_id)
       OR EXISTS(SELECT 1 FROM public.grant_gift_links WHERE tenant_id=NEW.tenant_id AND gift_id=NEW.gift_id AND unlinked_at IS NULL) THEN
     RAISE EXCEPTION 'Choose a posted, unused sponsorship gift' USING ERRCODE='23514',CONSTRAINT='event_sponsorship_ineligible';
    END IF;
    -- Include future posted gifts. Voids and refunds release capacity while preserving the original snapshot.
    SELECT coalesce(sum(a.amount_cents),0) INTO claimed FROM public.event_sponsorship_actions a
     JOIN public.fundraising_gifts g ON g.tenant_id=a.tenant_id AND g.gift_id=a.gift_id AND g.status='posted'
     WHERE a.tenant_id=NEW.tenant_id AND a.sponsorship_id=NEW.sponsorship_id AND a.action='link'
      AND NOT EXISTS(SELECT 1 FROM public.event_sponsorship_actions b WHERE b.tenant_id=a.tenant_id
       AND b.sponsorship_id=a.sponsorship_id AND b.gift_id=a.gift_id AND b.action='unlink' AND b.version>a.version);
    IF claimed+NEW.amount_cents>agreement.amount_cents THEN
     RAISE EXCEPTION 'Gift exceeds the remaining commitment' USING ERRCODE='23514',CONSTRAINT='event_sponsorship_ineligible';
    END IF;
    RETURN NEW;
   END $fn$`,
  `CREATE FUNCTION public.wimblo_crm_event_sponsorship_receipt() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE revision integer:=1; prior record; agreement record;
   BEGIN
    IF TG_TABLE_NAME='event_sponsorship_actions' THEN revision:=NEW.version; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.event_requests q WHERE q.tenant_id=NEW.tenant_id AND q.request_id=NEW.request_id
      AND q.actor_identity_id=NEW.actor_identity_id AND q.result=jsonb_build_object('requestId',NEW.request_id,
        'sponsorshipId',NEW.sponsorship_id,'version',revision,'replayed',false)) THEN
     RAISE EXCEPTION 'Sponsorship must retain its matching request receipt' USING ERRCODE='23514';
    END IF;
    IF current_user<>pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN NULL; END IF;
    IF revision=1 THEN
     IF NEW.amount_cents<(SELECT coalesce(sum(a.amount_cents),0) FROM public.event_sponsorship_actions a
       JOIN public.fundraising_gifts g ON g.tenant_id=a.tenant_id AND g.gift_id=a.gift_id AND g.status='posted'
       WHERE a.tenant_id=NEW.tenant_id AND a.sponsorship_id=NEW.sponsorship_id AND a.action='link'
        AND NOT EXISTS(SELECT 1 FROM public.event_sponsorship_actions b WHERE b.tenant_id=a.tenant_id
         AND b.sponsorship_id=a.sponsorship_id AND b.gift_id=a.gift_id AND b.action='unlink' AND b.version>a.version)) THEN
      RAISE EXCEPTION 'Restored sponsorship exceeds its commitment' USING ERRCODE='23514';
     END IF;
     RETURN NULL;
    END IF;
    SELECT * INTO agreement FROM public.event_sponsorships WHERE tenant_id=NEW.tenant_id AND sponsorship_id=NEW.sponsorship_id;
    IF revision>2 AND NOT EXISTS (SELECT 1 FROM public.event_sponsorship_actions WHERE tenant_id=NEW.tenant_id
      AND sponsorship_id=NEW.sponsorship_id AND version=revision-1) THEN
     RAISE EXCEPTION 'Sponsorship history has a gap' USING ERRCODE='23514';
    END IF;
    IF NEW.action='benefit' THEN
     IF NEW.benefit_index>=jsonb_array_length(agreement.benefits) OR NEW.completed=coalesce((
       SELECT completed FROM public.event_sponsorship_actions WHERE tenant_id=NEW.tenant_id
        AND sponsorship_id=NEW.sponsorship_id AND benefit_index=NEW.benefit_index AND version<revision ORDER BY version DESC LIMIT 1),false) THEN
      RAISE EXCEPTION 'Invalid restored benefit history' USING ERRCODE='23514';
     END IF;
     RETURN NULL;
    END IF;
    SELECT * INTO prior FROM public.event_sponsorship_actions WHERE tenant_id=NEW.tenant_id
      AND sponsorship_id=NEW.sponsorship_id AND gift_id=NEW.gift_id AND version<revision ORDER BY version DESC LIMIT 1;
    IF NEW.action='unlink' THEN
     IF prior.action IS DISTINCT FROM 'link' OR prior.amount_cents<>NEW.amount_cents OR prior.gift_date<>NEW.gift_date THEN
      RAISE EXCEPTION 'Invalid restored gift release' USING ERRCODE='23514';
     END IF;
    ELSIF prior.action='link' THEN
     RAISE EXCEPTION 'Repeated gift claim' USING ERRCODE='23514';
    ELSIF NOT EXISTS(SELECT 1 FROM public.event_sponsorship_actions WHERE tenant_id=NEW.tenant_id AND sponsorship_id=NEW.sponsorship_id
          AND gift_id=NEW.gift_id AND version>revision AND action='unlink') THEN
     IF NOT EXISTS(SELECT 1 FROM public.fundraising_gifts g WHERE g.tenant_id=NEW.tenant_id AND g.gift_id=NEW.gift_id
         AND g.party_id=agreement.party_id AND g.gift_type='sponsorship' AND g.gift_kind='one_time' AND g.pledge_id IS NULL
         AND g.currency=agreement.currency AND g.amount_cents=NEW.amount_cents AND g.gift_date=NEW.gift_date)
        OR EXISTS(SELECT 1 FROM public.grant_gift_links WHERE tenant_id=NEW.tenant_id AND gift_id=NEW.gift_id AND unlinked_at IS NULL)
        OR EXISTS(SELECT 1 FROM public.event_sponsorship_actions a WHERE a.tenant_id=NEW.tenant_id AND a.gift_id=NEW.gift_id
          AND a.sponsorship_id<>NEW.sponsorship_id AND a.action='link'
          AND NOT EXISTS(SELECT 1 FROM public.event_sponsorship_actions b WHERE b.tenant_id=a.tenant_id
           AND b.sponsorship_id=a.sponsorship_id AND b.gift_id=a.gift_id AND b.action='unlink' AND b.version>a.version)) THEN
      RAISE EXCEPTION 'Invalid restored sponsorship gift' USING ERRCODE='23514';
     END IF;
    END IF;
    RETURN NULL;
   END $fn$`,
  ...['event_sponsorships','event_sponsorship_actions'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
   `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
   `CREATE TRIGGER sponsorship_guard BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_event_sponsorship_guard()`,
   `CREATE TRIGGER sponsorship_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_event_sponsorship_guard()`,
   `CREATE CONSTRAINT TRIGGER sponsorship_receipt AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED
     FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_event_sponsorship_receipt()`
  ]),
  `CREATE FUNCTION public.wimblo_crm_event_gift_exclusion() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   BEGIN
    IF TG_TABLE_NAME='fundraising_gifts' THEN
     IF (OLD.tenant_id,OLD.gift_id,OLD.party_id,OLD.currency,OLD.gift_type,OLD.gift_kind,OLD.amount_cents,OLD.gift_date,OLD.pledge_id,OLD.payment_method)
         IS NOT DISTINCT FROM
        (NEW.tenant_id,NEW.gift_id,NEW.party_id,NEW.currency,NEW.gift_type,NEW.gift_kind,NEW.amount_cents,NEW.gift_date,NEW.pledge_id,NEW.payment_method)
        AND (NEW.status=OLD.status OR (OLD.status='posted' AND NEW.status IN ('voided','refunded'))) THEN RETURN NEW; END IF;
     IF NOT public.wimblo_crm_event_gift_in_use(OLD.gift_id) THEN RETURN NEW; END IF;
    ELSE
     IF NOT public.wimblo_crm_event_gift_in_use(NEW.gift_id) THEN RETURN NEW; END IF;
    END IF;
    RAISE EXCEPTION 'Release the sponsorship link before changing or reallocating this gift'
     USING ERRCODE='23514',CONSTRAINT='event_sponsorship_gift_exclusive';
   END $fn$`,
  `CREATE TRIGGER event_sponsorship_gift_exclusive BEFORE UPDATE ON public.fundraising_gifts
    FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_event_gift_exclusion()`,
  `CREATE TRIGGER event_sponsorship_grant_exclusive BEFORE INSERT OR UPDATE ON public.grant_gift_links
    FOR EACH ROW WHEN (NEW.unlinked_at IS NULL) EXECUTE FUNCTION public.wimblo_crm_event_gift_exclusion()`,
  `CREATE OR REPLACE FUNCTION wimblo_crm_merge_review(p_source uuid,p_target uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   DECLARE review jsonb;
   BEGIN
    review:=public.wimblo_crm_merge_review_v31(p_source,p_target);
    IF EXISTS(SELECT 1 FROM public.event_registrations WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
       OR EXISTS(SELECT 1 FROM public.event_sponsorships WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
       OR EXISTS(SELECT 1 FROM public.crm_party_profiles WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
       OR EXISTS(SELECT 1 FROM public.fundraising_recognition_events WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target) AND action='grant') THEN
     RETURN review||jsonb_build_object('eligible',false);
    END IF;
    RETURN review;
   END $fn$`,
  `CREATE OR REPLACE FUNCTION wimblo_crm_import_assert_party_reversible(requested_tenant uuid,requested_party uuid) RETURNS void
   LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $fn$
    DECLARE parent_status text; retired_at timestamptz;
    BEGIN
     IF current_setting('transaction_isolation')<>'read committed' THEN
      RAISE EXCEPTION 'Import retirement requires read committed isolation' USING ERRCODE='23514';
     END IF;
     SELECT status,import_retired_at INTO parent_status,retired_at FROM parties
      WHERE tenant_id=requested_tenant AND party_id=requested_party FOR UPDATE;
     IF NOT FOUND OR parent_status<>'active' OR retired_at IS NOT NULL THEN
      RAISE EXCEPTION 'Import retirement requires an active party' USING ERRCODE='23514';
     END IF;
     IF EXISTS (SELECT 1 FROM relationships WHERE tenant_id=requested_tenant AND (from_party_id=requested_party OR to_party_id=requested_party))
      OR EXISTS (SELECT 1 FROM crm_subjects s WHERE s.tenant_id=requested_tenant AND s.party_id=requested_party AND s.owner_identity_id IS NOT NULL)
      ${['contact_points','leads','opportunities','fundraising_pledges','fundraising_gifts','fundraising_recognition_events','fundraising_receipts','fundraising_annual_receipts','crm_party_profiles'].map(table=>
        `OR EXISTS (SELECT 1 FROM ${table} WHERE tenant_id=requested_tenant AND party_id=requested_party)`).join('\n      ')}
      ${['crm_activities','crm_tasks','crm_task_events','crm_notes','crm_note_revisions','crm_attachment_links','crm_ownership_events','crm_documents','crm_document_scans'].map(table=>
        `OR EXISTS (SELECT 1 FROM ${table} d JOIN crm_subjects s USING (tenant_id,subject_id) WHERE d.tenant_id=requested_tenant AND s.party_id=requested_party)`).join('\n      ')}
      OR EXISTS (SELECT 1 FROM public.event_registrations WHERE tenant_id=requested_tenant AND party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.event_sponsorships WHERE tenant_id=requested_tenant AND party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.grant_applications WHERE tenant_id=requested_tenant AND funder_party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.crm_party_merges WHERE tenant_id=requested_tenant AND (source_party_id=requested_party OR target_party_id=requested_party))
      OR EXISTS (SELECT 1 FROM public.crm_saved_reports WHERE tenant_id=requested_tenant AND strpos(lower(definition::text),requested_party::text)>0)
      OR EXISTS (SELECT 1 FROM wimblo_platform.durable_jobs WHERE tenant_id=requested_tenant AND strpos(lower(payload::text),requested_party::text)>0)
      OR (SELECT count(*) FROM public.crm_import_source_mappings WHERE tenant_id=requested_tenant AND party_subject_id=requested_party)<>1
     THEN
      RAISE EXCEPTION 'Import retirement refused: party has dependent records or ownership history' USING ERRCODE='23514';
     END IF;
    END
   $fn$`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=54 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(55,'volunteer-scheduling',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing volunteer-scheduling' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE volunteer_opportunities(
    tenant_id uuid NOT NULL,
    opportunity_id uuid NOT NULL,
    name text NOT NULL CHECK (name=btrim(name) AND char_length(name) BETWEEN 1 AND 160 AND name !~ '[[:cntrl:]]'),
    description text NOT NULL CHECK (char_length(btrim(description)) BETWEEN 1 AND 1000 AND replace(description,chr(10),'') !~ '[[:cntrl:]]'),
    location text NOT NULL CHECK (location=btrim(location) AND char_length(location) BETWEEN 1 AND 200 AND location !~ '[[:cntrl:]]'),
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
    version integer NOT NULL DEFAULT 1,
    created_by_identity_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    closed_at timestamptz,
    PRIMARY KEY (tenant_id,opportunity_id),
    FOREIGN KEY (tenant_id,created_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    CHECK ((status='open' AND version=1 AND closed_at IS NULL) OR (status='closed' AND version=2 AND closed_at IS NOT NULL))
   )`,
  `CREATE INDEX volunteer_newest ON volunteer_opportunities(tenant_id,created_at DESC,opportunity_id)`,
  `CREATE TABLE volunteer_shifts(
    tenant_id uuid NOT NULL,
    opportunity_id uuid NOT NULL,
    shift_id uuid NOT NULL,
    name text NOT NULL CHECK (name=btrim(name) AND char_length(name) BETWEEN 1 AND 120 AND name !~ '[[:cntrl:]]'),
    starts_at timestamptz NOT NULL,
    ends_at timestamptz NOT NULL,
    capacity integer NOT NULL CHECK (capacity BETWEEN 1 AND 10000),
    created_by_identity_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,opportunity_id,shift_id),
    FOREIGN KEY (tenant_id,opportunity_id) REFERENCES volunteer_opportunities(tenant_id,opportunity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,created_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    CHECK (isfinite(starts_at) AND isfinite(ends_at) AND starts_at<ends_at)
   )`,
  `CREATE TABLE volunteer_signups(
    tenant_id uuid NOT NULL,
    opportunity_id uuid NOT NULL,
    shift_id uuid NOT NULL,
    signup_id uuid NOT NULL,
    party_id uuid NOT NULL,
    status text NOT NULL CHECK (status IN ('confirmed','waitlisted','cancelled')),
    version integer NOT NULL DEFAULT 1,
    queue_number bigint NOT NULL CHECK (queue_number>0),
    created_by_identity_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    cancelled_at timestamptz,
    cancellation_reason text CHECK (cancellation_reason=btrim(cancellation_reason) AND char_length(cancellation_reason) BETWEEN 3 AND 500 AND cancellation_reason !~ '[[:cntrl:]]'),
    PRIMARY KEY (tenant_id,opportunity_id,shift_id,signup_id),
    UNIQUE (tenant_id,opportunity_id,shift_id,queue_number),
    FOREIGN KEY (tenant_id,opportunity_id,shift_id) REFERENCES volunteer_shifts(tenant_id,opportunity_id,shift_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,party_id) REFERENCES people(tenant_id,party_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,created_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    CHECK ((status='cancelled')=(cancelled_at IS NOT NULL) AND (status='cancelled')=(cancellation_reason IS NOT NULL)),
    CHECK ((status='waitlisted' AND version=1) OR (status='confirmed' AND version IN (1,2)) OR (status='cancelled' AND version IN (2,3)))
   )`,
  `CREATE UNIQUE INDEX volunteer_current_signup ON volunteer_signups(tenant_id,opportunity_id,shift_id,party_id) WHERE status<>'cancelled'`,
  `CREATE INDEX volunteer_person_schedule ON volunteer_signups(tenant_id,party_id,status)`,
  `CREATE INDEX volunteer_queue ON volunteer_signups(tenant_id,opportunity_id,shift_id,status,queue_number)`,
  `CREATE TABLE volunteer_activities(
    tenant_id uuid NOT NULL,
    opportunity_id uuid NOT NULL,
    activity_id uuid NOT NULL,
    shift_id uuid,
    signup_id uuid,
    actor_identity_id uuid NOT NULL,
    action text NOT NULL CHECK (action IN ('created','shift_added','confirmed','waitlisted','cancelled','promoted','closed')),
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,opportunity_id,activity_id),
    FOREIGN KEY (tenant_id,opportunity_id) REFERENCES volunteer_opportunities(tenant_id,opportunity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,opportunity_id,shift_id) REFERENCES volunteer_shifts(tenant_id,opportunity_id,shift_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,opportunity_id,shift_id,signup_id) REFERENCES volunteer_signups(tenant_id,opportunity_id,shift_id,signup_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    CHECK ((action IN ('created','closed'))=(shift_id IS NULL) AND (action IN ('created','closed','shift_added'))=(signup_id IS NULL))
   )`,
  `CREATE UNIQUE INDEX volunteer_opportunity_actions ON volunteer_activities(tenant_id,opportunity_id,action) WHERE shift_id IS NULL`,
  `CREATE UNIQUE INDEX volunteer_shift_actions ON volunteer_activities(tenant_id,opportunity_id,shift_id) WHERE action='shift_added'`,
  `CREATE UNIQUE INDEX volunteer_signup_actions ON volunteer_activities(tenant_id,opportunity_id,shift_id,signup_id,
    (CASE WHEN action IN ('confirmed','waitlisted') THEN 'joined' ELSE action END)) WHERE signup_id IS NOT NULL`,
  `CREATE TABLE volunteer_requests(
    tenant_id uuid NOT NULL,
    request_id uuid NOT NULL,
    actor_identity_id uuid NOT NULL,
    request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
    result jsonb NOT NULL CHECK (jsonb_typeof(result)='object' AND octet_length(result::text)<=2048
      AND result @> jsonb_build_object('requestId',request_id,'replayed',false)),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,request_id),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
   )`,
  `CREATE FUNCTION public.wimblo_crm_volunteer_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=TG_OP='INSERT' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    actor_role text; event_state text; slot record; eligible boolean; occupied integer; next_number bigint; first_waiting uuid;
   BEGIN
    IF TG_OP IN ('DELETE','TRUNCATE') OR (TG_OP='UPDATE' AND TG_TABLE_NAME NOT IN ('volunteer_opportunities','volunteer_signups')) THEN
     RAISE EXCEPTION 'Volunteer history is immutable' USING ERRCODE='42501';
    END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Volunteer tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF NOT restoring THEN
     actor_role:=public.wimblo_crm_customization_role(actor);
     IF coalesce(actor_role,'') NOT IN ('owner','admin','staff')
       OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='volunteer' AND state='enabled' FOR SHARE) THEN
      RAISE EXCEPTION 'Current volunteer staff access required' USING ERRCODE='42501';
     END IF;
     IF TG_OP='INSERT' THEN
      IF TG_TABLE_NAME IN ('volunteer_requests','volunteer_activities') THEN
       IF NEW.actor_identity_id IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Volunteer actor mismatch' USING ERRCODE='42501'; END IF;
      ELSIF NEW.created_by_identity_id IS DISTINCT FROM actor THEN
       RAISE EXCEPTION 'Volunteer creator mismatch' USING ERRCODE='42501';
      END IF;
     END IF;
    END IF;
    IF TG_TABLE_NAME='volunteer_requests' THEN
     IF NOT EXISTS (SELECT 1 FROM public.volunteer_opportunities WHERE tenant_id=NEW.tenant_id AND opportunity_id=(NEW.result->>'opportunityId')::uuid) THEN
      RAISE EXCEPTION 'Volunteer receipt needs a matching opportunity' USING ERRCODE='23514';
     END IF;
     RETURN NEW;
    END IF;
    IF TG_TABLE_NAME='volunteer_opportunities' THEN
     IF NOT restoring THEN
      IF TG_OP='UPDATE' AND actor_role='staff' THEN RAISE EXCEPTION 'Only administrators can close opportunities' USING ERRCODE='42501'; END IF;
      IF (TG_OP='INSERT' AND NEW.status<>'open') OR (TG_OP='UPDATE' AND (OLD.status<>'open' OR NEW.status<>'closed'
        OR (to_jsonb(OLD)-ARRAY['status','version','closed_at'])<>(to_jsonb(NEW)-ARRAY['status','version','closed_at']))) THEN
       RAISE EXCEPTION 'Only a single closure is allowed' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
      END IF;
     END IF;
     RETURN NEW;
    END IF;
    SELECT status INTO event_state FROM public.volunteer_opportunities
      WHERE tenant_id=NEW.tenant_id AND opportunity_id=NEW.opportunity_id FOR UPDATE;
    IF TG_TABLE_NAME='volunteer_activities' THEN
     IF NEW.action='closed' AND actor_role='staff' THEN RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
     RETURN NEW;
    END IF;
    IF TG_TABLE_NAME='volunteer_shifts' THEN
     IF NOT restoring AND event_state IS DISTINCT FROM 'open' THEN
      RAISE EXCEPTION 'Opportunity is closed' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
     END IF;
     RETURN NEW;
    END IF;
    IF TG_OP='UPDATE' THEN
     IF (to_jsonb(OLD)-ARRAY['status','version','cancelled_at','cancellation_reason'])<>
        (to_jsonb(NEW)-ARRAY['status','version','cancelled_at','cancellation_reason'])
        OR NEW.version<>OLD.version+1 OR OLD.status='cancelled'
        OR NOT (NEW.status='cancelled' OR (OLD.status='waitlisted' AND NEW.status='confirmed')) THEN
      RAISE EXCEPTION 'Invalid signup transition' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
     END IF;
     -- A reasoned cancellation remains available after closure or participant inactivation.
     IF NEW.status='cancelled' THEN RETURN NEW; END IF;
    ELSIF NOT restoring AND (NEW.status='cancelled' OR NEW.version<>1) THEN
     RAISE EXCEPTION 'Invalid initial signup' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
    END IF;
    SELECT p.status='active' AND NOT person.is_deceased INTO eligible FROM public.parties p
     JOIN public.people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
     WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id AND p.party_type='person'
      AND p.status<>'merged' AND p.import_retired_at IS NULL FOR SHARE OF p,person;
    IF NOT FOUND OR (NOT restoring AND (NOT eligible OR event_state IS DISTINCT FROM 'open')) THEN
     RAISE EXCEPTION 'Volunteer or opportunity is unavailable' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
    END IF;
    IF restoring AND NEW.status='cancelled' THEN RETURN NEW; END IF;
    SELECT * INTO slot FROM public.volunteer_shifts
     WHERE tenant_id=NEW.tenant_id AND opportunity_id=NEW.opportunity_id AND shift_id=NEW.shift_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Shift is unavailable' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict'; END IF;
    -- CRM's statement gate serializes writes across opportunities. Half-open intervals permit adjacent shifts.
    IF EXISTS (SELECT 1 FROM public.volunteer_signups v JOIN public.volunteer_shifts prior USING(tenant_id,opportunity_id,shift_id)
       WHERE v.tenant_id=NEW.tenant_id AND v.party_id=NEW.party_id AND v.status<>'cancelled'
        AND (TG_OP='INSERT' OR (v.opportunity_id,v.shift_id,v.signup_id)<>(NEW.opportunity_id,NEW.shift_id,NEW.signup_id))
        AND prior.starts_at<slot.ends_at AND prior.ends_at>slot.starts_at) THEN
     RAISE EXCEPTION 'The volunteer already has an overlapping shift' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
    END IF;
    SELECT count(*) FILTER(WHERE status='confirmed'),coalesce(max(queue_number),0)+1 INTO occupied,next_number
      FROM public.volunteer_signups WHERE tenant_id=NEW.tenant_id AND opportunity_id=NEW.opportunity_id AND shift_id=NEW.shift_id;
    IF NEW.status='confirmed' AND occupied>=slot.capacity THEN
     RAISE EXCEPTION 'Shift is full' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
    END IF;
    IF restoring THEN RETURN NEW; END IF;
    IF TG_OP='INSERT' THEN NEW.queue_number:=next_number; END IF;
    IF NEW.status='waitlisted' AND occupied<slot.capacity THEN
     RAISE EXCEPTION 'An open place must be filled first' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
    END IF;
    IF NEW.status='confirmed' THEN
     SELECT w.signup_id INTO first_waiting FROM public.volunteer_signups w
      JOIN public.parties p ON p.tenant_id=w.tenant_id AND p.party_id=w.party_id
      JOIN public.people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
      WHERE w.tenant_id=NEW.tenant_id AND w.opportunity_id=NEW.opportunity_id AND w.shift_id=NEW.shift_id
       AND w.status='waitlisted' AND p.status='active' AND p.import_retired_at IS NULL AND NOT person.is_deceased
      ORDER BY w.queue_number LIMIT 1 FOR SHARE OF p,person;
     IF first_waiting IS NOT NULL AND (TG_OP='INSERT' OR first_waiting<>NEW.signup_id) THEN
      RAISE EXCEPTION 'Promote the first eligible waiting volunteer' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
     END IF;
    END IF;
    RETURN NEW;
   END $fn$`,
  // Validate the final history at commit so logical restore can replay closed shifts and prior cancellations.
  `CREATE FUNCTION public.wimblo_crm_volunteer_history() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    item record; shift uuid; signup uuid; created boolean; closed boolean; joined text;
    promoted boolean; cancelled boolean;
   BEGIN
    -- A cancellation is the allocation point. A later profile change alone never edits a roster.
    IF TG_TABLE_NAME='volunteer_signups' AND TG_OP='UPDATE' THEN
     IF NEW.status='cancelled' AND EXISTS (
       SELECT 1 FROM public.volunteer_shifts s JOIN public.volunteer_opportunities o USING(tenant_id,opportunity_id)
        WHERE s.tenant_id=NEW.tenant_id AND s.opportunity_id=NEW.opportunity_id AND s.shift_id=NEW.shift_id AND o.status='open'
          AND s.capacity>(SELECT count(*) FROM public.volunteer_signups v WHERE v.tenant_id=s.tenant_id
           AND v.opportunity_id=s.opportunity_id AND v.shift_id=s.shift_id AND v.status='confirmed')
          AND EXISTS (SELECT 1 FROM public.volunteer_signups w JOIN public.parties p USING(tenant_id,party_id)
           JOIN public.people person USING(tenant_id,party_id) WHERE w.tenant_id=s.tenant_id
            AND w.opportunity_id=s.opportunity_id AND w.shift_id=s.shift_id AND w.status='waitlisted'
            AND p.status='active' AND p.import_retired_at IS NULL AND NOT person.is_deceased)) THEN
      RAISE EXCEPTION 'Promote eligible waiting volunteers before completing cancellation'
       USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
     END IF;
    END IF;
    IF TG_TABLE_NAME<>'volunteer_opportunities' THEN shift:=NEW.shift_id; END IF;
    IF TG_TABLE_NAME IN ('volunteer_signups','volunteer_activities') THEN signup:=NEW.signup_id; END IF;
    IF shift IS NULL THEN
     SELECT * INTO item FROM public.volunteer_opportunities WHERE tenant_id=NEW.tenant_id AND opportunity_id=NEW.opportunity_id;
     SELECT bool_or(action='created' AND actor_identity_id=item.created_by_identity_id),bool_or(action='closed') INTO created,closed
      FROM public.volunteer_activities WHERE tenant_id=NEW.tenant_id AND opportunity_id=NEW.opportunity_id AND shift_id IS NULL;
     IF created IS NOT TRUE OR closed IS DISTINCT FROM (item.status='closed') THEN
      RAISE EXCEPTION 'Opportunity history is incomplete' USING ERRCODE='23514';
     END IF;
    ELSIF signup IS NULL THEN
     IF NOT EXISTS(SELECT 1 FROM public.volunteer_shifts s JOIN public.volunteer_activities a USING(tenant_id,opportunity_id,shift_id)
       WHERE s.tenant_id=NEW.tenant_id AND s.opportunity_id=NEW.opportunity_id AND s.shift_id=shift
        AND a.action='shift_added' AND a.actor_identity_id=s.created_by_identity_id) THEN
      RAISE EXCEPTION 'Shift history is incomplete' USING ERRCODE='23514';
     END IF;
    ELSE
     SELECT * INTO item FROM public.volunteer_signups WHERE tenant_id=NEW.tenant_id AND opportunity_id=NEW.opportunity_id
      AND shift_id=shift AND signup_id=signup;
     SELECT max(action) FILTER(WHERE action IN ('confirmed','waitlisted') AND actor_identity_id=item.created_by_identity_id),
       bool_or(action='promoted'),bool_or(action='cancelled') INTO joined,promoted,cancelled
      FROM public.volunteer_activities WHERE tenant_id=NEW.tenant_id AND opportunity_id=NEW.opportunity_id AND shift_id=shift AND signup_id=signup;
     IF joined IS NULL OR cancelled IS DISTINCT FROM (item.status='cancelled')
        OR promoted IS DISTINCT FROM (item.version=3 OR (item.version=2 AND NOT cancelled))
        OR (promoted AND joined<>'waitlisted') OR (item.version=1 AND joined<>item.status) THEN
      RAISE EXCEPTION 'Signup history is incomplete' USING ERRCODE='23514';
     END IF;
    END IF;
    RETURN NULL;
   END $fn$`,
  ...['volunteer_opportunities','volunteer_shifts','volunteer_signups','volunteer_activities','volunteer_requests'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
   `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
   `CREATE TRIGGER volunteer_guard BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_volunteer_guard()`,
   `CREATE TRIGGER volunteer_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_volunteer_guard()`
  ]),
  ...['volunteer_opportunities','volunteer_shifts','volunteer_signups','volunteer_activities'].map(table=>
   `CREATE CONSTRAINT TRIGGER volunteer_history AFTER INSERT OR UPDATE ON ${table} DEFERRABLE INITIALLY DEFERRED
     FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_volunteer_history()`),
  `CREATE OR REPLACE FUNCTION wimblo_crm_merge_review(p_source uuid,p_target uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   DECLARE review jsonb;
   BEGIN
    review:=public.wimblo_crm_merge_review_v31(p_source,p_target);
    IF EXISTS(SELECT 1 FROM public.event_registrations WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
       OR EXISTS(SELECT 1 FROM public.event_sponsorships WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
       OR EXISTS(SELECT 1 FROM public.volunteer_signups WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
       OR EXISTS(SELECT 1 FROM public.crm_party_profiles WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
       OR EXISTS(SELECT 1 FROM public.fundraising_recognition_events WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target) AND action='grant') THEN
     RETURN review||jsonb_build_object('eligible',false);
    END IF;
    RETURN review;
   END $fn$`,
  `CREATE OR REPLACE FUNCTION wimblo_crm_import_assert_party_reversible(requested_tenant uuid,requested_party uuid) RETURNS void
   LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $fn$
    DECLARE parent_status text; retired_at timestamptz;
    BEGIN
     IF current_setting('transaction_isolation')<>'read committed' THEN
      RAISE EXCEPTION 'Import retirement requires read committed isolation' USING ERRCODE='23514';
     END IF;
     SELECT status,import_retired_at INTO parent_status,retired_at FROM parties
      WHERE tenant_id=requested_tenant AND party_id=requested_party FOR UPDATE;
     IF NOT FOUND OR parent_status<>'active' OR retired_at IS NOT NULL THEN
      RAISE EXCEPTION 'Import retirement requires an active party' USING ERRCODE='23514';
     END IF;
     IF EXISTS (SELECT 1 FROM relationships WHERE tenant_id=requested_tenant AND (from_party_id=requested_party OR to_party_id=requested_party))
      OR EXISTS (SELECT 1 FROM crm_subjects s WHERE s.tenant_id=requested_tenant AND s.party_id=requested_party AND s.owner_identity_id IS NOT NULL)
      ${['contact_points','leads','opportunities','fundraising_pledges','fundraising_gifts','fundraising_recognition_events','fundraising_receipts','fundraising_annual_receipts','crm_party_profiles'].map(table=>
        `OR EXISTS (SELECT 1 FROM ${table} WHERE tenant_id=requested_tenant AND party_id=requested_party)`).join('\n      ')}
      ${['crm_activities','crm_tasks','crm_task_events','crm_notes','crm_note_revisions','crm_attachment_links','crm_ownership_events','crm_documents','crm_document_scans'].map(table=>
        `OR EXISTS (SELECT 1 FROM ${table} d JOIN crm_subjects s USING (tenant_id,subject_id) WHERE d.tenant_id=requested_tenant AND s.party_id=requested_party)`).join('\n      ')}
      OR EXISTS (SELECT 1 FROM public.event_registrations WHERE tenant_id=requested_tenant AND party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.event_sponsorships WHERE tenant_id=requested_tenant AND party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.volunteer_signups WHERE tenant_id=requested_tenant AND party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.grant_applications WHERE tenant_id=requested_tenant AND funder_party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.crm_party_merges WHERE tenant_id=requested_tenant AND (source_party_id=requested_party OR target_party_id=requested_party))
      OR EXISTS (SELECT 1 FROM public.crm_saved_reports WHERE tenant_id=requested_tenant AND strpos(lower(definition::text),requested_party::text)>0)
      OR EXISTS (SELECT 1 FROM wimblo_platform.durable_jobs WHERE tenant_id=requested_tenant AND strpos(lower(payload::text),requested_party::text)>0)
      OR (SELECT count(*) FROM public.crm_import_source_mappings WHERE tenant_id=requested_tenant AND party_subject_id=requested_party)<>1
     THEN
      RAISE EXCEPTION 'Import retirement refused: party has dependent records or ownership history' USING ERRCODE='23514';
     END IF;
    END
   $fn$`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=55 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(56,'volunteer-hours',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing volunteer-hours' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE volunteer_hour_events(
    tenant_id uuid NOT NULL,
    opportunity_id uuid NOT NULL,
    shift_id uuid NOT NULL,
    signup_id uuid NOT NULL,
    version integer NOT NULL CHECK (version>=1),
    action text NOT NULL CHECK (action IN ('submitted','approved','rejected','reversed')),
    starts_at timestamptz NOT NULL,
    ends_at timestamptz NOT NULL,
    minutes integer NOT NULL CHECK (minutes>0),
    actor_identity_id uuid NOT NULL,
    reason text CHECK (reason=btrim(reason) AND char_length(reason) BETWEEN 3 AND 500 AND reason !~ '[[:cntrl:]]'),
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,opportunity_id,shift_id,signup_id,version),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,opportunity_id,shift_id,signup_id) REFERENCES volunteer_signups(tenant_id,opportunity_id,shift_id,signup_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES volunteer_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED,
    CHECK ((action IN ('rejected','reversed'))=(reason IS NOT NULL))
   )`,
  `ALTER TABLE volunteer_hour_events ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE volunteer_hour_events FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY volunteer_hour_events_tenant_isolation ON volunteer_hour_events USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
  `CREATE FUNCTION public.wimblo_crm_volunteer_hours_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    actor_role text; reservation record; prior record; submitter uuid;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Volunteer service history is immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Volunteer tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF TG_WHEN='AFTER' THEN
     IF NOT EXISTS (SELECT 1 FROM public.volunteer_requests q WHERE q.tenant_id=NEW.tenant_id AND q.request_id=NEW.request_id
       AND q.actor_identity_id=NEW.actor_identity_id AND q.result=jsonb_build_object('requestId',NEW.request_id,
        'opportunityId',NEW.opportunity_id,'signupId',NEW.signup_id,'version',NEW.version,
        'status',CASE WHEN NEW.action='submitted' THEN 'pending' ELSE NEW.action END,'replayed',false)) THEN
      RAISE EXCEPTION 'Hours require a matching request receipt' USING ERRCODE='23514',CONSTRAINT='volunteer_hours_conflict';
     END IF;
     IF NOT restoring THEN RETURN NULL; END IF;
    ELSIF restoring THEN
     -- Owner replay can load the chain in any order. Check every edge once the complete archive is present.
     RETURN NEW;
    ELSE
     actor_role:=public.wimblo_crm_customization_role(actor);
     IF actor IS DISTINCT FROM NEW.actor_identity_id OR coalesce(actor_role,'') NOT IN ('owner','admin','staff')
       OR (actor_role='staff' AND NEW.action<>'submitted')
       OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='volunteer' AND state='enabled' FOR SHARE) THEN
      RAISE EXCEPTION 'Volunteer hours action unavailable' USING ERRCODE='42501';
     END IF;
    END IF;
    SELECT v.status,v.party_id,s.starts_at,s.ends_at INTO reservation
     FROM public.volunteer_signups v JOIN public.volunteer_shifts s USING(tenant_id,opportunity_id,shift_id)
     WHERE v.tenant_id=NEW.tenant_id AND v.opportunity_id=NEW.opportunity_id AND v.shift_id=NEW.shift_id
       AND v.signup_id=NEW.signup_id FOR UPDATE OF v;
    IF NOT FOUND OR reservation.status='waitlisted' OR (NOT restoring AND reservation.status<>'confirmed') THEN
     RAISE EXCEPTION 'Hours require a confirmed signup' USING ERRCODE='23514',CONSTRAINT='volunteer_hours_conflict';
    END IF;
    IF restoring AND reservation.status='cancelled' THEN
     IF NOT EXISTS(SELECT 1 FROM public.volunteer_activities a WHERE a.tenant_id=NEW.tenant_id AND a.opportunity_id=NEW.opportunity_id
         AND a.shift_id=NEW.shift_id AND a.signup_id=NEW.signup_id AND a.action IN ('confirmed','promoted'))
       OR (NEW.action IN ('submitted','approved') AND NOT EXISTS(SELECT 1 FROM public.volunteer_hour_events h
         WHERE h.tenant_id=NEW.tenant_id AND h.opportunity_id=NEW.opportunity_id AND h.shift_id=NEW.shift_id
          AND h.signup_id=NEW.signup_id AND h.version>NEW.version)) THEN
      RAISE EXCEPTION 'Cancelled signup has incompatible service history' USING ERRCODE='23514',CONSTRAINT='volunteer_hours_conflict';
     END IF;
    END IF;
    IF NOT restoring AND NEW.action='submitted' AND NOT EXISTS(
      SELECT 1 FROM public.parties p JOIN public.people person USING(tenant_id,party_id)
       WHERE p.tenant_id=NEW.tenant_id AND p.party_id=reservation.party_id AND p.party_type='person'
        AND p.status='active' AND p.import_retired_at IS NULL AND NOT person.is_deceased FOR SHARE OF p,person) THEN
     RAISE EXCEPTION 'Choose an active volunteer' USING ERRCODE='23514',CONSTRAINT='volunteer_hours_conflict';
    END IF;
    IF NOT isfinite(NEW.at) OR NOT isfinite(NEW.starts_at) OR NOT isfinite(NEW.ends_at)
       OR NEW.starts_at<reservation.starts_at OR NEW.ends_at>reservation.ends_at OR NEW.starts_at>=NEW.ends_at
       OR NEW.ends_at>clock_timestamp() OR NEW.ends_at>NEW.at
       OR NEW.starts_at<>date_trunc('minute',NEW.starts_at,'UTC') OR NEW.ends_at<>date_trunc('minute',NEW.ends_at,'UTC')
       OR extract(epoch FROM NEW.ends_at-NEW.starts_at)<>NEW.minutes::numeric*60 THEN
     RAISE EXCEPTION 'Record whole completed minutes within the shift' USING ERRCODE='23514',CONSTRAINT='volunteer_hours_conflict';
    END IF;
    SELECT h.* INTO prior FROM public.volunteer_hour_events h
     WHERE h.tenant_id=NEW.tenant_id AND h.opportunity_id=NEW.opportunity_id AND h.shift_id=NEW.shift_id
      AND h.signup_id=NEW.signup_id AND (NOT restoring OR h.version<NEW.version) ORDER BY h.version DESC LIMIT 1;
    IF NEW.version<>coalesce(prior.version,0)+1 OR (NEW.version=1 AND NEW.action<>'submitted')
       OR (NEW.action='submitted' AND NEW.version>1 AND prior.action NOT IN ('rejected','reversed'))
       OR (NEW.action IN ('approved','rejected') AND prior.action<>'submitted')
       OR (NEW.action='reversed' AND prior.action<>'approved') THEN
     RAISE EXCEPTION 'Refresh volunteer hours before continuing' USING ERRCODE='23514',CONSTRAINT='volunteer_hours_conflict';
    END IF;
    IF NEW.action<>'submitted' THEN
     SELECT h.actor_identity_id INTO submitter FROM public.volunteer_hour_events h
      WHERE h.tenant_id=NEW.tenant_id AND h.opportunity_id=NEW.opportunity_id AND h.shift_id=NEW.shift_id
       AND h.signup_id=NEW.signup_id AND h.action='submitted' AND h.version<NEW.version ORDER BY h.version DESC LIMIT 1;
     IF submitter IS NULL OR submitter=NEW.actor_identity_id THEN
      RAISE EXCEPTION 'Another person must review submitted hours' USING ERRCODE='42501';
     END IF;
     IF (NEW.starts_at,NEW.ends_at,NEW.minutes) IS DISTINCT FROM (prior.starts_at,prior.ends_at,prior.minutes) THEN
      RAISE EXCEPTION 'A review cannot change submitted hours' USING ERRCODE='23514',CONSTRAINT='volunteer_hours_conflict';
     END IF;
    END IF;
    RETURN NEW;
   END $fn$`,
  `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON volunteer_hour_events FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
  `CREATE TRIGGER volunteer_hours_guard BEFORE INSERT OR UPDATE OR DELETE ON volunteer_hour_events FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_volunteer_hours_guard()`,
  `CREATE TRIGGER volunteer_hours_no_truncate BEFORE TRUNCATE ON volunteer_hour_events FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_volunteer_hours_guard()`,
  `CREATE CONSTRAINT TRIGGER volunteer_hours_receipt AFTER INSERT ON volunteer_hour_events DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_volunteer_hours_guard()`,
  `CREATE FUNCTION public.wimblo_crm_volunteer_hours_cancellation() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   BEGIN
    IF (SELECT h.action FROM public.volunteer_hour_events h WHERE h.tenant_id=OLD.tenant_id
        AND h.opportunity_id=OLD.opportunity_id AND h.shift_id=OLD.shift_id AND h.signup_id=OLD.signup_id
        ORDER BY h.version DESC LIMIT 1) IN ('submitted','approved') THEN
     RAISE EXCEPTION 'Resolve pending or approved hours before cancelling this signup' USING ERRCODE='23514',CONSTRAINT='volunteer_hours_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
  `CREATE TRIGGER volunteer_hours_cancellation BEFORE UPDATE OF status ON volunteer_signups
    FOR EACH ROW WHEN (NEW.status='cancelled') EXECUTE FUNCTION public.wimblo_crm_volunteer_hours_cancellation()`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=56 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(57,'volunteer-self-access',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing volunteer-self-access' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE volunteer_self_access(
    tenant_id uuid NOT NULL,
    opportunity_id uuid NOT NULL,
    identity_id uuid NOT NULL,
    party_id uuid NOT NULL,
    version integer NOT NULL CHECK (version>=1),
    membership_version integer NOT NULL CHECK (membership_version>=1),
    assigned boolean NOT NULL,
    reason text NOT NULL CHECK (reason=btrim(reason) AND char_length(reason) BETWEEN 3 AND 500 AND reason !~ '[[:cntrl:]]'),
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,opportunity_id,identity_id,version),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,opportunity_id) REFERENCES volunteer_opportunities(tenant_id,opportunity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,party_id) REFERENCES people(tenant_id,party_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES volunteer_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
   )`,
  `CREATE INDEX volunteer_my_opportunities ON volunteer_self_access(tenant_id,identity_id,opportunity_id,version DESC)`,
  `CREATE INDEX volunteer_access_party ON volunteer_self_access(tenant_id,party_id,opportunity_id)`,
  `ALTER TABLE volunteer_self_access ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE volunteer_self_access FORCE ROW LEVEL SECURITY`,
  `CREATE POLICY volunteer_self_access_tenant_isolation ON volunteer_self_access USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
  `CREATE FUNCTION public.wimblo_crm_volunteer_access_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    prior record; opportunity_state text;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Personal access history is immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Volunteer tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF TG_WHEN='AFTER' THEN
     IF NOT EXISTS(SELECT 1 FROM public.volunteer_requests q WHERE q.tenant_id=NEW.tenant_id AND q.request_id=NEW.request_id
        AND q.actor_identity_id=NEW.actor_identity_id AND q.result=jsonb_build_object('requestId',NEW.request_id,
         'identityId',NEW.identity_id,'opportunityId',NEW.opportunity_id,'assigned',NEW.assigned,'version',NEW.version,'replayed',false)) THEN
      RAISE EXCEPTION 'Volunteer access requires a matching receipt' USING ERRCODE='23514';
     END IF;
     IF NOT restoring THEN RETURN NULL; END IF;
     -- Never create a dormant grant that would become valid on a future membership revision.
     IF NOT EXISTS(SELECT 1 FROM wimblo_platform.memberships m WHERE m.tenant_id=NEW.tenant_id
       AND m.identity_id=NEW.identity_id AND m.version>=NEW.membership_version FOR SHARE) THEN
      RAISE EXCEPTION 'Restore the matching membership history before volunteer access' USING ERRCODE='23514';
     END IF;
    ELSIF restoring THEN
     -- Check complete history after all revisions have been loaded, including closed and revoked grants.
     RETURN NEW;
    ELSIF actor IS DISTINCT FROM NEW.actor_identity_id OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
       OR public.wimblo_crm_event_helper_version(NEW.identity_id) IS DISTINCT FROM NEW.membership_version
       OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='volunteer' AND state='enabled' FOR SHARE) THEN
     RAISE EXCEPTION 'Administrator and active helper required' USING ERRCODE='42501';
    END IF;
    SELECT status INTO opportunity_state FROM public.volunteer_opportunities WHERE tenant_id=NEW.tenant_id AND opportunity_id=NEW.opportunity_id FOR UPDATE;
    IF NOT restoring AND NEW.assigned AND opportunity_state IS DISTINCT FROM 'open' THEN
     RAISE EXCEPTION 'Opportunity is closed' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
    END IF;
    PERFORM 1 FROM public.parties p JOIN public.people person USING(tenant_id,party_id)
     WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id AND p.party_type='person'
      AND p.status<>'merged' AND p.import_retired_at IS NULL AND (restoring OR NOT NEW.assigned OR (p.status='active' AND NOT person.is_deceased))
     FOR SHARE OF p,person;
    IF NOT FOUND THEN RAISE EXCEPTION 'Person is unavailable' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict'; END IF;
    SELECT a.* INTO prior FROM public.volunteer_self_access a WHERE a.tenant_id=NEW.tenant_id AND a.opportunity_id=NEW.opportunity_id
     AND a.identity_id=NEW.identity_id AND (NOT restoring OR a.version<NEW.version) ORDER BY a.version DESC LIMIT 1;
    IF NEW.version<>coalesce(prior.version,0)+1 OR NEW.membership_version<prior.membership_version
       OR NEW.assigned=coalesce(prior.assigned AND prior.membership_version=NEW.membership_version,false)
       OR (NOT NEW.assigned AND NEW.party_id IS DISTINCT FROM prior.party_id) THEN
     RAISE EXCEPTION 'Volunteer access has changed' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
    END IF;
    IF NEW.assigned AND (NOT restoring OR (NEW.membership_version=public.wimblo_crm_event_helper_version(NEW.identity_id)
       AND NOT EXISTS (SELECT 1 FROM public.volunteer_self_access n WHERE n.tenant_id=NEW.tenant_id AND n.opportunity_id=NEW.opportunity_id
        AND n.identity_id=NEW.identity_id AND n.version>NEW.version))) AND EXISTS(
       SELECT 1 FROM public.volunteer_self_access a WHERE a.tenant_id=NEW.tenant_id AND a.opportunity_id=NEW.opportunity_id
        AND a.party_id=NEW.party_id AND a.identity_id<>NEW.identity_id AND a.assigned
        AND a.membership_version=public.wimblo_crm_event_helper_version(a.identity_id)
        AND NOT EXISTS(SELECT 1 FROM public.volunteer_self_access n WHERE n.tenant_id=a.tenant_id AND n.opportunity_id=a.opportunity_id
          AND n.identity_id=a.identity_id AND n.version>a.version)) THEN
     RAISE EXCEPTION 'Person already has personal access' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
  `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON volunteer_self_access FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
  `CREATE TRIGGER volunteer_access_guard BEFORE INSERT OR UPDATE OR DELETE ON volunteer_self_access FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_volunteer_access_guard()`,
  `CREATE TRIGGER volunteer_access_no_truncate BEFORE TRUNCATE ON volunteer_self_access FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_volunteer_access_guard()`,
  `CREATE CONSTRAINT TRIGGER volunteer_access_receipt AFTER INSERT ON volunteer_self_access DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_volunteer_access_guard()`,
  `CREATE OR REPLACE FUNCTION public.wimblo_crm_volunteer_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=TG_OP='INSERT' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    member_version integer; self_opportunity uuid; self_shift uuid; self_signup uuid; self_party uuid; self_entry record;
    actor_role text; event_state text; slot record; eligible boolean; occupied integer; next_number bigint; first_waiting uuid;
   BEGIN
    IF TG_OP IN ('DELETE','TRUNCATE') OR (TG_OP='UPDATE' AND TG_TABLE_NAME NOT IN ('volunteer_opportunities','volunteer_signups')) THEN
     RAISE EXCEPTION 'Volunteer history is immutable' USING ERRCODE='42501';
    END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Volunteer tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF NOT restoring THEN
     actor_role:=public.wimblo_crm_customization_role(actor);
     IF actor_role IS NULL OR actor_role='helper' THEN
      -- Helpers can mutate their own signup only. A promotion is allowed solely within
      -- the same personal command and follows the normal shift capacity and FIFO guards below.
      member_version:=public.wimblo_crm_event_helper_version(actor);
      IF member_version IS NULL OR TG_TABLE_NAME NOT IN ('volunteer_signups','volunteer_activities','volunteer_requests')
        OR nullif(current_setting('wimblo.volunteer_request_id',true),'') IS NULL THEN
       RAISE EXCEPTION 'Volunteer self-service is unavailable' USING ERRCODE='42501';
      END IF;
      IF TG_TABLE_NAME='volunteer_requests' THEN
       self_opportunity:=(NEW.result->>'opportunityId')::uuid;
       self_shift:=(NEW.result->>'shiftId')::uuid;
       self_signup:=(NEW.result->>'signupId')::uuid;
      ELSE
       self_opportunity:=NEW.opportunity_id;
       self_shift:=NEW.shift_id;
       self_signup:=NEW.signup_id;
      END IF;
      SELECT a.party_id INTO self_party FROM public.volunteer_self_access a
       JOIN public.volunteer_opportunities o USING(tenant_id,opportunity_id)
       JOIN public.volunteer_shifts s USING(tenant_id,opportunity_id)
       JOIN public.parties p ON p.tenant_id=a.tenant_id AND p.party_id=a.party_id
       JOIN public.people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
       WHERE a.tenant_id=NEW.tenant_id AND a.opportunity_id=self_opportunity AND a.identity_id=actor
        AND a.assigned AND a.membership_version=member_version
        AND a.version::text=current_setting('wimblo.volunteer_assignment_version',true)
        AND NOT EXISTS(SELECT 1 FROM public.volunteer_self_access n WHERE n.tenant_id=a.tenant_id AND n.opportunity_id=a.opportunity_id
          AND n.identity_id=a.identity_id AND n.version>a.version)
        AND o.status='open' AND s.shift_id=self_shift AND s.starts_at>clock_timestamp()
        AND p.party_type='person' AND p.status='active' AND p.import_retired_at IS NULL AND NOT person.is_deceased
       FOR UPDATE OF o FOR SHARE OF p,person;
      IF NOT FOUND THEN RAISE EXCEPTION 'Volunteer shift access unavailable' USING ERRCODE='42501'; END IF;
      IF TG_TABLE_NAME='volunteer_signups' THEN
       IF TG_OP='INSERT' THEN
        IF NEW.party_id IS DISTINCT FROM self_party THEN RAISE EXCEPTION 'Own signup required' USING ERRCODE='42501'; END IF;
       ELSIF NOT ((NEW.status='cancelled' AND OLD.party_id=self_party)
           OR (OLD.status='waitlisted' AND NEW.status='confirmed' AND OLD.party_id<>self_party)) THEN
        RAISE EXCEPTION 'Own cancellation or queue promotion required' USING ERRCODE='42501';
       END IF;
      ELSE
       SELECT v.party_id,v.status,v.version INTO self_entry FROM public.volunteer_signups v
        WHERE v.tenant_id=NEW.tenant_id AND v.opportunity_id=self_opportunity AND v.shift_id=self_shift AND v.signup_id=self_signup
         AND v.xmin=pg_current_xact_id()::xid;
       IF NOT FOUND THEN RAISE EXCEPTION 'A current signup change is required' USING ERRCODE='42501'; END IF;
       IF TG_TABLE_NAME='volunteer_activities' THEN
        IF NOT ((self_entry.party_id=self_party AND NEW.action=self_entry.status AND NEW.action IN ('confirmed','waitlisted','cancelled'))
           OR (self_entry.party_id<>self_party AND NEW.action='promoted' AND self_entry.status='confirmed' AND self_entry.version=2)) THEN
         RAISE EXCEPTION 'Invalid volunteer activity' USING ERRCODE='42501';
        END IF;
       ELSIF NEW.request_id::text IS DISTINCT FROM current_setting('wimblo.volunteer_request_id',true)
         OR self_entry.party_id<>self_party OR NEW.result IS DISTINCT FROM jsonb_build_object(
          'requestId',NEW.request_id,'opportunityId',self_opportunity,'shiftId',self_shift,'signupId',self_signup,
          'status',self_entry.status,'replayed',false)
         OR NOT EXISTS(SELECT 1 FROM public.volunteer_activities a WHERE a.tenant_id=NEW.tenant_id
           AND a.opportunity_id=self_opportunity AND a.shift_id=self_shift AND a.signup_id=self_signup
           AND a.actor_identity_id=actor AND a.action=self_entry.status AND a.xmin=pg_current_xact_id()::xid) THEN
        RAISE EXCEPTION 'Invalid personal volunteer receipt' USING ERRCODE='42501';
       END IF;
      END IF;
      actor_role:='helper';
     END IF;
     IF coalesce(actor_role,'') NOT IN ('owner','admin','staff','helper')
       OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='volunteer' AND state='enabled' FOR SHARE) THEN
      RAISE EXCEPTION 'Current volunteer staff access required' USING ERRCODE='42501';
     END IF;
     IF TG_OP='INSERT' THEN
      IF TG_TABLE_NAME IN ('volunteer_requests','volunteer_activities') THEN
       IF NEW.actor_identity_id IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Volunteer actor mismatch' USING ERRCODE='42501'; END IF;
      ELSIF NEW.created_by_identity_id IS DISTINCT FROM actor THEN
       RAISE EXCEPTION 'Volunteer creator mismatch' USING ERRCODE='42501';
      END IF;
     END IF;
    END IF;
    IF TG_TABLE_NAME='volunteer_requests' THEN
     IF NOT EXISTS (SELECT 1 FROM public.volunteer_opportunities WHERE tenant_id=NEW.tenant_id AND opportunity_id=(NEW.result->>'opportunityId')::uuid) THEN
      RAISE EXCEPTION 'Volunteer receipt needs a matching opportunity' USING ERRCODE='23514';
     END IF;
     RETURN NEW;
    END IF;
    IF TG_TABLE_NAME='volunteer_opportunities' THEN
     IF NOT restoring THEN
      IF TG_OP='UPDATE' AND actor_role='staff' THEN RAISE EXCEPTION 'Only administrators can close opportunities' USING ERRCODE='42501'; END IF;
      IF (TG_OP='INSERT' AND NEW.status<>'open') OR (TG_OP='UPDATE' AND (OLD.status<>'open' OR NEW.status<>'closed'
        OR (to_jsonb(OLD)-ARRAY['status','version','closed_at'])<>(to_jsonb(NEW)-ARRAY['status','version','closed_at']))) THEN
       RAISE EXCEPTION 'Only a single closure is allowed' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
      END IF;
     END IF;
     RETURN NEW;
    END IF;
    SELECT status INTO event_state FROM public.volunteer_opportunities
      WHERE tenant_id=NEW.tenant_id AND opportunity_id=NEW.opportunity_id FOR UPDATE;
    IF TG_TABLE_NAME='volunteer_activities' THEN
     IF NEW.action='closed' AND actor_role='staff' THEN RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
     RETURN NEW;
    END IF;
    IF TG_TABLE_NAME='volunteer_shifts' THEN
     IF NOT restoring AND event_state IS DISTINCT FROM 'open' THEN
      RAISE EXCEPTION 'Opportunity is closed' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
     END IF;
     RETURN NEW;
    END IF;
    IF TG_OP='UPDATE' THEN
     IF (to_jsonb(OLD)-ARRAY['status','version','cancelled_at','cancellation_reason'])<>
        (to_jsonb(NEW)-ARRAY['status','version','cancelled_at','cancellation_reason'])
        OR NEW.version<>OLD.version+1 OR OLD.status='cancelled'
        OR NOT (NEW.status='cancelled' OR (OLD.status='waitlisted' AND NEW.status='confirmed')) THEN
      RAISE EXCEPTION 'Invalid signup transition' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
     END IF;
     -- A reasoned cancellation remains available after closure or participant inactivation.
     IF NEW.status='cancelled' THEN RETURN NEW; END IF;
    ELSIF NOT restoring AND (NEW.status='cancelled' OR NEW.version<>1) THEN
     RAISE EXCEPTION 'Invalid initial signup' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
    END IF;
    SELECT p.status='active' AND NOT person.is_deceased INTO eligible FROM public.parties p
     JOIN public.people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
     WHERE p.tenant_id=NEW.tenant_id AND p.party_id=NEW.party_id AND p.party_type='person'
      AND p.status<>'merged' AND p.import_retired_at IS NULL FOR SHARE OF p,person;
    IF NOT FOUND OR (NOT restoring AND (NOT eligible OR event_state IS DISTINCT FROM 'open')) THEN
     RAISE EXCEPTION 'Volunteer or opportunity is unavailable' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
    END IF;
    IF restoring AND NEW.status='cancelled' THEN RETURN NEW; END IF;
    SELECT * INTO slot FROM public.volunteer_shifts
     WHERE tenant_id=NEW.tenant_id AND opportunity_id=NEW.opportunity_id AND shift_id=NEW.shift_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Shift is unavailable' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict'; END IF;
    -- CRM's statement gate serializes writes across opportunities. Half-open intervals permit adjacent shifts.
    IF EXISTS (SELECT 1 FROM public.volunteer_signups v JOIN public.volunteer_shifts prior USING(tenant_id,opportunity_id,shift_id)
       WHERE v.tenant_id=NEW.tenant_id AND v.party_id=NEW.party_id AND v.status<>'cancelled'
        AND (TG_OP='INSERT' OR (v.opportunity_id,v.shift_id,v.signup_id)<>(NEW.opportunity_id,NEW.shift_id,NEW.signup_id))
        AND prior.starts_at<slot.ends_at AND prior.ends_at>slot.starts_at) THEN
     RAISE EXCEPTION 'The volunteer already has an overlapping shift' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
    END IF;
    SELECT count(*) FILTER(WHERE status='confirmed'),coalesce(max(queue_number),0)+1 INTO occupied,next_number
      FROM public.volunteer_signups WHERE tenant_id=NEW.tenant_id AND opportunity_id=NEW.opportunity_id AND shift_id=NEW.shift_id;
    IF NEW.status='confirmed' AND occupied>=slot.capacity THEN
     RAISE EXCEPTION 'Shift is full' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
    END IF;
    IF restoring THEN RETURN NEW; END IF;
    IF TG_OP='INSERT' THEN NEW.queue_number:=next_number; END IF;
    IF NEW.status='waitlisted' AND occupied<slot.capacity THEN
     RAISE EXCEPTION 'An open place must be filled first' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
    END IF;
    IF NEW.status='confirmed' THEN
     SELECT w.signup_id INTO first_waiting FROM public.volunteer_signups w
      JOIN public.parties p ON p.tenant_id=w.tenant_id AND p.party_id=w.party_id
      JOIN public.people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
      WHERE w.tenant_id=NEW.tenant_id AND w.opportunity_id=NEW.opportunity_id AND w.shift_id=NEW.shift_id
       AND w.status='waitlisted' AND p.status='active' AND p.import_retired_at IS NULL AND NOT person.is_deceased
      ORDER BY w.queue_number LIMIT 1 FOR SHARE OF p,person;
     IF first_waiting IS NOT NULL AND (TG_OP='INSERT' OR first_waiting<>NEW.signup_id) THEN
      RAISE EXCEPTION 'Promote the first eligible waiting volunteer' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
     END IF;
    END IF;
    RETURN NEW;
   END $fn$`,
  // Promotions can precede the volunteer's own signup. Bind them at commit to a new
  // personal receipt for the same actor and shift. An existing receipt cannot authorize another change.
  `CREATE FUNCTION public.wimblo_crm_volunteer_self_receipt() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   BEGIN
    IF current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN NULL; END IF;
    IF public.wimblo_crm_event_helper_version(NEW.actor_identity_id) IS NOT NULL AND NOT EXISTS(
      SELECT 1 FROM public.volunteer_requests q WHERE q.tenant_id=NEW.tenant_id AND q.actor_identity_id=NEW.actor_identity_id
       AND q.request_id::text=current_setting('wimblo.volunteer_request_id',true) AND q.xmin=pg_current_xact_id()::xid
       AND q.result->>'opportunityId'=NEW.opportunity_id::text AND q.result->>'shiftId'=NEW.shift_id::text
       AND ((NEW.action='promoted' AND q.result->>'signupId'<>NEW.signup_id::text)
         OR (q.result->>'signupId'=NEW.signup_id::text AND q.result->>'status'=NEW.action))) THEN
     RAISE EXCEPTION 'A personal action must have its own current receipt' USING ERRCODE='42501';
    END IF;
    RETURN NULL;
   END $fn$`,
  `CREATE CONSTRAINT TRIGGER volunteer_self_receipt AFTER INSERT ON volunteer_activities DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_volunteer_self_receipt()`,
  `CREATE OR REPLACE FUNCTION wimblo_crm_merge_review(p_source uuid,p_target uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
   DECLARE review jsonb;
   BEGIN
    review:=public.wimblo_crm_merge_review_v31(p_source,p_target);
    IF EXISTS(SELECT 1 FROM public.event_registrations WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
       OR EXISTS(SELECT 1 FROM public.event_sponsorships WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
       OR EXISTS(SELECT 1 FROM public.volunteer_signups WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
       OR EXISTS(SELECT 1 FROM public.volunteer_self_access WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
       OR EXISTS(SELECT 1 FROM public.crm_party_profiles WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))
       OR EXISTS(SELECT 1 FROM public.fundraising_recognition_events WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target) AND action='grant') THEN
     RETURN review||jsonb_build_object('eligible',false);
    END IF;
    RETURN review;
   END $fn$`,
  `CREATE OR REPLACE FUNCTION wimblo_crm_import_assert_party_reversible(requested_tenant uuid,requested_party uuid) RETURNS void
   LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $fn$
    DECLARE parent_status text; retired_at timestamptz;
    BEGIN
     IF current_setting('transaction_isolation')<>'read committed' THEN
      RAISE EXCEPTION 'Import retirement requires read committed isolation' USING ERRCODE='23514';
     END IF;
     SELECT status,import_retired_at INTO parent_status,retired_at FROM parties
      WHERE tenant_id=requested_tenant AND party_id=requested_party FOR UPDATE;
     IF NOT FOUND OR parent_status<>'active' OR retired_at IS NOT NULL THEN
      RAISE EXCEPTION 'Import retirement requires an active party' USING ERRCODE='23514';
     END IF;
     IF EXISTS (SELECT 1 FROM relationships WHERE tenant_id=requested_tenant AND (from_party_id=requested_party OR to_party_id=requested_party))
      OR EXISTS (SELECT 1 FROM crm_subjects s WHERE s.tenant_id=requested_tenant AND s.party_id=requested_party AND s.owner_identity_id IS NOT NULL)
      ${['contact_points','leads','opportunities','fundraising_pledges','fundraising_gifts','fundraising_recognition_events','fundraising_receipts','fundraising_annual_receipts','crm_party_profiles'].map(table=>
        `OR EXISTS (SELECT 1 FROM ${table} WHERE tenant_id=requested_tenant AND party_id=requested_party)`).join('\n      ')}
      ${['crm_activities','crm_tasks','crm_task_events','crm_notes','crm_note_revisions','crm_attachment_links','crm_ownership_events','crm_documents','crm_document_scans'].map(table=>
        `OR EXISTS (SELECT 1 FROM ${table} d JOIN crm_subjects s USING (tenant_id,subject_id) WHERE d.tenant_id=requested_tenant AND s.party_id=requested_party)`).join('\n      ')}
      OR EXISTS (SELECT 1 FROM public.event_registrations WHERE tenant_id=requested_tenant AND party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.event_sponsorships WHERE tenant_id=requested_tenant AND party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.volunteer_signups WHERE tenant_id=requested_tenant AND party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.volunteer_self_access WHERE tenant_id=requested_tenant AND party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.grant_applications WHERE tenant_id=requested_tenant AND funder_party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.crm_party_merges WHERE tenant_id=requested_tenant AND (source_party_id=requested_party OR target_party_id=requested_party))
      OR EXISTS (SELECT 1 FROM public.crm_saved_reports WHERE tenant_id=requested_tenant AND strpos(lower(definition::text),requested_party::text)>0)
      OR EXISTS (SELECT 1 FROM wimblo_platform.durable_jobs WHERE tenant_id=requested_tenant AND strpos(lower(payload::text),requested_party::text)>0)
      OR (SELECT count(*) FROM public.crm_import_source_mappings WHERE tenant_id=requested_tenant AND party_subject_id=requested_party)<>1
     THEN
      RAISE EXCEPTION 'Import retirement refused: party has dependent records or ownership history' USING ERRCODE='23514';
     END IF;
    END
   $fn$`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=57 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(58,'volunteer-reminders',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing volunteer-reminders' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE volunteer_reminder_rules(
    tenant_id uuid NOT NULL,
    opportunity_id uuid NOT NULL,
    shift_id uuid NOT NULL,
    version integer NOT NULL CHECK (version>=1),
    enabled boolean NOT NULL,
    lead_minutes integer NOT NULL CHECK (lead_minutes BETWEEN 1 AND 10080),
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,opportunity_id,shift_id,version),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,opportunity_id,shift_id) REFERENCES volunteer_shifts(tenant_id,opportunity_id,shift_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES volunteer_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
   )`,
  `CREATE TABLE volunteer_reminder_preferences(
    tenant_id uuid NOT NULL,
    opportunity_id uuid NOT NULL,
    identity_id uuid NOT NULL,
    assignment_version integer NOT NULL CHECK (assignment_version>=1),
    version integer NOT NULL CHECK (version>=1),
    enabled boolean NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,opportunity_id,identity_id,assignment_version,version),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,opportunity_id,identity_id,assignment_version) REFERENCES volunteer_self_access(tenant_id,opportunity_id,identity_id,version) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES volunteer_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
   )`,
  `CREATE FUNCTION public.wimblo_crm_volunteer_reminder_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    rule boolean:=TG_TABLE_NAME='volunteer_reminder_rules';
    previous_version integer; was_enabled boolean; old_lead integer; request_actor uuid; receipt jsonb;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Volunteer reminder history is immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Volunteer tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF TG_WHEN='AFTER' THEN
     receipt:=jsonb_build_object('requestId',NEW.request_id,'opportunityId',NEW.opportunity_id,
       'version',NEW.version,'enabled',NEW.enabled,'replayed',false);
     IF rule THEN
      request_actor:=NEW.actor_identity_id;
      receipt:=receipt||jsonb_build_object('shiftId',NEW.shift_id,'leadMinutes',NEW.lead_minutes);
     ELSE
      request_actor:=NEW.identity_id;
     END IF;
     IF NOT EXISTS(SELECT 1 FROM public.volunteer_requests q WHERE q.tenant_id=NEW.tenant_id AND q.request_id=NEW.request_id
        AND q.actor_identity_id=request_actor AND q.result=receipt) THEN
      RAISE EXCEPTION 'Volunteer reminder requires its matching receipt' USING ERRCODE='23514';
     END IF;
     IF NOT restoring THEN RETURN NULL; END IF;
    ELSIF restoring THEN
     -- Verify the complete revision chain after the archive has loaded in any order.
     RETURN NEW;
    ELSIF NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules
         WHERE tenant_id=NEW.tenant_id AND module_key='volunteer' AND state='enabled' FOR SHARE) THEN
     RAISE EXCEPTION 'Volunteer reminders are unavailable' USING ERRCODE='42501';
    END IF;
    IF rule THEN
     IF NOT restoring THEN
      IF NEW.actor_identity_id IS DISTINCT FROM actor OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin','staff') THEN
       RAISE EXCEPTION 'Volunteer coordinator required' USING ERRCODE='42501';
      END IF;
      IF NOT EXISTS(SELECT 1 FROM public.volunteer_opportunities o JOIN public.volunteer_shifts s USING(tenant_id,opportunity_id)
         WHERE o.tenant_id=NEW.tenant_id AND o.opportunity_id=NEW.opportunity_id AND s.shift_id=NEW.shift_id
          AND o.status='open' AND s.starts_at>clock_timestamp() FOR UPDATE OF o) THEN
       RAISE EXCEPTION 'Only an upcoming open shift can change reminders' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
      END IF;
     END IF;
     SELECT r.version,r.enabled,r.lead_minutes INTO previous_version,was_enabled,old_lead FROM public.volunteer_reminder_rules r
      WHERE r.tenant_id=NEW.tenant_id AND r.opportunity_id=NEW.opportunity_id AND r.shift_id=NEW.shift_id
        AND (NOT restoring OR r.version<NEW.version) ORDER BY r.version DESC LIMIT 1;
     IF NEW.lead_minutes NOT BETWEEN 1 AND 10080 OR (NEW.enabled=coalesce(was_enabled,false) AND (NOT NEW.enabled OR old_lead=NEW.lead_minutes)) THEN
      RAISE EXCEPTION 'Choose a different reminder rule' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
     END IF;
    ELSE
     IF restoring THEN
      IF NOT EXISTS(SELECT 1 FROM public.volunteer_self_access a WHERE a.tenant_id=NEW.tenant_id AND a.opportunity_id=NEW.opportunity_id
        AND a.identity_id=NEW.identity_id AND a.version=NEW.assignment_version AND a.assigned) THEN
       RAISE EXCEPTION 'Reminder consent cannot belong to a revocation' USING ERRCODE='23514';
      END IF;
     ELSIF NEW.identity_id IS DISTINCT FROM actor
        OR NEW.assignment_version::text IS DISTINCT FROM current_setting('wimblo.volunteer_assignment_version',true)
        OR NEW.request_id::text IS DISTINCT FROM current_setting('wimblo.volunteer_request_id',true)
        OR NOT EXISTS(SELECT 1 FROM public.volunteer_self_access a JOIN public.volunteer_opportunities o USING(tenant_id,opportunity_id)
          JOIN public.parties p ON p.tenant_id=a.tenant_id AND p.party_id=a.party_id
          JOIN public.people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
          WHERE a.tenant_id=NEW.tenant_id AND a.opportunity_id=NEW.opportunity_id AND a.identity_id=actor
            AND o.status='open' AND a.assigned AND a.version=NEW.assignment_version
            AND a.membership_version=public.wimblo_crm_event_helper_version(actor)
            AND p.party_type='person' AND p.status='active' AND p.import_retired_at IS NULL AND NOT person.is_deceased
            AND NOT EXISTS(SELECT 1 FROM public.volunteer_self_access n WHERE n.tenant_id=a.tenant_id
              AND n.opportunity_id=a.opportunity_id AND n.identity_id=a.identity_id AND n.version>a.version)
          FOR UPDATE OF o FOR SHARE OF p,person) THEN
      RAISE EXCEPTION 'A current personal volunteer assignment is required' USING ERRCODE='42501';
     END IF;
     SELECT p.version,p.enabled INTO previous_version,was_enabled FROM public.volunteer_reminder_preferences p
      WHERE p.tenant_id=NEW.tenant_id AND p.opportunity_id=NEW.opportunity_id AND p.identity_id=NEW.identity_id
        AND p.assignment_version=NEW.assignment_version AND (NOT restoring OR p.version<NEW.version) ORDER BY p.version DESC LIMIT 1;
     IF NEW.enabled=coalesce(was_enabled,false) THEN
      RAISE EXCEPTION 'Choose a different reminder preference' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
     END IF;
    END IF;
    IF NEW.version<>coalesce(previous_version,0)+1 THEN
     RAISE EXCEPTION 'Refresh volunteer reminders' USING ERRCODE='23514',CONSTRAINT='volunteer_scheduling_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
  ...['volunteer_reminder_rules','volunteer_reminder_preferences'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
   `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
   `CREATE TRIGGER reminder_guard BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_volunteer_reminder_guard()`,
   `CREATE TRIGGER reminder_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_volunteer_reminder_guard()`,
   `CREATE CONSTRAINT TRIGGER reminder_receipt AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED
     FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_volunteer_reminder_guard()`
  ]),
  // Tenant archive operations have no end-user context. An actor-bound read can see only that actor's preference.
  `CREATE POLICY volunteer_reminder_personal ON volunteer_reminder_preferences AS RESTRICTIVE FOR SELECT USING(
    nullif(current_setting('wimblo.actor_identity_id',true),'') IS NULL OR identity_id::text=current_setting('wimblo.actor_identity_id',true))`,
  // The scheduling receipt guard requires a changed signup. Reminder commands instead
  // require a new matching revision in this transaction, never an older consent receipt.
  `CREATE FUNCTION public.wimblo_crm_volunteer_reminder_request() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
   BEGIN
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Volunteer tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF TG_WHEN='AFTER' THEN
     IF NOT restoring THEN RETURN NULL; END IF;
    ELSIF restoring THEN
     RETURN NEW;
    ELSIF actor IS DISTINCT FROM NEW.actor_identity_id THEN
     RAISE EXCEPTION 'Reminder receipt actor mismatch' USING ERRCODE='42501';
    END IF;
    IF NEW.result ? 'shiftId' THEN
     IF NOT EXISTS(SELECT 1 FROM public.volunteer_reminder_rules r WHERE r.tenant_id=NEW.tenant_id
       AND r.request_id=NEW.request_id AND r.actor_identity_id=NEW.actor_identity_id AND (restoring OR r.xmin=pg_current_xact_id()::xid)) THEN
      RAISE EXCEPTION 'A matching shift rule is required' USING ERRCODE='42501';
     END IF;
    ELSIF NOT EXISTS(SELECT 1 FROM public.volunteer_reminder_preferences p WHERE p.tenant_id=NEW.tenant_id
       AND p.request_id=NEW.request_id AND p.identity_id=NEW.actor_identity_id
       AND (restoring OR (p.xmin=pg_current_xact_id()::xid
        AND p.assignment_version::text=current_setting('wimblo.volunteer_assignment_version',true)
        AND p.request_id::text=current_setting('wimblo.volunteer_request_id',true)))) THEN
     RAISE EXCEPTION 'A matching personal preference is required' USING ERRCODE='42501';
    END IF;
    RETURN NEW;
   END $fn$`,
  `DROP TRIGGER volunteer_guard ON volunteer_requests`,
  `CREATE TRIGGER volunteer_guard BEFORE INSERT ON volunteer_requests FOR EACH ROW
    WHEN (NOT (NEW.result ? 'enabled')) EXECUTE FUNCTION public.wimblo_crm_volunteer_guard()`,
  `CREATE TRIGGER volunteer_request_immutable BEFORE UPDATE OR DELETE ON volunteer_requests
    FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_volunteer_guard()`,
  `CREATE TRIGGER volunteer_reminder_request BEFORE INSERT ON volunteer_requests FOR EACH ROW
    WHEN (NEW.result ? 'enabled') EXECUTE FUNCTION public.wimblo_crm_volunteer_reminder_request()`,
  `CREATE CONSTRAINT TRIGGER volunteer_reminder_request_history AFTER INSERT ON volunteer_requests DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (NEW.result ? 'enabled') EXECUTE FUNCTION public.wimblo_crm_volunteer_reminder_request()`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=58 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(59,'marketing-consent',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing marketing-consent' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE marketing_requests(
    tenant_id uuid NOT NULL,
    request_id uuid NOT NULL,
    actor_identity_id uuid NOT NULL,
    request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
    result jsonb NOT NULL CHECK (jsonb_typeof(result)='object' AND octet_length(result::text)<=2048
      AND result @> jsonb_build_object('requestId',request_id,'replayed',false)),
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,request_id),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
   )`,
  // Keep the exact contact and its original party together, even if a CRM write is attempted directly.
  `CREATE UNIQUE INDEX marketing_contact_owner ON contact_points(tenant_id,contact_id,party_id)`,
  `CREATE TABLE marketing_contact_events(
    tenant_id uuid NOT NULL,
    contact_id uuid NOT NULL,
    party_id uuid NOT NULL,
    version integer NOT NULL CHECK (version>=1),
    contact_version integer NOT NULL CHECK (contact_version>=1),
    party_version integer NOT NULL CHECK (party_version>=1),
    action text NOT NULL CHECK (action IN ('grant','withdraw','suppress','release')),
    consent text NOT NULL CHECK (consent IN ('granted','withdrawn')),
    suppressed boolean NOT NULL,
    reason text NOT NULL CHECK (reason=btrim(reason) AND char_length(reason) BETWEEN 3 AND 500 AND reason !~ '[[:cntrl:]]'),
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,contact_id,version),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,contact_id,party_id) REFERENCES contact_points(tenant_id,contact_id,party_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES marketing_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED,
    CHECK ((action='grant')=(consent='granted') AND (action='suppress')=suppressed)
   )`,
  `CREATE INDEX marketing_contact_party ON marketing_contact_events(tenant_id,party_id,contact_id)`,
  `CREATE FUNCTION public.wimblo_crm_marketing_source_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   BEGIN
    IF OLD.type='email' OR NEW.type='email' THEN
     IF NEW.version<OLD.version OR (NEW.version<=OLD.version AND
        (NEW.tenant_id,NEW.contact_id,NEW.party_id,NEW.type,NEW.normalized_value,NEW.display_value) IS DISTINCT FROM
        (OLD.tenant_id,OLD.contact_id,OLD.party_id,OLD.type,OLD.normalized_value,OLD.display_value)) THEN
      RAISE EXCEPTION 'Email identity changes must advance the contact version'
       USING ERRCODE='23514',CONSTRAINT='marketing_consent_conflict';
     END IF;
    END IF;
    IF EXISTS(SELECT 1 FROM public.marketing_contact_events e WHERE e.tenant_id=OLD.tenant_id AND e.contact_id=OLD.contact_id) THEN
     IF (NEW.tenant_id,NEW.contact_id,NEW.party_id,NEW.type) IS DISTINCT FROM (OLD.tenant_id,OLD.contact_id,OLD.party_id,OLD.type)
        OR NEW.import_retired_at IS DISTINCT FROM OLD.import_retired_at THEN
      RAISE EXCEPTION 'Contact has marketing history and cannot be transferred or import-reversed'
       USING ERRCODE='23514',CONSTRAINT='marketing_consent_conflict';
     END IF;
     IF NEW.version<=OLD.version AND (NEW.status,NEW.is_primary,NEW.verified_at) IS DISTINCT FROM
        (OLD.status,OLD.is_primary,OLD.verified_at) THEN
      RAISE EXCEPTION 'Contact changes must advance the version before consent is reconsidered'
       USING ERRCODE='23514',CONSTRAINT='marketing_consent_conflict';
     END IF;
    END IF;
    RETURN NEW;
   END $fn$`,
  `CREATE TRIGGER marketing_contact_source BEFORE UPDATE ON contact_points FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_marketing_source_guard()`,
  `CREATE FUNCTION public.wimblo_crm_marketing_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    prior record; source record; active_email boolean;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Marketing history is immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Marketing tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF TG_WHEN='AFTER' THEN
     IF TG_TABLE_NAME='marketing_requests' THEN
      -- Admit only registered command receipts. Each command validates its exact public result.
      IF NOT EXISTS(SELECT 1 FROM public.marketing_contact_events e WHERE e.tenant_id=NEW.tenant_id
        AND e.request_id=NEW.request_id AND e.actor_identity_id=NEW.actor_identity_id) THEN
       RAISE EXCEPTION 'Missing marketing command for receipt' USING ERRCODE='23514';
      END IF;
      RETURN NULL;
     END IF;
     IF NOT EXISTS(SELECT 1 FROM public.marketing_requests q WHERE q.tenant_id=NEW.tenant_id AND q.request_id=NEW.request_id
        AND q.actor_identity_id=NEW.actor_identity_id AND q.result=jsonb_build_object('requestId',NEW.request_id,
        'contactId',NEW.contact_id,'version',NEW.version,'action',NEW.action,'replayed',false)) THEN
      RAISE EXCEPTION 'Marketing decision requires its matching receipt' USING ERRCODE='23514';
     END IF;
     IF NOT restoring THEN RETURN NULL; END IF;
    ELSIF restoring THEN
     -- A logical archive may contain decisions out of order and contacts changed after the last grant.
     RETURN NEW;
    ELSE
     IF actor IS DISTINCT FROM NEW.actor_identity_id OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
       OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='marketing' AND state='enabled' FOR SHARE) THEN
      RAISE EXCEPTION 'Marketing decision requires active administrator access' USING ERRCODE='42501';
     END IF;
     IF TG_TABLE_NAME='marketing_requests' THEN RETURN NEW; END IF;
    END IF;

    SELECT c.version AS contact_version,p.version AS party_version,c.is_primary,p.party_type,
      (c.status='active' AND c.import_retired_at IS NULL AND p.status='active' AND p.import_retired_at IS NULL
       AND c.normalized_value ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
       AND c.normalized_value !~ U&'[[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]') AS available
     INTO source FROM public.contact_points c JOIN public.parties p USING(tenant_id,party_id)
     WHERE c.tenant_id=NEW.tenant_id AND c.contact_id=NEW.contact_id AND c.party_id=NEW.party_id
       AND c.type='email' AND p.status<>'merged' FOR UPDATE OF c,p;
    IF NOT FOUND OR NEW.contact_version>source.contact_version OR NEW.party_version>source.party_version
       OR (NOT restoring AND (NEW.contact_version<>source.contact_version OR NEW.party_version<>source.party_version)) THEN
     RAISE EXCEPTION 'Refresh the email contact and party' USING ERRCODE='23514',CONSTRAINT='marketing_consent_conflict';
    END IF;
    IF NOT restoring AND NEW.action IN ('grant','release') THEN
     IF source.party_type='person' THEN
      PERFORM 1 FROM public.people person WHERE person.tenant_id=NEW.tenant_id AND person.party_id=NEW.party_id
       AND NOT person.is_deceased FOR SHARE;
     ELSE
      PERFORM 1 FROM public.organizations o WHERE o.tenant_id=NEW.tenant_id AND o.party_id=NEW.party_id FOR SHARE;
     END IF;
     active_email:=source.available AND FOUND;
     IF NOT active_email OR (NEW.action='grant' AND NOT source.is_primary) THEN
      RAISE EXCEPTION 'Email contact is not eligible for this decision' USING ERRCODE='23514',CONSTRAINT='marketing_consent_conflict';
     END IF;
    END IF;

    SELECT e.* INTO prior FROM public.marketing_contact_events e WHERE e.tenant_id=NEW.tenant_id AND e.contact_id=NEW.contact_id
     AND (NOT restoring OR e.version<NEW.version) ORDER BY e.version DESC LIMIT 1;
    -- A contact edit invalidates a grant. A withdrawal or suppression persists across edits.
    IF NEW.version<>coalesce(prior.version,0)+1 OR NEW.contact_version<prior.contact_version OR NEW.party_version<prior.party_version
       OR (NEW.action='grant' AND (prior.suppressed OR (prior.consent='granted' AND prior.contact_version=NEW.contact_version)))
       OR (NEW.action='withdraw' AND prior.consent='withdrawn')
       OR (NEW.action='suppress' AND prior.suppressed)
       OR (NEW.action='release' AND NOT coalesce(prior.suppressed,false)) THEN
     RAISE EXCEPTION 'Refresh email permission before recording this change' USING ERRCODE='23514',CONSTRAINT='marketing_consent_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
  ...['marketing_requests','marketing_contact_events'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
   `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
   `CREATE TRIGGER marketing_guard BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_marketing_guard()`,
   `CREATE TRIGGER marketing_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_marketing_guard()`,
   `CREATE CONSTRAINT TRIGGER marketing_receipt AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED
     FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_marketing_guard()`
  ]),
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=59 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(60,'marketing-definitions',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing marketing-definitions' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE marketing_audiences(
    tenant_id uuid NOT NULL,
    audience_id uuid NOT NULL,
    version integer NOT NULL CHECK (version>=1),
    name text NOT NULL CHECK (name=btrim(name,U&' \\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\202F\\205F\\3000') AND char_length(name) BETWEEN 1 AND 120
      AND name !~ U&'[<>[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'),
    party_type text NOT NULL CHECK (party_type IN ('all','person','organization')),
    tag text CHECK (tag=btrim(tag,U&' \\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\202F\\205F\\3000') AND char_length(tag) BETWEEN 1 AND 80
      AND tag !~ U&'[,[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'
      AND tag !~ '<[/!?A-Za-z][^>]*>'),
    list_name text CHECK (list_name=btrim(list_name,U&' \\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\202F\\205F\\3000') AND char_length(list_name) BETWEEN 1 AND 80
      AND list_name !~ U&'[,[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'
      AND list_name !~ '<[/!?A-Za-z][^>]*>'),
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,audience_id,version),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES marketing_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
   )`,
  `CREATE TABLE marketing_templates(
    tenant_id uuid NOT NULL,
    template_id uuid NOT NULL,
    version integer NOT NULL CHECK (version>=1),
    name text NOT NULL CHECK (name=btrim(name,U&' \\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\202F\\205F\\3000') AND char_length(name) BETWEEN 1 AND 120
      AND name !~ U&'[<>[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'),
    subject text NOT NULL CHECK (subject=btrim(subject,U&' \\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\202F\\205F\\3000') AND char_length(subject) BETWEEN 1 AND 120
      AND subject !~ U&'[<>[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'),
    body text NOT NULL CHECK (body=btrim(body,U&' \\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\202F\\205F\\3000'||chr(10)) AND char_length(body) BETWEEN 1 AND 10000
      AND replace(body,chr(10),'') !~ U&'[[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'
      AND body !~ '<[/!?A-Za-z][^>]*>'),
    status text NOT NULL CHECK (status IN ('draft','approved')),
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,template_id,version),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES marketing_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
   )`,
  // Each history row checks the exact result. A receipt must also have an originating command.
  `CREATE FUNCTION public.wimblo_crm_marketing_request_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   BEGIN
    IF NOT EXISTS(SELECT 1 FROM public.marketing_contact_events e WHERE e.tenant_id=NEW.tenant_id
       AND e.request_id=NEW.request_id AND e.actor_identity_id=NEW.actor_identity_id)
     AND NOT EXISTS(SELECT 1 FROM public.marketing_audiences a WHERE a.tenant_id=NEW.tenant_id
       AND a.request_id=NEW.request_id AND a.actor_identity_id=NEW.actor_identity_id)
     AND NOT EXISTS(SELECT 1 FROM public.marketing_templates t WHERE t.tenant_id=NEW.tenant_id
       AND t.request_id=NEW.request_id AND t.actor_identity_id=NEW.actor_identity_id) THEN
     RAISE EXCEPTION 'Missing marketing command for receipt' USING ERRCODE='23514';
    END IF;
    RETURN NULL;
   END $fn$`,
  `DROP TRIGGER marketing_receipt ON marketing_requests`,
  `CREATE CONSTRAINT TRIGGER marketing_receipt AFTER INSERT ON marketing_requests DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_marketing_request_guard()`,
  `CREATE FUNCTION public.wimblo_crm_marketing_definition_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    prior record; receipt jsonb; same_content boolean;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Marketing definitions are immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Marketing tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF TG_WHEN='AFTER' THEN
     receipt:=jsonb_build_object('requestId',NEW.request_id,'version',NEW.version,'replayed',false);
     IF TG_TABLE_NAME='marketing_audiences' THEN
      receipt:=receipt||jsonb_build_object('audienceId',NEW.audience_id);
     ELSE
      receipt:=receipt||jsonb_build_object('templateId',NEW.template_id,'status',NEW.status);
     END IF;
     IF NOT EXISTS(SELECT 1 FROM public.marketing_requests q WHERE q.tenant_id=NEW.tenant_id AND q.request_id=NEW.request_id
       AND q.actor_identity_id=NEW.actor_identity_id AND q.result=receipt) THEN
      RAISE EXCEPTION 'Marketing definition requires its matching receipt' USING ERRCODE='23514',CONSTRAINT='marketing_definition_conflict';
     END IF;
     IF NOT restoring THEN RETURN NULL; END IF;
    ELSIF restoring THEN
     -- Restore can insert revisions in any order. Validate the whole chain at commit.
     RETURN NEW;
    ELSIF actor IS DISTINCT FROM NEW.actor_identity_id OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
       OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='marketing' AND state='enabled' FOR SHARE) THEN
     RAISE EXCEPTION 'Marketing definitions require active administrator access' USING ERRCODE='42501';
    END IF;

    IF TG_TABLE_NAME='marketing_audiences' THEN
     SELECT a.* INTO prior FROM public.marketing_audiences a WHERE a.tenant_id=NEW.tenant_id AND a.audience_id=NEW.audience_id
       AND (NOT restoring OR a.version<NEW.version) ORDER BY a.version DESC LIMIT 1;
     IF NEW.version<>coalesce(prior.version,0)+1 OR (NEW.name,NEW.party_type,NEW.tag,NEW.list_name)
       IS NOT DISTINCT FROM (prior.name,prior.party_type,prior.tag,prior.list_name) THEN
      RAISE EXCEPTION 'Audience revision must change the latest definition' USING ERRCODE='23514',CONSTRAINT='marketing_definition_conflict';
     END IF;
    ELSE
     SELECT t.* INTO prior FROM public.marketing_templates t WHERE t.tenant_id=NEW.tenant_id AND t.template_id=NEW.template_id
       AND (NOT restoring OR t.version<NEW.version) ORDER BY t.version DESC LIMIT 1;
     same_content:=(NEW.name,NEW.subject,NEW.body) IS NOT DISTINCT FROM (prior.name,prior.subject,prior.body);
     IF NEW.version<>coalesce(prior.version,0)+1
       OR (NEW.status='approved' AND (prior.status IS DISTINCT FROM 'draft' OR NOT same_content))
       OR (NEW.status='draft' AND same_content) THEN
      RAISE EXCEPTION 'Only an exact draft can be approved and edits require a changed draft'
       USING ERRCODE='23514',CONSTRAINT='marketing_definition_conflict';
     END IF;
    END IF;
    RETURN NEW;
   END $fn$`,
  ...['marketing_audiences','marketing_templates'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
   `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
   `CREATE TRIGGER marketing_guard BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_marketing_definition_guard()`,
   `CREATE TRIGGER marketing_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_marketing_definition_guard()`,
   `CREATE CONSTRAINT TRIGGER marketing_receipt AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED
     FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_marketing_definition_guard()`
  ]),
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=60 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(61,'marketing-campaigns',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing marketing-campaigns' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE marketing_campaigns(
    tenant_id uuid NOT NULL,
    campaign_id uuid NOT NULL,
    version integer NOT NULL CHECK (version>=1),
    name text NOT NULL CHECK (name=btrim(name,U&' \\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\202F\\205F\\3000') AND char_length(name) BETWEEN 1 AND 120
      AND name !~ U&'[<>[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'),
    audience_id uuid NOT NULL,
    audience_version integer NOT NULL,
    template_id uuid NOT NULL,
    template_version integer NOT NULL,
    status text NOT NULL CHECK (status IN ('draft','approved')),
    recipient_count integer,
    source_digest text,
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,campaign_id,version),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,audience_id,audience_version) REFERENCES marketing_audiences(tenant_id,audience_id,version),
    FOREIGN KEY (tenant_id,template_id,template_version) REFERENCES marketing_templates(tenant_id,template_id,version),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES marketing_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED,
    CHECK ((status='draft' AND recipient_count IS NULL AND source_digest IS NULL) OR
      (status='approved' AND recipient_count IS NOT NULL AND recipient_count>=1 AND source_digest IS NOT NULL AND source_digest ~ '^[0-9a-f]{64}$'))
   )`,
  `CREATE TABLE marketing_recipients(
    tenant_id uuid NOT NULL,
    campaign_id uuid NOT NULL,
    campaign_version integer NOT NULL,
    position integer NOT NULL CHECK (position>=1),
    party_id uuid NOT NULL,
    party_name text NOT NULL CHECK (char_length(party_name) BETWEEN 1 AND 200),
    party_version integer NOT NULL CHECK (party_version>=1),
    contact_id uuid NOT NULL,
    email text NOT NULL CHECK (char_length(email) BETWEEN 1 AND 320 AND email ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
      AND email !~ U&'[[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'),
    contact_version integer NOT NULL CHECK (contact_version>=1),
    consent_version integer NOT NULL,
    profile_version integer CHECK (profile_version>=1),
    PRIMARY KEY (tenant_id,campaign_id,campaign_version,position),
    UNIQUE (tenant_id,campaign_id,campaign_version,contact_id),
    UNIQUE (tenant_id,campaign_id,campaign_version,party_id),
    FOREIGN KEY (tenant_id,campaign_id,campaign_version) REFERENCES marketing_campaigns(tenant_id,campaign_id,version),
    FOREIGN KEY (tenant_id,contact_id,consent_version) REFERENCES marketing_contact_events(tenant_id,contact_id,version)
   )`,
  `CREATE OR REPLACE FUNCTION public.wimblo_crm_marketing_request_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   BEGIN
    IF NOT EXISTS(SELECT 1 FROM public.marketing_contact_events e WHERE e.tenant_id=NEW.tenant_id
       AND e.request_id=NEW.request_id AND e.actor_identity_id=NEW.actor_identity_id)
     AND NOT EXISTS(SELECT 1 FROM public.marketing_audiences a WHERE a.tenant_id=NEW.tenant_id
       AND a.request_id=NEW.request_id AND a.actor_identity_id=NEW.actor_identity_id)
     AND NOT EXISTS(SELECT 1 FROM public.marketing_templates t WHERE t.tenant_id=NEW.tenant_id
       AND t.request_id=NEW.request_id AND t.actor_identity_id=NEW.actor_identity_id)
     AND NOT EXISTS(SELECT 1 FROM public.marketing_campaigns c WHERE c.tenant_id=NEW.tenant_id
       AND c.request_id=NEW.request_id AND c.actor_identity_id=NEW.actor_identity_id) THEN
     RAISE EXCEPTION 'Missing marketing command for receipt' USING ERRCODE='23514';
    END IF;
    RETURN NULL;
   END $fn$`,
  `CREATE FUNCTION public.wimblo_crm_marketing_campaign_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    prior record; audience record; same_content boolean; scoped boolean;
    actual_count bigint; actual_digest text; valid_history boolean;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Campaign history is immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Campaign tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF TG_TABLE_NAME='marketing_recipients' THEN
     -- The campaign checks authority and exact contents. Its immutable, fully
     -- occupied positions also prevent an append after the original approval.
     IF NOT EXISTS(SELECT 1 FROM public.marketing_campaigns m WHERE m.tenant_id=NEW.tenant_id
       AND m.campaign_id=NEW.campaign_id AND m.version=NEW.campaign_version AND m.status='approved'
       AND NEW.position BETWEEN 1 AND m.recipient_count AND (restoring OR m.actor_identity_id=actor)) THEN
      RAISE EXCEPTION 'Recipient requires its approved campaign position' USING ERRCODE='23514',CONSTRAINT='marketing_campaign_conflict';
     END IF;
     RETURN NEW;
    END IF;

    IF TG_WHEN='AFTER' THEN
     IF NOT EXISTS(SELECT 1 FROM public.marketing_requests q WHERE q.tenant_id=NEW.tenant_id AND q.request_id=NEW.request_id
       AND q.actor_identity_id=NEW.actor_identity_id AND q.result=jsonb_build_object('requestId',NEW.request_id,
       'campaignId',NEW.campaign_id,'version',NEW.version,'status',NEW.status,
       'recipientCount',NEW.recipient_count,'sourceDigest',NEW.source_digest,'replayed',false)) THEN
      RAISE EXCEPTION 'Campaign requires its matching receipt' USING ERRCODE='23514',CONSTRAINT='marketing_campaign_conflict';
     END IF;
    ELSIF restoring THEN
     RETURN NEW;
    ELSIF actor IS DISTINCT FROM NEW.actor_identity_id OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
       OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='marketing' AND state='enabled' FOR SHARE) THEN
     RAISE EXCEPTION 'Campaigns require active administrator access' USING ERRCODE='42501';
    END IF;
    SELECT a.* INTO audience FROM public.marketing_audiences a WHERE a.tenant_id=NEW.tenant_id AND a.audience_id=NEW.audience_id
     AND (NOT restoring OR a.version=NEW.audience_version) ORDER BY a.version DESC LIMIT 1;
    IF audience.version IS DISTINCT FROM NEW.audience_version OR NOT EXISTS(
      SELECT 1 FROM public.marketing_templates t WHERE t.tenant_id=NEW.tenant_id AND t.template_id=NEW.template_id
       AND t.version=NEW.template_version AND t.status='approved' AND (restoring OR NOT EXISTS(
         SELECT 1 FROM public.marketing_templates t2 WHERE t2.tenant_id=t.tenant_id AND t2.template_id=t.template_id AND t2.version>t.version))) THEN
     RAISE EXCEPTION 'Select a current audience and approved template' USING ERRCODE='23514',CONSTRAINT='marketing_campaign_conflict';
    END IF;
    IF TG_WHEN='BEFORE' OR restoring THEN
     SELECT m.* INTO prior FROM public.marketing_campaigns m WHERE m.tenant_id=NEW.tenant_id AND m.campaign_id=NEW.campaign_id
        AND (NOT restoring OR m.version<NEW.version) ORDER BY m.version DESC LIMIT 1;
     same_content:=(NEW.name,NEW.audience_id,NEW.audience_version,NEW.template_id,NEW.template_version)
       IS NOT DISTINCT FROM (prior.name,prior.audience_id,prior.audience_version,prior.template_id,prior.template_version);
     IF NEW.version<>coalesce(prior.version,0)+1
        OR (NEW.status='approved' AND (prior.status IS DISTINCT FROM 'draft' OR NOT same_content))
        OR (NEW.status='draft' AND prior.status='draft' AND same_content) THEN
      RAISE EXCEPTION 'Campaign must revise the latest version or approve its exact draft'
       USING ERRCODE='23514',CONSTRAINT='marketing_campaign_conflict';
     END IF;
    END IF;
    IF TG_WHEN='BEFORE' OR NEW.status='draft' THEN RETURN NEW; END IF;

    -- Rebuild the preview's ordered canonical JSON lines, using to_json for
    -- each string to preserve embedded quotes, escapes and non-ASCII text.
    -- Only the campaign fires this deferred check, once per snapshot.
    scoped:=audience.tag IS NOT NULL OR audience.list_name IS NOT NULL;
    SELECT count(*),bool_and(r.position=r.expected_position AND (r.profile_version IS NOT NULL)=scoped
       AND d.action='grant' AND d.party_id=r.party_id AND d.contact_version=r.contact_version AND d.party_version<=r.party_version
       AND (audience.party_type='all' OR audience.party_type=p.party_type)
       AND p.version>=r.party_version AND (p.version<>r.party_version OR p.display_name=r.party_name)
       AND (NOT scoped OR coalesce(profile.version>=r.profile_version AND (profile.version<>r.profile_version OR
         ((audience.tag IS NULL OR audience.tag=ANY(profile.tags))
          AND (audience.list_name IS NULL OR audience.list_name=ANY(profile.lists)))),false))
       AND c.version>=r.contact_version AND (c.version<>r.contact_version OR c.normalized_value=r.email)),
      encode(sha256(convert_to('{"audienceId":'||to_json(NEW.audience_id)::text||',"version":'||NEW.audience_version||'}'||chr(10)||
       string_agg('{"consent":"granted","consentVersion":'||r.consent_version||
        ',"contactId":'||to_json(r.contact_id)::text||',"contactVersion":'||r.contact_version||
        ',"email":'||to_json(r.email)::text||',"partyId":'||to_json(r.party_id)::text||
        ',"partyName":'||to_json(r.party_name)::text||',"partyVersion":'||r.party_version||
        ',"profileVersion":'||coalesce(r.profile_version::text,'null')||'}'||chr(10),'' ORDER BY r.position),'UTF8')),'hex')
     INTO actual_count,valid_history,actual_digest
     FROM (SELECT r.*,row_number() OVER (ORDER BY r.party_id) AS expected_position
       FROM public.marketing_recipients r WHERE r.tenant_id=NEW.tenant_id AND r.campaign_id=NEW.campaign_id AND r.campaign_version=NEW.version) r
     JOIN public.marketing_contact_events d ON d.tenant_id=r.tenant_id AND d.contact_id=r.contact_id AND d.version=r.consent_version
     JOIN public.contact_points c ON c.tenant_id=r.tenant_id AND c.contact_id=r.contact_id
     JOIN public.parties p ON p.tenant_id=r.tenant_id AND p.party_id=r.party_id
     LEFT JOIN public.crm_party_profiles profile ON profile.tenant_id=r.tenant_id AND profile.party_id=r.party_id;
    IF actual_count<>NEW.recipient_count OR valid_history IS DISTINCT FROM true OR actual_digest IS DISTINCT FROM NEW.source_digest THEN
     RAISE EXCEPTION 'Campaign snapshot does not match the approved count, order, consent or digest'
       USING ERRCODE='23514',CONSTRAINT='marketing_campaign_conflict';
    END IF;

    -- A historical archive may refer to a since-renamed party, changed
    -- contact, withdrawn grant, updated profile or superseded definition.
    IF NOT restoring AND EXISTS(
     WITH eligible AS (
      SELECT p.party_id,p.display_name AS party_name,p.version AS party_version,c.contact_id,c.normalized_value AS email,
        c.version AS contact_version,d.version AS consent_version,CASE WHEN scoped THEN profile.version END AS profile_version
       FROM public.parties p JOIN public.contact_points c ON c.tenant_id=p.tenant_id AND c.party_id=p.party_id
       LEFT JOIN public.people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
       LEFT JOIN public.organizations org ON org.tenant_id=p.tenant_id AND org.party_id=p.party_id
       LEFT JOIN public.crm_party_profiles profile ON profile.tenant_id=p.tenant_id AND profile.party_id=p.party_id
       JOIN LATERAL (SELECT e.* FROM public.marketing_contact_events e WHERE e.tenant_id=c.tenant_id AND e.contact_id=c.contact_id
         ORDER BY e.version DESC LIMIT 1) d ON true
       WHERE p.tenant_id=NEW.tenant_id AND p.status='active' AND p.import_retired_at IS NULL
        AND ((p.party_type='organization' AND org.party_id IS NOT NULL) OR (p.party_type='person' AND NOT person.is_deceased))
        AND (audience.party_type='all' OR p.party_type=audience.party_type)
        AND (audience.tag IS NULL OR audience.tag=ANY(profile.tags))
        AND (audience.list_name IS NULL OR audience.list_name=ANY(profile.lists))
        AND c.type='email' AND c.is_primary AND c.status='active' AND c.import_retired_at IS NULL
        AND c.normalized_value ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
        AND c.normalized_value !~ U&'[[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'
        AND d.action='grant' AND d.contact_version=c.version AND d.party_id=p.party_id
     ), frozen AS (
      SELECT * FROM public.marketing_recipients WHERE tenant_id=NEW.tenant_id AND campaign_id=NEW.campaign_id AND campaign_version=NEW.version
     )
     SELECT 1 FROM eligible e FULL JOIN frozen f ON e.party_id=f.party_id
      WHERE (e.party_id,e.party_name,e.party_version,e.contact_id,e.email,e.contact_version,e.consent_version,e.profile_version)
       IS DISTINCT FROM (f.party_id,f.party_name,f.party_version,f.contact_id,f.email,f.contact_version,f.consent_version,f.profile_version)
    ) THEN
     RAISE EXCEPTION 'Campaign snapshot must contain exactly the current eligible recipients'
       USING ERRCODE='23514',CONSTRAINT='marketing_campaign_conflict';
    END IF;
    RETURN NULL;
   END $fn$`,
  ...['marketing_campaigns','marketing_recipients'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
   `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
   `CREATE TRIGGER marketing_guard BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_marketing_campaign_guard()`,
   `CREATE TRIGGER marketing_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_marketing_campaign_guard()`
  ]),
  `CREATE CONSTRAINT TRIGGER marketing_receipt AFTER INSERT ON marketing_campaigns DEFERRABLE INITIALLY DEFERRED
     FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_marketing_campaign_guard()`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=61 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 migration(62,'marketing-runs',[
  `DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Resolve schema drift before installing marketing-runs' USING ERRCODE='23514';
    END IF;
   END $ddl$`,
  `CREATE TABLE marketing_test_runs(
    tenant_id uuid NOT NULL,
    run_id uuid NOT NULL,
    campaign_id uuid NOT NULL,
    campaign_version integer NOT NULL,
    simulated_count integer NOT NULL CHECK (simulated_count>=1),
    source_digest text NOT NULL CHECK (source_digest ~ '^[0-9a-f]{64}$'),
    actor_identity_id uuid NOT NULL,
    request_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,run_id),
    UNIQUE (tenant_id,campaign_id,campaign_version),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,campaign_id,campaign_version) REFERENCES marketing_campaigns(tenant_id,campaign_id,version),
    FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,request_id) REFERENCES marketing_requests(tenant_id,request_id) DEFERRABLE INITIALLY DEFERRED
   )`,
  `CREATE TABLE marketing_test_events(
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    run_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind='simulation_completed'),
    payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
    at timestamptz NOT NULL CHECK (isfinite(at) AND at=date_trunc('milliseconds',at)),
    PRIMARY KEY (tenant_id,event_id),
    UNIQUE (tenant_id,run_id),
    FOREIGN KEY (tenant_id,run_id) REFERENCES marketing_test_runs(tenant_id,run_id)
   )`,
  `CREATE OR REPLACE FUNCTION public.wimblo_crm_marketing_request_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   BEGIN
    IF NOT EXISTS(SELECT 1 FROM public.marketing_contact_events e WHERE e.tenant_id=NEW.tenant_id
       AND e.request_id=NEW.request_id AND e.actor_identity_id=NEW.actor_identity_id)
     AND NOT EXISTS(SELECT 1 FROM public.marketing_audiences a WHERE a.tenant_id=NEW.tenant_id
       AND a.request_id=NEW.request_id AND a.actor_identity_id=NEW.actor_identity_id)
     AND NOT EXISTS(SELECT 1 FROM public.marketing_templates t WHERE t.tenant_id=NEW.tenant_id
       AND t.request_id=NEW.request_id AND t.actor_identity_id=NEW.actor_identity_id)
     AND NOT EXISTS(SELECT 1 FROM public.marketing_campaigns c WHERE c.tenant_id=NEW.tenant_id
       AND c.request_id=NEW.request_id AND c.actor_identity_id=NEW.actor_identity_id)
     AND NOT EXISTS(SELECT 1 FROM public.marketing_test_runs r WHERE r.tenant_id=NEW.tenant_id
       AND r.request_id=NEW.request_id AND r.actor_identity_id=NEW.actor_identity_id) THEN
     RAISE EXCEPTION 'Missing marketing command for receipt' USING ERRCODE='23514';
    END IF;
    RETURN NULL;
   END $fn$`,
  `CREATE FUNCTION public.wimblo_crm_marketing_run_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    actor uuid:=nullif(current_setting('wimblo.actor_identity_id',true),'')::uuid;
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    campaign record; audience record; simulation record; scoped boolean; canonical_event text;
   BEGIN
    IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Marketing test evidence is immutable' USING ERRCODE='42501'; END IF;
    IF NEW.tenant_id IS DISTINCT FROM public.wimblo_current_tenant() THEN
     RAISE EXCEPTION 'Marketing test tenant mismatch' USING ERRCODE='42501';
    END IF;
    IF TG_TABLE_NAME='marketing_test_events' THEN
     SELECT r.* INTO simulation FROM public.marketing_test_runs r WHERE r.tenant_id=NEW.tenant_id AND r.run_id=NEW.run_id;
     IF NOT FOUND THEN RAISE EXCEPTION 'Missing simulation' USING ERRCODE='23514',CONSTRAINT='marketing_run_conflict'; END IF;
     IF NOT restoring AND simulation.actor_identity_id IS DISTINCT FROM actor THEN
      RAISE EXCEPTION 'Simulation actor mismatch' USING ERRCODE='42501';
     END IF;
     -- The adapter verifies the signed envelope. Retain only its canonical
     -- digest and enough immutable facts to verify the binding on restore.
     canonical_event:='{"at":"'||to_char(NEW.at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')||
       '","campaignId":"'||simulation.campaign_id||'","eventId":"'||NEW.event_id||
       '","kind":"simulation_completed","runId":"'||NEW.run_id||'","simulatedCount":'||simulation.simulated_count||
       ',"tenantId":"'||NEW.tenant_id||'","version":'||simulation.campaign_version||'}';
     IF NEW.payload_sha256 IS DISTINCT FROM encode(sha256(convert_to(canonical_event,'UTF8')),'hex') THEN
      RAISE EXCEPTION 'Simulation event does not match the recorded run' USING ERRCODE='23514',CONSTRAINT='marketing_run_conflict';
     END IF;
     RETURN NEW;
    END IF;

    IF TG_WHEN='AFTER' THEN
     IF NOT EXISTS(SELECT 1 FROM public.marketing_requests q WHERE q.tenant_id=NEW.tenant_id AND q.request_id=NEW.request_id
       AND q.actor_identity_id=NEW.actor_identity_id AND q.result=jsonb_build_object('requestId',NEW.request_id,
       'campaignId',NEW.campaign_id,'version',NEW.campaign_version,'runId',NEW.run_id,
       'simulatedCount',NEW.simulated_count,'sent',0,'replayed',false))
      OR NOT EXISTS(SELECT 1 FROM public.marketing_test_events e WHERE e.tenant_id=NEW.tenant_id AND e.run_id=NEW.run_id) THEN
      RAISE EXCEPTION 'Simulation requires its matching event and zero-send receipt' USING ERRCODE='23514',CONSTRAINT='marketing_run_conflict';
     END IF;
    ELSIF NOT restoring AND (actor IS DISTINCT FROM NEW.actor_identity_id
       OR coalesce(public.wimblo_crm_customization_role(actor),'') NOT IN ('owner','admin')
       OR NOT EXISTS(SELECT 1 FROM wimblo_platform.tenant_modules WHERE tenant_id=NEW.tenant_id AND module_key='marketing' AND state='enabled' FOR SHARE)) THEN
     RAISE EXCEPTION 'Simulation requires active administrator access' USING ERRCODE='42501';
    END IF;
    SELECT m.* INTO campaign FROM public.marketing_campaigns m WHERE m.tenant_id=NEW.tenant_id
     AND m.campaign_id=NEW.campaign_id AND m.version=NEW.campaign_version;
    IF campaign.status IS DISTINCT FROM 'approved' OR campaign.source_digest IS DISTINCT FROM NEW.source_digest
      OR campaign.recipient_count IS DISTINCT FROM NEW.simulated_count THEN
     RAISE EXCEPTION 'Simulation requires an exact approved snapshot' USING ERRCODE='23514',CONSTRAINT='marketing_run_conflict';
    END IF;
    -- A restored run is historical evidence. It cannot authorize any new action.
    IF restoring THEN RETURN NEW; END IF;
    IF TG_WHEN='BEFORE' AND EXISTS(SELECT 1 FROM public.marketing_test_runs r WHERE r.tenant_id=NEW.tenant_id
      AND r.campaign_id=NEW.campaign_id AND r.campaign_version=NEW.campaign_version) THEN
     RAISE EXCEPTION 'Campaign already simulated' USING ERRCODE='23514',CONSTRAINT='marketing_run_conflict';
    END IF;

    SELECT a.* INTO audience FROM public.marketing_audiences a WHERE a.tenant_id=NEW.tenant_id
     AND a.audience_id=campaign.audience_id ORDER BY a.version DESC LIMIT 1;
    IF audience.version IS DISTINCT FROM campaign.audience_version OR EXISTS(
      SELECT 1 FROM public.marketing_campaigns m WHERE m.tenant_id=NEW.tenant_id AND m.campaign_id=NEW.campaign_id
        AND m.version>NEW.campaign_version) OR EXISTS(
      SELECT 1 FROM public.marketing_templates t WHERE t.tenant_id=NEW.tenant_id AND t.template_id=campaign.template_id
        AND t.version>campaign.template_version) THEN
     RAISE EXCEPTION 'Simulation sources were superseded' USING ERRCODE='23514',CONSTRAINT='marketing_run_conflict';
    END IF;
    -- Recheck the complete approved set before insert and again at commit.
    scoped:=audience.tag IS NOT NULL OR audience.list_name IS NOT NULL;
    IF EXISTS(
     WITH eligible AS (
      SELECT p.party_id,p.display_name AS party_name,p.version AS party_version,c.contact_id,c.normalized_value AS email,
        c.version AS contact_version,d.version AS consent_version,CASE WHEN scoped THEN profile.version END AS profile_version
       FROM public.parties p JOIN public.contact_points c ON c.tenant_id=p.tenant_id AND c.party_id=p.party_id
       LEFT JOIN public.people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
       LEFT JOIN public.organizations org ON org.tenant_id=p.tenant_id AND org.party_id=p.party_id
       LEFT JOIN public.crm_party_profiles profile ON profile.tenant_id=p.tenant_id AND profile.party_id=p.party_id
       JOIN LATERAL (SELECT e.* FROM public.marketing_contact_events e WHERE e.tenant_id=c.tenant_id AND e.contact_id=c.contact_id
         ORDER BY e.version DESC LIMIT 1) d ON true
       WHERE p.tenant_id=NEW.tenant_id AND p.status='active' AND p.import_retired_at IS NULL
        AND ((p.party_type='organization' AND org.party_id IS NOT NULL) OR (p.party_type='person' AND NOT person.is_deceased))
        AND (audience.party_type='all' OR p.party_type=audience.party_type)
        AND (audience.tag IS NULL OR audience.tag=ANY(profile.tags))
        AND (audience.list_name IS NULL OR audience.list_name=ANY(profile.lists))
        AND c.type='email' AND c.is_primary AND c.status='active' AND c.import_retired_at IS NULL
        AND c.normalized_value ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
        AND c.normalized_value !~ U&'[[:cntrl:]\\0080-\\009F\\00AD\\061C\\180E\\200B-\\200F\\2028-\\202E\\2060-\\206F\\FEFF]'
        AND d.action='grant' AND d.contact_version=c.version AND d.party_id=p.party_id
     ), frozen AS (
      SELECT * FROM public.marketing_recipients WHERE tenant_id=NEW.tenant_id AND campaign_id=NEW.campaign_id AND campaign_version=NEW.campaign_version
     )
     SELECT 1 FROM eligible e FULL JOIN frozen f ON e.party_id=f.party_id
      WHERE (e.party_id,e.party_name,e.party_version,e.contact_id,e.email,e.contact_version,e.consent_version,e.profile_version)
       IS DISTINCT FROM (f.party_id,f.party_name,f.party_version,f.contact_id,f.email,f.contact_version,f.consent_version,f.profile_version)
    ) THEN
     RAISE EXCEPTION 'Simulation requires unchanged current eligible recipients'
       USING ERRCODE='23514',CONSTRAINT='marketing_run_conflict';
    END IF;
    RETURN NEW;
   END $fn$`,
  ...['marketing_test_runs','marketing_test_events'].flatMap(table=>[
   `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
   `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
   `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
   `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
   `CREATE TRIGGER marketing_guard BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_marketing_run_guard()`,
   `CREATE TRIGGER marketing_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_marketing_run_guard()`
  ]),
  `CREATE CONSTRAINT TRIGGER marketing_receipt AFTER INSERT ON marketing_test_runs DEFERRABLE INITIALLY DEFERRED
     FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_marketing_run_guard()`,
  `DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=62 AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`
 ]),
 ...membershipMigrations(migration),
 ...serviceMigrations(migration),
 ...paymentMigrations(migration),
 ...intelligenceMigrations(migration),
 ...fundraisingImportMigrations(migration),
 ...fundraisingReceiptMigrations(migration),...partyMergeMigrations(migration),...contactPermissionMigrations(migration),...paymentAfterPostingMigrations(migration),...paymentOfflineMigrations(migration),...eventTicketMigrations(migration),
  ...eventGiftMigrations(migration),
  ...serviceTargetMigrations(migration),
  ...platformMigrations(migration), ...membershipGraceMigrations(migration), ...onlineGivingMigrations(migration), ...accountingExportMigrations(migration),
  ...householdMigrations(migration), ...campaignSendMigrations(migration),
  ...importLimitMigrations(migration),
  ...eventRegistrationMigrations(migration),
  ...donorPortalMigrations(migration),
  ...automationMigrations(migration),
  ...customConnectionMigrations(migration),
  ...eventWaitlistCapacityMigrations(migration),
  ...grantSpendingMigrations(migration),
  ...functionControlMigrations(migration),
  ...opportunityGiftMigrations(migration),
  ...platformMemberMigrations(migration),
  ...volunteerApplicationMigrations(migration),
 ...paypalGivingMigrations(migration),
  ...ssoMigrations(migration),
  ...aiAssistantMigrations(migration),
  ...textingMigrations(migration),
  ...quickbooksMigrations(migration),
 ...publicApiMigrations(migration)
]);
export const SCHEMA_VERSION=MIGRATIONS[MIGRATIONS.length-1].version;

export function validateMigrations(list=MIGRATIONS){
 if(!Array.isArray(list)||!list.length)persistenceFail(PERSISTENCE_CODES.MIGRATION,'At least one migration is required.');
 const versions=new Set();
 list.forEach((entry,index)=>{
  if(!Number.isInteger(entry.version)||entry.version<1)persistenceFail(PERSISTENCE_CODES.MIGRATION,'Migration versions must be positive integers.');
  if(entry.version!==index+1)persistenceFail(PERSISTENCE_CODES.MIGRATION,`Migrations must be contiguous and ordered; found version ${entry.version} at position ${index+1}.`);
  if(versions.has(entry.version))persistenceFail(PERSISTENCE_CODES.MIGRATION,`Duplicate migration version ${entry.version}.`);
  versions.add(entry.version);
  if(typeof entry.name!=='string'||!entry.name.trim())persistenceFail(PERSISTENCE_CODES.MIGRATION,`Migration ${entry.version} has no name.`);
  if(!Array.isArray(entry.statements)||!entry.statements.length)persistenceFail(PERSISTENCE_CODES.MIGRATION,`Migration ${entry.version} has no statements.`);
  if(entry.statements.some(s=>typeof s!=='string'||!s.trim()))persistenceFail(PERSISTENCE_CODES.MIGRATION,`Migration ${entry.version} contains an empty statement.`);
  if(entry.down!==undefined||entry.rollback!==undefined)persistenceFail(PERSISTENCE_CODES.MIGRATION,`Migration ${entry.version} declares a reversal; migrations are forward-only.`);
  if(!/^[a-f0-9]{64}$/.test(entry.checksum||''))persistenceFail(PERSISTENCE_CODES.MIGRATION,`Migration ${entry.version} has no checksum.`);
 });
 return list;
}

/**
 * Compare the code's migrations against the rows already recorded in a
 * database. Returns the pending list, or throws — it never rewrites history.
 *
 * @param {Array<{version:number,name:string,checksum:string}>} applied
 */
export function planMigrations(applied=[],list=MIGRATIONS){
 validateMigrations(list);
 const rows=[...applied].sort((a,b)=>a.version-b.version);
 rows.forEach((row,index)=>{
  if(row.version!==index+1)persistenceFail(PERSISTENCE_CODES.MIGRATION,`The database records a non-contiguous migration history at version ${row.version}. Manual review is required; this software will not guess.`);
  const expected=list[index];
  if(!expected)persistenceFail(PERSISTENCE_CODES.MIGRATION,`The database is at schema version ${row.version}, ahead of this build's ${list.length}. Migrations are forward-only; deploy the matching build.`);
  if(row.checksum!==expected.checksum)persistenceFail(PERSISTENCE_CODES.MIGRATION,`Migration ${row.version} (${row.name}) was changed after it was applied. Applied checksum ${row.checksum}, source checksum ${expected.checksum}. Write a new forward migration instead of editing an applied one.`);
  if(row.name!==expected.name)persistenceFail(PERSISTENCE_CODES.MIGRATION,`Migration ${row.version} was renamed after it was applied.`);
 });
 return {currentVersion:rows.length,targetVersion:list.length,pending:list.slice(rows.length)};
}

export const MIGRATION_LOCK_TIMEOUT_SQL="SET LOCAL lock_timeout = '3s'";
const GLOBAL_FORCED_RLS_BACKFILLS=new Set([9,15]);
const migrationRequiresRlsBypass=entry=>GLOBAL_FORCED_RLS_BACKFILLS.has(entry.version)||entry.statements.some(statement=>/FORCE ROW LEVEL SECURITY|SECURITY DEFINER/.test(statement));

export async function assertMigrationOwnerCanBypassRls(session){
 const {rows:[role]}=await session.query('SELECT current_user AS name, rolsuper, rolbypassrls FROM pg_roles WHERE rolname=current_user');
 if(!role||(!role.rolsuper&&!role.rolbypassrls))persistenceFail(PERSISTENCE_CODES.MIGRATION,`The migration owner${role?.name?` "${role.name}"`:''} must be a superuser or hold BYPASSRLS before installing forced-RLS schema, running global backfills, or owning control-plane SECURITY DEFINER functions.`);
 return {role:role.name,superuser:Boolean(role.rolsuper),bypassRls:Boolean(role.rolbypassrls)};
}

/**
 * Apply pending migrations. Explicit by construction: a caller has to ask.
 * Each migration and its ledger row commit in one transaction, so a failure
 * part-way through a migration records nothing.
 */
export async function applyMigrations(session,{list=MIGRATIONS,dryRun=false}={}){
 if(!session||typeof session.query!=='function')persistenceFail(PERSISTENCE_CODES.MIGRATION,'A database session is required to migrate.');
 await session.query(MIGRATION_LEDGER_DDL);
 const {rows}=await session.query(`SELECT version, name, checksum FROM ${MIGRATION_LEDGER_TABLE} ORDER BY version`);
 const plan=planMigrations(rows,list);
 if(dryRun)return {...plan,applied:[],dryRun:true};
 const applied=[];
 for(const entry of plan.pending){
  if(migrationRequiresRlsBypass(entry))await assertMigrationOwnerCanBypassRls(session);
  await session.query('BEGIN');
  try{
   // First statement of every migration transaction: a DDL statement queued behind a long reader would otherwise
   // block every later query on that table. Fail fast instead; the transaction rolls back and can be retried.
   await session.query(MIGRATION_LOCK_TIMEOUT_SQL);
   for(const statement of entry.statements)await session.query(statement);
   await session.query(`INSERT INTO ${MIGRATION_LEDGER_TABLE}(version,name,checksum) VALUES($1,$2,$3)`,[entry.version,entry.name,entry.checksum]);
   await session.query('COMMIT');
  }catch(e){
   await session.query('ROLLBACK').catch(()=>{});
   persistenceFail(PERSISTENCE_CODES.MIGRATION,`Migration ${entry.version} (${entry.name}) failed and was rolled back: ${e.message}`,{pgCode:e.detail?.pgCode??e.code,constraint:e.detail?.constraint??e.constraint});
  }
  applied.push({version:entry.version,name:entry.name,checksum:entry.checksum});
 }
 return {...plan,applied,currentVersion:plan.targetVersion,dryRun:false};
}

export async function readSchemaVersion(session){
 const present=await session.query(`SELECT to_regclass('${MIGRATION_LEDGER_TABLE}') AS ledger`);
 if(!present.rows[0]?.ledger)persistenceFail(PERSISTENCE_CODES.MIGRATION,'This database has never been migrated. Run the explicit migration step; nothing migrates on connect.');
 const {rows}=await session.query(`SELECT version, name, checksum FROM ${MIGRATION_LEDGER_TABLE} ORDER BY version`);
 const plan=planMigrations(rows);
 if(plan.pending.length)persistenceFail(PERSISTENCE_CODES.MIGRATION,`This database is at schema version ${plan.currentVersion}; this build requires ${plan.targetVersion}. Run the explicit migration step before serving traffic.`);
 return plan.currentVersion;
}
