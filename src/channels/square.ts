import { ChannelError } from '../errors.ts';
import { header, hmac, rest, safeEqual } from './http.ts';
import type { ChannelDefinition, ChannelEvent, ChannelPayment, ChannelRefund, DisputeStatus } from './types.ts';

function toPayment(p: any): ChannelPayment {
  if (p.status === 'COMPLETED') return { reference: p.id, status: 'succeeded', captured: p.total_money?.amount };
  if (p.status === 'APPROVED') return { reference: p.id, status: 'approved' };
  if (p.status === 'CANCELED') return { reference: p.id, status: 'canceled' };
  if (p.status === 'FAILED') return { reference: p.id, status: 'failed', error: { code: p.card_details?.errors?.[0]?.code ?? 'failed', message: 'The payment was declined' } };
  return { reference: p.id, status: 'processing' };
}
function toRefund(r: any): ChannelRefund {
  if (r.status === 'COMPLETED') return { reference: r.id, status: 'succeeded' };
  if (r.status === 'REJECTED' || r.status === 'FAILED') return { reference: r.id, status: 'failed', error: { code: r.status.toLowerCase(), message: 'Square could not complete the refund' } };
  return { reference: r.id, status: 'pending' };
}
const toDispute = (state: string): DisputeStatus =>
  state === 'WON' || state === 'INQUIRY_CLOSED' ? 'won' : state === 'LOST' || state === 'ACCEPTED' ? 'lost' : state === 'EVIDENCE_REQUIRED' || state === 'INQUIRY_EVIDENCE_REQUIRED' ? 'needs_response' : 'under_review';

export const square: ChannelDefinition = {
  id: 'square',
  name: 'Square',
  cards: true,
  flow: 'redirect',
  config: [
    { name: 'access_token', required: true, help: 'Access token of your application' },
    { name: 'location_id', required: true, help: 'Location that takes the payments' },
    { name: 'webhook_secret', help: 'Signature key of the webhook subscription' },
  ],
  testMethods: { success: { token: 'cnon:card-nonce-ok' }, decline: { token: 'cnon:card-nonce-declined' } },
  create(config, { mode, webhookUrl }) {
    const send = rest('Square', mode === 'live' ? 'https://connect.squareup.com/v2' : 'https://connect.squareupsandbox.com/v2', () => ({ authorization: `Bearer ${config.access_token}`, 'square-version': '2025-01-23' }), (b) => {
      const e = b?.errors?.[0];
      return { code: e?.code, message: e?.detail, declined: e?.category === 'PAYMENT_METHOD_ERROR' };
    });
    const open = (l: any): ChannelPayment => ({ reference: l.id, status: 'requires_action', nextAction: { type: 'redirect', url: l.url } });

    return {
      ping: async () => void (await send('GET', `/locations/${config.location_id}`)),
      accountCurrencies: async () => [(await send('GET', `/locations/${config.location_id}`))?.location?.currency].filter(Boolean),
      async create(p) {
        const amount_money = { amount: p.amount, currency: p.currency };
        if (p.method.token) {
          try {
            const { payment } = await send('POST', '/payments', { source_id: p.method.token, idempotency_key: p.attempt, amount_money, autocomplete: p.capture, location_id: config.location_id, note: p.attempt });
            return toPayment(payment);
          } catch (e) {
            // A decline comes as an error, with a text for developers.
            if (!(e instanceof ChannelError) || e.kind !== 'declined') throw e;
            return { reference: '', status: 'failed', error: { code: e.code, message: 'The card was declined. Try again or pay another way.' } };
          }
        }
        const { payment_link } = await send('POST', '/online-checkout/payment-links', {
          idempotency_key: p.attempt,
          quick_pay: { name: p.description.slice(0, 255), price_money: amount_money, location_id: config.location_id },
          checkout_options: { redirect_url: p.returnUrl },
          payment_note: p.attempt,
        });
        return open(payment_link);
      },
      async retrieve(reference) {
        const link = await send('GET', `/online-checkout/payment-links/${reference}`);
        if (link) {
          const order = await send('GET', `/orders/${link.payment_link.order_id}`);
          const id = order?.order?.tenders?.at(-1)?.payment_id;
          if (!id) return open(link.payment_link);
          reference = id;
        }
        const p = await send('GET', `/payments/${reference}`);
        return p && toPayment(p.payment);
      },
      async void({ reference }) {
        await send('DELETE', `/online-checkout/payment-links/${reference}`);
        return { reference, status: 'canceled' };
      },
      async refund(r) {
        return toRefund((await send('POST', '/refunds', { idempotency_key: r.refundId, payment_id: r.paymentReference, amount_money: { amount: r.amount, currency: r.currency }, reason: r.reason })).refund);
      },
      async retrieveRefund({ reference }) {
        const r = await send('GET', `/refunds/${reference}`);
        return r && toRefund(r.refund);
      },
      parseWebhook(raw, h) {
        if (!config.webhook_secret) throw new Error('SQUARE webhook secret is not configured');
        // The signature covers the address too, so BASE_URL must be the address registered with Square.
        if (!safeEqual(header(h, 'x-square-hmacsha256-signature'), hmac(config.webhook_secret, webhookUrl + raw.toString('utf8'), 'base64'))) throw new Error('bad signature');
        const { type, data } = JSON.parse(raw.toString('utf8'));
        const out: ChannelEvent[] = [];
        const { payment: p, refund: r, dispute: d } = data?.object ?? {};
        // A failed try leaves the payment page open for another card.
        if (type.startsWith('payment.') && p && p.status !== 'FAILED') out.push({ type: 'payment', reference: p.id, attempt: p.note });
        if (type.startsWith('refund.') && r) out.push({ type: 'refund', paymentReference: r.payment_id, amount: r.amount_money.amount, reason: r.reason, ...toRefund(r), reference: r.id });
        if (type.startsWith('dispute.') && d)
          out.push({ type: 'dispute', reference: d.id ?? d.dispute_id, paymentReference: d.disputed_payment?.payment_id, amount: d.amount_money.amount, currency: d.amount_money.currency, reason: d.reason?.toLowerCase(), status: toDispute(d.state), evidenceDueBy: d.due_at ? Math.floor(Date.parse(d.due_at) / 1000) : undefined });
        return out;
      },
    };
  },
};
