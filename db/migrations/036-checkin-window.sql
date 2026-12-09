BEGIN;

ALTER TABLE events ADD COLUMN IF NOT EXISTS checkin_opens_at timestamptz;
ALTER TABLE events ADD COLUMN IF NOT EXISTS checkin_closes_at timestamptz;

-- Copy the previous admission policy once; concert edits must not move check-in.
UPDATE events SET checkin_opens_at=coalesce(checkin_opens_at,starts_at),
  checkin_closes_at=coalesce(checkin_closes_at,ends_at)
  WHERE checkin_opens_at IS NULL OR checkin_closes_at IS NULL;

CREATE OR REPLACE FUNCTION seed_event_checkin_window() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.checkin_opens_at := coalesce(NEW.checkin_opens_at, NEW.starts_at);
  NEW.checkin_closes_at := coalesce(NEW.checkin_closes_at, NEW.ends_at);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS seed_event_checkin_window ON events;
CREATE TRIGGER seed_event_checkin_window BEFORE INSERT ON events
FOR EACH ROW EXECUTE FUNCTION seed_event_checkin_window();

ALTER TABLE events ALTER COLUMN checkin_opens_at SET NOT NULL;
ALTER TABLE events ALTER COLUMN checkin_closes_at SET NOT NULL;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
    WHERE conrelid='events'::regclass AND conname='events_checkin_window_order') THEN
    ALTER TABLE events ADD CONSTRAINT events_checkin_window_order
      CHECK (isfinite(checkin_opens_at) AND isfinite(checkin_closes_at)
        AND checkin_closes_at > checkin_opens_at);
  END IF;
END;
$$;

COMMIT;
