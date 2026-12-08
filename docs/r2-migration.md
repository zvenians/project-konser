# Private Blob to R2 migration

The migration changes storage references only. It retains ticket IDs, QR payloads, hashes, names, stock status, allocations, transaction status, amounts, and original storage objects. Nothing here enables sales, sends messages, changes production configuration, uploads to Blob, lists Blob objects, or deletes objects.

Only the release operator executes production commands. A production backup and successful isolated restore must precede database writes. Local test results do not establish live provider readiness.

## Inventory and current blocker

The private production export `r2-source-inventory.json` contains 985 current tickets, one proof, 985 PDF revision rows, and zero payload references. These represent 2,956 reference cells and 1,971 distinct objects: 985 current PDFs, 985 previous PDFs, and one payment proof.

Durable reference columns:

| Table | Column | Integrity evidence |
| --- | --- | --- |
| `ticket_inventory` | `file_key` | `file_hash`, validated barcode/category |
| `payment_submissions` | `receipt_file_key` | `receipt_size`, `receipt_mime`; legacy DB has no proof SHA |
| `ticket_pdf_revisions` | `previous_file_key` | `previous_file_hash` |
| `ticket_pdf_revisions` | `replacement_file_key` | `replacement_file_hash` |

Live inventory scans all public base-table text, varchar, JSON, JSONB, and array columns for actual reference values, including nested delivery payloads. Exact string leaves are migrated; embedded references in prose or unsupported SQL arrays block cutover for explicit handling. A table containing such references needs a single `id` primary key. Immutable `audit_logs` are counted/reported and preserved; the new migration ledger is excluded from source inventory. Known durable columns are inventoried even if their legacy paths do not match a known prefix. Demo URI values are preserved. No assumption is made that canceled orders, rejected proofs, or old revisions are disposable.

An offline export covers its supplied ticket/proof/revision rows; it cannot prove the absence of references elsewhere in a live database. Run the live dry-run before release. Newly discovered required objects or embedded references are blockers, never silently omitted.

The one proof returned HTTP 403 from the authorized legacy reader. On 8 December 2026 the owner approved recovery from the local file matching the original filename, size and MIME. Its recovery SHA-256 and approval provenance are retained privately. All 1,971 objects were verified in private R2 Standard storage (466,342,576 bytes). Following isolated Preview verification, batch `41129878-2108-47ed-9776-6c3882a9f11c` atomically migrated all 2,956 production reference cells and applied migration 032. Post-cutover comparison of 20 complete non-storage row sets passed: identities, QR values, stock, allocations and finance are unchanged. The old Blob references remain in the inventory and rollback ledger; no Blob objects were deleted. Because no old proof SHA exists, historical byte identity cannot be established; this is an explicitly approved recovery, not a claim of a verified Blob byte match.

## Release verification — 8 December 2026

- Restored production backup matched all 20 compared business tables before cutover. Backup SHA-256 and restore evidence are bound to the migration ledger.
- A real-R2 Preview with an isolated Neon database passed four staff logins, anonymous access denial, proof upload/preview, rejection/resubmission/approval, duplicate approval, two original PDF downloads, byte-identical ZIP entries, stock transitions, and original-QR check-in followed by duplicate rejection. No external messages were sent.
- Production role/mobile smoke passed 23 checks. Sales remain closed; the storage migration does not approve provider readiness or activate payments.
- The bucket also contains two clearly labelled Preview proof fixtures: 1,973 total objects, 466,404,098 bytes at release verification. These isolated tests did not modify production transactions.
- Production Blob reads are disabled after cutover. The read-only compatibility code and old objects remain available for an explicitly managed rollback.
- Brevo attachment preservation, outage fallback and delivery behavior passed mocked-provider integration tests. No actual Brevo/Dikontak delivery was performed as part of this migration; storage verification must not be presented as delivery confirmation.

## Adapter and object keys

Node 24 loads `lib/private-storage.ts` directly. `createPrivateStorage({env, client}).openPrivateObject(reference)` performs complete R2 GETs through the same reader as the application. Environment:

- `STORAGE_PROVIDER=r2`
- `R2_ACCOUNT_ID`, `R2_BUCKET_NAME`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`
- `R2_MIGRATION_PREFIX`, default `private-migration/2026-12-08`
- `PRIVATE_STORAGE_MIGRATION_CONCURRENCY`, default `10`, accepted `1..32`

References are explicit `r2:<prefix>/sha256/<sha256>.pdf` for PDFs, or `r2:<prefix>/sha256/<sha256>` for other bytes. The prefix is part of the actual object key, with no implicit prefix applied by the adapter. Existing `r2:` refs keep their keys and must also pass GET verification.

Vercel Preview must set `R2_PREVIEW_BUCKET_NAME` to a separate bucket, different from `R2_BUCKET_NAME`. The adapter uses only that Preview bucket for R2 uploads, reads and deletes and fails closed if it is missing, invalid or equal to `R2_BUCKET_NAME`. Production continues to use `R2_BUCKET_NAME`. Configure Preview credentials with access only to its bucket. The gated loopback `R2_TEST_ENDPOINT` continues to use its disposable `R2_BUCKET_NAME`. References remain `r2:<object-path>`; neither the bucket name nor the endpoint belongs in the reference.

The migration uses conditional SDK `PutObject` with `IfNoneMatch: '*'`, `StorageClass: STANDARD`, `Metadata.sha256` computed from the uploaded bytes, and private/no-store caching. Existing objects are verified rather than overwritten. A concurrent-create HTTP 412 is followed by full GET verification. [Cloudflare documents atomic conditional writes](https://developers.cloudflare.com/r2/api/s3/conditional-operations/). No public bucket URL or presigned download is generated.

## Validate and plan without storage or DB writes

Private source root:

```text
C:/Users/ACCOUNTING/.codex/private/symphonyoffaith/tickets-2026-12-08
```

Override it with `PRIVATE_TICKET_VALIDATION`. The tool pins the approved summary and manifest SHA-256, verifies summary totals/category counts/serial coverage, validates all 985 source sizes, hashes, PDF magic, statuses and original barcode/category evidence. It validates the historical files explicitly identified in the manifest when present. Required old hashes missing there are searched in sibling private roots `tickets-985-web`, `tickets-985`, `tickets-985-final`, and `tickets-985-landscape`. Symlinks are skipped during searches. Paths are resolved and confined to approved private roots.

```powershell
node scripts/migrate-private-storage.mjs --local-only
node scripts/migrate-private-storage.mjs --inventory-file "C:/Users/ACCOUNTING/.codex/private/symphonyoffaith/r2-source-inventory.json"
```

With no `--inventory-file`, set `DATABASE_URL` through the existing private environment/DNS wrapper and run:

```powershell
node scripts/migrate-private-storage.mjs
```

The live inventory uses a read-only repeatable-read transaction. The tool prints counts and a credential-free database fingerprint and writes `r2-migration-inventory.json` under the private source root. Missing-object locations stay in that private report. Dry-run does not contact R2 or Blob, create database tables, or modify database records. It writes only the private report, and does not create a resumable upload checkpoint.

## Local recovery index

Use `--local-index <private-json-file>`, `PRIVATE_STORAGE_LOCAL_MANIFESTJSON`, or `PRIVATE_STORAGE_LOCAL_MANIFEST`. Each key is the exact original database storage reference:

```json
{
  "payment-proofs/ORDER/example/original.webp": {
    "path": "C:/Users/ACCOUNTING/.codex/private/symphonyoffaith/history/original-proof.webp",
    "sha256": "the-64-character-lowercase-sha256-of-the-recovered-file",
    "size": 765164,
    "mime": "image/webp"
  }
}
```

Do not use the example key/hash literally. Paths must resolve beneath the private `symphonyoffaith` directory. Every indexed file is verified against the index and all available DB hash/size/MIME evidence. This permits the proof and historical objects to migrate without Blob access. Unused index entries are ignored.

## Stage and resume

After the operator has the approved private bucket credentials:

```powershell
node scripts/migrate-private-storage.mjs --upload --inventory-file "C:/Users/ACCOUNTING/.codex/private/symphonyoffaith/r2-source-inventory.json" --local-index "C:/Users/ACCOUNTING/.codex/private/symphonyoffaith/r2-local-index.json"
```

Use a recovery index only after the owner confirms its source. Upload stages every available required object, including all 985 validated current PDFs and locally recoverable historical PDFs. Each new object is GET-verified for size/SHA-256 and PDF magic where applicable. Proof image magic is also checked. Interrupted response bodies receive at most one additional GET; repeated interruption and authorization failures stop verification without database writes.

Work runs in batches of ten by default. Every operation settles before a single checkpoint write for that batch; there are no concurrent checkpoint renames. `r2-migration-checkpoint.json` records batch ID, original refs, source/manifest/summary fingerprints, destination and verified objects. Resume with the same command. Deterministic keys and conditional uploads avoid duplicate objects. In-run repeated references reuse their verified object record.

### Recent GET evidence plus fresh HEAD

All objects must receive a successful full GET/size/SHA verification at least once. Subsequent `--upload` or `--apply` processes can reuse that evidence from the **trusted private operator checkpoint** only when the original GET `verifiedAt` is less than one hour old, is not in the future, and matches the locally revalidated source SHA/size, exact object reference, checkpoint destination account/bucket, and exact configured content-addressed key `r2:<prefix>/sha256/<sha256>[.pdf]`. A fresh bounded R2 `HeadObject` must confirm the byte size and, when present, `Metadata.sha256`. No Blob reader is involved in HEAD verification. New records include the destination explicitly; older checkpoints remain usable through their matching batch destination.

The HEAD path keeps the original `verifiedAt` unchanged and adds `headVerifiedAt`; repeated HEADs never extend the one-hour GET evidence lifetime. Size drift or SHA metadata drift fails closed without falling back to a download. An old, missing, future-dated, wrong-reference, wrong-source, or otherwise ineligible checkpoint record requires a full GET. Keys outside the exact configured content-addressed prefix always require full GET verification. A missing required pre-existing R2 object fails; a missing new destination can be conditionally uploaded and fully GET-verified. A changed checkpoint destination is rejected before staging.

Older objects uploaded without SHA metadata may use recent verified GET evidence plus a matching HEAD size. **Tradeoff:** HEAD does not independently rehash the body. A replacement with different bytes but the same size and absent/stale matching metadata cannot be detected by this fast path. It relies on an untampered, access-controlled private checkpoint and content-addressed objects remaining immutable between GET and HEAD. Do not treat the checkpoint as untrusted input or permit other writers to overwrite these keys during migration. This avoids downloading roughly 465 MB again on a slow connection, while preserving the original GET evidence timestamp for the ledger.

Use `--verify-full` on either command to force full GET verification for every distinct required object in that run, regardless of checkpoint age:

```powershell
node scripts/migrate-private-storage.mjs --apply --verify-full --local-index "C:/Users/ACCOUNTING/.codex/private/symphonyoffaith/r2-local-index.json"
```

HEAD checks still reject size/metadata drift in full mode. These changes do not alter an already-running process that loaded the earlier module; let that process finish and retain its checkpoint. Do not run concurrent commands against the same checkpoint.

If required objects remain missing, the tool finishes staging available objects, writes `r2-migration-missing.json`, exits nonzero, and leaves the database unchanged. It reports the staged count honestly. Keep the checkpoint and resume after providing the source.

`ALLOW_REQUIRED_BLOB_READS=true` is an explicit optional escape hatch for required missing references only. It imports only Blob `get`, never `put`, `list` or `del`. A denied/missing object is reported and not retried in a loop. Leave this unset for the current 403 proof; no download dependency is required for the locally recoverable 1,970 PDFs.

## Backup and atomic apply

Keep all backup, restore evidence, inventory and checkpoint files outside Git. Before applying, close real transactions and ensure old writers and background jobs cannot introduce new storage refs during release. Deploy compatible R2 readers before pointer cutover. The script does not alter production flags or application settings itself.

Required process environment for **each database-writing command**:

```text
REAL_TRANSACTIONS_ENABLED=false
PRIVATE_STORAGE_MIGRATION_WRITES=CONFIRM
VERIFIED_BACKUP_FILE=<full private database backup path>
VERIFIED_RESTORE_EVIDENCE_FILE=<private JSON evidence path>
MIGRATION_DATABASE_FINGERPRINT=<fingerprint printed by LIVE dry-run>
```

The backup must exceed 1,000 bytes. Its SHA-256 is streamed and compared with a restore evidence JSON record:

```json
{
  "backup_sha256": "actual-backup-file-sha256",
  "restore_verified": true,
  "restored_at": "2026-12-08T00:00:00Z",
  "database_fingerprint": "fingerprint-from-live-dry-run"
}
```

The evidence describes a completed isolated restore of that exact backup for the intended production source; it must not merely claim a dump was created. The script validates this attestation, its hash binding and target fingerprint, but cannot perform or independently prove the operator's restore exercise. Main owns the backup/restore validation and evidence creation.

```powershell
node scripts/migrate-private-storage.mjs --apply --local-index "C:/Users/ACCOUNTING/.codex/private/symphonyoffaith/r2-local-index.json"
```

Apply always uses a fresh **live** inventory even if `--inventory-file` is also present. Missing required sources block before any database writes. Before the database transaction begins, each required object must pass either full GET verification or the recent trusted GET evidence plus fresh HEAD checks above. `--verify-full` requires fresh GETs for all objects. In that transaction the script:

1. Takes a migration advisory lock and write-conflicting locks on storage-bearing tables only.
2. Re-inventories the database and rejects a changed source fingerprint or unhandled reference.
3. Applies additive/idempotent migration 032, inserts one batch row, bulk-inserts verified objects and complete original/replacement cell values, then updates grouped table/column refs via `jsonb_to_recordset`.
4. Records `032-private-storage-migration.sql` in `schema_migrations` with conflict-safe insertion and commits the whole change together.

Thousands of individual network round trips are avoided. IDs, hash fields, QR values, status, allocations and finance fields are not assigned by any update. Partial pointer cutover cannot commit. Object staging can survive a failed transaction safely.

With the checkpoint retained, a repeated live dry-run or apply recognizes the matching `APPLIED` ledger **before** comparing the now-changed source fingerprint and returns success without uploads or pointer writes. A rolled-back batch refuses reuse; archive its private checkpoint before planning a new batch. Do not discard the ledger. If inventory legitimately changes before cutover, retain/archive the old checkpoint and build a new plan; staged content-addressed objects remain reusable.

## Whole-batch rollback

Rollback requires a fresh verified backup/evidence and the same database-writing guards. It does not require ticket source files or working R2 credentials:

```powershell
node scripts/migrate-private-storage.mjs --rollback "batch-uuid-from-checkpoint-or-ledger"
```

It locks the batch and affected tables, checks **every** current reference against that batch's replacement value, and restores all original cells in one transaction. Any changed/deleted row aborts the entire rollback; there is no partial or forced overwrite. Nested JSON is compared as a full cell to preserve later application changes. Repeating a completed rollback succeeds without rewriting refs. Ledger rows and every R2/Blob object remain intact. Restoring old refs does not make inaccessible Blob bytes readable; keep compatible legacy readers only for the rollback window approved by the operator.

## Focused tests

```powershell
node scripts/migrate-private-storage.mjs --self-test
$env:DATABASE_URL='postgres://postgres@127.0.0.1:58431/sof_r2_migration_test_fresh_suffix'
node scripts/migrate-private-storage.mjs --self-test-db
```

DB self-test allows only loopback `127.0.0.1` and database names `sof_r2_migration_test` or `sof_r2_migration_test_<lowercase suffix>`. It creates that database if absent, requires an empty schema, and retains it for inspection. Use a fresh suffix for another run; the script never deletes prior test evidence.

The self-test uses mocked S3 commands, checking conditional writes, upload SHA metadata, collision preservation, application-reader full GETs, bad bytes and backup refusal. It also verifies one initial GET followed by HEAD-only resume, old objects without metadata, unchanged GET timestamps after HEAD, stale/future/missing/mismatched checkpoint fallback, exact-prefix restrictions, forced full GETs, and fail-closed size/SHA metadata drift. These tests use in-memory records and never read or modify the real ticket checkpoint. The DB test uses 985 fixture ticket rows, 985 old/new revision rows, one proof and one nested delivery payload: 1,971 distinct objects and 2,957 reference cells. It checks migration reruns, stale-plan atomic abort, applied-batch replay, unchanged QR/status/allocation/amount fields, preserved immutable audit data, rollback conflict refusal, exact whole-batch restoration, rollback replay, and retained object/reference ledgers. The extra cell versus production is the deliberate nested payload fixture. No real provider transport runs in either test.

Production network/DNS and real bucket credentials are separate release checks. Mock-based tests do not establish real uploads or provider delivery; the staging evidence above records the independently completed real R2 transfer and approved proof recovery.
