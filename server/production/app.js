import {installMetrics} from '../prometheusMetrics.js';
import {MERGED_MESSAGE} from './partyGroup.js';
import {createCrmDirectoryService} from './crmDirectoryService.js';
import {installCrmDirectoryRoutes} from './crmDirectoryRoutes.js';
import {createCrmCustomizationService} from './crmCustomizationService.js';
import {installCrmCustomizationRoutes} from './crmCustomizationRoutes.js';
import {createCrmConnectionService} from './crmConnectionService.js';
import {installCrmConnectionRoutes} from './crmConnectionRoutes.js';
import {createApiKeys} from './publicApi/keys.js';
import {createWebhooks} from './publicApi/webhooks.js';
import {createWebhookSender} from './publicApi/outbound.js';
import {installApiManagementRoutes,installPublicApiRoutes} from './publicApi/routes.js';
import {createCrmNoticeService} from './crmNoticeService.js';
import {installCrmNoticeRoutes} from './crmNoticeRoutes.js';
import {createCrmReportScheduleService} from './crmReportScheduleService.js';
import {installCrmReportScheduleRoutes} from './crmReportScheduleRoutes.js';
import {createCrmDocumentRepository} from './crmDocumentRepository.js';
import {createCrmMergeService} from './crmMergeService.js';
import {installCrmMergeRoutes} from './crmMergeRoutes.js';
import {installPersonSectionRoutes} from './personSections.js';
import {createCrmDocumentService} from './crmDocumentService.js';
import {createScannerHealth} from './scannerHealth.js';
import {installCrmDocumentRoutes} from './crmDocumentRoutes.js';
import express from 'express';
import helmet from 'helmet';
import {join} from 'node:path';
import {createHash,createHmac} from 'node:crypto';
import {isIPv6} from 'node:net';
import {hashPassword as passwordHash,verifyPassword} from './passwordHash.js';
import {createControlRepository} from './controlRepository.js';
import {createIdentityService} from './identityService.js';
import {createGlobalMfaService} from './mfaService.js';
import {createSessionService} from './sessionService.js';
import {createModuleService,requireModule} from './moduleService.js';
import {createCrmRepository} from './crmRepository.js';
import {createCrmService} from './crmService.js';
import {createCrmReportingService} from './crmReportingService.js';
import {createCrmImportService} from './crmImportService.js';
import {createJobRepository} from './jobRepository.js';
import {installSalesQuoteDraftRoutes} from './salesQuoteDrafts.js';
import {installRecognitionRoutes} from './fundraisingRecognitionRoutes.js';
import {installGiftImportRoutes} from './fundraisingImport.js';
import {installSalesTargetRoutes} from './salesTargets.js';
import {installSalesCatalogRoutes} from './salesCatalog.js';
import {installCrmRoutes} from './crmRoutes.js';
import {installAiRoutes} from './ai/aiRoutes.js';
import {createAiService} from './ai/aiService.js';
import {createAiRepository} from './ai/aiRepository.js';
import {createAiModelClient} from './ai/modelClient.js';
import {installCrmCrossReportRoutes} from './crmCrossReportRoutes.js';
import {installHomeTotalsRoutes} from './homeTotals.js';
import {installProductionAuthRoutes} from './authRoutes.js';
import {createPasswordResets,derivePasswordResetSecret} from './passwordReset.js';
import {installPlatformRoutes} from './platformRoutes.js';
import {installModuleRoutes} from './moduleRoutes.js';
import {createFunctionControls} from './functionControls.js';
import {createSsoRepository} from './ssoRepository.js';
import {createSsoService} from './ssoService.js';
import {productionSsoNetwork} from './ssoNetwork.js';
import {FUNCTIONS} from './functionCatalog.js';
import {createFundraisingRepository} from './fundraisingRepository.js';
import {createFundraisingService} from './fundraisingService.js';
import {installFundraisingRoutes} from './fundraisingRoutes.js';
import {createFundraisingSummary} from './fundraisingSummary.js';
import {createFundraisingRetention} from './fundraisingRetention.js';
import {createAccountingExport} from './accountingExport.js';
import {parseBackupKey} from '../backup.js';
import {createQuickBooksClient} from './quickbooks/quickbooksClient.js';
import {createQuickBooksSync} from './quickbooks/quickbooksService.js';
import {installQuickBooksRoutes} from './quickbooks/quickbooksRoutes.js';
import {createFundraisingReceiptService} from './fundraisingReceipts.js';
import {installFundraisingReceiptRoutes} from './fundraisingReceiptRoutes.js';
import {createAnnualReceiptService} from './fundraisingAnnualReceipts.js';
import {createFundraisingStatementService} from './fundraisingStatements.js';
import {createFundraisingReconciliationService} from './fundraisingReconciliation.js';
import {createFundraisingDocumentService} from './fundraisingDocuments.js';
import {disabledPaymentProvider} from './providers/paymentProvider.js';
import {createPaymentSettlementService} from './paymentSettlements.js';
import {installPaymentSettlementRoutes} from './paymentSettlementRoutes.js';
import {createPaymentSourceService} from './paymentSources.js';
import {installPaymentSourceRoutes} from './paymentSourceRoutes.js';
import {createOfflinePaymentService} from './paymentOffline.js';
import {installPaymentOfflineRoutes} from './paymentOfflineRoutes.js';
import {createPaymentStatusService} from './paymentStatus.js';
import {installPaymentStatusRoutes} from './paymentStatusRoutes.js';
import {createGivingRepository} from './giving/givingRepository.js';
import {createDonationQueue,createGivingService} from './giving/givingService.js';
import {createStripeConnector} from './giving/stripeConnector.js';
import {createOnlineGiving,createPayPalGiving} from './giving/onlineGiving.js';
import {installDonationQueueRoutes,installGivingPublicRoutes,installGivingRoutes,installReportedDonationRoute} from './giving/givingRoutes.js';
import {createReportedDonationService} from './giving/reportedDonations.js';
import {createVolunteerApplicationRepository} from './volunteerApplications/applicationRepository.js';
import {createVolunteerApplicationService} from './volunteerApplications/applicationService.js';
import {installVolunteerApplicationPublicRoutes,installVolunteerApplicationRoutes} from './volunteerApplications/applicationRoutes.js';
import {createRegistrationRepository} from './registration/registrationRepository.js';
import {createRegistrationService} from './registration/registrationService.js';
import {installRegistrationRoutes} from './registration/registrationRoutes.js';
import {createIntelligenceService} from './intelligenceService.js';
import {installIntelligenceRoutes} from './intelligenceRoutes.js';
import {createPaymentService} from './paymentService.js';
import {installPaymentRoutes} from './paymentRoutes.js';
import {disabledMarketingProvider} from './providers/marketingProvider.js';
import {createMemberSelfService} from './memberSelf.js';
import {installMemberSelfRoutes} from './memberSelfRoutes.js';
import {createMembershipDuesService} from './membershipDues.js';
import {installMembershipDuesRoutes} from './membershipDuesRoutes.js';
import {createServiceTaskService} from './serviceTasks.js';
import {installServiceTaskRoutes} from './serviceTaskRoutes.js';
import {createServiceDesk} from './serviceDesk.js';
import {installServiceRoutes} from './serviceRoutes.js';
import {createMembershipService} from './membershipService.js';
import {installMembershipRoutes} from './membershipRoutes.js';
import {createMarketingResultsService} from './marketingResults.js';
import {installMarketingResultsRoutes} from './marketingResultsRoutes.js';
import {createMarketingRunService} from './marketingRuns.js';
import {createMarketingSendService} from './marketingSends.js';
import {installMarketingSendRoutes} from './marketingSendRoutes.js';
import {createTwilioProvider} from './texting/smsProvider.js';
import {createSmsSecrets} from './texting/smsSecrets.js';
import {createTextingService} from './texting/textingService.js';
import {createTextingWebhooks} from './texting/textingWebhooks.js';
import {installTextingRoutes,installTextingWebhookRoutes} from './texting/textingRoutes.js';
import {createCampaignUnsubscribeService,installCampaignUnsubscribeRoutes} from './campaignUnsubscribe.js';
import {createDonorPortalService} from './donorPortal/donorPortalService.js';
import {createAutomationService} from './automationService.js';
import {installAutomationRoutes} from './automationRoutes.js';
import {installDonorPortalPublicRoutes,installDonorPortalRoutes} from './donorPortal/donorPortalRoutes.js';
import {installMarketingRunRoutes} from './marketingRunRoutes.js';
import {createMarketingCampaignService} from './marketingCampaigns.js';
import {installMarketingCampaignRoutes} from './marketingCampaignRoutes.js';
import {createMarketingDefinitionService} from './marketingDefinitions.js';
import {installMarketingDefinitionRoutes} from './marketingDefinitionRoutes.js';
import {createMarketingService} from './marketingService.js';
import {createContactPermissionService} from './contactPermissionService.js';
import {installContactPermissionRoutes} from './contactPermissionRoutes.js';
import {createCrmHouseholds} from './crmHouseholds.js';
import {installHouseholdRoutes} from './crmHouseholdRoutes.js';
import {installMarketingRoutes} from './marketingRoutes.js';
import {createVolunteerReminderService} from './volunteerReminders.js';
import {installVolunteerReminderRoutes} from './volunteerReminderRoutes.js';
import {createVolunteerSelfService} from './volunteerSelf.js';
import {installVolunteerSelfRoutes} from './volunteerSelfRoutes.js';
import {createVolunteerHoursService} from './volunteerHours.js';
import {installVolunteerHourRoutes} from './volunteerHourRoutes.js';
import {createVolunteerRepository} from './volunteerRepository.js';
import {createVolunteerService} from './volunteerService.js';
import {installVolunteerRoutes} from './volunteerRoutes.js';
import {createEventsRepository} from './eventsRepository.js';
import {createEventsService} from './eventsService.js';
import {createEventSponsorshipService} from './eventSponsorships.js';
import {installEventSponsorshipRoutes} from './eventSponsorshipRoutes.js';
import {createEventGiftService,installEventGiftRoutes} from './eventGifts.js';
import {createOpportunityGiftService,installOpportunityGiftRoutes} from './opportunityGifts.js';
import {createEventFollowUpService} from './eventFollowUps.js';
import {installEventFollowUpRoutes} from './eventFollowUpRoutes.js';
import {createEventHelperService} from './eventHelpers.js';
import {installEventHelperRoutes,ordinaryTenantSession} from './eventHelperRoutes.js';
import {installEventsRoutes} from './eventsRoutes.js';
import {createEventCreditService} from './eventCredits.js';
import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../../shared/signInAgain.js';
import {createGrantsRepository} from './grantsRepository.js';
import {createGrantsService,giftReaderFor} from './grantsService.js';
import {createGrantEvidenceService} from './grantEvidence.js';
import {installGrantEvidenceRoutes} from './grantEvidenceRoutes.js';
import {installGrantsRoutes} from './grantsRoutes.js';
import {createGrantsSummary} from './grantsSummary.js';
import {createSensitiveAuditService} from './sensitiveAuditService.js';
import {installOperatorAuditRoutes} from './operatorAuditRoutes.js';

