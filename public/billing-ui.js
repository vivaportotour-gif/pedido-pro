const root = () => document.getElementById('app');
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);
const money = cents => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(cents / 100);
const date = value => value ? new Intl.DateTimeFormat('pt-BR', {
  dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Sao_Paulo'
}).format(value) : '—';
const states = {
  trial: 'Período gratuito', active: 'Ativa', expired: 'Vencida', suspended: 'Suspensa',
  pending: 'Aguardando confirmação', approved: 'Aprovado', test_approved: 'Aprovado no ambiente de teste',
  cancelled: 'Cancelado', rejected: 'Recusado', refunded: 'Estornado', charged_back: 'Contestado'
};

let auth;
let firebase;
let ownerData;
let ownerFeedback = '';
let ownerBusy = false;
let ownerOffset = 0;
let ownerGeneration = 0;
let ownerTimer;

async function request(path, { user = auth.currentUser, method = 'GET', data } = {}) {
  if (!user) throw new Error('Entre com a sua conta.');
  const token = await user.getIdToken();
  const response = await fetch('/api/' + path, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
    cache: 'no-store'
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || 'Serviço de assinatura indisponível.');
  return payload;
}

function history(payments) {
  if (!payments.length) return '<p class="mt-2">Nenhum pagamento neste período.</p>';
  return '<ul class="divide-y mt-2">' + payments.map(p => `
    <li class="py-2 flex flex-wrap justify-between gap-2">
      <span>${p.name ? escapeHtml(p.name) + ' · ' : ''}${date(p.approvedAt || p.createdAt)}${p.live ? '' : ' · Teste'}</span>
      <span>${states[p.status] || 'Em processamento'} · <b>${money(p.amountCents)}</b></span>
    </li>`).join('') + '</ul>';
}

function countdown(until) {
  const remaining = Math.max(0, Math.ceil((until - Date.now()) / 60000));
  return Math.floor(remaining / 1440) + 'd ' + Math.floor(remaining % 1440 / 60) + 'h ' + remaining % 60 + 'min';
}

function ownerMarkup() {
  if (!ownerData) return `<section class="card p-5"><h2 class="text-xl font-bold">Minha assinatura</h2>
    <p class="mt-2" role="status">${escapeHtml(ownerFeedback || 'Carregando…')}</p>
    ${ownerFeedback ? '<button class="g mt-2" data-billing="refresh">Tentar novamente</button>' : ''}</section>`;
  const { subscription: s, pending, mode, payments, more } = ownerData;
  const status = s.status !== 'suspended' && s.accessUntil <= Date.now() ? 'expired' : s.status;
  const usable = pending && status !== 'suspended' && pending.pixExpires > Date.now();
  const qr = usable && pending.qr && /^[A-Za-z0-9+/=]+$/.test(pending.qr)
    ? '<img class="w-48 h-48 bg-white" alt="QR Code do Pix da assinatura" src="data:image/png;base64,' + pending.qr + '">' : '';
  return `<section class="card p-5 space-y-3">
    <h2 class="text-xl font-bold">Minha assinatura</h2>
    <div class="flex flex-wrap justify-between gap-2"><b class="text-lg">${states[status]}</b><b>${money(s.priceCents)} / 30 dias</b></div>
    <p>Vencimento: <strong>${date(s.accessUntil)}</strong></p>
    ${status === 'trial' && s.trialUntil > Date.now() ? `<p>Tempo grátis restante: <strong>${countdown(s.trialUntil)}</strong></p>` : ''}
    ${status === 'expired' || status === 'suspended' ? '<p>Novos pedidos estão pausados. Seus dados e pedidos anteriores continuam disponíveis.</p>' : ''}
    <p>Renovação por Pix, sem cobrança automática, comissão ou fidelidade.</p>
    ${mode === 'test' ? '<p class="font-semibold">Ambiente de teste. O Pix de teste não prorroga sua assinatura.</p>' : ''}
    ${mode && status !== 'suspended' ? `<div class="flex flex-wrap gap-2">
      <button class="bp" data-billing="issue" ${ownerBusy ? 'disabled' : ''}>${pending ? 'Consultar Pix' : 'Gerar Pix'}</button>
      <button class="g" data-billing="refresh" ${ownerBusy ? 'disabled' : ''}>Atualizar</button>
    </div>` : ''}
    ${pending && status !== 'suspended' ? `<div class="space-y-2"><p>${usable ? 'Pix de ' + money(pending.amountCents) + ' disponível até ' + date(pending.pixExpires) : 'Conferindo a situação do Pix anterior com o Mercado Pago.'}</p>
      ${qr}${usable && pending.code ? `<label class="block">Pix copia e cola<input readonly value="${escapeHtml(pending.code)}"></label>
        <button class="g" data-billing="copy">Copiar código</button>` : ''}</div>` : ''}
    <p role="status">${escapeHtml(ownerFeedback)}</p>
    <h3 class="font-bold">Histórico de pagamentos</h3>${history(payments)}
    ${pager(ownerOffset, more, 'owner-page')}
  </section>`;
}

