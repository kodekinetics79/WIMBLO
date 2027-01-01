#!/usr/bin/env node
import {accessSync,constants,existsSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const chromeCandidates=[process.env.CHROME_PATH,'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/google-chrome','/usr/bin/google-chrome-stable','/usr/bin/chromium','/usr/bin/chromium-browser'].filter(Boolean);
const chrome=chromeCandidates.find(path=>{try{accessSync(path,constants.X_OK);return true;}catch{return false;}});
if(!chrome){console.error('Product E2E: no Chrome/Chromium executable found. Set CHROME_PATH.');process.exit(1);}
const required=['src/production/ProductionApp.jsx','server/production/app.js','tests/e2e/product.spec.mjs','tests/e2e/core-journey.mjs','tests/e2e/production-harness.mjs'];
for(const path of required){if(!existsSync(resolve(root,path))){console.error(`Product E2E: required product asset is missing: ${path}`);process.exit(1);}}
if(process.argv.includes('--check')||process.env.PRODUCT_E2E_CHECK_ONLY==='1'||process.argv.includes('--evidence-check')){
 // Compatibility alias --evidence-check is ALSO preflight, never proof of a journey or module admission.
 await chromium.launch({executablePath:chrome,headless:true}).then(browser=>browser.close());
 console.log('Product E2E preflight only: browser launches and required files exist. No database journey ran; no modules certified. Run npm run test:e2e for admitted-core coverage only.');
 process.exit(0);
}
try{
 if(process.argv.includes('--core-owner-setup')){
  const {runCoreAccess}=await import('../tests/e2e/core-access-workflows.mjs');
  console.log('CORE_OWNER_RESULT '+JSON.stringify(await runCoreAccess({root,chrome,firstOwner:true})));
 }else if(process.argv.includes('--account-security')){
  const {runAccountSecurity}=await import('../tests/e2e/account-security.mjs');
  console.log('ACCOUNT_SECURITY_RESULT '+JSON.stringify(await runAccountSecurity({root,chrome})));
 }else if(process.argv.includes('--password-reset')){
  const {runPasswordReset}=await import('../tests/e2e/password-reset.mjs');
  console.log('PASSWORD_RESET_RESULT '+JSON.stringify(await runPasswordReset({root,chrome})));
 }else if(process.argv.includes('--phone-app')){
  const {runPhoneApp}=await import('../tests/e2e/phone-app.mjs');
  console.log('PHONE_APP_RESULT '+JSON.stringify(await runPhoneApp({root,chrome})));
 }else if(process.argv.includes('--workspace-guide')){
  const {runWorkspaceGuide}=await import('../tests/e2e/workspace-guide.mjs');
  console.log('WORKSPACE_GUIDE_RESULT '+JSON.stringify(await runWorkspaceGuide({root,chrome})));
 }else if(process.argv.includes('--intelligence-priorities')){
  const {runIntelligencePriorities}=await import('../tests/e2e/intelligence-priorities.mjs');
  console.log('INTELLIGENCE_PRIORITIES_RESULT '+JSON.stringify(await runIntelligencePriorities({root,chrome})));
 }else if(process.argv.includes('--offline-payments')){
  const {runOfflinePayments}=await import('../tests/e2e/offline-payments.mjs');
  console.log('OFFLINE_PAYMENTS_RESULT '+JSON.stringify(await runOfflinePayments({root,chrome})));
 }else if(process.argv.includes('--event-tickets')){
  const {runEventTickets}=await import('../tests/e2e/event-tickets.mjs');
  console.log('EVENT_TICKETS_RESULT '+JSON.stringify(await runEventTickets({root,chrome})));
 }else if(process.argv.includes('--payment-sources')){
  const {runPaymentSources}=await import('../tests/e2e/payment-sources.mjs');
  console.log('PAYMENT_SOURCES_RESULT '+JSON.stringify(await runPaymentSources({root,chrome})));
 }else if(process.argv.includes('--payment-settlements')){
  const {runPaymentSettlements}=await import('../tests/e2e/payment-settlements.mjs');
  console.log('PAYMENT_SETTLEMENTS_RESULT '+JSON.stringify(await runPaymentSettlements({root,chrome})));
 }else if(process.argv.includes('--payment-adjustments')){
  const {runPaymentAdjustments}=await import('../tests/e2e/payment-adjustments.mjs');
  console.log('PAYMENT_ADJUSTMENTS_RESULT '+JSON.stringify(await runPaymentAdjustments({root,chrome})));
 }else if(process.argv.includes('--payment-intents')){
  const {runPaymentIntents}=await import('../tests/e2e/payment-intents.mjs');
  console.log('PAYMENT_INTENTS_RESULT '+JSON.stringify(await runPaymentIntents({root,chrome})));
 }else if(process.argv.includes('--paypal-giving')){
  const {runPayPalGiving}=await import('../tests/e2e/paypal-giving.mjs');
  console.log('PAYPAL_GIVING_RESULT '+JSON.stringify(await runPayPalGiving({root,chrome})));
 }else if(process.argv.includes('--service-tasks')){
  const {runServiceTasks}=await import('../tests/e2e/service-tasks.mjs');
  console.log('SERVICE_TASKS_RESULT '+JSON.stringify(await runServiceTasks({root,chrome})));
 }else if(process.argv.includes('--service-deadlines')){
  const {runServiceDeadlines}=await import('../tests/e2e/service-deadlines.mjs');
  console.log('SERVICE_DEADLINES_RESULT '+JSON.stringify(await runServiceDeadlines({root,chrome})));
 }else if(process.argv.includes('--service-cases')){
  const {runServiceCases}=await import('../tests/e2e/service-cases.mjs');
  console.log('SERVICE_CASES_RESULT '+JSON.stringify(await runServiceCases({root,chrome})));
 }else if(process.argv.includes('--membership-dues')){
  const {runMembershipDues}=await import('../tests/e2e/membership-dues.mjs');
  console.log('MEMBERSHIP_DUES_RESULT '+JSON.stringify(await runMembershipDues({root,chrome})));
 }else if(process.argv.includes('--membership-self')){
  const {runMembershipSelf}=await import('../tests/e2e/membership-self.mjs');
  console.log('MEMBERSHIP_SELF_RESULT '+JSON.stringify(await runMembershipSelf({root,chrome})));
 }else if(process.argv.includes('--membership-terms')){
  const {runMembershipTerms}=await import('../tests/e2e/membership-terms.mjs');
  console.log('MEMBERSHIP_TERMS_RESULT '+JSON.stringify(await runMembershipTerms({root,chrome})));
 }else if(process.argv.includes('--marketing-results')){
  const {runMarketingResults}=await import('../tests/e2e/marketing-results.mjs');
  console.log('MARKETING_RESULTS_RESULT '+JSON.stringify(await runMarketingResults({root,chrome})));
 }else if(process.argv.includes('--marketing-runs')){
  const {runMarketingRuns}=await import('../tests/e2e/marketing-runs.mjs');
  console.log('MARKETING_RUNS_RESULT '+JSON.stringify(await runMarketingRuns({root,chrome})));
 }else if(process.argv.includes('--marketing-campaigns')){
  const {runMarketingCampaigns}=await import('../tests/e2e/marketing-campaigns.mjs');
  console.log('MARKETING_CAMPAIGNS_RESULT '+JSON.stringify(await runMarketingCampaigns({root,chrome})));
 }else if(process.argv.includes('--marketing-definitions')){
  const {runMarketingDefinitions}=await import('../tests/e2e/marketing-definitions.mjs');
  console.log('MARKETING_DEFINITIONS_RESULT '+JSON.stringify(await runMarketingDefinitions({root,chrome})));
 }else if(process.argv.includes('--marketing-consent')){
  const {runMarketingConsent}=await import('../tests/e2e/marketing-consent.mjs');
  console.log('MARKETING_CONSENT_RESULT '+JSON.stringify(await runMarketingConsent({root,chrome})));
 }else if(process.argv.includes('--volunteer-applications')){
  const {runVolunteerApplications}=await import('../tests/e2e/volunteer-applications.mjs');
  console.log('VOLUNTEER_APPLICATIONS_RESULT '+JSON.stringify(await runVolunteerApplications({root,chrome})));
 }else if(process.argv.includes('--volunteer-pages')){
  const {runVolunteerPages}=await import('../tests/e2e/volunteer-pages.mjs');
  console.log('VOLUNTEER_PAGES_RESULT '+JSON.stringify(await runVolunteerPages({root,chrome})));
 }else if(process.argv.includes('--volunteer-reminders')){
  const {runVolunteerReminders}=await import('../tests/e2e/volunteer-reminders.mjs');
  console.log('VOLUNTEER_REMINDERS_RESULT '+JSON.stringify(await runVolunteerReminders({root,chrome})));
 }else if(process.argv.includes('--volunteer-self')){
  const {runVolunteerSelf}=await import('../tests/e2e/volunteer-self.mjs');
  console.log('VOLUNTEER_SELF_RESULT '+JSON.stringify(await runVolunteerSelf({root,chrome})));
 }else if(process.argv.includes('--volunteer-hours')){
  const {runVolunteerHours}=await import('../tests/e2e/volunteer-hours.mjs');
  console.log('VOLUNTEER_HOURS_RESULT '+JSON.stringify(await runVolunteerHours({root,chrome})));
 }else if(process.argv.includes('--volunteer-scheduling')){
  const {runVolunteerScheduling}=await import('../tests/e2e/volunteer-scheduling.mjs');
  console.log('VOLUNTEER_SCHEDULING_RESULT '+JSON.stringify(await runVolunteerScheduling({root,chrome})));
 }else if(process.argv.includes('--event-sponsorships')){
  const {runEventSponsorships}=await import('../tests/e2e/event-sponsorships.mjs');
  console.log('EVENT_SPONSORSHIPS_RESULT '+JSON.stringify(await runEventSponsorships({root,chrome})));
 }else if(process.argv.includes('--event-follow-ups')){
  const {runEventFollowUps}=await import('../tests/e2e/event-follow-ups.mjs');
  console.log('EVENT_FOLLOW_UPS_RESULT '+JSON.stringify(await runEventFollowUps({root,chrome})));
 }else if(process.argv.includes('--event-helpers')){
  const {runEventHelpers}=await import('../tests/e2e/event-helpers.mjs');
  console.log('EVENT_HELPERS_RESULT '+JSON.stringify(await runEventHelpers({root,chrome})));
 }else if(process.argv.includes('--events-registration')){
  const {runEventsRegistration}=await import('../tests/e2e/events-registration.mjs');
  console.log('EVENTS_REGISTRATION_RESULT '+JSON.stringify(await runEventsRegistration({root,chrome})));
 }else if(process.argv.includes('--grants-reminders')){
  const {runGrantsReminders}=await import('../tests/e2e/grants-reminders.mjs');
  console.log('GRANTS_REMINDERS_RESULT '+JSON.stringify(await runGrantsReminders({root,chrome})));
 }else if(process.argv.includes('--grants-awards')){
  const {runGrantsAwards}=await import('../tests/e2e/grants-awards.mjs');
  console.log('GRANTS_AWARDS_RESULT '+JSON.stringify(await runGrantsAwards({root,chrome})));
 }else if(process.argv.includes('--grants-evidence')){
  const {runGrantsEvidence}=await import('../tests/e2e/grants-evidence.mjs');
  console.log('GRANTS_EVIDENCE_RESULT '+JSON.stringify(await runGrantsEvidence({root,chrome})));
 }else if(process.argv.includes('--fundraising-receipts')){
  const {runFundraisingReceipts}=await import('../tests/e2e/fundraising-receipts.mjs');
  console.log('FUNDRAISING_RECEIPTS_RESULT '+JSON.stringify(await runFundraisingReceipts({root,chrome})));
 }else if(process.argv.includes('--fundraising-recognition')){
  const {runFundraisingRecognition}=await import('../tests/e2e/fundraising-recognition.mjs');
  console.log('FUNDRAISING_RECOGNITION_RESULT '+JSON.stringify(await runFundraisingRecognition({root,chrome})));
 }else if(process.argv.includes('--fundraising-import')){
  const {runFundraisingImport}=await import('../tests/e2e/fundraising-import.mjs');
  console.log('FUNDRAISING_IMPORT_RESULT '+JSON.stringify(await runFundraisingImport({root,chrome})));
 }else if(process.argv.includes('--sales-catalog')){
  const {runSalesCatalog}=await import('../tests/e2e/sales-catalog.mjs');
  console.log('SALES_CATALOG_RESULT '+JSON.stringify(await runSalesCatalog({root,chrome})));
 }else if(process.argv.includes('--sales-scales')){
  const {runSalesScales}=await import('../tests/e2e/sales-scales.mjs');
  console.log('SALES_SCALES_RESULT '+JSON.stringify(await runSalesScales({root,chrome})));
 }else if(process.argv.includes('--sales-targets')){
  const {runSalesTargets}=await import('../tests/e2e/sales-targets.mjs');
  console.log('SALES_TARGETS_RESULT '+JSON.stringify(await runSalesTargets({root,chrome})));
 }else if(process.argv.includes('--sales-owners')){
  const {runSalesOwners}=await import('../tests/e2e/sales-owners.mjs');
  console.log('SALES_OWNERS_RESULT '+JSON.stringify(await runSalesOwners({root,chrome})));
 }else if(process.argv.includes('--sales-gifts')){
  const {runOpportunityGifts}=await import('../tests/e2e/opportunity-gifts.mjs');
  console.log('OPPORTUNITY_GIFTS_RESULT '+JSON.stringify(await runOpportunityGifts({root,chrome})));
 }else if(process.argv.includes('--sales-multiple')){
  const {runMultiplePipelines}=await import('../tests/e2e/sales-multiple.mjs');
  console.log('SALES_MULTIPLE_RESULT '+JSON.stringify(await runMultiplePipelines({root,chrome})));
 }else if(process.argv.includes('--sales-pipeline')){
  const {runSalesWorkflow}=await import('../tests/e2e/sales-workflow.mjs');
  console.log('SALES_PIPELINE_RESULT '+JSON.stringify(await runSalesWorkflow({root,chrome})));
 }else if(process.argv.includes('--core-mapped-constituents')){
  const {runMappedConstituents}=await import('../tests/e2e/core-constituent-workflows.mjs');
  console.log('CORE_MAPPED_CONSTITUENTS_RESULT '+JSON.stringify(await runMappedConstituents({root,chrome})));
 }else if(process.argv.includes('--core-constituents')){
  const {runCoreConstituents}=await import('../tests/e2e/core-constituent-workflows.mjs');
  console.log('CORE_CONSTITUENTS_RESULT '+JSON.stringify(await runCoreConstituents({root,chrome})));
 }else if(process.argv.includes('--core-connection')){
  const {runCoreConnection}=await import('../tests/e2e/core-connection-workflows.mjs');
  console.log('CORE_CONNECTION_RESULT '+JSON.stringify(await runCoreConnection({root,chrome})));
 }else if(process.argv.includes('--developer-access')){
  const {runDeveloperAccess}=await import('../tests/e2e/developer-access.mjs');
  console.log('DEVELOPER_ACCESS_RESULT '+JSON.stringify(await runDeveloperAccess({root,chrome})));
 }else if(process.argv.includes('--core-modules')){
  const {runCoreModules}=await import('../tests/e2e/core-module-workflows.mjs');
  console.log('CORE_MODULES_RESULT '+JSON.stringify(await runCoreModules({root,chrome})));
 }else if(process.argv.includes('--core-teams')){
  const {runCoreTeams}=await import('../tests/e2e/core-team-workflows.mjs');
  console.log('CORE_TEAMS_RESULT '+JSON.stringify(await runCoreTeams({root,chrome})));
 }else if(process.argv.includes('--core-invitations')){
  const {runCoreInvitations}=await import('../tests/e2e/core-invitation-workflows.mjs');
  console.log('CORE_INVITE_RESULT '+JSON.stringify(await runCoreInvitations({root,chrome})));
 }else if(process.argv.includes('--core-customization')){
  const {runCoreCustomization}=await import('../tests/e2e/core-customization-workflows.mjs');
  console.log('CORE_CUSTOMIZATION_RESULT '+JSON.stringify(await runCoreCustomization({root,chrome})));
 }else if(process.argv.includes('--core-administration')){
  const {runCoreAdministration}=await import('../tests/e2e/core-administration-workflows.mjs');
  console.log('CORE_ADMINISTRATION_RESULT '+JSON.stringify(await runCoreAdministration({root,chrome})));
 }else if(process.argv.includes('--core-access')){
  const {runCoreAccess}=await import('../tests/e2e/core-access-workflows.mjs');
  console.log('CORE_ACCESS_RESULT '+JSON.stringify(await runCoreAccess({root,chrome})));
 }else if(process.argv.includes('--core-merge')){
  const {runCoreMerge}=await import('../tests/e2e/core-merge-workflows.mjs');
  console.log(`CORE_MERGE_RESULT ${JSON.stringify(await runCoreMerge({root,chrome}))}`);
 }else if(process.argv.includes('--core-task-create')){
  const {runCoreTaskCreate}=await import('../tests/e2e/core-task-create-workflows.mjs');
  console.log(`CORE_TASK_CREATE_RESULT ${JSON.stringify(await runCoreTaskCreate({root,chrome}))}`);
 }else if(process.argv.includes('--core-import-mapping')){
  const {runCoreImportMapping}=await import('../tests/e2e/core-import-mapping-workflows.mjs');
  console.log(`CORE_IMPORT_MAPPING_RESULT ${JSON.stringify(await runCoreImportMapping({root,chrome}))}`);
 }else if(process.argv.includes('--core-tasks')){
  const {runCoreTasks}=await import('../tests/e2e/core-task-workflows.mjs');
  console.log(`CORE_TASKS_RESULT ${JSON.stringify(await runCoreTasks({root,chrome}))}`);
 }else if(process.argv.includes('--core-documents')){
  const {runCoreDocuments}=await import('../tests/e2e/core-document-workflows.mjs');
  console.log(`CORE_DOCUMENTS_RESULT ${JSON.stringify(await runCoreDocuments({root,chrome}))}`);
 }else if(process.argv.includes('--record-links')){
  const {runRecordLinks}=await import('../tests/e2e/record-links.mjs');
  console.log(`RECORD_LINKS_RESULT ${JSON.stringify(await runRecordLinks({root,chrome}))}`);
 }else if(process.argv.includes('--person-page')){
  const {runPersonPage}=await import('../tests/e2e/person-page.mjs');
  console.log(`PERSON_PAGE_RESULT ${JSON.stringify(await runPersonPage({root,chrome}))}`);
 }else if(process.argv.includes('--edit-details')){
  const {runEditDetails}=await import('../tests/e2e/edit-details.mjs');
  console.log(`EDIT_DETAILS_RESULT ${JSON.stringify(await runEditDetails({root,chrome}))}`);
 }else if(process.argv.includes('--contact-permissions')){
  const {runContactPermissions}=await import('../tests/e2e/contact-permissions.mjs');
  console.log(`CONTACT_PERMISSIONS_RESULT ${JSON.stringify(await runContactPermissions({root,chrome}))}`);
 }else if(process.argv.includes('--ai-help')){
  const {runAiHelp}=await import('../tests/e2e/ai-help.mjs');
  console.log(`AI_HELP_RESULT ${JSON.stringify(await runAiHelp({root,chrome}))}`);
 }else if(process.argv.includes('--single-sign-on')){
  const {runSingleSignOn}=await import('../tests/e2e/single-sign-on.mjs');
  console.log(`SINGLE_SIGN_ON_RESULT ${JSON.stringify(await runSingleSignOn({root,chrome}))}`);
 }else if(process.argv.includes('--household')){
  const {runHousehold}=await import('../tests/e2e/household.mjs');
  console.log(`HOUSEHOLD_RESULT ${JSON.stringify(await runHousehold({root,chrome}))}`);
 }else if(process.argv.includes('--core-links')){
  const {runCoreLinks}=await import('../tests/e2e/core-links-workflows.mjs');
  console.log(`CORE_LINKS_RESULT ${JSON.stringify(await runCoreLinks({root,chrome}))}`);
 }else if(process.argv.includes('--core-acceptance')||process.argv.includes('--core-security')){
  const {runCoreAcceptance}=await import('../tests/e2e/core-acceptance.mjs');
  const result=await runCoreAcceptance({root,chrome,securityOnly:process.argv.includes('--core-security')});
  console.log(`CORE_ACCEPTANCE_RESULT ${JSON.stringify(result)}`);
 }else if(process.argv.includes('--cross-reports')){
  const {runCrossReports}=await import('../tests/e2e/cross-reports.mjs');
  console.log(`CROSS_REPORTS_RESULT ${JSON.stringify(await runCrossReports({root,chrome}))}`);
 }else{
 const {runCoreJourney}=await import('../tests/e2e/core-journey.mjs');
 const result=await runCoreJourney({root,chrome});
 console.log(`PRODUCT_E2E_RESULT ${JSON.stringify(result)}`);
 console.log('Product E2E passed: admitted core only (desktop/mobile login, party creation, reload persistence, viewer denial). No other capability pack is certified.');
 }
}catch(error){
 console.error(`Product E2E failed: ${error.stack||error.message}`);
 process.exitCode=1;
}
