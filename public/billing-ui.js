const root = () => document.getElementById('app');
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);
const money = cents => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(cents / 100);
const date = value => value ? new Intl.DateTimeFormat('pt-BR', {
  dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Sao_Paulo'
}).format(value) : '—';
const states = {
  trial: 'Modo teste', active: 'Ativo', expired: 'Vencida', suspended: 'Suspensa',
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
let billingOwner;
let ownerMenuDialog;

const ADMIN_TIMEOUT_MS = 15000;

async function withAdminDeadline(operation) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(Object.assign(new Error('A verificação excedeu 15 segundos. Tente novamente.'), { name: 'TimeoutError' }));
          controller.abort();
        }, ADMIN_TIMEOUT_MS);
      }),
      operation(controller.signal)
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function request(path, { user = auth.currentUser, method = 'GET', data, token: suppliedToken, signal } = {}) {
  if (!user) throw new Error('Entre com a sua conta.');
  const token = suppliedToken ?? await user.getIdToken();
  const controller = new AbortController();
  const timer = signal ? null : setTimeout(() => controller.abort(), 12000);
  try {
    let response;
    try {
      response = await fetch('/api/' + path, {
        method,
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: data === undefined ? undefined : JSON.stringify(data),
        cache: 'no-store',
        signal: signal || controller.signal
      });
    } catch {
      throw Object.assign(new Error('Não houve resposta da API do PedidoPro.'), { stage: 'network' });
    }
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload) {
      throw Object.assign(new Error(payload?.error || 'Serviço temporariamente indisponível.'), {
        status: response.status, checkId: response.headers.get('X-PedidoPro-Session-Check')
      });
    }
    return payload;
  } finally {
    clearTimeout(timer);
  }
}

function history(payments) {
  if (!payments.length) return '<p class="mt-2">Nenhum pagamento neste período.</p>';
  return '<ul class="divide-y mt-2">' + payments.map(p => `
    <li class="py-2 flex flex-wrap justify-between gap-2">
      <span>${p.name ? escapeHtml(p.name) + ' · ' : ''}${date(p.approvedAt || p.createdAt)} · ${planNames[p.plan] || 'Mensal'} · ${methodName(p.method)}${p.live ? '' : ' · Teste'}</span>
      <span>${states[p.status] || 'Em processamento'} · <b>${money(p.amountCents)}</b></span>
    </li>`).join('') + '</ul>';
}

function countdown(until) {
  const remaining = Math.max(0, Math.ceil((until - Date.now()) / 60000));
  return Math.floor(remaining / 1440) + 'd ' + Math.floor(remaining % 1440 / 60) + 'h ' + remaining % 60 + 'min';
}

const planNames = { trial:'Gratuito', monthly:'Mensal', annual:'Anual' };
const methodName = method => method === 'card' ? 'Cartão de crédito' : 'Pix';
const paidPlans = [['monthly', 'Mensal', 30, 2990], ['annual', 'Anual', 365, 29990]];

function planCards(subscription, plans, enablePayment) {
  return `<div class="billing-plan-grid">
    ${[['trial','Gratuito',7,0], ...paidPlans].map(([id,label,days,price]) => {
      const annual = id === 'annual';
      const amount = id === 'monthly' ? subscription.priceCents : (plans?.[id]?.amountCents ?? price);
      return `<article aria-label="Plano ${label}" style="display:flex;flex-direction:column;gap:12px;background:#fff;color:#292524;border:2px solid ${annual ? '#ff9c4f' : 'transparent'};border-radius:18px;padding:20px;box-shadow:0 10px 26px #61200044">
        <div style="min-height:24px">${annual ? '<span style="display:inline-block;padding:4px 10px;border-radius:20px;background:#ffead8;color:#8f3000;font-weight:700;font-size:12px">Melhor custo-benefício</span>' : ''}</div>
        <h3 style="font-size:23px;font-weight:800">${label}</h3>
        <p><strong style="color:#a83c05;font-size:clamp(23px,3vw,32px);font-weight:800">${money(amount)}</strong> <span>/ ${days} dias</span></p>
        <p style="min-height:44px;color:#57534e">${annual ? 'Economia de R$ 58,90 sobre 12 mensalidades padrão.'
          : id === 'trial' ? 'Sete dias de acesso incluídos no cadastro.' : 'Acesso por 30 dias a cada pagamento aprovado.'}</p>
        <div style="display:grid;gap:8px;margin-top:auto">${id === 'trial' ? '<span style="font-weight:700">Ativado automaticamente</span>'
          : enablePayment ? `<button class="bp" data-billing="issue" data-plan="${id}" data-method="pix" ${ownerBusy ? 'disabled' : ''}>Pagar ${label.toLowerCase()} por Pix</button>
          <button class="g" data-billing="issue" data-plan="${id}" data-method="card" ${ownerBusy ? 'disabled' : ''}>Pagar ${label.toLowerCase()} com cartão</button>` : ''}</div>
      </article>`;
    }).join('')}
  </div>`;
}

