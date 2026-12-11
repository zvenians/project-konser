# Livestream access codes

Approved client revision, 11 December 2026:

- New Simfoni purchases are livestream-only. They do not consume venue PDFs or provide venue admission.
- Existing order items keep `email_only=false`, their PDF allocations and previously issued rights. Do not rewrite those records.
- All seven Simfoni packages retain their prices. Sales still require server readiness checks and respect any configured package limit.
- Finance approval creates one cryptographically random six-digit access code per order in the same transaction. The code is reusable until 7 February 2027, 22:00 WIB.
- The database stores a bcrypt hash for verification and an AES-256-GCM encrypted copy for delivery/recovery, authenticated with the order ID. `STREAM_ACCESS_CODE_SECRET` is server-only, differs between Production and Preview, and must remain stable. Back it up privately before rotation.
- The buyer enters the purchase email and code at `/livestream`. The confirmed order and active, unrevoked entitlement are checked on every sign-in. Daily and short-window attempt limits apply. A viewing session expires within six hours or at the code expiry, whichever is earlier.
- The outbox sends the link and code using the existing livestream Utility template. Its first text variable includes the order reference and code; its second remains the stream page URL. Email contains both. Provider acceptance and delivery remain distinct.
- Resend uses the same stored code. It never extends validity or recreates revoked access. Existing playback readiness and concurrency controls remain in force.
- Apply migration 045 only after backup/restore verification. No PDF objects, ticket IDs, QR payloads, financial records or existing allocations are changed.
