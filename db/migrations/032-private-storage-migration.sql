-- Additive ledger only. Apply through the guarded migration script after backup.
CREATE TABLE IF NOT EXISTS private_storage_migration_batches (
  id uuid PRIMARY KEY,
  status text NOT NULL CHECK (status IN ('APPLIED','ROLLED_BACK')),
  manifest_sha256 text NOT NULL,
  summary_sha256 text NOT NULL,
  inventory_sha256 text NOT NULL,
  backup_sha256 text NOT NULL,
  restore_evidence_sha256 text NOT NULL,
  r2_destination text NOT NULL,
  object_count integer NOT NULL CHECK (object_count>=985),
  applied_at timestamptz NOT NULL DEFAULT now(),
  rolled_back_at timestamptz
);
CREATE TABLE IF NOT EXISTS private_storage_migration_objects (
  batch_id uuid NOT NULL REFERENCES private_storage_migration_batches(id),
  reference text NOT NULL CHECK (reference LIKE 'r2:%'),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  bytes bigint NOT NULL CHECK (bytes>0),
  verified_at timestamptz NOT NULL,
  PRIMARY KEY(batch_id,reference)
);
CREATE TABLE IF NOT EXISTS private_storage_migration_refs (
  batch_id uuid NOT NULL REFERENCES private_storage_migration_batches(id),
  table_name text NOT NULL,
  row_id text NOT NULL,
  column_name text NOT NULL,
  original_value jsonb NOT NULL,
  replacement_value jsonb NOT NULL,
  PRIMARY KEY(batch_id,table_name,row_id,column_name)
);
CREATE INDEX IF NOT EXISTS private_storage_migration_refs_row_idx
  ON private_storage_migration_refs(table_name,row_id);
