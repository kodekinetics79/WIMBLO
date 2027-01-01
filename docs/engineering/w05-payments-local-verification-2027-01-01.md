# W05 payments local verification, 1 January 2027

Candidate baseline: `b894074d42ee54c6c7890c695b7f4faa43931312`. Synthetic data only. PostgreSQL checks used a disposable loopback PostgreSQL 17.10 database. Browser journeys used the production runtime at desktop 1440 px and mobile 320 or 390 px.

## Delivered scope

The implemented W05 slice includes provider-disabled planned payments, exact signed test events, partial gift refunds, postings and payouts, comparisons to gifts and dues, refunds/disputes/losses after posting, offline dues payments, Stripe test-mode hosted giving, PayPal sandbox giving, monthly-gift inspection and stopping, and payment-status reads. No live provider activation or real money movement is included.

The source audit also found an unreachable verification path: `tests/e2e/paypal-giving.mjs` existed, but `product-e2e.mjs` had no `--paypal-giving` dispatcher and the Playwright suite had no assertion for it. The command fell through to the unrelated admitted-core journey. This change adds the missing dispatch and assertion. The existing journey then ran successfully.

## Acceptance evidence

| Acceptance criterion | Evidence | Result |
|---|---|---|
| Hosted card entry | Stripe checkout is test-mode only; provider and hosted-giving PostgreSQL suites prove page limits, reservations, invoices, signed events and no direct card handling | Proved for sandbox/test mode |
| Signed events, retries and duplicate/order conflicts | PostgreSQL payment-intents, settlement, online-giving and PayPal suites; browser exact-retry and single-event checks | Proved |
| Refunds after posting and settlement reconciliation | PostgreSQL after-posting suite; payout browser journey reconciles net, refunds, disputes and losses without moving money | Proved |
| Provider-disabled and ambiguous outcomes | UI and PostgreSQL tests retain cancellation/history, show provider-disabled status and never invent Paid or a successful send | Proved |
| Browser workflow, keyboard and responsive behavior | Payment intents, settlements, sources and adjustments journeys pass at desktop and mobile; the repaired PayPal journey passes at 1440 px and 320 px with axe and no overflow | Proved |
| Real provider activation | All provider paths use test or sandbox adapters in this candidate; live activation is a separate operational gate | Not delivered |

## Commands

| Command | Result |
|---|---|
| `node --test tests/production-payment-intents-ui.test.js tests/production-payment-intents-routes.test.js tests/production-payment-settlements-ui.test.js tests/production-payment-settlements-routes.test.js tests/production-payment-sources-ui.test.js tests/production-payment-sources-routes.test.js tests/production-payment-offline-routes.test.js tests/production-payment-offline.test.js tests/production-online-giving-ui.test.js tests/production-payment-status.test.js tests/production-payments-wording.test.js` | exit 0, 96 pass |
| `node --test --test-concurrency=1 tests/integration/production-payment-intents-postgres.test.js tests/integration/production-payment-settlements-postgres.test.js tests/integration/production-payment-sources-postgres.test.js tests/integration/production-payment-after-posting-postgres.test.js tests/integration/production-online-giving-postgres.test.js tests/integration/production-paypal-giving-postgres.test.js` on PostgreSQL 17.10 | exit 0, 83 pass, 0 fail, 336.9 s |
| `node scripts/product-e2e.mjs --payment-intents` | exit 0, desktop and mobile, disabled provider, exact retry, signed simulation, role denial, keyboard and no overflow |
| `node scripts/product-e2e.mjs --payment-settlements` | exit 0, desktop and mobile, match/unmatch/rematch/post, exact retry, no money movement |
| `node scripts/product-e2e.mjs --payment-sources` | exit 0, desktop and mobile, gift comparison, stale review, unlink and exact retry |
| `node scripts/product-e2e.mjs --payment-adjustments` | exit 0, desktop and mobile, refund, dispute, release, loss, conserved balances and history |
| `node --test --test-name-pattern='PayPal giving' tests/e2e/product.spec.mjs` | exit 0, one repaired dispatcher assertion; PayPal owner connection, giving, signed webhook and disconnection at desktop and mobile |

## Release boundaries

This is local verification, not integration, staging acceptance, live-provider acceptance or release. Live Stripe/PayPal credentials, real card/bank data and production money movement were not used. The new verification-path change requires current CI before it is called integrated.
