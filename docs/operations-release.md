# Staff operations release

Open `/admin/login` for staff access. Buyer checkout and ticket claims remain separate. Admins manage staff accounts; Finance reviews QRIS and deliveries; Check-in scans venue tickets; Stream Operator manages viewer access.

Staff can sign in with their assigned username or existing email. Usernames are unique, case-insensitive, 3–32 characters, and begin with a letter; remaining characters may include letters, numbers, `.`, `_`, or `-`. Migration 044 adds the nullable username without replacing accounts. Email and username share the account lockout. Password resets revoke all sessions; passwords and credential files stay outside the repository. Keep UAT and production passwords separate.

## Verify before releasing

1. Create a disposable PostgreSQL database on loopback (for example `sof_operations_test`) and apply `npm run db:migrate`. Never use a production database for tests.
2. Run `npm test`, `npm run lint`, `npx tsc --noEmit`, and `npm run build`.
3. Start `node scripts/s3-test-server.mjs` on loopback. Use its disposable `testR2` credentials, `STORAGE_PROVIDER=r2`, `R2_TEST_ENDPOINT=http://127.0.0.1:3199`, `VERCEL_ENV=preview`, and `REAL_TRANSACTIONS_ENABLED=false`. Keep the application and integration PostgreSQL database on loopback. The browser integration scripts additionally require `NODE_ENV=test` and refuse real bucket credentials; the application may run its production build with the preview environment. See [R2 migration operations](r2-migration.md). Never upload integration fixtures to Blob.
4. Run the browser tests under `scripts/*-integration.mjs` for staff accounts, transactions, QRIS, buyer downloads, and livestream. Run `scripts/delivery-integration.mjs` against its separate disposable database for simulated provider responses, recovery, and callbacks.
5. In an authorized staging setup, confirm original QRIS, private payment-proof/PDF storage, approved provider templates and sender, delivery callbacks, and real playback with test recipients and inventory only. [Delivery configuration](delivery-operations.md) lists the necessary settings.

## Production

- Back up the production database with a PostgreSQL client matching the server major version, restore it to a private isolated database, and verify migrations 019–021 on the restored copy. Migration 019 records canonical QRIS references without rewriting historical receipts. Migration 020 adds donation outbox support and dispatch state without changing verified payments. Migration 021 restores the legacy refund status so refunded livestream orders can revoke access.
- Confirm that preview and production databases, private R2 buckets, and provider settings are separate. Set all signing/authentication secrets only in the deployment environment.
- Approval schedules a scoped job after commit. Enable and verify the 10-minute recovery workflow using the [delivery configuration](delivery-operations.md) before relying on automatic retries. The daily Vercel cron remains available as a fallback.
- Verify the backup by restoring it to an isolated database. Apply migrations before deploying the reviewed commit to production. Check staff sign-in and guest checkout on the live site after deployment.

## Venue capacity reconciliation (PR #7)

Migration 022 aligns the catalogue with the organizer-confirmed 985 printed tickets: VVIP 77, VIP 77, Gold 177, Silver 277 and Reguler 377. Version 018 remains the QRIS migration. The migration rejects excess real inventory and only retires unused synthetic demo stock. Original PDFs, identifiers and barcodes stay intact. Keep official ticket files and manifests outside Git and import the category batches through the private inventory workflow.

## Production hardening, 8 December 2026

Migrations 026–031 add readiness evidence, request fingerprints, payment exception records, persistent rate limits, delivery reconciliation, viewer indexes, expiring/revocable guest access and a PDF revision ledger. Apply them separately from application builds. A fresh PostgreSQL 18 backup was restored into an isolated PostgreSQL 17 database (only the unsupported `SET transaction_timeout` statement was omitted from the restore). All six migrations passed twice on the restored copy before production application. Transaction counts, ticket identity/stock fingerprints and allocations remained unchanged after production migration.

Sales stay closed through `REAL_TRANSACTIONS_ENABLED=false` and per-mode readiness checks. Venue sales require verified QRIS, private PDF, email, WhatsApp, recovery and privacy evidence. Livestream additionally requires OTP access, capacity and actual three-hour playback. Evidence expires after seven days; staff must record genuine test evidence rather than mark untested providers ready. Payment exception records do not transfer money or issue tickets. Overdue payment reviews hold stock for Finance review.

