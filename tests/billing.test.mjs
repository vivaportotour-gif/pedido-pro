import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import worker from '../worker.js';
import { billingScheduled, matchesPayment } from '../billing.js';
import { backfillMenuAddresses } from '../menu-addresses.js';
import { sendDueNotifications } from '../payment-notifications.js';

const day = 86400000;
const migration = readFileSync(new URL('../migrations/0001_pedidopro_billing.sql', import.meta.url), 'utf8');
const admin = 'g3KzYyPrz4VA5NQWqb6I2l3Q60B2';

function d1() {
  const db = new DatabaseSync(':memory:');
  db.exec(migration);
  db.exec(readFileSync(new URL('../migrations/0002_superadmin.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0003_notifications_and_menu_addresses.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0004_subscription_plans.sql', import.meta.url), 'utf8'));
  return {
    db,
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    prepare(sql) {
      return { bind(...args) {
        const stmt = db.prepare(sql);
        return {
          first: async () => stmt.get(...args),
          all: async () => ({ results: stmt.all(...args) }),
          run: async () => ({ meta: stmt.run(...args) })
        };
      } };
    }
  };
}

const keyPair = await crypto.subtle.generateKey({
  name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: 'SHA-256'
}, true, ['sign', 'verify']);
const pem = '-----BEGIN PRIVATE KEY-----\n'
  + Buffer.from(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey)).toString('base64')
  + '\n-----END PRIVATE KEY-----';

function fixture() {
  const env = {
    SUBSCRIPTIONS: d1(), BILLING_MODE: 'live', MP_ACCESS_TOKEN: 'mock', MP_COLLECTOR_ID: '99', MP_WEBHOOK_SECRET: 'mock-webhook',
    FIREBASE_SERVICE_ACCOUNT: JSON.stringify({
      project_id: 'pedidos-pro-a641a', client_email: 'mock@billing.test', private_key: pem
    })
  };
  const firestoreDocs = new Map();
  const payments = new Map();
  const preferences = [];
  const pixApi = { posts: 0, requests: [],
    accountBody: { id: 99 }, creationBody: payment => payment, consultationBody: payment => payment };
  const resetEmails = [];
  const accounts = new Map([admin, 'alice', 'bob'].map(uid =>
    [uid, { localId: uid, email: uid + '@example.org' }]));
  const time = Date.now() - day;
  for (const uid of ['alice', 'bob']) {
    firestoreDocs.set('owners/' + uid, { fields: { slug: { stringValue: uid } } });
    firestoreDocs.set('shops/' + uid, {
      name: 'documents/shops/' + uid, createTime: new Date(time).toISOString(),
      fields: { ownerUid: { stringValue: uid }, settings: { mapValue: { fields: { name: { stringValue: uid } } } } }
    });
  }
  let writes = 0;
  let firestoreDown = false;
  let mailDown = false;
  const fetchMock = async (value, options = {}) => {
    const url = new URL(value);
    if (url.hostname === 'identitytoolkit.googleapis.com') {
      const input = JSON.parse(options.body);
      if (url.pathname.endsWith(':sendOobCode')) {
        if (mailDown) return Response.json({}, { status: 503 });
        resetEmails.push(input.email);
        return Response.json({});
      }
      if (url.pathname.includes('/projects/')) {
        assert.equal(options.headers.Authorization, 'Bearer mock-google');
        if (url.pathname.endsWith(':lookup')) return Response.json({ users: input.localId.map(uid => accounts.get(uid)).filter(Boolean) });
        if (url.pathname.endsWith('/accounts')) {
          if ([...accounts.values()].some(account => account.email === input.email)) {
            return Response.json({ error: { message: 'EMAIL_EXISTS' } }, { status: 400 });
          }
          assert.ok(input.password.length > 16);
          const row = { localId: input.localId, email: input.email, displayName: input.displayName };
          accounts.set(input.localId, row);
          return Response.json(row);
        }
        if (url.pathname.endsWith(':update')) {
          const row = accounts.get(input.localId);
          if (input.disableUser) row.disabled = true;
          if (input.email) row.email = input.email;
          if (input.displayName !== undefined) row.displayName = input.displayName;
          return Response.json(row);
        }
      }
      const account = accounts.get(input.idToken);
      if (!account) return Response.json({}, { status: 400 });
      return Response.json({ users: [account] });
    }
    if (url.hostname === 'oauth2.googleapis.com') return Response.json({ access_token: 'mock-google', expires_in: 3600 });
    if (url.hostname === 'firestore.googleapis.com') {
      assert.equal(options.headers.Authorization, 'Bearer mock-google');
      if (firestoreDown) return Response.json({}, { status: 503 });
      if (url.pathname.endsWith('/documents:runQuery')) {
        const { structuredQuery } = JSON.parse(options.body);
        const filter = structuredQuery.where.fieldFilter;
        assert.equal(filter.field.fieldPath, 'ownerUid');
        assert.equal(filter.op, 'EQUAL');
        return Response.json([...firestoreDocs.entries()]
          .filter(([path, shop]) => path.startsWith('shops/') && shop.fields.ownerUid.stringValue === filter.value.stringValue)
          .slice(0, structuredQuery.limit).map(([, document]) => ({ document })));
      }
      if (url.pathname.endsWith('/documents:commit')) {
        for (const { update } of JSON.parse(options.body).writes) {
          const path = update.name.split('/documents/')[1];
          assert.equal(firestoreDocs.has(path), false);
          firestoreDocs.set(path, { ...update, createTime: new Date().toISOString(), updateTime: String(++writes) });
        }
        return Response.json({});
      }
      const path = url.pathname.split('/documents/')[1];
      if (options.method === 'PATCH') {
        const existing = firestoreDocs.get(path);
        const canWrite = existing
          ? url.searchParams.get('currentDocument.updateTime') === existing.updateTime
          : url.searchParams.get('currentDocument.exists') === 'false';
        if (!canWrite) return Response.json({ error: { status: 'FAILED_PRECONDITION' } }, { status: 400 });
        const patch = JSON.parse(options.body);
        const data = url.searchParams.has('updateMask.fieldPaths')
          ? { ...existing, fields: { ...existing.fields, settings: { mapValue: { fields: {
            ...existing.fields.settings.mapValue.fields, ...patch.fields.settings.mapValue.fields
          } } } }, updateTime: String(++writes) }
          : { ...patch, updateTime: String(++writes) };
        firestoreDocs.set(path, data);
        return Response.json(data);
      }
      if (path === 'shops') return Response.json({
        documents: [...firestoreDocs.entries()].filter(([key]) => key.startsWith('shops/')).map(([, document]) => document)
      });
      return firestoreDocs.has(path) ? Response.json(firestoreDocs.get(path)) : Response.json({}, { status: 404 });
    }
    assert.equal(url.hostname, 'api.mercadopago.com');
    assert.equal(options.headers.Authorization, 'Bearer mock');
    pixApi.requests.push({ method: options.method || 'GET', path: url.pathname });
    if (url.pathname === '/users/me') return Response.json(pixApi.accountBody, { status: pixApi.accountStatus || 200 });
    if (url.pathname === '/checkout/preferences' && options.method === 'POST') {
      const input = JSON.parse(options.body);
      assert.equal(options.headers['X-Idempotency-Key'], input.external_reference);
      preferences.push(input);
      return Response.json({ id: 'pref-12345', external_reference: input.external_reference,
        init_point:'https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=pref-12345',
        sandbox_init_point:'https://sandbox.mercadopago.com.br/checkout/v1/redirect?pref_id=pref-12345' });
    }
    if (options.method === 'POST') {
      pixApi.posts++;
      const input = JSON.parse(options.body);
      assert.equal(options.headers['X-Idempotency-Key'], input.external_reference);
      const existing = [...payments.values()].find(p => p.external_reference === input.external_reference);
      if (existing) return Response.json(pixApi.creationBody(existing));
      const payment = {
        id: payments.size + 100, external_reference: input.external_reference, live_mode: env.BILLING_MODE === 'live',
        payment_method_id: 'pix', transaction_amount: input.transaction_amount, currency_id: 'BRL', collector_id: 99,
        status: 'pending', transaction_amount_refunded: 0, point_of_interaction: { transaction_data: { qr_code: 'mock-pix', qr_code_base64: 'bW9jaw==' } }
      };
      payments.set(String(payment.id), payment);
      return Response.json(pixApi.creationBody(payment));
    }
    if (url.pathname.endsWith('/search')) return Response.json({
      results: [...payments.values()].filter(p => p.external_reference === url.searchParams.get('external_reference')
        && (!url.searchParams.has('status') || p.status === url.searchParams.get('status')))
    });
    const record = payments.get(url.pathname.split('/').at(-1));
    return record ? Response.json(pixApi.consultationBody(record)) : Response.json({}, { status: 404 });
  };
  async function call(path, token, input, headers = {}) {
    const response = await worker.fetch(new Request('https://example.com/api/' + path, {
      method: input === undefined ? 'GET' : 'POST',
      headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
      body: input === undefined ? undefined : JSON.stringify(input)
    }), env);
    return { status: response.status, body: await response.json(), cache: response.headers.get('Cache-Control') };
  }
  async function notify(id, valid = true) {
    const time = String(Math.floor(Date.now() / 1000));
    const key = await crypto.subtle.importKey('raw', Buffer.from(env.MP_WEBHOOK_SECRET), { name: 'HMAC', hash: 'SHA-256' },
      false, ['sign']);
    const signature = Buffer.from(await crypto.subtle.sign('HMAC', key,
      Buffer.from('id:' + id + ';request-id:test;ts:' + time + ';'))).toString('hex');
    return call('billing/webhook?data.id=' + id, null, {}, {
      'x-request-id': 'test', 'x-signature': 'ts=' + time + ',v1=' + (valid ? signature : '0'.repeat(64))
    });
  }
  return {
    env, time, call, notify, fetchMock, firestoreDocs, payments, accounts, resetEmails, pixApi, preferences,
    failFirestore(value) { firestoreDown = value; },
    failMail(value) { mailDown = value; }
  };
}

