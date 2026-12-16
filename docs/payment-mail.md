# Payment email operations

Apply migration 051 after 049 and 050 together with the matching worker. No historical checkout messages are backfilled. The existing delivery queue stores event topics and reservation versions or proof IDs. The payment_mail_links table holds hashes only. Order and public donation links require the mail. cookie resolver in lib/guest.ts. LIVE donors use the signed-in livestream and My donations. Keep same-origin on the native payment pages.

## Scheduler

The Vercel delivery cron is daily. The GitHub Actions recovery workflow requests a run every ten minutes when enabled. Runs can be delayed. It cannot guarantee timely event delivery or reminders. No schedule, paid plan or production flags were changed. Arrange an authorized scheduler calling GET /api/cron/delivery every five minutes with the existing bearer authentication. Monitor non-2xx responses, remindersQueued and the age of pending jobs. Do not send a diagnostic JSON body. The expiry endpoint remains independently scheduled. Without regular calls, checkout messages older than one hour are suppressed and other eligible events may be delayed.

Only after cadence is verified, enable PAYMENT_REMINDER_SCHEDULER_ENABLED=true through audited deployment configuration and enable giving.reminders through the admin settings. Hours are distinct integers from 1 to 23, defaulting to 6 and 1. The worker admits reminders within 15 minutes after their due time and checks again after quota reservation. Old versions, active review, closed orders and superseded reminders cannot send. Disable either switch to stop reminders. The next sweep cancels stale queued work. Demo rows skip new events. UAT simulates new MAIL jobs and retains the existing restricted fulfillment relay.

## Delivery and rollback

The admin quota is a local rolling 24-hour count of Brevo attempts. The defaults are 300 with 30 reserved for access and OTP. Donations and final reminders leave another 10% of regular capacity for tickets, earlier reminders leave 20%. Verify actual account limits independently. SENT means provider acceptance. Only callbacks or staff reconciliation establish delivery. UNKNOWN requires evidence before retry. Provider idempotency does not guarantee exactly-once delivery.

For rollback stop dispatch first. Disable reminder scheduling and the five event triggers on the source tables before reverting worker code. Preserve the LIVE channel guard, queued history, link hashes and audit data. Isolate pending MAIL jobs from older workers before restarting, since older workers interpret unknown jobs as fulfillment. Never replay accepted deliveries.

The focused tests/payment-mail-db.mjs fixture uses an isolated in-memory PostgreSQL instance via @electric-sql/pglite on NODE_PATH and a fake provider. It does not need application secrets.
