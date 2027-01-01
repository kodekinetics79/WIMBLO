# W04 consent local verification, 1 January 2027

Candidate baseline: `1e7b7b3147e5dbbd730ca035442ca336c54da0eb`. Synthetic data only. PostgreSQL tests ran against disposable loopback PostgreSQL 17.10; browser journeys ran in the production runtime at desktop 1440 px and mobile 320 px.

## Delivered scope

The current W04 slice delivers purpose- and channel-specific contact consent, contact suppression, party-wide do-not-contact holds, consent history, execution-time contact checks, merge-group precedence, source/provenance fields in the marketing record, CSV preference handling within the existing import boundary, and role/audit controls. It does not advertise or implement the larger privacy-request, erasure or retention-review design. Those remain future W04 scope and were not added here.

No owner-approved retention periods, privacy response interval, identity-check procedure, refusal codes, jurisdiction policy or legal decision on retained receipt names is recorded in the repository. Those are external policy decisions, not safe defaults to invent.

## Acceptance evidence

| Acceptance criterion | Evidence | Result |
|---|---|---|
| Preserve purpose-specific consent and source or provenance | PostgreSQL: “email, phone and address each keep their own answer; a changed value asks again”; UI: decision history retains the documented reason, source versions and recorder | Proved for the delivered contact permission and email marketing slice |
| Enforce effective preference and suppression at execution | PostgreSQL: “a hold blocks preview, approval and run, and the database refuses a written-around campaign”, “an opt-out and a send never cross: whichever commits first is seen by the other”; browser: suppressed state is not eligible and no send control is offered | Proved |
| Keep the most restrictive answer across merged people | PostgreSQL: “a no on an earlier record offers no yes until a no and then a yes are recorded”; consent design decision 24 | Proved |
| Reject stale, forged, cross-tenant or over-privileged changes | PostgreSQL and route tests cover exact versions, CSRF/recent sign-in, viewer/helper denial, staff limits, tenant isolation, append-only history and restore | Proved |
| Browser workflow, keyboard and responsive behavior | `node scripts/product-e2e.mjs --contact-permissions`: desktop and mobile, axe clean, no overflow; `node scripts/product-e2e.mjs --marketing-consent`: both viewports, keyboard, role denial, exact retry, persisted history and no sending | Proved |
| Privacy request review, erasure and retention | No policy values or approved legal decision are recorded; these workflows are not exposed in the candidate | Not delivered; W04 remains partial |

## Commands

| Command | Result |
|---|---|
| `node --test tests/production-contact-permissions-ui.test.js tests/production-contact-permissions-routes.test.js tests/production-marketing-consent-ui.test.js tests/production-marketing-consent-routes.test.js tests/production-marketing-consent-schema.test.js tests/production-screen-guide.test.js tests/production-operating-brief-ui.test.js` | exit 0, 92 pass |
| `node --test --test-concurrency=1 tests/integration/production-contact-permissions-postgres.test.js tests/integration/production-marketing-consent-postgres.test.js` on PostgreSQL 17.10 | exit 0, 40 pass, 0 fail, 207.9 s |
| `node scripts/product-e2e.mjs --contact-permissions` | exit 0, desktop 1440 px and mobile 320 px, axe clean, no horizontal overflow |
| `node scripts/product-e2e.mjs --marketing-consent` | exit 0, both viewports, keyboard and exact-retry journeys complete, no sending |

## Release boundaries

This is local verification, not integration, staging acceptance, release or customer acceptance. The merged consent commits have hosted CI evidence, but this evidence change must receive its own CI before it is called an integrated current revision. Privacy requests, erasure and retention remain blocked on owner policy and legal decisions.
