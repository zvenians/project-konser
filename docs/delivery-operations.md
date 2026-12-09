# WhatsApp and email delivery

Payment verification writes the order or donation and its outbox rows in one database transaction. After commit, the server action schedules dispatch for that transaction; the cron is a recovery path. A delivery failure never invalidates an approved payment, ticket, livestream entitlement, or donation receipt.

The GitHub Actions delivery recovery workflow can call the protected production endpoint every ten minutes. Set repository variable `DELIVERY_RECOVERY_ENABLED=true` after configuring repository secret `DELIVERY_RECOVERY_CRON_SECRET` with the same value as Vercel's `CRON_SECRET`. Run the workflow manually once to verify access. Scheduled runs can be delayed by GitHub; the daily Vercel cron remains a fallback. The endpoint claims jobs atomically, so overlapping callers do not send the same leased job.

- **Accepted by provider (SENT):** the provider returned a message ID. It does not prove delivery.
- **Delivered (DELIVERED):** confirmed by a matched provider event.
- **Read (READ):** a matched read receipt, or an explicitly audited Finance reconciliation using provider evidence. READ is terminal: duplicate receipts and late SENT, DELIVERED or FAILED events must not downgrade it. DELIVERED and FAILED can advance to READ when a matching receipt arrives.
- **Failed:** a provider rejection or a local preparation error. Non-OTP messages can be requeued independently by Finance or Admin.
- **Reconcile (UNKNOWN):** the worker may have contacted the provider, but did not obtain a reliable answer. Do not resend automatically. Look up the dispatch ID and message in the provider dashboard. An authenticated matching event can still resolve the status.

## Production configuration

Apply the database migrations through `035-read-delivery-status.sql` before deploying the READ-aware worker, callback handler, diagnostics and Deliveries dashboard. Migration 035 permits READ in jobs, diagnostics and the event inbox, and CALLBACK diagnostics; it does not verify live callback transport. Rehearse migrations on a restored isolated database before production application. Use HTTPS for `NEXT_PUBLIC_APP_URL`, leave real transactions disabled in previews and local environments, and never add credentials to source control.

### Dikontak WABA Shared

