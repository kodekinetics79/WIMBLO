# W00 foundation — local reconciliation verification, 23 December 2026

Base: `48e01e70120d365fc123159baaf317a95e91ae3b` (incorporates main UI changes). Tested source manifest SHA-256: `537c6ed536170f71eebe326300edb2288ab0fa716bf7cf9cce3bb3a03e777f5e` (ordered tracked server/client/shared/test/script/package paths plus recovered guard and new regression test; path NUL followed by each file SHA-256 digest). The local commit containing this record identifies the candidate. A dirty historical audit branch and older module worktrees were preserved before changes; no older files were removed.

## Restored order and acceptance

Recovered the 16-milestone delivery graph, original historical evidence, instructions and gate from `7b34008`. W00 was re-opened on this different candidate; historical states were not blindly transplanted. `npm run check:delivery-order` and six guard tests passed. No CI configuration was changed. Local check is explicitly operator-run, with structural tests included in the application suite.

## Confirmed defect and independent review

Legacy SQLite-to-PostgreSQL conversion must require a previously provisioned target tenant. The earlier restricted role failed closed with PERSISTENCE_TENANT_ISOLATION (permission denied for tenants) instead of the explicit PERSISTENCE_NOT_FOUND; no tenant was created by that path. New logic validates the existing schema and runtime role without automatic registration, then performs tenant-scoped lookup before any import writes. Dry-run and existing-tenant copy remain valid. Genuine RED on PostgreSQL 17.10: 3 pass, 2 fail including one parent test and the targeted child. GREEN: 5 pass, 0 fail. Production role checks were not loosened for PostgreSQL 16. Separate independent senior review confirmed tenant/role boundary, transaction atomicity, and migration precheck; the review also accepted the two narrow corrections below.

A full run exposed two issues: unstated local-only admission-script policy and a hardcoded mobile tab fallback color. Both were corrected without changing hosted CI or relaxing the product style assertion; focused CI-policy, fundraising UI and delivery tests passed 83/83. Existing theme token is used for the active responsive tab.

## Fresh scoped verification

| Check | Result |
|---|---|
| Application standard suite | 4,032/4,032 |
| Serial restart suite | 1/1 |
| Capability admission | 21/21 (overlaps application tests) |
| Targeted delivery/CI-policy/fundraising UI tests | 83/83 (overlaps application tests) |
| Local production build and test discipline | passed |
| PostgreSQL 17.10 legacy tenant regression | 5/5 green after genuine red |
| Real PostgreSQL 17.10 tenant, audit, finance and query-plan integration | 54/54 |
| Chrome / PG17.10 | 2/2 segments, each desktop/mobile: Core login, persisted writes, reload and viewer denial; Fundraising recognition with unchanged donor finances |
| Empty migrated catalog | schema 73; 129 tables, 327 FKs, 359 indexes; 116 FORCE RLS |

Tests used loopback synthetic data and cached local PostgreSQL 17 image only; all owned containers stopped and removed. No charges or provider calls initiated, no hosted jobs, and no remote push or deployment. Prior 20 December working-tree PG17+MinIO provider recovery evidence (not an exact commit attestation) is historical unchanged-source provenance: the only persistence/production code difference since `4b5d57b` is the verified legacy migration fix. Current MinIO image absent from local cache; full fresh provider recovery, full exact-SHA PostgreSQL regression/certification, production and customer acceptance remain HOLD. No claim of live provider behavior or a full KK-EQ100 audit score.

Independent W00 reviewer accepted the bounded LOCAL-VERIFIED gate (with above limitations). W01 may proceed from this exact local prerequisite; no milestone is remote integrated, accepted or released. No change to the 91/95 tracked local workflow count. See the PostgreSQL architecture decision for normalized canonical entities, one database per environment, and safe forward-only reconciliation of alternative worktrees.
