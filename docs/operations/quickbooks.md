# QuickBooks Online connection

Fundraising > Accounting export > QuickBooks Online. Owners and admins only. It sends what the accounting export
would write to a file, as journal entries, to one QuickBooks Online company. One direction: Wimblo to QuickBooks.
Nothing is read back into Wimblo except account names, the company name and currency.

**Sandbox only.** The server talks to `sandbox-quickbooks.api.intuit.com` and no other QuickBooks host. Real books
need a production app approved by Intuit and a code change; neither has been done, and nothing here has been tried
against a real Intuit account. It is tested with a stand-in server (`tests/helpers/fake-quickbooks.mjs`).

## Server setup

1. In the Intuit developer portal create an app with the accounting scope and take its **development** keys.
2. Add the redirect URI `<APP_ORIGIN>/quickbooks/callback`, exactly.
3. Set all three on the web service, or none:

| Variable | Value |
| --- | --- |
| `QUICKBOOKS_SANDBOX_CLIENT_ID` | Development client ID |
| `QUICKBOOKS_SANDBOX_CLIENT_SECRET` | Development client secret |
| `QUICKBOOKS_TOKEN_KEY` | A new 32-byte key (`openssl rand -hex 32`), different from every other key |

A partial or reused set stops the web from starting. Apply the database migrations first (`crm-quickbooks`). The
feature follows the "Accounting and reconciliation exports" function switch.

## Using it

1. **Connect.** Sign in to Intuit and allow the sandbox company. The answer works once, for ten minutes, for the
   person who started it. The company currency must be the workspace currency.
2. **Choose accounts.** A deposit account (bank or other current asset) and an income, liability or equity account
   for each fund with money to send. Accounts with the fund's account code or name are suggested. Set "dated from"
   to the day QuickBooks takes over, so earlier entries are not booked twice.
3. **Preview** shows what will be sent. **Send** records it in the same ledger as the export file and sends it a few
   entries at a time. There is no background sync: send again when there are new gifts.
4. **History** shows each entry. Fix the cause of a failure and choose "Retry failed entries". An entry QuickBooks
   will not take (a closed period, say) can be entered there by hand and marked "I entered it by hand". Entries left for
   a person stay in the history, just below the failed ones, however much is sent after them.

## What is booked

The same entries, with the same rules, as [the accounting export](accounting-export.md). Each is a journal entry
numbered `W<batch>-<entry>`, with `Wimblo <batch id>#<entry>` in its private note.

| Wimblo | Journal entry |
| --- | --- |
| Gift | Debit deposit account, credit the fund's account |
| Refund, void or correction of a sent gift | Reversal of what was sent, to the accounts it went to |
| What remains after a part refund or correction | New entry for the current figures |

- A gift goes to QuickBooks or into an export file, never both. Earlier export files can still be downloaded; the
  batch list marks the ones sent to QuickBooks, which must not be imported.
- In-kind gifts and processor fees are not sent.
- Entries are journal entries, not sales receipts, so QuickBooks sales-by-customer reports do not include them.

## Donors and customers

Each donor is linked to one QuickBooks customer and reused. An existing customer with the same name is used only when
both have an email address and the two are equal; otherwise a second customer is made with part of the donor's ID
after the name.

## Never twice

Every write carries an Intuit request ID, and before every send Wimblo looks for the journal number. With its own note
the entry is taken as sent; with a Wimblo note from another batch the entry stops and says so. Use one QuickBooks
company per workspace, since each workspace numbers its batches from 1. Accounts are fixed at the first try. One send
runs at a time.

A later change follows its original. A change to a gift that was exported as a file, or sent to another company, is
listed as an entry to make by hand. Changes to a gift sent to QuickBooks are left out of export files while QuickBooks
is connected (or waiting to be connected again). After a disconnect, including in a restored workspace, the export file
takes them: their description says "changes a gift sent to QuickBooks", the screen says so before the file is made, and
they are not sent to QuickBooks later. Book them there from the file.

Another company cannot be connected while entries are waiting or failed for the current one. "I entered it by hand"
is taken at once for an entry never tried or refused by QuickBooks; otherwise Wimblo first asks that company whether it
has the entry, and marks it as sent if it does.

If that company cannot be asked (it is gone, the connection cannot be made again, or the lookup keeps failing), the
screen offers "I checked QuickBooks, mark it anyway". Use it only after searching the journal entries for the number.
It is recorded in the fundraising history with the person's name, and the entry says Wimblo did not check.

Disconnecting does not stop a send that is already on its way. If an entry is marked by hand and QuickBooks then
accepts it, it shows as "In QuickBooks" with a warning to check for a second, hand-made entry, and the sender is told.

**Deleting or editing a Wimblo entry inside QuickBooks is not detected.** Totals on this screen compare Wimblo with
what Wimblo sent; reconcile the accounts in QuickBooks against them.

## Connection and security

- Access and refresh tokens are encrypted with `QUICKBOOKS_TOKEN_KEY`, bound to the workspace and company.
- Intuit replaces the refresh token on use. It stops working after 100 days without use, and at most five years
  after consent; the screen then asks to connect again. Nothing sent is lost.
- Disconnect removes the tokens and asks Intuit to revoke them. It changes nothing in QuickBooks.
- Connecting, saving accounts, sending, retrying, marking and disconnecting are recorded in the fundraising history.

## Backup and restore

Archives carry the history and account choices but no tokens: a restored workspace is disconnected. Entries are
looked up in QuickBooks before being sent. An entry whose journal number was already used after the backup stops
instead of being booked twice. **A gift recorded after the backup and sent under a number the restored workspace has
not reached is not detected until that number is reused, and a different entry order can put it under another
number.** Before sending after a restore, compare the `W…` journals in QuickBooks with the preview, and set "dated
from" or remove duplicates.

## Changing the token key

There is no re-encryption. After a change, each workspace must connect again.
