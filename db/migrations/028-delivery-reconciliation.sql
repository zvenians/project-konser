ALTER TABLE delivery_jobs ADD COLUMN IF NOT EXISTS failure_class text
  CHECK (failure_class IN ('TEMPORARY','PERMANENT','UNKNOWN'));
ALTER TABLE delivery_jobs ADD COLUMN IF NOT EXISTS manual_retry_count integer NOT NULL DEFAULT 0
  CHECK (manual_retry_count BETWEEN 0 AND 3);
ALTER TABLE delivery_jobs ADD COLUMN IF NOT EXISTS last_manual_retry_at timestamptz;

-- Preserve provable rejections and pre-submission failures. An exhausted attempt
-- budget alone does not prove non-acceptance after submission. Hold ambiguous
-- historical sends for provider reconciliation instead of automatically replaying
-- them. This intentionally pauses their retries to prevent duplicate fulfillment.
-- Only backfill unclassified rows, so rerunning cannot change reviewed outcomes.
UPDATE delivery_jobs SET failure_class=CASE
  WHEN status='UNKNOWN' THEN 'UNKNOWN'
  WHEN last_error ~ 'HTTP 429\M' THEN 'TEMPORARY'
  WHEN last_error ~ 'HTTP 4[0-9]{2}\M' AND last_error !~ 'HTTP (408|409)\M' THEN 'PERMANENT'
  WHEN last_error IN ('Kode OTP kedaluwarsa.','Kuota Brevo habis sebelum kode OTP dapat dikirim.') THEN 'PERMANENT'
  WHEN last_error ~ '(belum dikonfigurasi\.|belum diaktifkan oleh penyelenggara\.)$' THEN 'PERMANENT'
  WHEN last_error='Provider reported delivery failure' THEN CASE WHEN attempts>=5 THEN 'PERMANENT' ELSE 'TEMPORARY' END
  WHEN submission_started_at IS NULL THEN CASE WHEN attempts>=5 THEN 'PERMANENT' ELSE 'TEMPORARY' END
  ELSE 'UNKNOWN' END
  WHERE status IN ('FAILED','UNKNOWN') AND failure_class IS NULL;
UPDATE delivery_jobs SET status='UNKNOWN' WHERE status='FAILED' AND failure_class='UNKNOWN';
CREATE INDEX IF NOT EXISTS delivery_jobs_recovery_idx ON delivery_jobs(updated_at,id)
  WHERE status='PROCESSING';
CREATE INDEX IF NOT EXISTS delivery_jobs_bounded_ready_idx
  ON delivery_jobs((right(kind,4)='_OTP') DESC,next_attempt_at,created_at,id)
  WHERE attempts<5 AND (status='PENDING' OR (status='FAILED' AND failure_class='TEMPORARY'));
