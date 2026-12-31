import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {createSensitiveAuditService} from './sensitiveAuditService.js';

const implementation={
 available:(evidence)=>Object.freeze({status:'available',...evidence}),
 unavailable:(operatorAction)=>Object.freeze({status:'unavailable',operatorAction,migrations:Object.freeze([]),routes:Object.freeze([]),tables:Object.freeze([]),ui:Object.freeze([]),e2e:null})
};
const entry=(code,name,dependencies=[],evidence=implementation.unavailable('Operator implementation and acceptance review are required before this capability can be offered.'))=>{
 const status=evidence.status;
 return Object.freeze({code,name,version:1,dependencies:Object.freeze(dependencies),implementationStatus:status,implementation:Object.freeze({
  ...evidence,
  ...(Array.isArray(evidence.migrations)?{migrations:Object.freeze([...evidence.migrations])}:{}),
  ...(Array.isArray(evidence.routes)?{routes:Object.freeze([...evidence.routes])}:{}),
  ...(Array.isArray(evidence.tables)?{tables:Object.freeze([...evidence.tables])}:{}),
  ...(Array.isArray(evidence.ui)?{ui:Object.freeze([...evidence.ui])}:{})
 })});
};
export const CAPABILITY_CATALOG=Object.freeze([
 entry('core','CRM Core',[],implementation.available({
  migrations:['1-22','29','30','31','32','33','34','35','36','37','38','39','40','41','86','97','113'],
  routes:['/api/crm/*','/api/auth/*','/api/modules/*','/api/v1/relationships',
   '/api/texting/settings','/api/texting/people/:partyId','/api/texting/consent','/api/texting/messages','/api/texting/inbox','/api/texting/threads'],
  tables:['parties','people','organizations','contact_points','relationships','crm_*','marketing_contact_events','party_contact_holds',
   'wimblo_platform.core_teams','wimblo_platform.core_team_members','wimblo_platform.core_roles',
   'sms_settings','sms_consent_events','sms_messages'],
  ui:['src/production/CrmWorkspace.jsx','src/production/RelationshipWorkspace.jsx','src/production/RelationshipLinks.jsx','src/production/RelationshipDocuments.jsx','src/production/RelationshipMerge.jsx','src/production/RelationshipDetails.jsx','src/production/ContactControls.jsx','src/production/ContactPermissions.jsx','src/production/Household.jsx',
   'src/production/RelationshipProfile.jsx','src/production/DirectoryWorkspace.jsx','src/production/ReportsWorkspace.jsx','src/production/ReportSchedules.jsx',
   'src/production/AuditWorkspace.jsx','src/production/WorkspaceSettings.jsx','src/production/WorkspaceModules.jsx','src/production/WorkspaceAccess.jsx',
   'src/production/ConstituentImport.jsx','src/production/InvitationAcceptance.jsx','src/production/WorkspaceConnection.jsx',
   'src/production/WorkspaceInvitations.jsx','src/production/WorkspaceTeams.jsx','src/production/TextingSettings.jsx','src/production/TextingPanel.jsx','src/production/TextingWorkspace.jsx'],e2e:'tests/e2e/product.spec.mjs'
 })),
 entry('sales','Sales',['core'],implementation.available({
  migrations:['14','42','43','44','45','46','107'],routes:['/api/crm/opportunities/:opportunityId/gifts','/api/crm/opportunities/:opportunityId/gifts/eligible','/api/crm/opportunities/:opportunityId/gifts/:recordId/unlink','/api/crm/sales-targets','/api/crm/subjects/:subjectId/owner','/api/crm/opportunities/:opportunityId/quote-drafts','/api/crm/products','/api/crm/pipelines','/api/crm/leads','/api/crm/opportunities'],tables:['sales_team_targets','sales_quote_drafts','sales_products','pipelines','pipeline_stages','leads','opportunities','opportunity_stage_events','opportunity_gift_links'],
  ui:['src/production/SalesTargets.jsx','src/production/SalesOwner.jsx','src/production/QuoteDrafts.jsx','src/production/SalesCatalog.jsx','src/production/PipelineBoard.jsx','src/production/PipelineSetup.jsx','src/production/LeadDesk.jsx',
   'src/production/SalesForecast.jsx','src/production/StageHistory.jsx','src/production/OpportunityGifts.jsx'],e2e:'tests/e2e/product.spec.mjs'
 })),
 entry('marketing','Marketing',['core'],implementation.available({
  migrations:['59','60','61','62','98','113'],routes:[
   '/api/texting/campaigns','/api/texting/campaigns/preview','/api/texting/campaigns/:campaignId/continue',
   '/api/marketing/campaigns/:campaignId/send','/api/marketing/campaigns/:campaignId/send/continue','/api/marketing/audiences/:audienceId/excluded',
   '/api/marketing/campaigns/:campaignId/test-run','/api/marketing/campaigns/:campaignId/results',
   '/api/marketing/campaigns','/api/marketing/campaigns/:campaignId','/api/marketing/campaigns/:campaignId/approve',
   '/api/marketing/audiences','/api/marketing/audiences/:audienceId','/api/marketing/audiences/:audienceId/preview',
   '/api/marketing/templates','/api/marketing/templates/:templateId','/api/marketing/templates/:templateId/approve',
   '/api/marketing/contacts','/api/marketing/contacts/:contactId','/api/marketing/contacts/:contactId/decisions'],
  tables:['marketing_requests','marketing_audiences','marketing_templates','marketing_campaigns','marketing_recipients','marketing_test_runs','marketing_test_events','marketing_sends','marketing_deliveries','sms_campaigns'],ui:['src/production/TextingCampaigns.jsx','src/production/MarketingWorkspace.jsx','src/production/MarketingDefinitions.jsx','src/production/MarketingCampaigns.jsx','src/production/MarketingRuns.jsx','src/production/MarketingSend.jsx','src/production/MarketingResults.jsx'],e2e:'tests/e2e/product.spec.mjs'
 })),entry('service','Service',['core'],implementation.available({
  migrations:['66','67','68','91'],routes:[
   '/api/service/cases/:caseId/task',
   '/api/service/overview','/api/service/cases/:caseId/deadline','/api/service/cases/:caseId/escalate','/api/service/cases/:caseId/resolve-escalation',
   '/api/service/queues','/api/service/queues/:queueId','/api/service/cases','/api/service/cases/:caseId',
   '/api/service/cases/:caseId/assign','/api/service/cases/:caseId/move','/api/service/cases/:caseId/wait',
   '/api/service/cases/:caseId/resume','/api/service/cases/:caseId/close','/api/service/cases/:caseId/reopen'],
  tables:['service_queues','service_cases','service_requests','service_case_tasks'],ui:['src/production/ServiceWorkspace.jsx','src/production/ServiceOverview.jsx','src/production/ServiceTask.jsx'],e2e:'tests/e2e/product.spec.mjs'
 })),entry('events','Events',['core'],implementation.available({
  migrations:['51','52','53','54','89','90'],routes:[
   '/api/events/:eventId/sponsorships','/api/events/:eventId/sponsorships/:sponsorshipId/eligible-gifts',
   '/api/events/:eventId/sponsorships/:sponsorshipId/benefits','/api/events/:eventId/sponsorships/:sponsorshipId/links','/api/events/:eventId/sponsorships/:sponsorshipId/unlink',
   '/api/events/:eventId/follow-ups','/api/events/:eventId/registrations/:registrationId/follow-up',
   '/api/events/:eventId/helpers','/api/event-checkin/events','/api/event-checkin/events/:eventId',
   '/api/event-checkin/events/:eventId/registrations/:registrationId/check-in','/api/events','/api/events/:eventId','/api/events/:eventId/registrations','/api/events/:eventId/registrations/:registrationId/cancel',
   '/api/events/:eventId/registrations/:registrationId/check-in','/api/events/:eventId/close',
   '/api/events/:eventId/payment-status','/api/events/:eventId/registrations/:registrationId/credits','/api/events/:eventId/registrations/:registrationId/credits/:version/reverse',
   '/api/events/:eventId/gifts','/api/events/:eventId/gifts/eligible','/api/events/:eventId/gifts/:giftId/unlink',
   '/api/events/:eventId/public-page','/api/events/:eventId/online/:onlineId/add','/api/events/:eventId/online/:onlineId/release','/register/:slug','/api/register/:slug/checkout'],
  tables:['event_sessions','event_ticket_types','event_registrations','event_activities','event_requests','event_helper_access','event_follow_ups','event_sponsorships','event_sponsorship_actions','event_registration_credits','event_gift_links','event_public_pages','event_online_registrations','event_online_events'],
  ui:['src/production/EventsWorkspace.jsx','src/production/EventHelpers.jsx','src/production/EventFollowUps.jsx','src/production/EventSponsorships.jsx','src/production/EventGifts.jsx'],e2e:'tests/e2e/product.spec.mjs'
 })),
 entry('membership','Membership',['core'],implementation.available({
  migrations:['63','64','65','93'],routes:[
   '/api/membership/enrollments/:enrollmentId/dues','/api/membership/enrollments/:enrollmentId/dues/:termVersion',
   '/api/membership/enrollments/:enrollmentId/access','/api/membership/enrollments/:enrollmentId/renewal-request',
   '/api/member-self/enrollments','/api/member-self/enrollments/:enrollmentId/renewal-request',
   '/api/membership/plans','/api/membership/plans/:planId','/api/membership/enrollments',
   '/api/membership/enrollments/:enrollmentId','/api/membership/attention','/api/membership/enrollments/:enrollmentId/follow-up','/api/membership/enrollments/:enrollmentId/renew','/api/membership/enrollments/:enrollmentId/cancel'],
  tables:['membership_plans','membership_terms','membership_requests','membership_access_events','membership_renewal_requests','membership_dues'],ui:['src/production/MembershipWorkspace.jsx','src/production/MemberSelf.jsx','src/production/MembershipDues.jsx','src/production/OfflinePayments.jsx'],e2e:'tests/e2e/product.spec.mjs'
 })),
 entry('fundraising','Fundraising',['core'],implementation.available({
  migrations:['17','22','24','25','26','27','28','47','48','50','74','75','96','114'],routes:['/api/fundraising/*','/api/fundraising/pledge-imports','/api/fundraising/gift-imports/preview','/api/fundraising/gift-imports/commit','/api/fundraising/gift-imports','/api/fundraising/gift-imports/:batchId','/api/fundraising/gift-imports/receipt-check','/api/fundraising/recognition','/api/fundraising/gifts/:giftId/recognition'],tables:['fundraising_settings','fundraising_campaigns','fundraising_designations','fundraising_gifts','fundraising_pledges','fundraising_receipts','fundraising_events','fundraising_gift_imports','fundraising_recognition_events','accounting_export_batches','accounting_export_entries','quickbooks_connections','quickbooks_account_maps','quickbooks_customers','quickbooks_postings'],
  ui:['src/production/FundraisingWorkspace.jsx','src/production/FundraisingAccountingExport.jsx','src/production/QuickBooksSync.jsx','src/production/FundraisingImport.jsx','src/production/FundraisingImportHistory.jsx','src/production/FundraisingReceiptCheck.jsx','src/production/FundraisingRecognition.jsx'],e2e:'tests/e2e/product.spec.mjs'
 })),
 entry('grants','Grants',['core'],implementation.available({
  migrations:['23','28','49','50','105'],routes:['/api/grants/*','/api/grants/:grantId/expenditures','/api/grants/expenditures/:expenditureId/reverse','/api/grants/:grantId/outcomes','/api/grants/:grantId/outcomes/:outcomeId/revise','/api/grants/:grantId/outcomes/:outcomeId/retire','/api/grants/:grantId/outcomes/:outcomeId/results','/api/grants/:grantId/results/:resultId/accept','/api/grants/:grantId/results/:resultId/reject','/api/grants/:grantId/results/:resultId/withdraw','/api/grants/:grantId/evidence','/api/grants/:grantId/evidence/:documentId'],tables:['grant_applications','grant_documents','grant_milestones','grant_gift_links','grant_events','grant_evidence_files','grant_expenditures','grant_outcomes','grant_outcome_results'],
  ui:['src/production/GrantsWorkspace.jsx','src/production/GrantsEvidence.jsx','src/production/GrantsSpendingDialog.jsx','src/production/GrantsOutcomeDialog.jsx'],e2e:'tests/e2e/product.spec.mjs'
 })),
 entry('volunteer','Volunteer',['core'],implementation.available({
  migrations:['55','56','57','58','109'],routes:[
   '/api/volunteer/applications','/api/volunteer/applications/page','/api/volunteer/applications/:applicationId/approve','/api/volunteer/applications/:applicationId/decline','/api/volunteer/applications/:applicationId/remove-details',
   '/api/volunteer/opportunities/:opportunityId/reminders','/api/volunteer/opportunities/:opportunityId/shifts/:shiftId/reminders',
   '/api/volunteer-self/opportunities/:opportunityId/reminders',
   '/api/volunteer/opportunities/:opportunityId/access','/api/volunteer-self/opportunities','/api/volunteer-self/opportunities/:opportunityId',
   '/api/volunteer-self/opportunities/:opportunityId/shifts/:shiftId/signup','/api/volunteer-self/opportunities/:opportunityId/shifts/:shiftId/signups/:signupId/cancel',
   '/api/volunteer/opportunities/:opportunityId/hours','/api/volunteer/opportunities/:opportunityId/hours/:signupId/submit',
   '/api/volunteer/opportunities/:opportunityId/hours/:signupId/approve','/api/volunteer/opportunities/:opportunityId/hours/:signupId/reject',
   '/api/volunteer/opportunities/:opportunityId/hours/:signupId/reverse',
   '/api/volunteer/opportunities','/api/volunteer/opportunities/:opportunityId','/api/volunteer/opportunities/:opportunityId/history',
   '/api/volunteer/opportunities/:opportunityId/shifts','/api/volunteer/opportunities/:opportunityId/shifts/:shiftId/signups',
   '/api/volunteer/opportunities/:opportunityId/shifts/:shiftId/signups/:signupId/cancel','/api/volunteer/opportunities/:opportunityId/close'],
  tables:['volunteer_opportunities','volunteer_shifts','volunteer_signups','volunteer_activities','volunteer_requests','volunteer_hour_events','volunteer_self_access','volunteer_reminder_rules','volunteer_reminder_preferences','volunteer_application_pages','volunteer_applications'],
  ui:['src/production/VolunteerWorkspace.jsx','src/production/VolunteerApplications.jsx','src/production/VolunteerSchedule.jsx','src/production/VolunteerPages.jsx','src/production/VolunteerHours.jsx','src/production/VolunteerSelf.jsx','src/production/VolunteerReminders.jsx'],e2e:'tests/e2e/product.spec.mjs'
 })),entry('payments','Payments',['core'],implementation.available({
  migrations:['69','70','71','72','87','88','89','94','95'],routes:[
   '/api/payments/offline','/api/payments/offline/:paymentId','/api/payments/offline/:paymentId/correct',
   '/api/payments/offline/:paymentId/return','/api/payments/offline/:paymentId/void','/api/payment-status',
   '/api/payments/settlements/:settlementId/source','/api/payments/settlements/:settlementId/candidates',
   '/api/payments/settlements','/api/payments/settlements/:settlementId','/api/payments/settlements/:settlementId/match',
   '/api/payments/settlements/:settlementId/unmatch','/api/payments/settlements/:settlementId/post',
   '/api/payments/intents/:intentId/refund','/api/payments/intents/:intentId/dispute',
   '/api/payments/intents/:intentId/release','/api/payments/intents/:intentId/loss','/api/payments/intents','/api/payments/intents/:intentId',
   '/api/payments/intents/:intentId/cancel','/api/payments/intents/:intentId/simulate'],
  tables:['payment_intents','payment_events','payment_requests','payment_settlements','payment_postings','payment_source_events','payment_offline_events','giving_accounts','giving_paypal_apps','giving_pages','online_monthly_gifts','online_donations','online_donation_events'],ui:['src/production/PaymentsWorkspace.jsx','src/production/PaymentsSettlements.jsx','src/production/PaymentsSources.jsx','src/production/OfflinePayments.jsx'],e2e:'tests/e2e/product.spec.mjs'
 })),entry('intelligence','Intelligence',['core'],implementation.available({
  migrations:['73'],routes:['/api/intelligence/policy','/api/intelligence/priorities','/api/intelligence/priorities/:taskId'],
  tables:['intelligence_policy_events','intelligence_requests'],ui:['src/production/IntelligenceWorkspace.jsx'],e2e:'tests/e2e/product.spec.mjs'
 }))
]);
const ACTIONS=new Set(['read','export','write','job','admin']);
// The states each lifecycle change starts from. Turning on is accepted from any other state.
const FROM=Object.freeze({suspend:Object.freeze(['enabled']),retire:Object.freeze(['enabled','suspended']),disable:Object.freeze(['retiring'])});
// Every workspace depends on Core and its own settings live there, so it can be paused but never retired or turned off.
const CORE_KEPT='CRM Core cannot be retired or turned off. You can pause it instead.';
const keepCore=code=>{if(code==='core')persistenceFail(PERSISTENCE_CODES.CONFLICT,CORE_KEPT,{refusal:CORE_KEPT});};
const reason=value=>{const out=typeof value==='string'?value.trim():'';if(out.length<3||out.length>500)persistenceFail(PERSISTENCE_CODES.INVALID,'A reason between 3 and 500 characters is required.');return out;};

