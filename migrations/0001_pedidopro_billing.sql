CREATE TABLE IF NOT EXISTS billing_subscriptions (
  uid TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  price_cents INTEGER NOT NULL DEFAULT 3990 CHECK (price_cents > 0),
  trial_until INTEGER NOT NULL,
  access_until INTEGER NOT NULL,
  suspended INTEGER NOT NULL DEFAULT 0 CHECK (suspended IN (0, 1)),
  version INTEGER NOT NULL DEFAULT 1,
  synced_version INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS billing_pix (
  reference TEXT PRIMARY KEY,
  uid TEXT NOT NULL REFERENCES billing_subscriptions(uid),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  live INTEGER NOT NULL CHECK (live IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'pending',
  provider_id TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  approved_at INTEGER,
  checked_at INTEGER NOT NULL DEFAULT 0,
  payer_email TEXT NOT NULL,
  qr_code TEXT,
  qr_base64 TEXT,
  pix_expires INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS billing_one_pending_pix
ON billing_pix(uid, live) WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS billing_pix_history ON billing_pix(uid, created_at DESC);

CREATE TRIGGER IF NOT EXISTS billing_apply_approved_pix
AFTER UPDATE OF status ON billing_pix
WHEN OLD.status = 'pending' AND NEW.status = 'approved'
  AND NEW.live = 1 AND NEW.provider_id IS NOT NULL AND NEW.approved_at IS NOT NULL
BEGIN
  UPDATE billing_subscriptions
    SET access_until = max(access_until, NEW.approved_at) + 2592000000,
        version = version + 1
    WHERE uid = NEW.uid;
END;
