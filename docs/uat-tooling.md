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

**After each successful reset, run `node scripts/seed-uat.mjs --seed` to refill the reserve before the next reset.** This creates only another 985 staged identities; it does not replenish or modify allocated active stock. If reserve is insufficient, reset fails before changing data. There is no unlimited background PDF generation and no hidden provider job. A message already submitted to an external provider cannot be recalled; reset revokes its ticket links and prevents an old local worker acknowledgement from reviving dispatch state.

## Verification

```powershell
node --test tests/uat-tooling.test.mjs
node scripts/uat-reset-integration.mjs
```

The integration rehearsal uses the already-running local PostgreSQL on port 58431, creates a distinct schema in local `sof_uat_dec9`, runs migrations and reapplies 037 twice. It checks staff role refusal, fresh IDs, retained history, request idempotency, reserve exhaustion rollback and an overlapping delivery submission. It does not start a server, contact providers, read original QR data or run a build. Rehearsal schemas are kept for inspection.
