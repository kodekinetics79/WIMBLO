# Wimblo complete production product implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Complete the durable Wimblo production product so every capability advertised to customers has a real PostgreSQL-backed workflow, role and module enforcement, tested failure states, responsive browser coverage, and no runtime dependency on demo/hard-coded data. Keep the existing synthetic evaluator separately build-separated and labelled.

**Architecture:** Extend the existing Express 5/React 19/PostgreSQL 17 modular runtime. Each production pack owns typed tenant tables, repository/service/routes, strict schemas, forced RLS and least-privilege grants. The production UI is generated from authorized modules and renders only implemented destinations. Financial history is append-only, with corrections and reassignment represented as new authorized facts. The evaluator's in-memory synthetic client remains isolated under `VITE_WIMBLO_APP_MODE=synthetic-evaluation`.

**Tech Stack:** Node.js 24, Express 5, PostgreSQL 17, React 19, Vite 6, Zod 4, node:test, Playwright Core, axe-core.

**Spec:** `docs/superpowers/specs/2026-11-11-wimblo-modular-saas-design.md` and the user-supplied JEF schema review evidence dated 2026-12-18.

## Global constraints

- RED-GREEN-REFACTOR for every behavior. Record the expected failure before production code.
- Existing migrations 1-24 are immutable. Add forward-only migrations from 25.
- Every tenant table has non-null `tenant_id`, composite tenant keys, `ENABLE` plus `FORCE ROW LEVEL SECURITY`, one tenant policy, and explicit runtime grants.
- No production code imports `src/production/synthetic*.js`, evaluator SQLite modules, or hard-coded business records.
- Money is exact integer minor units plus ISO currency. Posted financial facts are immutable; correction/void/refund/reassignment creates linked evidence.
- Issued receipts are immutable snapshots. Grant, event and pledge payment links cannot count one gift twice.
- The production capability catalog and UI advertise only packs with routes, persistence, authorization and browser journeys.
- Provider-dependent actions remain disabled unless configured and explicitly authorized. A disabled provider is a truthful state, not a fake success.
- Tests use disposable PostgreSQL 17 and loopback MinIO only. No remote database, customer data or paid provider is used.
- Keep committed source lean: no databases, WAL/SHM files, build output, dependency trees, worktrees, screenshots or local agent metadata.

## Review findings that become release gates

1. Gift allocations must sum to gift gross before posting; enforce in service and database.
2. Posted gift financial fields and terminal status are immutable; correction and refund/reassignment are linked facts.
3. Official receipt snapshots and numbers are immutable, one active receipt per gift, replacement/void is linked.
4. Grant payment links are unique per effective gift allocation and cannot exceed award/receipt totals.
5. Fiscal assignment is separate from transaction date, recorded with actor, reason, approval and history.
6. Audit histories have runtime write paths plus row and truncate protection and restricted grants.
7. Pledge payments cannot exceed the pledge or a gift; voiding/refunding releases effective receipt capacity.
8. Production catalog entries without real implementation must not appear in the UI or return successful lifecycle actions.
9. Production screens must show loading, empty, denied, unavailable, stale and provider-disabled states without synthetic fallback.
10. Browser E2E uses actual API state transitions and reload verification at desktop and mobile widths.

---

## Workstream A: financial truth and schema hardening

### Release checkpoint — 2026-12-18

The main-release candidate includes the reviewed schema report, compact project skills, staged-payload checks, a real PostgreSQL core browser harness, and repairs to migration privilege verification, task actor/assignee handling, financial audit capture and history recovery. The supplied JEF SQL remains a requirements reference; it was not executed against a product database or copied into the repository.

This checkpoint does not complete the plan. Marketing and Volunteer remain unfinished in the shared checkout; Events, Membership/Service and Payments/Intelligence remain in their existing worktrees. They are excluded from this candidate and remain unavailable. Full browser acceptance for Sales, Fundraising and Grants, complete sensitive-action audit coverage, provider acceptance and live production verification are still outstanding. Keep those tasks open; passing core journeys and local recovery checks do not close them.

### Sequential completion and senior review

Continue in dependency order: Core, Sales, Fundraising, Grants, Events, Volunteer, Marketing, Membership, Service, Payments, Intelligence. Use parallel workers within the active module with disjoint ownership, one integrating owner and an independent senior supervisor. Follow the compact [delivery protocol](../../../.agents/skills/wimblo-efficient-delivery/SKILL.md). Preserve existing implementation and unfinished worktrees; reconcile migrations and shared wiring before promotion.

