# Sales engineering review · 20 December 2026

## Local decision

The local Sales scope covers configurable pipelines, lead qualification and conversion, stage changes, weighted forecasts by stage, the catalog, internal quote drafts, ownership, team targets and currency precision. The senior reviewer cleared the assigned code findings after correction. Commercial acceptance and hosted release remain open. The reviewer examined the assigned paths. Earlier changes elsewhere on the branch remain outside that review.

The working tree is based on `ee33f5c50365b57c480ed1ec7c26b3ffee375acc` and includes the prior [Core checkpoint](2026-12-20-core-senior-review.md). The integration lead used a temporary index for file inventory and payload verification. The real Git index remained untouched.

## What staff can do

1. Open Sales in an enabled workspace. When no pipeline exists a writer can set up the first one. A normally provisioned workspace already has a default pipeline. Owners and admins can rename that pipeline, update stage probabilities and rename unused stages. Stages with current or historical references retain their names. Saved deals keep their own probability until the next move.
2. Look up an active person or organization, enter the lead terms and save. Convert a pending lead into one opportunity. A retry reuses the original ID and terms. The service compares the actor and record state. Reassignment changes the owner version separately from the business version. A stale review must be refreshed.
3. Move an opportunity with a confirmed action. Each transition uses the current pipeline, ownership and opportunity versions. Sales readers can inspect stage history, ten events at a time. The public response omits private details and actor IDs.
4. Review open values by currency and close month. The forecast multiplies each open value by its win probability and rounds once per currency. A partial, filtered or uncertain board cannot produce a complete forecast. Each pipeline supports viewing up to 1,000 opportunities. Expand Forecast by stage to inspect current open deals by currency. Each stage rounds independently, so rounded amounts may differ from the board total.
5. Add a product or service, search the catalog and change its price. Archiving preserves the item and its SKU. Restoring makes it available again. A competing edit fails against the earlier version. Items are tenant-specific.
6. On an open opportunity, save an internal quote and revise it. A draft uses 1–25 distinct active items in the opportunity currency. Quantities are whole numbers from 1 to 10,000. The server reads the exact reviewed item versions, calculates each total, and stores immutable snapshots. A later catalog change does not reprice earlier drafts. A quote never updates the opportunity amount or creates a payment.

7. Create and switch between additional pipelines. Owners and administrators can reorder open stages without changing their IDs or moving existing deals. Won and lost keep their slots. The board scopes leads and opportunities before pagination. Reports explicitly cover all accessible pipelines.
8. Change a new lead to working, qualified or disqualified. Move working and qualified leads between those two states or disqualify them. Reopen a disqualified lead into working before converting. Direct conversion stays available for the three active statuses. A converted lead is final.

**Money boundary.** The API retains its original integer field names. New values are minor units with an explicit currencyScale for whole-unit and three-decimal entries. Ambiguous historical amounts require separate review.

**Recovery boundary.** An interrupted save retains its original request in the open workspace. After a failed quote retry the user can close the dialog or press Escape, then reopen it and retry while the opportunity remains mounted. After leaving the page, check saved history before starting another draft. There is no persistent offline queue.

## Senior review and corrections

| Finding | Correction and evidence |
| --- | --- |
| A viewer could receive a commercial assignment. Reassignment could invalidate a conversion. | The service rechecks the current writer and owner under lock. The [Sales PostgreSQL suite](../../tests/integration/production-sales-pipeline-postgres.test.js) covers reassignment, stale versions and converted leads. |
| A simultaneous conversion and stage move could hide the saved result. | The [board](../../src/production/PipelineBoard.jsx) queues the reload until the stage request settles. The [board tests](../../tests/production-sales-board.test.js) check the race, price precision, stage defaults and actual probability. |
| Pricing could silently change scale and a legacy stage move bypassed the browser rule. | The [currency rule](../../shared/salesMoney.js) applies to the browser and server. Stage writes validate the locked opportunity. The service, catalog and forecast reject unsupported units. |
| Closing a quote after an uncertain save and lost permission could trap the keyboard. | The [quote tests](../../tests/production-sales-quote-ui.test.js) cover interruption, denied retry, close and reopen. The [browser journey](../../tests/e2e/sales-workflow.mjs) drops a real save response and checks the exact same request on retry. |
| Adding party names to the lead list introduced a database sort. | Preserve close-date ordering on the date column. The original [query plan checks](../../tests/integration/production-index-plans-postgres.test.js) pass without weakening their index assertions. |
| A lost response followed by a pipeline rename could allow duplicate setup. | Setup reconciles the original ID. A revoked user can leave recovery without silently creating another pipeline. |
| A stage name could change during lead entry. | The UI includes the pipeline version. Stale new submissions fail under lock. A successful request can still be replayed after reordering. |
| A refused retry could trap a user on one board. | Acknowledging the original record IDs allows clearing a failed request. Closing an unconfirmed quote shows a warning before leaving that deal. |

