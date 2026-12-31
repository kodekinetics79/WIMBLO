# Wimblo CRM Operations Runbook

## Scope and cost boundary

This runbook covers the industry-neutral PostgreSQL SaaS web and worker runtimes. It does not certify the legacy SQLite `npm run start:legacy` runtime, the synthetic evaluator, a provider deployment, billing, customer UAT, or customer acceptance. Local certification performs no Git push, pull request, merge, deployment, hosting upgrade, paid check, or billable provider activation.

## Release gates

Run from a clean reviewed commit:

```sh
npm run certify:crm:local
```

The command runs focused CRM security/capacity/recovery tests, the disposable two-tenant PostgreSQL foundation verifier, the existing encrypted backup/readback/fresh-target restore verifier, the full regression suite, production and synthetic builds, the high-severity dependency audit, and the focused/skipped-test discipline gate. It stops at the first failed step and never converts local evidence into provider claims.

The command prints one JSON summary with an overall `status` and exits accordingly (`scripts/crm-production-certify.mjs`):

| Overall status | Exit code | Meaning |
|---|---|---|
| `locally-certified` | 0 | Every step ran and passed. Still local evidence only; the summary reports `externalEvidence: "not-observed"`. |
| `failed` | 1 | A step failed; later steps were not run. |
| `incomplete` | 3 | No step failed, but at least one step was skipped. `npm run verify:postgres-foundation` and `npm run verify:postgres` are skipped (`skipped-requires-postgres`, or `skipped-requires-object-storage` for the backup/restore verifier) when their TCP endpoint does not answer. An `incomplete` result is not a pass: treat it as certification not done. |

The reachability probe reads the same endpoint variables the verifiers read (`WIMBLO_FOUNDATION_VERIFY_PG_URL`, `WIMBLO_VERIFY_PG_URL`, `WIMBLO_VERIFY_S3_ENDPOINT`) and falls back to the loopback ports below. It checks that a port accepts a connection, not that the server is the disposable verification database.

Local infrastructure is an explicit prerequisite: use a dedicated disposable loopback PostgreSQL 17 database on `127.0.0.1:57733` and a dedicated S3-compatible MinIO container on `127.0.0.1:57734`. Never point these destructive verifiers at a shared, remote, staging, or production database. Start the containers with the documented local-only credentials in the verifier headers, confirm their loopback port bindings, and stop and remove each verification container after evidence is captured. This local setup never proves provider readiness or provider recovery.

The bounded capacity gate runs 40 real `crm.listParties` repository operations against the disposable PostgreSQL database. It records errors, elapsed time, configured pool maximum, observed operation/query concurrency, actual queries, and queries per operation; invented counters are not accepted as capacity evidence.

Verifier and composed-certifier diagnostics redact configured URLs, database names, user names, passwords, access keys, tokens, and endpoints while retaining safe error categories such as connection refusal, schema mismatch, and failed invariant names. Treat any unredacted infrastructure output as a failed release gate.

Web and worker startup also fail before listening or polling unless both database connections prove:

- current checksum-protected schema version;
- a non-superuser, non-`BYPASSRLS` tenant role with forced RLS on every tenant table;
- a tenant role that can only read `tenants`, has no DELETE or table-clearing privilege on `object_metadata`, and cannot UPDATE its `legal_hold`, `retain_until` or `state` columns (`assertRowLevelSecurityEffective` in `server/persistence/roles.js`; these change only through the owner-controlled `wimblo_platform.object_lifecycle_update` function from migration 20, which rejects shortening retention, deleting a held or retained revision, illegal state transitions and any change after deletion);
- a distinct least-privilege control-plane role with no tenant-business-table privileges;
- control-role access to the audit sequence and `tenant_state`, `runnable_tenant_ids`, `due_tenant_ids`, and `dead_letter_count` functions required at runtime.
- every required `SECURITY DEFINER` function is owned by a superuser or `BYPASSRLS` migration owner, so forced-RLS global lifecycle and readiness reads cannot silently disappear.

Any verification, listener, or worker-loop failure must close every initialized database pool exactly once before the process exits. Repeated shutdown signals must remain idempotent.

The production worker registers `crm.task_reminder` as a real durable handler. A due reminder creates one in-product task timeline event whose event identity is the durable job ID, then clears the task schedule in the same tenant transaction. The handler suppresses stale versions, rescheduled reminders, completed or cancelled tasks, missing subjects, and inactive owners. A retry after commit recognizes the existing event and succeeds without duplication. This release does not send reminder email, SMS, push, or provider notifications.

If polling fails while handlers are active, the worker drains those handlers before pool shutdown. If shutdown wins after a job was claimed but before its handler began, the lease is released without consuming an attempt or dead-lettering the unstarted job.

## Deployment topology required

Operate three logical components:

1. Production frontend bundle from `npm run build`, served by the SaaS web process on the exact `APP_ORIGIN`.
2. SaaS web/API process using `npm run start:saas:web`.
3. SaaS worker process using `npm run start:saas:worker`.

The SaaS web composition serves the built `dist` bundle and API from one exact origin. The checked-in `render.yaml` stages the existing paid `Wimblo_CRM` web service plus a separate worker, keeps service auto-deploy disabled, and validates through the Render CLI. As of the 2026-12-11 working tree, `render.yaml` defines only the web service and the worker, and `vercel.json` builds the synthetic evaluation (`npm run build:synthetic-evaluation`, output `dist-evaluation`) with no `/api` rewrite. Whether a `Wimblo_CRM_Evaluator` service still exists at Render, and whether the Vercel evaluator works without a backend, is UNVERIFIED; nothing was deployed or observed. Keep Blueprint Auto Sync disabled in Render as well as service auto-deploy.

## Provider and cost checkpoint

Inspection and controlled provisioning on 2026-11-12 established these boundaries:

- the existing Render `Wimblo_CRM` web service uses the `0.5c-512mb` plan and can be repurposed without adding another paid web service;
- the synthetic evaluator clone `Wimblo_CRM_Evaluator` uses Render's free web plan. It is intentionally ephemeral and may cold-start; its exact evaluator commit and direct login must pass before changing the Vercel rewrite;
- Render does not offer a free background-worker plan; the staged `0.5c-512mb` worker adds the provider's current $7/month compute charge;
- Free Render Postgres expires after 30 days and has no backups, so it is not a production option; paid Render Postgres currently starts at $6/month;
> **UNVERIFIED — conflicts with PRODUCTION-FOUNDATION-HANDOVER.md; confirm provider state before relying on this.**
>
> `PRODUCTION-FOUNDATION-HANDOVER.md` (Deployment blockers 3 and 4) states that the Neon `wimblo` project has no Wimblo production schema or distinct migration/tenant/control roles, and that no private document/backup bucket has been provider-verified. The two statements below say the opposite. Provider state has not been re-observed; do not treat either document as authoritative until it is.
>
> Original text, retained verbatim:
>
> - the existing Neon Launch project `wimblo` is in `aws-us-east-1`; main is migrated through schema version 18 and has separate migration, tenant-runtime, and control-runtime roles;
> - Neon main has private `wimblo-production-documents` and `wimblo-production-backups` buckets. Live synthetic write/read/delete plus anonymous-read denial must pass before each promotion;
- Render terminates TLS, redirects HTTP, keeps the application port off the public internet, and documents the first forwarded address as the real client. `TRUSTED_PROXY_PROVIDER=render` is accepted only when Render attests the platform: `RENDER=true`, and its injected hostname either matches `APP_ORIGIN` or is an `onrender.com` name while `APP_ORIGIN` is a custom domain; do not generalize this profile or add wildcard CIDRs.

