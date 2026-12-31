// What a merge does with every column that holds a person, organization or contact ID. A new column must be added here;
// tests/integration/production-party-references-postgres.test.js compares this list with the database catalog.
//   identity  the merge itself owns it
//   map       stays on the person it was written for and is read through the group; `module` still blocks merging
//   child     follows a parent row that is declared, in table `via`
//   log       an ID kept as written, with no foreign key
const rule=kind=>(table,columns,extra={})=>columns.map(column=>Object.freeze({table,column,rule:kind,...extra}));
const identity=rule('identity'),map=rule('map'),log=rule('log');
const child=(via,table,columns)=>rule('child')(table,columns,{via});

export const PARTY_REFERENCE_RULES=Object.freeze([
 identity('parties',['party_id']),identity('people',['party_id']),identity('organizations',['party_id']),
 identity('crm_subjects',['party_id','subject_id']),identity('contact_points',['contact_id']),identity('crm_party_profiles',['party_id']),
 identity('crm_party_merges',['source_party_id','target_party_id']),

 map('contact_points',['party_id']),map('relationships',['from_party_id','to_party_id']),map('leads',['party_id']),map('opportunities',['party_id']),
 map('fundraising_gifts',['party_id']),map('fundraising_pledges',['party_id']),map('fundraising_receipts',['party_id']),
 map('fundraising_annual_receipts',['party_id']),map('fundraising_giving_statements',['party_id']),map('fundraising_recognition_events',['party_id']),
 map('grant_applications',['funder_party_id']),
 map('event_registrations',['party_id']),map('event_sponsorships',['party_id']),
 map('volunteer_signups',['party_id']),map('volunteer_applications',['party_id']),map('sms_messages',['party_id']),map('sms_consent_events',['party_id']),map('quickbooks_customers',['party_id']),map('volunteer_self_access',['party_id']),
 map('membership_terms',['party_id']),map('service_cases',['party_id']),map('payment_intents',['party_id']),
 map('marketing_recipients',['party_id']),map('marketing_contact_events',['contact_id']),
 map('party_contact_holds',['party_id']),
 map('crm_household_members',['party_id']),

 ...['crm_activities','crm_attachment_links','crm_document_scans','crm_documents','crm_notes','crm_ownership_events','crm_tasks']
  .map(table=>child('crm_subjects',table,['subject_id'])),
 child('crm_notes','crm_note_revisions',['subject_id']),child('crm_tasks','crm_task_events',['subject_id']),
 child('contact_points','sms_messages',['contact_id']),child('contact_points','sms_consent_events',['contact_id']),
 child('contact_points','marketing_contact_events',['party_id']),child('contact_points','marketing_recipients',['contact_id']),
 child('contact_points','crm_import_source_mappings',['contact_target_id']),child('organizations','crm_import_source_mappings',['organization_target_id']),
 child('people','crm_import_source_mappings',['person_target_id']),child('crm_subjects','crm_import_source_mappings',['party_subject_id','target_subject_id']),
 child('relationships','crm_import_source_mappings',['relationship_target_id']),

 log('crm_notices',['party_id']),log('crm_webhook_deliveries',['subject_id']),log('party_events',['target_id']),log('fundraising_events',['target_id']),log('grant_events',['target_id']),
 // Text, so no query for person IDs by type or name finds it: a merge's own audit row names the retained person here.
 log('sensitive_audit',['target_id'],{schema:'wimblo_platform'})
].flat());

