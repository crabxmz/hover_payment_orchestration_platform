import assert from 'node:assert/strict';
import test, { after, before, describe } from 'node:test';
import { hmac } from '../src/channels/http.ts';
import { Insights } from '../src/core/insights.ts';
import { fakeApi, rand, start, whole } from './helpers.ts';

/** What the platform does when nobody asks, and what it refuses to let anyone do by mistake. */
describe('upkeep', () => {
  let s: Awaited<ReturnType<typeof start>>;
  before(async () => {
    s = await start();
    s.service.tallyAge = 0;
  });
  after(() => s.stop());
  const look = async (id: string) => (await s.get(`/v1/payments/${id}`)).body;
  const make = async (more: object = {}) => (await s.post('/v1/payments', { amount: 1000, currency: 'USD', ...more })).body;
  const events = async (type: string, payment: string) => (await s.db.all('SELECT * FROM events WHERE type = ? AND payment_id = ?', [type, payment])).map((e) => JSON.parse(e.data));
  const age = (id: string, seconds: number, table = 'payments') => s.db.run(`UPDATE ${table} SET updated = updated - ? WHERE id = ?`, [seconds, id]);
  const hook = (payment: object, event: object) => {
    const raw = JSON.stringify({ payment, events: [event] });
    return s.post('/webhooks/test/simulator', raw, { 'x-simulator-signature': hmac('simsecret', raw, 'hex') });
  };
  const checkout = (p: any, path = '', body?: object) => s.req(body ? 'POST' : 'GET', `/checkout/${p.id}${path}`, body, { authorization: `Bearer ${p.client_secret}` });
  const clean = async () => {
    await s.db.run('DELETE FROM attempts');
    await s.db.run("DELETE FROM settings WHERE id LIKE 'health:%'");
  };

  test('a charge whose answer was lost is settled without anyone calling sync', async () => {
    const p = await s.pay('sim_timeout');
    assert.equal(p.status, 'processing');
    await s.upkeep.run();
    assert.equal((await look(p.id)).status, 'processing', 'not at once: the answer may be on its way');
    await age(p.id, 90);
    await Promise.all([s.upkeep.run(), s.upkeep.run()]);
    assert.equal((await look(p.id)).status, 'succeeded');
    assert.equal((await events('payment.succeeded', p.id)).length, 1);
    const calls = await s.db.all("SELECT * FROM channel_calls WHERE payment_id = ? AND operation = 'read'", [p.id]);
    assert.equal(calls.length, 1, 'two servers, one question');
  });

  test('it asks less and less often', async () => {
    const p = await s.pay('sim_3ds');
    await age(p.id, 3600);
    await s.upkeep.run();
    await s.upkeep.run();
    const [row] = await s.db.all('SELECT * FROM payments WHERE id = ?', [p.id]);
    assert.ok(row!.next_check >= Date.now() / 1000 + 3500, 'an hour old, so an hour until the next look');
    assert.equal((await s.db.all("SELECT * FROM channel_calls WHERE payment_id = ? AND operation = 'read'", [p.id])).length, 1);
    await s.post(`/v1/payments/${p.id}/void`);
    assert.equal((await s.db.all('SELECT next_check FROM payments WHERE id = ?', [p.id]))[0]!.next_check, null, 'news start a new count');
  });

  test('a refund whose answer was lost is sent again under the same key', async () => {
    const p = await s.pay('sim_success');
    const ch = s.registry.get('simulator', 'test')! as any;
    const real = ch.refund;
    const keys: string[] = [];
    const { ChannelError } = await import('../src/errors.ts');
    ch.refund = async (r: any) => {
      keys.push(r.refundId);
      if (keys.length === 1) throw new ChannelError('unavailable', 'network', 'lost', true);
      return real(r);
    };
    try {
      const r = (await s.post('/v1/refunds', { payment: p.id })).body;
      assert.equal(r.status, 'pending');
      await age(r.id, 400, 'refunds');
      await s.upkeep.run();
      assert.equal((await s.get(`/v1/refunds/${r.id}`)).body.status, 'succeeded');
      assert.deepEqual(keys, [r.id, r.id]);
      assert.equal((await look(p.id)).amount_refunded, 1000);
    } finally {
      ch.refund = real;
    }
  });

  test('a checkout closes at its date, for the customer at once', async () => {
    assert.equal((await s.post('/v1/payments', { amount: 1000, currency: 'USD', expires_at: 1 })).status, 400);
    const soon = Math.floor(Date.now() / 1000) + 3600;
    const p = await make({ expires_at: soon });
    assert.equal(p.expires_at, soon);
    assert.equal((await checkout(p)).body.payment.status, 'requires_payment_method');
    await s.db.run('UPDATE payments SET expires_at = ? WHERE id = ?', [soon - 3601, p.id]);
    assert.equal((await checkout(p)).body.payment.status, 'canceled');
    const r = await checkout(p, '/confirm', { channel: 'simulator', payment_method: { token: 'sim_success' } });
    assert.deepEqual([r.status, r.body.error.code], [400, 'expired']);
    await s.upkeep.run();
    assert.equal((await look(p.id)).status, 'canceled');
    assert.equal((await events('payment.canceled', p.id)).length, 1);
  });

  test('a customer at the bank when the checkout closes may finish', async () => {
    const p = await s.pay('sim_3ds', { expires_at: Math.floor(Date.now() / 1000) + 3600 });
    await s.db.run('UPDATE payments SET expires_at = ? WHERE id = ?', [Math.floor(Date.now() / 1000) - 60, p.id]);
    await s.upkeep.run();
    assert.equal((await look(p.id)).status, 'requires_action');
    await s.db.run('UPDATE payments SET expires_at = ? WHERE id = ?', [Math.floor(Date.now() / 1000) - 3700, p.id]);
    await s.upkeep.run();
    assert.equal((await look(p.id)).status, 'canceled');
  });

  test('a channel that never answers counts as down', async () => {
    await clean();
    for (let i = 0; i < 3; i++) await s.pay('sim_timeout');
    assert.equal((await s.get('/v1/routing/stats')).body.data.find((g: any) => g.channel === 'simulator').healthy, false);
    await s.service.watchHealth('test');
    await s.service.watchHealth('test');
    const told = await s.db.all("SELECT * FROM events WHERE type = 'channel.unhealthy'");
    assert.deepEqual(told.map((e) => JSON.parse(e.data)), [{ object: 'channel_health', channel: 'simulator', reason: 'no_answer' }], 'told once');
    await s.db.run('UPDATE attempts SET updated = updated - 400, trouble = trouble - 400');
    await s.service.watchHealth('test');
    assert.equal((await s.db.all("SELECT * FROM events WHERE type = 'channel.recovered'")).length, 1);
    await s.db.run("DELETE FROM events WHERE type LIKE 'channel.%'");
  });

  /** Tries of made-up payments: `after` a decline elsewhere, or first ones. */
  const mark = async (channel: string, status: string, n: number, { ago = 0, after = false, code = 'do_not_honor' } = {}) => {
    const t = Math.floor(Date.now() / 1000) - ago;
    for (let i = 0; i < n; i++) {
      const p = await make();
      const add = (k: number, ch: string, st: string) => s.db.run('INSERT INTO attempts (id, payment_id, number, livemode, channel, currency, amount, status, code, created, updated) VALUES (?, ?, ?, 0, ?, ?, 1000, ?, ?, ?, ?)', [`${p.id}:${k}`, p.id, k, ch, 'USD', st, st === 'declined' ? code : null, t, t]);
      if (after) await add(1, 'other', 'declined');
      await add(after ? 2 : 1, channel, status);
    }
  };

  test('a sudden drop in approvals is noticed, but not a run of bad cards', async () => {
    await clean();
    await mark('simulator', 'approved', 60, { ago: 5 * 86400 });
    await mark('simulator', 'declined', 25, { code: 'stolen_card' });
    assert.equal((await s.service.health(0)).size, 0, 'the cards were at fault');
    await mark('simulator', 'declined', 25);
    assert.deepEqual([...(await s.service.health(0))], [['simulator', 'approval_drop']]);
    await clean();
  });

  test('a fallback channel is not blamed for the hard cases it gets', async () => {
    await clean();
    await mark('simulator', 'approved', 10);
    await mark('simulator', 'declined', 30, { after: true });
    const { options } = (await s.post('/v1/routing/simulate', { amount: 1000, currency: 'USD' })).body;
    assert.ok(options.find((o: any) => o.channel === 'simulator').approval_rate > 0.8, JSON.stringify(options));
    await clean();
  });

  test('money for a try that was given up does not vanish without a word', async () => {
    const p = await make();
    await s.post(`/v1/payments/${p.id}/confirm`, { channel: 'simulator', payment_method: { token: 'sim_decline' } });
    await s.post(`/v1/payments/${p.id}/confirm`, { channel: 'simulator', payment_method: { token: 'sim_success' } });
    const tries = (await s.get(`/v1/payments/${p.id}/attempts`)).body.data;
    assert.deepEqual(tries.map((a: any) => a.reference), [`sim_${p.id}_1`, `sim_${p.id}_2`], 'each try keeps the id of the channel');
    const reference = tries[0].reference;
    for (let i = 0; i < 3; i++) assert.equal((await hook({ reference, status: 'succeeded', captured: 1000 }, { type: 'payment', reference })).status, 200);
    assert.deepEqual(await events('attempt.approved_late', p.id), [{ object: 'late_approval', payment: p.id, attempt: 1, channel: 'simulator', reference, amount: 1000, currency: 'USD', collected: true }]);
    assert.deepEqual([(await look(p.id)).status, (await look(p.id)).amount_captured], ['succeeded', 1000], 'the payment itself is as it was');

    const q = await s.pay('sim_success', { capture_method: 'manual' });
    await s.post(`/v1/payments/${q.id}/void`);
    await hook({ reference: q.reference, status: 'authorized' }, { type: 'payment', reference: q.reference });
    assert.equal((await events('attempt.approved_late', q.id)).length, 0, 'a hold on its way out is no news');
    await hook({ reference: q.reference, status: 'succeeded', captured: 1000 }, { type: 'payment', reference: q.reference });
    assert.equal((await events('attempt.approved_late', q.id)).length, 1);
  });

  test('no refund on top of an open chargeback, unless asked for', async () => {
    const p = await s.pay('sim_dispute');
    const d = (await s.get(`/v1/disputes?payment=${p.id}`)).body.data[0];
    const r = await s.post('/v1/refunds', { payment: p.id });
    assert.deepEqual([r.status, r.body.error.code, r.body.error.disputed], [409, 'dispute_open', 1000]);
    await s.db.run('UPDATE disputes SET amount = 400 WHERE id = ?', [d.id]);
    assert.equal((await s.post('/v1/refunds', { payment: p.id, amount: 600 })).status, 201, 'what nobody disputes can go back');
    assert.equal((await s.post('/v1/refunds', { payment: p.id, amount: 100 })).status, 409);
    assert.equal((await s.post('/v1/refunds', { payment: p.id, amount: 100, despite_dispute: true })).status, 201);
  });

  test('one payment link does not test a stack of stolen cards', async () => {
    const p = await make();
    const go = (token: string) => checkout(p, '/confirm', { channel: 'simulator', payment_method: { token } });
    for (let i = 0; i < 10; i++) assert.equal((await go('sim_decline')).status, 402);
    const r = await go('sim_success');
    assert.deepEqual([r.status, r.body.error.code], [429, 'too_many_tries']);
    assert.equal((await s.post(`/v1/payments/${p.id}/confirm`, { channel: 'simulator', payment_method: { token: 'sim_success' } })).status, 200, 'the merchant still can');
  });

  test('a customer who paid in another tab reads no jargon', async () => {
    const p = await s.pay('sim_success');
    const r = await checkout(p, '/confirm', { channel: 'simulator', payment_method: { token: 'sim_success' } });
    assert.deepEqual([r.status, r.body.error.code], [400, 'invalid_state']);
    assert.doesNotMatch(r.body.error.message, /status|succeeded/);
  });

  test('the customer does not read that a card was reported stolen; the merchant does', async () => {
    const first = await s.pay('sim_later_stolen', { recurring: 'first' });
    const error = (await s.pay(first.recurring_token, { recurring: 'repeat' })).error;
    assert.equal(error.channel_code, 'stolen_card');
    const p = await look(error.payment.id);
    assert.match(p.last_error.message, /stolen/);
    assert.doesNotMatch(JSON.stringify((await checkout(p)).body), /stolen/);
  });

  test('card numbers are refused in every text, long order numbers are not', async () => {
    for (const body of [{ description: 'paid with 4242 4242 4242 4242' }, { metadata: { note: '378282246310005' } }, { customer: { document: '5555-5555-5555-4444' } }, { order_id: 'ORD-4242424242424242' }]) {
      const r = await s.post('/v1/payments', { amount: 1000, currency: 'USD', ...body });
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.ok(!JSON.stringify(r.body).includes('4242'));
    }
    for (const order_id of ['1798452247000000', '9000000000000001', 'ORD-2026122800000017']) assert.equal((await s.post('/v1/payments', { amount: 1000, currency: 'USD', order_id })).status, 201, order_id);
  });

  test('before any rule is saved, customers see one card option, not a list of processors', async () => {
    const z = await start({ DATABASE_URL: ':memory:', STRIPE_TEST_SECRET_KEY: 'sk_test_x', STRIPE_TEST_PUBLISHABLE_KEY: 'pk_test_x', MOLLIE_TEST_API_KEY: 'test_x', AIRWALLEX_TEST_CLIENT_ID: 'x', AIRWALLEX_TEST_API_KEY: 'x' });
    const p = (await z.post('/v1/payments', { amount: 1000, currency: 'EUR' })).body;
    const { channels } = (await z.get(`/checkout/${p.id}`, { authorization: `Bearer ${p.client_secret}` })).body;
    assert.equal(channels.filter((c: any) => z.registry.definition(c.id)!.cards).length, 1);
    // A payment for one channel only, which the route does not name.
    await z.put('/v1/routing', { default: { route: ['stripe'] } });
    const q = (await z.post('/v1/payments', { amount: 1000, currency: 'EUR', channels: ['airwallex'] })).body;
    assert.deepEqual((await z.get(`/checkout/${q.id}`, { authorization: `Bearer ${q.client_secret}` })).body.channels.map((c: any) => c.id), ['airwallex']);
    await z.stop();
  });

  test('a payment is found by the order it is for', async () => {
    const order_id = `A-${rand()}`;
    const p = await make({ order_id });
    await s.post(`/v1/payments/${p.id}/confirm`, { channel: 'simulator', payment_method: { token: 'sim_success' } });
    assert.deepEqual((await s.get(`/v1/payments?order_id=${order_id}`)).body.data.map((x: any) => [x.id, x.order_id]), [[p.id, order_id]]);
    assert.equal((await s.get(`/v1/payments?order_id=${order_id}&status=canceled`)).body.data.length, 0);
    assert.equal((await s.get('/v1/payments?status=paid')).status, 400);
  });

  test('a payment that was created but could not be paid is named in the error, and a retry makes no second one', async () => {
    const order_id = `B-${rand()}`;
    const key = { 'idempotency-key': `k-${order_id}` };
    const body = { amount: 1000, currency: 'USD', order_id, channel: 'auto', payment_methods: {} };
    const [a, b] = [await s.post('/v1/payments', body, key), await s.post('/v1/payments', body, key)];
    assert.deepEqual([a.status, a.body.error.code, b.body.error.payment.id], [400, 'no_route', a.body.error.payment.id]);
    assert.equal((await s.get(`/v1/payments?order_id=${order_id}`)).body.data.length, 1);
    const wrong = { amount: 0, currency: 'USD' };
    const k = { 'idempotency-key': `w-${order_id}` };
    assert.equal((await s.post('/v1/payments', wrong, k)).status, 400);
    assert.equal((await s.post('/v1/payments', { ...wrong, amount: 5 }, k)).status, 201, 'nothing was created, so the key is free');
  });
});