function ownerMarkup() {
  if (!ownerData) return `<section class="card p-5"><h2 class="text-xl font-bold">Minha assinatura</h2>
    <p class="mt-2" role="status">${escapeHtml(ownerFeedback || 'Carregando…')}</p>
    ${ownerFeedback ? '<button class="g mt-2" data-billing="refresh">Tentar novamente</button>' : ''}</section>`;
  const { subscription: s, pending, mode, payments, plans } = ownerData;
  const paid = (payments || []).filter(p => p.live && p.status === 'approved' && p.plan === s.plan).sort((a,b)=>b.approvedAt-a.approvedAt)[0];
  const status = s.status !== 'suspended' && s.accessUntil <= Date.now() ? 'expired' : s.status;
  const statusBadge = `<span role="status" style="display:inline-block;padding:6px 14px;border-radius:20px;font-weight:700;background:${status==='active'?'#dcfce7':status==='trial'?'#fef3c7':'#fee2e2'};color:${status==='active'?'#166534':status==='trial'?'#92400e':'#991b1b'}">${states[status]}</span>`;
  const usable = pending && status !== 'suspended' && pending.pixExpires > Date.now();
  const card = pending?.method === 'card';
  const qr = usable && !card && (pending.qr || pending.code)
    ? '<div id="billing-pix-qr" role="img" aria-label="QR Code do Pix da assinatura"></div>' : '';
  return `<section class="card p-5 space-y-3">
    <div style="background:linear-gradient(160deg,#8f3000,#c54b00 60%,#e9680b);border-radius:24px;padding:clamp(14px,4vw,40px)">
      <h2 style="color:white;font-size:clamp(22px,3vw,32px);font-weight:800;text-align:center">Escolha seu plano PedidoPro</h2>
      <p style="color:#fff4eb;text-align:center;margin:8px auto 24px">Todos os planos incluem as mesmas funcionalidades de cardápio, pedidos, estoque e gestão.</p>
      ${planCards(s, plans, mode && !pending && status !== 'suspended')}
    </div>
    <div style="border:1px solid #e5e7eb;border-radius:14px;padding:18px;background:#fff"><div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:12px"><h3 class="font-bold">Seu plano atual</h3>${statusBadge}</div><p>Plano atual: <strong>${planNames[s.plan] || (status === 'trial' ? 'Gratuito' : 'Mensal')}</strong></p>
    <p>Vencimento: <strong>${date(s.accessUntil)}</strong></p>${paid ? `<p>Último pagamento aprovado: <strong>${money(paid.amountCents)}</strong> · ${methodName(paid.method)}</p><p>Pago em: <strong>${date(paid.approvedAt)}</strong></p>` : ''} </div>
    ${status === 'trial' && s.trialUntil > Date.now() ? `<p>Tempo grátis restante: <strong>${countdown(s.trialUntil)}</strong></p>` : ''}
    ${status === 'expired' || status === 'suspended' ? '<p>Seus dados e pedidos anteriores continuam disponíveis.</p>' : ''}
    <p>Pagamento avulso por Pix ou cartão de crédito. Sem renovação automática, comissão ou fidelidade.</p>
    ${mode === 'test' ? '<p class="font-semibold">Ambiente de teste. Pagamentos de teste não prorrogam a assinatura.</p>' : ''}
    ${pending && status !== 'suspended' ? `<div id="subscription-pending" class="card p-4 space-y-2">
      <h3 class="font-bold">Pagamento pendente · ${planNames[pending.plan] || 'Mensal'} · ${methodName(pending.method)}</h3>
      <p>Valor da cobrança: ${money(pending.amountCents)}${usable ? ' · Disponível até ' + date(pending.pixExpires) : ''}.</p>
      ${card && usable && pending.checkoutUrl ? `<a class="bp inline-block" href="${escapeHtml(pending.checkoutUrl)}" rel="noopener">Abrir Checkout Pro</a>` : ''}
      ${card && !pending.checkoutUrl ? '<p>O link ainda não está disponível. Consulte o pagamento para atualizar o status antes de iniciar outra cobrança.</p>' : ''}
      ${qr}${usable && !card && pending.code ? `<label class="block">Pix copia e cola<input readonly value="${escapeHtml(pending.code)}"></label>
        <button class="g" data-billing="copy">Copiar código</button>` : ''}
      <button class="g" data-billing="issue" ${ownerBusy ? 'disabled' : ''}>${card ? 'Consultar pagamento' : 'Consultar Pix'}</button>
    </div>` : ''}
    ${mode ? `<button class="g" data-billing="refresh" ${ownerBusy ? 'disabled' : ''}>Atualizar</button>` : ''}
    <p role="status">${escapeHtml(ownerFeedback)}</p>

  </section>`;
}

function pager(offset, more, action) {
  return `<div class="flex gap-2 mt-2">${offset ? `<button class="g" data-billing="${action}" data-offset="${offset - 20}">Anterior</button>` : ''}
    ${more ? `<button class="g" data-billing="${action}" data-offset="${offset + 20}">Próxima</button>` : ''}</div>`;
}

function repaintOwner() {
  const panel = document.getElementById('billing-panel');
  if (!panel) return;
  panel.innerHTML = ownerMarkup();
  paintPixQr();
}

function paintPixQr() {
  const container = document.getElementById('billing-pix-qr');
  const pending = ownerData?.pending;
  if (!container || !pending || container.childNodes.length) return;
  const fallback = () => {
    if (!pending.code || typeof window.QRCode !== 'function') return;
    container.replaceChildren();
    try {
      new window.QRCode(container, { text: pending.code, width: 192, height: 192 });
    } catch {
      container.replaceChildren();
    }
  };
  if (!pending.qr || !/^[A-Za-z0-9+/]+={0,2}$/.test(pending.qr)) {
    fallback();
    return;
  }
  const image = document.createElement('img');
  image.alt = '';
  image.className = 'w-48 h-48 bg-white';
  image.addEventListener('error', fallback, { once: true });
  image.src = 'data:image/png;base64,' + pending.qr;
  container.append(image);
}

async function refreshOwner(issue = false, offset = ownerOffset, plan = 'monthly', method = 'pix', automatic = false) {
  if (ownerBusy) return;
  ownerBusy = true;
  ownerFeedback = '';
  const generation = ownerGeneration;
  const { user, slug } = billingOwner || {};
  repaintOwner();
  try {
    if (!user || auth.currentUser?.uid !== user.uid) {
      ownerData = null;
      throw new Error('A sessão mudou. Entre novamente com a conta do proprietário.');
    }
    const shop = 'shop=' + encodeURIComponent(slug);
    let result;
    if (issue) {
      const pending = ownerData.pending;
      const endpoint = pending
        ? pending.method === 'card' ? 'billing/payment/consult?' : 'billing/pix/consult?'
        : 'billing/payment?';
      result = await request(endpoint + shop, {
        user, method: 'POST',
        data: pending ? { reference: pending.reference } : { accessUntil: ownerData.subscription.accessUntil, plan, method }
      });
      offset = 0;
    } else {
      result = await request('billing/subscription?' + shop + '&offset=' + offset, { user });
    }
    if (generation !== ownerGeneration || auth.currentUser?.uid !== user?.uid) return;
    const previous = ownerData?.subscription;
    ownerData = result;
    ownerOffset = offset;
    if (result.subscription?.status === 'active' && previous && (previous.status !== 'active' || result.subscription.accessUntil > previous.accessUntil)) ownerFeedback = 'Pagamento confirmado! Sua assinatura está ativa.';
  } catch (error) {
    if (generation === ownerGeneration) ownerFeedback = error.message;
  } finally {
    if (generation === ownerGeneration) {
      ownerBusy = false;
      repaintOwner();
      if (issue && !automatic && ownerData?.pending) document.getElementById('subscription-pending')?.scrollIntoView({ block: 'nearest' });
    }
  }
}

