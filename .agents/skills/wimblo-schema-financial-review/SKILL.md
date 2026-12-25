---
name: wimblo-schema-financial-review
description: Review Wimblo PostgreSQL tenant isolation and financial integrity when changing migrations, grants, posting, receipts, allocations, fiscal attribution or audit persistence. Produce evidence-backed findings and verify authorized repairs.
---

# Schema and financial integrity

No skill guarantees feature completeness. Only observed, revision-bound implementation and acceptance evidence supports a completion claim.

Use the [completion contract](../wimblo-production-completion/SKILL.md) for the surrounding product slice and [routing guide](../../../docs/engineering/skill-routing.md) for implementation or security review. Keep a findings-only request read-only; otherwise complete authorized repairs and verification.

## Trace the invariant

Read [migrations](../../../server/persistence/migrations.js), [role grants](../../../server/persistence/roles.js), the affected repository/service/routes and their real PostgreSQL tests. Derive business rules from the approved spec and current tenant configuration, never invented customer examples or hardcoded balances. Reserve an unused forward migration against the current tree and active plan; do not rewrite applied migrations or assume a remembered version is free.

For each affected write, map the invariant to its database constraint or trigger, transaction boundary, runtime role, API validation and observable test. Review only the relevant domains:

| Domain | Required evidence |
|---|---|
| Tenant boundary | Non-null tenant identity, composite tenant foreign keys/uniqueness, ENABLE and FORCE RLS, effective tenant policy and least-privilege grants. Use trusted session identity; test another tenant's IDs, absent context and forged actor inputs. |
| Money and posting | Exact integer minor units with explicit ISO currency; reject unsafe numeric conversion, fractional units, overflow and unauthorized mixed-currency allocation. Gift allocations equal gross at posting; committed effective allocations cannot exceed their source or target. |
| Corrections and receipts | Posted facts and issued receipt snapshots/numbers cannot be rewritten. Correction, refund, void and replacement retain linked originals and actor/reason. Effective totals and released capacity reconcile without duplicate counting. |
| Fiscal attribution | Transaction date remains intact; approved assignment and supersession retain previous assignment, actor and reason. Reports use the intended effective assignment. |
| Concurrency and replay | Concurrent capacity/posting/receipt operations serialize correctly; stale versions fail. Same idempotency key and same payload do not duplicate effects; changed payload or cross-tenant replay cannot reuse the result. |
| Audit and privileges | Successful sensitive writes and their audit facts commit together; rollback leaves neither partial effect. Runtime UPDATE, DELETE and TRUNCATE cannot erase history. Document owner/maintenance trust separately from runtime protection. |

## Verify and report

Use disposable loopback PostgreSQL with separate migration, tenant and control roles, following [the foundation verifier](../../../scripts/postgres-foundation-verify.mjs). Test API behavior and direct SQL under the relevant role: mocked repositories and migration-text assertions do not prove constraints. Include a two-connection race and failure/rollback case when the invariant depends on concurrency or atomicity. Never point destructive tests at customer or shared databases.

Inspect [package scripts](../../../package.json) before choosing checks. `npm run verify:postgres-boundaries` explicitly lists files; run affected integration tests missing from that list separately. Pair focused tests with `npm run verify:postgres-foundation` when grants or foundation behavior change. A missing database is blocked verification, not a passing skip.

Report each finding with severity, file/line, violated invariant, reproduction, affected role/tenant boundary, and fixed / suppressed-with-reason / still-open status. Bind results to HEAD plus the tested dirty diff when applicable; clean candidate evidence is required for release. Broader Daybreak scans supplement these database proofs; do not represent a scan as financial acceptance.
