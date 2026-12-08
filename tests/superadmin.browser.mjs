import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { test } from 'node:test';

const require = createRequire(resolve(process.env.BILLING_TEST_DEPS || '.', 'package.json'));
const { chromium } = require('playwright-core');
const assets = file => readFileSync(new URL('../public/' + file, import.meta.url));
const firebaseAuth = `
  const auth = { currentUser: null };
  let changed;
  export const getAuth = () => auth;
  export function onAuthStateChanged(_, cb) {
    changed = cb;
    globalThis.firebaseObserverReady = true;
    if (!new URL(location.href).searchParams.has('stallObserver')) queueMicrotask(() => cb(auth.currentUser));
    return () => { changed = null; };
  }
  export async function signInWithEmailAndPassword(_, email, password) {
    if (password !== 'local-test-password') throw new Error('Invalid credentials');
    auth.currentUser = { uid: email, getIdToken: async refresh => {
      if (globalThis.failFirebaseToken) throw new Error('local token failure');
      if (refresh && globalThis.stallFreshToken) {
        return new Promise(resolve => { globalThis.releaseFreshToken = () => resolve(email + ':fresh'); });
      }
      return refresh ? email + ':fresh' : email;
    } };
    if (globalThis.duplicateObserver) queueMicrotask(() => changed({ ...auth.currentUser }));
    return { user: auth.currentUser };
  }
  export async function signOut() {
    if (globalThis.stallSignOut) await new Promise(resolve => { globalThis.releaseSignOut = resolve; });
    auth.currentUser = null;
    queueMicrotask(() => changed(null));
  }
`;

