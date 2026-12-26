import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { FIELDS } from '../src/core/fields.ts';
import { parseRuleset, plan, type Facts } from '../src/core/routing.ts';
import { openDb } from '../src/db.ts';
import { KEY, start } from './helpers.ts';

const PASSWORD = 'dashboard-password-1';
const known = ['a', 'b'];
const facts: Facts = { id: 'pay_1', amount: 5000, currency: 'USD', country: 'US', capture_method: 'automatic', metadata: {} };
const decide = (when: object, f: Partial<Facts>) =>
  plan(parseRuleset({ rules: [{ name: 'r', when, route: ['b'] }], default: { route: ['a'] } }, known), { ...facts, ...f }, { channels: known, unfit: () => null, tallies: [], unhealthy: new Set(), failed: new Set() });

test('every field decides: it matches its value, not another one, and not when unknown', () => {
  const cases: Record<string, [when: unknown, yes: Partial<Facts>, no: Partial<Facts>]> = {
    currency: [['eur'], { currency: 'EUR' }, { currency: 'USD' }],
    country: [['br'], { country: 'BR' }, { country: 'US' }],
    shipping_country: [['DE', 'FR'], { shipping_country: 'FR' }, { shipping_country: 'US' }],
    issuer_country: [['GB'], { issuer_country: 'GB' }, { issuer_country: 'US' }],
    card_network: [['Amex'], { card_network: 'amex' }, { card_network: 'visa' }],
    card_funding: [['debit', 'prepaid'], { card_funding: 'prepaid' }, { card_funding: 'credit' }],
    card_category: [['commercial'], { card_category: 'commercial' }, { card_category: 'consumer' }],
    payment_method_type: [['apple_pay'], { payment_method_type: 'apple_pay' }, { payment_method_type: 'card' }],
    initiator: [['merchant'], { initiator: 'merchant' }, { initiator: 'customer' }],
    capture_method: [['manual'], { capture_method: 'manual' }, { capture_method: 'automatic' }],
    item_id: [['i1'], { line_items: [{ id: 'i0' }, { id: 'i1' }] }, { line_items: [{ sku: 'i1' }] }],
    item_sku: [['s1'], { line_items: [{ sku: 's1' }] }, { line_items: [] }],
    item_category: [['gift_cards'], { line_items: [{ category: 'plants' }, { category: 'gift_cards' }] }, { line_items: [{ category: 'plants' }] }],
    three_ds_status: [['authenticated'], { three_ds_status: 'authenticated' }, { three_ds_status: 'failed' }],
    risk_score: [{ gte: 70 }, { risk_score: 70 }, { risk_score: 69.9 }],
  };
  assert.deepEqual(Object.keys(cases).sort(), FIELDS.map((f) => f.id).filter((id) => id !== 'amount').sort(), 'a field without a test');
  for (const [field, [want, yes, no]] of Object.entries(cases)) {
    assert.equal(decide({ [field]: want }, yes).rule, 'r', `${field} should match`);
    assert.equal(decide({ [field]: want }, no).rule, 'default', `${field} should not match`);
    if (FIELDS.find((f) => f.id === field)!.sent) assert.equal(decide({ [field]: want }, {}).rule, 'default', `${field} is unknown`);
  }
  // A payment nobody marked was started by the customer.
  assert.equal(decide({ initiator: ['customer'] }, {}).rule, 'r');
  assert.deepEqual(decide({ currency: ['USD'], card_network: ['amex'] }, {}).passed, [{ rule: 'r', field: 'card_network', value: null }]);
  assert.deepEqual(decide({ risk_score: { lt: 5 } }, { risk_score: 9 }).passed, [{ rule: 'r', field: 'risk_score', value: '9' }]);
});