export function findBillingShop(user) {
  return request('billing/subscription', { user }).then(data => data.subscription.slug);
}

export function openBillingOwner(user, slug) {
  closeBillingOwner();
  billingOwner = { user, slug };
  refreshOwner();
  ownerTimer = setInterval(pollOwnerStatus, 5000);
  window.addEventListener('focus', pollOwnerStatus);
  window.addEventListener('pageshow', pollOwnerStatus);
  document.addEventListener('visibilitychange', pollOwnerStatus);
}

function pollOwnerStatus() {
  if (!billingOwner || document.visibilityState === 'hidden') return;
  if (ownerData?.pending || document.getElementById('billing-panel')) refreshOwner(Boolean(ownerData?.pending), 0, 'monthly', 'pix', true);
}

export function closeBillingOwner() {
  window.removeEventListener('focus', pollOwnerStatus);
  window.removeEventListener('pageshow', pollOwnerStatus);
  document.removeEventListener('visibilitychange', pollOwnerStatus);
  clearInterval(ownerTimer);
  ownerMenuDialog?.close();
  ownerMenuDialog = null;
  ownerGeneration++;
  billingOwner = null;
  ownerData = null;
  ownerOffset = 0;
  ownerBusy = false;
  ownerFeedback = '';
}

export function ownerBillingPanel() {
  queueMicrotask(paintPixQr);
  return '<div id="billing-panel">' + ownerMarkup() + '</div>';
}

let adminAlertTimer, adminAlertBusy=false, adminAlertSeen=null, adminAlertAudio;
async function pollAdminAlerts(){
 if(!adminAuthorized||adminAlertBusy||!auth.currentUser)return;
 const user=auth.currentUser, generation=adminGeneration;
 adminAlertBusy=true;
 try{
 const [p,d]=await Promise.all([request('billing/admin/payments',{user}),request('billing/admin/dashboard?view=monthly',{user})]);
 if(generation!==adminGeneration)return;
 const events=[...(p.payments||[]).filter(x=>x.live&&x.status==='approved').map(x=>({id:'p:'+x.reference,title:'Pagamento aprovado',body:x.name+' · R$ '+(x.amountCents/100).toFixed(2).replace('.',',')+' · '+(x.plan==='annual'?'Anual':'Mensal')})),...(d.recent||[]).map(x=>({id:'s:'+x.name+':'+x.createdAt,title:'Novo estabelecimento',body:x.name}))];
 const key='pd-admin-alerts-'+user.uid;
 if(!adminAlertSeen){try{adminAlertSeen=new Set(JSON.parse(localStorage.getItem(key)||'null')||[])}catch{adminAlertSeen=new Set()}}
 for(const e of events){if(adminAlertSeen.has(e.id))continue;adminAlertSeen.add(e.id);
 if(typeof Notification!=='undefined'&&Notification.permission==='granted'){try{new Notification(e.title,{body:e.body,tag:e.id})}catch{}}
 const notice=document.createElement('div');notice.textContent=e.title+' — '+e.body;notice.setAttribute('role','status');notice.style.cssText='position:fixed;bottom:20px;right:20px;z-index:99999;background:white;color:#222;border:1px solid #ddd;padding:16px;border-radius:10px;max-width:90vw';document.body.append(notice);setTimeout(()=>notice.remove(),10000);
 try{if(adminAlertAudio?.state==='running'){const o=adminAlertAudio.createOscillator(),g=adminAlertAudio.createGain();o.connect(g);g.connect(adminAlertAudio.destination);g.gain.value=.08;o.frequency.value=660;o.start();o.stop(adminAlertAudio.currentTime+.25)}}catch{}
 }
 localStorage.setItem(key,JSON.stringify([...adminAlertSeen].slice(-500)));
 }catch(e){console.warn('Avisos administrativos indisponíveis',e.message)}finally{adminAlertBusy=false}
}
async function enableAdminAlerts(){try{if(typeof Notification!=='undefined')await Notification.requestPermission();const AC=window.AudioContext||window.webkitAudioContext;if(AC){adminAlertAudio ||= new AC();await adminAlertAudio.resume()}await pollAdminAlerts();}catch(e){console.warn(e)}}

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
let adminGeneration = 0;
let loginNotice = '';
let observedAdminUid;
let adminObserver;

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
      const credential = await withAdminDeadline(() =>
        firebase.signInWithEmailAndPassword(auth, data.get('email').trim(), data.get('password')));
      if (credential?.user && auth.currentUser?.uid === credential.user.uid) observeAdminUser(auth.currentUser);
    } catch (error) {
      if (form.isConnected) adminLogin(error.name === 'TimeoutError' ? error.message
        : 'Não foi possível entrar. Confira seu e-mail e sua senha.');
    }
  };
}

const filters = {
  all: 'Todas', active: 'Ativas', trial: 'Gratuitas', expired: 'Vencidas', suspended: 'Suspensas',
  upcoming: 'Vencem em 7 dias', archived: 'Arquivadas'
};
const shopStates = { ...states, archived: 'Arquivada' };
const actions = {
  create: 'Cadastrar estabelecimento', edit: 'Editar cadastro', reset: 'Redefinir senha', diagnostic: 'Diagnóstico Pix', menu: 'Endereço do cardápio',
  price: 'Alterar mensalidade', extend: 'Prorrogar assinatura', grant: 'Conceder dias grátis',
  release: 'Liberar manualmente', suspend: 'Suspender', reactivate: 'Reativar',
  archive: 'Arquivar estabelecimento', history: 'Ver pagamentos', import: 'Importar lojas'
};
const auditStates = { completed: 'Concluída', pending: 'Pendente', failed: 'Falhou' };
const months = ['Jan','Fev','Mar','Abr','Mai','Jun','Jul','Ago','Set','Out','Nov','Dez'];
const statusColors = ['#e95513', '#ffaf72', '#687386', '#783b27'];
let dashboard, audit, adminQuery = '', auditOffset = 0, actionDialog;

