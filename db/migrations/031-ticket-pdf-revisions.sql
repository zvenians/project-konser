CREATE TABLE IF NOT EXISTS ticket_pdf_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id uuid NOT NULL,
  ticket_id uuid NOT NULL REFERENCES ticket_inventory(id),
  previous_file_key text NOT NULL,
  previous_file_hash text NOT NULL,
  previous_name text,
  replacement_file_key text NOT NULL,
  replacement_file_hash text NOT NULL,
  replacement_name text NOT NULL,
  actor_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(batch_id,ticket_id)
);
CREATE INDEX IF NOT EXISTS ticket_pdf_revisions_ticket_idx ON ticket_pdf_revisions(ticket_id,created_at);
