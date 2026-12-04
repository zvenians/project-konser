# Staff operations release

Open `/admin/login` for staff access. Buyer checkout and ticket claims remain separate. Admins manage staff accounts; Finance reviews QRIS and deliveries; Check-in scans venue tickets; Stream Operator manages viewer access.

## Verify before releasing

1. Create a disposable PostgreSQL database on loopback (for example `sof_operations_test`) and apply `npm run db:migrate`. Never use a production database for tests.
2. Run `npm test`, `npm run lint`, `npx tsc --noEmit`, and `npm run build`.
3. Start `node scripts/blob-test-server.mjs` on loopback. With `REAL_TRANSACTIONS_ENABLED=false`, set `VERCEL_BLOB_API_URL=http://127.0.0.1:3198` and `BLOB_READ_WRITE_TOKEN=vercel_blob_rw_sofmock_test_only` in your local application and test processes only. Point `APP_URL` at the loopback application (for example `http://127.0.0.1:3190`).
4. Run the browser tests under `scripts/*-integration.mjs` for staff accounts, transactions, QRIS, buyer downloads, and livestream. Run `scripts/delivery-integration.mjs` against its separate disposable database for simulated provider responses, recovery, and callbacks.
5. In an authorized staging setup, confirm original QRIS, private payment-proof/PDF storage, approved provider templates and sender, delivery callbacks, and real playback with test recipients and inventory only. [Delivery configuration](delivery-operations.md) lists the necessary settings.

## Production

- Back up the production database with a PostgreSQL client matching the server major version, restore it to a private isolated database, and verify migrations 019–021 on the restored copy. Migration 019 records canonical QRIS references without rewriting historical receipts. Migration 020 adds donation outbox support and dispatch state without changing verified payments. Migration 021 restores the legacy refund status so refunded livestream orders can revoke access.
- Confirm that preview and production databases, Blob stores, and provider settings are separate. Set all signing/authentication secrets only in the deployment environment.
- Approval schedules a scoped job after commit. Enable and verify the 10-minute recovery workflow using the [delivery configuration](delivery-operations.md) before relying on automatic retries. The daily Vercel cron remains available as a fallback.
- Verify the backup by restoring it to an isolated database. Apply migrations before deploying the reviewed commit to production. Check staff sign-in and guest checkout on the live site after deployment.

## Venue capacity reconciliation (PR #7)

The capacity proposal is staged as `db/pending/022-venue-capacity-from-ticket-pdf.sql`, outside the migration runner. Version 018 remains the already-applied QRIS migration. The proposal lists 985 seats while the existing catalogue lists 1,685. Confirm counts for VVIP, VIP, Gold, Silver and Reguler from the organizer's official PDF manifest before promoting 022. At promotion, update the catalogue, demo seed and capacity verifier together. The migration rejects excess real inventory and only retires unused synthetic demo stock. It preserves original PDFs, identifiers and barcodes.
