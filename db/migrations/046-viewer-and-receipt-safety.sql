BEGIN;
ALTER TABLE stream_viewer_sessions ADD COLUMN IF NOT EXISTS device_label text;
ALTER TABLE stream_entitlements ADD COLUMN IF NOT EXISTS withdrawn_units integer NOT NULL DEFAULT 0 CHECK(withdrawn_units>=0);
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS reserved_pool uuid REFERENCES ticket_classes(id);
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS reserved_units integer CHECK(reserved_units>0);
-- Snapshot actual allocations only. Never infer historical rights from today's sales mapping.
WITH pools AS (
 SELECT a.item_id,t.class_id,count(*) AS n FROM ticket_allocations a JOIN ticket_inventory t ON t.id=a.ticket_id
 GROUP BY a.item_id,t.class_id
)
UPDATE order_items i SET reserved_pool=p.class_id,reserved_units=p.n
 FROM pools p WHERE i.id=p.item_id AND i.reserved_pool IS NULL
 AND NOT EXISTS(SELECT 1 FROM pools other WHERE other.item_id=p.item_id AND other.class_id<>p.class_id);
CREATE INDEX IF NOT EXISTS orders_viewer_email ON orders(lower(trim(buyer_email)),is_demo) WHERE status='CONFIRMED';
CREATE INDEX IF NOT EXISTS stream_active_claim ON stream_viewer_sessions(claim_session_id,event_id) WHERE active;
CREATE OR REPLACE VIEW stream_slots AS
 SELECT e.id,e.order_id,e.event_id,o.is_demo,o.user_id,lower(trim(coalesce(o.buyer_email,u.email))) AS email,
 encode(sha256(convert_to(lower(trim(coalesce(o.buyer_email,u.email))),'UTF8')),'hex') AS digest,
 greatest(0,sum(i.quantity)::int-e.withdrawn_units) AS slots
 FROM stream_entitlements e JOIN orders o ON o.id=e.order_id LEFT JOIN users u ON u.id=o.user_id
 JOIN order_items i ON i.order_id=o.id JOIN ticket_classes c ON c.id=i.class_id AND c.event_id=e.event_id AND c.mode='LIVESTREAM'
 WHERE e.active AND e.revoked_at IS NULL AND o.status='CONFIRMED'
 GROUP BY e.id,o.id,u.id HAVING sum(i.quantity)>e.withdrawn_units;
-- A correction must claim its new key. The original key stays reserved.
DROP TRIGGER IF EXISTS bank_receipts_claim_update ON bank_receipts;
CREATE TRIGGER bank_receipts_claim_update BEFORE UPDATE OF bank_reference ON bank_receipts
 FOR EACH ROW WHEN (OLD.bank_reference IS DISTINCT FROM NEW.bank_reference) EXECUTE FUNCTION claim_qris_reference();
COMMIT;
