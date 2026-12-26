import { fromDecimal, toDecimal } from '../money.ts';
import { header, rest, safeEqual } from './http.ts';
import type { ChannelDefinition, ChannelPayment, ChannelRefund } from './types.ts';

function toPayment(i: any): ChannelPayment {
  if (i.status === 'PAID' || i.status === 'SETTLED') return { reference: i.id, status: 'succeeded', captured: fromDecimal(i.paid_amount ?? i.amount, i.currency) };
  if (i.status === 'EXPIRED') return { reference: i.id, status: 'failed', error: { code: 'expired', message: 'The payment page has expired' } };
  return { reference: i.id, status: 'requires_action', nextAction: { type: 'redirect', url: i.invoice_url } };
}
function toRefund(r: any): ChannelRefund {
  if (r.status === 'SUCCEEDED') return { reference: r.id, status: 'succeeded' };
  if (r.status === 'FAILED' || r.status === 'CANCELLED') return { reference: r.id, status: 'failed', error: { code: r.failure_code ?? r.status, message: 'Xendit could not complete the refund' } };
  return { reference: r.id, status: 'pending' };
}

export const xendit: ChannelDefinition = {
  id: 'xendit',
  name: 'Xendit',
  cards: true,
  flow: 'redirect',
  currencies: ['IDR', 'PHP', 'THB', 'VND', 'MYR', 'SGD', 'USD'],
  config: [
    { name: 'secret_key', required: true, help: 'Secret API key', pattern: { test: /^xnd_development_/, live: /^xnd_production_/ } },
    { name: 'webhook_token', help: 'Webhook verification token from Settings > Webhooks' },
  ],
  create(config) {
    const auth = `Basic ${Buffer.from(`${config.secret_key}:`).toString('base64')}`;
    const send = rest('Xendit', 'https://api.xendit.co', () => ({ authorization: auth }), (b) => ({ code: b?.error_code, message: b?.message }));
    return {
      ping: async () => void (await send('GET', '/v2/invoices?limit=1')),
      async create(p) {
        return toPayment(
          await send('POST', '/v2/invoices', { external_id: p.attempt, amount: toDecimal(p.amount, p.currency), currency: p.currency, description: p.description, payer_email: p.customer?.email, success_redirect_url: p.returnUrl, failure_redirect_url: p.returnUrl }),
        );
      },
      async retrieve(reference) {
        const i = await send('GET', `/v2/invoices/${reference}`);
        return i && toPayment(i);
      },
      async void({ reference }) {
        await send('POST', `/invoices/${reference}/expire!`, {});
        return { reference, status: 'canceled' };
      },
      async refund(r) {
        const reason = { duplicate: 'DUPLICATE', fraudulent: 'FRAUDULENT', requested_by_customer: 'REQUESTED_BY_CUSTOMER' }[r.reason];
        return toRefund(await send('POST', '/refunds', { invoice_id: r.paymentReference, reference_id: r.refundId, amount: toDecimal(r.amount, r.currency), currency: r.currency, reason }, { headers: { 'idempotency-key': r.refundId } }));
      },
      async retrieveRefund({ reference }) {
        const r = await send('GET', `/refunds/${reference}`);
        return r && toRefund(r);
      },
      parseWebhook(raw, h) {
        if (!config.webhook_token) throw new Error('XENDIT webhook token is not configured');
        // A fixed token, not a signature over the content. So it is only ever a hint to go and look.
        if (!safeEqual(header(h, 'x-callback-token'), config.webhook_token)) throw new Error('bad signature');
        const b = JSON.parse(raw.toString('utf8'));
        if (b.event?.startsWith('refund.')) return b.data?.invoice_id ? [{ type: 'payment', reference: b.data.invoice_id }] : [];
        return b.id && b.external_id ? [{ type: 'payment', reference: b.id, attempt: b.external_id }] : [];
      },
    };
  },
};
