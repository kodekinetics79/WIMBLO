# Design: merge with history (C1) and the whole-person page (C2)

Date: 2026-12-25. Code read at commit 3155d85. Status: design only; no code, database, browser or test was run.

Binding input: roadmap decisions 12-21. Where the code or an earlier design disagrees, section 5 says so.

Marks: **[I]** means inferred, not read in the code; check it before building on it. Everything else was read in the source. File references use `SP` = `server/production`, `PS` = `server/persistence`, `UI` = `src/production`. "Person" means a person or an organization (`parties` row) unless stated.

## 1. Summary of choices

1. **Almost nothing moves.** Every existing row keeps its original person ID. Reads expand a person to a *group*: the survivor plus every record merged into it, directly or through a chain. The only records a merge changes are the two `parties` rows, the two `crm_subjects` versions, and the survivor's profile (tags, lists and blank fields are filled in).
2. **Two small database functions** resolve people from the existing `crm_party_merges` table. No view, no new column, no copied survivor ID.
3. **New work goes to the survivor.** A new row naming a merged person is refused. Finishing work already in progress on an old row (void, refund, cancel, complete, renew) stays allowed.
4. **A merge is blocked only when a person must decide something first**: overlapping memberships in one plan, two live registrations for one event, two live places on clashing shifts, an active relationship between the two, a live self-service login on the source, a living/deceased mismatch, or too many combined tags or lists.
5. **Money rows are untouched.** Group totals are sums over the group. A payment toward an old pledge is recorded on the survivor, which needs one foreign key change (section 2.5).
6. **No undo.** The preview, typed reason and conflict list are the protection.
7. **C2 needs no schema change of its own.** It adds person filters to existing module lists, a thin section list endpoint, and `id` in the address.
8. **Reads ship before the new merge is switched on**, so no user can merge history that a screen would then lose.

## 2. C1: merge with history

### 2.1 What exists today

- `crm_party_merges` (PS/migrations.js:2111) is insert-only, has `UNIQUE(tenant_id, source_party_id)`, an index on `(tenant_id, target_party_id)`, full snapshots of both people, and a check that allows only policy `unreferenced-v1`. The tenant runtime role can only SELECT it.
- `wimblo_crm_merge_review` (newest version PS/paymentMigrations.js:173) makes a pair ineligible if either side has any reference, any owner, or any earlier merge. The user sees one generic message (SP/crmMergeService.js:11).
- `wimblo_crm_merge_reference_guard` refuses **every** insert, update and delete that touches a merged person, directly or through a gift, subject, grant, receipt, document or job. This is right while merged people have no history. It would freeze that history once they do: a merged donor's gift could not be refunded.
- `wimblo_crm_merge_validate_restore` requires each person to take part in only one merge and the source to have no references.
- `wimblo_crm_merge_inventory_ok` compares a fingerprint of the public schema with the value pinned by the latest migration. Any unpinned change makes merges ineligible. **Keep this.**
- `wimblo_crm_write_gate()` takes a transaction lock per tenant. A statement trigger calls it before writes on the CRM and module tables, so those writes already run one at a time against a merge.

### 2.2 Inventory of person references

Rules used in the tables:

- **Map**: the row keeps its ID; reads use the group; new rows naming a merged person are refused.
- **Child**: no person column, or one that must equal its parent's; it follows the parent. Inserts under an existing parent stay allowed after a merge.
- **Fill**: survivor's current-state record is updated once, during the merge.
- **Block**: named conflict in section 2.4. All other rows in that table use Map.
- **Internal**: part of the merge machinery.

**Core and sales** (PS/migrations.js)

| Column | Line | Rule | Why |
|---|---|---|---|
| `people.party_id`, `organizations.party_id` | 449, 463 | Internal | The retained original identity. Survivor's names and details win; differences are shown in the preview |
| `contact_points.party_id` | 504 | Map | Marketing consent has a foreign key on `(tenant, contact, party)`, so moving a contact with consent fails. Addresses are unique in the tenant, so a merge cannot create duplicates |
| `relationships.from_party_id`, `to_party_id` | 521-522 | Map, Block if the two are actively linked to each other | Rows are changeable, but the other ends keep their meaning when resolved |
| `leads.party_id`, `opportunities.party_id` | 599, 624 | Map | Could be moved, but stage history and subjects refer to the same record; reading is enough |
| `crm_subjects.party_id` | 687 | Map | One subject per person; tasks, notes and documents hang on it. Identity is fixed by trigger |
| `crm_activities`, `crm_tasks`, `crm_task_events`, `crm_notes`, `crm_note_revisions`, `crm_attachment_links`, `crm_ownership_events`, `crm_documents`, `crm_document_scans`, `crm_document_revisions` (`subject_id` or through a document) | 721-824, 2050-2071 | Child of the subject | Append-only or versioned. An open task on the source can still be completed; new tasks go to the survivor's subject |
| `party_events.target_id` and details | migration 13 | Map | Append-only history |
| `crm_import_source_mappings.target_subject_id`, `party_subject_id`, `person_target_id`, `organization_target_id`, `contact_target_id` | 912, 2839, 2874-2877 | Map | Proof of the import. **A later import whose source row maps to a merged person must resolve to the survivor before it writes.** Import reversal of a merged person stays refused, as today |
| `crm_party_profiles.party_id` | 2513 | Fill | Tags and lists drive directory filters; leaving them on the source would drop the person from lists. Source profile stays as it was |
| `crm_notices.party_id` | 2774 | Map | Outgoing notice about that exact record |
| `crm_party_merges.source_party_id`, `target_party_id` | 2114-2115 | Internal | The map |
| `crm_saved_reports.definition`, `durable_jobs.payload` (IDs inside JSON text) | 2270-2280 | Map | Resolve when the report or job runs. Jobs already reload the gift; `partyId` in the payload must not decide anything **[I]** |
| `sensitive_audit.target_id` and details | platform | Map | Never rewritten |

