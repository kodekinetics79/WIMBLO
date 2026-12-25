# W02 gift and pledge import — local verification, 25 December 2026

Tested code: `248f769`, which merges the W02 branch (`efb977c`) with the platform reliability and account security branches on main `3155d85`. Prerequisite W01 is local-verified. Later commits on this branch add documents only. This record covers a local candidate. It is not evidence of deployment, production use or customer acceptance.

## Acceptance

| Requirement | Proof on PostgreSQL 17.10 |
|---|---|
| Map donors, campaigns and designations with exact cents, currency and allocations | A mixed batch of attribution, splits and fiscal years keeps every summary grouping equal to the ledger. |
| Reconcile counts and totals | The donor summary and fiscal-year report agree after a gift is reassigned into the previous year. |
| Refuse duplicate, invalid or ambiguous records | A campaign renamed after review refuses the commit until the file is reviewed again. Likely duplicate gifts are shown as a warning before approval; they are not blocked. |
| Preserve correction history | Correcting an amount and date leaves the import facts intact and moves the current facts and report. Void and refund are refused while a receipt is issued. |
| Historical pledges and closed campaigns | Closed campaigns accept historical gifts and pledges. Migration 77 repairs the pledge gift guard, the allocation balance scope and historical source reuse. |

## Checks (Node 24.15)

| Check | Result |
|---|---|
| Production build | passed |
| Unit suite and restart test | 4,138/4,138 and 1/1 |
| PostgreSQL boundary suite | 798/798 |
| Foundation, PostgreSQL and verification suites | passed |
| Gift import browser journey, desktop and mobile | passed |
| Full browser suite | 52 of 54; the two failures are outside W02 |

The two failures were volunteer hours and event helpers, during a run on a heavily loaded machine (load average about 30). Each passed when run alone on the same code. In volunteer hours, the accessibility check could not read text contrast because another element overlapped the dialog, which suggests it ran too early. The hosted browser job must pass before merge.

## Limits

- KK-EQ100 is named in earlier W02 notes but defined nowhere in this repository, so it was not assessed.
- A mistyped pledge reference creates a second pledge; cancel the extra one.
- A voided or refunded gift with an unbalanced split has no repair in the application.
- Receipt numbering under load and reports in non-UTC session time zones were not tested.
- No real customer data, live provider or deployment was used.