test('rules that could never match are refused', () => {
  for (const when of [{ country: ['UK'] }, { issuer_country: ['ZZ'] }, { currency: ['ABC'] }, { card_network: ['vissa'] }, { card_brand: ['visa'] }, { risk_score: { gte: 9, lt: 9 } }, { risk_score: {} }, { amount: { gte: 1 } }, { item_sku: [] }])
    assert.throws(() => decide(when, {}), (e: any) => e.status === 400, JSON.stringify(when));
  assert.throws(() => decide({ country: ['UK'] }, {}), /The United Kingdom is GB/);
});

test('a rule that is off is kept but skipped', () => {
  const r = parseRuleset({ rules: [{ name: 'off', active: false, route: ['b'] }], default: { route: ['a'] } }, known);
  assert.equal(r.rules[0]!.active, false);
  assert.equal(plan(r, facts, { channels: known, unfit: () => null, tallies: [], unhealthy: new Set(), failed: new Set() }).rule, 'default');
});

const keys = { MOLLIE_TEST_API_KEY: 'test_a', TEST_DASHBOARD_PASSWORD: PASSWORD };
const wipe = (s: Awaited<ReturnType<typeof start>>) => s.db.run('DELETE FROM settings');

test('routing_data: stored, added at confirm, strict, and hidden from the customer', async () => {
  const s = await start(keys);
  try {
    await wipe(s);
    await s.put('/v1/routing', { rules: [{ name: 'amex', when: { card_network: ['amex'] }, route: ['simulator'] }], default: { route: ['mollie'] } });
    const p = (await s.post('/v1/payments', { amount: 1000, currency: 'USD', country: 'US', routing_data: { risk_score: 12, line_items: [{ sku: 'tree-1', category: 'plants' }] } })).body;
    assert.deepEqual(p.routing_data, { risk_score: 12, line_items: [{ sku: 'tree-1', category: 'plants' }] });
    assert.equal((await s.get(`/v1/payments/${p.id}/route`)).body.rule, 'default');
    const seen = JSON.stringify((await s.get(`/checkout/${p.id}`, { authorization: `Bearer ${p.client_secret}` })).body);
    assert.ok(seen.includes(p.id) && !seen.includes('risk_score') && !seen.includes('tree-1'));

    const paid = (await s.post(`/v1/payments/${p.id}/confirm`, { payment_methods: { simulator: { token: 'sim_success' } }, routing_data: { card_network: 'AMEX' } })).body;
    assert.deepEqual([paid.status, paid.channel, paid.routing_data.card_network, paid.routing_data.risk_score], ['succeeded', 'simulator', 'amex', 12]);
    assert.equal((await s.get(`/v1/payments/${p.id}/attempts`)).body.data[0].rule, 'amex');
    // Too late to change what the decision was based on.
    assert.equal((await s.post(`/v1/payments/${p.id}/confirm`, { routing_data: { card_network: 'visa' } })).status, 400);
    assert.equal((await s.get(`/v1/payments/${p.id}`)).body.routing_data.card_network, 'amex');

    for (const bad of [{ card_brand: 'visa' }, { card_network: 'vissa' }, { risk_score: 101 }, { risk_score: '5' }, { issuer_country: 'UK' }, { line_items: [{ price: '1' }] }, { line_items: {} }, []])
      assert.equal((await s.post('/v1/payments', { amount: 1000, currency: 'USD', routing_data: bad })).status, 400, JSON.stringify(bad));
  } finally {
    await wipe(s);
    await s.stop();
  }
});