> **UNVERIFIED — conflicts with PRODUCTION-FOUNDATION-HANDOVER.md; confirm provider state before relying on this.**
>
> `PRODUCTION-FOUNDATION-HANDOVER.md` (Deployment blocker 2) records the `0.5c-512mb` worker charge as awaiting explicit cost approval. Owner approval has not been verified. Do not create or promote the paid worker on the strength of the sentence below.
>
> Original text, retained verbatim: "The owner approved the described production completion plan, including the `0.5c-512mb` worker charge."

Do not add another paid service, enable autoscaling, or accept an unreviewed provider upgrade.

Schema version note (2026-12-11): the code in the repository working tree defines schema version 23 (`SCHEMA_VERSION` in `server/persistence/migrations.js`). Migrations 19 to 23 are on branch `fix/audit-wave-1` (not pushed): 19 `production-db-integrity-guards`, 20 `object-lifecycle-owner-path` (uncommitted work from another session), 21 `production-hot-path-indexes`, 22 `fundraising-pack-v1` (ten `fundraising_*` tables), 23 `grants-pack-v1` (five `grant_*` tables). The "schema version 18" statement in the unverified block above is therefore at best a historical provider observation. Nothing in this repository shows that any provider database has been migrated to 23; web and worker startup refuse a database whose recorded schema version is not the code's current one (`startupChecks.js`), so deploying this code before the migration has run makes startup fail rather than run on a stale schema.

## Required private configuration

Follow `server/production/runtimeConfig.js` as the authoritative validator. Keep database URLs, MFA/session keys, object-storage credentials, evidence bindings, and backup keys in provider secret storage. Never paste them into tickets, logs, Git, screenshots, or certification output. Use distinct TLS database URLs for tenant and control roles.

On Render, set `TRUSTED_PROXY_PROVIDER=render`; Render supplies `RENDER=true` and `RENDER_EXTERNAL_HOSTNAME`. Startup rejects the profile unless `RENDER=true` and the injected hostname matches the hostname in `APP_ORIGIN`, or the injected hostname is an `onrender.com` name and `APP_ORIGIN` is a custom domain. The profile uses Render's documented first-address forwarding contract so appended client spoof entries cannot rotate authentication rate limits. Never set wildcard CIDRs or reuse this provider profile elsewhere. The non-HTTP worker does not use ingress trust.

Provision a third, non-runtime migration owner. It may be `NOSUPERUSER`, but it must hold `BYPASSRLS`; `applyMigrations` refuses before forced-RLS DDL, global backfills, or definer-function creation when the effective migration owner has neither `SUPERUSER` nor `BYPASSRLS`. This credential owns the schema and reviewed definer functions and runs only the explicit migration job and the operator commands below (`bootstrap:saas:production`, `provision:tenant`). The worker must never receive it, and the web runtime code never reads it. Tenant and control runtime roles remain `NOSUPERUSER NOBYPASSRLS`. After every migration, rerun the tenant/control grants because new runtime functions are not granted through `PUBLIC`; `npm run migrate:saas:production` (`server/production/migrate.js`) applies both grant sets itself in the same session and then re-verifies role hardening, so a separate rerun is only needed on a manual migration path.

Migrations are never run by Render: `render.yaml` has no `preDeployCommand` and does not declare `MIGRATION_DATABASE_URL`, so no Render environment holds the schema-owner (`BYPASSRLS`) credential. The **Release to production** workflow below runs them and then deploys. Where it is off, run `npm run migrate:saas:production` from an operator environment with `MIGRATION_DATABASE_URL`, `DATABASE_URL` and `CONTROL_DATABASE_URL` set, confirm it reports the expected schema version, then deploy. Deploying code that needs a newer schema than the database has will fail readiness, so migrate first. `tests/ci-render-blueprint.test.js` pins this arrangement. With the blueprint non-activating (`autoDeploy: false`), nothing has run on Render.

### Releasing from GitHub

The **Release to production** workflow (`.github/workflows/migrate-production.yml`) runs when **Build and tests** passes on `main`. It takes the newest commit on `main` that has passed, applies its migrations, asks Render to deploy that commit, and waits until `/health` reports it in the `X-Wimblo-Commit` header. Nobody pastes a URL or clicks anything. A commit marked `[skip ci]` runs no checks, so it is released only with a later commit that does. The web service still never holds the owner credential.

**Merging to `main` therefore changes the live database and the live site.** Migrations are forward-only: the way back is a Neon point-in-time restore plus a deploy of the earlier commit. Each run prints the time to restore to. To stop automatic releases, set the repository variable `AUTO_RELEASE` to anything but `on`.

One-time setup:

1. In GitHub, **Settings → Rules** (or **Branches**): protect `main` — require a pull request, block force pushes and deletion. Whatever is on `main` runs with the owner credential.
2. **Settings → Environments**: create `production-database`. Under **Deployment branches and tags**, choose **Selected branches and tags** and add the branch `main`. Do this before adding secrets: without it, a workflow on any branch could read them. Do not add required reviewers, or every release waits for a click.
3. In that environment add the secrets `MIGRATION_DATABASE_URL`, `DATABASE_URL` and `CONTROL_DATABASE_URL`. All three must name the same host, port and database, with three different roles. Each needs the direct (not `-pooler`) host and `sslmode=verify-full`; Neon's copied string says `sslmode=require`, so change it.
4. In Render, open the web service's **Settings → Deploy Hook** and save that URL in the same environment as `RENDER_DEPLOY_HOOK_URL`. If the worker service exists, save its hook as `RENDER_WORKER_DEPLOY_HOOK_URL`. Leave **Auto-Deploy** off, so nothing deploys ahead of its migration.
5. **Settings → Secrets and variables → Actions → Variables**: add `AUTO_RELEASE` with the value `on`.

To release by hand (the first time, or after fixing a failed run): **Actions → Release to production → Run workflow**, with `main` selected.

**If a run fails, fix the cause and run it again; running it twice is safe.** Each migration commits on its own, so a failed run can leave the database partly or fully upgraded while the site is still on the old build, which cannot restart against a newer schema. Do not deploy by hand unless the migration step succeeded: the permissions for new tables are granted at its end. The workflow cannot see whether the worker deployed; check it in Render if that service exists.

This repository is public, so its run logs are public: the migration prints only versions, and on failure the migration number and error codes. For the full message, run the command from your own terminal.

## Health and readiness

- `/health` is process liveness and deliberately works on Render's internal HTTP health probe without forwarded TLS headers: it is registered ahead of the HTTPS gate in `server/production/app.js`, returns a static body, and touches no database, so the probe does not wake a scale-to-zero database. `render.yaml` sets `healthCheckPath: /health`.
- `/ready` remains behind HTTPS/origin enforcement and proves pool connectivity (result cached for 5 seconds) only after startup certification has proved schema, role controls, private document storage, and private backup storage. The web does not listen at all if startup certification fails.
- With `TRUSTED_PROXY_PROVIDER=render` the app sets Express `trust proxy` to exactly 1 hop, so `req.ip` is the address Render's single ingress hop appended. That is the code's behaviour; it has not been observed behind a real Render ingress (UNVERIFIED).
- Worker evidence must show polling through the control-only runnable-tenant function and tenant-scoped job claims.
- Exact deployed commit SHA, process type, restart persistence, migration state, and bundle provenance must be recorded independently.

### Readiness gate statuses

`npm run check:production-foundation` (`scripts/production-foundation-check.mjs`) prints redacted JSON with one status per gate and an overall status, and writes a note to stderr naming any gate that was not independently probed. Gate statuses:

- `Pass`: the check observed the condition (reason `VERIFIED`).
- `Blocked`: the evidence is missing or wrong (a fixed reason code such as `SCHEMA_VERSION_INVALID`).
- `Attested`: the evidence looks right but it is an environment string or an operator-written evidence file, not something the script observed (reason `SELF_ATTESTED`).

