import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {CAPABILITY_CATALOG,createModuleService} from '../server/production/moduleService.js';
import {PERSISTENCE_CODES} from '../server/persistence/contract.js';

test('both Grants and Fundraising declare the shared payment guard',()=>{
 for(const code of ['grants','fundraising'])assert.ok(CAPABILITY_CATALOG.find(item=>item.code===code).implementation.migrations.includes('50'));
});

test('Grants evidence declares storage, routes and UI together',()=>{
 const impl=CAPABILITY_CATALOG.find(item=>item.code==='grants').implementation;
 assert.ok(impl.migrations.includes('49'));
 assert.ok(impl.tables.includes('grant_evidence_files'));
 assert.ok(impl.routes.includes('/api/grants/:grantId/evidence'));
 assert.ok(impl.routes.includes('/api/grants/:grantId/evidence/:documentId'));
 assert.ok(impl.ui.includes('src/production/GrantsEvidence.jsx'));
});

const root=new URL('../',import.meta.url);
const read=path=>readFileSync(new URL(path,root),'utf8');

function poolFixture(){
 const rows=new Map(),events=[];
 const session={async query(sql,values=[]){
  if(sql.includes('/*module:lifecycle-lock*/'))return {rows:[{}],rowCount:1};
  if(sql.includes('/*module:list*/'))return {rows:[...rows.values()].map(value=>({...value}))};
  if(sql.includes('/*module:get*/')){const row=rows.get(values[1]);return {rows:row?[{...row}]:[],rowCount:row?1:0};}
  if(sql.includes('/*module:upsert*/')){const previous=rows.get(values[1]),row={tenant_id:values[0],module_key:values[1],state:values[2],config:JSON.parse(values[3]),version:(previous?.version??0)+1,enabled_at:values[2]==='enabled'?(previous?.enabled_at??values[4]):previous?.enabled_at??null,updated_at:values[4]};rows.set(values[1],row);return {rows:[{...row}],rowCount:1};}
  if(sql.includes('/*module:event*/')){events.push({tenantId:values[0],moduleKey:values[2],eventType:values[3],details:JSON.parse(values[5])});return {rows:[],rowCount:1};}
  throw new Error(`Unexpected SQL: ${sql}`);
 }};
 return {rows,events,pool:{withTenantSession:async(_tenant,fn)=>fn(session),withTransaction:async(_tenant,fn)=>fn(session)}};
}

test('Fundraising identifies the private recognition ledger, workspace and both lookup routes',()=>{
 const impl=CAPABILITY_CATALOG.find(item=>item.code==='fundraising').implementation;
 assert.ok(impl.migrations.includes('48'));
 assert.ok(impl.tables.includes('fundraising_recognition_events'));
 assert.ok(impl.routes.includes('/api/fundraising/recognition'));
 assert.ok(impl.routes.includes('/api/fundraising/gifts/:giftId/recognition'));
 assert.ok(impl.ui.includes('src/production/FundraisingRecognition.jsx'));
});

test('Fundraising admission names reviewed imports and their database record',()=>{
 const impl=CAPABILITY_CATALOG.find(item=>item.code==='fundraising').implementation;
 assert.ok(impl.migrations.includes('47'));
 assert.ok(impl.tables.includes('fundraising_gift_imports'));
 assert.ok(impl.routes.includes('/api/fundraising/gift-imports/commit'));
 assert.ok(impl.ui.includes('src/production/FundraisingImport.jsx'));
 assert.ok(impl.routes.includes('/api/fundraising/gift-imports/:batchId'));
 assert.ok(impl.ui.includes('src/production/FundraisingImportHistory.jsx'));
 assert.ok(impl.routes.includes('/api/fundraising/gift-imports/receipt-check'));
 assert.ok(impl.ui.includes('src/production/FundraisingReceiptCheck.jsx'));
 assert.ok(impl.migrations.includes('75'));
 assert.ok(impl.routes.includes('/api/fundraising/pledge-imports'));
});

test('Sales admission identifies team quota and assignment contracts',()=>{
 const sales=CAPABILITY_CATALOG.find(item=>item.code==='sales').implementation;
 assert.ok(sales.migrations.includes('45'));
 assert.ok(sales.tables.includes('sales_team_targets'));
 for(const route of ['/api/crm/sales-targets','/api/crm/subjects/:subjectId/owner'])assert.ok(sales.routes.includes(route));
 for(const component of ['SalesOwner','SalesTargets'])assert.ok(sales.ui.includes('src/production/'+component+'.jsx'));
});

