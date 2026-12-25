# Independent PostgreSQL, security and finance SME review

Date: 2026-12-18. Review baseline: `74118b4fcdff79d22340373961d5a8fad7e7e844`, branch `fix/audit-wave-1-fixes`, plus explicitly identified pending Volunteer/Marketing files. This is an independent analytical review, not certification, an accountant's opinion, deployment approval, or complete product acceptance.

**Decision: treat the supplied JEF schema as a static requirements/reference artifact, not an execution target or replacement for Wimblo's production schema.** Its SQL installs on an empty disposable PostgreSQL 17 database, but it lacks important tenant, financial and historical controls already present in Wimblo. Coverage of the complete reference schema remains incomplete. Neither installation success nor the existing production architecture establishes that every requested module is implemented.

Only this report is owned by this review. No runtime source, production database, provider configuration or customer records were changed. The attachment is not reproduced. All behavioral probes used invented fixtures in a dedicated disposable PostgreSQL container, with no published database port. No message, payment or receipt was sent to a real recipient.

The parent reports that the separate release candidate at `.worktrees/wimblo-main-release-20261218` excludes the pending Volunteer/Marketing changes. Findings about those pending files below must **not** be represented as defects introduced into that release candidate without checking its actual contents. This review did not certify that worktree, the main push or a deployment.

## Evidence and reuse

`S:<line>` means the user-supplied `Pasted text.txt`, 1,241 lines, SHA-256 `66e1d0f625ca8e4704365c9612a3183ec40d94f3b212506a679ff795213108a2`. Line references identify the privately supplied source without adding its contents or local attachment path to the repository. Other references are repository-relative paths with source line numbers. Pending-file line numbers describe the reviewed checkpoint and may move as their owners continue working.

Reused existing review boundaries rather than copying old findings into new reports:

- `FINANCE-SME-REVIEW.md:3–7,13–47` is a September evaluator review. Its correction-provenance, benefit-classification and reporting concerns are useful review questions, but its old defect statuses are not automatically current SaaS findings.
- `SECURITY-DATA-SME-REVIEW.md` and `docs/archive/2026-09-nonprofit-evaluator/CONVERSION-REVIEW-BUSINESS.md:3` distinguish local evidence from customer, security and migration acceptance.
- `docs/superpowers/plans/2026-12-18-wimblo-complete-production-product.md:13–37` already records the relevant financial and capability gates. This report verifies their substance; plan checkboxes are not independent proof.
- No separate current JEF schema review was found in the repository search. This file is the consolidated review checkpoint; no second findings report was created.

Severity: **Critical** means a fundamental boundary is absent if adopted into shared SaaS; **High** means material integrity, security or workflow failure; **Medium** means a bounded correctness or operational gap. Severity describes the affected design/path, not evidence of an incident. Pending packs remain unavailable.

## Supplied reference schema: verified findings

### S1 — Critical: no shared-SaaS tenant boundary

Evidence: `S:35–145,158–195,469–499,1072–1114`; reporting views at `S:1149–1189`. The schema has no `tenant_id`, tenant-composite keys, RLS policies or runtime-role separation. Users, roles, settings, gifts, integration connections and reports share global namespaces. A catalog query after installation confirmed zero `tenant_id` columns in its application schemas. Application role records alone do not enforce PostgreSQL access control.

Adopting these tables directly into the shared production database would omit the existing isolation contract. Retain Wimblo's tenant-scoped keys, forced RLS, controlled session scope and distinct migration/tenant/control roles; map new capabilities onto those boundaries. PostgreSQL owners and `BYPASSRLS` roles need special attention, and RLS does not govern `TRUNCATE`. [PostgreSQL 17 row security](https://www.postgresql.org/docs/17/ddl-rowsecurity.html).

The report views also lack `security_invoker`. If adapted onto RLS tables, review view ownership and privileges: default view access uses the owner's policies; `security_invoker=true` uses the caller's. This is an **adaptation risk**, not a reproduced bypass of Wimblo's current reporting service. [PostgreSQL 17 CREATE VIEW](https://www.postgresql.org/docs/17/sql-createview.html).

### S2 — High: financial totals are detected, not enforced

