import { ChannelError } from '../errors.ts';
import { fromDecimal, toDecimal } from '../money.ts';
import { header, hmac, https, rest, safeEqual } from './http.ts';
import type { ChannelDefinition, ChannelPayment, ChannelRefund } from './types.ts';

function toRefund(r: any): ChannelRefund {
  if (r.status === 'approved') return { reference: String(r.id), status: 'succeeded' };
  if (r.status === 'rejected' || r.status === 'cancelled') return { reference: String(r.id), status: 'failed', error: { code: r.status, message: 'Mercado Pago could not complete the refund' } };
  return { reference: String(r.id), status: 'pending' };
}

/** A card payment made with a token, as opposed to one made on their page. */
function toPayment(p: any): ChannelPayment {
  const reference = String(p.id);
  const card = p.card?.last_four_digits ? { network: { master: 'mastercard', debmaster: 'mastercard', debvisa: 'visa' }[p.payment_method_id as string] ?? p.payment_method_id, funding: { credit_card: 'credit', debit_card: 'debit', prepaid_card: 'prepaid' }[p.payment_type_id as string], last4: p.card.last_four_digits } : undefined;
  switch (p.status) {
    case 'approved':
    case 'refunded':
    case 'charged_back':
    case 'in_mediation':
      return { reference, card, status: 'succeeded', captured: fromDecimal(p.transaction_amount, p.currency_id) };
    case 'authorized':
      return { reference, card, status: 'authorized' };
    case 'cancelled':
      return { reference, card, status: 'canceled' };
    case 'rejected':
      return { reference, card, status: 'failed', error: { code: p.status_detail ?? 'rejected', message: 'The card was declined. Try again or pay another way.' } };
    default:
      return { reference, card, status: 'processing' };
  }
}