function pager(offset, more, action) {
  return `<div class="flex gap-2 mt-2">${offset ? `<button class="g" data-billing="${action}" data-offset="${offset - 20}">Anterior</button>` : ''}
    ${more ? `<button class="g" data-billing="${action}" data-offset="${offset + 20}">Próxima</button>` : ''}</div>`;
}

function repaintOwner() {
  const panel = document.getElementById('billing-panel');
  if (panel) panel.innerHTML = ownerMarkup();
}

async function refreshOwner(issue = false, offset = ownerOffset) {
  if (ownerBusy) return;
  ownerBusy = true;
  ownerFeedback = '';
  const generation = ownerGeneration;
  const user = auth.currentUser;
  repaintOwner();
  try {
    let result;
    if (issue) {
      result = await request('billing/pix', {
        user, method: 'POST', data: { accessUntil: ownerData.subscription.accessUntil }
      });
      offset = 0;
    } else {
      result = await request('billing/subscription?offset=' + offset, { user });
    }
    if (generation !== ownerGeneration || auth.currentUser?.uid !== user?.uid) return;
    ownerData = result;
    ownerOffset = offset;
  } catch (error) {
    if (generation === ownerGeneration) ownerFeedback = error.message;
  } finally {
    if (generation === ownerGeneration) {
      ownerBusy = false;
      repaintOwner();
    }
  }
}

export function openBillingOwner() {
  closeBillingOwner();
  refreshOwner();
  ownerTimer = setInterval(() => {
    if (document.visibilityState === 'visible' && document.getElementById('billing-panel')) refreshOwner();
  }, 15000);
}

export function closeBillingOwner() {
  clearInterval(ownerTimer);
  ownerGeneration++;
  ownerData = null;
  ownerOffset = 0;
  ownerBusy = false;
  ownerFeedback = '';
}

export function ownerBillingPanel() {
  return '<div id="billing-panel">' + ownerMarkup() + '</div>';
}

let adminFilter = 'all';
let adminOffset = 0;
let paymentOffset = 0;
let paymentUid = '';
let paymentMonth = '';
let adminData;
let adminPayments;
let adminFeedback = '';
let importCursor = null;
let adminAuthorized = false;
let adminBusy = false;

function adminLogin(message = '') {
  root().innerHTML = `<main class="max-w-sm mx-auto mt-20 card p-5 space-y-3">
    <h1 class="text-xl font-bold">Administração PedidoPro</h1>
    <form class="space-y-2" id="billing-admin-login">
      <label class="block">E-mail<input name="email" type="email" required autocomplete="username"></label>
      <label class="block">Senha<input name="password" type="password" required autocomplete="current-password"></label>
      <button class="bp">Entrar</button>
    </form>
    <p id="billing-admin-feedback" role="status">${escapeHtml(message)}</p>
    <a class="underline" href="/">Voltar ao PedidoPro</a></main>`;
  document.getElementById('billing-admin-login').onsubmit = async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    form.querySelector('button').disabled = true;
    try {
      await firebase.signInWithEmailAndPassword(auth, data.get('email').trim(), data.get('password'));
    } catch {
      adminLogin('Não foi possível entrar. Confira seu e-mail e sua senha.');
    }
  };
}

