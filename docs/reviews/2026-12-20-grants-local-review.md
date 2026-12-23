# Grants · Incoming awards · 20 December 2026

Local changes in the designated Mac worktree based on ee33f5c. The checks use temporary tenants and synthetic records. The recorded main snapshot and deployed product have separate acceptance gates.

## What the operator can do

- Use **Upload evidence** in a grant to add a proposal, agreement, report or other document up to 1 MiB. Staff-visible metadata, including filenames, is visible to viewers. Only staff, administrators and owners can download those bytes. Administrator visibility restricts the metadata and download to owners and administrators.
- Retry the same upload in the same grant after a lost response. The server binds its request ID to the actor, application, metadata and digest. A successful replay points to the original document. A definitive refusal unlocks the form. A legacy object reference never makes a file downloadable.
- Complete a milestone with the matching final or submitted evidence. The recorded digest must match. A linked document stays protected from archive until the milestone is reopened. Restricted evidence also restricts the completed milestone and its history.
- Set a reminder on a milestone. The local worker records one task against the funder, assigned to the current eligible milestone owner. A date-only deadline stays in the title. A private milestone produces a generic title for an eligible administrator. This workflow sends no external notification.
- Review posted grant gifts in the award currency, load earlier records and link an eligible one. The available amount excludes active commitments. A later correction requires another review. Unlinking records a reason and preserves the gift and its allocations.

## Corrections and regression coverage

1. The original file flow could leave active unbound copies after an audit failure or concurrent retry. [The service](../../server/production/grantEvidence.js) locks the exact allocation, checks current bindings in a new read and requests retirement only for an unbound, unprotected version. Physical removal is outside this action. Uncertain cases remain in the operator inventory. Download checks include the original provider version.
2. Mobile checks exposed clipped evidence and award columns. Labeled rows preserve document details, full identifiers, keyboard actions and wrapping. Files with identical names remain distinguishable by their document details. A denied retry after an uncertain response releases the invalid attempt.
3. The reminder worker now checks the live milestone, module permissions and current owner in the CRM write transaction. A competing edit cannot publish an obsolete task. A renamed grant or changed funder retries the original job. A task without the matching creation event cannot prove a successful replay.
4. Migration 50 prevents a single gift from being counted against both a pledge and an award. Existing overlaps halt the upgrade before either claim changes. An authorized operator must review the source and release the incorrect allocation. The test uses an invented legacy conflict and records the unlink before retrying.
5. The award dialog previously considered only the first 100 posted gifts. The browser case puts 100 unrelated gifts ahead of the grant gift and follows the cursor. Review now includes the selected gift and grant versions, in addition to the database check of financial facts at insert.

## Evidence and limits

- [Private evidence](../../tests/integration/production-grants-evidence-postgres.test.js) exercises real HTTPS, tenant roles, PostgreSQL 17 and exact encrypted versions in local MinIO. Tests include a revoked session, interrupted readback, audit rollback, replay and restricted milestone completion.
- [Reminder delivery](../../tests/integration/production-grants-reminder-postgres.test.js) covers lease recovery, stale details, reassignment, role changes, a renamed grant with a different funder, suspended capabilities and duplicate delivery.
- [Award accounting](../../tests/integration/production-grants-api-postgres.test.js) races amendments and links, corrections and allocations. A USD 2,500.75 award less USD 1,200.25 received leaves USD 1,300.50. Unlinking restores the award balance without editing Fundraising.
- The browser journeys run in the local production-mode bundle at 320 and 1,440 pixels. [Evidence](../../tests/e2e/grants-evidence.mjs), [reminders](../../tests/e2e/grants-reminders.mjs) and [award changes](../../tests/e2e/grants-awards.mjs) use isolated workspaces.
- Scanner outcomes are synthetic. Database recovery verifies records and references. Live provider scanning, off-host byte recovery, real key custody, any hosted operation and customer acceptance remain unverified. No applicant portal or external delivery was assumed.

## Verification on the Mac

Schema 49 adds the evidence binding. Schema 50 checks grant and pledge allocations. The test upgrade intentionally stops on a conflicting legacy allocation and rejects schema drift. The corrected tenant-scoped fixture then upgrades and restores later refunds without rewriting the link snapshot.

The focused suite passed 320 checks, including role denials, post-read reconciliation conflicts, restart-safe retries, material changes during the review and distinct identities on narrow screens. All three browser journeys passed at both widths. The final award rerun repeated the second-page selection after a correction. The stale attempt returned HTTP 409 without saving a link. The fresh attempt used the reviewed version and corrected date.

The isolated migration and recovery suite passed 12 checks. Foundation passed 29 checks and storage passed 47. Build, bundle provenance, 10 capability checks, test discipline and whitespace checks passed. A prior combined PostgreSQL run had one failure in the legacy upgrade fixture. It attempted a reviewed unlink outside the tenant context. The test now scopes that action inside its own transaction.

The final combined rerun on schema 50 passed 3,427 application checks, a separate production entrypoint restart and 434 PostgreSQL checks with no failures or skips. Independent re-review found no outstanding blocker for these five local workflows. The full gift version is checked by the service. Financial details and pledge eligibility are checked again at insertion. An external reference changed between those checks can still commit. Reconciliation verifies the grant version and active link IDs again after the separate gift reads.
