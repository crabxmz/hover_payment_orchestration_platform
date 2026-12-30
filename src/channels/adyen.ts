import { exponent, rescale } from '../money.ts';
import { hmac, rest, safeEqual } from './http.ts';
import type { ChannelDefinition, ChannelEvent, ChannelPayment } from './types.ts';

// Where Adyen's minor units differ from ISO 4217.
const digits = (c: string) => (({ CLP: 2, ISK: 2, CVE: 0, IDR: 0 }) as Record<string, number>)[c] ?? exponent(c);
const money = (amount: number, currency: string) => ({ currency, value: rescale(amount, exponent(currency), digits(currency)) });
const minor = (m: any) => rescale(m.value, digits(m.currency), exponent(m.currency));

const link = (l: any): ChannelPayment => {
  if (l.status === 'expired') return { reference: l.id, status: 'failed', error: { code: 'expired', message: 'The payment page has expired' } };
  // Paid, but only the webhook knows the payment's own reference, which refunds need.
  if (l.status !== 'active') return { reference: l.id, status: 'processing' };
  return { reference: l.id, status: 'requires_action', nextAction: { type: 'redirect', url: l.url } };
};
const isLink = (reference: string) => reference.startsWith('PL');

export const adyen: ChannelDefinition = {
  id: 'adyen',
  name: 'Adyen',
  cards: true,
  flow: 'redirect',
  config: [
    { name: 'api_key', required: true, help: 'API key of your API credential' },
    { name: 'merchant_account', required: true, help: 'Merchant account name' },
    { name: 'hmac_key', required: true, help: 'HMAC key of the Standard webhook. Required: payments complete by webhook' },
    { name: 'live_prefix', help: 'Live mode: the prefix of your live endpoint URL' },
  ],
  testMethods: { success: { token: 'adyen_test_success' }, decline: { token: 'adyen_test_decline' } },
  create(config, { mode }) {
    if (mode === 'live' && !config.live_prefix) throw new Error('ADYEN_LIVE_LIVE_PREFIX is missing');
    const base = mode === 'live' ? `https://${config.live_prefix}-checkout-live.adyenpayments.com/checkout/v71` : 'https://checkout-test.adyen.com/v71';
    const send = rest('Adyen', base, () => ({ 'x-api-key': config.api_key! }), (b) => ({ code: b?.errorCode, message: b?.message }));
    const merchantAccount = config.merchant_account;
    const key = (k: string) => ({ headers: { 'idempotency-key': k } });

    return {
      ping: async () => void (await send('POST', '/paymentMethods', { merchantAccount })),

      async create(p) {
        const common = { merchantAccount, reference: p.attempt, amount: money(p.amount, p.currency), returnUrl: p.returnUrl, shopperEmail: p.customer?.email, countryCode: p.country ?? undefined };
        if (mode === 'test' && String(p.method.token).startsWith('adyen_test_')) {
          // Adyen's own pre-encrypted test card, so the sandbox check needs no browser.
          const r = await send(
            'POST',
            '/payments',
            {
              ...common,
              paymentMethod: { type: 'scheme', encryptedCardNumber: 'test_4111111111111111', encryptedExpiryMonth: 'test_03', encryptedExpiryYear: 'test_2030', encryptedSecurityCode: 'test_737' },
              additionalData: { manualCapture: String(!p.capture), ...(p.method.token === 'adyen_test_decline' ? { RequestedTestAcquirerResponseCode: '2' } : {}) },
            },
            key(p.attempt),
          );
          if (r.resultCode === 'Authorised') return { reference: r.pspReference, status: p.capture ? 'succeeded' : 'authorized' };
          return { reference: r.pspReference, status: 'failed', error: { code: r.refusalReasonCode ?? r.resultCode, message: r.refusalReason ?? 'The payment was declined' } };
        }
        return link(await send('POST', '/paymentLinks', { ...common, description: p.description.slice(0, 280), manualCapture: !p.capture }, key(p.attempt)));
      },

      async retrieve(reference) {
        if (!isLink(reference)) return null; // Adyen reports payments by webhook only
        const l = await send('GET', `/paymentLinks/${reference}`);
        return l && link(l);
      },

      // Accepted here, confirmed by a CAPTURE, CANCELLATION or REFUND webhook.
      async capture({ reference, amount, currency, key: k }) {
        await send('POST', `/payments/${reference}/captures`, { merchantAccount, amount: money(amount, currency) }, key(k));
        return { reference, status: 'processing' };
      },
      async void({ reference, key: k }) {
        if (isLink(reference)) {
          await send('PATCH', `/paymentLinks/${reference}`, { status: 'expired' });
          return { reference, status: 'canceled' };
        }
        await send('POST', `/payments/${reference}/cancels`, { merchantAccount }, key(k));
        return { reference, status: 'processing' };
      },
      async refund(r) {
        const reply = await send('POST', `/payments/${r.paymentReference}/refunds`, { merchantAccount, amount: money(r.amount, r.currency), reference: r.refundId }, key(r.refundId));
        return { reference: reply.pspReference, status: 'pending' };
      },

      webhookReply: '[accepted]',
      parseWebhook(raw) {
        const out: ChannelEvent[] = [];
        for (const { NotificationRequestItem: n } of JSON.parse(raw.toString('utf8')).notificationItems) {
          const signed = [n.pspReference, n.originalReference, n.merchantAccountCode, n.merchantReference, n.amount?.value, n.amount?.currency, n.eventCode, n.success].map((v) => v ?? '').join(':');
          if (!safeEqual(String(n.additionalData?.hmacSignature ?? ''), hmac(Buffer.from(config.hmac_key!, 'hex'), signed, 'base64'))) throw new Error('bad signature');
          const ok = String(n.success) === 'true';
          const payment = n.originalReference;
          const attempt = n.merchantReference;
          const open = { type: 'dispute' as const, reference: n.pspReference, paymentReference: payment, currency: n.amount?.currency, reason: n.reason };
          switch (n.eventCode) {
            case 'AUTHORISATION':
              // A refused try on a payment page is not the end: the page stays open for another card.
              if (ok) out.push({ type: 'payment', reference: n.pspReference, attempt, state: { reference: n.pspReference, status: 'approved' } });
              break;
            case 'CAPTURE':
              if (ok) out.push({ type: 'payment', reference: payment, attempt, state: { reference: payment, status: 'succeeded', captured: minor(n.amount) } });
              else out.push({ type: 'operation_failed', operation: 'capture', reference: payment, error: { code: 'capture_failed', message: n.reason || 'Adyen refused the capture' } });
              break;
            case 'CAPTURE_FAILED': // said yes at first; the bank or the card network then said no
              out.push({ type: 'operation_failed', operation: 'capture', reference: payment, error: { code: 'capture_failed', message: n.reason || 'The bank refused the capture' }, undone: { amount: minor(n.amount), currency: n.amount?.currency, reference: n.pspReference } });
              break;
            case 'CANCELLATION':
              if (ok) out.push({ type: 'payment', reference: payment, attempt, state: { reference: payment, status: 'canceled' } });
              else out.push({ type: 'operation_failed', operation: 'void', reference: payment, error: { code: 'void_failed', message: n.reason || 'Adyen refused to cancel' } });
              break;
            case 'REFUND':
            case 'REFUND_FAILED': {
              const done = ok && n.eventCode === 'REFUND';
              out.push({ type: 'refund', reference: n.pspReference, paymentReference: payment, refundId: n.merchantReference, amount: minor(n.amount), status: done ? 'succeeded' : 'failed', error: done ? undefined : { code: 'refund_failed', message: n.reason || 'Adyen could not complete the refund' } });
              break;
            }
            case 'NOTIFICATION_OF_CHARGEBACK':
            case 'CHARGEBACK':
              out.push({ ...open, amount: minor(n.amount), status: 'needs_response' });
              break;
            case 'CHARGEBACK_REVERSED':
              out.push({ ...open, amount: minor(n.amount), status: 'won' });
              break;
            case 'SECOND_CHARGEBACK':
              out.push({ ...open, amount: minor(n.amount), status: 'lost' });
          }
        }
        return out;
      },
    };
  },
};
