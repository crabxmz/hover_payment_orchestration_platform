import { createHash } from 'node:crypto';
import { ChannelError } from '../errors.ts';
import { fromDecimal, toDecimal } from '../money.ts';
import { call, header, hmac, safeEqual } from './http.ts';
import type { ChannelDefinition, ChannelEvent, ChannelPayment, ChannelRefund, DisputeStatus, Evidence, PaymentInfo } from './types.ts';

/** Yuno wants a UUID as idempotency key. Derive it, so the same operation always gets the same one. */
export function uuidFrom(key: string): string {
  const h = createHash('sha256').update(key).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// Yuno Test Payment Gateway cards. Sandbox only, so the sandbox check can run without a browser.
const TEST_CARDS: Record<string, string> = { yuno_test_success: '4507990000000002', yuno_test_decline: '4507990000000028' };

const CATEGORY: Record<Evidence['files'][number]['category'], string> = {
  receipt: 'RECEIPT',
  shipping: 'PROOF_OF_DELIVERY',
  refund_policy: 'REFUND_POLICY',
  cancellation_policy: 'CANCEL_POLICY',
  customer_communication: 'CUSTOMER_INTERACTION',
  service: 'PROOF_OF_SERVICE',
  other: 'OTHERS',
};

/** `transactions` is one object in some replies and a list in others; `transactions_history` may add more. */
function transactions(p: any): any[] {
  const seen = new Map<string, any>();
  for (const t of [p.transactions, p.transactions_history].flat()) if (t?.id) seen.set(t.id, { ...seen.get(t.id), ...t });
  return [...seen.values()];
}

export function toPayment(p: any): ChannelPayment {
  const base = { reference: p.id as string };
  const sub = p.sub_status;
  const url = p.payment_method?.payment_method_detail?.wallet?.redirect_url ?? p.checkout?.redirect_url;
  switch (p.status) {
    case 'SUCCEEDED':
    case 'REFUNDED':
    case 'IN_DISPUTE':
    case 'CHARGEBACK':
      return { ...base, status: 'succeeded', captured: p.amount?.captured ? fromDecimal(p.amount.captured, p.amount.currency) : undefined };
    case 'CANCELED':
      return { ...base, status: sub === 'PENDING_PROVIDER_CONFIRMATION' ? 'processing' : 'canceled' };
    case 'DECLINED':
    case 'REJECTED':
    case 'EXPIRED':
    case 'ERROR': {
      // After a timeout Yuno is still reversing; retrying now could charge twice.
      if (sub === 'TIMEOUT' || sub === 'PENDING_REVERSE') return { ...base, status: 'processing' };
      const t = transactions(p).at(-1);
      return { ...base, status: 'failed', error: { code: t?.response_code || sub || p.status, message: t?.response_message || 'The payment was declined' } };
    }
    default:
      if (sub === 'AUTHORIZED') return { ...base, status: 'authorized' };
      if (p.checkout?.sdk_action_required || sub === 'WAITING_ADDITIONAL_STEP')
        return { ...base, status: 'requires_action', nextAction: url ? { type: 'redirect', url } : { type: 'sdk' } };
      return { ...base, status: 'processing' };
  }
}

function toRefund(t: any): ChannelRefund {
  if (t.status === 'SUCCEEDED') return { reference: t.id, status: 'succeeded' };
  if (['DECLINED', 'REJECTED', 'ERROR', 'EXPIRED', 'CANCELED'].includes(t.status))
    return { reference: t.id, status: 'failed', error: { code: t.response_code ?? t.status, message: t.response_message ?? 'Yuno could not complete the refund' } };
  return { reference: t.id, status: 'pending' };
}

function toDispute(t: any): DisputeStatus {
  switch (t.status) {
    case 'CREATED':
      return 'needs_response';
    case 'WON':
    case 'REVIEW_WON':
    case 'DECLINED': // the chargeback itself was rejected
    case 'REJECTED':
    case 'ERROR':
      return 'won';
    case 'LOST':
    case 'REVIEW_LOST':
    case 'SUCCEEDED':
    case 'PREVENTED': // deflected by giving the money back
      return 'lost';
    default:
      return 'under_review';
  }
}

export const yuno: ChannelDefinition = {
  id: 'yuno',
  name: 'Yuno',
  config: [
    { name: 'public_api_key', required: true, help: 'public-api-key from Dashboard > Developers > Credentials', pattern: { test: /^(?!prod_)/, live: /^prod_/ } },
    { name: 'private_secret_key', required: true, help: 'private-secret-key from the same page' },
    { name: 'account_id', required: true, help: 'Account id (UUID)' },
    { name: 'webhook_secret', help: 'HMAC client secret set on the webhook' },
  ],
  // The Yuno SDK loads fraud and wallet scripts from the providers you connect there.
  csp: { script: ['https://*.y.uno'], frame: ['https:'], connect: ['https:', 'wss://*.y.uno'], img: ['https:'] },
  testMethods: { success: { token: 'yuno_test_success' }, decline: { token: 'yuno_test_decline' } },

  create(config, { mode }) {
    const API = mode === 'live' ? 'https://api.y.uno/v1' : 'https://api-sandbox.y.uno/v1';
    const headers = { 'public-api-key': config.public_api_key!, 'private-secret-key': config.private_secret_key!, 'content-type': 'application/json' };

    function fail(body: any, status: number): never {
      const message = [body?.messages].flat().filter(Boolean).join('; ') || body?.message || `Yuno returned HTTP ${status}`;
      throw new ChannelError('invalid', body?.code ?? String(status), message);
    }
    async function get(path: string) {
      const { status, body } = await call('Yuno', API + path, { headers });
      if (status === 404 || /NOT_FOUND$/.test(body?.code ?? '')) return null;
      return status < 300 ? body : fail(body, status);
    }
    async function post(path: string, data: unknown, key: string) {
      const { status, body } = await call('Yuno', API + path, { method: 'POST', headers: { ...headers, 'x-idempotency-key': uuidFrom(key) }, body: JSON.stringify(data) });
      return status < 300 ? body : fail(body, status);
    }
    const load = (id: string) => get(`/payments/${encodeURIComponent(id)}?transactions_history=true`);
    /** Capture, cancel and refund act on a transaction, so look up the one to act on. */
    async function transactionOf(id: string, types: string[], anyStatus = false): Promise<string> {
      const ts = transactions((await load(id)) ?? {});
      for (const type of types) {
        const t = ts.find((t) => t.type === type && (anyStatus || t.status === 'SUCCEEDED'));
        if (t) return t.id;
      }
      throw new ChannelError('invalid', 'transaction_not_found', `Yuno has no matching ${types.join(' or ')} transaction on this payment`);
    }
    const money = (amount: number, currency: string) => ({ currency, value: toDecimal(amount, currency) });
    const describe = (p: PaymentInfo) => (p.description.length < 3 ? `Payment ${p.description}` : p.description).slice(0, 255);

    return {
      wallets: ['apple_pay'],
      available: (p) => Boolean(p.country), // Yuno routes by country and refuses payments without one

      async ping() {
        // Wrong keys throw inside call(). Any other answer, "not found" included, means they work.
        await call('Yuno', `${API}/payments?merchant_order_id=hover-credentials-check`, { headers });
      },

      async create(p) {
        const { token, type, session } = p.method;
        const card = mode === 'test' && typeof token === 'string' ? TEST_CARDS[token] : undefined;
        let how: Record<string, unknown>;
        if (type === 'apple_pay') {
          how = { workflow: 'DIRECT', payment_method: { type: 'APPLE_PAY', detail: { wallet: { capture: p.capture, payment_token: JSON.stringify(token) } } } };
        } else if (card) {
          const card_data = { number: card, expiration_month: 11, expiration_year: 28, security_code: '123', holder_name: 'John Doe' };
          how = { workflow: 'DIRECT', payment_method: { type: 'CARD', detail: { card: { capture: p.capture, card_data } } } };
        } else {
          if (!session) throw new ChannelError('invalid', 'session_required', 'Yuno needs payment_method.session, the checkout session the token was made in');
          how = { workflow: 'SDK_CHECKOUT', checkout: { session }, payment_method: { token, ...(p.capture ? {} : { detail: { card: { capture: false } } }) } };
        }
        const { email, first_name, last_name } = p.customer ?? {};
        return toPayment(
          await post(
            '/payments',
            {
              account_id: config.account_id,
              merchant_order_id: p.id,
              merchant_reference: p.attempt,
              description: describe(p),
              country: p.country,
              amount: money(p.amount, p.currency),
              callback_url: p.returnUrl,
              ...(p.customer ? { customer_payer: { email, first_name, last_name } } : {}),
              ...how,
            },
            p.attempt,
          ),
        );
      },

      async retrieve(reference) {
        const p = await load(reference);
        return p && toPayment(p);
      },

      async findAttempt(attempt) {
        const list = [(await get(`/payments?merchant_order_id=${encodeURIComponent(attempt.split(':')[0]!)}`)) ?? []].flat();
        const match = list.find((p: any) => p.merchant_reference === attempt || transactions(p).some((t) => t.merchant_reference === attempt));
        return match ? toPayment(match) : null;
      },

      async capture({ reference, amount, currency, key }) {
        const tx = await transactionOf(reference, ['AUTHORIZE']);
        const p = await post(`/payments/${reference}/transactions/${tx}/capture`, { merchant_reference: key, reason: 'PRODUCT_CONFIRMED', amount: money(amount, currency) }, key);
        const t = transactions(p).findLast((t) => t.type === 'CAPTURE');
        if (t && ['DECLINED', 'REJECTED', 'ERROR'].includes(t.status)) throw new ChannelError('declined', t.response_code ?? t.status, t.response_message ?? 'The capture was declined');
        return { reference, status: !t || t.status === 'SUCCEEDED' ? toPayment(p).status : 'processing', captured: amount };
      },

      async void({ reference, key }) {
        const tx = await transactionOf(reference, ['AUTHORIZE', 'PURCHASE'], true); // also cancels one still waiting for 3DS
        return toPayment(await post(`/payments/${reference}/transactions/${tx}/cancel`, { merchant_reference: key, reason: 'REQUESTED_BY_CUSTOMER' }, key));
      },

      async refund(r) {
        const tx = await transactionOf(r.paymentReference, ['CAPTURE', 'PURCHASE']);
        const p = await post(
          `/payments/${r.paymentReference}/transactions/${tx}/refund`,
          { merchant_reference: r.refundId, reason: r.reason.toUpperCase(), amount: money(r.amount, r.currency) },
          r.refundId,
        );
        const t = transactions(p).findLast((t) => t.type === 'REFUND' && (!t.merchant_reference || t.merchant_reference === r.refundId));
        return t ? toRefund(t) : { reference: null, status: 'pending' };
      },

      async retrieveRefund({ reference, paymentReference }) {
        const t = transactions((await load(paymentReference)) ?? {}).find((t) => t.id === reference);
        return t ? toRefund(t) : null;
      },

      async submitEvidence({ reference, paymentReference, evidence, key }) {
        if (!evidence.submit) throw new ChannelError('invalid', 'draft_not_supported', 'Yuno has no draft evidence; send submit: true');
        if (evidence.text) throw new ChannelError('invalid', 'text_not_supported', 'Yuno accepts evidence as PDF files only');
        if (!evidence.files.length) throw new ChannelError('invalid', 'file_required', 'Yuno needs at least one PDF file');
        await post(
          `/payments/${paymentReference}/transactions/${reference}/dispute`,
          {
            account_id: config.account_id,
            evidence: evidence.files.map((f) => ({ file_name: f.name, content_type: 'application/pdf', content_category: CATEGORY[f.category], content: f.content.toString('base64') })),
          },
          key,
        );
      },

      parseWebhook(raw, h) {
        if (!config.webhook_secret) throw new Error('YUNO webhook secret is not configured');
        if (!safeEqual(header(h, 'x-hmac-signature'), hmac(config.webhook_secret, raw, 'base64'))) throw new Error('bad signature');
        const event = JSON.parse(raw.toString('utf8'));
        const p = event.data?.payment;
        if (event.type !== 'payment' || !p?.id) return [];
        const out: ChannelEvent[] = [{ type: 'payment', reference: p.id, attempt: p.merchant_reference ?? undefined }];
        const currency = p.amount?.currency;
        // Without the opt-in history, a webhook carries just the transaction it is about.
        for (const t of transactions({ transactions: p.transactions })) {
          const amount = fromDecimal(Number(t.amount), currency);
          if (t.type === 'REFUND') out.push({ type: 'refund', paymentReference: p.id, refundId: t.merchant_reference ?? undefined, amount, ...toRefund(t), reference: t.id });
          if (t.type === 'CHARGEBACK') out.push({ type: 'dispute', reference: t.id, paymentReference: p.id, amount, currency, reason: t.reason ?? undefined, status: toDispute(t) });
        }
        return out;
      },

      clientConfig: (p) => ({ public_api_key: config.public_api_key, country: p.country }),

      async clientSession(p) {
        const s = await post(
          '/checkout/sessions',
          { account_id: config.account_id, merchant_order_id: p.id, payment_description: describe(p), country: p.country, amount: money(p.amount, p.currency), callback_url: p.returnUrl },
          `${p.id}:session:${crypto.randomUUID()}`, // a session can be paid once, so every retry needs a new one
        );
        return { checkout_session: s.checkout_session };
      },
    };
  },
};
