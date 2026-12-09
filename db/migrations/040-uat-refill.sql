BEGIN;

-- Durable identities survive a request ending between a conditional upload and verification.
CREATE TABLE IF NOT EXISTS uat_refill_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid NOT NULL REFERENCES users(id),
  status text NOT NULL DEFAULT 'PREPARING' CHECK (status IN ('PREPARING','READY')),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CHECK ((status='READY') = (completed_at IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS uat_refill_one_preparing ON uat_refill_runs(status) WHERE status='PREPARING';

CREATE TABLE IF NOT EXISTS uat_refill_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES uat_refill_runs(id),
  class_id uuid NOT NULL REFERENCES ticket_classes(id),
  file_hash text CHECK (file_hash ~ '^[0-9a-f]{64}$'),
  verified_at timestamptz,
  lease_id uuid,
  lease_until timestamptz,
  CHECK (verified_at IS NULL OR file_hash IS NOT NULL),
  CHECK ((lease_id IS NULL) = (lease_until IS NULL))
);
CREATE INDEX IF NOT EXISTS uat_refill_pending ON uat_refill_items(run_id,id) WHERE verified_at IS NULL;

COMMIT;