**Fundraising and grants**

| Column | Line | Rule | Why |
|---|---|---|---|
| `fundraising_pledges.party_id` | 1139 | Map | Party is fixed by trigger |
| `fundraising_gifts.party_id` | 1165 | Map | Locked once receipted (migration 27). Moving only the unlocked ones would give two rules for one table |
| `fundraising_receipts.party_id` | 1220 | Child of the gift | Issued snapshot is frozen |
| `fundraising_annual_receipts.party_id` | 1691 | Map | Issued snapshot is frozen; see 2.5 |
| `fundraising_recognition_events.party_id` | 3704 | Map | Append-only. A withdrawal must keep the grant's person ID |
| `fundraising_gift_allocations`, `_annual_receipt_gifts`, `_fiscal_assignments`, `_gift_adjustments`, `fundraising_events` | various | Child of the gift, receipt or pledge | No own person decision |
| `grant_applications.funder_party_id` | 1417 | Map | Could be edited by staff later; no need to move |
| `grant_documents`, `grant_milestones`, `grant_gift_links`, `grant_events` | various | Child of the grant | |

**Events, volunteering, marketing, membership, service, payments**

| Column | Place | Rule | Why |
|---|---|---|---|
| `event_registrations.party_id` | 4000 | Map, Block | One live place per person per event; the unique index cannot see two IDs |
| `event_sponsorships.party_id` | 4498 | Map | Unique by event, sponsor and title. Two agreements with one title may both be real; keep both |
| `event_activities`, `event_follow_ups`, `event_sponsorship_actions` | | Child | |
| `volunteer_signups.party_id` | 4819 | Map, Block | Same as registrations, plus overlapping times |
| `volunteer_self_access.party_id` | 5225 | Map, Block | Gives a login access to a person's shifts |
| `volunteer_hour_events`, `volunteer_activities`, reminder rows | | Child of the signup | Reminder preference rows belong to the login **[I]** |
| `marketing_contact_events.party_id`, `contact_id` | 5740-5741 | Map | Append-only consent evidence |
| `marketing_recipients.party_id`, `contact_id` | 6034-6037 | Map | Frozen list of an approved campaign version |
| `membership_terms.party_id` | PS/membershipMigrations.js:46 | Map, Block | Append-only versions must keep the same person |
| `membership_dues`, `membership_renewal_requests`, `membership_access_events` | | Child of the enrollment, Block for live access | |
| `service_cases.party_id` | PS/serviceMigrations.js:46 | Map | Append-only versions. Two open cases may both be real |
| `service_case_tasks` | | Child of the case | |
| `payment_intents.party_id` | PS/paymentMigrations.js:25 | Map | Append-only versions; administrator-only by row policy |
| `payment_events`, `_settlements`, `_postings`, `_source_events` | | Child of the intent | |

**Planned tables (from the W03/W04 and W08-W13 designs; not in the code)**

These designs say "keep merges blocked". Decision 13 replaces that once C1 is built. A table built *before* C1 (W03, and any of W08, W09, W13 that goes ahead) ships with the block; C1 replaces it with the rule below. A table built *after* C1 ships with its rule and test from the start.

| Planned column | Rule | Note |
|---|---|---|
| W03 `fundraising_giving_statements.party_id` | Map | Issued statements unchanged. One-per-year index cannot see a group; see 2.5 |
| W03 `fundraising_giving_statement_gifts` | Child | Its trigger requires a gift of the same party; must compare groups |
| W03 `fundraising_document_files` | Child | |
| W04 `contact_preference_events.party_id`, `contact_id` | Map | Append-only; section 2.4 consent rule |
| W04 `party_contact_holds.party_id` | Map | A hold on any member applies to the whole group |
| W04 `contact_preference_conflicts.contact_id` | Map | Open conflicts show on the survivor |
| W04 `crm_privacy_requests.party_id` | Map | Export and erasure must cover the group. **Block** a merge while either side has an open erasure request |
| W04 `parties.erased_at` | Block | An erased record cannot be a source or target |
| W04 `suppressed_addresses` | None | Keyed by address, not person |
| W04 `crm_retention_reviews` party list | Map | Frozen list; resolve on use |
| W08 `grant_outcomes`, `grant_outcome_results` | Child of the grant | |
| W09 `membership_suspensions` | Child of the enrollment | A suspended term still counts for the overlap rule |
| W10 `volunteer_qualifications.party_id` | Map, Block | One record per person and type: block if both hold a current record of the same type **[I]** |
| W10 `volunteer_attendance` | Child of the signup | |
| W13 `service_case_notes`, `service_case_clocks`, possible `service_case_links` | Child of the case | |

### 2.3 Resolving merged people

Two functions, both `LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,public`, both filtering on `wimblo_current_tenant()`:

```sql
-- First element is always the survivor. Unknown or unmerged ID returns ARRAY[p].
wimblo_crm_party_group(p uuid) RETURNS uuid[]
-- One row per merged person in the tenant, with its final survivor.
wimblo_crm_party_survivors() RETURNS TABLE(party_id uuid, survivor_party_id uuid)
```

`wimblo_crm_party_group` walks up from `p` through the unique source index to the survivor, then walks down through the target index to all members. Both walks are recursive CTEs that carry the visited IDs and stop on a repeat or at depth 50. At depth 50 the function raises an error instead of returning a partial group, because a partial group would show wrong totals.

**Chains.** A into B, then B into C, is allowed. Drop today's "neither side took part in an earlier merge" rule. New rule: both sides are active, not import-retired, and not erased.

