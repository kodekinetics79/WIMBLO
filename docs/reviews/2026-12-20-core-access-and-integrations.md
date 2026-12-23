# Core access and integrations • 20 December 2026

Local worktree `feat/core-merge-20261218` at base `ee33f5c`. The current edits have no published revision. Migrations 34 and 35 follow the local merge, report and customization migrations. Existing environments need an upgrade, role grants and verification before they can run this version.

## Access contract

| Capability | Who can use it | What was tested |
| --- | --- | --- |
| Invitations | Owner with recent MFA | Issue, review, revoke, expired or reused code, changed issuer authority, concurrent acceptance and ambiguous delivery |
| Enrollment | Invited email only | A new user must enroll in MFA before reading CRM data. An existing user proves password and recent MFA. Joining a second tenant preserves the active workspace until the user chooses to switch. |
| Team roster | Owner | Create, rename, edit, archive and restore an organization’s roster. Other tenants and inactive members are excluded. Roster membership confers no extra authority. |
| Member | Existing staff role | Existing operational rights remain in place. No Manager grants are inferred. |
| Manager | Owner assigns a profile to active staff | Organization-wide Core operations, optional title and two independent grants. Manual CSV covers Core records. Task and activity CSV exports for Managers exclude work linked to leads and opportunities. Reviewed bulk editing adds or removes tags or lists. Neither grant unlocks imports, scheduled delivery, workspace administration or optional modules. |
| Revocation | Owner | An access change increments the membership version and invalidates previous sessions for that workspace. Suspension or a role change removes Manager grants. |

The owner roster is bounded to 100 teams and 500 active non-owner members. The two grants define the current configurable catalog. A custom title is a display label. Owners can save up to 100 reusable Manager roles, including archived roles, using the same two grants. An assigned role is locked until detached. Newly provisioned owners use a separate acceptance flow and must enroll with MFA. See [the later verification record](2026-12-20-core-import-operations.md). Invitation codes expire after seven days. No delivery adapter is enabled by default. Tests inject a private recipient callback. When an acknowledgment is lost, check the pending invitation before taking further action.

## Read-only connection

An owner with recent MFA reviews an issue, rotation, revocation or notice change. The one-time credential expires in 90 days. The database stores its digest. Changing the application signing secret invalidates issued credentials. Rotate credentials and explicitly enable notices again when the receiver is ready.

Use `GET /api/v1/relationships` with a bearer credential, without a browser session cookie. Requests return only active relationships. A summary contains `partyId`, `partyType`, `displayName` and `status`. The default page size is 25 and the maximum is 100. Each continuation cursor is bound to the credential and tenant. There is no machine write endpoint. A credential with an expired, revoked, suspended or superseded authorization returns HTTP 401.

A tenant may enable a single local receiver. The database queues an event in the same transaction as the party summary change. Each signed notice contains only `tenantId`, `credentialId`, `eventId` and `partyId`. No name, email address or notes are sent. The receiver checks the timestamp, signature and exact fields. Repeated events receive the same acknowledgment without repeating the action. A receiver must retain its own deduplication record across restarts before use outside the disposable harness.

An owner can page through notices for the current credential in groups of 50, dispatch up to ten due notices and requeue a failed event. A missing acknowledgment leaves the same event due after one minute, then five minutes. After three failures, the owner must review and retry. A worker can run due deliveries when a notice service is injected. Standard startup has no external delivery adapter. Rotation and revocation cancel pending and failed deliveries. Tenant backup strips credential digests, disables the connection and cancels pending deliveries in the restore copy. Control-plane memberships, grants and teams require their own backup and recovery procedure.

## Local regression at the access checkpoint

The [independent review](2026-12-20-core-senior-review.md) records subsequent findings and schema 41 checks.

| Check | Result |
| --- | --- |
| `npm test` | 2,916 application tests and one serial restart passed |
| `npm run verify:postgres-boundaries` | 233 passed after the two fixture corrections below |
| `npm run verify:postgres-foundation` | 29 passed |
| `npm run verify:postgres` with the disposable local service | 47 passed including populated recovery |
| `npm run test:postgres` | 85 passed |
| `npm run test:e2e` | 16 passed, comprising 14 browser workflows and two guards |
| `npm run audit:a11y` | 62 synthetic screens, zero reported violations |
| Production build, bundle provenance, test discipline, capability admission and repository payload | Passed |
| `npm audit --audit-level=high` | Zero known vulnerabilities reported by the dependency audit |

A populated version 23 upgrade previously compared a hash of every membership column. Adding four columns changes that hash. The test now compares all original values and the four exact defaults so no permission appears at upgrade. The recovery fixture now provisions distinct control-plane rosters at source and target, verifies that the tenant export excludes both control tables, checks the destination roster survives unchanged and proves tenant SQL cannot read either control table. The full database suites passed after both corrections.

## Verification and release limits

The two-context browser journeys use the production web build, real sign-in and disposable PostgreSQL over local HTTPS at 1440 and 320 pixels. The invitation and notice receivers are in-process fixtures. The credential lifecycle test uses a separate client without browser cookies. A first run identified HTTP 503 for invalidated credentials. The corrected run confirmed HTTP 401 after expiry, rotation and revocation. The worker test confirms a failed scheduled report cannot prevent the local notice poll or the next ordinary job claim.

Focused HTTPS and PostgreSQL runs passed 10 invitation checks, 13 team checks and 12 connection checks. These overlap the integration suite. Owner controls and permission checks were also exercised with multiple screen widths. Automated accessibility checks do not certify conformance.

Before release, confirm actual mail delivery, first-owner provisioning, identity recovery procedures, external receiver behavior, secret rotation and the organization’s acceptance scenarios. Check hosted storage, scanning, restore and delivery against the deployed revision. Private recurring report preparation and protected import reversal have passed local checks. External distribution and a broader permission catalog remain open. Keep Sales on hold.
