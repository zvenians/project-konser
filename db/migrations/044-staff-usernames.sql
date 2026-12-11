ALTER TABLE users ADD COLUMN IF NOT EXISTS username text;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='users'::regclass AND conname='users_staff_username_check') THEN
    ALTER TABLE users ADD CONSTRAINT users_staff_username_check CHECK (
      username IS NULL OR (
        username ~ '^[a-z][a-z0-9._-]{2,31}$'
        AND role IN ('ADMIN','FINANCE','CHECK_IN','STREAM_OPERATOR')
      )
    );
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS users_username_unique ON users(username) WHERE username IS NOT NULL;