**Cycles cannot form.** A source becomes `merged` for good (trigger), and a target must be active at commit under the tenant lock. The visited-ID stop is only for damaged data; restore validation also rejects a cycle.

**How a query uses it.** Resolve once at the start of the session, then pass the array:

```sql
-- helper: SP/partyGroup.js, resolveParty(session, tenantId, partyId)
--   -> {survivorId, ids, merged}
SELECT public.wimblo_crm_party_group($1) AS ids;
-- module query: was party_id = $2
... WHERE tenant_id = $1 AND party_id = ANY($2::uuid[])
```

This uses the existing `(tenant_id, party_id, ...)` indexes. Lists ordered by date read each member's range and sort; groups are normally two or three records. Check the plan with `EXPLAIN` in the integration test for gifts. Do not call the function inside a `WHERE` clause per row.

Grouped reports that count or group by person join `wimblo_crm_party_survivors()` once and use `COALESCE(s.survivor_party_id, x.party_id)`. That covers `COUNT(DISTINCT g.party_id)` donor counts in SP/fundraisingSummary.js:37-39. It costs one scan of the tenant's merges.

Why not a view: a view would need `security_invoker` set and its own grant and drift coverage. `wimblo_crm_%` functions are already covered by the fingerprint. Why not a stored survivor column: it would need rewriting on every chained merge, in a table that is meant to be insert-only.

**Row security and roles.** Runtime roles can already SELECT `crm_party_merges`, whose policy limits rows to the tenant, so the functions see only that tenant. Add both to `TENANT_RUNTIME_FUNCTIONS` in PS/roles.js. Module rows are still read by the caller's own role, so the administrator-only payment policy still applies. Called from an owner-run guard, row security may not filter, which is why both functions filter the tenant themselves.

**Old merged rows with no ledger entry** exist (`status='merged'` without lineage). They resolve to themselves and stay "unresolved", as today.

### 2.4 Conflicts

Every check compares the *source group* with the *target group*, because either side may already be a survivor.

| Case | Choice | Exact rule | What staff do |
|---|---|---|---|
| Two memberships in one plan | **Block** | Same plan, neither cancelled, periods overlap, and at least one has not ended. Reuse the overlap query in SP/membershipRepository.js:156 | Cancel one |
| Two memberships, one ended or no overlap | Keep both | History | Nothing |
| Both registered for one event | **Block** | Event still open, both not cancelled, and at least one not checked in | Cancel one |
| Both registered, event closed, or both checked in | Keep both | Past headcounts do not change; the person page shows both entries | Nothing |
| Both on one shift, or on shifts that overlap | **Block** | Both `confirmed` or `waitlisted` and the shift has not ended | Cancel one |
| Past shifts that clash | Keep both | Recorded hours are not changed | Nothing |
| Active relationship between the two | **Block** | Any active row linking source group and target group. Two records marked as partners may well be two people | End it, or do not merge |
| Ended relationship between the two | Keep, hide from the survivor's list | Row kept and visible in "merged records" | Nothing |
| Both linked to the same third person | Keep both | Each row shows its original record | End one if wanted |
| New self-link | Refuse | Create compares survivors, not raw IDs | |
| Consent | **Resolve, most restrictive** | See below | |
| Profile | **Resolve** | Survivor's filled fields win. Blank fields take the source's value. Tags and lists are combined. Preview lists every differing field | Edit later |
| Combined tags or lists over 50 | **Block** | Table limit is 50 each | Remove some |
| Live volunteer or member self-service login on the source | **Block** | A login must not gain another record without a decision | Remove access, merge, assign again to the survivor |
| One is marked deceased, the other not | **Block** | Often a sign of two people | Correct the record |
| Different owners | Resolve | Survivor's owner stays, even if empty. Source's owner stays in the snapshot and shows in the preview | Change owner |
| Two issued receipts, statements, sponsorships, cases, leads, grants | Keep both | Not a conflict | Nothing |
| Recognition turns into self-credit | Keep, do not show as credit | A's gift credited B, then A and B merge. Hide it from "recognized for others". It never counted as income (decision 15) | Nothing |
| Different type (person and organization) | Refuse | As today | |

There is no separate volunteer profile table in the code. "Volunteer profile" is covered by signups, self-service access, the shared profile and, later, W10 qualifications.

**Consent.** Contacts stay on their original record with their consent history. For the survivor:

- Each address keeps its own latest decision. No consent is copied from one address to another.
- If *any* address in the group has a latest decision of "withdrawn", the person counts as withdrawn for that channel until staff record a new decision on the survivor's page.
- A suppressed address (for example a bounce) blocks that address only.
- Living and active checks use the survivor, not the retained row. Today SP/marketingRepository.js:8 requires the contact's own party to be active, which would silently drop every source address.
- A new campaign version includes at most one address per group. Approved versions keep their frozen recipients; the send check runs again on the resolved person.

When W04 lands, this logic moves into its `checkContactPreferences` helper. C1 must not add a second consent store.

**Refused messages.** Preview returns `blockers: [{code, module, count, message}]`, at most one per code, with no record IDs. Only owners and administrators can preview, and they can read every module. If the module is paused, the check still runs in the definer function but the message is only "A module that is paused holds a conflict. Resume it to continue." An unknown reference or failed inventory check returns the existing generic message.

### 2.5 Money

**Never changed by a merge:** gifts, pledges, receipts, annual receipts, statements, adjustments, allocations, payment rows, dues, audit, and every stored hash.

**Totals.** A survivor's total is the sum over the group. Each gift appears once because each gift has one person ID. `getDonorSummary` (SP/fundraisingRepository.js:670), gift, pledge, receipt and annual receipt lists use `ANY(group)`. Tenant-wide income totals do not change at all; only the number of distinct donors falls.

**Any guard that compares the person on two rows must compare survivors.** Found so far:

| Guard | Place | Change |
|---|---|---|
| Gift against pledge | PS/migrations.js:1958, foreign key on `(tenant, pledge_id, party_id)`, SP/fundraisingRepository.js:163 | Compare survivors; replace the foreign key with `(tenant, pledge_id)` |
| Annual receipt against gift | 1808 | Compare survivors |
| Recognition against donor | 3754 | Compare survivors when granting |
| Grant link against gift | 3940 | Compare survivors |
| Sponsorship against gift | 4571-4631, 4691 | Compare survivors |
| Payment against gift or dues | SP/paymentRepository.js:232-263 and its trigger | Compare survivors |
| W03 statement against gift | planned | Compare survivors |

**Pledges.** The source's pledge stays on the source. A later payment is a new gift, so it is recorded on the survivor and linked to that pledge. Today the foreign key forces both to have the same ID. Add the new two-column key, validate it, then drop the old one. The trigger still enforces the same donor. The alternative, recording new gifts under the merged ID, would keep the key but break decision 16 ("merged people stay refused") and split future receipts by a retired name.

**Single gift receipts.** A receipt issued later for the source's old gift keeps that gift's person ID in its column and prints the survivor's current name. The snapshot reads the name from the party row (SP/fundraisingReceipts.js:240-247) and today refuses a merged person outright. Change it to take the name from the survivor and keep the gift's original person ID. Receipts already issued keep their old name.

**Annual receipts.** Existing ones stay valid.

- A new annual receipt is issued to the survivor and covers the group's eligible gifts that no issued receipt covers. The existing rule against covering a gift twice still applies.
- So a year may have two issued receipts, one from before the merge and one after. They cover different gifts and add up to the group total.
- Correcting an old receipt stays on its original person through the existing replacement path. The guard allows an insert for a merged person only when it replaces that person's own earlier receipt.

**W03 giving statements** list all gifts in a year, so a new survivor statement would overlap an issued source statement. Rule: before issuing, show "An earlier record already has a statement for this year" and require that statement to be voided or replaced through W03's own path. The issue check compares the group under the tenant lock.

### 2.6 What a merged person may still do

Change `wimblo_crm_merge_reference_guard` and the module version guards to follow this table:

| Operation on a row whose person is merged | Result |
|---|---|
| New row that starts something for that person (gift, pledge, contact, relationship, task, note, lead, registration, signup, enrollment, case, payment, consent, profile, recognition) | Refuse, `crm_merge_terminal_reference` |
| Update of an existing row, person unchanged: void, refund, complete, cancel, close, pause | Allow |
| Next version of an append-only record (membership, case, payment, consent) with the same person as its previous version | Allow |
| Child row under an existing parent (receipt, adjustment, hours, dues) | Allow |
| Changing an existing row's person *to* a merged person | Refuse |
| Changing it *from* merged to the survivor, where the table already allows edits | Allow |
| Delete | As today |

Three details:

- Membership, case and payment guards check that the person is active and that `party_version` is current. For a continued record, check active, deceased and version on the **survivor**, and keep the original `party_id`. Whether `party_version` stores the original's or the survivor's version must be fixed: store the original row's final version, since the column describes `party_id`.
- Withdrawal of consent must always be possible, including on a source contact.
- Reopening a cancelled registration, signup or membership counts as starting: check the whole group for a clash. The unique indexes stay as they are, and the guards add the group check under the tenant lock.

### 2.7 Commit, concurrency and replay

**Lock order** (unchanged in shape):

1. `wimblo_crm_write_gate()` for the tenant.
2. `wimblo_crm_merge_authorize`: actor, tenant, membership and module rows `FOR SHARE`.
3. Both `parties` rows, ordered by ID, `FOR UPDATE`.
4. Both `crm_subjects` rows, ordered by ID, `FOR UPDATE`.
5. The survivor's profile row.
6. Conflict checks. No module row locks are needed, because the gate stops other writers. Confirm by catalog test that every table in 2.2 has the gate trigger; add it where missing.

**A write that arrives during the merge.** It waits at the gate. The row guards then run fresh queries at READ COMMITTED and see the merged status. An existing integration test proves this for a raw write waiting behind a merge.

**A write that arrives after.** The service calls `resolveParty` and returns 409 `PARTY_MERGED` with `survivorPartyId`. It does not redirect the write by itself: staff must see that the record changed. All callers that receive the code can already read core people. Self-service and external callers get the plain refusal with no ID.

**Imports are the exception.** An import row mapped to a merged person resolves to the survivor and says so in its preview.

**Deadlocks.** Most newer modules take the gate first. Some older commands do not: annual receipts lock the party (SP/fundraisingAnnualReceipts.js:163) and subject commands lock the subject (SP/crmRepository.js:239) before their first write takes the gate. A merge holding the gate and waiting for that row can deadlock. PostgreSQL then cancels one side; the merge already retries once, but the other command returns a conflict. This matters more once busy people can be merged. Fix: call the gate as the first statement in those commands.

**Idempotency.** Keep the present design: idempotency key, request hash, exact replay returns the first receipt, and a reused key with other content is refused. The review token stays signed, bound to the actor, and valid for 15 minutes.

**What makes a review stale.** Changes to either person, subject or profile, the actor's membership, the module version, or the conflict list. A new gift alone does not, because it does not change the decision. Counts shown in the preview ("14 gifts, 2 pledges") are outside the signed review and labelled as current at the time shown.

**Audit.** Keep the ledger row, `party.merged`, `party.merge_received` and `party.merge.committed`. Add the policy name, resolved profile field names (not values), and any owner difference. Snapshots gain a `profile` part. W04 erasure must therefore also redact the profile copies.

**Permissions.** Preview and commit: owner and administrator, with recent sign-in and CSRF as now. Lineage and the merged-records list: roles that can read core.

