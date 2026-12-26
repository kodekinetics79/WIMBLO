# W03 integration record, 25 December 2026

W03 receipts, yearly statements, PDFs and reconciliation are part of remote `main`. This records what was integrated and what hosted CI showed. It does **not** move the ledger to integrated: the ledger holds W03 at local-verified until the tests added by `w03-local-verification-2026-12-25.md` are merged. It is not staging or customer acceptance and not a release.

| Merge | Commit on `main` |
|---|---|
| W03 receipts, statements, reconciliation (pull request 28, head `d034f7f`) | `79d7476` |

Branch commits: `7f68d45` (PDF library and fonts), `d2ca962` (policy, statements, reconciliation, PDFs), `e6ef53a` (review fixes), `b7d3b43` (warn about wording the fonts cannot draw), `5767c48` (compressed font, summary table name), `a54f205` (foundation check approves a policy), and merges of `main` into the branch: `3e1e32c`, `23f1992`, `5d76387`, `d034f7f`.

## Hosted runs seen (`gh pr view 28`, `gh run list`, repository kodekinetics79/WIMBLO)

| Run | On | Result |
|---|---|---|
| [51876896143](https://github.com/kodekinetics79/WIMBLO/actions/runs/51876896143) | pull request 28 at `d034f7f` | application, browser, accessibility, database: success. CodeRabbit: skipped |
| [51880313069](https://github.com/kodekinetics79/WIMBLO/actions/runs/51880313069) | push of `79d7476` to `main` | success |

The database job runs every file in `tests/integration/`, so it ran the W03 PostgreSQL tests as they were at that commit. The browser job does not run the W03 journey.

## Not integrated

The tests and evidence on branch `docs/w03-close` (first committed as `36963e4`, review fixes after it). No product code, migration or dependency changed. That branch also lists the W03 journey in `tests/e2e/product.spec.mjs`, so the hosted browser job will run it there.

## Known gaps

See `w03-local-verification-2026-12-25.md`.
