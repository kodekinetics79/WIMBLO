# Module connections audit, 2026-12-25

Read at commit 3155d85 (database migration 76). Method: source reading only. No tests, server or browser were run.
Scope: `server/production` (SP), `server/persistence` (PS), `src/production` (UI). Line numbers refer to that commit.
The code graph in `w02/graphify-out` was tried first. Tables are not nodes in it, and it had no useful cross-module path, so every link below comes from source.

## Short answer

Each module is sound on its own, and almost every one points at the same `parties` row. What is missing is the layer between modules:

- Money can be matched to a gift or to dues, but neither record shows that it was paid.
- Events and quotes cannot be paid for at all.
- The person page shows Core and a giving summary only. No workspace can open a record in another.
- Two people with any history cannot be merged.
- Payments and marketing sending work only in simulation. The production web process passes neither provider (SP/web.js:32), so the disabled ones apply (SP/app.js `createProductionApp`).

## 1. Matrix of links

Direction: "A -> B" means A holds the reference. FK = database foreign key.

| Pair | Link today | Missing for a real workflow |
|---|---|---|
| sales -> core | FK leads PS/migrations.js:615, opportunities :639. Both are Core subjects (:698-700), so they carry tasks, notes and documents | Nothing essential |
| fundraising -> core | FK pledges :1156, gifts :1192, receipts :1244, annual receipts :1716, recognition :3715. Job creates the acknowledgement task (SP/fundraisingJobs.js:37) | Gifts and pledges are not Core subjects, so no task, note or document can attach to one |
| grants -> core | FK funder organization :1436. Reminder job creates Core tasks | Link from the funder's page to its grants |
| membership -> core | FK PS/membershipMigrations.js:55 | Tasks for renewal or lapse |
| events -> core | FK registrations :4011, sponsorships :4516, follow-up task :4415 | Attendance on the person page |
| volunteer -> core | FK signups :4830, self access :5236 | Application record, shift reminders as tasks |
| service -> core | FK party PS/serviceMigrations.js:60, case task :397 | Case history on the person page |
| payments -> core | FK PS/paymentMigrations.js:36 | Payment history on the person page |
| marketing -> core | FK to contact points :5754 | Timeline entry for consent and sends |
| intelligence -> core | Reads tasks only (SP/intelligenceRepository.js:80) | Signals from any other module |
| grants -> fundraising | `grant_gift_links` :1510. `gift_id` (:1515) has no FK; a trigger checks it. Service call through `giftReaderFor` (SP/grantsService.js:27) | Spending against the award |
| events -> fundraising | Sponsorship gift FK :4542, currency FK :4517 | Follow-up to gift, and gift to event |
| payments -> fundraising | Source link, kind gift, FK PS/paymentMigrations.js:660-681 | Paid state on the gift, refund back to the gift |
| payments -> membership | Source link, kind dues, same table | Paid or outstanding state on dues |
| payments <-> events | None. Ticket types have no price (PS/migrations.js:3985-3993) | Price, amount due, payment source kind |
| payments <-> sales | None | Accepted quote or invoice that a payment settles |
| service <-> every module except core | None. A case has a party, a queue and text (PS/serviceMigrations.js:39-63) | Reference to the record the case is about |
| marketing <-> every module except core | None. Filters are party type, tag and list (SP/marketingDefinitions.js:58-60) | Audiences from giving, attendance, membership, volunteering |
| volunteer <-> fundraising | Shared party only. Recognition is gift based (SP/fundraisingRecognition.js:12-15) | Volunteer hours visible to fundraisers |
| membership <-> events | None | Member price or eligibility (after ticket prices exist) |
| reporting -> others | Core, sales, fundraising, grants datasets (SP/crmReportingService.js:13-28) | Membership, events, volunteer, service, payments, marketing |
| UI between workspaces | None. The router passes no open-record callback (UI/CrmWorkspace.jsx:149-162) and the URL holds only `?view=` (:332, :392-397) | Stable record links |

