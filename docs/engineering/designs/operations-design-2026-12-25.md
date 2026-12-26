# Wimblo CRM: invitations, password reset, file scanning, backups

Design only, 2026-12-25. Read from `feat/module-settings` at 47eebdc. No application code was changed or run against a database.
Labels: **[code]** read in the repository. **[measured]** run for this design. **[unverified]** not confirmed at an official source.
## 0. Summary

| Gap | Decision | Database change |
|---|---|---|
| Invitations | Owner gets the link once, in the response that creates it | No |
| Forgotten password | Operator only, by command line; 30-minute link; MFA kept | No |
| File scanning | Uploads stay off until a live probe passes. The current 512 MB Render plan should not host the scanner | No |
| Backups | Provider recovery is primary. The worker adds a daily encrypted copy per workspace | No |

None of the four needs a migration. This tree ends at 77 and `feat/w03-receipts-reports` starts at 78 [code], so this work can proceed beside it.

Existing facts used throughout [code]:
- `wimblo_platform.control_audit` is append-only. The control role may SELECT and INSERT. `details` is free JSON.
- `changeIdentity` checks the security version, raises it, ends every session in every workspace and writes an audit row, in one transaction.
- Rate limits live in process memory. They hold only while web runs one instance (`numInstances: 1`).
## 1. Invitations: a link shown once
### Threats
| Threat | Answer |
|---|---|
| Link leaks through server logs, Referrer or history | Token goes in the URL fragment, which browsers do not send. The page clears it on load |
| Link is read later from our system | Only its digest is stored. It never appears in the list, audit, logs or errors |
| Link is replayed | Existing single-use acceptance under a row lock |
| Link is forwarded to someone else | **Not fully preventable without email.** See below |
| Inviter opens the link and creates the account as the invitee | **Same limit.** Audit names the issuer; the role is capped at admin, staff or viewer |
| Link is used to take over an existing account | Refused today: an existing account must be signed in, recently verified, and prove its password |
| Issuer loses the owner role before acceptance | Refused today: `verifyManagedInvitation` re-checks the issuer under lock |
| Caller learns whether an email has an account | Creation gives the same answer either way. Not closed for whoever issues an invitation: they hold its link, and using it while signed out is refused with 409 when the email already has an account and creates one when it does not (runbook, "Owner invitation links") |

**The limit to state to the owner.** The token is signed, not encrypted, so its holder can decode the invited email. Typing the email catches mistakes; it is not proof of identity. For a new account, whoever holds the link can use it. A person whose email is claimed this way cannot later register it themselves, and needs the operator.
### Decisions
1. **Who:** owner only at first. The service, route, SQL guard, issuer re-check and screen all require `owner` today. Letting admins invite staff and viewers is slice I2.
2. **What the inviter sees:** the link once, in the 201 response, with a Copy button. After closing, only email, role, expiry and status. There is no "show again".
3. **Expiry:** 72 hours, down from 7 days, because the link travels by chat or by hand.
4. **Lost link:** revoke and create again. The existing rule of one pending invitation per email and workspace stays.
5. **Revoke, replay, email binding:** keep as built.
6. **Rate limits:** keep 20 creations per 5 minutes per person, and 30 per address plus 10 per email on acceptance.
7. **No silent fallback:** link mode is an explicit setting. If a deliverer is added later, the response stops carrying the token.
### Files
- `server/production/workspaceInvitations.js`: explicit `link` mode, 72-hour expiry, return `{invitation, link}` from creation only.
- `server/production/identityService.js`, `web.js`: pass the mode and `appOrigin`. Never build the link from the Host header.
- `src/production/WorkspaceInvitations.jsx`: "Create link", one-time panel, clear state on close and unmount.
- `src/production/InvitationAcceptance.jsx`, `ProductionApp.jsx`: read `#invitation=`, call `history.replaceState` at once, keep the token in memory only. Tell people who already have an account to sign in first.
### Tests
Extend `tests/production-workspace-invitations.test.js`, `...-ui.test.js`, `production-invitation-acceptance-ui.test.js`.
- Creation returns the link once. List, revoke, audit rows and captured logs never contain it.
- With a deliverer present the response has no token. With neither, creation fails before a row is saved.
- Second use, revoked, expired (72 h + 1 s), wrong email and demoted issuer all give the same generic error.
- The fragment is gone from the address bar before the first request.
- PostgreSQL integration: two simultaneous acceptances give one membership.
**Accepted when** an owner creates a link in a real browser, a second browser profile joins with it and enrols MFA, and reuse fails. **Owner decides:** whether the forwarding risk is acceptable until email exists; 72 hours or another period; whether admins may invite.
## 2. Forgotten password, without email
### Who may start it
**The operator only.** An account (`global_identities`) is shared across workspaces, and its password opens all of them. If workspace A's owner could reset it, that owner could reach workspace B.

