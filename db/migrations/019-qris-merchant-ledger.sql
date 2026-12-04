BEGIN;

-- Keep historical receipts intact, including any references entered with
-- different formatting before canonical duplicate checks were introduced.
ALTER TABLE bank_receipts ADD COLUMN IF NOT EXISTS merchant_paid_at timestamptz;
CREATE INDEX IF NOT EXISTS payment_submissions_source_history
ON payment_submissions(source_type, source_id, submitted_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS qris_reference_claims (
  reference_key text PRIMARY KEY,
  CHECK (reference_key <> '')
);

LOCK TABLE bank_receipts IN SHARE ROW EXCLUSIVE MODE;
INSERT INTO qris_reference_claims(reference_key)
SELECT DISTINCT upper(regexp_replace(bank_reference COLLATE "C", '[^A-Za-z0-9]', '', 'g'))
FROM bank_receipts
WHERE bank_reference COLLATE "C" ~ '[A-Za-z0-9]'
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION claim_qris_reference() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  normalized text := upper(regexp_replace(NEW.bank_reference COLLATE "C", '[^A-Za-z0-9]', '', 'g'));
BEGIN
  IF normalized <> '' THEN
    INSERT INTO qris_reference_claims(reference_key) VALUES (normalized);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS bank_receipts_claim_qris_reference ON bank_receipts;
CREATE TRIGGER bank_receipts_claim_qris_reference
BEFORE INSERT ON bank_receipts FOR EACH ROW EXECUTE FUNCTION claim_qris_reference();

COMMIT;
