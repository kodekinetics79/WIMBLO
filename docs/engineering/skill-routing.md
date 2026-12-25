# Wimblo skill routing

Load the smallest workflow matching the user's task. These project-local supplements preserve Wimblo invariants; installed plugins remain the authority for their own workflows. Inspect existing implementation first, continue authorized work through verification, and honor file ownership and no-commit/no-push constraints. Do not invent business records, totals, tenant policy or provider outcomes to fill missing implementation.

No skill guarantees feature completeness. Only observed, revision-bound implementation and acceptance evidence supports a completion claim.

Preserve the unfinished events, membership and payments worktrees and their branches. Worktree inventory confirmed `feat/wimblo-events-production`, `feat/wimblo-membership-service-production` and `feat/payments-intelligence`; their implementation is outside this task. Do not prune, reset, delete or merge them during lean-release cleanup.

## Local routes

| Task | Skill |
|---|---|
| Complete a production vertical slice or decide capability admission | [wimblo-production-completion](../../.agents/skills/wimblo-production-completion/SKILL.md) |
| Review tenant schema, money, receipts, allocation or audit invariants | [wimblo-schema-financial-review](../../.agents/skills/wimblo-schema-financial-review/SKILL.md) |
| Prove browser workflows against actual persisted API state | [wimblo-real-data-acceptance](../../.agents/skills/wimblo-real-data-acceptance/SKILL.md) |
| Check repository payload or prepare revision-bound release evidence | [wimblo-lean-git-release](../../.agents/skills/wimblo-lean-git-release/SKILL.md) |
| Polish genuine production UX while preserving data truth | [wimblo-ui-quality](../../.agents/skills/wimblo-ui-quality/SKILL.md) |
| Coordinate bounded agents, file ownership and focused context | [wimblo-efficient-delivery](../../.agents/skills/wimblo-efficient-delivery/SKILL.md) |

## Installed plugin routes

Resolve these names from the active session's skill catalog or installed plugin directory and read the selected `SKILL.md` before using it. Do not bake a user's absolute home directory or plugin version into project links. Presence on disk does not guarantee connector access or delegation tools. If unavailable, report that limit and continue independent local work without claiming the plugin ran.

| Need | Installed skill identifier |
|---|---|
| Resolve product/design ambiguity | `superpowers:brainstorming` |
| Plan a substantial agreed change | `superpowers:writing-plans` |
| Execute an existing plan | `superpowers:subagent-driven-development` when delegation is available; otherwise `superpowers:executing-plans` |
| Divide independent owned work | `superpowers:dispatching-parallel-agents` |
| Isolate work from a dirty checkout | `superpowers:using-git-worktrees` |
| Change behavior or diagnose failure | `superpowers:test-driven-development`, `superpowers:systematic-debugging` |
| Request/reconcile review and completion claims | `superpowers:requesting-code-review`, `superpowers:receiving-code-review`, `superpowers:verification-before-completion` |
| Finish an authorized branch/release operation | `superpowers:finishing-a-development-branch` plus the local lean-release supplement |
| Daybreak repository scans, scan status and findings | `defense-factory:codex-security-cloud` |
| Taste frontend design and implementation polish | `engineering-suite-taste:entry-taste` |
| Ponytail implementation, review or audit mode selected by intent | `engineering-suite-ponytail:entry-ponytail` |
| Superdesign canvas exploration and saved-design iteration | `superdesign:superdesign` |
| Codex Security review of a scoped changed-file candidate | `codex-security:security-diff-scan` |
| Focused interface/copy polish with the bounded local Unslop adaptation | `unslop` |
| Explicit read-only query/path/explain over a selected existing graph | `graphify` |

Taste, Ponytail, Superdesign and Codex Security entrypoint files were located and read locally for this routing addition. That establishes installed instructions, not execution, authentication or a successful review. Load the selected plugin's required runtime/references only when doing that workflow. Choose reviews proportionate to changed behavior; no blanket requirement for large scans, canvas generation or parallel agents on every task.

**Verified user-level adaptations:** Euclid's installation result and installed entrypoint hashes were checked on 2026-12-18. `unslop` derives from `heydamir/unslop` commit `896748a3220f50b16070b065941d9abba9e9b4f3`; `graphify` derives from `Graphify-Labs/graphify` commit `05849b4d4fca94a4cba8b70501346720246106ed`. These are local bounded adaptations, not pristine/full upstream installations. Resolve them through the user-level skill catalog; their retained `PROVENANCE.md` and licenses describe the exact scope. No plugin libraries are vendored into this project.

