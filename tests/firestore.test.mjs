import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';

const require = process.env.BILLING_TEST_DEPS
  ? createRequire(join(process.env.BILLING_TEST_DEPS, 'package.json')) : createRequire(import.meta.url);
const { initializeTestEnvironment, assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const { collection, doc, getDoc, getDocs, setDoc, Timestamp, writeBatch } = require('firebase/firestore');

test('Firestore aplica o vencimento e a suspensão e preserva a operação anterior', async () => {
  const env = await initializeTestEnvironment({
    projectId: 'demo-pedido-pro',
    firestore: { rules: readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8') }
  });
  try {
    const visitor = env.unauthenticatedContext().firestore();
    const owner = env.authenticatedContext('alice').firestore();
    const stranger = env.authenticatedContext('bob').firestore();
    const access = (until, suspended = false, uid = 'alice') => ({
      ownerUid: uid, suspended, accessUntil: Timestamp.fromMillis(until), version: 1
    });
    const seedAccess = async value => env.withSecurityRulesDisabled(async context =>
      setDoc(doc(context.firestore(), 'billingAccess/loja'), value));
    const now = Date.now();
    await env.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      await setDoc(doc(db, 'shops/loja'), { ownerUid: 'alice', settings: { name: 'Loja' } });
      await setDoc(doc(db, 'owners/alice'), { slug: 'loja', ledger: [], couriers: [] });
    });
    const order = { sim: true, st: 'Novo', items: [{ id: 1 }], tot: 15, mode: 'Entrega' };
    function submit(db, id, data = order) {
      const batch = writeBatch(db);
      batch.set(doc(db, 'shops/loja/orders/' + id), data);
      batch.set(doc(db, 'shops/loja/tracking/' + id), { st: data.st, mode: 'Entrega' });
      return batch.commit();
    }

    await assertFails(submit(visitor, 'sem-assinatura'));
    await assertFails(setDoc(doc(owner, 'billingAccess/loja'), access(now + 60000)));
    await seedAccess(access(now + 60000));
    await assertSucceeds(submit(visitor, 'novo'));
    await assertFails(submit(visitor, 'invalido', { ...order, tot: -1 }));
    await assertSucceeds(getDoc(doc(visitor, 'shops/loja/tracking/novo')));
    await assertFails(getDocs(collection(visitor, 'shops/loja/tracking')));
    await assertFails(getDoc(doc(visitor, 'shops/loja/orders/novo')));
    await assertFails(getDoc(doc(stranger, 'shops/loja/orders/novo')));
    await assertFails(getDoc(doc(stranger, 'owners/alice')));
    await assertSucceeds(getDoc(doc(owner, 'shops/loja/orders/novo')));

    await seedAccess(access(now - 5000));
    await assertFails(submit(visitor, 'vencida'));
    await assertFails(submit(owner, 'vencida'));
    await assertSucceeds(getDoc(doc(visitor, 'shops/loja')));
    await assertSucceeds(getDoc(doc(owner, 'owners/alice')));
    await assertSucceeds(getDoc(doc(owner, 'shops/loja/orders/novo')));
    const manage = writeBatch(owner);
    manage.update(doc(owner, 'shops/loja/orders/novo'), { st: 'Aceito' });
    manage.set(doc(owner, 'shops/loja/tracking/novo'), { st: 'Aceito', mode: 'Entrega' });
    await assertSucceeds(manage.commit());

    await seedAccess(access(now + 60000, true));
    await assertFails(submit(visitor, 'suspensa'));
    await seedAccess(access(now + 60000, false, 'bob'));
    await assertFails(submit(visitor, 'outro-titular'));
    await seedAccess(access(now + 60000));
    await assertSucceeds(submit(visitor, 'reativada'));
    await assertFails(setDoc(doc(owner, 'billingAccess/loja'), access(now + 86400000)));
  } finally {
    await env.cleanup();
  }
});