## Data and recovery

Migration 42 adds the product catalog with limited update columns. Migration 43 adds append-only quote snapshots. Both use composite tenant keys, forced row-level security and explicit runtime grants. The schema inventory must match before upgrading. Confirm each creator membership is present before restoring a tenant. The restore verifier compares independent product and draft snapshots and rejects changed totals and attempts to update, delete or truncate a restored draft.

Migration 44 changes position uniqueness to an initially immediate, deferrable constraint. It checks the completed statement so swapping two open positions works even on a full board. Foreign keys and stage identities remain unchanged. Two indexes support listing by pipeline and close date. The populated upgrade test checks existing records, drift refusal, rollback and duplicate protection.

**Release prerequisite.** Drain or upgrade old writers before migration 44. Older stage inserts used an unspecified conflict target, which PostgreSQL refuses with a deferrable unique constraint. The new writer explicitly targets the nondeferrable primary key and works before and after the upgrade. Do not roll back to old writers against schema 44.

- [Catalog checks](../../tests/integration/production-sales-catalog-postgres.test.js) include concurrent creation, conflicting price edits, literal search, role restrictions and rollback on audit failure.
- [Quote checks](../../tests/integration/production-sales-quotes-postgres.test.js) include line arithmetic, competing revisions, immutable history, stale catalog prices, access and tenant isolation.
- [Database boundary checks](../../tests/integration/production-database-boundaries-postgres.test.js) cover populated upgrade and logical restore. The isolated fixtures do not establish off-host recovery.

## Remaining decisions

Keep Sales open. Customer quote delivery and acceptance need an agreed evidence rule and a separate approval path. Team goals and the currency scales listed below passed locally. Provider verification remains open. Team membership can change and overlap. Avoid treating expected close dates as confirmed sales or double counting shared members. Nothing in this checkpoint authorizes publication, customer communication, acceptance or collection of funds. Fundraising stays next in the delivery sequence.

## Internal Sales API on schema 44

These authenticated workspace routes use the existing tenant session and write protection. They do not grant access to API clients outside the workspace.

| Route under `/api/crm` | Contract |
| --- | --- |
| `POST /pipelines` | An owner or admin supplies a fresh pipeline ID, name and stages after default setup. Creation returns 201. Repeating an unchanged request as its creator returns 200. A conflicting attempt returns 409. |
| `PATCH /pipelines/{pipelineId}` | The route ID and body ID must match. Send the latest version with existing stage IDs. Only open stages may exchange positions. Use the default route for default settings. |
| `GET /leads` and `GET /opportunities` | The board sends `pipelineId` and optional `status`. Omitting the ID retains the earlier tenant-wide list. Each request returns up to 100 rows ordered by close date and record ID. |
| `POST /leads` | The board submits `expectedPipelineVersion` for new records. Existing clients may omit the field. An outdated version cannot create a lead. |
| `POST /leads/{leadId}/status` | Send just `status`, `expectedVersion` and `expectedOwnerVersion`. An accepted change returns 200 with the lead. Only the original actor can replay the same transition at that revision. |
| `POST /leads/{leadId}/convert` | Qualification and conversion take the same row locks. When they race, one commits. Refresh the record before issuing another command. |

The status action appends a party event and the matching audit entry. A replay leaves the event history unchanged. The [PostgreSQL cases](../../tests/integration/production-sales-pipeline-postgres.test.js) verify the tenant, role and module boundaries, simultaneous changes and all eight allowed transitions. The [browser journey](../../tests/e2e/sales-multiple.mjs) exercises both boards with identical stage names. The original lead remains on its board after conversion of a different lead, reordering and reload. A lost status receipt is retried with the same request and returns the same response.

### Forecast example

The renewal deal has a full value of USD 275.25 and a 20% probability. The July 2027 forecast shows USD 55.05 weighted after reordering. A separate USD 180.00 deal remains on the original board. No exchange rate or booked revenue is inferred.

## Earlier local verification on schema 44

