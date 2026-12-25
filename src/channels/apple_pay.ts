import { request } from 'node:https';
import { ChannelError } from '../errors.ts';
import { exponent, toDecimal } from '../money.ts';
import type { ChannelDefinition } from './types.ts';

/**
 * Apple Pay is a wallet, not a processor: Apple hands over an encrypted card and
 * never moves money. This channel runs the wallet part (merchant validation,
 * payment sheet) and gives the token to an acquiring channel, which charges it.
 * Everything after that (capture, void, refund, disputes, webhooks) is the acquirer's.
 */
export const applePay: ChannelDefinition = {
  id: 'apple_pay',
  name: 'Apple Pay',
  config: [
    { name: 'merchant_id', required: true, help: 'Merchant identifier, e.g. merchant.com.example' },
    { name: 'domain', required: true, help: 'Domain of the checkout page as registered with Apple, without https://' },
    { name: 'cert', required: true, help: 'Merchant Identity certificate (PEM)' },
    { name: 'key', required: true, help: 'Private key of that certificate (PEM)' },
    { name: 'country', required: true, help: 'Two-letter country of the merchant' },
    { name: 'display_name', default: 'Checkout', help: 'Name on the payment sheet' },
    { name: 'acquirer', default: 'stripe', help: 'Channel that charges the card: stripe or yuno' },
    { name: 'networks', default: 'visa,masterCard,amex', help: 'Card networks, comma separated' },
  ],

  create(config, { mode, resolve }) {
    const acquirer = config.acquirer!;
    if (!resolve(acquirer)?.wallets?.includes('apple_pay')) throw new Error(`Apple Pay (${mode}) needs an acquirer that is configured and accepts Apple Pay; "${acquirer}" is not`);
    const host = mode === 'live' ? 'apple-pay-gateway.apple.com' : 'apple-pay-gateway-cert.apple.com';

    // The browser also offers a validation URL. We ignore it: our server only talks to Apple's fixed hosts.
    function merchantSession(): Promise<Record<string, unknown>> {
      const body = JSON.stringify({ merchantIdentifier: config.merchant_id, displayName: config.display_name, initiative: 'web', initiativeContext: config.domain });
      return new Promise((done, fail) => {
        const unreachable = (e: Error) => fail(new ChannelError('unavailable', 'network', `Apple Pay could not be reached (${e.message})`));
        const req = request(
          { host, path: '/paymentservices/paymentSession', method: 'POST', cert: config.cert, key: config.key, timeout: 15_000, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } },
          (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (c) => (text += c));
            res.on('error', unreachable);
            res.on('end', () => {
              try {
                if (res.statusCode === 200) return done(JSON.parse(text));
              } catch {}
              fail(new ChannelError('auth', String(res.statusCode), `Apple refused the merchant session (HTTP ${res.statusCode}). Check the merchant id, certificate and registered domain`));
            });
          },
        );
        req.on('timeout', () => req.destroy(new Error('timed out')));
        req.on('error', unreachable);
        req.end(body);
      });
    }

    return {
      processor: acquirer,
      available: (p) => resolve(acquirer)?.available?.(p) ?? true,
      ping: async () => void (await merchantSession()),
      clientSession: merchantSession,
      async create(input) {
        const t = input.method.token as any;
        if (typeof t !== 'object' || !t?.paymentData) throw new ChannelError('invalid', 'bad_token', 'payment_method.token must be the ApplePayPaymentToken object');
        return resolve(acquirer)!.create({ ...input, method: { type: 'apple_pay', token: t } });
      },
      clientConfig: (p) => ({
        merchant_name: config.display_name,
        merchant_country: config.country!.toUpperCase(),
        networks: config.networks!.split(',').map((s) => s.trim()),
        currency: p.currency,
        amount: toDecimal(p.amount, p.currency).toFixed(exponent(p.currency)), // Apple takes a decimal string
      }),
    };
  },
};
