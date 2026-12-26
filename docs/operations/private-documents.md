# Production private documents

The typed CRM document service uses PostgreSQL metadata, immutable revisions and scan facts, and AES-256-GCM encrypted bytes in a private, versioned S3 bucket. It is separate from the historical evaluator document service.

Required deployment configuration:

- Existing `DOCUMENT_STORAGE_PROVIDER=s3`, private bucket, namespace, credentials and approved region. Startup verifies private storage; each document operation checks the tenant's saved residency against the configured region.
- `DOCUMENT_ENCRYPTION_KEY`: a separately retained 32-byte hex or padded base64 key, distinct from MFA and backup keys. Preserve it through restarts and recovery. Changing it without a reviewed re-encryption migration makes prior files unreadable; this release does not provide online key rotation.
- `DATA_RESIDENCY_CONFIRMED=true` after the operator verifies provider placement. Configuration alone does not prove physical location.
- `CLAMAV_SOCKET_PATH`: absolute local clamd socket path; alternatively, `CLAMAV_HOST=127.0.0.1` or `::1` with `CLAMAV_PORT`. `CLAMAV_TIMEOUT_MS` defaults to 5000 and cannot exceed 30000. Configure and maintain the daemon's signature database separately.

Absent storage/key/placement/scanner configuration disables uploads honestly. Metadata remains available. The existing Neon adapter does not guarantee exact provider versions, so it cannot serve this encrypted document path. Never relabel Neon as native S3 to bypass that requirement.

Uploads are bounded to 1 MiB and checked against accepted content types. They are scanned before anything is stored, then encrypted and read back from the exact provider version. Only a checksum-bound clean result can be published. Unavailable scanning stores and records nothing; detected malware never produces a downloadable revision (a flagged CRM file is kept as a quarantined record). Download rechecks current session and document access after storage I/O. Responses are attachments with no-store and nosniff headers.

Administrators can change access, extend retention, and change legal holds with a saved version and reason. Policy, object lifecycle metadata and audit change in one transaction. Previously restricted revisions remain restricted after access broadens. Ordinary routes do not delete document history or provider objects.

## Scanner health

Uploads are offered only while a live probe (`PING` and `VERSION`, 2 s limit) succeeds. A ready answer is reused for 60 s and any other answer for 10 s. A failed scan stores nothing and makes the next check probe again; probes start at least a second apart. When the offer opens or closes the server logs `scanner_gate` with one code: `stale_signatures`, `unreachable`, `bad_reply` or `recovered`. A probe can succeed while every scan fails, so a failed scan also logs `scanner_scan` with the code `scan_failed`, at most once a minute per server process.

Signatures older than 3 days count as unavailable, so keep signature updates running. The `VERSION` date has no time zone: **run clamd in UTC** (`TZ=UTC`). The date is read as UTC. A daemon ahead of UTC makes signatures look younger by its offset: only those newer than the offset are refused as future-dated (5 minutes of clock skew are allowed), and older ones pass until they are 3 days plus the offset old, so the age limit is loosened. A daemon behind UTC makes them look older, which tightens it.

Two checks are still owed against a real clamd before uploads are accepted as working: the exact `VERSION` reply format, and an EICAR detection.

## Reconciliation and recovery

An interrupted upload, rejected revision or ambiguous commit retains the object catalogue. Do not delete an object merely because the browser reported failure. Review quarantined/unpublished uploads in the document panel; pre-scan and staged objects also require operator inventory.

Run the read-only inventory with server-side `DATABASE_URL`, `RECONCILE_TENANT_ID` and `DOCUMENT_STORAGE_NAMESPACE`:

```sh
node scripts/reconcile-crm-documents.mjs
```

`RECONCILE_LIMIT` is 1–100 and `RECONCILE_OFFSET` selects the next bounded page. The JSON includes private provider references: keep it in the operator's private evidence location, never Git or public build artifacts. The command does not need the document key, does not fetch bytes, and does not delete anything. Repeat after in-flight uploads settle before deciding an object is unlinked.

Inventory only the selected tenant and document namespace. Match the complete `(tenant_id, object_id, revision)` against `crm_document_revisions`, `crm_document_scans` and `crm_attachment_links` (inventory reports `legacy_linked`); inspect provider bucket, key, exact version, state, checksums, retention and hold before any separately authorized cleanup. A missing/invalid provider version is unresolved custody, not permission to delete the latest object. Never use a provider-wide sweep or bypass a legal hold. This release performs no automatic orphan deletion.

Tenant recovery includes document, revision, scan and object metadata plus immutable audit facts. Retain the document encryption key separately from archives and verify exact provider versions remain available. A database-only restore cannot recreate missing private bytes. Exercise populated revision recovery and a real scanner clean/EICAR check in the deployment environment before claiming hosted document acceptance.
