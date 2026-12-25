---
name: wimblo-real-data-acceptance
description: Verify Wimblo capability acceptance through the production UI, real API and disposable PostgreSQL. Use for end-to-end completion, browser regression or capability promotion where synthetic screens and browser launch checks are insufficient.
---

# Real-data acceptance

No skill guarantees feature completeness. Only observed, revision-bound implementation and acceptance evidence supports a completion claim.

Real data here means records persisted through the production application in an isolated test environment. Generate test identities and inputs per run; do not copy customer data, depend on fixed tenant IDs, insert production demo records or hardcode business results. Deterministic test expectations are allowed and must be calculated from the test's inputs and persisted facts.

## Establish the target

Read the [completion contract](../wimblo-production-completion/SKILL.md), relevant [capability matrix](../wimblo-production-completion/references/capability-acceptance.md), [admission authority](../../../server/production/moduleService.js), [E2E entry](../../../tests/e2e/product.spec.mjs), [runner](../../../scripts/product-e2e.mjs) and [package scripts](../../../package.json). Inspect what executes; a name, file existence, Chrome launch or green exit alone is not journey evidence. See [audit gaps](../../../docs/engineering/skill-routing.md#read-only-audit) before relying on the current gates.

Use disposable loopback PostgreSQL, isolated roles and the production build/runtime, with generated test tenants and authorized test accounts. Run migrations and test bootstrap only against this isolated target. Confirm the production UI talks to its actual API/database; no synthetic-evaluation mode, evaluator SQLite, intercepted successful CRUD responses or in-memory replacement repository. Record actual runtime/build configuration without credentials. Keep provider transport disabled or explicitly test-only; neither proves live sending or settlement.

## Exercise observable behavior

1. Start with an empty tenant and log in through the UI. Assert successful empty, loading, denied, unavailable and provider-disabled states distinctly from server/network failures.
2. Create a record through the UI, capture its returned identity, verify the persisted API/database fact, then reload and navigate back. Update through the UI and verify the saved version and relevant audit trail; restart the disposable API/worker when claiming restart durability.
3. Use a second browser context for a stale-version conflict. Exercise rejected validation, failure/retry and double-submit without silently creating duplicates. Controlled fault injection is allowed for failure cases, labeled separately from successful real-data journeys.
4. Use a second tenant and a restricted account to prove cross-tenant and denied-role behavior through both UI and direct API attempts. Browser storage or client-supplied identity must not override the server session.
5. At desktop and mobile widths, verify navigation, dialogs, keyboard/focus, readable errors and saved results; check 320 CSS pixel reflow where applicable. For money workflows, reconcile UI/report totals with persisted facts using the [financial review](../wimblo-schema-financial-review/SKILL.md).

Use the smallest journey set covering the changed behavior and admission claims. An unavailable module should truthfully refuse entry; do not mark it available solely to make a test pass. On failure, repair and rerun within the authorized implementation scope; for acceptance-only work, report the failed condition and reproduction.

## Evidence and admission

Record candidate revision and dirty-diff identity, commands, runtime mode, tested capabilities/roles/viewports, actual assertions, pass/fail/skip counts and sanitized artifact locations. Screenshots alone cannot prove persistence. Keep screenshots, traces, databases, cookies and credentials out of Git; use ignored local artifacts or approved external storage with redaction.

Missing browser, database, account setup or full journey harness blocks the affected acceptance claim. Implement missing harness work only when in scope; never relabel launch checks as full E2E. Report skipped paths and provider/live-UAT limits explicitly. Promote only after the completion contract passes for the exact clean candidate, keeping local acceptance, CI, deployment and customer UAT distinct.
