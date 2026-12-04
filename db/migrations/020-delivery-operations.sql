BEGIN;

ALTER TABLE delivery_jobs ALTER COLUMN order_id DROP NOT NULL;
ALTER TABLE delivery_jobs ADD COLUMN donation_id uuid REFERENCES donations(id);
ALTER TABLE delivery_jobs ADD CONSTRAINT delivery_jobs_single_source
  CHECK ((order_id IS NOT NULL) <> (donation_id IS NOT NULL));
ALTER TABLE delivery_jobs ADD CONSTRAINT delivery_jobs_donation_recipient_unique
  UNIQUE(donation_id,channel,kind,recipient);
ALTER TABLE delivery_jobs ADD COLUMN attempt_lease uuid;
ALTER TABLE delivery_jobs ADD COLUMN submission_started_at timestamptz;
ALTER TABLE delivery_jobs ADD COLUMN dispatch_key uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE delivery_jobs ADD COLUMN provider_name text;
ALTER TABLE delivery_jobs DROP CONSTRAINT delivery_jobs_status_check;
ALTER TABLE delivery_jobs ADD CONSTRAINT delivery_jobs_status_check
  CHECK (status IN ('PENDING','PROCESSING','SENT','DELIVERED','FAILED','UNKNOWN','SIMULATED'));
CREATE INDEX delivery_jobs_ready_idx ON delivery_jobs(next_attempt_at,created_at)
  WHERE status IN ('PENDING','FAILED');
CREATE UNIQUE INDEX delivery_jobs_dispatch_key_idx ON delivery_jobs(dispatch_key);
CREATE INDEX delivery_jobs_provider_reference_idx ON delivery_jobs(provider_name,provider_reference)
  WHERE provider_reference IS NOT NULL;

-- Older workers did not record when they contacted a provider. Do not replay
-- an unacknowledged send just because an old lease is now eligible for recovery.
UPDATE delivery_jobs SET submission_started_at=updated_at WHERE status='PROCESSING';

CREATE TABLE donation_receipt_tokens (
  token_hash text PRIMARY KEY,
  donation_id uuid NOT NULL REFERENCES donations(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX donation_receipt_tokens_expiry_idx ON donation_receipt_tokens(expires_at);

COMMIT;