// The key a source address is counted under. One host usually holds a whole IPv6 /64, so that is one key; IPv4, also in its IPv4-mapped form, stays one per address.
export function addressKey(ip){
 const address=String(ip||'unknown').split('%')[0];
 if(!isIPv6(address))return `ip:${address}`;
 // The URL parser writes every spelling of an IPv6 address one way.
 const [head,tail='']=new URL(`http://[${address}]`).hostname.slice(1,-1).split('::');
 const left=head?head.split(':'):[],right=tail?tail.split(':'):[];
 const groups=[...left,...Array(8-left.length-right.length).fill('0'),...right];
 if(groups.slice(0,6).join(':')==='0:0:0:0:0:ffff')return `ip:${address}`;
 return `ip:${groups.slice(0,4).join(':')}::/64`;
}

const ipKey=req=>addressKey(req.ip);
const nowMs=clock=>{const value=clock();const date=value instanceof Date?value:new Date(value);if(Number.isNaN(date.getTime()))throw new TypeError('Production clock is invalid.');return date.getTime();};
const derivedSecret=(secret,purpose)=>createHmac('sha256',secret).update(`wimblo/${purpose}/v1`).digest('base64url');

// shortcut: counters live in this process, so every limit multiplies by the instance count. render.yaml pins numInstances: 1; move the counters to the database before raising it.
function createRateLimit({clock,limit=10,windowMs=5*60_000,maxKeys=10_000,keyFor=ipKey,rejectAtCapacity=false,onlyAccepted=false,onRefuse=()=>{}}){
 const buckets=new Map();let capacityReportedUntil=0;
 return (req,res,next)=>{
  const time=nowMs(clock),key=String(keyFor(req));let bucket=buckets.get(key);
  if(bucket?.resetAt<=time){buckets.delete(key);bucket=null;}
  if(!bucket){for(const [candidate,value] of buckets)if(value.resetAt<=time)buckets.delete(candidate);if(buckets.size>=maxKeys){if(rejectAtCapacity){if(time>=capacityReportedUntil){capacityReportedUntil=time+windowMs;onRefuse(req,res);}res.setHeader('RateLimit-Limit',String(limit));res.setHeader('RateLimit-Remaining','0');res.setHeader('RateLimit-Reset',String(Math.ceil((time+windowMs)/1000)));res.setHeader('Retry-After',String(Math.max(1,Math.ceil(windowMs/1000))));return res.status(429).json({error:'Too many requests. Please try again shortly.',code:'RATE_LIMITED'});}buckets.delete(buckets.keys().next().value);}bucket={count:0,resetAt:time+windowMs};buckets.set(key,bucket);}
  bucket.count++;
  // A request that is refused after all gives its place back.
  if(onlyAccepted)res.once('finish',()=>{if(res.statusCode>=300&&!--bucket.count&&buckets.get(key)===bucket)buckets.delete(key);});
  res.setHeader('RateLimit-Limit',String(limit));res.setHeader('RateLimit-Remaining',String(Math.max(0,limit-bucket.count)));res.setHeader('RateLimit-Reset',String(Math.ceil(bucket.resetAt/1000)));
  if(bucket.count>limit){if(!bucket.reported){bucket.reported=true;onRefuse(req,res);}res.setHeader('Retry-After',String(Math.max(1,Math.ceil((bucket.resetAt-time)/1000))));return res.status(429).json({error:'Too many requests. Please try again shortly.',code:'RATE_LIMITED'});}
  next();
 };
}