Module dependencies are declared on Core only (SP/moduleService.js:31-103). Fundraising can therefore be suspended while events, grants and payments hold links into it.

## 2. Journeys

### (a) New contact, donation, receipt, acknowledgement task, donor history: works, with gaps
1. Contact and gift: works. `requireParty` checks only that the donor exists (SP/fundraisingRepository.js:110-113), so an inactive or deceased person is accepted without a warning. Merged parties are refused by a trigger.
2. Acknowledgement task: works when the setting is on (:216-220, SP/fundraisingJobs.js:37-64). The task belongs to the person, not the gift, and completing it does not mark the gift acknowledged.
3. Receipt: works, by hand.
4. **Break, reversal:** voiding or refunding a gift that has an issued receipt is stopped by a database trigger (PS/migrations.js:1932-1943). The service checks only the annual receipt (SP/fundraisingRepository.js:285), and `fundraising_issued_gift_lock` is not in the conflict list (PS/pool.js:56), so the user gets an "invalid request" error, not "void the receipt first". The Void and Refund buttons stay enabled (UI/GiftDetail.jsx:74,76) while Correct is disabled (:71). Data stays correct; the workflow is a dead end.
5. **Break, history:** the person page shows totals only, with no gift list and no link to a gift (UI/DonorGivingPanel.jsx).

### (b) Registration, payment, attendance, follow-up, gift: broken at payment and at gift
1. Registration, waitlist and check-in: work.
2. **Break, payment:** no ticket price and no payment source kind (PS/migrations.js:3985; PS/paymentMigrations.js:664).
3. Follow-up: works. One Core task per checked-in person (SP/eventFollowUps.js:61 onward).
4. **Break, gift:** a gift given after the event cannot name the event or the follow-up. Only organization sponsorships can link gifts.

### (c) Join, invoice, payment, renewal, lapse: broken after assessment
1. Join and assess dues: work. Dues have two states, assessed and void (SP/membershipDues.js:60-69).
2. **Break, invoice:** no due date, no document, no balance.
3. **Break, payment:** a posted settlement can be linked to dues, but the dues list still shows only the assessed total (:36-46).
4. Renewal: works only until the day after the term ends (PS/membershipMigrations.js:133). After that the person must be enrolled again, which loses continuity.
5. **Break, lapse:** `expired` is worked out when read (SP/membershipRepository.js:122). Nothing creates a task, notice or job.

### (d) Apply, shift, hours, recognition, donor: broken at both ends
1. **Break, apply:** no application record. Staff sign people up, or an assigned helper signs up (SP/volunteerRepository.js:107-145).
2. Shift and hours: work, with approval.
3. **Break, reminder:** reminder rules show in the helper's own view. The worker has no volunteer job.
4. **Break, recognition:** needs a gift; hours do not count (SP/fundraisingRecognition.js:12-15).
5. **Break, donor:** the only connection is the shared person, and neither side displays the other.

### (e) Lead, opportunity, quote, won, payment: broken after the quote draft
1. Lead conversion works (SP/crmRepository.js:713).
2. **Break, quote:** drafts are versioned and priced, but are never sent or accepted, and the total is not written to the opportunity (SP/salesQuoteDrafts.js:93-133).
3. **Break, won:** moving the stage sets status only (SP/crmRepository.js:784-788). No quote is required.
4. **Break, payment:** no invoice and no payment source kind.

### (f) Application, award, gift, spending, report: broken at spending
1. Application, award and gift link: work, with drift between awarded and received amounts reported.
2. **Break, spending:** no budget or expense record exists.
3. Report: a milestone with a due date and evidence files. No figures flow into it.

### (g) Support case about any of these: broken at the reference
**Break:** the case cannot name a gift, registration, enrollment, payment or grant. Staff type it into the text.

