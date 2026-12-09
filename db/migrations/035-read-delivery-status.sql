ALTER TABLE delivery_jobs DROP CONSTRAINT IF EXISTS delivery_jobs_status_check;
ALTER TABLE delivery_jobs ADD CONSTRAINT delivery_jobs_status_check
  CHECK (status IN ('PENDING','PROCESSING','SENT','DELIVERED','READ','FAILED','UNKNOWN','SIMULATED'));
ALTER TABLE delivery_diagnostics DROP CONSTRAINT IF EXISTS delivery_diagnostics_status_check;
ALTER TABLE delivery_diagnostics ADD CONSTRAINT delivery_diagnostics_status_check
  CHECK (status IN ('PROCESSING','SENT','DELIVERED','READ','FAILED','UNKNOWN'));
ALTER TABLE delivery_event_inbox DROP CONSTRAINT IF EXISTS delivery_event_inbox_status_check;
ALTER TABLE delivery_event_inbox ADD CONSTRAINT delivery_event_inbox_status_check
  CHECK (status IN ('SENT','DELIVERED','READ','FAILED'));
ALTER TABLE delivery_diagnostics DROP CONSTRAINT IF EXISTS delivery_diagnostics_kind_check;
ALTER TABLE delivery_diagnostics ADD CONSTRAINT delivery_diagnostics_kind_check
  CHECK (kind IN ('OTP','PDF','ORDER','RESEND','DONATION','LIVESTREAM','CLAIM_OTP','CALLBACK'));
