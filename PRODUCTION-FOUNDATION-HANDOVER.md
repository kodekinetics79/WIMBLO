# Wimblo Production CRM Handover

## Current checkpoint

- Direction: industry-neutral, multi-customer SaaS with isolated organizations.
- Release: merged to `main` through PR #1 at `ac2fcb9e0f1919dfb3cea0d734e107827d7f2590`.
- Scope: production PostgreSQL foundation plus canonical parties, sales, work timeline, reporting/import/export, and responsive production CRM workspace.
- Cost boundary: ordinary public-repository Git/CI is allowed; no paid Git feature, hosting upgrade, provider activation, new cloud resource, or other billable promotion is allowed.

The reviewed product scope is implemented, merged, and CI-certified. It is not yet a deployed or customer-accepted production CRM.

## What this version contains

- Canonical Party, Person, Organization, contact-point, and relationship records.
- Industry-neutral leads, pipelines, stages, opportunities, assignments, ownership, activities, tasks, notes, attachments, dashboards, governed reports, CSV preview/commit, and bounded formula-safe export.
- Distinct tenant/control PostgreSQL roles, forced RLS, composite tenant keys, explicit migrations, required MFA, opaque tenant-bound sessions, exact-origin CSRF, capability lifecycle, durable jobs, and immutable history.
- Durable CRM task reminders now run through a registered worker handler: due reminders create exactly one deterministic in-product timeline event and clear their schedule atomically; stale, rescheduled, completed, cancelled, unscheduled, missing-subject, and inactive-owner work is safely suppressed. No email, SMS, or push delivery is claimed.
- Production React workspace with organization switching, capability-aware navigation, people/organization search, pipeline controls, timeline, assignment, reporting/import/export journeys, responsive navigation, and a build-separated resettable synthetic evaluator.
- Startup certification before web listen or worker polling for current schema, tenant RLS role, control role, and role separation.
- Startup failure cleanup closes initialized pools exactly once; control-role certification also proves its audit-sequence and runtime-function privileges.
- Confirmed security fixes: failed logout no longer claims sign-out unless server termination succeeds or the server reports 401; saved-report updates authorize the persisted dataset before any replacement; attachment links explicitly grant metadata reference only and never byte access.
- Certification failures redact configured database/object-store credentials and identifiers through both direct verifier and composed certifier paths.
- Capacity evidence comes from 40 measured CRM repository operations on disposable PostgreSQL, not synthetic counters.
- Worker polling failures drain active work before pool shutdown, and shutdown-raced claims that never reached a handler are released without consuming an attempt or entering dead-letter state.
- Authenticated database TLS, effective PostgreSQL target comparison, complete control-plane privilege denial (including column grants and PostgreSQL 17 `MAINTAIN`), a 24-hour backup-evidence RPO, and CRM-plus-tenant-foundation fresh-target restore reconciliation are enforced before readiness.
- Authenticated responses use explicit public projections; MFA activation and recovery-code custody are transactional and resumable; transient control-plane read failures cannot revoke valid sessions.
- Saved tasks and notes resume after reload through bounded metadata lists and exact authorized detail reads. Manually edited import targets can be reconciled only through an explicit, reasoned, audited, version-checked action; stale or no-drift attempts are refused.
- Deterministic local certification and the operator runbook at `docs/operations/WIMBLO-CRM-RUNBOOK.md`.

## Working-tree changes after the merged release (2026-12-11)

Everything in this section is read from the repository working tree on branch `fix/audit-wave-1`, whose `HEAD` is `b9f32dc`. The files named below show as modified or untracked in `git status`, so none of it is merged, and the 2026-11-12 verification record below does not cover it. Several other sessions edit this tree concurrently; re-check `git status` before relying on a line here. "Matches the code" below means the statement was checked against the source that was read, not that the code was run: no full test run, build, or real-PostgreSQL run was performed for this section.