function renderAdmin() {
  const shops = adminData?.shops || [];
  const disabled = adminBusy ? 'disabled' : '';
  root().innerHTML = `<main class="max-w-5xl mx-auto p-4 space-y-4">
    <header class="flex justify-between gap-2"><h1 class="text-2xl font-bold">Administração PedidoPro</h1>
      <button class="g" data-billing="admin-logout">Sair</button></header>
    <p role="status">${escapeHtml(adminFeedback)}</p>
    <section class="card p-4 space-y-3"><h2 class="text-lg font-bold">Estabelecimentos</h2>
      <div class="flex flex-wrap items-end gap-2"><label>Situação
      <select id="billing-filter" ${disabled}>${Object.entries({ all: 'Todas', trial: 'Gratuitas', active: 'Ativas', expired: 'Vencidas', suspended: 'Suspensas' })
        .map(([key, label]) => `<option value="${key}" ${key === adminFilter ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
      <button class="g" data-billing="admin-refresh" ${disabled}>Atualizar</button>
      <button class="g" data-billing="admin-import" ${disabled}>${importCursor ? 'Continuar importação' : 'Importar lojas existentes'}</button></div>
      ${shops.length ? shops.map(shop => `<article class="border rounded-lg p-3 space-y-2">
        <div class="flex flex-wrap justify-between gap-2"><b>${escapeHtml(shop.name)}</b><span>${states[shop.status]}</span></div>
        <p>${money(shop.priceCents)} / 30 dias · Vencimento: ${date(shop.accessUntil)}${shop.synced ? '' : ' · Sincronização pendente'}</p>
        <div class="flex flex-wrap gap-2">${[['price', 'Alterar mensalidade'], ['extend', 'Prorrogar'],
          shop.status === 'suspended' ? ['reactivate', 'Reativar'] : ['suspend', 'Suspender'], ['history', 'Ver pagamentos']]
          .map(([action, label]) => `<button class="g" data-billing="admin-shop" data-action="${action}" data-uid="${escapeHtml(shop.uid)}" ${disabled}>${label}</button>`).join('')}</div>
      </article>`).join('') : '<p>Nenhum estabelecimento nesta página.</p>'}
      ${pager(adminOffset, adminData?.more, 'admin-page')}
    </section>
    <section class="card p-4 space-y-3"><h2 class="text-lg font-bold">Faturamento mensal e pagamentos</h2>
      <label class="block">Mês<input class="max-w-xs" type="month" id="billing-month" value="${escapeHtml(paymentMonth)}" ${disabled}></label>
      ${paymentUid ? '<button class="g" data-billing="admin-clear">Mostrar todos os estabelecimentos</button>' : ''}
      ${adminPayments ? `<p><b>${money(adminPayments.total.cents)}</b> em ${adminPayments.total.count} Pix reais aprovados</p>
        ${history(adminPayments.payments)}${pager(paymentOffset, adminPayments.more, 'payment-page')}` : ''}
    </section>
  </main>`;
}

async function adminRefresh() {
  const paymentParams = new URLSearchParams({ offset: paymentOffset });
  if (paymentMonth) paymentParams.set('month', paymentMonth);
  if (paymentUid) paymentParams.set('uid', paymentUid);
  [adminData, adminPayments] = await Promise.all([
    request('billing/admin/shops?offset=' + adminOffset + '&status=' + adminFilter),
    request('billing/admin/payments?' + paymentParams)
  ]);
  paymentMonth = adminPayments.month;
}

async function adminAction(operation) {
  if (!adminAuthorized || adminBusy) return;
  adminBusy = true;
  adminFeedback = '';
  renderAdmin();
  try {
    await operation();
    await adminRefresh();
  } catch (error) {
    adminFeedback = error.message;
  } finally {
    adminBusy = false;
    if (adminAuthorized) renderAdmin();
  }
}

async function editShop({ uid, action }) {
  const shop = adminData?.shops.find(candidate => candidate.uid === uid);
  if (!shop) return;
  if (action === 'history') {
    await adminAction(() => { paymentUid = uid; paymentOffset = 0; });
    document.getElementById('billing-month')?.scrollIntoView();
    return;
  }
  let value;
  if (action === 'price' || action === 'extend') {
    const entered = prompt(action === 'price' ? 'Nova mensalidade em reais (por exemplo, 39,90)' : 'Dias a acrescentar',
      action === 'price' ? (shop.priceCents / 100).toFixed(2).replace('.', ',') : '7');
    if (entered === null) return;
    if (action === 'price' && /^\d+(?:[,.]\d{1,2})?$/.test(entered.trim())) value = Math.round(Number(entered.replace(',', '.')) * 100);
    if (action === 'extend' && /^\d+$/.test(entered.trim())) value = Number(entered);
  } else if (!confirm((action === 'suspend' ? 'Suspender ' : 'Reativar ') + shop.name + '?')) return;
  await adminAction(() => request('billing/admin/shop', {
    method: 'POST', data: { uid, action, value, version: shop.version }
  }));
}

export function setupBilling(firebaseAuth, methods) {
  auth = firebaseAuth;
  firebase = methods;
  document.addEventListener('click', async event => {
    const button = event.target.closest('button[data-billing]');
    if (!button) return;
    const offset = Number(button.dataset.offset);
    switch (button.dataset.billing) {
      case 'copy':
        try {
          await navigator.clipboard.writeText(ownerData.pending.code);
          ownerFeedback = 'Código Pix copiado.';
        } catch {
          ownerFeedback = 'Selecione e copie o código Pix no campo acima.';
        }
        repaintOwner();
        break;
      case 'issue': await refreshOwner(true); break;
      case 'refresh': await refreshOwner(); break;
      case 'owner-page': await refreshOwner(false, offset); break;
      case 'admin-logout': await firebase.signOut(auth); break;
      case 'admin-refresh': await adminAction(() => {}); break;
      case 'admin-page': await adminAction(() => { adminOffset = offset; }); break;
      case 'payment-page': await adminAction(() => { paymentOffset = offset; }); break;
      case 'admin-clear': await adminAction(() => { paymentUid = ''; paymentOffset = 0; }); break;
      case 'admin-shop': await editShop(button.dataset); break;
      case 'admin-import':
        await adminAction(async () => {
          const result = await request('billing/admin/import', { method: 'POST', data: { cursor: importCursor } });
          importCursor = result.cursor;
          adminOffset = 0;
          adminFeedback = 'Lojas processadas nesta página: ' + result.imported + '.'
            + (result.skipped.length ? ' Verificar vínculo de: ' + result.skipped.join(', ') + '.' : '')
            + (importCursor ? ' Continue para a próxima página.' : ' Importação concluída.');
        });
        break;
    }
  });
  document.addEventListener('change', event => {
    if (event.target.id === 'billing-filter') {
      const value = event.target.value;
      adminAction(() => { adminFilter = value; adminOffset = 0; });
    }
    if (event.target.id === 'billing-month') {
      const value = event.target.value;
      adminAction(() => { paymentMonth = value; paymentOffset = 0; });
    }
  });
}

export function showBillingAdmin() {
  firebase.onAuthStateChanged(auth, async user => {
    adminAuthorized = false;
    adminData = null;
    adminPayments = null;
    if (!user) return adminLogin();
    root().textContent = 'Verificando acesso…';
    try {
      await request('admin/session', { user });
      if (auth.currentUser?.uid !== user.uid) return;
      adminAuthorized = true;
      await adminAction(() => {});
    } catch {
      if (auth.currentUser?.uid !== user.uid) return;
      await firebase.signOut(auth);
      adminLogin('Acesso exclusivo do superadministrador ou verificação indisponível.');
    }
  });
}
