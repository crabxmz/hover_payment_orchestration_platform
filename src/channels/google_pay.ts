import { toDecimalString } from '../money.ts';
import type { ChannelDefinition } from './types.ts';

/** Like Apple Pay, a wallet: Google hands over an encrypted card, the acquirer charges it. */
export const googlePay: ChannelDefinition = {
  id: 'google_pay',
  name: 'Google Pay',
  config: [
    { name: 'merchant_name', required: true, help: 'Name on the payment sheet' },
    { name: 'merchant_id', help: 'From the Google Pay & Wallet Console. Needed in live mode' },
    { name: 'country', default: 'US', help: 'Two-letter country of the merchant' },
    { name: 'networks', default: 'VISA,MASTERCARD,AMEX', help: 'Card networks, comma separated' },
  ],
  csp: {
    script: ['https://pay.google.com'],
    frame: ['https://pay.google.com'],
    connect: ['https://pay.google.com', 'https://google.com', 'https://www.google.com'],
    img: ['https://www.gstatic.com'],
  },
  create(config, { mode, resolve }) {
    const stripe = resolve('stripe');
    if (!stripe) throw new Error(`Google Pay (${mode}) charges through Stripe, which is not configured`);
    if (mode === 'live' && !config.merchant_id) throw new Error('GOOGLE_PAY_LIVE_MERCHANT_ID is missing');
    return {
      processor: 'stripe',
      ping: () => stripe.ping(), // Google has nothing to log in to
      create: (p) => {
        // Google returns the Stripe token as JSON text: {"id": "tok_...", ...}
        let id = p.method.token;
        try {
          id = JSON.parse(String(id)).id;
        } catch {}
        return stripe.create({ ...p, method: { type: 'google_pay', token: id } });
      },
      clientConfig: (p) => ({
        environment: mode === 'live' ? 'PRODUCTION' : 'TEST',
        merchant_id: config.merchant_id,
        merchant_name: config.merchant_name,
        country: config.country,
        networks: config.networks!.split(',').map((s) => s.trim()),
        currency: p.currency,
        amount: toDecimalString(p.amount, p.currency),
        gateway: { gateway: 'stripe', 'stripe:version': '2025-03-31.basil', 'stripe:publishableKey': stripe.clientConfig!(p).publishable_key },
      }),
    };
  },
};
