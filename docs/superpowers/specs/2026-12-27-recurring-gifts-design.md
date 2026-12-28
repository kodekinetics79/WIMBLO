# Monthly gifts, first version

Status: written 2026-12-27. Builds on `2026-12-27-online-giving-design.md`. Stripe test mode only. Checked against the types of the installed `stripe` 22.6.2 (API `2026-08-26.dahlia`), not against a real Stripe account.

## Intent

A supporter chooses once or every month on the public page and pays on Stripe Checkout, on the charity's own account. Every month that Stripe takes the money, one donation waits in the existing queue and staff record it as a gift of kind `recurring`. Staff see which monthly gifts are failing and can stop one. The supporter can stop their own.

## Decisions

- **Stripe runs the schedule.** Checkout in `subscription` mode makes the subscription. Wimblo has no billing job and never starts a charge.
- **One row for the promise, one donation for each charge.** `online_monthly_gifts` holds who promised what and its state. A charge is an ordinary `online_donations` row with `monthly_id` set and the Stripe invoice ID where a one-time gift has its session ID. The unique key on that ID, the event history, the queue, the review flag and the gift key `online:<id>` then work unchanged.
- **Only `invoice.paid` brings in money.** The first month has an invoice too, so `checkout.session.completed` of a monthly checkout is ignored. That is why the first charge cannot count twice.
- **The amount is what Stripe took.** It is read back from Stripe for every charge. If the charity changes the amount in Stripe, the donation shows the new amount; the monthly gift keeps showing what the supporter signed up for.
- **State is read from Stripe, not from the event.** An event only says "look again", so late and repeated events do no harm. States: `started` (never paid, not shown), `active`, `failing`, `stopped` (final).
- **A charge is taken whatever became of the page.** Page limits, the daily limit and open modules are checked when the supporter starts, as money already taken must be recorded. Monthly starts and one-time gifts share the page's daily limit.
- **Staff stop** cancels in Stripe at once, without a refund. Same guards as the other giving writes: owner or administrator, recent sign-in, CSRF, Payments on. It is audited.

## How the supporter stops

**Stripe's hosted customer portal.** `/give/<page>/manage` sends the supporter to the portal's sign-in page on the charity's account. They enter their email address, Stripe sends a link to that address, and only that link opens the portal, where they can stop the gift.

Knowing an email address or an ID is not enough: the person must be able to read the mailbox. It was the smallest option because Wimblo stores no secret, checks no identity and sends no email.

Rejected: a signed link of our own. It is just as secure, but Wimblo would have to deliver it by email and keep it safe for years, and a supporter who lost it would have no way to stop.

- Wimblo makes the portal settings on the charity's account through the API (stopping only, at once, no proration) and finds them again by their metadata, so nothing is stored. If they cannot be made, no monthly checkout starts: nobody can begin a gift that they cannot stop.
- The email address is passed to Checkout, so the Stripe customer has the address the supporter gave.
- The link works after the page is closed or the workspace suspended.

## Events

| Event | What happens |
| --- | --- |
| `invoice.paid` | Read the invoice, its payment and its charge from Stripe. Update the state, add the donation for this invoice, mark it paid. |
| `customer.subscription.updated`, `customer.subscription.deleted` | Read the subscription and update the state. |
| `charge.refunded`, `charge.dispute.created` | As for one-time gifts: the donation goes to review and no gift changes. If this overtakes `invoice.paid`, the invoice is found through the charge and its donation starts in review. |
| `checkout.session.completed` | One-time gifts only. |

Our gifts are recognized by `wimblo_monthly` in the subscription metadata. The charity's own subscriptions are accepted and dropped.

## Failure cases

- **Same event twice, or two at once:** one donation for each invoice (unique key), one event row for each event ID.
- **Two state reads that cross:** the save names the version it read before asking Stripe. A lost race reads again, three times, then answers 503 so that Stripe resends.
- **Stripe does not answer, or does not confirm the charge:** 503, and Stripe resends. Nothing is recorded.
- **An invoice that Stripe took no money for** (zero, or marked paid by hand): no donation.
- **Payment fails:** Stripe retries by the charity's own settings and reports `past_due` or `unpaid`; staff see "Payment failing" and since when. If Stripe gives up and cancels, it shows as stopped.
- **Staff stop, Stripe's answer is lost:** the state is read again. It shows stopped only if Stripe says so.
- **Several payments on one invoice, or one partly paid outside Stripe:** not confirmed, so answered with 503 until Stripe gives up. Checkout never makes these; the charity would have to in Stripe.
- **Another subscription with a copy of our label:** only the subscription first linked to the monthly gift counts.
- **The portal cannot be opened:** the supporter sees a plain page that says so, and the server logs an error, because someone may be trying to stop a gift.

## Accepted

- `/give/<page>/manage` answers differently for an address that exists and one that does not, also for a closed page. Page addresses are public and it says nothing about supporters.
- Staff record every month by hand, as for one-time gifts.

## Schema 95

New table `online_monthly_gifts`; new column `online_donations.monthly_id` with a composite foreign key, so a charge has the same workspace, page, account and currency as its promise; the donation guard is replaced to admit charges; one lookup function gives the Stripe account of a page, open or closed. Same row security, write gate and grants as the other giving tables.

## Not in this version

Changing the amount or the card, pausing, other intervals, emails from Wimblo about failed payments, choosing the same donor automatically each month, automatic posting.
