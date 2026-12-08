import { MONTHLY_PRICE, ANNUAL_PRICE } from './subscription-plans.js';
import { firebaseAdmin, firestore, createShopDocuments, resetOwnerPassword } from './firebase-server.js';

const DAY = 86400000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UID = /^[A-Za-z0-9_-]{1,128}$/;

const states = {
  all: 'p.archived_at IS NULL', archived: 'p.archived_at IS NOT NULL',
  suspended: 'p.archived_at IS NULL AND s.suspended = 1',
  expired: 'p.archived_at IS NULL AND s.suspended = 0 AND s.access_until <= ?',
  trial: 'p.archived_at IS NULL AND s.suspended = 0 AND s.access_until > ? AND s.trial_until > ?',
  active: 'p.archived_at IS NULL AND s.suspended = 0 AND s.access_until > ? AND s.trial_until <= ?',
  upcoming: 'p.archived_at IS NULL AND s.suspended = 0 AND s.access_until > ? AND s.access_until <= ?'
};
const fromShops = 'FROM billing_subscriptions s LEFT JOIN admin_shop_profiles p ON p.uid = s.uid';
const profileColumns = 's.*, p.created_at, p.owner_name, p.email, p.phone, p.archived_at';
const pageSize = 20;

function profile(input, fail) {
  const trim = key => typeof input[key] === 'string' ? input[key].trim() : '';
  const name = trim('name');
  const owner = trim('owner');
  const email = trim('email').toLowerCase();
  const phoneText = trim('phone');
  const phone = phoneText.replace(/\D/g, '');
  if (!name || name.length > 100 || owner.length > 100
      || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
      || (phoneText && (!/^[+()\d .-]+$/.test(phoneText) || phone.length < 8 || phone.length > 15))) {
    fail(400, 'Confira o nome, o e-mail e o telefone do estabelecimento.');
  }
  return { name, owner, email, phone };
}

function view(row, base, now) {
  return {
    ...base(row, now),
    ...(row.archived_at ? { status: 'archived' } : {}),
    createdAt: row.created_at ?? row.trial_until - 7 * DAY,
    owner: row.owner_name || '', email: row.email || '', phone: row.phone || '',
    archivedAt: row.archived_at || null
  };
}

function months(year) {
  return Array.from({ length: 12 }, (_, i) => ({
    month: String(i + 1).padStart(2, '0'),
    start: Date.UTC(year, i, 1, 3), end: Date.UTC(year, i + 1, 1, 3)
  }));
}