At each handoff the independent senior reviewer checks the intended user outcome, module ownership, tenant and role boundaries, failure recovery and evidence against the candidate. The reviewer does not implement the fix under review. The integration lead records findings and corrective tests, requests a second review of material changes and separates local verification from release acceptance. Keep the active module open while a blocking issue remains. See the [Core review record](../../reviews/2026-12-20-core-senior-review.md).

The initial Core follow-up adds saved-report reopening, exact saved sort preservation, import validation/confirmed-result feedback, and repairs misleading history/save states. Expanded browser evidence must cover relationship work, reports/imports/exports and tenant/session boundaries independently of the baseline creation journey. Test-generated records stay in disposable local PostgreSQL.

The supervisor's section 4.1 review identified these remaining scope items; they are not completed by the initial follow-up:

- [x] Typed party-to-party relationship UI and versioned end/reactivate lifecycle, verified with real PostgreSQL and desktop/mobile browser journeys.
- [x] Transactional duplicate review and merge with retained lineage for eligible records, verified locally. Existing dependencies block the merge. See [merge verification](../../reviews/2026-12-20-core-merge-verification.md).
- [x] Desktop and mobile journeys verify private document upload, revision access, downloads and retention settings. Separate PostgreSQL and MinIO tests verify retention holds and interrupted removal of an exact revision. The product has no end-user deletion control. Hosted provider acceptance remains open.
- [x] Saved-task editing, reassignment, due/reminder dates and clearing, status transitions and conflict recovery: local desktop/mobile and durable-job evidence.
- [x] Task creation details, owner, due/reminder dates and explicit recovery for uncertain requests: locally verified persisted version-1 tasks/jobs, identical-ID retry after a checked absence, independent draft ownership, viewer denial and desktop/mobile accessibility. Reminder delivery and deployed acceptance remain separate.
- [x] Private report preparation in UTC, once or in daily, weekly or monthly series of 2–12 runs. Cancellation preserves completed results. Permission rechecks, month-end handling, replay and restart passed locally. Email delivery and deployed reminder acceptance remain open.
- [x] Configurable CSV columns for people, organizations, contacts and relationships. Both sides check the selected columns before approval and recovery. Tests cover original file bytes, reviewed conflicts, replay, default-template compatibility and tenant/role isolation with PostgreSQL and desktop/mobile browser journeys. People, organizations, contact points and relationships now have typed import and protected reversal. Committed batch history and receipt lookup are available with search within a page. Custom-field columns remain outside this flow.
- [x] Typed custom fields, tags, lists, private record views and reviewed bulk label changes verified locally. See [customization evidence](../../reviews/2026-12-20-core-customization.md) for the supported types and limits.
- [x] First-owner enrollment for newly provisioned identities and owner administration of non-owner roles, suspension, reactivation, recovery, invitations, team rosters and reusable Manager roles. Independent CSV and bulk grants and session revocation passed local checks. See [scope and evidence](../../reviews/2026-12-20-core-access-and-integrations.md).
- [x] Restricted audit viewer and versioned workspace preferences, including sidebar name, report locale, default currency and display time zone, verified locally. Control-plane audit history remains separate.
- [x] One connection per tenant, credential issue, expiry, rotation and revocation, read-only active relationship summaries, signed ID-only notices, retries and receiver deduplication passed with a private local receiver. External delivery is disabled.
- [x] Reconciled [Core and Sales ownership](../../reviews/2026-12-20-core-ownership.md) locally. Core retains the shared records. Commercial workflows require Sales. Migration 41 preserves the scope of prepared task and activity reports. Delegated exports cover party work only. No optional pack was promoted.
- [ ] Verify each complete module at its deployed revision and record provider/customer acceptance separately.

The subsequent [Sales review](../../reviews/2026-12-20-sales-local-review.md) records the local handoff and the checks for multiple pipelines, open stage reordering, lead qualification and conversion, stage history, weighted forecasts by stage, products and internal quote drafts. Migrations 42 through 46 belong to Sales. Ownership, team targets, quota reports and currency precision passed locally. Keep customer quote acceptance and hosted verification open separately. The [local Fundraising review](../../reviews/2026-12-20-fundraising-local-review.md) records historical gifts on migration 47, including the limits on prior receipts and proof of one-time posting. Earlier batch reconciliation, individual receipt comparisons and private recognition passed local checks through schema 48. Paid and public fundraising remain open. Continue with the local Grants evidence workflow. This decision leaves the earlier draft import ledger unchanged.

See [Core workflow and recovery checks](../../reviews/2026-12-20-core-import-operations.md) for the local changes through migration 40, operating limits and release dependencies.

