# Duplicate-intent functions, 2026-12-25

Read at commit 3155d85. The extractor found 1,286 definitions: 491 in `server/production` (SP), 152 in `server/persistence` (PS), 643 in `src/production` (UI).
Categorising and comparison were done by hand on name groups, SQL and predicates. The extractor sees `function` definitions and can miss arrow functions; those were found with text search, so this list may not be complete.
"Tests" means a test file that covers the copy was found. No test was run.

Only copies that already differ in a way that matters, or that must change together, are listed.

## Fix because the copies disagree

### 1. Can this gift be changed while a receipt covers it?
| Copy | Rule |
|---|---|
| SP/fundraisingRepository.js:240-242 `correctGift` | Refuses for an issued receipt and an issued annual receipt |
| SP/fundraisingRepository.js:285 `changeStatus` (void, refund) | Checks the annual receipt only |
| PS/migrations.js:1932 `wimblo_fundraising_issued_gift_lock` | Blocks all of them for both kinds of receipt |
| SP/fundraisingReceipts.js:225 `refuseIfInAnnualReceipt` | Also counts `prepared`. Different purpose: stops double receipting |

- Effect: void and refund are refused by the trigger as an invalid request, not a conflict with instructions (the constraint is missing from PS/pool.js:56). No wrong data.
- Keep: one `refuseIfReceipted` helper used by both service paths, with the trigger as the backstop. Leave the fourth copy separate.
- Tests: annual receipt refusal on void is covered (tests/production-fundraising-service.test.js:288-295). The trigger's text is pinned (tests/production-fundraising-migration.test.js:541). No test was found for voiding or refunding with an issued individual receipt.

### 2. Is this currency allowed?
| Copy | Rule |
|---|---|
| SP/fundraisingRules.js:47 `currencyCode` | Any three letters, including codes that do not exist |
| SP/fundraisingImport.js:59 | Known code with two decimals |
| shared/salesMoney.js:16 `isSalesCurrency` | Known code with a matching scale |

- Effect: an organization can choose JPY or KWD as its fundraising currency. Gifts then save in hundredths, but gift import, sponsorships and payment links all refuse them. Fundraising will not let this be corrected easily, because records hold a foreign key to the base currency (PS/migrations.js:1117,1159,1195).
- Keep: `isSalesCurrency`, applied where the base currency is first saved. Check existing tenants before enforcing it.
- Tests: import and sponsorship refusals are covered (tests/production-fundraising-import.test.js:29, tests/production-event-sponsorships-service.test.js:109). No fundraising settings test with JPY or KWD was found.

### 3. Is this person or organization active?
- Same rule for people: SP/eventsRepository.js:12, SP/eventFollowUps.js:4, SP/volunteerRepository.js:12, SP/volunteerSelf.js:7, SP/volunteerHours.js:103, SP/eventHelpers.js:59, SP/memberSelf.js:77.
- Same rule for people and organizations: SP/membershipRepository.js:83, SP/paymentRepository.js:61, SP/serviceRepository.js:82, SP/marketingRepository.js:7. Organizations only: SP/eventSponsorships.js:17.
- Different: SP/fundraisingRepository.js:110 `requireParty` checks existence only. SP/fundraisingRecognition.js:12 `eligible` checks active and not retired, but not deceased.
- Effect: a gift, pledge or recognition can be recorded for someone every other module refuses. Memorial and estate gifts may make this right, so it needs a decision, not a silent change.
- Keep: one exported SQL predicate for active person and one for active party. Fundraising should call a separately named rule that states its exception.
- Tests: recognition covers inactive people (tests/production-fundraising-recognition.test.js:70). No fundraising test for an inactive or deceased donor was found. The other copies are tested module by module, so a changed rule would not fail everywhere.

### 4. Showing a date and time
- UTC: UI/EventsWorkspace.jsx:10, EventHelpers.jsx:15, EventFollowUps.jsx:72, MembershipWorkspace.jsx:11, MembershipDues.jsx:9, ServiceWorkspace.jsx:11, MarketingWorkspace.jsx:21, MarketingRuns.jsx:5, VolunteerApi.js:18.
- Browser time zone, with no zone shown: UI/StageHistory.jsx:25, QuoteDrafts.jsx:237, RelationshipMerge.jsx:253, WorkspaceInvitations.jsx:166, DirectoryWorkspace.jsx:307.
- Workspace display time zone: UI/ReportsWorkspace.jsx:91-101 only.
- Effect: one instant can show as three times. The workspace setting (UI/WorkspaceSettings.jsx:7) is honoured only in Reports.
- Keep: the Reports version, moved to a shared helper that takes locale and time zone and names the zone.
- Tests: not checked for each screen.

### 5. Is this a real calendar date?
- Server: SP/fundraisingRules.js:73, SP/grantsService.js:16, SP/grantsSummary.js:10, SP/fundraisingSummary.js:10, SP/crmReportingService.js:33, SP/crmImportEntities.js:11.
- UI: fundraisingForms.js:7, LeadDesk.jsx:14, MembershipApi.js:8, MembershipDuesApi.js:5, MemberSelfApi.js:9, EventSponsorApi.js:7, FundraisingImportHistory.jsx:12, PaymentsSourcesApi.js:17, RelationshipLinks.jsx:7.
- Difference: reporting, import, leads, membership and relationship links refuse year 0000; the grants, summary and sponsorship copies accept it, and PostgreSQL does not. `PaymentsSourcesApi.js:17` calls `toISOString()` without checking validity first, so an impossible date throws instead of returning false.
- Keep: one shared `isIsoDate` that refuses year 0000. Low risk, small change.
- Tests: import and reporting files exist; edge dates were not confirmed for each copy.

