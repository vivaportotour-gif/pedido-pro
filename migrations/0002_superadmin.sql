CREATE TABLE IF NOT EXISTS admin_shop_profiles (
  uid TEXT PRIMARY KEY REFERENCES billing_subscriptions(uid),
  created_at INTEGER NOT NULL,
  owner_name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  archived_at INTEGER
);

INSERT OR IGNORE INTO admin_shop_profiles(uid, created_at)
SELECT uid, trial_until - 604800000 FROM billing_subscriptions;

CREATE TABLE IF NOT EXISTS admin_actions (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  uid TEXT,
  action TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '{}',
  at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed'
);

CREATE INDEX IF NOT EXISTS admin_actions_date ON admin_actions(at DESC, id);
CREATE INDEX IF NOT EXISTS admin_profiles_created ON admin_shop_profiles(created_at DESC, uid);
CREATE INDEX IF NOT EXISTS billing_paid_date ON billing_pix(approved_at) WHERE live = 1 AND status = 'approved';