**Undo: not offered.** After a merge, new gifts, memberships and consent belong to the survivor, and nothing records which original person each one was meant for. A guess would move money and consent. If two real people were merged by mistake: create a new record, enter new work there, correct unlocked gifts to it with the existing gift edit, and use normal refund, void or cancel steps for the rest. The retained source and ledger show what belonged to whom. The preview must say "This cannot be undone".

### 2.8 Migration outline

One forward-only migration, numbered when it is built, after W03 (decision 12). Steps in order:

1. Require `wimblo_crm_merge_inventory_ok()`.
2. Widen the ledger policy check to `unreferenced-v1` or `history-v2`. Old rows stay valid.
3. Create the two resolving functions.
4. Replace the gift-to-pledge foreign key: add, validate, drop the old one.
5. Replace the cross-row guards in 2.5 and the version guards in 2.6.
6. Replace `wimblo_crm_merge_reference_guard`. Keep its fast exit for tenants with no merged person.
7. Create `wimblo_crm_merge_review_v2` and `wimblo_crm_merge_commit_v2`. Leave the old pair in place with their full block, so servers still running the previous release keep the safe behaviour.
8. Replace `wimblo_crm_merge_validate_restore()`. For `unreferenced-v1` rows keep every current check except the single-participation rule, since an old survivor may now be merged again. For `history-v2` rows: allow references and owners, require one merge per source, no cycle, matching events and audit, unchanged source identity and versions, and a target that is either active or itself the source of a **later** merge.
9. Revoke public access; grant runtime execute on the new functions only.
10. Pin the new fingerprint.

`RESTORE_MERGE_GUARDS` (PS/postgresRepository.js:58) names the tables whose merge guard is suspended during restore. Check that module version guards accept restored history for a merged person in their owner-only restore path; membership, registration and payment guards refuse it today.

**Switching over safely.** Service code also refuses merged people by itself, for example single receipts (SP/fundraisingReceipts.js:245). Slices 3 and 4 must search for `'merged'` in `SP` and apply the 2.6 table to each match. Release 1: migration plus group-aware reads and guards; the merge screen still uses the old functions. Release 2: the merge service uses v2. Between them, nothing a user sees changes. Once a v2 merge exists, do not roll the server back past release 1: older code would show the survivor without the source's history. Drop the old functions in a later migration.

`wimblo_crm_import_assert_party_reversible` stays as it is: a merged person cannot be import-retired.

### 2.9 The check that forces a declaration

Add `PS/partyReferenceRules.js`, a frozen list:

```js
{table:'membership_terms',column:'party_id',rule:'map',conflict:'MEMBERSHIP_OVERLAP',readers:['memberships']}
```

`rule` is one of `map`, `child`, `fill`, `internal`. `child` names its parent.

Three layers:

1. **Integration test against the real catalog.** Collect every foreign key to `parties`, `people`, `organizations`, `contact_points` and `crm_subjects`, plus every public column named `party_id`, `%_party_id`, `subject_id` or `contact_id` with or without a foreign key. The set must equal the list exactly. A missing or stale entry fails and names the table and column.
2. **Behaviour test driven by the list.** For each `map` entry the test needs a fixture that puts one row on the source and one on the target, merges, and checks: neither row changed, the reader returns both, and a new row on the source is refused. No fixture means failure, so a declaration alone is not enough.
3. **The existing fingerprint.** A migration that forgets to pin makes merging unavailable instead of wrong.

A person ID inside JSON text cannot be found from the catalog. List those by hand (`crm_saved_reports.definition`, `durable_jobs.payload`) and make it a review question.

### 2.10 API

| Route | Change |
|---|---|
| `POST /api/crm/merges/preview` | Adds `blockers` with codes, `differences`, `counts`, `policy:'history-v2'` |
| Commit | Same request; same receipt plus policy |
| `GET /api/crm/parties/:id/merge` | Adds `survivorPartyId` (final) and `chain`; keeps the current fields |
| `GET /api/crm/parties/:id/merged-records?limit&cursor` | New. Records merged into this one: ID, retained name, date, actor, reason. Limit 25, maximum 100 |
| `GET /api/crm/parties/:id/duplicates` | Unchanged; keep the platform branch's version |

### 2.11 Dependence on the platform branch

`.claude/worktrees/platform` has uncommitted edits, which I read and did not change.

- `crmMergeService.js`: only `duplicates()` changes. It scans all active same-type people in batches instead of the first 1000. This design needs no part of it, but C1 edits the same file.
- `crmRoutes.js`: a larger employee count limit, and clients may no longer send a contact's `verifiedAt`. No dependence.
- It also edits `PS/roles.js`, `PS/pool.js` and the merge integration test, all of which C1 edits.

Start C1 after that branch is merged. If its contents change before then, recheck this section.

## 3. C2: the whole-person page and record links

### 3.1 Sections and endpoints

One shared rule: the browser asks the server which sections exist, then loads each one separately. A slow or broken module does not hold up the page.

`GET /api/crm/parties/:partyId/sections` returns:

```json
{"party":{"partyId":"...","requestedPartyId":"...","merged":false},
 "sections":[{"key":"giving","state":"available"},{"key":"memberships","state":"unavailable"}]}
```

- A section the **role** may not read is **left out**. It is not listed as hidden, because its name alone would tell staff something (decision 19).
- A section the role may read but whose **module** is paused or off is listed as `unavailable`.
- No counts are returned. A count of cases would reveal a client.

It is one new file (`SP/personSections.js`) holding a role table and calling `moduleService` once. The table must match what each module's own endpoint enforces; the endpoints remain the real control.