The application and test inventory is `e4110f5dfb2fae671f5154110e618cfe3d912499c19f0256190cd0d9b318b72b`. This excludes documentation. The checkout remains on the original base. No Git changes were staged for delivery.

| Local check | Verified result |
| --- | --- |
| Application and restart | 3,259 application checks and one real process restart passed |
| Database integration | 371 passed with no skips. All six query plan checks also passed in a separate run with two seeded pipelines. |
| Sales | 22 PostgreSQL cases, 48 backend checks, 41 lead UI checks and 49 board and forecast checks passed. |
| Browser | All 22 checks passed, including two safeguards that reject incomplete runs. The multiple pipeline journey passed in isolation and in the full run. |
| Persistence | 29 foundation, 47 persistence and 85 legacy checks passed. |
| Build | Production bundle, provenance, five capability admission checks, dependency audit, test discipline and repository payload passed. |
| Accessibility | The automated scan reported no violations on 62 screens. Keyboard and overflow checks also passed on the forecast component at 320, 768 and 1280 pixels. |

The first application run caught a stale SQL source matcher. The corrected test inspects the exact tenant filter, optional status and pipeline, ordering, limit, offset and bind values for both lists. PostgreSQL used the scoped indexes for both lists, with and without status, on 20,000 leads and 20,000 opportunities. The separate [plan suite](../../tests/integration/production-index-plans-postgres.test.js) also retains the earlier unscoped lead plan assertions. Suites overlap and their counts should not be added.

The senior reviewer cleared the local pipeline, status, recovery, forecast and query verification work. The API already checks ownership changes. The ownership follow-up below verifies board controls for lead and opportunity owners. Sales remains in development. The hosted release, customer acceptance and independent security certification remain open.

## Owner assignment follow-up · 20 December, schema 44

Sales writers can assign, change or clear an owner on an eligible lead or opportunity. The board lists active owners, administrators and staff. A viewer can inspect a deal without changing its owner. A converted lead keeps its history. The new opportunity inherits its owner and starts its own ownership revision.

The [browser test](../../tests/e2e/sales-owners.mjs) first failed because the board lacked an owner control. At 320 and 1440 pixels, the final journey checked keyboard selection, a lead reload, conversion, a second tab winning a competing edit, a stale clear returning 409 and a dropped successful response. A fresh read confirmed the saved clear without a second write. The [PostgreSQL test](../../tests/integration/production-sales-pipeline-postgres.test.js) raced two writers on both record types, checked both tables, verified exactly two events for assignment and clearing, and rejected a viewer and stale requests.

Independent review identified a lost retry when editing owners changed the quote dialog's write access. The [regression](../../tests/e2e/sales-workflow.mjs) failed before correction. A mounted pending quote now blocks board owner changes until its retry resolves. Both viewport runs passed after correction and the reviewer cleared this scope. Leaving the page can still lose a pending request. Quotes stay internal.

