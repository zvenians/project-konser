BEGIN;
CREATE TABLE security_rate_limits (
  key_hash text PRIMARY KEY CHECK (key_hash ~ '^[a-f0-9]{64}$'),
  attempts integer NOT NULL CHECK (attempts > 0),
  expires_at timestamptz NOT NULL
);
CREATE INDEX security_rate_limits_expiry_idx ON security_rate_limits(expires_at);
COMMIT;
