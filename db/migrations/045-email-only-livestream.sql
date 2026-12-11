-- New livestream purchases use email OTP. Existing allocations retain their rights.
ALTER TABLE ticket_classes ADD COLUMN IF NOT EXISTS email_only boolean NOT NULL DEFAULT false;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS email_only boolean NOT NULL DEFAULT false;
UPDATE ticket_classes SET email_only=true, sale_enabled=true WHERE mode='LIVESTREAM';
CREATE TABLE IF NOT EXISTS stream_access_codes (
  order_id uuid PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  code_hash text NOT NULL,
  code_encrypted text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