test('cadastro, autenticação, importação, administração e recuperação da sincronização', async t => {
  const f = fixture();
  t.mock.method(globalThis, 'fetch', f.fetchMock);
  assert.equal((await f.call('billing/subscription')).status, 401);
  assert.equal((await f.call('billing/admin/shops', 'alice')).status, 403);
  assert.equal((await f.call('admin/session', admin)).status, 200);
  assert.equal((await f.call('billing/order-access/alice')).body.allowed, false);
  const alice = (await f.call('billing/subscription', 'alice')).body.subscription;
  assert.equal((await f.call('billing/order-access/alice')).body.allowed, true);
  assert.equal(alice.status, 'trial');
  assert.equal(alice.priceCents, 2990);
  assert.equal(alice.accessUntil, f.time + 7 * day);
  assert.equal(f.firestoreDocs.get('billingAccess/alice').fields.ownerUid.stringValue, 'alice');
  assert.equal((await f.call('billing/admin/import', admin, {})).body.imported, 2);
  assert.equal((await f.call('billing/admin/shops?status=trial', admin)).body.shops.length, 2);
  const price = await f.call('billing/admin/shop', admin, { uid: 'alice', id: crypto.randomUUID(), version: alice.version, action: 'price', value: 4990 });
  assert.equal(price.body.subscription.priceCents, 4990);
  const action = { uid: 'alice', id: crypto.randomUUID(), action: 'extend', reason: 'Cortesia', value: 5, version: price.body.subscription.version };
  const extended = await f.call('billing/admin/shop', admin, action);
  assert.equal(extended.body.subscription.accessUntil, alice.accessUntil + 5 * day);
  assert.equal((await f.call('billing/admin/shop', admin, action)).body.repeated, true);
  assert.equal((await f.call('billing/admin/shop', admin, { ...action, id: crypto.randomUUID() })).status, 409);
  f.failFirestore(true);
  assert.equal((await f.call('billing/admin/shop', admin, { uid: 'alice', id: crypto.randomUUID(), version: extended.body.subscription.version, action: 'suspend' })).status, 503);
  assert.equal((await f.call('billing/order-access/alice')).body.allowed, false);
  f.failFirestore(false);
  await billingScheduled(f.env);
  assert.equal(f.firestoreDocs.get('billingAccess/alice').fields.suspended.booleanValue, true);
  assert.equal((await f.call('billing/pix', 'alice', { accessUntil: extended.body.subscription.accessUntil })).status, 409);
  const restored = await f.call('billing/admin/shop', admin, { uid: 'alice', id: crypto.randomUUID(), version: extended.body.subscription.version + 1, action: 'reactivate' });
  assert.equal(restored.body.subscription.status, 'trial');
  assert.equal(f.firestoreDocs.get('billingAccess/alice').fields.suspended.booleanValue, false);
});

