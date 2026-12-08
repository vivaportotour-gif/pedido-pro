import { firebaseUser, firestore } from './firebase-server.js';

const DAY = 86400000;
const ADMIN_UID = 'g3KzYyPrz4VA5NQWqb6I2l3Q60B2';
const SLUG = /^[a-z0-9-]{1,80}$/;
const PAYMENT_ID = /^\d{1,24}$/;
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
  const trial = now < row.trial_until;
  return {
    uid: row.uid, slug: row.slug, name: row.name, priceCents: row.price_cents,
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
  await query(env, `INSERT INTO billing_subscriptions (uid, slug, name, trial_until, access_until)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(uid) DO UPDATE SET name = excluded.name
    WHERE billing_subscriptions.slug = excluded.slug AND billing_subscriptions.name != excluded.name`,
  uid, slug, name, trialUntil, trialUntil).run();
  const row = await subscription(env, uid);
  return row?.slug === slug ? row : null;
}

async function ownerSubscription(env, user) {
  const current = await subscription(env, user.localId);
  if (current) return current;
  const owner = await firestore(env, 'owners/' + encodeURIComponent(user.localId));
  const slug = owner?.fields?.slug?.stringValue;
  if (!SLUG.test(slug || '')) throw new RequestError(404, 'Estabelecimento não encontrado.');
  const shop = await firestore(env, 'shops/' + slug);
  if (shop?.fields?.ownerUid?.stringValue !== user.localId) throw new RequestError(403, 'Loja sem vínculo com esta conta.');
  const row = await initShop(env, shop);
  if (!row) throw new RequestError(409, 'Não foi possível vincular a assinatura.');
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
      const written = await firestore(env, path, {
        method: 'PATCH', query: condition, fields: {
          ownerUid: { stringValue: row.uid },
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
      || !PAYMENT_ID.test(env.MP_COLLECTOR_ID || '')) {
    throw new RequestError(503, 'Pix indisponível no momento.');
  }
  return Number(env.BILLING_MODE === 'live');
}

async function mercadoPago(env, path, options = {}) {
  const response = await fetch('https://api.mercadopago.com/v1/payments' + path, {
    ...options,
    headers: { Authorization: 'Bearer ' + env.MP_ACCESS_TOKEN, ...options.headers },
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw new RequestError(502, 'Não foi possível consultar o Mercado Pago.');
  return response.json();
}

export function matchesPayment(row, payment, providerId, collectorId) {
  const amount = payment.transaction_amount;
  return PAYMENT_ID.test(providerId)
    && String(payment.id) === providerId
    && (!row.provider_id || row.provider_id === providerId)
    && payment.external_reference === row.reference
    && payment.live_mode === Boolean(row.live)
    && payment.payment_method_id === 'pix'
    && payment.currency_id === 'BRL'
    && String(payment.collector_id) === collectorId
    && Number.isFinite(amount)
    && Math.abs(amount * 100 - row.amount_cents) < 0.00001;
}

async function reconcile(env, payment, providerId) {
  const row = typeof payment.external_reference === 'string' && await pix(env, payment.external_reference);
  if (!row || row.live !== Number(env.BILLING_MODE === 'live')
      || !matchesPayment(row, payment, providerId, env.MP_COLLECTOR_ID)) return;
  const approvedAt = Date.parse(payment.date_approved);
  const refundedAmount = payment.transaction_amount_refunded;
  const refunded = Number.isFinite(refundedAmount) && refundedAmount > 0;
  const approved = payment.status === 'approved' && refundedAmount === 0
    && Number.isFinite(approvedAt) && approvedAt >= row.created_at - 60000 && approvedAt <= Date.now() + 60000;
  const status = approved ? (row.live ? 'approved' : 'test_approved')
    : terminal.has(payment.status) ? payment.status : refunded ? 'refunded' : 'pending';
  const qr = payment.point_of_interaction?.transaction_data;
  await query(env, `UPDATE billing_pix SET provider_id = ?, status = ?, approved_at = ?,
    qr_code = coalesce(?, qr_code), qr_base64 = coalesce(?, qr_base64)
    WHERE reference = ? AND status = 'pending' AND (provider_id IS NULL OR provider_id = ?)`,
  providerId, status, approved ? approvedAt : null, qr?.qr_code ?? null, qr?.qr_code_base64 ?? null,
  row.reference, providerId).run();
  if (approved && row.live) await syncAccess(env, row.uid);
}

async function verifyPayment(env, id) {
  const payment = await mercadoPago(env, '/' + id);
  await reconcile(env, payment, id);
}

async function recoverPayment(env, row) {
  if (row.provider_id) {
    await verifyPayment(env, row.provider_id);
    return;
  }
  const search = new URLSearchParams({ external_reference: row.reference, limit: '2' });
  const result = await mercadoPago(env, '/search?' + search);
  if (result.results?.length === 1 && PAYMENT_ID.test(String(result.results[0].id))) {
    await verifyPayment(env, String(result.results[0].id));
  }
}

async function issuePix(env, user, row) {
  const live = paymentMode(env);
  if (row.suspended) throw new RequestError(409, 'A assinatura está suspensa.');
  if (!user.email) throw new RequestError(409, 'A conta precisa de um e-mail para gerar Pix.');
  const now = Date.now();
  // A single persisted intent and provider idempotency key survive retries and concurrent requests.
  await query(env, `INSERT INTO billing_pix (reference, uid, amount_cents, live, created_at, pix_expires, payer_email)
    SELECT ?, uid, price_cents, ?, ?, ?, ? FROM billing_subscriptions
    WHERE uid = ? AND access_until = ? AND suspended = 0 ON CONFLICT DO NOTHING`,
  crypto.randomUUID(), live, now, now + 3600000, user.email, row.uid, row.access_until).run();
  const intent = await query(env, "SELECT * FROM billing_pix WHERE uid = ? AND live = ? AND status = 'pending'",
    row.uid, live).first();
  if (!intent) return;
  if (intent.provider_id || intent.pix_expires - now <= 1800000) {
    await recoverPayment(env, intent);
    // An unresolved intent is kept open. An expired QR alone does not prove non-payment.
    return;
  }
  await createProviderPix(env, intent);
}

async function createProviderPix(env, intent) {
  const payment = await mercadoPago(env, '', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Idempotency-Key': intent.reference },
    body: JSON.stringify({
      external_reference: intent.reference,
      description: 'PedidoPro - assinatura de 30 dias',
      transaction_amount: intent.amount_cents / 100,
      payment_method_id: 'pix',
      payer: { email: intent.payer_email },
      date_of_expiration: new Date(intent.pix_expires).toISOString().replace('Z', '+00:00')
    })
  });
  const id = String(payment.id);
  if (!PAYMENT_ID.test(id) || !matchesPayment(intent, payment, id, env.MP_COLLECTOR_ID)) {
    throw new RequestError(502, 'O Pix retornado pelo provedor não corresponde à cobrança.');
  }
  await query(env, `UPDATE billing_pix SET provider_id = ? WHERE reference = ? AND provider_id IS NULL`,
    id, intent.reference).run();
  // Confirm by payment ID before applying any approval, including an immediate approval.
  await verifyPayment(env, id);
}

function paymentView(row) {
  return {
    reference: row.reference, amountCents: row.amount_cents, status: row.status,
    live: Boolean(row.live), createdAt: row.created_at, approvedAt: row.approved_at,
    pixExpires: row.pix_expires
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
    pending: pending ? { ...paymentView(pending), code: pending.qr_code, qr: pending.qr_base64 } : null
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

async function backfill(env, cursor) {
  const params = new URLSearchParams({ pageSize: '8' });
  if (cursor) params.set('pageToken', cursor);
  const page = await firestore(env, 'shops', { query: params });
  const result = { imported: 0, skipped: [], cursor: page?.nextPageToken || null };
  for (const shop of page?.documents || []) {
    const row = await initShop(env, shop);
    if (!row) {
      result.skipped.push(shop.name.split('/').at(-1));
      continue;
    }
    await syncAccess(env, row.uid);
    result.imported++;
  }
  return result;
}

async function adminRoute(env, request, url) {
  const path = url.pathname;
  if (request.method === 'GET' && path === '/api/billing/admin/shops') {
    const filter = url.searchParams.get('status') || 'all';
    const now = Date.now();
    const where = {
      all: '1 = 1',
      trial: 'suspended = 0 AND access_until > ? AND trial_until > ?',
      active: 'suspended = 0 AND access_until > ? AND trial_until <= ?',
      expired: 'suspended = 0 AND access_until <= ?',
      suspended: 'suspended = 1'
    };
    if (!Object.hasOwn(where, filter)) throw new RequestError(400, 'Filtro inválido.');
    const timestamps = ['trial', 'active'].includes(filter) ? [now, now] : filter === 'expired' ? [now] : [];
    const { results } = await query(env, `SELECT * FROM billing_subscriptions WHERE ${where[filter]}
      ORDER BY name COLLATE NOCASE, uid LIMIT ? OFFSET ?`, ...timestamps, pageSize + 1, offsetFrom(url)).all();
    return json({ shops: results.slice(0, pageSize).map(row => subscriptionView(row, now)), more: results.length > pageSize });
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
  if (request.method === 'POST' && path === '/api/billing/admin/import') {
    const input = await body(request);
    if (input.cursor != null && (typeof input.cursor !== 'string' || input.cursor.length > 4096)) {
      throw new RequestError(400, 'Cursor inválido.');
    }
    return json(await backfill(env, input.cursor));
  }
  if (request.method === 'POST' && path === '/api/billing/admin/shop') {
    const { uid, action, value, version } = await body(request);
    const row = typeof uid === 'string' && await subscription(env, uid);
    if (!row) throw new RequestError(404, 'Estabelecimento não encontrado.');
    let update;
    if (action === 'price' && Number.isSafeInteger(value) && value >= 1 && value <= 10000000) {
      update = query(env, 'UPDATE billing_subscriptions SET price_cents = ? WHERE uid = ?', value, uid);
    } else if (action === 'extend' && Number.isSafeInteger(value) && value >= 1 && value <= 3650
        && Number.isSafeInteger(version)) {
      update = query(env, `UPDATE billing_subscriptions SET access_until = max(access_until, ?) + ?,
        version = version + 1 WHERE uid = ? AND version = ?`, Date.now(), value * DAY, uid, version);
    } else if (action === 'suspend' || action === 'reactivate') {
      update = query(env, `UPDATE billing_subscriptions SET suspended = ?, version = version + 1
        WHERE uid = ? AND suspended != ?`, Number(action === 'suspend'), uid, Number(action === 'suspend'));
    } else {
      throw new RequestError(400, 'Alteração inválida.');
    }
    const result = await update.run();
    if (action === 'extend' && !result.meta.changes) throw new RequestError(409, 'Assinatura alterada. Atualize a listagem.');
    await syncAccess(env, uid);
    return json({ subscription: subscriptionView(await subscription(env, uid)) });
  }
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
      if (env.BILLING_ORDER_GATE === 'off') return json({ allowed: true });
      const access = await query(env, `SELECT 1 AS allowed FROM billing_subscriptions
        WHERE slug = ? AND suspended = 0 AND access_until > ?`, orderMatch[1], Date.now()).first();
      return json({ allowed: Boolean(access) });
    }
    const user = await firebaseUser(request);
    if (!user) throw new RequestError(401, 'Entre com sua conta para continuar.');
    if (path.startsWith('/api/billing/admin/')) {
      if (user.localId !== ADMIN_UID) throw new RequestError(403, 'Acesso exclusivo do superadministrador.');
      return await adminRoute(env, request, url);
    }
    if (path === '/api/billing/subscription' && request.method === 'GET') {
      const row = await ownerSubscription(env, user);
      await syncAccess(env, row.uid);
      return json(await ownerView(env, row.uid, offsetFrom(url)));
    }
    if (path === '/api/billing/pix' && request.method === 'POST') {
      const row = await ownerSubscription(env, user);
      const { accessUntil } = await body(request);
      if (accessUntil !== row.access_until) throw new RequestError(409, 'Assinatura alterada. Atualize a página.');
      await issuePix(env, user, row);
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
        await recoverPayment(env, row);
      } catch {
        console.error('Falha ao conferir Pix pendente.');
      } finally {
        await query(env, 'UPDATE billing_pix SET checked_at = ? WHERE reference = ?', Date.now(), row.reference).run();
      }
    }));
  }
}
