BEGIN;

-- Adding the default backfills existing records from migration time, not purchase time.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS guest_access_expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 days');
ALTER TABLE orders ADD COLUMN IF NOT EXISTS guest_access_revoked_at timestamptz;
ALTER TABLE donations ADD COLUMN IF NOT EXISTS guest_access_expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 days');
ALTER TABLE donations ADD COLUMN IF NOT EXISTS guest_access_revoked_at timestamptz;

COMMIT;
