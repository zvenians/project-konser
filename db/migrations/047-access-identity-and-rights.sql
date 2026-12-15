BEGIN;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS purchased_event uuid REFERENCES events(id),
 ADD COLUMN IF NOT EXISTS purchased_mode text, ADD COLUMN IF NOT EXISTS purchased_name text,
 ADD COLUMN IF NOT EXISTS admits_venue boolean;
-- Historical livestream allocations prove PDF ownership, not admission.
UPDATE order_items i SET purchased_event=c.event_id,purchased_mode=c.mode,purchased_name=c.name,
 admits_venue=CASE WHEN i.email_only THEN false WHEN c.mode='VENUE' THEN true END
 FROM ticket_classes c WHERE c.id=i.class_id AND i.purchased_event IS NULL;
UPDATE order_items i SET reserved_pool=class_id,reserved_units=quantity
 WHERE purchased_mode='VENUE' AND NOT email_only AND reserved_pool IS NULL AND reserved_units IS NULL
 AND NOT EXISTS(SELECT 1 FROM ticket_allocations a WHERE a.item_id=i.id);
CREATE OR REPLACE FUNCTION capture_order_rights() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 SELECT event_id,mode,name,CASE WHEN NEW.email_only THEN false WHEN mode='VENUE' THEN true ELSE venue_admission END
 INTO NEW.purchased_event,NEW.purchased_mode,NEW.purchased_name,NEW.admits_venue
 FROM ticket_classes WHERE id=NEW.class_id;
 IF NEW.purchased_mode='VENUE' AND NOT NEW.email_only THEN
   NEW.reserved_pool:=coalesce(NEW.reserved_pool,NEW.class_id);
   NEW.reserved_units:=coalesce(NEW.reserved_units,NEW.quantity);
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS capture_rights ON order_items;
CREATE TRIGGER capture_rights BEFORE INSERT ON order_items FOR EACH ROW EXECUTE FUNCTION capture_order_rights();
CREATE OR REPLACE VIEW stream_slots AS
 SELECT e.id,e.order_id,e.event_id,o.is_demo,o.user_id,lower(trim(coalesce(o.buyer_email,u.email))) AS email,
 encode(sha256(convert_to(lower(trim(coalesce(o.buyer_email,u.email))),'UTF8')),'hex') AS digest,
 greatest(0,sum(i.quantity)::int-e.withdrawn_units) AS slots
 FROM stream_entitlements e JOIN orders o ON o.id=e.order_id LEFT JOIN users u ON u.id=o.user_id
 JOIN order_items i ON i.order_id=o.id AND i.purchased_event=e.event_id AND i.purchased_mode='LIVESTREAM'
 WHERE e.active AND e.revoked_at IS NULL AND o.status='CONFIRMED'
 GROUP BY e.id,o.id,u.id HAVING sum(i.quantity)>e.withdrawn_units;

-- A withdrawal can leave other paid orders with free seats. Move live
-- browsers before the existing cancellation trigger closes the excess.
CREATE OR REPLACE FUNCTION move_paid_stream_sessions() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 buyer text; demo boolean; retained integer; viewer uuid; destination uuid;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM stream_viewer_sessions WHERE entitlement_id=NEW.id AND active) THEN RETURN NEW; END IF;
 SELECT lower(trim(coalesce(o.buyer_email,u.email))),o.is_demo INTO buyer,demo
 FROM orders o LEFT JOIN users u ON o.user_id=u.id WHERE o.id=NEW.order_id;
 IF buyer IS NULL OR buyer='' THEN RETURN NEW; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('stream:'||demo::text||':'||encode(sha256(convert_to(buyer,'UTF8')),'hex'),0));
 retained:=coalesce((SELECT slots FROM stream_slots WHERE id=NEW.id),0);
 FOR viewer IN SELECT s.id FROM stream_viewer_sessions s LEFT JOIN claim_sessions c ON c.id=s.claim_session_id
   WHERE s.active AND s.entitlement_id=NEW.id AND s.last_heartbeat>now()-interval '90 seconds'
   AND (s.user_id IS NOT NULL OR (c.revoked_at IS NULL AND c.expires_at>now()))
   ORDER BY s.created_at,s.id OFFSET retained FOR UPDATE OF s
 LOOP
   SELECT b.id INTO destination FROM stream_slots b WHERE b.email=buyer AND b.event_id=NEW.event_id AND b.is_demo=demo AND b.id<>NEW.id
     AND b.slots>(SELECT count(*) FROM stream_viewer_sessions s WHERE s.entitlement_id=b.id AND s.active AND s.last_heartbeat>now()-interval '90 seconds')
     ORDER BY b.id LIMIT 1;
   IF destination IS NULL THEN EXIT; END IF;
   UPDATE stream_viewer_sessions SET entitlement_id=destination WHERE id=viewer;
 END LOOP;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS move_paid_sessions ON stream_entitlements;
