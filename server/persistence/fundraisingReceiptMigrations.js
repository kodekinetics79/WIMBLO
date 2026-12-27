// W03: receipt policy (78), giving statements (79), document files (80). Every migration here opens with the merge-inventory drift check and re-pins it to its own number.
export const driftCheck=area=>`DO $ddl$ BEGIN
    IF public.wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'Resolve schema drift before extending ${area}' USING ERRCODE='23514';
    END IF;
   END $ddl$`;
export const repin=version=>`DO $ddl$ DECLARE expected text:=public.wimblo_crm_merge_inventory_fingerprint(); BEGIN
    EXECUTE format('CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_inventory_ok() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS %L', 'SELECT (SELECT max(version) FROM public.wimblo_schema_migrations)=${version} AND public.wimblo_crm_merge_inventory_fingerprint()='||quote_literal(expected));
   END $ddl$`;
const tenantIsolation=table=>[
 `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
 `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
 `CREATE POLICY ${table}_tenant_isolation ON ${table} USING (tenant_id=public.wimblo_current_tenant()) WITH CHECK (tenant_id=public.wimblo_current_tenant())`,
 `CREATE TRIGGER crm_merge_write_gate BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_crm_merge_statement_guard()`
];
const appendOnly=table=>[
 `CREATE TRIGGER ${table}_append_only BEFORE UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_fundraising_append_only()`,
 `CREATE TRIGGER ${table}_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_fundraising_append_only()`
];
const eventTargets=types=>`ALTER TABLE fundraising_events DROP CONSTRAINT fundraising_events_target_type_check,
   ADD CONSTRAINT fundraising_events_target_type_check CHECK (target_type IN (${types.map(type=>`'${type}'`).join(',')}))`;
const referenceGuard=table=>`CREATE TRIGGER crm_merge_reference_guard BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_crm_merge_reference_guard()`;
// Adds one reference to a function defined by an earlier migration, and refuses to run if that function is not the expected one.
const patchFunction=(signature,before,after)=>`DO $ddl$ DECLARE original text:=pg_get_functiondef('${signature}'::regprocedure); updated text; BEGIN
    updated:=replace(original,$before$${before}$before$,$after$${after}$after$);
    IF original=updated THEN RAISE EXCEPTION 'Unexpected definition of ${signature.split('(')[0]}' USING ERRCODE='23514'; END IF;
    EXECUTE updated;
   END $ddl$`;
const member=column=>`FOREIGN KEY (tenant_id,${column}) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT`;

