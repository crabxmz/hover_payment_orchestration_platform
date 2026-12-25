import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, test } from 'node:test';
import { rand, start } from './helpers.ts';

let s: Awaited<ReturnType<typeof start>>;
before(async () => void (s = await start()));
after(() => s.stop());

const hook = (events: unknown[], payment?: unknown, secret = 'simsecret') => {
  const body = JSON.stringify({ events, payment });
  return s.post('/webhooks/test/simulator', body, { 'x-simulator-signature': createHmac('sha256', secret).update(body).digest('hex') });
};
const statuses = (rs: { status: number }[]) => rs.map((r) => r.status).sort();

test('a payment can be created, paid and read', async () => {
  const c = await s.post('/v1/payments', { amount: 1050, currency: 'eur', description: 'Order 7', metadata: { order: '7' } });
  assert.equal(c.status, 201);
  assert.equal(c.body.status, 'requires_payment_method');
  assert.equal(c.body.currency, 'EUR');
  const paid = await s.post(`/v1/payments/${c.body.id}/confirm`, { channel: 'simulator', payment_method: { token: 'sim_success' } });
  assert.equal(paid.body.status, 'succeeded');
  assert.equal(paid.body.amount_captured, 1050);
  assert.deepEqual((await s.get(`/v1/payments/${c.body.id}`)).body, paid.body);
  const again = await s.post(`/v1/payments/${c.body.id}/confirm`, { channel: 'simulator', payment_method: { token: 'sim_success' } });
  assert.equal(again.body.error.code, 'invalid_state');
});

