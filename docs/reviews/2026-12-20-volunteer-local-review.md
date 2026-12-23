# Volunteer · 20 December 2026

## Opportunities, shifts and reservations

Schema 55 uses tenant-scoped opportunities, shifts, signups, activities and request records. Staff can schedule shifts and reserve places for active CRM people. A viewer can read schedules. Helpers cannot access them. Closing stops reservations and promotions. Staff can still cancel a signup with a reason. All activity stays local. A signup does not create service hours, a message or a public account.

The [Chrome journey](../../tests/e2e/volunteer-scheduling.mjs) passed at 320 and 1,440 pixels. Two authenticated tabs requested the final place together. One person was confirmed and one waited. After cancellation the waiting person took the place. The original cancellation reply was interrupted and an exact retry verified the same result. Reload and closure preserved the roster and history. A viewer could not write.

The [database checks](../../tests/integration/production-volunteer-postgres.test.js) covered overlap across opportunities, adjacent shifts, ineligible people, capacity races, rollback, suspension and reactivation. Four volunteers regained eligibility in reverse order, then cancellation filled three open places in the original queue order. The response identifies the first promotion. The roster and history show all promotions. A direct cancellation with a matching activity failed at the deferred check when it left an eligible volunteer waiting.

Independent review prompted a generic unavailable label and precise UTC display. The final local run passed 14 scheduling database checks, 15 database boundary checks, 29 foundation checks, 47 persistence checks and 188 focused tests. The restore fixture now includes the seventh module record. The build, bundle provenance, 12 capability checks, test discipline and diff checks passed.

## Recorded service and independent approval

Schema 56 keeps submissions, decisions, corrections and reversals as immutable revisions. A staff member, owner or administrator can enter completed service on a confirmed signup. The interval must use exact UTC minutes, fall within the shift and end by the current time. Pending and approved totals are separate for each opportunity. Only a different owner or administrator can review a submission. This protects the submitting account from approving its own entry. The roster alone never creates a claim.

The [Chrome journey](../../tests/e2e/volunteer-hours.mjs) verified a closed historical shift at 320 and 1,440 pixels. A reviewer rejected a 90-minute entry. Staff corrected it to 75 minutes. An interrupted approval kept the request in memory and disabled opportunity navigation and refresh until the reviewer resumed it. An exact retry and reload showed 75 approved minutes and none pending. An approved signup could not be cancelled. An administrator reversed the approval with a reason, released the cancellation and verified zero totals with all five revisions retained. The scheduling journey also passed again.

All 12 [PostgreSQL checks](../../tests/integration/production-volunteer-hours-postgres.test.js) passed, including cross-midnight service, independent review, cancellation protection, competing approvals, audit rollback and suspension. The 15 boundary checks covered recovery in reverse insertion order, duration consistency, prohibited self-review and cancellation. The local run also passed 214 focused tests, 29 foundation checks, 47 persistence checks, build, provenance, 12 capability checks, test discipline and diff checks. Independent review cleared the retry safeguards and corrected approval text.

## Restricted self-service for upcoming shifts, schema 57

Owners and administrators explicitly associate one active MFA helper account with one active CRM person on an open opportunity. This is independent of the Events roster. The helper can reserve or cancel that person’s future shifts only. The scheduling transaction owns overlap, capacity, queue ordering and promotion. Replaying a request rechecks access first. No invitations or public links.

Verified locally on the current worktree with synthetic fixtures. 268 focused tests, 16 self-service PostgreSQL checks and 16 database boundary checks passed. Tested cross-tenant scope, competing staff and helper requests for the last place, retries, audit failure rollback, inactivity, closure, module suspension and role changes. Chrome at 320 and 1,440 pixels verified the desk switch, explicit grant, signup, staff waitlist, interrupted cancellation and retry, single promotion visible to staff, automatic loss of the open view after revocation, refused replay, viewer denial and keyboard use. Scheduling, hours and Events helper journeys passed again. Build, bundle provenance, admission, test discipline, whitespace, foundation, local PostgreSQL and object storage recovery passed.

Independent review found that a grant restored against an older membership could reactivate on a later role change. The migration now rejects grants beyond the current membership version and the restore test exercises this. Recovery requires synchronized membership records from the control plane. Quiet refresh now removes outdated confirmation text and unresolved writes block a return to the check-in desk. Reviewed again after correction. No merge, hosted proof or production approval.

## Personal shift reminders in the signed-in workspace, schema 58

One open future shift can have one notice window of 1 to 10,080 whole minutes, configured or disabled by its coordinators. Personal preference defaults off and is bound to a current individual opportunity grant. The helper list and shift detail calculate notices on server reads from the current time, latest rule, current opt-in, active assignment and confirmed signup. Refresh occurs on return to the page and at most 30 seconds between ordinary visible checks. No queued work, push notifications, email, SMS or external delivery.

Chrome passed at 320 and 1,440 pixels for private reminders and full self-service. Staff chose three days for a shift scheduled two days ahead. There was no reminder until explicit opt-in. A dropped reply, exact retry, reload, withdrawal and denial of staff consent writes passed. 312 focused tests, 28 self-service and reminder PostgreSQL checks and 16 boundary checks passed. Tests cover waitlists, promotion, reassignment, suspension, inactive people, rollback, rule disablement, conflicting changes and restore. The new preference FK rejects standalone truncation before immutability triggers run. The test now asserts both the FK rejection and rejection of truncating both tables together. Build, provenance, admission, discipline, whitespace, foundation, PostgreSQL and object storage verification passed.

Independent review identified disclosure through operator audit. Reproduced with an authenticated owner regression. The operator, Core and control tenant audit queries now omit private reminder choices before cursor pagination. Both owner HTTP views still show the coordinator's rule, with private preference absent. Internal audit and request receipts remain available to trusted database infrastructure. Review cleared the correction. Local only, no merged or production acceptance.

Full npm test passed 3,656 checks and one serial restart test with no skips.
