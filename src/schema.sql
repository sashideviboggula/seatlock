-- Idempotent schema: safe to run on every boot.

CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text        NOT NULL,
  email         text        NOT NULL,
  password_hash text        NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_uq ON users (lower(email));

CREATE TABLE IF NOT EXISTS events (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text        NOT NULL CHECK (length(btrim(name)) > 0),
  capacity     integer     NOT NULL CHECK (capacity > 0),
  organiser_id uuid        NOT NULL REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- One row per hold. The same row becomes the booking when confirmed, so a seat
-- is never "moved" between tables (nothing to lose or double count).
--   held       -> counts against capacity only while expires_at > now()
--   confirmed  -> counts against capacity
--   cancelled / expired -> counts for nothing
CREATE TABLE IF NOT EXISTS reservations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id     uuid        NOT NULL REFERENCES events(id),
  user_id      uuid        NOT NULL REFERENCES users(id),
  seats        integer     NOT NULL CHECK (seats > 0),
  status       text        NOT NULL CHECK (status IN ('held','confirmed','cancelled','expired')),
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz,
  cancelled_at timestamptz
);
CREATE INDEX IF NOT EXISTS reservations_event_status_idx ON reservations (event_id, status);
CREATE INDEX IF NOT EXISTS reservations_user_idx ON reservations (user_id, created_at DESC);
-- Sweeper only looks at open holds, keep that scan tiny.
CREATE INDEX IF NOT EXISTS reservations_open_holds_idx ON reservations (expires_at) WHERE status = 'held';

-- Idempotency ledger for confirm. PRIMARY KEY (user_id, key) is the guarantee:
-- one key can only ever map to one result for one user.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id        uuid        NOT NULL REFERENCES users(id),
  key            text        NOT NULL,
  reservation_id uuid        NOT NULL REFERENCES reservations(id),
  response       jsonb       NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);