test('channel limits hold for rules, for a channel named directly and at checkout, but not for refunds', async () => {
  const s = await start(keys);
  try {
    await wipe(s);
    const make = async (more = {}) => (await s.post('/v1/payments', { amount: 1000, currency: 'USD', country: 'US', ...more })).body;
    const offered = async (p: any) => (await s.get(`/checkout/${p.id}`, { authorization: `Bearer ${p.client_secret}` })).body.channels.map((c: any) => c.id);
    const old = await s.pay('sim_success');
    assert.deepEqual(await offered(await make()), ['mollie', 'simulator']);

    const set = await s.put('/v1/channels/simulator', { currencies: ['eur', 'USD', 'EUR'], countries: ['de'] });
    assert.deepEqual([set.status, set.body.active, set.body.currencies, set.body.countries], [200, true, ['EUR', 'USD'], ['DE']]);
    assert.deepEqual(await offered(await make()), ['mollie']);
    assert.ok((await offered(await make({ country: 'DE' }))).includes('simulator'));
    assert.ok(!(await offered(await make({ country: 'DE', currency: 'GBP' }))).includes('simulator'));
    const direct = await s.post('/v1/payments', { amount: 1000, currency: 'USD', country: 'US', channel: 'simulator', payment_method: { token: 'sim_success' } });
    assert.deepEqual([direct.status, direct.body.error.message], [400, 'Channel "simulator" is not set up to take payments from US']);
    const why = async (more = {}) => (await s.post('/v1/routing/simulate', { amount: 1000, currency: 'USD', ...more })).body.skipped.find((x: any) => x.channel === 'simulator')?.reason;
    assert.equal(await why(), 'needs country on the payment');
    assert.equal(await why({ country: 'DE', currency: 'GBP' }), 'is not set up to take GBP');

    // One field at a time leaves the others alone; null lifts a limit.
    assert.deepEqual((await s.put('/v1/channels/simulator', { active: false })).body.countries, ['DE']);
    assert.equal(await why({ country: 'DE' }), 'is switched off');
    assert.equal((await s.post('/v1/refunds', { payment: old.id })).body.status, 'succeeded');
    await s.put('/v1/channels/simulator', { active: true, currencies: null, countries: null });
    assert.equal(await why(), undefined);

    const shown = (await s.get('/v1/channels')).body.data;
    assert.deepEqual(shown.find((c: any) => c.id === 'simulator').settings, { active: true, currencies: null, countries: null });
    assert.equal(shown.find((c: any) => c.id === 'adyen').settings, null);
    for (const [path, body, status] of [['simulator', { countries: ['UK'] }, 400], ['simulator', { countries: [] }, 400], ['simulator', { active: 'no' }, 400], ['simulator', { country: ['US'] }, 400], ['mollie', { currencies: ['KWD'] }, 200], ['adyen', { active: false }, 404]] as const)
      assert.equal((await s.put(`/v1/channels/${path}`, body)).status, status, `${path} ${JSON.stringify(body)}`);

    // Two people save different channels at once: both changes stay.
    await Promise.all([s.put('/v1/channels/simulator', { countries: ['FR'] }), s.put('/v1/channels/mollie', { currencies: null, countries: ['NL'] })]);
    const both = await s.service.limits('test');
    assert.deepEqual([both.simulator!.countries, both.mollie!.countries], [['FR'], ['NL']]);
  } finally {
    await wipe(s);
    await s.stop();
  }
});

test('rules can be read, changed and sent back; a stale copy is refused; drafts can be tried', async () => {
  const s = await start(keys);
  try {
    await wipe(s);
    const first = (await s.get('/v1/routing')).body;
    const mine = await s.put('/v1/routing', { ...first, rules: [{ name: 'mine', route: ['mollie'] }] });
    assert.equal(mine.status, 200);
    assert.equal((await s.get('/v1/routing')).body.version, mine.body.version);
    const late = await s.put('/v1/routing', { ...first, rules: [] });
    assert.deepEqual([late.status, late.body.error.code], [409, 'conflict']);
    assert.equal((await s.put('/v1/routing', mine.body)).status, 200);

    const tried = (await s.post('/v1/routing/simulate', { amount: 1000, currency: 'USD', routing: { rules: [{ name: 'draft', route: ['simulator'] }] } })).body;
    assert.deepEqual([tried.rule, tried.options[0].channel], ['draft', 'simulator']);
    assert.equal((await s.get('/v1/routing')).body.rules[0].name, 'mine');
  } finally {
    await wipe(s);
    await s.stop();
  }
});

