ALTER TABLE delivery_diagnostics DROP CONSTRAINT IF EXISTS delivery_diagnostics_kind_check;
ALTER TABLE delivery_diagnostics ADD CONSTRAINT delivery_diagnostics_kind_check
  CHECK (kind IN ('OTP','PDF','ORDER','RESEND','DONATION','LIVESTREAM','CLAIM_OTP'));
