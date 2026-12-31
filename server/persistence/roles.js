// Database role requirements for effective tenant isolation.
//
// This module exists because of something the verification run actually caught:
// row-level security policies are silently ineffective when the application
// connects as a PostgreSQL superuser, or as any role with BYPASSRLS. The
// policies are present, the migration succeeded, and every cross-tenant read
// still returns rows. Configuration that looks correct and does nothing is the
// worst possible outcome for a tenant-isolation control, so the boundary
// refuses to open on such a connection rather than trusting the policy text.
//
// Deployment shape this enforces:
//   * migrations and grants run as the owner (an administrative role);
//   * the application connects as a separate NOSUPERUSER, NOBYPASSRLS role that
//     owns nothing and holds only SELECT/INSERT/UPDATE/DELETE on the tenant
//     tables and SELECT on the migration ledger;
//   * every tenant table has ROW LEVEL SECURITY enabled AND forced.

import {PERSISTENCE_CODES,persistenceFail} from './contract.js';
import {MIGRATION_LEDGER_TABLE} from './migrations.js';

export const TENANT_TABLES=Object.freeze([
 'tenants','records','users','settings','audit_entries','gift_ledger','gift_allocations','object_metadata',
 'parties','people','organizations','contact_points','relationships','party_events'
 ,'sales_products','pipelines','pipeline_stages','leads','opportunities','opportunity_stage_events','sales_quote_drafts','sales_team_targets'
 ,'crm_subjects','crm_activities','crm_tasks','crm_task_events','crm_notes','crm_note_revisions','crm_attachment_links','crm_ownership_events'
 ,'crm_saved_reports','crm_import_batches','crm_import_source_mappings','crm_import_reversals'
 ,'crm_documents','crm_document_scans','crm_document_revisions'
 ,'fundraising_settings','fundraising_receipt_profiles','fundraising_receipt_policies','fundraising_receipt_counters','fundraising_campaigns','fundraising_designations'
 ,'fundraising_pledges','fundraising_gifts','fundraising_gift_adjustments','fundraising_gift_allocations','fundraising_receipts','fundraising_events','fundraising_gift_imports','fundraising_recognition_events'
 ,'grant_applications','grant_documents','grant_evidence_files','grant_milestones','grant_gift_links','grant_events','grant_expenditures','grant_outcomes','grant_outcome_results'
 ,'fundraising_annual_receipts','fundraising_annual_receipt_gifts','fundraising_fiscal_assignments'
 ,'fundraising_giving_statements','fundraising_giving_statement_gifts','fundraising_document_files'
 ,'accounting_export_batches','accounting_export_entries'
 ,'quickbooks_connections','quickbooks_account_maps','quickbooks_customers','quickbooks_postings'
 ,'opportunity_gift_links'
 ,'event_sessions','event_ticket_types','event_registrations','event_activities','event_requests','event_helper_access','event_follow_ups','event_sponsorships','event_sponsorship_actions','event_registration_credits','event_gift_links'
 ,'volunteer_opportunities','volunteer_shifts','volunteer_signups','volunteer_activities','volunteer_requests','volunteer_hour_events','volunteer_self_access','volunteer_reminder_rules','volunteer_reminder_preferences'
 ,'volunteer_application_pages','volunteer_applications'
 ,'ai_settings','ai_usage'
 ,'marketing_requests','marketing_contact_events','marketing_audiences','marketing_templates','marketing_campaigns','marketing_recipients','marketing_test_runs','marketing_test_events','marketing_sends','marketing_deliveries'
 ,'sms_settings','sms_consent_events','sms_campaigns','sms_messages'
 ,'membership_requests','membership_plans','membership_terms','membership_access_events','membership_renewal_requests','membership_dues'
 ,'service_requests','service_queues','service_cases','service_case_tasks'
 ,'payment_requests','payment_intents','payment_events','payment_settlements','payment_postings','payment_source_events','payment_offline_events'
 ,'giving_accounts','giving_paypal_apps','giving_pages','online_monthly_gifts','online_donations','online_donation_events'
 ,'event_public_pages','event_online_registrations','event_online_events'
 ,'donor_portals','donor_sign_ins','donor_sessions','donor_portal_events'
 ,'crm_automation_rules','crm_automation_tasks'
 ,'intelligence_requests','intelligence_policy_events'
 ,'crm_party_merges','crm_report_schedules'
 ,'crm_field_definitions','crm_party_profiles','crm_directory_views'
 ,'crm_connections','crm_notices','party_contact_holds','crm_households','crm_household_members'
 ,'crm_api_keys','crm_api_requests','crm_webhooks','crm_webhook_deliveries'
]);
// The tenant role may read these but never write them. `tenants` carries the lifecycle (status, retention,
// scheduled deletion) and residency of the tenant itself; a role that serves tenant traffic must not be able to
// reopen a closed tenant or cancel its own scheduled deletion. The owner (bootstrap, migrations) and the
// SECURITY DEFINER lifecycle functions are the only writers.
export const TENANT_READ_ONLY_TABLES=Object.freeze(['tenants','crm_party_merges']);
// object_metadata rows are written by the tenant role (new revisions, provider bookkeeping) but the columns that
// decide whether bytes may be deleted are not: legal hold, retention date and lifecycle state change only through
// the owner-controlled wimblo_platform.object_lifecycle_update function (migration 20). The tenant role also holds no DELETE on the table: removing a held row defeats the hold
// as completely as updating it. Every column of object_metadata is classified exactly once (a test enforces it).
export const OBJECT_METADATA_PROTECTED_COLUMNS=Object.freeze(['legal_hold','retain_until','state']);
export const OBJECT_METADATA_TENANT_UPDATABLE_COLUMNS=Object.freeze([
 'object_key','provider','bucket','namespace','region','residency_profile','custody','content_type','size_bytes','sha256',
 'ciphertext_sha256','encryption_algorithm','encryption_key_id','provider_version','created_at','state_changed_at','deleted_at'
]);
const VOLUNTEER_TABLES=['volunteer_opportunities','volunteer_shifts','volunteer_signups','volunteer_activities','volunteer_requests','volunteer_hour_events','volunteer_self_access','volunteer_reminder_rules','volunteer_reminder_preferences'];
const APPLICATION_TABLES=['volunteer_application_pages','volunteer_applications','ai_settings','ai_usage'];
const INTELLIGENCE_TABLES=['intelligence_requests','intelligence_policy_events'];
const PAYMENT_TABLES=['payment_requests','payment_intents','payment_events','payment_settlements','payment_postings','payment_source_events','payment_offline_events'];
const ONLINE_GIVING_TABLES=['giving_accounts','giving_paypal_apps','giving_pages','online_monthly_gifts','online_donations','online_donation_events'];
const REGISTRATION_TABLES=['event_public_pages','event_online_registrations','event_online_events'];
const DONOR_TABLES=['donor_portals','donor_sign_ins','donor_sessions','donor_portal_events'];
const AUTOMATION_TABLES=['crm_automation_rules','crm_automation_tasks'];
const SERVICE_TABLES=['service_requests','service_queues','service_cases','service_case_tasks'];
const MEMBERSHIP_TABLES=['membership_requests','membership_plans','membership_terms','membership_access_events','membership_renewal_requests','membership_dues'];
const MARKETING_TABLES=['marketing_requests','marketing_contact_events','marketing_audiences','marketing_templates','marketing_campaigns','marketing_recipients','marketing_test_runs','marketing_test_events','marketing_sends'];
const EVENT_TABLES=['event_sessions','event_ticket_types','event_registrations','event_activities','event_requests','event_helper_access','event_follow_ups','event_sponsorships','event_sponsorship_actions','event_registration_credits','event_gift_links'];
const PROTECTED_TABLE_GRANTS=Object.freeze([...APPLICATION_TABLES,...EVENT_TABLES,...VOLUNTEER_TABLES,...MARKETING_TABLES,...MEMBERSHIP_TABLES,...SERVICE_TABLES,...PAYMENT_TABLES,...ONLINE_GIVING_TABLES,...REGISTRATION_TABLES,...DONOR_TABLES,...AUTOMATION_TABLES,...INTELLIGENCE_TABLES,'sales_products','crm_notices','crm_report_schedules','crm_party_merges','tenants','wimblo_platform.sensitive_audit','object_metadata']);
const APPEND_ONLY_TENANT_TABLES=Object.freeze(['grant_evidence_files','fundraising_recognition_events','fundraising_gift_imports','sales_team_targets','sales_quote_drafts','crm_import_reversals','crm_field_definitions','crm_document_scans','crm_document_revisions','party_events','opportunity_stage_events','crm_activities','crm_task_events','crm_note_revisions','crm_attachment_links','crm_ownership_events','fundraising_events','fundraising_receipt_profiles','fundraising_receipt_policies','grant_events','grant_expenditures','grant_outcomes','grant_outcome_results','fundraising_annual_receipt_gifts','fundraising_giving_statement_gifts','fundraising_gift_adjustments','fundraising_document_files','party_contact_holds','accounting_export_batches','accounting_export_entries','opportunity_gift_links','sms_consent_events','sms_campaigns']);
const MUTABLE_NO_DELETE_TENANT_TABLES=Object.freeze(['crm_api_keys','crm_webhooks','quickbooks_connections','quickbooks_postings','sms_settings','sms_messages','marketing_deliveries','crm_households','crm_household_members','crm_connections','crm_party_profiles','crm_directory_views','crm_documents','crm_subjects','crm_tasks','crm_notes','crm_saved_reports','crm_import_batches','crm_import_source_mappings',
 'fundraising_settings','fundraising_receipt_counters','fundraising_campaigns','fundraising_designations','fundraising_pledges','fundraising_gifts','fundraising_receipts',
 'grant_applications','grant_documents','grant_milestones','grant_gift_links','fundraising_annual_receipts','fundraising_fiscal_assignments','fundraising_giving_statements']);