| Section | Endpoint | Roles today | Work needed |
|---|---|---|---|
| Overview, contacts, relationships | existing `/api/crm/parties/:id...` | owner, admin, staff, viewer | Group read |
| Timeline, tasks, notes, documents | existing subject routes | same | Read all subjects in the group. The timeline cursor holds one subject ID (SP/crmRepository.js:1125-1135); put the survivor's there |
| Sales: leads, opportunities | existing lists plus `partyId` | as the sales service | New filter |
| Giving: totals, gifts, pledges, receipts, annual receipts, recognition | existing lists already take `partyId`; `/parties/:id/summary` | owner, admin, staff, viewer | Group read |
| Grants (organizations only) | existing list, `funderPartyId` | owner, admin, staff, viewer | Group read |
| Events: registrations, sponsorships | new `GET /api/events/parties/:partyId/registrations` and `/sponsorships` | registrations also viewer; sponsorships owner, admin, staff | New queries |
| Volunteering: signups, hours | new `GET /api/volunteer/parties/:partyId/signups` | owner, admin, staff, viewer | New query |
| Memberships | existing list plus `partyId` | owner, admin, staff | New filter |
| Service cases | existing list plus `partyId` | owner, admin, staff | New filter; see 3.2 |
| Payments | existing list plus `partyId` | owner, admin | New filter |
| Contact permission | existing marketing contacts plus `partyId` | owner, admin, staff | New filter; W04 replaces it |
| Merged records | section 2.10 | core readers | With C1 |

**Paging.**

- Page load asks for 5 rows per section. "Show more" asks for 25. Maximum 100 where a limit is accepted.
- New endpoints use a cursor on `(date, id)` in descending order, `limit` 1-100, default 25. The cursor holds tenant, person and position and is refused if any do not match, as the timeline does.
- Existing lists keep their style: cursor for gifts and grants, `limit` and `offset` for pledges, page numbers of 25 for membership, service, payments and marketing. Rewriting them is not needed. For those the page shows the first 5 of 25.
- `partyId` is a UUID in the strict query schema. The server expands it to the group; the client never sends a list of IDs.

**Indexes.** Person indexes already exist for gifts, receipts, recognition, registrations (4018), sponsorships (4522), signups (4836), membership terms (PS/membershipMigrations.js:63), cases (PS/serviceMigrations.js:65) and payments (PS/paymentMigrations.js:50). Leads and opportunities have them too (2953-2954). No new index is needed.

### 3.2 Role and module filtering

- Every section endpoint checks the module, then the role, then reads. Same order as today.
- **Service cases.** Decision 19 says fundraising and events staff do not see that someone is a client by default. The roles are only owner, administrator, staff, viewer and helper: there is no "fundraising staff" role, so the server cannot tell a caseworker from a fundraiser. Until it can, the person page shows the cases section **to owners and administrators only**. Staff still open cases in the Service module. This is stricter than that module's list, which any staff member can open today. Flagged in section 5.
- The same care applies to the shared timeline, global search, the merge preview and exports: none may name a case. A test covers each.
- The page never calculates a cross-module value, such as "client and donor".

### 3.3 Unavailable, empty and failed

| Situation | Server | Screen |
|---|---|---|
| Role may not read | Section omitted; direct call gives 403 | Nothing shown |
| Module paused or off | `unavailable`; direct call gives 403 `MODULE_UNAVAILABLE` | "Membership information is unavailable while the module is paused." Never 0, "none" or "unpaid" |
| No rows | 200 with an empty list | "No memberships recorded." |
| Request failed | 5xx or network error | "Could not load memberships." and Try again |
| Access changed while open | 403 | Clear that section's data, reload the section list |
| Person not found or in another tenant | 404 | "This record is not available." |

Module services use the same 403 for role refusals but not always the same code. The page decides from the section list first, and treats any 403 without `MODULE_UNAVAILABLE` as a role refusal.

### 3.4 Links

Format: `?view=<module>&id=<uuid>`. The path stays `/`. `id` always means that view's main record.

| View | Record |
|---|---|
| `people` | person |
| `fundraising` | gift |
| `membership` | enrollment |
| `events` | event |
| `volunteer` | opportunity |
| `service` | case |
| `payments` | payment |
| `grants` | grant application |
| `marketing` | campaign |
| `sales` | opportunity |

These are the existing `view` keys in UI/CrmWorkspace.jsx. A registration links to its event, a signup to its opportunity, and a receipt or pledge to the giving section of the person. Add a third parameter only if a real need appears.

**Rules**

- `navigate(view, {id})` writes both values. Changing view without an ID removes `id`. Back and Forward restore both. Today `restore()` reads only `view` (UI/CrmWorkspace.jsx:395).
- Selecting a person writes the ID, so refresh keeps the person. Today it is lost. Use `replaceState` for the automatic first selection and `pushState` for a user's choice.
- An ID that is not a UUID is ignored and removed.
- The link carries no name, email, amount or token.
- After sign-in, return to the same link if the present sign-in flow keeps the address **[I]**. Accept only same-page `view` and `id`, never a full URL.
- Load the record by its own endpoint, not by searching the first list page.

**Without access**

| Case | Result |
|---|---|
| View not in the user's navigation | One message: "This record is not available to you, or it no longer exists." The page then offers Home. No module name and no record name |
| View allowed, record missing or in another tenant | Same message |
| Module paused | Same message if the role may not read it; otherwise "unavailable" as in 3.3 |
| Link to a merged person | Opens the survivor, replaces the ID in the address, and shows "You opened Ana Diaz (merged). Showing the current record." |
| Link to an old gift of a merged person | Opens the gift; its donor link leads to the survivor |

The client must not call the record endpoint for a view it has no navigation for. The server answer does not depend on whether the record exists: role and module checks run before the lookup.

### 3.5 Screen

