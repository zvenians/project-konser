# Isolated Preview UAT

The seed CLI uses the existing Neon role to create **sof_uat_dec9**. It never copies rows, PDFs or barcodes from the reference Preview DB. The five venue classes retain the event catalog names, prices and capacities: VVIP 77, VIP 77, GOLD 177, SILVER 277 and REGULER 377 (985 total).

Run from the repository root with the installed Node runtime:

```powershell
node scripts/seed-uat.mjs --prepare-db
node scripts/seed-uat.mjs --migrate
node scripts/seed-uat.mjs --seed
node scripts/seed-uat.mjs --verify
```

`--migrate` calls the existing `scripts/migrate.mjs` and requires migration 036 to exist. All migration writes target the new database. The CLI probes IPv4 addresses and verifies the Neon hostname in TLS; migration runs with a private DNS preload so the connection string retains its hostname. This workaround is local to the CLI. Preview receives the regular hostname connection string.

Private artifacts live under `C:/Users/ACCOUNTING/.codex/private/symphonyoffaith/`:

- `uat.env`: isolated DB URL and scoped Preview R2 configuration. The seed never copies provider API keys or changes an existing config file.
- `uat-accounts.json`: four distinct strong passwords, with ADMIN, FINANCE, CHECK_IN and STREAM_OPERATOR roles. Reruns verify accounts without rotating passwords or sessions.
- `uat-pdfs/` and `uat-stock-manifest.json`: full synthetic PDFs, fresh UUID/QR identities and SHA-256 hashes.
- `uat-seed-verification.json`: counts and verification time; diagnostic logs also stay private.

The bucket is exactly `symphony-of-faith-preview`, distinct from `R2_BUCKET_NAME`. Every object key is under `uat/`; application references are `r2:uat/<uuid>.pdf`. PDFs have an explicit UAT watermark, no admission value and a unique `SOF-UAT` QR. Uploads use create-only conditional writes and downloaded-byte hash checks. Existing objects are never overwritten. Activated ticket records and their PDFs are never rewritten by seed. Interrupted work resumes from the private manifest and reserve ledger; a dead process's owned lock can be recovered automatically.

## Reset behavior

Migration 037 adds a separate reserve ledger and the SQL reset function. Initial seed stores **1,970 PDFs**: 985 active inventory tickets and 985 unused reserve identities. Reserve rows are not saleable ticket inventory and have never been issued or voided.

The Settings owner integrates `<UatReset locale={locale} />` only for an ADMIN in strict UAT mode. The server independently checks `isUatMode()`, the actual authenticated ADMIN, the typed `RESET PREVIEW UAT` confirmation and a UUID request key. SQL also checks the connected database, private environment marker, ADMIN role, catalog and every inventory ticket's reserve provenance.

A reset atomically:

1. Voids all existing active inventory tickets; old QR codes are never revived.
2. Cancels orders, revokes guest/download/claim/stream access and expires UAT donations.
3. Cancels pending/unknown/processing delivery work, retains prior dispatch details in audit history and rotates dispatch keys to fence stale worker acknowledgements.
4. Inserts 985 fresh inventory IDs/QRs from the already uploaded reserve, and appends status/audit history. Orders, allocations, check-ins, proofs and old tickets remain stored.

No PDF rendering, R2 upload or provider call occurs in reset. SQL has a 3-second lock timeout and a 15-second statement timeout; post-write checks run inside the same transaction. Repeating a successful request key returns the original result without another reset.

**Migration 040 adds resumable reserve preparation from `/admin/testing`.** Use **Prepare / resume reserve** to stage missing PDFs, or confirm **Reset preview UAT** to prepare them first and then perform the atomic reset. Work is split into twenty-PDF requests with at most four concurrent storage operations and a 45-second request deadline with persisted IDs, hashes and expiring leases. Conditional R2 uploads never overwrite existing files. Each downloaded PDF is SHA-256 verified before the complete batch enters the reserve ledger. Interrupted requests resume with the same identities. A successful reset request is idempotent, and the next reset prepares fresh reserve again without requiring a terminal. The seed CLI remains an optional bootstrap/recovery tool. Preparation never changes existing orders or active inventory. If reserve is insufficient, reset fails before changing data. There is no unlimited background PDF generation and no hidden provider job. A message already submitted to an external provider cannot be recalled; reset revokes its ticket links and prevents an old local worker acknowledgement from reviving dispatch state.

## Verification

```powershell
node --test tests/uat-tooling.test.mjs
node scripts/uat-reset-integration.mjs
```

The integration rehearsal uses the already-running local PostgreSQL on port 58431, creates a distinct schema in local `sof_uat_dec9`, runs migrations and reapplies 037 twice. It checks staff role refusal, fresh IDs, retained history, request idempotency, reserve exhaustion rollback and an overlapping delivery submission. It does not start a server, contact providers, read original QR data or run a build. Rehearsal schemas are kept for inspection.

## Testing Center and shared inventory

`/admin/testing` is rendered only for an authenticated ADMIN under strict Preview UAT guards. It provides actual stock and reserve counts, database checks with persisted PASS/FAIL evidence, links to normal checkout/claim/donation/check-in flows, and an explicit temporary livestream-to-PDF mapping test. That test uses the real reservation helper inside a rolled-back savepoint; it never saves an official mapping, issues tickets, grants venue admission or opens sales.

Migrations 039 and 042 separate a sales package from its PDF pool, units and admission rights. Venue packages retain their original pool. The seven livestream mappings stay NULL until confirmed by the organizer. Both attendance types then reserve the same original PDF rows atomically. The capacity is 985 in total, never 985 per attendance type. Donations do not use inventory.

Only the approved test WhatsApp and email are accepted before checkout or donation writes. The quota action reads the authenticated production relay's actual rolling dispatch ledger and Brevo attempt budget; it does not claim to report WhatsApp account credit. SENT means provider acceptance; DELIVERED and READ require provider evidence. Never resend an accepted/unknown job to manufacture a success status.

An operator must explicitly authorize a reset of their current UAT transactions. Reset retains history, cancels access and voids old QR identities. Production sales settings, accounts, ticket PDFs and stock are outside this tool's scope.