### (h) Audience, consent, send, response, result: stops before sending
1. Audience: works on type, tag and list only. Consent: works, tied to one contact version.
2. **Break, send:** simulation only. Every run reports `sent: 0` (SP/marketingRuns.js:97,109) and otherwise refuses (:117).
3. **Break, response and attribution:** nothing records an open, click, unsubscribe, gift or registration against a campaign.

## 3. One person

**The page.** UI/RelationshipWorkspace.jsx shows contacts, tasks, notes, documents, owner, relationships, merge, and a giving summary when fundraising is readable. The timeline holds activities, tasks, notes, documents and owner changes only. Membership, events, volunteering, cases, payments, marketing consent, sales and grants are absent, so a "whole person" view does not exist.

**Permissions and suspension.** The giving panel follows the fundraising module. Any new section must do the same check on the server for each module, because roles differ: payments are owner and admin only; service, membership and marketing exclude viewers.

| Event | What happens now |
|---|---|
| Merge | Policy is `unreferenced-v1` (SP/crmMergeService.js:4). A reference on either side makes the pair ineligible (PS/paymentMigrations.js:173-189 and the earlier function at PS/migrations.js:2244). Nothing is ever moved. Real duplicates, which usually have history, cannot be merged, and the user sees one generic message (SP/crmMergeService.js:11) |
| Archive | Status changes to inactive with no check for open pledges, enrollments, registrations, cases or tasks (SP/crmRepository.js:362-376). Events, membership, volunteer, service, payments and marketing then refuse new work. Fundraising still accepts gifts |
| Suspend | Records are kept, reads continue for most modules, writes stop. Event follow-ups, sponsorships, volunteer hours, reminders and Intelligence are hidden entirely. Queued jobs fail as `MODULE_SUSPENDED` (SP/worker.js:97) and reach dead letter if the module stays suspended through every attempt; resuming does not replay them |
| Suspend fundraising only | Sponsorship list disappears from Events. Payment source links to gifts become unavailable |

## 4. Money

| Question | Answer |
|---|---|
| Payment to gift or dues | Yes, by a staff link after settlement is posted. Party, currency and amount must match exactly (SP/paymentRepository.js:226-250) |
| Payment to registration or quote | No |
| Gift or dues to payment | No. Neither screen shows the link |
| Partial or combined payment | No. One posting links to one source at the full amount |
| Refund or dispute | Only before settlement is matched. `paymentAdjustmentLocked` (SP/paymentRepository.js:146, used at SP/paymentService.js:63) blocks it afterwards, and a posted settlement cannot be unmatched. Real refunds usually arrive after settlement |
| Payment refund to gift refund | No connection. Staff must do both |
| Double counting | Not found. Giving totals read gifts only, payments are never added to them, and one posting has one source. The risk appears if a later screen adds the two together |
| Three-decimal and zero-decimal currencies | A gift is always in hundredths, so a KWD or JPY gift can never match a payment (`$4::integer=2`) |

## 5. Missing links, ranked

Ranked by user value and by the harm of leaving it. "Plan" is the work package in `delivery-order.json`.

**1. Money state on the thing paid for (W05, W09).**
- Reference: stays in `payment_source_events`. Add a read-only "settled by" view for gifts and dues; do not copy a paid flag.
- Truth: payments owns cash movement, fundraising owns the gift, membership owns the amount due.
- Refund or dispute after posting: append a payment event that refers to the posting. Never edit the posting. Show the gift or dues as "refund needs review"; staff confirm the gift refund.
- Void: the link becomes not current, as today. Merge: follows the party. Suspend: show "payment status unavailable", not "unpaid".
- Proof: post, link, refund after posting; the gift shows the review state, and giving totals change once, only when the gift is refunded.

**2. Clear path to reverse a receipted gift (W03). Small, do first.**
- Reference: none new. Apply the check used by `correctGift` (SP/fundraisingRepository.js:240-241) in `changeStatus`, disable the two buttons, and add the constraint to PS/pool.js:56.
- Truth: the receipt.
- Proof: void with an issued receipt returns a conflict with the reason; after voiding the receipt, the gift void succeeds.

