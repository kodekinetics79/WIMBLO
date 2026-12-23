# Core duplicate review and merge · 20 December 2026

## Decision

Keep this candidate local. Merge review covers two active records of the same type without dependent work. It preserves the original identity and history, keeps survivor fields unchanged and records the operator's decision. Moving gifts, documents, grants or other dependencies remains outside this workflow.

## Baselines and branch reconciliation

- GitHub main and the clean Mac release checkout matched `ee33f5c50365b57c480ed1ec7c26b3ffee375acc`. [CI 50340292280](https://github.com/kodekinetics79/WIMBLO/actions/runs/50340292280) passed. A fresh local production build and provenance check passed. The clean checkout passed 2,685 application tests and one separate process restart.
- The candidate uses `feat/core-merge-20261218` on the same commit with local modifications and untracked source. A Git diff alone omits these new files. Migration 31 is local. Preserve published versions 1–30.
- [Draft 4](https://github.com/kodekinetics79/WIMBLO/pull/4) and [draft 5](https://github.com/kodekinetics79/WIMBLO/pull/5) passed CI on `21b65439` and `5a5679c1`. Both trail main by 15 commits. A local merge simulation of draft 4 reported 29 conflicting files. The drafts change migration 22 and assign 23–25 to other work. The draft ledger checks passed for starting W01 and returned HOLD for merging it. Main uses the December 18 production plan and lacks that draft's checker.
- Preserve the draft work. Port approved changes selectively with fresh forward migrations. Retain main's CSV mapping, grant, audit and document protections. Check typed reversal against grant applications, private documents and merge history. Require one combined upgrade, restore, race and browser run on an independently reviewed candidate.
- Other local checkouts contain work on volunteer, marketing, payments, events, membership and service. No other module is promoted.

## Local repairs and proof

- A populated document restore failed while PostgreSQL still had pending deferred checks. Force document and gift checks before re-enabling triggers. A failed validation rolls the restore back. Preserve diagnostic details and original SQLSTATE on commit refusal.
- Detect missing receipts even if only typed events or audit records survive. Keep legacy records with no typed merge history readable and unresolved. Protect survivor subtype and subject keys while permitting normal edits.
- Capture export and digest in the same read-only repeatable-read transaction. A regression commits a merge between export and digest and proves the archive retains one consistent state.
- Use a partial index and avoid resolving references when the tenant has no merged records. Keep tenant checks and grant-link validation. Both query-plan fixtures passed within their existing timeouts. Large tenants with substantial merge history still require performance characterization.
- Search changes clear the prior survivor choice. Blocked reviews suppress the reason field. The new controls explain the reason length and require explicit confirmation. Direct create and update must never manufacture a merged identity.

## Remaining gates

The application checks exact object versions, but runtime custody grants still allow broad raw metadata writes. Tighten those grants with separate restore authority. Confirm retention and holds before provider deletion and reconcile unknown outcomes. Reusing the original local bucket proves access to existing bytes. Independent provider-byte restoration, hosted scanning, operational readiness and customer acceptance remain open.

Daybreak identified the repository and returned no earlier scans or findings. No new cloud scan was run. No live provider, tenant import, deployment or production database was used. Require fresh CI on the actual integrated code and authorized staging review before release.

## Verification record

Local Node 24, PostgreSQL 17, MinIO and Chrome used disposable data. The working file fingerprint is SHA-256 of each sorted changed non-document path, NUL and raw SHA-256 of its content, concatenated and hashed once, including untracked source.

`7c10698f22459a7b4b67484e45577a8265a30025176cf7e4f9b2c93a8ea93877`

| Gate | Result |
| --- | --- |
| Production build and provenance | Passed |
| Application and serial restart | Passed (2742 + 1) |
| PostgreSQL integration | Passed (137) |
| Foundation checks | Passed (29) |
| PostgreSQL and MinIO recovery | Passed (47) |
| Core browser suite | Passed (10) |
| Final browser merge retest | Passed (1) |
| Accessibility audit | Passed |
| Capability, test discipline and runtime dependency audit | Passed (4) |

The full browser suite and PostgreSQL integration suite ran before the final search, focus and retry refinements. The focused retests cover the changed paths. The final desktop and mobile merge journeys check keyboard preview, conflict, ambiguous response, replay, retained record and viewer denial. The separate accessibility script includes synthetic screens. No WCAG certification is inferred. The legacy PostgreSQL harness passed 85 tests before the final edits. These suites overlap.

Use `npm test`, `npm run verify:postgres-boundaries`, `npm run verify:postgres-foundation`, `npm run test:postgres`, `npm run verify:postgres`, `npm run test:e2e`, `npm run audit:a11y`, `npm run build`, `npm run check:bundle-provenance`, `npm run check:capability-admission`, `npm run test:discipline` and `npm audit --omit=dev --audit-level=high` to reproduce on isolated fixtures. Use `node --test --test-name-pattern='reviewed merge' tests/e2e/product.spec.mjs` for the focused browser check.