test('Pix real idempotente, validação no provedor, replay e faturamento', async t => {
  const f = fixture();
  t.mock.method(globalThis, 'fetch', f.fetchMock);
  const { accessUntil } = (await f.call('billing/subscription', 'alice')).body.subscription;
  const [first, second] = await Promise.all([
    f.call('billing/pix', 'alice', { accessUntil }), f.call('billing/pix', 'alice', { accessUntil })
  ]);
  assert.equal(first.status, 200);
  assert.equal(second.body.pending.reference, first.body.pending.reference);
  assert.equal(f.payments.size, 1);
  assert.equal(first.body.pending.code, 'mock-pix');
  const payment = f.payments.get('100');
  payment.status = 'approved';
  payment.date_approved = new Date().toISOString();
  assert.equal((await f.notify('100', false)).status, 401);
  const mismatches = {
    transaction_amount: 0.01, currency_id: 'USD', live_mode: false, collector_id: '98',
    payment_method_id: 'credit_card', external_reference: 'unrelated', id: 101,
    transaction_amount_refunded: undefined, date_approved: new Date(Date.now() + day).toISOString()
  };
  for (const [key, invalid] of Object.entries(mismatches)) {
    const original = payment[key];
    payment[key] = invalid;
    await f.notify('100');
    assert.equal((await f.call('billing/subscription', 'alice')).body.subscription.accessUntil, accessUntil, key);
    payment[key] = original;
  }
  await Promise.all([f.notify('100'), f.notify('100')]);
  const approved = (await f.call('billing/subscription', 'alice')).body;
  assert.equal(approved.subscription.accessUntil, accessUntil + 30 * day);
  assert.equal(approved.payments[0].status, 'approved');
  assert.equal(approved.pending, null);
  assert.equal(f.firestoreDocs.get('billingAccess/alice').fields.accessUntil.timestampValue,
    new Date(accessUntil + 30 * day).toISOString());
  assert.equal((await f.call('billing/pix', 'alice', { accessUntil })).status, 409);
  assert.equal((await f.call('billing/subscription', 'bob')).body.payments.length, 0);
  assert.equal((await f.call('billing/admin/payments', admin)).body.total.cents, 2990);
});

test('Pix de teste é reconciliado sem renovar; Pix real após vencimento começa na aprovação', async t => {
  const f = fixture();
  t.mock.method(globalThis, 'fetch', f.fetchMock);
  const old = new Date(Date.now() - 10 * day).toISOString();
  f.firestoreDocs.get('shops/alice').createTime = old;
  f.env.BILLING_MODE = 'test';
  const initial = (await f.call('billing/subscription', 'alice')).body.subscription;
  assert.equal(initial.status, 'expired');
  assert.equal((await f.call('billing/order-access/alice')).body.allowed, false);
  assert.equal((await f.call('billing/pix', 'alice', { accessUntil: initial.accessUntil })).status, 200);
  Object.assign(f.payments.get('100'), { status: 'approved', date_approved: new Date().toISOString() });
  await billingScheduled(f.env);
  const tested = (await f.call('billing/subscription', 'alice')).body;
  assert.equal(tested.subscription.accessUntil, initial.accessUntil);
  assert.equal(tested.payments[0].status, 'test_approved');
  assert.equal((await f.call('billing/admin/payments', admin)).body.total.cents, 0);
  f.env.BILLING_MODE = 'live';
  await f.call('billing/pix', 'alice', { accessUntil: initial.accessUntil });
  const approvedAt = new Date().toISOString();
  Object.assign(f.payments.get('101'), { status: 'approved', date_approved: approvedAt });
  await billingScheduled(f.env);
  const paid = (await f.call('billing/subscription', 'alice')).body;
  assert.equal(paid.subscription.accessUntil, Date.parse(approvedAt) + 30 * day);
  assert.equal(paid.subscription.status, 'active');
});


test('Pix com estorno parcial antes da confirmação não renova e a ativação do checkout é separada', async t => {
  const f = fixture();
  t.mock.method(globalThis, 'fetch', f.fetchMock);
  f.firestoreDocs.get('shops/alice').createTime = new Date(Date.now() - 10 * day).toISOString();
  const { accessUntil } = (await f.call('billing/subscription', 'alice')).body.subscription;
  f.env.BILLING_ORDER_GATE = 'off';
  assert.equal((await f.call('billing/order-access/alice')).body.allowed, true);
  assert.equal((await f.call('billing/pix', 'alice', { accessUntil })).status, 200);
  Object.assign(f.payments.get('100'), {
    status: 'approved', date_approved: new Date().toISOString(), transaction_amount_refunded: 0.01
  });
  assert.equal((await f.notify('100')).status, 200);
  const checked = (await f.call('billing/subscription', 'alice')).body;
  assert.equal(checked.subscription.accessUntil, accessUntil);
  assert.equal(checked.payments[0].status, 'refunded');
  assert.equal((await f.call('billing/admin/payments', admin)).body.total.cents, 0);
  f.env.BILLING_ORDER_GATE = 'on';
  assert.equal((await f.call('billing/order-access/alice')).body.allowed, false);
});

test('preview isolado não usa integrações mesmo se o ambiente receber bindings de produção', async t => {
  const f = fixture();
  f.env.PEDIDOPRO_ISOLATED_PREVIEW = 'true';
  f.env.BILLING_MODE = 'test';
  f.env.BILLING_ORDER_GATE = 'off';
  const outbound = t.mock.method(globalThis, 'fetch', async () => assert.fail('Acesso externo na prévia.'));
  f.env.SUBSCRIPTIONS = { prepare() { assert.fail('Acesso ao D1 na prévia.'); } };
  assert.deepEqual((await f.call('runtime')).body, { cloudEnabled: false });
  assert.equal((await f.call('health')).status, 200);
  for (const path of ['payment-health', 'admin/session', 'billing/subscription', 'billing/order-access/alice']) {
    assert.equal((await f.call(path, admin)).status, 503);
  }
  assert.equal((await f.call('billing/webhook?data.id=100', null, {})).status, 503);
  worker.scheduled({}, f.env, { waitUntil() { assert.fail('Cron ativo na prévia.'); } });
  assert.equal(outbound.mock.callCount(), 0);
  delete f.env.PEDIDOPRO_ISOLATED_PREVIEW;
  assert.deepEqual((await f.call('runtime')).body, { cloudEnabled: true });
});

