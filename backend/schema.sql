CREATE TABLE IF NOT EXISTS users (
  id text PRIMARY KEY,
  name text NOT NULL,
  email text NOT NULL,
  picture text NOT NULL
);
CREATE TABLE IF NOT EXISTS "session" (
  sid varchar PRIMARY KEY,
  sess json NOT NULL,
  expire timestamp NOT NULL
);
CREATE INDEX IF NOT EXISTS session_expiry ON "session"(expire);

-- One row per Ethereal identity across all users and all worker processes.
CREATE TABLE IF NOT EXISTS senders (
  id text PRIMARY KEY,
  address text NOT NULL UNIQUE,
  available_at timestamptz NOT NULL DEFAULT now(),
  window_at timestamptz NOT NULL DEFAULT now(),
  used integer NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS batches (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users,
  request_id uuid NOT NULL,
  fingerprint text NOT NULL,
  sender_id text NOT NULL REFERENCES senders,
  subject text NOT NULL,
  body text NOT NULL,
  start_at timestamptz NOT NULL,
  gap_ms integer NOT NULL CHECK (gap_ms > 0),
  hourly_limit integer NOT NULL CHECK (hourly_limit > 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  window_at timestamptz NOT NULL DEFAULT now(),
  used integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(owner_id,request_id)
);
CREATE INDEX IF NOT EXISTS batch_sender ON batches(sender_id);
CREATE TABLE IF NOT EXISTS deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id uuid NOT NULL REFERENCES batches,
  recipient text NOT NULL,
  ordinal integer NOT NULL,
  requested_at timestamptz NOT NULL,
  next_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'scheduled' CHECK
    (status IN ('scheduled','deferred','retrying','sending','sent','failed','uncertain')),
  attempts integer NOT NULL DEFAULT 0,
  started_at timestamptz,
  finished_at timestamptz,
  smtp_id text,
  detail text,
  starred boolean NOT NULL DEFAULT false,
  published_at timestamptz,
  UNIQUE(batch_id,recipient)
);
CREATE INDEX IF NOT EXISTS delivery_pending ON deliveries(next_at,id)
  WHERE status IN ('scheduled','deferred','retrying');
CREATE INDEX IF NOT EXISTS delivery_history ON deliveries(finished_at DESC,id);
CREATE INDEX IF NOT EXISTS delivery_publish ON deliveries(published_at) WHERE published_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS single_inflight ON deliveries(batch_id) WHERE status='sending';

CREATE INDEX IF NOT EXISTS delivery_order ON deliveries(batch_id,ordinal) WHERE status IN ('scheduled','deferred','retrying');
CREATE INDEX IF NOT EXISTS delivery_active ON deliveries(batch_id) WHERE status='sending';

-- Migrate existing pending work in place. ready_at retains the original
-- eligibility (or retry backoff) independently of projected queue times.
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS ready_at timestamptz;
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS claim_id uuid;
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS claim_until timestamptz;
-- Old projected rows may have been assigned slots in reverse arrival order.
-- A cumulative maximum restores upload order without advancing any due time.
WITH legacy AS (
  SELECT id,max(next_at) OVER (PARTITION BY batch_id ORDER BY ordinal) AS due
  FROM deliveries WHERE ready_at IS NULL AND status IN ('scheduled','deferred')
)
UPDATE deliveries d SET ready_at=l.due,next_at=l.due FROM legacy l WHERE d.id=l.id;
UPDATE deliveries SET ready_at=next_at WHERE ready_at IS NULL;
CREATE INDEX IF NOT EXISTS delivery_head ON deliveries(batch_id,ready_at,ordinal)
  WHERE status IN ('scheduled','deferred','retrying');
CREATE INDEX IF NOT EXISTS delivery_leases ON deliveries(claim_until) WHERE claim_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS batch_owner ON batches(owner_id,id);
CREATE INDEX IF NOT EXISTS delivery_folder ON deliveries(batch_id,next_at,id) WHERE finished_at IS NULL;
CREATE INDEX IF NOT EXISTS delivery_outcome ON deliveries(batch_id,finished_at DESC,id) WHERE finished_at IS NOT NULL;