CREATE TRIGGER move_paid_sessions AFTER UPDATE OF active,withdrawn_units,revoked_at ON stream_entitlements
 FOR EACH ROW WHEN (OLD.active AND (NOT NEW.active OR NEW.revoked_at IS NOT NULL OR NEW.withdrawn_units>OLD.withdrawn_units))
 EXECUTE FUNCTION move_paid_stream_sessions();

CREATE OR REPLACE VIEW stream_device_status AS
 SELECT s.id,s.device_label,s.event_id,s.last_heartbeat,b.is_demo,b.email,b.order_id
 FROM stream_viewer_sessions s JOIN stream_slots b ON b.id=s.entitlement_id AND b.event_id=s.event_id
 LEFT JOIN claim_sessions cs ON cs.id=s.claim_session_id
 WHERE s.active AND s.last_heartbeat>now()-interval '90 seconds'
 AND ((cs.scope='LIVESTREAM' AND cs.revoked_at IS NULL AND cs.expires_at>now() AND cs.destination_hash=b.digest)
 OR (b.is_demo AND s.user_id=b.user_id AND s.claim_session_id IS NULL));
-- Fixed UTF-8 encoding matches stream_slots and the JS destination digest.
CREATE OR REPLACE FUNCTION stream_email_digest(address text)
 RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path=pg_catalog AS
 'SELECT encode(sha256(convert_to(lower(trim(address)),''UTF8'')),''hex'')';
CREATE INDEX IF NOT EXISTS viewer_order_digest ON orders(stream_email_digest(buyer_email),is_demo)
 WHERE status='CONFIRMED';
CREATE INDEX IF NOT EXISTS viewer_order_items ON order_items(order_id,purchased_event) INCLUDE(quantity) WHERE purchased_mode='LIVESTREAM';
CREATE INDEX IF NOT EXISTS viewer_by_right ON stream_viewer_sessions(entitlement_id,created_at) WHERE active;
ALTER TABLE claim_sessions ADD COLUMN IF NOT EXISTS stream_event uuid REFERENCES events(id), ADD COLUMN IF NOT EXISTS stream_demo boolean;
UPDATE claim_sessions c SET stream_event=b.event_id,stream_demo=b.is_demo FROM stream_slots b
 WHERE c.scope='LIVESTREAM' AND c.destination_hash=b.digest AND c.stream_event IS NULL
 AND NOT EXISTS(SELECT 1 FROM stream_slots s WHERE s.digest=b.digest AND (s.event_id,s.is_demo)<>(b.event_id,b.is_demo));
CREATE TABLE IF NOT EXISTS stream_identities (
 event_id uuid NOT NULL REFERENCES events(id),is_demo boolean NOT NULL,digest text NOT NULL,
 code_order uuid NOT NULL REFERENCES stream_access_codes(order_id) ON DELETE CASCADE,
 PRIMARY KEY(event_id,is_demo,digest),UNIQUE(code_order)
);
INSERT INTO stream_identities(event_id,is_demo,digest,code_order)
 SELECT DISTINCT ON(s.event_id,s.is_demo,s.digest) s.event_id,s.is_demo,s.digest,a.order_id
 FROM stream_slots s JOIN stream_access_codes a ON a.order_id=s.order_id WHERE s.digest IS NOT NULL
 ORDER BY s.event_id,s.is_demo,s.digest,(a.expires_at>now()) DESC,a.created_at,a.order_id
 ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS stream_code_aliases (
 order_id uuid REFERENCES stream_access_codes(order_id) ON DELETE CASCADE,
 code_hash text NOT NULL,expires_at timestamptz NOT NULL,PRIMARY KEY(order_id,code_hash)
);
ALTER TABLE payment_exceptions ADD COLUMN IF NOT EXISTS reopened_at timestamptz;
DROP TRIGGER IF EXISTS bank_receipts_claim_update ON bank_receipts;
CREATE TRIGGER bank_receipts_claim_update BEFORE UPDATE OF bank_reference ON bank_receipts FOR EACH ROW
 WHEN (upper(regexp_replace(OLD.bank_reference COLLATE "C",'[^A-Za-z0-9]','','g')) IS DISTINCT FROM
 upper(regexp_replace(NEW.bank_reference COLLATE "C",'[^A-Za-z0-9]','','g'))) EXECUTE FUNCTION claim_qris_reference();
COMMIT;
