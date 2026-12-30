import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Insights } from '../src/core/insights.ts';
import { airwallex } from '../src/channels/airwallex.ts';
import { paystack } from '../src/channels/paystack.ts';
import { fakeApi, start, whole } from './helpers.ts';

/** Found by using the platform with real sandbox accounts, as a shopper and as a merchant. */
const memory = { DATABASE_URL: ':memory:' };
const offered = async (s: any, more: object) => {
  const p = (await s.post('/v1/payments', { amount: 4200, currency: 'EUR', country: 'DE', ...more })).body;
  return (await s.get(`/checkout/${p.id}`, { authorization: `Bearer ${p.client_secret}` })).body.channels.map((c: any) => c.id);
};

describe('a channel that refuses our account', () => {
  test('leaves the checkout after one refusal, but not if it is the only one, and comes back once it works', async () => {
    let fixed = false;
    const api = fakeApi((c) => (fixed ? { body: { session_id: 'ses', redirect_url: 'https://pay.klarna.com/x', status: 'WAITING' } } : { status: 403, body: { error_code: 'INVALID_OPERATION', error_messages: [''] } }));
    const s = await start({ ...memory, KLARNA_TEST_USERNAME: 'u', KLARNA_TEST_PASSWORD: 'p' });
    try {
      assert.ok((await offered(s, {})).includes('klarna'));
      assert.equal((await s.post('/v1/payments', { amount: 4200, currency: 'EUR', country: 'DE', channel: 'klarna' })).status, 502);
      assert.deepEqual(await offered(s, {}), ['simulator']);
      assert.deepEqual(await offered(s, { channels: ['klarna'] }), ['klarna'], 'trying beats an empty page');
      const klarna = async () => (await s.get('/v1/channels')).body.data.find((c: any) => c.id === 'klarna');
      assert.equal((await klarna()).state.health, 'refused');
      s.service.works('test', 'klarna');
      assert.equal((await klarna()).state.health, 'working');
      fixed = true;
      assert.equal((await s.post('/v1/payments', { amount: 4200, currency: 'EUR', country: 'DE', channel: 'klarna' })).body.status, 'requires_action');
      assert.ok((await offered(s, {})).includes('klarna'));
    } finally {
      api.restore();
      await s.stop();
    }
  });
});

test('PayPal is not offered in a currency it refuses', async () => {
  const s = await start({ ...memory, PAYPAL_TEST_CLIENT_ID: 'x', PAYPAL_TEST_CLIENT_SECRET: 'x' });
  try {
    assert.ok((await offered(s, { currency: 'USD' })).includes('paypal'));
    for (const currency of ['NGN', 'CNY', 'XOF']) assert.ok(!(await offered(s, { currency })).includes('paypal'), currency);
  } finally {
    await s.stop();
  }
});

test('Square finds its only location, and asks when there are several', async () => {
  let locations = [{ id: 'L1', name: 'Tokyo', status: 'ACTIVE', currency: 'JPY' }, { id: 'L0', name: 'Old', status: 'INACTIVE', currency: 'JPY' }];
  const api = fakeApi((c) => {
    if (c.url.pathname === '/v2/locations') return { body: { locations } };
    if (c.url.pathname === '/v2/locations/L1') return { body: { location: locations[0] } };
    return { body: { payment: { id: 'sq1', status: 'COMPLETED', total_money: { amount: 1000, currency: 'JPY' }, card_details: { card: { card_brand: 'AMERICAN_EXPRESS', card_type: 'CREDIT', last_4: '0005' } } } } };
  });
  try {
    const one = await start({ ...memory, SQUARE_TEST_ACCESS_TOKEN: 'x' });
    const p = await one.pay('cnon:x', { currency: 'JPY' }, 'square');
    assert.equal(p.status, 'succeeded');
    assert.deepEqual(p.card, { network: 'amex', funding: 'credit', last4: '0005' });
    assert.equal(JSON.parse(api.calls.find((c) => c.url.pathname === '/v2/payments')!.body).location_id, 'L1');
    await one.stop();
    locations = locations.map((l) => ({ ...l, status: 'ACTIVE' }));
    const two = await start({ ...memory, SQUARE_TEST_ACCESS_TOKEN: 'x' });
    const { error } = await two.pay('cnon:x', { currency: 'JPY' }, 'square');
    assert.match(error.message, /SQUARE_TEST_LOCATION_ID.*L1 \(Tokyo\), L0 \(Old\)/);
    await two.stop();
  } finally {
    api.restore();
  }
});

