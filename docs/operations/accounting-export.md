# Accounting export

Fundraising > Accounting export. Owners and admins only. It creates a CSV file of journal entries for your accounting
package. The file does not connect to or write into that package; [QuickBooks Online](quickbooks.md) can be connected to
receive the same entries directly.

## Before the first export

1. In Fundraising > Designations, give every fund an account code (the income account in your chart of accounts).
   The export refuses, naming the funds, until every fund with money to send has one.
2. Enter the deposit account code (bank or undeposited funds).
3. If earlier gifts are already in your books, set "dated from" to the first date you have **not** entered. Both
   values are remembered from the last file.

## The file

Columns: Batch, Journal no, Date, Account, Debit, Credit, Currency, Description, Reference, Entry type, Payment
method, Gift date, Fund, Gift ID. Every journal number is two lines that balance.

| Entry type | Meaning | Debit | Credit |
| --- | --- | --- | --- |
| gift | A gift sent for the first time | deposit account | fund |
| reversal | Takes back exactly what an earlier file sent | fund | deposit account |
| adjustment | The current figures of a gift sent before | deposit account | fund |

Reference is the gift's external reference when it has one, otherwise the gift ID. Import each file once; the batch
and journal numbers identify duplicates.

## What goes out

- Posted money gifts, one entry per fund.
- After a refund, void, correction or fund change, the next file carries a reversal and, if money remains, an
  adjustment. Earlier files never change.
- A gift refunded or voided before it was ever exported is not sent. A partly refunded one is sent at the remaining
  amount.
- In-kind gifts are never sent. Record them in your accounts by hand.
- Later changes to a gift that was sent to [QuickBooks](quickbooks.md) follow it there and are left out of the file.
  After a disconnect the file includes them, with "changes a gift sent to QuickBooks" in the description.
- Changing a fund's account code or name, a payment method or a reference does not resend entries. Move balances
  inside your accounting package.

## Downloading again

"Download again" returns the stored file, identical to the first one. Every creation and download is recorded with
the person and time in the fundraising history and the sensitive audit.

## Limits

- One currency per workspace, two decimal places.
- At most 5,000 entries per file. Create another file for the rest; the screen shows how many remain.
- Payment processor fees are not included: gifts are exported at the gift amount.

## Release

Needs migration 96, which follows migration 95 (recurring gifts). Both accounting export tables are append-only and
are included in tenant backup and restore.
