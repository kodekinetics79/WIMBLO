# C1 person merge local verification, 1 January 2027

Candidate baseline: `d1a5cd8fce55320115237d01129fe8627745ff48` (`origin/main` before this evidence commit). Verification used synthetic data only against a disposable loopback PostgreSQL 17.10 database on `127.0.0.1:57733`.

## Delivery history

The C1 slices were merged through pull requests [#46](https://github.com/kodekinetics79/WIMBLO/pull/46), [#48](https://github.com/kodekinetics79/WIMBLO/pull/48), [#50](https://github.com/kodekinetics79/WIMBLO/pull/50), [#52](https://github.com/kodekinetics79/WIMBLO/pull/52) and [#53](https://github.com/kodekinetics79/WIMBLO/pull/53). Each pull request records successful application, browser, accessibility and database checks. The resulting merge commits are ancestors of the candidate baseline.

## Acceptance evidence

| Acceptance criterion | Evidence | Result |
|---|---|---|
| The survivor’s lists and totals equal both records; gifts, receipts, annual receipts, statements, audit records and hashes are not rewritten | PostgreSQL: “two donors with money merge; no money row changes”, “annual receipts: the survivor covers the group; the retained person only by replacement”, “statements: an earlier record’s statement must be voided first”, “the whole history restores equal, with old and new merges”; route: “every record outside the merge itself is unchanged and totals agree to the cent” | Proved |
| Blocking conflicts are named and the restrictive outcome is preserved | PostgreSQL: “blockers: relationship across groups, deceased, self, foreign person, merged person”, “more than 50 combined tags or lists block the merge”; route: every blocker case from `NOT_ACTIVE` through module unavailable; PostgreSQL: “‘no’ still wins” | Proved |
| Only an owner or administrator merges after preview and reason; tenant checks hold; later work names the merged person while existing work can continue | PostgreSQL: “replay, reused key, forged and stale reviews, forged SQL and tenant isolation”, “retained, ended and disabled-module history on either participant no longer blocks”, “revoked actor, a viewer and a suspended Core workspace are refused”; route: “only the owner or administrator of this workspace may merge”, “a name, status or new contact refused on a merged record says where the person went” | Proved |
| Every person reference declares merge behaviour, with a real database test that fails on an undeclared reference | PostgreSQL: “unknown incoming party references in any schema fail eligibility closed”; person-merge UI and route suites | Proved |

## Commands

| Command | Result |
|---|---|
| `node --test tests/delivery-order.test.js tests/production-crm-merge-ui.test.js tests/production-merge-modules-screens.test.js tests/production-merge-events-screens.test.js tests/production-capability-admission.test.js tests/production-merged-record-link.test.js` | exit 0, 76 pass |
| `node --test --test-concurrency=1 tests/integration/production-crm-merge-postgres.test.js tests/integration/production-crm-merge-history-postgres.test.js tests/integration/production-merge-on-postgres.test.js` on PostgreSQL 17.10 | exit 0, 81 pass, 0 fail, 154.8 s |
| `gh pr view` for pull requests 46, 48, 50, 52 and 53 | all merged; recorded checks successful |

The first PostgreSQL attempt used a disposable PostgreSQL 16 cluster and failed because that version does not support the checkout’s `GRANT ... MAINTAIN`. The same tests passed after replacing it with PostgreSQL 17.10. That attempt is a harness-version mismatch, not a C1 defect.

## Boundaries

This record proves the candidate baseline and disposable-database behavior. It does not replace hosted CI for any later evidence-only change, staging acceptance, deployment, operational recovery or customer acceptance. This candidate adds engineering evidence only and changes no application code, schema or test.
