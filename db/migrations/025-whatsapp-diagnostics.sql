ALTER TABLE delivery_diagnostics ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT 'EMAIL'
  CHECK (channel IN ('EMAIL','WHATSAPP'));
