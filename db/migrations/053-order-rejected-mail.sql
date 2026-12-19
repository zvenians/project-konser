BEGIN;
-- Review updates the proof first, then extends the order deadline (050).
CREATE OR REPLACE FUNCTION latest_rejected_order_proof(oid uuid) RETURNS uuid
LANGUAGE sql STABLE AS $$
 SELECT id FROM payment_submissions WHERE source_type='ORDER' AND source_id=oid AND status='REJECTED'
 ORDER BY submitted_at DESC,id DESC LIMIT 1
$$;

CREATE OR REPLACE FUNCTION queue_order_rejection() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE proof uuid:=latest_rejected_order_proof(NEW.id);
BEGIN
 IF proof IS NOT NULL AND NOT NEW.is_demo AND NEW.guest_access_revoked_at IS NULL
    AND payment_email_valid(NEW.buyer_email) THEN
   INSERT INTO delivery_jobs(order_id,channel,kind,recipient,payload)
   VALUES(NEW.id,'EMAIL','MAIL:ORDER_REJECTED:'||proof,NEW.buyer_email,
     jsonb_build_object('topic','ORDER_REJECTED','version',NEW.reservation_version,'proof',proof))
   ON CONFLICT DO NOTHING;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS order_rejection_mail ON orders;
CREATE TRIGGER order_rejection_mail AFTER UPDATE OF status ON orders
 FOR EACH ROW WHEN (OLD.status='PAYMENT_REVIEW' AND NEW.status='PAYMENT_REJECTED')
 EXECUTE FUNCTION queue_order_rejection();

-- Preserve 051 checks at claim, preparation, manual retry and submission.
CREATE OR REPLACE FUNCTION payment_mail_eligible(j delivery_jobs) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE topic text:=j.payload->>'topic'; o orders%ROWTYPE; d donations%ROWTYPE;
 reviewing boolean; deadline timestamptz; due timestamptz;
BEGIN
 IF j.channel<>'EMAIL' OR payment_email_valid(j.recipient) IS NOT TRUE THEN RETURN false; END IF;
 IF j.order_id IS NOT NULL THEN
   SELECT * INTO o FROM orders WHERE id=j.order_id AND NOT is_demo AND buyer_email=j.recipient
     AND reservation_version::text=j.payload->>'version' AND guest_access_revoked_at IS NULL;
   IF NOT FOUND THEN RETURN false; END IF;
   SELECT EXISTS(SELECT FROM payment_submissions WHERE source_type='ORDER' AND source_id=o.id AND status='SUBMITTED') INTO reviewing;
   IF topic='ORDER_PROOF' THEN
     RETURN o.status='PAYMENT_REVIEW' AND EXISTS(SELECT FROM payment_submissions WHERE id=(j.payload->>'proof')::uuid
       AND source_type='ORDER' AND source_id=o.id AND status='SUBMITTED');
   END IF;
   IF reviewing THEN RETURN false; END IF;
   IF topic='HELP' THEN RETURN o.status IN ('EXPIRED','PENDING','PAYMENT_REJECTED') AND EXISTS(SELECT FROM payment_help_requests h JOIN payment_exceptions p ON p.id=h.case_id
     WHERE h.order_id=o.id AND h.reservation_version=o.reservation_version AND p.id=(j.payload->>'case')::uuid AND p.status='OPEN' AND p.reopened_at IS NULL); END IF;
   IF topic='ORDER_EXPIRED' THEN RETURN o.status='EXPIRED' AND o.expires_at<=statement_timestamp()
     AND NOT EXISTS(SELECT FROM payment_help_requests WHERE order_id=o.id AND reservation_version=o.reservation_version); END IF;
   deadline:=o.expires_at;
   IF o.status NOT IN ('PENDING','PAYMENT_REJECTED') OR deadline<=statement_timestamp() THEN RETURN false; END IF;
   IF topic='ORDER_REJECTED' THEN
     RETURN o.status='PAYMENT_REJECTED' AND j.payload->>'proof'=latest_rejected_order_proof(o.id)::text
       AND NOT EXISTS(SELECT FROM payment_help_requests WHERE order_id=o.id AND reservation_version=o.reservation_version);
   END IF;
   IF topic='RESTORED' THEN RETURN EXISTS(SELECT FROM payment_exceptions WHERE id=(j.payload->>'case')::uuid
     AND source_type='ORDER' AND source_id=o.id AND status='OPEN' AND kind='LATE' AND reopened_at IS NOT NULL AND recovery_deadline=o.expires_at AND refund_review_at IS NULL AND stock_failed_at IS NULL); END IF;
   IF topic='CHECKOUT' THEN RETURN o.status='PENDING' AND j.created_at>statement_timestamp()-interval '1 hour'; END IF;
   IF topic='REMINDER' THEN
     IF EXISTS(SELECT FROM payment_help_requests WHERE order_id=o.id AND reservation_version=o.reservation_version)
       OR (o.status='PAYMENT_REJECTED' AND order_proof_limit_reached(o.id))
       OR EXISTS(SELECT FROM delivery_jobs r WHERE r.order_id=o.id AND r.kind LIKE 'MAIL:ORDER_REJECTED:%'
         AND r.payload->>'version'=o.reservation_version::text AND r.created_at>statement_timestamp()-interval '30 minutes')
       THEN RETURN false; END IF;
     SELECT deadline-hours*interval '1 hour' INTO due FROM payment_reminder_hours WHERE hours::text=j.payload->>'hours';
     RETURN due IS NOT NULL AND due<=statement_timestamp() AND due>statement_timestamp()-interval '15 minutes'
       AND NOT EXISTS(SELECT FROM delivery_jobs x WHERE x.order_id=o.id AND x.kind LIKE 'MAIL:%'
          AND x.id<>j.id AND x.submission_started_at>statement_timestamp()-interval '30 minutes');
   END IF;
 ELSE
   SELECT * INTO d FROM donations WHERE id=j.donation_id AND NOT is_demo AND donor_email=j.recipient
     AND guest_access_revoked_at IS NULL AND excluded_at IS NULL;
   IF NOT FOUND THEN RETURN false; END IF;
   IF topic='DONATION_PROOF' THEN RETURN d.status='PENDING' AND EXISTS(SELECT FROM payment_submissions WHERE
     source_type='DONATION' AND source_id=d.id AND status='SUBMITTED' AND id=(j.payload->>'proof')::uuid); END IF;
   IF EXISTS(SELECT FROM payment_submissions WHERE source_type='DONATION' AND source_id=d.id AND status='SUBMITTED') THEN RETURN false; END IF;
   IF topic='DONATION_EXPIRED' THEN RETURN d.status='EXPIRED' AND d.expires_at<=statement_timestamp(); END IF;
   IF d.expires_at<=statement_timestamp() THEN RETURN false; END IF;
   IF topic='DONATION_CREATED' THEN RETURN d.status='PENDING' AND j.created_at>statement_timestamp()-interval '1 hour'
     AND NOT EXISTS(SELECT FROM payment_submissions WHERE source_type='DONATION' AND source_id=d.id); END IF;
   IF topic='DONATION_REJECTED' THEN RETURN d.status='REJECTED' AND (j.payload->>'proof')::uuid=
     (SELECT id FROM payment_submissions WHERE source_type='DONATION' AND source_id=d.id AND status='REJECTED' ORDER BY submitted_at DESC,id DESC LIMIT 1); END IF;
 END IF;
 RETURN false;
END $$;
COMMIT;