test('superadmin cadastra, edita, concede dias, libera e arquiva sem apagar pagamentos', async t => {
  const f = fixture();
  t.mock.method(globalThis, 'fetch', f.fetchMock);
  const payload = { id: crypto.randomUUID(), action: 'create', name: '=Teste', owner: 'Carla',
    email: 'loja@example.org', phone: '(11) 90000-1234' };
  assert.equal((await f.call('billing/admin/shop', 'alice', payload)).status, 403);
  const creation = await f.call('billing/admin/shop', admin, payload);
  assert.equal(creation.status, 200);
  const s = creation.body.subscription;
  assert.equal(s.status, 'trial');
  assert.deepEqual(f.resetEmails, ['loja@example.org']);
  assert.equal((await f.call('billing/admin/shop', admin, payload)).body.repeated, true);
  assert.equal(f.resetEmails.length, 1);
  const save = (action, data = {}) => f.call('billing/admin/shop', admin, {
    id: crypto.randomUUID(), uid: s.uid, action, ...data
  });
  assert.equal((await save('edit', { ...payload, id: crypto.randomUUID(), action: 'edit', name: '=Nome novo',
    email: 'novo@example.org' })).status, 200);
  assert.equal((await f.call('billing/admin/shops?q=900001234', admin)).body.shops[0].name, '=Nome novo');
  assert.equal((await f.call('billing/admin/shops?q=NOVO%40example.org', admin)).body.shops[0].uid, s.uid);
  assert.equal((await save('reset')).status, 200);
  assert.equal(f.resetEmails.at(-1), 'novo@example.org');
  const grant = (await save('grant', { reason: 'Cortesia', value: 2, version: s.version })).body.subscription;
  assert.equal(grant.trialUntil, s.trialUntil + 2 * day);
  const release = (await save('release', { reason: 'Liberação comercial', value: 3, version: grant.version })).body.subscription;
  assert.equal(release.status, 'active');
  const charge = await f.call('billing/pix', s.uid, { accessUntil: release.accessUntil });
  assert.equal(charge.status, 200);
  Object.assign(f.payments.get('100'), { status: 'approved', date_approved: new Date().toISOString() });
  await f.notify('100');
  const before = (await f.call('billing/admin/dashboard', admin)).body;
  assert.equal(before.total, 1);
  assert.equal(before.estimatedCents, 2990);
  assert.equal(before.receivedCents, 2990);
  assert.equal(before.series.reduce((sum, point) => sum + point.count, 0), 1);
  assert.equal((await save('archive', { confirm: 'incorreto', reason: 'Encerramento' })).status, 400);
  assert.equal((await save('archive', { confirm: s.slug, reason: 'Encerramento' })).body.subscription.status, 'archived');
  assert.equal(f.accounts.get(s.uid).disabled, true);
  f.env.BILLING_ORDER_GATE = 'off';
  assert.equal((await f.call('billing/order-access/' + s.slug)).body.allowed, false);
  assert.equal((await f.call('billing/subscription', s.uid)).status, 401);
  assert.equal(f.firestoreDocs.get('shops/' + s.slug).fields.settings.mapValue.fields.open.booleanValue, false);
  assert.ok(f.firestoreDocs.has('owners/' + s.uid));
  assert.equal((await f.call('billing/admin/shops?status=archived', admin)).body.shops.length, 1);
  const after = (await f.call('billing/admin/dashboard', admin)).body;
  assert.equal(after.total, 0);
  assert.equal(after.receivedCents, 2990);
  const report = (await f.call('billing/admin/export?kind=payments', admin)).body;
  assert.ok(report.csv.includes('"\'=Nome novo"'));
  const audit = (await f.call('billing/admin/audit', admin)).body;
  assert.ok(audit.actions.some(a => a.action === 'release' && a.status === 'completed' && a.reason === 'Liberação comercial'));
  assert.equal((await f.call('billing/admin/export?kind=actions', 'alice')).status, 403);
});

test('cadastro manual pode ser retomado após falha de e-mail sem duplicar a loja ou redefinir a vigência', async t => {
  const f = fixture();
  t.mock.method(globalThis, 'fetch', f.fetchMock);
  const payload = { id: crypto.randomUUID(), action: 'create', name: 'Loja', email: 'retomar@example.org' };
  f.failMail(true);
  assert.equal((await f.call('billing/admin/shop', admin, payload)).status, 503);
  const first = (await f.call('billing/admin/shops', admin)).body.shops[0];
  assert.equal((await f.call('billing/admin/audit', admin)).body.actions[0].status, 'failed');
  assert.equal((await f.call('billing/admin/shop', admin, { ...payload, email: 'outro@example.org' })).status, 409);
  f.failMail(false);
  const resumed = await f.call('billing/admin/shop', admin, payload);
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.subscription.uid, first.uid);
  assert.equal(resumed.body.subscription.accessUntil, first.accessUntil);
  assert.equal((await f.call('billing/admin/shops', admin)).body.shops.length, 1);
  assert.equal((await f.call('billing/admin/audit', admin)).body.actions[0].status, 'completed');
  assert.deepEqual(f.resetEmails, [payload.email]);
});

test('POST resumido usa o ID; consulta valida os campos e recupera o Pix sem reemitir', async t => {
  const f = fixture();
  t.mock.method(globalThis, 'fetch', f.fetchMock);
  const log = t.mock.method(console, 'warn', () => {});
  f.pixApi.creationBody = ({ id }) => ({ id, payer: { email: 'never-log@example.org' } });
  f.pixApi.consultationBody = payment => ({ ...payment, collector_id: '99', transaction_amount: '29.90' });
  const { accessUntil } = (await f.call('billing/subscription', 'alice')).body.subscription;
  const input = { accessUntil };
  const generated = await f.call('billing/pix', 'alice', input);
  assert.equal(generated.status, 200);
  assert.equal(generated.body.pending.code, 'mock-pix');
  assert.equal(generated.body.pending.qr, 'bW9jaw==');
  assert.equal(f.pixApi.posts, 1);
  assert.equal((await f.call('billing/pix', 'alice', input)).body.pending.code, 'mock-pix');
  assert.equal(f.pixApi.posts, 1);
  const diagnostic = log.mock.calls[0].arguments[1];
  assert.equal(diagnostic.stage, 'creation');
  assert.deepEqual(diagnostic.differences.map(d => d.field), [
    'external_reference', 'live_mode', 'payment_method_id', 'currency_id', 'collector_id', 'transaction_amount'
  ]);
  assert.ok(diagnostic.differences.every(d => d.reason === 'absent'));
  const serialized = JSON.stringify(log.mock.calls.map(call => call.arguments));
  assert.ok(!serialized.includes('never-log@example.org'));
  assert.ok(!serialized.includes(generated.body.pending.reference));
  assert.ok(!serialized.includes('mock-pix'));
});