// JSON that can hold one of these IDs. The catalog cannot find these, so a reader of the group must know them.
const json=(table,columns,schema)=>columns.map(column=>Object.freeze(schema?{schema,table,column}:{table,column}));
export const PARTY_IDS_IN_JSON=Object.freeze([
 json('crm_saved_reports',['definition']),json('crm_report_schedules',['result']),json('crm_import_reversals',['receipt']),
 json('fundraising_gift_imports',['summary']),json('durable_jobs',['payload'],'wimblo_platform'),json('crm_party_profiles',['field_values']),
 json('fundraising_receipts',['snapshot']),json('fundraising_annual_receipts',['snapshot']),json('fundraising_giving_statements',['snapshot']),
 json('fundraising_gift_adjustments',['before_facts','after_facts']),json('crm_party_merges',['source_snapshot','target_snapshot']),
 json('party_events',['details']),json('fundraising_events',['details']),json('grant_events',['details']),
 // The audit of a merge names both IDs.
 json('sensitive_audit',['details'],'wimblo_platform'),
 // Saved responses, replayed when the same request is sent again.
 ...['event','intelligence','marketing','membership','payment','service','volunteer'].map(area=>json(`${area}_requests`,['result'])),
 // Related record IDs sent with a webhook event.
 json('crm_webhook_deliveries',['data'])
].flat());

// Every other JSON or uuid array column of a tenant table, and why it holds no person or organization ID.
const without=(reason,table,column,schema)=>Object.freeze(schema?{schema,table,column,reason}:{table,column,reason});
export const WITHOUT_PARTY_IDS=Object.freeze([
 without('type, search text, tag and list only','crm_directory_views','definition'),
 without('task status, reminder time and job ID','crm_task_events','details'),
 without('lead ID, status and probability','opportunity_stage_events','details'),
 without('benefit names','event_sponsorships','benefits'),
 without('quote lines: products and prices','sales_quote_drafts','lines'),
 without('staff identity IDs','sales_team_targets','member_ids'),
 without('staff and module administration','control_audit','details','wimblo_platform'),
 without('module setup history','module_events','details','wimblo_platform'),
 without('module settings','tenant_modules','config','wimblo_platform')
]);

