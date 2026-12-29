# Campaign email, first version

Status: written 2026-12-28. Needs schema 98, which follows 97 (households).

## Intent

Staff write an email, choose who gets it (including by giving), see who will not get it and why, and send it once. Every message has a working unsubscribe link.

## What already existed

Audiences, plain-text templates with approval, campaigns whose approval freezes the recipient list, a local test run that sends nothing, Marketing suppress and release, the contact permission check, and Postmark sending for invitations, password resets and receipts. This version adds only the missing parts.

## Decisions

- **Giving filter.** An audience may have one: *gave* at least an amount, optionally since a date, or *lapsed*: gave at least an amount before a date and nothing since. It counts posted money gifts in the base currency across merged records. Fees and in-kind gifts are left out. It needs Fundraising. One database function answers for the preview, the approval guard and the test-run guard.
- **Who will not get it.** The audience preview and the approved campaign both list people who are left out, with a reason and without their address.
- **A campaign is sent once.** `marketing_sends` allows one row per campaign, whatever its version. A second mailing needs a new campaign.
- **No background job.** Starting records the send. The browser then asks for one batch at a time (at most 25 messages or 20 seconds). Closing the page stops the work; anyone with access can continue it.
- **One message, one transaction, one permission check.** Under the tenant's write gate the server picks the next person, runs `checkContactPermissions` for that one contact, and either records why the person was skipped or records an attempt. It commits, then calls the provider at once with the address the check returned. The outcome is a second, short transaction.
- **No double sending.** The attempt is on disk before the provider is called, and an attempt is never started again unless the provider clearly said no, with its own error code. A crash, a timeout or an unclear answer stays *not confirmed* and is never retried: one missing email is better than two.
- **One address, one message.** Needs no check: an email address belongs to one record in a workspace (existing unique rule).
- **Stops on trouble.** The batch ends after a clear refusal of the message or an unclear answer. A suppressed or bounced address (Postmark 406) is final for that person and does not stop the batch.
- **Separate stream.** Messages go through a Postmark broadcast stream named by the operator. The transactional stream `outbound` is refused at start-up.
- **Off by default.** Without `CAMPAIGN_EMAIL_DELIVERY=email` nothing can be started or continued.
- **Unsubscribe.** The link holds the workspace ID and 32 random bytes. Only the SHA-256 is stored. Opening the page changes nothing, because mail scanners open links. The button, and one-click unsubscribe from the mail program (RFC 8058), record a *no* on the contact and on the record that has the address now, if it moved and that record had said yes. It works when Marketing or delivery is off, and after the sender has left. The database accepts such a row only when the transaction holds the link's secret. The permission history names the recipient, not a member of staff.
- **Access.** Owners and administrators start and continue a send. Staff can read. This is Marketing's existing rule.

## The remaining window

The permission check is true until its transaction ends. The provider call comes after the commit, because holding the tenant's write gate during a network call would stop all other work in the workspace. So an opt-out recorded between the commit and the provider's acceptance does not stop that one message. The window is one message wide and at most the 10-second provider timeout, normally well under a second. Every later message sees the opt-out.

## Failure cases

| Case | What happens |
| --- | --- |
| Start is sent twice | The same request returns the same answer. A new request is refused: already sent. |
| Two browsers continue at once | The write gate gives each a different person. |
| Server stops after the attempt is recorded | The message shows as not confirmed and is not retried. |
| Outcome cannot be saved | The same. A log line with IDs only is written. |
| Opt-out, hold or address change after approval | The person is skipped with that reason. |
| Unsubscribe link used twice, or after a new yes | The second use does nothing, or records a new no. |

## Left out

HTML and images, scheduling, open and click tracking, bounce webhooks, sending to a test address, and postal or text messages.
