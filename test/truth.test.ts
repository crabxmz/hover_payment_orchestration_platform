import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChannelError } from '../src/errors.ts';
import { Insights } from '../src/core/insights.ts';
import { Staff } from '../src/core/staff.ts';
import { openDb } from '../src/db.ts';
import { rand, start, whole } from './helpers.ts';

/** What people are told must be what happened, also when answers get lost, somebody else was faster, or lists are long. */
type App = Awaited<ReturnType<typeof start>>;
async function desk(s: App, more: object = { role: 'admin', money: true }) {
  const { token } = await new Staff(s.db).grant({ email: `${rand()}@example.com`, name: 'Ana Silva', role: 'viewer', ...more } as any);
  const h = { 'x-hover-dashboard': 'test', authorization: '' };
  const r = await fetch(`${s.url}/dashboard/invite`, { method: 'POST', headers: { 'x-hover-dashboard': 'test' }, body: JSON.stringify({ token, password: 'olive tree by the window' }) });
  const cookie = r.headers.get('set-cookie')!.split(';')[0]!;
  const ask = async (method: string, path: string, body?: object, extra = {}) => {
    const res = await fetch(s.url + path, { method, headers: { ...h, cookie, ...extra } as any, body: body && JSON.stringify(body) }).catch((e) => { throw e; });
    return { status: res.status, body: (await res.json()) as any };
  };
  return { get: (p: string) => ask('GET', p), post: (p: string, b: object, key?: string) => ask('POST', p, b, key ? { 'idempotency-key': key } : {}) };
}
const withApp = (work: (s: App) => Promise<void>, env = {}) => async () => {
  const s = await start(env);
  try {
    await work(s);
  } finally {
    await s.stop();
  }
};
const slow = (s: App, result: object) => {
  const ch: any = s.registry.get('simulator', 'test');
  const real = [ch.refund, ch.retrieveRefund];
  ch.refund = async ({ refundId }: any) => ({ reference: `slow_${refundId}`, status: 'pending' });
  ch.retrieveRefund = async ({ reference }: any) => ({ reference, ...result });
  return () => ([ch.refund, ch.retrieveRefund] = real);
};

test('a refund decided on an old page is refused, also when two people press at once', withApp(async (s) => {
  const d = await desk(s);
  const p = await s.pay('sim_success');
  const path = `/dashboard/payments/${p.id}/refund`;
  const rs = await Promise.all(Array.from({ length: 6 }, () => d.post(path, { amount: 100, reason: 'duplicate', seen: 0 })));
  assert.equal(rs.filter((r) => r.status === 200).length, 1);
  assert.deepEqual([...new Set(rs.filter((r) => r.status !== 200).map((r) => r.body.error.code))], ['out_of_date']);
  assert.equal((await d.post(path, { amount: 100, reason: 'duplicate', seen: 100 })).body.refund.status, 'succeeded', 'on purpose it works');
  assert.equal((await s.get(`/v1/payments/${p.id}`)).body.amount_refunded, 200);

  const held = await s.pay('sim_success', { capture_method: 'manual' });
  const take = `/dashboard/payments/${held.id}/capture`;
  assert.equal((await d.post(take, { amount: 300, final: false, seen: 0 })).status, 200);
  assert.equal((await d.post(take, { amount: 300, final: false, seen: 0 })).body.error.code, 'out_of_date');
}));

test('what became of a request whose answer got lost', withApp(async (s) => {
  const d = await desk(s);
  const p = await s.pay('sim_success');
  const [done, refused] = [rand(), rand()];
  const look = async (key: string) => (await d.get(`/dashboard/operations/${key}`)).body;
  assert.equal((await look(done)).state, 'unknown');
  await d.post(`/dashboard/payments/${p.id}/refund`, { amount: 100, reason: 'duplicate' }, done);
  const op = await look(done);
  assert.deepEqual([op.state, op.refund.amount], ['done', 100]);
  await d.post(`/dashboard/payments/${p.id}/refund`, { amount: 99999, reason: 'duplicate' }, refused);
  assert.equal((await look(refused)).state, 'unknown', 'refused before anything happened');
  assert.equal((await fetch(`${s.url}/dashboard/operations/${done}`)).status, 401);
}));

test('a refund counts once the channel confirms it; until then it is reserved; if it fails it comes back', withApp(async (s) => {
  for (const [result, end] of [[{ status: 'succeeded' }, [400, 0]], [{ status: 'failed', error: { code: 'x', message: 'no' } }, [0, 0]]] as const) {
    const back = slow(s, result);
    const p = await s.pay('sim_success');
    const r = (await s.post('/v1/refunds', { payment: p.id, amount: 400 })).body;
    const now = async () => ((x) => [x.amount_refunded, x.amount_refund_pending])((await s.get(`/v1/payments/${p.id}`)).body);
    assert.deepEqual(await now(), [0, 400]);
    assert.equal((await s.post('/v1/refunds', { payment: p.id, amount: 601 })).body.error.code, 'amount_too_large');
    await Promise.all([1, 2, 3].map(() => s.post(`/v1/refunds/${r.id}/sync`)));
    assert.deepEqual(await now(), end);
    back();
  }
}));