test('Events admits the registration workspace with ticket and attendance history',()=>{
 const impl=CAPABILITY_CATALOG.find(item=>item.code==='events').implementation;
 assert.ok(impl.migrations.includes('51'));
 assert.ok(impl.migrations.includes('52'));
 assert.ok(impl.tables.includes('event_helper_access'));
 assert.ok(impl.routes.includes('/api/event-checkin/events/:eventId/registrations/:registrationId/check-in'));
 assert.ok(impl.ui.includes('src/production/EventHelpers.jsx'));
 assert.ok(read(impl.e2e).includes('--event-helpers'));
 assert.ok(impl.migrations.includes('53'));
 assert.ok(impl.tables.includes('event_follow_ups'));
 assert.ok(impl.routes.includes('/api/events/:eventId/follow-ups'));
 assert.ok(impl.routes.includes('/api/events/:eventId/registrations/:registrationId/follow-up'));
 assert.ok(impl.ui.includes('src/production/EventFollowUps.jsx'));
 assert.ok(read(impl.e2e).includes('--event-follow-ups'));
 assert.ok(impl.migrations.includes('54'));
 for(const table of ['event_sponsorships','event_sponsorship_actions','event_registration_credits','event_gift_links'])assert.ok(impl.tables.includes(table));
 assert.ok(impl.migrations.includes('89'));
 assert.ok(impl.migrations.includes('90'));
 for(const path of ['','/eligible','/:giftId/unlink'])assert.ok(impl.routes.includes('/api/events/:eventId/gifts'+path));
 assert.ok(impl.ui.includes('src/production/EventGifts.jsx'));
 for(const path of ['','/:sponsorshipId/eligible-gifts','/:sponsorshipId/links','/:sponsorshipId/unlink','/:sponsorshipId/benefits'])
  assert.ok(impl.routes.includes('/api/events/:eventId/sponsorships'+path));
 assert.ok(impl.ui.includes('src/production/EventSponsorships.jsx'));
 assert.ok(read(impl.e2e).includes('--event-sponsorships'));
 for(const table of ['event_sessions','event_ticket_types','event_registrations','event_activities','event_requests'])assert.ok(impl.tables.includes(table));
 assert.ok(impl.routes.includes('/api/events/:eventId/registrations/:registrationId/check-in'));
 assert.ok(impl.ui.includes('src/production/EventsWorkspace.jsx'));
 assert.ok(read(impl.e2e).includes('--events-registration'));
});

