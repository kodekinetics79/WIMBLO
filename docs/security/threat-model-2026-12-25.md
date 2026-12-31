# Wimblo production threat model

Date: 2026-12-25. Code reviewed: commit `3155d85`. For the engineers who maintain `server/production`,
`server/persistence` and `src/production`. The evaluator (`server/app.js`, `src/features`) is out of scope.
F3 and F8 are fixed by the reliability changes made on top of that commit; line references include those changes.

How to read this document:

- Paths are relative to the repository root; `prod/` means `server/production/` and `pers/` means `server/persistence/`.
- "Test" names an existing test file. It was located and its test titles read; the suites were **not run** for this review.
- F-numbers are findings in section 6. "Planned" means no code exists.
- This is a code review, not a penetration test, and makes no compliance claim.

## 1. Assets, trust boundaries and data

### Data classes

| Class | Examples | Where | Rule |
|---|---|---|---|
| Secret | Session tokens, TOTP secrets, encryption keys, database URLs | Environment, `wimblo_platform` schema | Never logged, returned twice or exported |
| Restricted | Donor contact details, gifts, receipts, notes, documents, service cases | Tenant tables, object storage, backups | Tenant and role bound; access audited when exported |
| Confidential | Staff identities, roles, audit history, reports | Both schemas | Workspace administrators, or the person concerned |
| Public | Built frontend, `/health` | Web service | No personal data |

Cardholder data is not an asset here because it must never arrive (section 4.3).

### Assets that matter most

1. Separation between workspaces.
2. Truth of the gift ledger and receipt numbers.
3. Owner accounts: an owner controls members, exports and the machine connection.
4. Keys: `SESSION_SECRET`, `MFA_ENCRYPTION_KEY`, `DOCUMENT_ENCRYPTION_KEY`, `BACKUP_ENCRYPTION_KEY`, database URLs, AWS keys.
5. Audit history.

### Trust boundaries

```mermaid
flowchart LR
  B[Staff browser] -->|TLS, cookie, CSRF, exact Origin| E[Render proxy, one hop]
  M[Connected system] -->|Bearer credential| E
  E --> W[Web service]
  W -->|tenant role, forced RLS| T[(Tenant tables)]
  W -->|control role| C[(Identity and session tables)]
  K[Worker] --> T
  K --> C
  W --> S[ClamAV, local only]
  W -->|encrypted bytes| O[(Private object storage)]
  X[Operator] -->|migrations, provisioning, backup| T
  P[Payment, email, donor portal: planned] -.-> E
```

| Boundary | What enforces it |
|---|---|
| Internet to web | HTTPS gate, exact Origin and CSP: `prod/app.js:194-212` |
| Request to workspace | Session, membership and workspace re-read every request: `prod/sessionService.js:26-35` |
| Web to database | Two login roles, `sslmode=verify-full`: `prod/runtimeConfig.js:87-90`; grants: `pers/roles.js` |
| Workspace to workspace | Forced RLS on `wimblo_current_tenant()`: `pers/migrations.js:42,188` |
| Database owner functions | Fixed `search_path`, PUBLIC revoked; the tenant is the current one or is compared with it: `pers/migrations.js:939-947,1658-1664,3118-3129` |
| Control-plane functions | `tenant_state`, `runnable_tenant_ids`, `due_tenant_ids`, `dead_letter_count` are deliberately cross-tenant and granted to the control role only: `pers/migrations.js:411-433` |

The operator is trusted: a person holding the migration role can change anything.

## 2. Attack trees

OR nodes need one child; AND nodes need all. Dashed boxes are planned modules. "Open" marks a known gap.

### 2.1 Read another workspace's donors

```mermaid
flowchart TD
  G[Read another workspace's donors] --> O1{OR}
  O1 --> A[Break the query boundary]
  A --> A1{AND}
  A1 --> A2[Handler omits tenant predicate]
  A1 --> A3[RLS off, unforced or bypassed]
  O1 --> B[Abuse an owner function]
  B --> B1{AND}
  B1 --> B2[Function skips current tenant check]
  B1 --> B3[Tenant role may execute it]
  O1 --> C[Act as a real member there]
  C --> C1[Take over an account: tree 2.3]
  O1 --> D[Use the machine credential]
  D --> D1{AND}
  D1 --> D2[Steal credential from the customer]
  D1 --> D3[Unexpired and not revoked. Open: reads not logged, F6]
  O1 --> H[Read storage or backups]
  H --> H1{AND}
  H1 --> H2[Obtain AWS key]
  H1 --> H3[Obtain encryption key. Open: both services hold all keys, F5]
```