Commit `6b9aceea957bbba0d53a3c7fd0ee2717f86336ac` published migration 30 for private documents, encrypted exact-version storage, scan/quarantine, revision access and retention, plus saved-task editing and typed relationship lifecycle. Its GitHub Actions run `50335190758` passed. Tests exercise real disposable PostgreSQL and MinIO; the browser scanner is explicitly synthetic, with a separate actual ClamAV clean/EICAR smoke. No hosted scanner-signature freshness or provider acceptance is implied. Commit `ee33f5c50365b57c480ed1ec7c26b3ffee375acc` published configurable people CSV mapping and task creation options; GitHub Actions `50340292280` passed all required checks. Core as a whole remains open; no other module is promoted. The [local Core review](../../reviews/2026-12-20-core-administration.md) records the browser, database, worker and recovery results. Published migrations 1–30 remain unchanged. Local migrations 31–35 cover duplicate merges, scheduled reports, relationship customization, team access and connections. Reconcile older migration reservations before integration. Twelve of thirteen follow-up checks have bounded local evidence. The final check requires a deployed revision and provider and customer acceptance. This count does not measure product completion.

Catalog availability, local checks, CI, main publication, deployment and customer acceptance are separate states. Do not turn this checklist into an inferred completion percentage or close missing workflows from a narrow passing test.

### Task 1: Fiscal attribution and reassignment history

**Files:**
- Modify: `server/persistence/migrations.js`
- Modify: `server/persistence/roles.js`
- Modify: `server/production/fundraisingRepository.js`
- Modify: `server/production/fundraisingRoutes.js`
- Modify: `server/production/fundraisingApi.js`
- Modify: `src/production/fundraisingGiftDraft.js`
- Modify: `src/production/GiftDetail.jsx`
- Modify: `src/production/FundraisingGifts.jsx`
- Test: `tests/production-fundraising-migration.test.js`
- Test: `tests/production-fundraising-service.test.js`
- Test: `tests/production-fundraising-routes.test.js`
- Test: `tests/production-fundraising-ui.test.js`
- Test: `tests/integration/production-fundraising-schema-postgres.test.js`

- [x] **Step 1:** Add failing tests for a transaction dated June 30, 2027 and an approved FY2028 assignment; assert original date, effective assignment, actor, reason, prior assignment and report use.
- [x] **Step 2:** Run the focused tests and capture RED because no assignment table/route exists.
- [x] **Step 3:** Add migration 25 with effective-dated `fundraising_fiscal_assignments`, composite tenant keys, append-only trigger, forced RLS and grants.
- [x] **Step 4:** Add repository methods to assign and supersede fiscal attribution with optimistic versions; reports use the latest effective assignment.
- [x] **Step 5:** Add a strict admin route and review UI; refuse stale, future, unauthorized or missing-reason changes.
- [x] **Step 6:** Prove restart persistence, tenant isolation, report totals and immutable history on PostgreSQL 17.
- [x] **Step 7:** Commit the task.

### Task 2: Financial corrections, refunds and receipt locks

**Files:**
- Modify: `server/persistence/migrations.js`
- Modify: `server/production/fundraisingRepository.js`
- Modify: `server/production/fundraisingRules.js`
- Modify: `server/production/fundraisingRoutes.js`
- Modify: `src/production/GiftDetail.jsx`
- Modify: `src/production/FundraisingGifts.jsx`
- Test: `tests/production-fundraising-service.test.js`
- Test: `tests/production-fundraising-receipts.test.js`
- Test: `tests/production-fundraising-ui.test.js`
- Test: `tests/integration/production-fundraising-receipts-postgres.test.js`

- [x] **Step 1:** Add failing tests proving amount/date/donor/status cannot be directly rewritten after posting and an issued receipt blocks source changes.
- [x] **Step 2:** Add failing tests for linked correction, void, partial refund/reversal and reassignment facts, with exact before/after cents and optimistic versions.
- [x] **Step 3:** Implement migration 27 with forward-only adjustment history and database guard triggers; posted rows retain original facts.
- [x] **Step 4:** Make official receipt issuance snapshot all material fields and make numbers immutable; replacement and void are linked facts.
- [x] **Step 5:** Update UI to show Original vs Current versus correction/refund history and disable controls that require a linked action.
- [x] **Step 6:** Run fund migration, service, receipt and real-PostgreSQL suites; run a double-submit and concurrent change test.
- [x] **Step 7:** Commit the task.

### Task 3: Pledge, grant and event payment allocation integrity