| Local command or scope | Result |
|---|---|
| npm test | 3,263 passed plus one serial restart test |
| node --test --test-concurrency=3 tests/*sales*.test.js | 194 passed, included in the application suite |
| node --test --test-concurrency=1 tests/integration/production-sales-*-postgres.test.js | 42 passed on disposable loopback PostgreSQL 16 |
| node --test --test-name-pattern='Sales ' tests/e2e/product.spec.mjs | Four passed on desktop and mobile |
| Isolated production build, bundle provenance, capability admission, test discipline and git diff --check | Passed |

The eleven affected source and test files have an ordered SHA-256 manifest digest of `a0b1ea5358e75b055bd359ecdf9df310c19ed0507839360806aed6defed389aa` on the uncommitted ee33f5c base. See the ignored assignment ledger for the manifest. The earlier full database and full browser counts predate this change. No merge, hosted CI, deployment or customer acceptance was performed.

## Team targets and quota reporting · 20 December · schema 45

Owners and admins can set and revise monthly targets per team and currency. The first save freezes eligible staff and admin IDs. A roster token and membership lock prevent silent changes between review and save. The report uses the current owner across all pipelines and excludes unassigned deals. Each team's numbers stand alone. A deal can belong to two overlapping teams. The latest won stage event in UTC determines the month for a currently won deal. Open values use expected close dates. Reload the report after ownership and stage changes. None of these values show collected funds.

After a lost response, [the browser](../../tests/e2e/sales-targets.mjs) retried one exact request. It checked a USD 250.00 deal at 40%, then USD 737.65 remaining on a revised USD 987.65 target once won. Both 320 and 1440 pixel widths passed. The ownership test now waits for the team directory to enable the keyboard control. Independent review cleared the database actor binding, near-miss rounding and admission references after corrections.

The local candidate on ee33f5c passed 3,277 application tests plus one restart, 207 Sales unit tests, 51 Sales PostgreSQL checks, 29 foundation checks, 47 persistence and object storage checks, five Sales browser journeys, an isolated build, bundle inspection, admission, test discipline and git diff --check. Counts overlap. The initial database boundary run on PostgreSQL 16 lacked MAINTAIN. The prescribed local PostgreSQL 17.11 instance passed the boundary checks, including populated upgrades, drift refusal and restoring a target with archived team prerequisites. Control-plane recovery must restore the tenant's referenced teams and memberships first. See [database cases](../../tests/integration/production-sales-targets-postgres.test.js).

The target file manifest digest is 52a56f517a36a05394a9bc50008ad53ac37b4a13e7278914f0af0346109e74d4. The schema 45 checkpoint recorded three of four item 10 checks before the currency work below. No customer acceptance, outbound quote, integration, CI or deployment is implied.

## Currency precision · 20 December · schema 46

Migration 46 preserves historical integers. Sales accepts whole units for JPY, KRW, CLP and VND and three decimals for KWD, BHD, OMR, JOD, TND and LYD in addition to two-decimal currencies. The API and UI require a matching numeric scale of 0 or 3 on nonstandard amounts. PostgreSQL blocks a later currency or scale change. Never infer an unmarked nonstandard record's units. Exact report columns use text and alphabetical sorting. Legacy numeric filters remain limited to hundredths.

The [currency journey](../../tests/e2e/sales-scales.mjs) verified rounding at 50% from JPY 1,201 to 601 and KWD 1,200.123 to 600.062. Three items at KWD 4.321 produced a draft of KWD 12.963. All six Sales journeys passed on Chrome at 320 and 1440 pixels. The [database cases](../../tests/integration/production-sales-targets-postgres.test.js) include exact reports and direct attempts to change units.

PostgreSQL 17.11 passed 125 focused database boundary, Sales and report tests. Foundation passed 29 checks. Persistence passed 47 checks with isolated object storage. Sales passed 227 focused unit checks. Build, provenance, six admission checks, test discipline and whitespace checks passed. Independent review cleared the assigned currency paths. The first application run exposed two missing imports in component harnesses and a stale column check. The corrected harnesses use the real shared money library. The report test checks server validation of both catalogs. The rerun passed 3,301 application checks and one serial restart test. Suites overlap.

The file manifest digest is 0f4eecc8ab76efc07afd45cc4dc1ea3a3b9d2d2b3a1f88fc16b802f3f28638db. Nine of eleven Sales items have local proof. Items 09 and 11 remain open for customer acceptance rules and hosted verification. Quotes remain internal. No integration, deployment or production certification.

## Earlier verification on schema 43

The source and test inventory hash is `af5ef23712a61da85677a14608645431b2e2a02e506c225b014d9a54ddc328d6`. Reproduce with the temporary-index procedure in the Core review. Documentation is excluded. The inventory includes the prior uncommitted work.

| Local check | Result |
| --- | --- |
| Application and restart | 3,193 passed, plus one serial process restart |
| PostgreSQL integration | 362 passed with zero skips |
| End-to-end suite | 21 passed with zero skips, including two evidence safeguards |
| Database foundation and persistence | 29 foundation checks and 47 persistence checks passed on schema 43 |
| Legacy database | 85 passed after providing the isolated database on the fixed port required by the older fixtures |
| Accessibility | 62 screens with no automated violations. No accessibility certification is claimed. |
| Build and integrity | Production build, bundle provenance, five admission checks, dependency audit, test discipline and candidate payload check passed |

These suites overlap. The expanded [Sales journey](../../tests/e2e/sales-workflow.mjs) exercised both 320 and 1440 pixel viewports. The browser dropped the real lead, conversion and draft responses after storage. The draft test closed the dialog with Escape, reopened it and verified the original request and receipt. A separate viewer retrieved both revisions after the deal closed. The [catalog journey](../../tests/e2e/sales-catalog.mjs) verified create, lookup, price correction, archive, restore, reload and read-only controls.

The first independent pass raised ownership, pricing and stage recovery issues. A later pass caught a missing locked currency check and a blocked dialog exit. Both were corrected and reviewed again. No outstanding blocker was identified for the bounded internal draft workflow. Full Sales acceptance remains open.
