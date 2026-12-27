# Fundraising Pack v1 (multi-tenant SaaS runtime)

Written 2026-12-11; the unbalanced-gift, receipt-block and verification sections were updated 2026-12-25 on branch `feat/w02-completion-20261225`:

- Implemented in code and covered by unit tests that use scripted fake database pools.
- Run against disposable local PostgreSQL 16 and 17.10. See "Verification status".
- Not deployed, not accepted by any customer, not observed in production.

This pack belongs to the PostgreSQL SaaS runtime (`server/production/`). It is separate from the legacy SQLite nonprofit evaluator, which keeps its own gift, pledge and receipt features and is not touched by this pack. The pack does not read, write or migrate the legacy `gift_ledger` and `gift_allocations` tables.

The design contract is `docs/superpowers/plans/2026-12-11-fundraising-pack-v1.md`. Where this document and the plan differ, the code is the authority; the plan's header still says "plan, not built", which is out of date.

## What it does

Mounted at `/api/fundraising` by the web process (`server/production/app.js`). The module depends on `core` only (`CAPABILITY_CATALOG` in `server/production/moduleService.js` and migration 22).

| Area | Behaviour |
|---|---|
| Settings | One row per tenant: base currency (one currency per tenant, no conversion), fiscal-year start month (default 7), and whether gifts queue an acknowledgement task. Optimistic versioning. |
| Campaigns and designations | Create, list, update with `expectedVersion`. Designations can have a parent (cycle check in the service). |
| Gifts | Create with an `Idempotency-Key` header, correct, void, refund, acknowledge. Each gift has 1 to 100 allocations to distinct designations whose amounts sum exactly to the gift amount. Money is integer minor units (cents) throughout. Every state change writes an append-only event row. |
| Pledges | Create, list, get, update. The instalment schedule is derived at read time, not stored. A gift linked to a pledge must be from the same donor and cannot take total received past the pledge amount. |
| Receipts | Receipt profile approval, prepare, issue, void, reissue, list, get. Print and hand-signed confirmation only; numbers are per tenant, gapless, formatted prefix plus eight digits (for example `R-00000001`). |
| Giving summary | `GET /api/fundraising/summary` grouped by campaign, designation, fiscal year or month, and a donor summary at `/parties/:partyId/summary`. Only posted gifts count; fee payments are excluded unless `includeFees` is set. |
| Report datasets | `gifts` and `pledges` datasets in the CRM report engine (`server/production/crmReportingService.js`). A dataset is hidden when the fundraising module is not readable. |
| Acknowledgement job | When the setting is on, creating a gift enqueues a `fundraising.acknowledgement_task` job in the same transaction. The worker turns it into one CRM task for the person who recorded the gift. Nothing is sent to any provider: no email, SMS, PDF or payment call. |

Route list (all under `/api/fundraising`): `GET|PUT /settings`; `GET|POST /campaigns`, `PATCH /campaigns/:id`; `GET|POST /designations`, `PATCH /designations/:id`; `GET|POST /gifts`, `GET /gifts/:id`, `POST /gifts/:id/corrections|void|refund|acknowledgement`; `GET|POST /pledges`, `GET|PATCH /pledges/:id`; `GET /parties/:partyId/summary`; `GET /summary`; `GET|POST /receipt-profile`; `GET|POST /receipts`, `GET /receipts/:receiptId`, `POST /receipts/:receiptId/issue|void|reissue`.

## Roles

Every request needs a tenant session. Write routes also need a CSRF token, recent authentication, and the `fundraising` module enabled for writes (and `core` too, because the service re-checks both). A disabled pack refuses every route with `MODULE_UNAVAILABLE`; a suspended pack allows reads and refuses writes.

| Role | Can do |
|---|---|
| `viewer` | Read only. |
| `staff` | Everything except the owner/admin list: create and correct gifts, void, acknowledge, campaigns, designations, pledges, prepare, issue, void and reissue receipts. |
| `admin`, `owner` | Everything staff can, plus: save settings, approve the receipt profile, and refund a gift. |

CSV export of gifts or pledges is not a fundraising route. It goes through the CRM export (`/api/crm/exports`), which is owner/admin only.

## First-run setup for a tenant

Preconditions: the database is migrated to schema 22 (migration 22 is uncommitted today and no provider database is known to be at 22), the tenant exists (see "Provisioning an additional tenant" in the operations runbook), and the worker is running if acknowledgement tasks are wanted.

