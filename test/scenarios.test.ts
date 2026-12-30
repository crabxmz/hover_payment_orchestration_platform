import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { definitions } from '../src/channels/index.ts';
import { fakeApi, start } from './helpers.ts';
import { type Call, type Provider, providers, type Reply, State } from './providers.ts';

// Every hosted-page channel goes through the same day in the life of a shop.
// The provider is played by test/providers.ts; everything else is the real code.

test('every hosted-page channel has a stand-in here', () => {
  assert.deepEqual(providers.map((p) => p.id).sort(), definitions.filter((d) => d.flow === 'redirect').map((d) => d.id).sort());
});

for (const p of providers) describe(p.id, () => run(p));

function run(p: Provider) {
  let app: Awaited<ReturnType<typeof start>>;
  let api: ReturnType<typeof fakeApi>;
  let s = new State();
  /** Trouble at the provider: gets the call first, may answer in its place. */
  let trouble: ((c: Call) => Reply | 'timeout' | undefined) | null = null;

  before(async () => {
    app = await start({ ...p.env, SIMULATOR_TEST_WEBHOOK_SECRET: 'simsecret' });
    api = fakeApi((c) => {
      const t = trouble?.(c);
      if (t === 'timeout') return t;
      const r = t ?? p.answer(c, s);
      if (process.env.RECORD && c.body) appendFileSync(process.env.RECORD, `${JSON.stringify({ channel: p.id, method: c.method, path: c.url.pathname, body: c.body })}\n`);
      return r.body === null ? { ...r, body: '' } : r;
    });
  });
  after(async () => {
    api.restore();
    await app.stop();
  });

  const create = async () => {
    s = new State();
    trouble = null;
    return (await app.post('/v1/payments', { amount: 5000, currency: 'USD', country: 'US', description: 'Order 1042', customer: { email: 'ana@example.com' }, ...p.payment })).body;
  };
  const choose = (id: string, channel = p.id) => app.post(`/v1/payments/${id}/confirm`, { channel, ...(channel === 'simulator' ? { payment_method: { token: 'sim_success' } } : {}) });
  const read = async (id: string) => (await app.get(`/v1/payments/${id}`)).body;
  const sync = async (id: string) => (await app.post(`/v1/payments/${id}/sync`)).body;
  const send = (h: { body: string; headers?: Record<string, string> }) => app.post(`/webhooks/test/${p.id}`, h.body, { authorization: '', ...h.headers });
  /** A payment that the customer has completed. */
  const paid = async () => {
    const c = await create();
    const opened = await choose(c.id);
    assert.equal(opened.body.status, 'requires_action', JSON.stringify(opened.body));
    s.paid = true;
    assert.equal((await send(p.paidHook(s))).status, 200);
    const done = await read(c.id);
    assert.equal(done.status, 'succeeded');
    return done;
  };

  test('customer pays; the webhook comes three times', async () => {
    const c = await create();
    const o = (await choose(c.id)).body;
    assert.equal(o.status, 'requires_action', JSON.stringify(o));
    assert.match(o.next_action.url, /^https:\/\//);
    assert.equal(o.amount_captured, 0);
    if (!p.webhookOnly) assert.equal((await sync(c.id)).status, 'requires_action', 'not paid before the customer pays');
    s.paid = true;
    const hooks = await Promise.all([1, 2, 3].map(() => send(p.paidHook(s))));
    assert.deepEqual(hooks.map((h) => h.status), [200, 200, 200]);
    const done = await read(c.id);
    assert.deepEqual([done.status, done.amount_captured, done.next_action], ['succeeded', 5000, null]);
    const events = (await app.get('/v1/events?limit=100')).body.data.filter((e: any) => e.data.id === c.id && e.type === 'payment.succeeded');
    assert.equal(events.length, 1, 'the shop hears about it once');
  });

  test('a forged webhook changes nothing', async () => {
    const c = await create();
    await choose(c.id);
    // The attacker claims "paid"; the provider knows better.
    const real = p.paidHook(s);
    const forged = { body: real.body, headers: Object.fromEntries(Object.entries(real.headers ?? {}).map(([k, v]) => [k, /sig|token|hash|authorization/.test(k) ? `${v.slice(0, -4)}AAAA` : v])) };
    if (p.id === 'adyen') forged.body = forged.body.replace(/"hmacSignature":"..../, '"hmacSignature":"AAAA');
    const r = await send(forged);
    if (!p.unsigned) assert.equal(r.status, 400);
    assert.equal((await read(c.id)).status, 'requires_action');
  });

  test('the webhook never comes; sync finds the payment', async () => {
    const c = await create();
    await choose(c.id);
    s.paid = true;
    assert.equal((await sync(c.id)).status, p.webhookOnly ? 'processing' : 'succeeded');
  });

  test('customer goes back and picks the same channel: same page, no second charge', async () => {
    const c = await create();
    const one = (await choose(c.id)).body;
    const two = (await choose(c.id)).body;
    assert.equal(two.next_action.url, one.next_action.url);
    assert.equal(s.creates, 1);
    s.paid = true; // paid on the first page meanwhile, then picks the channel again
    const three = (await choose(c.id)).body;
    assert.equal(three.status, p.webhookOnly ? 'processing' : 'succeeded');
    assert.equal(s.creates, 1);
  });

  test('customer goes back and switches channel: never two open ways to pay', async () => {
    const c = await create();
    await choose(c.id);
    const r = await choose(c.id, 'simulator');
    if (p.closes) {
      assert.equal(r.body.status, 'succeeded', JSON.stringify(r.body));
      assert.ok(s.closed || p.id === 'paypal', 'the old page is closed');
    } else assert.equal(r.body.error.code, 'attempt_in_progress');
  });

  test('declined or expired at the provider: the customer can try again', { skip: p.neverEnds && 'the provider keeps the page open instead' }, async () => {
    const c = await create();
    await choose(c.id);
    s.ended = true;
    const after = await sync(c.id);
    assert.equal(after.status, 'requires_payment_method');
    assert.ok(after.last_error.message);
    assert.equal((await choose(c.id)).body.status, 'requires_action');
    assert.equal(s.creates, 2);
  });

  test('provider is down when the page is opened: clean error, then it works', async () => {
    const c = await create();
    trouble = () => ({ status: 503, body: {} });
    const r = await choose(c.id);
    assert.equal(r.status, 502);
    assert.equal(r.body.error.payment.status, 'requires_payment_method');
    trouble = null;
    assert.equal((await choose(c.id)).body.status, 'requires_action');
  });

  test('rejected credentials and rate limits are reported, not taken for a decline', async () => {
    for (const status of [401, 429]) {
      const c = await create();
      trouble = () => ({ status, body: {} });
      const r = await choose(c.id);
      assert.equal(r.status, 502);
      assert.equal(r.body.error.code, status === 401 ? 'channel_auth_failed' : 'channel_unavailable');
    }
  });

  test('refund in two parts, never more than was paid', async () => {
    const c = await paid();
    const one = (await app.post('/v1/refunds', { payment: c.id, amount: 2000 })).body;
    assert.equal(one.status, p.instantRefunds ? 'succeeded' : 'pending', JSON.stringify(one));
    assert.equal((await app.post('/v1/refunds', { payment: c.id, amount: 3001 })).body.error.code, 'amount_too_large');
    const two = (await app.post('/v1/refunds', { payment: c.id })).body;
    assert.equal(two.amount, 3000);
    if (!p.instantRefunds) {
      for (const r of s.refunds) {
        r.done = true;
        assert.equal((await send(p.refundHook!(s, r))).status, 200);
      }
      for (const r of [one, two]) assert.equal((await app.get(`/v1/refunds/${r.id}`)).body.status, 'succeeded');
    }
    assert.equal((await read(c.id)).amount_refunded, 5000);
    assert.equal((await app.get(`/v1/refunds?payment=${c.id}`)).body.data.length, 2, 'webhooks added no extra refund');
  });

  test('the reply to a refund is lost: the money stays reserved', async () => {
    const c = await paid();
    trouble = (call) => {
      if (call.method !== 'POST' || !/refund/i.test(call.url.pathname) && !/partials/.test(call.url.pathname)) return;
      p.answer(call, s); // it did arrive
      return 'timeout';
    };
    const r = (await app.post('/v1/refunds', { payment: c.id, amount: 5000 })).body;
    trouble = null;
    assert.equal(r.status, 'pending', JSON.stringify(r));
    assert.equal((await app.post('/v1/refunds', { payment: c.id })).body.error.code, 'amount_too_large');
    const def = app.registry.get(p.id, 'test')!;
    const again = await app.post(`/v1/refunds/${r.id}/sync`);
    if (def.resendRefunds === false) {
      assert.equal(again.body.error.code, 'manual_check_needed');
      assert.equal(s.refunds.length, 1, 'sent once only');
    } else {
      assert.equal(again.status, 200, JSON.stringify(again.body));
      assert.notEqual(again.body.status, 'failed');
      const now = await read(c.id);
      assert.equal(now.amount_refunded + now.amount_refund_pending, 5000, 'still reserved');
      assert.equal(now.amount_refund_pending, again.body.status === 'pending' ? 5000 : 0, 'and refunded only once the channel says so');
    }
  });

  test('chargeback: opened, then won; an old message does not reopen it', { skip: !p.disputeHook && 'not reported by this adapter' }, async () => {
    const c = await paid();
    assert.equal((await send(p.disputeHook!(s, 'open'))).status, 200);
    const d = (await app.get(`/v1/disputes?payment=${c.id}`)).body.data[0];
    assert.deepEqual([d.status, d.amount, d.currency], ['needs_response', 5000, c.currency]);
    await send(p.disputeHook!(s, 'won'));
    await send(p.disputeHook!(s, 'open'));
    assert.equal((await app.get(`/v1/disputes/${d.id}`)).body.status, 'won');
    assert.equal((await app.get(`/v1/disputes?payment=${c.id}`)).body.data.length, 1);
  });

  test('payments it cannot take are refused before anything is sent', async () => {
    const c = await create();
    const manual = (await app.post('/v1/payments', { amount: 5000, currency: 'USD', country: 'US', customer: { email: 'a@b.co' }, ...p.payment, capture_method: 'manual' })).body;
    if (!app.registry.get(p.id, 'test')!.capture) assert.equal((await choose(manual.id)).body.error.param, 'capture_method');
    const bare = (await app.post('/v1/payments', { amount: 5000, currency: c.currency })).body;
    const needs = app.registry.definition(p.id)!.needs;
    if (needs) assert.equal((await choose(bare.id)).body.error.param, needs[0]);
    assert.equal(s.creates, 0);
  });
}
