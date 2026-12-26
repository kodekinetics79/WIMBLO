# W03 local verification, 25 December 2026

Product code under test is what `main` holds: base `4f97e9f` (merge of pull request 38). W03 itself came in with merge `79d7476` (pull request 28), and no W03 product file has changed since. This verification adds tests and evidence only. **The added tests are not integrated yet.**

## Acceptance

| Requirement | Proof | Result |
|---|---|---|
| Statement and export totals reconcile to posted gifts and valid receipt history | `tests/integration/production-fundraising-receipts-postgres.test.js`: "a mixed year reconciles to the cent across gifts, both kinds of receipt, the statement and the giving summary" (split, in-kind, fee, refund, fiscal override, voided and replaced receipt, annual receipt); "reconciliation matches the giving summary to the cent, repeats byte for byte and reports every mismatch"; "a gift committed while the export is being read never splits its rows from its totals" | Proved |
| Approved policy and jurisdiction are used | Same file: "without an approved policy nothing is prepared or issued, not even by direct SQL, and a future-dated policy is not in force"; "the policy in force is bound into the receipt, an older policy no longer issues, and older issued receipts stay readable". `tests/production-fundraising-receipt-policy.test.js`: "only an owner approves a policy; an admin is refused before any database work" | Proved |
| Consent where applicable | Receipts, statements and exports contact nobody, and there is no consent store before W04 | Not applicable |
| Deductibility is never inferred | Snapshots carry `Not determined`; statement and receipt unit tests in `tests/production-fundraising-*.test.js` | Proved |
| Exact PDF access and repeatability | `tests/production-fundraising-pdf.test.js`: "the same snapshot gives the same bytes, here and in another process". PostgreSQL: "the first PDF of an issued receipt is stored once and every later download returns those bytes"; "annual receipts and statements have their own files; a stale or voided statement has none to give". Browser: downloaded hash equals the response header and the stored hash for all three kinds | Proved |
| Exact export access and repeatability | PostgreSQL reconciliation test (owner and admin only, other tenant sees nothing, same CSV hash on repeat). Browser: file hash equals the manifest and the audit record; viewer refused | Proved |

## Design sections 4 to 7

"Added" means the test was written in this verification. The behaviour already existed; no product code changed.

| Item | State | Test |
|---|---|---|
| Roles: view all; issue, void, PDF for staff; export for owner and admin; policy for owner | Proved | route tests; policy test; PostgreSQL role tests |
| Preview: cash, in-kind without value, fees left out and counted, fiscal and calendar, split | Proved | `production-fundraising-statements.test.js`; mixed year (added) |
| Blockers NO_POLICY, NO_PROFILE, ALREADY_ISSUED | Proved | PostgreSQL statement tests |
| Blockers NO_ELIGIBLE_GIFTS, PARTY_MERGED, TOO_MANY_GIFTS for statements | Proved, added | "a statement is refused for a donor with nothing to list, a merged donor or too many gifts" |
| One transaction, preview hash, replay, reused request id, reissue | Proved | "concurrent issues leave one statement..."; "a changed gift blocks the issue..." |
| Out of date after refund, backdated gift or fiscal move | Proved | "a changed gift blocks the issue..."; "a fiscal statement follows..."; statement unit tests |
| Events: policy approved, statement issued, voided, reissued, PDF downloaded | Proved, added assertions | PostgreSQL receipts file |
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

The concurrent-export test was checked by removing the repeatable-read isolation in `server/persistence/pool.js`: it failed with `totals_do_not_match`, and passed again when restored. The earlier assertion compared rows and totals built from the same list, so it could not fail for this reason.

## Checks

Node 24.15.0, PostgreSQL 17 on a disposable local database, synthetic data only.

| Command | Result |
|---|---|
| `npm run build` | exit 0 |
| `npm test`, first run, before this file existed | exit 1: 4,543 tests, 4,541 pass, 2 fail. One was the ledger naming this file before it existed; the other was `tests/typed-export.test.js` "size limits refuse a typed export outright..." with `ECONNRESET` under load |
| `node --test tests/typed-export.test.js` | 11 pass |
| `node --test --test-concurrency=2` on the receipts and annual receipts PostgreSQL files | 30 pass, 0 fail |
| `node scripts/product-e2e.mjs --fundraising-receipts` | exit 0, desktop 1440 px and mobile 320 px, axe clean, no horizontal overflow |
| `node scripts/check-repository-payload.mjs` | passed, 1,358 indexed files, 18.10 MiB |
| `npm run test:discipline` | 0 focused, 0 skipped, 0 without assertions |
| `npm test`, final, with this file present | exit 0: 4,543 pass, 0 fail, 0 skipped; serial suite 1 pass |
| `npm run check:delivery-order` | exit 0: 17 milestones, next `C1-person-merge` |
| `npm run check:delivery-order -- --start C1-person-merge` | exit 0: ELIGIBLE |

## Known gaps

- Waiting for the owner or legal: jurisdiction, exact receipt and statement wording, statement title, effective date, approval reference, and whether statements list receipted gifts. The tests use synthetic wording.
- A reader of each supported script has not approved the rendered PDF.
- Until this change hosted CI did not run the W03 browser journey, because `tests/e2e/product.spec.mjs` did not list it. It is listed now; hosted proof exists once the browser job passes on this change.
- The export's refusal above 10,000 records has no test.
- Not done: staging and customer acceptance, email delivery (W12), more currencies and jurisdictions (W14). No production data or deployment was used.
