import { firebaseUser, firebaseAdmin, firestore, shopsOwnedBy } from './firebase-server.js';
import { superadminRoute } from './superadmin.js';
import { ensureMenuAddress, menuAvailability, saveMenuAddress } from './menu-addresses.js';
import { notificationHistory, queueResend } from './payment-notifications.js';
import { MONTHLY_PRICE, CHECKOUT_ORIGIN, subscriptionPlans, checkoutPreference, checkoutUrl } from './subscription-plans.js';

const DAY = 86400000;
export const ADMIN_UID = 'g3KzYyPrz4VA5NQWqb6I2l3Q60B2';
const SLUG = /^[a-z0-9-]{1,80}$/;
const PAYMENT_ID = /^[1-9]\d{0,23}$/;
const terminal = new Set(['cancelled', 'rejected', 'refunded', 'charged_back', 'expired']);

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const json = (data, status = 200) => Response.json(data, {
  status, headers: { 'Cache-Control': 'no-store' }
});
const query = (env, sql, ...args) => env.SUBSCRIPTIONS.prepare(sql).bind(...args);
const subscription = (env, uid) => query(env, 'SELECT * FROM billing_subscriptions WHERE uid = ?', uid).first();
const pix = (env, reference) => query(env, 'SELECT * FROM billing_pix WHERE reference = ?', reference).first();

export function subscriptionView(row, now = Date.now()) {
  const trial = row.plan === 'trial' && now < row.trial_until;
  return {
    uid: row.uid, slug: row.slug, name: row.name, priceCents: row.price_cents, plan: row.plan,
    trialUntil: row.trial_until, accessUntil: row.access_until,
    version: row.version, status: row.suspended ? 'suspended' : now >= row.access_until ? 'expired' : trial ? 'trial' : 'active',
    synced: row.version === row.synced_version
  };
}

async function initShop(env, shop) {
  const slug = shop?.name?.split('/').at(-1);
  const uid = shop?.fields?.ownerUid?.stringValue;
  const createdAt = Date.parse(shop?.createTime);
  if (!SLUG.test(slug || '') || !uid || !Number.isFinite(createdAt)) return null;
  const name = shop.fields.settings?.mapValue?.fields?.name?.stringValue || slug;
  const trialUntil = createdAt + 7 * DAY;
  await query(env, `INSERT INTO billing_subscriptions (uid, slug, name, trial_until, access_until, price_cents)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(uid) DO UPDATE SET name = excluded.name
    WHERE billing_subscriptions.slug = excluded.slug AND billing_subscriptions.name != excluded.name`,
  uid, slug, name, trialUntil, trialUntil, MONTHLY_PRICE).run();
  const row = await subscription(env, uid);
  if (row?.slug === slug) await query(env, 'INSERT OR IGNORE INTO admin_shop_profiles(uid,created_at) VALUES(?,?)',
    uid, createdAt).run();
  return row?.slug === slug ? row : null;
}

async function ownerSubscription(env, user, requestedSlug) {
  const uid = user.localId;
  const current = await subscription(env, uid);
  const owns = shop => shop?.fields?.ownerUid?.stringValue === uid;
  let shop;
  if (requestedSlug !== null) {
    if (!SLUG.test(requestedSlug)) throw new RequestError(400, 'Endereço da loja inválido.');
    shop = await firestore(env, 'shops/' + requestedSlug);
    if (!owns(shop)) throw new RequestError(403, 'Esta loja não está vinculada à conta conectada.');
  } else {
    if (current) shop = await firestore(env, 'shops/' + current.slug);
    if (!owns(shop)) {
      const profile = await firestore(env, 'owners/' + encodeURIComponent(uid));
      const slug = profile?.fields?.slug?.stringValue;
      if (SLUG.test(slug || '')) shop = await firestore(env, 'shops/' + slug);
    }
    if (!owns(shop)) {
      const matches = await shopsOwnedBy(env, uid);
      if (matches.length !== 1 || !owns(matches[0])) {
        throw new RequestError(404, 'Nenhuma loja vinculada a esta sessão. Entre com a conta do proprietário.');
      }
      [shop] = matches;
    }
  }
  const slug = shop.name?.split('/').at(-1);
  if (!SLUG.test(slug || '') || (requestedSlug !== null && slug !== requestedSlug)) {
    throw new RequestError(409, 'Não foi possível confirmar o endereço do estabelecimento.');
  }

  // Firestore confirms ownership. The D1 slug can locate a legacy subscription
  // without moving its UID or changing any existing payment reference.
  const row = (current?.slug === slug ? current
    : await query(env, 'SELECT * FROM billing_subscriptions WHERE slug=?', slug).first())
    || (!current && await initShop(env, shop));
  if (!row) throw new RequestError(409, 'Não foi possível vincular a assinatura à loja.');
  if (row.uid === uid && (user.email || user.displayName)) {
    let contractor = user.displayName || '';
    if (!current && !contractor) {
      const profile = await firestore(env, 'owners/' + encodeURIComponent(uid));
      if (profile?.fields?.slug?.stringValue === slug) contractor = profile.fields.contractor?.stringValue || '';
    }
    await query(env, `UPDATE admin_shop_profiles SET email=coalesce(nullif(email,''),?),
      owner_name=coalesce(nullif(owner_name,''),?) WHERE uid=?`, user.email || '', contractor.trim().slice(0, 100), uid).run();
  }
  return row;
}