Overall status and process exit code: `Ready` exits 0 (every gate `Pass`), `Blocked` exits 2 (any gate `Blocked`), `Attested` exits 3 (nothing `Blocked`, at least one gate `Attested`). Five gates are `Attested` by construction today because no probe in the repository sets `probed:true` for them: `runtime-profile`, `private-object-storage`, `mfa-key`, `web-worker-processes` and `backup-configuration`. Until real probes exist, this command cannot return `Ready`, and a `Pass` on the other five gates (`runtime-roles`, `schema-version`, `forced-rls`, `control-privileges`, `dead-letters`) is the only observed evidence it produces. Do not treat exit 3 as success. The process and backup gates read an operator-written file named by `WIMBLO_PROCESS_EVIDENCE_FILE` (absolute path, regular file, owner-only permissions, at most 64 KiB, bound to `WIMBLO_EVIDENCE_BINDING`); whether anything writes that file in production is UNVERIFIED.

## Operator commands and secrets

Never type a secret on the command line. A value written as part of a command stays in shell history and can be read from the process list. This covers `MIGRATION_DATABASE_URL`, `DATABASE_URL`, `CONTROL_DATABASE_URL`, `SESSION_SECRET` and `BOOTSTRAP_OWNER_PASSWORD`, in every command in this runbook and in `RENDER-SETUP.md`.

Prefer to run the command where the service's environment is already loaded, and type only the settings for that command. Otherwise read each secret with a silent prompt, then remove it when you are done. For the control database URL and the session secret:

```
for name in CONTROL_DATABASE_URL SESSION_SECRET; do printf '%s: ' "$name"; read -rs "$name"; echo; export "$name"; done
# run the command, then:
unset CONTROL_DATABASE_URL SESSION_SECRET
```

## Provisioning an additional tenant

`npm run provision:tenant` (`scripts/provision-tenant.mjs`, logic in `server/production/tenantProvisioning.js`) creates one more isolated organization in an already migrated database. It runs as the migration-owner role, in one transaction, and refuses to run without `NODE_ENV=production` (set by the npm script) and `PROVISION_CONFIRM=PROVISION_TENANT`. Run it from an operator environment that holds the migration credential, never from the web or worker process, and never paste its output into tickets or logs.

Required variables: `MIGRATION_DATABASE_URL` (the `BYPASSRLS` owner, with credentials), `PROVISION_CONFIRM`, `PROVISION_TENANT_NAME` (1 to 200 characters), `PROVISION_TENANT_SLUG` (3 to 63 lower-case letters, digits or hyphens, not starting or ending with a hyphen), `PROVISION_OWNER_EMAIL`, `PROVISION_DATABASE_REGION` and `PROVISION_STORAGE_REGION` (each one of `us-east-1`, `us-east-2`, `us-west-1`, `us-west-2`, `ca-central-1`, `ca-west-1`). Optional: `PROVISION_DISPLAY_TIMEZONE` (IANA zone), `PROVISION_DEFAULT_CURRENCY` (three letters), `PROVISION_IDEMPOTENCY_KEY` (8 to 128 safe characters, must not start with `slug:`), `PROVISION_OPERATOR_LABEL`, `PROVISION_OPERATOR_IDENTITY_ID`, `SESSION_SECRET`.

Procedure:

1. Confirm the database is at the current schema version (see Deployment) and that the owner email is spelled as the person will sign in.
2. Run the command with the variables above. It prints one JSON line on success; a failure message has any connection URL redacted.
3. Owner handling depends on whether the owner email already has a global identity:
   - Existing active identity: the command adds an `owner` membership for that identity (`owner.mode` is `existing_identity`) and no token is issued. An existing identity that is not active makes the command fail.
   - No identity yet: the command creates an owner invitation (`owner.mode` is `invitation`). This path also requires `PROVISION_OPERATOR_IDENTITY_ID` (an existing active identity that is recorded as the inviter) and `SESSION_SECRET`, which must be the web runtime's own secret because the invitation token is signed with a value derived from it. The token is in the JSON as `ownerInvitation.token`, appears exactly once, is valid for 7 days, and only its SHA-256 digest is stored. Capture the output through a secure channel and hand the token to the owner out of band.
4. A repeat run with the same slug (or the same idempotency key) is a replay: it returns `created: false`, the original identifiers and `ownerInvitation: null`. The token cannot be reproduced, and this command has no way to re-issue it; whether another route can re-invite the owner is UNVERIFIED. The same slug with a different idempotency key, or the same key with a different slug, is refused as a conflict.
5. The new tenant starts with only the `core` module enabled and a default `Sales pipeline` with six stages. Any other module, including `fundraising`, must be enabled afterwards by that tenant's owner or admin (signed in with recent authentication) through `POST /api/modules/:code/enable`.

Slug uniqueness is enforced by the application, not by a database constraint: the `tenants` table has no slug column. The command takes advisory locks on the slug and key, then looks the slug and key up in earlier `tenant.provisioned` rows of `wimblo_platform.control_audit`. A tenant created any other way (direct SQL, `bootstrap:saas:production`) is invisible to that check, so provision additional tenants only through this command. The unit tests for the command (`tests/production-tenant-provisioning.test.js`, `tests/production-tenant-provisioning-cli.test.js`) are the only evidence this repository has for it; it has not been run against a real PostgreSQL, and the end-to-end invitation acceptance (sign-up, MFA enrolment, first sign-in) for a provisioned owner is UNVERIFIED.

## Platform operators and the platform console

The console at `/platform` lists every workspace (name, status, member count, modules, creation date), changes a workspace between active, suspended and legal hold with a recorded reason, and shows the platform activity log. It cannot read any workspace's business data. Suspension and legal hold end member sign-in, existing sessions, CRM connections and background jobs for that workspace. Creating a workspace stays in `provision:tenant`; closing, exporting and deleting one are not built.

"Functions" on a workspace row sets each function of its modules to On, Read-only or Off, with a recorded reason (schema 106). The server refuses the call from the member's next request: Off refuses everything, Read-only refuses changes. A switch that cannot be read refuses too. The list is `server/production/functionCatalog.js`; a test fails when an API route has neither a switch nor a place on its not-switchable list. Sign-in, account security, consent, the audit log and inbound provider webhooks are deliberately not switchable. A change that also writes another function's records (recording an online donation, importing gifts, creating a follow-up task, bulk label changes) needs both functions on; automations need Tasks on. Gifts and pledges on an opportunity follow Leads and pipeline, Record and correct gifts, and Pledges: any one Off hides them, any one Read-only stops linking and unlinking (schema 107).

Limits: a switched-off function's data can still appear on screens that combine several functions (home, a person's page, cross-module reports); menu entries stay visible with a notice on the screen; the donation-report email worker is not covered (no worker runs today). To undo, set the function back to On. Switches are operator controls, so a workspace backup does not carry them: a restored workspace starts with everything On.

"Users" on a workspace row (schema 108) shows each member's name, email, role and status, after the operator gives a reason. From it the operator can email a member their own password reset link, sign them out of that workspace, deactivate them or bring them back. The link goes only to the member; it is never shown to the operator, and is not offered when email delivery is not configured or the member has no authenticator. Actions (not looking) need an operator sign-in from the last 15 minutes. The last active owner cannot be deactivated. Each view and action is in the platform activity log, and the workspace's owners and administrators see it on their Audit log screen under "Actions by Wimblo operators". The list shows at most 500 members.

Operators are a separate identity from any workspace member. Grant and revoke them only from an operator environment holding the migration credential:

Read the secrets with a silent prompt (see "Operator commands and secrets"), run the command, then unset them. `revoke` needs only `MIGRATION_DATABASE_URL`.