function defaultServices({paymentProvider,marketingProvider,config,controlPool,tenantPool,clock,objectStoreForTenant,scanDocument,scanner,deliverInvitation,deliverPasswordReset,deliverReceipt,deliverCampaign,deliverDonorLink,noticeReceiver,paypalFetch,smsProvider,quickbooksFetch}){
 const smsSecrets=createSmsSecrets(config.mfaEncryptionKey);
 const repository=createControlRepository({pool:controlPool,clock:()=>new Date(nowMs(clock))});
 const controlRepository=createControlRepository({pool:controlPool,clock:()=>new Date(nowMs(clock))});
 const auditService=createSensitiveAuditService({tenantPool,clock:()=>new Date(nowMs(clock))});
 const moduleService=createModuleService({tenantPool,auditService,clock:()=>new Date(nowMs(clock))});
 const identityService=createIdentityService({repository,tenantPool,moduleService,deliverInvitation,invitationLinkOrigin:config.invitationDelivery==='link'?config.appOrigin:null,passwordHash,verifyPassword,invitationSecret:derivedSecret(config.sessionSecret,'invitation-signing'),clock:()=>new Date(nowMs(clock))});
 const passwordResetService=createPasswordResets({repository,secret:derivePasswordResetSecret(config.sessionSecret),linkOrigin:config.appOrigin,deliver:deliverPasswordReset,passwordHash,clock:()=>new Date(nowMs(clock))});
 const jobRepository=createJobRepository({tenantPool,clock:()=>new Date(nowMs(clock))});
 const crmRepository=createCrmRepository({tenantPool,jobRepository,auditService,clock:()=>new Date(nowMs(clock))});
 const fundraisingRepository=createFundraisingRepository({tenantPool,jobRepository,auditService,clock:()=>new Date(nowMs(clock))});
 const volunteerRepository=createVolunteerRepository({tenantPool,moduleService,auditService,clock:()=>new Date(nowMs(clock))});
 const volunteerApplicationService=createVolunteerApplicationService({open:tenantId=>functionControls.on(tenantId,'volunteer.applications'),
  repository:createVolunteerApplicationRepository({tenantPool,moduleService,auditService,crmRepository})});
 const eventsRepository=createEventsRepository({tenantPool,moduleService,auditService,clock:()=>new Date(nowMs(clock))});
 const grantsRepository=createGrantsRepository({tenantPool,jobRepository,auditService,clock:()=>new Date(nowMs(clock))});
 const fundraisingService=createFundraisingService({repository:fundraisingRepository,moduleService,summary:createFundraisingSummary({tenantPool,moduleService,clock:()=>new Date(nowMs(clock))}),
  retention:createFundraisingRetention({tenantPool,moduleService,clock:()=>new Date(nowMs(clock))}),
  accountingExport:createAccountingExport({tenantPool,moduleService,clock:()=>new Date(nowMs(clock))})});
 const functionControls=createFunctionControls({controlPool}),open=key=>tenantId=>functionControls.on(tenantId,key);
 const automationService=createAutomationService({open:async tenantId=>await open('core.automations')(tenantId)&&open('core.tasks')(tenantId),tenantPool,moduleService,auditService,crmRepository,controlRepository,clock:()=>new Date(nowMs(clock))});
 const registrationService=createRegistrationService({open:open('events.online'),repository:createRegistrationRepository({tenantPool}),connector:config.giving?createStripeConnector(config.giving):null,appOrigin:config.appOrigin});
 const givingRepository=createGivingRepository({tenantPool,moduleService,auditService});
 const givingOptions={open:open('fundraising.online'),onEvent:tenantId=>automationService.nudge(tenantId,{force:true}),appOrigin:config.appOrigin};
 const stripeGiving=config.giving?createGivingService({...givingOptions,registrations:registrationService,repository:givingRepository,connector:createStripeConnector(config.giving),offerMonthly:config.giving.monthly}):null;
 // PayPal is wired whether or not it takes new gifts (PAYPAL_GIVING): monthly gifts already running must be stoppable
 // and PayPal's events about money already given must arrive.
 const offerMonthly=Boolean(config.giving?.monthly||config.paypalGiving?.monthly);
 const givingService=config.mfaEncryptionKey?createOnlineGiving({records:givingRepository,stripe:stripeGiving&&{service:stripeGiving,repository:givingRepository},
  paypal:createPayPalGiving({...givingOptions,tenantPool,moduleService,auditService,secretKey:config.mfaEncryptionKey,offerMonthly,accepting:Boolean(config.paypalGiving),fetch:paypalFetch}),
  appOrigin:config.appOrigin,offerMonthly,open:givingOptions.open}):stripeGiving;
 const crmConnectionService=createCrmConnectionService({open:async(tenantId,reading)=>{const mode=await functionControls.mode(tenantId,'core.connections');return mode==='on'||(reading&&mode==='read_only');},tenantPool,clock,auditService,secret:derivedSecret(config.sessionSecret,'crm-connection'),receiver:noticeReceiver});
 // Without the three QuickBooks settings the screen says so; disconnecting and the history still work.
 const quickbooksSync=createQuickBooksSync({tenantPool,moduleService,appOrigin:config.appOrigin,clock:()=>new Date(nowMs(clock)),
  client:config.quickbooks?createQuickBooksClient({clientId:config.quickbooks.clientId,clientSecret:config.quickbooks.clientSecret,...(quickbooksFetch?{fetchImpl:quickbooksFetch}:{})}):null,
  tokenKey:config.quickbooks?parseBackupKey(config.quickbooks.tokenKey):null});
 return {
  quickbooksSync,
  controlRepository,functionControls,crmRepository,
  apiKeys:createApiKeys({tenantPool,auditService,secret:derivedSecret(config.sessionSecret,'api-key'),clock:()=>new Date(nowMs(clock))}),
  apiWebhooks:createWebhooks({tenantPool,auditService,secret:derivedSecret(config.sessionSecret,'webhook-signing'),sender:createWebhookSender(),open:open('core.connections'),clock:()=>new Date(nowMs(clock))}),
  apiCursorSecret:derivedSecret(config.sessionSecret,'api-cursor'),
  identityService,passwordResetService,
  mfaService:createGlobalMfaService({repository,key:config.mfaEncryptionKey,clock:()=>nowMs(clock),issuer:'Wimblo'}),
  sessionService:createSessionService({repository,clock:()=>nowMs(clock),cookieName:config.cookieName}),
  moduleService,
  auditService,
  crmRepository,
  fundraisingRepository,
  fundraisingService,
  grantsRepository,
  // Grants reads gifts only through the fundraising service (which authorizes fundraising itself); without it, links are forbidden and reconciliation is unavailable.
  memberSelfService:createMemberSelfService({tenantPool,moduleService,auditService,controlRepository,clock:()=>new Date(nowMs(clock))}),
  membershipDuesService:createMembershipDuesService({tenantPool,moduleService,auditService,clock:()=>new Date(nowMs(clock))}),
  serviceTaskService:createServiceTaskService({tenantPool,moduleService,auditService,crmRepository,clock:()=>new Date(nowMs(clock))}),
  serviceDesk:createServiceDesk({tenantPool,moduleService,auditService,clock:()=>new Date(nowMs(clock))}),
  membershipService:createMembershipService({tenantPool,moduleService,auditService,crmRepository,clock:()=>new Date(nowMs(clock))}),
  paymentSettlementService:createPaymentSettlementService({tenantPool,moduleService,auditService,provider:paymentProvider,clock:()=>new Date(nowMs(clock))}),
  paymentOfflineService:createOfflinePaymentService({tenantPool,moduleService,auditService,clock:()=>new Date(nowMs(clock))}),
  paymentStatusService:createPaymentStatusService({tenantPool,auditService}),
  paymentSourceService:createPaymentSourceService({tenantPool,moduleService,auditService,provider:paymentProvider,clock:()=>new Date(nowMs(clock))}),
  registrationService,
  givingService,
  donationQueue:createDonationQueue({repository:givingRepository,createGift:fundraisingService.createGift}),
  reportedDonationService:createReportedDonationService({connectionService:crmConnectionService}),
  automationService,
  donorPortalService:createDonorPortalService({open:async tenantId=>await functionControls.mode(tenantId,'fundraising.portal')!=='off',tenantPool,moduleService,auditService,appOrigin:config.appOrigin,deliver:deliverDonorLink,stopMonthly:givingService?.stopMonthlyFor}),
  intelligenceService:createIntelligenceService({tenantPool,moduleService,auditService,
   proofSecret:Buffer.from(derivedSecret(config.sessionSecret,'task-priority-review'),'base64url'),clock:()=>new Date(nowMs(clock))}),
  paymentService:createPaymentService({tenantPool,moduleService,auditService,provider:paymentProvider,clock:()=>new Date(nowMs(clock))}),
  marketingRunService:createMarketingRunService({tenantPool,moduleService,auditService,provider:marketingProvider,clock:()=>new Date(nowMs(clock))}),
  marketingSendService:createMarketingSendService({tenantPool,moduleService,auditService,deliverCampaign,clock:()=>new Date(nowMs(clock))}),
  textingService:createTextingService({tenantPool,moduleService,auditService,smsProvider,secrets:smsSecrets,appOrigin:config.appOrigin,clock:()=>new Date(nowMs(clock))}),
  textingWebhooks:createTextingWebhooks({tenantPool,smsProvider,secrets:smsSecrets,appOrigin:config.appOrigin,clock:()=>new Date(nowMs(clock))}),
  campaignUnsubscribeService:createCampaignUnsubscribeService({tenantPool,clock:()=>new Date(nowMs(clock))}),
  marketingResultsService:createMarketingResultsService({tenantPool,moduleService,auditService,clock:()=>new Date(nowMs(clock))}),
  marketingCampaignService:createMarketingCampaignService({tenantPool,moduleService,auditService,clock:()=>new Date(nowMs(clock))}),
  marketingDefinitionService:createMarketingDefinitionService({tenantPool,moduleService,auditService,clock:()=>new Date(nowMs(clock))}),
  marketingService:createMarketingService({tenantPool,moduleService,auditService,clock:()=>new Date(nowMs(clock))}),
  contactPermissionService:createContactPermissionService({tenantPool,moduleService,auditService,controlRepository,clock:()=>new Date(nowMs(clock))}),
  householdService:createCrmHouseholds({tenantPool,moduleService,auditService,clock:()=>new Date(nowMs(clock))}),
  volunteerReminderService:createVolunteerReminderService({tenantPool,moduleService,auditService,clock:()=>new Date(nowMs(clock))}),
  volunteerSelfService:createVolunteerSelfService({tenantPool,moduleService,auditService,controlRepository,clock:()=>new Date(nowMs(clock))}),
  volunteerHoursService:createVolunteerHoursService({tenantPool,moduleService,auditService,clock:()=>new Date(nowMs(clock))}),
  volunteerService:createVolunteerService({repository:volunteerRepository}),volunteerApplicationService,
  eventsService:createEventsService({repository:eventsRepository,connector:config.giving?createStripeConnector(config.giving):null,registrations:registrationService}),
  eventCreditService:createEventCreditService({tenantPool,moduleService,auditService}),
  eventSponsorshipService:createEventSponsorshipService({tenantPool,moduleService,auditService,clock:()=>new Date(nowMs(clock))}),
  eventGiftService:createEventGiftService({tenantPool,moduleService,auditService}),
  opportunityGiftService:createOpportunityGiftService({tenantPool,moduleService,auditService}),
  eventFollowUpService:createEventFollowUpService({tenantPool,moduleService,auditService,crmRepository,clock:()=>new Date(nowMs(clock))}),
  eventHelperService:createEventHelperService({tenantPool,moduleService,auditService,controlRepository,clock:()=>new Date(nowMs(clock))}),
  grantsService:createGrantsService({repository:grantsRepository,moduleService,giftReader:giftReaderFor(fundraisingService),summary:createGrantsSummary({tenantPool,moduleService,clock:()=>new Date(nowMs(clock))}),clock:()=>new Date(nowMs(clock))}),
  fundraisingReceiptInstaller:(router,{guards})=>installFundraisingReceiptRoutes(router,{receiptService:createFundraisingReceiptService({tenantPool,moduleService,auditService,clock:()=>new Date(nowMs(clock))}),annualReceiptService:createAnnualReceiptService({tenantPool,moduleService,auditService,clock:()=>new Date(nowMs(clock))}),statementService:createFundraisingStatementService({tenantPool,moduleService,auditService,clock:()=>new Date(nowMs(clock))}),reconciliationService:createFundraisingReconciliationService({tenantPool,moduleService,auditService}),documentService:createFundraisingDocumentService({tenantPool,moduleService,auditService,deliver:deliverReceipt,clock:()=>new Date(nowMs(clock))}),guards}),
  crmDocumentService:createCrmDocumentService({repository:createCrmDocumentRepository({tenantPool,auditService}),moduleService,objectStoreForTenant,scanDocument,scanner}),
  crmMergeService:createCrmMergeService({tenantPool,moduleService,auditService,reviewSecret:derivedSecret(config.sessionSecret,'crm-party-merge-review'),clock:()=>new Date(nowMs(clock))}),
  crmService:createCrmService({repository:crmRepository,moduleService,memberDirectory:identityService}),
  crmDirectoryService:createCrmDirectoryService({tenantPool,moduleService,auditService,reviewSecret:derivedSecret(config.sessionSecret,'crm-directory-review'),clock}),
  crmCustomizationService:createCrmCustomizationService({tenantPool,moduleService,auditService,clock}),
  crmConnectionService,
  crmNoticeService:createCrmNoticeService({tenantPool,clock,auditService,secret:derivedSecret(config.sessionSecret,'crm-notice'),receiver:noticeReceiver}),
  crmReportScheduleService:createCrmReportScheduleService({tenantPool,moduleService,clock}),
  crmReportingService:createCrmReportingService({tenantPool,moduleService,auditService,clock:()=>new Date(nowMs(clock))}),
  crmImportService:createCrmImportService({tenantPool,moduleService,reconciliationSecret:derivedSecret(config.sessionSecret,'crm-import-reconciliation'),auditService,clock:()=>new Date(nowMs(clock))})
 };
}

