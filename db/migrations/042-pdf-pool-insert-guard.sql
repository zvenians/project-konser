BEGIN;
CREATE OR REPLACE FUNCTION validate_pdf_pool() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.mode='VENUE' THEN
    NEW.pdf_class_id=coalesce(NEW.pdf_class_id,NEW.id);
    NEW.venue_admission=coalesce(NEW.venue_admission,true);
    NEW.pdf_units_per_unit=coalesce(NEW.pdf_units_per_unit,1);
    IF NEW.pdf_class_id IS DISTINCT FROM NEW.id OR NEW.venue_admission IS DISTINCT FROM true OR NEW.pdf_units_per_unit IS DISTINCT FROM 1
      THEN RAISE EXCEPTION 'Venue package must retain its original PDF pool and admission'; END IF;
  ELSIF NEW.pdf_class_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM ticket_classes pool WHERE pool.id=NEW.pdf_class_id
      AND pool.mode='VENUE' AND pool.event_id=NEW.event_id
  ) THEN RAISE EXCEPTION 'PDF pool must belong to the same event and an official PDF category'; END IF;
  RETURN NEW;
END $$;
COMMIT;
