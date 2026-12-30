import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHmac } from 'node:crypto';
import { ChannelError } from '../src/errors.ts';
import { Insights } from '../src/core/insights.ts';
import { Staff } from '../src/core/staff.ts';
import { openDb } from '../src/db.ts';
import { money, readFile as readSettlement } from '../src/core/settlements.ts';
import { fakeApi, rand, start, whole } from './helpers.ts';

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

// Accepted is not done: channels that confirm a capture later, and then perhaps say no.
const types = async (s: App, id: string) => (await s.db.all('SELECT type FROM events WHERE payment_id = ? OR data LIKE ? ORDER BY id', [id, `%"id":"${id}"%`])).map((e) => e.type);

test('adyen: a capture is pending until Adyen confirms it, and a refusal reaches the merchant once', async () => {
  const s = await start({ ADYEN_TEST_API_KEY: 'x', ADYEN_TEST_HMAC_KEY: '00', ADYEN_TEST_MERCHANT_ACCOUNT: 'M' });
  const api = fakeApi(({ url }) => ({ body: url.pathname.endsWith('/paymentLinks') ? { id: `PL${rand()}`, status: 'active', url: 'https://pay.test/' } : { pspReference: rand() } }));
  const hook = async (n: Record<string, any>) => {
    const text = [n.pspReference, n.originalReference, 'M', n.merchantReference, n.amount.value, n.amount.currency, n.eventCode, n.success].map((v) => v ?? '').join(':');
    const r = await s.post('/webhooks/test/adyen', { notificationItems: [{ NotificationRequestItem: { ...n, merchantAccountCode: 'M', additionalData: { hmacSignature: createHmac('sha256', Buffer.from('00', 'hex')).update(text).digest('base64') } } }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };
  const amount = { value: 1000, currency: 'USD' };
  const look = async (id: string) => (await s.get(`/v1/payments/${id}`)).body;
  const authorize = async () => {
    const p = (await s.post('/v1/payments', { amount: 1000, currency: 'USD', country: 'US', capture_method: 'manual', channel: 'adyen' })).body;
    const ref = rand().toUpperCase();
    await hook({ eventCode: 'AUTHORISATION', success: 'true', pspReference: ref, merchantReference: `${p.id}:1`, amount });
    assert.equal((await look(p.id)).status, 'authorized', JSON.stringify(p));
    return { id: p.id, ref, merchantReference: `${p.id}:1` };
  };
  try {
    const p = await authorize();
    const sent = (await s.post(`/v1/payments/${p.id}/capture`)).body;
    assert.deepEqual([sent.status, sent.amount_captured, sent.pending_operation], ['authorized', 0, 'capture']);
    const no = { eventCode: 'CAPTURE', success: 'false', reason: 'Authorisation expired', pspReference: rand(), originalReference: p.ref, merchantReference: p.merchantReference, amount };
    await hook(no);
    await hook(no);
    const after = await look(p.id);
    assert.deepEqual([after.status, after.pending_operation, after.operation_error], ['authorized', null, { operation: 'capture', code: 'capture_failed', message: 'Authorisation expired' }]);
    assert.equal((await types(s, p.id)).filter((x) => x === 'payment.capture_failed').length, 1);
    const seen = async () => (await new Insights(s.service).payments('test', { status: 'operation_failed', search: p.id })).data.length;
    assert.equal(await seen(), 1);

    // The second try works, so nothing is wrong any more. Then the card network refuses it after all.
    assert.equal((await s.post(`/v1/payments/${p.id}/capture`)).body.operation_error, null);
    await hook({ ...no, success: 'true', reason: '', pspReference: rand() });
    assert.deepEqual([(await look(p.id)).status, (await look(p.id)).amount_captured, await seen()], ['succeeded', 1000, 0]);
    const undone = { ...no, eventCode: 'CAPTURE_FAILED', success: 'true', pspReference: rand() };
    await hook(undone);
    await hook(undone);
    assert.equal((await look(p.id)).amount_returned, 1000, 'counted once');
    assert.equal((await s.post('/v1/refunds', { payment: p.id })).body.error.code, 'amount_too_large', 'money that never came cannot be refunded');

    const q = await authorize();
    assert.equal((await s.post(`/v1/payments/${q.id}/void`)).body.pending_operation, 'void');
    await hook({ ...no, eventCode: 'CANCELLATION', reason: 'Already captured', originalReference: q.ref, merchantReference: q.merchantReference, pspReference: rand() });
    assert.equal((await look(q.id)).operation_error.operation, 'void');
  } finally {
    api.restore();
    await s.stop();
  }
});

test('checkout.com: a declined capture, by webhook and without one', async () => {
  const s = await start({ CHECKOUT_COM_TEST_SECRET_KEY: 'sk_sbox_x', CHECKOUT_COM_TEST_PUBLIC_KEY: 'pk_sbox_x', CHECKOUT_COM_TEST_WEBHOOK_SECRET: 'w', CHECKOUT_COM_TEST_PROCESSING_CHANNEL_ID: 'pc_x' });
  const api = fakeApi(({ url, method }) => ({ body: url.pathname.endsWith('/captures') ? { action_id: 'act' } : { id: method === 'GET' ? url.pathname.split('/')[2] : `pay_${rand()}`, status: 'Authorized', approved: true, currency: 'USD', amount: 1000 } }));
  try {
    const hold = async () => {
      const p = await s.pay('tok_x', { capture_method: 'manual', country: 'US' }, 'checkout_com');
      assert.equal(p.status, 'authorized', JSON.stringify(p));
      assert.equal((await s.post(`/v1/payments/${p.id}/capture`)).body.pending_operation, 'capture');
      return p;
    };
    const p = await hold();
    const body = JSON.stringify({ type: 'payment_capture_declined', data: { id: p.reference, response_code: '20087', response_summary: 'Bad track data' } });
    assert.equal((await s.post('/webhooks/test/checkout_com', body, { 'cko-signature': createHmac('sha256', 'w').update(body).digest('hex') })).status, 200);
    assert.equal((await s.get(`/v1/payments/${p.id}`)).body.operation_error.message, 'Bad track data');

    // No webhook comes. A minute later that means nothing yet; when the channel still knows of no capture after a while, say so.
    const q = await hold();
    assert.equal((await s.post(`/v1/payments/${q.id}/sync`)).body.pending_operation, 'capture');
    await s.db.run('UPDATE payments SET op_started = op_started - 200 WHERE id = ?', [q.id]);
    const late = (await s.post(`/v1/payments/${q.id}/sync`)).body;
    assert.deepEqual([late.pending_operation, late.operation_error.code], [null, 'not_confirmed']);
    assert.equal((await types(s, q.id)).filter((x) => x === 'payment.capture_failed').length, 1);
  } finally {
    api.restore();
    await s.stop();
  }
});

test('a failed refund is on the list until it is made good, here or another way', withApp(async (s) => {
  const d = await desk(s);
  const ch: any = s.registry.get('simulator', 'test');
  const real = ch.refund;
  const p = await s.pay('sim_success');
  const insights = new Insights(s.service);
  const owed = async () => (await insights.payments('test', { status: 'refund_owed', search: p.id })).data.length;
  const fail = async () => {
    ch.refund = async ({ refundId }: any) => ({ reference: `f_${refundId}`, status: 'failed', error: { code: 'x', message: 'Account closed' } });
    await s.post('/v1/refunds', { payment: p.id, amount: 100 });
    ch.refund = real;
    return (await insights.payment('test', p.id)).refunds.at(-1) as any;
  };
  await fail();
  assert.equal(await owed(), 1);
  const good = (await s.post('/v1/refunds', { payment: p.id, amount: 100 })).body;
  assert.equal(await owed(), 0);
  const again = await fail();
  assert.equal(await owed(), 1);
  assert.equal((await d.post(`/dashboard/refunds/${good.id}/settled`, {})).status, 400, 'only what failed');
  assert.equal((await (await desk(s, {})).post(`/dashboard/refunds/${again.id}/settled`, {})).status, 403);
  assert.equal((await d.post(`/dashboard/refunds/${again.id}/settled`, {})).status, 200);
  assert.equal((await d.post(`/dashboard/refunds/${again.id}/settled`, {})).status, 200);
  assert.equal(await owed(), 0);
  assert.equal((await types(s, p.id)).filter((x) => x === 'refund.settled_elsewhere').length, 1);
}));

test('the overview counts what its lists show', withApp(async (s) => {
  const insights = new Insights(s.service);
  const p = await s.pay('sim_success', { capture_method: 'manual' });
  await s.db.run("UPDATE payments SET pending_op = 'capture', op_started = 1 WHERE id = ?", [p.id]); // no word for an hour
  const o = await insights.overview('test', 7);
  for (const [n, status] of [[o.stuck, 'no_answer'], [o.late_approvals, 'late_new'], [o.failed_refunds, 'refund_owed'], [o.failed_operations, 'operation_failed']] as const) assert.equal(n, (await insights.summary('test', { status })).count, status);
  assert.ok(o.stuck >= 1);
  await s.db.run('UPDATE payments SET pending_op = NULL, op_started = NULL WHERE id = ?', [p.id]);
}));

test('one webhook per address and mode', withApp(async (s) => {
  const [a, b] = [`https://${rand()}.example.com/in`, `https://${rand()}.example.com/in`];
  const e = (await s.post('/v1/webhook_endpoints', { url: a })).body;
  const twice = await s.post('/v1/webhook_endpoints', { url: a });
  assert.deepEqual([twice.status, twice.body.error.code, twice.body.error.webhook_endpoint], [409, 'already_exists', e.id]);
  const f = (await s.post('/v1/webhook_endpoints', { url: b })).body;
  assert.equal((await s.put(`/v1/webhook_endpoints/${f.id}`, { url: a })).status, 409);
  assert.equal((await s.put(`/v1/webhook_endpoints/${e.id}`, { url: a, description: 'Same' })).status, 200);
  await s.db.run('DELETE FROM webhook_endpoints WHERE id IN (?, ?)', [e.id, f.id]);
}));

test('settlement files: amounts are exact, dates are UTC and never guessed', () => {
  assert.equal(money('1.234', 'EUR'), 123, 'a fee may have fractions of a cent');
  for (const [v, c] of [['10.005', 'EUR'], ['1.234', 'EUR'], ['100.5', 'JPY']]) assert.throws(() => money(v, c!, true), /not an exact amount/);
  for (const [v, c, n] of [['10.50', 'EUR', 1050], ['10.500', 'EUR', 1050], ['1.234,50', 'EUR', 123450], ['1,234', 'EUR', 123400], ['100.00', 'JPY', 100], ['1.234', 'KWD', 1234]] as const) assert.equal(money(v, c, true), n, v);
  const zone = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  try {
    const date = (v: string) => readSettlement(`Ref;Total;Cur;Day\nx;1;EUR;${v}\n`, { reference: 'Ref', gross: 'Total', currency: 'Cur', date: 'Day' }).lines[0]!.date;
    const day = Date.UTC(2026, 11, 31) / 1000;
    for (const v of ['2026-12-31', '31/12/2026', '31.12.2026', '12/31/2026', 'Dec 31, 2026', '31-Dec-2026', '2026-12-31 00:00', '2026-12-31T00:00:00.000Z', '2026-12-31 01:00:00 +0100', '31/12/2026 00:00']) assert.equal(date(v), day, v);
    assert.equal(date('05/05/2026'), Date.UTC(2026, 4, 5) / 1000);
    for (const v of ['03/04/2026', 'someday', '']) assert.equal(date(v), null, v);
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

test('a request that the server never finished says so after a while', withApp(async (s) => {
  const key = { 'idempotency-key': rand() };
  const body = { amount: 100, currency: 'EUR' };
  await s.post('/v1/payments', body, key);
  const cut = (age: number) => s.db.run('UPDATE idempotency_keys SET status = NULL, response = NULL, created = ? WHERE id = ?', [Math.floor(Date.now() / 1000) - age, `test:${key['idempotency-key']}`]);
  await cut(5);
  assert.equal((await s.post('/v1/payments', body, key)).body.error.code, 'request_in_progress');
  await cut(3600);
  assert.equal((await s.post('/v1/payments', body, key)).body.error.code, 'outcome_unknown');
  assert.equal((await (await desk(s)).get(`/dashboard/operations/${key['idempotency-key']}`)).body.state, 'cut_short');
}));
