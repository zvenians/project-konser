BEGIN;
ALTER TABLE ticket_classes ADD COLUMN IF NOT EXISTS pdf_class_id uuid REFERENCES ticket_classes(id);
ALTER TABLE ticket_classes ADD COLUMN IF NOT EXISTS venue_admission boolean;
ALTER TABLE ticket_classes ADD COLUMN IF NOT EXISTS pdf_units_per_unit smallint CHECK (pdf_units_per_unit BETWEEN 1 AND 100);
UPDATE ticket_classes SET pdf_class_id=id,venue_admission=true,pdf_units_per_unit=1 WHERE mode='VENUE' AND pdf_class_id IS NULL;
-- Livestream mapping and admission rights require the organizer's explicit approval.
-- Existing prices, orders, inventory identities and sales settings remain unchanged.
CREATE INDEX IF NOT EXISTS ticket_classes_pdf_pool_idx ON ticket_classes(pdf_class_id);
CREATE OR REPLACE FUNCTION validate_pdf_pool() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.mode='VENUE' THEN
    NEW.pdf_class_id=coalesce(NEW.pdf_class_id,NEW.id);
    NEW.venue_admission=coalesce(NEW.venue_admission,true);
    NEW.pdf_units_per_unit=coalesce(NEW.pdf_units_per_unit,1);
  END IF;
  IF NEW.pdf_class_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM ticket_classes pool WHERE pool.id=NEW.pdf_class_id
      AND pool.mode='VENUE' AND pool.event_id=NEW.event_id
  ) THEN RAISE EXCEPTION 'PDF pool must belong to the same event and an official PDF category'; END IF;
  IF NEW.mode='VENUE' AND (NEW.pdf_class_id IS DISTINCT FROM NEW.id OR NEW.venue_admission IS DISTINCT FROM true OR NEW.pdf_units_per_unit IS DISTINCT FROM 1)
    THEN RAISE EXCEPTION 'Venue package must retain its original PDF pool and admission'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS ticket_classes_pdf_pool_guard ON ticket_classes;
CREATE TRIGGER ticket_classes_pdf_pool_guard BEFORE INSERT OR UPDATE OF pdf_class_id,venue_admission,pdf_units_per_unit,event_id,mode
  ON ticket_classes FOR EACH ROW EXECUTE FUNCTION validate_pdf_pool();
COMMIT;