test('an older database learns which refunds are still pending', async () => {
  const url = process.env.TEST_DATABASE_URL ?? `sqlite:/tmp/hover-pending-${process.pid}.db`;
  let s = await start({ DATABASE_URL: url });
  const back = slow(s, { status: 'pending' });
  const p = await s.pay('sim_success');
  await s.post('/v1/refunds', { payment: p.id, amount: 300 });
  back();
  await s.post('/v1/refunds', { payment: p.id, amount: 200 });
  await s.stop();
  const old = await openDb(url);
  await old.run('ALTER TABLE payments DROP COLUMN refund_pending');
  await old.close();
  s = await start({ DATABASE_URL: url });
  const now = (await s.get(`/v1/payments/${p.id}`)).body;
  assert.deepEqual([now.amount_refunded, now.amount_refund_pending], [200, 300]);
  await s.stop();
  const { rm } = await import('node:fs/promises');
  if (url.startsWith('sqlite:')) for (const end of ['', '-wal', '-shm']) await rm(url.slice(7) + end, { force: true });
});

test('every chargeback can be reached, once, even if some are answered meanwhile', withApp(async (s) => {
  const p = await s.pay('sim_success', { order_id: `o-${rand()}` });
  const tag = rand();
  const t = Math.floor(Date.now() / 1000);
  for (let i = 0; i < 61; i++)
    await s.db.run("INSERT INTO disputes (id, payment_id, livemode, amount, currency, status, processor, reference, evidence_due_by, created, updated) VALUES (?, ?, 0, 1, 'USD', 'needs_response', 'simulator', ?, ?, ?, ?)", [`dp_${tag}${String(i).padStart(3, '0')}`, p.id, `${tag}-${i}`, i % 5 === 0 ? null : t + (i % 4) * 60, t, t]);
  const insights = new Insights(s.service);
  const seen: string[] = [];
  let after: string | undefined;
  do {
    const page: any = await insights.disputes('test', { search: p.id, after });
    seen.push(...page.data.map((x: any) => x.id));
    after = page.next ?? undefined;
    if (seen.length === 25) await s.db.run("UPDATE disputes SET status = 'won' WHERE id = ?", [seen[3]]); // on a page already read
  } while (after);
  assert.equal(new Set(seen).size, 61);
  assert.ok(seen.length <= 62, 'at most the answered one shows again, at its new place');
  assert.deepEqual((await insights.disputes('test', { search: `${tag}-7` })).data.map((x: any) => x.reference), [`${tag}-7`]);
  assert.equal((await insights.disputes('test', { search: p.order_id })).total, 61);
  assert.equal((await insights.disputes('test', { search: p.id, status: 'won' })).total, 1);
  await assert.rejects(insights.disputes('test', { id: 'dp_none' }), /No such chargeback/);
}));

test('an export and its summary speak of the same payments, and new ones do not slip in', withApp(async (s) => {
  const tag = rand();
  await s.pay('sim_success', { order_id: tag, description: 'Two\nlines, "quoted"' });
  await s.pay('sim_success', { order_id: tag, currency: 'JPY' });
  const insights = new Insights(s.service);
  const sum = await insights.summary('test', { search: tag });
  await s.pay('sim_success', { order_id: tag });
  assert.deepEqual([sum.count, sum.totals.map((x) => [x.currency, x.amount]).sort()], [2, [['JPY', 1000], ['USD', 1000]]]);
  const file = await whole(insights.csv('test', { search: tag, upto: sum.upto! }));
  assert.equal(file.match(/^pay_/gm)!.length, 2);
}));

test('fees: a percentage alone, several currencies, nothing else', withApp(async (s) => {
  const put = (costs: object) => s.put('/v1/routing', { costs });
  assert.equal((await put({ simulator: { percent: 2.9, fixed: {} } })).status, 200);
  assert.deepEqual((await put({ simulator: { percent: 2.9, fixed: { USD: 30, eur: 20 } } })).body.costs, { simulator: { percent: 2.9, fixed: { USD: 30, EUR: 20 } } });
  for (const fixed of [30, [30], null, { XXZ: 1 }, { USD: 0.5 }]) assert.equal((await put({ simulator: { percent: 1, fixed } })).status, 400, JSON.stringify(fixed));
  await s.db.run('DELETE FROM settings');
}));

