import { ChannelError } from '../errors.ts';
import { exponent, rescale } from '../money.ts';
import { call, header, hmac, safeEqual } from './http.ts';
import type { CardInfo, ChannelDefinition, ChannelEvent, ChannelPayment, ChannelRefund, DisputeStatus, Evidence } from './types.ts';

const API = 'https://api.stripe.com/v1';
const VERSION = '2025-03-31.basil';

// Stripe's idea of minor units differs from ISO 4217 for a few currencies.
const stripeExponent = (c: string) => (c === 'ISK' || c === 'UGX' ? 2 : c === 'MGA' ? 0 : exponent(c));
const toStripe = (amount: number, c: string) => rescale(amount, exponent(c), stripeExponent(c));
const fromStripe = (amount: number, c: string) => rescale(amount, stripeExponent(c), exponent(c));

/** {a: {b: 1}} -> a[b]=1 */
export function form(data: Record<string, unknown>, prefix = '', out = new URLSearchParams()): URLSearchParams {
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') form(v as Record<string, unknown>, key, out);
    else out.set(key, String(v));
  }
  return out;
}

const EVIDENCE_FIELD: Record<Evidence['files'][number]['category'], string> = {
  receipt: 'receipt',
  shipping: 'shipping_documentation',
  refund_policy: 'refund_policy',
  cancellation_policy: 'cancellation_policy',
  customer_communication: 'customer_communication',
  service: 'service_documentation',
  other: 'uncategorized_file',
};

/** Only card errors are written for customers. The rest of Stripe's messages talk to developers. */
function customerMessage(e: any): string {
  if (e?.type === 'card_error' && e.message) return e.message;
  if (e?.code === 'payment_intent_authentication_failure') return 'Your bank could not confirm that it was you. Try again or pay another way.';
  return 'The payment was declined. Try again or pay another way.';
}

function toCard(c: any): CardInfo | undefined {
  if (!c) return undefined;
  return { network: c.network ?? c.brand, funding: c.funding, issuer_country: c.country ?? undefined, last4: c.last4 };
}

function toPayment(pi: any): ChannelPayment {
  const currency = pi.currency.toUpperCase();
  const e = pi.last_payment_error;
  // Some bank methods, such as iDEAL, hand out a direct debit for later charges instead of themselves.
  const paidWith = pi.latest_charge?.payment_method_details;
  const again = paidWith?.[paidWith.type]?.generated_sepa_debit ?? (typeof pi.payment_method === 'string' ? pi.payment_method : pi.payment_method?.id);
  const recurringToken = pi.setup_future_usage === 'off_session' && pi.customer && again ? `${pi.customer}/${again}` : undefined;
  const base = { reference: pi.id as string, recurringToken, card: toCard(pi.latest_charge?.payment_method_details?.card ?? e?.payment_method?.card) };
  switch (pi.status) {
    case 'succeeded':
      return { ...base, status: 'succeeded', captured: fromStripe(pi.amount_received, currency) };
    case 'requires_capture':
      return { ...base, status: 'authorized', captured: fromStripe(pi.amount_received ?? 0, currency) };
    case 'requires_action': {
      const a = pi.next_action;
      if (a?.redirect_to_url) return { ...base, status: 'requires_action', nextAction: { type: 'redirect', url: a.redirect_to_url.url } };
      // WeChat Pay shows a QR code. Stripe.js draws it; API users can open Stripe's page with the same code.
      return { ...base, status: 'requires_action', nextAction: { type: 'sdk', client_secret: pi.client_secret, url: a?.wechat_pay_display_qr_code?.hosted_instructions_url } };
    }
    case 'canceled':
      return { ...base, status: 'canceled' };
    case 'requires_payment_method':
      return { ...base, status: 'failed', error: { code: e?.decline_code ?? e?.code ?? 'declined', message: customerMessage(e) } };
    default:
      return { ...base, status: 'processing' };
  }
}

