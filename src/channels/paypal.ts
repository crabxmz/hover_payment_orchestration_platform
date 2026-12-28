import { ChannelError } from '../errors.ts';
import { exponent, fromDecimal, rescale } from '../money.ts';
import { cachedToken, call, header, rest } from './http.ts';
import type { ChannelDefinition, ChannelEvent, ChannelPayment, ChannelRefund, DisputeStatus } from './types.ts';

// PayPal takes these two in whole units only.
const digits = (c: string) => (c === 'HUF' || c === 'TWD' ? 0 : exponent(c));
const money = (amount: number, c: string) => ({ currency_code: c, value: (rescale(amount, exponent(c), digits(c)) / 10 ** digits(c)).toFixed(digits(c)) });
const minor = (m: any) => fromDecimal(Number(m.value), m.currency_code);

// PayPal's sandbox card and the cardholder names that trigger a result. Lets the sandbox check run without a buyer.
const TEST_HOLDERS: Record<string, string> = { paypal_test_success: 'Test Buyer', paypal_test_decline: 'CCREJECT-REFUSED' };

// The bank's answer, where it helps the customer or tells routing not to bother.
const REASONS: Record<string, string> = {
  '5120': 'The card has insufficient funds',
  '5400': 'The card has expired',
  '5180': 'Invalid card number',
  '00N7': 'The security code (CVC) is wrong',
  '9500': 'The payment was declined as suspected fraud',
  '9520': 'The payment was declined: lost or stolen card',
};

function toPayment(order: any): ChannelPayment {
  const capture = order.purchase_units?.[0]?.payments?.captures?.at(-1);
  if (capture) {
    if (capture.status === 'PENDING') return { reference: order.id, status: 'processing' };
    if (capture.status === 'DECLINED' || capture.status === 'FAILED') {
      const code = capture.processor_response?.response_code;
      return { reference: order.id, status: 'failed', error: { code: code ?? 'declined', message: REASONS[code] ?? 'PayPal declined the payment' } };
    }
    return { reference: capture.id, status: 'succeeded', captured: minor(capture.amount) };
  }
  if (order.status === 'VOIDED') return { reference: order.id, status: 'canceled' };
  const url = order.links?.find((l: any) => l.rel === 'payer-action' || l.rel === 'approve')?.href;
  return { reference: order.id, status: 'requires_action', nextAction: url ? { type: 'redirect', url } : undefined };
}

function toRefund(r: any): ChannelRefund {
  if (r.status === 'COMPLETED') return { reference: r.id, status: 'succeeded' };
  if (r.status === 'FAILED' || r.status === 'CANCELLED') return { reference: r.id, status: 'failed', error: { code: r.status_details?.reason ?? r.status, message: 'PayPal could not complete the refund' } };
  return { reference: r.id, status: 'pending' };
}

function toDispute(d: any): DisputeStatus {
  if (d.status === 'RESOLVED') return /SELLER_FAVOU?R|CANCELED_BY_BUYER|DENIED/.test(d.dispute_outcome?.outcome_code ?? '') ? 'won' : 'lost';
  return d.status === 'WAITING_FOR_SELLER_RESPONSE' || d.status === 'OPEN' ? 'needs_response' : 'under_review';
}