function csvCell(value) {
  let text = String(value ?? '');
  if (/^[\s\uFEFF]*[=+@-]|^[\t\r\n]/u.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

export async function superadminRoute({ env, request, url, user, query, json, body, fail,
  subscriptionView, syncAccess, monthBounds, offsetFrom, backfill, paymentView }) {
  const run = (sql, ...args) => query(env, sql, ...args);
  const path = url.pathname.split('/').at(-1);
  const now = Date.now();
  const byUid = uid => run(`SELECT ${profileColumns} ${fromShops} WHERE s.uid=?`, uid).first();
  const rowView = row => view(row, subscriptionView, now);
  const log = (id, uid, action, reason, detail, status = 'completed') => run(
    'INSERT INTO admin_actions(id,actor,uid,action,reason,detail,at,status) VALUES(?,?,?,?,?,?,?,?)',
    id, user.localId, uid, action, reason, JSON.stringify(detail), now, status);
  const profileWrite = (uid, createdAt, data) => run(`INSERT INTO admin_shop_profiles(uid,created_at,owner_name,email,phone)
    VALUES(?,?,?,?,?) ON CONFLICT(uid) DO UPDATE SET owner_name=excluded.owner_name,email=excluded.email,phone=excluded.phone`,
  uid, createdAt, data.owner, data.email, data.phone);

  if (request.method === 'GET' && path === 'shops') {
    const status = url.searchParams.get('status') || 'all';
    const term = (url.searchParams.get('q') || '').trim();
    if (!Object.hasOwn(states, status) || term.length > 150) fail(400, 'Filtro inválido.');
    const times = status === 'upcoming' ? [now, now + 7 * DAY]
      : ['active', 'trial'].includes(status) ? [now, now] : status === 'expired' ? [now] : [];
    const phone = term.replace(/\D/g, '');
    const { results } = await run(`SELECT ${profileColumns} ${fromShops} WHERE ${states[status]}
      AND (? = '' OR instr(lower(s.name),lower(?)) > 0 OR instr(lower(p.email),lower(?)) > 0
        OR instr(lower(p.owner_name),lower(?)) > 0 OR (? != '' AND instr(p.phone,?) > 0))
      ORDER BY ${status === 'upcoming' ? 's.access_until,' : ''} s.name COLLATE NOCASE, s.uid LIMIT ? OFFSET ?`,
    ...times, term, term, term, term, phone, phone, pageSize + 1, offsetFrom(url)).all();
    return json({ shops: results.slice(0, pageSize).map(rowView), more: results.length > pageSize });
  }

  if (request.method === 'GET' && path === 'dashboard') {
    const { month, start, end } = monthBounds(url.searchParams.get('month'));
    const series = months(Number(month.slice(0, 4)));
    const metrics = await run(`SELECT count(*) AS total,
      coalesce(sum(s.suspended = 1),0) AS suspended,
      coalesce(sum(s.suspended = 0 AND s.access_until <= ?),0) AS expired,
      coalesce(sum(s.suspended = 0 AND s.access_until > ? AND s.trial_until > ?),0) AS trial,
      coalesce(sum(s.suspended = 0 AND s.access_until > ? AND s.trial_until <= ?),0) AS active,
      coalesce(sum(CASE WHEN s.suspended = 0 AND s.access_until > ? AND s.trial_until <= ?
        THEN CASE WHEN s.plan='annual' THEN round(${ANNUAL_PRICE}/12.0) ELSE s.price_cents END ELSE 0 END),0) AS estimatedCents
      ${fromShops} WHERE p.archived_at IS NULL`, ...Array(7).fill(now)).first();
    const stamp = 'coalesce(p.created_at,s.trial_until - 604800000)';
    const bucket = expr => `strftime('%m', ${expr}/1000 - 10800, 'unixepoch')`;
    const [payments, growth, recent] = await Promise.all([
      run(`SELECT ${bucket('approved_at')} AS month, sum(amount_cents) AS cents FROM billing_pix
        WHERE live=1 AND status='approved' AND approved_at>=? AND approved_at<? GROUP BY 1`, series[0].start, series[11].end).all(),
      run(`SELECT ${bucket(stamp)} AS month, count(*) AS count ${fromShops} WHERE ${stamp}>=? AND ${stamp}<? GROUP BY 1`,
        series[0].start, series[11].end).all(),
      run(`SELECT ${profileColumns} ${fromShops} WHERE p.archived_at IS NULL AND ${stamp}>=? AND ${stamp}<?
        ORDER BY ${stamp} DESC, s.uid LIMIT 6`, start, end).all()
    ]);
    const points = series.map(({ month: m }) => ({
      month: m, cents: payments.results.find(p => p.month === m)?.cents || 0,
      count: growth.results.find(p => p.month === m)?.count || 0
    }));
    return json({ month, ...metrics, series: points,
      receivedCents: points.find(p => p.month === month.slice(5)).cents,
      recent: recent.results.map(rowView) });
  }

  if (request.method === 'GET' && path === 'audit') {
    const { start, end } = monthBounds(url.searchParams.get('month'));
    const { results } = await run(`SELECT a.*, s.name, s.slug FROM admin_actions a LEFT JOIN billing_subscriptions s USING(uid)
      WHERE a.at >= ? AND a.at < ? ORDER BY a.at DESC,a.id LIMIT ? OFFSET ?`, start, end, pageSize + 1, offsetFrom(url)).all();
    return json({ actions: results.slice(0, pageSize).map(row => ({ ...row, detail: JSON.parse(row.detail) })),
      more: results.length > pageSize });
  }

  if (request.method === 'GET' && path === 'export') {
    const { month, start, end } = monthBounds(url.searchParams.get('month'));
    const kind = url.searchParams.get('kind');
    const uid = url.searchParams.get('uid') || null;
    const after = url.searchParams.get('after') || '';
    if ((uid && !UID.test(uid)) || after.length > 128) fail(400, 'Filtro inválido.');
    let headings, rows;
    if (kind === 'payments') {
      headings = ['Referência', 'Estabelecimento', 'Valor em centavos', 'Situação', 'Ambiente', 'Data UTC', 'Plano', 'Meio', 'Dias'];
      const data = await run(`SELECT b.*,s.name FROM billing_pix b JOIN billing_subscriptions s USING(uid)
        WHERE coalesce(b.approved_at,b.created_at)>=? AND coalesce(b.approved_at,b.created_at)<?
        AND (? IS NULL OR b.uid=?) AND b.reference>? ORDER BY b.reference LIMIT 501`, start, end, uid, uid, after).all();
      rows = data.results.map(row => {
        const p = paymentView(row);
        return [p.reference, row.name, p.amountCents, p.status, p.live ? 'real' : 'teste', new Date(p.approvedAt || p.createdAt).toISOString(), p.plan, p.method, p.durationDays];
      });
    } else if (kind === 'actions') {
      headings = ['Operação', 'Estabelecimento', 'Ação', 'Motivo', 'Situação', 'Dados', 'Data UTC'];
      const data = await run(`SELECT a.*,s.name FROM admin_actions a LEFT JOIN billing_subscriptions s USING(uid)
        WHERE a.at>=? AND a.at<? AND a.id>? ORDER BY a.id LIMIT 501`, start, end, after).all();
      rows = data.results.map(a => [a.id, a.name, a.action, a.reason, a.status, a.detail, new Date(a.at).toISOString()]);
    } else {
      fail(400, 'Relatório inválido.');
    }
    const next = rows.length > 500 ? rows[499][0] : null;
    return json({ file: `pedidopro-${kind}-${month}.csv`, next,
      csv: (after ? rows.slice(0, 500) : [headings, ...rows.slice(0, 500)]).map(row => row.map(csvCell).join(';')).join('\r\n') + '\r\n' });
  }

  if (request.method !== 'POST') return null;
  const input = await body(request);
  if (path === 'import') {
    const id = crypto.randomUUID();
    if (input.cursor != null && (typeof input.cursor !== 'string' || input.cursor.length > 4096)) fail(400, 'Cursor inválido.');
    await log(id, null, 'import', '', {}, 'pending').run();
    let result;
    try {
      result = await backfill(env, input.cursor, true);
    } catch (error) {
      await run("UPDATE admin_actions SET status='failed' WHERE id=?", id).run();
      throw error;
    }
    await run("UPDATE admin_actions SET status='completed', detail=? WHERE id=?", JSON.stringify({ imported: result.imported }), id).run();
    return json(result);
  }
  if (path !== 'shop') return null;
  const { action, value, version } = input;
  const id = input.id;
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!UUID.test(id || '') || reason.length > 300) fail(400, 'Identificador ou motivo inválido.');
  const uid = action === 'create' ? 'manual_' + id.replaceAll('-', '') : input.uid;
  if (typeof uid !== 'string' || !UID.test(uid)) fail(400, 'Proprietário inválido.');
  const previous = await run('SELECT * FROM admin_actions WHERE id=?', id).first();
  if (previous && (previous.actor !== user.localId || previous.uid !== uid || previous.action !== action)) fail(409, 'Identificador em uso.');
  if (previous?.status === 'completed') {
    await syncAccess(env, uid);
    return json({ subscription: rowView(await byUid(uid)), repeated: true });
  }
  const row = await byUid(uid);
  if (action !== 'create' && !row) fail(404, 'Estabelecimento não encontrado.');
  if (row?.archived_at) fail(409, 'Estabelecimento arquivado.');

  if (['price', 'extend', 'grant', 'release', 'suspend', 'reactivate'].includes(action)) {
    if (!Number.isSafeInteger(version) || version !== row.version) fail(409, 'A assinatura mudou. Atualize a listagem.');
    let set, args;
    if (action === 'price') {
      if (!Number.isSafeInteger(value) || value < 1 || value > 10000000) fail(400, 'Mensalidade inválida.');
      set = 'price_cents=?'; args = [value];
    } else if (action === 'suspend' || action === 'reactivate') {
      set = 'suspended=?'; args = [Number(action === 'suspend')];
    } else {
      if (!reason || !Number.isSafeInteger(value) || value < 1 || value > 3650) fail(400, 'Informe os dias e o motivo.');
      const days = value * DAY;
      if (action === 'grant') {
        if (row.access_until > now && row.trial_until < row.access_until) {
          set = 'access_until=access_until+?';
          args = [days];
        } else {
          set = 'trial_until=max(trial_until,?)+?, access_until=max(trial_until,?)+?';
          args = [now, days, now, days];
        }
      } else {
        set = 'access_until=max(access_until,?)+?' + (action === 'release' ? ', suspended=0, trial_until=min(trial_until,?)' : '');
        args = action === 'release' ? [now, days, now] : [now, days];
      }
    }
    const results = await env.SUBSCRIPTIONS.batch([
      run(`INSERT INTO admin_actions(id,actor,uid,action,reason,detail,at)
        SELECT ?,?,?,?,?,?,? FROM billing_subscriptions WHERE uid=? AND version=?`, id, user.localId, uid, action,
      reason, JSON.stringify({ value, previousVersion: version }), now, uid, version),
      run(`UPDATE billing_subscriptions SET ${set}, version=version+1 WHERE uid=? AND version=?`, ...args, uid, version)
    ]);
    if (!results[0].meta.changes) fail(409, 'A assinatura mudou. Atualize a listagem.');
    await syncAccess(env, uid);
    return json({ subscription: rowView(await byUid(uid)) });
  }

  if (!['create', 'edit', 'reset', 'archive'].includes(action)) fail(400, 'Ação inválida.');
  const contact = ['create', 'edit'].includes(action) ? profile(input, fail) : null;
  const detail = contact || {};
  if (action === 'archive' && (input.confirm !== row.slug || !reason || uid === user.localId)) {
    fail(400, 'Digite o endereço da loja e informe o motivo para arquivar.');
  }
  if (previous && (previous.detail !== JSON.stringify(detail) || previous.reason !== reason)) {
    fail(409, 'A operação pendente deve ser retomada com os mesmos dados.');
  }
  if (!previous) await log(id, uid, action, reason, detail, 'pending').run();

  const lookup = async () => {
    const result = await firebaseAdmin(env, 'lookup', { localId: [uid] });
    if (result.error) fail(502, 'Não foi possível consultar a conta no Firebase.');
    return result.users?.find(account => account.localId === uid);
  };
  const authError = result => {
    if (/EMAIL_EXISTS|DUPLICATE_EMAIL/.test(result.error || '')) fail(409, 'Este e-mail já pertence a outra conta Firebase.');
    if (result.error) fail(502, 'Firebase Auth não concluiu a operação.');
  };
  const completed = () => run("UPDATE admin_actions SET status='completed' WHERE id=?", id);
  try {
    if (action === 'create') {
      let account = await lookup();
      if (!account) {
        const created = await firebaseAdmin(env, 'signUp', {
          localId: uid, email: contact.email, displayName: contact.owner || contact.name,
          password: crypto.randomUUID() + crypto.randomUUID()
        });
        account = created.error ? await lookup() : created;
        if (!account) authError(created);
      }
      if (account.email?.toLowerCase() !== contact.email) fail(409, 'Conta de criação divergente.');
      const slug = uid.replace('_', '-');
      const existing = await firestore(env, 'shops/' + slug);
      if (!existing) {
        await createShopDocuments(env, slug, uid, {
          name: { stringValue: contact.name }, p: { stringValue: '#ff6a00' }, l: { stringValue: '#fff0e4' },
          open: { booleanValue: false }, logo: { stringValue: '' },
          cats: { arrayValue: { values: [{ stringValue: 'Cardápio' }] } },
          fees: { mapValue: { fields: {} } }
        });
      } else if (existing.fields?.ownerUid?.stringValue !== uid) fail(409, 'Endereço de loja em uso.');
      const registeredAt = Date.parse(existing?.createTime) || previous?.at || now;
      await env.SUBSCRIPTIONS.batch([
        run(`INSERT INTO billing_subscriptions(uid,slug,name,trial_until,access_until,price_cents)
          VALUES(?,?,?,?,?,?) ON CONFLICT(uid) DO NOTHING`, uid, slug, contact.name, registeredAt + 7 * DAY, registeredAt + 7 * DAY, MONTHLY_PRICE),
        profileWrite(uid, registeredAt, contact)
      ]);
      await resetOwnerPassword(contact.email);
      await completed().run();
    } else if (action === 'edit') {
      if (uid === user.localId) fail(403, 'A conta do superadministrador não pode ser editada neste painel.');
      const shop = await firestore(env, 'shops/' + row.slug);
      if (shop?.fields?.ownerUid?.stringValue !== uid) fail(409, 'Vínculo da loja divergente.');
      const account = await lookup();
      if (!account) fail(404, 'Conta do proprietário não encontrada.');
      if (account.email !== contact.email || account.displayName !== contact.owner) {
        const changes = { localId: uid, email: contact.email, displayName: contact.owner };
        if (account.email !== contact.email) Object.assign(changes, {
          emailVerified: false, validSince: String(Math.floor(now / 1000))
        });
        authError(await firebaseAdmin(env, 'update', changes));
      }
      const mask = new URLSearchParams({ 'updateMask.fieldPaths': 'settings.name', 'currentDocument.updateTime': shop.updateTime });
      const changed = await firestore(env, 'shops/' + row.slug, { method: 'PATCH', query: mask,
        fields: { settings: { mapValue: { fields: { name: { stringValue: contact.name } } } } } });
      if (!changed) fail(409, 'A loja foi modificada. Repita a operação.');
      await env.SUBSCRIPTIONS.batch([
        run('UPDATE billing_subscriptions SET name=? WHERE uid=?', contact.name, uid),
        profileWrite(uid, rowView(row).createdAt, contact), completed()
      ]);
    } else if (action === 'reset') {
      if (uid === user.localId) fail(403, 'Use a recuperação normal para a conta do superadministrador.');
      const account = await lookup();
      if (!account?.email || account.disabled) fail(409, 'A conta precisa estar habilitada e ter e-mail.');
      await resetOwnerPassword(account.email);
      await completed().run();
    } else {
      const shop = await firestore(env, 'shops/' + row.slug);
      if (shop?.fields?.ownerUid?.stringValue !== uid) fail(409, 'Vínculo da loja divergente.');
      const account = await lookup();
      if (account && !account.disabled) authError(await firebaseAdmin(env, 'update', {
        localId: uid, disableUser: true, validSince: String(Math.floor(now / 1000))
      }));
      const mask = new URLSearchParams({ 'updateMask.fieldPaths': 'settings.open', 'currentDocument.updateTime': shop.updateTime });
      const changed = await firestore(env, 'shops/' + row.slug, { method: 'PATCH', query: mask,
        fields: { settings: { mapValue: { fields: { open: { booleanValue: false } } } } } });
      if (!changed) fail(409, 'A loja foi modificada. Repita a operação.');
      await env.SUBSCRIPTIONS.batch([
        run('UPDATE billing_subscriptions SET suspended=1, version=version+1 WHERE uid=?', uid),
        run(`INSERT INTO admin_shop_profiles(uid,created_at,archived_at) VALUES(?,?,?)
          ON CONFLICT(uid) DO UPDATE SET archived_at=coalesce(admin_shop_profiles.archived_at,excluded.archived_at)`,
        uid, rowView(row).createdAt, now), completed()
      ]);
    }
  } catch (error) {
    await run("UPDATE admin_actions SET status='failed' WHERE id=? AND status!='completed'", id).run();
    throw error;
  }
  if (action === 'archive' || action === 'create') await syncAccess(env, uid);
  return json({ subscription: rowView(await byUid(uid)) });
}