// Read the mirror first, then D1. The Firestore precondition prevents a stale
// writer from overwriting a newer mirror after an overlapping update.
async function syncAccess(env, uid) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await subscription(env, uid);
    if (!current || current.version === current.synced_version) return;
    const path = 'billingAccess/' + current.slug;
    const mirror = await firestore(env, path);
    const row = await subscription(env, uid);
    const version = Number(mirror?.fields?.version?.integerValue || 0);
    if (version < row.version) {
      const condition = mirror
        ? new URLSearchParams({ 'currentDocument.updateTime': mirror.updateTime })
        : new URLSearchParams({ 'currentDocument.exists': 'false' });
      const shop = await firestore(env, 'shops/' + row.slug);
      const ownerUid = shop?.fields?.ownerUid?.stringValue;
      if (!ownerUid) throw new Error('Estabelecimento sem proprietário no Firestore');
      const written = await firestore(env, path, {
        method: 'PATCH', query: condition, fields: {
          ownerUid: { stringValue: ownerUid },
          accessUntil: { timestampValue: new Date(row.access_until).toISOString() },
          suspended: { booleanValue: Boolean(row.suspended) },
          version: { integerValue: String(row.version) }
        }
      });
      if (!written) continue;
    }
    await query(env, `UPDATE billing_subscriptions SET synced_version = max(synced_version, ?)
      WHERE uid = ?`, row.version, uid).run();
    if ((await subscription(env, uid)).version === row.version) return;
  }
  throw new Error('Sincronização concorrente');
}

function paymentMode(env) {
  if (!['test', 'live'].includes(env.BILLING_MODE) || !env.MP_ACCESS_TOKEN
      || !collectorFromConfig(env)) {
    throw new RequestError(503, 'Pagamento indisponível no momento.');
  }
  return Number(env.BILLING_MODE === 'live');
}