test('Volunteer scheduling admission includes shifts, waitlist history and browser proof',()=>{
 const impl=CAPABILITY_CATALOG.find(item=>item.code==='volunteer').implementation;
 assert.ok(impl.migrations.includes('93'));
 for(const table of ['volunteer_applications','volunteer_qualification_types','volunteer_qualifications','volunteer_requirements'])assert.ok(impl.tables.includes(table),table);
 for(const path of ['applications','applications/:applicationId/approve','applications/:applicationId/decline','qualification-types','qualification-types/:typeId',
  'people/:partyId/qualifications','qualifications/:qualificationId/renew','qualifications/:qualificationId/revoke',
  'opportunities/:opportunityId/requirements','opportunities/:opportunityId/requirements/:typeId'])assert.ok(impl.routes.includes('/api/volunteer/'+path),path);
 assert.ok(impl.ui.includes('src/production/VolunteerQualifications.jsx'));
 read('src/production/VolunteerQualifications.jsx');
 assert.ok(impl.migrations.includes('55'));
 for(const table of ['volunteer_opportunities','volunteer_shifts','volunteer_signups','volunteer_activities','volunteer_requests'])assert.ok(impl.tables.includes(table));
 for(const path of ['','/:opportunityId','/:opportunityId/shifts','/:opportunityId/shifts/:shiftId/signups',
  '/:opportunityId/shifts/:shiftId/signups/:signupId/cancel','/:opportunityId/close'])
  assert.ok(impl.routes.includes('/api/volunteer/opportunities'+path));
 assert.ok(impl.ui.includes('src/production/VolunteerWorkspace.jsx'));
 assert.ok(read(impl.e2e).includes('--volunteer-scheduling'));
 assert.ok(impl.migrations.includes('56'));
 assert.ok(impl.tables.includes('volunteer_hour_events'));
 const hours='/api/volunteer/opportunities/:opportunityId/hours';
 assert.ok(impl.routes.includes(hours));
 for(const action of ['submit','approve','reject','reverse'])assert.ok(impl.routes.includes(hours+'/:signupId/'+action));
 assert.ok(impl.ui.includes('src/production/VolunteerHours.jsx'));
 assert.ok(read(impl.e2e).includes('--volunteer-hours'));
 assert.ok(impl.migrations.includes('57'));
 assert.ok(impl.tables.includes('volunteer_self_access'));
 assert.ok(impl.routes.includes('/api/volunteer/opportunities/:opportunityId/access'));
 for(const path of ['','/:opportunityId','/:opportunityId/shifts/:shiftId/signup','/:opportunityId/shifts/:shiftId/signups/:signupId/cancel'])
  assert.ok(impl.routes.includes('/api/volunteer-self/opportunities'+path));
 assert.ok(impl.ui.includes('src/production/VolunteerSelf.jsx'));
 assert.ok(read(impl.e2e).includes('--volunteer-self'));
 assert.ok(impl.migrations.includes('58'));
 for(const table of ['volunteer_reminder_rules','volunteer_reminder_preferences'])assert.ok(impl.tables.includes(table));
 for(const path of ['volunteer/opportunities/:opportunityId','volunteer/opportunities/:opportunityId/shifts/:shiftId','volunteer-self/opportunities/:opportunityId'])
  assert.ok(impl.routes.includes('/api/'+path+'/reminders'));
 assert.ok(impl.ui.includes('src/production/VolunteerReminders.jsx'));
 assert.ok(read(impl.e2e).includes('--volunteer-reminders'));
});

test('Marketing access names only implemented contact workflows and their local evidence',()=>{
 const impl=CAPABILITY_CATALOG.find(item=>item.code==='marketing').implementation;
 assert.ok(impl.migrations.includes('59'));
 for(const table of ['marketing_requests'])assert.ok(impl.tables.includes(table));
 // Contact permissions are core: they stay when Marketing is off.
 const core=CAPABILITY_CATALOG.find(item=>item.code==='core').implementation;
 for(const table of ['marketing_contact_events','party_contact_holds'])assert.ok(core.tables.includes(table)&&!impl.tables.includes(table));
 assert.ok(core.migrations.includes('86')&&core.ui.includes('src/production/ContactPermissions.jsx'));
 for(const suffix of ['','/:contactId','/:contactId/decisions'])assert.ok(impl.routes.includes('/api/marketing/contacts'+suffix));
 assert.equal(impl.routes.includes('/api/marketing/*'),false);
 assert.ok(impl.ui.includes('src/production/MarketingWorkspace.jsx'));
 assert.ok(read(impl.e2e).includes('--marketing-consent'));
 assert.ok(impl.migrations.includes('60'));
 assert.ok(impl.ui.includes('src/production/MarketingDefinitions.jsx'));
 for(const table of ['marketing_audiences','marketing_templates'])assert.ok(impl.tables.includes(table));
 for(const path of ['audiences','audiences/:audienceId','audiences/:audienceId/preview','templates','templates/:templateId','templates/:templateId/approve'])
  assert.ok(impl.routes.includes('/api/marketing/'+path));
 assert.ok(read(impl.e2e).includes('--marketing-definitions'));
 assert.ok(impl.migrations.includes('61'));
 for(const table of ['marketing_campaigns','marketing_recipients'])assert.ok(impl.tables.includes(table));
 for(const path of ['campaigns','campaigns/:campaignId','campaigns/:campaignId/approve'])
  assert.ok(impl.routes.includes('/api/marketing/'+path));
 assert.ok(impl.ui.includes('src/production/MarketingCampaigns.jsx'));
 assert.ok(read(impl.e2e).includes('--marketing-campaigns'));
 assert.ok(impl.migrations.includes('62'));
 for(const table of ['marketing_test_runs','marketing_test_events'])assert.ok(impl.tables.includes(table));
 assert.ok(impl.routes.includes('/api/marketing/campaigns/:campaignId/test-run'));
 assert.ok(impl.routes.every(path=>!path.includes('/send')&&!path.includes('/webhook')));
 assert.ok(impl.ui.includes('src/production/MarketingRuns.jsx'));
 assert.ok(read(impl.e2e).includes('--marketing-runs'));
});