See the authenticated [WABA Shared guide](https://dikontak.com/documentations#waba-shared), [template endpoint](https://dikontak.com/documentations#shared-waba-template) and [status callback](https://dikontak.com/documentations#tracking-status). Set the approved template IDs or Indonesian template names and match their body variables in this order:

| Variable | Body parameters |
| --- | --- |
| `DIKONTAK_TEMPLATE_ORDER` | Order reference, private ticket page, livestream URL or `-` |
| `DIKONTAK_TEMPLATE_RESEND` | Order reference, private ticket page |
| `DIKONTAK_TEMPLATE_LIVESTREAM` | Order reference, viewing room URL |
| `DIKONTAK_TEMPLATE_DONATION` | Verified amount, private receipt URL |
| `DIKONTAK_TEMPLATE_OTP` | One-time code. Configure expiry to five minutes in the Authentication template. |

The submitted Utility templates use signed/private download links, including for orders with several PDFs. Dikontak supports a document header when the approved template includes one. In the provider's tracking settings, set the **Tracking URL** to `https://<app>/api/webhooks/dikontak/<random-secret>`. Set `DIKONTAK_WEBHOOK_SECRET` to the same high-entropy, URL-safe secret (32 or more characters) and set `DIKONTAK_DEVICE_ID` to the exact provider ID. Restrict access to request logs that might include this path. Leave the inbound chat webhook unset for this handler.

### Email

Brevo: set the authorized sender and API key, then configure an HTTPS [transactional webhook](https://developers.brevo.com/docs/transactional-webhooks) at `/api/webhooks/brevo` with a unique high-entropy `x-sof-webhook-token` header using [Brevo's custom authentication](https://developers.brevo.com/docs/secured-webhooks). It must match `BREVO_WEBHOOK_SECRET`. Subscribe to delivered, hard bounce, blocked, and invalid events.

Brevo Free permits 300 sends per day across the account. The worker conservatively counts every submission attempt over a rolling 24 hours, holds 30 slots for OTP, and prioritizes OTP when picking jobs. Regular email waits for the next slot without consuming a retry. OTPs that would expire before a slot opens must be requested again. Admin and Finance can see the app's usage and capacity warnings in Deliveries. Check Brevo's account usage as well if any other application or campaign shares this account.

Resend remains supported for sending. Until its receipt callback is configured in this app, the status stays at provider acceptance. If the PDF attachments exceed the bounded email attachment budget or private storage cannot be read, the message still contains a token-scoped download link. Donation PDFs are generated in-app and do not consume ticket inventory.

### Test without contacting recipients

For an explicitly authorized production recipient, set `DELIVERY_TEST_EMAIL` and temporarily set `DELIVERY_TEST_ENABLED=true`. POST JSON `{"diagnostic":"EMAIL","id":"<new UUID>","kind":"OTP"}` or `"kind":"PDF"` to the existing protected `/api/cron/delivery` endpoint using its bearer secret. This sends a connectivity code or a visibly invalid sample PDF through Brevo while sales remain closed. The code grants no access. The server supplies the recipient and message, limits tests to four per rolling 24 hours, and records submissions separately in `delivery_diagnostics`. Repeating the UUID returns its state without sending again. A matched authenticated Brevo callback confirms delivery. Disable the test flag after testing. Customer OTP, private ticket download, and entitlement tests still require their actual order workflows.

Migrate an isolated loopback PostgreSQL database named `sof_delivery_test`. Run `node scripts/delivery-integration.mjs` with Node 24 or later; the integration uses injected transport fixtures and dummy addresses.

Run `node scripts/delivery-hardening-integration.mjs --bootstrap` against a fresh disposable loopback database (all migrations are applied in explicit transactions). For an existing database, apply the normal migration runner through 035 first and run hardening without `--bootstrap`. These checks cover migration 035, duplicate/out-of-order READ, callback-before-ack replay, diagnostic monotonicity and audited manual reconciliation assertions. The script refuses other hosts/database names and forbids real network transport. Passing these fixtures does not verify automatic production callbacks. CALLBACK diagnostic sends require separate explicit recipient authorization and activation; do not run a live diagnostic as part of this local test.

### Verified release checks, 7 December 2026

WhatsApp connectivity tests use `DELIVERY_TEST_WHATSAPP` in international digits, `DELIVERY_TEST_ENABLED=true`, and the same protected endpoint with `{"diagnostic":"WHATSAPP","id":"<new UUID>","kind":"OTP"}`. The recipient is supplied only by the server configuration. Tests are limited to four submissions per channel per 24 hours and recorded separately from customer transactions. Acceptance by Dikontak remains distinct from its delivery callback. Disable testing after the attempt and reconcile pending provider messages before trying again.

The authorized production mailbox received a code connectivity test and a visibly invalid sample PDF. Both reached `DELIVERED` through authenticated Brevo callbacks. A repeated request returned the existing provider reference, and an unsigned request was rejected. The first code test was rejected for an empty attachments list. The corrected code test passed. The test flag was disabled after verification.

Four original WABA templates were approved. The original livestream template was rejected with `INCORRECT_CATEGORY`. Its replacement, `symphony_livestream_receipt`, was submitted for review and configured for future livestream delivery. WABA Shared had zero credits at verification. Actual WhatsApp delivery remains unverified.

Sales remain closed. The code connectivity test does not verify customer OTP issuance, ticket claims, or livestream authorization. These still require testing through their order workflows. Production inventory contains 985 official available PDFs.

### WhatsApp activation check, 7 December 2026

The 50,000-credit top-up appeared in the provider wallet. Two dashboard OTP tests stayed Pending and were deleted with the operator's approval, including the attempt to the previously supplied incorrect number. The corrected authorized recipient is configured only in the production test environment.

Production API checks returned HTTP 422 `template_variable_mismatch` for the approved `symphony_otp` Authentication template, Meta ID `1137693435928995`. The provider expects zero body variables and rejects the single code required by its documented Authentication contract. The result occurs with both name and Meta ID selectors. Support accepted the ticket titled “WABA Shared Symphony of Faith: OTP Approved ditolak 422 dan pesan Pending”. It also requests confirmation of the Shared tracking device identifier and investigation of the stalled queue. No successful WhatsApp delivery is verified. Diagnostic sending was disabled after testing.

### Domain authentication and isolated checks, 7 December 2026

DomaiNesia now contains the Brevo ownership TXT, both DKIM CNAMEs, and a monitoring-only DMARC TXT for `symphonyoffaith.online`, all with TTL 300. Google Public DNS returned all four expected values. Existing web and mail records were preserved. Brevo confirms the domain as Authenticated. The new sender `tiket@symphonyoffaith.online` is Verified, with the domain DKIM signature and configured DMARC, and is configured in Vercel Production. DNS records and sender verification do not create an incoming mailbox.

The isolated PostgreSQL/browser checks passed for staff account creation and password reset, role authorization, QRIS rejection/resubmission, actual amount and merchant time validation, concurrent duplicate references, double approval, stock rollback, and the delivery outbox. Mocked provider checks passed for retries, callbacks, OTP priority, and quota enforcement. These are not real provider delivery tests.

The original QR payload was accepted once in the isolated check-in test; a concurrent second request returned 409. Guest livestream OTP, entitlement ownership, session limits, transfer, operator permissions, and revocation passed. The three-hour test advances stored session timestamps; it does not represent a three-hour live playback soak.

The private PDF browser suite remains unverified in this execution: automatic approval review rejected starting the local application with the mock Blob environment. Production tickets were not allocated to test orders to work around that restriction. Sales and production delivery diagnostics remain disabled.

### Authenticated sender delivery, 7 December 2026

A production connectivity email with an explicitly invalid sample PDF was sent from the new domain sender to the authorized test mailbox. Its authenticated Brevo callback recorded DELIVERED. Diagnostic sending was disabled again after this test. This confirms the sender and attachment delivery, not customer claim or OTP authorization.

The Brevo adapter now omits the optional attachment field for both missing and empty attachment lists. This preserves delivery of the private-link fallback when storage is unavailable, without submitting an empty attachment array. Regression tests exercise absent/empty attachments, retained PDF contents, and rejection of submissions without provider confirmation.

The ten-minute GitHub recovery workflow is active and its latest runs completed successfully. Sales remain closed, so these runs do not prove dispatch of customer orders. Dikontak support remains open, and `symphony_livestream_receipt` remains under provider review.

### Real workflow email checks, 8 December 2026

A temporary Brevo key with only Transactional email scope was used against a fresh loopback `sof_operations_test` database. `scripts/live-email-integration.mjs` requires an explicit live-send confirmation, the authorized recipient, a private key file, and a loopback application/database. Its transport refuses any other destination and permits at most three emails per invocation. Every message is marked as an isolated test; no production orders or inventory are used.

The guest livestream form created an OTP delivery job. The real Brevo transport accepted that email, and the queued code was used to verify the local guest session and obtain entitled access. Order fulfillment and email ticket claim sent scoped private links through the same worker. Authorized links rendered ticket choices, expired links rendered the not-found page, and the PDF API denied missing/expired authorization with HTTP 404. The unavailable fixture PDF exercised the private-link fallback, not PDF byte downloads. Test messages link to `example.test` deliberately; local authorization was checked against the equivalent loopback URLs.

Brevo's event API confirmed DELIVERED for all three workflow emails. The first OTP confirmation appeared after the initial polling window and was reconciled separately. Two earlier test-run assertions were corrected: livestream access must reuse the viewing session already started by the page, and a streamed Next.js not-found page can retain HTTP 200 while its PDF API correctly returns 404. Seven emails total were accepted across the three attempts. No additional sends were used for reconciliation.

The temporary key was deactivated in Brevo, API access with it returned 401, and its private local file was removed. The production key remains active. Provider event details are stored outside Git. This proves real email transport plus isolated application workflows; it does not prove production order fulfillment, inbox placement, PDF storage/download, WhatsApp delivery, or three-hour playback. Sales remain closed. Dikontak's support ticket is still open; an approval notification for the replacement livestream template has arrived.

### WhatsApp Utility receipt and OTP recheck, 8 December 2026

The provider dashboard confirms `symphony_livestream_receipt` as Approved, Meta template ID `2059314648787862`. One dashboard Utility test used the corrected authorized number, an explicitly test-only order reference, and the public livestream URL without granting access. Dikontak recorded Delivered and the recipient confirmed receipt. This proves that template's dashboard delivery, not the application's automatic dispatch or tracking callback.

An application-side OTP diagnostic still returned HTTP 422 `template_variable_mismatch`, expecting zero variables instead of the documented single code. It has no provider message reference and is recorded FAILED. Diagnostic sending was disabled again. The support ticket remains open. Do not remove the OTP code or fabricate a success to bypass this rejection.

The Shared number is provider-owned and listed as Silvanix. Its customer panel offers templates, sending, API keys and webhooks, with no display-name edit. A Symphony of Faith sender name requires provider confirmation of an appropriate dedicated/owned-number arrangement; no package or number was purchased or changed.

### Private PDF completion and bounded OTP follow-up, 8 December 2026

The previous local mock-storage blocker was resolved with a different test: read-only access to two existing private Vercel Blob PDFs using the linked project's short-lived OIDC credentials. Production inventory metadata was only selected, never allocated or updated. Both downloaded source files matched their stored SHA-256 values. Fixture paths, hashes and PDFs remain outside Git.

`scripts/buyer-integration.mjs` now accepts `READONLY_PDF_FIXTURES` for this path while retaining its existing mock-storage mode. It always requires a loopback application and `sof_operations_test`. The passing browser run verified the mobile confirmation modal, Escape, ID/EN delivery state, individual PDFs and two-file ZIP with byte-identical contents, order ownership, single-ticket token scope, unknown access, and expired tokens. It did not write or delete any real storage objects.

The official [Dikontak template documentation](https://dikontak.com/documentations#waba-template) also permits Authentication codes in `buttons[].code` with button type `otp`. The adapter supports this through `DIKONTAK_OTP_CODE_LOCATION=button`, validates six-digit codes, and keeps `body` as the default. Mocked unit/integration tests cover the alternative. Its real test was refused by the application's four-per-24-hour diagnostic quota before contacting the provider. Do not activate this alternative until real dispatch and receipt succeed. The earliest slot observed was 8 December 2026 at 10:46:27 Singapore time, subject to other authorized tests. Diagnostic sending was disabled again; the quota and history were preserved.

### Production hardening follow-up, 8 December 2026

Once a diagnostic slot became available, one authorized OTP test used the documented button-code alternative. Dikontak returned HTTP 502 without a message reference. The application correctly retained `UNKNOWN` rather than retrying an uncertain submission. The provider's Messages page subsequently showed one Authentication message to the authorized recipient as Pending, with message content `<nil>`. The earlier Utility message was Read. The OTP support ticket remains Open. Do not treat the pending message or HTTP 502 as delivery, and do not resend it without reconciliation. The environment was returned to `body` and diagnostic sending disabled for the final deployment.

The recovery workflow was manually dispatched successfully against production; with sales/delivery activation disabled, the endpoint honestly returned `processed: 0, disabled: true`. This verifies the authenticated GitHub-to-site connection, not actual production job recovery or guaranteed ten-minute GitHub scheduling. Isolated delivery tests separately passed bounded claims, independent channels, temporary/permanent/unknown classification, webhook races, OTP quota reservation, manual retry limits and audited provider reconciliation.

The newly supplied replacement PDFs were also exercised through the real private Blob reader with an isolated order. Browser tests passed individual and two-ticket ZIP byte equality, authorization boundaries, expired access, the mobile confirmation modal and ID/EN delivery labels. No production order was created or allocated for this test.

### Functional release follow-up, 8 December 2026

Production storage now uses private R2; do not repeat the completed storage migration. Read/write errors have bounded typed failures, download routes return private 503 responses when storage cannot open, and ZIP cancellation aborts pending object reads. A transfer interrupted after headers is aborted rather than presented as a complete archive. Replacement scripts verify remote bytes even for current/checkpoint entries, reconcile conditional PUT/lost responses, retain successful peer checkpoints, and require target-bound backup/restore evidence before pointer changes.

Ticket and donation proof forms use matching active access tokens, accept account ownership consistently, preserve safe bilingual feedback, and retain same-origin CSRF protection with JavaScript disabled. Ticket claims use PostgreSQL's built-in SHA-256, avoiding a dependency on an uninstalled pgcrypto extension.

Two production connectivity diagnostics (email OTP and sample PDF) were confirmed DELIVERED by authenticated Brevo callbacks. A separate local isolated order then passed real email OTP verification and livestream entitlement, order fulfillment, and email-only ticket claim. All three messages were confirmed delivered through Brevo's event API; attachments and authenticated R2 downloads matched the exact explicitly invalid test PDF. Expired and unauthorized links were denied. No production order or official inventory was used. The temporary email key was deactivated and a subsequent API request returned 401; its local key file was removed.

The [official WABA Shared endpoint](https://dikontak.com/documentations#waba-shared-messages) is available through explicit `DIKONTAK_API_MODE=shared`, or `DIKONTAK_OTP_API_MODE=shared` for OTP only. It uses the documented flat `template_id`, `phone`, `variables` contract and top-level `message_id`. For a synced OTP template containing both body and button placeholders, `DIKONTAK_OTP_CODE_LOCATION=body_and_button` repeats the same six-digit code; it never sends an expiry value as the button code. This endpoint does not document a dispatch idempotency field: uncertain submissions must remain UNKNOWN and require reconciliation, never automatic fallback to another endpoint. Unit verification is not provider delivery confirmation.

Brevo remains capped at 300 attempts per rolling 24 hours, with OTP priority/reservation. This does not establish capacity for 1,000 simultaneous viewer OTP requests. Keep livestream sales closed until the actual player source, sustained playback, viewer load, and email capacity are verified. Do not open venue or donation sales by changing a guard or certifying an unperformed WhatsApp fulfillment test; finish the respective service's evidence first. Preview and local integration fixtures must remain separate from production accounts and transactions.

### Shared OTP receipt and release closure, 8 December 2026

The production OTP diagnostic using `DIKONTAK_OTP_API_MODE=shared` and `DIKONTAK_OTP_CODE_LOCATION=body_and_button` was accepted without error. The authorized recipient confirmed receipt. Its database status remains SENT because an authenticated delivery callback has not confirmed DELIVERED; recipient confirmation must not overwrite provider status. No uncertain earlier submission was retried. Automatic ticket fulfillment through all Utility templates and webhook reconciliation still require verification.

Fresh production checks passed all four staff role logins and authorized dashboards, restricted settings access, and mobile public routes (23 checks). Finance retrieved the historical private R2 proof byte-for-byte; another role was denied. A read-only comparison preserved all 985 official ticket IDs/barcodes, allocations and financial records. A fresh database dump was restored privately before release. No production business transaction or original ticket was used for testing.

Readiness evidence now records verified email fulfillment, private venue downloads, privacy and email OTP access. QRIS merchant operating verification, WhatsApp fulfillment and actual recovery reconciliation remain incomplete; livestream additionally needs capacity and sustained playback evidence. All sales remain closed. Disable `DELIVERY_TEST_ENABLED` on the final production redeployment; preserve production provider keys and the diagnostic audit history.

### Final release verification, 9 December 2026

All four Utility templates were accepted by the production WABA Shared adapter with their approved Meta IDs. Each specific test message was subsequently verified as Read in Dikontak's Messages history. Tests used the authorized recipient and explicit PENGUJIAN references or donation marker, without issuing a production ticket or entitlement. The sender remains the provider-owned Silvanix number. Shared templates use `DIKONTAK_API_MODE=shared`; the validated tracking device ID is `6DUSR7`.

The tracking URL now uses the canonical `symphonyoffaith.online` host. Dikontak's own tracking test received HTTP 200 and its authenticated sample was persisted in the event inbox. Actual outbound status callbacks have not yet arrived, including a new claim OTP sent after the canonical callback change. A follow-up support ticket requesting Shared branch callback routing/replay was submitted successfully. Do not label these diagnostic rows DELIVERED from recipient confirmation or a synthetic callback. Provider history and application callback evidence are separate facts.

The opt-in live WhatsApp claim test runs only against a loopback `sof_operations_test` database and isolated S3 fixtures. Its scoped worker sends the queued OTP through the existing protected production diagnostic transport, bound to the approved recipient, exact dispatch/code and one submission. The default test does not send messages. The real run passed provider acceptance, wrong-code denial, verification using the actual queued code, scoped PDF/ZIP byte checks and ID/EN continuity. The authorized recipient confirmed receipt of this latest claim OTP. Automatic callback confirmation remains separate; credentials and OTP values are never written into test output or Git.

Recovery is active: the authenticated production endpoint returned `processed:0, claimed:0, disabled:false` with no customer jobs present, and GitHub run 48202223934 succeeded. The schedule requests ten-minute execution; GitHub does not guarantee exact timing. Isolated fault-injection tests cover lease expiry, temporary retry, unknown acceptance, independent channels, callback races and audited reconciliation. Finance can reconcile a SENT message to DELIVERED only using the matching provider reference and evidence, without resending or downgrading an accepted message. Missing confirmation after fifteen minutes is shown in the dashboard.

The owner confirmed QRIS receipt; no transfer was repeated. The existing Rp750,000 review order was identified as testing and remains unapproved. Readiness evidence distinguishes that owner confirmation from isolated Finance approval/stock tests. WhatsApp automatic callback verification remains incomplete, so its readiness check stays false and sales remain closed. Livestream also requires actual sustained playback and an email capacity plan above Brevo Free's 300-per-day ceiling.

## Current manual support policy, 9 December 2026

Latest real callback verification: the new structured Utility test `6954066d-eea8-45f1-9d0f-f5bc3ceb2ef1` was accepted as provider message `420f6bc1-8c6f-46e7-90ee-c73072db7113`. Actual authenticated SENT and DELIVERED callbacks arrived and correlated automatically. Production Utility configuration now uses `DIKONTAK_API_MODE=structured` (`/api/v3/waba/template` with `reference_id`). Keep `DIKONTAK_OTP_API_MODE=shared` and the validated body/button override for OTP. This proves automatic delivery callbacks for this new real Utility message; it does not retrospectively certify older legacy Shared messages or prove a real READ callback. Finance reconciliation remains available for missing receipts. Diagnostic sending is disabled after the test.

## Refunds and ticket changes

All refund and ticket-change requests go directly to the Symphony of Faith organizer via official WhatsApp [0823-7921-9493 (+6282379219493)](https://wa.me/6282379219493). The organizer decides each request; submission does not guarantee approval. The website does not promise an automatic refund, request form or payment reversal. Existing internal refund and access-revocation controls remain available for authorized staff after the organizer's decision.

Semua permintaan pengembalian dana (refund) dan perubahan tiket ditangani langsung oleh panitia melalui WhatsApp resmi tersebut. Keputusan ada pada panitia; pengajuan tidak menjamin persetujuan. Informasi aksesibilitas masih menunggu konfirmasi resmi panitia.

## Authorized Finance reconciliation fallback

The user has explicitly authorized manual Finance reconciliation as an operational fallback while automatic Dikontak outbound callbacks remain unverified. This authorization does not establish that callbacks work or mark the WhatsApp readiness check verified.

Finance or Admin must inspect provider history for the exact message reference and current dispatch, record a specific evidence-backed reason in Deliveries, and select only the outcome supported by that evidence. Provider acceptance supports SENT; provider delivery history supports DELIVERED; provider read history supports READ. Recipient confirmation or the provider's synthetic tracking test alone does not establish an automatic callback. An authenticated matching real outbound event remains the required evidence for callback verification.

The existing action is role-checked, transaction-gated and audited as `RECONCILE_DELIVERY`; do not bypass its gate or write statuses directly with SQL. UNKNOWN can be resolved to an evidenced outcome or NOT_ACCEPTED. SENT can advance to DELIVERED or READ, and DELIVERED can advance to READ using the same provider reference. READ cannot regress or be resent. Confirmed non-acceptance requires a separate controlled manual retry; do not resend an uncertain submission. This fallback does not approve payments, allocate tickets, transfer funds or open sales.
