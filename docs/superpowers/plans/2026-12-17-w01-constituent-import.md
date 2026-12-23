# W01 constituent import implementation plan

> **For agentic workers:** Use test-driven development and independently review the implementation. Keep slices in one milestone and disjoint file ownership.

**Goal:** Add production CSV import for constituent people, organizations, contact points and relationships, with reviewed preview, validation, source mapping, reconciliation, audit and replay.

**Architecture:** Extend the existing production import batch and mapping engine instead of starting a second importer. Keep people API and existing data compatible; add typed, tenant-scoped mappings through a forward migration. Use conservative source identity: no implicit name/email merges; block uncertain duplicate matches, do not overwrite changed contacts/relationships or infer consent. Use the current React/Express/PostgreSQL stack and existing styles.

**Spec:** W01 in `docs/engineering/delivery-order.json`; modular SaaS design and AGENTS.md. Work from the locally verified W00 candidate; dependent merge, staging acceptance, provider-backed recovery and release remain gated.

## Contracts

- Existing preview, commit and people mapping review endpoints remain compatible. Preview and commit accept optional `X-Entity-Type: people | organizations | contacts | relationships` (default people). Same exact CSV, source, idempotency key, batch version and source SHA must be supplied for commit. Owner/admin, CSRF and fresh authentication required; no synthetic writes.
- CSV templates: people = `external_key,display_name,first_name,last_name`; organizations = `external_key,display_name,legal_name`; contacts = `external_key,party_type,party_external_key,type,value`; relationships = `external_key,from_party_type,from_party_external_key,to_party_type,to_party_external_key,type,effective_from`. Party references use `people` or `organizations` source mappings in the same source system and tenant. Dates are ISO calendar dates. Contact type: email/phone/address/website. Relationship type: employee/owner/member/parent/partner/other. The optional `existing_party_id` field for people/organizations links an explicitly selected, exact matching active tenant party without overwriting it; no fuzzy matches or implicit merge. No imported contact verification, primary preference or consent fabricated. Unsupported changes are refused for manual review. Limit 1MiB and 1,000 rows; strict malformed/duplicate keys, count reconciliation, no raw CSV stored in batch or audit.
- Source mappings remain unique by tenant/source/type/key; each points to real correctly typed tenant record. Contacts/relationships require valid mapped parties; avoid false matches, self-links and duplicate canonical contact/active relations. Existing maps cannot silently move to another target. Apply atomically and fence changed mappings/target versions; record exact created/updated/unchanged counts and append canonical events. Replaying committed exact batch yields same result; do not allow stale/invalid preview to mutate.
- Physical deletion and automatic merge are not part of import. Correct previously imported name fields via a new reviewed import using original corrected source, and preserve history; conflicts or potentially duplicate names require human review. Document limitations of any unimplemented controlled reversal or deduplication before claiming W01 accepted.
- UI: admin/owner import action in People & organizations, select record type and source, choose bounded CSV, show template and preview counts/issues, explicit apply, completion or error, retry-safe keys, no raw PII persistence/client logs, clear stale previews on changes; use existing accessible component conventions.

## Work and proof

- [x] Typed migration + actual PostgreSQL tests for correct/incorrect typed references and tenant isolation; update version-aware verifier/tests without relaxing gates or changing past migration checksums.
- [x] Shared import engine and entity adapters, regression tests red/green for entity keys, unsupported changes, hashes, stale/invalid preview, idempotency and atomicity; preserve existing people import tests.
- [x] Role-gated API routing + frontend import journey with tests of selection, preview, invalid/failed commits, explicit apply, errors and no client request by unauthorized users. Verify build and browser behavior if available.
- [ ] Real disposable PostgreSQL import integration for people/organizations/contacts/relationships, source references, duplicates/replay and cross-tenant denial. Independent review of data integrity, auth, restore and UX. Run focused tests, production PG checks, full regression and build; record only observed results. Keep W01 in progress if critical acceptance evidence or requirements are missing.


## Evidence and remaining gate

The implemented slice supports typed people/organization/contact/relationship import, exact UTF-8 source bytes and reviewed duplicate links, stale people/organization mapping recovery, transactional commit, replay and audited corrective name re-import. Migration 23 is forward-only; typed source mappings are constrained and included in encrypted logical backup/restore. Production PostgreSQL boundary suite: 51 passed, 0 failed/skipped, including 6 real production HTTP import cases. Foundation verifier passed. Focused integrated import/route/edge/order suite: 83 passed; UI/CRM/reconciliation harness: 60 passed. Separate suites overlap and must not be added together as a unique test count.

Independent review found no additional critical tenant isolation or atomicity defect in the inspected slice. Known limits: conservative exact duplicate matching, generic privacy-safe conflict response, manual inspection of the current record before mapping acceptance, no implicit contact/relationship overwrite, and no full reviewed reversal of newly created records. Corrective import of prior name values is verified; safe retirement/compensation for created records (dependency checks, review, version fencing, immutable history and exact replay) is still required for W01 completion. Preserve source mapping and historical records; never use destructive deletion as a shortcut. W01 remains in progress. Do not start W02.

Superdesign authentication was unavailable; the UI uses the existing Wimblo design system, and actual browser launch was refused by the sandbox. Interactive desktop/mobile/keyboard and staging acceptance are unverified. W00 remote CI/recovery evidence and integration are separate gates.
