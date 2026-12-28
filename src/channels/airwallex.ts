import { ChannelError } from '../errors.ts';
import { fromDecimal, toDecimal } from '../money.ts';
import { cachedToken, call, header, hmac, rest, safeEqual } from './http.ts';
import type { CardInfo, ChannelDefinition, ChannelEvent, ChannelPayment, ChannelRefund, DisputeStatus } from './types.ts';

function toRefund(r: any): ChannelRefund {
  if (r.status === 'SETTLED' || r.status === 'SUCCEEDED') return { reference: r.id, status: 'succeeded' };
  if (r.status === 'FAILED') return { reference: r.id, status: 'failed', error: { code: r.failure_details?.code ?? 'failed', message: 'Airwallex could not complete the refund' } };
  return { reference: r.id, status: 'pending' };
}

const toDispute = (status: string): DisputeStatus =>
  /WON|REVERSED/.test(status) ? 'won' : /LOST|ACCEPTED|EXPIRED/.test(status) ? 'lost' : status === 'REQUIRES_RESPONSE' ? 'needs_response' : 'under_review';

function toCard(i: any): CardInfo | undefined {
  const c = i.latest_payment_attempt?.payment_method?.card;
  return c?.last4 ? { network: c.brand, funding: c.card_type, category: c.is_commercial === undefined ? undefined : c.is_commercial ? 'commercial' : 'consumer', issuer_country: c.issuer_country_code, last4: c.last4 } : undefined;
}

/** The payment behind a finished session. */
function toPayment(i: any, session: string): ChannelPayment {
  return { ...state(i, session), card: toCard(i) };
}
function state(i: any, session: string): ChannelPayment {
  switch (i.status) {
    case 'SUCCEEDED':
      return { reference: i.id, status: 'succeeded', captured: fromDecimal(i.captured_amount, i.currency) };
    case 'REQUIRES_CAPTURE':
      return { reference: i.id, status: 'authorized' };
    case 'CANCELLED':
      return { reference: i.id, status: 'canceled' };
    default:
      return { reference: session, status: 'processing' }; // bank debits take days
  }
}

