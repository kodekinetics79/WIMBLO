# Accounting export (roadmap B2), design

Status: implemented on `feat/accounting-export-20261228`, schema version 96. Not deployed.

## Problem

Charities type every gift into their accounting system a second time. Exports that only list "gifts since last time"
miss later refunds, voids and corrections, or silently change records that were already imported.

## Goal

An owner or admin gives each fund an account code and downloads a CSV of balanced journal lines that any accounting
package can import. Each posted gift is sent once. Later changes are sent as new entries. An earlier file can be
downloaded again, byte for byte. Who created and downloaded each file is recorded.

Not in scope: an accounting-system API, fees or bank reconciliation, multiple currencies per workspace, pledges as
receivables, grants.

## Decisions

1. **Difference against what was sent.** Sent entries are stored per gift, fund and gift date. Pending work is the
   difference between their sum and the current posted allocations. There is no "exported" flag on a gift, so a
   change made by any path (refund, void, correction, fund change, restore) is picked up without that path knowing
   about the export.
2. **Reverse and repost, never edit.** A change produces a `reversal` of what was sent, on the account codes it was
   sent with, then an `adjustment` with the current figures. Batches and entries are append-only in the database.
3. **The stored CSV is the file.** Each batch keeps its exact text and SHA-256, so a later download cannot differ
   when fund names, codes or the CSV writer change.
4. **The fund mapping is the fund's existing account code** (`fundraising_designations.account_code`). No second
   mapping table. The deposit account is typed on each export and prefilled from the last one.
5. **In-kind gifts are never exported.** They are not money received, and their accounting treatment differs by
   organization.
6. **A gift refunded or voided before its first export is never sent.** A partly refunded one is sent at the
   remaining amount. The accounting system never saw the original, so there is nothing to reverse.
7. **Start date.** "Gifts dated from" only holds back gifts that have never been exported, so history entered in the
   accounting system by hand is not doubled. Changes to exported gifts are always sent.
8. **Entry date.** A first entry uses the gift date. A later one uses the date of the latest financial change: the
   refund's effective date, or the day a void or correction was recorded in the workspace time zone. Old accounting
   periods are therefore not reopened.
9. **Access.** Owner and admin only, with the export capability for `core` and `fundraising`. The capability stays
   available on a suspended pack so an organization can always take its books out.
10. **Concurrency.** A per-tenant advisory lock serializes exports, so two people cannot send the same gift.
11. **Size.** At most 5,000 entries (10,000 lines) per file, cut between gifts. The screen says what is left.

## Data

Migration 96 adds `accounting_export_batches` and `accounting_export_entries`: forced row-level security, composite
tenant foreign keys, the merge write gate and append-only triggers. Events `accounting_export.created` and
`accounting_export.downloaded` go to `fundraising_events` and from there to the sensitive audit.

Money is integer cents throughout; the CSV writes two decimal places. Cells go through `csvFromRows`, the existing
spreadsheet formula guard.

## API

- `GET /api/fundraising/accounting-export?fromDate=YYYY-MM-DD|none`
- `POST /api/fundraising/accounting-export` with `cashAccountCode` and optional `fromDate`
- `POST /api/fundraising/accounting-export/:batchId/download`

## Release order

Migration versions are contiguous. 95 belongs to recurring gifts (`feat/recurring-gifts-20261227`), so this branch
contains that branch and is merged after it.
