BEGIN;

CREATE INDEX IF NOT EXISTS orders_stream_claim_confirmed
  ON orders (is_demo,created_at,id) INCLUDE (buyer_email,user_id)
  WHERE status='CONFIRMED';

CREATE INDEX IF NOT EXISTS stream_entitlements_active_order
  ON stream_entitlements(order_id,event_id,id)
  WHERE active=true AND revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS stream_viewer_sessions_active_entitlement
  ON stream_viewer_sessions(entitlement_id,event_id,last_heartbeat)
  WHERE active=true;

COMMIT;