test('consulta divergente mantém pendência e recupera por referência sem outro POST, inclusive após o vencimento', async t => {
  const f = fixture();
  t.mock.method(globalThis, 'fetch', f.fetchMock);
  const log = t.mock.method(console, 'warn', () => {});
  const { accessUntil } = (await f.call('billing/subscription', 'alice')).body.subscription;
  f.pixApi.consultationBody = payment => ({ ...payment, currency_id: 'USD' });
  const failed = await f.call('billing/pix', 'alice', { accessUntil });
  assert.equal(failed.status, 502);
  assert.equal(f.pixApi.posts, 1);
  const db = f.env.SUBSCRIPTIONS.db;
  const intent = db.prepare('SELECT * FROM billing_pix').get();
  assert.equal(intent.provider_id, null);
  assert.equal(intent.qr_code, null);
  const diagnostic = log.mock.calls[0].arguments[1];
  assert.equal(diagnostic.stage, 'consultation');
  assert.deepEqual(diagnostic.differences[0], {
    field: 'currency_id', expectedType: 'string', receivedType: 'string',
    reason: 'different_value', expected: 'BRL', actual: 'USD'
  });
  assert.equal((await f.call('billing/pix', 'alice', { accessUntil })).status, 502);
  assert.equal(f.pixApi.posts, 1);
  // Sem QR confirmado, o registro continua recuperável, inclusive após o fim da janela de emissão.
  db.prepare('UPDATE billing_pix SET pix_expires=?').run(Date.now() - 1000);
  f.pixApi.consultationBody = payment => ({ ...payment, point_of_interaction: {
    transaction_data: { qr_code: 'mock-pix' }
  } });
  const recovered = await f.call('billing/pix', 'alice', { accessUntil });
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.pending.reference, intent.reference);
  assert.equal(recovered.body.pending.code, 'mock-pix');
  assert.equal(recovered.body.pending.qr, null);
  assert.equal(db.prepare('SELECT provider_id FROM billing_pix').get().provider_id, '100');
  assert.equal(f.pixApi.posts, 1);
  Object.assign(f.payments.get('100'), { status: 'approved', date_approved: new Date().toISOString() });
  await f.notify('100');
  await f.notify('100');
  assert.equal((await f.call('billing/subscription', 'alice')).body.subscription.accessUntil, accessUntil + 30 * day);
});

test('tipos falsos ou valores inexatos são rejeitados mesmo após normalização dos campos numéricos', () => {
  const row = { reference: 'reference', live: 1, amount_cents: 3990 };
  const payment = {
    id: 100, collector_id: 99, transaction_amount: 39.9, live_mode: true,
    currency_id: 'BRL', payment_method_id: 'pix', external_reference: 'reference'
  };
  assert.equal(matchesPayment(row, payment, '100', '99'), true);
  for (const [key, bad] of Object.entries({
    id: ['100'], collector_id: ['99'], live_mode: 'true', currency_id: 'brl',
    payment_method_id: 'PIX', transaction_amount: '39.901', external_reference: 'reference '
  })) {
    const mismatches = [];
    assert.equal(matchesPayment(row, { ...payment, [key]: bad }, '100', '99', d => mismatches.push(...d)), false);
    assert.equal(mismatches[0].field, key);
  }
});

test('diagnóstico Pix é exclusivo do superadministrador, lê os três IDs e não reconcilia uma cobrança aprovada', async t => {
  const f = fixture();
  t.mock.method(globalThis, 'fetch', f.fetchMock);
  const { accessUntil } = (await f.call('billing/subscription', 'alice')).body.subscription;
  assert.equal((await f.call('billing/pix', 'alice', { accessUntil })).status, 200);
  const db = f.env.SUBSCRIPTIONS.db;
  const state = () => db.prepare('SELECT * FROM billing_pix').all();
  const before = state();
  const calls = f.pixApi.requests.length;
  const path = 'billing/admin/pix-diagnostic?uid=alice';
  assert.equal((await f.call(path)).status, 401);
  assert.equal((await f.call(path, 'alice')).status, 403);
  assert.equal(f.pixApi.requests.length, calls);

  // O provedor já aprovou, mas o diagnóstico tem de fazer somente leitura.
  f.pixApi.accountBody = { id: 199, email: 'private@example.org', access_token: 'never-expose' };
  f.env.MP_COLLECTOR_ID = ' 299 ';
  Object.assign(f.payments.get('100'), { status: 'approved', date_approved: new Date().toISOString(), collector_id: 399 });
  const result = await f.call(path, admin);
  assert.equal(result.status, 200);
  assert.equal(result.cache, 'no-store');
  assert.deepEqual(result.body, {
    accountId: '199', configuredId: '299',
    pending: { status: 'found', collectorId: '399', mode: 'live' },
    accountMatchesConfiguration: false, paymentMatchesConfiguration: false, belongsToAnotherAccount: true
  });
  assert.deepEqual(f.pixApi.requests.slice(calls), [
    { method: 'GET', path: '/users/me' }, { method: 'GET', path: '/v1/payments/100' }
  ]);
  assert.deepEqual(state(), before);
  assert.equal(db.prepare('SELECT access_until FROM billing_subscriptions WHERE uid=?').get('alice').access_until, accessUntil);
  assert.ok(!JSON.stringify(result.body).includes('private@example.org'));
  assert.ok(!JSON.stringify(result.body).includes('never-expose'));
});

test('diagnóstico encontra pendência sem ID por referência e trata ausência de acesso como inconclusiva', async t => {
  const f = fixture();
  t.mock.method(globalThis, 'fetch', f.fetchMock);
  const { accessUntil } = (await f.call('billing/subscription', 'alice')).body.subscription;
  const path = 'billing/admin/pix-diagnostic?uid=alice';
  const empty = await f.call(path, admin);
  assert.equal(empty.body.pending.status, 'no_pending');
  assert.equal(empty.body.accountMatchesConfiguration, true);
  assert.equal(empty.body.belongsToAnotherAccount, null);

  assert.equal((await f.call('billing/pix', 'alice', { accessUntil })).status, 200);
  const db = f.env.SUBSCRIPTIONS.db;
  db.prepare('UPDATE billing_pix SET provider_id=NULL WHERE uid=?').run('alice');
  const recovered = await f.call(path, admin);
  assert.equal(recovered.body.pending.collectorId, '99');
  assert.equal(recovered.body.paymentMatchesConfiguration, true);
  assert.equal(recovered.body.belongsToAnotherAccount, false);
  assert.equal(db.prepare('SELECT provider_id FROM billing_pix').get().provider_id, null);
  assert.equal(f.pixApi.posts, 1);

  f.pixApi.consultationBody = value => ({ ...value, external_reference: 'outra-cobranca', collector_id: 1234 });
  const unrelated = await f.call(path, admin);
  assert.equal(unrelated.body.pending.status, 'unverified_reference');
  assert.equal(unrelated.body.pending.collectorId, null);
  assert.equal(unrelated.body.belongsToAnotherAccount, null);

  f.payments.clear();
  const missing = await f.call(path, admin);
  assert.equal(missing.body.pending.status, 'not_found');
  assert.equal(missing.body.belongsToAnotherAccount, null);
  db.prepare('UPDATE billing_pix SET provider_id=? WHERE uid=?').run('100', 'alice');
  const inaccessible = await f.call(path, admin);
  assert.equal(inaccessible.body.pending.status, 'unavailable');
  assert.equal(inaccessible.body.belongsToAnotherAccount, null);
  assert.equal(f.pixApi.posts, 1);
  assert.equal((await f.call('billing/admin/pix-diagnostic?uid=inexistente', admin)).status, 404);
});

