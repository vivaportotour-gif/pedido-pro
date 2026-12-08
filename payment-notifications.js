const HOUR = 3600000;
const SAFE_RETRY_WINDOW = 23 * HOUR; // Resend retains idempotency keys for 24 hours.
const LEASE_MS = 60000;
const date = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'long' });
const money = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const sql = (env, statement, ...params) => env.SUBSCRIPTIONS.prepare(statement).bind(...params);
const escape = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);

export function paymentEmail(row) {
  const welcome = row.kind === 'welcome';
  const subject = welcome ? 'Boas-vindas ao PedidoPro! Seu pagamento foi confirmado' : 'PedidoPro: sua assinatura foi renovada';
  const intro = welcome
    ? 'Seu primeiro pagamento foi confirmado. Boas-vindas ao PedidoPro!'
    : 'Recebemos o seu pagamento e sua assinatura foi renovada.';
  const amount = money.format(row.amount_cents / 100);
  const due = date.format(row.access_until);
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:#fff3eb;color:#27201c;font-family:Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 10px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fff;border-radius:14px;overflow:hidden">
<tr><td style="background:#c54b08;color:#fff;padding:22px 28px;font-size:24px;font-weight:700">PedidoPro</td></tr>
<tr><td style="padding:26px 28px"><h1 style="margin:0 0 16px;color:#a63b00;font-size:23px">${welcome ? 'Bem-vindo ao PedidoPro' : 'Renovação confirmada'}</h1>
<p>Olá, ${escape(row.contractor)}.</p><p>${intro}</p>
<table width="100%" cellpadding="10" cellspacing="0" style="background:#fff3eb;border-radius:8px;text-align:left">
<tr><th scope="row">Estabelecimento</th><td>${escape(row.shop_name)}</td></tr>
<tr><th scope="row">Valor pago</th><td>${escape(amount)}</td></tr>
<tr><th scope="row">Próximo vencimento</th><td>${escape(due)}</td></tr></table>
<p style="margin-top:24px">Equipe PedidoPro</p></td></tr></table></td></tr></table></body></html>`;
  const text = `Olá, ${row.contractor}.\n\n${intro}\n\nEstabelecimento: ${row.shop_name}\nValor pago: ${amount}\nPróximo vencimento: ${due}\n\nEquipe PedidoPro`;
  return { subject, html, text };
}

// A transport can be added for another opt-in channel without touching Pix reconciliation.
async function sendEmail(env, row) {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + env.RESEND_API_KEY,
      'Content-Type': 'application/json',
      'Idempotency-Key': row.id
    },
    body: JSON.stringify({ from: env.RESEND_FROM_EMAIL, to: [row.recipient], ...paymentEmail(row) }),
    signal: AbortSignal.timeout(8000)
  });
  if (response.ok) {
    const { id } = await response.json();
    if (typeof id !== 'string' || !id) throw new Error('Resposta do Resend inconclusiva');
    return { status: 'sent', providerId: id };
  }
  const transient = response.status >= 500 || [408, 409, 425, 429].includes(response.status);
  return { status: transient ? 'retry' : 'failed', error: 'Resend HTTP ' + response.status };
}

export async function sendDueNotifications(env) {
  if (!env.RESEND_API_KEY || !env.RESEND_FROM_EMAIL) return;
  // Customer delivery must not depend on administrative alerts (browser alerts are used instead).
  const now = Date.now();
  const oldest = now - SAFE_RETRY_WINDOW;
  await sql(env, `UPDATE payment_notifications SET status='uncertain', lease_until=NULL,
    last_error='Prazo seguro de nova tentativa expirado'
    WHERE status IN ('retry','sending') AND first_attempt_at<=? AND coalesce(lease_until,0)<=?`,
  oldest, now).run();
  const { results } = await sql(env, `SELECT * FROM payment_notifications
    WHERE channel='email' AND ((status IN ('pending','retry') AND next_attempt_at<=?)
      OR (status='sending' AND lease_until<=?))
    ORDER BY next_attempt_at,id LIMIT 8`, now, now).all();

  for (const row of results) {
    const start = Date.now();
    const lease = start + LEASE_MS;
    const claim = await sql(env, `UPDATE payment_notifications SET status='sending', attempts=attempts+1,
      first_attempt_at=coalesce(first_attempt_at,?), lease_until=?
      WHERE id=? AND attempts=? AND status=? AND (first_attempt_at IS NULL OR first_attempt_at>?)`,
    start, lease, row.id, row.attempts, row.status, start - SAFE_RETRY_WINDOW).run();
    if (!claim.meta.changes) continue;
    let delivery;
    try {
      delivery = await sendEmail(env, row);
    } catch {
      delivery = { status: 'retry', error: 'Resposta do serviço de e-mail indisponível ou inconclusiva' };
    }
    if ((row.delivery_uncertain || row.status === 'sending') && delivery.status === 'failed') delivery.status = 'uncertain';
    const uncertain = Number(delivery.status === 'retry' || delivery.status === 'uncertain');
    const next = Date.now() + Math.min(4 * HOUR, 300000 * 2 ** Math.min(row.attempts, 6));
    await sql(env, `UPDATE payment_notifications SET status=?, provider_id=?, last_error=?, sent_at=?,
      next_attempt_at=?, delivery_uncertain=?, lease_until=NULL WHERE id=? AND status='sending' AND lease_until=?`,
    delivery.status, delivery.providerId ?? null, delivery.error ?? null,
    delivery.status === 'sent' ? Date.now() : null, next, uncertain, row.id, lease).run();
  }
}

export async function notificationHistory(env, offset) {
  const { results } = await sql(env, `SELECT n.id,n.reference,n.resend_of,n.channel,n.kind,n.recipient,
    n.contractor,n.shop_name,n.amount_cents,n.access_until,n.created_at,n.status,n.attempts,n.sent_at,n.last_error,
    (n.status IN ('sent','failed') AND NOT EXISTS(SELECT 1 FROM payment_notifications r WHERE r.resend_of=n.id)) AS can_resend
    FROM payment_notifications n ORDER BY n.created_at DESC,n.id LIMIT 21 OFFSET ?`, offset).all();
  return { notifications: results.slice(0, 20), more: results.length > 20 };
}

export async function queueResend(env, id, actor) {
  const now = Date.now();
  const result = await sql(env, `INSERT INTO payment_notifications(id,reference,resend_of,channel,kind,
    recipient,contractor,shop_name,amount_cents,access_until,created_at,next_attempt_at,requested_by)
    SELECT ?,reference,id,channel,kind,recipient,contractor,shop_name,amount_cents,access_until,?,?,?
    FROM payment_notifications WHERE id=? AND status IN ('sent','failed') ON CONFLICT DO NOTHING`,
  crypto.randomUUID(), now, now, actor, id).run();
  return Boolean(result.meta.changes);
}

async function sendAdminAlerts(env) {
  // Separate durable outbox; no changes to subscription or payment records.
  await env.SUBSCRIPTIONS.prepare("CREATE TABLE IF NOT EXISTS admin_email_alerts (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, sent_at INTEGER, first_attempt INTEGER)").run();
  const cutoff = Date.UTC(2026,11,8,20,0);
  const {results} = await sql(env, `SELECT 'registration:'||s.uid AS id,p.created_at AS at,s.name AS shop,p.email AS email,p.owner_name AS owner,p.phone AS phone,NULL AS amount,NULL AS plan,NULL AS method,NULL AS due
    FROM admin_shop_profiles p JOIN billing_subscriptions s USING(uid)
    WHERE p.created_at>=? AND NOT EXISTS(SELECT 1 FROM admin_email_alerts a WHERE a.id='registration:'||s.uid AND a.sent_at IS NOT NULL)
    UNION ALL
    SELECT 'payment:'||b.reference,b.approved_at,s.name,b.payer_email,p.owner_name,p.phone,b.amount_cents,b.plan,b.method,s.access_until
    FROM billing_pix b JOIN billing_subscriptions s USING(uid) LEFT JOIN admin_shop_profiles p USING(uid)
    WHERE b.live=1 AND b.status='approved' AND b.approved_at>=? AND NOT EXISTS(SELECT 1 FROM admin_email_alerts a WHERE a.id='payment:'||b.reference AND a.sent_at IS NOT NULL)
    ORDER BY at LIMIT 8`,cutoff,cutoff).all();
  for(const row of results){
    const now=Date.now();
    await sql(env,'INSERT OR IGNORE INTO admin_email_alerts(id,created_at,first_attempt) VALUES(?,?,?)',row.id,now,now).run();
    const state=await sql(env,'SELECT * FROM admin_email_alerts WHERE id=?',row.id).first();
    if(state.sent_at||now-state.first_attempt>=SAFE_RETRY_WINDOW)continue;
    const payment=row.amount!==null;
    const subject=payment?'PedidoPro: novo pagamento aprovado':'PedidoPro: novo estabelecimento cadastrado';
    const body=[subject,'Loja: '+row.shop,'Responsável: '+(row.owner||'Não informado'),'E-mail: '+(row.email||'Não informado'),'Telefone: '+(row.phone||'Não informado'),'Data: '+date.format(row.at),...(payment?['Valor: '+money.format(row.amount/100),'Plano: '+row.plan,'Forma: '+row.method,'Vencimento: '+date.format(row.due)]:[])].join('\n');
    try {
      const response=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:'Bearer '+env.RESEND_API_KEY,'Content-Type':'application/json','Idempotency-Key':'admin-'+row.id},body:JSON.stringify({from:env.RESEND_FROM_EMAIL,to:[env.ADMIN_NOTIFICATION_EMAIL],subject,text:body}),signal:AbortSignal.timeout(8000)});
      if(response.ok)await sql(env,'UPDATE admin_email_alerts SET sent_at=? WHERE id=?',Date.now(),row.id).run();
    }catch{console.error('Falha no aviso administrativo');}
  }
}
