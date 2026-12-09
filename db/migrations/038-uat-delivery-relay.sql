CREATE TABLE IF NOT EXISTS uat_delivery_dispatches (
  id uuid PRIMARY KEY,
  channel text NOT NULL CHECK(channel IN ('EMAIL','WHATSAPP')),
  payload_hash text NOT NULL,
  status text NOT NULL DEFAULT 'PROCESSING' CHECK(status IN ('PROCESSING','SENT','DELIVERED','READ','FAILED','UNKNOWN')),
  provider_reference text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS uat_delivery_reference ON uat_delivery_dispatches(provider_reference);
