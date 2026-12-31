// QuickBooks Online sync (110). The accounting export ledger stays the one record of what has left Wimblo; these tables
// hold the connection, the account mapping, the donor-to-customer links and the delivery of each ledger entry.
// To renumber: change VERSION here and the version-pinned tests.
import {driftCheck,repin} from './partyMergeMigrations.js';

const VERSION=110;
const short=(column,max=100)=>`CHECK (char_length(${column}) BETWEEN 1 AND ${max})`;

// One row per organization. Tokens are encrypted by the application; a disconnected row keeps only the company it was
// connected to, so the mapping and the history still make sense.
const connections=`CREATE TABLE quickbooks_connections(
  tenant_id uuid PRIMARY KEY REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'disconnected' CHECK (status IN ('connected','reauthorize','disconnected')),
  realm_id text CHECK (realm_id ~ '^[0-9]{1,30}$'),
  company_name text ${short('company_name',200)},
  home_currency char(3) CHECK (home_currency ~ '^[A-Z]{3}$'),
  token_cipher text ${short('token_cipher',8000)},
  access_expires_at timestamptz,
  refresh_expires_at timestamptz,
  state_hash char(64) CHECK (state_hash ~ '^[a-f0-9]{64}$'),
  state_identity_id uuid,
  state_expires_at timestamptz,
  deposit_account_id text ${short('deposit_account_id',30)},
  deposit_account_name text ${short('deposit_account_name')},
  from_date date,
  sending_until timestamptz,
  connected_by_identity_id uuid,
  connected_at timestamptz,
  updated_at timestamptz NOT NULL,
  CHECK ((status='connected')=(token_cipher IS NOT NULL)),
  CHECK (status='disconnected' OR realm_id IS NOT NULL),
  FOREIGN KEY (tenant_id,state_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,connected_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
 )`;
const accountMaps=`CREATE TABLE quickbooks_account_maps(
  tenant_id uuid NOT NULL,
  realm_id text NOT NULL CHECK (realm_id ~ '^[0-9]{1,30}$'),
  designation_id uuid NOT NULL,
  account_id text NOT NULL ${short('account_id',30)},
  account_name text NOT NULL ${short('account_name')},
  PRIMARY KEY (tenant_id,realm_id,designation_id),
  FOREIGN KEY (tenant_id,designation_id) REFERENCES fundraising_designations(tenant_id,designation_id) ON DELETE RESTRICT
 )`;
// A QuickBooks customer belongs to one Wimblo record, so two donors are never booked to one customer.
const customers=`CREATE TABLE quickbooks_customers(
  tenant_id uuid NOT NULL,
  realm_id text NOT NULL CHECK (realm_id ~ '^[0-9]{1,30}$'),
  party_id uuid NOT NULL,
  customer_id text NOT NULL ${short('customer_id',30)},
  display_name text NOT NULL ${short('display_name',500)},
  PRIMARY KEY (tenant_id,realm_id,party_id),
  UNIQUE (tenant_id,realm_id,customer_id),
  FOREIGN KEY (tenant_id,party_id) REFERENCES parties(tenant_id,party_id) ON DELETE RESTRICT
 )`;
// Delivery of one ledger entry. 'sending' covers the moment between calling QuickBooks and recording its answer;
// 'rejected' means QuickBooks refused the last try, so it does not have the entry.
const postings=`CREATE TABLE quickbooks_postings(
  tenant_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  entry_number integer NOT NULL,
  realm_id text NOT NULL CHECK (realm_id ~ '^[0-9]{1,30}$'),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sending','posted','failed','manual')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts>=0),
  revision integer NOT NULL DEFAULT 0 CHECK (revision>=0),
  rejected boolean NOT NULL DEFAULT false,
  fund_account_id text ${short('fund_account_id',30)},
  deposit_account_id text ${short('deposit_account_id',30)},
  qbo_id text ${short('qbo_id',30)},
  error text ${short('error',600)},
  posted_at timestamptz,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id,batch_id,entry_number),
  CHECK ((status='posted')=(qbo_id IS NOT NULL)),
  FOREIGN KEY (tenant_id,batch_id,entry_number) REFERENCES accounting_export_entries(tenant_id,batch_id,entry_number) ON DELETE RESTRICT
 )`;
const protect=table=>[
 `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
 `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
 `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id=public.wimblo_current_tenant()) WITH CHECK (tenant_id=public.wimblo_current_tenant())`,
 `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`
];

export const quickbooksMigrations=migration=>[
 migration(VERSION,'crm-quickbooks',[
  driftCheck('QuickBooks sync'),
  connections,
  accountMaps,
  customers,
  postings,
  `CREATE INDEX quickbooks_postings_open ON quickbooks_postings(tenant_id,realm_id,status)`,
  ...['quickbooks_connections','quickbooks_account_maps','quickbooks_customers','quickbooks_postings'].flatMap(protect),
  `ALTER TABLE fundraising_events DROP CONSTRAINT fundraising_events_target_type_check,
   ADD CONSTRAINT fundraising_events_target_type_check CHECK (target_type IN ('settings','campaign','designation','pledge','gift','receipt','receipt_policy','statement','accounting_export','quickbooks'))`,
  repin(VERSION)
 ])
];