// fundraising_gift_allocations keeps full CRUD on purpose: a gift correction replaces its allocation lines.
// fundraising_events and fundraising_receipt_profiles are append-only (SELECT, INSERT) and also guarded by triggers.
// Annual employee receipts: fundraising_annual_receipt_gifts is append-only (also trigger-guarded); fundraising_annual_receipts is mutable but never deleted (void instead).
// Grants: grant_events is append-only; the other four grants tables are mutable but never deleted (archive, unlink, close instead).
export const TENANT_FOUNDATION_TABLES=Object.freeze([
 'wimblo_platform.tenant_modules',
 'wimblo_platform.module_events',
 'wimblo_platform.durable_jobs',
 'wimblo_platform.durable_job_attempts',
 'wimblo_platform.dead_letter_jobs'
]);
const CONTROL_CRUD_TABLES=Object.freeze([
 'wimblo_platform.global_identities',
 'wimblo_platform.memberships',
 'wimblo_platform.invitations',
 'wimblo_platform.opaque_sessions',
 'wimblo_platform.mfa_settings',
 'wimblo_platform.mfa_recovery_codes',
 'wimblo_platform.mfa_challenges',
 'wimblo_platform.module_catalog',
 'wimblo_platform.sso_connections',
 'wimblo_platform.sso_domains',
 'wimblo_platform.sso_identity_links',
 'wimblo_platform.sso_sign_ins',
 'wimblo_platform.sso_challenges'
]);
const CORE_ROLES='wimblo_platform.core_roles';
const CORE_TEAMS='wimblo_platform.core_teams';
const CORE_TEAM_MEMBERS='wimblo_platform.core_team_members';
export const CONTROL_PLANE_TABLES=Object.freeze([...CONTROL_CRUD_TABLES,CORE_TEAMS,CORE_TEAM_MEMBERS,CORE_ROLES]);
const CONTROL_PLANE_SEQUENCE='wimblo_platform.control_audit_audit_id_seq';
const CONTROL_PLANE_FUNCTIONS=Object.freeze(['wimblo_platform.platform_workspace_members(uuid,uuid,text)','wimblo_platform.platform_member_action(uuid,text,uuid,uuid,text,text)','wimblo_platform.function_controls(uuid)','wimblo_platform.platform_set_function_control(uuid,uuid,text,text,text)','wimblo_platform.tenant_state(uuid)','wimblo_platform.runnable_tenant_ids()','wimblo_platform.dead_letter_count()','wimblo_platform.lock_first_owner_workspace(uuid)','wimblo_platform.platform_workspaces(uuid)','wimblo_platform.platform_set_workspace_status(uuid,uuid,integer,text,text)']);
// The old merge pair (without _v2) stays granted for this release, because the previous version's startup check requires it.
// That check also refuses the _v2 pair, so going back means running the previous version's migrate step as well.
const TENANT_SECURITY_DEFINER_FUNCTIONS=Object.freeze(['public.wimblo_crm_donor_portal(text)','public.wimblo_crm_event_page(text)','public.wimblo_crm_volunteer_page(text)','public.wimblo_crm_giving_page(text)','public.wimblo_crm_giving_page_account(text)','public.wimblo_crm_giving_page_paypal(text)','public.wimblo_crm_giving_account_tenant(text,text)','public.wimblo_crm_import_payment_dependency(uuid)','public.wimblo_crm_payment_status(text,uuid[],text[])','public.wimblo_crm_membership_assigned_version(uuid,uuid)','public.wimblo_crm_event_helper_version(uuid)','public.wimblo_sales_teams()','wimblo_platform.can_reverse_import(uuid,uuid)','wimblo_platform.workspace_operator_actions()','public.wimblo_crm_connection_enabled()','public.wimblo_crm_manager_granted(uuid,integer,text)','public.wimblo_crm_customization_role(uuid)','public.wimblo_crm_api_key_stamp(uuid)','public.wimblo_crm_schedule_role(uuid)','public.wimblo_crm_merge_authorize(uuid,boolean)','public.wimblo_crm_merge_review(uuid,uuid)','public.wimblo_crm_merge_commit(uuid,jsonb,text,text,text,text)','public.wimblo_crm_merge_review_v2(uuid,uuid)','public.wimblo_crm_merge_commit_v2(uuid,jsonb,text,text,text,text)','wimblo_platform.active_membership(uuid,uuid)','wimblo_platform.append_sensitive_audit(uuid,text,text,text,jsonb)','wimblo_platform.membership_role(uuid,uuid)','wimblo_platform.object_lifecycle_update(uuid,text,integer,text,text,boolean,date,timestamptz)']);
export const SENSITIVE_AUDIT_TABLES=Object.freeze(['wimblo_platform.sensitive_audit']);
export const TENANT_RUNTIME_FUNCTIONS=Object.freeze(['public.wimblo_crm_donor_party(text)','public.wimblo_crm_donor_email()','public.wimblo_crm_donor_proof(uuid,text)','public.wimblo_crm_event_online_seats(uuid,uuid,uuid)','public.wimblo_crm_event_paid_online(uuid,uuid)','public.wimblo_crm_event_gift_in_use(uuid)','public.wimblo_crm_party_group(uuid)','public.wimblo_crm_held_parties()','public.wimblo_crm_giving_match(uuid,text,date,bigint)','public.wimblo_crm_sms_block(text,uuid,uuid)','public.wimblo_crm_unsubscribe_proof(uuid)','public.wimblo_crm_same_person(uuid,uuid)','public.wimblo_crm_import_assert_party_reversible(uuid,uuid)','public.wimblo_current_tenant()','public.wimblo_crm_write_gate()','public.wimblo_crm_payment_due(text,uuid,text)',
 'public.wimblo_crm_workspace_today()',...TENANT_SECURITY_DEFINER_FUNCTIONS]);