test('the card is known however the channel spells it', async () => {
  const api = fakeApi((c) => (c.url.host.includes('checkout.com')
    ? { body: { id: 'pay_x', status: 'Captured', amount: 1000, currency: 'USD', balances: { total_captured: 1000 }, source: { scheme: 'American Express', card_type: 'CREDIT', card_category: 'CONSUMER', issuer_country: 'ES', last4: '4564' } } }
    : c.url.pathname.includes('login') ? { body: { token: 't' } }
    : c.url.host.includes('airwallex') ? { body: { id: 'int_1', status: 'SUCCEEDED', captured_amount: 10, currency: 'USD', latest_payment_attempt: { payment_method: { card: { brand: 'visa', card_type: 'DEBIT', is_commercial: true, issuer_country_code: 'US', last4: '0008' } } } } }
    : { body: { data: { status: 'success', amount: 420000, currency: 'XOF', authorization: { channel: 'card', brand: 'visa', country_code: 'CI', last4: '4081' } } } }));
  const s = await start({ ...memory, CHECKOUT_COM_TEST_SECRET_KEY: 'sk_sbox_x', CHECKOUT_COM_TEST_PROCESSING_CHANNEL_ID: 'pc_x' });
  try {
    assert.equal((await s.pay('tok_x', { country: 'US' }, 'checkout_com')).card.network, 'amex');
    const ctx = { mode: 'test' as const, webhookUrl: '', resolve: () => undefined };
    assert.deepEqual((await airwallex.create({ client_id: 'x', api_key: 'x' }, ctx).retrieve!('int_1'))!.card, { network: 'visa', funding: 'DEBIT', category: 'commercial', issuer_country: 'US', last4: '0008' });
    const paid = (await paystack.create({ secret_key: 'sk_test_x' }, ctx).retrieve!('r'))!;
    assert.deepEqual([paid.captured, paid.card], [4200, { network: 'visa', issuer_country: 'CI', last4: '4081' }]);
  } finally {
    api.restore();
    await s.stop();
  }
});

test('a token in hand is used before a page elsewhere, unless a rule names the order', async () => {
  const api = fakeApi(() => ({ body: { id: 'tr_1', status: 'open', _links: { checkout: { href: 'https://www.mollie.com/x' } } } }));
  const s = await start({ ...memory, MOLLIE_TEST_API_KEY: 'test_a' });
  const body = { amount: 1000, currency: 'EUR', channel: 'auto', payment_methods: { simulator: { token: 'sim_success' } } };
  try {
    await s.put('/v1/routing', { explore: 0, costs: { simulator: { percent: 50 } } }); // the page is the better deal
    assert.equal((await s.post('/v1/payments', body)).body.channel, 'simulator');
    await s.put('/v1/routing', { default: { route: ['mollie', 'simulator'] } });
    assert.equal((await s.post('/v1/payments', body)).body.channel, 'mollie');
  } finally {
    api.restore();
    await s.stop();
  }
});

test('a country or email that cannot be real is refused at once', async () => {
  const s = await start(memory);
  try {
    for (const [more, param] of [[{ country: 'ZZ' }, 'country'], [{ country: 'UK' }, 'country'], [{ customer: { email: 'nope' } }, 'customer.email']] as const) {
      const r = await s.post('/v1/payments', { amount: 1000, currency: 'USD', ...more });
      assert.deepEqual([r.status, r.body.error.param], [400, param]);
    }
    assert.equal((await s.post('/v1/payments', { amount: 1000, currency: 'USD', country: 'gb', customer: { email: 'a.b+c@mail.example.co.uk' } })).body.country, 'GB');
  } finally {
    await s.stop();
  }
});

test('the dashboard: the chart agrees with the approval rate; payments are found by date and by part of a name', async () => {
  const s = await start();
  const tag = `Tag${Date.now()}`;
  try {
    const insights = new Insights(s.service);
    const before = await insights.overview('test', 1);
    const sum = (o: typeof before) => o.daily.reduce((n, d) => ({ approved: n.approved + d.approved, total: n.total + d.total }), { approved: 0, total: 0 });
    await s.pay('sim_success', { description: `${tag} 100% oak`, order_id: `${tag}-A` });
    await s.pay('sim_decline', { description: tag });
    await s.pay('sim_success', { capture_method: 'manual' }).then((p: any) => s.post(`/v1/payments/${p.id}/void`)); // approved, whatever came after
    await s.pay('sim_3ds'); // still at the bank: not refused
    const after = await insights.overview('test', 1);
    assert.deepEqual([sum(after).approved - sum(before).approved, sum(after).total - sum(before).total], [2, 3]);
    assert.deepEqual([after.approval.approved - before.approval.approved, after.approval.payments - before.approval.payments], [2, 3]);

    const found = async (q: object) => (await insights.payments('test', { search: tag.toLowerCase(), ...q })).data.length;
    const t = Math.floor(Date.now() / 1000);
    assert.deepEqual([await found({}), await found({ from: t - 60, to: t + 60 }), await found({ from: t + 60 }), await found({ to: t - 60 })], [2, 2, 0, 0]);
    assert.equal((await insights.payments('test', { search: `${tag} 100% o` })).data.length, 1);
    assert.equal((await insights.payments('test', { search: `${tag}%100` })).data.length, 0, '% is a character, not a wildcard');
    assert.equal(((await whole(insights.csv('test', { search: tag, from: t + 60 })))).trim().split('\r\n').length, 1);
  } finally {
    await s.stop();
  }
});

test('the channel list names the settings, never their values', async () => {
  const s = await start({ ...memory, MOLLIE_TEST_API_KEY: 'test_very_secret' });
  try {
    const r = await s.get('/v1/channels');
    assert.deepEqual(r.body.data.find((c: any) => c.id === 'mollie').config.map((f: any) => [f.name, f.required]), [['MOLLIE_TEST_API_KEY', true]]);
    assert.ok(!JSON.stringify(r.body).includes('test_very_secret'));
  } finally {
    await s.stop();
  }
});