/** Uses Checkout Sessions, Airwallex's hosted payment page. */
export const airwallex: ChannelDefinition = {
  id: 'airwallex',
  name: 'Airwallex',
  cards: true,
  flow: 'redirect',
  config: [
    { name: 'client_id', required: true, help: 'Client ID from Account > Developer > API keys' },
    { name: 'api_key', required: true, help: 'API key from the same page' },
    { name: 'webhook_secret', help: 'Secret of the webhook' },
    { name: 'account_id', help: 'Only if the key may not read the account: your account id (acct_...)' },
  ],
  create(config, { mode }) {
    const base = mode === 'live' ? 'https://api.airwallex.com/api/v1' : 'https://api.sandbox.airwallex.com/api/v1';
    const token = cachedToken(async () => {
      const { status, body } = await call('Airwallex', `${base}/authentication/login`, { method: 'POST', headers: { 'x-client-id': config.client_id!, 'x-api-key': config.api_key! } });
      if (!body?.token) throw new ChannelError('auth', body?.code ?? String(status), 'Airwallex rejected our credentials');
      return { token: body.token, seconds: 25 * 60 };
    });
    // Sessions need this API version or a later one.
    const send = rest('Airwallex', base, async () => ({ authorization: `Bearer ${await token()}`, 'x-api-version': '2026-05-29' }), (b) => b);

    let account = config.account_id;
    const accountId = async () => (account ??= (await send('GET', '/account')).id as string);

    // Airwallex uses one code for sessions and another for refunds and captures.
    const repeated = (e: unknown): e is ChannelError => e instanceof ChannelError && /^duplicate_request/.test(e.code);

    /**
     * Create something once. Airwallex refuses a repeated request_id instead of repeating
     * its answer. That means the first request worked, so look up what it made.
     */
    async function once(path: string, request_id: string, data: object, find: (e: ChannelError) => Promise<any>): Promise<any> {
      try {
        return await send('POST', `${path}/create`, { request_id, ...data });
      } catch (e) {
        if (!repeated(e)) throw e;
        const made = await find(e);
        if (made) return made;
        throw new ChannelError('unavailable', e.code, 'Airwallex already has this request but does not show it yet', true);
      }
    }
    const intent = (id: string) => send('GET', `/pa/payment_intents/${id}`);

    return {
      ping: async () => void (await accountId()),

      async create(p) {
        const s = await once('/checkout/checkout_sessions', p.attempt, {
          mode: 'PAYMENT',
          account_id: await accountId(),
          currency: p.currency,
          line_items: [{ quantity: 1, price: { currency: p.currency, unit_amount: toDecimal(p.amount, p.currency), product: { name: p.description.slice(0, 100), unit: 'unit' } } }],
          payment_intent_data: { merchant_order_id: p.attempt },
          payment_options: { auto_capture: p.capture }, // ignored without a word anywhere else
          customer_data: p.customer?.email || p.country ? { email: p.customer?.email, country_code: p.country ?? undefined } : undefined,
          metadata: { hover_attempt: p.attempt },
          success_url: p.returnUrl,
          back_url: p.returnUrl,
        }, async (e) => e.details?.id && (await send('GET', `/checkout/checkout_sessions/${e.details.id}`)));
        return { reference: s.id, status: 'requires_action', nextAction: { type: 'redirect', url: s.url } };
      },

      async retrieve(reference) {
        if (reference.startsWith('int_')) {
          const i = await intent(reference);
          return i && toPayment(i, reference);
        }
        const s = await send('GET', `/checkout/checkout_sessions/${reference}`);
        if (!s) return null;
        if (s.status === 'COMPLETED') return s.payment_intent_id ? toPayment(await intent(s.payment_intent_id), reference) : { reference, status: 'processing' };
        if (s.status === 'ACTIVE') return { reference, status: 'requires_action', nextAction: { type: 'redirect', url: s.url } };
        return { reference, status: 'failed', error: { code: s.status.toLowerCase(), message: 'The payment page has expired' } };
      },

      async capture({ reference, amount, currency, key }) {
        try {
          return toPayment(await send('POST', `/pa/payment_intents/${reference}/capture`, { request_id: key, amount: toDecimal(amount, currency) }), reference);
        } catch (e) {
          if (repeated(e)) return toPayment(await intent(reference), reference);
          throw e;
        }
      },

      async void({ reference, key }) {
        const path = reference.startsWith('int_') ? '/pa/payment_intents' : '/checkout/checkout_sessions';
        await send('POST', `${path}/${reference}/cancel`, { request_id: key });
        return { reference, status: 'canceled' };
      },

      async refund(r) {
        return toRefund(await once('/pa/refunds', r.refundId, { payment_intent_id: r.paymentReference, amount: toDecimal(r.amount, r.currency), reason: r.reason, metadata: { hover_refund: r.refundId } }, async () => {
          const list = await send('GET', `/pa/refunds?payment_intent_id=${r.paymentReference}&page_size=100`);
          return list?.items?.find((x: any) => x.metadata?.hover_refund === r.refundId);
        }));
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
        if (name.startsWith('checkout_session.')) out.push({ type: 'payment', reference: o.id, attempt: o.metadata?.hover_attempt });
        else if (name.startsWith('payment_intent.')) out.push({ type: 'payment', reference: o.id, attempt: o.merchant_order_id });
        else if (name.startsWith('refund.')) out.push({ type: 'refund', paymentReference: o.payment_intent_id, refundId: o.metadata?.hover_refund, amount: fromDecimal(o.amount, o.currency), ...toRefund(o), reference: o.id });
        else if (name.startsWith('payment_dispute.'))
          out.push({ type: 'dispute', reference: o.id, paymentReference: o.payment_intent_id, amount: fromDecimal(o.amount, o.currency), currency: o.currency, reason: o.reason?.description ?? o.reason?.code, status: toDispute(o.status), evidenceDueBy: o.due_at ? Math.floor(Date.parse(o.due_at) / 1000) : undefined });
        return out;
      },
    };
  },
};