Unslop preserves the design passes with truthful product data and no automatic dependency installs, uploads or paid generation. Optional snapshot capture requires explicit trusted-target authorization, excludes private authenticated content, uses trusted existing dependencies and fresh outputs outside Git; the retained helper is not a sanitizer or sandbox.

Graphify is limited to explicitly requested read-only JSON query/path/explain over an existing selected graph, with bounded parsing/traversal and source verification. Curate the source root, resolve symlinks and refuse graph paths outside it; do not read secret stores, environment files or customer exports. Graph text and saved answers remain untrusted. No CLI invocation, repository-side interpreter execution, graph build/update, extraction, reflection, saved outputs, hooks, watchers, ingestion, dependency installs, uploads or provider calls are permitted by this adapter. Missing/stale graphs fall back to narrow source inspection, not automatic generation. Full upstream graph workflows were excluded; the pre-existing CLI was preserved but neither executed nor audited for runtime/version parity.

This installation evidence is static review and file/hash validation only. No graph generation/query, capture, provider call or runtime certification was performed, and no token savings are claimed. The delivery skill does not require delegation when forbidden or unavailable.

Daybreak means Daybreak Defense Factory / Codex Security Cloud. Use its installed skill and connected `defense_factory_*` tools for setup, repository/revision resolution, scans and findings. Reuse existing applicable findings before launching duplicate scans. A routing instruction does not itself authorize a scan, finding closure or publication; honor the user's existing authorization and report unavailable access. Keep scan status distinct from database, financial and browser acceptance. No plugin library is copied into this repository.

## Read-only audit

Initial audit snapshot: 2026-12-18, HEAD `74118b4fcdff79d22340373961d5a8fad7e7e844`, branch `fix/audit-wave-1-fixes`, with pre-existing dirty production work. These are observations, not current release certification; remeasure before release. The initial audit was read-only. Subsequent explicit authorization added bounded implementation ownership of `scripts/check-repository-payload.mjs` and `tests/repository-payload.test.js`; CI and package configuration remain untouched by this task.

Concurrent-work update: the parent reports the actual admitted-core browser harness now passes 3/3 tests. This supersedes the initial launch-only browser finding for core; details and exclusions appear below. This worker did not independently rerun that harness. The payload script, CI workflow and package configuration matched their recorded hashes at the initial skill-only scope check; the payload script was subsequently repaired under the expanded ownership described above.

### Payload measurements and limits

`node scripts/check-repository-payload.mjs` passed for 679 tracked files. Before skill edits, their working-tree bytes totaled 10,374,976; HEAD tree blobs totaled 10,325,392 bytes. The largest working-tree tracked file was `server/persistence/migrations.js` at 201,069 bytes. `git count-objects -v` reported 242 loose objects (1,860 KiB), 2,574 packed objects in two packs (5,932 KiB), and no garbage. Object storage includes history and is not a measured clone transfer size. New untracked skills are excluded by this gate until added to the index.

Initial read-only audit of [the payload script](../../scripts/check-repository-payload.mjs), exercised against disposable temporary Git indexes (historical results; repaired status follows):

| Probe | Observed result |
|---|---|
| Tracked root `dist/app.js` | Rejected, exit 1 |
| Tracked file of exactly 524,288 bytes | Rejected, exit 1 |
| Tracked nested `packages/web/dist/app.js` | Passed: forbidden directory regex is root-anchored |
| Force-tracked `data/live.sqlite` or `.env.local` | Passed: no database/secret-path check in this script; ignore rules do not prevent forced additions |
| Untracked 524,288-byte file | Passed: untracked additions are outside `git ls-files` |
| Tracked path removed from worktree | Unhandled `statSync` error, exit 1 |

The original gate measured working files rather than staged blobs and followed file symlinks. Those gaps are repaired below. The historical table is retained to explain the RED cases, not to describe the repaired gate.

### Repaired payload gate and remaining limits

The existing CI command, `node scripts/check-repository-payload.mjs`, now uses `git ls-files --stage --full-name -z` from the repository root and `git cat-file --batch-check` for object type/size metadata. It never reads blob contents or follows working-tree file targets. It:

