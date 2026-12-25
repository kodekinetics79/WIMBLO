# Product roadmap, 2026-12-25

Combines market need (`reports/Multi purpose CRM feature gaps.md`) with what our code does today (`module-connections-2026-12-25.md`, read at commit 3155d85).
It sets order and ownership. It does not change `delivery-order.json`; the new packages below are added there when the current branches are integrated.
Work in progress in other branches was not read, so an item marked "gap" may already be partly fixed there.

**Product idea:** one shared record of people and organizations, with modules switched on for charities, associations and small businesses.

## What the two studies say together

The market's common weakness is broken links between modules. Ours is the same: modules work alone, share the same person, and rarely know about each other. So links come before new modules.

## The map

```
                      PERSON / ORGANIZATION  (Core: consent, tasks, timeline, merge)
        _____________________________|_______________________________
       |          |            |           |           |             |
     Gifts   Membership     Events    Volunteers     Sales        Grants
       |       dues        tickets       hours    quote>invoice   award>spend
       |          |            |                       |             |
       '----------+----- PAYMENTS (cash in, refunds) --'             |
       |                       (settles what is owed)                |
       '------------------ gifts that fund an award -----------------'

   Service cases point at any record above.   Marketing reads audiences from them, gated by consent.
   Reports read all of them.                  Accounting export reads posted money only.
```

**One owner per fact.** Payments owns cash movement. Fundraising owns the gift. Membership, events and sales each own what is owed. No module copies another's status; it asks and shows the live answer.

## Must have

Existing packages keep their order and scope. "New" packages have no owner in the delivery order today.

| # | Build | Closes | Package |
|---|---|---|---|
| 1 | Finish gift import, reliability and account security | Work in progress | W02 and two fix branches |
| 2 | Clear message when a receipted gift is voided or refunded | Confusing refusal | W02 (item J) |
| 3 | Statements, receipts, financial exports | Core job for charities | W03 |
| 4 | **Merge that keeps history** | People with any history cannot be merged | **New: C1** |
| 5 | Consent, suppression, privacy requests | Legal basis for contacting anyone | W04 |
| 6 | **Whole-person page and record links** | The page omits eight modules | **New: C2** |
| 7 | Payment state on gifts and dues; refund after posting | Money cannot be traced back | W05 |
| 8 | Membership due dates, balance, renewal and lapse tasks | Dues stop at "assessed" | W09, plus payment part after W05 |
| 9 | Paid event registration, linked gift after an event | Tickets have no price | W11 |
| 10 | Recurring gifts, then donor portal | Expected in donor CRMs | W06, W07 |
| 11 | **Quote accepted, invoiced, paid** | Sales stops at a draft quote | **New: B1** |

## Should have

| # | Build | Package |
|---|---|---|
| 1 | Service targets, and cases linked to the record they are about | W13 |
| 2 | Volunteer application, qualifications, reminder job, hours beside giving | W10 |
| 3 | Grant outcomes, results and spending against the award | W08 |
| 4 | Audiences from giving, membership, events; delivery; attribution | W12 |
| 5 | Reports for the six modules that have none; labels per organization type | W14 |
| 6 | **Accounting export**, then a QuickBooks connection | **New: B2** |
| 7 | **Batch gift entry** with check and approval | **New: F1** |
| 8 | **Households, matching gifts, donor-advised funds, tributes** | **New: F2** |
| 9 | **Simple automation** with loop protection and an attributed log | **New: C3** |
| 10 | **Major-gift pipeline**, reusing sales stages | **New: F3** |
| 11 | **Booking and documents with e-signature** | **New: B3** |
| 12 | Program and client records with restricted notes | **New: P1**, only after W04 |

## Nice to have

Timed waitlist offers and seat maps; supporter fundraising pages, text giving, auctions; knowledge base and satisfaction survey; chapters with split dues; engagement scores; making grants to others; customer-defined record types.

**Not planned:** a full accounting ledger, stock control, HR, AI that acts without a person's approval. These are separate products or need volume small organizations do not have.

## Decisions

These add to `designs/decisions-2026-12-25.md`.

12. **Merge comes before consent (C1 before W04).** Consent and erasure must follow a merged person, and each new reference to a person blocks more merges. Schema order becomes W02, W03, C1, W04, then S1, S2, M1, M2, V1, V2, G1, G2. If C1 is held up, W08, W09 and W13 may still move ahead, but must follow decision 13.
13. **How merge works.** Historic rows keep their original person ID and are read through the merge map. Receipts, posted money and append-only history are never rewritten. Each module declares how it reads merged people and what blocks a merge, such as two active memberships in one plan. Every new table with a person reference ships with that declaration and a test. This replaces "keep merges blocked" in the W08-W13 design once C1 is built; until then the block stays.
14. **Refund.** Two linked records: a payment refund moves cash, a gift refund changes giving. After posting, a payment refund marks the gift "refund needs review" and a person confirms. Posted rows are never edited. Reports subtract once, from the gift. Partial refunds are designed in W05, because a gift can only be refunded in full today.
15. **Recognition never counts as income.** Only the legal gift reaches income, receipts and exports.
16. **Giving to someone inactive or deceased is allowed, with a warning.** Estate and memorial gifts are real. Merged people stay refused. Recognition for someone deceased is allowed, but it triggers no contact.
17. **Base currency.** Fundraising accepts only known two-decimal currencies until gifts store other scales. Check for existing workspaces on other currencies before enforcing it.
18. **Dates and times** use the workspace time zone and name it, as Reports does.
19. **Modules hidden by role stay hidden.** The person page and case links are filtered on the server, module by module. Being a client or having a case is never shown to fundraising or events staff by default.
20. **Paused modules.** Queued work waits and runs once after the module resumes. A paused module reads as "unavailable", never as zero or unpaid.
21. **Automation (C3)** fires on real changes, including link changes; does not re-trigger itself by default; and has a depth limit.

## Order of work

One branch changes the database at a time. Work without schema changes can run beside it.

| Stage | Database lane | Beside it, no schema |
|---|---|---|
| Now | W02 | Reliability, account security |
| Next | W03 | C2 read endpoints and record links; archive warning (decision 16 warning included); V0 bounded volunteer lists |
| Then | C1, W04 | Access-rule test for all modules, then shared access helper; payment schemas in one place; time display |
| Then | S1, S2, M1, M2 | Module screens and browser tests |
| Then | W05, W06 | V1, V2, G1, G2 take the lane between them |
| Then | W11, B1, W07 | W12 with a sandbox provider |
| Last | New should-have packages, W14, W15 | Accessibility and release checks |

Before live payment keys: F5 and F6 from the threat model. Live payments, email delivery, real data and deployment each need the owner's go-ahead.

## Proof that modules are connected

Each package must pass its own journey end to end in a browser on synthetic data. Release needs all of these:

1. Contact, gift, receipt, refund, history on the person page.
2. Event registration, payment, check-in, follow-up, later gift, then a cancelled ticket: seat and money returned once.
3. Join, dues, payment, renewal, and lapse creating one task.
4. Lead, quote, acceptance, invoice, payment, partial refund.
5. Award, gift, spending, report: the three totals reconcile.
6. Merge two people who both have history: totals equal the sum, receipts unchanged.
7. Pause a module and resume it: nothing lost, nothing run twice.
8. A staff member without access to a module learns nothing about it from another screen.

## Check before building

- Tax, privacy and price figures in the research are marked [check]. None becomes a rule until read at the source.
- European privacy law was not researched.
- New packages have scope here, not designs. Each needs a design and an independent review if it touches money, access or tenant data.