async function mercadoPagoRequest(env, path, options = {}) {
  const response = await fetch('https://api.mercadopago.com' + path, {
    ...options,
    headers: { Authorization: 'Bearer ' + env.MP_ACCESS_TOKEN, ...options.headers },
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw new RequestError(502, 'Não foi possível consultar o Mercado Pago.');
  return response.json();
}

function mercadoPago(env, path, options) {
  return mercadoPagoRequest(env, '/v1/payments' + path, options);
}

function paymentId(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === 'string' && PAYMENT_ID.test(value) ? value : null;
}

function collectorFromConfig(env) {
  const value = env.MP_COLLECTOR_ID;
  return paymentId(typeof value === 'string' ? value.trim() : value);
}

function brlCents(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const decimal = /^(\d{1,12})(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!decimal) return null;
  return Number(decimal[1]) * 100 + Number((decimal[2] || '').padEnd(2, '0'));
}

function paymentDifferences(row, payment, providerId, collectorId) {
  const cents = brlCents(payment?.transaction_amount);
  const fields = [
    ['id', payment?.id, paymentId(payment?.id), providerId, 'inteiro ou texto decimal'],
    ['external_reference', payment?.external_reference, payment?.external_reference, row.reference, 'string'],
    ['live_mode', payment?.live_mode, payment?.live_mode, Boolean(row.live), 'boolean'],
    row.method === 'card'
      ? ['payment_type_id', payment?.payment_type_id, payment?.payment_type_id, 'credit_card', 'string']
      : ['payment_method_id', payment?.payment_method_id, payment?.payment_method_id, 'pix', 'string'],
    ['currency_id', payment?.currency_id, payment?.currency_id, 'BRL', 'string'],
    ['collector_id', payment?.collector_id, paymentId(payment?.collector_id), collectorId, 'inteiro ou texto decimal'],
    ['transaction_amount', payment?.transaction_amount, cents, row.amount_cents, 'decimal BRL']
  ];
  const differences = fields.flatMap(([field, actual, normalized, expected, expectedType]) => {
    if (normalized === expected && normalized != null) return [];
    const receivedType = actual === null ? 'null' : Array.isArray(actual) ? 'array' : typeof actual;
    const diagnostic = { field, receivedType, expectedType,
      reason: actual == null ? 'absent' : normalized == null || (!['id','collector_id','transaction_amount'].includes(field)
        && receivedType !== expectedType) ? 'invalid_type_or_format' : 'different_value' };
    if (field === 'live_mode' && typeof actual === 'boolean') Object.assign(diagnostic, { expected, actual });
    if (field === 'currency_id') Object.assign(diagnostic, { expected,
      actual: ['BRL', 'ARS', 'CLP', 'COP', 'MXN', 'PEN', 'USD', 'UYU'].includes(actual) ? actual : 'unrecognized' });
    if (field === 'payment_method_id') Object.assign(diagnostic, { expected,
      actual: ['pix', 'account_money', 'bolbradesco', 'visa', 'master', 'amex', 'elo'].includes(actual) ? actual : 'unrecognized' });
    if (field === 'transaction_amount' && cents != null) Object.assign(diagnostic, { expectedCents: expected, actualCents: cents });
    return [diagnostic];
  });
  if (!paymentId(providerId) || (row.provider_id && row.provider_id !== providerId)) {
    differences.push({ field: 'id', reason: 'different_saved_id' });
  }
  return differences;
}

export function matchesPayment(row, payment, providerId, collectorId, onDifference) {
  const differences = paymentDifferences(row, payment, providerId, collectorId);
  if (differences.length) onDifference?.(differences);
  return differences.length === 0;
}

function logPaymentDifferences(stage, differences) {
  if (differences.length) console.warn('Pix: divergência na resposta do Mercado Pago', { stage, differences });
}

async function reconcile(env, payment, providerId, expectedReference) {
  const selected = expectedReference || (typeof payment?.external_reference === 'string' ? payment.external_reference : null);
  const row = (selected && await pix(env, selected))
    || (!expectedReference && await query(env, 'SELECT * FROM billing_pix WHERE provider_id = ?', providerId).first());
  if (!row || row.live !== Number(env.BILLING_MODE === 'live')) return false;
  if (!matchesPayment(row, payment, providerId, collectorFromConfig(env),
    differences => logPaymentDifferences('consultation', differences))) return false;
  const approvedAt = Date.parse(payment.date_approved);
  const refundedAmount = payment.transaction_amount_refunded;
  const refunded = Number.isFinite(refundedAmount) && refundedAmount > 0;
  const card = row.method === 'card';
  const createdAt = Date.parse(payment.date_created);
  const withinCheckout = !card || (Number.isFinite(createdAt)
    && createdAt >= row.created_at - 60000 && createdAt <= row.pix_expires + 60000);
  const validApprovalDate = Number.isFinite(approvedAt)
    && approvedAt >= row.created_at - 60000 && approvedAt <= Date.now() + 60000
    && (!card || approvedAt >= createdAt - 60000);
  const approved = payment.status === 'approved' && refundedAmount === 0 && validApprovalDate && withinCheckout;
  const status = approved ? (row.live ? 'approved' : 'test_approved')
    : terminal.has(payment.status) ? payment.status : refunded ? 'refunded' : 'pending';
  if (payment.status === 'approved' && !approved && !refunded) {
    console.warn('Pix: aprovação sem condição de renovação', {
      refundConfirmedZero: refundedAmount === 0,
      approvalDateValid: validApprovalDate, withinCheckout
    });
  }
  if (card) {
    // A declined attempt must not bind a preference to a payment ID or block another attempt.
    if (!approved) return true;
    const result = await query(env, `UPDATE billing_pix SET provider_id=?, status=?, approved_at=?
      WHERE reference=? AND method='card' AND status IN ('pending','expired') AND provider_id IS NULL`,
    providerId, status, approvedAt, row.reference).run();
    if (row.live && (result.meta.changes || row.provider_id === providerId)) await syncAccess(env, row.uid);
    return true;
  }
  const qr = payment.point_of_interaction?.transaction_data;
  const code = typeof qr?.qr_code === 'string' && qr.qr_code.trim() ? qr.qr_code.trim() : null;
  const image = typeof qr?.qr_code_base64 === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(qr.qr_code_base64)
    ? qr.qr_code_base64 : null;
  if (payment.status === 'pending' && (!code || !image)) {
    console.info('Pix: apresentação da cobrança consultada', { copyCodeAvailable: Boolean(code), imageAvailable: Boolean(image) });
  }
  await query(env, `UPDATE billing_pix SET provider_id = ?, status = ?, approved_at = ?,
    qr_code = coalesce(?, qr_code), qr_base64 = coalesce(?, qr_base64)
    WHERE reference = ? AND status = 'pending' AND (provider_id IS NULL OR provider_id = ?)`,
  providerId, status, approved ? approvedAt : null, code, image,
  row.reference, providerId).run();
  if (approved && row.live) await syncAccess(env, row.uid);
  return true;
}

async function verifyPayment(env, id, expectedReference) {
  const payment = await mercadoPago(env, '/' + id);
  const verified = await reconcile(env, payment, id, expectedReference);
  if (expectedReference && !verified) {
    throw new RequestError(502, 'O pagamento consultado no Mercado Pago não corresponde à cobrança. Nenhuma nova cobrança foi emitida.');
  }
}

async function locatePendingPayment(env, row) {
  if (row.provider_id) {
    const id = paymentId(row.provider_id);
    return id ? { status: 'found', id } : { status: 'invalid_id' };
  }
  const search = new URLSearchParams({ external_reference: row.reference, limit: '2' });
  const result = await mercadoPago(env, '/search?' + search);
  if (!Array.isArray(result?.results)) return { status: 'invalid_search' };
  const total = Number(result.paging?.total ?? result.results.length);
  if (result.results.length === 0 && total === 0) return { status: 'not_found' };
  const id = paymentId(result.results[0]?.id);
  if (result.results.length !== 1 || total !== 1 || !id) {
    return { status: 'ambiguous', resultCount: result.results.length, idAvailable: Boolean(id) };
  }
  return { status: 'found', id };
}

async function recoverPayment(env, row) {
  const match = await locatePendingPayment(env, row);
  if (match.status === 'not_found') return false;
  if (match.status === 'invalid_search') {
    throw new RequestError(502, 'Não foi possível confirmar se já existe um Pix para esta cobrança.');
  }
  if (match.status !== 'found') {
    console.warn('Pix: recuperação sem resultado único', {
      resultCount: match.resultCount ?? 0, idAvailable: match.idAvailable ?? false
    });
    throw new RequestError(502, 'Não foi possível identificar um único Pix para esta cobrança.');
  }
  await verifyPayment(env, match.id, row.reference);
  return true;
}

async function inspectPendingCollector(env, row) {
  if (!row) return { status: 'no_pending', collectorId: null };
  try {
    const match = await locatePendingPayment(env, row);
    if (match.status !== 'found') return { status: match.status, collectorId: null };
    // Read directly so diagnostics never reconcile, publish a QR, or renew access.
    const payment = await mercadoPago(env, '/' + match.id);
    if (paymentId(payment?.id) !== match.id || payment?.external_reference !== row.reference) {
      return { status: 'unverified_reference', collectorId: null };
    }
    const collectorId = paymentId(payment.collector_id);
    return { status: collectorId ? 'found' : 'invalid_collector', collectorId };
  } catch {
    return { status: 'unavailable', collectorId: null };
  }
}

async function pixDiagnostic(env, uid) {
  if (!uid || !/^[A-Za-z0-9_-]{1,128}$/.test(uid)) throw new RequestError(400, 'Estabelecimento inválido.');
  if (!await subscription(env, uid)) throw new RequestError(404, 'Estabelecimento não encontrado.');
  if (!env.MP_ACCESS_TOKEN) throw new RequestError(503, 'Token do Mercado Pago indisponível no Worker.');
  const live = Number(env.BILLING_MODE === 'live');
  const pending = await query(env, `SELECT reference, provider_id, live FROM billing_pix
    WHERE uid = ? AND status = 'pending' AND method='pix' ORDER BY (live = ?) DESC, created_at DESC LIMIT 1`, uid, live).first();
  const [accountId, payment] = await Promise.all([
    mercadoPagoRequest(env, '/users/me').then(account => paymentId(account?.id)).catch(() => null),
    inspectPendingCollector(env, pending)
  ]);
  const configuredId = collectorFromConfig(env);
  const sameId = (first, second) => first && second ? first === second : null;
  return {
    accountId,
    configuredId,
    pending: { ...payment, mode: pending ? (pending.live ? 'live' : 'test') : null },
    accountMatchesConfiguration: sameId(accountId, configuredId),
    paymentMatchesConfiguration: sameId(payment.collectorId, configuredId),
    belongsToAnotherAccount: accountId && payment.collectorId ? accountId !== payment.collectorId : null
  };
}

async function issuePayment(env, user, row, plan, method, requestOrigin) {
  const live = paymentMode(env);
  if (row.suspended) throw new RequestError(409, 'A assinatura está suspensa.');
  if (!user.email) throw new RequestError(409, 'A conta precisa de um e-mail para pagar.');
  const now = Date.now();
  const checkoutOrigin = live ? CHECKOUT_ORIGIN : requestOrigin;
  if (method === 'card' && !checkoutOrigin.startsWith('https://')) {
    throw new RequestError(400, 'O Checkout Pro exige um endereço HTTPS para o retorno.');
  }
  const selected = subscriptionPlans[plan];
  // Both payment methods share the existing one-pending-per-store constraint.
  const inserted = await query(env, `INSERT INTO billing_pix
    (reference, uid, amount_cents, live, created_at, pix_expires, payer_email, plan, method, duration_days)
    SELECT ?, uid, CASE WHEN ?='monthly' THEN price_cents ELSE ? END, ?, ?, ?, ?, ?, ?, ?
    FROM billing_subscriptions WHERE uid=? AND access_until=? AND suspended=0 ON CONFLICT DO NOTHING`,
  crypto.randomUUID(), plan, selected.amountCents, live, now, now + 3600000, user.email,
  plan, method, selected.days, row.uid, row.access_until).run();
  const intent = await query(env, "SELECT * FROM billing_pix WHERE uid = ? AND live = ? AND status = 'pending'",
    row.uid, live).first();
  if (!intent) return;
  if (!inserted.meta.changes && (intent.method !== method || intent.plan !== plan)) {
    await recoverSubscriptionPayment(env, intent);
    return;
  }
  if (intent.method === 'card') {
    if (inserted.meta.changes) await createCardCheckout(env, intent, checkoutOrigin);
    else await recoverSubscriptionPayment(env, intent);
    return;
  }
  if ((!inserted.meta.changes || intent.provider_id) && await recoverPayment(env, intent)) return;
  if (intent.pix_expires - now <= 1800000) return;
  await createProviderPix(env, intent);
}

async function createCardCheckout(env, row, origin) {
  // Only the caller that inserts the intent can create its preference. A lost
  // response never creates a second preference; webhook recovery uses reference.
  let preference = await mercadoPagoRequest(env, '/checkout/preferences', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Idempotency-Key': row.reference },
    body: JSON.stringify(checkoutPreference(row, origin))
  });
  const id = preference?.id;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9-]{1,120}$/.test(id)) {
    throw new RequestError(502, 'Não foi possível confirmar o link do Checkout Pro.');
  }
  let url = checkoutUrl(row.live ? preference.init_point : preference.sandbox_init_point);
  if (!url || preference.external_reference !== row.reference) {
    preference = await mercadoPagoRequest(env, '/checkout/preferences/' + id);
    url = checkoutUrl(row.live ? preference?.init_point : preference?.sandbox_init_point);
  }
  if (!url || preference?.id !== id || preference.external_reference !== row.reference
    || new URL(url).searchParams.get('pref_id') !== id) {
    throw new RequestError(502, 'Não foi possível confirmar o link do Checkout Pro.');
  }
  await query(env, "UPDATE billing_pix SET checkout_id=?, checkout_url=? WHERE reference=? AND status='pending'",
    id, url, row.reference).run();
}