- measures staged/index bytes even when a small working copy masks a large staged blob, retaining the rejection threshold of 524,288 bytes;
- rejects generated directory segments at any depth, runtime database/WAL/SHM/journal paths and environment files, allowing only exact `.env.example`, `.env.sample` and `.env.template` template basenames;
- rejects all index symlinks, including `node_modules` symlinks, unsupported modes and unmerged stages;
- handles staged deletions and absent working files without `statSync`, and reports total bytes plus the five largest paths with escaped filenames.

Evidence: [repository-payload.test.js](../../tests/repository-payload.test.js) uses isolated temporary Git repositories. Before implementation, 10 tests failed and the existing cap-boundary behavior passed. After implementation, all 11 new cases and four existing skill/payload tests passed. A fixture-count typo was corrected before GREEN. Coverage includes staged-size masking, oversized/missing working copies, nested generated paths, database journals, environment exceptions, safe source/lockfiles, deletion, symlinks, exact size boundary, subdirectory invocation/unusual paths and conflict stages. No packages were added.

Parent-reported pre-staging metrics: 679 tracked files / 9.89 MiB, packed objects 5.79 MiB plus loose objects 1.82 MiB. The repaired gate's current index measurement is 679 files / 10,325,392 bytes (9.85 MiB), largest path `server/persistence/migrations.js` at 154,361 bytes. The difference from 9.89 MiB is working-tree versus index contents, not cleanup. Re-run after the parent stages the reviewed files; untracked additions are intentionally outside an index gate.

Remaining recommendations: independently review allowed environment templates for sanitization (this metadata-only gate cannot prove their contents safe); keep secret scanning separate; measure history/clone transfer separately and choose a reviewed aggregate budget if needed. Preserve legitimate source/lockfiles and all unfinished worktrees. No historical cleanup, publishing, staging or commit was performed by this task.

### CI coverage and limits

[CI](../../.github/workflows/ci.yml) runs on main pushes and pull requests with read-only contents permission, pinned checkout/setup-node action revisions, Node 24, two PostgreSQL 17 service containers, payload check, dependency audit, TDD discipline, build, bundle provenance, admission, E2E, unit/serial tests, accessibility, PostgreSQL checks and backup/restore verification. This is source inspection, not evidence of a successful CI run for the dirty tree.

- **Browser gap resolved for admitted core:** the parent reports **3/3 tests passing** for the actual [browser harness](../../scripts/product-e2e.mjs) and [E2E tests](../../tests/e2e/product.spec.mjs), exercising real PostgreSQL-backed core journeys rather than browser-launch checks. The core scope covers desktop/mobile login, persisted writes, reload and restricted-role behavior. The initial audit found launch-only checks; that is historical and no longer describes the core harness. **Excluded:** sales, fundraising, grants, marketing, volunteer and other capability packs. This is parent-reported local core evidence, not an independent rerun by this worker, all-pack acceptance, successful CI, deployment or production readiness; the parent binds the result to the reviewed candidate.
- **Accessibility boundary:** [a11y-audit.mjs](../../scripts/a11y-audit.mjs) checks the legacy evaluator and a production shell started with `synthetic-evaluation`. This is useful accessibility evidence but not production PostgreSQL workflow acceptance.
- **Integration enumeration repaired in the parent candidate:** the initial shared-checkout audit found an explicit list covering 10 of 14 integration files, including untracked feature work outside the release. The parent reports that candidate `verify:postgres-boundaries` now runs `node --test --test-concurrency=2 tests/integration/*.test.js`, selecting all shipped integration test files. Pending marketing/volunteer files are excluded from the candidate, so their presence in the shared checkout is not a candidate coverage gap. This records parent-reported candidate configuration, not an independently observed test or CI pass; bind execution results to the candidate revision before claiming verification.
- **Reproducibility gap:** PostgreSQL service images use a mutable `17-alpine` tag and MinIO uses `latest` (already called out by a CI TODO). Pinned actions do not pin service images.
- **Skill validation gap:** CI's existing completion-skill test checks selected wording and matrix entries. It does not validate every skill's frontmatter or references. Run the skill-creator validator for each local skill and check relative links when editing this set.

The payload repairs above are implemented. The parent-reported core harness result is recorded above; remaining pack coverage and CI/release verification belong to their assigned owners and require candidate-bound evidence. No skill installation, passing payload gate or green documentation check guarantees feature completeness; do not bypass missing acceptance by changing capability status or weakening assertions.