const SECURITY_DEFINER_FUNCTIONS=Object.freeze(['public.wimblo_crm_payment_dues_chronology()','public.wimblo_crm_queue_notice()','public.wimblo_crm_webhook_emit()',...CONTROL_PLANE_FUNCTIONS,...TENANT_SECURITY_DEFINER_FUNCTIONS]);
// Operators are granted with the owner login only; the web role reads that list and manages operator sessions.
const PLATFORM_OPERATORS='wimblo_platform.platform_operators';
const OPERATOR_SESSIONS='wimblo_platform.operator_sessions';
const FUNCTION_CONTROLS='wimblo_platform.tenant_function_controls';
const TENANT_FORBIDDEN_CONTROL_TABLES=Object.freeze([...CONTROL_PLANE_TABLES,'wimblo_platform.control_audit',PLATFORM_OPERATORS,OPERATOR_SESSIONS,FUNCTION_CONTROLS]);

const identifier=name=>{
 if(typeof name!=='string'||!/^[a-z_][a-z0-9_]{0,62}$/.test(name))persistenceFail(PERSISTENCE_CODES.INVALID,'A role name must be a simple lower-case identifier.');
 return name;
};

/** SQL an administrator runs once, after migrating, to grant the application role. */
export function applicationRoleGrants(role){
 const name=identifier(role);
 return [
  `GRANT USAGE ON SCHEMA public TO ${name}`,
  `GRANT USAGE ON SCHEMA wimblo_platform TO ${name}`,
  ...TENANT_TABLES.filter(table=>!APPEND_ONLY_TENANT_TABLES.includes(table)&&!MUTABLE_NO_DELETE_TENANT_TABLES.includes(table)&&!PROTECTED_TABLE_GRANTS.includes(table)).map(table=>`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO ${name}`),
  // REVOKE first so re-running grants against a role provisioned by an earlier release removes the broader grant.
  `REVOKE ALL PRIVILEGES ON tenants FROM ${name}`,
  `GRANT SELECT ON tenants TO ${name}`,
  ...[...APPLICATION_TABLES,...EVENT_TABLES,...VOLUNTEER_TABLES,...MARKETING_TABLES,...MEMBERSHIP_TABLES,...SERVICE_TABLES,...PAYMENT_TABLES,...ONLINE_GIVING_TABLES,...REGISTRATION_TABLES,...DONOR_TABLES,...AUTOMATION_TABLES,...INTELLIGENCE_TABLES].flatMap(table=>[`REVOKE ALL PRIVILEGES ON ${table} FROM ${name}`,`GRANT SELECT, INSERT ON ${table} TO ${name}`]),
  `GRANT UPDATE (status, version, closed_at) ON volunteer_opportunities TO ${name}`,
  `GRANT UPDATE (status, version, cancelled_at, cancellation_reason) ON volunteer_signups TO ${name}`,
  `GRANT UPDATE (status, public_slug, daily_limit, version, actor_identity_id, updated_at) ON volunteer_application_pages TO ${name}`,
  `GRANT UPDATE (status, first_name, last_name, email, phone, message, party_id, decided_by_identity_id, decided_at) ON volunteer_applications TO ${name}`,
  `GRANT UPDATE (enabled, monthly_limit, notice_version, version, actor_identity_id, updated_at) ON ai_settings TO ${name}`,
  `GRANT UPDATE (status, input_units, output_units, finished_at) ON ai_usage TO ${name}`,
  `GRANT UPDATE (status, version) ON event_sessions TO ${name}`,
  `GRANT UPDATE (status, version, checked_in_at, cancelled_at, cancel_reason) ON event_registrations TO ${name}`,
  `GRANT UPDATE (title, designation_id, minimum_minor, maximum_minor, daily_limit, status, version, actor_identity_id, updated_at) ON giving_pages TO ${name}`,
  `GRANT UPDATE (session_id, provider_reference, status) ON online_donations TO ${name}`,
  `GRANT UPDATE (client_id, client_secret_sealed, webhook_id, version, actor_identity_id, updated_at) ON giving_paypal_apps TO ${name}`,
  `GRANT UPDATE (status, daily_limit, version, actor_identity_id, updated_at) ON event_public_pages TO ${name}`,
  `GRANT UPDATE (status, session_id, provider_reference, registration_id, refunded_minor, disputed, dismissed) ON event_online_registrations TO ${name}`,
  `GRANT UPDATE (subscription_id, state, state_at, version) ON online_monthly_gifts TO ${name}`,
  `GRANT UPDATE (status, version, actor_identity_id, updated_at) ON donor_portals TO ${name}`,
  `GRANT UPDATE (used_at) ON donor_sign_ins TO ${name}`,
  `GRANT UPDATE (ended_at) ON donor_sessions TO ${name}`,
  `GRANT UPDATE (enabled, assignee_identity_id, minimum_cents, days_before, version, actor_identity_id, enabled_at, updated_at) ON crm_automation_rules TO ${name}`,
  `REVOKE ALL PRIVILEGES ON grant_evidence_files FROM ${name}`,
  `REVOKE ALL PRIVILEGES ON opportunity_gift_links FROM ${name}`,
  `REVOKE ALL PRIVILEGES ON fundraising_recognition_events FROM ${name}`,
  `REVOKE ALL PRIVILEGES ON fundraising_gift_imports FROM ${name}`,
  `REVOKE ALL PRIVILEGES ON sales_team_targets FROM ${name}`,
  `REVOKE ALL PRIVILEGES ON sales_products FROM ${name}`,
  `GRANT SELECT, INSERT ON sales_products TO ${name}`,
  `GRANT UPDATE (name, unit_price_cents, status, version, updated_at) ON sales_products TO ${name}`,
  `REVOKE ALL PRIVILEGES ON crm_notices FROM ${name}`,
  `GRANT SELECT ON crm_notices TO ${name}`,
  `GRANT UPDATE (status, attempts, next_at, version) ON crm_notices TO ${name}`,
  `REVOKE ALL PRIVILEGES ON crm_report_schedules FROM ${name}`,
  `GRANT SELECT, INSERT ON crm_report_schedules TO ${name}`,
  `GRANT UPDATE (status, result, work_scope, completed_at, updated_at, version) ON crm_report_schedules TO ${name}`,
  `REVOKE ALL PRIVILEGES ON crm_party_merges FROM ${name}`,
  `GRANT SELECT ON crm_party_merges TO ${name}`,
  `REVOKE ALL PRIVILEGES ON object_metadata FROM ${name}`,
  `GRANT SELECT, INSERT ON object_metadata TO ${name}`,
  `GRANT UPDATE (${OBJECT_METADATA_TENANT_UPDATABLE_COLUMNS.join(', ')}) ON object_metadata TO ${name}`,
  `REVOKE ALL PRIVILEGES ON fundraising_gift_adjustments FROM ${name}`,
  ...APPEND_ONLY_TENANT_TABLES.map(table=>`GRANT SELECT, INSERT ON ${table} TO ${name}`),
  ...MUTABLE_NO_DELETE_TENANT_TABLES.map(table=>`GRANT SELECT, INSERT, UPDATE ON ${table} TO ${name}`),
  ...TENANT_FOUNDATION_TABLES.filter(table=>table!=='wimblo_platform.sensitive_audit').map(table=>`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO ${name}`),
  `REVOKE ALL PRIVILEGES ON ${SENSITIVE_AUDIT_TABLES[0]} FROM ${name}`,
  `GRANT SELECT ON ${SENSITIVE_AUDIT_TABLES[0]} TO ${name}`,
  ...TENANT_RUNTIME_FUNCTIONS.map(signature=>`GRANT EXECUTE ON FUNCTION ${signature} TO ${name}`),
  `GRANT SELECT ON ${MIGRATION_LEDGER_TABLE} TO ${name}`
 ];
}