// Fixed wording per route: it names what was refused without saying whether the account exists.
const CODE_REFUSED='That code was not accepted. Try a new code, or start sign-in again.';
const PROOF_REFUSALS=Object.freeze({'/api/auth/login':'Email or password was not accepted.','/api/auth/mfa/verify':CODE_REFUSED,'/api/auth/mfa/confirm':CODE_REFUSED});
const READY_CACHE_MS=5_000,SAFE_CODE=/^[A-Z0-9_]{1,64}$/;
const accountKey=req=>{const email=req.body?.email;return typeof email==='string'&&email.trim()?`account:${email.trim().toLowerCase().slice(0,320)}`:ipKey(req);};
const challengeKey=req=>{const token=req.body?.challengeToken;return typeof token==='string'&&token?`challenge:${createHash('sha256').update(token.slice(0,4096)).digest('base64url')}`:ipKey(req);};
const stderrSink=line=>process.stderr.write(`${JSON.stringify(line)}\n`);
const GIFT_IMPORT_PATHS=['/api/fundraising/gift-imports/receipt-check','/api/fundraising/gift-imports/preview','/api/fundraising/gift-imports/commit'];
const BULK_PATHS=[...GIFT_IMPORT_PATHS,'/api/fundraising/reconciliation-export','/api/fundraising/accounting-export','/api/fundraising/accounting-export/:batchId/download','/api/fundraising/receipts/:receiptId/pdf','/api/fundraising/annual-receipts/:annualReceiptId/pdf','/api/fundraising/statements/:statementId/pdf','/api/fundraising/receipts/:receiptId/email','/api/fundraising/annual-receipts/:annualReceiptId/email','/api/grants/:grantId/evidence','/api/crm/subjects/:subjectId/documents','/api/crm/subjects/:subjectId/documents/:documentId/revisions','/api/crm/exports','/api/crm/reports/execute','/api/crm/cross-reports/:key/run','/api/crm/cross-reports/:key/export','/api/crm/report-schedules','/api/crm/directory/bulk/preview','/api/crm/directory/bulk/confirm','/api/crm/imports','/api/crm/imports/*path','/api/crm/merges','/api/crm/merges/preview'];

