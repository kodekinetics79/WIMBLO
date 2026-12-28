# Monthly gifts, first version

Status: written 2026-12-27, changed 2026-12-28 after review. Builds on `2026-12-27-online-giving-design.md`. Stripe test mode only. Checked against the types of the installed `stripe` 22.6.2 (API `2026-08-26.dahlia`), not against a real Stripe account.

## Intent

A supporter chooses once or every month on the public page and pays on Stripe Checkout, on the charity's own account. Every month that Stripe takes the money, one donation waits in the existing queue and staff record it as a gift of kind `recurring`. Staff see which monthly gifts are failing and can stop one. The supporter can stop their own.

## Decisions

- **Stripe runs the schedule.** Checkout in `subscription` mode makes the subscription. Wimblo has no billing job and never starts a charge.
- **One row for the promise, one donation for each charge.** `online_monthly_gifts` holds who promised what and its state. A charge is an ordinary `online_donations` row with `monthly_id` set and the Stripe invoice ID where a one-time gift has its session ID. The unique key on that ID, the event history, the queue, the review flag and the gift key `online:<id>` then work unchanged.
- **Off until the operator turns it on.** `GIVING_MONTHLY=on` is separate from the Stripe keys, because an endpoint without `invoice.paid` would let Stripe charge supporters and tell Wimblo nothing. When it is off the page offers no monthly choice and checkout refuses one. Webhooks, the staff list, stopping and `/manage` do not depend on it, so gifts that already run stay in hand.
- **Money comes in by invoice.** Every month has one, and an invoice has one donation (unique key). The first month is announced by `checkout.session.completed` and by `invoice.paid`; both lead to the same invoice, so it counts once, and it is not lost if only one of them arrives.
- **The subscription decides whose invoice it is.** Once a gift is linked to a subscription, it is found by account and subscription ID. The label `wimblo_monthly` is needed only for the first link, as anyone with access to the charity's Stripe account can remove or copy it.
- **The amount is what Stripe took.** It is read back from Stripe for every charge. If the charity changes the amount in Stripe, the donation shows the new amount; the monthly gift keeps showing what the supporter signed up for.
- **State is read from Stripe, not from the event.** An event only says "look again", so late and repeated events do no harm. States: `started` (never paid, not shown), `active`, `failing`, `stopped` (final).
- **A charge is taken whatever became of the page.** Page limits, the daily limit and open modules are checked when the supporter starts, as money already taken must be recorded. Monthly starts and one-time gifts share the page's daily limit.
- **Staff stop** cancels in Stripe at once, without a refund. Same guards as the other giving writes (owner or administrator, recent sign-in, CSRF, audit), with one difference: it also works while Payments is suspended or retiring. Stripe goes on charging then, and refusing would leave the charity no way to end it in Wimblo. It is the only giving change that a person can make in those states. It needs CRM Core on, and is refused once Payments is disabled.
- **The staff list is read in pages of 100** ("Load more monthly gifts"), so every gift can be reached and stopped. A page starts after the place of the last row as it was read, so a gift that changes in between hides no other.

## How the supporter stops

**Stripe's hosted customer portal.** `/give/<page>/manage` sends the supporter to the portal's sign-in page on the charity's account. They enter their email address, Stripe sends a link to that address, and only that link opens the portal, where they can stop the gift.

Knowing an email address or an ID is not enough: the person must be able to read the mailbox. It was the smallest option because Wimblo stores no secret, checks no identity and sends no email.

Rejected: a signed link of our own. It is just as secure, but Wimblo would have to deliver it by email and keep it safe for years, and a supporter who lost it would have no way to stop.

- Wimblo makes the portal settings on the charity's account through the API (stopping only, at once, no proration) and finds them again by their metadata, so nothing is stored. If they cannot be made, no monthly checkout starts: nobody can begin a gift that they cannot stop.
- The email address is passed to Checkout, so the Stripe customer has the address the supporter gave.
- The link works after the page is closed or the workspace suspended.

Open: the portal works for a Stripe customer, and every monthly checkout makes a new one. A supporter with two monthly gifts on one email address may reach only one of them. The types do not say which, so the runbook's test-mode checklist asks for it. Until that is known, staff stop the other one.

The portal covers the charity's whole Stripe account, not only Wimblo: a supporter can also see and stop other subscriptions that the same Stripe customer has there.

## Events

| Event | What happens |
| --- | --- |
| `invoice.paid` | Read the invoice, its payment and its charge from Stripe. Add the donation for this invoice, mark it paid, update the state. |
| `customer.subscription.updated`, `customer.subscription.deleted` | Read the subscription and update the state. |
| `charge.refunded`, `charge.dispute.created` | As for one-time gifts: the donation goes to review and no gift changes. If this overtakes `invoice.paid`, the invoice is found through the charge and its donation starts in review. |
| `checkout.session.completed`, `checkout.session.async_payment_succeeded` | One-time gifts as before. For a monthly checkout with our label: the same as `invoice.paid`, for the invoice that the session names. If it names none yet, 503. |

The charity's own subscriptions are accepted and dropped. If the invoice of a known gift is refused (another currency, nothing taken, paid by hand, or a second subscription with our label), the server logs `giving_invoice_rejected` with the workspace, the invoice and the reason.

## Failure cases

- **Same event twice, or two at once:** one donation for each invoice (unique key), one event row for each event ID.
- **Two state reads that cross:** the save names the version it read before asking Stripe, so a save that lost looks again. A save that succeeded also looks again, because Stripe may have changed after it was asked while the event about that change found nothing to do. It ends only when Stripe still says what is stored. After five rounds it answers 503 so that Stripe resends.
- **Stripe does not answer, or does not confirm the charge:** 503, and Stripe resends. Nothing is recorded.
- **An invoice that Stripe took no money for** (zero, or marked paid by hand): no donation, and a log line.
- **Stripe refuses the email address:** the supporter sees it at the email field (400), not a general error. The unpaid start stays as `started` and counts toward the page's daily limit, like any other checkout that is not finished.
- **Payment fails:** Stripe retries by the charity's own settings and reports `past_due` or `unpaid`; staff see "Payment failing" and since when. If Stripe gives up and cancels, it shows as stopped.
- **Staff stop, Stripe's answer is lost:** the state is read again. It shows stopped only if Stripe says so.
- **Several payments on one invoice, or one partly paid outside Stripe:** not confirmed, so answered with 503 until Stripe gives up. Checkout never makes these; the charity would have to in Stripe.
- **Another subscription with a copy of our label:** only the subscription first linked to the monthly gift counts; the other is logged.
- **The portal cannot be opened:** the supporter sees a plain page that says so, and the server logs an error, because someone may be trying to stop a gift.

## Accepted

- `/give/<page>/manage` answers differently for an address that exists and one that does not, also for a closed page. Page addresses are public and it says nothing about supporters.
- Staff record every month by hand, as for one-time gifts.

## Schema 95

New table `online_monthly_gifts`; new column `online_donations.monthly_id` with a composite foreign key, so a charge has the same workspace, page, account and currency as its promise; the donation guard is replaced to admit charges; one lookup function gives the Stripe account of a page, open or closed. Same row security, write gate and grants as the other giving tables.

## Not in this version

Changing the amount or the card, pausing, other intervals, emails from Wimblo about failed payments, choosing the same donor automatically each month, automatic posting.