### 2.2 Alter or forge a gift or receipt

```mermaid
flowchart TD
  G[False gift or receipt stands] --> O1{OR}
  O1 --> A[Insider uses normal screens]
  A --> A1{AND}
  A1 --> A2[Holds staff role]
  A1 --> A3[Records gift, prepares and issues alone. Open: no second person, F7]
  O1 --> B[Exploit concurrency]
  B --> B1{OR}
  B1 --> B2[Issue twice for one gift]
  B1 --> B3[Change gift after preparation]
  O1 --> C[Send forged fields]
  C --> C1[Set actor, tenant, number or hash in the body]
  O1 --> D[Edit the database]
  D --> D1{AND}
  D1 --> D2[Owner-level database access]
  D1 --> D3[Recompute the unkeyed snapshot hash. Open, F7]
```

### 2.3 Take over an owner account

```mermaid
flowchart TD
  G[Control an owner account] --> O1{OR}
  O1 --> A[Sign in as the owner]
  A --> A1{AND}
  A1 --> A2[Get the password: phishing or reuse]
  A1 --> A3{OR second factor}
  A3 --> A4[Guess codes across many challenges. Open, F1]
  A3 --> A5[Relay a live code by phishing]
  A3 --> A6[Steal a recovery code]
  O1 --> B[Steal a live session]
  B --> B1{AND}
  B1 --> B2[Malware or shared device]
  B1 --> B3[Owner cannot end it. Open: up to 8 hours, F2]
  O1 --> C[Become an owner]
  C --> C1{OR}
  C1 --> C2[Forge or replay an invitation]
  C1 --> C3[Admin raises own role]
  C1 --> C4[Capture first-owner token from operator channel]
```

### 2.4 Planned: steal or misdirect a donation

```mermaid
flowchart TD
  G[Donation lost, redirected or invented] --> O1{OR}
  O1 --> A[Change where money goes]
  A --> A1{AND}
  A1 --> A2[Hijack owner or provider account]
  A1 --> A3[Payout or connected account changed without second check]
  O1 --> B[Send donor to a false page]
  B --> B1{OR}
  B1 --> B2[Client-supplied checkout or return URL]
  B1 --> B3[Script injected in giving page]
  O1 --> C[Invent a paid gift]
  C --> C1{OR}
  C1 --> C2[Unsigned, replayed or wrong-account event accepted]
  C1 --> C3[Browser return treated as payment]
  O1 --> D[Refund to attacker]
  D --> D1{AND}
  D1 --> D2[Refund permission]
  D1 --> D3[Destination other than original payment]
  class A1,A3,B1,B2,B3,C1,C2,C3,D1,D2,D3 planned
  classDef planned stroke-dasharray: 5 5
```

### 2.5 Planned: read another donor's giving

```mermaid
flowchart TD
  G[See another donor's giving] --> O1{OR}
  O1 --> A[Claim the wrong party]
  A --> A1{AND}
  A1 --> A2[Contact marked verified without proof. API input closed, F3; older marks remain]
  A1 --> A3[Portal trusts that mark]
  O1 --> B[Change an identifier in a request]
  B --> B1{AND}
  B1 --> B2[Party ID taken from the client]
  B1 --> B3[RLS separates workspaces, not donors]
  O1 --> C[Use a shared or old mailbox]
  C --> C1[Household address or forwarded sign-in link]
  O1 --> D[Learn who gives]
  D --> D1[Different answers for known and unknown email]
  class A3,B1,B2,B3,C1,D1 planned
  classDef planned stroke-dasharray: 5 5
```

## 3. Threat to control map

P = preventive, D = detective, C = corrective.

