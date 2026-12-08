ALTER TABLE orders ADD COLUMN IF NOT EXISTS request_hash text;
ALTER TABLE donations ADD COLUMN IF NOT EXISTS idempotency_key uuid;
ALTER TABLE donations ADD COLUMN IF NOT EXISTS request_hash text;
CREATE UNIQUE INDEX IF NOT EXISTS donations_idempotency_key_idx ON donations(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_active_buyer_idx ON orders(buyer_phone,is_demo,status,expires_at);
CREATE TABLE IF NOT EXISTS production_readiness (
  key text PRIMARY KEY,
  verified boolean NOT NULL DEFAULT false,
  evidence text NOT NULL DEFAULT '',
  checked_by uuid REFERENCES users(id),
  checked_at timestamptz,
  expires_at timestamptz
);
INSERT INTO production_readiness(key) VALUES
 ('qris_workflow'),('venue_pdf_download'),('email_fulfillment'),('whatsapp_fulfillment'),
 ('recovery'),('privacy'),('livestream_access'),('livestream_capacity'),('livestream_playback_3h')
ON CONFLICT(key) DO NOTHING;
CREATE TABLE IF NOT EXISTS payment_exceptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_type text NOT NULL CHECK(source_type IN ('ORDER','DONATION')),
  source_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('UNDERPAID','OVERPAID','LATE','REFUND','REVIEW_STALE')),
  expected_amount bigint NOT NULL CHECK(expected_amount>=0),
  received_amount bigint CHECK(received_amount>=0),
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'OPEN' CHECK(status IN ('OPEN','RESOLVED','REJECTED')),
  created_by uuid REFERENCES users(id),
  resolved_by uuid REFERENCES users(id),
  resolution text,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
CREATE INDEX IF NOT EXISTS payment_exceptions_open_idx ON payment_exceptions(source_type,source_id) WHERE status='OPEN';
