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
   will not take (a closed period, say) can be entered there by hand and marked "I entered it by hand".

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

Each donor is linked to one QuickBooks customer and reused. A customer with the same name is used only when the two
email addresses do not differ; otherwise a second customer is made with part of the donor's ID after the name.

## Never twice

Every write carries an Intuit request ID, and before repeating a send Wimblo looks for the journal number with its
own note. Accounts are fixed at the first try. One send runs at a time. If a gift was sent to one company and you
connect another, later changes to it are marked for entry by hand.

**Deleting or editing a Wimblo entry inside QuickBooks is not detected.** Totals on this screen compare Wimblo with
what Wimblo sent; reconcile the accounts in QuickBooks against them.

## Connection and security

- Access and refresh tokens are encrypted with `QUICKBOOKS_TOKEN_KEY`, bound to the workspace and company.
- Intuit replaces the refresh token on use. It stops working after 100 days without use, and at most five years
  after consent; the screen then asks to connect again. Nothing sent is lost.
- Disconnect removes the tokens and asks Intuit to revoke them. It changes nothing in QuickBooks.
- Connecting, saving accounts, sending, retrying, marking and disconnecting are recorded in the fundraising history.

## Backup and restore

Archives carry the history and account choices but no tokens: a restored workspace is disconnected. Entries not
yet marked sent are looked up in QuickBooks before being sent again. **Entries first recorded after the backup are
unknown to the restored workspace and would be booked again.** Before sending after a restore, compare the
`W…` journals in QuickBooks with the history, and set "dated from" or remove the duplicates.

## Changing the token key

There is no re-encryption. After a change, each workspace must connect again.
