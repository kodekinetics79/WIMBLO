# Core imports, document retention, reporting and access

20 December 2026 · Local engineering verification

The checkout `feat/core-merge-20261218` starts at main `ee33f5c`. All five changes are local. The two older draft branches diverged before the published document and reporting work. The integration retains migrations 1–30 on main and local changes 31–35. Do not apply competing migration numbers from a draft branch. The delivery-order check on the isolated draft plan allowed W01 to continue. That check does not promote the local build or change the draft.

## Operating boundaries

| Migration | Workflow | What the checks establish |
| --- | --- | --- |
| 36 | Import and reversal | Owners and administrators can review people, organizations, contact points and relationships. The people mapper retains original file and row evidence. Replaying an accepted batch preserves the receipt. Reversal retires eligible unchanged inserts and retains history. Dependencies, edits and mixed update batches block this operation. Custom-field columns are outside this flow. |
| 37 | Document removal | A database retention check, holds and a durable removal request protect a specific provider revision. An interrupted removal can resume without deleting a later version. Provider checks used local versioned MinIO. |
| 38 | Scheduled preparation | A requester may schedule a single UTC run or 2–12 daily, weekly or monthly runs. Short months clamp to their last day without moving the anchor for the following month. A conflicting series fails as a unit. Jobs recheck authority. Cancelling pending runs preserves ready private results. This does not send email. |
| 39 | First owner | A new identity uses the provisioned code, a password and MFA. The invitation, provisioning record, issuer, active workspace, Core status and absence of an existing owner must agree. Concurrent submissions produce one membership. If the response is lost after creation, sign in with the chosen credentials to finish enrollment. Existing identities keep their provisioning path. |
| 40 | Manager roles | An owner with recent MFA can save up to 100 named roles per workspace, counting archived roles. Manager operations are organization-wide. CSV export and reviewed bulk tag or list edits are independent grants. A named assignment binds the reviewed role version. Assigned roles cannot be edited or archived. Removing access revokes old sessions. |

A business-data restore must leave destination access controls untouched. The recovery fixture seeds different source and destination roles and memberships, checks destination permissions after restore, and checks the inventory of tenant data tables separately. Control-plane backup and recovery require their own operational procedures.

## Reproduction

Use disposable local PostgreSQL databases, local versioned MinIO, synthetic tenants, the test inbox and the local notice receiver. Never point these fixtures at a customer environment. Use the repository test harness and its documented local ports.

- Run `npm test`, then `npm run verify:postgres-boundaries`. Focused database cases include `production-constituent-import-postgres.test.js`, `production-object-custody-postgres.test.js`, `production-report-schedules-postgres.test.js`, `production-first-owner-postgres.test.js` and `production-core-roles-postgres.test.js` under `tests/integration/`.
- Run `npm run verify:postgres-foundation`, `npm run verify:postgres` with the disposable foundation URL and `npm run test:postgres` against the separate legacy cluster.
- Run `npm run test:e2e` with production builds and desktop and mobile browsers. Confirm real persistence, reload, role denial and retry. Two tests guard against counting preflight or a refused database as evidence.
- Run `npm run build`, `npm run check:bundle-provenance`, `npm run test:discipline`, `npm run check:capability-admission`, `npm run audit:a11y` and `npm audit --audit-level=high`.

## Local results on schema 40

| Check | Result |
| --- | --- |
| Application and serial restart | 3,039 passed plus 1 passed |
| PostgreSQL integration | 287 passed |
| PostgreSQL foundation and legacy | 29 and 85 passed |
| PostgreSQL and MinIO recovery | 47 passed |
| Browser workflows and evidence guards | 16 workflow checks and 2 guards passed |
| Automated accessibility | 62 screens, zero detected violations |
| Build, bundle provenance, test discipline, module admission and dependency audit | Passed |

Counts are separate because some checks overlap. The Grants navigation assertion was updated to match the new focus argument, require the early return for unavailable capabilities and match the identity on the Grants component itself. All 64 focused Grants checks and the full application rerun passed.

## Release boundary

Keep Sales and public release on hold. The 12 local checks in the delivery plan cover defined workflows. Hosted scanner and storage behavior, off-host restoration, actual mail and reminder delivery, an approved external receiver, release review and customer acceptance need separate evidence. The production catalog and requirements register have not been promoted. No hosted CI or deployment ran for this work.

## Configurable columns · 20 December 2026

Owners and administrators can select **Map CSV columns** in the directory importer. Import people and organizations before their contacts and relationships. Each field needs a distinct header. The field names can differ from the source headers, including Unicode names. The file may contain extra columns. Remove sensitive data before upload because the original file is sent intact, even when some columns are ignored.

The standard template remains the way to link an existing party by ID. In mapping mode an extra `existing_party_id` column never links a record. Contact imports never imply consent. The client sends a base64url UTF-8 JSON object in `X-Column-Mapping` alongside the original CSV. The header carries the selected names only. Keep it out of request logs. The server rejects mixed mapping formats. Both sides normalize field order and verify the column digest for mapped reviews, conflict reconciliation and receipts. A mismatch blocks approval or leaves the original operation locked for recovery. Editing a selection requires a new preview.

The service preserves previous row fingerprints. Organizations, contacts and relationships compare canonical business fields. A mapped person with a changed source hash also compares the stored display, first and last names after status and version checks. This includes older requests with an implicit people mapping. Matching names leave the original mapping untouched. After a manual edit and reconciliation, different names may still propose an update. Historical CSV contents cannot be reconstructed from their hashes.

The [HTTP and database tests](../../tests/integration/production-constituent-import-postgres.test.js) cover template compatibility, replay, stale reviews and unchanged mappings. The [browser journey](../../tests/e2e/core-constituent-workflows.mjs) exercises all four types at 320 and 1440 pixels with reordered Unicode columns, original BOM and CRLF bytes, a deliberately invalid ignored ID, duplicate column rejection and approval invalidation. The [UI regressions](../../tests/production-constituent-import-ui.test.js) reject absent or inconsistent mapping digests. These local checks do not verify a hosted proxy or restore overwritten fields.
