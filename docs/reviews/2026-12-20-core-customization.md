# Core CRM · Record customization and directory review · 20 December 2026

The local candidate for `feat/core-merge-20261218` includes forward migration 33. Published migrations 1–30 and local migrations 31–32 retain their prior definitions. The existing Core policy applies to every route. No optional module was activated.

## Behavior and limits

- An owner or administrator can define up to 50 typed fields per workspace. Text, numeric, calendar date and boolean values are supported. Field definitions are immutable in this increment. Calculated fields and arbitrary expressions are excluded.
- An owner, administrator or staff member can edit an active relationship’s profile. Tags and list memberships are separate labels with up to 50 of each per record. The first save cannot be empty. Retained or inactive relationships stay read-only. Merge review blocks a record with a persisted profile to protect linked data.
- Readers can filter people and organizations by type, name, tag and list, and save private views. Saved filters belong to the user in the current organization. Removing a view archives it. A user may retain 50 active views.
- Owners and administrators can add or remove one tag or list membership on explicitly selected active records. A ten-minute review binds the operation to the user, membership, tenant, selection and versions. The API accepts up to 100 selected records. The UI limits selection to the current page. A changed record invalidates the review. Confirmation writes the selection and audit record in one transaction.
- The privacy-preserving activity summary retains counts and change type. It omits customer-entered values. Bulk confirmation does not provide an automatic undo function.

## Regressions addressed

The database-backed browser test switched between a person and an organization and detected two profile panels. Distinct React keys now separate profile and relationship-link components. The test requires exactly one current panel. A second browser context reads the saved values, receives no administrative actions and cannot open the owner’s private view.

## Local evidence

- The focused HTTPS and PostgreSQL integration run passed 13 checks. Two simultaneous confirmations produced one success and one conflict. An injected audit failure rolled back all changes. False, zero, leap dates, invalid types, cross-tenant selections, view ownership, inactive cases, stale writes and clear operations have regression coverage.
- Recovery tests include persisted field definitions, profile values and views. The earlier scheduled report restore proof is preserved.
- The owner and viewer browser journeys cover persisted numeric values, tags, list filters, private view reload, preview without writes, confirmation across two records and preservation of unrelated values. They use local disposable organizations at desktop and mobile widths.

The complete application suite passed 2,842 application tests plus one serial restart. PostgreSQL integration passed 191 checks. The foundation passed 29, recovery 47 and legacy PostgreSQL 85. The browser suite passed 13 checks, consisting of 11 journeys and two guards. Focused results overlap these totals. The local production build, bundle verification, test discipline, four admission checks, dependency audit and synthetic 62-screen accessibility audit passed.

## Follow-up boundaries

The [subsequent access and integration review](2026-12-20-core-access-and-integrations.md) records local verification for items 1–3. Item 4 remains open.

1. Keep the existing staff role as the compatibility baseline. Model a team as a group of memberships without automatic privilege elevation. Permission changes must invalidate affected sessions and previously approved actions. Verify the Manager and Member action matrix against the product owner's intended responsibilities before activation.
2. Reuse tenant-bound, single-use invitations. Verify the intended email and require fresh MFA for an existing identity before adding access. For a new identity, complete enrollment before opening the workspace. Exercise the local invitation workflow with a controlled test inbox and leave external email off.
3. Use separate revocable machine credentials with an explicit list of allowed actions. Test webhook delivery and idempotent replay against a local receiver, including disabled delivery, failure recovery and tenant isolation. Enabling live transport remains a separate decision.
4. Rehearse off-host recovery and record authorized customer acceptance at a deployed revision. Neither is part of a local run. Do not advance to Sales based on the number of checks alone.