test('dashboard: its password opens routing and channels, and nothing that moves money', async () => {
  const s = await start(keys);
  const call = (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) => fetch(s.url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const ours = { 'x-hover-dashboard': '1' };
  try {
    await wipe(s);
    const page = await call('GET', '/dashboard');
    assert.match(page.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
    for (const f of ['dashboard.js', 'dashboard.css', 'schibsted-grotesk.woff2']) assert.equal((await call('GET', `/assets/${f}`)).status, 200);

    assert.equal((await call('POST', '/dashboard/login', ours, { password: 'wrong-password-000' })).status, 401);
    assert.equal((await call('POST', '/dashboard/login', ours, { password: KEY })).status, 401);
    assert.equal((await call('POST', '/dashboard/login', {}, { password: PASSWORD })).status, 401);
    const login = await call('POST', '/dashboard/login', ours, { password: PASSWORD });
    assert.equal(login.status, 200);
    const set = login.headers.get('set-cookie')!;
    assert.match(set, /HttpOnly; SameSite=Strict/);
    assert.ok(!set.includes(PASSWORD) && !set.includes(KEY));
    const cookie = set.split(';')[0]!;
    const signedIn = { ...ours, cookie };

    for (const path of ['/v1/routing', '/v1/routing/fields', '/v1/routing/stats', '/v1/channels']) assert.equal((await call('GET', path, signedIn)).status, 200, path);
    assert.equal((await call('PUT', '/v1/channels/mollie', signedIn, { active: false })).status, 200);
    for (const [m, path] of [['GET', '/v1/payments'], ['POST', '/v1/payments'], ['POST', '/v1/refunds'], ['GET', '/v1/events'], ['POST', '/v1/channels/simulator/verify']] as const)
      assert.equal((await call(m, path, signedIn, m === 'POST' ? {} : undefined)).status, 401, `${m} ${path}`);

    // Another site can make the browser send the cookie at most, not our header.
    assert.equal((await call('PUT', '/v1/channels/mollie', { cookie }, { active: true })).status, 401);
    const [mode, until, mac] = cookie.slice('hover_session='.length).split('.');
    for (const forged of [`${mode}.${Number(until) + 1000}.${mac}`, `live.${until}.${mac}`, `${mode}.1.${mac}`, `${mode}.${until}.x`, 'x', 'constructor.9999999999999.x'])
      assert.equal((await call('GET', '/v1/routing', { ...ours, cookie: `hover_session=${forged}` })).status, 401, forged);
    assert.match((await call('POST', '/dashboard/logout')).headers.get('set-cookie')!, /Max-Age=0/);
  } finally {
    await wipe(s);
    await s.stop();
  }
  const off = await start();
  assert.equal((await fetch(`${off.url}/dashboard`)).status, 404);
  await off.stop();
  assert.throws(() => loadConfig({ TEST_API_KEY: KEY, TEST_DASHBOARD_PASSWORD: 'short' }), /at least 16/);
  assert.throws(() => loadConfig({ TEST_API_KEY: KEY, TEST_DASHBOARD_PASSWORD: KEY }), /must differ/);
  assert.throws(() => loadConfig({ TEST_API_KEY: KEY, LIVE_DASHBOARD_PASSWORD: PASSWORD }), /LIVE_API_KEY is not/);
});

test('a database from before routing_data is brought up to date', async () => {
  const url = process.env.TEST_DATABASE_URL ?? `sqlite:/tmp/hover-old-${process.pid}.db`;
  const old = await openDb(url);
  await old.run('ALTER TABLE payments DROP COLUMN routing_data');
  await old.close();
  const s = await start({ DATABASE_URL: url });
  assert.equal((await s.pay('sim_success', { routing_data: { risk_score: 3 } })).routing_data.risk_score, 3);
  await s.stop();
  const { rm } = await import('node:fs/promises');
  if (url.startsWith('sqlite:')) for (const end of ['', '-wal', '-shm']) await rm(url.slice(7) + end, { force: true });
});
