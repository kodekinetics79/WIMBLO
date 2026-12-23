
## Local schema 69 • Payment intents (3/10)

Chrome at 320 and 1,440 pixels checked cancellation in JPY with checkout disabled. A separate KWD simulation recovered from an interrupted reply and showed one capture. Staff and viewers could not open Payments.
311 focused tests, 14 Payments PostgreSQL checks, 21 database boundary checks and 47 persistence checks passed. A change to the CRM record blocked simulation until the administrator prepared a fresh intent. A new web listener and database pools retained the prepared record. No payment credentials were entered and no money moved.

The first route run recorded six failures. A delayed initial request could leave creation unavailable after a search. Review also found that an active party could change after preparation. The UI now waits for provider status and distinguishes an active contact from the originally reviewed version. A stale request returns 409 and permits cancellation. The simulation checks transaction order before calling the adapter. Startup checks ownership of the function protecting CRM import reversal. A stale migration fixture was updated and rerun. Concurrent retries invoked the adapter once. Audit failure rolled back the event and receipt, and the orphan proof could not be ingested. The two additional mounted-route and file checks ran in memory. All provider results are local simulations.

Logs in /tmp/wimblo-targets.O9DqTv/{red69,rerun69,pu69b,pp69b,pw69b,pb69b,pf69b,gate69b}. .superpowers/payment-intents-20261220/manifest records the local file hashes. Independent senior review, build, bundle provenance, catalog, test discipline and diff gates passed. Local evidence only. Wimblo_Module_Review.html v39.

## Local schema 70 • Payment adjustments (5/10)

Chrome at 320 and 1,440 pixels followed seven simulated events. Of KWD 12.346 captured, KWD 2.343 was refunded and KWD 1.001 was lost in a dispute. The remaining KWD 9.002 matched the balance after reload.
325 focused tests, 27 Payments PostgreSQL checks, 21 database boundary checks and 47 persistence checks passed. A refund above the available amount failed. Retrying after a lost response preserved one refund. An open dispute reserved its amount until released or resolved as a loss.

Signed test adjustments use the current intent version. Duplicate events and receipts have no new effect. Two route regressions failed before implementation. The harness can restart without a test provider. A previously authorized actor with current access can retrieve an existing exact receipt. New test operations stay unavailable. Balances include all pages and use whole minor units. Independent review caught a newer response that could hide an incorrect original event. The UI checks the amount and action at the exact revision and indicates when the revision is on an earlier page. Both Chrome journeys passed at both widths.

Logs in /tmp/wimblo-targets.O9DqTv/{red70,green70,pu70,pp70,pw70,pb70,pf70,gate70}. .superpowers/payment-adjustments-20261220/manifest records the local file hashes. Independent senior review, build, bundle provenance, catalog, test discipline and diff gates passed. Local evidence only. Wimblo_Module_Review.html v40.

## Local frontend review • Workspace and Payments, schema 70

1,275 focused tests and 10 desktop and mobile Chrome journeys passed. Checks included owner setup, workspace administration, directory customization, the interactive guide, payment intents and adjustments, Service tasks, Sales ownership and team targets. Chrome and axe checks at 320, 768, 1,024 and 1,440 pixels showed no horizontal overflow or reported accessibility violations on the inspected screens. Build, bundle provenance, catalog, test discipline and diff checks passed. These automated checks do not constitute a full accessibility audit.

The first brief labelled alphabetical rows as recent. Directory preview now filters the loaded set and retains a chosen record if the directory load finishes late. The delayed Chrome regression failed with the first organization replacing the selected contact. A second case created a record before a stale response. Both passed after the fix. A touch check caught a narrow All filter. Final mobile targets measured at least 44 by 44 CSS pixels. The guide uses the shared Marketing permissions workflow. The organization switch uses a verified name when supplied, short references for unnamed choices and full IDs for collisions. Tenant data access is unchanged.

The payment screen puts available balance ahead of audit references. No money moved. No external services, credentials or customer data were used by the application. Scope is local only. Review HTML v41 includes the example operating brief with synthetic records. No production or merged status change.

Evidence in /tmp/wimblo-targets.O9DqTv/{frontendRed,guideRed,guideRaceRed,guideFixed,guideMarketingRed,finalUiTests,finalUiGate,finalUiWeb,finalUiReviewB,touchRed,touchFinal,touchGate,shotFinal}. Hashes in .superpowers/frontend-payments-20261220/manifest.

## Local schema 71 • Payment settlements (8/10)

Chrome at 320 and 1,440 pixels followed a simulated payout from intake through matching, removal of a match and posting. After an interrupted save an administrator could switch screens, return and retry the same request. Reloading showed one internal posting reference.
347 focused tests, 41 Payments PostgreSQL checks, 21 database boundary checks and 47 persistence checks passed. Wimblo checked that the fee, refunds, losses and net amount added up to the gross. Recovery of an unconfirmed save is limited to the same signed-in workspace session.

Manual payout intake starts unmatched. Match verifies the single captured intent and requires an exact amount, currency and scale, matching refunds and losses, and no unresolved dispute. Only an explicit confirmation produces an internal posting. The test adapter remains disabled by default. No source balances, gifts or receipt state changed. Review found that a delayed adjustment could have begun before a removal of a match. The transaction now checks the release time before calling the test adapter. Another regression exercised a lost create response and navigation to another module. The pending request is retained in this workspace session and cleared on access changes. No payment data is persisted in browser storage. Full page reload and sign-out deliberately end this in-memory recovery opportunity. The related Core suite passed 465 tests. Workspace guide, intents, adjustments and settlement journeys passed on desktop and mobile.

Logs in /tmp/wimblo-targets.O9DqTv/{red71,rerun71,pp71b,pb71,pf71,pu71c,pw71c,core71final,gate71c}. .superpowers/payment-settlements-20261220/manifest records the local file hashes. Independent senior review, build, bundle provenance, catalog, test discipline and diff gates passed. Local evidence only. Wimblo_Module_Review.html v42.

## Local schema 72 • Payment sources (10/10)

Chrome at 320 and 1,440 pixels checked a simulated posting against dues and a gift. Voiding the dues assessment marked the comparison as outdated. The administrator removed the link, recovered from a lost reply and compared the posting with a gift without changing it.
363 focused tests, 56 Payments PostgreSQL checks, 21 database boundary checks and 47 persistence checks passed. The source had to match the recorded payer, gross amount and currency. A simulated payout did not change access, issue a receipt or create a gift.

The posted simulation must match one active payer, exact amount, currency and scale. No gifts, dues records, receipt amounts or access periods are created by the comparison. An outdated source remains visible for authorized review and explicit removal. A disabled source module hides the link and blocks replacement and replay. Senior review found two edge cases. Guarding relevant gift revisions now rejects a date change without a new version and prevents reducing a version. Pending exact receipts can still be recovered when the simulator is disabled after the original reply was lost. New simulation actions remain blocked. Related workflows passed 139 checks. The final source rerun passed 16 checks including direct gift edits.

Logs in /tmp/wimblo-targets.O9DqTv/{red72,rerun72,pp72b,pb72b,pu72b,pw72b,gate72b,pf72b,related72,source72c}. .superpowers/payment-sources-20261220/manifest records the local file hashes. Independent senior review, build, bundle provenance, catalog, test discipline and diff gates passed. Local evidence only. Wimblo_Module_Review.html v43.