function toRefund(r: any): ChannelRefund {
  if (r.status === 'failed' || r.status === 'canceled')
    return { reference: r.id, status: 'failed', error: { code: r.failure_reason ?? r.status, message: 'Stripe could not complete the refund' } };
  return { reference: r.id, status: r.status === 'succeeded' ? 'succeeded' : 'pending' };
}

const DISPUTE: Record<string, DisputeStatus> = {
  warning_needs_response: 'needs_response',
  needs_response: 'needs_response',
  warning_under_review: 'under_review',
  under_review: 'under_review',
  won: 'won',
  warning_closed: 'won', // an inquiry that never became a chargeback
  prevented: 'lost', // settled by refunding before it became a chargeback
  lost: 'lost',
};

export const stripe: ChannelDefinition = {
  id: 'stripe',
  name: 'Card and more',
  cards: true,
  config: [
    { name: 'secret_key', required: true, help: 'API secret key', pattern: { test: /^(sk|rk)_test_/, live: /^(sk|rk)_live_/ } },
    { name: 'publishable_key', required: true, help: 'Publishable key, used by the checkout page', pattern: { test: /^pk_test_/, live: /^pk_live_/ } },
    { name: 'webhook_secret', help: 'Signing secret of the webhook endpoint (whsec_...)' },
    { name: 'multicapture', help: '"true" if Stripe enabled multicapture for the account: allows several captures per payment', pattern: { test: /^(true|false)$/, live: /^(true|false)$/ } },
  ],
  csp: {
    script: ['https://js.stripe.com', 'https://*.js.stripe.com'],
    frame: ['https://js.stripe.com', 'https://*.js.stripe.com', 'https://hooks.stripe.com'],
    connect: ['https://api.stripe.com'],
    img: ['https://*.stripe.com'],
  },
  testMethods: { success: { token: 'pm_card_visa' }, decline: { token: 'pm_card_chargeDeclined' } },

  create(config) {
    const headers = { authorization: `Bearer ${config.secret_key}`, 'stripe-version': VERSION };

    function fail(body: any, status: number): never {
      const e = body?.error ?? {};
      const kind = e.type === 'card_error' ? 'declined' : 'invalid';
      throw new ChannelError(kind, e.decline_code ?? e.code ?? String(status), e.message ?? `Stripe returned HTTP ${status}`);
    }
    async function get(path: string) {
      const { status, body } = await call('Stripe', API + path, { headers });
      if (status === 404) return null;
      return status < 300 ? body : fail(body, status);
    }
    const send = (path: string, data: Record<string, unknown>, key: string) =>
      call('Stripe', API + path, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': key, 'content-type': 'application/x-www-form-urlencoded' },
        body: form(data).toString(),
      });
    async function post(path: string, data: Record<string, unknown>, key: string) {
      const { status, body } = await send(path, data, key);
      return status < 300 ? body : fail(body, status);
    }

    const multicapture = config.multicapture === 'true';
    return {
      wallets: ['apple_pay', 'google_pay'],
      async ping() {
        await get('/payment_intents?limit=1');
      },

      async create(p) {
        let method: Record<string, unknown>;
        if (p.method.type === 'apple_pay') {
          // Hand Stripe the encrypted Apple Pay payload; only Stripe can decrypt it. Same call its iOS SDK makes.
          const t = p.method.token as any;
          const token = await post(
            '/tokens',
            {
              pk_token: JSON.stringify(t.paymentData),
              pk_token_instrument_name: t.paymentMethod?.displayName,
              pk_token_payment_network: t.paymentMethod?.network,
              pk_token_transaction_id: t.transactionIdentifier,
            },
            `${p.attempt}:token`,
          );
          method = { payment_method_data: { type: 'card', card: { token: token.id } } };
        } else if (p.method.type === 'google_pay') {
          method = { payment_method_data: { type: 'card', card: { token: String(p.method.token) } } };
        } else {
          const token = String(p.method.token);
          method = token.startsWith('ctoken_') ? { confirmation_token: token } : { payment_method: token };
        }
        let recurring: Record<string, unknown> = {};
        if (p.recurring === 'repeat') {
          const [, customer, saved] = /^(cus_\w+)\/(pm_\w+)$/.exec(String(p.method.token)) ?? [];
          if (!customer) throw new ChannelError('invalid', 'bad_token', 'A repeat payment needs the recurring_token of an earlier payment');
          method = { payment_method: saved };
          recurring = { customer, off_session: true };
        } else if (p.recurring === 'first') {
          // Stripe charges a card again only through a customer. We give it no name or email.
          const customer = await post('/customers', { metadata: { hover_payment: p.id } }, `${p.attempt}:customer`);
          recurring = { customer: customer.id, setup_future_usage: 'off_session' };
        }
        const parts = p.method.installments ?? 1;
        const { status, body } = await send(
          '/payment_intents',
          {
            amount: toStripe(p.amount, p.currency),
            currency: p.currency.toLowerCase(),
            confirm: true,
            capture_method: p.capture ? undefined : 'manual',
            automatic_payment_methods: { enabled: true },
            payment_method_options: {
              ...(parts > 1 || p.recurring ? {} : { wechat_pay: { client: 'web' } }), // WeChat Pay fails without it
              card: {
                network: p.method.network,
                request_three_d_secure: p.challenge ? 'challenge' : undefined,
                // An account without the feature is refused altogether, "if available" or not, and the card token is spent.
                request_multicapture: multicapture && !p.capture ? 'if_available' : undefined,
                installments: parts > 1 ? { enabled: true, plan: { type: 'fixed_count', interval: 'month', count: parts } } : undefined,
              },
            },
            expand: ['latest_charge'],
            description: p.description,
            return_url: p.returnUrl,
            metadata: { hover_payment: p.id, hover_attempt: p.attempt },
            ...method,
            ...recurring,
          },
          p.attempt,
        );
        if (status < 300) return toPayment(body);
        // A decline comes back as an error that carries the PaymentIntent.
        const pi = body?.error?.payment_intent;
        if (body?.error?.type === 'card_error' && pi) return toPayment({ last_payment_error: body.error, ...pi });
        return fail(body, status);
      },

      async retrieve(reference) {
        const pi = await get(`/payment_intents/${encodeURIComponent(reference)}?expand[]=latest_charge`);
        return pi && toPayment(pi);
      },

      async findAttempt(attempt) {
        const query = encodeURIComponent(`metadata['hover_attempt']:'${attempt}'`);
        const found = await get(`/payment_intents/search?query=${query}`);
        return found?.data?.[0] ? toPayment(found.data[0]) : null;
      },

      // Several captures need the feature on the Stripe account and a card that allows it; otherwise Stripe says no.
      ...(multicapture ? { multiCapture: true as const } : {}),
      async capture({ reference, amount, currency, key, final }) {
        return toPayment(await post(`/payment_intents/${reference}/capture`, { amount_to_capture: toStripe(amount, currency), final_capture: final ? undefined : false }, key));
      },
      async release({ reference, key }) {
        return toPayment(await post(`/payment_intents/${reference}/capture`, { amount_to_capture: 0, final_capture: true }, key));
      },

      /** Stripe names the plans only on a payment, so make one, read them and throw it away. */
      async installmentPlans({ payment: p, method }) {
        if (p.currency !== 'MXN' && p.currency !== 'JPY') return [];
        const pi = await post('/payment_intents', { amount: toStripe(p.amount, p.currency), currency: p.currency.toLowerCase(), payment_method: String(method.token), automatic_payment_methods: { enabled: true }, payment_method_options: { card: { installments: { enabled: true } } }, metadata: { hover_lookup: p.id } }, `${p.id}:plans:${method.token}`);
        await post(`/payment_intents/${pi.id}/cancel`, {}, `${pi.id}:cancel`).catch(() => {});
        const plans: any[] = pi.payment_method_options?.card?.installments?.available_plans ?? [];
        return plans.filter((x) => x.type === 'fixed_count' && x.interval === 'month').map((x) => ({ count: x.count }));
      },
      cardForm: true,
      threeDSecure: true,
      recurring: true,
      async forget(token) {
        // Without its customer the card cannot be charged by anyone.
        const customer = /^cus_\w+/.exec(token)?.[0];
        if (customer) await call('Stripe', `${API}/customers/${customer}`, { method: 'DELETE', headers });
      },

      async void({ reference, key }) {
        return toPayment(await post(`/payment_intents/${reference}/cancel`, {}, key));
      },

      async refund(r) {
        return toRefund(
          await post('/refunds', { payment_intent: r.paymentReference, amount: toStripe(r.amount, r.currency), reason: r.reason, metadata: { hover_refund: r.refundId } }, r.refundId),
        );
      },

      async retrieveRefund({ reference }) {
        const r = await get(`/refunds/${encodeURIComponent(reference)}`);
        return r && toRefund(r);
      },

      async submitEvidence({ reference, evidence, key }) {
        const fields: Record<string, string | undefined> = { uncategorized_text: evidence.text };
        for (const [i, f] of evidence.files.entries()) {
          const field = EVIDENCE_FIELD[f.category];
          if (fields[field]) throw new ChannelError('invalid', 'duplicate_category', `Stripe takes one file per category; "${f.category}" was sent twice`);
          const body = new FormData();
          body.set('purpose', 'dispute_evidence');
          body.set('file', new Blob([new Uint8Array(f.content)], { type: 'application/pdf' }), f.name);
          const up = await call('Stripe', 'https://files.stripe.com/v1/files', { method: 'POST', headers: { ...headers, 'idempotency-key': `${key}:file${i}` }, body });
          if (up.status >= 300) fail(up.body, up.status);
          fields[field] = up.body.id;
        }
        await post(`/disputes/${reference}`, { evidence: fields, submit: evidence.submit }, key);
      },

      async acceptDispute({ reference, key }) {
        await post(`/disputes/${reference}/close`, {}, key);
      },

      parseWebhook(raw, h) {
        if (!config.webhook_secret) throw new Error('STRIPE webhook secret is not configured');
        const parts = header(h, 'stripe-signature').split(',').map((s) => s.trim().split('=', 2));
        const t = parts.find(([k]) => k === 't')?.[1] ?? '';
        const expected = hmac(config.webhook_secret, `${t}.${raw.toString('utf8')}`, 'hex');
        if (!parts.some(([k, v]) => k === 'v1' && safeEqual(v ?? '', expected))) throw new Error('bad signature');
        if (!(Math.abs(Date.now() / 1000 - Number(t)) <= 300)) throw new Error('signature too old');

        const event = JSON.parse(raw.toString('utf8'));
        const o = event.data.object;
        const out: ChannelEvent[] = [];
        if (event.type.startsWith('payment_intent.')) {
          out.push({ type: 'payment', reference: o.id, attempt: o.metadata?.hover_attempt });
        } else if (o.object === 'refund' && o.payment_intent) {
          out.push({ type: 'refund', paymentReference: o.payment_intent, refundId: o.metadata?.hover_refund, amount: fromStripe(o.amount, o.currency.toUpperCase()), reason: o.reason ?? undefined, ...toRefund(o), reference: o.id });
        } else if (event.type.startsWith('charge.dispute.') && o.payment_intent) {
          const currency = o.currency.toUpperCase();
          out.push({
            type: 'dispute',
            reference: o.id,
            paymentReference: o.payment_intent,
            amount: fromStripe(o.amount, currency),
            currency,
            reason: o.reason,
            status: DISPUTE[o.status] ?? 'under_review',
            evidenceDueBy: o.evidence_details?.due_by ?? undefined,
          });
        }
        return out;
      },

      clientConfig: (p) => ({
        publishable_key: config.publishable_key,
        amount: toStripe(p.amount, p.currency),
        currency: p.currency.toLowerCase(),
        capture: p.capture,
        recurring: Boolean(p.recurring),
      }),
    };
  },
};
