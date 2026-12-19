BEGIN;
SET LOCAL lock_timeout='5s';
DO $schedule$
DECLARE
  concert events%ROWTYPE;
  old_start CONSTANT timestamptz := '2027-02-07 12:00Z';
  old_end CONSTANT timestamptz := '2027-02-07 15:00Z';
  new_start CONSTANT timestamptz := '2027-03-07 12:00Z';
  new_end CONSTANT timestamptz := '2027-03-07 15:00Z';
  expected uuid := nullif(current_setting('sof.event_id',true),'')::uuid;
  raw jsonb;
  cfg jsonb;
  eligible uuid[];
BEGIN
  LOCK TABLE events,site_settings,stream_entitlements,stream_access_codes,stream_code_aliases IN SHARE ROW EXCLUSIVE MODE;
  SELECT * INTO STRICT concert FROM events WHERE title='Symphony of Faith' FOR UPDATE;
  IF (expected IS NOT NULL AND expected<>concert.id)
    OR concert.timezone<>'Asia/Jakarta' OR concert.venue<>'Tiara Convention Hall, Medan'
    OR (concert.starts_at,concert.ends_at) NOT IN ((old_start,old_end),(new_start,new_end))
  THEN RAISE EXCEPTION 'Unexpected concert ID, venue or schedule'; END IF;
  SELECT value INTO raw FROM site_settings WHERE key='stream' FOR UPDATE;
  cfg := CASE WHEN jsonb_typeof(raw)='string' THEN (raw#>>'{}')::jsonb ELSE coalesce(raw,'{}') END;
  IF jsonb_typeof(cfg)<>'object' OR NOT (
    (cfg->>'scheduledStart' IS NULL AND cfg->>'scheduledEnd' IS NULL)
    OR (cfg->>'scheduledStart' IS NOT NULL AND cfg->>'scheduledEnd' IS NOT NULL AND
       ((cfg->>'scheduledStart')::timestamptz,(cfg->>'scheduledEnd')::timestamptz)
       IN ((old_start,old_end),(new_start,new_end))))
  THEN RAISE EXCEPTION 'Unexpected stream schedule'; END IF;

  UPDATE events SET starts_at=new_start, ends_at=new_end,
    checkin_opens_at=CASE WHEN checkin_opens_at=old_start AND checkin_closes_at=old_end THEN new_start ELSE checkin_opens_at END,
    checkin_closes_at=CASE WHEN checkin_opens_at=old_start AND checkin_closes_at=old_end THEN new_end ELSE checkin_closes_at END
    WHERE id=concert.id AND starts_at=old_start;
  cfg := cfg || jsonb_build_object('scheduledStart','2027-03-07T19:00:00+07:00','scheduledEnd','2027-03-07T22:00:00+07:00');
  INSERT INTO site_settings(key,value) VALUES ('stream',CASE WHEN jsonb_typeof(raw)='string' THEN to_jsonb(cfg::text) ELSE cfg END)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE site_settings.value IS DISTINCT FROM excluded.value;

  -- Canonical codes can belong to a previous order for the same paid identity.
  SELECT array_agg(order_id) INTO eligible FROM (
    SELECT order_id FROM stream_slots WHERE event_id=concert.id AND slots>0
    UNION SELECT i.code_order FROM stream_identities i JOIN stream_slots s USING(event_id,is_demo,digest)
      WHERE i.event_id=concert.id AND s.slots>0
  ) active_codes;
  UPDATE stream_access_codes SET expires_at=new_end WHERE order_id=ANY(eligible) AND expires_at=old_end;
  UPDATE stream_code_aliases SET expires_at=new_end WHERE order_id=ANY(eligible) AND expires_at=old_end;
END
$schedule$;
COMMIT;