test('Superadmin em sessão limpa: login, autorização, recuperação de falhas e Diagnóstico Pix', async () => {
  const browser = await chromium.launch({
    executablePath: process.env.PEDIDO_CHROMIUM || '/usr/bin/chromium', args: ['--no-sandbox']
  });
  try {
    const page = await browser.newPage();
    await page.clock.install();
    await page.addInitScript(() => { AbortSignal.timeout = undefined; });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    let authUnavailable = true;
    let notificationQueued = false;
    let hangResponse = false;
    let releaseResponse;
    let responseStarted;
    let checks = 0;
    let requireFresh = false;
    let reportsUnavailable = true;
    let runtimeUnavailable = true;
    let firestoreLoads = 0;
    const shop = { uid: 'loja', name: 'Loja interna', status: 'active', priceCents: 3990, synced: true };
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (url.hostname === 'www.gstatic.com') {
        if (path.endsWith('firebase-firestore.js')) firestoreLoads++;
        const body = path.endsWith('firebase-app.js') ? 'export const initializeApp = () => ({})' : firebaseAuth;
        return route.fulfill({ contentType: 'text/javascript', headers: { 'Access-Control-Allow-Origin': '*' }, body });
      }
      if (url.hostname !== 'pedido.test') return route.fulfill({ status: 204 });
      if (path === '/superadmin/') return route.fulfill({ contentType: 'text/html', body: assets('index.html') });
      if (path === '/superadmin-app.js') return route.fulfill({ contentType: 'text/javascript', body: assets('billing-ui.js') });
      if (path === '/superadmin.css') return route.fulfill({ contentType: 'text/css', body: assets('superadmin.css') });
      if (path === '/api/runtime') {
        if (runtimeUnavailable) return route.fulfill({ status: 503 });
        return route.fulfill({ json: { cloudEnabled: true } });
      }
      if (path === '/api/admin/session') {
        checks++;
        const token = route.request().headers().authorization;
        if (requireFresh && token === 'Bearer admin@example.test') return route.fulfill({ status: 401, json: { ok: false } });
        if (!['Bearer admin@example.test', 'Bearer admin@example.test:fresh'].includes(token)) return route.fulfill({ status: 403, json: { ok: false } });
        if (authUnavailable) return route.fulfill({ status: 503, json: { ok: false } });
        if (hangResponse) {
          await new Promise(resolve => { releaseResponse = resolve; responseStarted(); });
          await route.fulfill({ json: { ok: true, role: 'superadmin' } }).catch(() => {});
          return;
        }
        return route.fulfill({ json: { ok: true, role: 'superadmin' } });
      }
      if (path === '/api/billing/admin/shops') return route.fulfill({ json: { shops: [shop] } });
      if (path === '/api/billing/admin/payments') return route.fulfill({ json: {
        month: '2026-12', total: { cents: 0, count: 0 }, payments: []
      } });
      if (path === '/api/billing/admin/audit') return route.fulfill({ json: { actions: [] } });
      if (path === '/api/billing/admin/dashboard') {
        if (reportsUnavailable) return route.fulfill({ status: 503, body: 'upstream unavailable' });
        return route.fulfill({ json: { month: '2026-12', total: 1, active: 1, trial: 0, expired: 0,
          suspended: 0, estimatedCents: 3990, receivedCents: 0, series: [], recent: [] } });
      }
      if (path === '/api/billing/admin/notifications') return route.fulfill({ json:{
        notifications:[{ id:'mail-1', kind:'welcome', shop_name:'Loja interna', recipient:'owner@example.test',
          amount_cents:3990, status:'sent', can_resend:!notificationQueued }], more:false
      } });
      if (path === '/api/billing/admin/notifications/resend') {
        assert.deepEqual(route.request().postDataJSON(), { id:'mail-1' });
        notificationQueued = true;
        return route.fulfill({ status:202, json:{ queued:true } });
      }
      if (path === '/api/billing/admin/pix-diagnostic') return route.fulfill({ json: {
        accountId: '111', configuredId: '222', pending: { status: 'found', collectorId: '333', mode: 'live' },
        accountMatchesConfiguration: false, paymentMatchesConfiguration: false, belongsToAnotherAccount: true
      } });
      return route.fulfill({ status: 404 });
    });
    const signIn = async (email, password = 'local-test-password') => {
      await page.getByLabel('E-mail').fill(email);
      await page.getByLabel('Senha').fill(password);
      await page.getByRole('button', { name: 'Entrar', exact: true }).click();
    };
    await page.goto('https://pedido.test/superadmin/');
    await page.getByText('Não foi possível conectar ao Superadmin.').waitFor();
    runtimeUnavailable = false;
    await page.getByRole('button', { name: 'Tentar novamente' }).click();
    await signIn('admin@example.test', 'invalid');
    await page.getByText('Não foi possível entrar. Confira seu e-mail e sua senha.').waitFor();
    await page.evaluate(() => { globalThis.stallSignOut = true; globalThis.duplicateObserver = true; });
    const beforeDenial = checks;
    await signIn('owner@example.test');
    await page.getByText('Acesso exclusivo do superadministrador.').waitFor();
    assert.equal(checks - beforeDenial, 1);
    await page.evaluate(() => { globalThis.stallSignOut = false; globalThis.releaseSignOut(); });
    await page.evaluate(() => { globalThis.failFirebaseToken = true; });
    const checksBeforeToken = checks;
    await signIn('admin@example.test');
    await page.getByText(/Não foi possível obter o ID Token do Firebase/).waitFor();
    assert.equal(checks, checksBeforeToken);
    await page.evaluate(() => { globalThis.failFirebaseToken = false; });
    await page.getByRole('button', { name: 'Tentar novamente' }).click();
    await page.getByText('Não foi possível verificar o acesso agora.').waitFor();
    authUnavailable = false;
    requireFresh = true;
    await page.evaluate(() => { globalThis.stallFreshToken = true; });
    const retry = page.getByRole('button', { name: 'Tentar novamente' });
    await retry.click();
    await page.waitForFunction(() => Boolean(globalThis.releaseFreshToken));
    await page.getByText('Verificando acesso…').waitFor();
    await page.clock.runFor(15001);
    await page.getByText(/A verificação excedeu 15 segundos/).waitFor();
    const afterTimeout = checks;
    await page.evaluate(() => { globalThis.stallFreshToken = false; globalThis.releaseFreshToken(); });
    await page.clock.runFor(50);
    assert.equal(checks, afterTimeout, 'um token atrasado não dispara outra consulta');

    requireFresh = false;
    hangResponse = true;
    const hangingRequest = new Promise(resolve => { responseStarted = resolve; });
    await retry.click();
    await hangingRequest;
    await page.clock.runFor(15001);
    await page.getByText(/A verificação excedeu 15 segundos/).waitFor();
    hangResponse = false;
    releaseResponse();
    await page.clock.runFor(50);
    assert.equal(await page.getByRole('heading', { name: 'Loja interna' }).count(), 0);

    await retry.click();
    await page.getByRole('heading', { name: 'Loja interna' }).waitFor();
    await page.getByText(/Não foi possível carregar: Visão geral/).waitFor();
    reportsUnavailable = false;
    await page.getByRole('button', { name: 'Atualizar' }).click();
    await page.getByText('Receita mensal recorrente estimada').waitFor();
    await page.getByRole('button', { name: 'Notificações', exact:true }).click();
    const notices = page.getByRole('dialog', { name:'Notificações de pagamento' });
    await notices.getByRole('button', { name:'Reenviar confirmação' }).click();
    await notices.getByText('Reenvio adicionado à fila.').waitFor();
    assert.equal(notificationQueued, true);
    await notices.getByRole('button', { name:'Fechar' }).click();
    await page.getByRole('button', { name: 'Diagnóstico Pix' }).click();
    const dialog = page.getByRole('dialog', { name: 'Diagnóstico Pix' });
    for (const id of ['111', '222', '333']) await dialog.getByText(id, { exact: true }).waitFor();
    await dialog.getByRole('button', { name: 'Fechar' }).click();
    await page.getByRole('button', { name: 'Sair', exact: true }).click();
    await page.getByRole('button', { name: 'Entrar', exact: true }).waitFor();
    await page.goto('https://pedido.test/superadmin/?stallObserver=1');
    await page.waitForFunction(() => globalThis.firebaseObserverReady === true);
    await page.getByText('Carregando administração…').waitFor();
    await page.clock.runFor(15001);
    await page.getByText('O Firebase não iniciou a sessão em 15 segundos.').waitFor();
    assert.equal(firestoreLoads, 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