export function createModuleService({tenantPool,catalog=CAPABILITY_CATALOG,auditService=null,clock=()=>new Date()}={}){
 if(!tenantPool||typeof tenantPool.withTenantSession!=='function'||typeof tenantPool.withTransaction!=='function')persistenceFail(PERSISTENCE_CODES.INVALID,'A tenant PostgreSQL pool is required.');
 const codes=new Set();for(const item of catalog){if(!item||!item.code||codes.has(item.code))persistenceFail(PERSISTENCE_CODES.INVALID,'Capability catalog contains a duplicate or invalid code.');codes.add(item.code);if(!Number.isInteger(item.version)||item.version<1||!Array.isArray(item.dependencies))persistenceFail(PERSISTENCE_CODES.INVALID,`Capability ${item.code} has an invalid contract.`);}
 for(const item of catalog)for(const dependency of item.dependencies)if(!codes.has(dependency))persistenceFail(PERSISTENCE_CODES.INVALID,`Capability ${item.code} has unknown dependency ${dependency}.`);
 const audit=auditService;
 // A saved enabled row or a status string cannot stand in for actual evidence.
 const admitted=new Set();
 const nonempty=value=>typeof value==='string'&&value.trim().length>0;
 const complete=item=>{
  const proof=item.implementation;
  return proof?.status==='available'&&(item.implementationStatus??proof.status)==='available'&&nonempty(proof.e2e)
   &&['migrations','routes','tables','ui'].every(key=>Array.isArray(proof[key])&&proof[key].length>0&&proof[key].every(nonempty));
 };
 // Resolve in dependency order, leaving cycles and their dependants unavailable.
 for(let previous=-1;previous!==admitted.size;){
  previous=admitted.size;
  for(const item of catalog)if(complete(item)&&item.dependencies.every(code=>admitted.has(code)))admitted.add(item.code);
 }
 const byCode=new Map(catalog.map(item=>{
  const evidence=admitted.has(item.code)?item.implementation:
   implementation.unavailable(item.implementation?.operatorAction||'Implementation evidence is missing for this module or a dependency.');
  const normalized=entry(item.code,item.name,item.dependencies,evidence);
  return [item.code,Object.freeze({...item,dependencies:normalized.dependencies,implementation:normalized.implementation,implementationStatus:normalized.implementationStatus})];
 }));
 const known=code=>{const item=byCode.get(code);if(!item)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,`Unknown capability pack: ${code}.`);return item;};
 const at=()=>new Date(clock()).toISOString();
 const names=codes=>codes.map(code=>byCode.get(code).name??code).join(', ');
 const map=row=>row?{tenantId:row.tenant_id,code:row.module_key,state:row.state,config:row.config??{},version:Number(row.version),enabledAt:row.enabled_at,updatedAt:row.updated_at}:null;
 // Explicit tenant predicate: row-level security is the second line of defence, not the only one.
 // snapshot() lets the last row per code decide authorization, so an unscoped read must never be possible.
 const readRowsFrom=(session,tenantId)=>session.query('/*module:list*/ SELECT tenant_id,module_key,state,config,version,enabled_at,updated_at FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 ORDER BY module_key',[tenantId]).then(result=>result.rows.map(map));
 const readRows=tenantId=>tenantPool.withTenantSession(tenantId,session=>readRowsFrom(session,tenantId));
 const lockLifecycle=(session,tenantId)=>session.query("/*module:lifecycle-lock*/ SELECT pg_advisory_xact_lock(hashtextextended('wimblo:module:' || $1::text,0))",[tenantId]);
 // What enable and transition below would accept now.
 const lifecycleActions=(item,stateOf,admitted)=>{
  const state=stateOf(item.code),actions=[];
  if(admitted&&state!=='enabled'&&item.dependencies.every(code=>stateOf(code)==='enabled'))actions.push('enable');
  if([...byCode.values()].some(other=>stateOf(other.code)==='enabled'&&other.dependencies.includes(item.code)))return actions;
  return [...actions,...Object.keys(FROM).filter(action=>FROM[action].includes(state)&&(item.code!=='core'||action==='suspend'))];
 };
 const snapshot=rows=>{const saved=new Map(rows.map(row=>[row.code,row])),stateOf=code=>saved.get(code)?.state??'disabled';return [...byCode.values()].map(item=>{const admitted=item.implementationStatus==='available';return {...item,...(saved.get(item.code)??{code:item.code,state:'disabled',config:{},version:0,enabledAt:null,updatedAt:null}),capabilities:admitted?capabilities(saved.get(item.code)?.state??'disabled'):[],actions:lifecycleActions(item,stateOf,admitted),unavailableReason:admitted?null:item.implementation?.operatorAction??'Capability implementation is unavailable.'};});};
 async function list(tenantId){return snapshot(await readRows(tenantId)).map(item=>({...item,tenantId:item.tenantId??tenantId}));}
 const capabilities=state=>state==='enabled'?['read','export','write','job','admin']:['suspended','retiring'].includes(state)?['read','export']:[];
 async function current(session,tenantId,code){const {rows}=await session.query('/*module:get*/ SELECT tenant_id,module_key,state,config,version,enabled_at,updated_at FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key=$2 FOR UPDATE',[tenantId,code]);return map(rows[0]);}
 async function write(session,{tenantId,code,state,config={},eventType,actorIdentityId=null,details={}}){const time=at();if(audit&&actorIdentityId)await audit.recordInTransaction(session,{tenantId,actorIdentityId:actorIdentityId,action:`access.module.${eventType}`,targetType:'module',targetId:code,details});const {rows}=await session.query(`/*module:upsert*/ INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state,config,enabled_at,updated_at) VALUES($1,$2,$3,$4::jsonb,CASE WHEN $3='enabled' THEN $5::timestamptz END,$5::timestamptz) ON CONFLICT(tenant_id,module_key) DO UPDATE SET state=excluded.state,config=excluded.config,version=wimblo_platform.tenant_modules.version+1,enabled_at=CASE WHEN excluded.state='enabled' THEN COALESCE(wimblo_platform.tenant_modules.enabled_at,excluded.enabled_at) ELSE wimblo_platform.tenant_modules.enabled_at END,updated_at=excluded.updated_at RETURNING tenant_id,module_key,state,config,version,enabled_at,updated_at`,[tenantId,code,state,JSON.stringify(config),time]);await session.query('/*module:event*/ INSERT INTO wimblo_platform.module_events(tenant_id,event_id,module_key,event_type,actor_identity_id,details,at) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::timestamptz)',[tenantId,randomUUID(),code,eventType,actorIdentityId,JSON.stringify(details),time]);return map(rows[0]);}
 const checkVersion=(row,expected)=>{const actual=row?.version??0;if(!Number.isSafeInteger(expected)||expected!==actual)persistenceFail(PERSISTENCE_CODES.CONFLICT,`Capability version conflict; expected ${expected}, current ${actual}.`);};

 async function enable({tenantId,code,expectedVersion,reason:why,actorIdentityId=null,auditSession=null}){const item=known(code),whyText=reason(why);try{if(item.implementationStatus!=='available')persistenceFail(PERSISTENCE_CODES.CONFLICT,`Capability admission is incomplete for ${code}: ${item.implementation?.operatorAction??'implementation evidence is unavailable'}`);if(typeof item.admission==='function')await item.admission({tenantId,code});}catch(error){await tenantPool.withTransaction(tenantId,async session=>{await lockLifecycle(session,tenantId);const row=await current(session,tenantId,code);checkVersion(row,expectedVersion);await write(session,{tenantId,code,state:'disabled',config:row?.config,eventType:'enable_failed',actorIdentityId,details:{reason:error.message,requestedReason:whyText,implementationStatus:item.implementationStatus}});});throw error;}return tenantPool.withTransaction(tenantId,async session=>{if(audit&&actorIdentityId)await audit.assertActor(session,tenantId,actorIdentityId,auditSession);await lockLifecycle(session,tenantId);const rows=snapshot(await readRowsFrom(session,tenantId)),missing=item.dependencies.filter(dep=>rows.find(row=>row.code===dep)?.state!=='enabled');if(missing.length)persistenceFail(PERSISTENCE_CODES.CONFLICT,`Capability dependency is not enabled: ${missing.join(', ')}.`,{refusal:`Turn on ${names(missing)} first.`});const row=await current(session,tenantId,code);checkVersion(row,expectedVersion);if(row?.state==='enabled')return {...row,implementationStatus:item.implementationStatus,implementation:item.implementation};return {...await write(session,{tenantId,code,state:'enabled',config:row?.config,eventType:'enabled',actorIdentityId,details:{reason:whyText,catalogVersion:item.version,implementationStatus:item.implementationStatus}}),implementationStatus:item.implementationStatus,implementation:item.implementation};});}
 async function transition({tenantId,code,expectedVersion,reason:why,actorIdentityId=null,auditSession=null,to,eventType,allowed}){known(code);const whyText=reason(why);return tenantPool.withTransaction(tenantId,async session=>{if(audit&&actorIdentityId)await audit.assertActor(session,tenantId,actorIdentityId,auditSession);await lockLifecycle(session,tenantId);const rows=snapshot(await readRowsFrom(session,tenantId)),dependants=rows.filter(item=>item.state==='enabled'&&item.dependencies.includes(code)).map(item=>item.code);if(dependants.length)persistenceFail(PERSISTENCE_CODES.CONFLICT,`Capability has enabled dependents: ${dependants.join(', ')}.`,{refusal:`Pause or turn off ${names(dependants)} first.`});const row=await current(session,tenantId,code);checkVersion(row,expectedVersion);if(!row||!allowed.includes(row.state))persistenceFail(PERSISTENCE_CODES.CONFLICT,`Capability cannot move to ${to} from ${row?.state??'absent'}.`);return write(session,{tenantId,code,state:to,config:row.config,eventType,actorIdentityId,details:{reason:whyText}});});}
 const suspend=input=>transition({...input,to:'suspended',eventType:'suspended',allowed:FROM.suspend});
 async function beginRetirement(input){keepCore(input.code);if(input.dependencyReview!==true)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Dependency review is required before retirement.');if(input.exportReview!==true)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Export and retention review is required before retirement.');return transition({...input,to:'retiring',eventType:'retirement_started',allowed:FROM.retire});}
 async function disable(input){keepCore(input.code);return transition({...input,to:'disabled',eventType:'disabled',allowed:FROM.disable});}
 async function authorize({tenantId,code,action},session=null){known(code);if(!ACTIONS.has(action))persistenceFail(PERSISTENCE_CODES.INVALID,'Unknown capability action.');const row=(session?snapshot(await readRowsFrom(session,tenantId)):await list(tenantId)).find(item=>item.code===code);return {allowed:row.capabilities.includes(action),state:row.state,code,action,version:row.version};}
 return Object.freeze({list,enable,suspend,beginRetirement,disable,authorize});
}

export function requireModule(code,action){
 return async(req,res,next)=>{try{const service=req.moduleService||req.app?.locals?.moduleService,result=await service.authorize({tenantId:req.tenantId||req.productionSession?.tenantId,code,action});if(!result.allowed)return res.status(403).json({error:'Capability is unavailable for this action.',code:'MODULE_UNAVAILABLE',module:code,state:result.state});req.moduleAuthorization=result;next();}catch(error){next(error);}};
}
