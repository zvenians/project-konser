CREATE TABLE IF NOT EXISTS delivery_diagnostics (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('OTP','PDF')),
  status text NOT NULL CHECK (status IN ('PROCESSING','SENT','DELIVERED','FAILED','UNKNOWN')),
  provider_reference text,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS delivery_diagnostics_created_idx ON delivery_diagnostics(created_at);