```
for name in MIGRATION_DATABASE_URL MFA_ENCRYPTION_KEY OPERATOR_PASSWORD; do printf '%s: ' "$name"; read -rs "$name"; echo; export "$name"; done

PLATFORM_CONFIRM=PLATFORM_OPERATOR OPERATOR_EMAIL=... OPERATOR_NAME=... npm run platform:operator -- grant

PLATFORM_CONFIRM=PLATFORM_OPERATOR OPERATOR_EMAIL=... npm run platform:operator -- revoke

unset MIGRATION_DATABASE_URL MFA_ENCRYPTION_KEY OPERATOR_PASSWORD
```

`MFA_ENCRYPTION_KEY` must be the web runtime's own. The password needs at least 15 characters. `grant` prints an authenticator address, asks for a code (three tries), then prints the recovery codes once. Revocation takes effect on the next request. A revoked address cannot be granted again; use a new one. An enrolment that fails after all three code tries also uses up the address. The "Operator password reset" script below also accepts an operator's address; the authenticator is still required and open console sessions end. There is no authenticator reset: revoke and grant a new address.

Before deploying schema 92, check the live database (nothing here has been run against it):

1. Neither web role (tenant or control) may be a member of any other role, or be able to reach a table, view or definer function that is not on its list, in any schema. Neither may own anything, hold TRUNCATE-class rights, or have CREATEDB, CREATEROLE or REPLICATION. Otherwise the new start-up check stops the web from starting and names what it found. `migrate:saas:production` refuses memberships, attributes, ownership and grants in other schemas before it changes the schema. Roles created in the Neon console are members of `neon_superuser`. `SELECT m.member::regrole, m.roleid::regrole FROM pg_auth_members m WHERE m.member IN ('<tenant role>'::regrole,'<control role>'::regrole);` must return no rows.
2. `DATABASE_URL` should not be a transaction-pooling endpoint (for Neon, a `-pooler` host): the tenant scope is a session setting.
3. Migrate with `npm run migrate:saas:production`, which also grants the control role its access to the new tables and functions.

## Owner invitation links

With `INVITATION_DELIVERY=link` the owner who creates an invitation is shown the link once (see `RENDER-SETUP.md`). With `email` the link goes straight to the invited address and the limit below does not apply.

Accepted limit of `link`, **pending the owner's decision**: whoever creates an invitation holds its token. It is not true that an owner cannot discover accounts.

- Using the link while signed out tells the issuer whether the invited email already has a Wimblo account (refused with 409).
- If it has none, the same step creates that account, with a password and authenticator the issuer chose.
- Generic refusal messages and the identical creation response do not close this, because both assume that only the invitee has the token.

Closing it needs delivery straight to the invited address, or another proof that the person accepting controls it.

The page removes the code from the address bar before its first request, but the original visit may remain in browser-wide history. If the invitation is unused, that entry works for up to 72 hours. Revoke the invitation if a link may have been seen.

## Online giving (Stripe test mode only)

Off unless the web process has both `STRIPE_TEST_SECRET_KEY` (`sk_test_...`) and `STRIPE_TEST_WEBHOOK_SECRET` (`whsec_...`). One without the other, or any other kind of key, stops the web from starting. Schema 95 must be in place first.

