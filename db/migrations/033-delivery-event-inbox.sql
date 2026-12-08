-- Authenticated, validated callback metadata only; never store callback bodies.
CREATE TABLE IF NOT EXISTS delivery_event_inbox (
  event_key text PRIMARY KEY CHECK (event_key ~ '^[0-9a-f]{64}$'),
  provider text NOT NULL CHECK (provider IN ('dikontak','brevo','meta')),
  channel text NOT NULL CHECK (channel IN ('WHATSAPP','EMAIL')),
  reference text NOT NULL CHECK (length(reference) BETWEEN 1 AND 500),
  status text NOT NULL CHECK (status IN ('SENT','DELIVERED','FAILED')),
  dispatch_key uuid,
  permanent boolean NOT NULL DEFAULT false,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS delivery_event_inbox_reference_idx
  ON delivery_event_inbox(provider,channel,reference,received_at);
