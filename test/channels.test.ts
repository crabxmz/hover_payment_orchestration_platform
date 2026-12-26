import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { afterEach, test } from 'node:test';
import { looksLikeCard } from '../src/app.ts';
import { Registry } from '../src/channels/index.ts';
import { form } from '../src/channels/stripe.ts';
import { loadConfig } from '../src/config.ts';
import { rescale, toDecimal } from '../src/money.ts';
import { verifyChannel } from '../src/verify.ts';
import { fakeApi, KEY, rand, start } from './helpers.ts';

const STRIPE = { STRIPE_TEST_SECRET_KEY: 'sk_test_x', STRIPE_TEST_PUBLISHABLE_KEY: 'pk_test_x', STRIPE_TEST_WEBHOOK_SECRET: 'whsec_x' };
const YUNO = { YUNO_TEST_PUBLIC_API_KEY: 'pub', YUNO_TEST_PRIVATE_SECRET_KEY: 'priv', YUNO_TEST_ACCOUNT_ID: 'acc', YUNO_TEST_WEBHOOK_SECRET: 'ysec' };
const APPLE = { APPLE_PAY_TEST_MERCHANT_ID: 'merchant.x', APPLE_PAY_TEST_DOMAIN: 'x.test', APPLE_PAY_TEST_CERT: 'c', APPLE_PAY_TEST_KEY: 'k', APPLE_PAY_TEST_COUNTRY: 'us' };

let cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.reverse()) await f();
  cleanup = [];
});
async function boot(env: Record<string, string>, answer: Parameters<typeof fakeApi>[0]) {
  const s = await start(env);
  const api = fakeApi(answer);
  cleanup.push(s.stop, api.restore);
  return { ...s, calls: api.calls };
}
const pi = (o: object) => ({ body: { id: `pi_${rand()}`, object: 'payment_intent', currency: 'usd', amount: 1000, amount_received: 1000, status: 'succeeded', client_secret: 'cs', ...o } });

test('amounts convert per currency', () => {
  assert.equal(toDecimal(1050, 'USD'), 10.5);
  assert.equal(toDecimal(1050, 'JPY'), 1050);
  assert.equal(toDecimal(1050, 'KWD'), 1.05);
  assert.equal(rescale(500, 0, 2), 50000);
  assert.throws(() => rescale(1050, 2, 0));
  assert.ok(looksLikeCard('4242-4242-4242-4242') && !looksLikeCard('4242424242424243') && !looksLikeCard('pm_card_visa'));
  assert.equal(form({ a: { b: true, c: undefined }, d: 1 }).toString(), 'a%5Bb%5D=true&d=1');
});

test('settings: half-configured or wrong-mode channels stop the start', () => {
  assert.throws(() => new Registry({ STRIPE_TEST_SECRET_KEY: 'sk_test_x' }, ['test']), /STRIPE_TEST_PUBLISHABLE_KEY/);
  assert.throws(() => new Registry({ ...STRIPE, STRIPE_TEST_SECRET_KEY: 'sk_live_x' }, ['test']), (e: Error) => /test-mode/.test(e.message) && !e.message.includes('sk_live_x'));
  assert.throws(() => new Registry(APPLE, ['test']), /acquirer/);
  assert.equal(new Registry({}, ['live']).enabled('live').length, 0); // no simulator in live
  assert.throws(() => loadConfig({}), /API_KEY/);
  assert.throws(() => loadConfig({ LIVE_API_KEY: KEY, BASE_URL: 'https://x.test' }), /Postgres/);
  assert.throws(() => loadConfig({ LIVE_API_KEY: KEY, DATABASE_URL: 'postgres://x' }), /https/);
});

