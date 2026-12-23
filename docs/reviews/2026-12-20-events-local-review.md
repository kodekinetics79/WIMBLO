# Events · 20 December 2026

## Registration and attendance

The active Mac checkout based on ee33f5c now includes a staffed free-event workflow in the local production-mode application. An organization must have active Core and authorized Events access. Owners, administrators and staff can create events, register people, cancel with a reason and check in confirmed attendees. Only owners and administrators can close an event. Viewers cannot make changes.

A free event can have up to 10 ticket types, an overall capacity of 1 to 10,000 and a separate limit per type. Start and end times are UTC. Confirmed places include attendees already checked in. Cancellation retains history. Earlier eligible waiters receive priority within both limits. If a person was inactive when a place opened, reactivation makes that person eligible at the next allocation. No notices are sent.

[PostgreSQL verification](../../tests/integration/production-events-postgres.test.js) passed 14 checks. These included racing for the final place, rollback when an audit write failed, deactivated and deceased attendees, a reactivated waiter ahead of a newcomer, duplicate check-in, role changes, tenant boundaries and suspension. The 13 [database recovery checks](../../tests/integration/production-database-boundaries-postgres.test.js) included closed events and cancelled registrations preventing import retirement or a merge from either direction. Foundation passed 29 and persistence passed 47. The focused application checks passed 70 tests. The build, bundle provenance, 11 capability checks and test discipline passed.

The [Chrome journey](../../tests/e2e/events-registration.mjs) passed at 320 and 1,440 pixels. It created a one-place event, registered two people, dropped a successful response and recovered the same request. The waiting attendee took the cancelled place. Two check-ins left one attendance record. The test checked viewer denial and closure after reload. An uncertain request remains recoverable while the Events workspace is mounted.

Independent review identified queue priority after reactivation, navigation while Core is suspended and single-character name search. Focused corrections and re-review passed. These checks do not establish paid ticket processing, physical scanner support, external communications, a merge or deployment.

## Restricted helper access

Schema 52 records each assignment change and ties access to the membership version. Only an owner or administrator can assign an existing active helper. Closing stops check-in while leaving revocation available. A helper signs in with MFA and receives only the assigned open events and a limited roster. Normal CRM routes remain unavailable. A suspended membership requires a fresh assignment after reinstatement.

All 12 [helper database checks](../../tests/integration/production-event-helpers-postgres.test.js) passed over local HTTPS. A simultaneous staff scan and helper scan produced one attendance record. Revocation blocked both new submissions and retries. The application transaction rolled back attendance, activity and request history after an audit failure. Recovery passed 13 checks, foundation 29 and persistence 47. The full local PostgreSQL run passed 461 checks. The 146 focused checks, build, provenance, capability and test discipline checks passed.

Independent review found that retained rosters could outlive access and organizers needed sign-in guidance after authentication expired. The [Chrome journey](../../tests/e2e/event-helpers.mjs) verified automatic removal with the desktop roster and the mobile check-in dialog open. Hiding the tab clears names immediately. A populated list or visible roster rechecks every 30 seconds with an eight-second timeout. Server denial applies on the next request. No user invitations, external messages, deployment or hosted testing occurred.

## Attendee follow-up

Schema 53 links one checked-in registration to one Core task on the same person. Staff can assign a title, owner and UTC deadline before or after event closure. An owner, administrator or staff member can receive the work. No reminder, notice or external message is created. Events restricts follow-up controls to these roles. The task retains ordinary Core visibility, including viewer read access.

The [eight PostgreSQL checks](../../tests/integration/production-event-follow-ups-postgres.test.js) covered concurrent claims, actor-bound retry, role and eligibility changes, mismatched people, direct SQL denials, completion in Core, module suspension and rollback of the task and link after an audit failure. The [Chrome journey](../../tests/e2e/event-follow-ups.mjs) verified creation on a closed event, retry of an interrupted response, task ownership and deadline, completion from Core and the result in Events after reload at 320 and 1,440 pixels.

Independent review prompted two corrections. The staff list identifies unavailable registrations without disclosing a reason. Earlier tasks remain visible. A linked task cannot be reassigned to a viewer or check-in helper through Core or by a direct database change. Re-review passed. Local verification also passed 237 focused tests, 13 database boundary checks including restore after completion, 29 foundation checks and 47 persistence checks. Build, bundle provenance, capability admission, test discipline and diff checks passed.

## Sponsorship agreements and gift reconciliation

Schema 54 stores an organization’s agreement and an append-only history of benefits, attachments and releases. Active Core, Events and Fundraising access is required. Owners and administrators can create an agreement for an open event and apply whole, posted, one-time sponsorship gifts in the configured two-decimal currency. Staff can maintain the benefit checklist. An event can close before benefits are complete or a gift arrives. An inactive sponsor retains its history and an administrator can release an incorrect link.

The [sponsorship journey](../../tests/e2e/event-sponsorships.mjs) ran in Chrome at 320 and 1,440 pixels. An agreement for USD 2,000.75 initially showed zero received. Linking an existing USD 500.25 gift, retrying a lost response and reloading left USD 1,500.50 due. Unlinking restored the original balance and the gift record was unchanged. The viewer had no sponsorship controls. No payment processing, outreach or receipt issuance occurred.

All 15 [PostgreSQL checks](../../tests/integration/production-event-sponsorships-postgres.test.js) passed, including competing events, stale versions, pledge and award exclusions, future reservations, voids, refunds, a second page of eligible gifts, inactivation, suspension, tenant boundaries and audit rollback. The 14 database boundary checks included blocked merges and import retirement plus recovery of a closed event and an inactive sponsor with a refunded gift. Foundation passed 29 checks, persistence passed 47 and the focused suite passed 296. The build, provenance, capability admission and test discipline passed.

Independent review led to two changes. Inactive organizations no longer offer actions that cannot succeed. A currency change after the first agreement returns a conflict even before any gifts exist. The regression first reproduced an HTTP 400 and then passed with 409 and unchanged settings. Re-review cleared these changes.

The broader local run on schema 54 passed 3,547 application tests, one serial restart test and 484 PostgreSQL checks. The final currency correction was then verified in the focused, database and browser runs above.