test('Intelligence admission includes explicit opt-in and current task checks',()=>{
 const impl=CAPABILITY_CATALOG.find(item=>item.code==='intelligence').implementation;
 assert.ok(impl.migrations.includes('73'));
 for(const table of ['intelligence_policy_events','intelligence_requests'])assert.ok(impl.tables.includes(table));
 for(const path of ['policy','priorities','priorities/:taskId'])assert.ok(impl.routes.includes('/api/intelligence/'+path));
 assert.ok(impl.ui.includes('src/production/IntelligenceWorkspace.jsx'));
 assert.ok(read(impl.e2e).includes('--intelligence-priorities'));
});

test('Payments admission includes provider-disabled inspection and signed test events',()=>{
 const impl=CAPABILITY_CATALOG.find(item=>item.code==='payments').implementation;
 assert.ok(impl.migrations.includes('69'));
 for(const table of ['payment_intents','payment_requests','payment_events'])assert.ok(impl.tables.includes(table));
 for(const path of ['intents','intents/:intentId','intents/:intentId/simulate','intents/:intentId/cancel'])
  assert.ok(impl.routes.includes('/api/payments/'+path));
 assert.ok(impl.ui.includes('src/production/PaymentsWorkspace.jsx'));
 assert.ok(read(impl.e2e).includes('--payment-intents'));
 assert.ok(impl.migrations.includes('70'));
 for(const action of ['refund','dispute','release','loss'])assert.ok(impl.routes.includes('/api/payments/intents/:intentId/'+action));
 assert.ok(read(impl.e2e).includes('--payment-adjustments'));
 assert.ok(impl.migrations.includes('71'));
 for(const suffix of ['','/:settlementId','/:settlementId/match','/:settlementId/unmatch','/:settlementId/post'])
  assert.ok(impl.routes.includes('/api/payments/settlements'+suffix));
 for(const table of ['payment_settlements','payment_postings'])assert.ok(impl.tables.includes(table));
 assert.ok(impl.ui.includes('src/production/PaymentsSettlements.jsx'));
 assert.ok(read(impl.e2e).includes('--payment-settlements'));
 assert.ok(impl.migrations.includes('72'));
 assert.ok(impl.tables.includes('payment_source_events'));
 assert.ok(impl.migrations.includes('88'));
 assert.ok(impl.migrations.includes('89'));
 assert.ok(impl.tables.includes('payment_offline_events'));
 assert.ok(impl.ui.includes('src/production/OfflinePayments.jsx'));
 for(const path of ['/api/payments/offline','/api/payments/offline/:paymentId/void','/api/payment-status'])assert.ok(impl.routes.includes(path));
 for(const path of ['source','candidates'])assert.ok(impl.routes.includes('/api/payments/settlements/:settlementId/'+path));
 assert.ok(read(impl.e2e).includes('--payment-sources'));
});

test('Service admission identifies queue management and the case lifecycle',()=>{
 const impl=CAPABILITY_CATALOG.find(item=>item.code==='service').implementation;
 assert.ok(impl.migrations.includes('91'));
 assert.ok(impl.migrations.includes('66'));
 for(const table of ['service_cases','service_requests','service_queues'])assert.ok(impl.tables.includes(table));
 for(const path of ['queues','queues/:queueId','cases','cases/:caseId',
  ...['assign','move','wait','resume','close','reopen'].map(action=>'cases/:caseId/'+action)])
  assert.ok(impl.routes.includes('/api/service/'+path));
 assert.ok(impl.ui.includes('src/production/ServiceWorkspace.jsx'));
 assert.ok(read(impl.e2e).includes('--service-cases'));
 assert.ok(impl.migrations.includes('67'));
 assert.ok(impl.ui.includes('src/production/ServiceOverview.jsx'));
 for(const suffix of ['overview','cases/:caseId/deadline','cases/:caseId/escalate','cases/:caseId/resolve-escalation'])
  assert.ok(impl.routes.includes('/api/service/'+suffix));
 assert.ok(read(impl.e2e).includes('--service-deadlines'));
 assert.ok(impl.migrations.includes('68'));
 assert.ok(impl.tables.includes('service_case_tasks'));
 assert.ok(impl.routes.includes('/api/service/cases/:caseId/task'));
 assert.ok(read(impl.e2e).includes('--service-tasks'));
});

