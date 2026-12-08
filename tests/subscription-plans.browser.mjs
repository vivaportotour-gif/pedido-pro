import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { test } from 'node:test';

const require = createRequire(resolve(process.env.BILLING_TEST_DEPS || '.', 'package.json'));
const { chromium } = require('playwright-core');
const asset = file => readFileSync(new URL('../public/' + file, import.meta.url));

const firebase = {
  app: 'export const initializeApp = config => config;',
  auth: `
    const auth = {currentUser:null};
    const owner = {uid:'testowner-1',getIdToken:async ()=>'owner-token'};
    export const getAuth = () => auth;
    export function onAuthStateChanged(_,listener) { queueMicrotask(()=>listener(auth.currentUser)); }
    export async function createUserWithEmailAndPassword() { auth.currentUser=owner; return {user:owner}; }
    export const signInWithEmailAndPassword = createUserWithEmailAndPassword;
    export const sendPasswordResetEmail = () => {};
    export const signOut = async () => { auth.currentUser=null; };
  `,
  firestore: `
    const values = new Map();
    const snap = key => ({exists:()=>values.has(key), data:()=>values.get(key)});
    export const getFirestore = () => ({});
    export const doc = (_, ...path) => path.join('/');
    export const getDoc = async key => snap(key);
    export const getDocFromServer = getDoc;
    export const getDocsFromServer = async () => ({docs:[],metadata:{fromCache:false}});
    export const setDoc = async (key, data) => values.set(key,data);
    export const runTransaction = async (_, work) => work({get:getDoc,set:setDoc});
    export const collection = doc, addDoc = doc, onSnapshot = () => () => {}, serverTimestamp = doc, updateDoc = doc;
  `
};

test('cadastro abre os três planos em telas móvel e desktop e oferece o Checkout Pro', async () => {
  const browser = await chromium.launch({
    executablePath: process.env.PEDIDO_CHROMIUM || '/usr/bin/chromium', args: ['--no-sandbox']
  });
  try {
    for (const width of [360, 1440]) {
      const page = await browser.newPage({ viewport:{ width, height:900 } });
      const errors = [];
      const issued = [];
      page.on('pageerror', error => errors.push(error.message));
      const accessUntil = Date.now() + 7 * 86400000;
      const billing = {
        subscription:{ uid:'testowner-1', slug:'cafe-testow', plan:'trial', status:'trial', priceCents:2990,
          accessUntil, trialUntil:accessUntil },
        plans:{ trial:{days:7,amountCents:0}, monthly:{days:30,amountCents:2990}, annual:{days:365,amountCents:29990} },
        pending:null, payments:[], mode:'live'
      };
      await page.route('**/*', async route => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.hostname === 'www.gstatic.com') {
          const file = url.pathname.match(/firebase-(app|auth|firestore)\.js$/)?.[1];
          return route.fulfill({ contentType:'text/javascript', headers:{ 'Access-Control-Allow-Origin':'*' }, body:firebase[file] });
        }
        if (url.hostname !== 'pedido.test') return route.fulfill({ status:204 });
        switch (url.pathname) {
          case '/cadastro': return route.fulfill({ contentType:'text/html', body:asset('index.html') });
          case '/billing-ui.js': return route.fulfill({ contentType:'text/javascript', body:asset('billing-ui.js') });
          case '/api/runtime': return route.fulfill({ json:{ cloudEnabled:true } });
          case '/api/billing/subscription': return route.fulfill({ json:billing });
          case '/api/billing/menu-address': return route.fulfill({ json:{ address:'cafe' } });
          case '/api/billing/payment':
            issued.push(req.postDataJSON());
            return route.fulfill({ json:{ ...billing, pending:{
              method:'card', plan:'annual', amountCents:29990, reference:'pending-reference',
              pixExpires:Date.now()+3600000,
              checkoutUrl:'https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=preference'
            } } });
          default: return route.fulfill({ status:404 });
        }
      });
      await page.goto('https://pedido.test/cadastro');
      await page.waitForFunction(() => Boolean(window.cloudPortal));
      await page.locator('#newName').fill('Café');
      await page.locator('#newOwner').fill('Proprietária');
      await page.locator('#newEmail').fill('loja@example.test');
      await page.locator('#newPass').fill('senha-local-123');
      await page.getByRole('button',{ name:'Criar minha loja' }).click();
      const cards = page.getByRole('article', { name:/^Plano / });
      await page.getByRole('heading',{ name:'Escolha seu plano PedidoPro' }).waitFor();
      assert.equal(await cards.count(), 3);
      const content = (await cards.allInnerTexts()).map(value => value.replace(/\s+/g,' '));
      assert.match(content[0], /R\$ 0,00 \/ 7 dias/);
      assert.match(content[1], /R\$ 29,90 \/ 30 dias/);
      assert.match(content[2], /R\$ 299,90 \/ 365 dias.*Economia de R\$ 58,90/);
      const positions = await cards.evaluateAll(elements => elements.map(element => {
        const rect = element.getBoundingClientRect();
        return { top:rect.top, left:rect.left, right:rect.right };
      }));
      if (width === 360) assert.ok(positions[1].top > positions[0].top && positions[2].top > positions[1].top);
      else assert.deepEqual(positions.map(position => position.top), Array(3).fill(positions[0].top));
      assert.ok(positions.every(position => position.left >= 0 && position.right <= width), JSON.stringify({ width, positions }));
      await page.getByRole('button',{ name:'Pagar anual com cartão' }).click();
      const checkout = page.getByRole('link',{ name:'Abrir Checkout Pro' });
      await checkout.waitFor();
      assert.match(await checkout.getAttribute('href'), /^https:\/\/www\.mercadopago\.com\.br\/checkout\//);
      assert.deepEqual(issued, [{ accessUntil, plan:'annual', method:'card' }]);
      assert.equal(await page.getByRole('button',{ name:'Pagar mensal por Pix' }).count(), 0);
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally {
    await browser.close();
  }
});
