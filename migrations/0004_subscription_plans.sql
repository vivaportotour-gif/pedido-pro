ALTER TABLE billing_subscriptions ADD COLUMN plan TEXT NOT NULL DEFAULT 'trial'
  CHECK(plan IN ('trial','monthly','annual'));
ALTER TABLE billing_pix ADD COLUMN plan TEXT NOT NULL DEFAULT 'monthly' CHECK(plan IN ('monthly','annual'));
ALTER TABLE billing_pix ADD COLUMN duration_days INTEGER NOT NULL DEFAULT 30 CHECK(duration_days IN (30,365));
ALTER TABLE billing_pix ADD COLUMN method TEXT NOT NULL DEFAULT 'pix' CHECK(method IN ('pix','card'));
ALTER TABLE billing_pix ADD COLUMN checkout_id TEXT;
ALTER TABLE billing_pix ADD COLUMN checkout_url TEXT;

UPDATE billing_subscriptions SET price_cents=2990
WHERE price_cents=3990 AND NOT EXISTS
  (SELECT 1 FROM admin_actions a WHERE a.uid=billing_subscriptions.uid AND a.action='price' AND a.status='completed');
UPDATE billing_subscriptions SET plan='monthly'
WHERE EXISTS (SELECT 1 FROM billing_pix p WHERE p.uid=billing_subscriptions.uid AND p.live=1 AND p.status='approved');

DROP TRIGGER IF EXISTS billing_apply_approved_pix;
CREATE TRIGGER billing_apply_approved_pix
AFTER UPDATE OF status ON billing_pix
WHEN (OLD.status = 'pending' OR (OLD.status='expired' AND NEW.method='card'))
  AND NEW.status = 'approved'
  AND NEW.live = 1 AND NEW.provider_id IS NOT NULL AND NEW.approved_at IS NOT NULL
  AND ((NEW.plan='monthly' AND NEW.duration_days=30) OR (NEW.plan='annual' AND NEW.duration_days=365))
BEGIN
  UPDATE billing_subscriptions
    SET access_until = max(access_until, NEW.approved_at) + NEW.duration_days * 86400000,
        plan = NEW.plan,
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