async function recoverSubscriptionPayment(env, row) {
  if (row.method !== 'card') return recoverPayment(env, row);
  const search = new URLSearchParams({ external_reference: row.reference, status: 'approved', limit: '2' });
  const result = await mercadoPago(env, '/search?' + search);
  if (!Array.isArray(result?.results)) throw new RequestError(502, 'Não foi possível verificar o cartão no Mercado Pago.');
  // Search results only identify a candidate; the payment lookup is authoritative.
  if (result.results.length === 1 && Number(result.paging?.total ?? 1) === 1) {
    const id = paymentId(result.results[0]?.id);
    if (id) await verifyPayment(env, id, row.reference);
  } else if (result.results.length === 0 && Number(result.paging?.total ?? 0) === 0 && Date.now() >= row.pix_expires) {
    await query(env, "UPDATE billing_pix SET status='expired' WHERE reference=? AND status='pending'", row.reference).run();
  }
}

async function createProviderPix(env, intent) {
  const payment = await mercadoPago(env, '', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Idempotency-Key': intent.reference },
    body: JSON.stringify({
      external_reference: intent.reference,
      description: 'PedidoPro - assinatura de ' + intent.duration_days + ' dias',
      transaction_amount: intent.amount_cents / 100,
      payment_method_id: 'pix',
      payer: { email: intent.payer_email },
      date_of_expiration: new Date(intent.pix_expires).toISOString().replace('Z', '+00:00')
    })
  });
  const id = paymentId(payment?.id);
  matchesPayment(intent, payment, id, collectorFromConfig(env),
    differences => logPaymentDifferences('creation', differences));
  // A creation response is only an ID hint. Do not persist it or return a QR before a matching GET.
  if (id) {
    await verifyPayment(env, id, intent.reference);
    return;
  }
  if (!await recoverPayment(env, intent)) {
    throw new RequestError(502, 'O Mercado Pago não informou o ID do Pix. Consulte novamente para recuperar a cobrança.');
  }
}