export const paypal: ChannelDefinition = {
  id: 'paypal',
  name: 'PayPal',
  flow: 'redirect',
  // Anything else is refused with CURRENCY_NOT_SUPPORTED. Checked against the sandbox.
  currencies: ['AUD', 'BRL', 'CAD', 'CHF', 'CZK', 'DKK', 'EUR', 'GBP', 'HKD', 'HUF', 'ILS', 'JPY', 'MXN', 'MYR', 'NOK', 'NZD', 'PHP', 'PLN', 'SEK', 'SGD', 'THB', 'TWD', 'USD'],
  testMethods: { success: { token: 'paypal_test_success' }, decline: { token: 'paypal_test_decline' } },
  config: [
    { name: 'client_id', required: true, help: 'Client ID of your REST app' },
    { name: 'client_secret', required: true, help: 'Secret of the same app' },
    { name: 'webhook_id', help: 'ID of the webhook, shown after you add its URL to the app' },
  ],
  create(config, { mode }) {
    const base = mode === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
    const token = cachedToken(async () => {
      const { status, body } = await call('PayPal', `${base}/v1/oauth2/token`, {
        method: 'POST',
        headers: { authorization: `Basic ${Buffer.from(`${config.client_id}:${config.client_secret}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=client_credentials',
      });
      if (status !== 200) throw new ChannelError('auth', body?.error ?? String(status), 'PayPal rejected our credentials');
      return { token: body.access_token, seconds: body.expires_in };
    });
    const send = rest('PayPal', base, async () => ({ authorization: `Bearer ${await token()}` }), (b) => ({
      code: b?.details?.[0]?.issue ?? b?.name,
      message: b?.details?.[0]?.description ?? b?.message,
      declined: b?.details?.[0]?.issue === 'INSTRUMENT_DECLINED',
    }));
    const key = (k: string) => ({ headers: { 'paypal-request-id': k } });

    return {
      ping: async () => void (await token()),

      async create(p) {
        const card = mode === 'test' ? TEST_HOLDERS[String(p.method.token)] : undefined;
        return toPayment(
          await send(
            'POST',
            '/v2/checkout/orders',
            {
              intent: 'CAPTURE',
              purchase_units: [{ reference_id: 'default', custom_id: p.attempt, description: p.description.slice(0, 127), amount: money(p.amount, p.currency) }],
              payment_source: card
                ? { card: { number: '4111111111111111', expiry: '2030-12', security_code: '123', name: card, billing_address: { country_code: 'US', postal_code: '95131' } } }
                : { paypal: { experience_context: { return_url: p.returnUrl, cancel_url: p.returnUrl, user_action: 'PAY_NOW', shipping_preference: 'NO_SHIPPING' } } },
            },
            { headers: { 'paypal-request-id': p.attempt, prefer: 'return=representation' } },
          ),
        );
      },

      async retrieve(reference) {
        const order = await send('GET', `/v2/checkout/orders/${reference}`);
        if (!order) {
          // Once paid, we keep the id of the capture instead.
          const c = await send('GET', `/v2/payments/captures/${reference}`);
          return c && toPayment({ id: reference, purchase_units: [{ payments: { captures: [c] } }] });
        }
        if (order.status !== 'APPROVED' || order.purchase_units?.[0]?.payments?.captures?.length) return toPayment(order);
        // The customer said yes on PayPal's page. The money only moves when we collect it.
        try {
          return toPayment(await send('POST', `/v2/checkout/orders/${reference}/capture`, {}, key(`${reference}:capture`)));
        } catch (e) {
          if (e instanceof ChannelError && e.kind === 'declined') return { reference, status: 'failed', error: { code: e.code, message: 'PayPal declined this way to pay. Choose another one in PayPal' } };
          throw e;
        }
      },

      // An order that we never collect expires by itself and costs the customer nothing.
      void: async ({ reference }) => ({ reference, status: 'canceled' }),

      async refund(r) {
        return toRefund(await send('POST', `/v2/payments/captures/${r.paymentReference}/refund`, { amount: money(r.amount, r.currency), custom_id: r.refundId }, key(r.refundId)));
      },
      async retrieveRefund({ reference }) {
        const r = await send('GET', `/v2/payments/refunds/${reference}`);
        return r && toRefund(r);
      },

      async parseWebhook(raw, h) {
        if (!config.webhook_id) throw new Error('PAYPAL webhook id is not configured');
        // PayPal checks its own signature. The event must go back byte for byte, so splice it in as text.
        const fields = { auth_algo: 'paypal-auth-algo', cert_url: 'paypal-cert-url', transmission_id: 'paypal-transmission-id', transmission_sig: 'paypal-transmission-sig', transmission_time: 'paypal-transmission-time' };
        const meta = Object.entries(fields).map(([k, name]) => `${JSON.stringify(k)}:${JSON.stringify(header(h, name))}`);
        const event = JSON.parse(raw.toString('utf8'));
        const { status, body } = await call('PayPal', `${base}/v1/notifications/verify-webhook-signature`, {
          method: 'POST',
          headers: { authorization: `Bearer ${await token()}`, 'content-type': 'application/json' },
          body: `{${meta.join(',')},"webhook_id":${JSON.stringify(config.webhook_id)},"webhook_event":${raw.toString('utf8')}}`,
        });
        if (status !== 200 || body?.verification_status !== 'SUCCESS') throw new Error('bad signature');

        const o = event.resource;
        const type: string = event.event_type;
        const out: ChannelEvent[] = [];
        if (type === 'PAYMENT.CAPTURE.REFUNDED') {
          const capture = o.links?.find((l: any) => l.rel === 'up')?.href?.split('/').at(-1);
          if (capture) out.push({ type: 'refund', paymentReference: capture, refundId: o.custom_id, amount: minor(o.amount), ...toRefund(o), reference: o.id });
        } else if (type.startsWith('CHECKOUT.ORDER.')) {
          out.push({ type: 'payment', reference: o.id, attempt: o.purchase_units?.[0]?.custom_id });
        } else if (type.startsWith('PAYMENT.CAPTURE.')) {
          out.push({ type: 'payment', reference: o.id, attempt: o.custom_id });
        } else if (type.startsWith('CUSTOMER.DISPUTE.')) {
          out.push({
            type: 'dispute',
            reference: o.dispute_id,
            paymentReference: o.disputed_transactions?.[0]?.seller_transaction_id ?? '',
            amount: minor(o.dispute_amount),
            currency: o.dispute_amount.currency_code,
            reason: o.reason?.toLowerCase(),
            status: toDispute(o),
            evidenceDueBy: o.seller_response_due_date ? Math.floor(Date.parse(o.seller_response_due_date) / 1000) : undefined,
          });
        }
        return out;
      },
    };
  },
};
