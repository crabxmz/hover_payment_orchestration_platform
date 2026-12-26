import { ChannelError } from '../errors.ts';
import { fromDecimal, toDecimal } from '../money.ts';
import { cachedToken, call, header, hmac, rest, safeEqual } from './http.ts';
import type { ChannelDefinition, ChannelEvent, ChannelPayment, ChannelRefund, DisputeStatus } from './types.ts';

function toRefund(r: any): ChannelRefund {
  if (r.status === 'SETTLED' || r.status === 'SUCCEEDED') return { reference: r.id, status: 'succeeded' };
  if (r.status === 'FAILED') return { reference: r.id, status: 'failed', error: { code: r.failure_details?.code ?? 'failed', message: 'Airwallex could not complete the refund' } };
  return { reference: r.id, status: 'pending' };
}

const toDispute = (status: string): DisputeStatus =>
  /WON|REVERSED/.test(status) ? 'won' : /LOST|ACCEPTED|EXPIRED/.test(status) ? 'lost' : status === 'REQUIRES_RESPONSE' ? 'needs_response' : 'under_review';

function toPayment(l: any): ChannelPayment {
  if (l.latest_successful_payment_intent_id) return { reference: l.latest_successful_payment_intent_id, status: 'succeeded' };
  if (!l.active) return { reference: l.id, status: 'failed', error: { code: 'expired', message: 'The payment page has expired' } };
  return { reference: l.id, status: 'requires_action', nextAction: { type: 'redirect', url: l.url } };
}

/** Uses payment links. Their page has no way back to the shop, so the webhook matters here. */
export const airwallex: ChannelDefinition = {
  id: 'airwallex',
  name: 'Airwallex',
  cards: true,
  flow: 'redirect',
  config: [
    { name: 'client_id', required: true, help: 'Client ID from Account > Developer > API keys' },
    { name: 'api_key', required: true, help: 'API key from the same page' },
    { name: 'webhook_secret', help: 'Secret of the webhook' },
  ],
  create(config, { mode }) {
    const base = mode === 'live' ? 'https://api.airwallex.com/api/v1' : 'https://api.sandbox.airwallex.com/api/v1';
    const token = cachedToken(async () => {
      const { status, body } = await call('Airwallex', `${base}/authentication/login`, { method: 'POST', headers: { 'x-client-id': config.client_id!, 'x-api-key': config.api_key! } });
      if (!body?.token) throw new ChannelError('auth', body?.code ?? String(status), 'Airwallex rejected our credentials');
      return { token: body.token, seconds: 25 * 60 };
    });
    const send = rest('Airwallex', base, async () => ({ authorization: `Bearer ${await token()}` }), (b) => b);

    return {
      ping: async () => void (await token()),
      async create(p) {
        return toPayment(
          await send('POST', '/pa/payment_links/create', {
            title: p.description.slice(0, 100),
            amount: toDecimal(p.amount, p.currency),
            currency: p.currency,
            reusable: false,
            reference: p.attempt,
            metadata: { hover_attempt: p.attempt },
          }),
        );
      },
      async retrieve(reference) {
        const l = await send('GET', `/pa/payment_links/${reference}`);
        return l && toPayment(l);
      },
      async void({ reference }) {
        const l = await send('POST', `/pa/payment_links/${reference}/deactivate`, {});
        return l.latest_successful_payment_intent_id ? toPayment(l) : { reference, status: 'canceled' };
      },
      async refund(r) {
        return toRefund(await send('POST', '/pa/refunds/create', { request_id: r.refundId, payment_intent_id: r.paymentReference, amount: toDecimal(r.amount, r.currency), reason: r.reason, metadata: { hover_refund: r.refundId } }));
      },
      async retrieveRefund({ reference }) {
        const r = await send('GET', `/pa/refunds/${reference}`);
        return r && toRefund(r);
      },
      parseWebhook(raw, h) {
        if (!config.webhook_secret) throw new Error('AIRWALLEX webhook secret is not configured');
        const ts = header(h, 'x-timestamp');
        if (!safeEqual(header(h, 'x-signature'), hmac(config.webhook_secret, ts + raw.toString('utf8'), 'hex'))) throw new Error('bad signature');
        if (!(Math.abs(Date.now() - Number(ts)) <= 300_000)) throw new Error('signature too old');
        const { name, data } = JSON.parse(raw.toString('utf8'));
        const o = data?.object;
        const out: ChannelEvent[] = [];
        if (name.startsWith('payment_link.')) out.push({ type: 'payment', reference: o.id, attempt: o.metadata?.hover_attempt });
        else if (name.startsWith('refund.')) out.push({ type: 'refund', paymentReference: o.payment_intent_id, refundId: o.metadata?.hover_refund, amount: fromDecimal(o.amount, o.currency), ...toRefund(o), reference: o.id });
        else if (name.startsWith('payment_dispute.'))
          out.push({ type: 'dispute', reference: o.id, paymentReference: o.payment_intent_id, amount: fromDecimal(o.amount, o.currency), currency: o.currency, reason: o.reason?.description ?? o.reason?.code, status: toDispute(o.status), evidenceDueBy: o.due_at ? Math.floor(Date.parse(o.due_at) / 1000) : undefined });
        return out;
      },
    };
  },
};