function paymentView(row) {
  return {
    reference: row.reference, amountCents: row.amount_cents, status: row.status,
    live: Boolean(row.live), createdAt: row.created_at, approvedAt: row.approved_at,
    pixExpires: row.pix_expires, plan: row.plan, durationDays: row.duration_days, method: row.method
  };
}

async function ownerView(env, uid, offset = 0) {
  const { results } = await query(env, `SELECT * FROM billing_pix WHERE uid = ?
    ORDER BY created_at DESC, reference LIMIT 21 OFFSET ?`, uid, offset).all();
  const pending = env.BILLING_MODE && await query(env, `SELECT * FROM billing_pix
    WHERE uid = ? AND live = ? AND status = 'pending'`, uid, Number(env.BILLING_MODE === 'live')).first();
  return {
    subscription: subscriptionView(await subscription(env, uid)),
    payments: results.slice(0, 20).map(paymentView),
    more: results.length > 20,
    mode: env.BILLING_MODE || null,
    plans: subscriptionPlans,
    pending: pending ? { ...paymentView(pending), code: pending.qr_code, qr: pending.qr_base64,
      checkoutUrl: pending.pix_expires > Date.now() ? checkoutUrl(pending.checkout_url) : null } : null
  };
}

async function webhook(env, request, url) {
  const id = url.searchParams.get('data.id');
  const requestId = request.headers.get('x-request-id');
  const parts = Object.fromEntries((request.headers.get('x-signature') || '').split(',')
    .map(part => part.trim().split('=')));
  if (!env.MP_WEBHOOK_SECRET || !PAYMENT_ID.test(id || '') || !requestId
      || !/^\d{1,16}$/.test(parts.ts || '') || !/^[a-f0-9]{64}$/i.test(parts.v1 || '')) {
    throw new RequestError(401, 'Notificação inválida.');
  }
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(env.MP_WEBHOOK_SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const signature = Uint8Array.from(parts.v1.match(/../g), hex => parseInt(hex, 16));
  const manifest = 'id:' + id + ';request-id:' + requestId + ';ts:' + parts.ts + ';';
  if (!await crypto.subtle.verify('HMAC', key, signature, encoder.encode(manifest))) {
    throw new RequestError(401, 'Notificação inválida.');
  }
  paymentMode(env);
  await verifyPayment(env, id);
  return json({ ok: true });
}

const pageSize = 20;
function offsetFrom(url) {
  const val = Number(url.searchParams.get('offset') || 0);
  if (!Number.isSafeInteger(val) || val < 0) throw new RequestError(400, 'Página inválida.');
  return val;
}

function monthBounds(value) {
  const current = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit'
  }).formatToParts(new Date());
  const month = value || current.find(p => p.type === 'year').value + '-' + current.find(p => p.type === 'month').value;
  if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(month)) throw new RequestError(400, 'Mês inválido.');
  const [year, number] = month.split('-').map(Number);
  return { month, start: Date.UTC(year, number - 1, 1, 3), end: Date.UTC(year, number, 1, 3) };
}