test('bad requests are refused with the field at fault', async () => {
  const bad: [Record<string, unknown>, string][] = [
    [{ amount: 10.5 }, 'amount'],
    [{ amount: '1000' }, 'amount'],
    [{ amount: 0 }, 'amount'],
    [{ currency: 'XXZ' }, 'currency'],
    [{ country: 'USA' }, 'country'],
    [{ return_url: 'javascript:alert(1)' }, 'return_url'],
    [{ channels: ['nope'] }, 'channels'],
    [{ metadata: { a: 1 } }, 'metadata'],
    [{ channel: 'simulator', payment_method: { token: '4242 4242 4242 4242' } }, 'payment_method'],
    [{ channel: 'simulator', payment_method: { card: {} } }, 'payment_method'],
  ];
  for (const [change, param] of bad) {
    const r = await s.post('/v1/payments', { amount: 1000, currency: 'USD', ...change });
    assert.equal(r.status, 400, JSON.stringify(change));
    assert.equal(r.body.error.param, param);
  }
  assert.equal((await s.post('/v1/payments', '{oops')).status, 400);
  assert.equal((await s.get('/v1/payments', { authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await s.get('/v1/payments/pay_nope')).status, 404);
  assert.equal((await s.post('/v1/events')).status, 405);
  assert.equal((await s.get('/assets/..%2f..%2fpackage.json')).status, 404);
});

test('a decline can be retried with another method', async () => {
  const r = await s.post('/v1/payments', { amount: 900, currency: 'USD', channel: 'simulator', payment_method: { token: 'sim_decline' } });
  assert.equal(r.status, 402);
  assert.equal(r.body.error.channel_code, 'insufficient_funds');
  const { id, status, last_error } = r.body.error.payment;
  assert.equal(status, 'requires_payment_method');
  assert.equal(last_error.code, 'insufficient_funds');
  const ok = await s.post(`/v1/payments/${id}/confirm`, { channel: 'simulator', payment_method: { token: 'sim_success' } });
  assert.equal(ok.body.status, 'succeeded');
  assert.equal(ok.body.last_error, null);
});

test('authorize, then capture part of it, then refund only what was captured', async () => {
  const p = await s.pay('sim_success', { capture_method: 'manual' });
  assert.equal(p.status, 'authorized');
  assert.equal((await s.post('/v1/refunds', { payment: p.id })).status, 400);
  assert.equal((await s.post(`/v1/payments/${p.id}/capture`, { amount: 1001 })).status, 400);
  const c = await s.post(`/v1/payments/${p.id}/capture`, { amount: 600 });
  assert.equal(c.body.amount_captured, 600);
  assert.equal((await s.post(`/v1/payments/${p.id}/void`)).body.error.code, 'invalid_state');
  assert.equal((await s.post('/v1/refunds', { payment: p.id, amount: 601 })).body.error.code, 'amount_too_large');
  assert.equal((await s.post('/v1/refunds', { payment: p.id, amount: 100 })).body.status, 'succeeded');
  assert.equal((await s.post('/v1/refunds', { payment: p.id })).body.amount, 500);
  assert.equal((await s.get(`/v1/payments/${p.id}`)).body.amount_refunded, 600);
  assert.equal((await s.get(`/v1/refunds?payment=${p.id}`)).body.data.length, 2);
});

test('void works before and after authorization', async () => {
  const p = await s.pay('sim_success', { capture_method: 'manual' });
  assert.equal((await s.post(`/v1/payments/${p.id}/void`)).body.status, 'canceled');
  const q = (await s.post('/v1/payments', { amount: 5, currency: 'JPY' })).body;
  assert.equal((await s.post(`/v1/payments/${q.id}/void`)).body.status, 'canceled');
  assert.equal((await s.post(`/v1/payments/${q.id}/confirm`, { channel: 'simulator', payment_method: { token: 'sim_success' } })).status, 400);
});

test('simultaneous refunds never pay back more than was captured', async () => {
  const p = await s.pay('sim_success');
  const rs = await Promise.all(Array.from({ length: 12 }, () => s.post('/v1/refunds', { payment: p.id, amount: 300 })));
  assert.equal(rs.filter((r) => r.status === 201).length, 3);
  assert.equal((await s.get(`/v1/payments/${p.id}`)).body.amount_refunded, 900);
});

test('simultaneous confirms charge once', async () => {
  const p = (await s.post('/v1/payments', { amount: 1000, currency: 'USD' })).body;
  const rs = await Promise.all(Array.from({ length: 8 }, () => s.post(`/v1/payments/${p.id}/confirm`, { channel: 'simulator', payment_method: { token: 'sim_success' } })));
  assert.equal(rs.filter((r) => r.status === 200).length, 1, String(statuses(rs)));
  const [row] = await s.db.all('SELECT attempt FROM payments WHERE id = ?', [p.id]);
  assert.equal(row!.attempt, 1);
});

test('Idempotency-Key makes retries safe', async () => {
  const h = { 'idempotency-key': rand() };
  const body = { amount: 1000, currency: 'USD', channel: 'simulator', payment_method: { token: 'sim_success' } };
  const rs = await Promise.all(Array.from({ length: 5 }, () => s.post('/v1/payments', body, h)));
  const replay = await s.post('/v1/payments', body, h);
  assert.equal(replay.headers.get('idempotent-replayed'), 'true');
  for (const r of rs) assert.ok(r.status === 409 || r.body.id === replay.body.id);
  assert.equal((await s.post('/v1/payments', { ...body, amount: 2 }, h)).status, 400);
  const d = { 'idempotency-key': rand() };
  const declined = { ...body, payment_method: { token: 'sim_decline' } };
  const one = await s.post('/v1/payments', declined, d);
  const two = await s.post('/v1/payments', declined, d);
  assert.equal(two.status, 402);
  assert.equal(one.body.error.payment.id, two.body.error.payment.id);
});

test('a lost reply leaves the payment open, and sync finds the charge', async () => {
  const p = await s.pay('sim_timeout');
  assert.equal(p.status, 'processing');
  const retry = await s.post(`/v1/payments/${p.id}/confirm`, { channel: 'simulator', payment_method: { token: 'sim_success' } });
  assert.equal(retry.status, 400, 'no second charge while the first is unknown');
  assert.equal((await s.post(`/v1/payments/${p.id}/sync`)).body.status, 'succeeded');
});

test('an attempt the channel never saw is released after a while', async () => {
  const p = await s.pay('sim_timeout');
  await s.db.run('UPDATE payments SET attempt = 9 WHERE id = ?', [p.id]); // the channel knows no attempt 9
  assert.equal((await s.post(`/v1/payments/${p.id}/sync`)).body.status, 'processing');
  await s.db.run('UPDATE payments SET updated = updated - 1000 WHERE id = ?', [p.id]);
  assert.equal((await s.post(`/v1/payments/${p.id}/sync`)).body.status, 'requires_payment_method');
});

test('3DS: a new attempt replaces the open one, and its cancellation does not cancel the payment', async () => {
  const p = await s.pay('sim_3ds');
  assert.equal(p.status, 'requires_action');
  const old = p.reference;
  const ok = await s.post(`/v1/payments/${p.id}/confirm`, { channel: 'simulator', payment_method: { token: 'sim_decline' } });
  assert.equal(ok.status, 402);
  await hook([{ type: 'payment', reference: old, attempt: `${p.id}:1` }]);
  const declined = ok.body.error.payment.reference;
  await hook([{ type: 'payment', reference: declined }], { reference: declined, status: 'canceled' });
  assert.equal((await s.get(`/v1/payments/${p.id}`)).body.status, 'requires_payment_method');
});

test('webhooks: signature, lost reply, order and duplicates', async () => {
  const p = await s.pay('sim_timeout');
  const ev = { type: 'payment', reference: `sim_${p.id}_1`, attempt: `${p.id}:1` };
  assert.equal((await hook([ev], undefined, 'wrong')).status, 400);
  assert.equal((await s.get(`/v1/payments/${p.id}`)).body.status, 'processing');
  for (let i = 0; i < 3; i++) assert.equal((await hook([ev])).status, 200);
  assert.equal((await s.get(`/v1/payments/${p.id}`)).body.status, 'succeeded');
  await hook([ev], { reference: ev.reference, status: 'processing' }); // late, stale news
  assert.equal((await s.get(`/v1/payments/${p.id}`)).body.status, 'succeeded');
  assert.equal((await s.post('/webhooks/live/simulator', '{}')).status, 404);
});

test('webhooks: a refund made in the channel dashboard is recorded once; a bounced one is given back', async () => {
  const p = await s.pay('sim_success');
  const ref = `ext_${rand()}`;
  const ev = { type: 'refund', reference: ref, paymentReference: p.reference, amount: 400, status: 'succeeded' };
  await Promise.all(Array.from({ length: 6 }, () => hook([ev])));
  assert.equal((await s.get(`/v1/payments/${p.id}`)).body.amount_refunded, 400);
  await Promise.all(Array.from({ length: 4 }, () => hook([{ ...ev, status: 'failed', error: { code: 'bounced', message: 'x' } }])));
  assert.equal((await s.get(`/v1/payments/${p.id}`)).body.amount_refunded, 0);
  const own = (await s.post('/v1/refunds', { payment: p.id })).body;
  await hook([{ ...ev, reference: own.reference, refundId: own.id, amount: 1000 }]);
  assert.equal((await s.get(`/v1/payments/${p.id}`)).body.amount_refunded, 1000);
});

test('chargebacks: opened, answered, closed, never reopened', async () => {
  const p = await s.pay('sim_dispute');
  const d = (await s.get(`/v1/disputes?payment=${p.id}`)).body.data[0];
  assert.equal(d.status, 'needs_response');
  assert.equal((await s.post(`/v1/disputes/${d.id}/evidence`, {})).status, 400);
  assert.equal((await s.post(`/v1/disputes/${d.id}/evidence`, { files: [{ name: 'a.pdf', content: 'bm90IGEgcGRm' }] })).status, 400);
  assert.equal((await s.post(`/v1/disputes/${d.id}/evidence`, { text: 'Delivered' })).body.status, 'needs_response');
  assert.equal((await s.post(`/v1/disputes/${d.id}/evidence`, { text: 'Delivered', submit: true })).body.status, 'under_review');
  const ev = { type: 'dispute', reference: d.reference, paymentReference: p.reference, amount: 1000, currency: 'USD' };
  await hook([{ ...ev, status: 'won' }]);
  await hook([{ ...ev, status: 'under_review' }]);
  assert.equal((await s.get(`/v1/disputes/${d.id}`)).body.status, 'won');
  const q = await s.pay('sim_dispute');
  const d2 = (await s.get(`/v1/disputes?payment=${q.id}`)).body.data[0];
  assert.equal((await s.post(`/v1/disputes/${d2.id}/accept`)).body.status, 'lost');
});

test('events tell the story, and lists page', async () => {
  const p = await s.pay('sim_success');
  await s.post('/v1/refunds', { payment: p.id });
  const list = (await s.get('/v1/events?limit=100')).body.data;
  const types = list.filter((e: any) => e.data.id === p.id || e.data.payment === p.id).map((e: any) => e.type);
  assert.deepEqual(types, ['refund.succeeded', 'refund.created', 'payment.succeeded', 'payment.created']);
  const newer = (await s.get(`/v1/events?limit=2&ending_before=${list[3].id}`)).body;
  assert.deepEqual([newer.data.map((e: any) => e.id), newer.has_more], [[list[1].id, list[2].id], true]);
  assert.ok(!JSON.stringify(list).includes('client_secret'));
  const one = (await s.get('/v1/payments?limit=2')).body;
  const two = (await s.get(`/v1/payments?limit=2&starting_after=${one.data[1].id}`)).body;
  assert.equal(one.has_more, true);
  assert.equal(new Set([...one.data, ...two.data].map((x: any) => x.id)).size, 4);
});

test('the checkout secret opens one payment and shows nothing private', async () => {
  const a = (await s.post('/v1/payments', { amount: 700, currency: 'USD', metadata: { internal: 'x' } })).body;
  const b = (await s.post('/v1/payments', { amount: 700, currency: 'USD' })).body;
  const as = (p: any) => ({ authorization: `Bearer ${p.client_secret}` });
  assert.equal((await s.get(`/checkout/${b.id}`, as(a))).status, 404);
  assert.equal((await s.get(`/v1/payments/${a.id}`, as(a))).status, 401);
  const view = (await s.get(`/checkout/${a.id}`, as(a))).body;
  assert.deepEqual(view.channels.map((c: any) => c.id), ['simulator']);
  assert.ok(!('metadata' in view.payment) && !('client_secret' in view.payment) && !('reference' in view.payment));
  const no = await s.post(`/checkout/${a.id}/confirm`, { channel: 'simulator', payment_method: { token: 'sim_decline' } }, as(a));
  assert.deepEqual([no.status, no.body], [402, { error: { code: 'declined', message: 'The card has insufficient funds' } }]);
  const paid = await s.post(`/checkout/${a.id}/confirm`, { channel: 'simulator', payment_method: { token: 'sim_success' } }, as(a));
  assert.equal(paid.body.status, 'succeeded');
  const page = await s.get(`/pay/${a.id}`);
  assert.match(page.headers.get('content-security-policy')!, /default-src 'none'/);
});

test('embedding: only listed sites may frame the checkout; any site may load the component', async () => {
  const csp = async (app: typeof s) => /frame-ancestors ([^;]*)/.exec((await app.get('/pay/x')).headers.get('content-security-policy')!)![1];
  assert.equal(await csp(s), "'self'");
  const shop = await start({ EMBED_ORIGINS: 'https://shop.example.com, http://localhost:4000' });
  assert.equal(await csp(shop), "'self' https://shop.example.com http://localhost:4000");
  assert.equal((await shop.get('/assets/embed.js')).headers.get('access-control-allow-origin'), '*');
  assert.equal((await shop.get('/assets/pay.js')).headers.get('access-control-allow-origin'), null);
  await shop.stop();
  for (const bad of ['https://shop.example.com/cart', 'shop.example.com', '*', "https://a.co; script-src *"]) await assert.rejects(start({ EMBED_ORIGINS: bad }), /EMBED_ORIGINS/);
});