| Threat (STRIDE) | Control and reference | Test | Gap |
|---|---|---|---|
| Cross-tenant read or write (I, T) | P: forced RLS `pers/migrations.js:188`; scope set per session and cleared `pers/pool.js:160-210`. D: startup certification `pers/roles.js`, `prod/startupChecks.js:11` | `tests/integration/production-fundraising-schema-postgres.test.js`, `tests/production-db-roles.test.js` | No alert on isolation errors (F4) |
| Application role gains power (E) | P: refuses superuser and BYPASSRLS; per-table grants `pers/roles.js` | `tests/production-db-roles.test.js`, `tests/production-tenant-control-privileges.test.js` | Tenant role still has UPDATE and DELETE on module events and job history (`TENANT_FOUNDATION_TABLES`) |
| Password guessing (S) | P: scrypt `prod/passwordHash.js:6`; 14-character minimum `prod/identityService.js:16`; limits per IP and account `prod/app.js:243-244` | `tests/production-password-hash.test.js`, `tests/production-edge-hardening.test.js` | No breached-password check; limiter lets a stranger block a known account (F4) |
| Account enumeration (I) | P: dummy hash for unknown email `prod/identityService.js:45,158-159` | None found that compares responses or work | Add one |
| Second-factor guessing (S) | P: five attempts per challenge `prod/mfaService.js:118`; code cannot be reused `:27-31` | `tests/production-mfa-service.test.js` | Attempts are not limited per account (F1) |
| Stolen or stale session (S) | P: only a digest stored, `Secure; HttpOnly; SameSite=Lax` `prod/sessionService.js:14`; every request re-checks status and versions `:30-32` | `tests/production-auth-flow.test.js` | No idle timeout, no "sign out everywhere" (F2) |
| Request forgery (T) | P: token plus exact Origin `prod/app.js:207-209`, `prod/sessionService.js:44` | `tests/production-auth-flow.test.js`, `tests/production-app.test.js` | None found |
| Script injection, framing (T, I) | P: CSP `'self'`, no framing, no objects `prod/app.js:196` | `tests/production-app.test.js` | No CSP violation reporting |
| Role escalation by a member (E) | P: owner only, recent sign-in, versioned change, last owner protected `prod/identityService.js`, `prod/authRoutes.js:41-44` | `tests/production-managed-members.test.js`, `tests/production-identity-service.test.js` | None found |
| Helper reaches CRM (E) | P: `prod/eventHelperRoutes.js:19`; database predicate `pers/migrations.js:4210` | `tests/production-event-helper-routes.test.js` | None found |
| Caller names another actor (R, S) | P: actor bound to trusted session `prod/sensitiveAuditService.js:57`; database refuses mismatch `pers/migrations.js:2016-2025` | `tests/production-crm-security.test.js` | None found |
| Audit altered (R, T) | P: append-only triggers, no direct write grant `pers/migrations.js:1987-2015` | `tests/integration/production-database-boundaries-postgres.test.js` | Database owner can remove triggers; no off-host copy |
| Double or changed receipt (T) | P: row locks and digest check `prod/fundraisingReceipts.js:261,355`; one counter update `:382`; unique index and frozen fields | `tests/integration/production-fundraising-receipts-postgres.test.js` | Hash is unkeyed; one person can do every step (F7) |
| False gift import (T, S) | P: owner or admin, control count and total, signed review, balances re-read under lock `prod/fundraisingImport.js`, `prod/fundraisingImportLedger.js` | `tests/integration/production-fundraising-import-postgres.test.js` | None found |
| False payment event (S, T) | P: provider disabled by default `prod/paymentService.js:34`; proof bound to terms `:56-57`; no public event route | `tests/production-payment-service.test.js` | Real webhook not built (section 5) |
| Harmful upload (T, E) | P: type signature `prod/crmDocumentService.js:21`; scan must be clean `:82-89`; download as attachment in a sandbox `prod/crmDocumentRoutes.js:43` | `tests/production-crm-documents-service.test.js`, `tests/production-crm-document-scanner.test.js` | Signature updates of the scanner are not checked by the application |
| Document bytes exposed or lost (I, D) | P: AES-256-GCM before upload `pers/objectStore.js:244-245`; holds and retention `pers/migrations.js:3154-3200` | `tests/integration/production-object-custody-postgres.test.js` | One key for all workspaces; key not bound to workspace or object in the cipher |
| Spreadsheet formula in export (T) | P: `prod/crmReportingService.js:146` | `tests/production-crm-export.test.js` | None found |
| Machine credential misuse (I) | P: signed, digest stored, 90-day life, cookies refused `prod/crmConnectionService.js:7-19`, `prod/crmConnectionRoutes.js:31-38`. C: rotate or revoke | `tests/production-crm-connection.test.js` | Successful reads leave no record (F6) |
| Mail to someone who opted out (I) | P: withdrawal and suppression decide eligibility `prod/marketingRepository.js:35-42` | `tests/production-marketing-campaigns.test.js`, `tests/integration/production-marketing-consent-postgres.test.js` | Consent stores no source, method or notice version |
| Oversized or repeated requests (D) | P: body limits and route limits `prod/app.js:105-114,243-247`; statement timeout `pers/pool.js:27` | `tests/production-app.test.js`, `tests/production-edge-hardening.test.js` | Counters are per process (known) |
| Places or limits used up by strangers (D) | P: a free event place waits for an emailed single-use link, stored as a hash and confirmed by a POST `prod/registration/registrationService.js`; holds end after 30 minutes `pers/eventRegistrationConfirmationMigrations.js`; unpaid checkouts leave a giving page's daily limit after an hour `pers/givingDailyLimitMigrations.js` | `tests/integration/production-event-registration-confirmation-postgres.test.js`, `tests/integration/production-online-giving-postgres.test.js` | Without email set up, free places are confirmed at once and only per-address, per-network and daily limits apply |
| Secret or personal data in logs (I) | P: fixed web log fields `prod/app.js:197-203`; web errors generic; worker logs and job rows keep identifiers only `prod/errorCause.js`, `prod/worker.js:31`; startup prints only the product's own configuration text | `tests/production-edge-hardening.test.js`, `tests/production-worker-error-redaction.test.js`, `tests/production-startup-redaction.test.js` | Bootstrap and migration commands still print error text to the operator |
| Work for a suspended workspace or module (E) | P: the worker lists active workspaces only `pers/migrations.js:421-425`, `prod/worker.js:212`, so a suspended workspace's jobs are not claimed. A suspended module's job is deferred without using an attempt `prod/worker.js:104-132`, `prod/jobRepository.js:162-173`; a disabled module's job fails and ends in the dead letters | `tests/production-jobs.test.js`, `tests/integration/production-job-defer-postgres.test.js` | The list is cached for 5 seconds, and the last list is used while a refresh fails `prod/worker.js:21-28`; the claim statement does not check workspace status |
| Data loss (D) | C: encrypted, checksummed, verified restore `pers/backupRestore.js:124-215`; 24-hour freshness check | `tests/integration/production-database-boundaries-postgres.test.js`, `tests/production-backup-rpo.test.js` | Web and worker hold backup key and storage key (F5) |
| Dependency or build tampering (T) | P: actions pinned by commit, read-only token, `npm audit` `.github/workflows/ci.yml:21` | None found that checks pinning | No secret scan or static analysis; database image uses a movable tag |

