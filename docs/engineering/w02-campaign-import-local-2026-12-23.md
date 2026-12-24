# W02 campaign attribution — local implementation slice (2026-12-23)

Status: **in progress**. W00 and W01 retain local verification; W02 full milestone is not accepted. Baseline `1a16976b8deba6b8ecf4a9775dbc7035b431548e`, active Mac worktree; unrelated uncommitted dashboard candidate preserved. No commit/merge/deployment or hosted CI.

## Implemented and tested
- Exact legacy nine-column CSV and normalized/replayed summary shape retained. Exact alternate header appends optional `campaign_id`; populated value requires canonical lowercase UUID. No schema/dependency changes.
- Existing same-tenant campaign identity is required and locked; absence and other-tenant IDs refused. Historical status handling follows ordinary gifts (existence in tenant, not a new campaign/pledge equality or status policy). Review token binds exact source and campaign name/ID; posting reconciles exact stored nullable attribution. Original immutable import facts and current post-correction facts remain separate.
- UI provides optional alternate template, explicit campaign ID lookup, validated preview/confirmation and original/current campaign attribution. Legacy histories remain supported.
- Two specialists implemented disjoint backend/UI files, with an independent read-only senior review: no blocking static defects; slice PASS conditioned on runtime proof. Focused unit 45/45; isolated PostgreSQL 14/14; desktop and mobile browser journeys both PASS, schema 73, cleanup true. Browser checks exercised actual source ID lookup, preview, exact lost-response retry, reload, receipt comparison, admin history, viewer denial and overflow. First combined PG run hit rate limit in test fixture; isolated second harness retained limiter, passed. First browser run used too-strict Type label selector; corrected, final two journeys pass. No production data.
- Logs: `/Users/zackkhan/Documents/Codex/2026-09-13/enag/outputs/wimblo-w02-proof-20261223.g92mdG`.

## Remaining W02 acceptance
Split allocations and new historical pledge commitment import, exact financial reconciliation, durable source identity, duplicate/refusal/recovery and correction proof. Keep commitment and cash distinct. Unapproved historic receipt and unsupported pledge/payment facts remain refused. Pledge/campaign equality is not adopted as a new policy; domain approval if required. Reviewer recommended explicit rename/stale-source, closed campaign and grouped report cases. Full KK-EQ100, exact clean integration, production and customer acceptance are not established. Do not credit the entire milestone or increase tracked workflow meter.

Graphify bounded read-only adapter and existing efficient-delivery/Ponytail routing were verified; no local graph exists, so use narrow source inspection and do not invoke external graph indexing/inference. No measured usage savings claimed.