Guest checkout/donation requests retain a secret recovery token and request fingerprint. Concurrent identical requests create one transaction; changed requests cannot reuse another buyer's key. Login, claim, checkout and check-in have persistent database limits. Guest tracking expires after 30 days and can be revoked by an Administrator. Admission is restricted to the concert window; synthetic rehearsals cannot consume production tickets.

### Replacement ticket ZIP

The organizer supplied `Symphony_of_Faith_Tickets.zip`. All 985 individual PDFs passed category/serial matching, original QR comparison, unique payload/hash checks and full-page QR decoding at four resolutions. Category counts are 77/77/177/277/377. The supplied PDFs are about 147 KB each; no artwork or QR was recompressed to force a 100 KB target.

Keep the archive, manifests, QR payloads, backup and checkpoint outside Git. Run `scripts/replace-ticket-pdfs.mjs` in dry-run mode against the validated private directory first. Applying requires the explicit confirmation flag, verified backup, existing production Administrator and closed venue sales. Files are uploaded privately and downloaded for SHA-256 verification before an atomic pointer update. The revision ledger preserves old file pointers, hashes and names for rollback; original objects are not deleted. An interrupted upload can resume from its private checkpoint. Ticket IDs, categories, QR values, stock and allocations must stay unchanged.

Production replacement completed with 985 private files verified and 985 unique revision records. Post-commit comparison with the freshly restored backup confirmed identical ticket IDs, QR values, statuses, allocation count and financial record counts. Every current PDF hash matches the new manifest. Venue inventory remains VVIP 77, VIP 77, Gold 177, Silver 277 and Reguler 377, with sales closed. The new private PDFs also passed the isolated buyer browser download/ZIP tests.

### Verification evidence

82 unit tests, lint, TypeScript and production build passed. Isolated browser/database runs covered staff creation/role/password changes, QRIS rejection/resubmission, merchant amount/time checks, concurrent duplicate approval, stock rollback, delivery outbox, original QR check-in, guest livestream OTP/session scope and refund revocation. Additional isolated tests covered checkout/donation retry/concurrency, delivery failure classification, quota locking, webhook races and audited reconciliation. Browser UI tests covered draft/cart retention, ID/EN changes and proof previews at 390 px. These tests do not prove live provider delivery.

The production-mode viewer harness completed 4,800 successful requests across 100/500/1,000-viewer scenarios. At 1,000 viewers, p95 join/heartbeat/reconnect were 3.80/3.27/4.24 seconds on this test machine. This is application API capacity evidence, not proof of provider media capacity or three-hour playback. Streaming provider activation and actual long-duration playback remain required before livestream sales.

Live production smoke testing passed all four existing staff sign-ins and their authorized dashboards, denied restricted settings access, and checked five public routes at 390 px without horizontal overflow (23 route checks). No production accounts were recreated, and no business records were changed by the smoke test. Diagnostic dispatch remains disabled in the final deployment; [provider limitations](delivery-operations.md) still prevent opening sales.

## Final release corrections

Migrations 033–034 add a metadata-only authenticated delivery-event inbox and bounded workflow diagnostics. Restore a fresh backup and rehearse both migrations twice before production application. The inbox reconciles callbacks arriving before send acknowledgement without downgrading delivered messages, crossing demo boundaries or retrying uncertain submissions. Diagnostic sends require the existing cron authorization, explicit test activation and configured authorized recipient; each added Utility/claim workflow is capped at one dispatch per rolling 24 hours. Disable diagnostics again after the release checks.

Payment-proof cleanup now locks and checks authoritative database references before deleting an unreferenced upload after a transaction error. Unknown commit outcomes or unavailable reconciliation retain the file. The donation landing page uses the same readiness policy as submission. Cloud Preview storage requires a dedicated `R2_PREVIEW_BUCKET_NAME` different from production, with bucket-scoped Preview credentials; loopback integration storage remains isolated. No production R2 migration or ticket replacement is repeated.

