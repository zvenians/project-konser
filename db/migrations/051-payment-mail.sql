BEGIN;
-- Keep existing channel/recipient constraints (including fulfillment ON CONFLICT).
-- The suffix encodes the reservation version or the proof being acknowledged.
CREATE UNIQUE INDEX IF NOT EXISTS payment_mail_order_once ON delivery_jobs(order_id,kind)
 WHERE kind LIKE 'MAIL:%' AND order_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS payment_mail_donation_once ON delivery_jobs(donation_id,kind)
 WHERE kind LIKE 'MAIL:%' AND donation_id IS NOT NULL;
ALTER TABLE delivery_jobs DROP CONSTRAINT IF EXISTS delivery_jobs_status_check;
ALTER TABLE delivery_jobs ADD CONSTRAINT delivery_jobs_status_check CHECK
 (status IN ('PENDING','PROCESSING','SENT','DELIVERED','READ','FAILED','UNKNOWN','SIMULATED','CANCELLED'));

CREATE TABLE IF NOT EXISTS payment_mail_links (
 token_hash text PRIMARY KEY, job_id uuid NOT NULL REFERENCES delivery_jobs(id) ON DELETE CASCADE,
 guest_hash text NOT NULL, expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS payment_mail_link_expiry ON payment_mail_links(expires_at);

CREATE OR REPLACE FUNCTION payment_email_valid(address text) RETURNS boolean
 LANGUAGE sql IMMUTABLE STRICT AS $$
 SELECT length(address)<=254 AND length(split_part(address,'@',1))<=64
 AND address COLLATE "C" ~ '^[a-zA-Z0-9_+%-]+([.][a-zA-Z0-9_+%-]+)*@[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?([.][a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*[.][a-zA-Z]{2,63}$'
$$;

CREATE OR REPLACE FUNCTION payment_mail_channel() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' AND NEW.kind LIKE 'MAIL:%' AND
    (current_database()='sof_uat_dec9' OR EXISTS(SELECT FROM site_settings WHERE key='uat_environment')) THEN
   NEW.status:='SIMULATED';
 END IF;
 IF NEW.donation_id IS NOT NULL AND NEW.channel<>'EMAIL'
    AND EXISTS(SELECT FROM donations WHERE id=NEW.donation_id AND source='LIVE') THEN RETURN NULL; END IF;
 IF NEW.channel='EMAIL' AND (NEW.kind LIKE 'MAIL:%' OR NEW.kind='DONATION_FULFILLMENT')
    AND payment_email_valid(NEW.recipient) IS NOT TRUE THEN RETURN NULL; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS payment_mail_channel_guard ON delivery_jobs;
CREATE TRIGGER payment_mail_channel_guard BEFORE INSERT OR UPDATE OF donation_id,channel,recipient,kind
 ON delivery_jobs FOR EACH ROW EXECUTE FUNCTION payment_mail_channel();

CREATE OR REPLACE FUNCTION payment_mail_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE oid uuid; did uuid; topic text; proof uuid; exception_id uuid;
BEGIN
 CASE TG_TABLE_NAME
 WHEN 'orders' THEN
   oid:=NEW.id;
   IF TG_OP='INSERT' AND NEW.status='PENDING' THEN topic:='CHECKOUT';
   ELSIF TG_OP='UPDATE' AND NEW.status='EXPIRED' AND OLD.status<>'EXPIRED' THEN topic:='ORDER_EXPIRED';
   END IF;
 WHEN 'donations' THEN
   did:=NEW.id;
   IF TG_OP='INSERT' AND NEW.status='PENDING' THEN topic:='DONATION_CREATED';
   ELSIF TG_OP='UPDATE' AND OLD.status IS DISTINCT FROM NEW.status THEN
     IF NEW.status='VERIFIED' THEN
       INSERT INTO delivery_jobs(donation_id,channel,kind,recipient)
       SELECT NEW.id,'EMAIL','DONATION_FULFILLMENT',NEW.donor_email
       WHERE NOT NEW.is_demo AND payment_email_valid(NEW.donor_email)
       ON CONFLICT DO NOTHING;
     ELSIF NEW.status='EXPIRED' THEN topic:='DONATION_EXPIRED';
     END IF;
   END IF;
 WHEN 'payment_submissions' THEN
   proof:=NEW.id;
   IF NEW.source_type='ORDER' THEN oid:=NEW.source_id; ELSE did:=NEW.source_id; END IF;
   IF TG_OP='INSERT' AND NEW.status='SUBMITTED' THEN
     topic:=CASE WHEN oid IS NULL THEN 'DONATION_PROOF' ELSE 'ORDER_PROOF' END;
   ELSIF TG_OP='UPDATE' AND did IS NOT NULL AND NEW.status='REJECTED' AND OLD.status='SUBMITTED' THEN
     topic:='DONATION_REJECTED';
   END IF;
 WHEN 'payment_help_requests' THEN
   oid:=NEW.order_id; topic:='HELP'; exception_id:=NEW.case_id;
 WHEN 'payment_exceptions' THEN
   IF NEW.source_type='ORDER' AND NEW.kind='LATE' AND NEW.status='OPEN'
      AND OLD.reopened_at IS NULL AND NEW.reopened_at IS NOT NULL THEN
     oid:=NEW.source_id; topic:='RESTORED'; exception_id:=NEW.id;
   END IF;
 END CASE;
 IF topic IS NULL THEN RETURN NEW; END IF;
 IF oid IS NOT NULL THEN
   INSERT INTO delivery_jobs(order_id,channel,kind,recipient,payload)
   SELECT id,'EMAIL','MAIL:'||topic||':'||reservation_version,buyer_email,
     jsonb_build_object('topic',topic,'version',reservation_version,'proof',proof,'case',exception_id)
   FROM orders WHERE id=oid AND NOT is_demo AND payment_email_valid(buyer_email)
   ON CONFLICT DO NOTHING;
 ELSE
   INSERT INTO delivery_jobs(donation_id,channel,kind,recipient,payload)
   SELECT id,'EMAIL','MAIL:'||topic||coalesce(':'||proof,''),donor_email,
     jsonb_build_object('topic',topic,'proof',proof)
   FROM donations WHERE id=did AND NOT is_demo AND guest_access_revoked_at IS NULL AND payment_email_valid(donor_email)
   ON CONFLICT DO NOTHING;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS order_mail ON orders;
CREATE TRIGGER order_mail AFTER INSERT OR UPDATE OF status ON orders FOR EACH ROW EXECUTE FUNCTION payment_mail_event();
DROP TRIGGER IF EXISTS donation_mail ON donations;
CREATE TRIGGER donation_mail AFTER INSERT OR UPDATE OF status ON donations FOR EACH ROW EXECUTE FUNCTION payment_mail_event();
DROP TRIGGER IF EXISTS submission_mail ON payment_submissions;
CREATE TRIGGER submission_mail AFTER INSERT OR UPDATE OF status ON payment_submissions FOR EACH ROW EXECUTE FUNCTION payment_mail_event();
DROP TRIGGER IF EXISTS help_mail ON payment_help_requests;
CREATE TRIGGER help_mail AFTER INSERT ON payment_help_requests FOR EACH ROW EXECUTE FUNCTION payment_mail_event();
DROP TRIGGER IF EXISTS restored_mail ON payment_exceptions;
CREATE TRIGGER restored_mail AFTER UPDATE OF reopened_at ON payment_exceptions FOR EACH ROW EXECUTE FUNCTION payment_mail_event();

CREATE OR REPLACE VIEW payment_reminder_hours AS
 SELECT DISTINCT n AS hours FROM site_settings s CROSS JOIN generate_series(1,23) n
 WHERE s.key='giving' AND s.value->'reminders'='true'::jsonb
 AND coalesce(s.value->'reminderHours','[6,1]'::jsonb) @> jsonb_build_array(n);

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
   IF topic='RESTORED' THEN RETURN EXISTS(SELECT FROM payment_exceptions WHERE id=(j.payload->>'case')::uuid
     AND source_type='ORDER' AND source_id=o.id AND status='OPEN' AND kind='LATE' AND reopened_at IS NOT NULL AND recovery_deadline=o.expires_at AND refund_review_at IS NULL AND stock_failed_at IS NULL); END IF;
   IF topic='CHECKOUT' THEN RETURN o.status='PENDING' AND j.created_at>statement_timestamp()-interval '1 hour'; END IF;
   IF topic='REMINDER' THEN
     IF EXISTS(SELECT FROM payment_help_requests WHERE order_id=o.id AND reservation_version=o.reservation_version)
       OR (o.status='PAYMENT_REJECTED' AND order_proof_limit_reached(o.id))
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
CREATE OR REPLACE FUNCTION payment_mail_priority(kind text) RETURNS integer LANGUAGE sql IMMUTABLE AS $$
 SELECT CASE WHEN right(kind,4)='_OTP' THEN 1 WHEN kind IN ('STREAM_ACCESS','STREAM_ACCESS_RESEND') THEN 2
 WHEN kind LIKE 'MAIL:REMINDER:%' THEN 6
 WHEN kind LIKE 'MAIL:DONATION_%' OR kind='DONATION_FULFILLMENT' THEN 5
 WHEN kind LIKE 'MAIL:%' THEN 4 ELSE 3 END
$$;

CREATE OR REPLACE FUNCTION schedule_payment_mail(enabled boolean) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE queued integer:=0;
BEGIN
 DELETE FROM payment_mail_links WHERE expires_at<=now();
 IF enabled THEN
   INSERT INTO delivery_jobs(order_id,channel,kind,recipient,payload)
   SELECT o.id,'EMAIL','MAIL:REMINDER:'||h.hours||':'||o.reservation_version,o.buyer_email,
     jsonb_build_object('topic','REMINDER','hours',h.hours,'version',o.reservation_version)
   FROM payment_reminder_hours h JOIN orders o
     ON o.expires_at BETWEEN now()+h.hours*interval '1 hour'-interval '15 minutes' AND now()+h.hours*interval '1 hour'
   WHERE NOT o.is_demo AND o.status IN ('PENDING','PAYMENT_REJECTED') AND payment_email_valid(o.buyer_email)
     AND o.guest_access_revoked_at IS NULL
     AND NOT EXISTS(SELECT FROM payment_submissions WHERE source_type='ORDER' AND source_id=o.id AND status='SUBMITTED')
     AND NOT EXISTS(SELECT FROM delivery_jobs j WHERE j.order_id=o.id AND j.kind='MAIL:REMINDER:'||h.hours||':'||o.reservation_version)
   ORDER BY h.hours,o.expires_at LIMIT 500 ON CONFLICT DO NOTHING;
   GET DIAGNOSTICS queued=ROW_COUNT;
 END IF;
 WITH stale AS (
  SELECT j.id FROM delivery_jobs j WHERE j.kind LIKE 'MAIL:%'
    AND (status='PENDING' OR (status='FAILED' AND failure_class='TEMPORARY'))
    AND ((NOT enabled AND j.kind LIKE 'MAIL:REMINDER:%') OR payment_mail_eligible(j) IS NOT TRUE)
  LIMIT 1000 FOR UPDATE SKIP LOCKED
 ) UPDATE delivery_jobs j SET status='CANCELLED',failure_class=NULL,last_error=NULL,updated_at=now()
   FROM stale WHERE j.id=stale.id;
 RETURN queued;
END $$;
COMMIT;