## 4. Gaps against published expectations

### 4.1 OWASP ASVS level 2, items that apply

Only topics with a gap or missing evidence are listed. Chapter names are used because numbering differs between versions.

| Topic | State | Evidence missing or work needed |
|---|---|---|
| Authentication: password change | Not met | No route to change a password (F2) |
| Authentication: breached passwords | Not met | No check against known leaked passwords |
| Authentication: factor throttling | Partly met | Per challenge only (F1) |
| Authentication: recovery | Partly met | Codes exist; a signed-in user cannot replace them (F2) |
| Authentication: event notice | Not met | No message after new factor, new sign-in or role change |
| Sessions: idle timeout | Not met | Fixed 8-hour life only |
| Sessions: view and end others | Not met | No route (F2) |
| Access control: sensitive actions | Partly met | Recent sign-in required; no second approver for receipts or refunds |
| Input: field allow-list | Met for contact verification | F3 fixed; no other field was reviewed for this row |
| Stored cryptography: key rotation | No evidence | Key IDs exist for objects; no tested rotation for session, MFA or backup keys |
| Logging: security events | Partly met | Rate-limit refusals absent; no account pseudonym or source (F4) |
| Logging: protected copy and alerts | No evidence | No off-host sink or alert rule in the repository |
| Configuration: least privilege | Partly met | Shared secret group (F5) |
| Files: scanner currency | No evidence | Record of signature updates |
| Verification | No evidence | Independent penetration test report |

### 4.2 Privacy

