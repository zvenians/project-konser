BEGIN;

-- Staging is separate from inventory: an unused reserve QR has never been sold or voided.
CREATE TABLE IF NOT EXISTS uat_stock_reserve (
  id uuid PRIMARY KEY,
  class_id uuid NOT NULL REFERENCES ticket_classes(id),
  file_key text NOT NULL UNIQUE CHECK (file_key ~ '^r2:uat/[0-9a-f-]{36}\.pdf$'),
  file_hash text NOT NULL UNIQUE CHECK (file_hash ~ '^[0-9a-f]{64}$'),
  barcode text NOT NULL UNIQUE CHECK (barcode = 'SOF-UAT:' || id::text),
  original_name text NOT NULL,
  verified_at timestamptz NOT NULL,
  activated_at timestamptz
);
CREATE INDEX IF NOT EXISTS uat_stock_reserve_unused ON uat_stock_reserve(class_id,id)
  WHERE activated_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uat_reset_request ON audit_logs(resource_id) WHERE action='UAT_RESET';

CREATE OR REPLACE FUNCTION reset_uat_stock(actor uuid, request_id uuid) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  result jsonb;
  tier record;
  ready integer;
  replenished integer := 0;
  retired integer := 0;
  cancelled integer := 0;
BEGIN
  IF current_database() <> 'sof_uat_dec9' OR NOT EXISTS (
    SELECT 1 FROM site_settings WHERE key='uat_environment'
      AND value @> '{"database":"sof_uat_dec9","bucket":"symphony-of-faith-preview","prefix":"uat/"}'::jsonb
  ) THEN RAISE EXCEPTION 'UAT_TARGET_REFUSED'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('sof-uat-stock'));
  IF NOT EXISTS (SELECT 1 FROM users WHERE id=actor AND role='ADMIN' AND NOT is_demo FOR UPDATE)
    THEN RAISE EXCEPTION 'UAT_ADMIN_REQUIRED'; END IF;
  SELECT details INTO result FROM audit_logs WHERE action='UAT_RESET' AND resource_id=request_id::text;
  IF FOUND THEN RETURN result; END IF;

  -- Exclude checkout, expiry, imports and approval writes until all stock is reconciled.
  LOCK TABLE ticket_classes, orders, ticket_inventory, ticket_allocations, delivery_jobs IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (
    SELECT 1 FROM ticket_inventory t LEFT JOIN uat_stock_reserve r ON r.id=t.id
    WHERE r.id IS NULL OR r.activated_at IS NULL OR t.is_demo
      OR t.class_id<>r.class_id OR t.file_key<>r.file_key OR t.file_hash<>r.file_hash OR t.barcode IS DISTINCT FROM r.barcode
  ) OR EXISTS (SELECT 1 FROM orders WHERE is_demo) THEN
    RAISE EXCEPTION 'UAT_FOREIGN_DATA_REFUSED';
  END IF;
  IF (SELECT count(*) FROM ticket_classes WHERE mode='VENUE')<>5 THEN
    RAISE EXCEPTION 'UAT_CATALOG_REFUSED';
  END IF;
  FOR tier IN
    SELECT c.id,c.capacity FROM (VALUES ('VVIP',77,2000000),('VIP',77,1000000),
      ('GOLD',177,500000),('SILVER',277,250000),('REGULER',377,100000)) e(name,capacity,price)
    LEFT JOIN ticket_classes c ON c.name=e.name AND c.mode='VENUE'
      AND c.capacity=e.capacity AND c.price=e.price
  LOOP
    IF tier.id IS NULL THEN RAISE EXCEPTION 'UAT_CATALOG_REFUSED'; END IF;
    SELECT count(*) INTO ready FROM uat_stock_reserve WHERE class_id=tier.id AND activated_at IS NULL;
    IF ready<tier.capacity THEN RAISE EXCEPTION 'UAT_RESERVE_EMPTY'; END IF;
  END LOOP;

  INSERT INTO ticket_status_history(ticket_id,actor_id,from_status,to_status)
    SELECT id,actor,status,'VOIDED' FROM ticket_inventory WHERE status<>'VOIDED';
  UPDATE ticket_inventory SET status='VOIDED' WHERE status<>'VOIDED';
  GET DIAGNOSTICS retired = ROW_COUNT;
  INSERT INTO order_status_history(order_id,actor_id,from_status,to_status)
    SELECT id,actor,status,'CANCELLED' FROM orders WHERE status<>'CANCELLED';
  UPDATE orders SET status='CANCELLED',guest_access_revoked_at=coalesce(guest_access_revoked_at,now())
    WHERE status<>'CANCELLED' OR guest_access_revoked_at IS NULL;
  GET DIAGNOSTICS cancelled = ROW_COUNT;
  UPDATE stream_entitlements SET active=false,revoked_at=coalesce(revoked_at,now()),revoked_by=coalesce(revoked_by,actor);
  UPDATE stream_viewer_sessions SET active=false,ended_at=coalesce(ended_at,now()) WHERE active;
  UPDATE ticket_download_tokens SET expires_at=least(expires_at,now());
  UPDATE claim_sessions SET revoked_at=coalesce(revoked_at,now());
  INSERT INTO audit_logs(actor_id,action,resource_id,details)
    SELECT actor,'UAT_DONATION_CANCEL',id::text,jsonb_build_object('status',status) FROM donations WHERE status<>'EXPIRED';
  UPDATE donations SET status='EXPIRED',guest_access_revoked_at=coalesce(guest_access_revoked_at,now());
  UPDATE donation_receipt_tokens SET expires_at=least(expires_at,now());
  INSERT INTO audit_logs(actor_id,action,resource_id,details)
    SELECT actor,'UAT_DELIVERY_CANCEL',id::text,jsonb_build_object('status',status,'dispatchKey',dispatch_key,
      'submissionStartedAt',submission_started_at,'providerReference',provider_reference)
    FROM delivery_jobs WHERE status IN ('PENDING','PROCESSING','UNKNOWN','FAILED');
  UPDATE delivery_jobs SET status='FAILED',failure_class='PERMANENT',attempt_lease=NULL,dispatch_key=gen_random_uuid(),
    last_error='UAT reset: delivery cancelled',updated_at=now()
    WHERE status IN ('PENDING','PROCESSING','UNKNOWN','FAILED');
  UPDATE notification_outbox SET status='DISABLED' WHERE status IN ('QUEUED','SENDING','FAILED');

  FOR tier IN SELECT id,capacity FROM ticket_classes WHERE mode='VENUE' ORDER BY id LOOP
    WITH selected AS (
      SELECT id FROM uat_stock_reserve WHERE class_id=tier.id AND activated_at IS NULL
      ORDER BY id LIMIT tier.capacity FOR UPDATE
    ), activated AS (
      UPDATE uat_stock_reserve r SET activated_at=now() FROM selected s WHERE r.id=s.id RETURNING r.*
    ), inserted AS (
      INSERT INTO ticket_inventory(id,class_id,file_key,file_hash,barcode,status,verified_at,original_name,is_demo)
        SELECT id,class_id,file_key,file_hash,barcode,'AVAILABLE',verified_at,original_name,false FROM activated
        RETURNING id
    )
    INSERT INTO ticket_status_history(ticket_id,actor_id,from_status,to_status)
      SELECT id,actor,NULL,'AVAILABLE' FROM inserted;
    GET DIAGNOSTICS ready = ROW_COUNT;
    replenished := replenished+ready;
  END LOOP;
  IF replenished<>985 OR (SELECT count(*) FROM ticket_inventory WHERE status='AVAILABLE')<>985
    OR EXISTS (SELECT 1 FROM ticket_inventory WHERE status NOT IN ('AVAILABLE','VOIDED'))
    OR EXISTS (SELECT 1 FROM stream_entitlements WHERE active)
    OR EXISTS (SELECT 1 FROM orders WHERE status<>'CANCELLED') THEN
    RAISE EXCEPTION 'UAT_POST_WRITE_CHECK_FAILED';
  END IF;
  result := jsonb_build_object('available',985,'voided',retired,'cancelledOrders',cancelled,
    'reserveRemaining',(SELECT count(*) FROM uat_stock_reserve WHERE activated_at IS NULL));
  INSERT INTO audit_logs(actor_id,action,resource_id,details) VALUES(actor,'UAT_RESET',request_id::text,result);
  RETURN result;
END;
$$;

COMMIT;
