BEGIN;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS locale text NOT NULL DEFAULT 'id' CHECK(locale IN ('id','en'));
ALTER TABLE donations
 ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'PUBLIC' CHECK(source IN ('PUBLIC','LIVE')),
 ADD COLUMN IF NOT EXISTS event_id uuid REFERENCES events(id),
 ADD COLUMN IF NOT EXISTS donor_digest text,
 ADD COLUMN IF NOT EXISTS publish boolean NOT NULL DEFAULT false,
 ADD COLUMN IF NOT EXISTS moderated boolean NOT NULL DEFAULT false,
 ADD COLUMN IF NOT EXISTS excluded_at timestamptz,
 ADD COLUMN IF NOT EXISTS locale text NOT NULL DEFAULT 'id' CHECK(locale IN ('id','en')),
 ADD COLUMN IF NOT EXISTS program_slug text,
 ADD COLUMN IF NOT EXISTS price_mode text CHECK(price_mode IN ('CUSTOM_AMOUNT','FIXED_AMOUNT'));
ALTER TABLE donations DROP CONSTRAINT IF EXISTS donations_amount_check,
 DROP CONSTRAINT IF EXISTS donations_official_tier_check;
ALTER TABLE donations ADD CONSTRAINT donations_amount_check CHECK (
 CASE WHEN price_mode='CUSTOM_AMOUNT' THEN amount BETWEEN 1 AND 10000000
 ELSE amount BETWEEN 10000 AND 100000000 END);
ALTER TABLE donations ADD CONSTRAINT donations_official_tier_check CHECK (
 CASE WHEN price_mode='CUSTOM_AMOUNT' THEN
   COALESCE((source='PUBLIC' AND program_slug='persembahan-sukacita' AND contribution_tier='Persembahan Sukacita') OR
   (source='LIVE' AND program_slug='live' AND contribution_tier='Donasi Livestream'),false)
 ELSE source='PUBLIC' AND ((contribution_tier IS NULL AND price_mode IS NULL) OR
 (contribution_tier,amount) IN (('Pilar Iman',2000000),('Sahabat Pembangunan',1000000),('Tangan Kasih',750000),('Iman yang Membangun',500000),('Benih Berkat',250000),('Semangat Membangun',100000)))
 END IS TRUE);
ALTER TABLE donations DROP CONSTRAINT IF EXISTS donation_scope;
ALTER TABLE donations ADD CONSTRAINT donation_scope CHECK (
 (source='PUBLIC' AND donor_digest IS NULL AND NOT publish)
 OR (source='LIVE' AND event_id IS NOT NULL AND donor_digest IS NOT NULL AND donor_email IS NOT NULL
 AND stream_email_digest(donor_email)=donor_digest AND NOT is_demo AND NOT (anonymous AND publish)));
INSERT INTO site_settings(key,value) VALUES ('giving','{"custom":true,"live":false,"leaderboard":false,"appreciation":false,"min":1,"max":10000000,"seconds":6,"reminders":false,"reminderHours":[6,1]}'::jsonb) ON CONFLICT DO NOTHING;
CREATE INDEX IF NOT EXISTS donor_history ON donations(event_id,donor_digest,created_at DESC,id) WHERE source='LIVE';
CREATE INDEX IF NOT EXISTS live_gifts ON donations(event_id,verified_at DESC) WHERE source='LIVE' AND status='VERIFIED' AND publish AND NOT anonymous AND NOT moderated AND excluded_at IS NULL;
CREATE TABLE IF NOT EXISTS appreciation_events(
 seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, donation_id uuid UNIQUE NOT NULL REFERENCES donations(id) ON DELETE CASCADE,
 event_id uuid NOT NULL REFERENCES events(id), created_at timestamptz NOT NULL DEFAULT clock_timestamp());
CREATE INDEX IF NOT EXISTS feed_by_event ON appreciation_events(event_id,seq DESC);
CREATE OR REPLACE FUNCTION record_appreciation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.status='VERIFIED' AND OLD.status IS DISTINCT FROM NEW.status AND NEW.source='LIVE' AND NOT NEW.is_demo AND NEW.publish AND NOT NEW.anonymous AND NOT NEW.moderated AND NEW.excluded_at IS NULL THEN
   PERFORM pg_advisory_xact_lock(hashtext('feed:'||NEW.event_id::text));
   INSERT INTO appreciation_events(donation_id,event_id) VALUES(NEW.id,NEW.event_id) ON CONFLICT DO NOTHING;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS publish_gift ON donations;
CREATE TRIGGER publish_gift AFTER UPDATE OF status ON donations FOR EACH ROW EXECUTE FUNCTION record_appreciation();
-- Enforce deadlines after acquiring the parent lock, even if an upload waited.
CREATE OR REPLACE FUNCTION enforce_submission_window() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE deadline timestamptz; current_state text;
BEGIN
 IF NEW.status<>'SUBMITTED' THEN RETURN NEW; END IF;
 IF NEW.source_type='ORDER' THEN
  SELECT expires_at,status INTO deadline,current_state FROM orders WHERE id=NEW.source_id FOR UPDATE;
 ELSE
  SELECT expires_at,status INTO deadline,current_state FROM donations WHERE id=NEW.source_id FOR UPDATE;
 END IF;
 IF current_state IS NULL OR deadline<=clock_timestamp() OR current_state NOT IN ('PENDING','PAYMENT_REJECTED','REJECTED','PAYMENT_REVIEW') THEN RAISE EXCEPTION 'PAYMENT_UNAVAILABLE'; END IF;
 IF current_state IN ('PAYMENT_REJECTED','REJECTED') AND (SELECT count(*) FROM payment_submissions WHERE source_id=NEW.source_id AND source_type=NEW.source_type AND status='REJECTED')>=3 THEN RAISE EXCEPTION 'REVIEW_REQUIRED'; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_submission_window ON payment_submissions;
CREATE TRIGGER guard_submission_window BEFORE INSERT ON payment_submissions FOR EACH ROW EXECUTE FUNCTION enforce_submission_window();
COMMIT;
