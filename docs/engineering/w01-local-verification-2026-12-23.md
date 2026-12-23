# W01 constituent imports — local reconciliation verification, 23 December 2026

Local prerequisite: `717367768eb4495dc1c80e02e72d8575a2b1a980` (W00 local-verified). The delivery gate admitted W01 before implementation. Tested source manifest SHA-256: `32bb9d0cc50d021210fe16a0f1cf96c2e3848a8100a9a00675149198268db48d`. Evidence refers to the local candidate containing this document, not remote main.

## Reconciled behavior

Earlier CSV-mapping and task-creation dirty worktrees retain their old test requirements in the current implementation (one Sales report test was superseded by stricter server-approved columns/exact currency coverage). The original PR5 real HTTP/PostgreSQL reversal scenarios already exist in the current constituent import integration file: two matching cases and one expanded to include actor-role/cross-tenant parameter forgery. No duplicate file, competing migration or data model was introduced.

A reviewed import-reversal status indication had been lost in recent directory, People list and global search. `partyKindLabel` now adds “Import reversed” only for authoritative `importRetiredAt`, preserving normal inactive labels and all routes. Two meaningful regression tests failed before the fix, 19/19 focused tests passed after it, and the real browser proves retirement and search labels for persisted records, ordinary non-retired results and responsive behavior. Independent senior review confirmed tenant-filtered existing data, no expanded disclosure/request/mutation, and accurate copy.

## Fresh verification

| Check | Result |
|---|---|
| Targeted UI, CSV, task, import/reversal and resumability/contract tests | 175/175 |
| PostgreSQL 17.10 real integration: constituent import (all four entity types, including historical HTTP scenarios), CSV mapping, reviewed reversal | 35/35 |
| Real Chrome + PostgreSQL 17.10 | 4/4 segments at desktop/mobile: task details, people CSV mapping, task creation, typed import/dependency/retirement |
| Production build, discipline, delivery order, diff | passed |

The PostgreSQL test image was cached and no image was pulled; the dedicated synthetic container was removed. These tests establish W01 local verification. Historical direct HTTP scenarios were included without duplicating tests. Full W00 application counts are parent evidence, not a new full W01 run. No hosted CI, push, Vercel deployment, real customer data or live provider use. W01 has not been integrated to remote main, customer accepted or released.

The two dirty Core CSV/task worktrees have a verified functional-supersession record for their reviewed scopes; original source and snapshot remain retained. Do not delete them prematurely: remaining competing module worktrees and recovery/cost/release checks are still open. The local milestone sequence may now admit W02 gift-history import/reconciliation from this exact W01 candidate. No overall local workflow metric change (91/95).
