import { ChannelError } from '../errors.ts';
import { exponent, rescale } from '../money.ts';
import { header, hmac, rest, safeEqual } from './http.ts';
import type { CardInfo, ChannelDefinition, ChannelEvent, ChannelPayment, DisputeStatus } from './types.ts';

const digits = (c: string) => (c === 'CLP' ? 2 : exponent(c));
const toCko = (amount: number, c: string) => rescale(amount, exponent(c), digits(c));
const fromCko = (amount: number, c: string) => rescale(amount, digits(c), exponent(c));

function toCard(s: any): CardInfo | undefined {
  if (!s?.last4) return undefined;
  return { network: s.scheme?.toLowerCase().replace(/[\s-]+/g, '_'), funding: s.card_type?.toLowerCase(), category: s.card_category?.toLowerCase(), issuer_country: s.issuer_country, last4: s.last4 };
}

function toPayment(p: any): ChannelPayment {
  const s = state(p);
  return { ...s, card: toCard(p.source) };
}
function state(p: any): ChannelPayment {
  const reference = p.id;
  if (p.status === 'Partially Captured' && p.balances?.available_to_capture > 0) return { reference, status: 'authorized', captured: fromCko(p.balances.total_captured, p.currency) };
  switch (p.status) {
    case 'Authorized':
      return { reference, status: 'approved' };
    case 'Pending':
      if (p._links?.redirect) return { reference, status: 'requires_action', nextAction: { type: 'redirect', url: p._links.redirect.href } };
      return { reference, status: 'processing' };
    case 'Partially Captured':
    case 'Captured':
    case 'Paid':
    case 'Refunded':
    case 'Partially Refunded':
      return { reference, status: 'succeeded', captured: fromCko(p.balances?.total_captured || p.amount, p.currency) };
    case 'Voided':
    case 'Canceled':
      return { reference, status: 'canceled' };
    case 'Declined':
    case 'Expired':
      return { reference, status: 'failed', error: { code: p.response_code ?? p.status, message: p.response_summary ?? 'The payment was declined' } };
    default:
      return { reference, status: 'processing' };
  }
}

const DISPUTE: Record<string, DisputeStatus> = {
  dispute_received: 'needs_response',
  dispute_evidence_required: 'needs_response',
  dispute_evidence_submitted: 'under_review',
  dispute_evidence_acknowledged_by_scheme: 'under_review',
  dispute_arbitration_sent_to_scheme: 'under_review',
  dispute_arbitration_evidence_submitted: 'under_review',
  dispute_arbitration_won: 'won',
  dispute_arbitration_lost: 'lost',
  dispute_won: 'won',
  dispute_canceled: 'won',
  dispute_lost: 'lost',
  dispute_accepted: 'lost',
  dispute_expired: 'lost',
  dispute_resolved: 'won',
};

