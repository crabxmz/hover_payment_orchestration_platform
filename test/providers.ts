import { createHmac, createSign, generateKeyPairSync } from 'node:crypto';
import { rand } from './helpers.ts';

export interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: string;
}
export type Reply = { status?: number; body: unknown };
type Hook = { body: string; headers?: Record<string, string> };

/** What happened at the provider so far. */
export class State {
  page = `pg${rand()}`; // id of the payment page
  pay = `py${rand()}`; // id of the payment made on it
  paid = false;
  ended = false; // expired, or refused for good
  closed = false;
  attempt = '';
  amount: any; // as the provider was sent it
  currency = '';
  refunds: { id: string; ours?: string; amount: any; done: boolean }[] = [];
  creates = 0;
  collected = false; // PayPal: approved by the customer is not yet paid
}

export interface Provider {
  id: string;
  env: Record<string, string>;
  payment?: Record<string, unknown>;
  /** Payments finish by webhook only. */
  webhookOnly?: boolean;
  /** A page can be closed, so the customer may switch to another channel. */
  closes: boolean;
  /** Refunds are final in the first answer. */
  instantRefunds?: boolean;
  /** Webhooks carry no signature, only a hint. */
  unsigned?: boolean;
  /** The provider has no "this page is over" state we can see. */
  neverEnds?: boolean;
  answer(c: Call, s: State): Reply;
  paidHook(s: State): Hook;
  refundHook?(s: State, r: State['refunds'][number]): Hook;
  disputeHook?(s: State, status: 'open' | 'won' | 'lost'): Hook;
}

const mac = (secret: string | Buffer, data: string, enc: 'hex' | 'base64', alg = 'sha256') => createHmac(alg, secret).update(data).digest(enc);
const j = (c: Call) => (c.body ? JSON.parse(c.body) : {});
const no: Reply = { status: 404, body: {} };
const customer = { email: 'ana@example.com', first_name: 'Ana', last_name: 'Silva', document: '53033315550' };
/** Record a new page. */
const open = (s: State, attempt: string, amount: any, currency: string) => {
  Object.assign(s, { attempt, amount, currency, page: `pg${rand()}`, pay: `py${rand()}`, ended: false, closed: false });
  s.creates++;
};
const back = (s: State, amount: any, ours?: string) => {
  const r = { id: `rf${rand()}`, ours, amount, done: false };
  s.refunds.push(r);
  return r;
};
const HOOK = 'http://localhost:8080/webhooks/test';
const keys = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });

export const providers: Provider[] = [
  {
    id: 'paypal',
    env: { PAYPAL_TEST_CLIENT_ID: 'a', PAYPAL_TEST_CLIENT_SECRET: 'b', PAYPAL_TEST_WEBHOOK_ID: 'WH' },
    closes: true,
    answer(c, s) {
      const p = c.url.pathname;
      const order = () => ({
        id: s.page,
        status: s.collected ? 'COMPLETED' : s.paid ? 'APPROVED' : 'PAYER_ACTION_REQUIRED',
        links: [{ rel: 'payer-action', href: 'https://www.sandbox.paypal.com/checkoutnow' }],
        purchase_units: [{ custom_id: s.attempt, payments: s.collected ? { captures: [{ id: s.pay, status: 'COMPLETED', amount: s.amount }] } : undefined }],
      });
      if (p.endsWith('/token')) return { body: { access_token: 't', expires_in: 3600 } };
      if (p.endsWith('/verify-webhook-signature')) return { body: { verification_status: j(c).transmission_sig === 'good' ? 'SUCCESS' : 'FAILURE' } };
      if (c.method === 'POST' && p === '/v2/checkout/orders') {
        const u = j(c).purchase_units[0];
        open(s, u.custom_id, u.amount, u.amount.currency_code);
        return { status: 201, body: order() };
      }
      if (p.endsWith(`${s.page}/capture`)) {
        if (s.ended) return { status: 422, body: { details: [{ issue: 'INSTRUMENT_DECLINED', description: 'declined' }] } };
        s.collected = true;
        return { status: 201, body: order() };
      }
      if (p.endsWith(s.page)) return { body: s.ended ? { ...order(), status: 'APPROVED' } : order() };
      if (p.endsWith(`${s.pay}/refund`)) return { status: 201, body: { id: back(s, j(c).amount, j(c).custom_id).id, status: 'PENDING' } };
      const r = s.refunds.find((r) => p.endsWith(r.id));
      return r ? { body: { id: r.id, status: r.done ? 'COMPLETED' : 'PENDING' } } : no;
    },
    paidHook: (s) => ({ body: JSON.stringify({ event_type: 'CHECKOUT.ORDER.APPROVED', resource: { id: s.page, purchase_units: [{ custom_id: s.attempt }] } }), headers: { 'paypal-transmission-sig': 'good' } }),
    refundHook: (s, r) => ({ body: JSON.stringify({ event_type: 'PAYMENT.CAPTURE.REFUNDED', resource: { id: r.id, status: 'COMPLETED', custom_id: r.ours, amount: r.amount, links: [{ rel: 'up', href: `https://x/v2/payments/captures/${s.pay}` }] } }), headers: { 'paypal-transmission-sig': 'good' } }),
    disputeHook: (s, st) => ({
      body: JSON.stringify({ event_type: 'CUSTOMER.DISPUTE.UPDATED', resource: { dispute_id: `PP-${s.pay}`, reason: 'MERCHANDISE_OR_SERVICE_NOT_RECEIVED', disputed_transactions: [{ seller_transaction_id: s.pay }], dispute_amount: s.amount, status: st === 'open' ? 'WAITING_FOR_SELLER_RESPONSE' : 'RESOLVED', dispute_outcome: { outcome_code: st === 'won' ? 'RESOLVED_SELLER_FAVOUR' : 'RESOLVED_BUYER_FAVOUR' } } }),
      headers: { 'paypal-transmission-sig': 'good' },
    }),
  },
  (() => {
    const hex = 'ab'.repeat(32);
    const item = (n: any): Hook => {
      const text = [n.pspReference, n.originalReference, 'Shop', n.merchantReference, n.amount.value, n.amount.currency, n.eventCode, n.success].map((v) => v ?? '').join(':');
      return { body: JSON.stringify({ live: 'false', notificationItems: [{ NotificationRequestItem: { ...n, merchantAccountCode: 'Shop', additionalData: { hmacSignature: mac(Buffer.from(hex, 'hex'), text, 'base64') } } }] }) };
    };
    return {
      id: 'adyen',
      env: { ADYEN_TEST_API_KEY: 'a', ADYEN_TEST_MERCHANT_ACCOUNT: 'Shop', ADYEN_TEST_HMAC_KEY: hex },
      closes: true,
      webhookOnly: true,
      answer(c, s) {
        const p = c.url.pathname;
        const link = () => ({ id: s.page, url: 'https://test.adyen.link/x', status: s.closed || s.ended ? 'expired' : s.paid ? 'completed' : 'active' });
        if (c.method === 'POST' && p.endsWith('/paymentLinks')) {
          open(s, j(c).reference, j(c).amount, j(c).amount.currency);
          s.page = `PL${s.page}`;
          return { status: 201, body: link() };
        }
        if (c.method === 'PATCH') s.closed = true;
        if (p.endsWith(s.page)) return { body: link() };
        if (p.endsWith('/refunds')) return { status: 201, body: { pspReference: back(s, j(c).amount, j(c).reference).id, status: 'received' } };
        return no;
      },
      paidHook: (s) => item({ pspReference: s.pay, merchantReference: s.attempt, amount: s.amount, eventCode: 'AUTHORISATION', success: 'true' }),
      refundHook: (s, r) => item({ pspReference: r.id, originalReference: s.pay, merchantReference: r.ours, amount: r.amount, eventCode: 'REFUND', success: 'true' }),
      disputeHook: (s, st) => item({ pspReference: `D${s.pay}`, originalReference: s.pay, merchantReference: s.attempt, amount: s.amount, reason: 'Fraud', eventCode: { open: 'CHARGEBACK', won: 'CHARGEBACK_REVERSED', lost: 'SECOND_CHARGEBACK' }[st], success: 'true' }),
    } satisfies Provider;
  })(),
  (() => {
    const hook = (type: string, data: unknown): Hook => {
      const body = JSON.stringify({ type, data });
      return { body, headers: { 'cko-signature': mac('w', body, 'hex') } };
    };
    return {
      id: 'checkout_com',
      env: { CHECKOUT_COM_TEST_SECRET_KEY: 'sk_sbox_a', CHECKOUT_COM_TEST_PROCESSING_CHANNEL_ID: 'pc', CHECKOUT_COM_TEST_WEBHOOK_SECRET: 'w' },
      closes: false,
      answer(c, s) {
        const p = c.url.pathname;
        if (p === '/hosted-payments') {
          open(s, j(c).reference, j(c).amount, j(c).currency);
          s.page = `hpp_${s.page}`;
          return { status: 201, body: { id: s.page, _links: { redirect: { href: 'https://pay.sandbox.checkout.com/x' } } } };
        }
        if (p.endsWith(s.page)) return { body: s.ended ? { status: 'Expired' } : s.paid ? { status: 'Payment Received', payment_id: s.pay } : { status: 'Payment Pending' } };
        if (p.endsWith('/refunds')) return { status: 202, body: { action_id: back(s, j(c).amount, j(c).reference).id } };
        if (p.endsWith('/actions')) return { body: s.refunds.map((r) => ({ id: r.id, approved: r.done || undefined })) };
        if (p.endsWith(s.pay)) return { body: { id: s.pay, status: 'Captured', amount: s.amount, currency: s.currency, balances: { total_captured: s.amount } } };
        return no;
      },
      paidHook: (s) => hook('payment_captured', { id: s.pay, reference: s.attempt }),
      refundHook: (s, r) => hook('payment_refunded', { id: s.pay, action_id: r.id, reference: r.ours, amount: r.amount, currency: s.currency }),
      disputeHook: (s, st) => hook({ open: 'dispute_evidence_required', won: 'dispute_won', lost: 'dispute_lost' }[st], { id: `dsp_${s.pay}`, payment_id: s.pay, amount: s.amount, currency: s.currency, category: 'fraudulent' }),
    } satisfies Provider;
  })(),
  (() => {
    const hook = (name: string, object: unknown): Hook => {
      const body = JSON.stringify({ name, data: { object } });
      const ts = String(Date.now());
      return { body, headers: { 'x-timestamp': ts, 'x-signature': mac('w', ts + body, 'hex') } };
    };
    return {
      id: 'airwallex',
      env: { AIRWALLEX_TEST_CLIENT_ID: 'a', AIRWALLEX_TEST_API_KEY: 'b', AIRWALLEX_TEST_WEBHOOK_SECRET: 'w' },
      closes: true,
      answer(c, s) {
        const p = c.url.pathname;
        if (p.endsWith('/login')) return { status: 201, body: { token: 't' } };
        if (p.endsWith('/account')) return { body: { id: 'acct_1' } };
        const session = () => ({ id: s.page, status: s.paid ? 'COMPLETED' : s.ended ? 'EXPIRED' : s.closed ? 'CANCELLED' : 'ACTIVE', url: 'https://checkout.sandbox.airwallex.com/c', payment_intent_id: s.paid ? s.pay : undefined });
        if (p.endsWith('/checkout_sessions/create')) {
          open(s, j(c).payment_intent_data.merchant_order_id, j(c).line_items[0].price.unit_amount, j(c).currency);
          s.pay = `int_${s.pay}`;
          return { status: 201, body: session() };
        }
        if (p.endsWith('/cancel')) return (s.closed = true), { body: {} };
        if (p.endsWith(s.page)) return { body: session() };
        if (p.endsWith(s.pay)) return { body: { id: s.pay, status: 'SUCCEEDED', captured_amount: s.amount, currency: s.currency } };
        if (p.endsWith('/refunds/create')) {
          // The real one does not repeat its answer; it refuses.
          const before = s.refunds.find((r) => r.ours === j(c).request_id);
          if (before) return { status: 400, body: { code: 'duplicate_request', message: 'duplicate', details: {} } };
          return { status: 201, body: { id: back(s, j(c).amount, j(c).request_id).id, status: 'RECEIVED' } };
        }
        if (p.endsWith('/pa/refunds')) return { body: { items: s.refunds.map((r) => ({ id: r.id, status: 'ACCEPTED', metadata: { hover_refund: r.ours } })) } };
        const r = s.refunds.find((r) => p.endsWith(r.id));
        return r ? { body: { id: r.id, status: r.done ? 'SETTLED' : 'ACCEPTED' } } : no;
      },
      paidHook: (s) => hook('checkout_session.completed', { id: s.page, metadata: { hover_attempt: s.attempt } }),
      refundHook: (s, r) => hook('refund.settled', { id: r.id, status: 'SETTLED', amount: r.amount, currency: s.currency, payment_intent_id: s.pay, metadata: { hover_refund: r.ours } }),
      disputeHook: (s, st) => hook('payment_dispute.x', { id: `dst_${s.pay}`, payment_intent_id: s.pay, amount: s.amount, currency: s.currency, status: { open: 'REQUIRES_RESPONSE', won: 'WON', lost: 'LOST' }[st] }),
    } satisfies Provider;
  })(),
  (() => {
    const hook = (type: string, object: unknown): Hook => {
      const body = JSON.stringify({ type, data: { object } });
      return { body, headers: { 'x-square-hmacsha256-signature': mac('w', `${HOOK}/square${body}`, 'base64') } };
    };
    const payment = (s: State) => ({ id: s.pay, status: 'COMPLETED', note: s.attempt, total_money: { amount: s.amount, currency: s.currency } });
    return {
      id: 'square',
      env: { SQUARE_TEST_ACCESS_TOKEN: 'a', SQUARE_TEST_LOCATION_ID: 'L', SQUARE_TEST_WEBHOOK_SECRET: 'w' },
      closes: true,
      neverEnds: true,
      answer(c, s) {
        const p = c.url.pathname;
        if (c.method === 'POST' && p.endsWith('/payment-links')) {
          const m = j(c).quick_pay.price_money;
          open(s, j(c).payment_note, m.amount, m.currency);
          return { body: { payment_link: { id: s.page, url: 'https://sandbox.square.link/x', order_id: 'ord' } } };
        }
        if (c.method === 'DELETE') return (s.closed = true), { body: {} };
        if (p.endsWith(`payment-links/${s.page}`)) return { body: { payment_link: { id: s.page, url: 'https://sandbox.square.link/x', order_id: 'ord' } } };
        if (p.endsWith('/orders/ord')) return { body: { order: { tenders: s.paid ? [{ payment_id: s.pay }] : undefined } } };
        if (p.endsWith(`/payments/${s.pay}`)) return { body: { payment: payment(s) } };
        if (c.method === 'POST' && p.endsWith('/refunds')) return { body: { refund: { id: back(s, j(c).amount_money, j(c).idempotency_key).id, status: 'PENDING' } } };
        const r = s.refunds.find((r) => p.endsWith(r.id));
        return r ? { body: { refund: { id: r.id, status: r.done ? 'COMPLETED' : 'PENDING' } } } : no;
      },
      paidHook: (s) => hook('payment.updated', { payment: payment(s) }),
      refundHook: (s, r) => hook('refund.updated', { refund: { id: r.id, payment_id: s.pay, status: 'COMPLETED', amount_money: r.amount } }),
      disputeHook: (s, st) => hook('dispute.state.updated', { dispute: { id: `d${s.pay}`, disputed_payment: { payment_id: s.pay }, amount_money: { amount: s.amount, currency: s.currency }, reason: 'NOT_AS_DESCRIBED', state: { open: 'EVIDENCE_REQUIRED', won: 'WON', lost: 'LOST' }[st] } }),
    } satisfies Provider;
  })(),
  {
    id: 'klarna',
    env: { KLARNA_TEST_USERNAME: 'a', KLARNA_TEST_PASSWORD: 'b' },
    closes: true,
    unsigned: true,
    instantRefunds: true,
    answer(c, s) {
      const p = c.url.pathname;
      if (p === '/payments/v1/sessions') return open(s, j(c).merchant_reference1, j(c).order_amount, j(c).purchase_currency), { body: { session_id: 'kp' } };
      if (p === '/hpp/v1/sessions') return { status: 201, body: { session_id: s.page, redirect_url: 'https://pay.playground.klarna.com/x' } };
      if (c.method === 'DELETE') return (s.closed = true), { body: null };
      if (p.endsWith(s.page)) return { body: { session_id: s.page, status: s.paid ? 'COMPLETED' : s.ended ? 'FAILED' : 'WAITING', order_id: s.paid ? s.pay : undefined } };
      if (p === `/ordermanagement/v1/orders/${s.pay}`) return { body: { order_id: s.pay, status: 'CAPTURED', fraud_status: 'ACCEPTED', captured_amount: s.amount, remaining_authorized_amount: 0 } };
      if (p.endsWith(`${s.pay}/refunds`)) return back(s, j(c).refunded_amount), { status: 201, body: null };
      return no;
    },
    paidHook: (s) => ({ body: JSON.stringify({ session: { session_id: s.page, status: 'COMPLETED' } }) }),
  },
  {
    id: 'mollie',
    env: { MOLLIE_TEST_API_KEY: 'test_a' },
    closes: true,
    unsigned: true,
    answer(c, s) {
      const p = c.url.pathname;
      const pay = () => ({ id: s.pay, status: s.paid ? 'paid' : s.ended ? 'failed' : s.closed ? 'canceled' : 'open', amount: s.amount, _links: { checkout: { href: 'https://www.mollie.com/checkout/x' } } });
      if (c.method === 'POST' && p === '/v2/payments') {
        open(s, j(c).metadata.hover_attempt, j(c).amount, j(c).amount.currency);
        s.pay = `tr_${s.pay}`;
        return { status: 201, body: pay() };
      }
      if (c.method === 'DELETE') s.closed = true;
      if (p.endsWith(s.pay)) return { body: pay() };
      if (c.method === 'POST' && p.endsWith('/refunds')) return { status: 201, body: { id: back(s, j(c).amount).id, status: 'pending' } };
      const r = s.refunds.find((r) => p.endsWith(r.id));
      return r ? { body: { id: r.id, status: r.done ? 'refunded' : 'pending' } } : no;
    },
    paidHook: (s) => ({ body: `id=${s.pay}` }),
    refundHook: (s) => ({ body: `id=${s.pay}` }),
  },
  (() => {
    const hook = (type: string, more: object): Hook => {
      const body = JSON.stringify({ eventDetails: { type, ...more } });
      return { body, headers: { 'event-signature': `1/SHA256/${'0'.repeat(64)},2/SHA256/${mac('w', body, 'hex')}` } };
    };
    return {
      id: 'worldpay',
      env: { WORLDPAY_TEST_USERNAME: 'a', WORLDPAY_TEST_PASSWORD: 'b', WORLDPAY_TEST_ENTITY: 'PO1', WORLDPAY_TEST_WEBHOOK_SECRET: 'w' },
      closes: false,
      neverEnds: true,
      answer(c, s) {
        const p = c.url.pathname;
        if (p === '/payment_pages') return open(s, j(c).transactionReference, j(c).value.amount, j(c).value.currency), { body: { url: 'https://payments-test.worldpay.com/x' } };
        if (p === '/paymentQueries/payments')
          return { body: s.paid ? { _embedded: { payments: [{ lastEvent: 'settlementRequestSubmitted', value: { amount: s.amount, currency: s.currency }, _links: { 'cardPayments:partialRefund': { href: 'https://try.access.worldpay.com/payments/settlements/refunds/partials/abc' } } }] } } : {} };
        if (p.endsWith('/partials/abc')) return back(s, j(c).value, j(c).reference), { status: 202, body: {} };
        return no;
      },
      paidHook: (s) => hook('sentForSettlement', { transactionReference: s.attempt }),
      refundHook: (s, r) => hook('refunded', { transactionReference: s.attempt, reference: r.ours, amount: { value: r.amount.amount, currency: s.currency } }),
    } satisfies Provider;
  })(),
  (() => {
    const hook = (type: string, data: unknown): Hook => {
      const body = JSON.stringify({ type, data });
      return { body, headers: { salt: 'ss', timestamp: '1', signature: Buffer.from(mac('sk', `${HOOK}/rapydss1aksk${body}`, 'hex')).toString('base64') } };
    };
    return {
      id: 'rapyd',
      env: { RAPYD_TEST_ACCESS_KEY: 'ak', RAPYD_TEST_SECRET_KEY: 'sk' },
      closes: false,
      answer(c, s) {
        const p = c.url.pathname;
        const page = () => ({ data: { id: s.page, amount: s.amount, currency: s.currency, redirect_url: 'https://sandboxcheckout.rapyd.net/x', payment: s.paid ? { id: s.pay, status: 'CLO', paid: true, amount: s.amount, currency_code: s.currency } : s.ended ? { status: 'ERR', failure_message: 'No' } : {} } });
        if (p === '/v1/checkout') return open(s, j(c).merchant_reference_id, j(c).amount, j(c).currency), { body: page() };
        if (p.endsWith(s.page)) return { body: page() };
        if (p === '/v1/refunds') return { body: { data: { id: back(s, j(c).amount, j(c).merchant_reference_id).id, status: 'Pending' } } };
        const r = s.refunds.find((r) => p.endsWith(r.id));
        return r ? { body: { data: { id: r.id, status: r.done ? 'Completed' : 'Pending' } } } : no;
      },
      paidHook: (s) => hook('PAYMENT_COMPLETED', { id: s.pay, merchant_reference_id: s.attempt }),
      refundHook: (s, r) => hook('REFUND_COMPLETED', { id: r.id, payment: s.pay, status: 'Completed', merchant_reference_id: r.ours, amount: r.amount, currency: s.currency }),
      disputeHook: (s, st) => hook('PAYMENT_DISPUTE_UPDATED', { id: `dispute_${s.pay}`, original_transaction_id: s.pay, amount: s.amount, currency: s.currency, status: { open: 'ACT', won: 'WIN', lost: 'LOS' }[st] }),
    } satisfies Provider;
  })(),
  (() => {
    const hook = (o: unknown): Hook => {
      const body = JSON.stringify(o);
      const signature = createSign('RSA-SHA256').update(`POST /webhooks/test/alipay\nSANDBOX_a.1.${body}`).sign(keys.privateKey, 'base64');
      return { body, headers: { 'client-id': 'SANDBOX_a', 'request-time': '1', signature: `algorithm=RSA256,keyVersion=1,signature=${encodeURIComponent(signature)}` } };
    };
    const S = { resultStatus: 'S', resultCode: 'SUCCESS' };
    return {
      id: 'alipay',
      env: { ALIPAY_TEST_CLIENT_ID: 'SANDBOX_a', ALIPAY_TEST_PRIVATE_KEY: keys.privateKey, ALIPAY_TEST_PUBLIC_KEY: keys.publicKey },
      closes: true,
      answer(c, s) {
        const p = c.url.pathname;
        if (p.endsWith('/payments/pay')) return open(s, j(c).paymentRequestId, j(c).paymentAmount, j(c).paymentAmount.currency), { body: { result: { resultStatus: 'U', resultCode: 'PAYMENT_IN_PROCESS' }, paymentId: s.pay, normalUrl: 'https://open-sea-global.alipay.com/x' } };
        if (p.endsWith('/inquiryPayment')) return { body: { result: S, paymentStatus: s.paid ? 'SUCCESS' : s.ended ? 'FAIL' : 'PROCESSING', paymentAmount: s.amount } };
        if (p.endsWith('/cancel')) return (s.closed = true), { body: { result: S } };
        if (p.endsWith('/payments/refund')) return { body: { result: { resultStatus: 'U', resultCode: 'REFUND_IN_PROCESS' }, refundId: back(s, j(c).refundAmount).id } };
        if (p.endsWith('/inquiryRefund')) return { body: { result: S, refundId: j(c).refundId, refundStatus: s.refunds.find((r) => r.id === j(c).refundId)!.done ? 'SUCCESS' : 'PROCESSING' } };
        return no;
      },
      paidHook: (s) => hook({ notifyType: 'PAYMENT_RESULT', paymentId: s.pay, paymentRequestId: s.attempt }),
      refundHook: (s) => hook({ notifyType: 'REFUND_RESULT', paymentId: s.pay }),
    } satisfies Provider;
  })(),
  (() => {
    const hook = (payload: unknown): Hook => {
      const body = JSON.stringify({ payload });
      return { body, headers: { 'x-razorpay-signature': mac('w', body, 'hex') } };
    };
    return {
      id: 'razorpay',
      env: { RAZORPAY_TEST_KEY_ID: 'rzp_test_a', RAZORPAY_TEST_KEY_SECRET: 'b', RAZORPAY_TEST_WEBHOOK_SECRET: 'w' },
      payment: { currency: 'INR' },
      closes: true,
      answer(c, s) {
        const p = c.url.pathname;
        const link = () => ({ id: s.page, short_url: 'https://rzp.io/i/x', status: s.paid ? 'paid' : s.ended ? 'expired' : s.closed ? 'cancelled' : 'created', amount_paid: s.paid ? s.amount : 0, payments: s.paid ? [{ payment_id: s.pay, status: 'captured' }] : null });
        if (p === '/v1/payment_links') return open(s, j(c).reference_id, j(c).amount, j(c).currency), { body: link() };
        if (p.endsWith('/cancel')) return (s.closed = true), { body: link() };
        if (p.endsWith(s.page)) return { body: link() };
        if (p.endsWith(`${s.pay}/refund`)) return { body: { id: back(s, j(c).amount, j(c).receipt).id, status: 'pending' } };
        const r = s.refunds.find((r) => p.endsWith(r.id));
        return r ? { body: { id: r.id, status: r.done ? 'processed' : 'pending' } } : no;
      },
      paidHook: (s) => hook({ payment_link: { entity: { id: s.page, reference_id: s.attempt } } }),
      refundHook: (s, r) => hook({ refund: { entity: { id: r.id, payment_id: s.pay, amount: r.amount, status: 'processed', notes: { hover_refund: r.ours } } } }),
      disputeHook: (s, st) => hook({ dispute: { entity: { id: `disp_${s.pay}`, payment_id: s.pay, amount: s.amount, currency: s.currency, reason_code: 'goods_not_received', status: st } } }),
    } satisfies Provider;
  })(),
  {
    id: 'xendit',
    env: { XENDIT_TEST_SECRET_KEY: 'xnd_development_a', XENDIT_TEST_WEBHOOK_TOKEN: 'w' },
    payment: { currency: 'PHP' },
    closes: true,
    answer(c, s) {
      const p = c.url.pathname;
      const inv = () => ({ id: s.page, invoice_url: 'https://checkout-staging.xendit.co/x', status: s.paid ? 'PAID' : s.ended || s.closed ? 'EXPIRED' : 'PENDING', amount: s.amount, currency: s.currency });
      if (p === '/v2/invoices') return open(s, j(c).external_id, j(c).amount, j(c).currency), { body: inv() };
      if (p.endsWith('/expire!')) return (s.closed = true), { body: inv() };
      if (p.endsWith(s.page)) return { body: inv() };
      if (p === '/refunds') return { body: { id: back(s, j(c).amount, j(c).reference_id).id, status: 'PENDING' } };
      const r = s.refunds.find((r) => p.endsWith(r.id));
      return r ? { body: { id: r.id, status: r.done ? 'SUCCEEDED' : 'PENDING' } } : no;
    },
    paidHook: (s) => ({ body: JSON.stringify({ id: s.page, external_id: s.attempt, status: 'PAID' }), headers: { 'x-callback-token': 'w' } }),
    refundHook: (s) => ({ body: JSON.stringify({ event: 'refund.succeeded', data: { invoice_id: s.page } }), headers: { 'x-callback-token': 'w' } }),
  },
  {
    id: 'mercado_pago',
    env: { MERCADO_PAGO_TEST_ACCESS_TOKEN: 'a', MERCADO_PAGO_TEST_WEBHOOK_SECRET: 'w' },
    payment: { currency: 'BRL', country: 'BR' },
    closes: true,
    answer(c, s) {
      const p = c.url.pathname;
      const pay = () => ({ id: Number(s.pay), status: 'approved', external_reference: s.attempt, transaction_amount: s.amount, currency_id: s.currency });
      const page = () => ({ id: s.page, external_reference: s.attempt, init_point: 'https://www.mercadopago.com.br/x', expires: s.ended, expiration_date_to: '2020-01-01T00:00:00Z' });
      if (p === '/checkout/preferences') {
        open(s, j(c).external_reference, j(c).items[0].unit_price, j(c).items[0].currency_id);
        s.pay = String(parseInt(s.pay.slice(2, 12), 16)); // Mercado Pago's ids are numbers
        return { status: 201, body: page() };
      }
      if (c.method === 'PUT') s.closed = true;
      if (p.endsWith(s.page)) return { body: page() };
      if (p === '/v1/payments/search') return { body: { results: [...(s.paid ? [pay()] : []), { id: 1, status: 'rejected' }] } };
      if (c.method === 'POST' && p.endsWith('/refunds')) {
        const r = back(s, j(c).amount);
        r.id = String(parseInt(r.id.slice(2, 12), 16));
        return { status: 201, body: { id: Number(r.id), status: 'in_process' } };
      }
      if (p.includes('/refunds/')) return { body: { id: p.split('/').at(-1), status: s.refunds.find((r) => p.endsWith(`/${r.id}`))?.done ? 'approved' : 'in_process' } };
      if (p === `/v1/payments/${s.pay}`) return { body: pay() };
      return no;
    },
    paidHook(s) {
      return { body: JSON.stringify({ type: 'payment', data: { id: s.pay } }), headers: { 'x-request-id': 'rq', 'x-signature': `ts=1,v1=${mac('w', `id:${s.pay};request-id:rq;ts:1;`, 'hex')}` } };
    },
    refundHook(s) {
      return this.paidHook(s);
    },
  },
  (() => {
    const hook = (o: unknown): Hook => {
      const body = JSON.stringify(o);
      return { body, headers: { 'x-date': 'd', authorization: `V2-HMAC-SHA256, Signature: ${mac('sk', `ld${body}`, 'hex')}` } };
    };
    return {
      id: 'dlocal',
      env: { DLOCAL_TEST_LOGIN: 'l', DLOCAL_TEST_TRANS_KEY: 't', DLOCAL_TEST_SECRET_KEY: 'sk' },
      payment: { currency: 'BRL', country: 'BR', customer },
      closes: false,
      answer(c, s) {
        const p = c.url.pathname;
        const pay = () => ({ id: s.pay, status: s.paid ? 'PAID' : s.ended ? 'REJECTED' : 'PENDING', amount: s.amount, currency: s.currency, order_id: s.attempt, redirect_url: 'https://sandbox.dlocal.com/collect/x' });
        if (p === '/payments') return open(s, j(c).order_id, j(c).amount, j(c).currency), { body: pay() };
        if (p.endsWith(s.pay)) return { body: pay() };
        if (p === '/refunds') return { body: { id: back(s, j(c).amount, j(c).order_refund_id).id, status: 'PENDING' } };
        const r = s.refunds.find((r) => p.endsWith(r.id));
        return r ? { body: { id: r.id, status: r.done ? 'SUCCESS' : 'PENDING' } } : no;
      },
      paidHook: (s) => hook({ id: s.pay, order_id: s.attempt, status: 'PAID' }),
      refundHook: (s, r) => hook({ id: r.id, payment_id: s.pay, order_refund_id: r.ours, amount: r.amount, currency: s.currency, status: 'SUCCESS' }),
    } satisfies Provider;
  })(),
  (() => {
    const hook = (event: string, data: unknown): Hook => {
      const body = JSON.stringify({ event, data });
      return { body, headers: { 'x-paystack-signature': mac('sk_test_a', body, 'hex', 'sha512') } };
    };
    return {
      id: 'paystack',
      env: { PAYSTACK_TEST_SECRET_KEY: 'sk_test_a' },
      payment: { currency: 'NGN', customer },
      closes: false,
      answer(c, s) {
        const p = c.url.pathname;
        if (p.endsWith('/initialize')) {
          if (!/^[A-Za-z0-9.=-]+$/.test(j(c).reference)) return { status: 400, body: { message: 'Invalid reference' } };
          open(s, j(c).reference, j(c).amount, j(c).currency);
          return { body: { data: { reference: s.attempt, authorization_url: 'https://checkout.paystack.com/x' } } };
        }
        if (p.endsWith(`verify/${s.attempt}`)) return { body: { data: { status: s.paid ? 'success' : s.ended ? 'failed' : 'abandoned', amount: s.amount, currency: s.currency } } };
        if (p === '/refund') return { body: { data: { id: back(s, j(c).amount).id, status: 'pending' } } };
        const r = s.refunds.find((r) => p.endsWith(r.id));
        return r ? { body: { data: { id: r.id, status: r.done ? 'processed' : 'pending' } } } : no;
      },
      paidHook: (s) => hook('charge.success', { reference: s.attempt }),
      refundHook: (s) => hook('refund.processed', { transaction_reference: s.attempt }),
      disputeHook: (s, st) => hook('charge.dispute.create', { id: `9${s.pay}`, refund_amount: s.amount, currency: s.currency, transaction: { reference: s.attempt }, status: st === 'open' ? 'awaiting-merchant-feedback' : 'resolved', resolution: st === 'won' ? 'declined' : 'merchant-accepted' }),
    } satisfies Provider;
  })(),
  {
    id: 'flutterwave',
    env: { FLUTTERWAVE_TEST_SECRET_KEY: 'FLWSECK_TEST-a', FLUTTERWAVE_TEST_WEBHOOK_SECRET: 'w' },
    payment: { currency: 'NGN', customer },
    closes: false,
    answer(c, s) {
      const p = c.url.pathname;
      if (p === '/v3/payments') return open(s, j(c).tx_ref, j(c).amount, j(c).currency), { body: { data: { link: 'https://checkout-testing.flutterwave.com/x' } } };
      if (p.endsWith('/verify_by_reference')) return s.paid || s.ended ? { body: { data: { id: s.pay, tx_ref: s.attempt, status: s.paid ? 'successful' : 'failed', amount: s.amount, currency: s.currency } } } : { status: 400, body: { message: 'No transaction was found for this id' } };
      if (p.endsWith(`${s.pay}/refund`)) return { body: { data: { id: back(s, j(c).amount).id, status: 'pending' } } };
      const r = s.refunds.find((r) => p.endsWith(r.id));
      return r ? { body: { data: { id: r.id, status: r.done ? 'completed' : 'pending' } } } : no;
    },
    paidHook: (s) => ({ body: JSON.stringify({ event: 'charge.completed', data: { id: s.pay, tx_ref: s.attempt } }), headers: { 'verif-hash': 'w' } }),
    refundHook: (s) => ({ body: JSON.stringify({ event: 'refund.completed', data: { TransactionId: s.pay } }), headers: { 'verif-hash': 'w' } }),
  },
];