- **Schema is now version 23** (`SCHEMA_VERSION` in `server/persistence/migrations.js` is the last migration's version). Migrations 19 to 23 were committed on branch `fix/audit-wave-1` (not pushed; migration 23 is committed with the Grants work): 19 `production-db-integrity-guards`, 20 `object-lifecycle-owner-path` (adds `wimblo_platform.object_lifecycle_update`; this is uncommitted work from another session), 21 `production-hot-path-indexes`, 22 `fundraising-pack-v1` (ten `fundraising_*` tables), 23 `grants-pack-v1` (five `grant_*` tables and the `wimblo_platform.membership_role` function). Nothing in this repository shows any provider database being migrated to 23.
- **Tenant role privileges are narrower** (`server/persistence/roles.js`): the tenant role can only read `tenants`, has no DELETE or table-clearing privilege on `object_metadata`, and cannot UPDATE the `legal_hold`, `retain_until` or `state` columns of `object_metadata`. Those change only through the owner-controlled function from migration 20. `assertRowLevelSecurityEffective` refuses a runtime whose tenant role holds any of those privileges.
- **Readiness gate has three statuses** (`scripts/production-foundation-check.mjs`, run as `npm run check:production-foundation`): each gate is `Pass`, `Blocked` or `Attested`; the overall result is `Ready` (exit 0), `Blocked` (exit 2) or `Attested` (exit 3). Five gates (`runtime-profile`, `private-object-storage`, `mfa-key`, `web-worker-processes`, `backup-configuration`) are `Attested`, not `Pass`, because their evidence is an environment string or an operator-written file and no collector in the repository sets `probed:true`. Until a real probe exists the command cannot report `Ready`.
- **`npm run certify:crm:local` can report `incomplete`** (`scripts/crm-production-certify.mjs`): a step that needs PostgreSQL or the S3-compatible store is recorded as `skipped-requires-postgres` or `skipped-requires-object-storage` when its endpoint does not answer, and the overall status is then `incomplete` with exit code 3, never `locally-certified`. `failed` exits 1; `locally-certified` exits 0 only when every step ran and passed.
- **CI workflow** (`.github/workflows/ci.yml`, modified, not yet run in CI): adds `test:discipline`, `check:bundle-provenance`, `test:postgres` and `verify:postgres` (with a MinIO container and a second PostgreSQL service container). The `verify:postgres-boundaries` script in `package.json` now also lists the four fundraising integration test files, so the first CI run of the working tree will be their first run against a real database.
- **Render blueprint** (`render.yaml`, modified): migrations are deliberately NOT run on deploy and `MIGRATION_DATABASE_URL` is not declared anywhere in the blueprint, so the schema-owner credential never enters a Render environment. The operator runs `npm run migrate:saas:production` from their own environment before promoting a release. Both services still have `autoDeploy: false`; the blueprint remains staged and non-activating, and nothing has been applied to Render.
- **Edge behaviour** (`server/production/app.js`): `/health` is registered before the HTTPS gate so Render's plain-HTTP probe works; `/ready` is behind it. With `TRUSTED_PROXY_PROVIDER=render` the app sets `trust proxy` to exactly 1 hop.
- **`vercel.json`** builds the synthetic evaluation (`npm run build:synthetic-evaluation`, output `dist-evaluation`) and no longer has an `/api` rewrite. Nothing was deployed.
- **Tenant provisioning**: `npm run provision:tenant` (`scripts/provision-tenant.mjs`, `server/production/tenantProvisioning.js`) creates an additional tenant. The runbook lists the variables and the invitation-token behaviour.
- **New environment variable `JOB_IDLE_POLL_MS`** (default 1000, allowed 250 to 60000, `server/production/runtimeConfig.js`) sets the idle worker poll interval. It is not set in `render.yaml`, so the default applies. The runbook has the cost note.
- **Export and import are owner/admin only** (`exportRole` and `importRole` in `server/production/crmRoutes.js`).
- **Fundraising pack v1** exists (`server/production/fundraising*.js`, mounted at `/api/fundraising`, depends on the `core` module only). It has never been run against a real PostgreSQL. See `docs/operations/FUNDRAISING-PACK-V1.md`. 
- **Grants pack v1** exists (`server/production/grants*.js`, mounted at `/api/grants`, depends on the `core` module only; UI in `src/production/Grants*.jsx`). It has never been run against a real PostgreSQL, and its migration 23 SQL was checked only by unit tests and one read-through review. See `docs/operations/GRANTS-PACK-V1.md`. Legacy grants data is not imported.

## Verification contract

```sh
npm run certify:crm:local
```

This runs focused CRM certification tests, disposable two-tenant PostgreSQL verification, encrypted backup/readback/fresh-target restore reconciliation, the full test suite, production and synthetic builds, a high-severity dependency audit, and the focused/skipped-test discipline gate. Results must be recorded from a fresh run at the exact commit being promoted.

The final post-review candidate completed local verification on 2026-11-12: full suite 1,741/1,741; PostgreSQL foundation schema version 18 (historical: the code in the working tree now defines schema version 22, and none of the changes listed under "Working-tree changes after the merged release" is covered by this record); explicit PostgreSQL boundary/integration tests 4/4; real PostgreSQL/S3-compatible verification 46/46 including encrypted backup/readback/fresh-target restore reconciliation; production and synthetic builds passed; dependency audit found 0 vulnerabilities; discipline gate reported 0 focused and 0 skipped. The bounded capacity profile remained 40 operations, 0 errors, pool maximum 2, observed concurrent queries 2, 40 actual queries, and 1 query per operation. Dedicated PostgreSQL and object-store containers were loopback-only, ephemeral, and removed after evidence capture. These are local results, not deployment, provider-backup, browser, or customer-acceptance evidence.

The subsequent deployment-preparation tree completed a fresh 1,742/1,742 regression run on 2026-11-12 after adding same-origin production-bundle serving. Production and synthetic builds passed, the high-severity dependency audit found 0 vulnerabilities, the discipline gate reported 0 focused and 0 skipped, and `render blueprints validate ./render.yaml` passed. This preparation run did not repeat the provider-independent PostgreSQL/S3 certification above and is not provider deployment evidence.

Browser-engine acceptance is still unobserved on this machine because no compatible browser host is available. Do not describe source/render tests as browser acceptance.

## Delivery state

| State | Status |
|---|---|
| Implemented | Complete for the reviewed CRM release scope on `main` |
| Locally verified | Complete for release head `ff29dab`; full suite 1,741/1,741 plus production and PostgreSQL gates. Not verified for the 2026-12-11 working tree (schema 22, fundraising pack): no full run is recorded |
| Working tree beyond the merged release | Uncommitted changes on `fix/audit-wave-1` (see "Working-tree changes after the merged release"); not merged, not run in CI |
| Independent whole-branch review | Multiple security, DB/operations, worker, and CRM reviews completed; reproduced blockers were closed under RED/GREEN tests |
| CI / pull request | PR #1 merged; exact-head run `43162218349` and post-merge `main` run `43162642191` passed build, audit, 1,741 tests, PostgreSQL boundaries, and PostgreSQL foundation verification |
| Merged | Complete at `ac2fcb9e0f1919dfb3cea0d734e107827d7f2590` on 2026-11-12 |
| Deployed | No SaaS production deployment; existing evaluator deployments remain unchanged |
| Production observed | Evaluator liveness only; no SaaS readiness or customer-production evidence |
| Provider backup/restore observed | Not performed |
| Browser acceptance | Blocked locally by unavailable browser host |
| Customer UAT | Not performed |
| Customer accepted | Not performed |

## Deployment blockers

1. The staged `render.yaml` now describes the SaaS web and worker processes, and the SaaS web composition serves the production `dist` bundle on the API origin. It remains deliberately non-activating with auto-deploy off; applying it would replace the live evaluator backend and create a paid worker.
2. Render has no free background-worker plan. The staged worker requires at least the current $7/month `0.5c-512mb` charge and therefore awaits explicit cost approval.
3. The existing usage-based Neon `wimblo` project has no Wimblo production schema or distinct migration/tenant/control roles. Provisioning, migration, grants, cost acceptance, and an independently tested restore remain outstanding.
4. No private document/backup bucket and credentials have been provider-verified. Object byte upload/download remains intentionally absent, and provider backup scheduling/readback/restore has not been operated.
5. Render does not publish an exact ingress peer CIDR list in the inspected documentation. The working tree adds a Render-specific profile (`TRUSTED_PROXY_PROVIDER=render`, accepted only when `RENDER=true` and `RENDER_EXTERNAL_HOSTNAME` equals the `APP_ORIGIN` host, or is an `onrender.com` name while `APP_ORIGIN` is a custom domain, trusting exactly one proxy hop) instead of a CIDR allowlist. That profile is code and unit-test behaviour only: it has not been observed on a running Render service, and whether one hop is correct on Render's real ingress path is UNVERIFIED. Any other provider still needs an explicit CIDR allowlist.
6. As observed on 2026-11-12 and not re-checked since, the live Render service still runs evaluator commit `cb56128f7670fe0f84f8007294e83a172adbb685`; `/healthz` is live and `/ready` is evaluator frontend HTML. No SaaS deployment has occurred.
7. Browser acceptance and customer UAT remain separate gates.
8. Authentication rate limiting is process-local for the current single-web-process design. Any future multi-replica web topology requires a reviewed shared durable limiter before production acceptance.

## Cost-safe provider observation

Read-only provider inspection on 2026-11-11, followed by a post-merge deployment check on 2026-11-12, found:

- GitHub repository `kodekinetics79/CRM` is public. `main` is unprotected and the existing `Build and tests` workflow uses a standard hosted runner; no paid Git feature was enabled.
- Vercel project `wimblo` is on the team plan and currently serves evaluator commit `95d3cfeb6549494c2249c558807a99d5ebc49c8a`. Although automatic Git deployments were marked disabled, two PR preview builds were still created. The Git integration was then disconnected from the project to prevent further branch-push builds. A post-merge query covering the merge window returned zero new deployments. The current production evaluator remains live and unchanged until an explicitly approved, production-capable backend exists.
- Render project `WimbloCRM` serves evaluator commit `cb56128f7670fe0f84f8007294e83a172adbb685` from service `Wimblo_CRM`. The service is active on plan `0.5c-512mb`, but the project contains no Render database. The dashboard did not expose usable invoice details during inspection, so an actual settled `$7` charge is not claimed.
- The existing Neon Launch project `wimblo` is in `aws-us-east-1`; its default branch contains only Neon's auth schema and owner role. It is not a migrated Wimblo database and no production runtime role URLs were created.
- No provider deploy, plan change, storage/database creation, secret write, billing action, or paid feature activation was performed. Production promotion is blocked by missing no-new-cost PostgreSQL, private object storage/backup scheduling, and a separately supervised worker.

Resolve these blockers only on existing no-new-cost capacity. If a provider requests payment, a plan upgrade, new paid Git checks, or owner-controlled billing action, stop that external action and preserve this local checkpoint.

## Known product boundary

Active same-tenant objects are tenant-wide metadata references in this release; CRM attachment links grant no byte access. No production download route is present. Any future object ACL, preview, or download work requires an explicit object-authorization model and security review.

The synthetic evaluator is for demonstrations only. It is build-separated and must never be used as customer production evidence.
