# W03 local verification, 25 December 2026, re-run 26 December

Candidate: commit `0c4d3e0` on branch `docs/w03-close` (`main` at `fc006b6`, pull request 37, merged in) plus the review fixes to tests and documents, uncommitted when run. Re-run on 26 December 2026 from about 00:00 EST on a heavily loaded machine (load average 120 to 230). Those fixes were then committed as `7c4d9ae`. `363fffa` merges `main` at `e13090a` (pull request 40, operator password reset, product code) on top; the full unit run and build used `363fffa`, while the PostgreSQL and browser results below came before that merge.

W03 itself came in with merge `79d7476` (pull request 28). Later work on `main` has changed files W03 uses, among them `server/production/app.js`, `fundraisingRoutes.js`, `crmReportingService.js` (the CSV writer of the export), `src/production/fundraisingApi.js` and some fundraising screens (owner invitation link, cross-module reports, stale sign-in messages). The checks below ran with those changes. This verification itself adds tests and evidence only. **The added tests are not integrated yet.**

## Acceptance

| Requirement | Proof | Result |
|---|---|---|
| Statement and export totals reconcile to posted gifts and valid receipt history | `tests/integration/production-fundraising-receipts-postgres.test.js`: "a mixed year reconciles to the cent across gifts, both kinds of receipt, the statement and the giving summary" (split, in-kind, fee, refunded gift, voided gift, fiscal override, voided and replaced receipt, annual receipt); "reconciliation matches the giving summary to the cent, repeats byte for byte and reports a receipt on an unposted gift, a differing receipt amount and an out-of-date statement"; "a gift committed while the export is being read never splits its rows from its totals". `tests/production-fundraising-reconciliation.test.js` (unit, canned rows, because the database will not produce them): `gift_receipted_twice` and `totals_do_not_match` | Proved |
| Approved policy and jurisdiction are used | PostgreSQL receipts file: "without an approved policy nothing is prepared or issued, not even by direct SQL, and a future-dated policy is not in force"; "the policy in force is bound into the receipt, an older policy no longer issues, and older issued receipts stay readable". `tests/production-fundraising-receipt-policy.test.js`: "only an owner approves a policy; an admin is refused before any database work" | Proved |
| Consent where applicable | Receipts, statements and exports contact nobody, and there is no consent store before W04 | Not applicable |
| Deductibility is never inferred | Individual receipt and statement snapshots carry `Not determined` (receipt and statement unit tests). An annual receipt snapshot has no deductibility field: `tests/production-fundraising-pdf.test.js`, "an annual receipt states what was received and infers nothing about deductibility", checks that neither snapshot nor PDF names one and that the only amounts drawn are the gifts and their total | Proved |
| Exact PDF access and repeatability | `tests/production-fundraising-pdf.test.js`: "the same snapshot gives the same bytes, here and in another process". PostgreSQL: "the first PDF of an issued receipt is stored once and every later download returns those bytes"; "annual receipts and statements have their own files; a stale or voided statement has none to give". Browser: downloaded hash equals the response header and the stored hash for all three kinds | Proved |
| Exact export access and repeatability | PostgreSQL reconciliation test (owner and admin only, other tenant sees nothing, same CSV hash on repeat). Browser: file hash equals the manifest and the audit record; viewer refused | Proved |

## Design sections 4 to 7

"Added" means the test was written in this verification. The behaviour already existed; no product code changed.

