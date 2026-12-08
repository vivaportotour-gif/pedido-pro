export const MONTHLY_PRICE = 2990;
export const ANNUAL_PRICE = 29990;
export const CHECKOUT_ORIGIN = 'https://portalpedidopro.com.br';
export const subscriptionPlans = Object.freeze({
  trial: Object.freeze({ days: 7, amountCents: 0 }),
  monthly: Object.freeze({ days: 30, amountCents: MONTHLY_PRICE }),
  annual: Object.freeze({ days: 365, amountCents: ANNUAL_PRICE })
});

export function checkoutUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port
      || !['www.mercadopago.com.br', 'sandbox.mercadopago.com.br', 'www.mercadopago.com',
        'sandbox.mercadopago.com'].includes(url.hostname)
      || !url.pathname.startsWith('/checkout/')) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function checkoutPreference(row, origin) {
  const callback = origin + '/acesso?assinatura=retorno';
  return {
    external_reference: row.reference,
    items: [{
      id: row.plan, title: 'PedidoPro - assinatura de ' + row.duration_days + ' dias',
      quantity: 1, currency_id: 'BRL', unit_price: row.amount_cents / 100
    }],
    payer: { email: row.payer_email },
    payment_methods: {
      excluded_payment_types: ['account_money', 'ticket', 'bank_transfer', 'atm',
        'debit_card', 'prepaid_card', 'digital_currency', 'voucher', 'consumer_credits'].map(id => ({ id }))
    },
    expires: true,
    expiration_date_from: new Date(row.created_at).toISOString(),
    expiration_date_to: new Date(row.pix_expires).toISOString(),
    back_urls: { success: callback, pending: callback, failure: callback },
    auto_return: 'approved',
    notification_url: origin + '/api/billing/webhook?source_news=webhooks'
  };
}
