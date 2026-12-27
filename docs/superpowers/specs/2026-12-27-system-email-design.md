# System email, first slice: owner invitations

## Why
Wimblo sends no email, so an owner copies each invitation link by hand and holds its token (see "Owner invitation links" in the operations runbook). Online giving and receipts will need email too.

## Scope
Email the existing invitation when `INVITATION_DELIVERY=email`. Off by default. Nothing else is sent. No migration.

Not in this slice: self-service password reset, receipts, a send queue or retries, bounce handling, HTML or branded templates, sender names per organisation.

## Approaches
| Approach | Trade-off |
|---|---|
| Postmark HTTP API with `fetch` (**chosen**) | No new dependency; one request; a provider account is needed. |
| SMTP with a mail library | Works with any provider, but adds a dependency and more settings. |
| Provider SDK | Adds a dependency for one request. |

## Decisions
- The message is plain text and holds no organisation or person's name, so an owner cannot use it to send their own wording to strangers.
- Open and click tracking are off, so the link is not rewritten through the provider's redirector. Postmark still stores the message, link included.
- The send stops after 10 seconds. It counts as sent only for a successful response with `ErrorCode` 0. A failure logs only the HTTP status and Postmark's numeric error code, because other provider detail could repeat the token.
- At most 3 invitations to an address and 50 per workspace in 24 hours, counted from the stored invitations: the existing rate limit is in memory and would allow hundreds of emails an hour from a shared sender.
- No automatic retry: the invitation stays pending and the owner revokes and creates it again.

## Turning it on (operator, needs explicit authorization)
Open a Postmark account (paid), verify the sender domain (SPF and DKIM), then set `POSTMARK_SERVER_TOKEN`, `MAIL_FROM` and `INVITATION_DELIVERY=email`. Invited addresses and links then go to a provider in the United States; confirm that fits the data-residency promise before switching it on.

## Unverified
No request has been made to Postmark: tests use a stand-in for `fetch`.

## Second slice: password reset by email

Scope: "Forgot password" on the sign-in page emails the existing reset link when `INVITATION_DELIVERY=email`. No migration.

| Approach | Trade-off |
|---|---|
| Reuse the invitation switch and the operator reset token (**chosen**) | No new setting or token type; email cannot be turned on for one and not the other. |
| A separate switch | Independent control, one more setting nobody has asked for. |
| A new self-service token | A second security path to maintain. |

- Only active accounts with two-step verification get a link, so a mailbox alone cannot take over an account.
- The reply is the same whether or not the account exists, and is sent before the lookup finishes.
- At most 3 per account in 24 hours, counted from the audit log inside the issuing transaction.
- A request cancels the earlier emailed link, never a working one an operator issued.
- Lookups run one at a time in the web process, at most 100 waiting, so a flood cannot take the connection signing in needs. The send is outside that queue.
- Known limit: the daily count has no index of its own on `control_audit`. Add one with a later migration when the table is large.
- Two-step verification is checked when the link is issued, not again at completion. A future lost-authenticator command must change the account's security version, which voids outstanding links.

## Third slice: emailing donation receipts

Scope: "Email to donor" on an issued receipt or annual receipt when `INVITATION_DELIVERY=email`. No migration; no statements.

| Approach | Trade-off |
|---|---|
| Attach the stored PDF to the existing transactional email (**chosen**) | No new public address or token; the file goes to the provider. |
| Email a link the donor opens | Needs a public download route and donor tokens, a new security surface. |
| Staff download and attach it themselves | Already possible; nothing is recorded. |

- Receipts are issued printed and hand-signed, so the PDF has a blank signature line. The email says the copy is not signed. Issuing by email as a signed channel is not part of this.
- The address is never typed. It is the donor's primary email, or their only one; the sender confirms it and the server refuses if the contact or its version has changed since, because an address can be edited in place.
- A merged donor is read at the surviving record. A donor marked do not contact, or with a record marked deceased, is not emailed; the screen says which. Treating a receipt like any other contact is the cautious choice: staff can still download and post it.
- A send counts as failed only when the provider clearly refused it. A timeout or unreadable reply is recorded as `document.email_unconfirmed` and the sender is told it may have gone out.
- Sending needs the same people as downloading, plus fundraising write access, so a suspended pack cannot send.
- At most 3 per receipt in 24 hours, counted from `fundraising_events` under a lock. The attempt is recorded before the send, so failed attempts count.
- History holds the contact ID, never the address.
- Known limits: a send whose outcome cannot be written shows only as requested; a party that is merely inactive is still emailed.
