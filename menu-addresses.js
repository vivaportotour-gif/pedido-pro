const sql = (env, statement, ...params) => env.SUBSCRIPTIONS.prepare(statement).bind(...params);
const ADDRESS = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_LENGTH = 60;

export function normalizeMenuAddress(value) {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, MAX_LENGTH).replace(/-+$/g, '');
}

export async function currentMenuAddress(env, slug) {
  return (await sql(env, 'SELECT address FROM menu_current WHERE shop_slug=?', slug).first())?.address ?? null;
}

export async function menuAvailability(env, slug, candidate) {
  const address = normalizeMenuAddress(candidate);
  if (!ADDRESS.test(address)) return { address, available: false };
  const row = await sql(env, 'SELECT shop_slug FROM menu_addresses WHERE address=?', address).first();
  return { address, available: !row || row.shop_slug === slug };
}

export async function saveMenuAddress(env, slug, address, automatic = false) {
  const conflict = automatic ? 'DO NOTHING' : 'DO UPDATE SET address=excluded.address';
  const [, selected] = await env.SUBSCRIPTIONS.batch([
    sql(env, `INSERT INTO menu_addresses(address,shop_slug) SELECT ?,?
      WHERE ?=0 OR NOT EXISTS(SELECT 1 FROM menu_current WHERE shop_slug=?)
      ON CONFLICT(address) DO NOTHING`, address, slug, Number(automatic), slug),
    sql(env, `INSERT INTO menu_current(shop_slug,address)
      SELECT shop_slug,address FROM menu_addresses WHERE address=? AND shop_slug=?
      ON CONFLICT(shop_slug) ${conflict}`, address, slug)
  ]);
  if (!automatic && !selected.meta.changes) return null;
  return currentMenuAddress(env, slug);
}

export async function ensureMenuAddress(env, row) {
  const current = await currentMenuAddress(env, row.slug);
  if (current) return current;
  const base = normalizeMenuAddress(row.name) || normalizeMenuAddress(row.slug) || 'cardapio';
  for (let attempt = 0; attempt < 3; attempt++) {
    const suffix = attempt === 0 ? '' : '-' + (attempt === 1 ? '2' : crypto.randomUUID().slice(0, 8));
    const address = base.slice(0, MAX_LENGTH - suffix.length).replace(/-+$/, '') + suffix;
    const saved = await saveMenuAddress(env, row.slug, address, true);
    if (saved) return saved;
  }
  throw new Error('Não foi possível reservar o endereço do cardápio');
}

export async function backfillMenuAddresses(env) {
  const { results } = await sql(env, `SELECT s.slug,s.name FROM billing_subscriptions s
    LEFT JOIN menu_current m ON m.shop_slug=s.slug LEFT JOIN admin_shop_profiles p ON p.uid=s.uid
    WHERE m.shop_slug IS NULL AND p.archived_at IS NULL ORDER BY s.slug LIMIT 4`).all();
  for (const row of results) {
    await ensureMenuAddress(env, row).catch(() => console.warn('Falha ao reservar endereço de cardápio.'));
  }
}

export async function resolvePublicMenu(env, path, address) {
  if (path === 'loja') {
    const current = await currentMenuAddress(env, address);
    return current ? { slug: address, address: current } : null;
  }
  return await sql(env, `SELECT a.shop_slug AS slug,m.address FROM menu_addresses a
    JOIN menu_current m ON m.shop_slug=a.shop_slug WHERE a.address=?`, address).first() ?? null;
}
