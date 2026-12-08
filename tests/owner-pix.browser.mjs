import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { test } from 'node:test';

const require = createRequire(resolve(process.env.BILLING_TEST_DEPS || '.', 'package.json'));
const { chromium } = require('playwright-core');
const asset = file => readFileSync(new URL('../public/' + file, import.meta.url));

test('proprietário de loja manual consulta referência existente e a troca de sessão fecha o painel', async () => {
  const browser = await chromium.launch({
    executablePath: process.env.PEDIDO_CHROMIUM || '/usr/bin/chromium', args: ['--no-sandbox']
  });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const requests = [];
    let address = 'loja-manual';
    const slug = 'manual-loja';
    const billing = {
      subscription: { slug, uid: 'uid-legado', status: 'active', priceCents: 3990, accessUntil: Date.now() + 86400000 },
      pending: { reference: 'referencia-existente', amountCents: 3990, code: 'pix-existente', pixExpires: Date.now() + 3600000 },
      payments: [], more: false, mode: 'live'
    };
    const mockFirebase = {
      app: 'export const initializeApp = config => config;',
      auth: `
        const auth = { currentUser: null };
        let observer;
        const session = uid => ({ uid, getIdToken: async () => uid + '-token' });
        export const getAuth = () => auth;
        export function onAuthStateChanged(_, observe) { observer = observe; queueMicrotask(() => observe(auth.currentUser)); }
        export async function signInWithEmailAndPassword() {
          auth.currentUser = session('owner');
          queueMicrotask(() => observer(auth.currentUser));
          return { user:auth.currentUser };
        }
        export const createUserWithEmailAndPassword = signInWithEmailAndPassword;
        export const sendPasswordResetEmail = () => {};
        export const signOut = async () => { auth.currentUser = null; observer(null); };
        window.switchAccount = () => { auth.currentUser = session('superadmin'); observer(auth.currentUser); };
      `,
      firestore: `
        export const getFirestore = () => ({});
        export const doc = (_, ...path) => path;
        export const getDoc = async path => ({ data: () => path[0] === 'owners' ? undefined : {
          ownerUid:'owner', settings:{ name:'Loja manual', p:'#ff6a00', l:'#ffd880', fees:{Centro:5}, cats:['Menu'] },
          products:[], toppings:[], coupons:{}
        } });
        export const getDocsFromServer = async () => ({ docs:[], metadata:{fromCache:false} });
        export const getDocFromServer = getDoc, setDoc = doc, runTransaction = doc, collection = doc,
          addDoc = doc, onSnapshot = () => () => {}, serverTimestamp = doc, updateDoc = doc;
      `
    };
    await page.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname;
      if (url.hostname === 'www.gstatic.com') {
        const family = path.match(/firebase-(app|auth|firestore)\.js$/)?.[1];
        return route.fulfill({
          contentType:'text/javascript', headers:{ 'Access-Control-Allow-Origin':'*' }, body:mockFirebase[family]
        });
      }
      if (path.endsWith('/qrcode.min.js')) return route.fulfill({
        contentType:'text/javascript',
        body:'window.QRCode = function (box, options) { window.qrLink = options.text; box.append(document.createElement("canvas")); };'
      });
      if (url.hostname !== 'pedido.test') return route.fulfill({ status:204 });
      if (path === '/acesso') return route.fulfill({ contentType:'text/html', body:asset('index.html') });
      if (path === '/billing-ui.js') return route.fulfill({ contentType:'text/javascript', body:asset('billing-ui.js') });
      if (path === '/api/runtime') return route.fulfill({ json:{ cloudEnabled:true } });
      if (path === '/api/billing/menu-address') {
        assert.equal(request.headers().authorization, 'Bearer owner-token');
        assert.equal(url.searchParams.get('shop'), slug);
        if (request.method() === 'POST') {
          assert.equal(request.postDataJSON()?.address, 'Café da Praça');
          address = 'cafe-da-praca';
        }
        if (url.searchParams.has('candidate')) {
          assert.equal(url.searchParams.get('candidate'), 'Café da Praça');
          return route.fulfill({ json:{ address:'cafe-da-praca', available:true } });
        }
        return route.fulfill({ json:{ address } });
      }
      if (path.startsWith('/api/billing/')) {
        const token = request.headers().authorization;
        requests.push({ path, shop:url.searchParams.get('shop'), token, data:request.postDataJSON() });
        if (token !== 'Bearer owner-token') {
          return route.fulfill({ status:404, json:{ error:'Nenhuma loja vinculada a esta sessão.' } });
        }
        return route.fulfill({ json:billing });
      }
      return route.fulfill({ status:404 });
    });
    await page.goto('https://pedido.test/acesso');
    await page.waitForFunction(() => Boolean(window.cloudPortal));
    await page.locator('#emailLogin').fill('loja@example.test');
    await page.locator('#passLogin').fill('senha-local');
    await page.getByRole('button', { name:'Entrar no painel' }).click();
    await page.getByRole('button', { name:'Visão geral' }).click();
    await page.getByText('https://pedido.test/cardapio/loja-manual', { exact:true }).waitFor();
    await page.getByRole('button', { name:'Personalizar endereço' }).click();
    const editor = page.getByRole('dialog', { name:'Endereço do cardápio' });
    await editor.getByLabel('Endereço personalizado').fill('Café da Praça');
    await editor.getByText('Endereço disponível.').waitFor();
    await editor.getByRole('button', { name:'Salvar endereço' }).click();
    await editor.getByText('Endereço salvo. Links anteriores continuam funcionando.').waitFor();
    await editor.getByRole('button', { name:'Fechar' }).click();
    assert.equal(await page.locator('#publicMenuLink').textContent(), 'https://pedido.test/cardapio/cafe-da-praca');
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name:'Baixar QR Code' }).click();
    assert.equal((await download).suggestedFilename(), 'cafe-da-praca-cardapio.png');
    assert.equal(await page.evaluate(() => window.qrLink), 'https://pedido.test/cardapio/cafe-da-praca');
    await page.getByRole('button', { name:'Minha assinatura' }).click();
    await page.getByRole('button', { name:'Consultar Pix' }).click();
    await page.getByLabel('Pix copia e cola').waitFor();
    assert.equal(await page.getByLabel('Pix copia e cola').inputValue(), 'pix-existente');
    await page.waitForFunction(() => !document.querySelector('[data-billing="issue"]').disabled);
    assert.ok(requests.some(r => r.path === '/api/billing/subscription' && r.shop === null && r.token === 'Bearer owner-token'));
    assert.deepEqual(requests.filter(r => r.path.includes('/pix')), [
      { path:'/api/billing/pix/consult', shop:slug, token:'Bearer owner-token', data:{ reference:'referencia-existente' } }
    ]);
    await page.evaluate(() => window.switchAccount());
    await page.getByText('Nenhuma loja vinculada a esta sessão.').waitFor();
    assert.equal(await page.getByLabel('Pix copia e cola').count(), 0);
    assert.ok(!requests.some(r => r.path.includes('/pix') && r.token !== 'Bearer owner-token'));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
