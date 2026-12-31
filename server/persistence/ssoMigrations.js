// Single sign-on (111): each workspace's OpenID Connect provider, the email domains it has proven it owns, which provider
// account is which member, and the short-lived state of a sign-in in progress. These are identity records, so they sit with
// memberships in the control plane and the application's tenant role cannot read them. A session made by single sign-on is
// tied to the one workspace whose provider vouched for it.
// To renumber: change VERSION here and the version-pinned tests.
import {driftCheck,repin} from './partyMergeMigrations.js';

const VERSION=111;
export const SSO_TABLES=Object.freeze(['sso_connections','sso_domains','sso_identity_links','sso_sign_ins','sso_challenges']);
const hex=column=>`char(64) NOT NULL CHECK (${column} ~ '^[a-f0-9]{64}$')`;

export const ssoMigrations=migration=>[
 migration(VERSION,'single-sign-on',[
  driftCheck('single sign-on'),
  `CREATE TABLE wimblo_platform.sso_connections(
    tenant_id uuid PRIMARY KEY REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    issuer text NOT NULL CHECK (issuer ~ '^https://[^[:space:]?#]+$' AND char_length(issuer)<=500),
    client_id text NOT NULL CHECK (char_length(client_id) BETWEEN 1 AND 500),
    client_secret_ciphertext text NOT NULL CHECK (client_secret_ciphertext LIKE 'v1.%'),
    enabled boolean NOT NULL DEFAULT false,
    required boolean NOT NULL DEFAULT false,
    version integer NOT NULL DEFAULT 1 CHECK (version>=1),
    tested_at timestamptz,
    updated_by uuid NOT NULL REFERENCES wimblo_platform.global_identities(identity_id) ON DELETE RESTRICT,
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (NOT required OR enabled)
   )`,
  `CREATE TABLE wimblo_platform.sso_domains(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    domain text NOT NULL CHECK (domain=lower(domain) AND char_length(domain) BETWEEN 4 AND 253 AND domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$'),
    verification_token text NOT NULL CHECK (char_length(verification_token) BETWEEN 20 AND 100),
    verified_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,domain)
   )`,
  // Several workspaces may claim a domain; only the one that proves it in DNS gets it.
  `CREATE UNIQUE INDEX sso_domains_verified ON wimblo_platform.sso_domains(domain) WHERE verified_at IS NOT NULL`,
  `CREATE TABLE wimblo_platform.sso_identity_links(
    tenant_id uuid NOT NULL,
    identity_id uuid NOT NULL,
    issuer text NOT NULL,
    subject text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 255),
    linked_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,identity_id),
    UNIQUE (tenant_id,issuer,subject),
    FOREIGN KEY (tenant_id,identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE CASCADE
   )`,
  `CREATE TABLE wimblo_platform.sso_sign_ins(
    state_hash ${hex('state_hash')} PRIMARY KEY,
    tenant_id uuid NOT NULL REFERENCES wimblo_platform.sso_connections(tenant_id) ON DELETE CASCADE,
    browser_hash ${hex('browser_hash')},
    secrets_ciphertext text NOT NULL,
    purpose text NOT NULL CHECK (purpose IN ('signin','test','confirm')),
    actor_identity_id uuid,
    connection_version integer NOT NULL CHECK (connection_version>=1),
    expires_at timestamptz NOT NULL,
    CHECK ((purpose='signin')=(actor_identity_id IS NULL))
   )`,
  `CREATE INDEX sso_sign_ins_expiry ON wimblo_platform.sso_sign_ins(expires_at)`,
  // The second step after single sign-on stays tied to the workspace that vouched for the person.
  `CREATE TABLE wimblo_platform.sso_challenges(
    challenge_hash ${hex('challenge_hash')} PRIMARY KEY,
    tenant_id uuid NOT NULL,
    identity_id uuid NOT NULL,
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    -- When the provider says the person signed in; NULL if it does not say.
    authenticated_at timestamptz,
    -- The code finishes a confirmation of the session already open, not a new sign-in.
    confirming boolean NOT NULL DEFAULT false,
    FOREIGN KEY (tenant_id,identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE CASCADE
   )`,
  ...SSO_TABLES.map(table=>`REVOKE ALL ON wimblo_platform.${table} FROM PUBLIC`),
  `ALTER TABLE wimblo_platform.opaque_sessions ADD COLUMN sso_tenant_id uuid CONSTRAINT opaque_sessions_sso_tenant CHECK (sso_tenant_id IS NULL OR sso_tenant_id=tenant_id)`,
  repin(VERSION)
 ])
];