test('Membership plans and terms are separate from login and workplace access',()=>{
 const impl=CAPABILITY_CATALOG.find(item=>item.code==='membership').implementation;
 assert.ok(impl.migrations.includes('63'));
 for(const table of ['membership_plans','membership_terms','membership_requests'])assert.ok(impl.tables.includes(table));
 for(const suffix of ['plans','plans/:planId','enrollments','enrollments/:enrollmentId','enrollments/:enrollmentId/renew','enrollments/:enrollmentId/cancel'])
  assert.ok(impl.routes.includes('/api/membership/'+suffix));
 assert.ok(impl.ui.includes('src/production/MembershipWorkspace.jsx'));
 assert.ok(read(impl.e2e).includes('--membership-terms'));
 assert.ok(impl.migrations.includes('64'));
 for(const table of ['membership_access_events','membership_renewal_requests'])assert.ok(impl.tables.includes(table));
 for(const path of ['membership/enrollments/:enrollmentId/access','membership/enrollments/:enrollmentId/renewal-request',
   'member-self/enrollments','member-self/enrollments/:enrollmentId/renewal-request'])assert.ok(impl.routes.includes('/api/'+path));
 assert.ok(impl.ui.includes('src/production/MemberSelf.jsx'));
 assert.ok(read(impl.e2e).includes('--membership-self'));
 assert.ok(impl.migrations.includes('65'));
 assert.ok(impl.tables.includes('membership_dues'));
 for(const suffix of ['dues','dues/:termVersion'])assert.ok(impl.routes.includes('/api/membership/enrollments/:enrollmentId/'+suffix));
 assert.ok(impl.ui.includes('src/production/MembershipDues.jsx'));
 assert.ok(read(impl.e2e).includes('--membership-dues'));
});

test('only catalog entries with complete implementation evidence are admitted',()=>{
 const available=CAPABILITY_CATALOG.filter(item=>item.implementationStatus==='available');
 assert.deepEqual(available.map(item=>item.code),['core','sales','marketing','service','events','membership','fundraising','grants','volunteer','payments','intelligence']);
 for(const item of available){
  assert.equal(item.implementation?.status,'available',item.code);
  for(const field of ['migrations','routes','tables','ui','e2e']){
   const value=item.implementation?.[field];
   assert.ok(Array.isArray(value)?value.length>0:typeof value==='string'&&value.length>0,`${item.code} lacks ${field}`);
  }
  assert.ok(existsSync(new URL(item.implementation.e2e,root)),`${item.code} E2E evidence file is missing`);
 }
 for(const item of CAPABILITY_CATALOG.filter(item=>item.implementationStatus!=='available')){
  assert.equal(item.implementation?.status,'unavailable',item.code);
  assert.ok(item.implementation?.operatorAction?.length>20,`${item.code} needs an operator action`);
  assert.equal(item.implementation?.routes?.length??0,0,`${item.code} cannot claim mounted routes`);
 }
});

function incompleteCatalog(){
 return [...CAPABILITY_CATALOG,{code:'unready',version:1,label:'Unready',dependencies:['core']}];
}

test('the production catalog cannot advertise an incomplete implementation',async()=>{
 const f=poolFixture(),tenantId=randomUUID(),service=createModuleService({tenantPool:f.pool,catalog:incompleteCatalog()});
 const core=await service.enable({tenantId,code:'core',expectedVersion:0,reason:'admitted core'});
 assert.equal(core.implementationStatus,'available');
 const before=(await service.list(tenantId)).find(item=>item.code==='unready');
 assert.equal(before.state,'disabled');
 assert.equal(before.implementationStatus,'unavailable');
 await assert.rejects(()=>service.enable({tenantId,code:'unready',expectedVersion:0,reason:'premature unready'}),error=>error.code===PERSISTENCE_CODES.CONFLICT&&/admission/i.test(error.message));
 const after=(await service.list(tenantId)).find(item=>item.code==='unready');
 assert.equal(after.capabilities.includes('read'),false);
 assert.ok(after.unavailableReason);
 assert.equal(f.events.at(-1).eventType,'enable_failed');
 assert.equal(f.events.at(-1).moduleKey,'unready');
});