| Topic | Today | Missing |
|---|---|---|
| Consent | Granted, withdrawn or suppressed with a free-text reason (`prod/marketingRepository.js:79`) | Purpose, channel, source, method, notice version, evidence |
| Access request | Staff can read and export records | One reviewed export per person, with identity check and record of delivery |
| Erasure | Rows are archived, retired or merged; histories are append-only | Policy and tool to remove personal fields while keeping the financial record |
| Retention | Documents only (`pers/migrations.js:3154`) | Periods for contacts, notes, imports, audit, jobs and backups; a job that applies them |
| Copies | `party_events` holds normalized contact values (`prod/crmRepository.js:402`); merge records hold full party snapshots (`pers/migrations.js:2296-2297`) | Erasure must cover event history, merge snapshots, receipts and backups. Decide this **before** W04 is designed |
| Subprocessors | Render, AWS or Neon by configuration | Agreements, region evidence, breach contacts |

Which laws apply depends on where the charity and donors are; take legal advice.

### 4.3 Payment card scope

Hosted card entry keeps card numbers off this system, but does not remove PCI obligations. Each merchant still validates with
its acquirer. Which questionnaire applies depends on the integration (full redirect, embedded frame, or script fields) and
must be confirmed with the acquirer or a qualified assessor. Evidence to keep:

- A decision record that names the integration; prefer a full redirect.
- Proof that no route, log, note or import accepts card numbers. Today nothing refuses a card number typed in a note.
- Provider attestation, and a list of scripts on any page that leads to payment with a change-detection record.
- Named owners for provider keys, with rotation and access reviews.

## 5. Security requirements for the coming modules

Each item must have a failing test before its code. Milestones are from `docs/engineering/delivery-order.json`.

### W04 consent and privacy

1. A consent record without purpose, channel, source, method, time and notice version is refused.
2. Records are append-only; withdrawal wins over an older or undated import.
3. Import cannot turn "withdrawn" or "suppressed" into "granted".
4. Only a completed verification may set `verified_at`. The API already refuses it as input (F3 fixed).
5. An access request exports one person only and fails if a household member's private field appears.
6. Erasure is approved by a second person, honours holds, keeps receipt totals, and is replayed after a restore.
7. Every request step writes one audit fact without the exported data.

### W05 payments

1. The server chooses amount limits, currency, workspace, provider account and return URL. A client value for any of the last three is refused.
2. Signature is checked over raw bytes, with a time tolerance, before parsing or any database write.
3. The provider account in the event decides the workspace. An event from account A naming workspace B changes nothing.
4. The provider event ID is unique; 20 parallel copies create one posting.
5. Out-of-order refund, dispute and capture events reach the same final state.
6. The browser return page never marks a gift paid.
7. Amount, currency and account must equal the stored intent; a mismatch goes to review.
8. Test-mode events are refused in live mode, and the reverse.
9. A refund goes only to the original payment, needs owner or admin and recent sign-in, and cannot exceed the balance.
10. Changing a payout or provider account needs a fresh second factor and tells every owner.
11. An unknown outcome is held for reconciliation and never retried as a new charge.
12. Provider keys are absent from logs, browser bundles and the worker unless it needs them.
13. Card-like numbers in free-text fields of the giving flow are refused.

### W06 recurring

1. A schedule or attempt never counts as received money.
2. One charge per schedule and period, even with two workers or a replay.
3. Cancellation stops any charge not yet sent, and the race is tested.
4. Amount, date or method change needs the donor or an audited staff reason, and a notice to the donor.
5. Retries have a fixed limit and stop on hard declines.
6. Only provider tokens are stored, bound to workspace and donor.
7. Suspending a workspace or module has a written, tested effect on future charges.

### W07 donor portal

1. Donors use a separate session type and cookie. A donor session fails on every staff route, and the reverse.
2. The party comes from the session. A party ID in path, query or body is ignored or refused.
3. The database enforces the donor, not only the workspace. Removing the application check must still return no rows.
4. Linking a person to a party needs proof of the mailbox plus staff approval when more than one party matches.
5. `verified_at` values created before the F3 fix are not accepted as proof.
6. Sign-in links are single-use, short-lived, stored as digests, and consumed by POST so mail scanners cannot use them.
7. Known and unknown email addresses get the same reply and similar timing.
8. Changing email needs recent sign-in and tells the old address.
9. Receipts are fetched through the donor check; storage links are never exposed.
10. Internal notes, scores, ownership and other household members are absent from every response schema.
11. Merging parties ends sessions of both.

