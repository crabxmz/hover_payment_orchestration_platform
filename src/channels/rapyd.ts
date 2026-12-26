import { randomBytes } from 'node:crypto';
import { fromDecimal, toDecimal } from '../money.ts';
import { header, hmac, https, rest, safeEqual } from './http.ts';
import type { ChannelDefinition, ChannelEvent, ChannelPayment, ChannelRefund, DisputeStatus } from './types.ts';

function toRefund(r: any): ChannelRefund {
  if (r.status === 'Completed') return { reference: r.id, status: 'succeeded' };
  if (['Rejected', 'Canceled', 'Error'].includes(r.status)) return { reference: r.id, status: 'failed', error: { code: r.status.toLowerCase(), message: r.failure_reason || 'Rapyd could not complete the refund' } };
  return { reference: r.id, status: 'pending' };
}
const DISPUTE: Record<string, DisputeStatus> = { ACT: 'needs_response', RVW: 'under_review', PRA: 'under_review', ARB: 'under_review', WIN: 'won', REV: 'won', LOS: 'lost' };

export const rapyd: ChannelDefinition = {
  id: 'rapyd',
  name: 'Rapyd',
  cards: true,
  flow: 'redirect',
  needs: ['country'],
  config: [
    { name: 'access_key', required: true, help: 'Access key from the Client Portal' },
    { name: 'secret_key', required: true, help: 'Secret key from the same page' },
  ],
  create(config, { mode, webhookUrl }) {
    /** Rapyd signs requests and webhooks the same way: the hex digest, then base64 of that text. */
    const sign = (target: string, salt: string, ts: string, body: string) =>
      Buffer.from(hmac(config.secret_key!, target + salt + ts + config.access_key + config.secret_key + body, 'hex')).toString('base64');
    const send = rest(
      'Rapyd',
      mode === 'live' ? 'https://api.rapyd.net' : 'https://sandboxapi.rapyd.net',
      (method, path, body) => {
        const salt = randomBytes(8).toString('hex');
        const timestamp = String(Math.floor(Date.now() / 1000));
        return { access_key: config.access_key!, salt, timestamp, signature: sign(method.toLowerCase() + path, salt, timestamp, body) };
      },
      (b) => ({ code: b?.status?.error_code, message: b?.status?.message || b?.status?.error_code }),
    );
    const key = (k: string) => ({ headers: { idempotency: k } });

    function toPayment(c: any): ChannelPayment {
      const p = c.payment ?? {};
      if (p.status === 'CLO' || p.paid) return { reference: p.id, status: 'succeeded', captured: fromDecimal(p.amount ?? c.amount, p.currency_code ?? c.currency) };
      if (p.status === 'ERR' || p.status === 'CAN' || p.status === 'EXP' || c.status === 'EXP') return { reference: c.id, status: 'failed', error: { code: p.failure_code || p.status || 'expired', message: p.failure_message || 'The payment was not completed' } };
      return { reference: c.id, status: 'requires_action', nextAction: c.redirect_url ? { type: 'redirect', url: c.redirect_url } : undefined };
    }
    return {
      ping: async () => void (await send('GET', '/v1/data/countries')),
      async create(p) {
        const back = https(p.returnUrl);
        const { data } = await send(
          'POST',
          '/v1/checkout',
          { amount: toDecimal(p.amount, p.currency), currency: p.currency, country: p.country, description: p.description, merchant_reference_id: p.attempt, metadata: { hover_attempt: p.attempt }, complete_checkout_url: back, cancel_checkout_url: back },
          key(p.attempt),
        );
        return toPayment(data);
      },
      async retrieve(reference) {
        const r = await send('GET', `/v1/checkout/${reference}`);
        return r && toPayment(r.data);
      },
      async refund(r) {
        const { data } = await send('POST', '/v1/refunds', { payment: r.paymentReference, amount: toDecimal(r.amount, r.currency), currency: r.currency, reason: r.reason, merchant_reference_id: r.refundId, metadata: { hover_refund: r.refundId } }, key(r.refundId));
        return toRefund(data);
      },
      async retrieveRefund({ reference }) {
        const r = await send('GET', `/v1/refunds/${reference}`);
        return r && toRefund(r.data);
      },
      parseWebhook(raw, h) {
        const body = raw.toString('utf8');
        if (!safeEqual(header(h, 'signature'), sign(webhookUrl, header(h, 'salt'), header(h, 'timestamp'), body))) throw new Error('bad signature');
        const { type, data: d } = JSON.parse(body);
        const out: ChannelEvent[] = [];
        if (type.startsWith('REFUND_')) out.push({ type: 'refund', paymentReference: d.payment, refundId: d.merchant_reference_id, amount: fromDecimal(d.amount, d.currency), ...toRefund(d), reference: d.id });
        else if (type.startsWith('PAYMENT_DISPUTE_') || type.startsWith('DISPUTE_'))
          out.push({ type: 'dispute', reference: d.id ?? d.token, paymentReference: d.original_transaction_id, amount: fromDecimal(d.dispute_amount ?? d.amount, d.currency), currency: d.currency, reason: d.dispute_reason_description, status: DISPUTE[d.status] ?? 'under_review', evidenceDueBy: d.due_date });
        else if (type.startsWith('PAYMENT_')) out.push({ type: 'payment', reference: d.id, attempt: d.merchant_reference_id || d.metadata?.hover_attempt });
        return out;
      },
    };
  },
};
