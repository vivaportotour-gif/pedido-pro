CREATE TABLE payment_notifications (
  id TEXT PRIMARY KEY,
  reference TEXT NOT NULL REFERENCES billing_pix(reference),
  resend_of TEXT UNIQUE REFERENCES payment_notifications(id),
  channel TEXT NOT NULL CHECK(channel IN ('email','whatsapp')),
  kind TEXT NOT NULL CHECK(kind IN ('welcome','renewal')),
  recipient TEXT NOT NULL,
  contractor TEXT NOT NULL,
  shop_name TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  access_until INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  delivery_uncertain INTEGER NOT NULL DEFAULT 0,
  first_attempt_at INTEGER,
  next_attempt_at INTEGER NOT NULL,
  lease_until INTEGER,
  provider_id TEXT,
  last_error TEXT,
  sent_at INTEGER,
  requested_by TEXT
);

CREATE UNIQUE INDEX payment_notification_once ON payment_notifications(reference,channel)
WHERE resend_of IS NULL;
CREATE INDEX payment_notifications_due ON payment_notifications(status,next_attempt_at,lease_until);
CREATE INDEX payment_notifications_history ON payment_notifications(created_at DESC,id);

DROP TRIGGER IF EXISTS billing_apply_approved_pix;
CREATE TRIGGER billing_apply_approved_pix
AFTER UPDATE OF status ON billing_pix
WHEN OLD.status = 'pending' AND NEW.status = 'approved'
  AND NEW.live = 1 AND NEW.provider_id IS NOT NULL AND NEW.approved_at IS NOT NULL
BEGIN
  UPDATE billing_subscriptions
    SET access_until = max(access_until, NEW.approved_at) + 2592000000,
        version = version + 1
    WHERE uid = NEW.uid;

  INSERT INTO payment_notifications(id,reference,channel,kind,recipient,contractor,shop_name,
    amount_cents,access_until,created_at,next_attempt_at)
  SELECT NEW.reference || ':email', NEW.reference, 'email',
    CASE WHEN EXISTS(SELECT 1 FROM billing_pix p
      WHERE p.uid=NEW.uid AND p.live=1 AND p.status='approved' AND p.reference!=NEW.reference)
      THEN 'renewal' ELSE 'welcome' END,
    NEW.payer_email,
    CASE WHEN lower(trim(p.email))=lower(trim(NEW.payer_email))
      THEN coalesce(nullif(trim(p.owner_name),''), 'Responsável pela loja')
      ELSE 'Responsável pela loja' END,
    s.name, NEW.amount_cents, s.access_until, NEW.approved_at, NEW.approved_at
  FROM billing_subscriptions s LEFT JOIN admin_shop_profiles p USING(uid)
  WHERE s.uid=NEW.uid ON CONFLICT DO NOTHING;
END;

CREATE TABLE menu_addresses (
  address TEXT PRIMARY KEY,
  shop_slug TEXT NOT NULL REFERENCES billing_subscriptions(slug),
  UNIQUE(shop_slug,address)
);

CREATE TABLE menu_current (
  shop_slug TEXT PRIMARY KEY REFERENCES billing_subscriptions(slug),
  address TEXT NOT NULL,
  FOREIGN KEY(shop_slug,address) REFERENCES menu_addresses(shop_slug,address)
);