async function backfill(env, cursor, contacts = false) {
  const params = new URLSearchParams({ pageSize: '8' });
  if (cursor) params.set('pageToken', cursor);
  const page = await firestore(env, 'shops', { query: params });
  const result = { imported: 0, skipped: [], cursor: page?.nextPageToken || null };
  const uids = [];
  for (const shop of page?.documents || []) {
    const row = await initShop(env, shop);
    if (!row) {
      result.skipped.push(shop.name.split('/').at(-1));
      continue;
    }
    await syncAccess(env, row.uid);
    result.imported++;
    uids.push(row.uid);
  }
  if (contacts && uids.length) {
    const accounts = await firebaseAdmin(env, 'lookup', { localId: uids });
    if (accounts.error) throw new Error('Consulta de proprietários indisponível');
    for (const account of accounts.users || []) {
      if (!uids.includes(account.localId)) continue;
      await query(env, `UPDATE admin_shop_profiles SET email=coalesce(nullif(email,''),?),
        owner_name=coalesce(nullif(owner_name,''),?) WHERE uid=?`,
      account.email || '', account.displayName || '', account.localId).run();
    }
  }
  return result;
}

async function menuAddressRoute(env, request, url, row) {
  const candidate = url.searchParams.get('candidate');
  if (request.method === 'GET') {
    if (candidate === null) return json({ address: await ensureMenuAddress(env, row) });
    if (candidate.length > 300) throw new RequestError(400, 'Endereço muito longo.');
    return json(await menuAvailability(env, row.slug, candidate));
  }
  if (request.method === 'POST') {
    const { address } = await body(request);
    if (typeof address !== 'string' || address.length > 300) throw new RequestError(400, 'Endereço inválido.');
    const proposed = await menuAvailability(env, row.slug, address);
    if (!proposed.address) throw new RequestError(400, 'Informe um endereço com letras ou números.');
    const saved = proposed.available && await saveMenuAddress(env, row.slug, proposed.address);
    if (!saved) throw new RequestError(409, 'Este endereço já está reservado para outra loja.');
    return json({ address: saved });
  }
  throw new RequestError(405, 'Método indisponível.');
}

