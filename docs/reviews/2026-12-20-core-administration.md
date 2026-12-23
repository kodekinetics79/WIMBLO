# Core CRM • Local administration and report preparation • 20 December 2026

## Scope and limits

This checkout is based on `ee33f5c50365b57c480ed1ec7c26b3ffee375acc`. Its unpublished changes include schema 31 for reviewed merges and schema 32 for scheduled reports. The local test harness creates synthetic accounts, empty organizations and loopback PostgreSQL databases. Real customer acceptance, hosted backup custody and provider operation remain separate.

## Work verified locally

- **Scheduled report preparation.** Owners and admins can request one UTC run of a saved report, cancel a pending request and open their own prepared result. An identical report, version, owner and due time reuses the original occurrence, including after cancellation. The worker checks current identity, membership, tenant, module and report version. Concurrent requests, a worker restart and cancellation races were exercised. No email or other external delivery occurs. Results are bounded to 1,000 rows and 10 MiB. Large result sets require review of the truncation indicator.
- **Recovery.** The populated restore test reopens an immutable ready result through the application service, verifies no early execution, prepares the restored pending request against changed data and proves a second run produces no repeat. Published migrations 1–30 and the earlier local migration 31 remain unchanged.
- **Audit viewer.** The owner and administrator view lists a restricted event summary. It exposes the event number, time, action and record type. It excludes submitted details and customer record IDs. Page cursors are bound to the reader and tenant. Membership changes use the control-plane audit history, which is separate from this activity list.
- **Workspace preferences.** The sidebar name, locale, default currency and time zone are versioned on the existing Core configuration. Conflicting edits retain the draft until deliberate reload. No legal name or historical currency changes occur. Calendar dates stay calendar dates and schedule inputs remain UTC. Report formatting uses the selected locale and time zone where appropriate.
- **Access administration.** Owners may change the existing admin, staff and viewer roles and suspend or reactivate non-owner memberships. Version checks prevent stale overwrites. Each change revokes the affected member’s sessions for this organization and retains the other organization’s sessions. Self-changes, owner transfers, global identity changes and invitations are excluded from this editor. First sign-in, enrollment and single-use recovery were exercised at desktop and mobile sizes.

## Evidence

The app suite passed 2,803 application tests and a separate serial restart check. The PostgreSQL integration run passed 176 checks, foundation 29, populated data and object-store recovery 47, legacy PostgreSQL 85. Additional focused tests overlap these counts. The schedule and member administration integration files passed 20 checks, including concurrent requests and two worker processes. Production build, bundle provenance, discipline checks and the four module-admission checks passed. The dependency audit reported zero known vulnerabilities.

The browser runner passed 11 checks outside the new administration flow and separately passed first sign-in, administration and the combined Core workflow on a final targeted rerun. Each of these real workflows exercised desktop and mobile. Two preflight/negative guards are not browser journeys. The 62-screen synthetic accessibility audit passed. A separate mid-scroll tablet contrast check was inconclusive and passed with the panel fully visible.

The database-backed browser tests cover stored report definitions and snapshots, cancellation, exports, restricted audit access, settings, conflict recovery, first sign-in and owner access changes. The bulk of the existing product-wide accessibility fixtures are synthetic and do not constitute a conformance certification.

## Remaining Core work

Later local rounds verified [custom fields, tags, lists, saved views and reviewed bulk actions](2026-12-20-core-customization.md), followed by [invitations, teams, permission profiles, credentials and notices](2026-12-20-core-access-and-integrations.md). Verify organization import, reconciliation and reversal separately. Record hosted provider, recovery and customer acceptance when authorized. No other module has been promoted.

## Operational review before release

Keep the slowest tenant under observation during a long scheduled report. A worker error leaves the request pending and a persistently failing oldest request can delay later work. Add a measured retry and operator recovery policy before hosted operation. Core administration checks membership state before changing access, but a concurrent tenant-wide lifecycle change after the final status check still needs a deployment-level concurrency test. After an interrupted membership update, reload current state before any repeat.
