# Grants pack v1: implementation contract

Status: design approved to start 2026-12-11 with the defaults in "Decisions taken" (open questions in section 11 not yet answered by the product owner). Implementation in progress. Migration 23 has never run on a real PostgreSQL.

Runtime: the new multi-tenant PostgreSQL runtime (`server/production/*`, `src/production/*`). The legacy SQLite app is untouched and no legacy code is deleted.

Legacy rule sources to keep parity with:
- `server/grantOperations.js` (milestones, evidence completion, reopen, admin-only propagation, no deletes)
- `server/app.js` around line 57 (grant record fields) and lines 168-169 (award and linked-gift rules)
- `src/phaseThree.js` grantReconciliation (requested / awarded / received / balance / awardUnknown)
- RFP matrix rows A4.1-A4.6 (community grants, not government grants)

Spec anchors:
- 4.2: Grants covers applications, funders, awards, milestones, documents and reconciliation. A disabled pack exposes no navigation and no callable APIs.
- 4.4: funders are Parties of type organization and are never duplicated.
- 4.5: suspended means read/export only and no new jobs; disabled means hidden and denied.
- 5.2: packs never query each other's private tables.

## Decisions taken (the product owner may reverse any of these)

1. **Module wiring.** Module key is `grants` and it depends on `core` only.
   - Migration 7 already seeds `module_catalog ('grants','Grants',1,'["core"]')`.
   - `moduleService.js` CAPABILITY_CATALOG already has `entry('grants','Grants',['core'])`.
   - So the catalog needs no change, only a test that pins it.
2. **Funder must be an existing Organization party.** The FK points to `organizations(tenant_id, party_id)`. No funder table is created and parties are never copied.
   - Legacy allowed no funder, or a person. Grants with no funder or a person funder cannot be entered in v1 (open question 3).
3. **Currency is per grant** (`char(3)`), like opportunities. There is no FX.
   - Totals are always grouped by currency.
   - A gift can only link to a grant of the same currency. Fundraising gifts are always in the tenant base currency, so in practice linkable grants use the base currency.
4. **Legacy `reportDue` is dropped as a grant column.** Report deadlines are `report` milestones, so there is one source of truth.
5. **Legacy `awardDate` becomes `decision_date`.** It is used for both awarded and declined decisions.
6. **Fundraising link is a soft reference.**
   - `grant_gift_links.gift_id` is a bare uuid with **no FK** to `fundraising_gifts`.
   - The gift is read only through the Fundraising service (`fundraisingService.getGift`), never by SQL.
   - Fundraising gift, pledge and receipt rows are never written, locked or altered by grants.
   - Reconciliation is computed live and flags drift instead of preventing it. Fundraising stays free to void or refund.
7. **Grants are not CRM subjects.** `crm_subjects.subject_type` is party/lead/opportunity, and changing it would alter a core-owned table. So:
   - Grant evidence lives in a pack-owned register (`grant_documents`) that references `object_metadata` revisions by composite FK.
   - CRM tasks created by grants (reminders) attach to the funder party subject.
8. **No evidence upload or download endpoint in v1.** None exists anywhere in the production runtime, and adding one is an object-storage project.
   - Evidence is either an already-active `object_metadata` revision, whose sha256 comes from the catalog, or an external reference with a staff-supplied sha256, labelled `integrity_basis='staff_supplied'`.
   - This is weaker than legacy, which re-hashed the bytes (open question 1).
9. **Optional milestone reminders.** Per milestone, opt-in via `reminder_days_before`. When due, a CRM task is created. Legacy had none (open question 4).
10. **No deletes.** There is no DELETE grant on any grants table, and there are no DELETE routes. Archive, unlink, close and reopen replace deletion.
11. **New rule: an awarded grant cannot be closed while it has open milestones** (open question 6).

Out of scope for v1 (non-goals):
- government grant forms
- external submission portals
- calendar sync (ICS) or email reminders
- funder research or prospecting
- budgets or line-item expenditure tracking
- multi-funder or co-funded grants
- FX
- legacy SQLite data import (open question 8)
- file upload/download
- milestone templates
- grant-level custom fields
- automatic gift creation from awards
- any write into fundraising tables

## 1. Scope

In scope:
- grant applications (funder, requested amount, deadline, stage pipeline)
- award recording and amendment
- an evidence document register
- milestones (application/report/agreement) with evidence-backed completion and reopen
- admin-only propagation
- an append-only history
- optional links to fundraising gifts with live reconciliation
- a pipeline and calendar UI
- two report datasets
- a dashboard summary
- one reminder job

## 2. Data model: migration 23 `'grants-pack-v1'`

Migrations 1-22 are immutable and checksummed. Migration 23 is appended, so `SCHEMA_VERSION` becomes 23. It contains FORCE ROW LEVEL SECURITY and SECURITY DEFINER, so `migrationRequiresRlsBypass` applies, as it did for migration 22.

Common rules for every table (mirror migration 22 statement for statement):
- **Tenant column:** `tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT`, and it leads every PK, FK, UNIQUE and index.
- **Actor columns:** `x_identity_id uuid` plus `FOREIGN KEY (tenant_id, x_identity_id) REFERENCES wimblo_platform.memberships(tenant_id, identity_id) ON DELETE RESTRICT`.
- **Money:** `bigint *_cents`, with currency `char(3) CHECK (currency ~ '^[A-Z]{3}$')`.
- **Mutable rows:** `version integer NOT NULL DEFAULT 1 CHECK (version>=1)`, plus `created_at` and `updated_at timestamptz NOT NULL`. Business dates use `date`.
- **CHECKs are named** `<table>_<rule>_check`.
- **Trigger functions:** `LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public`.
  - Guard triggers raise `ERRCODE '23514'` with `CONSTRAINT = '<name>'`.
  - The append-only trigger raises `'55000'` on BEFORE UPDATE OR DELETE, plus a BEFORE TRUNCATE statement trigger.
- **RLS on every table:**
  - `ENABLE ROW LEVEL SECURITY`
  - `FORCE ROW LEVEL SECURITY`
  - `CREATE POLICY <table>_tenant_isolation ON <table> USING (tenant_id = wimblo_current_tenant()) WITH CHECK (tenant_id = wimblo_current_tenant())`
- **Index comments:** each index is preceded by a comment naming the query it serves, as in migration 22.

### 2.1 `grant_applications` (mutable, no delete)

