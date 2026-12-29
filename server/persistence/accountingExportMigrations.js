// Accounting export (96): each export batch with the exact file it produced, and the entries that file carried. Both are
// append-only, so what has been sent to the accounting package is a permanent record and later changes to a gift are
// sent as new entries. No donor, person or organization is named here.
import {driftCheck,repin} from './partyMergeMigrations.js';

const accountCode=column=>`CHECK (char_length(${column}) BETWEEN 1 AND 100)`;
const batches=`CREATE TABLE accounting_export_batches(
  tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
  batch_id uuid NOT NULL,
  batch_number integer NOT NULL CHECK (batch_number>0),
  cash_account_code text NOT NULL ${accountCode('cash_account_code')},
  from_date date,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  gift_count integer NOT NULL CHECK (gift_count>0),
  entry_count integer NOT NULL CHECK (entry_count>0),
  total_cents bigint NOT NULL CHECK (total_cents>0),
  csv text NOT NULL CHECK (octet_length(csv) BETWEEN 1 AND 10485760),
  csv_sha256 char(64) NOT NULL CHECK (csv_sha256=encode(sha256(convert_to(csv,'UTF8')),'hex')),
  created_by_identity_id uuid NOT NULL,
  created_by_name text NOT NULL CHECK (char_length(created_by_name) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id,batch_id),
  UNIQUE (tenant_id,batch_number),
  FOREIGN KEY (tenant_id,created_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
 )`;
// amount_cents is what the entry adds to the fund's income: positive for a gift or its adjustment, negative for a reversal.
const entries=`CREATE TABLE accounting_export_entries(
  tenant_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  entry_number integer NOT NULL CHECK (entry_number>0),
  entry_type text NOT NULL CHECK (entry_type IN ('gift','reversal','adjustment')),
  gift_id uuid NOT NULL,
  designation_id uuid NOT NULL,
  gift_date date NOT NULL,
  entry_date date NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents<>0 AND (entry_type='reversal')=(amount_cents<0)),
  fund_account_code text NOT NULL ${accountCode('fund_account_code')},
  cash_account_code text NOT NULL ${accountCode('cash_account_code')},
  PRIMARY KEY (tenant_id,batch_id,entry_number),
  FOREIGN KEY (tenant_id,batch_id) REFERENCES accounting_export_batches(tenant_id,batch_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,gift_id) REFERENCES fundraising_gifts(tenant_id,gift_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,designation_id) REFERENCES fundraising_designations(tenant_id,designation_id) ON DELETE RESTRICT
 )`;
const protect=table=>[
 `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
 `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
 `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id=public.wimblo_current_tenant()) WITH CHECK (tenant_id=public.wimblo_current_tenant())`,
 `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`,
 `CREATE TRIGGER ${table}_append_only BEFORE UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_fundraising_append_only()`,
 `CREATE TRIGGER ${table}_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_fundraising_append_only()`
];

export const accountingExportMigrations=migration=>[
 migration(96,'crm-accounting-export',[
  driftCheck('accounting export'),
  batches,
  entries,
  // Every export asks what has already been sent for each gift.
  `CREATE INDEX accounting_export_entries_gift ON accounting_export_entries(tenant_id,gift_id)`,
  ...protect('accounting_export_batches'),
  ...protect('accounting_export_entries'),
  `ALTER TABLE fundraising_events DROP CONSTRAINT fundraising_events_target_type_check,
   ADD CONSTRAINT fundraising_events_target_type_check CHECK (target_type IN ('settings','campaign','designation','pledge','gift','receipt','receipt_policy','statement','accounting_export'))`,
  repin(96)
 ])
];