function barChart(points, key, label, display) {
  const max = Math.max(1, ...points.map(p => p[key]));
  return `<figure class="sa-card"><figcaption>${label}</figcaption>
    <div class="sa-bars" role="list" aria-label="${label}">
      ${points.map((point, index) => `<div class="sa-bar" role="listitem" aria-label="${months[index]}: ${display(point[key])}" title="${months[index]}: ${display(point[key])}">
        <div class="sa-bar-track"><span style="height:${100 * point[key] / max}%"></span></div><small>${months[index]}</small>
      </div>`).join('')}
    </div></figure>`;
}

function dashboardMarkup(d) {
  if (!d) return '';
  const counts = [['Ativas', d.active], ['Gratuitas', d.trial], ['Vencidas', d.expired], ['Suspensas', d.suspended]];
  let angle = 0;
  const segments = counts.map(([, count], index) => {
    const end = angle + (d.total ? count / d.total * 100 : 0);
    const segment = statusColors[index] + ' ' + angle + '% ' + end + '%';
    angle = end;
    return segment;
  });
  return `<section class="sa-section" aria-label="Visão geral">
    <div class="sa-cards">${[['Estabelecimentos', d.total], ...counts].map(([label, count]) =>
      `<div class="sa-card sa-metric"><span>${label}</span><strong>${count}</strong></div>`).join('')}</div>
    <div class="sa-grid sa-grid-2">
      <div class="sa-card sa-metric"><span>Receita mensal recorrente estimada</span><strong>${money(d.estimatedCents)}</strong><small>Mensalidades das assinaturas ativas de hoje</small></div>
      <div class="sa-card sa-metric"><span>Faturamento recebido no mês</span><strong>${money(d.receivedCents)}</strong><small>Pix reais aprovados em ${escapeHtml(d.month)}</small></div>
    </div>
    <div class="sa-grid sa-grid-2">
      ${barChart(d.series, 'cents', 'Faturamento por mês', money)}
      <figure class="sa-card"><figcaption>Situação atual das assinaturas</figcaption>
        <div class="sa-chart-pair">
          <div class="sa-ring" aria-hidden="true" style="background:${d.total ? 'conic-gradient(' + segments.join(',') + ')' : '#f5e9e2'}"><b>${d.total}</b></div>
          <ul class="sa-legend">${counts.map(([label, count], i) => `<li><span style="background:${statusColors[i]}"></span>${label} <strong>${count}</strong></li>`).join('')}</ul>
        </div>
      </figure>
      ${barChart(d.series, 'count', 'Novos estabelecimentos por mês', n => n + ' cadastro(s)')}
      <section class="sa-card"><h2>Estabelecimentos recentes no mês</h2>
        ${d.recent.length ? `<ul class="sa-list">${d.recent.map(shop => `<li><strong>${escapeHtml(shop.name)}</strong><span>${date(shop.createdAt)}</span></li>`).join('')}</ul>` : '<p>Nenhum cadastro no mês selecionado.</p>'}
      </section>
    </div>
  </section>`;
}

function shopCards(shops, disabled) {
  if (!shops.length) return '<p>Nenhum estabelecimento encontrado.</p>';
  return shops.map(shop => {
    const options = shop.archivedAt ? ['history', 'diagnostic'] : [
      'edit','price','grant','extend','release', shop.status === 'suspended' ? 'reactivate' : 'suspend',
      'reset','history','diagnostic','menu','archive'
    ];
    return `<article class="sa-shop">
      <div class="sa-row"><h3>${escapeHtml(shop.name)}</h3><span class="sa-status sa-status-${shop.status}">${shopStates[shop.status]}</span></div>
      <p>${[shop.owner, shop.email, shop.phone].filter(Boolean).map(escapeHtml).join(' · ') || 'Sem contato cadastrado'}</p>
      <p>${planNames[shop.plan] || 'Mensal'} · Mensalidade: ${money(shop.priceCents)} · Vencimento ${date(shop.accessUntil)}${shop.synced ? '' : ' · Sincronização pendente'}</p>
      <div class="sa-row">${options.map(action =>
        `<button class="sa-button ${action === 'archive' ? 'sa-danger' : ''}" data-billing="admin-shop" data-action="${action}" data-uid="${escapeHtml(shop.uid)}" ${disabled}>${actions[action]}</button>`).join('')}</div>
    </article>`;
  }).join('');
}