```text
< People
Ana Diaz                         Person   Active
[Edit] [Add task] [Add note]
( Notice: merged record / deceased / read-only )

Jump to: Overview  Timeline  Giving  Memberships ...

Overview        contacts, owner, profile
Timeline        latest 5, Show more
Giving          totals, then gifts, pledges, receipts
Memberships     rows, each a link
Events
Volunteering
...
Merged records  (only when there are any)
Duplicate review and merge  (owner and administrator)
```

- One column. No tabs: a user can search and print the page, and no section is hidden behind a control.
- Section order is fixed and follows the table in 3.1.
- Reuse `useResource`, `loadingState` and `errorState` from UI/FundraisingStates.jsx, and `DonorGivingPanel`, `RelationshipProfile`, `RelationshipMerge`, `RelationshipLinks`, `RelationshipDocuments` as they are.
- One new generic `PersonSection` renders heading, state, rows and "Show more". Each module supplies a small row function. No plug-in system.
- Overview loads first. Other sections start when near the viewport or when jumped to, at most four at once.
- A row from a merged original shows "Recorded on Ana Díaz-Lopez (merged)".
- Deceased people: show the state in words, keep gift entry available with a warning (decision 16), and offer no contact actions.

**Accessibility (WCAG 2.2 AA)**

- One `h1`, the person's name. Each section is a `section` labelled by its `h2`. "Jump to" is a labelled `nav`.
- Opening a link moves focus to the `h1`; jumping moves it to the section heading. Loading data later never moves focus.
- "Show more" keeps focus on the first new row and announces "5 more memberships shown" politely. One live region for the page, not one per section.
- Loading uses `aria-busy` with text. Errors use text and a button; status never relies on colour.
- Every row link has a full name, for example "Gift, 120.00 USD, 3 March 2026".
- Works by keyboard only. Targets are at least 24 by 24 px. No sideways page scrolling at 320 px or 400% zoom; tables become labelled lists under the existing 700 px breakpoint.
- Dates use the workspace time zone and name it once near the top (decision 18). Money always shows its currency.
- Motion respects reduced-motion settings.

### 3.6 What needs no schema change

All of C2. Before C1 is live, `resolveParty` returns only the person itself, so C2 can be built first on `SP/partyGroup.js`: it runs one plain recursive query on the existing `crm_party_merges`, and C1 later swaps in the function without changing callers.

C2 slices do not need to wait for C1. The merge-specific parts (merged records, redirect of a merged link) work with today's one-step merges too.

## 4. Tests and build slices

Write each test first and see it fail. Synthetic data only. PostgreSQL tests use disposable loopback databases.

### 4.1 C1 tests

**Unit**

1. `resolveParty`: unmerged person returns itself; result is `{survivorId, ids, merged}`; a bad ID is refused before any query.
2. Preview maps each blocker code to its message; a paused module gives only the paused message.
3. The review token changes when the conflict list or profile changes, and does not when only counts change.
4. Replay returns the first receipt; the same key with a different reason is refused.
5. A stale 409 `PARTY_MERGED` carries the survivor for staff, and no ID for self-service or external callers.
6. Profile fill: survivor wins, blanks filled, tags combined without duplicates, over 50 blocks.
7. Merge panel: lists blockers with what to do, shows differences and "cannot be undone", needs reason and tick, clears both after any change. Update existing tests that expect the generic message.
8. Migration text test: order of steps, old policy still accepted, no public execute.

**PostgreSQL integration**

1. Catalog declaration test and list-driven behaviour test (2.9). First run must fail on a deliberately added table.
2. Chain: A into B, B into C. The group of A, B and C is the same, C first. Merging C into A is refused.
3. Damaged cycle inserted by the owner: function raises, restore refuses.
4. Other tenant's merge is invisible; the group of a foreign ID is only that ID.
5. Money: two donors with gifts, a refund, a voided gift, in-kind, pledges, an issued receipt and an annual receipt. After merging, lifetime, count, first, last and fiscal totals equal the sum. A byte comparison of all fundraising rows before and after is equal. Tenant income is unchanged; donor count falls by one.
6. After the merge: refund the source's gift, void its receipt, record a gift on the survivor against the source's pledge, and reach but not pass the pledge's capacity. An unrelated donor's gift against that pledge is refused.
7. Annual receipt after the merge covers only uncovered gifts; replacing the source's old receipt works; a new one for the source is refused.
8. Each blocking row in 2.4: blocked, then allowed after the staff step. Each "keep both" row: allowed.
9. Conflict found between a grandchild record and the target, to prove group comparison.
10. After merging: survivor cannot enroll, register or sign up over the source's live row.
11. Continue old records: renew and cancel a source membership, close a source case, cancel a source payment, complete a source task, withdraw source consent.
12. Consent: withdrawn on one address blocks the person; suppressed blocks one address; granted source address still works; one recipient per group.
13. Concurrency: a gift waiting behind the merge is refused with no partial row; a gift that wins the lock first is kept and counted; two opposite merges have one winner; A into B with B into C at the same time ends in one valid order or one refusal.
14. An annual receipt issue racing a merge does not deadlock.
15. Audit failure rolls everything back. Revoked actor, staff, viewer and suspended Core are refused.
16. Backup and restore with v1 rows, v2 rows, a chain, and history on the source. Each damaged variant is refused.
17. Upgrade from the previous schema with an existing v1 merge; its survivor can then be merged again.
18. Import row mapped to a merged person posts to the survivor.
19. Plan check: the gift list for a group of three uses the person index.

**Browser journeys** (extend `tests/e2e/core-merge-workflows.mjs`, desktop and mobile, with axe)

1. Release journey 6: merge two donors with receipts; totals equal the sum; both receipts open unchanged.
2. Blocked by overlapping memberships, cancel one, preview again, merge.
3. Two sessions: one merges while the other has a gift form open; saving shows the survivor and loses no typed text.
4. Keyboard only, from candidate search to success message.