/** Prove global and tenant-bound definer functions are owned by a role that can cross forced RLS deliberately. */
export async function assertSecurityDefinerOwnersBypassRls(session){
 if(!session||typeof session.query!=='function')persistenceFail(PERSISTENCE_CODES.ISOLATION,'A database session is required to inspect SECURITY DEFINER ownership.');
 const {rows}=await session.query(
  `SELECT required.signature,p.prosecdef,owner.rolname AS owner_name,owner.rolsuper,owner.rolbypassrls
   FROM unnest($1::text[]) AS required(signature)
   LEFT JOIN pg_proc p ON p.oid=to_regprocedure(required.signature)
   LEFT JOIN pg_roles owner ON owner.oid=p.proowner`,[SECURITY_DEFINER_FUNCTIONS]);
 const bySignature=new Map(rows.map(row=>[row.signature,row]));
 const unsafe=SECURITY_DEFINER_FUNCTIONS.filter(signature=>{
  const functionRole=bySignature.get(signature);
  return !functionRole?.prosecdef||(!functionRole.rolsuper&&!functionRole.rolbypassrls);
 });
 if(unsafe.length)persistenceFail(PERSISTENCE_CODES.ISOLATION,`Required SECURITY DEFINER functions are missing or owned by roles that cannot bypass forced row-level security: ${unsafe.join(', ')}.`);
 return {functions:SECURITY_DEFINER_FUNCTIONS.length,ownersBypassRls:true};
}

/** SQL an administrator runs once for a control-plane connection role. */
export function controlPlaneRoleGrants(role){
 const name=identifier(role);
 return [
  `GRANT USAGE ON SCHEMA public TO ${name}`,
  `GRANT USAGE ON SCHEMA wimblo_platform TO ${name}`,
  ...TENANT_TABLES.map(table=>`REVOKE ALL PRIVILEGES ON ${table} FROM ${name}`),
  ...TENANT_FOUNDATION_TABLES.map(table=>`REVOKE ALL PRIVILEGES ON ${table} FROM ${name}`),
  ...CONTROL_CRUD_TABLES.map(table=>`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO ${name}`),
  `REVOKE ALL PRIVILEGES ON ${CORE_TEAMS}, ${CORE_TEAM_MEMBERS} FROM ${name}`,
  `REVOKE ALL PRIVILEGES ON ${CORE_ROLES} FROM ${name}`,
  `GRANT SELECT, INSERT, UPDATE ON ${CORE_ROLES} TO ${name}`,
  `GRANT SELECT, INSERT, UPDATE ON ${CORE_TEAMS} TO ${name}`,
  `GRANT SELECT, INSERT, DELETE ON ${CORE_TEAM_MEMBERS} TO ${name}`,
  `GRANT SELECT, INSERT ON wimblo_platform.control_audit TO ${name}`,
  `REVOKE ALL PRIVILEGES ON ${SENSITIVE_AUDIT_TABLES[0]} FROM ${name}`,
  `GRANT USAGE, SELECT ON SEQUENCE wimblo_platform.control_audit_audit_id_seq TO ${name}`,
  `GRANT EXECUTE ON FUNCTION wimblo_platform.tenant_state(uuid) TO ${name}`,
  `GRANT EXECUTE ON FUNCTION wimblo_platform.runnable_tenant_ids() TO ${name}`,
  `GRANT EXECUTE ON FUNCTION wimblo_platform.dead_letter_count() TO ${name}`,
  `GRANT EXECUTE ON FUNCTION wimblo_platform.lock_first_owner_workspace(uuid) TO ${name}`,
  `REVOKE ALL PRIVILEGES ON ${PLATFORM_OPERATORS}, ${OPERATOR_SESSIONS} FROM ${name}`,
  `GRANT SELECT ON ${PLATFORM_OPERATORS} TO ${name}`,
  `GRANT SELECT, INSERT, UPDATE ON ${OPERATOR_SESSIONS} TO ${name}`,
  `REVOKE ALL PRIVILEGES ON ${FUNCTION_CONTROLS} FROM ${name}`,
  `GRANT EXECUTE ON FUNCTION wimblo_platform.function_controls(uuid) TO ${name}`,
  `GRANT EXECUTE ON FUNCTION wimblo_platform.platform_set_function_control(uuid,uuid,text,text,text) TO ${name}`,
  `GRANT EXECUTE ON FUNCTION wimblo_platform.platform_workspaces(uuid) TO ${name}`,
  `GRANT EXECUTE ON FUNCTION wimblo_platform.platform_set_workspace_status(uuid,uuid,integer,text,text) TO ${name}`,
  `GRANT EXECUTE ON FUNCTION wimblo_platform.platform_workspace_members(uuid,uuid,text) TO ${name}`,
  `GRANT EXECUTE ON FUNCTION wimblo_platform.platform_member_action(uuid,text,uuid,uuid,text,text) TO ${name}`,
  `GRANT SELECT ON ${MIGRATION_LEDGER_TABLE} TO ${name}`
 ];
}

