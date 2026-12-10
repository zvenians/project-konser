-- Presale authorization is distinct from evidence required to activate real playback.
-- Never infer organizer approval or package mapping from price or category order.
INSERT INTO production_readiness(key) VALUES ('livestream_sales_approval') ON CONFLICT(key) DO NOTHING;
CREATE OR REPLACE FUNCTION guard_stream_package_mapping_in_use() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.mode='LIVESTREAM' AND
    (NEW.pdf_class_id IS DISTINCT FROM OLD.pdf_class_id OR NEW.pdf_units_per_unit IS DISTINCT FROM OLD.pdf_units_per_unit OR NEW.venue_admission IS DISTINCT FROM OLD.venue_admission)
    AND EXISTS(SELECT 1 FROM order_items i JOIN orders o ON o.id=i.order_id WHERE i.class_id=OLD.id AND NOT o.is_demo AND o.status IN ('PENDING','PAYMENT_REVIEW','PAYMENT_REJECTED','CONFIRMED'))
  THEN RAISE EXCEPTION 'Package mapping is locked by active or confirmed orders'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS stream_package_mapping_in_use ON ticket_classes;
CREATE TRIGGER stream_package_mapping_in_use BEFORE UPDATE OF pdf_class_id,pdf_units_per_unit,venue_admission ON ticket_classes
 FOR EACH ROW EXECUTE FUNCTION guard_stream_package_mapping_in_use();