**Files:**
- Modify: `server/persistence/migrations.js`
- Modify: `server/production/fundraisingRepository.js`
- Modify: `server/production/grantsRepository.js`
- Modify: `server/production/grantsService.js`
- Modify: `server/production/grantsRoutes.js`
- Modify: `src/production/FundraisingPledges.jsx`
- Modify: `src/production/GrantsGiftDialogs.jsx`
- Modify: `src/production/GrantsDetail.jsx`
- Test: `tests/production-fundraising-service.test.js`
- Test: `tests/production-grants-repository.test.js`
- Test: `tests/production-grants-service.test.js`
- Test: `tests/integration/production-grants-api-postgres.test.js`

- [x] **Step 1:** Add failing tests for an overpaid pledge, a gift linked to two grant awards, and a future/void/refunded payment counted as received.
- [x] **Step 2:** Add failing tests for linked reversal releasing capacity and preserving history.
- [x] **Step 3:** Add migration 28 with effective payment allocations and deferrable/database guard constraints that conserve each gift amount.
- [x] **Step 4:** Apply allocations transactionally; serialize capacity checks and recheck current source status.
- [x] **Step 5:** Show received, committed, reversed and available balances separately in the UI.
- [x] **Step 6:** Verify concurrent writers, restart recovery and exact reporting totals on PostgreSQL 17.
- [x] **Step 7:** Commit the task.

### Task 4: Audit completeness and tamper resistance

**Files:**
- Modify: `server/persistence/migrations.js`
- Modify: `server/persistence/roles.js`
- Modify: `server/production/controlRepository.js`
- Modify: relevant repositories for financial, access, receipt, import and export actions
- Test: `tests/production-crm-security.test.js`
- Test: `tests/production-database-boundaries-postgres.test.js` under integration
- Test: `tests/integration/production-foundation-e2e.test.js`

- [ ] **Step 1:** Add failing tests that perform each sensitive write and assert exactly one transaction-linked audit fact with trusted actor/session context.
- [ ] **Step 2:** Add failing TRUNCATE, owner-update, forged-actor and direct DML tests.
- [ ] **Step 3:** Add append-only audit writes inside the same service transaction and restrict grants; no caller-supplied actor wins.
- [ ] **Step 4:** Add row and statement trigger protection plus owner-only maintenance tests.
- [ ] **Step 5:** Add an operator-readable audit query route with bounded pagination and no raw secret payloads.
- [ ] **Step 6:** Run the whole security/reporting suite and document residual owner-level trust.
- [ ] **Step 7:** Commit the task.

---

## Workstream B: missing production capability packs

### Task 5: Production Events and Volunteer pack

**Files:**
- Add: `server/production/eventsRepository.js`
- Add: `server/production/eventsService.js`
- Add: `server/production/eventsRoutes.js`
- Add: `src/production/EventsWorkspace.jsx`
- Add: `src/production/EventsApi.js`
- Add: `src/production/EventsDialog.jsx`
- Add: `src/production/VolunteerWorkspace.jsx`
- Modify: migrations, roles, production app, catalog, CrmWorkspace, production CSS
- Test: event/volunteer migration, repository, routes, UI, browser E2E

- [ ] **Step 1:** Write failing tests for event create, ticket types, registration, waitlist, check-in and cancellation.
- [ ] **Step 2:** Write failing tests for opportunity, shift, signup, hour claim, approval and retained history.
- [ ] **Step 3:** Add migration 30 for Events and migration 31 for Volunteer with typed tenant tables and guards; no cross-event ticket/registration references.
- [ ] **Step 4:** Implement repositories, services and routes with role/module gates and optimistic versions.
- [ ] **Step 5:** Build production screens for event and volunteer work; remove dead route fallbacks.
- [ ] **Step 6:** Run real PostgreSQL tests and desktop/mobile browser journeys including denied roles, empty, conflict and reload.
- [ ] **Step 7:** Commit the task.

### Task 6: Production Marketing and Communications pack

**Files:**
- Add: `server/production/marketingRepository.js`
- Add: `server/production/marketingService.js`
- Add: `server/production/marketingRoutes.js`
- Add: provider port under `server/production/providers/`
- Add: `src/production/MarketingWorkspace.jsx`
- Add: `src/production/MarketingApi.js`
- Modify: migrations, roles, app, catalog, UI
- Test: unit, route, real-Postgres, browser, disabled-provider journeys