Final regression testing covers committed/rolled-back/unknown proof outcomes, callback-before-ack reconciliation, duplicate approval, QRIS rejection/resubmission, original QR duplicate rejection, private downloads/ZIP, guest claims and four staff roles. Merchant payment receipt is owner-confirmed; the existing Rp750,000 test order is not evidence of an actual merchant settlement and must not be approved using invented bank references.

The final gate passed 179 unit tests, lint, TypeScript and the production build. The isolated Preview passed all four staff logins, real private R2 proof upload/preview, rejection/resubmission, duplicate approval protection, exact stock/receipt counts, original PDF/ZIP SHA-256 matching and duplicate original QR denial. Preview credentials were denied access to the production bucket. Single and batch PDF imports now share capacity locks and retain any object with an inventory or revision-ledger reference when commit outcome is uncertain. The live email test's manual worker explicitly retains the isolated Preview bucket when enabling real email transport.

Real delivery evidence: three Brevo workflow emails were confirmed Delivered; four WABA Utility messages were confirmed Read in provider history; the latest actual claim OTP was received by the authorized recipient. Provider tracking's own authenticated test returned 200, but automatic Shared delivery callbacks remain absent and have been escalated. Keep the WhatsApp readiness check false until that missing production behavior is verified. Physical-ticket and donation sales remain closed for this common blocker, independently of livestream's separate capacity and playback gates. Diagnostic sending is disabled on the final production deployment.

## READ and manual support policy, 9 December 2026

Migration 035 adds READ to delivery jobs, diagnostic rows and the event inbox, and permits the CALLBACK diagnostic kind. Rehearse it twice on the isolated restore before deploying the matching application changes. READ must survive duplicate and out-of-order receipts and acknowledgement races; matching receipts may advance FAILED or DELIVERED to READ. Run the loopback delivery-hardening integration for these assertions. These are local fixture checks, not evidence that production automatic callbacks work.

