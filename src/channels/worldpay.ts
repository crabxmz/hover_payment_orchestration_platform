import { ChannelError } from '../errors.ts';
import { header, hmac, rest, safeEqual, dashed, undashed } from './http.ts';
import type { ChannelDefinition, ChannelPayment } from './types.ts';

const PAGES = 'application/vnd.worldpay.payment_pages-v1.hal+json';

/**
 * Access Worldpay with its hosted payment pages. Payments settle by themselves.
 * Worldpay's query service can lag a minute behind, so a payment may stay open that long.
 */
export const worldpay: ChannelDefinition = {
  id: 'worldpay',
  name: 'Worldpay',
  cards: true,
  flow: 'redirect',
  config: [
    { name: 'username', required: true, help: 'API username' },
    { name: 'password', required: true, help: 'API password' },
    { name: 'entity', required: true, help: 'Entity reference (PO...)' },
    { name: 'narrative', default: 'Checkout', help: 'Name on the card statement, up to 24 characters' },
    { name: 'webhook_secret', help: 'Shared secret of the event signature' },
  ],
  create(config, { mode }) {
    const origin = mode === 'live' ? 'https://access.worldpay.com' : 'https://try.access.worldpay.com';
    const auth = `Basic ${Buffer.from(`${config.username}:${config.password}`).toString('base64')}`;
    const send = rest('Worldpay', origin, () => ({ authorization: auth }), (b) => ({ code: b?.errorName, message: b?.message }));

    async function find(reference: string): Promise<any | null> {
      const r = await send('GET', `/paymentQueries/payments?transactionReference=${encodeURIComponent(reference)}`);
      return [r?._embedded?.payments ?? []].flat().at(-1) ?? null;
    }
    return {
      resendRefunds: false,
      ping: async () => void (await find('hover-credentials-check')),
      async create(p) {
        const reference = dashed(p.attempt);
        const { url } = await send(
          'POST',
          '/payment_pages',
          {
            transactionReference: reference,
            merchant: { entity: config.entity },
            narrative: { line1: config.narrative!.slice(0, 24) },
            value: { currency: p.currency, amount: p.amount },
            description: p.description.slice(0, 128),
            resultURLs: Object.fromEntries(['successURL', 'pendingURL', 'failureURL', 'errorURL', 'cancelURL', 'expiryURL'].map((k) => [k, p.returnUrl])),
          },
          { headers: { accept: PAGES, 'content-type': PAGES } },
        );
        return { reference, status: 'requires_action', nextAction: { type: 'redirect', url } };
      },
      async retrieve(reference): Promise<ChannelPayment> {
        const p = await find(reference);
        const last: string = p?.lastEvent ?? '';
        if (!p || /(Refused|Failed|TimedOut)$/.test(last) && /^(authorization|sale)/.test(last)) return { reference, status: 'requires_action' }; // the page stays open
        if (/^cancellationRequestSubmitted|^reversalRequestSubmitted/.test(last)) return { reference, status: 'canceled' };
        if (/Requested$/.test(last) && /^(authorization|sale)/.test(last)) return { reference, status: 'processing' };
        return { reference, status: 'approved', captured: p.value?.amount };
      },
      async refund(r) {
        // Worldpay tells us where to refund a payment; the address is different for each one.
        const p = await find(r.paymentReference);
        const links = p?._links ?? {};
        const name = Object.keys(links).find((k) => k.endsWith(':partialRefund'));
        if (!name) throw new ChannelError('invalid', 'not_refundable_yet', 'Worldpay does not allow a refund of this payment yet. Try again once it has settled');
        const url = new URL(links[name].href);
        if (url.origin !== origin) throw new ChannelError('invalid', 'bad_link', 'Worldpay sent an unexpected refund address');
        await send('POST', url.pathname + url.search, { reference: r.refundId, value: { amount: r.amount, currency: r.currency } }, { retry: false });
        return { reference: r.refundId, status: 'pending' };
      },
      parseWebhook(raw, h) {
        if (!config.webhook_secret) throw new Error('WORLDPAY webhook secret is not configured');
        const expected = hmac(config.webhook_secret, raw, 'hex');
        if (!header(h, 'event-signature').split(',').some((s) => safeEqual(s.trim().split('/')[2]?.toLowerCase() ?? '', expected))) throw new Error('bad signature');
        const d = JSON.parse(raw.toString('utf8')).eventDetails;
        const reference = d?.transactionReference;
        if (!reference) return [];
        const done = { refunded: 'succeeded', refundFailed: 'failed' }[d.type as string] as 'succeeded' | 'failed' | undefined;
        if (done) return [{ type: 'refund', reference: d.reference ?? d.transactionReference, refundId: d.reference, paymentReference: reference, amount: d.amount?.value ?? 0, status: done, error: done === 'failed' ? { code: 'failed', message: 'Worldpay could not complete the refund' } : undefined }];
        return [{ type: 'payment', reference, attempt: undashed(reference) }];
      },
    };
  },
};