### 4.2 C2 tests

**Unit**

1. Section list per role: owner, admin, staff, viewer, helper. Omitted sections are absent from the JSON, not marked hidden.
2. Paused module gives `unavailable`, never a number.
3. Link parsing: valid, malformed, repeated, extra parameters; `navigate` and Back restore view and ID.
4. `PersonSection`: loading, rows, empty, unavailable, failed, access lost, late response after changing person ignored.
5. Cursor from another person or tenant is refused.
6. Wrong-access and missing-record messages are identical.

**PostgreSQL integration**

1. Each new filter returns only that person's rows, in order, with no repeat or gap across pages, including equal dates.
2. Each section for a merged pair returns both sets once.
3. Every section endpoint by role and module state. Staff get no cases from the section list, timeline, search or merge preview.
4. Other tenant's person: 404 or empty by the endpoint's present rule, with no difference that shows it exists.
5. Payments: staff refused by the service, and by row policy if the service check is bypassed.

**Browser journeys**

1. Release journey 1: contact, gift, receipt, refund, all seen on the person page.
2. Release journey 7: pause Membership; section says unavailable; resume; rows return.
3. Release journey 8: staff opens a known case link and a person who is a client; neither the page nor any network response shows it.
4. Open a gift link, refresh, go Back and Forward; the same records return.
5. Merged person's link opens the survivor with the notice.
6. 320 px wide and 400% zoom: no sideways scrolling; keyboard order matches reading order.

### 4.3 Slices

Reconcile with `docs/engineering/delivery-order.json` first: it has milestones W00 to W15 and no entry named C1 or C2. Each slice needs passing tests and review. Slices 1, 2, 3 and 5 need independent review for money, permission or tenant isolation.

| # | Slice | Owns | Depends on |
|---|---|---|---|
| L1 | `view` and `id` links | UI/CrmWorkspace.jsx, new UI/recordLink.js | none |
| P1 | `SP/partyGroup.js`, section list, person page frame | those files, UI/RelationshipWorkspace.jsx, new UI/PersonSection.jsx | L1 |
| P2 | Sales, membership, service, payments, marketing person filter | those modules' routes and repositories, their row functions | P1 |
| P3 | Events and volunteering person lists | events and volunteer routes and repositories, their row functions | P1 |
| 1 | Migration: functions, guards, v2 review and commit, restore, pin | new PS/partyMergeMigrations.js, PS/roles.js, PS/pool.js, PS/postgresRepository.js, version tests | W03, platform branch |
| 2 | Declaration list and catalog tests | new PS/partyReferenceRules.js, new integration test | with 1 |
| 3 | Fundraising and grants group reads and survivor comparisons | fundraising and grants repositories, summary, annual receipts, recognition, W03 statements | 1 |
| 4 | Other modules' group reads, group clash checks, gate-first order | core, membership, events, volunteer, service, payments, marketing repositories, imports, reports | 1, P2, P3 |
| 5 | Switch the merge on: service, routes, panel, journeys | SP/crmMergeService.js, SP/crmMergeRoutes.js, UI/RelationshipMerge.jsx, e2e | **3 and 4 released** |

L1, P1, then P2 and P3 side by side can run now. Slices 3 and 4 can run side by side. Slices 1 and 5 must each be done alone.

W04 must follow slice 5 (decision 12).

## 5. Risks and conflicts with decisions

**For the lead to decide or confirm**

1. **Decision 19 and the staff role.** There is no role that separates fundraising or events staff from caseworkers, and any staff member can open the Service list today. The person page therefore hides cases from all staff. That does not fully meet the decision, because the Service module itself is still open to them. A real fix needs a finer permission, which is outside C2.
2. **Decision 13, "historic rows keep the original person ID".** Followed for every row. The survivor's profile is filled in during the merge; it is current data, not history. If that is too much, drop the fill: tag and list filters would then need group reads.
3. **Decision 16 is not true in the code today.** Recognition requires an active person (PS/migrations.js, recognition guard), and event registration requires an active, living person. Recognition for a person marked inactive is refused. Fixing this belongs to the fundraising work, not to C1, but C1 replaces the same guard, so do both together.
4. **Earlier designs disagree with decision 13.** W03, W04 and W08-W13 say merges stay blocked. This design follows decision 13 from the release of slice 5.
5. **Decision 12 order.** W03 lands before C1, so its tables must be included. If W08, W09 or W13 go first, slice 1 grows by their tables.

**Technical risks**

| Risk | Handling |
|---|---|
| A reader is missed and history seems lost | List-driven test; merge switched on last |
| A guard comparing raw IDs is missed | The table in 2.5 comes from reading, not from a full catalog scan. Slice 1 starts by listing every function whose text mentions `party_id` |
| Large replacement of guards in one migration | Test old behaviour unchanged for tenants with no merges, using the present suites |
| Replacing the pledge foreign key locks both tables briefly | Add it as not valid, then validate; measure on a realistic copy |
| Two real people merged | Blocks on relationship and deceased mismatch; clear differences; no undo, stated plainly |
| Merge snapshots hold more personal data | W04 erasure covers the ledger, including the new profile part |
| Outside systems hold a merged ID | `/api/v1/relationships` lists only active people, so the source disappears with no pointer. Unchanged here; needs its own decision |
| Too many requests on one page | Four at a time, 5 rows each, load when near view |

**Not confirmed**

- Nothing was executed, so locks, plans and guard behaviour are from reading only.
- Whether all tables in 2.2 have the gate trigger. Most do; the catalog test must prove it.
- Whether saved reports can filter by one person.
- What sign-in does with the address.
- The restore paths of each module guard for a merged person.
- The platform branch's changes to `roles.js` and `pool.js` were noted but not read line by line.