test('stripe: request shape, decline, 3DS, capture, refund', async () => {
  let next: any = pi({});
  const s = await boot(STRIPE, () => next);
  const paid = await s.pay('pm_card_visa', { description: 'Hi' }, 'stripe');
  assert.equal(paid.status, 'succeeded');
  const sent = new URLSearchParams(s.calls[0]!.body);
  assert.equal(s.calls[0]!.url.href, 'https://api.stripe.com/v1/payment_intents');
  assert.equal(s.calls[0]!.headers.get('idempotency-key'), `${paid.id}:1`);
  assert.equal(sent.get('payment_method'), 'pm_card_visa');
  assert.equal(sent.get('metadata[hover_attempt]'), `${paid.id}:1`);
  assert.equal(sent.get('capture_method'), null);

  next = { status: 402, body: { error: { type: 'card_error', code: 'card_declined', decline_code: 'lost_card', message: 'No', payment_intent: pi({ status: 'requires_payment_method' }).body } } };
  const d = await s.post('/v1/payments', { amount: 1000, currency: 'USD', channel: 'stripe', payment_method: { token: 'ctoken_1' } });
  assert.equal(d.status, 402);
  assert.equal(d.body.error.channel_code, 'lost_card');
  assert.equal(new URLSearchParams(s.calls.at(-1)!.body).get('confirmation_token'), 'ctoken_1');

  next = pi({ status: 'requires_action', next_action: { type: 'use_stripe_sdk' } });
  assert.deepEqual((await s.pay('pm_x', {}, 'stripe')).next_action, { type: 'sdk', client_secret: 'cs' });
  assert.ok(!JSON.stringify((await s.get('/v1/events?limit=1')).body).includes('client_secret'));

  // WeChat Pay needs this option, and answers with a QR code.
  assert.equal(sent.get('payment_method_options[wechat_pay][client]'), 'web');
  next = pi({ status: 'requires_action', next_action: { type: 'wechat_pay_display_qr_code', wechat_pay_display_qr_code: { hosted_instructions_url: 'https://qr' } } });
  assert.deepEqual((await s.pay('pm_x', {}, 'stripe')).next_action, { type: 'sdk', client_secret: 'cs', url: 'https://qr' });
  // Messages meant for developers do not reach the customer.
  next = pi({ status: 'requires_payment_method', last_payment_error: { type: 'invalid_request_error', code: 'payment_intent_authentication_failure', message: 'You can provide payment_method_data' } });
  assert.match((await s.post('/v1/payments', { amount: 1000, currency: 'USD', channel: 'stripe', payment_method: { token: 'pm_x' } })).body.error.message, /^Your bank could not confirm/);

  next = pi({ status: 'requires_capture', amount_received: 0 });
  const a = await s.pay('pm_x', { capture_method: 'manual' }, 'stripe');
  next = pi({ id: a.reference, amount_received: 400 });
  assert.equal((await s.post(`/v1/payments/${a.id}/capture`, { amount: 400 })).body.amount_captured, 400);
  next = { body: { id: `re_${rand()}`, object: 'refund', status: 'pending' } };
  const r = await s.post('/v1/refunds', { payment: a.id, reason: 'duplicate' });
  assert.equal(r.body.status, 'pending');
  const sentRefund = new URLSearchParams(s.calls.at(-1)!.body);
  assert.deepEqual([sentRefund.get('amount'), sentRefund.get('reason'), sentRefund.get('metadata[hover_refund]')], ['400', 'duplicate', r.body.id]);

  next = { status: 400, body: { error: { type: 'invalid_request_error', message: 'No such pm' } } };
  assert.equal((await s.post('/v1/payments', { amount: 1000, currency: 'USD', channel: 'stripe', payment_method: { token: 'pm_bad' } })).body.error.code, 'channel_rejected_request');
});

test('stripe: a refund that timed out stays reserved and is re-sent with the same key', async () => {
  let next: any = pi({});
  const s = await boot(STRIPE, () => next);
  const p = await s.pay('pm_x', {}, 'stripe');
  next = 'timeout';
  const r = (await s.post('/v1/refunds', { payment: p.id, amount: 700 })).body;
  assert.equal(r.status, 'pending');
  assert.equal((await s.post('/v1/refunds', { payment: p.id, amount: 400 })).status, 400);
  next = { body: { id: `re_${rand()}`, object: 'refund', status: 'succeeded' } };
  assert.equal((await s.post(`/v1/refunds/${r.id}/sync`)).body.status, 'succeeded');
  const keys = s.calls.filter((c) => c.url.pathname === '/v1/refunds').map((c) => c.headers.get('idempotency-key'));
  assert.deepEqual([...new Set(keys)], [r.id]);

  next = { status: 400, body: { error: { message: 'Insufficient balance' } } };
  assert.equal((await s.post('/v1/refunds', { payment: p.id })).status, 400);
  assert.equal((await s.get(`/v1/payments/${p.id}`)).body.amount_refunded, 700);
});