export function createProductionApp({paymentProvider=disabledPaymentProvider,marketingProvider=disabledMarketingProvider,config,controlPool,tenantPool,clock=()=>new Date(),services=null,objectStoreForTenant=null,scanDocument=null,deliverInvitation=null,deliverPasswordReset=null,deliverReceipt=null,deliverCampaign=null,deliverDonorLink=null,noticeReceiver=null,ssoNetwork=productionSsoNetwork,log=stderrSink,metrics=null,paypalFetch=undefined,aiModel=null,smsProvider=createTwilioProvider(),quickbooksFetch=null,buildCommit=process.env.RENDER_GIT_COMMIT}={}){
 if(!config||config.processRole!=='web')throw new TypeError('Production application requires the web process role.');
 if(!controlPool||typeof controlPool.healthy!=='function'||!tenantPool||typeof tenantPool.healthy!=='function')throw new TypeError('Production application requires isolated control and tenant pools.');
 const renderProxy=config.network?.trustedProxyProvider==='render';
 if(!renderProxy&&(!Array.isArray(config.network?.trustedProxyCidrs)||!config.network.trustedProxyCidrs.length))throw new TypeError('Production application requires an explicit trusted proxy allowlist.');
 // One live check of the scanner gates both CRM documents and grant evidence.
 const scanner=createScannerHealth(scanDocument,{log:line=>log({...line,timestamp:new Date(nowMs(clock)).toISOString()})});
 const app=express(),resolved=services||defaultServices({paymentProvider,marketingProvider,config,controlPool,tenantPool,clock,objectStoreForTenant,scanDocument,scanner,deliverInvitation,deliverPasswordReset,deliverReceipt,deliverCampaign,deliverDonorLink,noticeReceiver,paypalFetch,smsProvider,quickbooksFetch});
 app.disable('x-powered-by');app.set('trust proxy',renderProxy?1:config.network.trustedProxyCidrs);
 // Render shortcut: trust exactly the one platform hop, so req.ip is the address that hop appended, never a client-supplied leftmost value.
 app.use(helmet({contentSecurityPolicy:{directives:{defaultSrc:["'self'"],baseUri:["'none'"],frameAncestors:["'none'"],objectSrc:["'none'"],scriptSrc:["'self'"],styleSrc:["'self'"],imgSrc:["'self'",'data:'],connectSrc:["'self'"]}},crossOriginEmbedderPolicy:{policy:'require-corp'}}));
 // Prometheus metrics: measured before every gate so /health and /ready are counted, scraped over the private network with a bearer token, and off unless METRICS_TOKEN is set.
 const registry=installMetrics(app,{service:'wimblo-web',token:metrics?metrics.token:process.env.METRICS_TOKEN});
 const probeSeconds=registry.histogram('dependency_probe_duration_seconds','Readiness dependency probe duration in seconds',['dependency','outcome']);
 const timedProbe=async(dependency,pool)=>{const started=process.hrtime.bigint();let outcome='error';try{const healthy=await pool.healthy();outcome=healthy?'ok':'unhealthy';return healthy;}finally{probeSeconds.observe({dependency,outcome},Number(process.hrtime.bigint()-started)/1e9);}};
 const emit=(req,res,event,status,code,extra={})=>{
  if(res.locals.securityLogged)return;res.locals.securityLogged=true;const route=req.route?.path;
  try{
   log({level:status>=500?'error':'warn',event,status,code,method:req.method,route:typeof route==='string'?route:null,
    tenantId:req.productionSession?.tenantId??null,...extra,timestamp:new Date(nowMs(clock)).toISOString()});
  }catch{}
 };
 // Lets operators tie refusals to one account without the log holding its address.
 const accountPseudonymKey=config.sessionSecret?derivedSecret(config.sessionSecret,'rate-limit-account'):null;
 const accountPseudonym=(req,email=req.productionSession?.identity?.normalizedEmail??req.body?.email)=>{
  return accountPseudonymKey&&typeof email==='string'&&email.trim()?createHmac('sha256',accountPseudonymKey).update(email.trim().toLowerCase().slice(0,320)).digest('base64url'):null;
 };
 // One line per bucket per window, so a flood cannot flood the log. The route is a mounted pattern, never the raw URL.
 const refused=(req,res)=>{
  emit(req,res,'rate_limited',429,'RATE_LIMITED',{route:typeof req.route?.path==='string'?req.route.path:req.baseUrl||null,account:accountPseudonym(req)});
 };
 const rateLimit=options=>createRateLimit({clock,onRefuse:refused,...options});
 // Refused step-ups and identity lockouts, by pseudonym only. One lockout line per account and counter per window.
 const lockoutsReported=new Map();
 const securityEvent=(req,res,error)=>{
  if(!error?.stepUpFailed&&!error?.lockout)return;
  const account=accountPseudonym(req,req.productionSession?.identity?.normalizedEmail??error.account);
  if(error.stepUpFailed)return emit(req,res,'step_up_failed',400,'STEP_UP_REFUSED',{account});
  const time=nowMs(clock);for(const [key,until] of lockoutsReported)if(until<=time)lockoutsReported.delete(key);
  const key=`${error.lockout}:${account}`;if(lockoutsReported.has(key))return;lockoutsReported.set(key,error.lockedUntil);
  emit(req,res,'identity_locked',429,'IDENTITY_LOCKED',{scope:error.lockout,account});
 };
 // shortcut: /health is static and probed by Render without X-Forwarded-Proto, so it stays ahead of the HTTPS gate.
 app.get('/health',(req,res)=>{res.setHeader('Cache-Control','no-store');if(buildCommit)res.setHeader('X-Wimblo-Commit',buildCommit);res.json({status:'ok',service:'wimblo-web'});});
 app.use((req,res,next)=>{const forwarded=req.get('X-Forwarded-Proto');if(forwarded!==undefined&&!/^(?:http|https)$/.test(forwarded))return res.status(400).json({error:'HTTPS is required.',code:'HTTPS_REQUIRED'});if(!req.secure)return res.status(400).json({error:'HTTPS is required.',code:'HTTPS_REQUIRED'});res.setHeader('Cache-Control','no-store');next();});
 app.use((req,res,next)=>{
  const origin=req.get('Origin');
  if(origin&&origin!==config.appOrigin){emit(req,res,'origin_refused',403,'ORIGIN_REFUSED');return res.status(403).json({error:'Origin is not allowed.',code:'ORIGIN_REFUSED'});}
  if(origin===config.appOrigin){res.setHeader('Access-Control-Allow-Origin',config.appOrigin);res.setHeader('Access-Control-Allow-Credentials','true');res.vary('Origin');}
  if(req.method==='OPTIONS'){res.setHeader('Access-Control-Allow-Methods','GET,POST,PATCH,PUT');res.setHeader('Access-Control-Allow-Headers','Content-Type,X-CSRF-Token,Idempotency-Key,X-Source-System,If-Match,X-Source-SHA256,X-Entity-Type');return res.status(204).end();}
  next();
 });
 const bulkIpLimit=rateLimit({limit:60,rejectAtCapacity:true,keyFor:ipKey});
 const bulkIdentityLimit=rateLimit({limit:20,rejectAtCapacity:true,keyFor:req=>req.productionSession?.identityId?`identity:${req.productionSession.identityId}`:ipKey(req)});
 app.post(BULK_PATHS,bulkIpLimit);
 app.use('/api/crm/imports',express.raw({limit:'4mb',type:'text/csv'}));
 // Allow all 50 profile text values and both label sets in UTF-8 without raising other request limits.
 app.put('/api/crm/parties/:partyId/profile',express.json({limit:'128kb',strict:true,type:'application/json'}));
 // The bounded CSV also needs room for JSON escaping and the signed review.
 app.post(GIFT_IMPORT_PATHS,express.json({limit:'132kb',strict:true,type:'application/json'}));
 // Node 24 retains the original numeric token even if JSON parsing rounded it.
 // All number fields on these commands are integral minor units, scales or revisions.
 const integerCommand=express.json({limit:'64kb',strict:true,type:'application/json',reviver(key,value,context){
  if(typeof value==='number'&&(!Number.isSafeInteger(value)||!/^(0|[1-9]\d*)$/.test(context.source))){
   throw new SyntaxError('Expected a nonnegative integer.');
  }
  return value;
 }});
 app.use('/api/service',integerCommand);
 app.post('/api/membership/enrollments/:enrollmentId/dues/:termVersion',integerCommand);
 app.use('/api/payments',integerCommand);
 app.post('/api/intelligence/policy',integerCommand);
 app.use('/api/giving',integerCommand);
 // Before the general parser: the provider signs the raw bytes, and a public request needs far less room.
 if(resolved.givingService)installGivingPublicRoutes(app,{service:resolved.givingService,appOrigin:config.appOrigin,pageLimit:rateLimit({limit:60}),checkoutLimit:rateLimit({}),manageLimit:rateLimit({}),
  // Before PayPal is asked whether it sent the event. PayPal sends one again after a 429.
  webhookLimit:rateLimit({limit:300,keyFor:req=>ipKey(req)+'|'+req.params.account}),
  onRejected:(req,res,rejected)=>emit(req,res,'giving_invoice_rejected',200,'INVOICE_REJECTED',rejected),
  onManageFailure:(req,res,error)=>emit(req,res,'server_error',503,SAFE_CODE.test(error?.code)?error.code:'INTERNAL_ERROR')});
 if(resolved.reportedDonationService)installReportedDonationRoute(app,{service:resolved.reportedDonationService,rateLimit:rateLimit({limit:120,rejectAtCapacity:true,keyFor:ipKey})});
 // Event registration. Free tickets work without a payment provider, so the page is always there.
 if(resolved.registrationService)installRegistrationRoutes(app,{service:resolved.registrationService,appOrigin:config.appOrigin,pageLimit:rateLimit({limit:60}),
  // Higher than giving: one household or office often registers several people.
  checkoutLimit:rateLimit({limit:20})});
 if(resolved.volunteerApplicationService)installVolunteerApplicationPublicRoutes(app,{service:resolved.volunteerApplicationService,appOrigin:config.appOrigin,pageLimit:rateLimit({limit:60}),submitLimit:rateLimit({limit:10}),dayLimit:rateLimit({limit:30,windowMs:24*60*60_000,onlyAccepted:true,keyFor:req=>ipKey(req)+'|'+req.params.slug})});
 // The text provider posts a signed form. Many workspaces' reports arrive from the same few addresses.
 if(resolved.textingWebhooks)installTextingWebhookRoutes(app,{webhooks:resolved.textingWebhooks,statusLimit:rateLimit({limit:1200}),
  // A STOP must never wait behind delivery reports, or behind another workspace's messages.
  inboundLimits:[rateLimit({limit:12000}),rateLimit({limit:1200,keyFor:req=>ipKey(req)+'|'+req.params.tenantId})]});
 // Mail providers post one-click opt-outs for many recipients from a few addresses, so posting has far more room than the page.
 if(resolved.campaignUnsubscribeService)installCampaignUnsubscribeRoutes(app,{service:resolved.campaignUnsubscribeService,pageLimit:rateLimit({limit:60}),submitLimit:rateLimit({limit:600})});
 if(resolved.donorPortalService)installDonorPortalPublicRoutes(app,{service:resolved.donorPortalService,appOrigin:config.appOrigin,pageLimit:rateLimit({limit:60}),linkLimit:rateLimit({limit:20,rejectAtCapacity:true}),
  // Per organization and address, so one mailbox cannot be flooded from many places.
  addressLimit:rateLimit({limit:5,keyFor:req=>`donor:${req.donorPortal.slug}:${String(req.body?.email??'').trim().toLowerCase().slice(0,254)}`}),
  sessionLimit:rateLimit({limit:20}),actionLimit:rateLimit({limit:30})});
 // Ticket prices and credits.
 app.use('/api/events',integerCommand);
 app.use(express.json({limit:'64kb',strict:true,type:'application/json'}));
 let readyResult=null,readyUntil=0,readyProbe=null;
 const probeReady=()=>{
  if(readyResult!==null&&nowMs(clock)<readyUntil)return Promise.resolve(readyResult);
  const probe=async()=>{try{const [control,tenant]=await Promise.all([timedProbe('control_database',controlPool),timedProbe('tenant_database',tenantPool)]);return Boolean(control&&tenant);}catch{return false;}};
  readyProbe??=probe().then(ok=>{readyResult=ok;readyUntil=nowMs(clock)+READY_CACHE_MS;return ok;}).finally(()=>{readyProbe=null;});
  return readyProbe;
 };
 app.get('/ready',async(req,res)=>(await probeReady())?res.json({status:'ready'}):res.status(503).json({status:'unavailable'}));
 const signInAddressLimit=rateLimit({}),signInAccountLimit=rateLimit({rejectAtCapacity:true,keyFor:accountKey});
 app.use(['/api/auth/login','/api/auth/sso/start','/api/auth/mfa/verify','/api/platform/login','/api/platform/verify'],signInAddressLimit);
 app.use('/api/auth/sso/callback',rateLimit({limit:30}));
 app.use(['/api/auth/login','/api/platform/login'],signInAccountLimit);
 app.use(['/api/auth/mfa/verify','/api/platform/verify'],rateLimit({rejectAtCapacity:true,keyFor:challengeKey}));
 for(const path of ['/api/auth/invitations/accept','/api/auth/first-owner/accept']){
  app.post(path,rateLimit({limit:30,rejectAtCapacity:true}),rateLimit({keyFor:accountKey,rejectAtCapacity:true}));
 }
 // Proving an existing account on an invitation is a sign-in attempt, so it uses up the same allowance.
 const ifExistingAccount=limit=>(req,res,next)=>req.body?.existingAccount===true?limit(req,res,next):next();
 app.post('/api/auth/invitations/accept',ifExistingAccount(signInAddressLimit),ifExistingAccount(signInAccountLimit));
 const resets=resolved.passwordResetService??null;
 if(resets){
  // A full address table drops its oldest entry instead of refusing, so a flood cannot lock a genuine link out. Only a link we signed is counted per link, so junk cannot fill that table.
  const perLink=rateLimit({limit:5,rejectAtCapacity:true,keyFor:req=>`reset:${resets.resetIdOf(req.body?.token)}`});
  if(resets.emailEnabled)app.post('/api/auth/password-reset/request',rateLimit({}));
  app.post('/api/auth/password-reset/complete',rateLimit({}),(req,res,next)=>resets.resetIdOf(req.body?.token)?perLink(req,res,next):next());
 }
 const invitationIssueLimit=rateLimit({limit:20,rejectAtCapacity:true,keyFor:req=>req.productionSession.identityId});
 const mfaConfirmationRateLimit=rateLimit({rejectAtCapacity:true,keyFor:req=>req.productionSession?.identityId?`identity:${req.productionSession.identityId}`:ipKey(req)});
 // Password proof on a signed-in account is limited like sign-in: by address and by account.
 app.use(['/api/auth/account/password','/api/auth/account/recovery-codes','/api/auth/account/mfa/disable','/api/auth/account/mfa/enable'],rateLimit({}));
 const accountProofRateLimit=rateLimit({rejectAtCapacity:true,keyFor:req=>`identity:${req.productionSession.identityId}`});
 // Needs no proof beyond the session, so the limit only stops a loop; an owner does this once or twice.
 const sessionRevokeRateLimit=rateLimit({limit:30,rejectAtCapacity:true,keyFor:req=>`identity:${req.productionSession.identityId}`});
 const profileRateLimit=rateLimit({limit:30,rejectAtCapacity:true,keyFor:req=>`identity:${req.productionSession.identityId}`});
 const sso=controlPool&&config.mfaEncryptionKey&&resolved.controlRepository&&resolved.functionControls?createSsoService({repository:createSsoRepository({pool:controlPool,clock:()=>new Date(nowMs(clock))}),
  controlRepository:resolved.controlRepository,key:config.mfaEncryptionKey,appOrigin:config.appOrigin,network:ssoNetwork,mode:tenantId=>resolved.functionControls.mode(tenantId,'core.sso'),clock:()=>new Date(nowMs(clock))}):null;
 const account=installProductionAuthRoutes(app,{sso,functionGate:resolved.functionControls?.gate,profileRateLimit,passwordReset:resets,securityEvent,sessionRevokeRateLimit,accountProofRateLimit,identityService:resolved.identityService,mfaService:resolved.mfaService,sessionService:resolved.sessionService,appOrigin:config.appOrigin,mfaConfirmationRateLimit,invitationIssueLimit});
 if(controlPool)installPlatformRoutes(app,{controlPool,passwordResetService:resets,identityService:resolved.identityService,mfaService:resolved.mfaService,sso,appOrigin:config.appOrigin,securityEvent,refusedEvent:(req,res,event,status,code)=>emit(req,res,event,status,code,{account:accountPseudonym(req)}),clock});
 if(resolved.memberSelfService)installMemberSelfRoutes(app,{...account,service:resolved.memberSelfService});
 if(resolved.volunteerReminderService&&resolved.volunteerSelfService)installVolunteerReminderRoutes(app,{
  ...account,service:resolved.volunteerReminderService,selfService:resolved.volunteerSelfService
 });
 if(resolved.volunteerSelfService)installVolunteerSelfRoutes(app,{...account,service:resolved.volunteerSelfService});
 if(resolved.eventHelperService)installEventHelperRoutes(app,{...account,service:resolved.eventHelperService});
 const auth={...account,requireTenantSession:ordinaryTenantSession(account.requireTenantSession)};
 // What the workspace's screens hide or lock; the server enforces the same list on every request.
 if(resolved.functionControls)app.get('/api/function-controls',account.requireTenantSession,async(req,res)=>{
  const modes=await resolved.functionControls.modes(req.productionSession.tenantId);
  res.set('Cache-Control','no-store').json({functions:FUNCTIONS.filter(item=>modes[item.key]).map(({key,module,label})=>({key,module,label,mode:modes[key]}))});
 });
 // Follow-up tasks are made while the organization is using the system: after a change at once, after a read now and then.
 const automation=resolved.automationService;
 if(automation)app.use('/api',(req,res,next)=>{
  res.on('finish',()=>{if(req.productionSession?.tenantId&&res.statusCode<400)automation.nudge(req.productionSession.tenantId,{force:req.method!=='GET'&&req.method!=='HEAD'});});
  next();
 });
 app.post(BULK_PATHS,auth.requireTenantSession,bulkIdentityLimit);
 app.locals.moduleService=resolved.moduleService;if(resolved.auditService)installOperatorAuditRoutes(app,{auditService:resolved.auditService,requireTenantSession:auth.requireTenantSession,requireRecentAuthentication:auth.requireRecentAuthentication});installModuleRoutes(app,{moduleService:resolved.moduleService,requireTenantSession:auth.requireTenantSession,requireCsrf:auth.requireCsrf,requireRecentAuthentication:auth.requireRecentAuthentication});
 if(resolved.fundraisingService)installFundraisingRoutes(app,{fundraisingService:resolved.fundraisingService,requireTenantSession:auth.requireTenantSession,requireCsrf:auth.requireCsrf,requireRecentAuthentication:auth.requireRecentAuthentication,requireModule,receiptInstaller:resolved.fundraisingReceiptInstaller??null});
 if(resolved.quickbooksSync)installQuickBooksRoutes(app,{service:resolved.quickbooksSync,requireTenantSession:auth.requireTenantSession,requireCsrf:auth.requireCsrf,requireRecentAuthentication:auth.requireRecentAuthentication,requireModule});
 if(resolved.grantsService)installGrantsRoutes(app,{grantsService:resolved.grantsService,requireTenantSession:auth.requireTenantSession,requireCsrf:auth.requireCsrf,requireRecentAuthentication:auth.requireRecentAuthentication,requireModule});
 if(resolved.crmDocumentService)installCrmDocumentRoutes(app,{documentService:resolved.crmDocumentService,requireTenantSession:auth.requireTenantSession,requireCsrf:auth.requireCsrf,requireRecentAuthentication:auth.requireRecentAuthentication});
 if(resolved.crmMergeService)installCrmMergeRoutes(app,{mergeService:resolved.crmMergeService,requireTenantSession:auth.requireTenantSession,requireCsrf:auth.requireCsrf,requireRecentAuthentication:auth.requireRecentAuthentication});
 if(resolved.crmService&&resolved.moduleService)installPersonSectionRoutes(app,{tenantPool,moduleService:resolved.moduleService,requireTenantSession:auth.requireTenantSession});
 if(tenantPool&&resolved.crmService&&resolved.moduleService&&resolved.auditService){
  const currentTime=()=>new Date(nowMs(clock));
  const service=createAiService({repository:createAiRepository({tenantPool,auditService:resolved.auditService,clock:currentTime}),
   model:aiModel??(config.ai?createAiModelClient({apiKey:config.ai.apiKey,...(config.ai.model?{model:config.ai.model}:{})}):null),ceiling:config.ai?.monthlyCeiling,
   moduleService:resolved.moduleService,functionMode:resolved.functionControls?.mode,crmService:resolved.crmService,fundraisingService:resolved.fundraisingService,contactPermissionService:resolved.contactPermissionService,clock:currentTime});
  installAiRoutes(app,{service,log:line=>log({...line,timestamp:new Date(nowMs(clock)).toISOString()}),requireTenantSession:auth.requireTenantSession,requireCsrf:auth.requireCsrf,requireRecentAuthentication:auth.requireRecentAuthentication,
   limit:rateLimit({limit:20,rejectAtCapacity:true,keyFor:req=>`identity:${req.productionSession.identityId}`})});
 }
 if(resolved.crmDirectoryService)installCrmDirectoryRoutes(app,{directoryService:resolved.crmDirectoryService,requireTenantSession:auth.requireTenantSession,requireCsrf:auth.requireCsrf,requireRecentAuthentication:auth.requireRecentAuthentication});
 if(resolved.crmCustomizationService)installCrmCustomizationRoutes(app,{customizationService:resolved.crmCustomizationService,requireTenantSession:auth.requireTenantSession,requireCsrf:auth.requireCsrf,requireRecentAuthentication:auth.requireRecentAuthentication});
 const connectionGuards={requireTenantSession:auth.requireTenantSession,requireCsrf:auth.requireCsrf,requireRecentAuthentication:auth.requireRecentAuthentication};
 if(resolved.volunteerApplicationService&&resolved.moduleService)installVolunteerApplicationRoutes(app,{...connectionGuards,service:resolved.volunteerApplicationService,requireModule});
 if(resolved.eventSponsorshipService)installEventSponsorshipRoutes(app,{...connectionGuards,service:resolved.eventSponsorshipService});
 if(resolved.eventGiftService)installEventGiftRoutes(app,{...connectionGuards,service:resolved.eventGiftService});
 if(resolved.opportunityGiftService)installOpportunityGiftRoutes(app,{...connectionGuards,service:resolved.opportunityGiftService});
 if(resolved.eventFollowUpService)installEventFollowUpRoutes(app,{...connectionGuards,service:resolved.eventFollowUpService});
 if(resolved.membershipDuesService)installMembershipDuesRoutes(app,{...connectionGuards,service:resolved.membershipDuesService,requireModule});
 if(resolved.serviceTaskService)installServiceTaskRoutes(app,{...connectionGuards,service:resolved.serviceTaskService,requireModule});
 if(resolved.serviceDesk)installServiceRoutes(app,{...connectionGuards,service:resolved.serviceDesk,requireModule});
 if(resolved.membershipService)installMembershipRoutes(app,{...connectionGuards,service:resolved.membershipService,requireModule});
 if(resolved.paymentSettlementService)installPaymentSettlementRoutes(app,{...connectionGuards,service:resolved.paymentSettlementService,requireModule});
 if(resolved.paymentSourceService)installPaymentSourceRoutes(app,{...connectionGuards,service:resolved.paymentSourceService,requireModule});
 if(resolved.paymentOfflineService)installPaymentOfflineRoutes(app,{...connectionGuards,service:resolved.paymentOfflineService,requireModule});
 if(resolved.paymentStatusService)installPaymentStatusRoutes(app,{...connectionGuards,service:resolved.paymentStatusService,requireModule});
 if(resolved.donationQueue)installDonationQueueRoutes(app,{...connectionGuards,service:resolved.donationQueue,requireModule});
 if(resolved.givingService)installGivingRoutes(app,{...connectionGuards,service:resolved.givingService,requireModule});
 if(resolved.donorPortalService)installDonorPortalRoutes(app,{...connectionGuards,service:resolved.donorPortalService,requireModule});
 if(automation)installAutomationRoutes(app,{...connectionGuards,service:automation,requireModule});
 if(resolved.intelligenceService)installIntelligenceRoutes(app,{...connectionGuards,service:resolved.intelligenceService,requireModule});
 if(resolved.paymentService)installPaymentRoutes(app,{...connectionGuards,service:resolved.paymentService,requireModule});
 if(resolved.marketingRunService)installMarketingRunRoutes(app,{...connectionGuards,service:resolved.marketingRunService,requireModule});
 if(resolved.marketingSendService)installMarketingSendRoutes(app,{...connectionGuards,service:resolved.marketingSendService,requireModule});
 if(resolved.textingService)installTextingRoutes(app,{...connectionGuards,service:resolved.textingService,requireModule});
 if(resolved.marketingResultsService)installMarketingResultsRoutes(app,{...connectionGuards,service:resolved.marketingResultsService,requireModule});
 if(resolved.marketingCampaignService)installMarketingCampaignRoutes(app,{...connectionGuards,service:resolved.marketingCampaignService,requireModule});
 if(resolved.marketingDefinitionService)installMarketingDefinitionRoutes(app,{...connectionGuards,service:resolved.marketingDefinitionService,requireModule});
 if(resolved.marketingService)installMarketingRoutes(app,{...connectionGuards,service:resolved.marketingService,requireModule});
 if(resolved.contactPermissionService)installContactPermissionRoutes(app,{...connectionGuards,service:resolved.contactPermissionService});
 if(resolved.householdService)installHouseholdRoutes(app,{...connectionGuards,service:resolved.householdService,requireModule});
 if(resolved.volunteerHoursService)installVolunteerHourRoutes(app,{...connectionGuards,service:resolved.volunteerHoursService});
 if(resolved.volunteerService)installVolunteerRoutes(app,{...connectionGuards,service:resolved.volunteerService,requireModule});
 if(resolved.eventsService)installEventsRoutes(app,{...connectionGuards,service:resolved.eventsService,creditService:resolved.eventCreditService,requireModule});
 if(tenantPool&&resolved.grantsService&&resolved.auditService&&resolved.moduleService){
  const currentTime=()=>new Date(nowMs(clock));
  const service=createGrantEvidenceService({tenantPool,moduleService:resolved.moduleService,auditService:resolved.auditService,objectStoreForTenant,scanDocument,scanner,clock:currentTime});
  installGrantEvidenceRoutes(app,{...connectionGuards,service,clock:currentTime});
 }
 if(tenantPool&&resolved.fundraisingService&&resolved.moduleService&&resolved.auditService){
  installRecognitionRoutes(app,{...connectionGuards,tenantPool,moduleService:resolved.moduleService,auditService:resolved.auditService,clock:()=>new Date(nowMs(clock))});
  installGiftImportRoutes(app,{...connectionGuards,tenantPool,moduleService:resolved.moduleService,auditService:resolved.auditService,
   reviewSecret:derivedSecret(config.sessionSecret,'gift-import-review'),clock:()=>new Date(nowMs(clock))});
 }
 if(tenantPool&&resolved.crmService&&resolved.moduleService&&resolved.auditService){
  const salesOptions={...connectionGuards,tenantPool,moduleService:resolved.moduleService,auditService:resolved.auditService,clock};
  installSalesCatalogRoutes(app,salesOptions);
  installSalesTargetRoutes(app,salesOptions);
  installSalesQuoteDraftRoutes(app,salesOptions);
 }
 if(resolved.crmConnectionService)installCrmConnectionRoutes(app,{...connectionGuards,connectionService:resolved.crmConnectionService,
  machineRateLimit:rateLimit({limit:120,rejectAtCapacity:true,keyFor:ipKey})});
 if(resolved.apiKeys&&resolved.functionControls){
  installApiManagementRoutes(app,{...connectionGuards,keys:resolved.apiKeys,webhooks:resolved.apiWebhooks});
  // A generous limit on the address, then a tighter one on each key once it has been checked.
  installPublicApiRoutes(app,{keys:resolved.apiKeys,functionControls:resolved.functionControls,cursorSecret:resolved.apiCursorSecret,
   services:{...resolved,tenantPool},onLogFailure:(req,res,error)=>emit(req,res,'server_error',500,SAFE_CODE.test(error?.code)?error.code:'INTERNAL_ERROR'),
   addressLimit:rateLimit({limit:600,windowMs:60_000,rejectAtCapacity:true,keyFor:ipKey}),
   keyLimit:rateLimit({limit:120,windowMs:60_000,rejectAtCapacity:true,keyFor:req=>`apikey:${req.apiKey.auth.tenantId}:${req.apiKey.keyId}`})});
 }
 if(resolved.crmNoticeService)installCrmNoticeRoutes(app,{...connectionGuards,noticeService:resolved.crmNoticeService});
 if(resolved.crmReportScheduleService)installCrmReportScheduleRoutes(app,{scheduleService:resolved.crmReportScheduleService,requireTenantSession:auth.requireTenantSession,requireCsrf:auth.requireCsrf,requireRecentAuthentication:auth.requireRecentAuthentication});
 if(resolved.crmService)installCrmRoutes(app,{tenantPool,auditCursorSecret:config.sessionSecret?derivedSecret(config.sessionSecret,'crm-audit-cursor'):null,crmService:resolved.crmService,crmReportingService:resolved.crmReportingService,crmImportService:resolved.crmImportService,requireTenantSession:auth.requireTenantSession,requireCsrf:auth.requireCsrf,requireRecentAuthentication:auth.requireRecentAuthentication});
 if(tenantPool&&resolved.moduleService&&resolved.auditService)installCrmCrossReportRoutes(app,{...connectionGuards,tenantPool,moduleService:resolved.moduleService,auditService:resolved.auditService,clock:()=>new Date(nowMs(clock))});
 if(tenantPool&&resolved.moduleService)installHomeTotalsRoutes(app,{...connectionGuards,tenantPool,moduleService:resolved.moduleService,functionControls:resolved.functionControls,clock:()=>new Date(nowMs(clock))});
 if(typeof config.root==='string'){
  // The console is the same built page at its own address; there is no general page fallback.
  app.get('/platform',(req,res,next)=>res.sendFile('index.html',{root:join(config.root,'dist')},error=>{if(error)next();}));
  // Intuit sends the browser back here; the signed-in page finishes the connection itself.
  app.get('/quickbooks/callback',(req,res,next)=>res.sendFile('index.html',{root:join(config.root,'dist'),headers:{'Cache-Control':'no-store','Referrer-Policy':'no-referrer'}},error=>{if(error)next();}));
  app.use(express.static(join(config.root,'dist'),{dotfiles:'deny',fallthrough:true,index:'index.html'}));
 }
 app.use((req,res)=>res.status(404).json({error:'Not found.',code:'NOT_FOUND'}));
 app.use((error,req,res,next)=>{if(res.headersSent)return next(error);const candidate=error?.type==='entity.too.large'?413:error?.status,status=Number.isInteger(candidate)&&candidate>=400&&candidate<=599?candidate:500;const safe=status===413?{error:'Request body is too large.',code:'BODY_TOO_LARGE'}:status===429?{error:'Too many requests.',code:'RATE_LIMITED'}:status===409&&typeof error.detail?.survivorPartyId==='string'?{error:MERGED_MESSAGE,code:'PARTY_MERGED',survivorPartyId:error.detail.survivorPartyId}:status===409&&typeof error.detail?.paymentDuplicate==='string'?{error:error.detail.paymentDuplicate,code:'PAYMENT_DUPLICATE'}:status===409&&typeof error.detail?.refusal==='string'?{error:error.detail.refusal,code:'CONFLICT_REFUSED'}:status===409&&error.detail?.mergeNotSaved===true?{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'MERGE_NOT_SAVED'}:status>=500?{error:'Internal service error.',code:'INTERNAL_ERROR'}:status===403&&error.detail?.signInAgain===true?{error:SIGN_IN_AGAIN_MESSAGE,code:SIGN_IN_AGAIN}:{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'};const route=req.route?.path;if(safe.code==='REQUEST_REFUSED'&&[400,401].includes(status)&&Object.hasOwn(PROOF_REFUSALS,route))safe.error=PROOF_REFUSALS[route];const proof=error?.detail?.proof,event=status>=500?'server_error':route==='/api/auth/login'||proof==='password'?'login_failed':route==='/api/auth/mfa/verify'||route==='/api/platform/verify'||proof==='second_step'?'mfa_failed':route==='/api/auth/password-reset/complete'?'password_reset_failed':res.locals.denial==='csrf'?'csrf_rejected':status===403?'authorization_denied':null;
  if(event)emit(req,res,event,status,SAFE_CODE.test(error?.code)?error.code:safe.code);
  res.status(status).json(safe);});
 return app;
}