export const mercadoPago: ChannelDefinition = {
  id: 'mercado_pago',
  name: 'Mercado Pago',
  cards: true,
  flow: 'redirect',
  currencies: ['ARS', 'BRL', 'CLP', 'COP', 'MXN', 'PEN', 'UYU'],
  config: [
    { name: 'access_token', required: true, help: 'Access token. In test mode, use the one from your test credentials' },
    { name: 'public_key', help: 'Public key. With it, customers type their card on our checkout, with installments, instead of a page at Mercado Pago' },
    { name: 'webhook_secret', help: 'Secret signature from Your integrations > Webhooks' },
  ],
  csp: { script: ['https://sdk.mercadopago.com', 'https://http2.mlstatic.com'], frame: ['https://*.mercadopago.com', 'https://*.mercadolibre.com', 'https://http2.mlstatic.com'], connect: ['https://*.mercadopago.com', 'https://*.mercadolibre.com', 'https://http2.mlstatic.com'], img: ['https://http2.mlstatic.com'] },
  create(config, { webhookUrl }) {
    const send = rest('Mercado Pago', 'https://api.mercadopago.com', () => ({ authorization: `Bearer ${config.access_token}` }), (b) => ({ code: b?.cause?.[0]?.code ?? b?.error, message: b?.message }));
    const key = (k: string) => ({ headers: { 'x-idempotency-key': k } });

    /** A preference is the payment page; the payments made on it share our external_reference. */
    async function state(reference: string, attempt: string, page?: any): Promise<ChannelPayment> {
      const found = await send('GET', `/v1/payments/search?external_reference=${encodeURIComponent(attempt)}&sort=date_created&criteria=desc`);
      const list: any[] = found?.results ?? [];
      const paid = list.find((p) => ['approved', 'refunded', 'charged_back', 'in_mediation'].includes(p.status));
      if (paid) return { reference: String(paid.id), status: 'succeeded', captured: fromDecimal(paid.transaction_amount, paid.currency_id) };
      if (list.some((p) => ['pending', 'in_process', 'authorized'].includes(p.status))) return { reference, status: 'processing' };
      if (page?.expires && Date.parse(page.expiration_date_to) < Date.now()) return { reference, status: 'failed', error: { code: 'expired', message: 'The payment page has expired' } };
      return { reference, status: 'requires_action' }; // no payment yet, or a refused card: the page stays open
    }
    const isPayment = (reference: string) => /^\d+$/.test(reference);
    return {
      // Capturing later works only for cards typed on our checkout; their own page always charges at once.
      ...(config.public_key
        ? {
            cardForm: true as const,
            clientConfig: (p) => ({ public_key: config.public_key, amount: toDecimal(p.amount, p.currency), max_installments: p.maxInstallments ?? 1, email: p.customer?.email ?? null }),
            async capture({ reference, amount, currency, key: k }) {
              return toPayment(await send('PUT', `/v1/payments/${reference}`, { capture: true, transaction_amount: toDecimal(amount, currency) }, key(k)));
            },
          }
        : {}),
      ping: async () => void (await send('GET', '/users/me')),
      async create(p) {
        if (p.method.token !== '') {
          const t = p.method.token as any;
          return toPayment(
            await send(
              'POST',
              '/v1/payments',
              {
                token: t.id,
                payment_method_id: t.payment_method_id,
                issuer_id: t.issuer_id ?? undefined,
                installments: p.method.installments ?? 1,
                transaction_amount: toDecimal(p.amount, p.currency),
                capture: p.capture,
                description: p.description.slice(0, 256),
                external_reference: p.attempt,
                payer: { email: p.customer?.email ?? t.email },
                notification_url: https(webhookUrl),
              },
              key(p.attempt),
            ),
          );
        }
        if (!p.capture) throw new ChannelError('invalid', 'capture_method', "Mercado Pago's own page cannot authorize now and capture later");
        const back = https(p.returnUrl); // Mercado Pago refuses plain http
        const page = await send(
          'POST',
          '/checkout/preferences',
          {
            items: [{ title: p.description.slice(0, 256), quantity: 1, unit_price: toDecimal(p.amount, p.currency), currency_id: p.currency }],
            external_reference: p.attempt,
            payment_methods: p.maxInstallments ? { installments: p.maxInstallments } : undefined,
            payer: p.customer?.email ? { email: p.customer.email } : undefined,
            ...(back ? { back_urls: { success: back, failure: back, pending: back }, auto_return: 'approved' } : {}),
            notification_url: https(webhookUrl),
          },
          key(p.attempt),
        );
        return { reference: page.id, status: 'requires_action', nextAction: { type: 'redirect', url: page.init_point } };
      },
      async retrieve(reference) {
        if (isPayment(reference)) {
          const p = await send('GET', `/v1/payments/${reference}`);
          return p && toPayment(p);
        }
        const page = await send('GET', `/checkout/preferences/${reference}`);
        return page && state(reference, page.external_reference, page);
      },
      async findAttempt(attempt) {
        const found = await send('GET', `/v1/payments/search?external_reference=${encodeURIComponent(attempt)}&sort=date_created&criteria=desc`);
        return found?.results?.[0] ? toPayment(found.results[0]) : null;
      },
      async void({ reference, key: k }) {
        if (isPayment(reference)) return toPayment(await send('PUT', `/v1/payments/${reference}`, { status: 'cancelled' }, key(k)));
        const page = await send('PUT', `/checkout/preferences/${reference}`, { expires: true, expiration_date_to: new Date().toISOString() });
        const s = await state(reference, page.external_reference);
        return s.status === 'requires_action' ? { reference, status: 'canceled' } : s;
      },
      async refund(r) {
        return toRefund(await send('POST', `/v1/payments/${r.paymentReference}/refunds`, { amount: toDecimal(r.amount, r.currency) }, key(r.refundId)));
      },
      async retrieveRefund({ reference, paymentReference }) {
        const r = await send('GET', `/v1/payments/${paymentReference}/refunds/${reference}`);
        return r && toRefund(r);
      },
      async parseWebhook(raw, h) {
        if (!config.webhook_secret) throw new Error('MERCADO_PAGO webhook secret is not configured');
        const event = JSON.parse(raw.toString('utf8'));
        const id = String(event.data?.id ?? '').toLowerCase();
        const parts = Object.fromEntries(header(h, 'x-signature').split(',').map((s) => s.trim().split('=', 2)));
        const requestId = header(h, 'x-request-id');
        const signed = `${id ? `id:${id};` : ''}${requestId ? `request-id:${requestId};` : ''}ts:${parts.ts};`;
        if (!safeEqual(parts.v1 ?? '', hmac(config.webhook_secret, signed, 'hex'))) throw new Error('bad signature');
        if (event.type !== 'payment' || !/^\d+$/.test(id)) return [];
        const p = await send('GET', `/v1/payments/${id}`);
        return p ? [{ type: 'payment', reference: id, attempt: p.external_reference }] : [];
      },
    };
  },
};