export const fundraisingReceiptMigrations=migration=>[
 migration(78,'fundraising-receipt-policy',[
  driftCheck('fundraising receipt policy'),
  `CREATE TABLE fundraising_receipt_policies(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    policy_version integer NOT NULL CHECK (policy_version>0),
    jurisdiction_code text NOT NULL CHECK (jurisdiction_code ~ '^[A-Z]{2}(-[A-Z0-9]{1,3})?$'),
    receipt_wording text NOT NULL CHECK (char_length(receipt_wording) BETWEEN 1 AND 4000),
    statement_wording text NOT NULL CHECK (char_length(statement_wording) BETWEEN 1 AND 4000),
    statement_title text NOT NULL CHECK (char_length(statement_title) BETWEEN 1 AND 120),
    include_receipted_gifts boolean NOT NULL,
    effective_from date NOT NULL,
    approval_reference text NOT NULL CHECK (char_length(approval_reference) BETWEEN 1 AND 200),
    approved_by_identity_id uuid NOT NULL,
    approved_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id,policy_version),
    FOREIGN KEY (tenant_id,approved_by_identity_id) REFERENCES wimblo_platform.memberships(tenant_id,identity_id) ON DELETE RESTRICT
   )`,
  ...tenantIsolation('fundraising_receipt_policies'),
  ...appendOnly('fundraising_receipt_policies'),
  eventTargets(['settings','campaign','designation','pledge','gift','receipt','receipt_policy']),
  // The database refuses to issue any receipt that is not bound to the policy in force today. A tenant restore runs as the
  // table owner and reloads receipts that were issued under earlier policies, or before policies existed.
  `CREATE FUNCTION public.wimblo_receipt_policy_required() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   DECLARE
    restoring boolean:=current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID));
    in_force integer;
   BEGIN
    IF restoring OR NEW.status<>'issued' THEN RETURN NEW; END IF;
    IF TG_OP='UPDATE' THEN
     IF OLD.status='issued' THEN RETURN NEW; END IF;
    END IF;
    SELECT policy_version INTO in_force FROM public.fundraising_receipt_policies
     WHERE tenant_id=NEW.tenant_id AND effective_from<=current_date ORDER BY policy_version DESC LIMIT 1;
    IF in_force IS NULL OR NEW.snapshot #>> '{policy,version}' IS DISTINCT FROM in_force::text THEN
     RAISE EXCEPTION 'A receipt can only be issued under the approved receipt policy in force' USING ERRCODE='23514', CONSTRAINT='receipt_policy_required';
    END IF;
    RETURN NEW;
   END $fn$`,
  ...['fundraising_receipts','fundraising_annual_receipts'].map(table=>`CREATE TRIGGER receipt_policy_required BEFORE INSERT OR UPDATE OF status ON ${table} FOR EACH ROW EXECUTE FUNCTION public.wimblo_receipt_policy_required()`),
  repin(78)
 ]),
 migration(79,'fundraising-giving-statements',[
  driftCheck('fundraising giving statements'),
  `CREATE TABLE fundraising_giving_statements(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    statement_id uuid NOT NULL,
    party_id uuid NOT NULL,
    basis text NOT NULL CHECK (basis IN ('calendar','fiscal')),
    year integer NOT NULL CHECK (year BETWEEN 1900 AND 9998),
    fiscal_start_month smallint NOT NULL CHECK (fiscal_start_month BETWEEN 1 AND 12),
    currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    policy_version integer NOT NULL,
    profile_version integer NOT NULL,
    snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot)='object' AND octet_length(snapshot::text)<=1048576),
    snapshot_sha256 char(64) NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
    gifts_sha256 char(64) NOT NULL CHECK (gifts_sha256 ~ '^[a-f0-9]{64}$'),
    cash_cents bigint NOT NULL CHECK (cash_cents>=0),
    gift_count integer NOT NULL CHECK (gift_count BETWEEN 1 AND 2000),
    status text NOT NULL DEFAULT 'issued' CHECK (status IN ('issued','voided')),
    request_id uuid NOT NULL,
    request_sha256 char(64) NOT NULL CHECK (request_sha256 ~ '^[a-f0-9]{64}$'),
    prior_statement_id uuid,
    issued_by_identity_id uuid NOT NULL,
    issued_at timestamptz NOT NULL,
    voided_by_identity_id uuid,
    voided_at timestamptz,
    void_reason_code text CHECK (void_reason_code IN ('gift_changed','recipient_error','wording_error','other')),
    void_note text CHECK (char_length(void_note) BETWEEN 1 AND 500),
    PRIMARY KEY (tenant_id,statement_id),
    UNIQUE (tenant_id,request_id),
    FOREIGN KEY (tenant_id,party_id) REFERENCES parties(tenant_id,party_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,policy_version) REFERENCES fundraising_receipt_policies(tenant_id,policy_version) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,profile_version) REFERENCES fundraising_receipt_profiles(tenant_id,profile_version) ON DELETE RESTRICT,
    -- Deferred: a tenant restore can reload a replacement before the statement it replaces.
    FOREIGN KEY (tenant_id,prior_statement_id) REFERENCES fundraising_giving_statements(tenant_id,statement_id) DEFERRABLE INITIALLY DEFERRED,
    ${member('issued_by_identity_id')},
    ${member('voided_by_identity_id')},
    CONSTRAINT fundraising_giving_statements_not_own_prior CHECK (prior_statement_id IS NULL OR prior_statement_id<>statement_id),
    CONSTRAINT fundraising_giving_statements_void_matches_status CHECK (
     (status='voided')=(voided_by_identity_id IS NOT NULL) AND (status='voided')=(voided_at IS NOT NULL) AND (status='voided')=(void_reason_code IS NOT NULL)
     AND (status='voided' OR void_note IS NULL))
   )`,
  `CREATE UNIQUE INDEX fundraising_giving_statements_one_issued ON fundraising_giving_statements(tenant_id,party_id,basis,year,currency) WHERE status='issued'`,
  `CREATE INDEX fundraising_giving_statements_party ON fundraising_giving_statements(tenant_id,party_id,issued_at DESC)`,
  `CREATE INDEX fundraising_giving_statements_recent ON fundraising_giving_statements(tenant_id,issued_at DESC,statement_id DESC)`,
  `CREATE TABLE fundraising_giving_statement_gifts(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    statement_id uuid NOT NULL,
    gift_id uuid NOT NULL,
    amount_cents bigint NOT NULL CHECK (amount_cents>0),
    currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    PRIMARY KEY (tenant_id,statement_id,gift_id),
    FOREIGN KEY (tenant_id,statement_id) REFERENCES fundraising_giving_statements(tenant_id,statement_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id,gift_id,currency) REFERENCES fundraising_gifts(tenant_id,gift_id,currency) ON DELETE RESTRICT
   )`,
  `CREATE INDEX fundraising_giving_statement_gifts_gift ON fundraising_giving_statement_gifts(tenant_id,gift_id)`,
  ...tenantIsolation('fundraising_giving_statements'),
  ...tenantIsolation('fundraising_giving_statement_gifts'),
  referenceGuard('fundraising_giving_statements'),
  referenceGuard('fundraising_giving_statement_gifts'),
  ...appendOnly('fundraising_giving_statement_gifts'),
  `CREATE TRIGGER fundraising_giving_statements_no_truncate BEFORE TRUNCATE ON fundraising_giving_statements FOR EACH STATEMENT EXECUTE FUNCTION public.wimblo_fundraising_append_only()`,
  // An issued statement is frozen: the only change ever allowed is issued to voided with the void facts.
  `CREATE FUNCTION public.wimblo_giving_statement_freeze() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   BEGIN
    IF TG_OP='UPDATE' THEN
     IF OLD.status='issued' AND NEW.status='voided'
       AND (to_jsonb(NEW)-ARRAY['status','voided_by_identity_id','voided_at','void_reason_code','void_note'])
         =(to_jsonb(OLD)-ARRAY['status','voided_by_identity_id','voided_at','void_reason_code','void_note']) THEN RETURN NEW; END IF;
    END IF;
    RAISE EXCEPTION 'An issued giving statement cannot change' USING ERRCODE='23514', CONSTRAINT='giving_statement_frozen';
   END $fn$`,
  `CREATE TRIGGER giving_statement_freeze BEFORE UPDATE OR DELETE ON fundraising_giving_statements FOR EACH ROW EXECUTE FUNCTION public.wimblo_giving_statement_freeze()`,
  `CREATE TRIGGER receipt_policy_required BEFORE INSERT ON fundraising_giving_statements FOR EACH ROW EXECUTE FUNCTION public.wimblo_receipt_policy_required()`,
  // A statement line names a posted gift of the statement's own donor, at its recorded amount. A restore reloads gifts
  // that were refunded or corrected after the statement was issued.
  `CREATE FUNCTION public.wimblo_giving_statement_gift_check() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   BEGIN
    IF current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN NEW; END IF;
    IF NOT EXISTS(SELECT 1 FROM public.fundraising_giving_statements s JOIN public.fundraising_gifts g ON g.tenant_id=s.tenant_id AND g.party_id=s.party_id
      WHERE s.tenant_id=NEW.tenant_id AND s.statement_id=NEW.statement_id AND s.status='issued' AND s.currency=NEW.currency
       AND g.gift_id=NEW.gift_id AND g.status='posted' AND g.gift_type<>'fee_payment' AND g.currency=NEW.currency AND g.amount_cents=NEW.amount_cents) THEN
     RAISE EXCEPTION 'A statement can only list a posted gift of its own donor at the recorded amount' USING ERRCODE='23514', CONSTRAINT='giving_statement_gift_mismatch';
    END IF;
    RETURN NEW;
   END $fn$`,
  `CREATE TRIGGER giving_statement_gift_check BEFORE INSERT ON fundraising_giving_statement_gifts FOR EACH ROW EXECUTE FUNCTION public.wimblo_giving_statement_gift_check()`,
  eventTargets(['settings','campaign','designation','pledge','gift','receipt','receipt_policy','statement']),
  // Merge behaviour of the new donor reference: merge review and import reversal refuse, restore validation checks it.
  patchFunction('public.wimblo_crm_merge_review(uuid,uuid)',`AND action='grant')`,
   `AND action='grant')
       OR EXISTS(SELECT 1 FROM public.fundraising_giving_statements WHERE tenant_id=public.wimblo_current_tenant() AND party_id IN(p_source,p_target))`),
  patchFunction('public.wimblo_crm_import_assert_party_reversible(uuid,uuid)',`OR EXISTS (SELECT 1 FROM fundraising_annual_receipts WHERE tenant_id=requested_tenant AND party_id=requested_party)`,
   `OR EXISTS (SELECT 1 FROM fundraising_annual_receipts WHERE tenant_id=requested_tenant AND party_id=requested_party)
      OR EXISTS (SELECT 1 FROM public.fundraising_giving_statements WHERE tenant_id=requested_tenant AND party_id=requested_party)`),
  patchFunction('public.wimblo_crm_merge_validate_restore()',`('fundraising_annual_receipts','party_id'),`,
   `('fundraising_annual_receipts','party_id'),('fundraising_giving_statements','party_id'),`),
  repin(79)
 ]),
 // The first PDF generated for an issued document. Later downloads return these bytes; they never change.
 // created_by is a member of the organization, not a CRM person, so no merge behaviour is involved.
 migration(80,'fundraising-document-files',[
  driftCheck('fundraising document files'),
  `CREATE TABLE fundraising_document_files(
    tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    document_kind text NOT NULL CHECK (document_kind IN ('receipt','annual_receipt','statement')),
    document_id uuid NOT NULL,
    snapshot_sha256 char(64) NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
    renderer_version text NOT NULL CHECK (char_length(renderer_version) BETWEEN 1 AND 64),
    content bytea NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 5242880),
    content_sha256 char(64) NOT NULL CHECK (content_sha256=encode(sha256(content),'hex')),
    size_bytes integer NOT NULL CHECK (size_bytes=octet_length(content)),
    created_by_identity_id uuid NOT NULL,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id,document_kind,document_id),
    ${member('created_by_identity_id')}
   )`,
  ...tenantIsolation('fundraising_document_files'),
  ...appendOnly('fundraising_document_files'),
  // A file can only be stored for an issued document and the snapshot it was rendered from. A tenant restore runs as the
  // table owner and reloads files of documents that were voided later.
  `CREATE FUNCTION public.wimblo_document_file_source() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
   BEGIN
    IF current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN NEW; END IF;
    IF (NEW.document_kind='receipt' AND EXISTS(SELECT 1 FROM public.fundraising_receipts
          WHERE tenant_id=NEW.tenant_id AND receipt_id=NEW.document_id AND status='issued' AND snapshot_sha256=NEW.snapshot_sha256))
     OR (NEW.document_kind='annual_receipt' AND EXISTS(SELECT 1 FROM public.fundraising_annual_receipts
          WHERE tenant_id=NEW.tenant_id AND annual_receipt_id=NEW.document_id AND status='issued' AND snapshot_sha256=NEW.snapshot_sha256))
     OR (NEW.document_kind='statement' AND EXISTS(SELECT 1 FROM public.fundraising_giving_statements
          WHERE tenant_id=NEW.tenant_id AND statement_id=NEW.document_id AND status='issued' AND snapshot_sha256=NEW.snapshot_sha256)) THEN
     RETURN NEW;
    END IF;
    RAISE EXCEPTION 'A document file needs its issued document' USING ERRCODE='23514', CONSTRAINT='document_file_source';
   END $fn$`,
  `CREATE TRIGGER document_file_source BEFORE INSERT ON fundraising_document_files FOR EACH ROW EXECUTE FUNCTION public.wimblo_document_file_source()`,
  repin(80)
 ])
];
