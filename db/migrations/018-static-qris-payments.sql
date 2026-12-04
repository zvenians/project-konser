BEGIN;

ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_status_check CHECK (status IN ('PENDING','PAYMENT_REVIEW','PAYMENT_REJECTED','CONFIRMED','CANCELLED','EXPIRED','FAILED','REFUNDED'));

CREATE TABLE IF NOT EXISTS payment_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_type text NOT NULL CHECK (source_type IN ('ORDER','DONATION')),
  source_id uuid NOT NULL,
  receipt_file_key text NOT NULL,
  receipt_name text NOT NULL,
  receipt_mime text NOT NULL CHECK (receipt_mime IN ('image/jpeg','image/png','image/webp')),
  receipt_size integer NOT NULL CHECK (receipt_size BETWEEN 1 AND 4000000),
  status text NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('SUBMITTED','VERIFIED','REJECTED')),
  qris_reference text UNIQUE,
  rejection_reason text,
  reviewed_by uuid REFERENCES users(id),
  submitted_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz,
  CHECK ((status='REJECTED' AND rejection_reason IS NOT NULL) OR status<>'REJECTED')
);
CREATE UNIQUE INDEX IF NOT EXISTS payment_submissions_active_source
  ON payment_submissions(source_type,source_id) WHERE status='SUBMITTED';
CREATE INDEX IF NOT EXISTS payment_submissions_review_queue
  ON payment_submissions(status,submitted_at DESC);

ALTER TABLE donations ADD COLUMN IF NOT EXISTS donor_phone text;
ALTER TABLE donations ADD COLUMN IF NOT EXISTS donor_email text;
ALTER TABLE donations ADD COLUMN IF NOT EXISTS guest_token_hash text;

ALTER TABLE delivery_jobs DROP CONSTRAINT IF EXISTS delivery_jobs_status_check;
ALTER TABLE delivery_jobs ADD CONSTRAINT delivery_jobs_status_check CHECK (status IN ('PENDING','PROCESSING','SENT','DELIVERED','FAILED','SIMULATED'));

COMMIT;