## Same today, must change together

### 6. The guarded module transaction
Copies: SP/eventsRepository.js:187, eventFollowUps.js:21, eventSponsorships.js:155, eventHelpers.js:88, membershipRepository.js:15, paymentRepository.js:17, serviceRepository.js:15, volunteerRepository.js:200, volunteerHours.js:68, volunteerReminders.js:19, volunteerSelf.js:107, marketingRepository.js:109, intelligenceRepository.js:13. Close variants without the first step: grantEvidence.js:121, fundraisingRecognitionRoutes.js:35, fundraisingImport.js:105.

Each repeats the same security sequence: writer gate, two locks in a fixed order, session check, live role check, module check. Differences found:
- The writer gate call is already made by the pool (PS/pool.js:193), so all 13 repeat it and the three variants are safe without it.
- Suspended module: the main events, membership, payments, service, volunteer and marketing reads still work. Follow-ups, sponsorships, event helpers, volunteer hours, reminders and self-service, and Intelligence refuse. The code comments at eventHelpers.js:98 and intelligenceRepository.js:25 show that some of this is deliberate.
- Suspended Core: events reads ask for Core read; membership, payments, service, volunteer and marketing reads ask for Core write. If Core is suspended after its packs, events stays readable and the others do not.
- Clock: membership, payments, service and Intelligence use database time; events, volunteer and marketing use the application clock.

Keep: one `withModuleAccess({module, roles, readWhenSuspended, helper})` that starts from the membership version, which already handles helper access. Migrate one module at a time.
Tests: each module has its own access tests, mostly through its service or PostgreSQL integration files. They protect a gradual move. No single test states the intended rule for all modules; add one table-driven test first.

### 7. Run a request once
Copies: SP/membershipRepository.js:44 `membershipOnce`, paymentRepository.js:44 `paymentOnce`, serviceRepository.js:43 `serviceOnce`, marketingRepository.js:85 `marketingOnce`, eventHelpers.js:65 `once`, volunteerSelf.js:83 `once`, and inline at eventsRepository.js:207, eventFollowUps.js:64, eventSponsorships.js:198, volunteerRepository.js:220, volunteerHours.js:94, volunteerReminders.js:55, intelligenceRepository.js:56.

- All match on actor plus content hash. Events and volunteer each share one request table across several copies, so those hashes must never collide; every copy avoids that by naming its action.
- volunteerReminders.js:54 rejects a closed or started shift before it looks for an earlier request, unlike the others. This is deliberate and tested (tests/integration/production-volunteer-reminders-postgres.test.js:284-299). A shared helper must keep it.
- Keep: `membershipOnce`, with the table name chosen from a fixed list.
- Tests: replay is covered for the copies above through module tests.

### 8. Payment command schemas
- Source link: SP/paymentSources.js:13 and SP/paymentSourceRoutes.js:12. Settlement: SP/paymentSettlements.js:15 and SP/paymentSettlementRoutes.js:11.
- Identical rules, including the gross-to-net sum, written twice. Adding a `registration` or `invoice` kind means editing both plus the database check; missing one produces a refusal that looks like bad input.
- Keep: export the schema from the service and import it in the route.
- Tests: tests/production-payment-service.test.js covers the service copies; tests/production-payment-sources-routes.test.js and tests/production-payment-settlements-routes.test.js cover the routes. Nothing checks that the two agree.

### 9. Active membership check
SP/crmRepository.js:260, fundraisingRepository.js:80, fundraisingReceipts.js:187, fundraisingAnnualReceipts.js:140, grantsRepository.js:86.
- Core and Grants do not pass the signed-in session to the audit check; the three fundraising copies do. Only Core attaches the `inactive_membership` reason, which the jobs rely on (SP/fundraisingJobs.js:58, grantsJobs.js:104).
- Without a session argument the audit check falls back to the current request's session and still refuses a mismatched tenant or actor (SP/sensitiveAuditService.js:26-32), so this is not a weaker check in a web request.
- Keep: one helper with the session argument and the reason.

### 10. Worker loaders
SP/worker.js:53 and :65. `main` passes `auditService` to both (:181-182); the Grants loader does not accept it, so it is dropped. The reminder path was not seen to need it, so this is a trap, not a proven fault. Keep one loader that forwards all options.

## Looked at and left alone
- `formatMinorUnits` (SP/fundraisingJobs.js:11) and `formatMoney` (UI/fundraisingMoney.js:29) agree while gifts are stored in hundredths. Fixing item 2 keeps that true.
- UI `parse`, `check`, `list`, `save` and `id` helpers share names and carry module-specific checks. The UI ID patterns are looser than the server's, and the server decides.
- `accessFor`, `activeParty`, `search` and `verifySaved` in the membership, payments and service API files are close copies. The person search is worth sharing when the person picker is next changed.
- `getDonorSummary` leaves out in-kind gifts, while the fundraising summary reports them separately. Both say so in their output or query, but the labels should match before they appear on one page.

## Order
1, 2 and 8 are small. 3 and 4 need a product decision first. 6 and 7 should wait for the table-driven test and should not run alongside feature work in the same files.
