import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { addPeriods } from '../src/core/subscriptions.ts';
import { isPublic, Webhooks } from '../src/core/webhooks.ts';
import { fakeApi, start } from './helpers.ts';

const DAY = 86400;
const now = () => Math.floor(Date.now() / 1000);
type Shop = Awaited<ReturnType<typeof start>>;

/** The merchant's own server. `answer` decides what it says. */
async function receiver(answer: (n: number) => number = () => 200) {
  const got: { headers: any; body: string; event: any }[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    got.push({ headers: req.headers, body, event: JSON.parse(body) });
    const status = answer(got.length);
    res.writeHead(status, status === 302 ? { location: 'http://127.0.0.1:1/' } : {}).end('thanks');
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { got, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks`, stop: () => new Promise((r) => (server.closeAllConnections(), server.close(r))) };
}
const clean = async (s: Shop) => {
  for (const t of ['webhook_deliveries', 'webhook_endpoints', 'subscriptions']) await s.db.run(`DELETE FROM ${t}`);
};
/** As if time had passed: the subscription is due now. */
const makeDue = (s: Shop, id: string) => s.db.run('UPDATE subscriptions SET due = ? WHERE id = ?', [now() - 1, id]);
const sent = (s: Shop, signature: string, body: string, secret: string) => {
  const parts = signature.split(',').map((p) => p.split('='));
  return parts.filter(([k]) => k === 'v1').some(([, v]) => v === createHmac('sha256', secret).update(`${parts[0]![1]}.${body}`).digest('hex'));
};

// ------------------------------------------------------------------ webhooks

test('webhooks: registered, signed, filtered, and free of secrets', async () => {
  const s = await start();
  const all = await receiver();
  const some = await receiver();
  try {
    await clean(s);
    const a = await s.post('/v1/webhook_endpoints', { url: all.url });
    assert.equal(a.status, 201);
    assert.match(a.body.secret, /^whsec_.{32}$/);
    assert.deepEqual(a.body.events, ['*']);
    const b = (await s.post('/v1/webhook_endpoints', { url: some.url, events: ['refund.succeeded'], description: 'Bookkeeping' })).body;
    assert.equal((await s.get(`/v1/webhook_endpoints/${a.body.id}`)).body.secret, undefined, 'the secret is shown once');
    assert.ok(!JSON.stringify((await s.get('/v1/webhook_endpoints')).body).includes('whsec_'));

    const p = await s.pay('sim_success', { recurring: 'first', customer: { email: 'a@example.com' } });
    await s.post('/v1/refunds', { payment: p.id, amount: 100 });
    while (await s.webhooks.run());
    assert.deepEqual(all.got.map((g) => g.event.type).sort(), ['payment.created', 'payment.succeeded', 'refund.created', 'refund.succeeded']);
    assert.deepEqual(some.got.map((g) => g.event.type), ['refund.succeeded']);
    const one = all.got.find((g) => g.event.type === 'payment.succeeded')!;
    assert.equal(one.event.data.id, p.id);
    assert.equal(one.headers['hover-event-id'], one.event.id);
    assert.ok(sent(s, one.headers['hover-signature'], one.body, a.body.secret));
    assert.ok(!sent(s, one.headers['hover-signature'], one.body, b.secret));
    for (const secret of [p.client_secret, p.recurring_token]) assert.ok(secret && !all.got.some((g) => g.body.includes(secret)), 'no secrets on the way');

    // Not again, and nothing for a switched-off address.
    assert.equal(await s.webhooks.run(), 0);
    await s.put(`/v1/webhook_endpoints/${a.body.id}`, { active: false });
    await s.pay('sim_success');
    assert.equal(await s.webhooks.run(), 0);
    const log = (await s.get(`/v1/webhook_endpoints/${a.body.id}/deliveries`)).body.data;
    assert.equal(log.length, 4);
    assert.ok(log.every((d: any) => d.status === 'delivered' && d.http_status === 200 && d.tries === 1));
  } finally {
    await clean(s);
    await Promise.all([all.stop(), some.stop()]);
    await s.stop();
  }
});

test('webhooks: tried again after trouble, given up in the end, resent by hand; two servers send once', async () => {
  const s = await start();
  let status = 500;
  const r = await receiver(() => status);
  try {
    await clean(s);
    const e = (await s.post('/v1/webhook_endpoints', { url: r.url, events: ['payment.created'] })).body;
    await s.post('/v1/payments', { amount: 1, currency: 'EUR' });
    const other = new Webhooks(s.db, true);
    await Promise.all([s.webhooks.run(), other.run(), s.webhooks.run()]);
    assert.equal(r.got.length, 1, 'claimed once');
    const log = async () => (await s.get(`/v1/webhook_endpoints/${e.id}/deliveries`)).body.data[0];
    let d = await log();
    assert.deepEqual([d.status, d.http_status, d.error, d.tries], ['pending', 500, 'It answered 500', 1]);
    assert.ok(d.next_try >= now() + 55 && d.next_try <= now() + 61);
    assert.equal(await s.webhooks.run(), 0, 'not before its time');
    status = 302;
    for (let i = 0; i < 8; i++) {
      await s.db.run('UPDATE webhook_deliveries SET next_try = 0');
      await s.webhooks.run();
    }
    d = await log();
    assert.deepEqual([d.status, d.tries, d.next_try, d.error], ['failed', 9, null, 'It redirects. Enter the final address']);
    assert.equal(new Set(r.got.map((g) => g.event.id)).size, 1, 'always the same event id');
    status = 204;
    d = (await s.post(`/v1/webhook_deliveries/${d.id}/resend`)).body;
    assert.deepEqual([d.status, d.http_status, d.tries], ['delivered', 204, 1]);

    const t = (await s.post(`/v1/webhook_endpoints/${e.id}/test`)).body;
    assert.deepEqual([t.type, t.status], ['webhook.test', 'delivered']);
    // For a day after a new secret, both are good.
    const rolled = (await s.post(`/v1/webhook_endpoints/${e.id}/roll_secret`)).body;
    assert.notEqual(rolled.secret, e.secret);
    await s.post(`/v1/webhook_endpoints/${e.id}/test`);
    const last = r.got.at(-1)!;
    for (const secret of [e.secret, rolled.secret]) assert.ok(sent(s, last.headers['hover-signature'], last.body, secret));
    await s.db.run('UPDATE webhook_endpoints SET old_until = 1');
    await s.post(`/v1/webhook_endpoints/${e.id}/test`);
    assert.ok(!sent(s, r.got.at(-1)!.headers['hover-signature'], r.got.at(-1)!.body, e.secret));

    await r.stop();
    assert.equal((await s.post(`/v1/webhook_endpoints/${e.id}/test`)).body.error, 'Nothing is listening there');
    assert.equal((await s.req('DELETE', `/v1/webhook_endpoints/${e.id}`)).body.deleted, true);
    assert.equal((await s.get(`/v1/webhook_endpoints/${e.id}`)).status, 404);
  } finally {
    await clean(s);
    await r.stop().catch(() => {});
    await s.stop();
  }
});

test('webhooks: the background work sends on its own', async () => {
  const s = await start();
  const r = await receiver();
  const stop = s.background();
  try {
    await clean(s);
    await s.post('/v1/webhook_endpoints', { url: r.url, events: ['payment.succeeded'] });
    await s.pay('sim_success');
    for (let i = 0; i < 50 && !r.got.length; i++) await new Promise((x) => setTimeout(x, 50));
    assert.equal(r.got.length, 1, 'within moments, not at the next round');
  } finally {
    await stop();
    await clean(s);
    await r.stop();
    await s.stop();
  }
});

test('webhooks: never to addresses inside our own network', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', '::ffff:127.0.0.1', '::ffff:10.0.0.1', 'fd00::1', 'fe80::1', '64:ff9b::a00:1', '2002:7f00:1::', '2001:db8::1']) assert.equal(isPublic(ip), false, ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '2606:4700::1111']) assert.equal(isPublic(ip), true, ip);

  const s = await start({ BASE_URL: 'https://pay.example.com' });
  try {
    await clean(s);
    for (const url of ['http://shop.example.com/', 'https://127.0.0.1/', 'https://2130706433/', 'https://0x7f.1/', 'https://[::1]/', 'https://[::ffff:169.254.169.254]/', 'https://localhost/', 'https://db.internal/', 'https://user:pw@shop.example.com/', 'ftp://shop.example.com/', 'nonsense', 5])
      assert.equal((await s.post('/v1/webhook_endpoints', { url })).status, 400, String(url));
    assert.equal((await s.post('/v1/webhook_endpoints', { url: 'https://shop.example.com/', events: ['payment.paid'] })).status, 400);
    assert.equal((await s.post('/v1/webhook_endpoints', { url: 'https://shop.example.com/', events: [] })).status, 400);
    // A name that points inside is caught when connecting, even if it looked fine when it was entered.
    const e = (await s.post('/v1/webhook_endpoints', { url: 'https://shop.example.com/' })).body;
    for (const url of ['http://localhost:1/', 'http://127.0.0.1:1/']) {
      await s.db.run('UPDATE webhook_endpoints SET url = ?', [url]);
      assert.equal((await s.post(`/v1/webhook_endpoints/${e.id}/test`)).body.error, 'This address is not on the public internet');
    }
  } finally {
    await clean(s);
    await s.stop();
  }
});

// ----------------------------------------------------------- charging again

test('recurring: the token the channel returned pays later charges; no card is kept', async () => {
  const s = await start();
  try {
    const first = await s.pay('sim_success.visa.credit.FR.1001', { recurring: 'first' });
    assert.deepEqual([first.status, first.recurring, first.recurring_token], ['succeeded', 'first', 'simr_success.visa.credit.FR.1001']);
    const plain = await s.pay('sim_success');
    assert.equal(plain.recurring_token, null, 'only where the customer agreed');

    const again = await s.pay(first.recurring_token, { recurring: 'repeat', amount: 700 });
    assert.deepEqual([again.status, again.amount, again.recurring, again.recurring_token], ['succeeded', 700, 'repeat', null]);
    assert.equal((await s.post('/v1/refunds', { payment: again.id })).body.status, 'succeeded');

    // The token is for repeats only, a card token is not, and it belongs to one channel.
    const bad = (more: object) => s.post('/v1/payments', { amount: 100, currency: 'EUR', ...more });
    assert.equal((await bad({ channel: 'simulator', payment_method: { token: first.recurring_token } })).status, 400);
    assert.equal((await bad({ recurring: 'repeat', channel: 'simulator', payment_method: { token: 'sim_success' } })).status, 400);
    assert.equal((await bad({ recurring: 'repeat' })).status, 400);
    assert.equal((await bad({ recurring: 'repeat', payment_methods: { simulator: { token: first.recurring_token } } })).status, 400);
    assert.equal((await bad({ recurring: 'first', channel: 'simulator', payment_method: { token: 'sim_success.visa.credit.FR.1001', installments: 3 } })).status, 400);

    // Declines, and a bank that wants the customer although nobody is there.
    for (const [token, code] of [['simr_decline', 'insufficient_funds'], ['simr_3ds', 'authentication_required']]) {
      const r = await bad({ recurring: 'repeat', channel: 'simulator', payment_method: { token } });
      assert.deepEqual([r.status, r.body.error.channel_code, r.body.error.payment.status], [402, code, 'requires_payment_method']);
    }
    // Neither events, nor the dashboard, nor the customer's browser see the token.
    const stored = JSON.stringify([await s.db.all('SELECT data FROM events WHERE payment_id = ?', [first.id]), (await s.get(`/checkout/${first.id}`, { authorization: `Bearer ${first.client_secret}` })).body]);
    assert.ok(!stored.includes('simr_'));

    const gone = await s.req('DELETE', `/v1/payments/${first.id}/recurring_token`);
    assert.equal(gone.body.recurring_token, null);
    assert.equal((await s.req('DELETE', `/v1/payments/${first.id}/recurring_token`)).status, 404);
  } finally {
    await s.stop();
  }
});

test('recurring: the checkout offers only channels that can do it, and says what the customer agrees to', async () => {
  const s = await start({ MOLLIE_TEST_API_KEY: 'test_a' });
  try {
    await s.db.run('DELETE FROM settings');
    const look = async (p: any) => (await s.get(`/checkout/${p.id}`, { authorization: `Bearer ${p.checkout_url.split('#')[1]}` })).body;
    const once = (await s.post('/v1/payments', { amount: 900, currency: 'EUR', recurring: 'first' })).body;
    assert.deepEqual((await look(once)).channels.map((c: any) => c.id), ['simulator']);
    assert.deepEqual((await look(once)).agreement, { interval: null, interval_count: null, max_charges: null });
    const sub = (await s.post('/v1/subscriptions', { amount: 900, currency: 'EUR', interval: 'month', interval_count: 3, max_charges: 4 })).body;
    assert.deepEqual((await look({ id: sub.latest_payment, checkout_url: sub.checkout_url })).agreement, { interval: 'month', interval_count: 3, max_charges: 4 });
    await s.put('/v1/channels/simulator', { installments: 12 });
    assert.equal((await look(once)).channels[0].max_installments, 1, 'not both');
    const plain = (await s.post('/v1/payments', { amount: 900, currency: 'EUR' })).body;
    assert.equal((await look(plain)).agreement, null);
  } finally {
    await s.db.run('DELETE FROM settings');
    await clean(s);
    await s.stop();
  }
});

test('stripe: recurring request shapes', async () => {
  const s = await start({ STRIPE_TEST_SECRET_KEY: 'sk_test_x', STRIPE_TEST_PUBLISHABLE_KEY: 'pk_test_x' });
  let decline = false;
  const api = fakeApi((c) => {
    const pi = (more: object) => ({ id: 'pi_1', object: 'payment_intent', currency: 'usd', amount: 1000, amount_received: 1000, status: 'succeeded', customer: 'cus_9', payment_method: 'pm_7', ...more });
    if (c.url.pathname === '/v1/customers') return { body: { id: 'cus_9' } };
    if (c.url.pathname === '/v1/customers/cus_9') return { body: { id: 'cus_9', deleted: true } };
    const sent = new URLSearchParams(c.body);
    if (decline) return { status: 402, body: { error: { type: 'card_error', code: 'authentication_required', decline_code: 'authentication_required', message: 'This transaction requires authentication.', payment_intent: pi({ status: 'requires_payment_method' }) } } };
    return { body: pi({ setup_future_usage: sent.get('setup_future_usage') }) };
  });
  try {
    const first = await s.pay('pm_card_visa', { recurring: 'first', customer: { email: 'a@example.com' } }, 'stripe');
    assert.equal(first.recurring_token, 'cus_9/pm_7');
    const [cus, pi] = api.calls;
    assert.equal(cus!.body, `metadata%5Bhover_payment%5D=${first.id}`, 'nothing about the person');
    let f = new URLSearchParams(pi!.body);
    assert.deepEqual([f.get('customer'), f.get('setup_future_usage'), f.get('off_session'), f.get('payment_method')], ['cus_9', 'off_session', null, 'pm_card_visa']);

    const again = await s.pay(first.recurring_token, { recurring: 'repeat' }, 'stripe');
    f = new URLSearchParams(api.calls.at(-1)!.body);
    assert.deepEqual([f.get('customer'), f.get('off_session'), f.get('setup_future_usage'), f.get('payment_method')], ['cus_9', 'true', null, 'pm_7']);
    assert.deepEqual([again.status, again.recurring_token], ['succeeded', null]);

    decline = true;
    const r = await s.post('/v1/payments', { amount: 1000, currency: 'USD', recurring: 'repeat', channel: 'stripe', payment_method: { token: 'cus_9/pm_7' } });
    assert.deepEqual([r.status, r.body.error.channel_code], [402, 'authentication_required']);
    const n = api.calls.length;
    assert.equal((await s.post('/v1/payments', { amount: 1000, currency: 'USD', recurring: 'repeat', channel: 'stripe', payment_method: { token: 'pm_card_visa' } })).status, 400);
    assert.equal(api.calls.length, n, 'refused before asking Stripe');
    await s.req('DELETE', `/v1/payments/${first.id}/recurring_token`);
    assert.deepEqual([api.calls.at(-1)!.method, api.calls.at(-1)!.url.pathname], ['DELETE', '/v1/customers/cus_9']);
  } finally {
    api.restore();
    await s.stop();
  }
});

// ------------------------------------------------------------ subscriptions

test('subscriptions: dates count from the start and fit the month', () => {
  const at = (d: string) => Date.parse(`${d}T10:30:00Z`) / 1000;
  const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
  assert.deepEqual([1, 2, 3, 13].map((n) => day(addPeriods(at('2027-01-31'), 'month', n))), ['2027-02-28', '2027-03-31', '2027-04-30', '2028-02-29']);
  assert.deepEqual([1, 4].map((n) => day(addPeriods(at('2024-02-29'), 'year', n))), ['2025-02-28', '2028-02-29']);
  assert.equal(day(addPeriods(at('2026-12-28'), 'week', 2)), '2027-01-11');
  assert.equal(addPeriods(at('2026-12-28'), 'day', 1) - at('2026-12-28'), DAY);
});

/** Subscribe at the checkout, as a customer does. */
async function subscribe(s: Shop, token = 'sim_success.visa.credit.FR.1001', more: object = {}) {
  const sub = (await s.post('/v1/subscriptions', { amount: 2000, currency: 'EUR', interval: 'month', description: 'Plant of the month', ...more })).body;
  assert.equal(sub.status, 'incomplete', JSON.stringify(sub));
  const r = await s.post(`/checkout/${sub.latest_payment}/confirm`, { channel: 'simulator', payment_method: { token } }, { authorization: `Bearer ${sub.checkout_url.split('#')[1]}` });
  assert.equal(r.body.status, 'succeeded', JSON.stringify(r.body));
  return sub.id as string;
}
const look = async (s: Shop, id: string) => (await s.get(`/v1/subscriptions/${id}`)).body;
const paymentsOf = async (s: Shop, id: string) => (await s.get(`/v1/subscriptions/${id}/payments`)).body.data;
const eventsOf = async (s: Shop, id: string) => (await s.db.all("SELECT type, data FROM events WHERE type LIKE 'subscription.%' ORDER BY id")).filter((e) => JSON.parse(e.data).id === id).map((e) => e.type.slice(13));

test('subscriptions: pay once at the checkout, then every month without the customer', async () => {
  const s = await start();
  try {
    await clean(s);
    const id = await subscribe(s);
    let sub = await look(s, id);
    assert.deepEqual([sub.status, sub.charges, sub.channel], ['active', 1, 'simulator']);
    assert.equal(sub.next_charge, addPeriods(sub.next_charge - 1, 'day', 0) + 1);
    assert.ok(sub.next_charge >= now() + 28 * DAY - 5 && sub.next_charge <= now() + 31 * DAY);
    assert.ok(!('token' in sub), 'the token is not shown');
    assert.equal((await paymentsOf(s, id))[0].recurring_token, null, 'and has one home');

    await s.subscriptions.run();
    assert.equal((await paymentsOf(s, id)).length, 1, 'nothing before its time');
    await makeDue(s, id);
    await Promise.all([s.subscriptions.run(), s.subscriptions.run(), s.subscriptions.run()]);
    const payments = await paymentsOf(s, id);
    assert.deepEqual(payments.map((p: any) => [p.status, p.recurring, p.amount]), [['succeeded', 'repeat', 2000], ['succeeded', 'first', 2000]], 'three servers, one charge');
    sub = await look(s, id);
    assert.deepEqual([sub.status, sub.charges], ['active', 2]);

    // Off for a year: one charge, not twelve.
    await s.db.run('UPDATE subscriptions SET anchor = anchor - ?, due = ? WHERE id = ?', [365 * DAY, now() - 300 * DAY, id]);
    await s.subscriptions.run();
    await s.subscriptions.run();
    sub = await look(s, id);
    assert.equal(sub.charges, 3);
    assert.ok(sub.next_charge > now());

    const done = (await s.post(`/v1/subscriptions/${id}/cancel`)).body;
    assert.deepEqual([done.status, done.cancel_reason, done.next_charge], ['canceled', 'requested', null]);
    assert.equal((await s.db.all('SELECT token FROM subscriptions WHERE id = ?', [id]))[0]!.token, null, 'the token is erased');
    assert.equal((await s.post(`/v1/subscriptions/${id}/cancel`)).status, 400);
    assert.deepEqual(await eventsOf(s, id), ['created', 'activated', 'renewed', 'renewed', 'canceled']);
  } finally {
    await clean(s);
    await s.stop();
  }
});

test('subscriptions: started from a returned token, limited in number, or canceled for the end of the period', async () => {
  const s = await start();
  try {
    await clean(s);
    const { recurring_token: token } = await s.pay('sim_success', { recurring: 'first' });
    const make = (more: object = {}) => s.post('/v1/subscriptions', { amount: 500, currency: 'EUR', interval: 'week', channel: 'simulator', payment_method: { token }, ...more });
    const a = (await make({ max_charges: 2 })).body;
    assert.deepEqual([a.status, a.charges, a.checkout_url], ['active', 1, null]);
    await makeDue(s, a.id);
    await s.subscriptions.run();
    const ended = await look(s, a.id);
    assert.deepEqual([ended.status, ended.charges, ended.next_charge], ['ended', 2, null]);

    const b = (await make()).body;
    assert.deepEqual(((x) => [x.status, x.cancel_at_period_end])((await s.post(`/v1/subscriptions/${b.id}/cancel`, { at_period_end: true })).body), ['active', true]);
    await makeDue(s, b.id);
    await s.subscriptions.run();
    assert.deepEqual(((x) => [x.status, x.charges, x.cancel_reason])(await look(s, b.id)), ['ended', 1, 'requested']);

    // A token that does not work leaves nothing running.
    const bad = await make({ payment_method: { token: 'simr_decline' } });
    assert.equal(bad.status, 402);
    const [newest] = (await s.get('/v1/subscriptions?limit=1')).body.data;
    assert.deepEqual([newest.status, newest.cancel_reason], ['canceled', 'payment_failed']);
    for (const wrong of [{ interval: 'hour' }, { interval_count: 0 }, { interval: 'year', interval_count: 2 }, { max_charges: 1 }, { channel: 'mollie' }, { capture_method: 'manual' }, { payment_method: { token: '4242424242424242' } }]) assert.equal((await make(wrong)).status, 400, JSON.stringify(wrong));
  } finally {
    await clean(s);
    await s.stop();
  }
});

test('subscriptions: no money on the account is tried again on days 1, 4 and 9, then it stops', async () => {
  const s = await start();
  try {
    await clean(s);
    const id = await subscribe(s, 'sim_later_decline');
    for (const wait of [1, 3, 5]) {
      await makeDue(s, id);
      await s.subscriptions.run();
      const sub = await look(s, id);
      assert.deepEqual([sub.status, sub.last_error.code], ['past_due', 'insufficient_funds']);
      assert.ok(Math.abs(sub.next_try - now() - wait * DAY) < 5, `${wait} days`);
      await s.subscriptions.run(); // not due: no extra try
    }
    await makeDue(s, id);
    await s.subscriptions.run();
    const sub = await look(s, id);
    assert.deepEqual([sub.status, sub.cancel_reason, sub.charges], ['canceled', 'payment_failed', 1]);
    const [open] = await paymentsOf(s, id);
    assert.equal(open.status, 'canceled', 'the unpaid bill is closed');
    assert.equal((await s.get(`/v1/payments/${open.id}/attempts`)).body.data.length, 4, 'one payment, four tries');
    assert.deepEqual(await eventsOf(s, id), ['created', 'activated', 'payment_failed', 'payment_failed', 'payment_failed', 'canceled']);
  } finally {
    await clean(s);
    await s.stop();
  }
});

test('subscriptions: a stolen card or a bank that wants the customer is not tried again, but the customer can pay with another card', async () => {
  const s = await start();
  try {
    await clean(s);
    for (const token of ['sim_later_stolen', 'sim_later_3ds']) {
      const id = await subscribe(s, token);
      await makeDue(s, id);
      await s.subscriptions.run();
      let sub = await look(s, id);
      assert.deepEqual([sub.status, sub.next_try], ['past_due', null]);
      const bill = (await s.get(`/v1/payments/${sub.latest_payment}`)).body;
      const confirm = (t: string) => s.post(`/checkout/${bill.id}/confirm`, { channel: 'simulator', payment_method: { token: t } }, { authorization: `Bearer ${bill.client_secret}` });
      // Mistakes at the checkout do not use up the customer's chances.
      for (let i = 0; i < 5; i++) assert.equal((await confirm('sim_decline')).status, 402);
      assert.equal((await look(s, id)).status, 'past_due');
      assert.equal((await confirm('sim_success.mastercard.debit.DE.4444')).body.status, 'succeeded');
      sub = await look(s, id);
      assert.deepEqual([sub.status, sub.charges, sub.last_error], ['active', 2, null]);
      await makeDue(s, id);
      await s.subscriptions.run();
      assert.deepEqual((await paymentsOf(s, id))[0].card.last4, '4444', 'the new card pays from now on');
    }
    // Nobody pays: it ends after the grace period.
    const id = await subscribe(s, 'sim_later_stolen');
    for (let i = 0; i < 2; i++) {
      await makeDue(s, id);
      await s.subscriptions.run();
    }
    assert.equal((await look(s, id)).cancel_reason, 'payment_failed');
    assert.equal((await s.get(`/v1/payments/${(await paymentsOf(s, id))[0].id}/attempts`)).body.data.length, 1);
  } finally {
    await clean(s);
    await s.stop();
  }
});

test('subscriptions: lost replies, a server that stops halfway, a channel that is off, and first payments nobody makes', async () => {
  const s = await start();
  try {
    await clean(s);
    // The charge went through but the answer was lost: ask, never charge twice.
    const lost = await subscribe(s);
    await s.db.run("UPDATE subscriptions SET token = 'simr_success' WHERE id = ?", [lost]);
    const ch = s.registry.get('simulator', 'test')!;
    const { create } = ch;
    const { ChannelError } = await import('../src/errors.ts');
    ch.create = async (p) => (await create(p), Promise.reject(new ChannelError('unavailable', 'network', 'gone', true)));
    await makeDue(s, lost);
    await s.subscriptions.run();
    ch.create = create;
    assert.equal((await paymentsOf(s, lost))[0].status, 'processing');
    assert.equal((await look(s, lost)).charges, 1);
    await makeDue(s, lost);
    await s.subscriptions.run();
    assert.deepEqual([(await look(s, lost)).charges, (await paymentsOf(s, lost)).length], [2, 2]);

    // Stopped after claiming the period and before charging: picked up once the claim runs out.
    const half = await subscribe(s);
    const confirm = s.service.confirm;
    s.service.confirm = async () => Promise.reject(new Error('power cut'));
    await makeDue(s, half);
    await s.subscriptions.run();
    s.service.confirm = confirm;
    await s.subscriptions.run();
    assert.equal((await look(s, half)).charges, 1, 'still claimed');
    assert.equal((await s.post(`/v1/subscriptions/${half}/cancel`)).status, 409, 'a charge may be on its way');
    await makeDue(s, half);
    await s.subscriptions.run();
    assert.deepEqual([(await look(s, half)).charges, (await paymentsOf(s, half)).length], [2, 2]);

    // Switched off by the merchant, or down: wait an hour, and do not count it against the customer.
    const off = await subscribe(s);
    await s.put('/v1/channels/simulator', { active: false });
    await makeDue(s, off);
    await s.subscriptions.run();
    let sub = await look(s, off);
    assert.deepEqual([sub.status, sub.last_error.type], ['active', 'channel_error']);
    await s.put('/v1/channels/simulator', { active: true });
    ch.create = async () => Promise.reject(new ChannelError('unavailable', '429', 'busy'));
    await makeDue(s, off);
    await s.subscriptions.run();
    ch.create = create;
    sub = await look(s, off);
    assert.deepEqual([sub.status, sub.charges], ['active', 1]);
    await makeDue(s, off);
    await s.subscriptions.run();
    assert.deepEqual([(await look(s, off)).charges, (await paymentsOf(s, off)).length], [2, 2]);

    // The news reached the payment but not the subscription.
    const late = (await s.post('/v1/subscriptions', { amount: 100, currency: 'EUR', interval: 'day' })).body;
    const hook = s.service.onSubscriptionPayment;
    s.service.onSubscriptionPayment = undefined;
    await s.post(`/v1/payments/${late.latest_payment}/confirm`, { channel: 'simulator', payment_method: { token: 'sim_success' } });
    s.service.onSubscriptionPayment = hook;
    assert.equal((await look(s, late.id)).status, 'incomplete');
    await s.subscriptions.run();
    assert.equal((await look(s, late.id)).status, 'active');

    const never = (await s.post('/v1/subscriptions', { amount: 100, currency: 'EUR', interval: 'day' })).body;
    await makeDue(s, never.id);
    await s.subscriptions.run();
    assert.deepEqual([(await look(s, never.id)).cancel_reason, (await s.get(`/v1/payments/${never.latest_payment}`)).body.status], ['never_started', 'canceled']);
  } finally {
    await s.db.run('DELETE FROM settings');
    await clean(s);
    await s.stop();
  }
});
