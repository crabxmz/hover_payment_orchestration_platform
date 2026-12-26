import { Staff } from '../../src/core/staff.ts';
import { fakeApi, start } from '../helpers.ts';

/**
 * A shop with a month of made-up business, for looking at the dashboard and for the screenshot tests.
 * Everything stays in memory and no real channel is ever called: `npm run demo`.
 */
export async function demo() {
  const s = await start({ DATABASE_URL: ':memory:', MERCHANT_NAME: 'Olive & Oak', MOLLIE_TEST_API_KEY: 'test_demo', ADYEN_TEST_API_KEY: 'x', ADYEN_TEST_HMAC_KEY: '00', ADYEN_TEST_MERCHANT_ACCOUNT: 'Demo', KLARNA_TEST_USERNAME: 'x', KLARNA_TEST_PASSWORD: 'x' });
  const channels = fakeApi(() => ({ status: 503, body: {} })); // every other channel is "down"
  // The same numbers every time.
  let n = 7;
  const pick = <T>(list: readonly T[]) => list[(n = (n * 48271) % 2147483647) % list.length]!;
  const db = s.db;
  const ask = async (path: string, body: object) => (await s.post(path, body)).body;

  // The clock runs through the month while the payments are made, oldest first.
  const real = Date.now;
  const at = async <T>(daysAgo: number, work: () => Promise<T>): Promise<T> => {
    Date.now = () => real() - daysAgo * 86400_000;
    try {
      return await work();
    } finally {
      Date.now = real;
    }
  };
  await at(29, () => s.put('/v1/channels/simulator', { installments: 12 }));
  const rules = {
    rules: [
      { name: 'France and Germany', when: { country: ['FR', 'DE'], currency: ['EUR'] }, split: [{ route: ['mollie', 'simulator'], weight: 20 }, { route: ['simulator', 'adyen'], weight: 80 }] },
      { name: 'Large commercial cards', when: { currency: ['EUR'], amount: { gte: 50_000 }, card_category: ['commercial'] }, route: ['adyen', 'simulator'] },
      { name: 'Risky gift cards', active: false, when: { item_category: ['gift_cards'], risk_score: { gte: 70 } }, route: ['simulator'] },
    ],
    default: { route: ['simulator', 'mollie'], strategy: 'order' }, explore: 0,
    costs: { mollie: { percent: 1.8, fixed: { EUR: 25 } }, adyen: { percent: 1.2, fixed: { EUR: 11 } } },
  };
  await at(29, () => s.put('/v1/routing', rules));

  const GOODS = ['Olive tree, 2 m', 'Oak table', 'Terracotta pots', 'Lemon tree', 'Garden bench', 'Raised bed kit'];
  const add = async (body: object, token: string, more = {}) => (await ask('/v1/payments', { currency: 'EUR', country: 'FR', channel: 'simulator', payment_method: { token, ...more }, ...body })).id as string;
  const special: Record<number, () => Promise<unknown>> = {
    9: async () => {
      const id = await add({ amount: 18_500, description: 'Garden bench' }, 'sim_dispute.visa.credit.FR.0259');
      const [d] = await db.all('SELECT id FROM disputes WHERE payment_id = ?', [id]);
      await ask(`/v1/disputes/${d!.id}/evidence`, { text: 'The bench was delivered and signed for by the customer.', submit: true });
      await db.run("UPDATE disputes SET status = 'won' WHERE id = ?", [d!.id]);
    },
    3: () => add({ amount: 64_900, description: 'Oak table' }, 'sim_dispute.visa.credit.FR.0259'),
    2: async () => {
      const id = await add({ amount: 48_000, description: 'Six lemon trees, three deliveries', capture_method: 'manual' }, 'sim_success.cartes_bancaires.credit.FR.1001');
      for (let k = 0; k < 2; k++) await ask(`/v1/payments/${id}/capture`, { amount: 16_000, final: false });
      await ask('/v1/refunds', { payment: id, amount: 4_000 });
    },
    1: () => add({ amount: 90_000, description: 'Orangery, in parts' }, 'sim_success.visa.credit.FR.1001', { installments: 6 }),
  };
  let i = 0;
  for (let daysAgo = 28; daysAgo > 0; daysAgo--) {
    for (const more = i + pick([2, 2, 3]); i < more; i++) {
      const outcome = pick(['success', 'success', 'success', 'success', 'success', 'success', 'decline']);
      const card = pick(['visa.credit.FR.1001', 'mastercard.debit.DE.4444', 'visa.credit.DE.4242', 'cartes_bancaires.credit.FR.1001']);
      const token = { token: `sim_${outcome}.${card}` };
      const body = { amount: pick([2_490, 4_900, 7_900, 12_900, 18_500, 34_000, 64_900]), currency: 'EUR', country: card.includes('.FR.') ? 'FR' : 'DE', description: pick(GOODS), customer: { email: 'someone@example.com' } };
      // Every ninth goes to a channel that is down first.
      const from = i % 9 === 4 ? { channel: 'auto', payment_methods: { simulator: token } } : { channel: 'simulator', payment_method: token };
      if (i % 9 === 4) await at(daysAgo, () => s.put('/v1/routing', { ...rules, default: { route: ['mollie', 'simulator'], strategy: 'order' }, rules: [] }));
      await at(daysAgo, () => ask('/v1/payments', { ...body, ...from }));
      if (i % 9 === 4) await at(daysAgo, () => s.put('/v1/routing', rules));
    }
    if (special[daysAgo]) await at(daysAgo, special[daysAgo]);
  }
  await db.run("DELETE FROM events WHERE type = 'routing.updated'");

  // Subscriptions: one that runs, one whose card was stolen, one that has not started. And the shop's own server.
  const hook = await ask('/v1/webhook_endpoints', { url: 'https://orders.example.com/hover', description: 'Order system', events: ['payment.succeeded', 'refund.succeeded', 'dispute.created', 'subscription.renewed', 'subscription.payment_failed'] });
  await ask('/v1/webhook_endpoints', { url: 'https://books.example.com/in' });
  const subscribe = async (body: object, token: string) => {
    const sub = await ask('/v1/subscriptions', { currency: 'EUR', country: 'FR', interval: 'week', ...body });
    await ask(`/v1/payments/${sub.latest_payment}/confirm`, { channel: 'simulator', payment_method: { token } });
  };
  await at(23, () => subscribe({ amount: 1_900, description: 'Flower box' }, 'sim_success.visa.credit.FR.1001'));
  await at(8, () => subscribe({ amount: 2_900, description: 'Garden care' }, 'sim_later_stolen.visa.credit.DE.4242'));
  for (const d of [16, 9, 2, 1]) await at(d, () => s.subscriptions.run());
  await ask('/v1/subscriptions', { amount: 24_000, currency: 'EUR', interval: 'year', description: 'Winter storage for olive trees' });
  await db.run("UPDATE webhook_deliveries SET status = 'delivered', tries = 1, http_status = 200, ms = 142, created = ?", [Math.floor(Date.now() / 1000)]);
  await db.run("UPDATE webhook_deliveries SET status = 'pending', tries = 2, http_status = 503, error = 'It answered 503', next_try = ? WHERE id = (SELECT MAX(id) FROM webhook_deliveries WHERE endpoint_id = ?)", [Math.floor(Date.now() / 1000) + 300, hook.id]);

  // Times a real channel would have.
  const calls = await db.all('SELECT id, channel, operation FROM channel_calls ORDER BY id');
  for (const [i, c] of calls.entries()) await db.run('UPDATE channel_calls SET ms = ? WHERE id = ?', [(c.channel === 'mollie' ? 2100 : c.operation === 'pay' ? 640 : 280) + ((i * 37) % 23) * 18, c.id]);

  // One payout file that fits and one with a wrong amount and a stranger in it.
  const paid = await db.all("SELECT id, reference, amount_captured, created FROM payments WHERE status = 'succeeded' AND amount_refunded = 0 ORDER BY id LIMIT 14");
  const file = (rows: typeof paid, wrong = false) =>
    ['Date,Order,Kind,Amount,Fee,Currency', ...rows.map((p, i) => `${new Date(p.created * 1000).toISOString()},${p.id},sale,${((p.amount_captured - (wrong && i === 1 ? 500 : 0)) / 100).toFixed(2)},${(p.amount_captured * 0.00014 + 0.1).toFixed(2)},EUR`), ...(wrong ? [`${new Date(rows[0]!.created * 1000).toISOString()},order-7781,sale,59.00,0.92,EUR`] : [])].join('\n');
  const mapping = { date: 'Date', reference: 'Order', type: 'Kind', gross: 'Amount', fee: 'Fee', currency: 'Currency' };
  await ask('/v1/settlements', { channel: 'simulator', name: 'payout-week-1.csv', content: file(paid.slice(0, 7)), mapping });
  await ask('/v1/settlements', { channel: 'simulator', name: 'payout-week-2.csv', content: file(paid.slice(7), true), mapping });

  const staff = new Staff(db);
  const invite = async (email: string, name: string, role: string, money: boolean) => `${s.url}/dashboard#invite=${(await staff.grant({ email, name, role, money })).token}`;
  await invite('ben@example.com', 'Ben Ode', 'editor', false);
  const link = await invite('ana@example.com', 'Ana Silva', 'admin', true);
  const viewer = await invite('vera@example.com', 'Vera Lund', 'viewer', false);
  return { ...s, link, viewer, stop: async () => (channels.restore(), s.stop()) };
}

if (process.argv[1] === import.meta.filename) {
  const { link, background } = await demo();
  background();
  console.log(`A demo shop with made-up payments is running until you press Ctrl+C.\nOpen this link and choose any password:\n${link}`);
}