1. An owner or admin enables the pack: `POST /api/modules/fundraising/enable` with the current module `version` (0 when never enabled) and a `reason` of 3 to 500 characters. `core` must already be enabled.
2. An owner or admin saves settings: `PUT /api/fundraising/settings` with `baseCurrency`, `fiscalYearStartMonth`, `acknowledgementTaskEnabled` and `expectedVersion` (0 for the first save). Until settings exist, creating a campaign, gift or pledge is refused. The currency cannot be changed once any gift, campaign or pledge exists.
3. Create at least one designation (`POST /designations`). A gift needs at least one allocation.
4. Optionally create campaigns.
5. To issue receipts, an owner or admin approves the receipt profile: `POST /receipt-profile` with organization name, address, tax identifier, signature label, `approved: true` and `expectedProfileVersion` 0. Profiles are append-only; each approval is a new version.
6. Record gifts with `POST /gifts` and an `Idempotency-Key` header (1 to 200 printable characters). Replaying the same key with the same body returns the original gift; the same key with a different body is a conflict.

If acknowledgement tasks are on and the module is later suspended, queued jobs fail with `MODULE_SUSPENDED` and are retried or dead-lettered instead of being silently completed; check the dead-letter aggregate (runbook, incident actions).

## Rules summary

The full rule set is section 2 of the plan. The items marked (code) were checked against the source for this document; the rest are as written in the plan and are covered by unit tests I did not re-read.

- Gift states: `posted` to `voided` or `refunded`, both terminal, a reason required. Totals count only posted gifts.
- Allocation sum must equal the gift amount. The service refuses an unbalanced set before writing (code: `validateAllocations`), and the database enforces it again with a deferred constraint trigger. Because a deferred failure at COMMIT is reported by the pool as an ambiguous commit, the repository runs `SET CONSTRAINTS ALL IMMEDIATE` as the last statement of the gift transaction so the failure is an ordinary invalid-input error inside the transaction (code: `createGift`, migration 22 comment).
- Gift currency must equal the tenant base currency (code: `createGift`).
- Create is idempotent per tenant by key and request hash (code).
- Corrections apply to posted gifts only, need a reason, and store before and after in the event (code: `correctGift`).
- An issued receipt, individual or annual, blocks correct, void and refund of the gifts on it. Void that receipt first, make the change, then issue a replacement receipt (code: `refuseIfReceipted`).
- A historical pledge import is recognised by its source reference. Re-sending the same reference and terms returns the first pledge; a mistyped reference creates a second pledge. Check the reference before importing, and cancel the extra pledge if one was made (code: `createHistoricalPledge`).
- A pledge update that changes nothing is refused, with no new version and no history event (code: `updatePledge`).
- A gift's acknowledgement is allowed once, not for voided, refunded or fee-payment gifts (code: `assertAcknowledgeable`).
- Receipts: the profile must be approved; prepare needs a posted, non-fee gift whose allocations reconcile; the snapshot and its SHA-256 are immutable; issue needs `printed` and `handSigned` both true, channel `print`, an issue date not in the future and on or after the gift date; the number is assigned at issue; one issued receipt per gift; void needs a reason; reissue only from a voided receipt (plan, with the issue-date and `print` rules checked in `fundraisingReceipts.js`).
- Receipts are staff-reviewed records only. With an approved receipt policy, the snapshot carries that policy and no tax line of Wimblo's own, so any tax sentence comes from the organization's approved wording. A snapshot made without a policy, and records issued earlier, state `taxDeductibility: "Not determined"`. The pack does not decide deductibility or provide a legal tax receipt.
- Acknowledgement job: the task id equals the job id, so a retry finds its own task and reports `replayed: true` (code: `fundraisingJobs.js`). Suppressed, with no task, when the gift is missing, not posted, already acknowledged, or the recorder is no longer an active member.
- Tenant isolation: forced row-level security on all ten tables plus an explicit `tenant_id` predicate in every statement (code: `fundraisingRepository.js` header comment and migration 22).

## Unbalanced gifts

The database refuses new unbalanced writes, but a restore that skips triggers can leave one. This read-only query lists them. Run it per tenant, inside `BEGIN READ ONLY` after `SELECT set_config('wimblo.tenant_id','<tenant uuid>',true)`, then `ROLLBACK`.

```sql
SELECT g.gift_id,g.status,g.gift_date,g.currency,g.amount_cents,count(a.gift_id)::int AS lines,COALESCE(sum(a.amount_cents),0)::bigint AS allocated_cents
FROM fundraising_gifts g
LEFT JOIN fundraising_gift_allocations a ON a.tenant_id=g.tenant_id AND a.gift_id=g.gift_id
GROUP BY g.tenant_id,g.gift_id
HAVING count(a.gift_id)<1 OR count(a.gift_id)>100 OR COALESCE(sum(a.amount_cents),0)<>g.amount_cents
ORDER BY g.gift_date,g.gift_id
```

What to do with each row:

1. Stop and record the row. Find the intended split from the source record (deposit slip, import file, gift history). Do not guess it.
2. For a posted gift, correct it in the workspace with a split that adds up to the gift amount, and give the reason. Void any issued receipt first.
3. A voided or refunded gift does not count in totals and cannot be corrected through the application. Record it and escalate it to whoever administers the database; do not disable triggers on a live tenant without a reviewed, backed-up repair.

## Annual employee receipts (migration 24)

One receipt per employee (party), calendar year and currency, covering that person's posted payroll gifts (`giftType` `employee_giving`, payment method `payroll`) dated inside the year. Code: `server/production/fundraisingAnnualReceipts.js`, routes in `fundraisingReceiptRoutes.js`, tables `fundraising_annual_receipts` and `fundraising_annual_receipt_gifts`.

- Lifecycle is the individual receipt lifecycle: prepare (frozen snapshot plus SHA-256, gift list stored in `fundraising_annual_receipt_gifts`), issue (print and hand-sign both confirmed, issue date nonfuture and on or after the last gift date), void, reissue. A prepared receipt may also be voided (it keeps a null number), which is how a stale draft is discarded.
- Numbers come from the same per-tenant counter and series as individual receipts (`R-00000001`), so the series stays gapless across both kinds.
- A gift can be in at most one issued receipt of either kind. The individual flow refuses a gift in a prepared or issued annual receipt, annual preview reports blockers (and prepare refuses) for gifts with an issued individual receipt or already in a prepared or issued annual receipt (a merely prepared individual receipt does not block; it can no longer be issued), and gift correction, void and refund are refused while the gift is in an issued annual receipt (void the annual receipt first). The database backs this with an issue-time trigger (overlap and totals checks) and a partial unique index on issued receipts per party, year and currency.
- Limits: one currency per receipt, at most 10,000 gifts, snapshot at most 1 MB. The preparation digest sent on issue is the receipt's `snapshotSha256`; issue re-derives the gift set and refuses with a conflict if it changed.
- Routes under `/api/fundraising`, read for any fundraising reader and write for owner, admin and staff: `GET /annual-receipts/preview`, `GET /annual-receipts`, `GET /annual-receipts/:annualReceiptId`, `POST /annual-receipts`, `POST /annual-receipts/:annualReceiptId/issue`, `.../void`, `.../reissue`.
- Deviation from the plan: there is no Employee category rule; eligibility is the gift type and payment method above, because the gift model has no employee category.
- Verification status: see the section at the end.

## Receipt PDF and email

An issued receipt has a stored PDF. With `INVITATION_DELIVERY=email` it can also be emailed to the donor's address on file, as an unsigned copy (see "Email" in `RENDER-SETUP.md`). A donor marked do not contact or recorded as deceased is not emailed. If the screen says a send was not confirmed, check with the donor before sending again. Statements cannot be emailed.

## Deferred (not in v1)

Recurring gifts and recurring-gift processing, hosted checkout and any payment provider, peer-to-peer fundraising, soft credits, tributes, matching-gift tracking, partial refunds, gift import (including from the legacy evaluator), multi-currency and exchange rates, and a dedicated fundraising CSV export. The user interface is outside this document; a test file for it exists (`tests/production-fundraising-ui.test.js`) but the UI was not examined here.

## Verification status

What was run on 2026-12-25 for the changes on `feat/w02-completion-20261225`. Nothing here is CI, staging or production evidence.

| Evidence | State |
|---|---|
| Unit tests on scripted fake pools | `tests/production-fundraising-*.test.js` pass locally. They cannot show how real SQL, constraints, triggers or row-level security behave. |
| Integration tests on PostgreSQL 16 (local, disposable) | The fundraising files run for this change (ledger repair, import, import proofs, recognition, reporting, annual receipts, receipts, API, import guard) passed. |
| PostgreSQL 16 limits | Tests that need the PostgreSQL 17 `MAINTAIN` privilege fail on 16. They pass on 17. |
| PostgreSQL 17.10 (local, disposable) | The full boundary suite passed, 798/798. See `docs/engineering/w02-local-verification-2026-12-25.md`. |
| Browser | `node scripts/product-e2e.mjs --fundraising-import` passed desktop and mobile on a local synthetic tenant at schema 77. |
| Foundation verifier | Passed locally on PostgreSQL 17.10. |
| Deployment, provider, customer | Not run for these changes. |

Not confirmed by any run recorded here:

- Gapless receipt numbering under load.
- Report datasets and the giving summary under non-UTC session time zones.
- The worker loads the fundraising repository dynamically; if that module is missing it logs `worker_fundraising_unavailable` and leaves acknowledgement jobs queued (code: `loadFundraisingRepository` in `server/production/worker.js`).
