import { fromDecimal, toDecimalString } from '../money.ts';
import { https, rest } from './http.ts';
import type { ChannelDefinition, ChannelPayment, ChannelRefund } from './types.ts';

function toPayment(p: any): ChannelPayment {
  switch (p.status) {
    case 'paid':
      return { reference: p.id, status: 'succeeded', captured: fromDecimal(Number(p.amount.value), p.amount.currency) };
    case 'authorized':
      return { reference: p.id, status: 'approved' };
    case 'open':
      return { reference: p.id, status: 'requires_action', nextAction: p._links?.checkout ? { type: 'redirect', url: p._links.checkout.href } : undefined };
    case 'canceled': // by the customer, on Mollie's page
    case 'expired':
    case 'failed':
      return { reference: p.id, status: 'failed', error: { code: p.details?.failureReason ?? p.status, message: p.details?.failureMessage ?? { canceled: 'The payment was canceled', expired: 'The payment page has expired' }[p.status as string] ?? 'The payment failed' } };
    default:
      return { reference: p.id, status: 'processing' };
  }
}
function toRefund(r: any): ChannelRefund {
  if (r.status === 'refunded') return { reference: r.id, status: 'succeeded' };
  if (r.status === 'failed' || r.status === 'canceled') return { reference: r.id, status: 'failed', error: { code: r.status, message: 'Mollie could not complete the refund' } };
  return { reference: r.id, status: 'pending' };
}

export const mollie: ChannelDefinition = {
  id: 'mollie',
  name: 'Mollie',
  cards: true,
  flow: 'redirect',
  config: [{ name: 'api_key', required: true, help: 'API key', pattern: { test: /^test_/, live: /^live_/ } }],
  create(config, { webhookUrl }) {
    const send = rest('Mollie', 'https://api.mollie.com/v2', () => ({ authorization: `Bearer ${config.api_key}` }), (b) => ({ code: b?.field ?? b?.title, message: b?.detail }));
    const key = (k: string) => ({ headers: { 'idempotency-key': k } });
    return {
      ping: async () => void (await send('GET', '/methods')),
      async create(p) {
        return toPayment(
          await send(
            'POST',
            '/payments',
            { amount: { currency: p.currency, value: toDecimalString(p.amount, p.currency) }, description: p.description.slice(0, 255), redirectUrl: p.returnUrl, webhookUrl: https(webhookUrl), metadata: { hover_attempt: p.attempt } },
            key(p.attempt),
          ),
        );
      },
      async retrieve(reference) {
        const p = await send('GET', `/payments/${reference}`);
        return p && toPayment(p);
      },
      async void({ reference }) {
        await send('DELETE', `/payments/${reference}`); // Mollie refuses if the customer is already paying
        return { reference, status: 'canceled' };
      },
      async refund(r) {
        return toRefund(await send('POST', `/payments/${r.paymentReference}/refunds`, { amount: { currency: r.currency, value: toDecimalString(r.amount, r.currency) }, metadata: { hover_refund: r.refundId } }, key(r.refundId)));
      },
      async retrieveRefund({ reference, paymentReference }) {
        const r = await send('GET', `/payments/${paymentReference}/refunds/${reference}`);
        return r && toRefund(r);
      },
      parseWebhook(raw) {
        // Mollie does not sign these. They only name a payment, which we then read with our own key.
        const id = new URLSearchParams(raw.toString('utf8')).get('id') ?? '';
        return /^tr_\w+$/.test(id) ? [{ type: 'payment', reference: id }] : [];
      },
    };
  },
};
