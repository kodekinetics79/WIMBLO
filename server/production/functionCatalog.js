// Every switchable function of the product, and the routes that belong to it. The platform console sets each one per
// workspace to on, read-only or off. tests/production-function-controls.test.js fails when an API route is in neither list.
const P='[^/]+';
const fn=(key,label,...routes)=>Object.freeze({key,module:key.split('.')[0],label,routes:Object.freeze(routes.map(route=>new RegExp(`^/api/${route}(?:/|$)`)))});

// First match wins, so a narrower function sits above the wider one it is part of.
export const FUNCTIONS=Object.freeze([
 fn('core.documents','Documents on records',`crm/subjects/${P}/documents`),
 fn('core.tasks','Tasks and follow-ups',`crm/subjects/${P}/tasks`,'crm/tasks','crm/due-tasks'),
 fn('core.households','Households','crm/households',`crm/parties/${P}/household`),
 fn('core.merge','Find and merge duplicates','crm/merges',`crm/parties/${P}/(?:duplicates|merge|earlier)`),
 fn('core.import','Import contacts','crm/imports'),
 fn('core.export','Export data','crm/exports',`crm/cross-reports/${P}/export`),
 fn('core.reports','Reports','crm/reports','crm/report-schedules','crm/cross-reports'),
 fn('core.directory','Directory views and bulk changes','crm/directory'),
 fn('core.settings','Workspace settings and custom fields','crm/settings','crm/fields'),
 fn('core.connections','Outside connections','crm/connection','crm/api-keys','crm/webhooks','v1'),
 fn('core.assistant','AI help','ai'),
 fn('core.sso','Single sign-on','crm/sso'),
 fn('core.automations','Automations','automation'),
 fn('marketing.texting','Text campaigns','texting/campaigns'),
 fn('core.texting','Text messaging','texting'),
 fn('core.team','Team members, invitations and roles','auth/members','auth/invitations','auth/teams'),
 fn('sales.quotes','Quote drafts',`crm/opportunities/${P}/quote-drafts`),
 fn('sales.catalog','Products and prices','crm/products'),
 fn('sales.targets','Sales targets','crm/sales-targets'),
 fn('sales.pipeline','Leads and pipeline','crm/leads','crm/opportunities','crm/pipelines'),
 fn('core.records','People, organizations and notes','crm/parties','crm/people','crm/organizations','crm/contacts',
  'crm/relationships','crm/subjects','crm/notes','crm/members'),
 fn('marketing.sending','Send and test campaigns',`marketing/campaigns/${P}/(?:send|test-run)`),
 fn('marketing.campaigns','Campaigns','marketing/campaigns'),
 fn('marketing.audiences','Audiences','marketing/audiences'),
 fn('marketing.templates','Message templates','marketing/templates'),
 fn('service.queues','Service queues','service/queues'),
 fn('service.cases','Service cases','service'),
 fn('events.checkin','Check-in and helpers','event-checkin',`events/${P}/helpers`,`events/${P}/registrations/${P}/check-in`),
 fn('events.sponsorships','Event sponsorships',`events/${P}/sponsorships`),
 fn('events.gifts','Gifts linked to events',`events/${P}/gifts`),
 fn('events.online','Public event pages and online sign-ups',`events/${P}/public-page`,`events/${P}/online`),
 fn('events.followup','Event follow-ups',`events/${P}/follow-ups`,`events/${P}/registrations/${P}/follow-up`),
 fn('events.registrations','Event registrations',`events/${P}/registrations`,`events/${P}/payment-status`),
 fn('events.events','Events','events'),
 fn('membership.selfservice','Member self-service','member-self'),
 fn('membership.dues','Membership dues',`membership/enrollments/${P}/dues`),
 fn('membership.plans','Membership plans','membership/plans'),
 fn('membership.memberships','Memberships and renewals','membership'),
 fn('fundraising.import','Import gift history','fundraising/gift-imports','fundraising/pledge-imports'),
 fn('fundraising.receipts','Receipts and giving statements','fundraising/receipt-profile','fundraising/receipt-policy',
  'fundraising/receipts','fundraising/annual-receipts','fundraising/statements'),
 fn('fundraising.accounting','Accounting and reconciliation exports','fundraising/accounting-export','fundraising/reconciliation-export','fundraising/quickbooks'),
 fn('fundraising.online','Online giving','giving'),
 fn('fundraising.portal','Donor portal','donor-portal'),
 fn('fundraising.setup','Campaigns, funds and giving settings','fundraising/settings','fundraising/campaigns','fundraising/designations'),
 fn('fundraising.pledges','Pledges','fundraising/pledges'),
 fn('fundraising.reports','Giving summaries and retention','fundraising/summary','fundraising/retention','fundraising/households','fundraising/parties'),
 fn('fundraising.gifts','Record and correct gifts','fundraising/gifts','fundraising/recognition'),
 fn('volunteer.selfservice','Volunteer self-service','volunteer-self'),
 fn('volunteer.hours','Volunteer hours',`volunteer/opportunities/${P}/hours`),
 fn('volunteer.reminders','Volunteer reminders',`volunteer/opportunities/${P}/reminders`,`volunteer/opportunities/${P}/shifts/${P}/reminders`),
 fn('volunteer.applications','Volunteer applications and their public page','volunteer/applications'),
 fn('volunteer.opportunities','Volunteer opportunities and sign-ups','volunteer'),
 fn('grants.documents','Grant documents and evidence',`grants/${P}/(?:evidence|documents)`,'grants/documents'),
 fn('grants.pipeline','Grants, milestones and awards','grants'),
 fn('payments.settlements','Payment settlements','payments/settlements'),
 fn('payments.offline','Offline payments','payments/offline'),
 fn('payments.intents','Payment requests and refunds','payments/intents'),
 fn('intelligence.priorities','Task priorities','intelligence')
]);
export const FUNCTION_KEYS=new Set(FUNCTIONS.map(item=>item.key));