- [ ] **Step 1:** Add failing tests for audience criteria, consent history, template version, draft campaign and recipient snapshot.
- [ ] **Step 2:** Add failing tests for provider-disabled, stale consent, suppression, duplicate execution and webhook replay.
- [ ] **Step 3:** Implement typed audience/template/campaign/suppression/event tables with immutable definitions and snapshots.
- [ ] **Step 4:** Implement TEST_ONLY transport plus a production provider adapter boundary that refuses until configured.
- [ ] **Step 5:** Build campaign/audience/consent UI with truthful Not sent/disabled states.
- [ ] **Step 6:** Verify exact-source changes, cross-tenant denial, idempotent dispatch and browser journeys.
- [ ] **Step 7:** Commit the task.

### Task 7: Production Membership and Service pack

**Files:**
- Add: service/membership repositories, services, routes and production workspaces
- Modify: migrations, roles, app, catalog, CrmWorkspace
- Test: unit, route, Postgres and browser suites

- [ ] **Step 1:** Add failing tests for membership plans, terms, renewals, status history and eligible member read/write scope.
- [ ] **Step 2:** Add failing tests for service cases, queues, assignments, SLA due dates, transitions and retained history.
- [ ] **Step 3:** Implement migrations 32-34 and real repository/service/routes.
- [ ] **Step 4:** Build production screens; no placeholder capability route.
- [ ] **Step 5:** Add denied-viewer, stale-version, tenant-crossing and restart tests.
- [ ] **Step 6:** Run E2E including mobile navigation and conflict recovery.
- [ ] **Step 7:** Commit the task.

### Task 8: Production Payments and Intelligence pack

**Files:**
- Add payment intent/event/reconciliation modules and production Intelligence workspace
- Modify: migrations, roles, app, catalog, UI
- Test: provider-disabled, deterministic priority, source freshness, webhook replay and no-write behavior

- [ ] **Step 1:** Add failing tests for payment intent, provider event idempotency, refund/dispute, unmatched settlement and manual posting.
- [ ] **Step 2:** Add failing tests that deterministic intelligence reads real tenant records, cites sources, refuses stale facts and never mutates.
- [ ] **Step 3:** Implement typed payment and intelligence tables in migrations 35-36 plus services/routes.
- [ ] **Step 4:** Build truthful provider-disabled and operator-review UI.
- [ ] **Step 5:** Reject stored card data, cross-tenant source IDs and duplicate settlement effects.
- [ ] **Step 6:** Run PostgreSQL/browser journeys and provider sandbox tests only when credentials are explicitly supplied.
- [ ] **Step 7:** Commit the task.

---

## Workstream C: make “complete” enforceable

### Task 9: Capability admission catalog

**Files:** module catalog, migration admission metadata, UI navigation, tests.

- [ ] **Step 1:** Write a failing test that every advertised module has `implementationStatus:'available'` only when routes, tables, service, UI entry and E2E spec exist.
- [ ] **Step 2:** Add metadata and an admission checker that refuses enabling an incomplete pack.
- [ ] **Step 3:** Render setup entries for unavailable packs as explicit unavailable/operator work, never a blank screen.
- [ ] **Step 4:** Verify the production navigation contains no unimplemented destination.
- [ ] **Step 5:** Commit.

### Task 10: Real E2E product certification

**Files:** `tests/e2e/`, `scripts/product-e2e.mjs`, package scripts, CI.

- [ ] **Step 1:** Start disposable PostgreSQL, apply migrations, bootstrap two tenants, log in through the actual UI and exercise each available pack.
- [ ] **Step 2:** Assert create, read after reload, update, stale conflict, denied role, provider-disabled and mobile layout states.
- [ ] **Step 3:** Capture only sanitized failure artifacts; keep screenshots out of Git.
- [ ] **Step 4:** Add the E2E gate to CI and local certification.
- [ ] **Step 5:** Require exact candidate SHA and clean tree for promotion evidence.
- [ ] **Step 6:** Commit.

### Task 11: Lean Git and release artifacts

- [ ] **Step 1:** Keep `node_modules`, `dist`, data, WAL/SHM, worktrees, local screenshots and agent caches ignored.
- [ ] **Step 2:** Move release screenshots/evidence to external artifact storage or document reproducible commands instead of committing binaries.
- [ ] **Step 3:** Verify `git ls-files` contains no runtime databases or generated bundles.
- [ ] **Step 4:** Report committed size and clone cost.
- [ ] **Step 5:** Commit documentation/config only.

### Task 12: Independent release review

- [ ] **Step 1:** Dispatch independent database, security, finance and UX reviewers against the exact candidate diff.
- [ ] **Step 2:** Fix every Critical/Important finding RED→GREEN and rerun the full suite.
- [ ] **Step 3:** Require real PostgreSQL/MinIO certification, full tests, build, accessibility and E2E.
- [ ] **Step 4:** Record implementation, local verification, CI, merge, deployment, UAT and acceptance as separate states.