test('the payment link: asked for by staff, carried by the webhook, never shown', withApp(async (s) => {
  const d = await desk(s);
  const looker = await desk(s, { role: 'viewer', money: false });
  const sub = (await s.post('/v1/subscriptions', { amount: 2900, currency: 'EUR', interval: 'week' })).body;
  const path = `/dashboard/subscriptions/${sub.id}/payment_link`;
  assert.equal((await d.post(path, {})).body.error.code, 'invalid_state', 'nothing is overdue');
  await s.post(`/v1/payments/${sub.latest_payment}/confirm`, { channel: 'simulator', payment_method: { token: 'sim_later_stolen' } });
  await s.db.run('UPDATE subscriptions SET due = 1 WHERE id = ?', [sub.id]);
  await s.subscriptions.run();
  await s.db.run('UPDATE webhook_endpoints SET active = 0');
  assert.equal((await d.post(path, {})).body.error.code, 'nobody_listens');
  await s.post('/v1/webhook_endpoints', { url: 'https://orders.example.com/hover', events: ['subscription.payment_link_requested'] });
  assert.equal((await looker.post(path, {})).status, 403);
  assert.equal((await d.post(path, {})).status, 200);
  assert.equal((await d.post(path, {})).body.error.code, 'just_asked');
  const view = (await d.get(`/dashboard/subscriptions/${sub.id}`)).body;
  assert.deepEqual(view.link_requests.map((r: any) => [r.actor.name, r.delivery]), [['Ana Silva', 'pending']]);
  const [e] = await s.db.all("SELECT data FROM events WHERE type = 'subscription.payment_link_requested' ORDER BY id DESC LIMIT 1");
  const { payment } = JSON.parse(e!.data);
  const { client_secret, checkout_url } = (await s.get(`/v1/payments/${payment}`)).body;
  assert.ok(checkout_url.endsWith(client_secret) && !e!.data.includes(client_secret) && !JSON.stringify(view).includes(client_secret));
}));

test('the customer can end a subscription where it began, but not a fixed plan, nor with another secret', withApp(async (s) => {
  const begin = async (more = {}) => {
    const sub = (await s.post('/v1/subscriptions', { amount: 1900, currency: 'EUR', interval: 'month', ...more })).body;
    await s.post(`/v1/payments/${sub.latest_payment}/confirm`, { channel: 'simulator', payment_method: { token: 'sim_success' } });
    return { sub, secret: new URL(sub.checkout_url).hash.slice(1) };
  };
  const [open, fixed] = [await begin(), await begin({ max_charges: 12 })];
  const cancel = (x: typeof open, secret = x.secret) => s.post(`/checkout/${x.sub.latest_payment}/cancel_subscription`, {}, { authorization: `Bearer ${secret}` });
  assert.equal((await cancel(open, fixed.secret)).status, 404);
  assert.equal((await cancel(fixed)).body.error.code, 'not_supported');
  for (let i = 0; i < 2; i++) assert.equal((await cancel(open)).body.subscription.ends, true, 'twice does no harm');
  const now = (await s.get(`/v1/subscriptions/${open.sub.id}`)).body;
  assert.deepEqual([now.status, now.cancel_at_period_end], ['active', true]);
}));

test('the receipt keeps the plan the customer was shown, whoever sends another count', withApp(async (s) => {
  await s.put('/v1/channels/simulator', { installments: 12 });
  const p = (await s.post('/v1/payments', { amount: 12000, currency: 'EUR' })).body;
  const as = { authorization: `Bearer ${p.client_secret}` };
  const token = 'sim_success.visa.credit.DE.4242';
  await s.post(`/checkout/${p.id}/installments`, { channel: 'simulator', payment_method: { token } }, as);
  const paid = (await s.post(`/checkout/${p.id}/confirm`, { channel: 'simulator', payment_method: { token, installments: 12 } }, as)).body;
  assert.deepEqual(paid.installment_plan, { count: 12, total: 13200, each: 1100 });
  await s.db.run('DELETE FROM settings');
}));

test('a refund that the channel never answered is found again, not sent anew by a second person', withApp(async (s) => {
  const d = await desk(s);
  const p = await s.pay('sim_success');
  const ch: any = s.registry.get('simulator', 'test');
  const real = ch.refund;
  ch.refund = async () => { throw new ChannelError('unavailable', 'network', 'lost', true); };
  const first = await d.post(`/dashboard/payments/${p.id}/refund`, { amount: 400, reason: 'duplicate', seen: 0 });
  ch.refund = real;
  assert.equal(first.body.refund.status, 'pending');
  assert.equal((await d.post(`/dashboard/payments/${p.id}/refund`, { amount: 400, reason: 'duplicate', seen: 0 })).body.error.code, 'out_of_date');
}));
