import { fromDecimal, toDecimal } from '../money.ts';
import { header, hmac, https, rest, safeEqual } from './http.ts';
import type { ChannelDefinition, ChannelPayment, ChannelRefund } from './types.ts';

function toPayment(p: any): ChannelPayment {
  const reference = p.id;
  switch (p.status) {
    case 'PAID':
      return { reference, status: 'succeeded', captured: fromDecimal(p.amount, p.currency) };
    case 'AUTHORIZED':
      return { reference, status: 'approved' };
    case 'CANCELLED':
    case 'REJECTED':
    case 'EXPIRED':
      return { reference, status: 'failed', error: { code: String(p.status_code ?? p.status), message: p.status_detail ?? 'The payment was declined' } };
    default:
      return { reference, status: 'requires_action', nextAction: p.redirect_url ? { type: 'redirect', url: p.redirect_url } : undefined };
  }
}
function toRefund(r: any): ChannelRefund {
  if (r.status === 'SUCCESS') return { reference: r.id, status: 'succeeded' };
  if (r.status === 'REJECTED' || r.status === 'CANCELLED') return { reference: r.id, status: 'failed', error: { code: String(r.status_code ?? r.status), message: r.status_detail ?? 'dLocal could not complete the refund' } };
  return { reference: r.id, status: 'pending' };
}

export const dlocal: ChannelDefinition = {
  id: 'dlocal',
  name: 'dLocal',
  cards: true,
  flow: 'redirect',
  needs: ['country', 'customer.first_name', 'customer.last_name', 'customer.email', 'customer.document'],
  config: [
    { name: 'login', required: true, help: 'x-login from the Merchant Dashboard' },
    { name: 'trans_key', required: true, help: 'x-trans-key' },
    { name: 'secret_key', required: true, help: 'Secret key. It also signs the webhooks' },
    { name: 'method', default: 'CARD', help: 'payment_method_id to offer, e.g. CARD, or IO for Pix' },
  ],
  create(config, { mode, webhookUrl }) {
    const sign = (date: string, body: string) => `V2-HMAC-SHA256, Signature: ${hmac(config.secret_key!, config.login + date + body, 'hex')}`;
    const send = rest(
      'dLocal',
      mode === 'live' ? 'https://api.dlocal.com' : 'https://sandbox.dlocal.com',
      (_method, _path, body) => {
        const date = new Date().toISOString();
        return { 'x-date': date, 'x-login': config.login!, 'x-trans-key': config.trans_key!, 'x-version': '2.1', 'user-agent': 'hover/1.0', authorization: sign(date, body) };
      },
      (b) => ({ code: b?.code, message: b?.param ? `${b.message}: ${b.param}` : b?.message }),
    );
    const key = (k: string) => ({ headers: { 'x-idempotency-key': k } });
    return {
      ping: async () => void (await send('GET', '/payments-methods?country=BR')),
      async create(p) {
        const c = p.customer!;
        return toPayment(
          await send(
            'POST',
            '/payments',
            {
              amount: toDecimal(p.amount, p.currency),
              currency: p.currency,
              country: p.country,
              payment_method_id: config.method,
              payment_method_flow: 'REDIRECT',
              payer: { name: `${c.first_name} ${c.last_name}`, email: c.email, document: c.document },
              order_id: p.attempt,
              description: p.description.slice(0, 100),
              callback_url: p.returnUrl,
              notification_url: https(webhookUrl),
            },
            key(p.attempt),
          ),
        );
      },
      async retrieve(reference) {
        const p = await send('GET', `/payments/${reference}`);
        return p && toPayment(p);
      },
      async refund(r) {
        return toRefund(await send('POST', '/refunds', { payment_id: r.paymentReference, amount: toDecimal(r.amount, r.currency), currency: r.currency, order_refund_id: r.refundId, notification_url: https(webhookUrl) }, key(r.refundId)));
      },
      async retrieveRefund({ reference }) {
        const r = await send('GET', `/refunds/${reference}`);
        return r && toRefund(r);
      },
      parseWebhook(raw, h) {
        const body = raw.toString('utf8');
        if (!safeEqual(header(h, 'authorization'), sign(header(h, 'x-date'), body))) throw new Error('bad signature');
        const b = JSON.parse(body);
        if (b.payment_id && b.id) return [{ type: 'refund', paymentReference: b.payment_id, refundId: b.order_refund_id, amount: fromDecimal(b.amount, b.currency), ...toRefund(b), reference: b.id }];
        return b.id ? [{ type: 'payment', reference: b.id, attempt: b.order_id }] : [];
      },
    };
  },
};