// uuid columns with no foreign key, and text columns named like an ID, that hold no person or organization ID.
const holdsNone=(reason,names)=>names.trim().split(/\s+/).map(column=>{const parts=column.split('.'),name=parts.pop(),table=parts.pop();return without(reason,table,name,parts[0]);});
export const COLUMNS_WITHOUT_PARTY_IDS=Object.freeze([
 ...holdsNone('the ID of this row, or of another row of the same module',`
  accounting_export_batches.batch_id ai_usage.usage_id quickbooks_account_maps.account_id quickbooks_account_maps.realm_id quickbooks_connections.deposit_account_id quickbooks_connections.realm_id
  quickbooks_customers.customer_id quickbooks_customers.realm_id quickbooks_postings.deposit_account_id quickbooks_postings.fund_account_id quickbooks_postings.qbo_id quickbooks_postings.realm_id crm_activities.activity_id crm_attachment_links.link_id crm_directory_views.view_id crm_document_scans.scan_id crm_field_definitions.field_id
  crm_household_members.membership_id crm_households.household_id
  crm_import_batches.batch_id crm_notes.note_id crm_notices.event_id crm_ownership_events.event_id crm_party_merges.merge_id
  crm_report_schedules.schedule_id crm_report_schedules.series_id crm_saved_reports.report_id crm_task_events.event_id crm_tasks.task_id
  event_activities.activity_id event_registrations.registration_id event_sessions.event_id event_sponsorships.sponsorship_id
  donor_portal_events.event_id donor_portal_events.record_id donor_sessions.session_id donor_sign_ins.link_id
  event_online_registrations.online_id event_ticket_types.ticket_type_id fundraising_annual_receipts.annual_receipt_id fundraising_campaigns.campaign_id
  fundraising_designations.designation_id fundraising_document_files.document_id fundraising_events.event_id
  fundraising_fiscal_assignments.assignment_id fundraising_gift_adjustments.adjustment_id fundraising_gift_imports.batch_id fundraising_gifts.gift_id
  fundraising_giving_statements.statement_id fundraising_pledges.pledge_id fundraising_receipts.receipt_id fundraising_recognition_events.recognition_id
  grant_applications.grant_id grant_documents.document_id grant_events.event_id grant_expenditures.expenditure_id grant_outcomes.outcome_id grant_outcome_results.result_id grant_gift_links.gift_id grant_gift_links.link_id
  grant_milestones.milestone_id leads.lead_id marketing_audiences.audience_id marketing_campaigns.campaign_id marketing_templates.template_id
  giving_pages.page_id marketing_test_events.event_id marketing_test_runs.run_id marketing_sends.send_id membership_plans.plan_id membership_terms.enrollment_id opportunities.opportunity_id
  online_donations.donation_id online_monthly_gifts.monthly_id opportunity_gift_links.record_id opportunity_stage_events.event_id party_events.event_id payment_events.event_id payment_intents.intent_id payment_offline_events.payment_id payment_postings.posting_id
  payment_settlements.posting_id payment_settlements.settlement_id pipeline_stages.stage_id pipelines.pipeline_id relationships.relationship_id
  sales_products.product_id service_cases.case_id service_queues.queue_id volunteer_activities.activity_id volunteer_opportunities.opportunity_id
  volunteer_applications.application_id sms_campaigns.campaign_id sms_messages.message_id volunteer_shifts.shift_id volunteer_signups.signup_id wimblo_platform.durable_jobs.job_id wimblo_platform.module_events.event_id`),
 ...holdsNone('an API key, a request it made or a webhook',`
  crm_api_keys.key_id crm_api_requests.request_id crm_webhooks.webhook_id crm_webhook_deliveries.delivery_id`),
 ...holdsNone('a client request, import or transaction key',`
  crm_automation_tasks.source_key crm_import_batches.idempotency_key crm_import_reversals.idempotency_key crm_import_source_mappings.external_key crm_party_merges.idempotency_key
  event_online_registrations.request_key event_requests.request_id fundraising_gifts.idempotency_key fundraising_giving_statements.request_id fundraising_pledges.import_idempotency_key
  fundraising_recognition_events.request_id grant_evidence_files.request_id grant_outcome_results.request_id grant_outcomes.request_id intelligence_requests.request_id marketing_requests.request_id party_contact_holds.request_id
  membership_requests.request_id opportunity_gift_links.request_id payment_requests.request_id sales_quote_drafts.request_id sales_team_targets.request_id service_requests.request_id
  volunteer_requests.request_id sms_campaigns.request_id sms_messages.request_id wimblo_platform.durable_jobs.idempotency_key wimblo_platform.sensitive_audit.transaction_key`),
 ...holdsNone('a stored file or its storage key',`
  crm_attachment_links.object_id crm_document_revisions.object_id crm_document_scans.object_id grant_documents.object_id grant_evidence_files.object_id
  object_metadata.encryption_key_id object_metadata.object_id object_metadata.object_key`),
 ...holdsNone('a staff account, role, team, worker or module',`
  crm_connections.credential_id crm_notices.credential_id users.user_id wimblo_platform.control_audit.target_id wimblo_platform.core_roles.role_id
  wimblo_platform.core_teams.team_id wimblo_platform.durable_job_attempts.worker_id wimblo_platform.invitations.invitation_id
  wimblo_platform.memberships.membership_id wimblo_platform.module_events.module_key wimblo_platform.tenant_modules.module_key
  wimblo_platform.tenant_function_controls.function_key wimblo_platform.sso_sign_ins.actor_identity_id wimblo_platform.opaque_sessions.sso_tenant_id`),
 ...holdsNone('an ID the payment provider gave to its account, session, subscription, charge or event',`
  giving_accounts.provider_account_id online_donations.provider_account_id online_donations.session_id online_donations.reported_id
  online_donation_events.object_id online_donation_events.provider_account_id online_donation_events.provider_event_id
  online_monthly_gifts.provider_account_id online_monthly_gifts.subscription_id
  giving_paypal_apps.provider_account_id giving_paypal_apps.client_id giving_paypal_apps.webhook_id
  event_online_registrations.provider_account_id event_online_registrations.session_id
  event_online_events.object_id event_online_events.provider_account_id event_online_events.provider_event_id`),
 ...holdsNone('the client ID a single sign-on provider gave the workspace',`
  wimblo_platform.sso_connections.client_id`),
 ...holdsNone('the old record store, whose IDs are not party IDs',`
  audit_entries.record_id gift_allocations.designation_id gift_allocations.gift_id gift_ledger.campaign_id gift_ledger.constituent_id
  gift_ledger.gift_id records.record_id`)
]);
