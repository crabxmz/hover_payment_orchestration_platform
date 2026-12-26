import { header, hmac, rest, safeEqual } from './http.ts';
import type { ChannelDefinition, ChannelEvent, ChannelPayment, ChannelRefund, DisputeStatus } from './types.ts';

function toPayment(l: any): ChannelPayment {
  if (l.status === 'paid') {
    const paid = [l.payments ?? []].flat().find((p: any) => p.status === 'captured') ?? [l.payments ?? []].flat()[0];
    return paid ? { reference: paid.payment_id, status: 'succeeded', captured: l.amount_paid } : { reference: l.id, status: 'processing' };
  }
  if (l.status === 'expired' || l.status === 'cancelled') return { reference: l.id, status: 'failed', error: { code: l.status, message: 'The payment page is no longer open' } };
  return { reference: l.id, status: 'requires_action', nextAction: { type: 'redirect', url: l.short_url } };
}
function toRefund(r: any): ChannelRefund {
  if (r.status === 'processed') return { reference: r.id, status: 'succeeded' };
  if (r.status === 'failed') return { reference: r.id, status: 'failed', error: { code: 'failed', message: 'Razorpay could not complete the refund' } };
  return { reference: r.id, status: 'pending' };
}
const DISPUTE: Record<string, DisputeStatus> = { open: 'needs_response', action_required: 'needs_response', under_review: 'under_review', won: 'won', lost: 'lost', closed: 'won' };

export const razorpay: ChannelDefinition = {
  id: 'razorpay',
  name: 'Razorpay',
  cards: true,
  flow: 'redirect',
  currencies: ['INR', 'MYR', 'SGD', 'USD'],
  config: [
    { name: 'key_id', required: true, help: 'API key id', pattern: { test: /^rzp_test_/, live: /^rzp_live_/ } },
    { name: 'key_secret', required: true, help: 'API key secret' },
    { name: 'webhook_secret', help: 'Secret you set on the webhook' },
  ],
  create(config) {
    const auth = `Basic ${Buffer.from(`${config.key_id}:${config.key_secret}`).toString('base64')}`;
    const send = rest('Razorpay', 'https://api.razorpay.com/v1', () => ({ authorization: auth }), (b) => ({ code: b?.error?.reason ?? b?.error?.code, message: b?.error?.description }));
    return {
      resendRefunds: false,
      ping: async () => void (await send('GET', '/payments?count=1')),
      async create(p) {
        const name = [p.customer?.first_name, p.customer?.last_name].filter(Boolean).join(' ');
        return toPayment(
          await send('POST', '/payment_links', {
            amount: p.amount,
            currency: p.currency,
            accept_partial: false,
            description: p.description.slice(0, 2048),
            reference_id: p.attempt,
            customer: { name: name || undefined, email: p.customer?.email },
            notify: { sms: false, email: false },
            callback_url: p.returnUrl,
            callback_method: 'get',
          }),
        );
      },
      async retrieve(reference) {
        const l = await send('GET', `/payment_links/${reference}`);
        return l && toPayment(l);
      },
      async void({ reference }) {
        await send('POST', `/payment_links/${reference}/cancel`);
        return { reference, status: 'canceled' };
      },
      async refund(r) {
        return toRefund(await send('POST', `/payments/${r.paymentReference}/refund`, { amount: r.amount, receipt: r.refundId, notes: { hover_refund: r.refundId } }, { retry: false }));
      },
      async retrieveRefund({ reference }) {
        const r = await send('GET', `/refunds/${reference}`);
        return r && toRefund(r);
      },
      parseWebhook(raw, h) {
        if (!config.webhook_secret) throw new Error('RAZORPAY webhook secret is not configured');
        if (!safeEqual(header(h, 'x-razorpay-signature'), hmac(config.webhook_secret, raw, 'hex'))) throw new Error('bad signature');
        const { payload } = JSON.parse(raw.toString('utf8'));
        const out: ChannelEvent[] = [];
        const l = payload?.payment_link?.entity;
        const r = payload?.refund?.entity;
        const d = payload?.dispute?.entity;
        if (l) out.push({ type: 'payment', reference: l.id, attempt: l.reference_id });
        if (r) out.push({ type: 'refund', paymentReference: r.payment_id, refundId: r.notes?.hover_refund, amount: r.amount, ...toRefund(r), reference: r.id });
        if (d) out.push({ type: 'dispute', reference: d.id, paymentReference: d.payment_id, amount: d.amount, currency: d.currency, reason: d.reason_code, status: DISPUTE[d.status] ?? 'under_review', evidenceDueBy: d.respond_by });
        return out;
      },
    };
  },
};