| Option | Verdict |
|---|---|
| Workspace owner | Rejected: crosses workspaces |
| Owner, only if the person has one workspace | Rejected: the refusal reveals other memberships, and the person can join another workspace later |
| Both | Rejected: as weak as the owner option |
| Operator command | **Chosen.** An owner may vouch for the person outside the app but never receives the link |
### Threats
| Threat | Answer |
|---|---|
| Someone impersonates the user to the operator | Written identity check: call back on a number already held, plus the workspace owner's confirmation. MFA still stands behind it |
| Link is stolen | 30 minutes, single use, and MFA is still needed to sign in |
| Account has no MFA yet | A link holder could enrol their own device. The command refuses unless a second explicit confirmation is set |
| `SESSION_SECRET` leaks and links are forged | Own derived key, and completion also requires a matching issue row in `control_audit` |
| Older link still works | Only the newest issue row counts, and any password or security change invalidates the link |
| Attacker keeps an old session | Completion ends every session in every workspace |
| Page reveals who has an account | The public page is fixed help text with no email field. Every completion failure reads the same |
| Hashing is used to exhaust memory | Check signature and expiry before hashing. scrypt uses 32 MiB per hash [code] |
| Operator misuse | Audited, but the operator is trusted: they already hold database access |
### Decisions
1. **Token:** `base64url(claims).hmac`, purpose `password-reset-v1`, key derived separately from invitations. Claims: reset ID, identity ID, expiry, nonce, and the existing `identitySecurityBinding` value.
2. **Issue:** in one transaction, insert audit row `identity.password_reset.issued` with the reset ID, token digest and expiry. Print the link once. An existing workspace owner is not told automatically.
3. **Complete:** in one transaction, lock the identity, re-check the binding, match the newest issue row, set the password through the `changeIdentity` logic, end sessions, and add `identity.password_reset.completed`.
4. **After completion:** no session is issued. The person signs in normally with authenticator or recovery code.
5. **Cancel:** the command can insert `identity.password_reset.cancelled`; a cancelled reset fails.
6. **Suspended or closed accounts:** refused at issue and at completion.
7. **Lost authenticator and recovery codes:** a separate procedure (slice P2). Never combined with a password reset in one step, because together they replace both factors.
8. **Database role:** use the control role, not the migration role. It already has the rights needed.

`control_audit` has no index suited to this lookup. The signature check comes first, so only holders of a genuine link reach it. Measure before adding an index.
### Files
- New `server/production/passwordReset.js`: sign, verify, issue, complete.
- New `scripts/reset-password.mjs`: follows `scripts/provision-tenant.mjs` (production check, exact confirmation value, operator identity, redacted errors).
- `server/production/controlRepository.js`: `issuePasswordReset`, `completePasswordReset`, `cancelPasswordReset`.
- `server/production/authRoutes.js`, `app.js`: `POST /api/auth/password-reset/complete`, origin check, 10 per address and 5 per reset ID per 5 minutes, refuse at capacity.
- `src/production/ProductionApp.jsx` and new `PasswordReset.jsx`: "Forgotten password?" help text and the `#reset=` form.
- `docs/operations/WIMBLO-CRM-RUNBOOK.md`: identity check and command.
### Tests
New `tests/production-password-reset.test.js` and a CLI test, plus PostgreSQL integration.
- A person in two workspaces: sessions in both end. No owner route can start a reset.
- Tampered, expired, reused, superseded, cancelled, and correctly signed but never issued: same status and body.
- Changing the password normally invalidates an open link and an open MFA challenge.
- Completion sets no cookie; next sign-in still asks for MFA. Two simultaneous completions: one succeeds.
- Token and password never appear in logs or audit.
**Accepted when** a two-workspace test account is reset end to end on a disposable database and both audit rows are present. **Owner decides:** who the operators are, the identity check, 30 minutes or another period, and the lost-MFA rule.
## 3. File scanning on Render
### What is true now
- The scanner adapter accepts only a Unix socket or a loopback address, so clamd must share the web machine [code]. `render.yaml` declares no scanner, and web runs the native Node runtime on 512 MB.
- `uploadAvailable` is true once a scanner is *configured*, even if it is dead [code].
- Document upload stores the encrypted file **before** scanning. A dead scanner therefore leaves stored files behind that nobody can use. Grant evidence already scans first [code].
- ClamAV's Docker guide is reported to ask for 3 GiB minimum and 4 GiB preferred, with about 1.2 GiB for loaded signatures and a reload peak near 2.4 GiB. **[unverified]**: read in search excerpts of mirrored copies, dated 2020. The official site was blocked here.
- Render prices: **[unverified]**. The Render site was blocked too. Do not budget from this document.
### Threats
| Threat | Answer |
|---|---|
| Malware is shared through the CRM | Nothing is published without a clean result tied to the file's digest (built) |
| Scanner is dead but uploads look available | Live probe controls availability |
| Signatures are out of date | Probe reads the signature date and refuses if older than 3 days |
| Scanner memory use kills the web app | Do not run it in the 512 MB web service |
| Remote clamd is reached by others, or answers are forged | Never open plain clamd TCP; put an authenticated gateway in front |
| Customer files pass to a third party | No external scanning service |
| Scanner misses something | Always possible. Keep type limits, 1 MiB limit and download-only delivery |
### Decision
**Now:** fix the safety gate and leave uploads off in production. If the reported memory figures are even roughly right, 512 MB is far too small, so there is no free and safe way to run ClamAV on the current plan.