/**
 * Prove that THIS connection is a non-bypassing control-plane role with no
 * inherited access to tenant business tables.
 */
export async function assertControlPlaneRole(session){
 if(!session||typeof session.query!=='function')persistenceFail(PERSISTENCE_CODES.ISOLATION,'A database session is required to inspect the control-plane role.');
 const {rows:[role]}=await session.query('SELECT current_user AS name, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
 if(!role)persistenceFail(PERSISTENCE_CODES.ISOLATION,'The connected control-plane role could not be inspected.');
 if(role.rolsuper)persistenceFail(PERSISTENCE_CODES.ISOLATION,`The control plane is connected as superuser "${role.name}". Use a dedicated NOSUPERUSER control-plane role.`);
 if(role.rolbypassrls)persistenceFail(PERSISTENCE_CODES.ISOLATION,`The control-plane role "${role.name}" holds BYPASSRLS. Remove it before serving traffic.`);

 const {rows:[schema]}=await session.query(`SELECT has_schema_privilege(current_user, 'wimblo_platform', 'USAGE') AS usable`);
 if(!schema?.usable)persistenceFail(PERSISTENCE_CODES.ISOLATION,`The control-plane role "${role.name}" cannot use the wimblo_platform schema.`);

 const {rows:platform}=await session.query(
  `SELECT table_schema || '.' || table_name AS table_name,
          has_table_privilege(current_user, quote_ident(table_schema) || '.' || quote_ident(table_name), 'SELECT') AS can_select,
          has_table_privilege(current_user, quote_ident(table_schema) || '.' || quote_ident(table_name), 'INSERT') AS can_insert,
          has_table_privilege(current_user, quote_ident(table_schema) || '.' || quote_ident(table_name), 'UPDATE') AS can_update,
          has_table_privilege(current_user, quote_ident(table_schema) || '.' || quote_ident(table_name), 'DELETE') AS can_delete,
          has_any_column_privilege(current_user, quote_ident(table_schema) || '.' || quote_ident(table_name), 'UPDATE') AS any_update,
          (has_table_privilege(current_user, quote_ident(table_schema) || '.' || quote_ident(table_name), 'TRUNCATE,TRIGGER,MAINTAIN') OR
           has_any_column_privilege(current_user, quote_ident(table_schema) || '.' || quote_ident(table_name), 'REFERENCES')) AS administrative
   FROM information_schema.tables
   WHERE table_schema = 'wimblo_platform' AND table_name = ANY($1)`,
  [CONTROL_PLANE_TABLES.map(table=>table.split('.')[1])]);
 const access=new Map(platform.map(row=>[row.table_name,row]));
 const missing=CONTROL_PLANE_TABLES.filter(table=>{
  const row=access.get(table);
  if(!row||!row.can_select||!row.can_insert)return true;
  if(table===CORE_TEAMS||table===CORE_ROLES)return !row.can_update||row.can_delete||row.administrative;
  if(table===CORE_TEAM_MEMBERS)return row.can_update||row.any_update||!row.can_delete||row.administrative;
  return !row.can_update||!row.can_delete;
 });
 if(missing.length)persistenceFail(PERSISTENCE_CODES.ISOLATION,`The control-plane role "${role.name}" lacks required least-privilege access to: ${missing.join(', ')}.`);

 const {rows:business}=await session.query(
  `SELECT table_schema || '.' || table_name AS table_name,
          (has_table_privilege(current_user, quote_ident(table_schema) || '.' || quote_ident(table_name), 'SELECT')
           OR has_table_privilege(current_user, quote_ident(table_schema) || '.' || quote_ident(table_name), 'INSERT')
           OR has_table_privilege(current_user, quote_ident(table_schema) || '.' || quote_ident(table_name), 'UPDATE')
           OR has_table_privilege(current_user, quote_ident(table_schema) || '.' || quote_ident(table_name), 'DELETE')) AS has_business_access
   FROM information_schema.tables
   WHERE (table_schema = current_schema() AND table_name = ANY($1))
      OR (table_schema = 'wimblo_platform' AND table_name = ANY($2))`,[TENANT_TABLES,TENANT_FOUNDATION_TABLES.map(table=>table.split('.')[1])]);
 const exposed=business.filter(row=>row.has_business_access).map(row=>row.table_name);
 if(exposed.length)persistenceFail(PERSISTENCE_CODES.ISOLATION,`The control-plane role "${role.name}" can access tenant business tables: ${exposed.join(', ')}.`);
 const {rows:[operators]}=await session.query(
  `/*role:operator-grant*/ SELECT has_any_column_privilege(current_user,$1,'INSERT,UPDATE') OR has_table_privilege(current_user,$1,'DELETE') AS writable`,[PLATFORM_OPERATORS]);
 if(operators?.writable)persistenceFail(PERSISTENCE_CODES.ISOLATION,`The control-plane role "${role.name}" can change ${PLATFORM_OPERATORS}; only the owner login may grant operators.`);
 const {rows:[sequence]}=await session.query(`SELECT has_sequence_privilege(current_user,$1,'USAGE,SELECT') AS usable`,[CONTROL_PLANE_SEQUENCE]);
 if(!sequence?.usable)persistenceFail(PERSISTENCE_CODES.ISOLATION,`The control-plane role "${role.name}" cannot use the required control audit sequence.`);
 const {rows:functions}=await session.query(`SELECT signature,has_function_privilege(current_user,signature,'EXECUTE') AS executable FROM unnest($1::text[]) AS required(signature)`,[CONTROL_PLANE_FUNCTIONS]);
 const executable=new Map(functions.map(item=>[item.signature,item.executable])),missingFunctions=CONTROL_PLANE_FUNCTIONS.filter(signature=>!executable.get(signature));
 if(missingFunctions.length)persistenceFail(PERSISTENCE_CODES.ISOLATION,`The control-plane role "${role.name}" cannot execute required runtime functions: ${missingFunctions.join(', ')}.`);
 const {rows:[audit]}=await session.query(
  `/*role:audit-grant*/ SELECT has_any_column_privilege(current_user,$1,'UPDATE') OR has_table_privilege(current_user,$1,'DELETE') AS rewritable`,['wimblo_platform.control_audit']);
 if(audit?.rewritable)persistenceFail(PERSISTENCE_CODES.ISOLATION,`The control-plane role "${role.name}" can rewrite wimblo_platform.control_audit; it may only add to it.`);
 await assertNoUnprotectedReach(session,{who:`The control-plane role "${role.name}"`,relations:[...CONTROL_PLANE_TABLES,'wimblo_platform.control_audit',PLATFORM_OPERATORS,OPERATOR_SESSIONS],functions:CONTROL_PLANE_FUNCTIONS});
 return {role:role.name,superuser:false,bypassRls:false,platformTables:CONTROL_PLANE_TABLES.length,businessTables:0,sequences:1,functions:CONTROL_PLANE_FUNCTIONS.length};
}

// The checks above cover the tables this build knows about. This covers what is actually in the database: a view
// (it reads with its owner's rights), a table nobody listed, a definer function, or a role to SET ROLE into.
// Lists what the role may read, write or run and refuses anything else, so a new table, function or role membership is
// closed until it is added to a list here. It also refuses what gets round row-level security or the lists: ownership,
// TRUNCATE-class rights and role attributes. Grants inside pg_catalog are not read.
// Row-level security on the listed tables is checked separately.
async function assertNoUnprotectedReach(session,{who,relations,functions}){
 const {rows}=await session.query(
  `/*role:unprotected-reach*/
   WITH open_schemas AS (
    SELECT oid,nspname FROM pg_namespace
     WHERE nspname NOT IN ('pg_catalog','information_schema') AND nspname !~ '^pg_(toast|temp)'
       AND has_schema_privilege(current_user,oid,'USAGE'))
   SELECT format('relation %s.%s',n.nspname,c.relname) AS problem
     FROM pg_class c JOIN open_schemas n ON n.oid=c.relnamespace
    WHERE c.relkind IN ('r','p','v','m','f')
      AND NOT coalesce(c.oid = ANY(SELECT to_regclass(s) FROM unnest($1::text[]) AS listed(s)),false)
      AND NOT EXISTS(SELECT 1 FROM pg_depend d WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e')
      AND (has_any_column_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE') OR has_table_privilege(current_user,c.oid,'DELETE,TRUNCATE'))
   UNION ALL
   SELECT format('function %s.%s(%s)',n.nspname,p.proname,oidvectortypes(p.proargtypes))
     FROM pg_proc p JOIN open_schemas n ON n.oid=p.pronamespace
    WHERE p.prosecdef AND has_function_privilege(current_user,p.oid,'EXECUTE')
      AND NOT coalesce(p.oid = ANY(SELECT to_regprocedure(s) FROM unnest($2::text[]) AS listed(s)),false)
      AND NOT EXISTS(SELECT 1 FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e')
   UNION ALL
   SELECT format('membership in role %s',r.rolname) FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid
    WHERE m.member=(SELECT oid FROM pg_roles WHERE rolname=current_user)
   UNION ALL
   SELECT format('TRUNCATE, TRIGGER, REFERENCES or MAINTAIN on %s.%s',n.nspname,c.relname)
     FROM pg_class c JOIN open_schemas n ON n.oid=c.relnamespace
    WHERE c.relkind IN ('r','p','v','m','f')
      AND NOT EXISTS(SELECT 1 FROM pg_depend d WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e')
      AND (has_table_privilege(current_user,c.oid,'TRUNCATE,TRIGGER,MAINTAIN') OR has_any_column_privilege(current_user,c.oid,'REFERENCES'))
   UNION ALL
   SELECT format('owns relation %s.%s',n.nspname,c.relname) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE c.relowner=(SELECT oid FROM pg_roles WHERE rolname=current_user) AND n.nspname !~ '^pg_(toast|temp)'
   UNION ALL
   SELECT format('owns function %s.%s',n.nspname,p.proname) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE p.proowner=(SELECT oid FROM pg_roles WHERE rolname=current_user)
   UNION ALL
   SELECT format('owns schema %s',nspname) FROM pg_namespace
    WHERE nspowner=(SELECT oid FROM pg_roles WHERE rolname=current_user) AND nspname !~ '^pg_(toast|temp)'
   UNION ALL
   SELECT format('CREATE on schema %s',nspname) FROM open_schemas WHERE has_schema_privilege(current_user,oid,'CREATE')
   UNION ALL
   SELECT 'CREATEROLE, CREATEDB or REPLICATION' FROM pg_roles WHERE rolname=current_user AND (rolcreaterole OR rolcreatedb OR rolreplication)`,
  [[...relations,MIGRATION_LEDGER_TABLE],[...functions]]);
 if(rows.length)persistenceFail(PERSISTENCE_CODES.ISOLATION,`${who} can reach more than it should: ${rows.map(row=>row.problem).join(', ')}.`);
}

const TENANT_POLICY_EXPRESSIONS=['(tenant_id = wimblo_current_tenant())','(tenant_id = public.wimblo_current_tenant())'];

/**
 * Prove tenant isolation is actually in force for THIS connection.
 * Throws with the exact reason when it is not.
 */
export async function assertRowLevelSecurityEffective(session){
 const {rows:[role]}=await session.query('SELECT current_user AS name, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
 if(!role)persistenceFail(PERSISTENCE_CODES.ISOLATION,'The connected role could not be inspected; tenant isolation cannot be confirmed.');
 if(role.rolsuper)persistenceFail(PERSISTENCE_CODES.ISOLATION,`The application is connected as superuser "${role.name}". Superusers bypass row-level security, so tenant isolation policies would be present but ineffective. Connect as a NOSUPERUSER application role.`);
 if(role.rolbypassrls)persistenceFail(PERSISTENCE_CODES.ISOLATION,`The application role "${role.name}" holds BYPASSRLS, which defeats tenant isolation. Remove BYPASSRLS from the application role.`);
 // Tables are matched by (schema, name): the business tables live in the connection's schema, the foundation
 // tables the tenant role also has CRUD on live in wimblo_platform. A policy must exist AND constrain by the
 // tenant scope function, otherwise "enabled and forced" would still pass for a USING (true) policy.
 // Permissive policies are OR-ed, so every one of them must be exactly the tenant expression in each clause it has
 // (USING filters reads, WITH CHECK admits writes); one loose policy opens the table. Matching the function name
 // alone would accept "... OR true". Restrictive policies only narrow. The public. form is how PostgreSQL prints
 // the expression when public is not on the search path.
 const tenantPlatformTables=[...TENANT_FOUNDATION_TABLES,...SENSITIVE_AUDIT_TABLES];
 const platformNames=tenantPlatformTables.map(table=>table.split('.')[1]);
 const {rows}=await session.query(
  `/*role:rls-tables*/ SELECT n.nspname, c.relname, c.relrowsecurity, c.relforcerowsecurity,
          (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid AND pg_get_expr(p.polqual, p.polrelid) LIKE '%wimblo_current_tenant()%')::int AS isolating_policies,
          (SELECT string_agg(p.polname, ' ' ORDER BY p.polname) FROM pg_policy p WHERE p.polrelid = c.oid AND p.polpermissive
             AND NOT (coalesce(pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid), '') = ANY($3)
              AND coalesce(pg_get_expr(p.polwithcheck, p.polrelid), pg_get_expr(p.polqual, p.polrelid), '') = ANY($3))) AS open_policies
   FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE (n.nspname = current_schema() AND c.relname = ANY($1))
      OR (n.nspname = 'wimblo_platform' AND c.relname = ANY($2))`,[[...TENANT_TABLES],platformNames,TENANT_POLICY_EXPRESSIONS]);
 const found=new Map(rows.map(r=>[r.nspname==='wimblo_platform'?`wimblo_platform.${r.relname}`:r.relname,r]));
 const problems=[...TENANT_TABLES,...tenantPlatformTables].map(table=>{
  const row=found.get(table);
  if(!row)return `${table} (missing)`;
  if(!row.relrowsecurity)return `${table} (row-level security disabled)`;
  if(!row.relforcerowsecurity)return `${table} (row-level security not forced for the owner)`;
  if(row.open_policies)return `${table} (permissive policy without the tenant function: ${row.open_policies})`;
  if(!(Number(row.isolating_policies)>=1))return `${table} (no tenant-isolating policy)`;
  return null;
 }).filter(Boolean);
 if(problems.length)persistenceFail(PERSISTENCE_CODES.ISOLATION,`Tenant isolation is not in force: ${problems.join(', ')}.`);
 // Least privilege on the two tables whose columns decide tenant lifecycle and evidence retention.
 const probes=[
  ...[...MARKETING_TABLES,...MEMBERSHIP_TABLES,...SERVICE_TABLES,...PAYMENT_TABLES,...INTELLIGENCE_TABLES,'giving_accounts','online_donation_events','event_online_events','donor_portal_events','crm_automation_tasks'].map(target=>({target,privilege:'UPDATE'})),
  ...['tenant_id','rule'].map(column_name=>({target:'crm_automation_rules',column_name,privilege:'UPDATE'})),
  {target:'ai_settings',column_name:'tenant_id',privilege:'UPDATE'},
  ...['tenant_id','usage_id','actor_identity_id','feature','created_at'].map(column_name=>({target:'ai_usage',column_name,privilege:'UPDATE'})),
  ...['tenant_id','created_at'].map(column_name=>({target:'volunteer_application_pages',column_name,privilege:'UPDATE'})),
  ...['tenant_id','application_id','created_at','consented_at'].map(column_name=>({target:'volunteer_applications',column_name,privilege:'UPDATE'})),
  ...['tenant_id','event_id','public_slug','created_at'].map(column_name=>({target:'event_public_pages',column_name,privilege:'UPDATE'})),
  ...['tenant_id','online_id','event_id','ticket_type_id','name','email','amount_minor','currency','held_until','request_key','provider_account_id','created_at'].map(column_name=>({target:'event_online_registrations',column_name,privilege:'UPDATE'})),
  ...['tenant_id','public_slug','created_at'].map(column_name=>({target:'donor_portals',column_name,privilege:'UPDATE'})),
  ...['tenant_id','link_id','email','token_sha256','created_at','expires_at'].map(column_name=>({target:'donor_sign_ins',column_name,privilege:'UPDATE'})),
  ...['tenant_id','session_id','link_id','email','token_sha256','created_at','expires_at'].map(column_name=>({target:'donor_sessions',column_name,privilege:'UPDATE'})),
  ...['tenant_id','provider','provider_account_id'].map(column_name=>({target:'giving_paypal_apps',column_name,privilege:'UPDATE'})),
  ...['tenant_id','page_id','public_slug','currency','created_at'].map(column_name=>({target:'giving_pages',column_name,privilege:'UPDATE'})),
  ...['tenant_id','donation_id','page_id','provider','provider_account_id','donor_name','donor_email','amount_minor','currency','reserved_at','monthly_id','reported_by','reported_id','reported_method'].map(column_name=>({target:'online_donations',column_name,privilege:'UPDATE'})),
  ...['tenant_id','monthly_id','page_id','provider','provider_account_id','donor_name','donor_email','amount_minor','currency','started_at'].map(column_name=>({target:'online_monthly_gifts',column_name,privilege:'UPDATE'})),
  ...['volunteer_shifts','volunteer_activities','volunteer_requests','volunteer_hour_events','volunteer_self_access','volunteer_reminder_rules','volunteer_reminder_preferences'].map(target=>({target,privilege:'UPDATE'})),
  ...['tenant_id','opportunity_id','name','description','location','created_by_identity_id','created_at'].map(column_name=>({target:'volunteer_opportunities',column_name,privilege:'UPDATE'})),
  ...['tenant_id','opportunity_id','shift_id','signup_id','party_id','queue_number','created_by_identity_id','created_at'].map(column_name=>({target:'volunteer_signups',column_name,privilege:'UPDATE'})),
  ...[...APPLICATION_TABLES,...EVENT_TABLES,...VOLUNTEER_TABLES,...MARKETING_TABLES,...MEMBERSHIP_TABLES,...SERVICE_TABLES,...PAYMENT_TABLES,...ONLINE_GIVING_TABLES,...REGISTRATION_TABLES,...DONOR_TABLES,...AUTOMATION_TABLES,...INTELLIGENCE_TABLES].flatMap(target=>['DELETE','TRUNCATE'].map(privilege=>({target,privilege}))),
  ...['event_ticket_types','event_activities','event_requests','event_helper_access','event_follow_ups','event_sponsorships','event_sponsorship_actions','event_registration_credits','event_gift_links'].map(target=>({target,privilege:'UPDATE'})),
  ...['tenant_id','event_id','name','location','starts_at','ends_at','capacity','created_by_identity_id','created_at'].map(column_name=>({target:'event_sessions',column_name,privilege:'UPDATE'})),
  ...['tenant_id','event_id','registration_id','ticket_type_id','party_id','queue_number','created_at'].map(column_name=>({target:'event_registrations',column_name,privilege:'UPDATE'})),
  ...['UPDATE','DELETE','TRUNCATE'].flatMap(privilege=>['grant_evidence_files','opportunity_gift_links'].map(target=>({target,privilege}))),
  ...['UPDATE','DELETE','TRUNCATE'].map(privilege=>({target:'fundraising_recognition_events',privilege})),
  ...['UPDATE','DELETE','TRUNCATE'].map(privilege=>({target:'fundraising_gift_imports',privilege})),
  ...['UPDATE','DELETE','TRUNCATE'].map(privilege=>({target:'sales_team_targets',privilege})),
  ...['UPDATE','DELETE','TRUNCATE'].map(privilege=>({target:'party_contact_holds',privilege})),
  ...['UPDATE','DELETE','TRUNCATE'].map(privilege=>({target:'crm_import_reversals',privilege})),
  ...['DELETE','TRUNCATE'].map(privilege=>({target:'crm_connections',privilege})),
  ...['DELETE','TRUNCATE'].flatMap(privilege=>['crm_api_keys','crm_webhooks'].map(target=>({target,privilege}))),
  ...['INSERT','DELETE','TRUNCATE'].map(privilege=>({target:'crm_notices',privilege})),
  ...['tenant_id','event_id','credential_id','party_id','occurred_at'].map(column_name=>({target:'crm_notices',column_name,privilege:'UPDATE'})),
  ...['DELETE','TRUNCATE'].map(privilege=>({target:'crm_report_schedules',privilege})),
  ...['tenant_id','schedule_id','report_id','report_version','owner_identity_id','due_at','created_at','series_id','series_index','series_count','frequency'].map(column_name=>({target:'crm_report_schedules',column_name,privilege:'UPDATE'})),
  ...['crm_field_definitions','crm_party_profiles','crm_directory_views','crm_households','crm_household_members','marketing_deliveries','sms_settings','sms_messages','sms_consent_events','sms_campaigns'].flatMap(target=>['DELETE','TRUNCATE'].map(privilege=>({target,privilege}))),
  {target:'crm_field_definitions',privilege:'UPDATE'},
  ...TENANT_READ_ONLY_TABLES.flatMap(target=>['INSERT','UPDATE','DELETE','TRUNCATE'].map(privilege=>({target,privilege}))),
  ...['DELETE','TRUNCATE'].map(privilege=>({target:'object_metadata',privilege})),
  ...['INSERT','UPDATE','DELETE','TRUNCATE'].map(privilege=>({target:'wimblo_platform.sensitive_audit',privilege})),
  ...OBJECT_METADATA_PROTECTED_COLUMNS.map(column_name=>({target:'object_metadata',column_name,privilege:'UPDATE'}))
 ];
 const {rows:privileges}=await session.query(
  `/*role:protected-privileges*/ SELECT p.target, p.column_name, p.privilege,
          CASE WHEN p.column_name IS NOT NULL THEN has_column_privilege(current_user, to_regclass(p.target), p.column_name, p.privilege)
               WHEN p.privilege IN ('INSERT','UPDATE') THEN has_any_column_privilege(current_user, to_regclass(p.target), p.privilege)
               ELSE has_table_privilege(current_user, to_regclass(p.target), p.privilege) END AS granted
   FROM jsonb_to_recordset($1::jsonb) AS p(target text, column_name text, privilege text)`,[JSON.stringify(probes)]);
 const writable=privileges.filter(item=>item.granted===true).map(item=>item.column_name?`${item.target}.${item.column_name} ${item.privilege}`:`${item.target} ${item.privilege}`);
 if(writable.length)persistenceFail(PERSISTENCE_CODES.ISOLATION,`The application role "${role.name}" can change tenant lifecycle or retention evidence it must only read: ${writable.join(', ')}.`);
 const {rows:controlTables}=await session.query(
  `SELECT object_name,
          (has_table_privilege(current_user,object_name,'SELECT')
           OR has_table_privilege(current_user,object_name,'INSERT')
           OR has_table_privilege(current_user,object_name,'UPDATE')
           OR has_table_privilege(current_user,object_name,'DELETE')
           OR has_table_privilege(current_user,object_name,'TRUNCATE')
           OR has_table_privilege(current_user,object_name,'REFERENCES')
           OR has_table_privilege(current_user,object_name,'TRIGGER')
           OR has_table_privilege(current_user,object_name,'MAINTAIN')
           OR has_any_column_privilege(current_user,object_name,'SELECT,INSERT,UPDATE,REFERENCES')) AS has_privilege
   FROM unnest($1::text[]) AS forbidden(object_name)`,[TENANT_FORBIDDEN_CONTROL_TABLES]);
 const exposedTables=controlTables.filter(item=>item.has_privilege).map(item=>item.object_name);
 const {rows:functions}=await session.query(
  `SELECT signature,has_function_privilege(current_user,signature,'EXECUTE') AS executable
   FROM unnest($1::text[]) AS inspected(signature)`,[[...CONTROL_PLANE_FUNCTIONS,...TENANT_RUNTIME_FUNCTIONS]]);
 const functionAccess=new Map(functions.map(item=>[item.signature,item.executable]));
 const exposedFunctions=CONTROL_PLANE_FUNCTIONS.filter(signature=>functionAccess.get(signature));
 const missingFunctions=TENANT_RUNTIME_FUNCTIONS.filter(signature=>!functionAccess.get(signature));
 if(exposedTables.length||exposedFunctions.length||missingFunctions.length){
  const details=[...exposedTables,...exposedFunctions,...missingFunctions.map(signature=>`${signature} (required execute missing)`)];
  persistenceFail(PERSISTENCE_CODES.ISOLATION,`The application role "${role.name}" has unsafe or incomplete control-plane privileges: ${details.join(', ')}.`);
 }
 await assertNoUnprotectedReach(session,{who:`The application role "${role.name}"`,relations:[...TENANT_TABLES,...TENANT_FOUNDATION_TABLES,...SENSITIVE_AUDIT_TABLES],functions:TENANT_RUNTIME_FUNCTIONS});
 return {role:role.name,superuser:false,bypassRls:false,tables:TENANT_TABLES.length+tenantPlatformTables.length,forced:true,controlPlaneTables:0,tenantFunctions:TENANT_RUNTIME_FUNCTIONS.length};
}
