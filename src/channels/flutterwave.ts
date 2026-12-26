import { ChannelError } from '../errors.ts';
import { fromDecimal, toDecimal } from '../money.ts';
import { dashed, header, rest, safeEqual, undashed } from './http.ts';
import type { ChannelDefinition, ChannelPayment, ChannelRefund } from './types.ts';

function toRefund(r: any): ChannelRefund {
  if (/^completed/.test(r.status)) return { reference: String(r.id), status: 'succeeded' };
  if (/^failed/.test(r.status)) return { reference: String(r.id), status: 'failed', error: { code: 'failed', message: 'Flutterwave could not complete the refund' } };
  return { reference: String(r.id), status: 'pending' };
}

/** The v3 API with its hosted page, "Flutterwave Standard". */
export const flutterwave: ChannelDefinition = {
  id: 'flutterwave',
  name: 'Flutterwave',
  cards: true,
  flow: 'redirect',
  needs: ['customer.email'],
  currencies: ['NGN', 'GHS', 'KES', 'UGX', 'TZS', 'ZAR', 'RWF', 'ZMW', 'XAF', 'XOF', 'EGP', 'USD', 'EUR', 'GBP'],
  config: [
    { name: 'secret_key', required: true, help: 'v3 secret key', pattern: { test: /^FLWSECK_TEST-/, live: /^FLWSECK-/ } },
    { name: 'webhook_secret', help: 'The "secret hash" from Settings > Webhooks' },
  ],
  create(config) {
    const send = rest('Flutterwave', 'https://api.flutterwave.com/v3', () => ({ authorization: `Bearer ${config.secret_key}` }), (b) => ({ code: b?.code, message: b?.message }));

    async function state(reference: string): Promise<ChannelPayment | null> {
      let r;
      try {
        r = await send('GET', `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`);
      } catch (e) {
        // Flutterwave knows nothing about a page until the customer starts to pay on it.
        if (e instanceof ChannelError && /no transaction/i.test(e.message)) return { reference, status: 'requires_action' };
        throw e;
      }
      const t = r?.data;
      if (!t) return { reference, status: 'requires_action' };
      if (t.status === 'successful') return { reference: String(t.id), status: 'succeeded', captured: fromDecimal(t.amount, t.currency) };
      if (t.status === 'failed') return { reference, status: 'failed', error: { code: 'declined', message: t.processor_response || 'The payment was declined' } };
      return { reference, status: 'processing' };
    }
    return {
      resendRefunds: false,
      ping: async () => void (await send('GET', '/banks/NG')),
      async create(p) {
        const reference = dashed(p.attempt);
        const name = [p.customer?.first_name, p.customer?.last_name].filter(Boolean).join(' ');
        const { data } = await send('POST', '/payments', {
          tx_ref: reference,
          amount: toDecimal(p.amount, p.currency),
          currency: p.currency,
          redirect_url: p.returnUrl,
          customer: { email: p.customer!.email, name: name || undefined },
          customizations: { title: p.description.slice(0, 100) },
        });
        return { reference, status: 'requires_action', nextAction: { type: 'redirect', url: data.link } };
      },
      retrieve: state,
      async refund(r) {
        return toRefund((await send('POST', `/transactions/${r.paymentReference}/refund`, { amount: toDecimal(r.amount, r.currency), comments: r.refundId }, { retry: false })).data);
      },
      async retrieveRefund({ reference }) {
        const r = await send('GET', `/refunds/${reference}`);
        return r?.data ? toRefund(r.data) : null;
      },
      parseWebhook(raw, h) {
        if (!config.webhook_secret) throw new Error('FLUTTERWAVE webhook secret is not configured');
        // A fixed secret, not a signature over the content. So it is only ever a hint to go and look.
        if (!safeEqual(header(h, 'verif-hash'), config.webhook_secret)) throw new Error('bad signature');
        const { data: d } = JSON.parse(raw.toString('utf8'));
        const reference = d?.tx_ref ?? d?.TransactionId ?? d?.transaction_id;
        return reference ? [{ type: 'payment', reference: String(reference), attempt: undashed(d.tx_ref) }] : [];
      },
    };
  },
};