test('stripe: a capture that timed out blocks a second one until sync', async () => {
  let next: any = pi({ status: 'requires_capture' });
  const s = await boot(STRIPE, () => next);
  const p = await s.pay('pm_x', { capture_method: 'manual' }, 'stripe');
  next = 'timeout';
  assert.equal((await s.post(`/v1/payments/${p.id}/capture`)).body.error.code, 'outcome_unknown');
  assert.equal((await s.post(`/v1/payments/${p.id}/void`)).body.error.code, 'operation_in_progress');
  next = pi({ id: p.reference });
  const done = (await s.post(`/v1/payments/${p.id}/sync`)).body;
  assert.deepEqual([done.status, done.amount_captured], ['succeeded', 1000]);
});

test('stripe: webhooks', async () => {
  let next: any = pi({ status: 'processing' });
  const s = await boot(STRIPE, () => next);
  const p = await s.pay('pm_x', {}, 'stripe');
  const send = (type: string, object: object, { t = Math.floor(Date.now() / 1000), secret = 'whsec_x' } = {}) => {
    const body = JSON.stringify({ type, data: { object } });
    const sig = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
    return s.post('/webhooks/test/stripe', body, { 'stripe-signature': `t=${t},v1=${'0'.repeat(64)},v1=${sig}` });
  };
  next = pi({ id: p.reference });
  const good = { id: p.reference, object: 'payment_intent', metadata: {} };
  assert.equal((await send('payment_intent.succeeded', good, { secret: 'no' })).status, 400);
  assert.equal((await send('payment_intent.succeeded', good, { t: 1 })).status, 400);
  assert.equal((await send('payment_intent.succeeded', good)).status, 200);
  assert.equal((await s.get(`/v1/payments/${p.id}`)).body.status, 'succeeded');
  await send('refund.created', { id: `re_${rand()}`, object: 'refund', payment_intent: p.reference, amount: 250, currency: 'usd', status: 'succeeded', metadata: {} });
  assert.equal((await s.get(`/v1/payments/${p.id}`)).body.amount_refunded, 250);
  const dp = { id: `dp_${rand()}`, object: 'dispute', payment_intent: p.reference, amount: 1000, currency: 'usd', reason: 'fraudulent', evidence_details: { due_by: 99 } };
  await send('charge.dispute.created', { ...dp, status: 'needs_response' });
  await send('charge.dispute.closed', { ...dp, status: 'lost' });
  const d = (await s.get(`/v1/disputes?payment=${p.id}`)).body.data;
  assert.deepEqual([d.length, d[0].status, d[0].evidence_due_by], [1, 'lost', 99]);
  assert.equal((await send('customer.created', { id: 'cus', object: 'customer' })).status, 200);
});