Columns:
- `grant_id uuid`, PK `(tenant_id, grant_id)`
- `funder_party_id uuid NOT NULL`, with `FK (tenant_id, funder_party_id) -> organizations(tenant_id, party_id) ON DELETE RESTRICT`
- `name text` CHECK length 1..250
- `currency char(3)`
- `requested_cents bigint NOT NULL` CHECK 0..1e12
- `stage text NOT NULL DEFAULT 'prospect'`, CHECK in (`prospect`, `preparing`, `submitted`, `awarded`, `declined`, `closed`)
- `application_deadline date NOT NULL`
- `submitted_on date NULL`, `decision_date date NULL`
- `awarded_cents bigint NULL` CHECK 1..1e12
- `award_period_start date NULL`, `award_period_end date NULL`
- `external_ref text NULL` (1..200; the funder's reference, not unique)
- `notes text NULL` (≤8000)
- `created_by_identity_id` (membership FK)
- `version`, `created_at`, `updated_at`
- `UNIQUE (tenant_id, grant_id, currency)`: the FK target for gift links, so a grant's currency cannot drift away from its links

CHECKs:

| Constraint | Rule |
|---|---|
| `_award_stage_check` | `awarded_cents IS NULL OR stage IN ('awarded','closed')` |
| `_awarded_requires_award_check` | `stage<>'awarded' OR (awarded_cents IS NOT NULL AND decision_date IS NOT NULL)` |
| `_submitted_check` | `(stage IN ('prospect','preparing') AND submitted_on IS NULL) OR (stage IN ('submitted','awarded','declined') AND submitted_on IS NOT NULL) OR stage='closed'` |
| `_decision_check` | `(stage IN ('prospect','preparing','submitted') AND decision_date IS NULL) OR (stage IN ('awarded','declined') AND decision_date IS NOT NULL) OR stage='closed'` |
| `_decision_order_check` | `decision_date IS NULL OR submitted_on IS NULL OR decision_date >= submitted_on` |
| `_award_period_check` | `(award_period_start IS NULL AND award_period_end IS NULL) OR (awarded_cents IS NOT NULL AND award_period_start IS NOT NULL AND award_period_end IS NOT NULL AND award_period_end >= award_period_start)` |

Dates that must not be in the future (`submitted_on`, `decision_date`) are checked in the service against the clock, never in a CHECK.

Trigger `grant_applications_guard` (BEFORE UPDATE):
- Refuses `(OLD.stage, NEW.stage)` pairs outside the transition graph in section 3. Same-stage updates are always allowed. Constraint name: `grant_applications_transition_check`.
- Freezes `funder_party_id` and `currency` once `OLD.stage NOT IN ('prospect','preparing')` (`grant_applications_frozen_check`).
- Freezes `created_by_identity_id`.

Indexes:
- `(tenant_id, application_deadline, grant_id)`: pipeline keyset list ordered by deadline.
- `(tenant_id, stage, application_deadline)`: stage filter and summary counts.
- `(tenant_id, funder_party_id, application_deadline)`: grants for a funder (party page, funder filter).

### 2.2 `grant_documents` (evidence register; immutable except a one-time archive; no delete)

Columns:
- `document_id uuid`, `grant_id uuid`; PK `(tenant_id, document_id)` and `UNIQUE (tenant_id, grant_id, document_id)` (the target for milestone completion)
- `FK (tenant_id, grant_id) -> grant_applications`
- `title` 1..250
- `category` CHECK in (`proposal`, `report`, `agreement`, `other`)
- `doc_status` CHECK in (`draft`, `final`, `submitted`)
- `evidence_date date NOT NULL`
- `visibility` CHECK in (`staff`, `admin`), DEFAULT `staff`
- `source` CHECK in (`object`, `external`)
- `object_id text NULL`, `object_revision integer NULL`, with `FK (tenant_id, object_id, object_revision) -> object_metadata(tenant_id, object_id, revision) ON DELETE RESTRICT`
- `external_location text NULL` (1..2000)
- `file_name` ≤255 NULL, `content_type` ≤200 NULL, `size_bytes bigint NULL >=0`
- `sha256 char(64) NOT NULL` CHECK `^[0-9a-f]{64}$`
- `integrity_basis` CHECK in (`object_catalog`, `staff_supplied`)
- `supersedes_document_id uuid NULL`, `FK (tenant_id, grant_id, supersedes_document_id) -> (tenant_id, grant_id, document_id)` (same grant)
- `added_by_identity_id`
- `archived_at timestamptz NULL`, `archived_by_identity_id NULL`, `archive_reason text NULL` (1..2000)
- `version`, `created_at`

CHECKs:
- `_source_check`: either
  - `source='object'` with object cols NOT NULL, `external_location` NULL and `integrity_basis='object_catalog'`; or
  - `source='external'` with object cols NULL, `external_location` NOT NULL and `integrity_basis='staff_supplied'`.
- `_archive_check`: the three archive columns are all null or all set.
- `_supersedes_self_check`: a document cannot supersede itself.

Trigger `grant_documents_guard` (BEFORE UPDATE):
- Every column except the archive trio and `version` is frozen.
- If `OLD.archived_at IS NOT NULL`, any update is refused, so archive happens once.

Indexes:
- `(tenant_id, grant_id, created_at DESC)`: the document list on the grant detail page.
- `UNIQUE (tenant_id, grant_id, object_id, object_revision) WHERE source='object'`: the same revision cannot be registered twice on one grant.

### 2.3 `grant_milestones` (mutable, no delete)

Columns:
- `milestone_id uuid`, PK `(tenant_id, milestone_id)`
- `grant_id`, `FK (tenant_id, grant_id) -> grant_applications`
- `name` 1..250
- `kind` CHECK in (`application`, `report`, `agreement`)
- `due_date date NOT NULL`
- `owner_identity_id` (membership FK)
- `status` CHECK in (`open`, `completed`), DEFAULT `open`
- `reminder_days_before smallint NULL` CHECK 1..90
- `completed_on date NULL`
- `completion_document_id uuid NULL`, with `FK (tenant_id, grant_id, completion_document_id) -> grant_documents(tenant_id, grant_id, document_id)`, so evidence must belong to the same grant
- `completion_reference text NULL` (1..2000)
- `completion_sha256 char(64) NULL`
- `completed_by_identity_id NULL`, `completed_at timestamptz NULL`
- `admin_only boolean NOT NULL DEFAULT false`
- `created_by_identity_id`, `version`, `created_at`, `updated_at`

CHECK `_completion_check`: either
- `status='open'` and all six completion columns are NULL; or
- `status='completed'` and all six are NOT NULL.

Trigger `grant_milestones_guard`:
- On INSERT, `status` must be `open`.
- On UPDATE:
  - `grant_id` and `created_by_identity_id` are immutable.
  - `admin_only` may not go from true to false (`grant_milestones_admin_only_sticky_check`).
  - When `OLD.status='completed' AND NEW.status='completed'` the update is refused, so edits happen only while open (`grant_milestones_completed_frozen_check`).
  - When NEW is completed and the referenced document has `visibility='admin'`, `NEW.admin_only` must be true (`grant_milestones_admin_evidence_check`; lookup is filtered by `tenant_id`).

Indexes:
- `(tenant_id, due_date, milestone_id)`: calendar keyset list.
- `(tenant_id, grant_id, due_date)`: milestones on the grant detail page, and the close-out open-milestone check.
- `(tenant_id, owner_identity_id, due_date) WHERE status='open'`: "my open milestones" filter.

### 2.4 `grant_gift_links` (mutable once, no delete)

Columns:
- `link_id uuid`, PK `(tenant_id, link_id)`
- `grant_id`, `currency`, with `FK (tenant_id, grant_id, currency) -> grant_applications(tenant_id, grant_id, currency) ON UPDATE RESTRICT`
- `gift_id uuid NOT NULL`. **No FK, by explicit decision 6.**
- `amount_cents_at_link bigint` 1..1e12
- `gift_date_at_link date`
- `linked_by_identity_id`, `linked_at`
- `unlinked_at NULL`, `unlinked_by_identity_id NULL`, `unlink_reason NULL` (1..2000)
- `version`

CHECKs and trigger:
- `_unlink_check`: the three unlink columns are all null or all set.
- Trigger `grant_gift_links_guard`: only the null-to-set transition of the unlink trio (plus `version`) is allowed, and only once.

Indexes:
- `UNIQUE (tenant_id, gift_id) WHERE unlinked_at IS NULL`: one active grant per gift.
- `(tenant_id, grant_id) WHERE unlinked_at IS NULL`: active links for reconciliation and the award cap.

### 2.5 `grant_events` (append-only)

Columns:
- `event_id uuid`, PK `(tenant_id, event_id)`
- `grant_id`, FK to grants
- `target_type` CHECK in (`application`, `milestone`, `document`, `gift_link`)
- `target_id uuid`
- `action` 1..120
- `actor_identity_id` (membership FK)
- `details jsonb NOT NULL` CHECK `pg_column_size(details) <= 262144`
- `at timestamptz`

Rules:
- The append-only trigger covers UPDATE, DELETE and TRUNCATE.
- Corrections store before/after values, the changed field list and the reason in `details`.
- Visibility is computed at read time, not stored. Events whose target is an `admin_only` milestone or an `admin`-visibility document are excluded for non-admins. Because `admin_only` is sticky, a milestone's earlier events also become private, which matches legacy.

Indexes:
- `(tenant_id, grant_id, at DESC)`: the history panel.
- `(tenant_id, target_type, target_id, at DESC)`: per-target history.

### 2.6 Other DDL in migration 23

1. **New definer function** for owner eligibility. The tenant role cannot read memberships, and `active_membership` returns only a boolean.
   ```
   CREATE FUNCTION wimblo_platform.membership_role(requested_tenant uuid, requested_identity uuid) RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, wimblo_platform AS $fn$
     SELECT m.role FROM wimblo_platform.memberships m
     WHERE requested_tenant = public.wimblo_current_tenant()
       AND m.tenant_id=requested_tenant AND m.identity_id=requested_identity AND m.status='active'
   $fn$
   REVOKE ALL ON FUNCTION wimblo_platform.membership_role(uuid,uuid) FROM PUBLIC
   ```
   Call shape mirrors migration 17: `SELECT wimblo_platform.membership_role(requested.tenant_id,$2::uuid) AS role FROM (SELECT $1::uuid AS tenant_id) AS requested`.
2. **Widen the saved-report dataset CHECK** with the existing expand pattern:
   - ADD `crm_saved_reports_dataset_expand_check CHECK (dataset IN ('parties','leads','opportunities','tasks','activities','gifts','pledges','grants','grant_milestones')) NOT VALID`
   - VALIDATE it
   - DROP `crm_saved_reports_dataset_check`
   - RENAME the new constraint to `crm_saved_reports_dataset_check`
3. **No `module_catalog` change.** Migration 23 must not touch the `wimblo_platform.memberships`, fundraising or `crm_*` tables, apart from the report CHECK above.

### 2.7 `server/persistence/roles.js`

- Add all 5 tables to `TENANT_TABLES`.
- Add `grant_events` to `APPEND_ONLY_TENANT_TABLES` (SELECT, INSERT).
- Add `grant_applications`, `grant_documents`, `grant_milestones` and `grant_gift_links` to `MUTABLE_NO_DELETE_TENANT_TABLES`.
- Add `'wimblo_platform.membership_role(uuid,uuid)'` to `TENANT_SECURITY_DEFINER_FUNCTIONS` (EXECUTE for the tenant role).
- Legacy `records` rows with collection `grants` are not reused.

## 3. State machines

### 3.1 Grant stage

Roles: `viewer` is read-only. "staff" below means owner/admin/staff. "admin" means owner/admin.

| From → To | Route | Role | Requirements |
|---|---|---|---|
| prospect → preparing | /stage | staff | none |
| preparing → prospect | /stage | staff | reason |
| prospect/preparing → submitted | /stage | staff | `submittedOn` ≤ today |
| submitted → preparing (withdrawn to rework) | /stage | staff | reason; clears `submitted_on` |
| submitted → awarded | /stage | staff | `decisionDate` (≥ submittedOn, ≤ today); `awardedCents` 1..1e12; optional award period (start ≤ end, both or neither) |
| submitted → declined | /stage | staff | `decisionDate` (≥ submittedOn, ≤ today); optional reason |
| prospect/preparing/submitted → closed (withdrawn/abandoned) | /stage | staff | reason |
| awarded → closed (close-out) | /stage | staff | reason; 409 if any open milestone exists on the grant |
| declined → submitted (reopen) | /reopen | admin | reason; clears `decision_date` |
| closed → preparing (reopen, pre-award close) | /reopen | admin | reason; only when `awarded_cents IS NULL`; clears submitted_on and decision_date |
| closed → awarded (reopen close-out) | /reopen | admin | reason; only when `awarded_cents IS NOT NULL` |
| awarded → submitted (rescind) | /reopen | admin | reason; 409 while any active gift link exists; clears award, decision date and award period |

Award amendment (`/award`, staff, stage must be `awarded`):
- reason is required;
- the new `awardedCents` must be ≥ the sum of `amount_cents_at_link` over active links (409 otherwise), checked under the grant `FOR UPDATE` lock.

Rules that apply to every transition:
- Every transition writes a `grant_events` row with `{from,to,reason?,fields}`.
- `expectedVersion` is required; a mismatch returns 409.
- Funder and currency can be edited only in prospect/preparing (the DB trigger also enforces this).
- The DB trigger enforces the graph; the service enforces roles and reasons.

### 3.2 Milestone

`open → completed`: staff.
- `expectedVersion` and `expectedGrantVersion` are required (legacy parity). The grant version is not bumped by milestone operations, so two milestone edits do not conflict.
- The grant stage must not be `declined` or `closed`.
- Body: `completedOn` (≥ evidence_date, ≤ today), `documentId`, `reference` (1..2000), `confirmed: true`.
- The document must:
  - belong to the grant (composite FK);
  - not be archived;
  - have `category = KIND_CATEGORY[kind]`, where application maps to proposal, report to report and agreement to agreement;
  - have `doc_status` in (`final`, `submitted`);
  - if `visibility='admin'`, be used only by owner/admin (otherwise 404, and `admin_only` is set to true).
- For an `object` source, the `object_metadata` row is locked `FOR SHARE` and must be `state='active'` with `sha256` equal to the document's `sha256` (else 409).
- `completion_sha256` is copied from the document.

`completed → open` (reopen): staff, reason required.
- The completion columns are cleared; their prior values are kept in the event `details`.
- `admin_only` stays as it is (sticky).
- Refused while the grant is `closed` (reopen the grant first).

Create and edit (while open): staff, with `expectedGrantVersion` and the grant stage not declined/closed. The owner must return `membership_role` in (owner, admin, staff). An inactive or viewer/helper owner gets 400.
- This replaces legacy `ownerVersion`. The membership row's version is not readable by the tenant role, and an in-transaction role check is stronger than a client-held version.
- Kind can change only while open.

Visibility:
- Admin-only milestones return 404 to staff/viewer on GET, PATCH, complete and reopen.
- They are excluded from lists, summaries, reports and events.

Lock order, always: grant (`FOR SHARE` for milestone, document and link reads; `FOR UPDATE` for stage, award and link creation) → milestone `FOR UPDATE` → document `FOR SHARE` → `object_metadata` `FOR SHARE`.

### 3.3 Document

`registered → archived`: admin only, reason required, `expectedVersion`.
- Returns 409 while the document is the completion evidence of a completed milestone. Legacy refused deleting a referenced document; archive is our deletion substitute.

Registration (staff; admin-visibility documents need owner/admin):
- `source='object'`: the object revision must exist and be `active`. The server copies `sha256` from the catalog and ignores any client value; a client sha256 that differs returns 400.
- `source='external'`: `externalLocation` and `sha256` are required from the client.

### 3.4 Gift link

`active → unlinked` (staff, reason, `expectedVersion`), once. A gift may be re-linked later with a new row.

## 4. API (`/api/grants`, one express Router)

Guards:
- **read:** `[requireTenantSession, requireModule('grants','read'), roleGate(READ)]`
- **write:** `[requireTenantSession, requireCsrf, requireRecentAuthentication, requireModule('grants','write'), roleGate(WRITE|ADMIN)]`

The service also calls `moduleService.authorize` for both `grants` and `core` on every call (defence in depth; covers the worker).

Disabled pack:
- every route returns 403 `{code:'MODULE_UNAVAILABLE'}`;
- the nav item is absent;
- jobs are suppressed.

Suspended or retiring pack: GETs work and writes return 403.

Request handling:
- Bodies are strict zod schemas (`.strict()`); unknown keys return 400.
- Path ids are validated as uuids.
- Static paths (`/milestones`, `/documents`, `/gift-links`, `/summary`) are registered **before** `/:grantId`.
- The actor always comes from the session: `context(req)` gives `{tenantId, actorRole, actorIdentityId}`.

Errors follow the existing handler: a generic body, with the status as the contract.

| Status | Meaning |
|---|---|
| 400 | INVALID (schema/rule; pg 23514/23503/23502/22P02/22007) |
| 403 | `MODULE_UNAVAILABLE`, or role/ISOLATION |
| 404 | NOT_FOUND, including admin-only rows for non-admins |
| 409 | CONFLICT (version mismatch, 23505, business conflicts listed below) |
| 503 | UNAVAILABLE/TIMEOUT |

The append-only `55000` is unmapped (500) and reachable only through a bug.

Role sets:
- READ: owner, admin, staff, viewer
- WRITE: owner, admin, staff
- ADMIN: owner, admin

Routes:

| Method and path | Gate | Body / query | Response |
|---|---|---|---|
| GET `/` | READ | `stage?`, `funderPartyId?`, `deadlineFrom?`, `deadlineTo?`, `limit` 1..100 (default 50), `cursor?` (base64url of `{d:applicationDeadline,id:grantId}`, keyset on `(application_deadline, grant_id)`) | 200 `{grants:[Grant], nextCursor|null}` |
| POST `/` | WRITE | `{funderPartyId,name,currency,requestedCents,applicationDeadline,stage?:'prospect'|'preparing',externalRef?,notes?}` | 201 `{grant}`; 400 if the funder is not an organization party |
| GET `/summary` | READ | `?asOf` (date, default today) | 200 Summary (section 5) |
| GET `/milestones` | READ | `from?`, `to?` (window ≤ 366 days), `status?`, `kind?`, `ownerIdentityId?`, `grantId?`, `limit` ≤100, `cursor` (keyset `(due_date, milestone_id)`) | 200 `{milestones:[MilestoneListItem], nextCursor}`; the calendar view |
| GET `/milestones/:milestoneId` | READ | none | 200 `{milestone, events}`; 404 if admin-only and not admin |
| PATCH `/milestones/:milestoneId` | WRITE | `{expectedVersion,expectedGrantVersion,name?,kind?,dueDate?,ownerIdentityId?,reminderDaysBefore?:int|null}` | 200 `{milestone}`; 409 if completed |
| POST `/milestones/:milestoneId/complete` | WRITE | `{expectedVersion,expectedGrantVersion,completedOn,documentId,reference,confirmed:true}` | 200 `{milestone}` |
| POST `/milestones/:milestoneId/reopen` | WRITE | `{expectedVersion,reason}` | 200 `{milestone}` |
| POST `/documents/:documentId/archive` | ADMIN | `{expectedVersion,reason}` | 200 `{document}`; 409 if it is the evidence of a completed milestone |
| POST `/gift-links/:linkId/unlink` | WRITE | `{expectedVersion,reason}` | 200 `{giftLink}` |
| GET `/:grantId` | READ | none | 200 `{grant, milestones:[Milestone], documents:[Document], giftLinks:[GiftLink], events:[Event] (latest 100), eventsTruncated}`; admin-only rows filtered |
| PATCH `/:grantId` | WRITE | `{expectedVersion,name?,requestedCents?,applicationDeadline?,externalRef?|null,notes?|null,funderPartyId?,currency?}` | 200 `{grant}`; 400 on funder/currency change after preparing |
| POST `/:grantId/stage` | WRITE | `{expectedVersion,toStage,reason?,submittedOn?,decisionDate?,awardedCents?,awardPeriodStart?,awardPeriodEnd?}` | 200 `{grant}`; reopen-type transitions return 403 here |
| POST `/:grantId/reopen` | ADMIN | `{expectedVersion,toStage,reason}` | 200 `{grant}` |
| POST `/:grantId/award` | WRITE | `{expectedVersion,awardedCents,reason,awardPeriodStart?,awardPeriodEnd?}` | 200 `{grant}`; 409 below linked total |
| POST `/:grantId/documents` | WRITE (ADMIN when `visibility:'admin'`) | `{title,category,docStatus,evidenceDate,visibility?,source,objectId?,objectRevision?,externalLocation?,sha256?,fileName?,contentType?,sizeBytes?,supersedesDocumentId?}` | 201 `{document}` |
| POST `/:grantId/milestones` | WRITE | `{expectedGrantVersion,name,kind,dueDate,ownerIdentityId,reminderDaysBefore?}` | 201 `{milestone}` |
| POST `/:grantId/gift-links` | WRITE | `{giftId}` | 201 `{giftLink}`; 409 duplicate, over award, or wrong stage; 403 if fundraising is not readable |
| GET `/:grantId/reconciliation` | READ | `?asOf` | 200 Reconciliation |

Gift-link creation, step by step:
1. The service loads the gift via `giftReader.getGift({tenantId,actorRole,giftId})`. That is the fundraising service, which itself authorizes `fundraising` read.
2. The service requires:
   - `status='posted'`
   - `giftType='grant'`
   - `partyId` equal to the funder
   - matching currency
   - `giftDate` ≤ today
3. Inside one transaction, the repository locks the grant `FOR UPDATE` and re-checks:
   - stage in (awarded, closed);
   - the funder and currency against the snapshot;
   - `sum(active amount_cents_at_link) + amount ≤ awarded_cents`;
   - at most 120 active links per grant.
4. It then inserts the link and an event.
5. The gift read and the link insert are not one atomic unit, because fundraising owns its own transaction. Drift is surfaced by reconciliation (risk 2).

JSON shapes (the contract for all agents):

**Grant**
```
{grantId, funderPartyId, funderName, name, currency, requestedCents, stage, applicationDeadline, submittedOn, decisionDate,
 awardedCents, awardPeriodStart, awardPeriodEnd, externalRef, notes, openMilestoneCount, nextMilestoneDue,
 createdByIdentityId, version, createdAt, updatedAt}
```
- `funderName` comes from a `parties` join with `tenant_id=$1`.
- `openMilestoneCount` and `nextMilestoneDue` are visibility filtered.

**Milestone**
```
{milestoneId, grantId, name, kind, dueDate, ownerIdentityId, status, reminderDaysBefore, adminOnly,
 completion:{completedOn, documentId, reference, sha256, completedByIdentityId, completedAt}|null, version, createdAt, updatedAt}
```
- **MilestoneListItem** is the same plus `{grantName, funderPartyId, overdue}`, where `overdue` means open and `dueDate < today`.

**Document**
```
{documentId, grantId, title, category, docStatus, evidenceDate, visibility, source, objectId, objectRevision, externalLocation,
 fileName, contentType, sizeBytes, sha256, integrityBasis, supersedesDocumentId, addedByIdentityId,
 archived:{at, byIdentityId, reason}|null, version, createdAt}
```

**GiftLink**
```
{linkId, grantId, giftId, amountCentsAtLink, currency, giftDateAtLink, linkedByIdentityId, linkedAt,
 unlinked:{at, byIdentityId, reason}|null, version}
```

**Event**
```
{eventId, targetType, targetId, action, actorIdentityId, details, at}
```

**Reconciliation**
```
{available, asOf, currency, requestedCents, awardedCents|null, awardUnknown, linkedCents, receivedCents, balanceCents,
 drift:[{linkId, giftId, reason}]}
```
- `received` counts active links whose live gift is posted, type grant, same party, same currency and `giftDate ≤ asOf`.
- `balance = max(0, awarded − received)`.
- Drift reasons:

  | Reason | Condition |
  |---|---|
  | `gift_missing` | the gift can no longer be found |
  | `gift_not_posted` | the gift is voided or refunded |
  | `amount_changed` | the live amount differs from `amount_cents_at_link` |
  | `party_changed` | the gift's party no longer equals the funder |
  | `currency_changed` | the gift's currency differs |
  | `type_changed` | the gift is no longer type grant |
- When fundraising is not readable, the response is `{available:false}` plus requested, awarded and linked values only, still 200.

## 5. Reporting and dashboard summary (B, in `crmReportingService.js`)

1. **DATASET_MODULE** becomes `{leads:'sales',opportunities:'sales',gifts:'fundraising',pledges:'fundraising',grants:'grants',grant_milestones:'grants'}`.
   - `authorize` already checks `core` plus the dataset's pack.
   - `listReports` already hides datasets of denied packs.
2. **DATASETS** gets two entries. Each is a **single line beginning with one space**, `grants:{table:` and `grant_milestones:{table:`, because the UI parity test parses that form.
   - `grants`: table `grant_applications`, id `grant_id`, date `application_deadline`, `datePlain:true`. Fields:

     | Field | Column | Type |
     |---|---|---|
     | name | name | text |
     | stage | stage | text |
     | currency | currency | text |
     | externalRef | external_ref | text |
     | requestedCents | requested_cents | integer |
     | awardedCents | awarded_cents | integer |
     | applicationDeadline | application_deadline | date (plain) |
     | submittedOn | submitted_on | date (plain) |
     | decisionDate | decision_date | date (plain) |
     | awardPeriodStart | award_period_start | date (plain) |
     | awardPeriodEnd | award_period_end | date (plain) |
     | funderPartyId | funder_party_id | id |
     | createdAt | created_at | date |
   - `grant_milestones`: table `grant_milestones`, id `milestone_id`, date `due_date`, `datePlain:true`, `adminOnlyColumn:'admin_only'`. Fields:

     | Field | Column | Type |
     |---|---|---|
     | name | name | text |
     | kind | kind | text |
     | status | status | text |
     | dueDate | due_date | date (plain) |
     | completedOn | completed_on | date (plain) |
     | grantId | grant_id | id |
     | ownerIdentityId | owner_identity_id | id |
     | createdAt | created_at | date |

     `completion_reference` and `notes` are deliberately not exposed.
3. **New engine feature: role row filter.**
   - `compile(definition,{limit,actorRole})` appends `NOT <adminOnlyColumn>` to WHERE when the spec has `adminOnlyColumn` and `actorRole` is not owner/admin.
   - `executeReport`, `exportReport` and `dashboard` pass `input.actorRole`.
   - Datasets without the flag are unchanged.
   - Tests: a viewer and staff never see admin-only rows, an admin does, and `tenant_id=$1` stays the first predicate.
4. **New `server/production/grantsSummary.js`**, exporting `createGrantsSummary({tenantPool,moduleService,clock})` with `summary({tenantId,actorRole,asOf})`.
   - Fixed SQL, with `tenant_id=$1` on every table.
   - Sums are read as `::text` and refused unless they are safe integers.
   - It authorizes `grants` and `core` for read.

   Output:
   ```
   {asOf,
    pipeline:[{currency, stages:{prospect|preparing|submitted|awarded|declined|closed:{count, requestedCents}}}],
    decisionsLast365:[{currency, awardedCount, awardedCents, declinedCount}],
    milestones:{open, overdue, dueNext30, completedLast30},
    upcoming:[MilestoneListItem] (next 10 open by due date)}
   ```
   - Milestone figures exclude `admin_only` rows unless the caller is owner/admin.
   - There is no cross-currency total.

## 6. Jobs (B)

One job kind: **`grants.milestone_reminder`**. It matches the kind regex `^[a-z][a-z0-9_.:-]{0,127}$`.

Enqueue rules:
- Enqueue in the same transaction as milestone create, update or reopen, using `jobRepository.enqueueInTransaction(session,{...})`.
- Only when the milestone is open, `reminder_days_before` is not null, and the reminder day (`due_date − reminder_days_before`) is not after the due date.
- `idempotencyKey`: `grants.milestone-reminder:{milestoneId}:{version}`.
- `payload`: `{milestoneId, grantId, milestoneVersion}`.
- `availableAt`: `max(now, (due_date − reminder_days_before) at 00:00 UTC)`.
- An edit creates a new job and the old one is suppressed as stale, so no job deletion is needed.

New file `server/production/grantsJobs.js`, exporting `createGrantsJobHandlers({grantsRepository,crmRepository,moduleService})`. It returns `{'grants.milestone_reminder': handler}`, mirroring `fundraisingJobs.js`. The handler:
1. Authorizes `grants` and `core` for `job`. If either is denied, it returns `{outcome:'suppressed',reason:'module_suspended'}`, which the worker retries (existing semantics, spec 4.5).
2. Rejects a payload whose uuids are invalid with `invalid_payload`.
3. Calls `grantsRepository.getMilestoneForJob(tenantId,milestoneId)` and suppresses when:

   | Reason | Condition |
   |---|---|
   | `missing_milestone` | the call returns null |
   | `stale_version` | the version differs from `milestoneVersion` |
   | `not_open` | the status is not open |
   | `owner_ineligible` | `ownerRole` is not owner, admin or staff |
4. Otherwise it calls `crmRepository.createTask({tenantId, taskId: job.jobId, subjectId: funderPartyId, ownerIdentityId, actorIdentityId: ownerIdentityId, title})`.
   - Title, at most 300 characters: `Grant milestone due {dueDate}: {milestoneName} ({grantName})`.
   - If `adminOnly`, the generic `Grant milestone due {dueDate}`, because CRM tasks are visible to non-admin CRM users.
   - `dueAt` is null, since a date-only value would shift across time zones; the due date is in the title.
   - `taskId = jobId` makes a replay detectable as `{outcome:'delivered',replayed:true}`.
   - ISOLATION maps to suppressed `owner_ineligible`; NOT_FOUND maps to suppressed `missing_party`.

`getMilestoneForJob` returns:
```
{milestoneId, grantId, grantName, funderPartyId, name, kind, dueDate, status, ownerIdentityId, ownerRole|null, adminOnly, version} | null
```
`ownerRole` comes from `membership_role`.

## 7. Changes to roles.js, the module catalog and the worker

- **`server/persistence/roles.js` (A):** as described in 2.7.
- **Module catalog (A):** no data or code change. Add an assertion in `tests/production-grants-migration.test.js` that `CAPABILITY_CATALOG.grants.dependencies` deep-equals `['core']` and that migration 7 seeds `'["core"]'`.
- **`server/production/worker.js` (B):**
  - The signature becomes `createProductionJobHandlers({crmRepository,moduleService,fundraisingRepository,grantsRepository})`.
  - It spreads `grantsRepository ? createGrantsJobHandlers({...}) : {}`.
  - Add `loadGrantsRepository({tenantPool,jobRepository,importModule,log})`, a copy of `loadFundraisingRepository` that tolerates only its own module's absence (log event `worker_grants_unavailable`).
  - The start path loads it and passes it in.
- **`server/production/app.js` (B):**
  - `defaultServices` creates `grantsRepository=createGrantsRepository({tenantPool,jobRepository,clock})` and `grantsService=createGrantsService({repository:grantsRepository, moduleService, giftReader: fundraisingService?{getGift:input=>fundraisingService.getGift(input)}:null, summary:createGrantsSummary({...}), clock})`.
  - Add `if(resolved.grantsService) installGrantsRoutes(app,{grantsService, requireTenantSession, requireCsrf, requireRecentAuthentication, requireModule})` next to the fundraising install.
  - When `giftReader` is null, link creation returns 403 and reconciliation returns `available:false`.

## 8. UI contract (`src/production`, C)

Access:
- New `grantsApi.js` exports `grantsAccess(modules, role)`, returning `{visible, readOnly, writable, admin, state}`, copying the `fundraisingAccess` pattern.
  - `visible` requires core and grants to be readable.
  - `writable` requires a WRITE role, grants write, and a state that is neither suspended nor retiring.
  - `admin` means role owner/admin and writable.
- `CrmWorkspace.jsx` `navigationForModules` adds `{key:'grants',label:'Grants',readOnly,writable,state}` after fundraising when visible, and lazy-loads `GrantsWorkspace`.
- A disabled pack shows no nav item and no deep-link rendering (it falls back to the default view).
- Read-only state shows a banner ("Grants is read-only for this workspace") and hides write controls instead of disabling them silently.

Screens:

| Component | Behavior |
|---|---|
| `GrantsWorkspace.jsx` | Tabs: Pipeline, Calendar, plus a selected-grant detail view |
| `GrantsPipeline.jsx` | Table, not drag-and-drop, so it is keyboard-safe. Filters: stage, funder, deadline range. Columns: name, funder, stage badge (text plus style, never colour alone), requested, awarded, deadline, next milestone. "Load more" uses the cursor |
| `GrantsCalendar.jsx` | Agenda list grouped by month with headings. Overdue badge and "my milestones" filter. Window: month back/forward buttons. Not a visual grid |
| `GrantsDetail.jsx` | Summary, stage actions, award, milestones table, documents table, gift links and reconciliation panel, history |
| `GrantsStageDialog.jsx` | Offers only the next stages allowed for the role (from `grantsLabels.js` `NEXT_STAGES`), with conditional fields: submittedOn, decisionDate, award amount and period, reason. Also handles reopen (admin) and award amendment |
| `GrantsMilestoneDialogs.jsx` | Create/edit, complete (document picker filtered to the matching category and final/submitted status, a reference field, and a required "I confirm" checkbox), reopen (reason) |
| `GrantsDocumentDialog.jsx` | Registers external evidence (location, sha256, metadata). Object-source registration takes objectId and revision as advanced fields, since no upload exists |
| `GrantsFunderPicker.jsx` | Searches `/api/crm/parties?search=` and **shows only `partyType==='organization'`**. It has no create-party action and links to CRM instead |
| `grantsLabels.js` | Stage, kind, category, status and drift labels; `NEXT_STAGES`; `KIND_CATEGORY` |
| `syntheticGrants.js` | Synthetic data |

Milestone owners come from `/api/crm/members`, filtered client-side to owner/admin/staff.

Reuse:
- Import from `fundraisingMoney.js`: `parseMoneyToCents`, `centsToDecimal`, `formatMoney`, `sumCents`. Money is never handled as floats.
- Also import `FundraisingDialog.jsx`, `FundraisingFields.jsx` and `FundraisingStates.jsx` (`useResource`, `resourceGate`, `useFocusFirstError`, `statusBadge`, `emptyState`, `inlineError`).
- None of these files are edited.

Accessibility:
- Tables have captions and `scope` headers.
- Native `<dialog>` with focus moved to the first field and returned to the trigger.
- The first invalid field is focused after a refused save.
- `aria-live="polite"` for save results.
- Dates use native `<input type="date">`; overdue is conveyed in text.
- Every control has a visible label.
- 409 shows "This record changed; reload" with a reload action.
- 404 on admin-only rows shows "Not found or not available to your role."

Synthetic mode:
- `syntheticEvaluationClient.js` routes `/grants...` to `syntheticGrantsResponse` and adds `grants` to its modules list as read-only, like fundraising.
- `syntheticGrants.js` holds three or four grants in different stages, funded by synthetic **organization** parties. Use an existing synthetic organization if there is one; otherwise define one in `syntheticGrants.js` with a new fixed uuid `20000000-0000-4000-8000-0000000000a1` and add it to the synthetic party search.
- Also included: milestones (one overdue, one completed with evidence, no admin-only rows) and one gift link with a drift example.
- No real names or PII.

Reports UI:
- `ReportsWorkspace.jsx` `REPORT_DATASETS` adds `grants` and `grant_milestones`, mirroring section 5 field names and types exactly.
- Update `tests/production-reports-datasets-ui.test.js` so the expected keys become `['parties','opportunities','gifts','pledges','grants','grant_milestones']`.

CSS: add grants rules to `production.css` using the existing tokens only.

## 9. Tests

Unit tests use scripted fake pools or fake services and run here. Every new test file is prefixed `production-grants-`, which avoids the legacy `grant-deadlines.test.js` and `grant-operations.test.js`.

**A**
- `tests/production-grants-migration.test.js`:
  - migration 23 is named `grants-pack-v1` and is last; `SCHEMA_VERSION===23`;
  - checksums of 1-22 are unchanged;
  - each of the 5 tables leads its PK with tenant_id and has ENABLE + FORCE + `_tenant_isolation` policy;
  - every actor FK is composite to memberships;
  - the funder FK targets `organizations`;
  - `gift_id` has **no** REFERENCES;
  - all named CHECKs are present;
  - the guard and append-only triggers are SECURITY INVOKER with a pinned search_path;
  - `membership_role` is SECURITY DEFINER, STABLE, tenant-bound, and REVOKEd from PUBLIC;
  - the dataset CHECK uses the expand pattern with the 9 values;
  - no statement touches `fundraising_*` or `records`;
  - the catalog dependency is pinned to `['core']`.
- `tests/production-grants-rules.test.js`:
  - the full transition table (allowed and refused for each role);
  - reason requirements and award validation;
  - the KIND_CATEGORY evidence matrix;
  - the date rules (future dates, evidence ≤ completedOn);
  - `reminderAvailableAt`;
  - cursor encode/decode tamper refusal.
- `tests/production-grants-repository.test.js`:
  - every statement carries `tenant_id=$1` and a `/*gr-…*/` marker;
  - lock order;
  - a version mismatch maps to CONFLICT;
  - close with open milestones returns 409; rescind with links returns 409;
  - award below the linked total returns 409; the link cap holds;
  - admin filtering is present in the SQL for non-admins;
  - the reminder is enqueued in the same session with the correct key;
  - the object state and sha check;
  - `getMilestoneForJob` shape.
- Version-pin updates, which must move to 23 and the new tail name:
  - `tests/production-db-migration-19.test.js`
  - `tests/production-crm-reminders.test.js`
  - `tests/production-foundation-migrations.test.js`
  - `tests/production-db-indexes.test.js`
  - `tests/production-fundraising-migration.test.js` (`VERSION`, `.at(-1)` and pending-slice assertions; the line-354 regex on migration 22 stays valid)
  - `tests/integration/production-database-boundaries-postgres.test.js`
- Function-list pins that must add `membership_role`:
  - `tests/production-db-roles.test.js`
  - `tests/production-tenant-control-privileges.test.js`
  - any TENANT_TABLES count assertions in the same files

**B**
- `tests/production-grants-service.test.js`: dual module authorization; the role matrix; giftReader rule checks (each refusal); reconciliation math including drift reasons and `available:false`; admin-only 404.
- `tests/production-grants-routes.test.js`: guards order; CSRF and recent-auth on writes; disabled returns MODULE_UNAVAILABLE on every route; suspended allows GET but refuses writes; strict bodies reject unknown keys; static paths are not captured by `/:grantId`; the actor comes from the session.
- `tests/production-grants-reporting.test.js`: DATASET_MODULE hiding; the single-line dataset format; the admin-only row filter in execute, export and dashboard; plain-date ranges; summary SQL is tenant-scoped with safe integers.
- `tests/production-grants-jobs.test.js`: every suppression reason; replay; generic title for admin-only; worker registration only when the repository loads.

**C**
- `tests/production-grants-ui.test.js`: nav gating per module state and role; read-only banner; dialogs and labels; money parsing via `fundraisingMoney.js`; the funder picker filters organizations; synthetic routes.
- Update `tests/production-reports-datasets-ui.test.js`.
- Check `tests/production-crm-ui.test.js` and `tests/production-fundraising-ui.test.js` for nav or synthetic-module pins and update them.

Real-Postgres integration tests are written now but **cannot run in this environment**. They are gated on `WIMBLO_FOUNDATION_VERIFY_PG_URL` like the existing integration tests.
- `tests/integration/production-grants-schema-postgres.test.js`:
  - forced RLS on 5 tables;
  - cross-tenant composite FK refusal (funder, owner, document, object);
  - every CHECK and trigger, including the transition graph, frozen funder, sticky admin_only, completed-frozen and archive-once;
  - events UPDATE/DELETE/TRUNCATE refused;
  - no DELETE privilege;
  - `membership_role` returns null for another tenant and for inactive members;
  - the migration applies forward on a populated database.
- `tests/integration/production-grants-api-postgres.test.js`:
  - the full lifecycle;
  - a concurrent award amendment versus a link (cap holds);
  - a concurrent close versus a milestone create;
  - a reminder job rolls back with its transaction;
  - fundraising rows are byte-identical before and after all grants operations.
- `tests/integration/production-grants-reporting-postgres.test.js`: no cross-tenant rows (including under `TimeZone='Pacific/Kiritimati'`), and admin-only filtering.

## 10. Work breakdown: three parallel Sonnet workstreams (exclusive file ownership)

Single owners of shared files:
- **A** owns `server/persistence/migrations.js`, `server/persistence/roles.js` and `server/production/moduleService.js`. moduleService.js is expected to stay unchanged.
- **B** owns all wiring in `server/production/app.js` and `server/production/worker.js`.
- Nobody edits:
  - fundraising files;
  - `crmRoutes.js` or `crmRepository.js`;
  - migrations 1-22;
  - the reusable `src/production/Fundraising*` and `fundraisingMoney.js` files.

**A: schema, rules, repository**
- Files:
  - `server/persistence/migrations.js` (migration 23)
  - `server/persistence/roles.js`
  - `server/production/moduleService.js` (test only)
  - new `server/production/grantsRules.js`
  - new `server/production/grantsRepository.js`
  - A's tests and all pin updates from section 9
- Contract that A provides to B, in `grantsRules.js` (pure, no I/O):
  - Constants: `GRANT_STAGES`, `MILESTONE_KINDS`, `DOCUMENT_CATEGORIES`, `KIND_CATEGORY`, `STAGE_TRANSITIONS`, `REOPEN_TRANSITIONS`.
  - `assertStageTransition({from,to,actorRole,reason,submittedOn,decisionDate,awardedCents,awardPeriodStart,awardPeriodEnd,today,grant})`
  - `assertAwardAmendment({awardedCents,linkedCents,reason})`
  - `assertMilestoneCompletion({milestone,document,object,completedOn,today,actorRole,reference,confirmed})`, returning `{adminOnly}`
  - `assertReminderDays(n)`, `reminderAvailableAt(dueDate,days,now)`
  - `canSeeAdmin(role)`, `encodeCursor(obj)`, `decodeCursor(s)`
  - Generic helpers are reused by importing from `fundraisingRules.js` (assertUuid, text, currencyCode, assertCents, assertIsoDate, requireReason, MAX_MONEY_CENTS). That file is read-only.
- Contract that A provides to B, in `grantsRepository.js`, as `createGrantsRepository({tenantPool,jobRepository,clock})`:
  - Every input carries `{tenantId, actorIdentityId, actorRole}`, and the repository applies the locks and rules.
  - Returns use the section-4 JSON shapes.

  | Method | Input / output |
  |---|---|
  | `listGrants` | `(tenantId,{stage,funderPartyId,deadlineFrom,deadlineTo,limit,cursor,includeAdmin})` → `{grants,nextCursor}` |
  | `getGrantDetail` | `(tenantId,grantId,{includeAdmin})` → `{grant,milestones,documents,giftLinks,events,eventsTruncated}` or null |
  | `createGrant` | input → grant |
  | `updateGrant` | input → grant |
  | `transitionStage` | input → grant |
  | `amendAward` | input → grant |
  | `createDocument` | input → document |
  | `archiveDocument` | input → document |
  | `listMilestones` | `(tenantId,{from,to,status,kind,ownerIdentityId,grantId,limit,cursor,includeAdmin})` → `{milestones,nextCursor}` |
  | `getMilestone` | `(tenantId,milestoneId,{includeAdmin})` → `{milestone,events}` or null |
  | `createMilestone`, `updateMilestone`, `completeMilestone`, `reopenMilestone` | input → milestone; enqueues the reminder |
  | `createGiftLink` | `{...ctx, grantId, gift:{giftId,partyId,amountCents,currency,giftType,status,giftDate}}` → giftLink |
  | `unlinkGift` | input → giftLink |
  | `listActiveGiftLinks` | `(tenantId,grantId)` → `[GiftLink]` |
  | `getMilestoneForJob` | `(tenantId,milestoneId)` → section 6 shape or null |

  Errors are PersistenceError codes only: INVALID, NOT_FOUND, CONFLICT or ISOLATION.

**B: service, routes, reporting, jobs**
- Files:
  - new `server/production/grantsService.js`, `grantsRoutes.js`, `grantsSummary.js`, `grantsJobs.js`
  - `server/production/crmReportingService.js`
  - `server/production/app.js` and `server/production/worker.js` wiring
  - B's tests
- `createGrantsService({repository,moduleService,giftReader,summary,clock})` returns a frozen object with:
  - `listGrants`, `getGrant`, `createGrant`, `updateGrant`, `changeStage`, `reopenGrant`, `amendAward`
  - `addDocument`, `archiveDocument`
  - `listMilestones`, `getMilestone`, `createMilestone`, `updateMilestone`, `completeMilestone`, `reopenMilestone`
  - `linkGift`, `unlinkGift`, `getReconciliation`, `getSummary`

  Each takes `{tenantId,actorRole,actorIdentityId,...}`.
- `installGrantsRoutes(app,{grantsService,requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule})`.
- B codes against A's contract using a fake repository. Integration happens when both land, with no shared files.

**C: UI**
- New files: `src/production/GrantsWorkspace.jsx`, `GrantsPipeline.jsx`, `GrantsCalendar.jsx`, `GrantsDetail.jsx`, `GrantsStageDialog.jsx`, `GrantsMilestoneDialogs.jsx`, `GrantsDocumentDialog.jsx`, `GrantsFunderPicker.jsx`, `grantsApi.js`, `grantsLabels.js`, `syntheticGrants.js`.
- Edits: `CrmWorkspace.jsx`, `ReportsWorkspace.jsx`, `syntheticEvaluationClient.js`, `production.css`.
- C's tests.
- C codes against the section-4 routes and shapes, using synthetic responses.

Sequencing:
- All three start in parallel.
- A's migration and roles must land before any integration test runs.
- The merge order is A, then B, then C.
- After the merge, the coordinator runs the full unit suite once.

## 11. Risks and open questions for the user

1. **Evidence integrity is weaker than legacy.** Legacy re-hashed stored bytes on completion. Production has no upload path, so v1 verifies against the object catalog's sha256 (no byte re-read), or accepts a staff-supplied hash for external evidence.
   - Acceptable for v1? Or should evidence-backed completion wait for an upload/download pipeline?
2. **Gift links in v1 at all?** They add cross-pack coupling, a non-atomic read-then-link, and drift handling.
   - The alternative is to defer links and show only requested/awarded figures.
   - Also: should fundraising later warn before voiding a gift linked to a grant? That would need a fundraising change, which this plan does not make.
3. **The funder must be an Organization.** Legacy allowed no funder, or a person (for example an individual trust).
   - Accept, or also allow person parties?
4. **Automatic reminders are new.** RFP A4.x says no automatic reminders exist today.
   - Ship opt-in CRM-task reminders, or cut the job from v1?
5. **The report engine gains a role-based row filter** (admin-only milestones). This is a shared reporting change.
   - The alternative is to exclude admin-only milestones from the dataset for everyone.
6. **Close-out is blocked by open milestones.** This is a new rule, not legacy.
   - Keep it, or allow closing with a warning?
7. **A disabled pack's queued jobs retry until dead-lettered.** This is existing worker behavior shared with fundraising, not new to grants, but it means dead-letter noise after disablement.
8. **Legacy grants data import** (SQLite `records` collection `grants`, documents and milestone history) is out of scope. It needs its own explicit, reconciled conversion plan (spec 4.4).
9. **Per-grant currency.** Gift links only work for grants in the fundraising base currency. Totals are never converted.

### Critical Files for Implementation
- server/persistence/migrations.js
- server/persistence/roles.js
- server/production/crmReportingService.js
- server/production/fundraisingRoutes.js (pattern for guards, zod, context and router; `fundraisingRepository.js` and `fundraisingJobs.js` are the matching patterns)
- src/production/CrmWorkspace.jsx