test('sessão do superadministrador diferencia acesso negado de falha temporária do Firebase', async t => {
  const f = fixture();
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    if (new URL(input).hostname === 'identitytoolkit.googleapis.com'
      && JSON.parse(options.body).idToken === admin) return Response.json({}, { status: 503 });
    return f.fetchMock(input, options);
  });
  assert.equal((await f.call('admin/session', 'alice')).status, 403);
  assert.equal((await f.call('admin/session', admin)).status, 503);
  assert.equal((await f.call('admin/session')).status, 401);
});

test('rotas do Superadmin servem a página e o módulo atual sem cache', async () => {
  const paths = [];
  const env = { ASSETS: { async fetch(request) {
    paths.push([request.method, new URL(request.url).pathname]);
    return new Response(request.method === 'HEAD' ? null : 'asset', {
      headers: { 'Cache-Control': 'public', 'Content-Type': 'text/javascript' }
    });
  } } };
  for (const [path, method] of [['/superadmin', 'GET'], ['/superadmin/', 'HEAD'], ['/superadmin-app.js', 'GET']]) {
    const response = await worker.fetch(new Request('https://pedido.test' + path, { method }), env);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('cdn-cache-control'), 'no-store');
  }
  assert.deepEqual(paths, [['GET', '/'], ['HEAD', '/'], ['GET', '/billing-ui.js']]);
});

test('loja manual recupera o mesmo Pix pelo vínculo confirmado no Firestore, sem emitir outro', async t => {
  const f = fixture();
  t.mock.method(globalThis, 'fetch', f.fetchMock);
  const created = await f.call('billing/admin/shop', admin, {
    id: crypto.randomUUID(), action: 'create', name: 'Loja manual', owner: 'Proprietário',
    email: 'manual@example.org', phone: ''
  });
  assert.equal(created.status, 200);
  const { uid: originalUid, slug, accessUntil } = created.body.subscription;
  const generated = await f.call('billing/pix?shop=' + slug, originalUid, { accessUntil });
  assert.equal(generated.status, 200);
  const { reference, code } = generated.body.pending;
  const payment = f.payments.get('100');

  // Simula um vínculo canônico reassociado no Firestore e um cadastro D1 legado.
  f.firestoreDocs.delete('shops/alice');
  f.firestoreDocs.delete('owners/alice');
  f.firestoreDocs.get('shops/' + slug).fields.ownerUid.stringValue = 'alice';
  const history = () => f.env.SUBSCRIPTIONS.db.prepare('SELECT uid, reference, status FROM billing_pix').all();
  const before = history();
  const owner = await f.call('billing/subscription', 'alice');
  assert.equal(owner.status, 200);
  assert.equal(owner.body.subscription.slug, slug);
  assert.equal(owner.body.subscription.accessUntil, accessUntil);
  assert.equal(owner.body.pending.reference, reference);
  assert.equal(f.firestoreDocs.has('owners/alice'), false);

  const consult = 'billing/pix/consult?shop=' + slug;
  for (const token of [admin, originalUid, 'bob']) {
    assert.equal((await f.call(consult, token, { reference })).status, 403);
  }
  const inspected = await f.call(consult, 'alice', { reference });
  assert.equal(inspected.status, 200);
  assert.equal(inspected.body.pending.code, code);
  assert.deepEqual(history(), before);
  assert.equal(f.pixApi.posts, 1);

  Object.assign(payment, { status: 'approved', date_approved: new Date().toISOString() });
  assert.equal((await f.notify('100')).status, 200);
  const refreshed = await f.call(consult, 'alice', { reference });
  assert.equal(refreshed.body.pending, null);
  assert.equal(refreshed.body.subscription.accessUntil, accessUntil + 30 * day);
  assert.equal(f.firestoreDocs.get('billingAccess/' + slug).fields.ownerUid.stringValue, 'alice');
  assert.equal(f.pixApi.posts, 1);
});

test('consulta não emite um Pix quando o provedor não encontra a pendência legada', async t => {
  const f = fixture();
  t.mock.method(globalThis, 'fetch', f.fetchMock);
  const { accessUntil } = (await f.call('billing/subscription', 'alice')).body.subscription;
  const issued = await f.call('billing/pix', 'alice', { accessUntil });
  const reference = issued.body.pending.reference;
  f.env.SUBSCRIPTIONS.db.prepare('UPDATE billing_pix SET provider_id=NULL WHERE reference=?').run(reference);
  f.payments.clear();
  const result = await f.call('billing/pix/consult?shop=alice', 'alice', { reference });
  assert.equal(result.status, 200);
  assert.equal(result.body.pending.reference, reference);
  assert.equal(f.pixApi.posts, 1);
});

