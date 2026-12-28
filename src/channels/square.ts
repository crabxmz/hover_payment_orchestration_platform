import { ChannelError } from '../errors.ts';
import { header, hmac, rest, safeEqual } from './http.ts';
import type { CardInfo, ChannelDefinition, ChannelEvent, ChannelPayment, ChannelRefund, DisputeStatus } from './types.ts';

function toCard(c: any): CardInfo | undefined {
  return c?.last_4 ? { network: c.card_brand, funding: c.card_type, last4: c.last_4 } : undefined;
}
function toPayment(p: any): ChannelPayment {
  return { ...state(p), card: toCard(p.card_details?.card) };
}
function state(p: any): ChannelPayment {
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
    { name: 'location_id', help: 'Location that takes the payments. Needed only if the account has more than one' },
    { name: 'webhook_secret', help: 'Signature key of the webhook subscription' },
  ],
  testMethods: { success: { token: 'cnon:card-nonce-ok' }, decline: { token: 'cnon:card-nonce-declined' } },
  create(config, { mode, webhookUrl }) {
    const send = rest('Square', mode === 'live' ? 'https://connect.squareup.com/v2' : 'https://connect.squareupsandbox.com/v2', () => ({ authorization: `Bearer ${config.access_token}`, 'square-version': '2025-01-23' }), (b) => {
      const e = b?.errors?.[0];
      return { code: e?.code, message: e?.detail, declined: e?.category === 'PAYMENT_METHOD_ERROR' };
    });
    /** The location from the settings, or the only one the account has. Several: a person must choose, because money lands there. */
    let found: Promise<string> | undefined;
    const locationId = (): Promise<string> => {
      if (config.location_id) return Promise.resolve(config.location_id);
      found ??= send('GET', '/locations').then((r) => {
        const active = (r?.locations ?? []).filter((l: any) => l.status === 'ACTIVE');
        if (active.length === 1) return active[0].id as string;
        throw new ChannelError('auth', 'location_unclear', active.length ? `This Square account has ${active.length} locations. Set SQUARE_${mode.toUpperCase()}_LOCATION_ID to one of: ${active.map((l: any) => `${l.id} (${l.name})`).join(', ')}` : 'This Square account has no active location');
      });
      found.catch(() => (found = undefined)); // ask again next time
      return found;
    };
    const location = async () => (await send('GET', `/locations/${await locationId()}`))?.location;
    const open = (l: any): ChannelPayment => ({ reference: l.id, status: 'requires_action', nextAction: { type: 'redirect', url: l.url } });

    return {
      ping: async () => void (await location()),
      accountCurrencies: async () => [(await location())?.currency].filter(Boolean),
      async create(p) {
        const amount_money = { amount: p.amount, currency: p.currency };
        const location_id = await locationId();
        if (p.method.token) {
          try {
            const { payment } = await send('POST', '/payments', { source_id: p.method.token, idempotency_key: p.attempt, amount_money, autocomplete: p.capture, location_id, note: p.attempt });
            return toPayment(payment);
          } catch (e) {
            // A decline comes as an error, with a text for developers.
            if (!(e instanceof ChannelError) || e.kind !== 'declined') throw e;
            return { reference: '', status: 'failed', error: { code: e.code, message: 'The card was declined. Try again or pay another way.' } };
          }
        }
        const { payment_link } = await send('POST', '/online-checkout/payment-links', {
          idempotency_key: p.attempt,
          quick_pay: { name: p.description.slice(0, 255), price_money: amount_money, location_id },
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
