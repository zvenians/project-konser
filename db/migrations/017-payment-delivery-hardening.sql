BEGIN;

ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_url text;

-- Some databases recorded 016 while the original 002 event ledger still
-- occupied this name. Preserve those rows before installing the new ledger.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='payment_events' AND column_name='event_id')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='payment_events' AND column_name='provider_event_id') THEN
    ALTER TABLE payment_events RENAME TO legacy_payment_events;
    CREATE TABLE payment_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      provider text NOT NULL,
      provider_event_id text NOT NULL,
      order_id uuid NOT NULL REFERENCES orders(id),
      amount bigint NOT NULL,
      status text NOT NULL,
      payload_hash text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  END IF;
END $$;

ALTER TABLE payment_events DROP CONSTRAINT IF EXISTS payment_events_provider_provider_event_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS payment_events_transition_unique
  ON payment_events(provider,provider_event_id,status,payload_hash);

CREATE TABLE IF NOT EXISTS ticket_download_tokens (
  token_hash text PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  ticket_id uuid REFERENCES ticket_inventory(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ticket_download_tokens_order_idx ON ticket_download_tokens(order_id,expires_at);

CREATE TABLE IF NOT EXISTS claim_rate_limits (
  key_hash text PRIMARY KEY,
  attempts integer NOT NULL DEFAULT 0,
  window_started_at timestamptz NOT NULL DEFAULT now(),
  blocked_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE stream_viewer_sessions ADD COLUMN IF NOT EXISTS claim_session_id uuid REFERENCES claim_sessions(id) ON DELETE SET NULL;
ALTER TABLE claim_sessions ADD COLUMN IF NOT EXISTS revoked_at timestamptz;

COMMIT;