async function adminRoute(env, request, url, user) {
  const path = url.pathname;
  if (path === '/api/billing/admin/menu-address') {
    const uid = url.searchParams.get('uid');
    if (!uid || uid.length > 128) throw new RequestError(400, 'Loja inválida.');
    const row = await subscription(env, uid);
    if (!row) throw new RequestError(404, 'Estabelecimento não encontrado.');
    return await menuAddressRoute(env, request, url, row);
  }
  if (path === '/api/billing/admin/notifications' && request.method === 'GET') {
    return json(await notificationHistory(env, offsetFrom(url)));
  }
  if (path === '/api/billing/admin/notifications/resend' && request.method === 'POST') {
    const { id } = await body(request);
    if (typeof id !== 'string' || !id || id.length > 160) throw new RequestError(400, 'Notificação inválida.');
    if (!await queueResend(env, id, user.localId)) {
      throw new RequestError(409, 'Reenvio indisponível ou já registrado.');
    }
    return json({ queued: true }, 202);
  }
  if (request.method === 'GET' && path === '/api/billing/admin/pix-diagnostic') {
    return json(await pixDiagnostic(env, url.searchParams.get('uid')));
  }
  if (request.method === 'GET' && path === '/api/billing/admin/payments') {
    const { month, start, end } = monthBounds(url.searchParams.get('month'));
    const uid = url.searchParams.get('uid') || null;
    const scope = ' AND (? IS NULL OR billing_pix.uid = ?)';
    const total = await query(env, `SELECT coalesce(sum(amount_cents), 0) AS cents, count(*) AS count
      FROM billing_pix WHERE live = 1 AND status = 'approved' AND approved_at >= ? AND approved_at < ?` + scope,
    start, end, uid, uid).first();
    const { results } = await query(env, `SELECT billing_pix.*, billing_subscriptions.name
      FROM billing_pix JOIN billing_subscriptions USING (uid)
      WHERE coalesce(approved_at, created_at) >= ? AND coalesce(approved_at, created_at) < ?`
      + scope + ' ORDER BY coalesce(approved_at, created_at) DESC, reference LIMIT ? OFFSET ?',
    start, end, uid, uid, pageSize + 1, offsetFrom(url)).all();
    return json({ month, total, payments: results.slice(0, pageSize).map(row => ({ ...paymentView(row), name: row.name })),
      more: results.length > pageSize });
  }
  const result = await superadminRoute({ env, request, url, user, query, json, body,
    fail: (status, message) => { throw new RequestError(status, message); },
    subscriptionView, syncAccess, monthBounds, offsetFrom, backfill, paymentView });
  if (result) return result;
  throw new RequestError(404, 'Endpoint indisponível.');
}

async function body(request) {
  const data = await request.json().catch(() => null);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new RequestError(400, 'Dados inválidos.');
  return data;
}

