import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { approvalRate, DEFAULT_RULES, type Facts, isHardDecline, parseRuleset, plan, type Ruleset, type Tally } from '../src/core/routing.ts';
import { fakeApi, start } from './helpers.ts';

const facts: Facts = { id: 'pay_1', amount: 5000, currency: 'USD', country: 'US', capture_method: 'automatic', metadata: {} };
const known = ['a', 'b', 'c'];
const ctx = (more = {}) => ({ channels: known, unfit: () => null, tallies: [] as Tally[], unhealthy: new Set<string>(), failed: new Set<string>(), ...more });
const names = (p: ReturnType<typeof plan>) => p.options.map((o) => o.channel).join('');
const rules = (r: object) => parseRuleset({ explore: 0, ...r }, known);
const tally = (channel: string, approved: number, declined: number, currency = 'USD', country = 'US'): Tally => ({ channel, currency, country, approved, declined });

describe('deciding', () => {
  test('the first matching rule wins; conditions combine', () => {
    const r = rules({
      rules: [
        { name: 'brazil', when: { country: ['br'], currency: ['brl'] }, route: ['c'] },
        { name: 'big', when: { currency: ['USD'], amount: { gte: 5000, lt: 9000 } }, route: ['b', 'a'] },
        { name: 'vip', when: { metadata: { tier: ['gold'] } }, route: ['a', 'c'] },
      ],
      default: { route: ['c', 'b', 'a'] },
    });
    const by = (f: Partial<Facts>) => {
      const p = plan(r, { ...facts, ...f }, ctx());
      return `${p.rule}:${names(p)}`;
    };
    assert.equal(by({}), 'big:ba');
    assert.equal(by({ amount: 9000 }), 'default:cba');
    assert.equal(by({ amount: 4999, metadata: { tier: 'gold' } }), 'vip:ac');
    assert.equal(by({ country: 'BR', currency: 'BRL' }), 'brazil:c');
    assert.equal(by({ country: 'BR', currency: 'EUR' }), 'default:cba');
    assert.equal(by({ country: null, currency: 'BRL' }), 'default:cba');
  });

  test('a split follows its weights and never re-rolls for the same payment', () => {
    const r = rules({ rules: [{ name: 's', split: [{ route: ['a'], weight: 70 }, { route: ['b'], weight: 30 }] }] });
    let a = 0;
    for (let i = 0; i < 4000; i++) {
      const f = { ...facts, id: `pay_${i}` };
      const got = names(plan(r, f, ctx()));
      assert.equal(names(plan(r, f, ctx())), got);
      if (got === 'a') a++;
    }
    assert.ok(a > 2680 && a < 2920, `${a} of 4000 went to a`);
  });

  test('smart: approval rate against cost', () => {
    const tallies = [tally('a', 900, 100), tally('b', 950, 50), tally('c', 500, 500)];
    assert.equal(names(plan(rules({}), facts, ctx({ tallies }))), 'bac');
    // b approves 5 points more but costs 10 percent more
    assert.equal(names(plan(rules({ costs: { b: { percent: 10 } } }), facts, ctx({ tallies }))), 'abc');
    // a fixed fee hurts small payments only
    const fixed = rules({ costs: { b: { fixed: { USD: 50 } } } });
    assert.equal(names(plan(fixed, facts, ctx({ tallies }))), 'bac');
    assert.equal(names(plan(fixed, { ...facts, amount: 200 }, ctx({ tallies }))), 'abc');
  });

  test('smart: a few payments do not overturn a solid record, many do', () => {
    const base = [tally('a', 900, 100, 'EUR', 'DE'), tally('b', 800, 200, 'EUR', 'DE')];
    const at = (n: number) => approvalRate([...base, tally('a', 0, n)], 'a', facts);
    assert.ok(at(0) > 0.88 && at(1) > 0.8 && at(200) < 0.2, [at(0), at(1), at(200)].join());
    // the same channel can be best in one country and worst in another
    const local = [tally('a', 95, 5, 'EUR', 'FR'), tally('a', 40, 60, 'EUR', 'DE'), tally('b', 80, 20, 'EUR', 'FR'), tally('b', 80, 20, 'EUR', 'DE')];
    const best = (country: string) => names(plan(rules({ default: { route: ['a', 'b'], strategy: 'smart' } }), { ...facts, currency: 'EUR', country }, ctx({ tallies: local })))[0];
    assert.deepEqual([best('FR'), best('DE')], ['a', 'b']);
  });

  test('smart: some payments keep testing the others, but not one in trouble', () => {
    const r: Ruleset = { ...DEFAULT_RULES, explore: 10 };
    const tallies = [tally('a', 990, 10), tally('b', 500, 500), tally('c', 500, 500)];
    const first = (more = {}) => {
      const n: Record<string, number> = { a: 0, b: 0, c: 0 };
      for (let i = 0; i < 4000; i++) n[plan(r, { ...facts, id: `pay_${i}` }, ctx({ tallies, ...more })).options[0]!.channel]!++;
      return n;
    };
    const n = first();
    assert.ok(n.b! > 140 && n.b! < 260 && n.c! > 140 && n.c! < 260, JSON.stringify(n));
    assert.equal(first({ unhealthy: new Set(['b']) }).b, 0);
  });

  test('trouble moves a channel to the end, but never out', () => {
    const r = rules({ default: { route: ['a', 'b', 'c'] } });
    assert.equal(names(plan(r, facts, ctx({ unhealthy: new Set(['a']) }))), 'bca');
    assert.equal(names(plan(r, facts, ctx({ unhealthy: new Set(['b']), failed: new Set(['a']) }))), 'cba');
    assert.equal(names(plan(r, facts, ctx({ unhealthy: new Set(known) }))), 'abc');
    const p = plan(r, facts, ctx({ unfit: (c: string) => (c === 'a' ? 'does not take USD' : null) }));
    assert.deepEqual([names(p), p.skipped], ['bc', [{ channel: 'a', reason: 'does not take USD' }]]);
  });

  test('hard and soft declines', () => {
    for (const c of ['stolen_card', 'lost_card', 'expired_card', 'insufficient_funds', 'incorrect_cvc', 'fraudulent', 'payment_intent_authentication_failure']) assert.ok(isHardDecline(c, ''), c);
    for (const m of ['Not enough balance', 'Blocked Card', 'CVC Declined', 'The card has insufficient funds']) assert.ok(isHardDecline('12', m), m);
    for (const c of ['do_not_honor', 'generic_decline', 'card_declined', 'processing_error', 'issuer_not_available', 'transaction_not_allowed', '0500']) assert.ok(!isHardDecline(c, 'The payment was declined'), c);
  });

  test('mistakes in the rules are refused, not ignored', () => {
    const bad: [object, RegExp][] = [
      [{ rules: [{ name: 'x', route: ['nope'] }] }, /"nope" is not enabled/],
      [{ rules: [{ name: 'x', when: { curency: ['USD'] }, route: ['a'] }] }, /unknown field "curency"/],
      [{ rules: [{ name: 'x' }] }, /either route or split/],
      [{ rules: [{ name: 'x', route: ['a'], split: [] }] }, /either route or split/],
      [{ rules: [{ name: 'x', route: ['a', 'a'] }] }, /twice/],
      [{ rules: [{ name: 'x', when: { amount: { gte: 100 } }, route: ['a'] }] }, /exactly one currency/],
      [{ rules: [{ name: 'x', route: ['a'] }, { name: 'x', route: ['b'] }] }, /its own name/],
      [{ rules: [{ name: 'x', split: [{ route: ['a'], weight: 1 }, { route: ['b'], weight: 0 }] }] }, /weight/],
      [{ costs: { a: { percent: 101 } } }, /percent/],
      [{ costs: { a: { fixed: 30 } } }, /must name a currency/],
      [{ max_attempts: 0 }, /max_attempts/],
      [{ fallback: true }, /unknown field/],
    ];
    for (const [r, why] of bad) assert.throws(() => rules(r), why, JSON.stringify(r));
  });
});