Evidence: `S:475–480,507–523,1175–1180`. A gift defaults to `Posted`; split sums are delegated to an unspecified app and a mismatch view. There is no transactional database balance constraint. Gift and allocation amounts have no currency, although payment transactions carry a currency at `S:579–591`. `numeric(14,2)` itself is exact decimal storage and is **not** a floating-point defect.

**Reproduced:** a posted 100.00 gift with a single 60.00 allocation was accepted, including after immediate constraint evaluation; the mismatch view reported the discrepancy. A later update accepted a 125.00 gift with `deductible_amount=999.00`. The schema does not enforce a relationship between benefit classification, gift amount and deductible amount.

Retain Wimblo's exact minor-unit/currency contract and database allocation balance enforcement. Require an explicit reviewed posting transition, currency-consistent links and validated benefit classification. Do not use `is_tax_deductible=true` as automatic financial or tax acceptance. This review makes no donor-specific tax determination.

### S3 — High: posted financial facts and issued receipt evidence can diverge

Evidence: `S:469–499,596–627,1117–1130`. Gifts remain directly mutable. Acknowledgements reference a mutable template and a blob path, without a frozen donor/gift/profile snapshot, digest, mandatory issued number, one-active-receipt-per-gift rule, or linked void/reissue lifecycle. Deleting a gift cascades to acknowledgements and splits. Updating `updated_at` is not financial history.

**Reproduced:** two acknowledgements with distinct receipt numbers and `Printed` status were accepted for one gift. That gift's amount then changed from 100.00 to 125.00. No automatic audit row was created. These are database-contract findings; no supplied application was available to establish additional service controls.

Retain the current immutable receipt snapshots/numbers, source-gift locks, annual-receipt checks, reasoned adjustments and linked replacement history. A prepared/printed/sent flag is not proof of bank settlement, provider delivery or complete receipt provenance.

### S4 — High: audit append-only protection is incomplete and capture is absent

Evidence: `S:119–132,1117–1130`. The audit table has row UPDATE/DELETE blockers, but no TRUNCATE blocker and no supplied business-write audit triggers or application capture implementation. The comment promising every insert/update/delete/login/export is not implemented by this SQL.

**Reproduced:** gift/receipt changes left `core.audit_logs` empty; inserting a synthetic audit row followed by `TRUNCATE` succeeded under the disposable installation owner. This demonstrates missing DDL protection, **not** an anonymous exploit or a proven production runtime grant.