export async function billingRequest(request, env, url) {
  try {
    const path = url.pathname;
    if (path === '/api/billing/webhook' && request.method === 'POST') return await webhook(env, request, url);
    const orderMatch = path.match(/^\/api\/billing\/order-access\/([a-z0-9-]{1,80})$/);
    if (orderMatch && request.method === 'GET') {
      if (env.BILLING_ORDER_GATE === 'off') {
        const store = await query(env, 'SELECT suspended FROM billing_subscriptions WHERE slug=?', orderMatch[1]).first();
        return json({ allowed: store?.suspended !== 1 });
      }
      const access = await query(env, `SELECT 1 AS allowed FROM billing_subscriptions
        WHERE slug = ? AND suspended = 0 AND access_until > ?`, orderMatch[1], Date.now()).first();
      return json({ allowed: Boolean(access) });
    }
    const user = await firebaseUser(request);
    if (!user) throw new RequestError(401, 'Entre com sua conta para continuar.');
    if (path.startsWith('/api/billing/admin/')) {
      if (user.localId !== ADMIN_UID) throw new RequestError(403, 'Acesso exclusivo do superadministrador.');
      return await adminRoute(env, request, url, user);
    }
    if (path === '/api/billing/menu-address') {
      const row = await ownerSubscription(env, user, url.searchParams.get('shop'));
      return await menuAddressRoute(env, request, url, row);
    }
    if (path === '/api/billing/subscription' && request.method === 'GET') {
      const row = await ownerSubscription(env, user, url.searchParams.get('shop'));
      await syncAccess(env, row.uid);
      return json(await ownerView(env, row.uid, offsetFrom(url)));
    }
    if (['/api/billing/pix/consult', '/api/billing/payment/consult'].includes(path) && request.method === 'POST') {
      const row = await ownerSubscription(env, user, url.searchParams.get('shop'));
      const { reference } = await body(request);
      if (typeof reference !== 'string' || reference.length === 0 || reference.length > 128) {
        throw new RequestError(400, 'Referência do Pix inválida.');
      }
      const pending = await query(env, `SELECT * FROM billing_pix
        WHERE reference=? AND uid=? AND live=? AND status='pending'`,
      reference, row.uid, Number(env.BILLING_MODE === 'live')).first();
      if (pending) {
        paymentMode(env);
        await recoverSubscriptionPayment(env, pending);
      }
      return json(await ownerView(env, row.uid));
    }
    if (['/api/billing/pix', '/api/billing/payment'].includes(path) && request.method === 'POST') {
      const row = await ownerSubscription(env, user, url.searchParams.get('shop'));
      const { accessUntil, plan = 'monthly', method = 'pix' } = await body(request);
      if (!['monthly', 'annual'].includes(plan) || !['pix', 'card'].includes(method)
        || (path.endsWith('/pix') && method !== 'pix')) throw new RequestError(400, 'Plano ou forma de pagamento inválida.');
      if (accessUntil !== row.access_until) throw new RequestError(409, 'Assinatura alterada. Atualize a página.');
      await issuePayment(env, user, row, plan, method, url.origin);
      return json(await ownerView(env, row.uid));
    }
    throw new RequestError(404, 'Endpoint indisponível.');
  } catch (error) {
    if (error instanceof RequestError) return json({ error: error.message }, error.status);
    console.error('Falha na operação de assinatura:', error.name);
    return json({ error: 'Serviço de assinatura temporariamente indisponível.' }, 503);
  }
}

export async function billingScheduled(env) {
  const dirty = await query(env, `SELECT uid FROM billing_subscriptions
    WHERE version > synced_version ORDER BY uid LIMIT 6`).all();
  const mirror = await Promise.allSettled(dirty.results.map(row => syncAccess(env, row.uid)));
  if (mirror.some(result => result.status === 'rejected')) console.error('Falha ao sincronizar acessos do Firestore.');
  if (!env.MP_ACCESS_TOKEN || !['test', 'live'].includes(env.BILLING_MODE) || !env.MP_COLLECTOR_ID) return;
  const { results } = await query(env, `SELECT * FROM billing_pix WHERE status = 'pending' AND live = ?
    ORDER BY checked_at, created_at LIMIT 8`, Number(env.BILLING_MODE === 'live')).all();
  for (let start = 0; start < results.length; start += 5) {
    await Promise.all(results.slice(start, start + 5).map(async row => {
      try {
        await recoverSubscriptionPayment(env, row);
      } catch {
        console.error('Falha ao conferir pagamento pendente.');
      } finally {
        await query(env, 'UPDATE billing_pix SET checked_at = ? WHERE reference = ?', Date.now(), row.reference).run();
      }
    }));
  }
}