### W12 email delivery

1. Consent, suppression and address version are checked again when each message is sent.
2. One message per recipient and campaign after worker retry or lease loss.
3. The person who approves a campaign is not the person who drafted it, or the exception is recorded.
4. Unsubscribe links are signed, need no sign-in, act only on that address and purpose, and work by POST.
5. Bounce and complaint events are signed, replay-safe and bound to the workspace; a complaint suppresses at once.
6. Sending domains are proven by the workspace; SPF, DKIM and DMARC are checked before activation.
7. Header fields refuse line breaks; merged values are escaped; templates cannot run scripts.
8. Volume limits exist per workspace, with a stop switch that also stops queued messages.
9. Logs hold message and contact IDs, not addresses or bodies.

## 6. Findings from the code review

"Confirmed" means shown by the code path. F1 and F9 were also run against the real modules with in-memory fakes; no database or network.

| ID | Severity | State | Finding | Smallest fix | Test that fails today |
|---|---|---|---|---|---|
| F1 | Medium | Confirmed | `prod/mfaService.js:103-129`: code attempts reset with each challenge. With the password and about six addresses, an attacker gets 50 guesses per 5 minutes; about 4% success per day. Run: 200 wrong codes over 40 challenges were all evaluated, then a right one worked | Store failures per identity with a window; refuse with 429 | In `tests/production-mfa-service.test.js`: rotate challenges, expect a 429 before the 21st wrong code |
| F2 | Medium | Confirmed | `prod/authRoutes.js:20-132`: no route to change a password, replace recovery codes or end other sessions. A phished owner cannot remove the intruder | Three routes with password and factor proof, using `controlRepository.js:195,768` and `mfaService.js:135` | Two sessions; change password in one; expect the other refused |
| F3 | Low now, High with W07 | **Fixed** | Staff could declare any contact verified. `prod/crmRoutes.js:28-33` now refuses `verifiedAt`; `prod/crmRepository.js:400` still accepts it from server code, and marks stored earlier remain | Done | `tests/production-crm-fix-routes.test.js`: a client cannot declare a contact verified |
| F4 | Low | Confirmed | `prod/app.js:113`: limiter refusals are not logged; `:197-203` has no account pseudonym or source. `:244`: anyone can use up a known account's sign-in allowance | Log refusals once per window with a keyed account hash; alert | 11 sign-ins for one account; expect one `RATE_LIMITED` line |
| F5 | Low | Confirmed; needs another breach first | `render.yaml:87,106` and `prod/runtimeConfig.js:96-101`: web and worker both receive session, MFA, document, backup and storage secrets | Split secret groups; require per role only what it uses | Worker config without `SESSION_SECRET` should load |
| F6 | Low | Confirmed | `prod/crmConnectionRoutes.js:31-38`: successful machine reads leave no record, so use of a stolen credential is invisible | Record last use and a daily count | Read once; expect a usage fact |
| F7 | Low | Design decision | One staff member can record a gift and issue its receipt (`prod/fundraisingReceiptRoutes.js:88-93`); the snapshot hash is unkeyed (`prod/fundraisingReceipts.js:64`) | Optional second approver above an amount; keyed hash or off-host digest | Same actor records and issues above the limit; expect refusal |
| F8 | Low | **Fixed** | The worker kept raw error text, which can include a rejected value. Logs and job rows now keep identifiers only: `prod/errorCause.js`, `prod/worker.js:31` | Done | `tests/production-worker-error-redaction.test.js` |
| F9 | Low | Confirmed | `prod/authRoutes.js:28,30` always picks the oldest membership. If that workspace is suspended the person cannot enter any other. Run: session issued for the suspended one | Pick the first membership whose workspace is active | Suspended first, active second; expect the active one |

Suggested order for the open findings: F1, F2 before W07; the erasure decision (4.2) before W04; F4 and F5 before live payment keys; then F6, F9.
F7 is a product decision.

## 7. Limits of this review

- Suites were not run. Hosted settings (Render, AWS, Neon, DNS, ClamAV) were not inspected.
- SQL trigger bodies of modules already reviewed elsewhere were not all re-read. Review this document when W04, W05 or W07 is designed, or when a trust boundary changes.