test('a declared status cannot replace evidence, even for a previously enabled module',async()=>{
 const source=CAPABILITY_CATALOG.find(item=>item.code==='intelligence');
 for(const delta of [{status:'unavailable'},{routes:[]},{migrations:null},{ui:[' ']},{tables:undefined},{e2e:''}]){
  const f=poolFixture(),tenantId=randomUUID(),code=source.code;
  const catalog=CAPABILITY_CATALOG.map(item=>item!==source?item:{...item,implementation:{...item.implementation,...delta}});
  const service=createModuleService({tenantPool:f.pool,catalog});
  f.rows.set(code,{tenant_id:tenantId,module_key:code,state:'enabled',config:{},version:1});
  assert.equal((await service.authorize({tenantId,code,action:'read'})).allowed,false);
  const row=(await service.list(tenantId)).find(item=>item.code===code);
  assert.equal(row.implementationStatus,'unavailable');
  assert.equal(row.implementation.status,'unavailable');
  assert.ok(row.unavailableReason);
 }
});

test('stored enabled states do not bypass unavailable dependency evidence',async()=>{
 const f=poolFixture(),tenantId=randomUUID();
 const catalog=CAPABILITY_CATALOG.map(item=>item.code==='core'?{...item,implementation:null}:item);
 const service=createModuleService({tenantPool:f.pool,catalog});
 for(const code of ['core','intelligence'])f.rows.set(code,{tenant_id:tenantId,module_key:code,state:'enabled',config:{},version:1});
 assert.equal((await service.authorize({tenantId,code:'intelligence',action:'read'})).allowed,false);
 await assert.rejects(()=>service.enable({tenantId,code:'intelligence',expectedVersion:1,reason:'recheck dependency'}),error=>error.code===PERSISTENCE_CODES.CONFLICT);
});

test('an old enabled row is still non-callable when its implementation is not admitted',async()=>{
 const f=poolFixture(),tenantId=randomUUID(),service=createModuleService({tenantPool:f.pool,catalog:incompleteCatalog()});
 f.rows.set('unready',{tenant_id:tenantId,module_key:'unready',state:'enabled',config:{},version:1,enabled_at:'2026-01-01T00:00:00.000Z',updated_at:'2026-01-01T00:00:00.000Z'});
 const unavailable=(await service.list(tenantId)).find(item=>item.code==='unready');
 assert.equal(unavailable.state,'enabled');
 assert.equal(unavailable.implementationStatus,'unavailable');
 assert.deepEqual(unavailable.capabilities,[]);
 assert.equal((await service.authorize({tenantId,code:'unready',action:'read'})).allowed,false);
});

test('production imports contain no evaluator data layer or synthetic fallback',()=>{
 const files=['server/production/moduleService.js','server/production/app.js','src/production/CrmWorkspace.jsx','src/production/ProductionApp.jsx'];
 for(const file of files){
  const text=read(file);
  assert.doesNotMatch(text,/syntheticEvaluationClient|syntheticFundraising|syntheticGrants|persistence\/sqlite|server\/app\.js/,file);
 }
});

test('Core implementation evidence includes the current access, recovery and work-report contracts',()=>{
 const core=CAPABILITY_CATALOG.find(item=>item.code==='core').implementation;
 for(let version=29;version<=41;version++)assert.ok(core.migrations.includes(String(version)),'Missing Core migration '+version);
 assert.ok(core.routes.includes('/api/v1/relationships'));
 assert.match(read('server/production/crmConnectionRoutes.js'),/app\.get\('\/api\/v1\/relationships'/);
 for(const table of ['core_teams','core_team_members','core_roles'])assert.ok(core.tables.includes('wimblo_platform.'+table));
 for(const component of ['ConstituentImport','InvitationAcceptance','WorkspaceConnection','WorkspaceInvitations','WorkspaceTeams','ReportSchedules']){
  assert.ok(core.ui.includes('src/production/'+component+'.jsx'),component);
 }
 for(const file of core.ui)assert.ok(existsSync(new URL(file,root)),file);
});