test('confirmações entram em fila transacional, têm vencimento correto e podem ser reenviadas pelo Superadmin', async t => {
  const f = fixture();
  const deliveries = [];
  let mailAvailable = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url !== 'https://api.resend.com/emails') return f.fetchMock(url, options);
    deliveries.push({ key: options.headers['Idempotency-Key'], body: JSON.parse(options.body) });
    return mailAvailable ? Response.json({ id: 'mail-' + deliveries.length }) : Response.json({}, { status: 503 });
  });
  f.env.RESEND_API_KEY = 'mock-resend';
  f.env.RESEND_FROM_EMAIL = 'PedidoPro <pedido@example.test>';
  const created = await f.call('billing/admin/shop', admin, {
    id: crypto.randomUUID(), action: 'create', name: 'Bistrô & Cia', owner: 'Ana <Proprietária>',
    email: 'ana@example.test', phone: ''
  });
  const uid = created.body.subscription.uid;
  async function approve(accessUntil, id) {
    await f.call('billing/pix', uid, { accessUntil });
    const payment = f.payments.get(id);
    Object.assign(payment, { status: 'approved', date_approved: new Date().toISOString() });
    await f.notify(id);
    await f.notify(id);
    return (await f.call('billing/subscription', uid)).body.subscription.accessUntil;
  }
  const firstDue = await approve(created.body.subscription.accessUntil, '100');
  assert.equal(firstDue, created.body.subscription.accessUntil + 30 * day);
  assert.equal(deliveries.length, 0);
  assert.equal((await f.call('billing/admin/notifications', uid)).status, 403);
  const history = async () => (await f.call('billing/admin/notifications', admin)).body.notifications;
  const [first] = await history();
  assert.equal(first.kind, 'welcome');
  assert.equal(first.access_until, firstDue);
  await sendDueNotifications(f.env);
  assert.equal((await history())[0].status, 'retry');
  assert.equal((await f.call('billing/subscription', uid)).body.subscription.accessUntil, firstDue);

  mailAvailable = true;
  f.env.SUBSCRIPTIONS.db.prepare('UPDATE payment_notifications SET next_attempt_at=0').run();
  await Promise.all([sendDueNotifications(f.env), sendDueNotifications(f.env)]);
  assert.equal(deliveries.length, 2);
  assert.equal(deliveries[0].key, deliveries[1].key);
  assert.match(deliveries[1].body.subject, /Boas-vindas/);
  assert.match(deliveries[1].body.html, /Ana &lt;Proprietária&gt;/);
  assert.match(deliveries[1].body.html, /Bistrô &amp; Cia/);
  assert.match(deliveries[1].body.text, /29,90/);
  assert.equal((await history())[0].status, 'sent');
  assert.equal((await f.call('billing/admin/notifications/resend', uid, { id: first.id })).status, 403);
  assert.equal((await f.call('billing/admin/notifications/resend', admin, { id: first.id })).status, 202);
  assert.equal((await f.call('billing/admin/notifications/resend', admin, { id: first.id })).status, 409);
  await sendDueNotifications(f.env);
  assert.notEqual(deliveries[2].key, deliveries[1].key);

  const secondDue = await approve(firstDue, '101');
  const renewal = (await history()).find(n => n.kind === 'renewal');
  assert.equal(renewal.access_until, secondDue);
  assert.equal(secondDue, firstDue + 30 * day);
  await sendDueNotifications(f.env);
  assert.match(deliveries[3].body.subject, /renovada/);
  assert.equal((await history()).length, 3);
});

test('endereços são exclusivos, mantêm links antigos e preservam a identidade interna', async t => {
  const f = fixture();
  t.mock.method(globalThis, 'fetch', f.fetchMock);
  await f.call('billing/subscription', 'alice');
  await f.call('billing/subscription', 'bob');
  await backfillMenuAddresses(f.env);
  assert.equal((await f.call('billing/menu-address?shop=alice', 'alice')).body.address, 'alice');
  assert.equal((await f.call('billing/menu-address?shop=alice', 'bob')).status, 403);
  const request = 'billing/menu-address?shop=alice';
  const proposed = 'Açaí & Café!!';
  const checked = await f.call(request + '&candidate=' + encodeURIComponent(proposed), 'alice');
  assert.deepEqual(checked.body, { address: 'acai-cafe', available: true });
  assert.equal((await f.call(request, 'alice', { address: proposed })).body.address, 'acai-cafe');
  assert.equal((await f.call('billing/menu-address?shop=bob', 'bob', { address: proposed })).status, 409);
  assert.equal((await f.call('billing/admin/menu-address?uid=alice', 'alice', { address: 'outra' })).status, 403);
  assert.equal((await f.call('billing/admin/menu-address?uid=alice', admin, { address: 'Novo Café' })).body.address, 'novo-cafe');
  assert.equal((await f.call('billing/menu-address?shop=bob', 'bob', { address: proposed })).status, 409);
  for (const endpoint of ['/loja/alice', '/cardapio/alice', '/cardapio/acai-cafe']) {
    const redirect = await worker.fetch(new Request('https://example.com' + endpoint + '?pedido=123'), f.env);
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get('Location'), 'https://example.com/cardapio/novo-cafe?pedido=123');
  }
  assert.deepEqual((await f.call('menu-address/resolve?address=novo-cafe')).body, { slug: 'alice', address: 'novo-cafe' });
  assert.equal((await f.call('billing/subscription?shop=alice', 'alice')).body.subscription.slug, 'alice');
  assert.ok(f.firestoreDocs.has('shops/alice'));
  assert.ok(!f.firestoreDocs.has('shops/novo-cafe'));
});

test('migração conserva a cobrança Pix antiga, prazo, histórico e preços individuais', () => {
  const db = new DatabaseSync(':memory:');
  for (const file of ['0001_pedidopro_billing.sql', '0002_superadmin.sql', '0003_notifications_and_menu_addresses.sql']) {
    db.exec(readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));
  }
  db.exec(`INSERT INTO billing_subscriptions(uid,slug,name,trial_until,access_until,price_cents)
    VALUES ('loja','loja','Loja',1000,2000,3990),('custom','custom','Outro',1100,2100,4790);
    INSERT INTO billing_pix(reference, uid, amount_cents, live, status, provider_id, created_at, pix_expires, payer_email, qr_code)
    VALUES ('antigo','loja',3990,1,'pending','100',1400,2400,'owner@example.test','qr-original');`);
  db.exec(readFileSync(new URL('../migrations/0004_subscription_plans.sql', import.meta.url), 'utf8'));
  const charges = db.prepare('SELECT reference,amount_cents,status,provider_id,qr_code,duration_days,method FROM billing_pix').get();
  assert.deepEqual({ ...charges }, { reference:'antigo', amount_cents:3990, status:'pending', provider_id:'100',
    qr_code:'qr-original', duration_days:30, method:'pix' });
  const shop = db.prepare("SELECT price_cents, access_until, trial_until FROM billing_subscriptions WHERE uid='loja'").get();
  assert.deepEqual({ ...shop }, { price_cents:2990, access_until:2000, trial_until:1000 });
  assert.equal(db.prepare("SELECT price_cents FROM billing_subscriptions WHERE uid='custom'").get().price_cents, 4790);
  assert.equal(db.prepare('SELECT count(*) AS count FROM payment_notifications').get().count, 0);
  db.exec("UPDATE billing_pix SET status='approved', approved_at=1600 WHERE reference='antigo'");
  assert.equal(db.prepare("SELECT access_until FROM billing_subscriptions WHERE uid='loja'").get().access_until, 2000 + 30 * day);
});