describe('paying', () => {
  // Three real adapters with a page of their own, and Stripe with tokens. The providers are played here.
  const env = { MOLLIE_TEST_API_KEY: 'test_a', XENDIT_TEST_SECRET_KEY: 'xnd_development_a', SQUARE_TEST_ACCESS_TOKEN: 'a', SQUARE_TEST_LOCATION_ID: 'L', STRIPE_TEST_SECRET_KEY: 'sk_test_a', STRIPE_TEST_PUBLISHABLE_KEY: 'pk_test_a' };
  let s: Awaited<ReturnType<typeof start>>;
  let api: ReturnType<typeof fakeApi>;
  let mood: Record<string, 'ok' | 'down' | 'soft' | 'hard' | 'timeout' | 'refuses'> = {};
  let n = 0;
  const who = (u: URL) => /mollie|xendit|square|stripe/.exec(u.host)![0];

  before(async () => {
    s = await start(env);
    s.service.tallyAge = 0;
    api = fakeApi((c) => {
      const id = who(c.url);
      const m = mood[id] ?? 'ok';
      if (m === 'timeout') return 'timeout';
      if (m === 'down') return { status: 503, body: {} };
      if (m === 'refuses') return { status: 400, body: { error: { message: 'currency not activated' }, message: 'currency not activated', detail: 'x', errors: [{ detail: 'x' }] } };
      const ref = `${id}${n++}`;
      if (id === 'mollie') return c.method === 'DELETE' ? { body: {} } : { status: 201, body: { id: `tr_${ref}`, status: 'open', amount: { currency: 'USD', value: '50.00' }, _links: { checkout: { href: 'https://mollie.test/' } } } };
      if (id === 'xendit') return { body: { id: ref, status: 'PENDING', invoice_url: 'https://xendit.test/', amount: 50, currency: 'USD' } };
      if (id === 'square') return { body: { payment_link: { id: ref, url: 'https://square.test/', order_id: 'o' } } };
      const pi = { id: ref, currency: 'usd', amount_received: 5000 };
      if (m === 'soft' || m === 'hard') return { status: 402, body: { error: { type: 'card_error', code: 'card_declined', decline_code: m === 'soft' ? 'do_not_honor' : 'stolen_card', message: 'Your card was declined.', payment_intent: { ...pi, status: 'requires_payment_method' } } } };
      return { body: { ...pi, status: 'succeeded' } };
    });
  });
  after(async () => {
    api.restore();
    await s.stop();
  });
  const put = async (body: object) => {
    const r = await fetchPut(body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };
  const fetchPut = (body: object) => s.put('/v1/routing', { explore: 0, ...body });
  /** Start each test without a history. */
  const reset = async (m: typeof mood = {}) => {
    await s.db.run('DELETE FROM attempts');
    mood = m;
    api.calls.length = 0;
  };
  const auto = (more: object = {}) => s.post('/v1/payments', { amount: 5000, currency: 'USD', country: 'US', channel: 'auto', ...more });
  const tries = async (id: string) => (await s.get(`/v1/payments/${id}/attempts`)).body.data.map((a: any) => `${a.channel}:${a.status}`).join(' ');

  test('goes to the first channel of the matching rule, and says why', async () => {
    await reset();
    await put({ rules: [{ name: 'us cards', when: { country: ['US'] }, route: ['mollie', 'square'] }] });
    const p = (await auto()).body;
    assert.deepEqual([p.status, p.channel, p.next_action.url], ['requires_action', 'mollie', 'https://mollie.test/']);
    const [a] = (await s.get(`/v1/payments/${p.id}/attempts`)).body.data;
    assert.deepEqual([a.rule, a.status], ['us cards', 'open']);
    const sim = (await s.post('/v1/routing/simulate', { amount: 5000, currency: 'USD', country: 'US' })).body;
    assert.deepEqual([sim.rule, sim.options.map((o: any) => o.channel)], ['us cards', ['mollie', 'square']]);
  });

  test('a channel that is down or refuses is passed over, unseen by the customer', async () => {
    await put({ default: { route: ['mollie', 'xendit', 'square'] } });
    await reset({ mollie: 'down', xendit: 'refuses' });
    const p = (await auto()).body;
    assert.deepEqual([p.status, p.channel], ['requires_action', 'square']);
    assert.equal(await tries(p.id), 'mollie:error xendit:rejected square:open');
  });

  test('it stops at max_attempts, and reports the last trouble', async () => {
    await put({ default: { route: ['mollie', 'xendit', 'square'] }, max_attempts: 2 });
    await reset({ mollie: 'down', xendit: 'down' });
    const r = await auto();
    assert.equal(r.status, 502);
    assert.equal(await tries(r.body.error.payment.id), 'mollie:error xendit:error');
  });

  test('a soft decline goes on to the next channel, a hard one does not', async () => {
    await put({ default: { route: ['stripe', 'simulator'] } });
    const payment_methods = { stripe: { token: 'pm_x' }, simulator: { token: 'sim_success' } };
    await reset({ stripe: 'soft' });
    const ok = (await auto({ payment_methods })).body;
    assert.deepEqual([ok.status, ok.channel, ok.last_error], ['succeeded', 'simulator', null]);
    assert.equal(await tries(ok.id), 'stripe:declined simulator:approved');
    await reset({ stripe: 'hard' });
    const no = await auto({ payment_methods });
    assert.equal(no.status, 402);
    assert.equal(await tries(no.body.error.payment.id), 'stripe:declined');
  });

  test('an unknown outcome is never tried elsewhere', async () => {
    await put({ default: { route: ['stripe', 'simulator'] } });
    await reset({ stripe: 'timeout' });
    const p = (await auto({ payment_methods: { stripe: { token: 'pm_x' }, simulator: { token: 'sim_success' } } })).body;
    assert.deepEqual([p.status, p.channel], ['processing', 'stripe']);
    assert.equal(await tries(p.id), 'stripe:open');
  });

  test('after three failures a channel is avoided, and used again when nothing else is left', async () => {
    await put({ default: { route: ['mollie', 'square'] } });
    await reset({ mollie: 'down' });
    for (let i = 0; i < 3; i++) await auto();
    mood = {};
    api.calls.length = 0;
    const p = (await auto()).body;
    assert.equal(p.channel, 'square');
    assert.ok(!api.calls.some((c) => who(c.url) === 'mollie'), 'no time lost on it');
    assert.equal((await s.get('/v1/routing/stats')).body.data.find((g: any) => g.channel === 'mollie').healthy, false);
    mood = { square: 'down' };
    assert.equal((await auto()).body.channel, 'mollie');
    await s.db.run('UPDATE attempts SET updated = updated - 400');
    mood = {};
    assert.equal((await auto()).body.channel, 'mollie', 'back after five quiet minutes');
  });

  test('smart routing learns from results', async () => {
    await put({ default: { route: ['mollie', 'square'], strategy: 'smart' } });
    await reset();
    assert.equal((await auto()).body.channel, 'mollie');
    const mark = (channel: string, status: string, k: number) =>
      Promise.all(Array.from({ length: k }, async () => {
        const p = (await s.post('/v1/payments', { amount: 5000, currency: 'USD', country: 'US' })).body;
        const t = Math.floor(Date.now() / 1000);
        await s.db.run('INSERT INTO attempts (id, payment_id, number, livemode, channel, currency, country, amount, status, created, updated) VALUES (?, ?, 1, 0, ?, ?, ?, 5000, ?, ?, ?)', [`${p.id}:1`, p.id, channel, 'USD', 'US', status, t, t]);
      }));
    await mark('mollie', 'declined', 15);
    await mark('square', 'approved', 15);
    const p = (await auto()).body;
    assert.equal(p.channel, 'square');
    const plan = (await s.get(`/v1/payments/${p.id}/route`)).body;
    assert.ok(plan.options[0].approval_rate > plan.options[1].approval_rate);
  });

  test('coming back to an open page: same page, no new attempt', async () => {
    await put({ default: { route: ['mollie', 'square'] } });
    await reset();
    const p = (await auto()).body;
    const again = (await s.post(`/v1/payments/${p.id}/confirm`)).body;
    assert.deepEqual([again.channel, again.next_action.url], ['mollie', p.next_action.url]);
    assert.equal(await tries(p.id), 'mollie:open');
  });

  test('checkout: one card option, replaced after a soft decline, kept after a hard one', async () => {
    await put({ default: { route: ['stripe', 'square', 'mollie'] } });
    for (const [m, next] of [['soft', 'square'], ['hard', 'stripe']] as const) {
      await reset({ stripe: m });
      const p = (await s.post('/v1/payments', { amount: 5000, currency: 'USD', country: 'US', channels: ['stripe', 'square', 'mollie'] })).body;
      const as = { authorization: `Bearer ${p.client_secret}` };
      const cards = async () => (await s.get(`/checkout/${p.id}`, as)).body.channels.map((c: any) => c.id);
      assert.deepEqual(await cards(), ['stripe']);
      const r = await s.post(`/checkout/${p.id}/confirm`, { channel: 'stripe', payment_method: { token: 'pm_x' } }, as);
      assert.equal(r.status, 402);
      assert.deepEqual(await cards(), [next]);
    }
    // The processor's page cannot be opened: the customer lands on the next one's.
    await reset({ square: 'down' });
    await put({ default: { route: ['square', 'mollie'] } });
    const p = (await s.post('/v1/payments', { amount: 5000, currency: 'USD', country: 'US' })).body;
    const r = await s.post(`/checkout/${p.id}/confirm`, { channel: 'square' }, { authorization: `Bearer ${p.client_secret}` });
    assert.equal(r.body.next_action.url, 'https://mollie.test/');
  });

  test('the API explains its limits', async () => {
    assert.match((await auto({ payment_method: { token: 'x' } })).body.error.message, /one channel only/);
    await put({ default: { route: ['stripe'] } });
    assert.equal((await auto()).body.error.code, 'no_route');
    assert.equal((await fetchPut({ rules: [{ name: 'x', route: ['adyen'] }] })).status, 400);
    assert.equal((await s.get('/v1/routing')).body.default.route[0], 'stripe', 'a refused change changes nothing');
  });
});
