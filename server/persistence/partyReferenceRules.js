// What a merge does with every column that holds a person, organization or contact ID. A new column must be added here;
// tests/integration/production-party-references-postgres.test.js compares this list with the database catalog.
//   identity  the merge itself owns it
//   map       stays on the person it was written for and is read through the group; `module` still blocks merging
//   child     follows a parent row that is declared, in table `via`
//   log       an ID kept as written, with no foreign key
const rule=kind=>(table,columns,extra={})=>columns.map(column=>Object.freeze({table,column,rule:kind,...extra}));
const identity=rule('identity'),map=rule('map'),log=rule('log');
const child=(via,table,columns)=>rule('child')(table,columns,{via});
const waits=(module,table,columns)=>map(table,columns,{module});

export const PARTY_REFERENCE_RULES=Object.freeze([
 identity('parties',['party_id']),identity('people',['party_id']),identity('organizations',['party_id']),
 identity('crm_subjects',['party_id','subject_id']),identity('contact_points',['contact_id']),identity('crm_party_profiles',['party_id']),
 identity('crm_party_merges',['source_party_id','target_party_id']),

 map('contact_points',['party_id']),map('relationships',['from_party_id','to_party_id']),map('leads',['party_id']),map('opportunities',['party_id']),
 map('fundraising_gifts',['party_id']),map('fundraising_pledges',['party_id']),map('fundraising_receipts',['party_id']),
 map('fundraising_annual_receipts',['party_id']),map('fundraising_giving_statements',['party_id']),map('fundraising_recognition_events',['party_id']),
 map('grant_applications',['funder_party_id']),

 waits('events','event_registrations',['party_id']),waits('events','event_sponsorships',['party_id']),
 waits('volunteering','volunteer_signups',['party_id']),waits('volunteering','volunteer_self_access',['party_id']),
 waits('membership','membership_terms',['party_id']),waits('service','service_cases',['party_id']),
 waits('payments','payment_intents',['party_id']),
 waits('marketing','marketing_recipients',['party_id']),waits('marketing','marketing_contact_events',['contact_id']),

 ...['crm_activities','crm_attachment_links','crm_document_scans','crm_documents','crm_notes','crm_ownership_events','crm_tasks']
  .map(table=>child('crm_subjects',table,['subject_id'])),
 child('crm_notes','crm_note_revisions',['subject_id']),child('crm_tasks','crm_task_events',['subject_id']),
 child('contact_points','marketing_contact_events',['party_id']),child('contact_points','marketing_recipients',['contact_id']),
 child('contact_points','crm_import_source_mappings',['contact_target_id']),child('organizations','crm_import_source_mappings',['organization_target_id']),
 child('people','crm_import_source_mappings',['person_target_id']),child('crm_subjects','crm_import_source_mappings',['party_subject_id','target_subject_id']),
 child('relationships','crm_import_source_mappings',['relationship_target_id']),

 log('crm_notices',['party_id']),log('party_events',['target_id']),log('fundraising_events',['target_id']),log('grant_events',['target_id'])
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
 ...['event','intelligence','marketing','membership','payment','service','volunteer'].map(area=>json(`${area}_requests`,['result']))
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
