# Core CRM senior review · 20 December 2026

## Decision

Continue with Core only. The independent reviewer cleared the two blocking findings after reviewing the corrections and the linked tests. The review covered selected paths in the working tree. It did not inspect every line of every local change. The integration lead ran the combined checks. No candidate commit, hosted CI verdict, deployment or customer approval exists. Sales, merge and release remain on hold.

Base commit `ee33f5c50365b57c480ed1ec7c26b3ffee375acc` on `feat/core-merge-20261218`. The local code and test inventory has SHA-256 `28ac0c5788f1cd66d56ab15379eb9c0c84fb051165b618821cf0ecd228ab8df9`, computed from `git ls-files --stage -- server/production server/persistence src/production shared tests scripts` in a temporary candidate index. It excludes review documents and leaves the working index unchanged.

## Findings and evidence

| Finding | Disposition and observable behavior |
| --- | --- |
| P1 · Sales work appeared in Core reports | Fixed. Task and activity results check subject type, organization and Sales entitlement before count and limit. Delegated Manager exports include only work linked to people and organizations. Preview can include authorized Sales work. |
| P1 · Workspace preferences reset on reactivation | Fixed. Re-enabling or retrying a failed admission preserves configuration. The PostgreSQL settings test checks the selected branding, locale, currency, time zone, version and unrelated configuration. Disabled Sales no longer presents as read-only. The directory requires enabled Core. |
| P2 · Different scope across runs of the same report | Fixed. A worker records original coverage in migration 41. The result identifies party-only, mixed or unknown coverage. A three-day series spans Sales enabled, disabled and re-enabled. Mixed and pre-41 unclassified snapshots require enabled Sales. New party-only results remain party-only after reactivation. |
| P2 · Older work was unreachable | Fixed. Owners can page through private runs, saved definitions and notices tied to the current credential. Tests cover tied timestamps, 103 visible definitions, more than 100 newer runs, failed notice 101, access loss and foreign cursors. Saved definitions are a live list. Updating a report can move it between pages. |
| P2 · Ambiguous import recovery | Fixed. An exact retry that returns conflict rechecks the original key before a new preview. For reversals, a confirmed status check returns the receipt or requires new acknowledgment after a rejected retry. Inconclusive responses keep the exact request locked. |
| P2 · Audit names and evidence boundaries | Fixed. The restricted viewer now identifies both notice setting changes while leaving unknown values hidden. The local catalog tracks Core through 41. Document deletion retries are verified in storage tests. The product UI verifies retention settings and downloads. |

Owners and admins with recent authentication can browse committed imports without keeping an ID. Each page includes ten summaries, ordered by preview time. Search applies to the displayed page. The API excludes file contents, names, source keys and review tokens. Choosing a result requests a fresh review or its existing receipt. It never submits a reversal.

## Evidence index

- [Work visibility, recurrence and saved pages](../../tests/integration/production-work-report-scope-postgres.test.js), [report UI](../../tests/production-reports-datasets-ui.test.js) and [private schedule paging](../../tests/integration/production-report-schedules-postgres.test.js).
- [Populated upgrade and logical restore](../../tests/integration/production-database-boundaries-postgres.test.js). An existing ready result on schema 40 remains unchanged with unknown scope after migration 41. A separate encrypted backup and restore on schema 41 preserves stored scope. Direct cross-version restoration was outside these tests.
- [Workspace settings](../../tests/integration/production-crm-settings-postgres.test.js), [import history](../../tests/integration/production-constituent-import-postgres.test.js) and [browser import retrieval](../../tests/e2e/core-constituent-workflows.mjs).

## Verification sequence

| Stage | Observed result |
| --- | --- |
| Schema 41 foundation, PostgreSQL with MinIO, and legacy PostgreSQL | 29, 47 and 85 passed respectively |
| Full integration and end-to-end suites before the last saved definition pagination change | 317 PostgreSQL checks and 18 end-to-end checks passed. The end-to-end count includes 16 workflows and two evidence guards. |
| After the saved definition pagination change | 203 focused report and access tests passed, including the real PostgreSQL list and schedule tests. All three affected browser workflows passed again. A separate local browser check selected definition 101 for scheduling using the keyboard at 320 and 1440 pixels. |
| Final application suite | 3,066 passed plus a serial restart test. No skips. |
| Production build and other checks | Bundle provenance, test discipline, five admission checks, candidate file checks and dependency audit passed. The automated accessibility scan found no violations on 62 screens. |

Some suites overlap. A successful browser check does not establish accessibility certification, and the full integration suite predates the final paging change. The independent reviewer examined code and evidence and did not rerun the tests personally.

## Release dependencies

Keep hosted mail, reminders, real receiver delivery, provider storage, scanning and off-host recovery unverified until tested on the approved environment. Maintain separate integration and customer sign-off. The local inbox and receiver use synthetic records only. The local ledger on the older draft and the current plan describe different branch histories. Neither the branch nor the milestone was promoted by this review.

## Later local decision · 20 December 2026

The twelve local Core follow-ups have passed. Continue local development in Sales. The thirteenth item covers deployment, providers and customer acceptance. It remains open. This decision does not authorize Git publication, promotion, provider activity, a change to the draft donor sequence or production use.

The independent reviewer found that a mapped preview or receipt could be accepted when a server ignored the selected columns. Six UI regressions reproduced missing or different digests. The client now compares normalized columns on preview, conflict review, commit and status recovery. Uncertain receipts preserve the original key. The reviewer cleared the correction and examined the safeguard for unchanged names. The integration lead reran verification after the implementation changes.

- Local source and test inventory `ea4ea1da3400c3710045332fcf53e804065d250d04dd767776d6cb80c3b4cfc7`, based on `ee33f5c`. Captured from a disposable index before Sales work using the same paths as above. No application migration was added.
- 3,089 application checks and one process restart passed. All 328 integration checks passed against local PostgreSQL and MinIO. The six focused import cases include additional assertions after the integration run started. A further PostgreSQL test demonstrated that a notes-only change still permits retirement of the original batch.
- 19 end-to-end checks passed, including two checks on evidence quality. At 320 and 1440 pixels, the browser confirmed Unicode headers, unaltered file bytes, viewer denial, invalidated approval and receipts for all four record types.
- Production build, bundle provenance, five admission checks, test discipline, dependency audit and isolated candidate file checks passed. Automated accessibility checks reported zero violations on 62 screens. Test sets overlap. Provider and hosted results remain unverified.

The [import record](2026-12-20-core-import-operations.md) explains template compatibility and recovery limits. Sales work has its own evidence boundary. The [December plan](../superpowers/plans/2026-12-18-wimblo-complete-production-product.md) governs local sequencing on this branch. The separate draft ledger still holds gift imports.
