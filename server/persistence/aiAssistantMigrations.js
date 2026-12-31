// AI help (110): whether a workspace's owner turned it on, and a count of each use. No request or answer text is stored.
// To renumber: change VERSION here and the version-pinned tests.
import {driftCheck,repin} from './partyMergeMigrations.js';

const VERSION=110;
const TABLES=['ai_settings','ai_usage'];

const settings=`CREATE TABLE ai_settings(
  tenant_id uuid NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  monthly_limit integer NOT NULL CHECK (monthly_limit BETWEEN 1 AND 100000),
  notice_version integer CHECK (notice_version>=1),
  version integer NOT NULL DEFAULT 1 CHECK (version>=1),
  actor_identity_id uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(updated_at)),
  PRIMARY KEY (tenant_id),
  CHECK (NOT enabled OR notice_version IS NOT NULL),
  FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
 )`;

const usage=`CREATE TABLE ai_usage(
  tenant_id uuid NOT NULL,
  usage_id uuid NOT NULL,
  actor_identity_id uuid NOT NULL,
  feature text NOT NULL CHECK (feature IN ('thank_you','email','summary','next_steps','find','help')),
  status text NOT NULL CHECK (status IN ('started','done','refused','unusable','failed')),
  input_units integer NOT NULL DEFAULT 0 CHECK (input_units>=0),
  output_units integer NOT NULL DEFAULT 0 CHECK (output_units>=0),
  created_at timestamptz NOT NULL DEFAULT now() CHECK (isfinite(created_at)),
  finished_at timestamptz CHECK (isfinite(finished_at)),
  PRIMARY KEY (tenant_id,usage_id),
  FOREIGN KEY (tenant_id,actor_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
 )`;

const protect=table=>[
 `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
 `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
 `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`,
 `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`
];

export const aiAssistantMigrations=migration=>[
 migration(VERSION,'crm-ai-help',[
  driftCheck('AI help'),
  settings,usage,
  `CREATE INDEX ai_usage_month ON ai_usage(tenant_id,created_at)`,
  ...TABLES.flatMap(protect),
  repin(VERSION)
 ])
];