The user explicitly authorizes the existing audited Finance manual reconciliation fallback while automatic outbound callbacks remain unverified. Follow the [provider-evidence and status rules](delivery-operations.md#authorized-finance-reconciliation-fallback), preserve role and transaction gates, and keep callback verification separate from manual evidence. This fallback does not itself satisfy readiness or authorize opening sales.

Direct every refund or ticket-change request to panitia at official WhatsApp [0823-7921-9493 (+6282379219493)](https://wa.me/6282379219493). Panitia decides; approval is not guaranteed. Keep the bilingual notice consistent across purchase and order surfaces, retain internal refund/revocation controls, and promise no automatic refund, form or reversal. Accessibility confirmation remains a separate pending topic.
# Operational follow-up: readiness, inventory and UAT

Readiness reviews retain their original expiry until an Administrator submits a new evidence-backed review. New reviews default to 30 days (`READINESS_VALID_DAYS`, 1–90); no automatic extension or grace period bypasses an expired check. Admin and Finance see a persistent reminder seven days before expiry. Settings show the exact WIB expiry and require evidence and confirmation to renew. Livestream checks remain independent.

Official venue capacity is 985. Inventory and capacity CSV separate AVAILABLE, RESERVED, SOLD and VOIDED. A voided official ticket still belongs to the original capacity reconciliation, but is never eligible for allocation or reservation release. It must not be reactivated or replaced with a different QR merely to fill capacity.

Brevo uses rolling 24-hour attempt accounting with an atomic reservation. `BREVO_DAILY_LIMIT=300` and `BREVO_OTP_RESERVE=30` match the current Free plan. Update them only to an actual confirmed provider allowance; configuration does not purchase or change the plan. UAT relay attempts also consume the production provider quota and have a separate 20-per-channel-per-day cap.

UAT requires Preview, database `sof_uat_dec9`, and the separate private Preview bucket. It never contains official ticket PDFs/QRs. Simulated proof/Finance approval use the same order workflow; no real merchant QR is displayed. Real notifications are restricted server-side to the authorized test contacts. The provider relay stores only dispatch metadata and a keyed payload hash, not OTPs, message bodies or attachment contents. Uncertain acceptance is not retried. Verified provider callbacks are reconciled back into UAT. The existing Finance manual reconciliation remains available.

UAT reset requires ADMIN and typed confirmation, preserves history, revokes guest/download access and marks all previous test QRs VOIDED. A prepared private PDF reserve supplies fresh QR identities. If reserve stock is insufficient, reset fails without partial changes. Use Prepare / resume reserve in Testing Center, or the confirmed reset action, to prepare missing private PDFs. The seed CLI remains optional for recovery; never target production.

## Shared stock and operations UI release (039–042)

The official 985 PDF identities are the shared admission-document pool. Venue packages map to their original category with one PDF per unit. Livestream package mapping, PDF units and venue admission rights are intentionally unset until organizer confirmation; livestream sales remain closed. No additional livestream PDF inventory is created. Reservation selects and locks the shared AVAILABLE rows and reserves them immediately in the transaction, preventing duplicate allocation within mixed carts and concurrent purchases. Approval verifies the mapped category and exact allocation count before issuing PDFs.

The monochrome staff workspace applies to every role. Payment details separate private proof preview from the merchant verification form, require confirmation, preserve filters, and show actual issuance and channel delivery states. Payment, PDF issuance and delivery are independent states. A failed delivery does not revoke an issued ticket. Role-aware notifications are created by database triggers and have per-user persisted read state. Duplicate status updates do not create another notification. SENT means provider acceptance; only provider receipts establish DELIVERED/READ.

Rehearse migrations against a restored private backup before applying them to production. Migrations preserve all ticket identities, barcodes, hashes, prices, allocations and financial records. Production sales switches are not changed by these migrations. Testing Center and reset remain strictly UAT-only; production resets are refused. Current check-in metrics exclude voided tickets, while check-in history remains stored.


## Database connection recovery

The production CONNECT_TIMEOUT observed on 9 December occurred during connection startup, before a query could run. Neon already uses its pooled endpoint. Startup now has a bounded 30-second budget (formerly 10), a two-connection Vercel pool and direct TLS negotiation on Neon only. Postgres.js diagnostics hold Fluid Compute with Vercel waitUntil until the driver's five-second idle cleanup can close sockets. Active transactions are never forcibly closed. This addresses the observed startup limit and suspension risk; ongoing runtime logs are still needed to establish the frequency of provider/network outages.

DB_POOL_MAX and DB_*_TIMEOUT_SECONDS are bounded server-side settings. Only the read-only session lookup retries a connection-start/closed failure once. Writes, payments, provider submissions, query timeouts and unknown commit results are never replayed. A check-in database outage returns 503 and asks staff to inspect admission history before rescanning. Sanitized connect diagnostics contain an error code, elapsed time and environment, never credentials, SQL or customer data.


## Livestream presales and playback (043)

Sales readiness requires QRIS/delivery/privacy/recovery verification, private PDFs, real email OTP/entitlement access, and organizer presale approval. Video configuration, the 1,000-viewer capacity test and three-hour playback evidence belong to playback activation. They do not block qualified presales or the waiting room. Real LIVE activation and viewer playback still require those checks and an email allowance for at least 1,000 OTP sends per 24 hours. The configured 300/day allowance is insufficient for that broadcast requirement; no provider upgrade was made.

Organizer confirmation on 10 December 2026: Iman → VVIP, Agung → VIP, Pujian → GOLD, Syukur → SILVER, Setia → REGULER. Each purchase uses one PDF and includes venue entry. Approved package prices are unchanged. Harapan and Kasih still need explicit PDF categories; never infer them from price. A legacy Harapan order under payment review must be resolved by Finance before remapping. Do not cancel it or approve its historical test proof automatically.

Administrator → Inventory → Livestream packages manages category, PDF quantity, venue rights, purchase limit and sales switch with confirmation, organizer evidence and an audit trail. The database prevents remapping packages with active or confirmed real orders. Historical demo orders remain preserved without locking real stock configuration. Package edits and checkout lock class IDs in the same order. One incomplete package cannot close another qualified package. Homepage, checkout and inventory use the same availability calculation, and reservation stays atomic. Donations do not reserve PDFs. Refunds remain manual through the organizer.

Migration 043 only adds the presale approval key and mapping-in-use guard. It does not assign mapping, open sales, change prices or alter ticket files/history. Apply after a restore-verified backup. Readiness expiry still requires an evidence-backed review; a warning includes livestream sales once a package is open. Testing Center rejects open packages with missing sales requirements, while allowing verified presales before playback is ready.