test('Checkout Pro anual valida a confirmação e renova por 365 dias uma única vez', async t => {
  const f = fixture();
  t.mock.method(globalThis, 'fetch', f.fetchMock);
  const sub = (await f.call('billing/subscription', 'alice')).body;
  assert.equal(sub.subscription.plan, 'trial');
  assert.equal(sub.plans.trial.days, 7);
  const issue = 'billing/payment?shop=alice';
  const input = { accessUntil:sub.subscription.accessUntil, plan:'annual', method:'card', amountCents:1, durationDays:1 };
  assert.equal((await f.call(issue, 'bob', input)).status, 403);
  const generated = await f.call(issue, 'alice', input);
  assert.equal(generated.status, 200);
  const pending = generated.body.pending;
  assert.equal(pending.amountCents, 29990);
  assert.equal(pending.durationDays, 365);
  assert.equal(pending.method, 'card');
  assert.match(pending.checkoutUrl, /^https:\/\/www\.mercadopago\.com\.br\/checkout\//);
  assert.equal(f.preferences[0].items[0].unit_price, 299.9);
  assert.equal(f.preferences[0].external_reference, pending.reference);
  assert.ok(f.preferences[0].payment_methods.excluded_payment_types.some(p => p.id === 'bank_transfer'));
  assert.equal((await f.call(issue, 'alice', { ...input, method:'pix' })).body.pending.reference, pending.reference);
  assert.equal(f.preferences.length, 1);
  assert.equal(f.pixApi.posts, 0);

  const payment = {
    id:100, external_reference:pending.reference, live_mode:true, payment_method_id:'visa', payment_type_id:'credit_card',
    transaction_amount:299.9, currency_id:'BRL', collector_id:99,
    status:'rejected', transaction_amount_refunded:0,
    date_created:new Date(pending.createdAt).toISOString(), date_approved:new Date().toISOString()
  };
  f.payments.set('100', payment);
  await f.notify('100');
  assert.equal(f.env.SUBSCRIPTIONS.db.prepare('SELECT provider_id FROM billing_pix').get().provider_id, null);
  payment.status = 'approved';
  const invariants = { transaction_amount:29.90, collector_id:44, external_reference:'outra', currency_id:'USD',
    payment_type_id:'debit_card', live_mode:false, date_created:new Date(pending.pixExpires + 2 * day).toISOString(),
    date_approved:new Date(Date.now() + day).toISOString(), transaction_amount_refunded:1 };
  for (const [field, value] of Object.entries(invariants)) {
    const original = payment[field];
    payment[field] = value;
    await f.notify('100');
    assert.equal((await f.call('billing/subscription', 'alice')).body.subscription.accessUntil, sub.subscription.accessUntil, field);
    payment[field] = original;
  }
  await Promise.all([f.notify('100'), f.notify('100')]);
  f.payments.set('101', { ...payment, id:101 });
  await f.notify('101');
  const renewed = (await f.call('billing/subscription', 'alice')).body;
  assert.equal(renewed.subscription.plan, 'annual');
  assert.equal(renewed.subscription.accessUntil, sub.subscription.accessUntil + 365 * day);
  assert.equal(renewed.pending, null);
  assert.equal(f.env.SUBSCRIPTIONS.db.prepare('SELECT count(*) AS count FROM payment_notifications').get().count, 1);
});

test('Pix anual e cartão mensal usam a vigência persistida, e Checkout Pro teste não libera acesso', async t => {
  const f = fixture();
  t.mock.method(globalThis, 'fetch', f.fetchMock);
  let owner = (await f.call('billing/subscription', 'alice')).body.subscription;
  const issue = method => f.call('billing/payment?shop=alice', 'alice', {
    accessUntil:owner.accessUntil, plan:method === 'pix' ? 'annual' : 'monthly', method
  });
  const first = (await issue('pix')).body.pending;
  assert.equal(first.durationDays, 365);
  assert.equal(first.amountCents, 29990);
  Object.assign(f.payments.get('100'), { status:'approved', date_approved:new Date().toISOString() });
  await f.notify('100');
  const before = owner.accessUntil;
  owner = (await f.call('billing/subscription', 'alice')).body.subscription;
  assert.equal(owner.accessUntil, before + 365 * day);

  f.env.BILLING_MODE = 'test';
  const sandbox = (await issue('card')).body.pending;
  assert.match(sandbox.checkoutUrl, /\/\/sandbox\.mercadopago\.com\.br/);
  const sandboxApproved = { id:101, external_reference:sandbox.reference, live_mode:false,
    payment_type_id:'credit_card', transaction_amount:29.9, currency_id:'BRL', collector_id:99,
    status:'approved', transaction_amount_refunded:0, date_created:new Date(sandbox.createdAt).toISOString(),
    date_approved:new Date().toISOString() };
  f.payments.set('101', sandboxApproved);
  await f.notify('101');
  const afterSandbox = (await f.call('billing/subscription', 'alice')).body;
  assert.equal(afterSandbox.subscription.accessUntil, owner.accessUntil);
  assert.equal(afterSandbox.payments.find(p => p.reference === sandbox.reference).status, 'test_approved');
  f.env.BILLING_MODE = 'live';
  const monthly = (await issue('card')).body.pending;
  assert.equal(monthly.amountCents, 2990);
  assert.equal(monthly.durationDays, 30);
  f.payments.set('102', { ...sandboxApproved, id:102, external_reference:monthly.reference, live_mode:true,
    date_created:new Date(monthly.createdAt).toISOString() });
  await f.call('billing/payment/consult?shop=alice', 'alice', { reference:monthly.reference });
  const renewed = (await f.call('billing/subscription', 'alice')).body.subscription;
  assert.equal(renewed.plan, 'monthly');
  assert.equal(renewed.accessUntil, owner.accessUntil + 30 * day);
});

test('Checkout Pro não substitui um Pix legado pendente nem muda seu valor', async t => {
  const f = fixture();
  t.mock.method(globalThis, 'fetch', f.fetchMock);
  const { accessUntil } = (await f.call('billing/subscription', 'alice')).body.subscription;
  const now = Date.now();
  f.env.SUBSCRIPTIONS.db.prepare(`INSERT INTO billing_pix
    (reference,uid,amount_cents,live,provider_id,created_at,pix_expires,payer_email,qr_code)
    VALUES ('pix-legado','alice',3990,1,'100',?,?,?,'codigo-legado')`).run(now, now + 3600000, 'alice@example.org');
  const existing = {
    id:100, external_reference:'pix-legado', live_mode:true, payment_method_id:'pix',
    transaction_amount:39.9, currency_id:'BRL', collector_id:99, status:'pending', transaction_amount_refunded:0
  };
  f.payments.set('100', existing);
  const result = await f.call('billing/payment?shop=alice', 'alice', { accessUntil, plan:'annual', method:'card' });
  assert.equal(result.status, 200);
  assert.equal(result.body.pending.reference, 'pix-legado');
  assert.equal(result.body.pending.amountCents, 3990);
  assert.equal(result.body.pending.code, 'codigo-legado');
  assert.equal(f.preferences.length, 0);
  assert.equal(f.pixApi.posts, 0);
  Object.assign(existing, { status:'approved', date_approved:new Date().toISOString() });
  await f.notify('100');
  assert.equal((await f.call('billing/subscription', 'alice')).body.subscription.accessUntil, accessUntil + 30 * day);
});
