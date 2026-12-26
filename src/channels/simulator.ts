import { ChannelError } from '../errors.ts';
import { header, hmac, safeEqual } from './http.ts';
import type { CardInfo, ChannelDefinition, ChannelPayment } from './types.ts';

/**
 * A pretend channel for local development and automated tests. Test mode only.
 *   sim_success  sim_decline  sim_3ds  sim_dispute
 *   sim_timeout  the charge goes through but the reply is lost
 * After a first recurring payment it returns a token such as simr_success. To see later charges fail, pay the first
 * one with sim_later_decline (no money), sim_later_stolen or sim_later_3ds (the bank wants the customer).
 * The card form on our checkout makes tokens such as sim_success.visa.credit.FR.1001: an outcome and what a real
 * channel would tell us about the card. The number stays in the browser.
 * State lives in memory. After a restart, old payments can still be captured and refunded.
 */
function readToken(token: string): { outcome: string; card?: CardInfo } {
  const [outcome, network, funding, issuer_country, last4] = token.split('.');
  return { outcome: outcome!, card: last4 ? { network, funding, issuer_country, last4, category: 'consumer' } : undefined };
}

export const simulator: ChannelDefinition = {
  id: 'simulator',
  name: 'Simulator',
  modes: ['test'],
  config: [{ name: 'webhook_secret', help: 'Lets you post your own signed events; header x-simulator-signature, hex HMAC-SHA256 of the body' }],
  testMethods: { success: { token: 'sim_success' }, decline: { token: 'sim_decline' } },

  create(config) {
    const payments = new Map<string, ChannelPayment>();
    const attempts = new Map<string, string>();
    const save = (p: ChannelPayment) => (payments.set(p.reference, p), p);

    return {
      wallets: ['apple_pay', 'google_pay'],
      ping: async () => {},

      async create(p) {
        const done = attempts.get(p.attempt);
        if (done) return payments.get(done)!;
        const reference = `sim_${p.attempt.replace(':', '_')}`;
        const { outcome: token, card: read } = readToken(p.method.type ? 'sim_success' : String(p.method.token));
        const card = read && { ...read, network: p.method.network ?? read.network };
        // Like a real channel: a card token works once, a recurring token works again and again but only without the customer.
        if (token.startsWith('simr_') !== (p.recurring === 'repeat')) throw new ChannelError('invalid', 'bad_token', p.recurring === 'repeat' ? 'A repeat payment needs the recurring_token of an earlier payment' : 'A recurring token works only for repeat payments');
        attempts.set(p.attempt, reference);
        const rest = String(p.method.token).split('.').slice(1);
        const recurringToken = p.recurring === 'first' ? [`simr_${/^sim_later_(\w+)$/.exec(token)?.[1] ?? 'success'}`, ...rest].join('.') : undefined;
        const paid: ChannelPayment = p.capture ? { reference, card, recurringToken, status: 'succeeded', captured: p.amount } : { reference, card, recurringToken, status: 'authorized' };
        // As a bank would: asked for a challenge, it answers with one. sim_verified is the card after the customer confirmed.
        if (p.challenge && token !== 'sim_verified' && (paid.status === 'succeeded' || paid.status === 'authorized') && /^sim_(success|dispute|later_)/.test(token)) return save({ reference, card, status: 'requires_action', nextAction: { type: 'sdk' } });
        switch (token) {
          case 'sim_success':
          case 'sim_verified':
          case 'simr_success':
          case 'sim_later_decline':
          case 'sim_later_stolen':
          case 'sim_later_3ds':
            return save(paid);
          case 'simr_stolen':
            return save({ reference, card, status: 'failed', error: { code: 'stolen_card', message: 'The card was reported stolen' } });
          case 'sim_decline':
          case 'simr_decline':
            return save({ reference, card, status: 'failed', error: { code: 'insufficient_funds', message: 'The card has insufficient funds' } });
          case 'sim_3ds':
          case 'simr_3ds':
            return save({ reference, card, status: 'requires_action', nextAction: { type: 'sdk' } });
          case 'sim_dispute':
            save(paid);
            return {
              ...paid,
              events: p.capture
                ? [{ type: 'dispute', reference: `simdp_${p.attempt.replace(':', '_')}`, paymentReference: reference, amount: p.amount, currency: p.currency, reason: 'product_not_received', status: 'needs_response', evidenceDueBy: Math.floor(Date.now() / 1000) + 7 * 86400 }]
                : [],
            };
          case 'sim_timeout':
            save(paid);
            throw new ChannelError('unavailable', 'network', 'Simulator timed out', true);
          default:
            throw new ChannelError('invalid', 'unknown_token', 'Use sim_success, sim_decline, sim_3ds, sim_dispute or sim_timeout');
        }
      },

      retrieve: async (reference) => payments.get(reference) ?? null,
      findAttempt: async (attempt) => payments.get(attempts.get(attempt) ?? '') ?? null,
      multiCapture: true,
      capture: async ({ reference, amount, final, before }) => save({ reference, status: final ? 'succeeded' : 'authorized', captured: before + amount }),
      release: async ({ reference, captured }) => save({ reference, status: 'succeeded', captured }),
      cardForm: true,
      threeDSecure: true,
      recurring: true,
      forget: async () => {},
      // Interest-free up to 6 parts, 10% on top after that, for credit cards.
      installmentPlans: async ({ payment, method }) =>
        readToken(String(method.token)).card?.funding === 'credit'
          ? [3, 6, 12].map((count) => {
              const total = count > 6 ? Math.round(payment.amount * 1.1) : payment.amount;
              return { count, total, each: Math.ceil(total / count) };
            })
          : [],
      void: async ({ reference }) => save({ reference, status: 'canceled' }),
      refund: async ({ refundId }) => ({ reference: `sim_${refundId}`, status: 'succeeded' }),
      retrieveRefund: async ({ reference }) => ({ reference, status: 'succeeded' }),
      submitEvidence: async () => {},
      acceptDispute: async () => {},

      parseWebhook(raw, h) {
        if (!config.webhook_secret) throw new Error('SIMULATOR webhook secret is not configured');
        if (!safeEqual(header(h, 'x-simulator-signature'), hmac(config.webhook_secret, raw, 'hex'))) throw new Error('bad signature');
        const event = JSON.parse(raw.toString('utf8'));
        if (event.payment) save(event.payment);
        return event.events;
      },
    };
  },
};
