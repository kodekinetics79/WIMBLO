# Online giving, first slice

Status: written 2026-12-27. The owner chose Stripe Connect and asked for other popular connectors and custom connectivity too.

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
- Staff queue: pick or create the donor, record the gift with `createGift` keyed `online:<session id>`, which only the server may use. The gift is dated when the provider took the money. The donation is checked before the gift is created, not inside that transaction, so a refund arriving between the two leaves a recorded gift under review.
- A provider refund or dispute flags the donation for review. It never changes a gift.
- Off unless configured. Live keys are refused.

## Not in this slice

Recurring gifts, automatic posting, receipts on payment, settlement and fees, donor accounts, custom page design.

## Before live keys

Threat-model items F5 (web and worker share every secret) and F6 (machine reads leave no record). Erasure and retention for unconfirmed donors' names and emails. The owner's go-ahead.

## Reuse

From `server/hostedGiving.js`, the ideas only: signature check on a bounded raw body, event de-duplication, session identity checks, checkout URL host check, idempotency key with an "outcome unknown" state.

## Migration

94, because the planner requires consecutive numbers. The grant spending and volunteer qualifications branches also add migrations, so whichever merges later renumbers.

## Connectors

Decided: Stripe Connect (standard accounts, direct charges). Money goes to the charity's own account, and no charity secret is stored. One shared account for several charities would pool their money and is not allowed.

Every provider is one small module with the same three functions, and all of them feed the same online-donation record and staff queue:

- `createCheckout`: returns the provider session ID and the URL to send the supporter to.
- `verifyEvent`: checks the signature on the raw body and returns the event ID, type, account and session.
- `readPayment`: re-reads the money from the provider before it is stored as received.

Order:

1. **Stripe Connect** (slice 1).
2. **PayPal.** Paying into a charity's own account needs PayPal's partner approval, which the owner applies for.
3. **Custom connection.** Any other gateway, form tool or website sends a signed donation into the same queue, using the existing per-workspace machine credential. It is recorded as reported by that system, not as money Wimblo checked.

Later, only if a customer asks: other gateways as further modules. Accounting and email-marketing connectors are separate roadmap packages.
