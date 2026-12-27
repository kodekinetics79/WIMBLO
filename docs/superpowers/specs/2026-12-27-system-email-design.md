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