describe('running the channels', () => {
  test('the list says how each channel does, and whether its webhooks reach us', async () => {
    const api = fakeApi(() => ({ status: 503, body: {} }));
    const s = await start({ DATABASE_URL: ':memory:', STRIPE_TEST_SECRET_KEY: 'sk_test_x', STRIPE_TEST_PUBLISHABLE_KEY: 'pk_test_x', MOLLIE_TEST_API_KEY: 'test_x' });
    const state = async (id: string) => (await s.get('/v1/channels')).body.data.find((c: any) => c.id === id).state;
    try {
      assert.deepEqual([(await state('stripe')).webhook.ready, (await state('mollie')).webhook.ready, await state('adyen')], [false, true, null]);
      assert.equal((await s.post('/webhooks/test/stripe', '{}')).status, 400);
      assert.match((await state('stripe')).webhook.error, /secret is missing/);
      const raw = JSON.stringify({ events: [] });
      await s.post('/webhooks/test/simulator', raw, { 'x-simulator-signature': 'no' });
      assert.match((await state('simulator')).webhook.error, /did not match/);
      await s.post('/webhooks/test/simulator', raw, { 'x-simulator-signature': hmac('simsecret', raw, 'hex') });
      assert.ok((await state('simulator')).webhook.received);
      await s.post('/v1/payments', { amount: 1000, currency: 'EUR', channel: 'mollie' });
      const m = await state('mollie');
      assert.deepEqual([m.health, m.last_failure.message], ['working', 'Mollie returned HTTP 503']);
    } finally {
      api.restore();
      await s.stop();
    }
  });

  test('payments as a file: major units, and no cell that a spreadsheet would run', async () => {
    const s = await start({ DATABASE_URL: ':memory:' });
    await s.pay('sim_success', { amount: 1234, currency: 'JPY', order_id: 'A,1', description: '=HYPERLINK("x")' });
    await s.pay('sim_success.visa.credit.FR.1001', { amount: 1050, order_id: 'B-2', customer: { email: 'secret@customer.test' } });
    const csv = (await whole(new Insights(s.service).csv('test', {})));
    const [head, second, first] = csv.replace('\uFEFF', '').trim().split('\r\n');
    assert.ok(head!.startsWith('payment,order,created_utc,status,currency,amount,collected'));
    assert.match(second!, /,B-2,.*,succeeded,USD,10\.50,10\.50,0\.00,0\.00,0\.00,0\.00,simulator,.*,visa,1001,/);
    assert.match(first!, /,"A,1",.*,JPY,1234,1234,0,0,0,0,.*,"'=HYPERLINK\(""x""\)"$/);
    assert.ok(!csv.includes('secret@customer.test'));
    assert.equal((await fetch(`${s.url}/dashboard/payments.csv`)).status, 401);
    await s.stop();
  });
});

