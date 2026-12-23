# Wimblo PostgreSQL architecture — consolidation decision

Status: proposed local architecture policy; no schema change or rollout implied. Review baseline: schema 73, local development HEAD 48e01e7 and the reconciled W00 work in progress. PostgreSQL 17 is the documented runtime and local acceptance target. The platform's customer data stays on PostgreSQL; the SQLite evaluator and historical migration/recovery compatibility remain separate.

## One database per environment, not one per module

Use the existing PostgreSQL database per environment, with public/business and wimblo_platform/control boundaries. Keep independent, least-privilege control and tenant identities/pools, plus an owner/migration identity accessible only for controlled maintenance. Do not collapse production, staging or synthetic local environments into one database. Do not add a cluster, service, replication topology, or paid dependency without measured need and owner approval.

## Authoritative relational spine

| Canonical entity | Reuse across module boundaries | Do not duplicate |
|---|---|---|
| Tenant and access | Tenant, identity membership, role, team, ownership | Separate tenant/user rows per module; login identity is not a constituent |
| Party | People and organizations, typed relationships, contacts and communication preferences | Independent donor, member, customer or volunteer identity/address copies |
| CRM subject | Leads, opportunities and canonical parties linked to activities, tasks, documents and ownership | Unconstrained polymorphic object IDs or repeated task/audit systems |
| Money | Gift/pledge/receipt/adjustment records and exact allocations; payment intent, event, posting and settlement reconciliation with explicit purpose | Floating amounts, mutable posted facts, treating a pledge or provider event as settled cash |
| Purpose-specific facts | Event registration/attendance, volunteer shift/hour, membership term, grant award, service case, marketing consent/delivery | Repeated profile fields, generic status tables that erase domain constraints |
| Evidence and lifecycle | Scoped, versioned audit and import lineage; outbox/jobs and object custody metadata | Duplicate histories, unbounded event payloads, object bytes in relational tables |

Use composite tenant-inclusive foreign keys and uniqueness wherever a tenant relationship crosses a table; allow independent identity/catalog references only with explicit control-plane rules. Retain effective dates, idempotency keys and append-only financial/custody history. Keep JSONB for genuinely configurable metadata, not as a replacement for keys or financial data. Use normalized tables and true many-to-many bridges; avoid excessive joins by designing for measured access paths, not by duplicating authoritative state.

## Reconcile older implementations without destructive DDL

The independent static review of schema 73 found 128 distinct literal CREATE TABLE definitions, 330 literal REFERENCES clauses, and 153 literal CREATE INDEX statements. These are static migration-code counts, not effective catalog counts. Older worktrees contain competing migration versions 30–36 and alternate Marketing, Volunteers, Events, Membership, Service, Payments and Intelligence tables. Map distinct workflow behavior and tests to existing canonical records first. Preserve applied migration history; introduce a forward version >=74 only for an independently proven missing invariant. No arbitrary table-count target. Legacy records/users/gift_ledger and gift allocations are not safe drops while import, recovery, repository and role contracts still reference them.

## Performance and capacity

- Make tenant scope the leading key for tenant-scoped access where justified by actual WHERE/ORDER BY; add selective predicates, partial active/current indexes and stable keyset pagination. Check FK-side query access and tenant composite uniqueness. Never create an index just because a column exists or drop one because it is absent from a source-code grep.
- Measure representative synthetic workloads with two or more tenants. Capture EXPLAIN (ANALYZE, BUFFERS), query counts, p50/p95, row and index sizes, lock waits and retries, before and after. Agree on latency, retention and throughput budgets before claiming improvement. Partition only a proven high-volume historical workload; keep normal OLTP joins and constraints intact.
- Budget database connections across all web/worker replicas and separate pools. Current runtime defaults DB_POOL_MAX=10 per pool, worker concurrency=4, idle polling=1000ms. One web and one worker with two pools each can consume 40 default slots; reserve owner/admin and maintenance connections, measure actual usage, and lower settings only with concurrency/load evidence. Do not increase cluster count to hide inefficient queries.
- Use explicit bounded transactions, optimistic version checks, retries and idempotent outbox processing; exact financial reconciliation and audit must remain transactional. Run real PostgreSQL RLS, role, FK, unauthorized, concurrent writer, migration and backup/restore checks on disposable synthetic data. No production data or hosted test infrastructure.

## Retirement gates

For each old table/file, identify callers including dynamic SQL, grants, replay, migration/checksum history, imports, audit/retention and restore. Map source-to-target records and invariant tests, rehearse forward migration/backfill with exact reconciliation, confirm rollback/forward recovery, independently review and record approval. Delete redundant working files only after the consolidated development candidate contains or intentionally supersedes all valid work. No destructive production migration or publication is authorized by this design.

## Measured baseline — PostgreSQL 17.10, empty disposable schema

Actual pg_catalog inventory after applying all 73 migrations: **129 tables, 327 foreign keys, and 359 indexes**. Public/business schema: 111 tables, 300 foreign keys, 323 indexes. Control schema: 18 tables, 27 foreign keys, 36 indexes. FORCE RLS is enabled on 116 tables, including 110 of 111 public tables; the sole public exception is the migration ledger. Twelve control-schema tables are without FORCE RLS, and their separate role/protected-table boundaries remain subject to verification. All 300 public foreign-key definitions include tenant_id; 11 of 27 control foreign keys omit tenant_id and point to the central identity or module catalog. This is structural evidence, not proof of every authorization or data-dependent query. The empty catalog does not establish storage volume, performance, useful index count, or a basis for dropping tables.

The dedicated synthetic PG17 container was created using an already-cached image with no pull, then removed. Do not extrapolate empty-schema counts to production workloads or reduce the table count without workflow, data and recovery evidence.

### Index triage from the empty-schema inventory

No exactly identical unique/nonunique index definition groups were found. A conservative catalog screen identified 160 of 327 foreign keys across 94 source tables without a matching simple, leading, non-partial B-tree column set. These are review candidates, **not 160 confirmed missing indexes**: partial/expression indexes, immutable parent rows, low-cardinality relations, and actual query/retention patterns change the need. Prioritize measured high-traffic tenant/party/ownership lookup and parent lifecycle checks; compare representative execution plans and write cost before adding or removing anything. This avoids inflating index count or buying a larger cluster to compensate for inefficient access paths.
