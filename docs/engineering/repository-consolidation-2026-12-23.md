# Wimblo repository checkpoint — 23 December 2026

Purpose: align the canonical GitHub main source with the latest verified local development tree without invoking hosted tests, deployments, or paid services. No production release or acceptance claim. The application source baseline is W01 candidate `50793fa5ae9ee80481680d58744aa73fa0b8505c`; prior source and test evidence are in W00/W01 verification documents. This checkpoint includes the outstanding engineering review records and plan; historical metrics remain attributed to their own tested sources.

## Integration boundary

The main source was reconciled locally from `2d6916ca0a44743a94157956057044a7f8aa0f52` with the advanced local branch. W00/W01 remain **local-verified** in the delivery ledger; no exact-SHA hosted CI or production acceptance is represented. All 11 modules run locally; 91/95 tracked workflows remain locally verified. W02 gift/pledge history now has local campaign mapping, split allocation and historical pledge commitment slices on the schema 75 candidate plus a forward schema-76 trusted-actor and exact-replay repair; clean integration and acceptance remain open. Quotes remain internal, provider delivery/payment remains simulated. Existing W00/W01 test evidence is retained; changing documentation and the Git deployment gate does not change application code.

## Preservation and remaining reconciliation

Independent review supports a source checkpoint, but not deletion or a claim of complete legacy integration. The private retention bundle and all dirty legacy worktrees remain intact. Core CSV and task behavior has prior recorded functional review. Older marketing/volunteer, payments/intelligence, events, membership/service and parent audit work must not be copied over the newer schema 73. Evidence of potentially unique requirements: marketing non-revenue posted gift attribution; membership plan grace periods/effective status; service pinned SLA/business-minute calculations; event check-in reversal/payment attribution. Verify against current requirements and reimplement only material gaps using forward-compatible migrations. Old UI variants are retained, not overlaid blindly. Historical open foundation/import PRs require separate reconciliation and should not be treated as merged by this checkpoint. No destructive cleanup.

## Cost boundary

Automatic Git deployments are disabled in versioned Vercel configuration for all branches; existing deployment remains unchanged. All newly introduced commits have skip-CI markers, and existing GitHub automation only triggers on push and pull requests. No production data, providers, hosted test jobs, Vercel builds, or deployments authorized. Use a normal fast-forward only; do not force or bypass protections. Verify actual remote SHA and hosted status after the push, and preserve local-only/release evidence distinctions.