**3. Person page sections and record links (W14, start earlier).**
- Reference: none new. Every module already holds the party ID. Add one endpoint per module for "records for this party", and `?view=...&id=...` in the router.
- Truth: each module. The page keeps no copy.
- Void: shown with its status. Merge: the source page points to the survivor. Suspend: the server omits the section and says it is unavailable.
- Proof: one person with a record in every module; check owner, staff and viewer, then suspend one module and check that only that section changes.

**4. Merge that keeps history (no package names this; decide its owner).**
- Reference: keep original party IDs on historic rows and resolve through `crm_party_merges`. Rewriting append-only and receipted rows would break their guards and hashes.
- Truth: Core owns the merge map. Each module declares how it reads merged people and what blocks a merge, such as two active enrollments in one plan.
- Proof: merge two people who each have gifts, a receipt and an enrollment. Totals equal the sum, the receipt is unchanged, and new work goes to the survivor.

**5. Paid registration (W11, needs W05).**
- Reference: price on the ticket type, amount due fixed on the registration, new source kind `registration`.
- Truth: events owns the amount due, payments owns the cash. A ticket is not a donation; any gift portion is a separate gift.
- Cancel: registration cancels, refund is a separate step. Suspend payments: free registration still works.
- Proof: register, pay, cancel, refund; seat released once, money returned once, giving totals unchanged.

**6. Case about a record (W13).**
- Reference: a `service_case_links` table with a kind and one FK per kind.
- Truth: the linked module. The case stores the ID and shows a live label.
- Void: link stays and shows the status. Merge: resolved as in 4. Suspend or no permission: show the kind only.
- Proof: a case about a payment, opened by staff who cannot read payments, reveals no amount.

**7. Lapse and renewal work (W09).**
- Reference: a job keyed by enrollment and term that creates one Core task before expiry and one after.
- Truth: membership terms. Also decide a grace period for late renewal.
- Cancel, renewal or merge: the job rechecks and does nothing. Suspend: see 9.
- Proof: with a fixed clock, one task per term even when the job runs twice.

**8. Quote accepted, invoiced, paid (no package names it; decide).**
- Reference: acceptance names an exact draft version; an invoice names the acceptance; new source kind `invoice`.
- Truth: sales owns the accepted amount. Lost or voided: invoice is voided, never deleted.
- Proof: edit the draft after acceptance; the invoice does not change.

**9. Jobs survive suspension (W13).**
- Reference: the job row. Hold it instead of spending attempts, and release it on resume.
- Proof: suspend, let the job come due repeatedly, resume; it runs once and no dead letter exists.

**10. Marketing from real facts, and results back (W04, W12).**
- Reference: audience rules call each module's own read service. Attribution stores campaign run plus gift or registration ID.
- Truth: the source module; consent always wins. Void removes the result from totals. Suspend: refuse the audience, never treat it as empty.
- Proof: a voided gift leaves both the audience and the attributed total.

**11. Archive warning (Core). Small.** List open pledges, enrollments, registrations, cases and tasks before the status changes, and warn when recording a gift for an inactive or deceased person.

**12. Grant spending (W08).** Expense rows with an FK to the award. Grants owns them; reversals are new rows. Proof: awarded, received and spent reconcile after a reversal.

**13. Volunteer application, reminder job, hours beside giving (W10).** Application holds the party ID after review. Proof: a rejected application creates no signup.

**14. Reporting datasets for the six missing modules (W14).** Same module and role check as today's datasets. Proof: a suspended module's dataset behaves as sales does now.

## Suggested order
Items 2 and 11 are small and independent. Item 3 gives the largest visible gain without new tables. Item 1 must precede 5 and 8. Item 4 needs a decision before more modules add party references, because each new reference makes more people unmergeable.

## Not checked
No test, server, browser or database was run. Rendered screens, performance, accessibility and the legacy app (`server/app.js`, `src/features`) were not examined. Work in progress in other worktrees, including W02, was not read.