Require transactional actor/reason/before-and-after capture for sensitive changes, restricted grants, row and statement-level tamper guards, and an explicit privileged-administrator trust boundary. PostgreSQL requires statement-level triggers for `TRUNCATE`. [PostgreSQL 17 CREATE TRIGGER](https://www.postgresql.org/docs/17/sql-createtrigger.html).

### S5 — High: volunteer capacity protection has bypasses and an isolation-level limit

Evidence: `S:876–896,1132–1145`. Credit the existing shift-row lock: the proposal does attempt serialization. However, the trigger fires for INSERT or UPDATE OF `status`, not a shift-only reassignment; reducing a shift's capacity has no matching guard.

**Reproduced:** moving a confirmed signup by changing only `shift_id` produced two confirmed attendees in a capacity-one shift. A controlled two-connection test with capacity one yielded one Confirmed and one Waitlist at `READ COMMITTED`, but two Confirmed at `REPEATABLE READ`, where the second transaction retained its earlier snapshot. Do not describe this trigger as universally race-safe. [PostgreSQL 17 transaction isolation](https://www.postgresql.org/docs/17/transaction-iso.html).

Cover every occupancy-changing operation, capacity reductions and shift moves with a documented concurrency contract. Test same-shift contention, same-volunteer overlapping shifts, cancellation/promotion and supported isolation levels. Prefer an invariant that cannot depend on an old occupancy snapshot; handle serialization failures explicitly where that strategy is used. Event/ticket/table capacities at `S:708–772` also lack corresponding inventory enforcement.

### S6 — High: pledge and grant links can overstate receipts

Evidence: `S:418–451,518–523,954–969,1182–1189`. Pledge payments do not enforce total applications against either the gift or pledge; the pledge balance view sums links without joining gift status. Stored installment `paid_amount` is another value without reconciliation enforcement. Grant payment uniqueness is per `(grant_id,gift_id)`, allowing one gift to be linked to multiple grants without an allocation policy or award ceiling.

**Reproduced:** a refunded 100.00 gift accepted a 150.00 application to a 50.00 pledge; the view returned paid 150.00 and balance -100.00. No concurrency was needed.

Define one canonical effective receipt application, consistent donor/currency/status checks, aggregate ceilings and transactional locking. Keep commitments separate from actual eligible receipts; make void/refund effects explicit. If a gift legitimately serves multiple grants or pledges, use bounded allocation facts rather than independently counting its full gross amount.

### S7 — Medium: fiscal settings and generated columns disagree

Evidence: `S:28–32,88–93,430,494,912,1193–1196`. Generated fiscal-year expressions call an immutable function with default month 7. They do not read `core.settings`. Updating that setting therefore cannot alter assignment. For a January start, the helper also always adds one to the calendar year; that needs an explicit year-label convention rather than an assumed universal rule.

**Reproduced:** after changing the setting to January, a March 2026 gift still stored fiscal year 2026, while explicitly invoking the helper with January returned 2027. The setting is disconnected from the generated expression. The supplied generated expressions themselves installed successfully.

Do not repair this by falsely declaring a settings-reading function immutable. PostgreSQL generated expressions require immutable functions and cannot use subqueries or external-row data. Preserve transaction date and use an explicit, versioned fiscal assignment/configuration snapshot with approval history, consistent with Wimblo's existing fiscal-assignment model. [PostgreSQL 17 generated columns](https://www.postgresql.org/docs/17/ddl-generated-columns.html).

### S8 — Medium: hardcoded business seed and incomplete supporting controls

Evidence: `S:1193–1196,1240–1241` installs Jordan Education Foundation's name, July fiscal start, `JEF-` receipt prefix and `jef` root designation globally. These are organization-specific business choices, not universal platform bootstrap data. Keep them in explicitly selected tenant onboarding/import configuration with provenance. The role/permission codes at `S:1198–1238` are structural policy defaults and should be evaluated separately; they still need mapping to Wimblo's membership roles and capability gates.

Additional scoped gaps: consent at `S:272–279` retains only the current row; cancellation links at `S:887–896` have no explicit hash/expiry/revocation model; volunteer hours at `S:900–913` do not require a matching approved claim or consistent owner/time range; polymorphic attachments at `S:134–145` do not enforce owner existence or retention custody. Plain-text column types and comments about encryption/Key Vault do not prove encryption or secret custody. These are missing contracts, not assertions that secrets have leaked.

### S9 — High if used as an upgrade: valid empty-database SQL is not a production migration

Evidence: `S:1–4,7–21,35,1192–1241`. This explicitly says “run once on an empty database.” It creates a parallel domain model and business seeds; it supplies no Wimblo migration ledger, source-to-target mapping, backfill reconciliation, restart plan or compatibility transition. Its suggested `psql` invocation does not itself request stop-on-error or a single transaction.

**Verified:** the entire supplied script installed successfully in a single transaction with stop-on-error on PostgreSQL 17.10. No blanket syntax-invalid finding is warranted. That experiment is a disposable verification of the reference, not authorization to execute it on Wimblo. Production changes should be reviewed forward migrations in the existing architecture, with fresh/upgrade tests, tenant grants and reconciliation evidence.

## Existing controls to retain

These are verified source controls, not a claim that all runtime paths or deployed infrastructure were certified in this review.

| Control | Current implementation evidence | Review conclusion |
| --- | --- | --- |
| Explicit, ordered, checksummed forward migrations | `server/persistence/migrations.js:1–31`; `validateMigrations`, `planMigrations`, `applyMigrations` near lines 2738–2812 | Preserve ledger checks and transactional DDL; never replace with the standalone schema. |
| Tenant keys, RLS and role separation | `server/persistence/migrations.js:37–45,1373–1379`; `server/persistence/roles.js:95–113,117–149`; `server/persistence/pool.js:148–188` | Preserve tenant scoping/reset, forced RLS, non-bypassing runtime roles and controlled definer ownership. |
| Money and allocation integrity | `server/persistence/migrations.js:1131–1209,1856–1897`; `server/production/fundraisingRepository.js:150–164,235–256` | Exact minor units, currency references, set-based balance checking and application pledge locking already exist. |
| Frozen receipt evidence and numbering | `server/persistence/migrations.js:1091–1096,1211–1248,1285–1287,1317–1334,1927–1938` | Keep snapshots/digests, one issued receipt per gift, frozen numbers and individual/annual source locks. |
| Financial corrections and fiscal history | `server/persistence/migrations.js:1794–1852,1901–1941`; `server/production/fundraisingRepository.js:223–257,269–286` | Corrections retain before/after facts, reason and actor. Do not re-open the old evaluator provenance finding as if this work did not exist. |
| Sensitive audit and retained history | `server/persistence/migrations.js:1962–2042`; `server/persistence/roles.js:54–59,107–112` | Keep append-only history, TRUNCATE guards and restricted sensitive-audit writes. |
| Capability admission and provider honesty | `server/production/moduleService.js:28–37`; `server/production/providers/marketingProvider.js:12–23,40–44` | Unavailable packs and an unconfigured provider are appropriate restrictions, not completion evidence. |

A remaining finance boundary deserves explicit follow-up: `wimblo_pledge_linked_gift_guard` at `server/persistence/migrations.js:1946–1959` reads the pledge and aggregate without locking the pledge. The repository's `checkPledgeCapacity` at `server/production/fundraisingRepository.js:150–164` supplies that lock for its write path. **Do not claim the database trigger independently makes every direct writer race-safe.** Direct-writer concurrency proof remains outstanding; this review did not reproduce an API race. Similarly, repository-mediated reasoned corrections should not be described as a blanket prohibition on all direct posted-row mutation.

## Parent fixes verified separately from remaining pending-pack gaps

These changes were made by the parent/workstream owners, not this reviewer:

1. **Migration sequence fixed.** The initial list jumped 29 → 31 and `validateMigrations()` failed. Current `server/persistence/migrations.js:2044–2048` supplies reserved migration 30; the validator now passes. The no-op does not implement Events. Do not leave the missing-version finding open.
2. **Claims-column typo fixed.** Current `server/persistence/migrations.js:2198,2207–2208` consistently uses `ended_at` for the claim duration check. This is a verified source fix, not proof that migration 31 now executes.
3. **Premature capability admission withdrawn.** Current `server/production/moduleService.js:28,37` leaves Marketing and Volunteer unavailable. Independent `tests/production-capability-admission.test.js` run: **4 passed, 0 failed, 0 skipped**. The parent also reports the missing navigation/E2E as the reason for restoring unavailable status. Provider-disabled behavior is not a substitute for those missing workflows.

## Pending Volunteer/Marketing dispositions and remaining integration risks

These files are uncommitted/in progress and excluded from the parent-described release candidate. Severity is conditional on installing or enabling them. Keep them unavailable while their owners resolve the following.

### P1 — Initially High; SQL blockers repaired during review, final SQL installation passed

- **Initially reproduced:** Volunteer migration 31 statement 10 failed for a missing matching referenced unique key; Marketing migration 32 statement 13 failed on an inline expression UNIQUE constraint. Isolated Volunteer probes also rejected a parameterless function using `$1/$2` and an invalid OVERLAPS subquery expression.
- **Final source fixes independently observed:** `server/persistence/migrations.js:2138` adds the required reservation key; `:2415` declares the consent helper's UUID parameters; `:2362` uses a valid overlap tuple; `:2582` creates a separate unique expression index for recipient addresses.
- **Final SQL verification:** after these owner changes arrived, a second fresh disposable PostgreSQL 17 instance successfully executed all exact migration statements **1–32**, with each migration in a transaction and stop-on-error. Do not continue reporting the earlier SQL failures as open. This establishes SQL installation at the checkpoint, not full ledger/grant/API correctness or deployed readiness.

Initial verification executed baseline statements 1–29 and attempted the packs independently to isolate failures. Final verification then executed statements 1–32 together on a fresh database. Neither run exercised the complete `applyMigrations()` ledger/grant path or non-owner integration suite.

### P2 — High: Volunteer creation and self-service are not end-to-end implementations

**Fixed during review:** the original shift BEFORE INSERT trigger queried the not-yet-inserted row; a valid insert independently reproduced “Volunteer shift not found.” Current `server/persistence/migrations.js:2337–2348` validates `NEW` values, including timezone. Its definition is included in the final successful SQL installation; the revised shift workflow was not independently exercised end-to-end.

**Fixed in final source, integration verification outstanding:** `server/production/volunteerRepository.js:274–279,288–316` now accepts validated tenant scope, verifies the token within a tenant transaction, and implements reserve/cancel/claim paths. The earlier unscoped lookup and those mutation stubs are no longer open findings. Current `:318–320` still explicitly refuses self-service reminder consent until volunteer consent/withdrawal can be retained without a staff identity. This is a concrete remaining workflow gap, appropriately refused rather than fabricated as successful.

The erroneous profile display-name queries were also repaired to join `parties` (`server/production/volunteerRepository.js:57,131`). The normal app still does not install Volunteer routes at this checkpoint, and reminder configuration alone is not a delivery worker. Full self-service, privacy, approval and restart/browser evidence remains outstanding.

Concurrency fixes now add a common profile lock in the trigger (`server/persistence/migrations.js:2354–2356`) and consistent profile/shift/reservation locking for promotion (`server/production/volunteerRepository.js:161–166,282–286`). Waitlist sequence grants were added (`server/persistence/roles.js:113`). Credit these source fixes; actual concurrent overlap/promotion tests, supported isolation levels, deadlock handling and non-owner privilege verification remain acceptance work.

### P3 — Initially High; Marketing query/prepare conflicts repaired in source

The original `server/production/marketingRepository.js:120` selected unqualified `audience_id` from two tables containing it. **Independently reproduced:** “column reference audience_id is ambiguous.” The final source qualifies the selected columns. This particular query defect is no longer open.

The original preparation at `server/production/marketingRepository.js:127` unconditionally DELETEd append-only recipients, conflicting with their SELECT/INSERT grants. The final source removes that DELETE, retaining history restrictions. A real tenant-role prepare/replay integration run remains required; source repair is not an end-to-end acceptance result.

### P4 — High: provider verification is caller-asserted, not signature provenance

**Confirmed by route-to-repository inspection:** `server/production/marketingRoutes.js:19,52` accepts `verified: true` and a caller-provided digest in the admin request body. `server/production/marketingService.js:69` forwards it; `server/production/marketingRepository.js:154` checks the boolean and persists `verified=true`, then may mark delivery state. No signature-verification step exists on this path. The route does require tenant authentication, admin authorization, CSRF and recent authentication; this is not an unauthenticated public webhook bypass.

Separate authenticated manual evidence from provider-verified evidence. Actual provider verification must establish origin, exact payload, event identity, replay/content consistency and campaign/recipient association in trusted server code. A body boolean or staff assertion cannot stand in for that provenance. The unsubscribe/bounce path also passes a provider-event row ID into columns whose FK expects a membership identity (`marketingRepository.js:154`; `migrations.js:2513–2517,2529–2533`), threatening rollback of suppression handling.

**Current limit:** Marketing is unavailable and the parent has no real provider configured. `marketingProviderFromEnv` returns Disabled for production (`server/production/providers/marketingProvider.js:40–44`). There is no demonstrated real send or delivered message. Keep the disabled-provider claim narrowly factual; do not call communication/receipt delivery complete until its provider receipt/event provenance is independently verified.

### P5 — High before enabling a sender: campaign execution is not durably exclusive

`server/production/marketingRepository.js:142–150` locks a prepared campaign, inserts an executing record, then commits before provider handoff. It does not transition the campaign out of prepared at reservation time. The unique key at `server/persistence/migrations.js:2602` protects `(tenant_id,idempotency_key)`, not one active execution per campaign. A second request with a different key can therefore reserve the same prepared campaign while the first handoff is outstanding. This is a source-confirmed interleaving risk; no live-provider duplicate send was attempted.

Reserve the campaign state/version atomically, constrain active executions and define reconciliation for uncertain handoff/finalization outcomes. The finalizer currently persists `external_effect='NONE'` even though the configured adapter supports a provider handoff (`marketingRepository.js:150`; `providers/marketingProvider.js:33–35`). Current disabled configuration prevents a real send, but that evidence model is not ready for a configured sender. Recheck consent/suppression at the defined dispatch boundary; the existing pre-reservation recheck is useful but does not settle subsequent revocation races.

### P6 — Medium: audience completeness and finance attribution remain bounded/unreconciled

`server/production/marketingRepository.js:85–98` takes the first 500 candidates and labels that length `matchedCount`, without proving complete matching or exposing truncation. It also always reads primary email while the model accepts Email/SMS/Mail. Surface a deliberate bounded-selection contract or page deterministically; reject unsupported channels until their address/consent paths exist. Random recipient IDs are included in the preview digest, so identical source facts do not produce a stable digest.

`server/production/marketingService.js:41–48` and `marketingRepository.js:156` read a posted gift and store its amount/currency as attribution in a separate transaction. Subsequent correction/refund/void can stale that snapshot. Keep attribution distinct from revenue; define reconciliation/unlinking and effective-status reporting, including donor/recipient matching policy. The unique active gift index helps prevent duplicate active Marketing links but does not establish financial settlement or current gift validity.

## Verification record and remaining acceptance boundary

| Check performed independently | Result and limit |
| --- | --- |
| Supplied schema installation, PostgreSQL 17.10 | Passed in a disposable empty database using stop-on-error and one transaction. No production application or deployment validated. |
| Supplied money/receipt/audit probes | Accepted 100/60 imbalance, duplicate printed receipts, post-receipt amount change, excessive deductible amount and owner TRUNCATE. Automatic audit capture absent. Synthetic fixtures only. |
| Supplied pledge/fiscal probes | Refunded 100 gift could apply 150 to a 50 pledge; balance -100. Fiscal setting disconnected from stored expression. |
| Supplied capacity probes | Shift-only move overbooked. Two-session READ COMMITTED test yielded Confirmed + Waitlist; REPEATABLE READ yielded two Confirmed for capacity one. |
| Existing migration statements 1–29 | SQL installed successfully on a fresh disposable database. This was not a full ledger/grants/deployed-state verification. |
| Current migration list validation | Passed after parent's reserved migration 30. |
| Pending pack SQL | Earlier failures independently reproduced; owners repaired the SQL during review. Final fresh installation of all exact migration statements 1–32 passed. Full ledger/grant/API upgrade remains unverified here. |
| Focused pending migration/service tests | 14 tests: 13 passed, 1 failed, 0 skipped. Failure: `tests/production-volunteer-migration.test.js:59` expects a different trigger name. Passing string/stub tests do not establish executable SQL. |
| Capability admission tests | 4 passed, 0 failed, 0 skipped; unavailable state retained. |

Final pending-source checkpoint SHA-256: migrations `f03b30dc97c84ecc5d3355b5ab4babcb2aa9bc69627b5e21b27c6eef6b180e32`; Volunteer repository `a490da018f79357810d6660c8abe7c32e178abc98d3c6788bd20dd99517d8639`; Marketing repository `4b7fb8e9821bf5cbe5c169f9310c80b6bf7d04bd1a3cf81f7a4a0812890fedd4`. These identify the reviewed moving-worktree checkpoint, not a committed release artifact. Both disposable review containers were removed after use.

No full-suite, browser/E2E, restore drill, live role/catalog audit, external-provider receipt verification, source-data conversion or customer acceptance is claimed. Schema-wide feature coverage remains incomplete, particularly the unavailable packs and provider-dependent workflows. Existing controls and parent fixes above must remain credited; unresolved gaps must remain visible rather than being hidden by a green unit-test count or an unavailable/disabled status.

Before any later pack promotion, require a fresh and upgrade PostgreSQL run through the real migration/grant path, two-tenant non-owner access tests, transactional history/receipt reconciliation, supported-isolation concurrency tests and actual reload/browser workflow evidence. Keep this review as the single checkpoint and update its dispositions against the final candidate instead of publishing duplicate reports.
