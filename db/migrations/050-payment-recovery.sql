BEGIN;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS original_deadline timestamptz,
 ADD COLUMN IF NOT EXISTS reservation_version integer NOT NULL DEFAULT 1,
 ADD COLUMN IF NOT EXISTS released_units integer NOT NULL DEFAULT 0;
-- For legacy extensions the only surviving baseline is the 24-hour checkout rule.
UPDATE orders SET original_deadline=least(expires_at,created_at+interval '24 hours') WHERE original_deadline IS NULL;
ALTER TABLE orders ALTER COLUMN original_deadline SET NOT NULL;
CREATE OR REPLACE FUNCTION capture_deadline() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' THEN
   NEW.original_deadline:=NEW.expires_at;
   NEW.reservation_version:=1;
 ELSE
   NEW.original_deadline:=OLD.original_deadline;
   NEW.reservation_version:=OLD.reservation_version+(NEW.expires_at IS DISTINCT FROM OLD.expires_at)::int;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS order_deadline ON orders;
CREATE TRIGGER order_deadline BEFORE INSERT OR UPDATE OF expires_at,original_deadline,reservation_version
 ON orders FOR EACH ROW EXECUTE FUNCTION capture_deadline();
CREATE INDEX IF NOT EXISTS allocation_item ON ticket_allocations(item_id);
-- Match 049. A verified recovery explicitly returns the order to PENDING.
CREATE OR REPLACE FUNCTION order_proof_limit_reached(oid uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM payment_submissions WHERE source_type='ORDER' AND source_id=oid
 AND status='REJECTED' OFFSET 2)
$$;
CREATE INDEX IF NOT EXISTS reservation_due ON orders(is_demo,expires_at,id) WHERE status IN ('PENDING','PAYMENT_REJECTED');
CREATE INDEX IF NOT EXISTS donation_due ON donations(is_demo,expires_at,id) WHERE status IN ('PENDING','REJECTED');
CREATE INDEX IF NOT EXISTS active_entitlement_order ON stream_entitlements(order_id) WHERE active;
CREATE INDEX IF NOT EXISTS order_history_lookup ON order_status_history(order_id,id);

ALTER TABLE payment_exceptions ADD COLUMN IF NOT EXISTS recovery_reference text,
 ADD COLUMN IF NOT EXISTS merchant_paid_at timestamptz,
 ADD COLUMN IF NOT EXISTS recovery_deadline timestamptz,
 ADD COLUMN IF NOT EXISTS reopened_by uuid REFERENCES users(id),
 ADD COLUMN IF NOT EXISTS stock_failed_at timestamptz,
 ADD COLUMN IF NOT EXISTS refund_review_at timestamptz,
 ADD COLUMN IF NOT EXISTS alternative_note text,
 ADD COLUMN IF NOT EXISTS refund_reference text,
 ADD COLUMN IF NOT EXISTS refunded_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS payment_refund_reference ON payment_exceptions(refund_reference) WHERE refund_reference IS NOT NULL;
CREATE INDEX IF NOT EXISTS previous_recovery ON payment_exceptions(source_type,source_id) WHERE reopened_at IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS active_recovery_reference ON payment_exceptions(recovery_reference) WHERE status='OPEN';
CREATE TABLE IF NOT EXISTS payment_help_requests (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 order_id uuid NOT NULL REFERENCES orders(id),
 case_id uuid NOT NULL UNIQUE REFERENCES payment_exceptions(id),
 reservation_version integer NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 merchant_paid_at timestamptz NOT NULL,
 reference text NOT NULL,
 proof bytea NOT NULL CHECK(octet_length(proof) BETWEEN 1 AND 4000000),
 mime text NOT NULL CHECK(mime IN ('image/jpeg','image/png','image/webp')),
 UNIQUE(order_id,reservation_version)
);
-- Serialize recovery with the existing canonical receipt claim, including corrections.
CREATE OR REPLACE FUNCTION guard_recovery_reference() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE k text:=upper(regexp_replace(NEW.bank_reference COLLATE "C",'[^A-Za-z0-9]','','g'));
BEGIN
 PERFORM pg_advisory_xact_lock(hashtext('recovery:'||k));
 IF EXISTS(SELECT FROM payment_exceptions WHERE status='OPEN' AND recovery_reference=k
   AND (source_type,source_id) IS DISTINCT FROM (NEW.source_type,NEW.source_id)) THEN
   RAISE EXCEPTION 'Reference reserved' USING ERRCODE='23505';
 END IF;
 IF TG_OP='INSERT' AND EXISTS(SELECT FROM payment_exceptions WHERE status='OPEN'
   AND source_type=NEW.source_type AND source_id=NEW.source_id AND recovery_reference IS NOT NULL
   AND (recovery_reference<>k OR merchant_paid_at IS DISTINCT FROM NEW.merchant_paid_at OR received_amount<>NEW.amount)) THEN
   RAISE EXCEPTION 'Merchant details differ from recovery' USING ERRCODE='23505';
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS bank_guard_recovery ON bank_receipts;
CREATE TRIGGER bank_guard_recovery BEFORE INSERT OR UPDATE OF bank_reference ON bank_receipts
 FOR EACH ROW EXECUTE FUNCTION guard_recovery_reference();
COMMIT;
