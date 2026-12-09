BEGIN;
CREATE TABLE IF NOT EXISTS ops_notifications (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_key text NOT NULL UNIQUE,
  capability text NOT NULL CHECK(capability IN ('finance','checkin','settings','stream')),
  kind text NOT NULL,
  state text NOT NULL,
  source_type text NOT NULL,
  source_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ops_notifications_recent ON ops_notifications(capability,id DESC);
CREATE TABLE IF NOT EXISTS ops_notification_reads (
  user_id uuid NOT NULL REFERENCES users(id),
  notification_id bigint NOT NULL REFERENCES ops_notifications(id),
  read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id,notification_id)
);
CREATE OR REPLACE FUNCTION emit_ops_notification() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  cap text := 'finance'; kind text; state text; source text; resource text; event_key text;
BEGIN
  IF TG_TABLE_NAME='orders' THEN
    IF NEW.is_demo THEN RETURN NEW; END IF;
    IF TG_OP='UPDATE' AND OLD.status=NEW.status THEN RETURN NEW; END IF;
    kind='ORDER'; state=NEW.status; source='ORDER'; resource=NEW.id::text;
  ELSIF TG_TABLE_NAME='payment_submissions' THEN
    IF TG_OP='UPDATE' AND OLD.status=NEW.status THEN RETURN NEW; END IF;
    IF (NEW.source_type='ORDER' AND NOT EXISTS(SELECT 1 FROM orders WHERE id=NEW.source_id AND NOT is_demo))
      OR (NEW.source_type='DONATION' AND NOT EXISTS(SELECT 1 FROM donations WHERE id=NEW.source_id AND NOT is_demo)) THEN RETURN NEW; END IF;
    kind='PROOF'; state=NEW.status; source=NEW.source_type; resource=NEW.source_id::text;
  ELSIF TG_TABLE_NAME='delivery_jobs' THEN
    IF TG_OP='UPDATE' AND OLD.status=NEW.status AND OLD.dispatch_key=NEW.dispatch_key THEN RETURN NEW; END IF;
    IF NOT EXISTS(SELECT 1 FROM orders WHERE id=NEW.order_id AND NOT is_demo)
       AND NOT EXISTS(SELECT 1 FROM donations WHERE id=NEW.donation_id AND NOT is_demo) THEN RETURN NEW; END IF;
    kind=NEW.channel; state=NEW.status; source='DELIVERY'; resource=NEW.id::text;
  ELSIF TG_TABLE_NAME='donations' THEN
    IF NEW.is_demo THEN RETURN NEW; END IF;
    IF TG_OP='UPDATE' AND OLD.status=NEW.status THEN RETURN NEW; END IF;
    kind='DONATION'; state=NEW.status; source='DONATION'; resource=NEW.id::text;
  ELSIF TG_TABLE_NAME='ticket_inventory' THEN
    IF NEW.is_demo OR NEW.status<>'SOLD' OR OLD.status=NEW.status THEN RETURN NEW; END IF;
    SELECT i.order_id::text INTO resource FROM ticket_allocations a JOIN order_items i ON i.id=a.item_id WHERE a.ticket_id=NEW.id;
    IF resource IS NULL THEN RETURN NEW; END IF;
    kind='TICKET'; state='ISSUED'; source='ORDER';
  ELSIF TG_TABLE_NAME='audit_logs' THEN
    IF NOT EXISTS(SELECT 1 FROM users WHERE id=NEW.actor_id AND NOT is_demo) THEN RETURN NEW; END IF;
    source='AUDIT'; resource=NEW.id::text;
    IF NEW.action IN ('CHECK_IN','CHECK_IN_INVALID','CHECK_IN_ALREADY_USED','CHECK_IN_DENIED','CHECK_IN_CLOSED') THEN
      cap='checkin'; kind='CHECK_IN'; state=NEW.action;
    ELSIF NEW.action LIKE 'UAT_RESET%' OR NEW.action LIKE 'UAT_TEST%' THEN
      cap='settings'; kind='UAT'; state=CASE WHEN NEW.action='UAT_TEST_CHECK' THEN 'UAT_TEST_'||coalesce(NEW.details->>'result','FAIL') ELSE NEW.action END;
    ELSIF NEW.action IN ('OPEN_SALE','CLOSE_SALE','CREATE_STAFF_ACCOUNT','SET_USER_ROLE','RESET_STAFF_PASSWORD') OR NEW.action LIKE '%SETTING%' OR NEW.action LIKE '%READINESS%' OR NEW.action LIKE '%CHECKIN_WINDOW%' THEN
      cap='settings'; kind='SETTINGS'; state='UPDATED';
    ELSE RETURN NEW; END IF;
  ELSE RETURN NEW;
  END IF;
  event_key=TG_TABLE_NAME || ':' || NEW.id::text || ':' || kind || ':' || state;
  IF TG_TABLE_NAME='delivery_jobs' THEN event_key=event_key || ':' || NEW.dispatch_key::text; END IF;
  INSERT INTO ops_notifications(event_key,capability,kind,state,source_type,source_id)
    VALUES(event_key,cap,kind,state,source,resource) ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS notify_order ON orders;
CREATE TRIGGER notify_order AFTER INSERT OR UPDATE OF status ON orders FOR EACH ROW EXECUTE FUNCTION emit_ops_notification();
DROP TRIGGER IF EXISTS notify_proof ON payment_submissions;
CREATE TRIGGER notify_proof AFTER INSERT OR UPDATE OF status ON payment_submissions FOR EACH ROW EXECUTE FUNCTION emit_ops_notification();
DROP TRIGGER IF EXISTS notify_delivery ON delivery_jobs;
CREATE TRIGGER notify_delivery AFTER INSERT OR UPDATE OF status,dispatch_key ON delivery_jobs FOR EACH ROW EXECUTE FUNCTION emit_ops_notification();
DROP TRIGGER IF EXISTS notify_donation ON donations;
CREATE TRIGGER notify_donation AFTER INSERT OR UPDATE OF status ON donations FOR EACH ROW EXECUTE FUNCTION emit_ops_notification();
DROP TRIGGER IF EXISTS notify_issuance ON ticket_inventory;
CREATE TRIGGER notify_issuance AFTER UPDATE OF status ON ticket_inventory FOR EACH ROW EXECUTE FUNCTION emit_ops_notification();
DROP TRIGGER IF EXISTS notify_audit ON audit_logs;
CREATE TRIGGER notify_audit AFTER INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION emit_ops_notification();
COMMIT;