In Stripe test mode, turn on Connect and add one webhook endpoint at `<APP_ORIGIN>/api/give/webhook` that listens to events on **connected accounts**: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed` (event registrations), and for monthly gifts `invoice.paid`, `customer.subscription.updated` and `customer.subscription.deleted`. An endpoint made before schema 95 needs the last three added, and one made before schema 100 needs `charge.dispute.closed`. An endpoint for your own account only never reports a gift.

An owner or administrator starts the charity's Stripe account with `POST /api/giving/account/onboarding` and opens the returned link. The link works once and briefly; ask again for a new one, the account stays the same. A stored account cannot be replaced.

### Monthly gifts

Off unless the web process also has `GIVING_MONTHLY=on`. **Turn it on only after the webhook endpoint listens to `invoice.paid`, `customer.subscription.updated` and `customer.subscription.deleted`.** Without them Stripe charges supporters every month and Wimblo records at most the first payment. Any value other than `on`, `off` or empty stops the web from starting. Turning it off only stops new monthly gifts: those that run go on, are still recorded, and can still be stopped.

- Stripe charges each month on the charity's own account. Every paid invoice becomes one donation in "Waiting to be recorded", and staff record each one by hand; the gift is of kind `recurring`. The first month is reported by both the checkout and its invoice, and is counted once.
- Staff see each monthly gift under Payments, Online giving: active, payment failing or stopped, and since when. The list shows 100 at a time; "Load more monthly gifts" brings the rest. Whether and how often Stripe retries a failed payment is set in the charity's Stripe account.
- An owner or administrator stops one with "Stop monthly gift". It ends at once and refunds nothing. "Stripe did not confirm this" means the state is unknown: try again or look in Stripe. The request is in the audit log as `giving.monthly.stop`. This also works while Payments is suspended or retiring, when nothing else in online giving can be changed. It does not work once Payments is disabled or CRM Core is suspended: stop the gifts first, or stop them in Stripe.
- The supporter stops their own at `<APP_ORIGIN>/give/<page>/manage`, which leads to Stripe's customer portal. They enter the email address they gave with, and Stripe emails them the link that opens it. Wimblo makes the portal settings on the charity's account at the first monthly gift, marked `wimblo_portal: monthly`. Do not switch them off in Stripe: links already sent to supporters would stop working. The page keeps working after a giving page is closed or the workspace is suspended.
- A `server_error` log line with route `/give/:slug/manage` means supporters cannot reach the portal. Stop gifts for them until it is fixed.
- A `giving_invoice_rejected` log line means an invoice of a known monthly gift was not recorded. It names the workspace, the invoice and the reason: `currency` (not the currency of the gift), `nothing_taken`, `paid_by_hand`, or `subscription` (a second subscription in Stripe carries the label of this gift). Look the invoice up in the charity's Stripe account; if money was received, record the gift by hand under Fundraising.
- The portal covers the charity's whole Stripe account. A supporter who signs in can also see and stop other subscriptions that the same Stripe customer has there, not only those from Wimblo. Tell a charity that sells other subscriptions on that account.
- Closing a giving page, or suspending Payments or the workspace, does not stop monthly gifts. Nobody can stop them from Wimblo while the workspace itself is suspended, so stop each one first.

#### Test-mode checklist

Not yet done against a real Stripe test account. Do it before `GIVING_MONTHLY=on` in any shared environment.

1. Give monthly with a test card. One donation appears, not two, and the gift shows as active.
2. Resend `invoice.paid` and `checkout.session.completed` from the Stripe dashboard. Still one donation.
3. Move a test clock on by a month, or pay a second invoice. A second donation appears.
4. Make a payment fail. The gift shows "Payment failing since".
5. Open `/give/<page>/manage`, sign in with the emailed link and stop the gift. It shows as stopped.
6. **Start two monthly gifts with one email address, then open the portal. Note which of them it can reach.** Each checkout makes its own Stripe customer, so it may be only one. If so, supporters need the charity to stop the other; decide on this before going further.
7. On the charity's account, add a subscription that is not from Wimblo to the same Stripe customer. Confirm what the portal shows of it.
8. Suspend Payments, then stop a gift as an administrator.

## Online giving with PayPal (sandbox only)

No new PayPal gifts unless the web process has `PAYPAL_GIVING=sandbox`. Empty or `off` switches new gifts off; any other value stops the web from starting. Wimblo calls only PayPal's sandbox. Schema 110 must be in place first, and `APP_ORIGIN` must be a public https address, because PayPal reports to it. It works with or without the Stripe settings; monthly gifts also need `GIVING_MONTHLY=on`.

Switching it off stops new gifts only: giving pages stop offering PayPal and an approved order is not captured. PayPal's webhook keeps being accepted (while `MFA_ENCRYPTION_KEY` is set), monthly gifts already running can still be stopped, and a workspace that connected PayPal keeps its settings.

Each charity uses its own PayPal REST app, so the money is taken on its own account. PayPal's platform (partner) onboarding is not used: it needs PayPal's approval of Wimblo first.

### Setting up a workspace

1. In the PayPal developer dashboard, the charity makes a sandbox REST app for its business account. For monthly gifts the account needs subscriptions.
2. A giving page's currency must be one PayPal takes with two decimals (not HUF, TWD or JPY), or PayPal is not offered on that page.
3. An owner or administrator opens Payments, Online giving, PayPal, enters the client ID and secret, and saves. Wimblo tries them with PayPal and registers `<APP_ORIGIN>/api/give/paypal/webhook/<account>` itself; nothing is saved if either fails.

The secret is stored encrypted with a key derived from `MFA_ENCRYPTION_KEY` and is never shown again. Enter the keys again to change the secret. The app (client ID) cannot be replaced once money has been taken through it; a checkout nobody finished does not count, but for six hours after a supporter starts paying the app can be neither replaced nor disconnected. A backup holds neither the secret nor the webhook ID: after a restore, or after changing `MFA_ENCRYPTION_KEY`, enter the keys again before supporters pay.

**Disconnect PayPal** (same screen) forgets the secret and the webhook ID. It is refused while a monthly PayPal gift is active or failing: stop those first. Afterwards Wimblo no longer learns of refunds or disputes for gifts already made, so check PayPal for them. The webhook registered at PayPal is not deleted there; the charity can remove it in the developer dashboard.

### How it behaves

- The server creates every order and checks the amount and currency PayPal reports. Coming back from PayPal takes the money; only PayPal's verified webhook marks a donation as paid. The approval webhook also takes it for a supporter who never came back.
- Paid donations wait under "Waiting to be recorded" like card gifts, and staff record each one. PayPal gifts are recorded with payment method "credit card".
- A refund, reversal or dispute moves the donation to "Needing review". Wimblo changes no gift by itself; staff correct it under Fundraising. A dispute over several payments moves each of them.
- A refund or dispute that matches no donation is logged as `giving_invoice_rejected` with reason `unmatched_refund` or `unmatched_dispute`. Look it up in PayPal.
- A declined payment sends the supporter back to PayPal to pay another way. The "Thank you" page appears only once PayPal has taken the money.
- A failure at PayPal answers as "unavailable"; PayPal sends its webhooks again. Each account takes 300 webhooks in 5 minutes from one address, and answers 429 beyond that.
- Staff stop a monthly gift as for Stripe. A supporter stops it in PayPal (`/give/<page>/manage` leads to PayPal's automatic payments page), or from the donor portal.

### Sandbox checklist

Not yet done against PayPal's real sandbox; only a stand-in has been used.

1. Save the keys and give once with a sandbox buyer. One donation appears.
2. Close the browser right after approving at PayPal. The donation still appears.
3. Refund it in PayPal. It moves to "Needing review".
4. Give monthly, then stop it from Wimblo and, with a second gift, from PayPal.
5. Resend a webhook from the developer dashboard. Nothing is counted twice.

## Campaign email

Off unless the web process has `CAMPAIGN_EMAIL_DELIVERY=email`. It then also needs all three of these, or the web does not start:

- `POSTMARK_SERVER_TOKEN`, the same token as for invitations.
- `CAMPAIGN_EMAIL_FROM`, a sender address or domain that Postmark has verified. Every workspace sends from it; each campaign adds its own sender name and reply address.
- `CAMPAIGN_EMAIL_STREAM`, the ID of a Postmark **broadcast** stream. `outbound`, the transactional stream, is refused.

`render.yaml` does not set any of them. Schema 98 must be in place first. While it is off, staff can still see who would receive a campaign, but nothing can be started or continued.

Create the broadcast stream with Postmark's custom unsubscribe handling, so that Postmark does not add its own link. Otherwise people can opt out at Postmark and Wimblo does not learn of it.

### Sending

- An owner or administrator opens an approved campaign, checks the list of who will and will not receive it, and presses "Send campaign". A campaign is sent once; to write again, make a new campaign.
- The open browser page asks for one batch after another. Closing it pauses the work. "Continue sending" carries on from where it stopped.
- Each person is checked again just before their message leaves. Those who may not be emailed are skipped, with the reason shown.

| Shown as | Meaning | Sent again? |
| --- | --- | --- |
| Sent | Postmark accepted it. This does not prove that it arrived. | No |
| Skipped | The person may not be emailed. | No |
| Refused by the email provider | Postmark holds the address as bounced, complained or suppressed. | No |
| Not sent | Postmark clearly refused the message, so it did not leave. Sending stops. | Yes, with "Continue sending" |
| Unconfirmed | No clear answer, or the server stopped in between. It may have arrived. Sending stops. | Never |

Many "Not sent" usually mean a wrong token, sender or stream. Fix that before continuing. For "Unconfirmed", look the message up in Postmark's activity.

- `campaign_email_failed` in the log means that Postmark did not accept a message. `campaign_outcome_not_saved` means that the answer could not be stored; it names the workspace, the send, the position in the list and the real outcome. Neither holds an address.
- An opt-out recorded after a message's check but before Postmark accepts it does not stop that one message. This window is at most 10 seconds, and every later message sees the opt-out.
- A restore to an earlier point forgets the sends and opt-outs made after it: a campaign could go out twice, and people who unsubscribed could be emailed again. Before the restored web starts, unset `CAMPAIGN_EMAIL_DELIVERY`. Set it again only after comparing sends and unsubscribes since the restore point with Postmark's activity and recording the missing opt-outs.
- To stop a send, close the page or press "Pause sending". To stop all of them, unset `CAMPAIGN_EMAIL_DELIVERY` and restart the web. What was already handed to Postmark cannot be taken back.

### Unsubscribing

Every message has its own link to `<APP_ORIGIN>/unsubscribe/...`, in the text and in the `List-Unsubscribe` headers. Opening the page changes nothing; the button, or the unsubscribe button of a mail program, records the opt-out. It keeps working when campaign email is off, so do not remove the web address that sent the messages.

### Before the first real send

Not yet done against real Postmark. Use a test workspace whose only recipients are your own addresses.

1. Send a campaign to two mailboxes. Each gets one message, in the broadcast stream, with only Wimblo's link.
2. Unsubscribe one with the link and the other with the mail program's button. Both show as unsubscribed, and a new campaign skips them.
3. Try a wrong stream ID. The message shows as "Not sent" and leaves after the ID is fixed.
4. Have the owner confirm the postal address and wording that the law requires where the recipients live.

## Donor portal

Schema 101. Run the migration and the role grants together (the normal migrate command does both). No new setting: donors sign in with a link sent by the system email already configured (Postmark token, sender and `APP_ORIGIN`). Without system email the portal cannot be opened.

An owner or administrator opens it under Fundraising, Settings, Donor portal, and shares the address shown (`<APP_ORIGIN>/donor/<slug>`). While it is closed no donor page or session answers. It also needs the fundraising pack enabled. Stopping a monthly gift from the portal needs the online giving configuration.

A link works once, for 15 minutes; an address gets at most three in any 15 minutes and twenty in 24 hours, and the page looks the same when the limit is reached, so someone who receives nothing should check spam, wait 15 minutes and ask again. A donor's Stop withdraws every email address on their record; their Yes covers only the address they signed in with, and only when it is the primary one. A session lasts one hour. The donor sees gifts, receipts and email choices only when the address belongs to exactly one living person record; an address shared by several records, or held by an organization, shows only that address's own monthly gifts. Staff who enter an address on a person record are giving its owner access to that person's giving, so correct wrong addresses promptly. Online donations that have not yet been recorded as gifts are not listed. Request limits are held in one web process.

## Operator password reset

A reset link works once, for 30 minutes. With `INVITATION_DELIVERY=email` a person with two-step verification can ask for one by email from the sign-in page ("Forgotten password?"). In every other case, and whenever email is off, only an operator with command-line access to the server can start a reset. Completing it sets the new password, ends every session of that person in every workspace, and keeps two-step verification. It never grants access, changes a role or reactivates a suspended person.

### Reset by email

- Only an active account with two-step verification is sent a link. The reply on screen is the same whether or not the account exists, so tell a person who receives nothing to contact an operator.
- At most 3 emails per account in 24 hours, also limited to 10 requests per network address in 5 minutes.
- The audit row is `identity.password_reset.issued` with operator `self-service`. A new request cancels the earlier link.
- A failed send is logged twice, as `password_reset_email_failed` and `password_reset_request_failed`; any other failure only as the second. Neither holds the address or the link. A failed send still counts toward the three a day.
- A request never cancels a link an operator issued that still works; nothing is emailed until it expires or is used.
- Requests are handled one at a time. Past 100 waiting, further ones are dropped and `password_reset_requests_dropped` is logged once, which means someone is flooding the route or the database is slow.
- Anyone who has both the mailbox and the authenticator can take over the account. The identity check below applies to operator resets only.

### Identity check (proposal)

This rule is a proposal. The owner still has to decide it, together with who the operators are and the 30-minute limit. Do not run a reset for a real person until the owner has decided.

Before running the command, and in writing:

1. Call the person back on a number you already hold. Do not use a number given in the request.
2. Confirm with the owner of their workspace by calling a number you already hold for that owner, never by email alone.
3. Record who asked, who confirmed and when.

If any step cannot be done, stop and escalate. Do not run the command.

- The person is the only owner of their workspace: a second named approver for the Wimblo service confirms instead of the owner. The approver must not be the operator who runs the command.
- No number held for the person or the owner: stop and escalate. Do not take one from the request.
- The person belongs to several workspaces: a reset reaches all of them, so confirm with an owner of each one. The command does not list them. Find them with a read-only query on `wimblo_platform.memberships` by the person's `identity_id`, and count suspended memberships too. The `identity_id` is in `wimblo_platform.global_identities`; look it up by the email address in lower case in `normalized_email`.

### Running it

Read "Operator commands and secrets" first. Where the web service's environment is already loaded it holds `CONTROL_DATABASE_URL`, `SESSION_SECRET` and `APP_ORIGIN`, so type only these:

```
NODE_ENV=production RESET_PASSWORD_CONFIRM=RESET_PASSWORD \
RESET_PASSWORD_EMAIL=person@example.org RESET_PASSWORD_OPERATOR_LABEL="your name" \
node scripts/reset-password.mjs
```

Anywhere else, read `CONTROL_DATABASE_URL` and `SESSION_SECRET` with the silent prompt, set `APP_ORIGIN` to the address people sign in at, then run the same command.

- `CONTROL_DATABASE_URL` is the control role, not the migration owner; the command refuses a superuser or `BYPASSRLS` role. `SESSION_SECRET` and `APP_ORIGIN` must be the web service's own, or the link will not work.
- Optional: `RESET_PASSWORD_OPERATOR_IDENTITY_ID`, your Wimblo identity, recorded as the actor.
- The output holds the link once. It cannot be shown again.
- Send the link in person, or to a number or address you already held before the request. Never use the channel the request came from. Do not put it in a ticket or a shared chat.
- The page removes the code from the address bar before its first request, but the original visit may remain in browser-wide history. If the link is unused, that entry works for up to 30 minutes. Cancel the reset if a link may have been seen.
- A refused link is logged as `password_reset_failed`, without the link, its ID or an email address.
- Running the command again cancels the earlier link. `RESET_PASSWORD_ACTION=cancel` cancels without issuing another. Any password or security change also voids an open link.
- The command refuses a suspended or closed account.
- It refuses an account without two-step verification, because whoever holds the link could then enrol their own authenticator. After the identity check, and only then, add `RESET_PASSWORD_WITHOUT_TWO_STEP=ALLOW_ACCOUNT_WITHOUT_TWO_STEP`. Send that link by text message to a number the organization already held, not a number given in the request, or give it in person. Never send it by email: anyone who can read the mailbox could take over the account.
- The audit rows are `identity.password_reset.issued`, `.cancelled` and `.completed` in `wimblo_platform.control_audit`.

The person opens the link, sets a new password, then signs in and passes two-step verification with their authenticator or a recovery code. A lost authenticator with no recovery code is not handled by this command, and no command handles it yet. Do not edit the database by hand.

### An email address someone else already claimed

With invitation links, whoever issued an invitation could have created the account for that address (see "Owner invitation links"). The real holder of the address cannot accept an invitation over it and needs the operator. Check that they control the address as well as their identity.

- If the account has no two-step verification, issue a reset with the second confirmation above. They choose a password and enrol their own authenticator.
- If the claimant already enrolled two-step verification, a password reset is not enough: the sign-in still asks for the claimant's authenticator. Nothing in the product resolves this yet; escalate it.
- A reset keeps the account's existing memberships. After signing in, the person checks their workspace list, and the owner of any workspace they should not be in removes them.

## Worker polling and database idle cost

The worker (`server/production/worker.js`) never stops polling. Each idle cycle it asks for the runnable tenant list through the control-only function (cached for 5 seconds) and runs one tenant-scoped claim transaction per runnable tenant, then sleeps for the idle poll interval. `JOB_IDLE_POLL_MS` sets that interval: default 1000, accepted range 250 to 60000, not set in `render.yaml` (so 1000 applies). While work is being claimed the worker waits a shorter 50 ms busy interval between passes instead. At the default, an idle worker therefore sends at least one transaction per runnable tenant per second, around the clock (read from `runWorker` and `createTenantIdCache`; not measured).

Cost consequence: a serverless PostgreSQL that scales compute to zero can only do so while it receives no queries for its suspend delay. An idle worker polling every second means that never happens, so the database would be expected to run, and be billed, as continuously active compute (UNVERIFIED against the provider's actual behaviour and pricing). The web process does not do this: `/health` makes no database call and `/ready` is cached for 5 seconds. The Neon project's scale-to-zero setting, suspend delay, and compute-hour billing are UNVERIFIED here; read them in the Neon console before choosing an option. The worker's own cost is separate (the staged worker is the paid `0.5c-512mb` service).

Options:

1. Raise `JOB_IDLE_POLL_MS`. Set it on the worker service in the Render dashboard (or add it to `render.yaml`, which is a code change). The maximum is 60000 (one pass per minute). The cost is slower job pickup: a newly queued job, such as a task reminder or a gift acknowledgement task, can wait up to one interval before it is claimed. A longer interval only lets the database sleep if it is longer than the database's suspend delay; if that delay is several minutes, even 60000 keeps it awake (UNVERIFIED, depends on the provider setting).
2. Later, run the worker loop inside the web process. This is NOT implemented: `server/production/web.js` does not start a worker and `npm run start:saas:worker` is a separate process. It would remove the separate paid worker service, but it is a design and code change that needs its own review (shutdown draining, one process failing the other, scaling the web service beyond one instance), and on its own it does not change how often the database is polled.

Neither option has been measured. No cost figure here is an observation.

## Bulk export and import

CRM export and import are restricted to the `owner` and `admin` roles (`exportRole` and `importRole` in `server/production/crmRoutes.js`); staff and viewers cannot start them, and they also require a CSRF token and recent authentication. Report execution is available to any read role as an on-screen preview.

## Fundraising pack

The fundraising pack (`/api/fundraising`) is described in `docs/operations/FUNDRAISING-PACK-V1.md`. It has never been run against a real PostgreSQL; do not enable it for a tenant holding real donor data until the integration tests and the foundation verifier have passed on a disposable PostgreSQL 17 database.

## Backup and recovery

Local certification runs the encrypted logical backup contract: create backup, authenticate/read the archive, restore to a fresh target, and reconcile schema, row counts, per-table digests for every production CRM table, audits, users, and integer-cent totals. Restore control-plane identities and tenant memberships first. For any archive containing referenced identity or membership IDs, `restoreTenantBackup` requires `validateControlPlanePrerequisites` to confirm the exact target identities and tenant memberships before it creates a target repository or imports any tenant row. Missing validation or incomplete confirmation refuses the restore without a partial tenant copy. This proves local code behavior, not provider backup scheduling or durability.

The production readiness RPO is 24 hours. The evidence timestamp may be at most 86,400 seconds old; exactly 86,400 seconds passes and 86,401 seconds blocks promotion. Before production acceptance, record private provider evidence for backup creation, immutable readback, fresh-environment restore, every CRM table's reconciliation, measured RTO, key custody, and retention. If `pg_dump` or provider snapshots are used, restore into a disposable target and compare tenant counts and CRM table checksums before declaring the drill successful.

### Daily workspace backups

The worker can make one encrypted archive per active workspace per UTC day. It is **off** until `TENANT_BACKUP_ENABLED=true` is set on the worker service. The database provider's own recovery (point-in-time restore) stays the primary way to recover; these archives are a second copy, one workspace at a time, held outside the database provider.

**Accounts, memberships and uploaded file bytes are not in these archives.** Nor are passwords or MFA enrolments, invitations, Core teams, the control audit or sessions (only file metadata is kept). Connection keys are removed and pending notices are cancelled. An archive cannot rebuild a working service on its own: accounts and memberships need the database provider's recovery, and file bytes need the file bucket's own copy.

How it behaves:

- Job `platform.tenant_backup`, one per workspace per day, low priority, one backup running at a time per worker.
- A backup counts only when `backup.verified` is in `wimblo_platform.control_audit` (object key, version, SHA-256, size, schema version): stored, read back by that exact version and compared. A failure writes `backup.failed` with a code only.
- A workspace whose rows exceed `TENANT_BACKUP_MAX_BYTES` (default 5242880, the most allowed 8388608; empty means the default) is not started and fails with `BACKUP_TOO_LARGE`. The archive is built in memory and the worker has 512 MB. Measured peak memory of one backup, including about 95 MiB for the loaded process: 245 MiB for 4.9 MiB of rows, 372 MiB for 7.9 MiB. That left out the storage client's upload buffers and any jobs running beside it. It was not measured on Render: **do not set 8388608 before measuring peak memory on the real worker.**
- A workspace that outgrows the limit is no longer backed up, by the worker or by `run`. Raise the setting while the workspace is under 8 MiB, after measuring on the real worker; past that, only the provider's recovery covers it until the export is changed. Meanwhile it fails once every day without a retry, adds one dead letter a day and is listed by `check` as stale. Its last good archive expires under the rule below, so keep a copy.
- A job that fails in export, storage or recording is tried 25 times, waiting 1 second, doubling to 5 minutes: about 84 minutes of waiting, plus the time of each try. While a try runs, the same workspace's other jobs wait; they run between tries, and other workspaces' jobs keep running. After the last try it is dead-lettered and not scheduled again that day; run it by hand. The next day is scheduled normally.
- If the worker dies during a backup (out of memory, restart, deploy) or loses its hold on the job (for example a database interruption), the job is taken again as soon as its lease expires, with no wait. After 3 tries lost that way, the next one loads nothing, records `BACKUP_WORKER_LOST` and dead-letters the job, so one workspace's backup can take the worker down at most 3 times a day. `run` it by hand only after finding the cause.
- **A dead letter is permanent today.** The `dead-letters` readiness gate counts every dead-lettered job ever. No command clears one, a later good backup does not, and the count does not read `reviewed_at`. After one exhausted backup the gate stays Blocked until the count is changed (a database migration) or the owner clears the row in the database. A later migration is to stop counting rows that have `reviewed_at` set; it does not exist yet.
- Suspended, legal-hold, export-pending and closing workspaces are **not scheduled**. Run `run <tenant-id>` for each at least every 3 weeks while the expiry rule is on; `check` lists them with the age of their newest archive. For a workspace on legal hold, also keep a separate copy of its archive and SHA-256 where the expiry rule does not reach (restoring from such a copy has not been tried).
- An active workspace can lose its only good copy too, if its backup keeps failing for 35 days. `check` lists any workspace whose newest archive is over 25 days old under `expiring`.
- Nothing sends an alert. Run the age check daily.

Do not turn it on until a release restores rows that refer to an earlier row of the same table in the right order. Until then an archive with a replaced receipt or a sub-designation may not restore.

Before turning it on (owner actions in the provider consoles):

1. Keep a copy of `BACKUP_ENCRYPTION_KEY` outside Render. Without it no archive can be read.
2. Do not set an expiry rule until someone is running the age check every day. Then set a bucket lifecycle rule under `namespaces/<BACKUP_STORAGE_NAMESPACE>/backups/` that removes backups 35 days after they are written, current and older versions alike. Each backup has its own name, so a rule for older versions only removes nothing. The application never removes a backup. State the retention in your privacy terms: erased people remain in archives until then.
3. **Never set a bucket-default retention lock (Object Lock default retention) on the backup bucket.** It would also lock the readiness probe's test object. The probe removes that exact version, the storage refuses, and verification fails: the web service will not start, and backup writes and reads fail.
4. The readiness probe needs delete rights under `namespaces/<BACKUP_STORAGE_NAMESPACE>/backups/readiness/`; a credential without them fails the probe. On AWS S3 an IAM policy can limit deletion to that prefix. For Backblaze we have not confirmed from its official documentation that one key can be limited that way, so assume a key that can delete there can delete any backup it reaches.

Commands (operator environment, settings from the environment, `NODE_ENV=production`):

- `node scripts/backup-tenant.mjs check` needs `CONTROL_DATABASE_URL`. Exits 0 when every active workspace has a verified backup no older than 24 hours, 2 when one is stale or missing or no active workspace is found. Workspaces that are not scheduled are listed under `unscheduled` with the age of their newest archive and a warning (no archive, or over 25 days). They and `expiring` do not change the exit code, so read the output, not only the code.
- `node scripts/backup-tenant.mjs list [tenant-id]` needs `CONTROL_DATABASE_URL`. Newest 200 results, good and failed, with keys and versions, plus every verified archive of the last 35 days however many failures followed.
- `BACKUP_CONFIRM=RUN_BACKUP node scripts/backup-tenant.mjs run <tenant-id>` also needs `DATABASE_URL`, `BACKUP_ENCRYPTION_KEY` and the `BACKUP_STORAGE_*` settings.
- `npm run check:production-foundation` adds a `workspace-backups` gate when `TENANT_BACKUP_ENABLED=true` is in its environment, and names the workspaces on stderr. Without that setting its output says `backup age NOT checked`.

### Restore drill

Run one after turning backups on, then quarterly, from a checkout of the release that wrote the archive (same schema version).

1. Create a new, empty database on a server you can destroy, never the production database or project. The drill refuses a database that has any table.
2. Take the key and version from `backup-tenant.mjs list <tenant-id>`.
3. Run `node scripts/restore-drill.mjs` with `NODE_ENV=production`, `DRILL_CONFIRM=RESTORE_INTO_DISPOSABLE_DATABASE`, `DRILL_DATABASE_URL` (its superuser or `BYPASSRLS` owner; `sslmode=verify-full` unless it is on this machine), `DRILL_TENANT_ID`, `DRILL_OBJECT_KEY`, `DRILL_OBJECT_VERSION`, optionally `DRILL_ARCHIVE_SHA256`, plus `BACKUP_ENCRYPTION_KEY` and the `BACKUP_STORAGE_*` settings. It never connects to the source database. Where the source URLs are also set, it refuses a target that names the same database.
4. Record the printed result: row counts, exact money totals per currency and elapsed time. Compare them with what you expect for that day.
5. Drop the database. It holds real workspace data. Never point a web or worker service at it. After a failed drill, drop it too and start with a new one.

The drill makes placeholder people (each as `owner`, at the newest membership version any access grant records) and teams so that the data can load; it proves the data, not sign-in. A real recovery must restore identities and memberships from the provider's recovery first, and file bytes from the file bucket's copy.

## Attachment policy

An attachment link is an active same-tenant metadata reference. It never grants byte access. Responses explicitly carry `accessPolicy.scope = tenant-metadata-reference` and `grantsByteAccess = false`; they expose no object key, bucket, credentials, or download URL. No SaaS byte upload/download route is enabled in this release. If a future preview/download feature introduces object ownership or ACLs, authorize the object independently before linking and again before serving bytes.

## Incident actions

- Session/logout anomaly: keep the browser in the explicit “Sign-out not confirmed” state, retry termination, revoke identity sessions through the operated control path, and preserve redacted audit evidence.
- Tenant isolation or role assertion failure: stop web/worker startup; do not bypass the check.
- Migration mismatch: run the explicit reviewed migration job with the dedicated `BYPASSRLS` owner role; runtime roles never migrate on connect. If the owner preflight fails, correct role provisioning rather than setting a tenant scope or bypassing the check.
- Queue backlog/dead letters: suspend the affected handler if necessary, preserve tenant scope, inspect the control-only aggregate, and replay only with an idempotency proof.
- Missing task reminder: inspect the durable job, task version/status/reminder time, active owner membership, and the deterministic `reminder_due` timeline event. A completed suppressed job is expected for stale, rescheduled, terminal, unscheduled, or inactive-owner work; do not claim an external notification was sent.
- Restore mismatch: quarantine the restored target and backup artifact; never promote a partially reconciled restore.

## Evidence boundaries

Keep these states separate: implemented, locally verified, CI/PR, merged, deployed, production observed, customer UAT, and customer accepted. A green local run is evidence only for the first two states.

## Grants pack

The grants pack (`/api/grants`) is described in `docs/operations/GRANTS-PACK-V1.md`. It has never been run against a real PostgreSQL; do not enable it for a tenant holding real grant data until `npm run verify:postgres-boundaries` and the foundation verifier have passed on a disposable PostgreSQL 17 database.

## Automation

Schema 102. Run the migration and the role grants together (the normal migrate command does both). No new setting, service or `render.yaml` change.

An owner or administrator switches the three fixed rules on under Settings: a thank-you task after a gift, a task when a recurring payment fails, and a task before a membership lapses. Every rule is off until then. Rules only create follow-up tasks; they send nothing and move no money.

Automation runs inside the web service, not the worker: after a signed-in request or a payment provider event it checks that workspace, at most every ten minutes after read requests. A workspace nobody uses gets its membership-lapse tasks at the next sign-in. A payment that fails and recovers between two checks gets no task. Gifts recorded before a rule was switched on get none, and only gifts recorded in the last 30 days are looked at.

## Donations reported by another system

Schema 103. Run the migration and the role grants together (the normal migrate command does both). No new setting, service or `render.yaml` change.

`POST /api/v1/donations` takes a signed donation from any gateway, form tool or website, with the credential an owner issues under Workspace connection. How to sign and send one is in `docs/operations/custom-connection.md`. No credential can send donations until an owner allows it there, and a rotated one must be allowed again. Allowing and stopping are in the audit log.

A report waits under Payments, Online giving, marked as not checked by Wimblo. It posts nothing and sends nothing until a person records it. It works without a Stripe key. The first report also fixes the workspace's Fundraising currency, as a giving page does.

A misused credential can fill the queue, at most 120 requests per address in 5 minutes. Stop its donations or revoke it. Reports already taken cannot be deleted; an owner or administrator dismisses them one at a time, which is also audited.

## Event places and ticket waiting lists

Schema 104. Run the migration and the role grants together (the normal migrate command does both). No new setting, table or grant. It changes what the public event page offers: people waiting for a full ticket type no longer count against the event's capacity, so an event that read as sold out with places empty offers them again. People waiting for a ticket type that still has room keep those places.

## Grant spending and outcomes

Schema 105. The normal migrate command runs the migration, then the role grants. Between the two, the running version keeps working: the migration itself lets roles that already read grants read the spending and results its award and document checks need. The new version needs the role grants, so if that step fails, run the command again before starting it. No new setting, service or `render.yaml` change.

Owners, admins and staff record spending on an awarded grant, in the grant's currency. An entry must fit the remaining award and the award period, and cannot be dated in the future. The database repeats these checks, so two people cannot overspend an award together.

A saved entry is never edited or deleted. An owner or admin reverses it in full with a reason, and it can then be recorded again. An award cannot be amended below what is spent, or to a period that leaves an entry outside. Sending the same reversal again after a lost answer returns the reversal already made. The reason is kept on the reversal, not in the grant history. A document used as evidence cannot be archived until the entry is reversed; the database checks this too.

Outcomes measure results, never money: a name, how it is measured, a unit (count, hours, percent or score), a target and a target date. Staff define and revise them while a grant is in preparation, submitted or awarded. An owner or admin can also retire one. The unit cannot change afterwards.

On an awarded grant, staff submit a result for a period, with a file uploaded to that grant that passed the scan. So results need private file storage and the scanner to be set up. An owner or admin other than the submitter accepts or rejects it. An organization with only one owner or admin cannot accept a result that person submitted: invite a second one, or have a staff member submit. Only accepted results count: counts and hours are added up, and percent and score use the latest accepted period. Two submitted or accepted results cannot cover the same day.

To correct an accepted result, an owner or admin withdraws it with a reason and a new one is submitted. A person can withdraw their own result while it waits. The file behind a submitted or accepted result cannot be archived, and an award cannot be rescinded while it has accepted results. On a closed or rescinded grant nothing can be submitted or accepted, but a waiting result can still be rejected or withdrawn, which frees its file. An owner or admin can also still withdraw an accepted result, or reverse spending on a closed grant. Otherwise closed grants are read-only until reopened.

Viewers see accepted results only. Staff and viewers see "restricted" in place of a file that only owners and admins can open.

These records do not post to Fundraising, payments or the accounting export.

## Unpaid checkouts and the giving page's daily limit

Schema 111. Run the migration and the role grants together (the normal migrate command does both). No new setting, table or grant. "Gifts allowed in 24 hours" on a giving page counts gifts that were paid, and unpaid ones, one-time or monthly, only for the first hour. So checkouts that nobody finishes can hold a page back for an hour, not a day. A payment that arrives late is always recorded.

## Free event places and the confirmation email

Schema 112. Run the migration and the role grants together (the normal migrate command does both). No new setting or service. The running version keeps working between the migration and the deploy.

With `INVITATION_DELIVERY=email`, someone who registers for a free ticket gets an email with a link. The place is held for 30 minutes and confirmed when they press the button on the linked page. After 30 minutes the place is free again and the link stops working. Staff see the waiting place as "Waiting for email confirmation". Paid tickets are not affected: the payment confirms them.

**Without email (the setting `render.yaml` ships with), a free place is confirmed at once and the address is not checked.** Someone can then still take places with made-up addresses. What slows them down is the limit of ten free places for each email address and sixty for each network, at each event, in 24 hours, and the event's own daily limit. Staff can release such places. Before publishing a free event with few places, set up email.

The network limit also applies to real people who share one connection, such as a school or an office. Staff can add the people it turns away. These counters are kept in the web process, so a restart clears them. With email set up, someone can still hold places for 30 minutes at a time within the same limits.
