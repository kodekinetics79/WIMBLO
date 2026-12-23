
## Local schema 66 • Service cases (5/9)

Chrome at 320 and 1,440 pixels verified intake, routing between two queues, assignment after an interrupted reply, recovery from a competing staff edit, and seven retained changes through reopening. A viewer could neither open Service nor use its case API.
306 focused tests, 16 PostgreSQL case checks, 20 database boundary checks and 47 persistence checks passed. The application recovered the same case and assignment after restarting its local HTTPS listener and rebuilding the services. Tests blocked a stale queue change, assignment to a former staff member, and CRM merges or import reversals that would remove the case history.

An invalid JSON revision could round to a valid integer. The app now validates source number tokens in Service commands. A raw request regression reproduced the issue and passed after correction. The app restart reused the same local database and Node process.

Logs in /tmp/wimblo-targets.O9DqTv/{su66b,sp66,sw66,sb66,sf66,gate66,g66b}. .superpowers/service-cases-20261220/manifest records the local file hashes. Independent senior review, build, bundle provenance, catalog, test discipline and diff gates passed. Local evidence only. Wimblo_Module_Review.html v36.

## Local schema 67 • Service deadlines (8/9)

Chrome at 320 and 1,440 pixels verified that a waiting case stayed overdue, a retry escalated it once, and both queue counts opened the correct cases. Closure preserved its last deadline. Reopening started without a deadline or an active escalation.
329 focused tests, 28 Service PostgreSQL checks, 20 database boundary checks and 47 persistence checks passed. Independent review identified an outdated deadline check when a read had to wait for a database lock. Service now reads the server time after acquiring the lock. A PostgreSQL test held the request until its deadline passed, then verified the overdue count. Staff can refresh an empty list without losing the selected filters. Slower loading also exposed a filter that could cancel the queue request. A Chrome test held that response back and confirmed that filters waited for the available choices.

Chrome exposed a queue-loading race on an early owner filter edit. The UI now waits for the initial choices before allowing edits. The rerun holds the queue response behind the case list, checks disabled controls, then applies three filters and confirms the saved assignment. The read clock uses PostgreSQL statement time after lock acquisition. The regression proves the reader was blocked before the deadline and checks both the overview and list after release. The UI shows when to refresh case lists and details. The first test fixture created an unresolved second promise on resubmission. Its workers were stopped, then the corrected shared fixture verified that the assigned case displays after filtering. The final focused suite completed with 329 passes.

Logs in /tmp/wimblo-targets.O9DqTv/{su67d,sp67b,sw67c,sb67,sf67,gate67c}. .superpowers/service-deadlines-20261220/manifest records the local file hashes. Independent senior review, build, bundle provenance, catalog, test discipline and diff gates passed. Local evidence only. Wimblo_Module_Review.html v37.

## Local schema 68 • Service tasks (9/9)

Chrome at 320 and 1,440 pixels verified that retrying a lost reply created one linked task. Updating the task in Core changed the status shown in Service. The task title was visible in Core and the private case history stayed in Service.
353 focused tests, 39 Service PostgreSQL checks, 20 database boundary checks and 47 persistence checks passed. Tests covered cross-tenant denials, role changes, duplicate requests, rollback on audit failure and keeping a link after case closure.

All three Service Chrome journeys passed at both widths. The overlapping Core regression set passed 142 checks. Event follow-up passed eight PostgreSQL checks and its Chrome journey. A fresh listener and pools recovered the task and request. Review found a stale directory after a dialog closed. A regression reproduced it before the fix. Every task read now refreshes the owner list. Ordinary Core tasks retained their existing assignment rule.

Logs in /tmp/wimblo-targets.O9DqTv/{su68c,sp68,sw68c,sb68,sf68,gate68c,core68c,event68pg,event68web}. .superpowers/service-tasks-20261220/manifest records the local file hashes. Independent senior review, build, bundle provenance, catalog, test discipline and diff gates passed. Local evidence only. Wimblo_Module_Review.html v38.
