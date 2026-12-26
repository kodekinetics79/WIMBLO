# W03 plan and parallel build lanes

Date: 2026-12-25. Base: `main` at `c90eb9f`.

## Why more than one lane is open

On 2026-12-25 the owner asked to "start building each module complete" with "parallel" development of several modules. `delivery-order.md` defaults to one active milestone and allows parallel slices only inside it. The lanes below are therefore an exception, made on the owner's instruction and recorded in `delivery-order.md`.

W03 is the only active milestone. The other lanes belong to later milestones that stay `planned` in the ledger: report access (R1) is part of W14, campaign results (A1) part of W12, paged volunteer lists part of W10. Finishing one of these slices does not start, complete or unblock its milestone, and does not replace that milestone's own acceptance.

## Rules for every lane

1. One branch changes the database structure at a time. W03 holds that place now (migrations 78 to 80).
2. Each file has one owner. `scripts/product-e2e.mjs` is the exception: each lane adds one flag, and the merge joins them.
3. Failing test first. Money is exact integer minor units. Every query is limited to its tenant.
4. The builder does not review its own work. Money, access and tenant changes get an independent review before merge.
5. All four GitHub jobs pass before merge. Nothing is deployed, no live provider is switched on, and no real data is used.

## Open lanes

| Lane | Branch | Design | Structure change | Done when |
|---|---|---|---|---|
| Receipts, yearly statements, PDF files (W03) | `feat/w03-receipts-reports` | `designs/w03-w04-design-2026-12-25.md` | Yes | W03 acceptance in the ledger is proved |
| Record links, then the one-page person view | `feat/record-links` | `designs/merge-and-person-page-design-2026-12-25.md` | No | A link opens the exact record, and access is still checked by the server |
| Organization type and own wording | `feat/organization-wording` | `product-roadmap-2026-12-25.md` | No | Words change by type; modules and access do not |
| Paged volunteer lists | `feat/volunteer-bounded-lists` | `designs/w08-w09-w10-w13-design-2026-12-25.md` | No | No volunteer list loads without a limit |
| Report access rules (R1) | `feat/report-dataset-access` | `designs/w14-w12-c3-design-2026-12-25.md` | No | Every report path passes one access check |
| Campaign results after a test run (A1) | `feat/campaign-results` | `designs/w14-w12-c3-design-2026-12-25.md` | No | Totals are right by currency; figures the reader may not see say "Unavailable" |

### Deployment readiness lanes

Added on 2026-12-25 after the owner asked to remove hard-coded data, wire the modules together and make the app ready to deploy. These are not a milestone and do not complete W15. None changes the database structure. Being ready to deploy is not permission to deploy.

| Lane | Branch | Design | Structure change | Done when |
|---|---|---|---|---|
| Safe start-up and settings | `feat/deploy-readiness` | None; findings listed in the pull request | No | A wrong setting stops start-up, and no fixed currency or locale ships |
| Turn modules on and off | `feat/module-settings` | Existing module routes | No | An owner can enable and pause a module on screen, and other roles are refused by the server |
| Safe uploads | `feat/upload-safety` | `designs/operations-design-2026-12-25.md`, S1 | No | Uploads show as available only while the scanner answers, and nothing is stored before it is scanned |
| Invitation link, then password reset by the operator | `feat/invitation-link`, `feat/password-reset` | Same, I1 and P1 | No | Links are shown once, work once, expire and are audited |
| Daily workspace backup and restore drill | `feat/workspace-backups` | Same, B1 and B2 | No | A backup is written, a failure is visible and a restore is proved. Starts after W03 merges |

Admin invitations, lost sign-in codes and a paid scanner wait for the owner's decision.

## What follows

1. After R1: reports for events and volunteers (R2), membership and service (R3), payments and marketing (R4), side by side. Then the four cross-module reports (R5).
2. After W03, structure changes run in this order: the order in `product-roadmap-2026-12-25.md`, starting with person merge (C1) and consent (W04). One addition: **manual payment recording** comes directly after payment status and refunds (W05-A). Sales offers and invoices (B1) stay after W05 and W11.
3. Slices with no structure change run beside those as soon as what they depend on is merged.

## Decisions on the two new designs

| Point | Decision | Cost if wrong |
|---|---|---|
| Production cannot record any payment today | Add manual recording of cash, cheque and transfer after W05-A. It has its own origin, received date, method and reference, and is never shown as a provider payment | One extra slice |
| Membership due dates and overdue tasks had no owner | They belong to W09, as the roadmap says | W09 grows by one slice |
| Inactive or deceased payer | Allowed for payment links, as roadmap decision 16 says. Merged and import-retired people are refused | Small guard change |
| Unpaid event guests | They keep their seat and can check in, with a warning | A workspace setting later |
| One organization paying for a person | Not supported in the first version | New link rule later |
| Issue, void and credit invoices; confirm gift refunds | Owner and admin only | Role list change |
| Invoice wording | "Not a tax invoice" until the owner supplies tax rules | Text change |
| Days in reports | UTC, and labelled so, until one change moves every report to the workspace time zone | One later slice |
| Service reports | Never show the person, even to owners | Column added later |

Tax rules, receipt wording by country, live providers, retention periods and deployment stay with the owner.
