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
     IF OLD.status <> 'posted' AND NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'A voided or refunded gift is terminal' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_gift_status_terminal';
     END IF;
     IF (NEW.tenant_id, NEW.gift_id) IS DISTINCT FROM (OLD.tenant_id, OLD.gift_id) THEN
      RAISE EXCEPTION 'A gift identity cannot change' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_gift_identity';
     END IF;
     IF (NEW.status, NEW.party_id, NEW.gift_date, NEW.amount_cents, NEW.currency, NEW.gift_type, NEW.payment_method,
         NEW.gift_kind, NEW.campaign_id, NEW.pledge_id, NEW.external_ref)
        IS DISTINCT FROM (OLD.status, OLD.party_id, OLD.gift_date, OLD.amount_cents, OLD.currency, OLD.gift_type, OLD.payment_method,
         OLD.gift_kind, OLD.campaign_id, OLD.pledge_id, OLD.external_ref)
        AND EXISTS (SELECT 1 FROM public.fundraising_receipts r WHERE r.tenant_id=OLD.tenant_id AND r.gift_id=OLD.gift_id AND r.status='issued') THEN
      RAISE EXCEPTION 'Void the issued receipt before changing gift facts' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_gift_receipt_guard';
     END IF;
     RETURN NEW;
    END
   $fn$`,
  `CREATE TRIGGER fundraising_gift_status_terminal BEFORE UPDATE ON fundraising_gifts FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_gift_status_terminal()`,
  // Lock the gift across allocation and receipt writes to serialize financial changes with issuance.
  // Historical terminal gifts may be inserted with their original allocations during a restore,
  // but an already complete terminal gift cannot gain another positive line or change an existing line.
  `CREATE FUNCTION wimblo_fundraising_allocation_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    DECLARE v_tenant uuid; v_gift uuid; v_status text;
    BEGIN
     IF TG_OP = 'UPDATE' AND (NEW.tenant_id, NEW.gift_id) IS DISTINCT FROM (OLD.tenant_id, OLD.gift_id) THEN
      RAISE EXCEPTION 'An allocation cannot move to another gift' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_allocation_guard';
     END IF;
     IF TG_OP = 'DELETE' THEN
      v_tenant := OLD.tenant_id; v_gift := OLD.gift_id;
     ELSE
      v_tenant := NEW.tenant_id; v_gift := NEW.gift_id;
     END IF;
     SELECT g.status INTO v_status FROM public.fundraising_gifts g WHERE g.tenant_id=v_tenant AND g.gift_id=v_gift FOR UPDATE;
     IF (TG_OP <> 'INSERT' AND v_status <> 'posted') OR EXISTS (
      SELECT 1 FROM public.fundraising_receipts r WHERE r.tenant_id=v_tenant AND r.gift_id=v_gift AND r.status='issued'
     ) THEN
      RAISE EXCEPTION 'Allocations of a terminal gift or issued receipt are frozen' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_allocation_guard';
     END IF;
     IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
     RETURN NEW;
    END
   $fn$`,
  `CREATE TRIGGER fundraising_allocation_guard BEFORE INSERT OR UPDATE OR DELETE ON fundraising_gift_allocations FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_allocation_guard()`,
  `CREATE FUNCTION wimblo_fundraising_receipt_source_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    DECLARE v_gift public.fundraising_gifts%ROWTYPE;
    BEGIN
     IF NEW.status = 'issued' THEN
      SELECT * INTO v_gift FROM public.fundraising_gifts g WHERE g.tenant_id=NEW.tenant_id AND g.gift_id=NEW.gift_id FOR UPDATE;
      -- Referenced gifts must exist; leave a missing/foreign gift to the tenant-safe foreign key.
      IF FOUND AND (v_gift.status <> 'posted' OR v_gift.gift_type = 'fee_payment' OR v_gift.party_id <> NEW.party_id
       OR NEW.issue_date < v_gift.gift_date OR NEW.monetary_cents <> CASE WHEN v_gift.gift_type = 'in_kind' THEN 0 ELSE v_gift.amount_cents END) THEN
       RAISE EXCEPTION 'An issued receipt must match its posted, eligible source gift' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_receipt_source_guard';
      END IF;
     END IF;
     RETURN NEW;
    END
   $fn$`,
  `CREATE TRIGGER fundraising_receipt_source_guard BEFORE INSERT OR UPDATE ON fundraising_receipts FOR EACH ROW EXECUTE FUNCTION wimblo_fundraising_receipt_source_guard()`,
  `CREATE FUNCTION wimblo_fundraising_receipt_frozen() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    BEGIN
     IF OLD.status = 'voided' AND NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'A voided receipt is terminal' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_receipt_frozen';
     END IF;
     IF (NEW.tenant_id, NEW.receipt_id, NEW.created_at, NEW.prepared_by_identity_id, NEW.reissue_reason)
        IS DISTINCT FROM (OLD.tenant_id, OLD.receipt_id, OLD.created_at, OLD.prepared_by_identity_id, OLD.reissue_reason) THEN
      RAISE EXCEPTION 'Receipt identity and preparation provenance are frozen' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_receipt_frozen';
     END IF;
     IF OLD.status = 'issued' AND (NEW.issue_date, NEW.issue_channel, NEW.printed, NEW.hand_signed, NEW.issued_by_identity_id)
        IS DISTINCT FROM (OLD.issue_date, OLD.issue_channel, OLD.printed, OLD.hand_signed, OLD.issued_by_identity_id) THEN
      RAISE EXCEPTION 'Receipt issuance provenance is frozen' USING ERRCODE = '23514', CONSTRAINT = 'fundraising_receipt_frozen';
     END IF;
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
 // Migration 23: durably claim an irreversibly confirmed object deletion before touching provider bytes.
 // The prior state remains in the ledger. A provider or commit failure leaves deletion_confirming for exact retry;
 // hold/retention must be resolved before the claim, and cannot be silently accepted once custody may be lost.
 migration(23,'object-deletion-durable-confirmation',[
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
  `CREATE TRIGGER object_deletion_confirmation_fence BEFORE UPDATE ON object_metadata FOR EACH ROW EXECUTE FUNCTION public.wimblo_object_deletion_fence()`
 ]),
 migration(24,'constituent-import-mappings',[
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
  `CREATE FUNCTION wimblo_crm_import_mapping_target() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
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
  `UPDATE crm_import_source_mappings SET party_subject_id=target_subject_id, person_target_id=target_subject_id`,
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
  `ALTER TABLE crm_import_source_mappings DROP CONSTRAINT crm_import_source_mappings_tenant_id_target_subject_id_fkey, DROP CONSTRAINT crm_import_source_mappings_tenant_id_target_subject_id_fkey1`
 ]),
 migration(25,'constituent-import-reversal',[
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
  `CREATE FUNCTION wimblo_crm_import_reversal_receipt() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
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
   LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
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
      ${['contact_points','leads','opportunities','fundraising_pledges','fundraising_gifts','fundraising_receipts'].map(table=>
        `OR EXISTS (SELECT 1 FROM ${table} WHERE tenant_id=requested_tenant AND party_id=requested_party)`).join('\n      ')}
      ${['crm_activities','crm_tasks','crm_notes','crm_attachment_links','crm_ownership_events'].map(table=>
        `OR EXISTS (SELECT 1 FROM ${table} d JOIN crm_subjects s USING (tenant_id,subject_id) WHERE d.tenant_id=requested_tenant AND s.party_id=requested_party)`).join('\n      ')}
     THEN
      RAISE EXCEPTION 'Import retirement refused: party has dependent records or ownership history' USING ERRCODE='23514';
     END IF;
    END
   $fn$`,
  `REVOKE ALL ON FUNCTION wimblo_crm_import_assert_party_reversible(uuid,uuid) FROM PUBLIC`,
  `CREATE FUNCTION wimblo_crm_import_retirement_immutable() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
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
  // The subtype is part of the same original record. Historical INSERTs during logical restore remain legal,
  // but runtime updates cannot rewrite a retired person's or organization's details.
  `CREATE FUNCTION wimblo_crm_import_retired_subtype_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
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
  `CREATE FUNCTION wimblo_crm_import_guard_party_reference() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $fn$
    DECLARE party_ids uuid[]; referenced_party uuid; retired_at timestamptz;
    BEGIN
     IF TG_TABLE_NAME='relationships' THEN
      IF TG_OP='UPDATE' AND (NEW.tenant_id,NEW.from_party_id,NEW.to_party_id) IS NOT DISTINCT FROM (OLD.tenant_id,OLD.from_party_id,OLD.to_party_id) THEN RETURN NEW; END IF;
      party_ids:=ARRAY[NEW.from_party_id,NEW.to_party_id];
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
  ...['contact_points','leads','opportunities','fundraising_pledges','fundraising_gifts','fundraising_receipts'].map(table=>
   `CREATE TRIGGER ${table}_import_retired_party_guard BEFORE INSERT OR UPDATE OF tenant_id,party_id ON ${table} FOR EACH ROW EXECUTE FUNCTION wimblo_crm_import_guard_party_reference()`),
  `CREATE TRIGGER relationships_import_retired_party_guard BEFORE INSERT OR UPDATE OF tenant_id,from_party_id,to_party_id ON relationships FOR EACH ROW EXECUTE FUNCTION wimblo_crm_import_guard_party_reference()`,
  `CREATE TRIGGER crm_subjects_import_retired_owner_guard BEFORE INSERT OR UPDATE OF tenant_id,party_id,owner_identity_id ON crm_subjects FOR EACH ROW EXECUTE FUNCTION wimblo_crm_import_guard_party_reference()`,
  ...['crm_activities','crm_tasks','crm_notes','crm_attachment_links','crm_ownership_events'].map(table=>
   `CREATE TRIGGER ${table}_import_retired_party_guard BEFORE INSERT OR UPDATE OF tenant_id,subject_id ON ${table} FOR EACH ROW EXECUTE FUNCTION wimblo_crm_import_guard_party_reference('subject')`),
  // A reviewed actor's active identity and owner/admin authority must remain current until transaction commit.
  // Runtime roles never gain direct access to the membership table.
  `CREATE FUNCTION wimblo_platform.can_reverse_import(requested_tenant uuid,requested_identity uuid) RETURNS boolean
   LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, wimblo_platform AS $fn$
    BEGIN
     IF requested_tenant IS DISTINCT FROM public.wimblo_current_tenant() THEN RETURN false; END IF;
     PERFORM 1 FROM wimblo_platform.memberships m JOIN wimblo_platform.global_identities i ON i.identity_id=m.identity_id
      WHERE m.tenant_id=requested_tenant AND m.identity_id=requested_identity
       AND i.status='active' AND m.status='active' AND m.role IN ('owner','admin') FOR SHARE OF m,i;
     RETURN FOUND;
    END
   $fn$`,
  `REVOKE ALL ON FUNCTION wimblo_platform.can_reverse_import(uuid,uuid) FROM PUBLIC`
 ])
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
const GLOBAL_FORCED_RLS_BACKFILLS=new Set([9,15,24]);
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
   persistenceFail(PERSISTENCE_CODES.MIGRATION,`Migration ${entry.version} (${entry.name}) failed and was rolled back: ${e.message}`);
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