export const checkoutCom: ChannelDefinition = {
  id: 'checkout_com',
  name: 'Checkout.com',
  cards: true,
  flow: 'redirect',
  needs: ['country'],
  config: [
    { name: 'secret_key', required: true, help: 'Secret API key', pattern: { test: /^sk_sbox_/, live: /^sk_(?!sbox_)/ } },
    { name: 'processing_channel_id', required: true, help: 'Processing channel (pc_...)' },
    { name: 'public_key', help: 'Public API key. With it, customers type their card on our checkout instead of a page at Checkout.com', pattern: { test: /^pk_sbox_/, live: /^pk_(?!sbox_)/ } },
    { name: 'prefix', help: 'The first 8 characters of your client ID, after cli_. Newer accounts cannot connect without it' },
    { name: 'webhook_secret', help: 'Signature key of the webhook' },
  ],
  csp: { script: ['https://cdn.checkout.com', 'https://js.checkout.com'], frame: ['https://js.checkout.com'], connect: ['https://*.checkout.com'], img: ['https://*.checkout.com'] },
  create(config, { mode }) {
    const host = mode === 'live' ? 'api.checkout.com' : 'api.sandbox.checkout.com';
    const send = rest('Checkout.com', `https://${config.prefix ? `${config.prefix}.` : ''}${host}`, () => ({ authorization: `Bearer ${config.secret_key}` }), (b) => ({
      code: b?.error_codes?.[0] ?? b?.error_type,
      message: b?.error_codes?.join(', ') ?? b?.error_type,
    }));
    const key = (k: string) => ({ headers: { 'cko-idempotency-key': k } });

    return {
      ping: async () => void (await send('GET', '/payments?reference=hover-credentials-check')),

      threeDSecure: true,
      ...(config.public_key ? { cardForm: true as const, clientConfig: () => ({ public_key: config.public_key }) } : {}),

      async create(p) {
        if (p.method.token !== '') {
          return toPayment({
            currency: p.currency,
            ...(await send(
              'POST',
              '/payments',
              {
                source: { type: 'token', token: String(p.method.token), billing_address: { country: p.country } },
                amount: toCko(p.amount, p.currency),
                currency: p.currency,
                reference: p.attempt,
                description: p.description.slice(0, 100),
                capture: p.capture,
                processing_channel_id: config.processing_channel_id,
                processing: p.method.network ? { preferred_scheme: p.method.network } : undefined,
                customer: p.customer?.email ? { email: p.customer.email } : undefined,
                '3ds': { enabled: true, challenge_indicator: p.challenge ? 'challenge_requested' : undefined },
                success_url: p.returnUrl,
                failure_url: p.returnUrl,
              },
              key(p.attempt),
            )),
          });
        }
        const h = await send(
          'POST',
          '/hosted-payments',
          {
            amount: toCko(p.amount, p.currency),
            currency: p.currency,
            reference: p.attempt,
            description: p.description.slice(0, 100),
            capture: p.capture,
            processing_channel_id: config.processing_channel_id,
            billing: { address: { country: p.country } },
            '3ds': { enabled: true, challenge_indicator: p.challenge ? 'challenge_requested' : undefined },
            customer: p.customer?.email ? { email: p.customer.email } : undefined,
            success_url: p.returnUrl,
            failure_url: p.returnUrl,
            cancel_url: p.returnUrl,
          },
          key(p.attempt),
        );
        return { reference: h.id, status: 'requires_action', nextAction: { type: 'redirect', url: h._links.redirect.href } };
      },

      async retrieve(reference) {
        let payment = reference;
        if (reference.startsWith('hpp_')) {
          const h = await send('GET', `/hosted-payments/${reference}`);
          if (!h) return null;
          if (h.status === 'Expired') return { reference, status: 'failed', error: { code: 'expired', message: 'The payment page has expired' } };
          if (!h.payment_id || h.status === 'Payment Pending') return { reference, status: 'requires_action' };
          payment = h.payment_id;
        }
        const p = await send('GET', `/payments/${payment}`);
        if (p?.status === 'Declined' && !p.response_code) {
          // Only the answer to the charge itself carries the reason. Later, after 3D Secure, it is with the payment's actions.
          const actions = [(await send('GET', `/payments/${payment}/actions`)) ?? []].flat();
          const no = actions.find((a: any) => a.type === 'Authorization' && a.approved === false);
          return toPayment({ ...p, response_code: no?.response_code, response_summary: no?.response_summary });
        }
        return p && toPayment(p);
      },

      async findAttempt(attempt) {
        const found = await send('GET', `/payments?reference=${encodeURIComponent(attempt)}`);
        const last = found?.data?.at(-1);
        return last ? this.retrieve!(last.id) : null;
      },

      // All three are accepted first and confirmed by webhook.
      multiCapture: true,
      async capture({ reference, amount, currency, key: k, final }) {
        await send('POST', `/payments/${reference}/captures`, { amount: toCko(amount, currency), capture_type: final ? 'Final' : 'NonFinal' }, key(k));
        return { reference, status: 'processing' };
      },
      async void({ reference, key: k }) {
        if (reference.startsWith('hpp_')) throw new ChannelError('invalid', 'page_open', 'Checkout.com cannot close a payment page that is open. Wait until it is paid or expires');
        await send('POST', `/payments/${reference}/voids`, {}, key(k));
        return { reference, status: 'processing' };
      },
      async refund(r) {
        const a = await send('POST', `/payments/${r.paymentReference}/refunds`, { amount: toCko(r.amount, r.currency), reference: r.refundId }, key(r.refundId));
        return { reference: a.action_id, status: 'pending' };
      },
      async retrieveRefund({ reference, paymentReference }) {
        const actions = [(await send('GET', `/payments/${paymentReference}/actions`)) ?? []].flat();
        const a = actions.find((a: any) => a.id === reference);
        if (!a) return null;
        return a.approved === false ? { reference, status: 'failed', error: { code: a.response_code, message: a.response_summary } } : { reference, status: a.approved ? 'succeeded' : 'pending' };
      },

      parseWebhook(raw, h) {
        if (!config.webhook_secret) throw new Error('CHECKOUT_COM webhook secret is not configured');
        if (!safeEqual(header(h, 'cko-signature'), hmac(config.webhook_secret, raw, 'hex'))) throw new Error('bad signature');
        const { type, data: d } = JSON.parse(raw.toString('utf8'));
        const out: ChannelEvent[] = [];
        if (type === 'payment_refunded' || type === 'payment_refund_declined' || type === 'payment_refund_returned') {
          const ok = type === 'payment_refunded';
          out.push({ type: 'refund', reference: d.action_id, paymentReference: d.id, refundId: d.reference, amount: fromCko(d.amount, d.currency), status: ok ? 'succeeded' : 'failed', error: ok ? undefined : { code: d.response_code, message: type === 'payment_refund_returned' ? 'The refund came back from the customer’s bank' : (d.response_summary ?? 'The refund was declined') } });
        } else if (DISPUTE[type]) {
          out.push({ type: 'dispute', reference: d.id, paymentReference: d.payment_id, amount: fromCko(d.amount, d.currency), currency: d.currency, reason: d.category, status: DISPUTE[type], evidenceDueBy: d.evidence_required_by ? Math.floor(Date.parse(d.evidence_required_by) / 1000) : undefined });
        } else if (type === 'payment_declined' || type === 'authentication_expired' || type === 'authentication_failed') {
          // Found by the payment's own id only. On Checkout.com's page we hold the page's id instead, and there the
          // customer may still try another card.
          out.push({ type: 'payment', reference: d.payment_id ?? d.id });
        } else if (type === 'payment_capture_declined' || type === 'payment_void_declined') {
          const operation = type === 'payment_void_declined' ? 'void' : 'capture';
          out.push({ type: 'operation_failed', operation, reference: d.id, error: { code: String(d.response_code ?? `${operation}_declined`), message: d.response_summary || 'Checkout.com refused it' } });
        } else if (type.startsWith('payment_')) {
          out.push({ type: 'payment', reference: d.id, attempt: d.reference });
        }
        return out;
      },
    };
  },
};