test('yuno: request shape, transactions, webhooks', async () => {
  const yid = crypto.randomUUID();
  const amount = { currency: 'USD', value: 10 };
  const auth = { id: 'tx_auth', type: 'AUTHORIZE', status: 'SUCCEEDED', amount: 10 };
  let answer: any = { body: { id: yid, status: 'PENDING', sub_status: 'AUTHORIZED', amount, transactions: auth } };
  let stored: any = { body: { id: yid, status: 'PENDING', sub_status: 'AUTHORIZED', amount, transactions: [auth] } };
  const s = await boot(YUNO, (c) => (c.method === 'GET' ? stored : answer));

  assert.equal((await s.post('/v1/payments', { amount: 1000, currency: 'USD', channel: 'yuno', payment_method: { token: 't', session: 'cs' } })).body.error.param, 'country');
  const p = (await s.post('/v1/payments', { amount: 1000, currency: 'USD', country: 'US', capture_method: 'manual', channel: 'yuno', payment_method: { token: 'ott', session: 'cs' } })).body;
  assert.equal(p.status, 'authorized');
  const c = s.calls[0]!;
  const sent = JSON.parse(c.body);
  assert.equal(c.url.href, 'https://api-sandbox.y.uno/v1/payments');
  assert.match(c.headers.get('x-idempotency-key')!, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual([sent.amount, sent.merchant_order_id, sent.checkout.session, sent.payment_method.detail.card.capture], [amount, p.id, 'cs', false]);

  const cap = { id: 'tx_cap', type: 'CAPTURE', status: 'SUCCEEDED', amount: 10 };
  answer = { body: { id: yid, status: 'SUCCEEDED', sub_status: 'CAPTURED', amount, transactions: cap } };
  assert.equal((await s.post(`/v1/payments/${p.id}/capture`)).body.status, 'succeeded');
  assert.match(s.calls.at(-1)!.url.pathname, /tx_auth\/capture$/);

  stored = { body: { id: yid, status: 'SUCCEEDED', sub_status: 'CAPTURED', amount, transactions: [auth, cap] } };
  const rtx = `tx_${rand()}`;
  answer = { body: { id: yid, status: 'SUCCEEDED', sub_status: 'PARTIALLY_REFUNDED', amount, transactions: { id: rtx, type: 'REFUND', status: 'PENDING' } } };
  const r = (await s.post('/v1/refunds', { payment: p.id, amount: 250 })).body;
  assert.equal(r.status, 'pending');
  assert.match(s.calls.at(-1)!.url.pathname, /tx_cap\/refund$/);
  assert.equal(JSON.parse(s.calls.at(-1)!.body).amount.value, 2.5);

  const send = (transactions: object, secret = 'ysec') => {
    const body = JSON.stringify({ type: 'payment', type_event: 'payment.x', data: { payment: { id: yid, amount, transactions } } });
    return s.post('/webhooks/test/yuno', body, { 'x-hmac-signature': createHmac('sha256', secret).update(body).digest('base64') });
  };
  assert.equal((await send({}, 'no')).status, 400);
  await send({ id: rtx, type: 'REFUND', status: 'SUCCEEDED', amount: 2.5, merchant_reference: r.id });
  assert.equal((await s.get(`/v1/refunds/${r.id}`)).body.status, 'succeeded');
  const cb = { id: `tx_${rand()}`, type: 'CHARGEBACK', amount: 7.5, reason: 'REQUESTED_BY_CUSTOMER' };
  await send({ ...cb, status: 'CREATED' });
  const d = (await s.get(`/v1/disputes?payment=${p.id}`)).body.data[0];
  assert.deepEqual([d.amount, d.status], [750, 'needs_response']);
  const pdf = Buffer.from('%PDF-1.4 x').toString('base64');
  assert.equal((await s.post(`/v1/disputes/${d.id}/evidence`, { text: 'x', submit: true })).body.error.channel_code, 'text_not_supported');
  assert.equal((await s.post(`/v1/disputes/${d.id}/evidence`, { files: [{ name: 'r.pdf', category: 'receipt', content: pdf }], submit: true })).body.status, 'under_review');
  assert.equal((await s.post(`/v1/disputes/${d.id}/accept`)).status, 400);
});

test('apple pay: the acquirer charges, and owns what comes after', async () => {
  let next: any = pi({});
  const s = await boot({ ...STRIPE, ...APPLE }, (c) => (c.url.pathname === '/v1/tokens' ? { body: { id: 'tok_1' } } : next));
  const token = { paymentData: { data: 'enc' }, paymentMethod: { displayName: 'Visa 1111', network: 'Visa' }, transactionIdentifier: 'T1' };
  const p = (await s.post('/v1/payments', { amount: 1000, currency: 'USD', channel: 'apple_pay', payment_method: { token } })).body;
  assert.deepEqual([p.status, p.channel, p.processor], ['succeeded', 'apple_pay', 'stripe']);
  assert.equal(new URLSearchParams(s.calls[0]!.body).get('pk_token'), '{"data":"enc"}');
  assert.equal(new URLSearchParams(s.calls[1]!.body).get('payment_method_data[card][token]'), 'tok_1');
  next = { body: { id: `re_${rand()}`, status: 'succeeded' } };
  assert.equal((await s.post('/v1/refunds', { payment: p.id })).body.processor, 'stripe');
  assert.equal((await s.post('/v1/payments', { amount: 1, currency: 'USD', channel: 'apple_pay', payment_method: { token: 'text' } })).status, 400);
});

test('verify: passes on a healthy sandbox, reports a broken one, never charges in live', async () => {
  const s = await boot(STRIPE, () => ({ status: 401, body: {} }));
  const good = (await s.post('/v1/channels/simulator/verify')).body;
  assert.ok(good.ok && good.steps.every((x: any) => x.status === 'passed'), JSON.stringify(good));
  const bad = (await s.post('/v1/channels/stripe/verify')).body;
  assert.equal(bad.ok, false);
  assert.deepEqual([...new Set(bad.steps.slice(1).map((x: any) => x.status))], ['skipped']);

  const p = (await s.post('/v1/payments', { amount: 700, currency: 'USD', metadata: { internal: 'x' } })).body;
  const as = { authorization: `Bearer ${p.client_secret}` };
  const seen = await s.post(`/checkout/${p.id}/confirm`, { channel: 'stripe', payment_method: { token: 'pm_x' } }, as);
  assert.equal(seen.status, 502);
  assert.ok(!/credentials|internal/.test(JSON.stringify([seen.body, (await s.get(`/checkout/${p.id}`, as)).body])), 'customers do not see our trouble');

  const live = new Registry({ STRIPE_LIVE_SECRET_KEY: 'sk_live_x', STRIPE_LIVE_PUBLISHABLE_KEY: 'pk_live_x' }, ['live']);
  const api = fakeApi(() => ({ body: { data: [] } }));
  cleanup.push(api.restore);
  assert.equal((await verifyChannel(live, 'stripe', 'live')).ok, true);
  assert.deepEqual(api.calls.map((c) => c.method), ['GET']);
});

test('airwallex: capture later, and a repeated request is not a failure', async () => {
  let session: any;
  const s = await boot({ AIRWALLEX_TEST_CLIENT_ID: 'a', AIRWALLEX_TEST_API_KEY: 'b' }, (c) => {
    const p = c.url.pathname;
    if (p.endsWith('/login')) return { body: { token: 't' } };
    if (p.endsWith('/account')) return { body: { id: 'acct_1' } };
    const body = c.body ? JSON.parse(c.body) : {};
    // The first answer got lost; the retry is told that the session exists.
    if (p.endsWith('/checkout_sessions/create')) return ((session = body), { status: 400, body: { code: 'duplicate_request_id', message: 'x', details: { id: 'bco_1' } } });
    if (p.endsWith('/bco_1')) return { body: { id: 'bco_1', status: session.paid ? 'COMPLETED' : 'ACTIVE', url: 'https://x.test/', payment_intent_id: 'int_1' } };
    const intent = { id: 'int_1', currency: 'USD' };
    if (p.endsWith('/capture')) return { body: { ...intent, status: 'SUCCEEDED', captured_amount: body.amount } };
    return { body: { ...intent, status: 'REQUIRES_CAPTURE', captured_amount: 0 } };
  });
  const p = (await s.post('/v1/payments', { amount: 4200, currency: 'USD', capture_method: 'manual', channel: 'airwallex' })).body;
  assert.equal(p.status, 'requires_action', JSON.stringify(p));
  assert.equal(session.payment_options.auto_capture, false);
  assert.deepEqual([session.account_id, session.line_items[0].price.unit_amount, session.payment_intent_data.merchant_order_id], ['acct_1', 42, `${p.id}:1`]);
  session.paid = true;
  const held = (await s.post(`/v1/payments/${p.id}/sync`)).body;
  assert.deepEqual([held.status, held.amount_captured, held.reference], ['authorized', 0, 'int_1']);
  const done = (await s.post(`/v1/payments/${p.id}/capture`, { amount: 3000 })).body;
  assert.deepEqual([done.status, done.amount_captured], ['succeeded', 3000]);
});

test('klarna: capture later, void, and what its three kinds of 403 mean', async () => {
  let mode = '';
  let paid = false;
  const o = { order_id: 'ord', status: 'AUTHORIZED', fraud_status: 'ACCEPTED', captured_amount: 0, remaining_authorized_amount: 4200 };
  const seen: string[] = [];
  let deny: string | undefined;
  const s = await boot({ KLARNA_TEST_USERNAME: 'a', KLARNA_TEST_PASSWORD: 'b' }, (c) => {
    const p = c.url.pathname;
    const body = c.body ? JSON.parse(c.body) : {};
    if (c.method !== 'GET') seen.push(`${c.method} ${p}`);
    if (deny && c.method === 'POST') return { status: 403, body: { error_code: deny, error_messages: [''] } };
    if (p === '/payments/v1/sessions') return { body: { session_id: 'kp' } };
    if (p === '/hpp/v1/sessions') return ((mode = body.options.place_order_mode), (paid = false), { status: 201, body: { session_id: 'page', redirect_url: 'https://pay.test/x' } });
    if (p === '/hpp/v1/sessions/page') return { body: { status: paid ? 'COMPLETED' : 'WAITING', order_id: paid ? 'ord' : undefined, redirect_url: 'https://pay.test/x' } };
    if (p === '/ordermanagement/v1/orders/ord') return { body: o };
    if (p.endsWith('/captures')) return Object.assign(o, { status: 'PART_CAPTURED', captured_amount: body.captured_amount, remaining_authorized_amount: 4200 - body.captured_amount }), { status: 201, body: null };
    if (/\/(cancel|release-remaining-authorization|refunds)$/.test(p)) return { status: 201, body: null };
    return { status: 404, body: {} };
  });
  const authorize = async () => {
    const p = (await s.post('/v1/payments', { amount: 4200, currency: 'USD', country: 'US', capture_method: 'manual', channel: 'klarna' })).body;
    assert.deepEqual([p.status, mode], ['requires_action', 'PLACE_ORDER'], JSON.stringify(p));
    paid = true;
    const held = (await s.post(`/v1/payments/${p.id}/sync`)).body;
    assert.deepEqual([held.status, held.amount_captured, held.reference], ['authorized', 0, 'ord']);
    return p.id as string;
  };
  const a = await authorize();
  assert.equal((await s.post(`/v1/payments/${a}/void`)).body.status, 'canceled');
  assert.equal(seen.at(-1), 'POST /ordermanagement/v1/orders/ord/cancel');

  const b = await authorize();
  const done = (await s.post(`/v1/payments/${b}/capture`, { amount: 3000 })).body;
  assert.deepEqual([done.status, done.amount_captured], ['succeeded', 3000]);
  assert.equal(seen.at(-1), 'POST /ordermanagement/v1/orders/ord/release-remaining-authorization');
  assert.equal((await s.post(`/v1/payments/${b}/sync`)).body.amount_captured, 3000);

  // Klarna will not refund: the amount is free again and nothing was paid back.
  deny = 'REFUND_NOT_ALLOWED';
  const refused = await s.post('/v1/refunds', { payment: b, amount: 1000 });
  assert.match(JSON.stringify(refused.body), /REFUND_NOT_ALLOWED/);
  assert.equal((await s.get(`/v1/payments/${b}`)).body.amount_refunded, 0);
  deny = undefined;
  assert.equal((await s.post('/v1/refunds', { payment: b, amount: 3000 })).body.status, 'succeeded');

  deny = 'INVALID_OPERATION';
  const off = await s.post('/v1/payments', { amount: 4200, currency: 'USD', country: 'US', channel: 'klarna' });
  assert.match(JSON.stringify(off.body), /login works, but the account may not take payments/);
});
