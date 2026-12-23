# Wimblo module review and Core reporting • 2026-12-20

Local branch `feat/core-merge-20261218` based on main `ee33f5c50365b57c480ed1ec7c26b3ffee375acc`. No release decision or procurement acceptance is implied. Four of eleven modules are available in the production catalog. The seven remaining rows have separate local implementations or tests. Their integration is unverified. The requirements register contains 51 local rows, 30 partial and three requiring evidence.

## Progress in delivery order at the initial reporting review

The [later Core verification record](2026-12-20-core-import-operations.md) supersedes the Core action items below.

| Module | Catalog | Current evidence | Next work |
| --- | --- | --- | --- |
| Core CRM | Available | People, organizations, tasks, links, private documents, reports and mapped people imports. The local build adds reviewed duplicate merges and report dates and sorting. | Schedule report preparation. Add tags, fields, lists, bulk review, team administration, workspace settings and an audit viewer. Reconcile organization imports and reversal separately. |
| Sales | Available | Main supports leads, conversion, opportunities and the default pipeline. [Local Sales changes](2026-12-20-sales-local-review.md) add settings, stage history, weighted forecasts, products and internal quote drafts. | Verify commercial acceptance, additional pipelines and wider currency support within Sales. |
| Fundraising | Available | Gifts, pledges, campaigns, allocations, corrections, fiscal assignments and annual receipts are available. | Import and reconcile historical gifts. Add recognition, online and peer fundraising, and recurring gifts after payment settlement controls. |
| Grants | Available | Grant applications, awards, milestones, document references and gift links are available. | Verify private evidence upload and retrieval, reminder delivery, award amendments and restricted documents through the complete UI. |
| Events | Unavailable | Local rules, repository, service and tests exist on the Events branch. Production wiring is incomplete. | Finish registration, capacity, waiting lists, check-in, helper assignments, sponsorship and follow-up. Connect paid tickets only after reconciliation. |
| Volunteer | Unavailable | Local workspace, self-service screen, API, repository and test files are present in the shared checkout. | Integrate opportunities, shift reservations, hours, approvals and consent-aware reminders. |
| Marketing | Unavailable | Local workspace, routes, service, provider adapters and tests exist outside main. | Integrate consent, suppression, audience snapshots, approved templates, provider events and reporting. |
| Membership | Unavailable | Local plan and membership code includes UI, routes, persistence and shared integration tests. | Verify effective terms, renewal, cancellation, access history, member self-service and accounting for dues. |
| Service | Unavailable | Local case service code, workspace, routes and test files share the Membership worktree. | Integrate cases, queues, assignment, service deadlines, escalation and operational views. |
| Payments | Unavailable | Local payment repository, routes, service and workspace exist. Live payment processing remains unverified. | Establish hosted checkout, signed events, retries, refunds, disputes and payout reconciliation in a sandbox. |
| Intelligence | Unavailable | Local service, routes, repository and UI share the payments worktree. | Define tenant-approved, explainable priorities based on verified data. Require source records, freshness and explicit opt-in. |

## Core reporting verification

The old builder rejected saved definitions with dates and lacked date and sort controls. A failing browser run and focused UI and service regressions preceded the fix. Users can now set an inclusive date range and sort, reopen a saved definition from the keyboard, clear dates and export with the same definition. Changes invalidate in-flight and displayed previews. Calendar checks reject nonexistent days. The service now validates dataset and field names as strings belonging to the declared schema.

- Application suite via `npm test` passed 2,749 tests and one serial restart test. No skips.
- `node --test tests/production-*report*.test.js tests/core-evidence-contract.test.js tests/integration/production-*report*postgres.test.js` passed 145 tests including nine new PostgreSQL checks. This overlaps the application suite. The checks include leap dates, two database time zones, tenant and role boundaries, ordering and versioned updates.
- `npm run build` and `npm run check:bundle-provenance` passed. The expanded Core workflow in `tests/e2e/product.spec.mjs` passed at desktop and mobile after restoring the existing dashboard count label and keeping the period separate. It exercises reload, saved sorting, date range, export audit, CSV rows and narrow-screen reflow.
- Test discipline, four admission checks and the dependency audit passed. These checks do not cover live provider behavior, off-host recovery, customer acceptance or an independent security review.

## Decision at this checkpoint

Keep Core active. Schedule report preparation only after rechecking the report version and the current tenant, role and dataset permissions at execution. Require one result per scheduled occurrence across competing workers and a restart. Suppress revoked access. Keep delivery separate. Preserve the duplicate merge work on migration 31 and reconcile older migration conflicts before integrating other branches.