// A change on these routes also writes the records of a second function, so that one has to be on as well.
const ALSO=[
 [`giving/donations/${P}/record`,'fundraising.gifts'],['fundraising/gift-imports','fundraising.gifts'],
 ['fundraising/pledge-imports','fundraising.pledges'],
 [`service/cases/${P}/task`,'core.tasks'],[`events/${P}/registrations/${P}/follow-up`,'core.tasks'],
 [`membership/enrollments/${P}/follow-up`,'core.tasks'],
 [`volunteer/applications/${P}/approve`,'core.records'],
 ['texting/campaigns','core.texting'],
 ['crm/directory/bulk','core.records'],['crm/imports','core.records'],['crm/merges','core.records']
].map(([route,key])=>[new RegExp(`^/api/${route}(?:/|$)`),key]);

// These routes show another function's records and link to them: they need it not off to read and on to change.
const SHOWS=['fundraising.gifts','fundraising.pledges'].map(key=>[new RegExp(`^/api/crm/opportunities/${P}/gifts(?:/|$)`),key]);

// Deliberately not switchable: signing in and your own account, the audit trail, consent and opt-outs, the home page,
// and public endpoints that carry money already paid (their sign-up pages are checked in their services).
export const NOT_SWITCHABLE=Object.freeze([
 `auth/(?!(?:members|teams)(?:/|$)|invitations(?:$|/(?!accept)))`,'platform','function-controls','modules','operator/audit','crm/audit','crm/dashboard','home/totals','payment-status',
 `crm/parties/${P}/contact-(?:permissions|hold)`,`crm/contacts/${P}/permission`,'marketing/contacts','texting/consent','give/','register/','volunteer-apply/'
].map(route=>new RegExp(`^/api/${route}`)));

// POSTs that only read, so read-only still allows them.
const READS=[/^\/api\/crm\/reports\/execute$/,new RegExp(`^/api/crm/cross-reports/${P}/run$`),
 new RegExp(`^/api/fundraising/(?:receipts|annual-receipts|statements)/${P}/pdf$`),
 new RegExp(`^/api/fundraising/accounting-export/${P}/download$`)];

// Express matches routes regardless of letter case and a trailing slash, so this does too.
const normalize=path=>path.toLowerCase().replace(/(?<=.)\/+$/,'');

// Seeing what has access, and shutting it off, work whatever the switches say: a key or a webhook already out there
// must never be left running because the part of the workspace that controls it was turned off.
export function stopsAccess(method,path,body){
 const clean=normalize(path);
 if(method==='GET'||method==='HEAD')return /^\/api\/crm\/(?:api-keys|webhooks)(?:\/|$)/.test(clean);
 if(method!=='POST')return false;
 if(new RegExp(`^/api/crm/api-keys/${P}/revoke$`).test(clean))return true;
 return new RegExp(`^/api/crm/webhooks/${P}$`).test(clean)&&['disable','remove'].includes(body?.action);
}
export function functionFor(path){
 const clean=normalize(path);
 if(NOT_SWITCHABLE.some(route=>route.test(clean)))return null;
 return FUNCTIONS.find(item=>item.routes.some(route=>route.test(clean)))??null;
}
export const alsoNeeded=path=>{const clean=normalize(path);return ALSO.filter(([route])=>route.test(clean)).map(([,key])=>key);};
export const alsoShown=path=>{const clean=normalize(path);return SHOWS.filter(([route])=>route.test(clean)).map(([,key])=>key);};
export const onlyReads=(method,path)=>method==='GET'||method==='HEAD'||(method==='POST'&&READS.some(route=>route.test(normalize(path))));
