CREATE TABLE IF NOT EXISTS brevo_send_attempts (
  dispatch_key uuid PRIMARY KEY,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS brevo_send_attempts_started_at_idx ON brevo_send_attempts (started_at);
