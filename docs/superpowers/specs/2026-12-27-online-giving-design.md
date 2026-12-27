# Online giving, first slice

Status: written 2026-12-27. One decision is open (how charities are paid). Everything else is the builder's call unless the owner says otherwise.

## Intent

A supporter can give to a charity from a public page, pay on the provider's hosted checkout, and the charity records the gift on the right person. Wimblo never sees card details.

## What exists

Payment status, refunds after posting and offline payments are built. Missing: a public page, hosted checkout and signed provider events (`delivery-order.json` W05 acceptance; `b1-w05-w11-design-2026-12-25.md` left them out).

## Approaches

1. **Separate online-donation record, staff record the gift (chosen).** The public request and the webhook store verified facts only. An owner or admin picks or creates the donor and records the gift. No actor guard changes.
2. **Reuse `payment_intents`.** Rejected: it needs a known party and a signed-in owner or admin on every write.
3. **System actor so the webhook posts the gift itself.** Rejected: weakens the actor guards, and matching donors by email is unsafe with shared addresses.

## Slice 1

- Test mode only. One-time gifts. Two-decimal base currency. Stripe Checkout by redirect; no Stripe.js, so the content security policy is unchanged.
- Tables: `giving_pages` (public slug, title, designation, minimum and maximum, open or closed), `online_donations` (donor name and email, amount, currency, provider session ID, no party yet), `online_donation_events` (append only, provider event ID and body digest).
- Public: `GET /give/:slug`; `POST /api/give/:slug/checkout` (Origin must be the app origin, rate limited, daily cap per page enforced in the database); `POST /api/give/webhook` (raw body, signature checked, mounted before the JSON parser).
- Slug lookup: one SECURITY DEFINER function returning tenant ID, title, currency and limits, only for an open page in an active workspace with the modules on. An unknown slug and a closed page answer the same.
- Before storing money as received: re-read the session and its charge from the provider and compare amount, currency, mode, metadata and livemode. A failure answers 5xx so the provider retries.
- Staff queue: pick or create the donor, record the gift with `createGift` keyed `online:<session id>`, linked in the same transaction.
- A provider refund or dispute flags the donation for review. It never changes a gift.
- Off unless configured. Live keys are refused.

## Not in this slice

Recurring gifts, automatic posting, receipts on payment, settlement and fees, donor accounts, custom page design.

## Before live keys

Threat-model items F5 (web and worker share every secret) and F6 (machine reads leave no record). Erasure and retention for unconfirmed donors' names and emails. The owner's go-ahead.

## Reuse

From `server/hostedGiving.js`, the ideas only: signature check on a bounded raw body, event de-duplication, session identity checks, checkout URL host check, idempotency key with an "outcome unknown" state.

## Migration

Next free number at merge time. 94 is held by grant spending, and the volunteer qualifications branch also adds a migration.

## Open decision

How each charity is paid: Stripe Connect (recommended: money goes to the charity's own account and no charity secret is stored) or each charity's own keys (Wimblo stores secrets and each charity sets up a webhook). One shared account for several charities would pool their money and is not acceptable for live use.