function renderAdmin() {
  queueMicrotask(()=>{const b=document.getElementById('pd-enable-alerts');if(b)b.onclick=enableAdminAlerts;});
  const disabled = adminBusy ? 'disabled' : '';
  root().innerHTML = `<main class="sa">
    <header class="sa-header"><div><strong>Pedido<span>Pro</span></strong><h1>Administração</h1></div>
      <button class="sa-button" data-billing="admin-logout">Sair</button></header>
    <div class="sa-toolbar">
      <label>Período dos relatórios<input type="month" id="billing-month" value="${escapeHtml(paymentMonth)}" ${disabled}></label>
      <button class="sa-button" id="pd-enable-alerts">Ativar avisos do navegador</button><button class="sa-button" data-billing="admin-notifications" ${disabled}>E-mails de ativação / Reenviar</button>
      <button class="sa-button" data-billing="admin-refresh" ${disabled}>Atualizar</button>
      <button class="sa-button sa-primary" data-billing="admin-create" ${disabled}>Cadastrar estabelecimento</button>
    </div>
    <p class="sa-feedback" role="status">${escapeHtml(adminFeedback || (adminBusy ? 'Carregando…' : ''))}</p>
    ${dashboardMarkup(dashboard)}
    <section class="sa-card sa-section"><h2>Estabelecimentos</h2>
      <form id="billing-search" class="sa-toolbar">
        <label class="sa-search">Pesquisar<input name="q" maxlength="150" placeholder="Nome, telefone ou e-mail" value="${escapeHtml(adminQuery)}" ${disabled}></label>
        <label>Situação<select name="status" ${disabled}>${Object.entries(filters).map(([key, label]) =>
          `<option value="${key}" ${key === adminFilter ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
        <button class="sa-button" ${disabled}>Buscar</button>
        <button type="button" class="sa-button" data-billing="admin-import" ${disabled}>${importCursor ? 'Continuar importação' : 'Importar lojas existentes'}</button>
      </form>
      ${shopCards(adminData?.shops || [], disabled)}
      ${pager(adminOffset, adminData?.more, 'admin-page')}
    </section>
    <section class="sa-card sa-section" id="billing-payments"><div class="sa-row"><h2>Pagamentos</h2><button class="sa-button sa-primary" data-billing="admin-notifications" ${disabled}>Reenviar e-mail de ativação</button>
      <button class="sa-button" data-billing="admin-export" data-kind="payments" ${disabled}>Exportar pagamentos CSV</button>
      ${paymentUid ? '<button class="sa-button" data-billing="admin-clear">Mostrar todas as lojas</button>' : ''}</div>
      ${adminPayments ? `<p><b>${money(adminPayments.total.cents)}</b> em ${adminPayments.total.count} pagamentos reais aprovados</p>
        <details><summary style="cursor:pointer">Consultar registros de pagamentos</summary>${history(adminPayments.payments)}${pager(paymentOffset, adminPayments.more, 'payment-page')}</details>` : ''}
    </section>
    <section class="sa-card sa-section"><div class="sa-row"><h2>Histórico administrativo</h2>
      <button class="sa-button" data-billing="admin-export" data-kind="actions" ${disabled}>Exportar ações CSV</button></div>
      ${audit?.actions.length ? `<ul class="sa-list">${audit.actions.map(a => `<li><div><strong>${actions[a.action] || escapeHtml(a.action)}</strong>
        <span>${escapeHtml(a.name || '—')} · ${auditStates[a.status] || escapeHtml(a.status)}
          ${['grant','release','extend'].includes(a.action) ? ' · ' + Number(a.detail.value) + ' dia(s)' : ''}</span>
        ${a.reason ? `<small>${escapeHtml(a.reason)}</small>` : ''}
        ${a.status !== 'completed' && ['create','edit','reset','archive'].includes(a.action)
          ? `<button class="sa-button" data-billing="admin-retry" data-id="${escapeHtml(a.id)}">Retomar</button>` : ''}
        </div><time>${date(a.at)}</time></li>`).join('')}</ul>` : '<p>Nenhuma ação no período.</p>'}
      ${pager(auditOffset, audit?.more, 'audit-page')}
    </section>
  </main>`;
}

async function adminRefresh() {
  const period = paymentMonth ? '&month=' + encodeURIComponent(paymentMonth) : '';
  const shopParams = new URLSearchParams({ offset: adminOffset, status: adminFilter, q: adminQuery });
  const paymentParams = new URLSearchParams({ offset: paymentOffset });
  if (paymentMonth) paymentParams.set('month', paymentMonth);
  if (paymentUid) paymentParams.set('uid', paymentUid);
  const user = auth.currentUser;
  const generation = adminGeneration;
  const results = await Promise.allSettled([
    request('billing/admin/shops?' + shopParams, { user }),
    request('billing/admin/payments?' + paymentParams, { user }),
    request('billing/admin/dashboard?view=monthly' + period, { user }),
    request('billing/admin/audit?offset=' + auditOffset + period, { user })
  ]);
  if (!adminAuthorized || generation !== adminGeneration) return;
  const [shops, payments, overview, actionsResult] = results;
  if (shops.status === 'fulfilled' && Array.isArray(shops.value.shops)) adminData = shops.value;
  if (payments.status === 'fulfilled' && Array.isArray(payments.value.payments) && payments.value.total) {
    adminPayments = payments.value;
    paymentMonth = adminPayments.month;
  }
  if (overview.status === 'fulfilled' && Array.isArray(overview.value.series) && Array.isArray(overview.value.recent)) {
    dashboard = overview.value;
  }
  if (actionsResult.status === 'fulfilled' && Array.isArray(actionsResult.value.actions)) audit = actionsResult.value;
  const names = ['Estabelecimentos', 'Pagamentos', 'Visão geral', 'Histórico administrativo'];
  const failed = results.flatMap((result, index) => result.status === 'rejected' ? [names[index]] : []);
  if (failed.length) adminFeedback = 'Não foi possível carregar: ' + failed.join(', ') + '. Use Atualizar para tentar novamente.';
}

async function adminAction(operation) {
  if (!adminAuthorized || adminBusy) return;
  const generation = adminGeneration;
  adminBusy = true;
  adminFeedback = '';
  renderAdmin();
  try {
    await operation();
    if (generation === adminGeneration) await adminRefresh();
  } catch (error) {
    if (generation === adminGeneration) adminFeedback = error.message;
  } finally {
    if (generation === adminGeneration) {
      adminBusy = false;
      if (adminAuthorized) renderAdmin();
    }
  }
}

async function downloadReport(kind) {
  const params = new URLSearchParams({ kind, month: paymentMonth });
  if (kind === 'payments' && paymentUid) params.set('uid', paymentUid);
  const parts = ['\uFEFF'];
  let filename;
  for (;;) {
    const page = await request('billing/admin/export?' + params);
    if (!adminAuthorized) return;
    parts.push(page.csv);
    filename = page.file;
    if (!page.next) break;
    params.set('after', page.next);
  }
  const url = URL.createObjectURL(new Blob(parts, { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function openAction(action, shop = {}, operation) {
  if (!adminAuthorized || adminBusy) return;
  actionDialog?.remove();
  const dialog = document.createElement('dialog');
  actionDialog = dialog;
  dialog.className = 'sa-dialog';
  dialog.setAttribute('aria-labelledby', 'sa-dialog-title');
  const contact = ['create','edit'].includes(action);
  const days = ['grant','release','extend'].includes(action);
  const field = (name, label, value, extra = '') => `<label>${label}<input name="${name}" value="${escapeHtml(value)}" ${extra}></label>`;
  dialog.innerHTML = `<form>
    <h2 id="sa-dialog-title">${actions[action]}</h2>${shop.name ? `<p>${escapeHtml(shop.name)}</p>` : ''}
    ${contact ? field('name','Nome comercial',shop.name,'maxlength="100" required')
      + field('owner','Nome do proprietário',shop.owner,'maxlength="100"')
      + field('email','E-mail de acesso',shop.email,'type="email" maxlength="254" required')
      + field('phone','Telefone',shop.phone,'type="tel" maxlength="25"') : ''}
    ${action === 'create' ? '<p>O proprietário receberá um e-mail do Firebase para definir a senha.</p>' : ''}
    ${action === 'reset' ? '<p>O Firebase enviará um link ao e-mail de acesso do proprietário.</p>' : ''}
    ${action === 'price' ? field('value','Mensalidade em reais',(shop.priceCents / 100).toFixed(2).replace('.',','),'inputmode="decimal" required') : ''}
    ${days ? field('value','Dias',action === 'release' ? 30 : 7,'type="number" min="1" max="3650" required') : ''}
    ${action === 'archive' ? '<p>O acesso será desabilitado. A loja e o histórico financeiro serão preservados.</p>'
      + field('confirm','Digite ' + escapeHtml(shop.slug) + ' para confirmar','','autocomplete="off" required') : ''}
    ${days || action === 'archive' ? `<label>Motivo<textarea name="reason" maxlength="300" required>${escapeHtml(operation?.reason || '')}</textarea></label>` : ''}
    <p role="status"></p><div class="sa-row">
      <button type="button" class="sa-button" data-close>Cancelar</button>
      <button class="sa-button ${action === 'archive' ? 'sa-danger' : 'sa-primary'}">Confirmar</button>
    </div>
  </form>`;
  dialog.querySelector('[data-close]').onclick = () => dialog.close();
  dialog.addEventListener('close', () => { dialog.remove(); if (actionDialog === dialog) actionDialog = null; });
  let lastPayload, id;
  const form = dialog.querySelector('form');
  form.onsubmit = async event => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    if (action === 'price') {
      if (!/^\d+(?:[,.]\d{1,2})?$/.test(data.value.trim())) {
        form.querySelector('[role=status]').textContent = 'Informe um valor em reais.';
        return;
      }
      data.value = Math.round(Number(data.value.replace(',','.')) * 100);
    }
    if (days) data.value = Number(data.value);
    const payload = JSON.stringify(data);
    if (lastPayload !== payload) id = lastPayload === undefined && operation ? operation.id : crypto.randomUUID();
    lastPayload = payload;
    const buttons = [...form.querySelectorAll('button')];
    buttons.forEach(button => { button.disabled = true; });
    try {
      await request('billing/admin/shop', { method: 'POST', data: { ...data, action, id, uid: shop.uid, version: shop.version } });
      dialog.close();
      await adminAction(() => { adminFeedback = action === 'create' || action === 'reset'
        ? 'Operação concluída. E-mail de acesso solicitado ao Firebase.' : 'Alteração concluída.'; });
    } catch (error) {
      form.querySelector('[role=status]').textContent = error.message;
      buttons.forEach(button => { button.disabled = false; });
    }
  };
  document.body.append(dialog);
  dialog.showModal();
}

async function showPixDiagnostic(shop) {
  if (!adminAuthorized || adminBusy) return;
  const user = auth.currentUser;
  actionDialog?.remove();
  const dialog = document.createElement('dialog');
  actionDialog = dialog;
  dialog.className = 'sa-dialog';
  dialog.setAttribute('aria-labelledby', 'sa-pix-diagnostic-title');
  dialog.innerHTML = `<form method="dialog">
    <h2 id="sa-pix-diagnostic-title">Diagnóstico Pix</h2>
    <p>${escapeHtml(shop.name)}</p>
    <div data-result role="status">Consultando o Mercado Pago…</div>
    <div class="sa-row"><button class="sa-button" autofocus>Fechar</button></div>
  </form>`;
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (actionDialog === dialog) actionDialog = null;
  });
  document.body.append(dialog);
  dialog.showModal();
  const output = dialog.querySelector('[data-result]');
  const visible = () => adminAuthorized && auth.currentUser === user && dialog.isConnected && dialog.open;
  try {
    const result = await request('billing/admin/pix-diagnostic?uid=' + encodeURIComponent(shop.uid), { user });
    if (!visible()) return;
    const { accountId, configuredId, pending, accountMatchesConfiguration,
      paymentMatchesConfiguration, belongsToAnotherAccount } = result;
    const id = value => escapeHtml(value ?? 'Indisponível');
    const states = {
      no_pending: 'O estabelecimento não tem Pix pendente.',
      not_found: 'A conta autenticada não encontrou a cobrança pela referência.',
      unavailable: 'A conta autenticada não conseguiu consultar o pagamento.',
      invalid_id: 'A cobrança está pendente, mas o ID armazenado é inválido.',
      invalid_search: 'O Mercado Pago não devolveu uma busca válida.',
      ambiguous: 'A consulta não identificou uma única cobrança.',
      unverified_reference: 'O pagamento retornado não pôde ser vinculado à cobrança pendente.',
      invalid_collector: 'A consulta não retornou um ID de recebedor válido.'
    };
    output.innerHTML = `<dl class="sa-pix-diagnostic">
      <div><dt>Conta autenticada no Mercado Pago</dt><dd>${id(accountId)}</dd></div>
      <div><dt>MP_COLLECTOR_ID configurado</dt><dd>${id(configuredId)}</dd></div>
      <div><dt>Recebedor da cobrança pendente${pending.mode === 'test' ? ' (teste)' : ''}</dt><dd>${id(pending.collectorId)}</dd></div>
    </dl>
    ${accountMatchesConfiguration === false ? '<p><strong>O token autentica uma conta diferente do recebedor configurado.</strong></p>' : ''}
    ${paymentMatchesConfiguration === false ? '<p>O recebedor da cobrança difere do ID configurado.</p>' : ''}
    ${belongsToAnotherAccount === true ? '<p><strong>A cobrança pertence a outra conta do Mercado Pago.</strong></p>' : ''}
    ${belongsToAnotherAccount === false ? '<p>O recebedor da cobrança é a conta autenticada pelo token.</p>' : ''}
    ${states[pending.status] ? `<p>${states[pending.status]}</p>` : ''}
    ${!accountId ? '<p>Não foi possível identificar a conta autenticada pelo token.</p>' : ''}
    ${belongsToAnotherAccount === null && pending.status !== 'no_pending'
      ? '<p>Não foi possível confirmar se a cobrança pertence a outra conta.</p>' : ''}`;
  } catch (error) {
    if (visible()) output.textContent = error.message;
  }
}

function manageDialog(title) {
  const dialog = document.createElement('dialog');
  dialog.className = 'sa-dialog';
  const heading = document.createElement('h2');
  heading.textContent = title;
  const content = document.createElement('div');
  content.className = 'space-y-2';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'sa-button';
  close.textContent = 'Fechar';
  close.onclick = () => dialog.close();
  dialog.append(heading, content, close);
  heading.id = 'pedido-manage-title';
  dialog.setAttribute('aria-labelledby', heading.id);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
  return { dialog, content };
}

export function loadStoreMenuAddress(user, slug) {
  return request('billing/menu-address?shop=' + encodeURIComponent(slug), { user }).then(data => data.address);
}

function editMenuAddress(path, user, onChange) {
  document.querySelector('dialog[open] #pedido-manage-title')?.closest('dialog')?.close();
  const { dialog, content } = manageDialog('Endereço do cardápio');
  const visible = () => dialog.open && dialog.isConnected && auth.currentUser?.uid === user.uid;
  const form = document.createElement('form');
  form.innerHTML = `<label>Endereço personalizado<input name="address" maxlength="80" required autocomplete="off"></label>
    <p data-menu-preview></p><p role="status">Carregando…</p><button class="sa-button sa-primary" disabled>Salvar endereço</button>`;
  content.append(form);
  const input = form.elements.address;
  const status = form.querySelector('[role="status"]');
  const preview = form.querySelector('[data-menu-preview]');
  const save = form.querySelector('button');
  let timer;
  let revision = 0;
  let current = '';
  let ready = false;
  const show = (address, message) => {
    preview.textContent = address ? location.origin + '/cardapio/' + address : '';
    status.textContent = message;
  };
  input.oninput = () => {
    clearTimeout(timer);
    const check = ++revision;
    save.disabled = true;
    status.textContent = 'Verificando disponibilidade…';
    timer = setTimeout(async () => {
      try {
        const result = await request(path + '&candidate=' + encodeURIComponent(input.value), { user });
        if (!visible() || check !== revision) return;
        show(result.address, !result.address ? 'Informe letras ou números.'
          : result.available ? 'Endereço disponível.' : 'Endereço reservado para outra loja.');
        save.disabled = !ready || !result.available || result.address === current;
      } catch (error) {
        if (visible() && check === revision) status.textContent = error.message;
      }
    }, 275);
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (save.disabled || !visible()) return;
    save.disabled = true;
    input.disabled = true;
    try {
      const { address } = await request(path, { user, method: 'POST', data: { address: input.value } });
      if (!visible()) return;
      current = address;
      input.value = address;
      onChange?.(address);
      show(address, 'Endereço salvo. Links anteriores continuam funcionando.');
    } catch (error) {
      if (visible()) status.textContent = error.message;
    } finally {
      if (visible()) input.disabled = false;
    }
  };
  input.disabled = true;
  request(path, { user }).then(({ address }) => {
    if (!visible()) return;
    ready = true;
    current = address;
    input.value = address;
    input.disabled = false;
    show(address, '');
  }).catch(error => { if (visible()) status.textContent = error.message; });
  dialog.addEventListener('close', () => clearTimeout(timer), { once: true });
  return dialog;
}

export function editStoreMenuAddress(user, slug, onChange) {
  if (auth.currentUser?.uid !== user.uid) return;
  ownerMenuDialog = editMenuAddress('billing/menu-address?shop=' + encodeURIComponent(slug), user, onChange);
}

const notificationStates = {
  pending:'Na fila', sending:'Enviando', retry:'Aguardando nova tentativa',
  sent:'Aceita pelo Resend', failed:'Falhou', uncertain:'Envio inconclusivo'
};

function openNotifications() {
  if (!adminAuthorized || adminBusy) return;
  const user = auth.currentUser;
  actionDialog?.close();
  const { dialog, content } = manageDialog('Notificações de pagamento');
  actionDialog = dialog;
  const visible = () => adminAuthorized && dialog.open && auth.currentUser?.uid === user.uid;
  let offset = 0;
  let busy = false;
  async function load(message = '') {
    content.textContent = 'Carregando…';
    try {
      const { notifications, more } = await request('billing/admin/notifications?offset=' + offset, { user });
      if (!visible()) return;
      content.innerHTML = `<p role="status">${escapeHtml(message)}</p>
        ${notifications.length ? notifications.map(n => `<article class="sa-shop">
          <h3>${escapeHtml(n.shop_name)} · ${n.kind === 'welcome' ? 'Boas-vindas' : 'Renovação'}</h3>
          <p>${escapeHtml(n.recipient)} · ${money(n.amount_cents)}</p>
          <p>${escapeHtml(notificationStates[n.status] || n.status)} · ${date(n.sent_at || n.created_at)}
          ${n.resend_of ? ' · Reenvio' : ''}</p>
          ${n.last_error ? `<p>${escapeHtml(n.last_error)}</p>` : ''}
          ${n.can_resend ? `<button class="sa-button" data-resend="${escapeHtml(n.id)}">Reenviar e-mail</button>` : '<p>Reenvio indisponível neste registro; confira o envio mais recente.</p>'}
        </article>`).join('') : '<p>Nenhuma notificação registrada.</p>'}
        <div class="sa-row">${offset ? '<button class="sa-button" data-page="-20">Anterior</button>' : ''}
        ${more ? '<button class="sa-button" data-page="20">Próxima</button>' : ''}
        <button class="sa-button" data-page="0">Atualizar</button></div>`;
    } catch (error) {
      if (visible()) content.textContent = error.message;
    }
  }
  content.onclick = async event => {
    const button = event.target.closest('button');
    if (!button || busy || !visible()) return;
    busy = true;
    try {
      if (button.dataset.resend) {
        button.disabled = true;
        await request('billing/admin/notifications/resend', {
          user, method:'POST', data:{ id:button.dataset.resend }
        });
        await load('Reenvio adicionado à fila.');
      } else if (button.dataset.page !== undefined) {
        offset += Number(button.dataset.page);
        await load();
      }
    } catch (error) {
      if (visible()) await load(error.message);
    } finally {
      busy = false;
    }
  };
  load();
}

async function editShop({ uid, action }) {
  const shop = adminData?.shops.find(candidate => candidate.uid === uid);
  if (!shop) return;
  if (action === 'diagnostic') return showPixDiagnostic(shop);
  if (action === 'menu' && adminAuthorized) {
    actionDialog?.close();
    actionDialog = editMenuAddress('billing/admin/menu-address?uid=' + encodeURIComponent(uid), auth.currentUser);
    return;
  }
  if (action === 'history') {
    await adminAction(() => { paymentUid = uid; paymentOffset = 0; });
    document.getElementById('billing-payments')?.scrollIntoView();
    return;
  }
  openAction(action, shop);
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
      case 'issue': await refreshOwner(true, ownerOffset, button.dataset.plan, button.dataset.method); break;
      case 'refresh': await refreshOwner(); break;
      case 'owner-page': await refreshOwner(false, offset); break;
      case 'admin-logout': await firebase.signOut(auth); break;
      case 'admin-retry': {
        const operation = audit?.actions.find(a => a.id === button.dataset.id);
        if (operation) openAction(operation.action, {
          uid: operation.uid, slug: operation.slug, name: operation.name, ...operation.detail
        }, operation);
        break;
      }
      case 'admin-create': openAction('create'); break;
      case 'admin-export': await adminAction(() => downloadReport(button.dataset.kind)); break;
      case 'audit-page': await adminAction(() => { auditOffset = offset; }); break;
      case 'admin-notifications': openNotifications(); break;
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
  document.addEventListener('submit', event => {
    if (event.target.id !== 'billing-search') return;
    event.preventDefault();
    const form = new FormData(event.target);
    adminAction(() => { adminQuery = form.get('q').trim(); adminFilter = form.get('status'); adminOffset = 0; });
  });
  document.addEventListener('change', event => {
    if (event.target.id === 'billing-month') {
      const value = event.target.value;
      adminAction(() => { paymentMonth = value; paymentOffset = 0; auditOffset = 0; });
    }
  });
}

function showAdminRetry(message, retry, canSignOut = false) {
  root().innerHTML = `<main class="sa"><section class="sa-card"><h1>Administração PedidoPro</h1>
    <p role="alert"></p>
    <button class="sa-button">Tentar novamente</button>
    ${canSignOut ? '<button class="sa-button" data-billing="admin-logout">Sair</button>' : ''}</section></main>`;
  root().querySelector('[role="alert"]').textContent = message;
  root().querySelector('button').onclick = retry;
}

async function verifyAdminSession(user, generation) {
  root().textContent = 'Verificando acesso…';
  try {
    const session = await withAdminDeadline(async signal => {
      const check = async refresh => {
        let token;
        try {
          token = await user.getIdToken(refresh);
          if (typeof token !== 'string' || !token) throw new Error('Token indisponível');
        } catch {
          throw Object.assign(new Error('Não foi possível obter o ID Token do Firebase. A verificação ainda não foi enviada ao Worker.'), {
            stage: 'token'
          });
        }
        if (signal.aborted || generation !== adminGeneration) return null;
        return request('admin/session', { user, token, signal });
      };
      try {
        return await check(false);
      } catch (error) {
        if (error.status === 401 && !signal.aborted && generation === adminGeneration) return check(true);
        throw error;
      }
    });
    if (generation !== adminGeneration) return;
    if (session?.role !== 'superadmin' || session.ok !== true) throw new Error('Verificação inesperada.');
  } catch (error) {
    if (generation !== adminGeneration) return;
    if (error.status === 401 || error.status === 403) {
      loginNotice = error.status === 403 ? 'Acesso exclusivo do superadministrador.' : 'Sessão inválida. Entre novamente.';
      showAdminRetry(loginNotice, () => location.reload(), true);
      Promise.resolve().then(() => firebase.signOut(auth)).catch(() => {});
      return;
    }
    const known = error.stage === 'token' || error.stage === 'network' || error.name === 'TimeoutError';
    const checkCode = /^[a-f0-9-]{36}$/i.test(error.checkId || '') ? ' Código da verificação: ' + error.checkId + '.' : '';
    showAdminRetry((known ? error.message : 'Não foi possível verificar o acesso agora.') + checkCode,
      () => verifyAdminSession(user, generation), true);
    return;
  }
  adminAuthorized = true;
  clearInterval(adminAlertTimer); adminAlertTimer=setInterval(pollAdminAlerts,15000); pollAdminAlerts();
  await adminAction(() => {});
}

function observeAdminUser(user) {
  const uid = user?.uid ?? null;
  if (uid === observedAdminUid) return;
  observedAdminUid = uid;
  const generation = ++adminGeneration;
  clearInterval(adminAlertTimer); adminAlertSeen=null;
  adminAuthorized = false;
  adminBusy = false;
  adminData = null;
  adminPayments = null;
  dashboard = null;
  audit = null;
  actionDialog?.close();
  if (!user) {
    adminLogin(loginNotice);
    loginNotice = '';
    return;
  }
  return verifyAdminSession(user, generation);
}


export function showBillingAdmin() {
  if (adminObserver) return;
  let initialized = false;
  let expired = false;
  const timer = setTimeout(() => {
    if (initialized) return;
    expired = true;
    adminObserver?.();
    showAdminRetry('O Firebase não iniciou a sessão em 15 segundos.', () => location.reload());
  }, ADMIN_TIMEOUT_MS);
  adminObserver = firebase.onAuthStateChanged(auth, user => {
    if (expired) return;
    if (!initialized) {
      initialized = true;
      clearTimeout(timer);
    }
    observeAdminUser(user);
  });
}