| Item | State | Test |
|---|---|---|
| Roles: view all; issue, void, PDF for staff; export for owner and admin; policy for owner | Proved | route tests; policy test; PostgreSQL role tests |
| Preview: cash, in-kind without value, fees left out and counted, fiscal and calendar, split | Proved | `production-fundraising-statements.test.js`; mixed year (added) |
| Blockers NO_POLICY, NO_PROFILE, ALREADY_ISSUED | Proved | PostgreSQL statement tests |
| Blockers NO_ELIGIBLE_GIFTS, PARTY_MERGED, TOO_MANY_GIFTS for statements | Proved, added | "a statement is refused for a donor with nothing to list, a merged donor or too many gifts" (issue attempted in all three with a real preview hash, matched by message) |
| One transaction, preview hash, replay, reused request id, reissue | Proved | "concurrent issues leave one statement..."; "a changed gift blocks the issue..." |
| Out of date after refund, backdated gift or fiscal move | Proved | "a changed gift blocks the issue..."; "a fiscal statement follows..."; statement unit tests |
| Events: policy approved, statement issued, voided, reissued (assertions added); PDF downloaded (already asserted) | Proved | PostgreSQL receipts file |
| Export audit event | Different on purpose: recorded as `export.reconciliation.generated`, not `reconciliation.exported` | browser journey (added) |
| Statement routes: strict bodies, CSRF guard, 201 and replay 200, viewer refused | Proved, added | "statement routes: viewers preview and read, staff write..." |
| Receipt policy, PDF and export routes; large-response paths | Proved | `production-fundraising-receipt-routes.test.js`; browser journey downloads through the real app |
| Statement list 25 at a time with cursor | Proved, added | "the statement list gives 25 at a time and continues from its cursor" |
| Screens with loading, empty, error, denied and no-policy states | Proved | statements and reconciliation screen tests; browser journey |
| Reconciliation panel | Different on purpose: on the Overview tab, not its own tab | browser journey |
| In-kind "described" | Different on purpose: a gift has no description, so the statement shows the type only | statement unit tests |
| Edge cases: void before changing a receipted gift; merged donor; anonymous names left out of exports | Proved | annual receipts PostgreSQL file (gift freeze); merged blocker (added); reconciliation test (ids, never names) |
| Slice 1 receipts journey, keyboard, axe, desktop and 320 px | Proved; keyboard strengthened | `tests/e2e/fundraising-receipts.mjs` |
| Slice 5 Arabic name against an approved reference image | Different on purpose: glyph order is checked; no image has been approved | PDF unit test |

Keyboard means each control in the journey is focused and worked with Enter or Space. Tab order is not walked. Shared helpers that open People and create the two parties still use the pointer.

The concurrent-export test was checked by removing the repeatable-read isolation in `server/persistence/pool.js`: it failed with `totals_do_not_match`, and passed again when restored.

With `status='posted'` turned into `status<>'refunded'`, the mixed-year test fails for the statement (the database refuses the voided line), the export total (`totals_do_not_match`), the export rows (the voided gift is listed) and the giving summary (cash 16,194 instead of 7,306 cents). Removing either unit-tested reconciliation exception fails its test, and drawing a deductible line on the annual receipt fails the PDF test. Each edit was restored.

## Checks

Node 24.15.0, PostgreSQL 17 on a disposable local database, synthetic data only.

| Command, on the candidate above | Result |
|---|---|
| `node --test` on the receipts PostgreSQL file | last run, 00:16 EST: exit 0, 20 pass, 34 s. In the two runs before it all 20 tests passed but removing the disposable database in the clean-up hook passed the 15 s statement timeout under load |
| `node --test` on the annual receipts PostgreSQL file | 10 pass, 0 fail |
| `node --test tests/production-fundraising-pdf.test.js` | 9 pass |
| `node --test tests/production-fundraising-reconciliation.test.js` | 2 pass |
| `node scripts/product-e2e.mjs --fundraising-receipts` | exit 0 in 124 s for both viewports, desktop 1440 px and mobile 320 px, axe clean, no horizontal overflow. Hosted limit is 240 s per journey |
| `node scripts/check-repository-payload.mjs` | passed, 1,364 indexed files, 18.18 MiB |
| `npm run test:discipline` | 0 focused, 0 skipped, 0 without assertions |
| `npm run check:delivery-order` and `-- --start C1-person-merge` | 17 milestones, next `C1-person-merge`, ELIGIBLE; `tests/delivery-order.test.js` 6 pass |
| `npm run build`, payload, `npm run check:delivery-order` and `npm test`, full, on `363fffa` | exit 0: 4,620 tests, 4,620 pass, 0 fail, 0 skipped; serial suite 1 pass. An earlier run on `0c4d3e0` had one failure in 4,586 (`tests/typed-export.test.js`, dropped connection under load; passed alone) |

## Known gaps

- Waiting for the owner or legal: jurisdiction, exact receipt and statement wording, statement title, effective date, approval reference, and whether statements list receipted gifts. The tests use synthetic wording.
- A reader of each supported script has not approved the rendered PDF.
- Until this change hosted CI did not run the W03 browser journey, because `tests/e2e/product.spec.mjs` did not list it. It is listed now; hosted proof exists once the browser job passes on this change.
- The export's refusal above 10,000 records has no test.
- Not done: staging and customer acceptance, email delivery (W12), more currencies and jurisdictions (W14). No production data or deployment was used.
