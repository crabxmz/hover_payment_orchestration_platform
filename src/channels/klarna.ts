import { rest } from './http.ts';
import type { ChannelErrorKind } from '../errors.ts';
import type { ChannelDefinition, ChannelPayment } from './types.ts';

/** Klarna answers 403 for three very different things. */
function explain(b: any): { code?: string; message?: string; kind?: ChannelErrorKind } {
  const code = b?.error_code;
  const message = b?.error_messages?.filter(Boolean).join('; ') || b?.error_message || undefined;
  if ((code === 'INVALID_OPERATION' && !message) || code === 'MERCHANT_INACTIVE')
    return { code, kind: 'auth', message: 'The Klarna login works, but the account may not take payments yet. Turn on Klarna Payments in the Klarna portal or ask Klarna support' };
  if (code === 'REJECTED') return { code, kind: 'declined', message: message ?? 'Klarna declined the payment' };
  if (/NOT_ALLOWED$/.test(code)) return { code, kind: 'invalid', message: message ?? 'Klarna does not allow this for the order' };
  return { code, message };
}

/** An order exists once the customer has been approved. */
function fromOrder(o: any): ChannelPayment {
  const reference = o.order_id;
  if (o.fraud_status === 'REJECTED') return { reference, status: 'failed', error: { code: 'fraud_rejected', message: 'Klarna could not approve the payment' } };
  // Part of it is captured and the rest is still held: more captures may follow.
  if (o.captured_amount > 0 && o.remaining_authorized_amount > 0 && o.status === 'PART_CAPTURED') return { reference, status: 'authorized', captured: o.captured_amount };
  if (o.captured_amount > 0) return { reference, status: 'succeeded', captured: o.captured_amount };
  if (o.status === 'CANCELLED' || o.status === 'EXPIRED' || o.status === 'CLOSED') return { reference, status: 'canceled' };
  if (o.fraud_status === 'PENDING') return { reference, status: 'processing' };
  return { reference, status: 'approved' };
}

export const klarna: ChannelDefinition = {
  id: 'klarna',
  name: 'Klarna',
  flow: 'redirect',
  needs: ['country'],
  currencies: ['EUR', 'USD', 'GBP', 'SEK', 'NOK', 'DKK', 'CHF', 'PLN', 'CZK', 'RON', 'HUF', 'AUD', 'NZD', 'CAD', 'MXN'],
  config: [
    { name: 'username', required: true, help: 'API username from the Merchant portal' },
    { name: 'password', required: true, help: 'API password from the same page' },
    { name: 'region', default: 'eu', help: 'Where your account is: eu, na or oc' },
  ],
  create(config, { mode, webhookUrl }) {
    const region = { eu: '', na: '-na', oc: '-oc' }[config.region!];
    if (region === undefined) throw new Error('Klarna region must be eu, na or oc');
    const base = `https://api${region}${mode === 'live' ? '' : '.playground'}.klarna.com`;
    const auth = `Basic ${Buffer.from(`${config.username}:${config.password}`).toString('base64')}`;
    const send = rest('Klarna', base, () => ({ authorization: auth }), explain);
    const order = (id: string) => send('GET', `/ordermanagement/v1/orders/${id}`);
    const once = (key: string) => ({ headers: { 'klarna-idempotency-key': key } });

    async function toPayment(s: any, reference: string): Promise<ChannelPayment> {
      switch (s.status) {
        case 'COMPLETED': {
          const o = s.order_id && (await order(s.order_id));
          return o ? fromOrder(o) : { reference, status: 'processing' };
        }
        case 'CANCELLED':
        case 'FAILED':
        case 'DISABLED':
        case 'ERROR':
          return { reference, status: 'failed', error: { code: s.status.toLowerCase(), message: s.status === 'CANCELLED' ? 'The payment was canceled' : 'Klarna could not approve the payment' } };
        default:
          return { reference, status: 'requires_action', nextAction: s.redirect_url ? { type: 'redirect', url: s.redirect_url } : undefined };
      }
    }
    return {
      // An unknown session answers 404 with good credentials and 401 with bad ones.
      ping: async () => void (await send('GET', '/payments/v1/sessions/00000000-0000-4000-8000-000000000000')),
      async create(p) {
        const session = await send('POST', '/payments/v1/sessions', {
          intent: 'buy',
          purchase_country: p.country,
          purchase_currency: p.currency,
          locale: `en-${p.country}`,
          order_amount: p.amount,
          order_lines: [{ name: p.description.slice(0, 255), quantity: 1, unit_price: p.amount, total_amount: p.amount }],
          merchant_reference1: p.attempt,
        });
        const page = await send('POST', '/hpp/v1/sessions', {
          payment_session_url: `${base}/payments/v1/sessions/${session.session_id}`,
          merchant_urls: { success: p.returnUrl, cancel: p.returnUrl, back: p.returnUrl, failure: p.returnUrl, error: p.returnUrl, status_update: `${webhookUrl}?attempt=${encodeURIComponent(p.attempt)}` },
          options: { place_order_mode: p.capture ? 'CAPTURE_ORDER' : 'PLACE_ORDER' },
        });
        return { reference: page.session_id, status: 'requires_action', nextAction: { type: 'redirect', url: page.redirect_url } };
      },
      async retrieve(reference) {
        const s = await send('GET', `/hpp/v1/sessions/${reference}`);
        if (s) return toPayment(s, reference);
        const o = await order(reference); // paid: the reference is the order by now
        return o && fromOrder(o);
      },
      multiCapture: true,
      async capture({ reference, amount, key, final, before }) {
        await send('POST', `/ordermanagement/v1/orders/${reference}/captures`, { captured_amount: amount }, once(key));
        if (!final) return { reference, status: 'authorized', captured: before + amount };
        // Free what is left of the customer's credit. It would expire by itself, so a failure here does not matter.
        const o = await order(reference).catch(() => null);
        if (o?.remaining_authorized_amount > 0) await send('POST', `/ordermanagement/v1/orders/${reference}/release-remaining-authorization`, undefined, once(`${key}:release`)).catch(() => {});
        return { reference, status: 'succeeded', captured: before + amount };
      },
      async release({ reference, key, captured }) {
        await send('POST', `/ordermanagement/v1/orders/${reference}/release-remaining-authorization`, undefined, once(key));
        return { reference, status: 'succeeded', captured };
      },
      async void({ reference, key }) {
        if (await send('GET', `/hpp/v1/sessions/${reference}`)) await send('DELETE', `/hpp/v1/sessions/${reference}`);
        else await send('POST', `/ordermanagement/v1/orders/${reference}/cancel`, undefined, once(key));
        return { reference, status: 'canceled' };
      },
      async refund(r) {
        // Klarna answers 201 without a body; from then on the refund is done.
        await send('POST', `/ordermanagement/v1/orders/${r.paymentReference}/refunds`, { refunded_amount: r.amount, reference: r.refundId }, once(r.refundId));
        return { reference: r.refundId, status: 'succeeded' };
      },
      parseWebhook(raw) {
        // Not signed. It only names a session, which we then read with our own key.
        const id = JSON.parse(raw.toString('utf8')).session?.session_id;
        return typeof id === 'string' ? [{ type: 'payment', reference: id }] : [];
      },
    };
  },
};
