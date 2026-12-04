-- Candidate from PR #7. Move into db/migrations only after the official
-- manifest is verified and the site catalog, tests and demo seed are updated.
BEGIN;

DO $$
DECLARE
  concert_id uuid;
  class_id_to_update uuid;
  tier record;
  active_real integer;
  active_demo integer;
  demo_surplus integer;
  retired integer;
BEGIN
  SELECT id INTO STRICT concert_id
  FROM events
  WHERE title = 'Symphony of Faith';

  FOR tier IN
    SELECT * FROM (VALUES
      ('VVIP', 77), ('VIP', 77), ('GOLD', 177),
      ('SILVER', 277), ('REGULER', 377)
    ) AS target(name, capacity)
    ORDER BY name
  LOOP
    SELECT id INTO STRICT class_id_to_update
    FROM ticket_classes
    WHERE event_id = concert_id AND mode = 'VENUE' AND name = tier.name
    FOR UPDATE;

    SELECT count(*) FILTER (WHERE NOT is_demo), count(*) FILTER (WHERE is_demo)
      INTO active_real, active_demo
    FROM ticket_inventory
    WHERE class_id = class_id_to_update AND status <> 'VOIDED';

    IF active_real > tier.capacity THEN
      RAISE EXCEPTION 'Real inventory for % (%) exceeds the new capacity (%). Reconcile it before migrating.', tier.name, active_real, tier.capacity;
    END IF;

    demo_surplus := greatest(0, active_demo - tier.capacity);
    IF demo_surplus > 0 THEN
      WITH surplus AS (
        SELECT id FROM ticket_inventory
        WHERE class_id = class_id_to_update AND is_demo AND status = 'AVAILABLE'
          AND file_key LIKE 'demo://%' AND barcode LIKE 'SOF-DEMO:%'
        ORDER BY id LIMIT demo_surplus FOR UPDATE
      ), voided AS (
        UPDATE ticket_inventory AS t SET status = 'VOIDED'
        FROM surplus WHERE t.id = surplus.id
        RETURNING t.id
      )
      INSERT INTO ticket_status_history(ticket_id, from_status, to_status)
      SELECT id, 'AVAILABLE', 'VOIDED' FROM voided;
      GET DIAGNOSTICS retired = ROW_COUNT;
      IF retired <> demo_surplus THEN
        RAISE EXCEPTION 'Demo inventory for % cannot be reduced without touching protected tickets.', tier.name;
      END IF;
    END IF;

    UPDATE ticket_classes SET capacity = tier.capacity WHERE id = class_id_to_update;
  END LOOP;
END $$;

COMMIT;
