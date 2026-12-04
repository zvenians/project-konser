# Staff operations release

Open `/admin/login` for staff access. Buyer checkout and ticket claims remain separate. Admins manage staff accounts; Finance reviews QRIS and deliveries; Check-in scans venue tickets; Stream Operator manages viewer access.

## Verify before releasing

1. Create a disposable PostgreSQL database on loopback (for example `sof_operations_test`) and apply `npm run db:migrate`. Never use a production database for tests.
2. Run `npm test`, `npm run lint`, `npx tsc --noEmit`, and `npm run build`.
3. Start `node scripts/blob-test-server.mjs` on loopback. With `REAL_TRANSACTIONS_ENABLED=false`, set `VERCEL_BLOB_API_URL=http://127.0.0.1:3198` and `BLOB_READ_WRITE_TOKEN=vercel_blob_rw_sofmock_test_only` in your local application and test processes only. Point `APP_URL` at the loopback application (for example `http://127.0.0.1:3190`).
4. Run the browser tests under `scripts/*-integration.mjs` for staff accounts, transactions, QRIS, buyer downloads, and livestream. Run `scripts/delivery-integration.mjs` against its separate disposable database for simulated provider responses, recovery, and callbacks.
5. In an authorized staging setup, confirm original QRIS, private payment-proof/PDF storage, approved provider templates and sender, delivery callbacks, and real playback with test recipients and inventory only. [Delivery configuration](delivery-operations.md) lists the necessary settings.

## Production

- Back up the production database and confirm new `019`–`020` migrations against a sanitized snapshot before release. Migration 019 records canonical QRIS references without rewriting historical receipts. Migration 020 adds donation outbox support and dispatch state without changing verified payments. Migration 021 restores the legacy refund status so refunded livestream orders can revoke access.
- Confirm that preview and production databases, Blob stores, and provider settings are separate. Set all signing/authentication secrets only in the deployment environment.
- Confirm the job recovery cadence separately from immediate dispatch. Approval schedules a scoped job after commit. The current daily Vercel cron is an emergency recovery sweep, not a guarantee of minute-level retries. If minute-level recovery is required, call the same protected cron endpoint from an approved scheduler with that cadence. See [Vercel cron limits](https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing).
- Obtain explicit release approval before pushing to `main`, running production migrations, or deploying. Check the deployed staff sign-in and guest checkout routes afterward without making a payment.
