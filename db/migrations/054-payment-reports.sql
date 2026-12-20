BEGIN;
-- The legacy merchant_paid_at column on help requests is the buyer's statement.
-- Authoritative data stays on payment_exceptions and bank_receipts.
ALTER TABLE payment_help_requests
 ADD COLUMN IF NOT EXISTS reported_amount bigint CHECK(reported_amount>0),
 ADD COLUMN IF NOT EXISTS reported_note text,
 ADD COLUMN IF NOT EXISTS reported_zone text CHECK(reported_zone IN ('WIB','WITA','WIT'));
CREATE OR REPLACE FUNCTION preserve_report_fields() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'Payment report is immutable'; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS immutable_buyer_report ON payment_help_requests;
CREATE TRIGGER immutable_buyer_report BEFORE UPDATE ON payment_help_requests
 FOR EACH ROW EXECUTE FUNCTION preserve_report_fields();
CREATE TABLE IF NOT EXISTS recovery_health(
 job text PRIMARY KEY CHECK(job IN ('expire','delivery')),
 ran_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 status smallint NOT NULL,
 disabled boolean NOT NULL,
 duration_ms integer NOT NULL CHECK(duration_ms>=0)
);
COMMIT;