describe('what an account can take', () => {
  test('Square and Paystack are offered only in the currencies of the account', async () => {
    const api = fakeApi((c) => (c.url.host.includes('square') ? { body: { location: { currency: 'JPY' } } } : { body: { data: [{ currency: 'XOF', balance: 0 }] } }));
    const s = await start({ DATABASE_URL: ':memory:', SQUARE_TEST_ACCESS_TOKEN: 'x', SQUARE_TEST_LOCATION_ID: 'L', PAYSTACK_TEST_SECRET_KEY: 'sk_test_x' });
    try {
      await s.put('/v1/routing', { checkout: 'all' });
      const offered = async (currency: string) => {
        const p = (await s.post('/v1/payments', { amount: 1000, currency, customer: { email: 'a@example.com' } })).body;
        return (await s.get(`/checkout/${p.id}`, { authorization: `Bearer ${p.client_secret}` })).body.channels.map((c: any) => c.id).sort();
      };
      assert.deepEqual(await offered('USD'), ['paystack', 'simulator', 'square'], 'not known yet');
      await s.upkeep.run();
      assert.deepEqual([await offered('USD'), await offered('JPY'), await offered('XOF')], [['simulator'], ['simulator', 'square'], ['paystack', 'simulator']]);
      assert.deepEqual((await s.get('/v1/channels')).body.data.find((c: any) => c.id === 'paystack').currencies, ['XOF']);
    } finally {
      api.restore();
      await s.stop();
    }
  });

  test('Square: a decline is a decline, in words for customers. Paystack: a wrong currency is not a wrong key', async () => {
    const api = fakeApi((c) => (c.url.host.includes('square') ? { status: 402, body: { errors: [{ category: 'PAYMENT_METHOD_ERROR', code: 'GENERIC_DECLINE', detail: "Authorization error: 'GENERIC_DECLINE'" }] } } : { status: 403, body: { status: false, message: 'Currency not supported by merchant', type: 'validation_error', code: 'unsupported_currency' } }));
    const s = await start({ DATABASE_URL: ':memory:', SQUARE_TEST_ACCESS_TOKEN: 'x', SQUARE_TEST_LOCATION_ID: 'L', PAYSTACK_TEST_SECRET_KEY: 'sk_test_x' });
    try {
      const no = (await s.pay('cnon:x', {}, 'square')).error;
      assert.deepEqual([no.code, no.channel_code, no.message], ['declined', 'GENERIC_DECLINE', 'The card was declined. Try again or pay another way.']);
      const r = await s.post('/v1/payments', { amount: 1000, currency: 'NGN', customer: { email: 'a@example.com' }, channel: 'paystack' });
      assert.deepEqual([r.status, r.body.error.code, r.body.error.message], [400, 'channel_rejected_request', 'Currency not supported by merchant']);
    } finally {
      api.restore();
      await s.stop();
    }
  });

  test('Checkout.com and Mercado Pago: a card charge is found again by our reference', async () => {
    let lost = true;
    const api = fakeApi((c) => {
      if (c.method === 'POST') return 'timeout';
      if (lost) return { body: { data: [], results: [] } };
      if (c.url.host.includes('checkout')) return { body: c.url.search ? { data: [{ id: 'pay_x' }] } : { id: 'pay_x', status: 'Captured', amount: 1000, currency: 'BRL', balances: { total_captured: 1000 } } };
      return { body: { results: [{ id: 77, status: 'approved', transaction_amount: 10, currency_id: 'BRL' }] } };
    });
    const s = await start({ DATABASE_URL: ':memory:', CHECKOUT_COM_TEST_SECRET_KEY: 'sk_sbox_x', CHECKOUT_COM_TEST_PROCESSING_CHANNEL_ID: 'pc_x', CHECKOUT_COM_TEST_PUBLIC_KEY: 'pk_sbox_x', MERCADO_PAGO_TEST_ACCESS_TOKEN: 'x', MERCADO_PAGO_TEST_PUBLIC_KEY: 'x' });
    try {
      for (const [channel, token, reference] of [['checkout_com', 'tok_1', 'pay_x'], ['mercado_pago', { id: 't' }, '77']] as const) {
        lost = true;
        const p = (await s.post('/v1/payments', { amount: 1000, currency: 'BRL', country: 'BR', channel, payment_method: { token } })).body;
        assert.equal(p.status, 'processing');
        assert.equal((await s.post(`/v1/payments/${p.id}/sync`)).body.status, 'processing', 'not there yet is no proof');
        lost = false;
        const found = (await s.post(`/v1/payments/${p.id}/sync`)).body;
        assert.deepEqual([found.status, found.reference], ['succeeded', reference], channel);
      }
    } finally {
      api.restore();
      await s.stop();
    }
  });
});