**Later, if the owner funds it:** a separate private scanner service with enough memory. It runs clamd on its own loopback behind a small gateway that authenticates requests and signs each result with the file digest and a nonce. A second machine keeps a scanner crash away from the CRM.
Rejected: clamd inside the web service (shared memory and failures), and relaxing the loopback rule (clamd's TCP port has no login).
### Files
- `server/production/crmDocumentScanner.js`: add `probe()` using clamd `PING` and `VERSION`, with the same strict reply parsing. Confirm the `VERSION` date format on a real daemon.
- New `server/production/scannerHealth.js`: cache a good probe for 60 s and a bad one for 10 s; share one probe in flight.
- `server/production/crmDocumentService.js`: availability from the probe; scan **before** `store.put`, then record as today.
- `server/production/grantEvidence.js`, `web.js`: use the same gate.
- `src/production/RelationshipDocuments.jsx`: "File uploads are not available yet." Existing downloads keep working.

A scanner outage must not fail web start-up or `/ready`: the rest of the CRM works without it.
### Tests
Extend `tests/production-crm-document-scanner.test.js` and the document service tests.
- Configured but dead, slow, garbled reply, or stale signatures: unavailable, and **no storage call is made**.
- Daemon dies between probe and scan: 503, nothing stored or published. Recovery is noticed within 10 seconds; 50 simultaneous checks cause one probe.
- The EICAR test file is refused by a real clamd in a disposable container, before any production switch.
**Accepted when** production shows uploads off with a clear message and no orphan files. Turning uploads on is a separate acceptance. **Owner decides:** whether uploads justify a larger paid service, and the 3-day signature limit.
## 4. Backups
### Provider or our own copy
| | Database provider recovery | Our worker archive |
|---|---|---|
| Covers accounts, memberships, MFA | Yes, whole database | **No** [code] |
| Covers uploaded file bytes | No | **No** [code] |
| Restore one workspace | Hard | Yes, into a fresh target |
| Survives loss of the provider account | No | Yes, if stored with another provider |
| Current state | Plan, window and settings **[unverified]**; the runbook and handover disagree | Code exists; nothing runs it |

**Provider recovery is the primary plan. Ours is a second copy, not a replacement.** An archive alone cannot rebuild a working workspace: the restore code requires the accounts and memberships to exist first. If backups go to the same provider as the database, they do not protect against losing that account.
### Memory [measured]
`createTenantBackup` plus `publishTenantBackup`, made-up data, no database, macOS, Node 26.9 (production is Node 24):

| Archive | Peak memory |
|---|---|
| 5 MiB | 161 MiB |
| 10 MiB | 263 MiB |
| 21 MiB | 401 MiB |

The real worker also holds its normal code and database rows, so expect more. The code's 128 MiB limit is not safe on a 512 MB worker, and it is checked only after the memory has been used.
### Threats
| Threat | Answer |
|---|---|
| Backups stop and nobody notices | Failed jobs, audit rows, and an age check that fails after 24 hours |
| Backup crashes the worker | Size check first, one backup at a time |
| Bucket is stolen | AES-256-GCM encryption (built); separate bucket credentials |
| Key is lost | Archives are useless. Keep the key outside Render as well |
| Intruder deletes backups | App credentials without delete-version rights; bucket retention lock |
| Archive cannot be restored | Read-back after each upload, plus a quarterly drill |
| Erased people remain in archives | Fixed retention, stated in the privacy terms |

One conflict to resolve: `verifyReadiness` writes and then **deletes** a probe object [code]. A no-delete credential makes that check fail, and web start-up calls it. Limit delete rights to the readiness prefix.
### Decisions
1. **Schedule:** daily per active workspace, as a durable job `platform.tenant_backup`, key `tenant-backup:YYYY-MM-DD`. The existing unique key makes it once a day without a new table.
2. **Load:** one backup at a time across the worker. It holds one of two pooled connections.
3. **Size:** estimate row bytes inside the snapshot before loading. Start at **5 MiB**, configurable. Over the limit fails visibly with `BACKUP_TOO_LARGE`; it is never skipped quietly. Raise it only after measuring on the real container size.
4. **Record:** write `backup.verified` to `control_audit` with object key, version, digest, bytes and schema version. That is the catalogue needed to find an archive, since storage has no list function. Failures write `backup.failed` with a code only.
5. **Retention:** 35 days, by bucket lifecycle rule set by the owner. The app never deletes backups.
6. **Failure visibility:** 3 attempts, then a dead letter. `production-foundation-check` already fails on any dead letter. Add the age of the newest `backup.verified` per workspace. Nothing sends an alert today; someone must run or schedule the check.
7. **Inactive workspaces:** the worker sees only `active` ones [code], so suspended and legal-hold workspaces are missed. Provide an operator command and list them in the check.
8. **Drill:** restore the provider copy into a disposable database, restore one archive into a fresh target, run `verifyRestore`, sign in, and record the time taken. Quarterly, and before the first real customer.

Statements are limited to 15 s and idle transactions to 30 s [code]. A slow workspace will fail visibly; do not raise the limits for the whole pool.
### Files
- New `server/production/tenantBackupJobs.js`: due check, enqueue, handler, size check.
- `server/production/worker.js`: build backup storage in `main`, register the handler, poll in the existing schedule slot with failures isolated per workspace.
- `server/production/runtimeConfig.js`, `render.yaml`: enabled flag (default off) and maximum size.
- `server/persistence/postgresRepository.js`: `estimateTenantBytes`.
- `scripts/production-foundation-check.mjs`: backup age. New `scripts/backup-tenant.mjs` and `scripts/restore-drill.mjs`.

W03 also edits `postgresRepository.js` and `backupRestore.js`. Build B1 after W03 merges, or put the estimate in the new file.
### Tests
New `tests/production-tenant-backup-jobs.test.js`; extend the database-boundary integration test.
- Two polls or two workers on one day create one job. A restart does not duplicate it.
- Oversize refuses before `exportTenant` runs.
- Upload, read-back or audit failure retries, then dead-letters; other workspaces' jobs continue.
- Shutdown during a backup ends cleanly and the job is retried.
- Archive round trip on PostgreSQL matches digests and money totals; a wrong key or workspace is refused.
- Age check: exactly 24 hours passes, one second more fails.
**Accepted when** scheduled backups ran on 7 consecutive days in the target environment and one drill is recorded with its time. **Owner decides:** provider plan and recovery window, where the second copy lives, key custody, 35 days, and who watches for failures.
## 5. Slices

No slice has a database change. Each can be built and merged separately, subject to the order below.

| # | Slice | Depends on | Size |
|---|---|---|---|
| S1 | Scanner probe, truthful availability, scan before storing | none | S |
| I1 | Owner invitation link, shown once | none | S |
| P1 | Operator password reset | I1 merged (same sign-in files) | M |
| B1 | Daily backup job, off by default | W03 merged, or estimate kept in new file | M |
| B2 | Age check, operator backup command, drill script, runbook | B1 | M |
| I2 | Admins may invite staff and viewers | I1, owner approval | S |
| P2 | Lost-MFA operator procedure | P1, owner rule | M |
| S2 | Private scanner service and gateway | S1, owner funding | L |
**I2 detail:** issue, revoke and list guards, plus the issuer re-check at acceptance, must all allow an admin for staff and viewer only. Changing one without the others leaves invitations that can never be accepted. **Only if needed later:** an index for the audit lookups. Take the next free migration number after W03 merges, on the single open schema branch.
**Order:** S1 and I1 together, then P1; B1 and B2 once W03 is in. The provider recovery check in section 4 needs no code and should happen first.
## 6. Not verified
- ClamAV memory figures, Render prices, and the database provider's plan or recovery window (official sites blocked in this session).
- clamd's `VERSION` reply format, and backup memory on Linux with Node 24 and real data.
- Overlap with `feat/deploy-readiness` (101 files changed against main). `ProductionApp.jsx` also has uncommitted edits in `module-settings`; I1 and P1 touch it, so start them after that lands.
