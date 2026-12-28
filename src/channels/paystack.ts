import { dashed, header, hmac, rest, safeEqual, undashed } from './http.ts';
import type { CardInfo, ChannelDefinition, ChannelEvent, ChannelPayment, ChannelRefund, DisputeStatus } from './types.ts';

function toRefund(r: any): ChannelRefund {
  if (r.status === 'processed') return { reference: String(r.id), status: 'succeeded' };
  if (r.status === 'failed') return { reference: String(r.id), status: 'failed', error: { code: 'failed', message: 'Paystack could not complete the refund' } };
  return { reference: String(r.id), status: 'pending' };
}
function toCard(a: any): CardInfo | undefined {
  return a?.channel === 'card' && a.last4 ? { network: a.brand, issuer_country: a.country_code, last4: a.last4 } : undefined;
}
function toDispute(d: any): DisputeStatus {
  if (d.status === 'resolved') return d.resolution === 'declined' ? 'won' : 'lost';
  return d.status === 'awaiting-merchant-feedback' ? 'needs_response' : 'under_review';
}

export const paystack: ChannelDefinition = {
  id: 'paystack',
  name: 'Paystack',
  cards: true,
  flow: 'redirect',
  needs: ['customer.email'],
  currencies: ['NGN', 'GHS', 'ZAR', 'KES', 'XOF', 'USD'],
  config: [{ name: 'secret_key', required: true, help: 'Secret key. It also signs the webhooks', pattern: { test: /^sk_test_/, live: /^sk_live_/ } }],
  create(config) {
    const send = rest('Paystack', 'https://api.paystack.co', () => ({ authorization: `Bearer ${config.secret_key}` }), (b) => ({
      code: b?.code,
      message: b?.message,
      // Sent with HTTP 403, although nothing is wrong with the key.
      kind: b?.type === 'validation_error' ? ('invalid' as const) : undefined,
    }));
    // Paystack counts XOF in hundredths although the currency has none.
    const scale = (c: string) => (c === 'XOF' ? 100 : 1);

    async function state(reference: string): Promise<ChannelPayment | null> {
      const r = await send('GET', `/transaction/verify/${reference}`);
      if (!r) return null;
      const t = r.data;
      switch (t.status) {
        case 'success':
        case 'reversed':
          return { reference, status: 'succeeded', captured: t.amount / scale(t.currency), card: toCard(t.authorization) };
        case 'failed':
          return { reference, status: 'failed', error: { code: 'declined', message: t.gateway_response || 'The payment was declined' } };
        case 'abandoned': // Paystack's word for "not finished yet"
        case 'ongoing':
          return { reference, status: 'requires_action' };
        default:
          return { reference, status: 'processing' };
      }
    }
    return {
      resendRefunds: false,
      ping: async () => void (await send('GET', '/transaction?perPage=1')),
      accountCurrencies: async () => ((await send('GET', '/balance'))?.data ?? []).map((b: any) => b.currency),
      async create(p) {
        const { data } = await send('POST', '/transaction/initialize', { email: p.customer!.email, amount: p.amount * scale(p.currency), currency: p.currency, reference: dashed(p.attempt), callback_url: p.returnUrl });
        return { reference: data.reference, status: 'requires_action', nextAction: { type: 'redirect', url: data.authorization_url } };
      },
      retrieve: state,
      async refund(r) {
        const { data } = await send('POST', '/refund', { transaction: r.paymentReference, amount: r.amount * scale(r.currency), merchant_note: r.refundId }, { retry: false });
        return toRefund(data);
      },
      async retrieveRefund({ reference }) {
        const r = await send('GET', `/refund/${reference}`);
        return r && toRefund(r.data);
      },
      parseWebhook(raw, h) {
        if (!safeEqual(header(h, 'x-paystack-signature'), hmac(config.secret_key!, raw, 'hex', 'sha512'))) throw new Error('bad signature');
        const { event, data: d } = JSON.parse(raw.toString('utf8'));
        const out: ChannelEvent[] = [];
        if (event.startsWith('charge.dispute.')) {
          const currency = d.currency ?? d.transaction?.currency;
          out.push({ type: 'dispute', reference: String(d.id), paymentReference: d.transaction?.reference, amount: (d.refund_amount ?? d.transaction?.amount) / scale(currency), currency, reason: d.category, status: toDispute(d), evidenceDueBy: d.dueAt ? Math.floor(Date.parse(d.dueAt) / 1000) : undefined });
        } else if (event.startsWith('charge.')) out.push({ type: 'payment', reference: d.reference, attempt: undashed(d.reference) });
        else if (event.startsWith('refund.')) out.push({ type: 'payment', reference: d.transaction_reference }); // makes the core look the refund up
        return out;
      },
    };
  },
};
