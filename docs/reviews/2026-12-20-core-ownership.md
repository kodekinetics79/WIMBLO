# Core CRM and Sales ownership · 20 December 2026

**Local architecture decision.** Keep the current tenant entitlements. Section 4.1 of the [product specification](../superpowers/specs/2026-11-11-wimblo-modular-saas-design.md#41-universal-core) describes the shared data model and CRM capabilities. Where it lists commercial features that also appear in section 4.2, the optional pack controls availability. Every tenant can use Core without buying Sales. Existing migrations and the provisioned default pipeline establish storage only. They grant no Sales actions.

| Work | Responsibility | Acceptance boundary |
| --- | --- | --- |
| People, organizations, contacts, typed relationships, duplicates, documents, general assignments, activities, notes, tasks and timelines | Core owns shared records and tools. | Keep the same party identity across modules. A link to a commercial record never authorizes the underlying record. |
| Leads, opportunities, conversion, stages, pipeline configuration, ownership of commercial records and forecasts | Sales owns the workflow, even on routes under `/api/crm`. | Require Sales permission for the action and the appropriate user role. Shared subject routes must apply the subject's entitlement. Do not include Sales data in Core-only reports or exports. |
| Product and service catalog, quotes, proposals and commercial commitments | Sales owns catalog entries, price and currency terms, quote versions, acceptance and commercial status. | A Core document or note can support a workflow. It cannot constitute an accepted commercial commitment by itself. |
| Non-card transactions, commitments and settlement | The originating pack records the event. Fundraising owns gifts and pledges. Grants owns awards. Sales owns commercial commitments. Payments owns provider events, refunds and reconciliation. | Retain references to the same party. Reconcile transactions once. An accepted proposal, pledge or award cannot establish receipt of funds. Never collect card data through Core. |

## Enforcement and gaps

- [Catalog](../../server/production/moduleService.js) lists Sales as dependent on Core. [Workspace navigation](../../src/production/CrmWorkspace.jsx) selects Sales by read permission. [CRM routes](../../server/production/crmRoutes.js) delegate to the [service](../../server/production/crmService.js), which checks Sales for pipelines, leads, opportunities and related subject operations.
- [Provisioning](../../server/production/tenantProvisioning.js) enables Core and creates a default pipeline independently. [Reporting](../../server/production/crmReportingService.js) maps leads and opportunities to Sales. The [report builder](../../src/production/ReportsWorkspace.jsx) defaults to parties without Sales.
- The [local Sales follow-up](2026-12-20-sales-local-review.md) adds default pipeline settings, lead entry, stage history, weighted forecasts, catalog pricing and versioned internal quote drafts. Customer acceptance and commitments remain open in Sales. Any future shared transaction ledger needs a separate design and approval. Core remains independent of the Sales entitlement.

## Work reports after independent review

Reports and dashboards check the subject before counting or limiting task and activity rows. Access to Sales work depends on the relevant Sales capability. A Manager’s delegated CSV always excludes Sales work. Scheduled jobs store the scope they prepared. Reading a mixed result or an older result with unknown coverage requires enabled Sales. A party-only result retains its original scope after reactivation. See [the review record](2026-12-20-core-senior-review.md).

## Local verification at the ownership checkpoint

The local worktree based on `ee33f5c` passed 108 focused checks with zero skips. This covers catalog admission, CRM service and HTTP behavior, relationship isolation, work, navigation and reports. Browser proof of each optional commercial workflow remains a separate gate.

```sh
node --test tests/production-capability-admission.test.js tests/production-crm-{sales,sales-http,fix-sales,relationship-isolation,fix-work,ui,security,reporting}.test.js tests/production-reports-datasets-ui.test.js
```
