import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { checkPolicies } from '../src/core/policies.ts';
import { money, readFile } from '../src/core/settlements.ts';
import { Staff } from '../src/core/staff.ts';
import { fakeApi, start } from './helpers.ts';

type Server = Awaited<ReturnType<typeof start>>;
const DUAL = 'sim_success.visa.credit.FR.1001';

describe('platform', () => {
  let s: Server;
  before(async () => {
    s = await start();
    await s.db.run('DELETE FROM settings');
  });
  after(async () => {
    await s.db.run('DELETE FROM settings');
    await s.stop();
  });
  const make = async (more = {}) => (await s.post('/v1/payments', { amount: 10_000, currency: 'EUR', country: 'FR', ...more })).body;
  const look = async (id: string) => (await s.get(`/v1/payments/${id}`)).body;

  // ------------------------------------------------------- cards

  test('card details are refused under any name, and never stored', async () => {
    for (const bad of [{ metadata: { card_number: '4242424242424242' } }, { payment_method: { token: 'x', cvc: '123' }, channel: 'simulator' }, { customer: { pan: '1' } }, { card: { CardNumber: '1' } }, { payment_method: { token: '4242 4242 4242 4242' }, channel: 'simulator' }]) {
      const r = await s.post('/v1/payments', { amount: 100, currency: 'EUR', ...bad });
      assert.deepEqual([r.status, /Never send card/.test(r.body.error.message)], [400, true], JSON.stringify(bad));
    }
    for (const t of ['payments', 'events', 'idempotency_keys']) assert.ok(!JSON.stringify(await s.db.all(`SELECT * FROM ${t}`)).includes('4242424242424242'), t);
  });

  test('dual-branded card: the brand the customer chose is used and remembered', async () => {
    const p = await s.pay(DUAL, { payment_method: { token: DUAL, network: 'cartes_bancaires' } });
    assert.deepEqual(p.card, { network: 'cartes_bancaires', funding: 'credit', category: 'consumer', issuer_country: 'FR', last4: '1001' });
    assert.equal((await s.pay(DUAL)).card.network, 'visa');
    assert.equal((await s.post('/v1/payments', { amount: 100, currency: 'EUR', channel: 'simulator', payment_method: { token: DUAL, network: 'vissa' } })).status, 400);
  });

  test('routing learns the card from the first try and uses it for the next', async () => {
    const p = await make({ routing_data: { card_funding: 'debit' } });
    await s.post(`/v1/payments/${p.id}/confirm`, { channel: 'simulator', payment_method: { token: 'sim_decline.visa.credit.FR.0002' } });
    const now = await look(p.id);
    assert.deepEqual([now.status, now.card.last4], ['requires_payment_method', '0002']);
    assert.deepEqual(now.routing_data, { card_network: 'visa', card_category: 'consumer', issuer_country: 'FR', card_funding: 'debit' }, 'what the merchant sent wins');
  });

  test('installments: off by default, within the limit, for cards that can', async () => {
    const card = { channel: 'simulator', payment_method: { token: DUAL } };
    const plain = await make();
    assert.deepEqual((await s.post(`/v1/payments/${plain.id}/installments`, card)).body.data, []);
    const parts = { channel: 'simulator', payment_method: { token: DUAL, installments: 3 } };
    assert.match((await s.post(`/v1/payments/${plain.id}/confirm`, parts)).body.error.message, /not switched on/);

    const p = await make({ max_installments: 6 });
    assert.deepEqual((await s.post(`/v1/payments/${p.id}/installments`, card)).body.data, [{ count: 3, total: 10_000, each: 3334 }, { count: 6, total: 10_000, each: 1667 }]);
    assert.deepEqual((await s.post(`/v1/payments/${p.id}/installments`, { channel: 'simulator', payment_method: { token: DUAL.replace('credit', 'debit') } })).body.data, []);
    assert.match((await s.post(`/v1/payments/${p.id}/confirm`, { channel: 'simulator', payment_method: { token: DUAL, installments: 12 } })).body.error.message, /up to 6 parts/);
    const paid = (await s.post(`/v1/payments/${p.id}/confirm`, parts)).body;
    assert.deepEqual([paid.status, paid.installments, paid.amount_captured], ['succeeded', 3, 10_000]);

    // A channel setting switches them on for every payment; the payment itself has the last word.
    await s.put('/v1/channels/simulator', { installments: 12 });
    const q = await make();
    const at = await s.get(`/checkout/${q.id}`, { authorization: `Bearer ${q.client_secret}` });
    assert.equal(at.body.channels.find((c: any) => c.id === 'simulator').max_installments, 12);
    assert.equal((await s.post(`/checkout/${q.id}/installments`, card, { authorization: `Bearer ${q.client_secret}` })).body.data.length, 3);
    assert.deepEqual((await s.post(`/v1/payments/${(await make({ max_installments: 1 })).id}/installments`, card)).body.data, []);
    for (const bad of [1, 49, 2.5, '3']) assert.equal((await s.put('/v1/channels/simulator', { installments: bad })).status, 400);
    await s.put('/v1/channels/simulator', { installments: null });
  });

  // ------------------------------------------------------- captures

  test('several partial captures, a refund in between, then the rest is released', async () => {
    const p = await s.pay('sim_success', { capture_method: 'manual' });
    assert.deepEqual([p.status, p.amount_captured, p.amount_capturable], ['authorized', 0, 1000]);
    const cap = (body: object) => s.post(`/v1/payments/${p.id}/capture`, body);
    assert.equal((await s.post('/v1/refunds', { payment: p.id })).status, 400, 'nothing to refund yet');
    let r = (await cap({ amount: 300, final: false })).body;
    assert.deepEqual([r.status, r.amount_captured, r.amount_capturable], ['authorized', 300, 700]);
    r = (await cap({ amount: 200, final: false })).body;
    assert.deepEqual([r.status, r.amount_captured, r.amount_capturable], ['authorized', 500, 500]);
    assert.match((await cap({ amount: 501 })).body.error.message, /Only 500 of the authorized 1000/);
    assert.equal((await s.post('/v1/refunds', { payment: p.id, amount: 400 })).body.status, 'succeeded');
    assert.match((await s.post('/v1/refunds', { payment: p.id, amount: 200 })).body.error.message, /Only 100/);
    r = (await s.post(`/v1/payments/${p.id}/void`)).body;
    assert.deepEqual([r.status, r.amount_captured, r.amount_refunded, r.amount_capturable], ['succeeded', 500, 400, 0]);
    assert.deepEqual((await s.get(`/v1/payments/${p.id}/captures`)).body.data.map((c: any) => c.amount), [300, 200]);
    assert.equal((await cap({ amount: 1 })).status, 400);
  });

  test('the last capture closes the payment, also when it is not called final', async () => {
    const p = await s.pay('sim_success', { capture_method: 'manual' });
    await s.post(`/v1/payments/${p.id}/capture`, { amount: 600, final: false });
    const r = (await s.post(`/v1/payments/${p.id}/capture`, { final: false })).body;
    assert.deepEqual([r.status, r.amount_captured], ['succeeded', 1000]);
    const q = await s.pay('sim_success', { capture_method: 'manual' });
    const one = (await s.post(`/v1/payments/${q.id}/capture`, { amount: 600 })).body;
    assert.deepEqual([one.status, one.amount_captured], ['succeeded', 600]);
    assert.deepEqual((await s.get(`/v1/payments/${(await s.pay('sim_success')).id}/captures`)).body.data.map((c: any) => c.amount), [1000], 'a direct charge is one capture');
  });

  test('simultaneous captures never take more than was authorized', async () => {
    const p = await s.pay('sim_success', { capture_method: 'manual' });
    const all = await Promise.all(Array.from({ length: 5 }, () => s.post(`/v1/payments/${p.id}/capture`, { amount: 400, final: false })));
    const now = await look(p.id);
    assert.equal(now.amount_captured, 400 * all.filter((r) => r.status === 200).length);
    assert.ok(now.amount_captured <= 1000);
  });

  // ------------------------------------------------------- logs

  test('a payment tells its whole story: calls with their time, switching, evidence and who did it', async () => {
    const staff = new Staff(s.db);
    const sign = async (money: boolean) => {
      const email = `m${money}-${Date.now()}@x.test`;
      const { token } = await staff.grant({ email, role: 'viewer', money });
      const head = { 'x-hover-dashboard': 'test', authorization: '' };
      const res = await fetch(`${s.url}/dashboard/invite`, { method: 'POST', headers: head, body: JSON.stringify({ token, password: 'olive tree by the window' }) });
      const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
      return { email, call: async (method: string, path: string, body?: object, more = {}) => {
        const r = await fetch(s.url + path, { method, headers: { 'x-hover-dashboard': 'test', cookie, ...more }, body: body && JSON.stringify(body) });
        return { status: r.status, body: (await r.json()) as any };
      } };
    };
    const [clerk, viewer] = [await sign(true), await sign(false)];

    const p = await s.pay('sim_dispute', { customer: { email: 'secret@customer.test' }, metadata: { note: 'private' } });
    const d = (await s.get(`/v1/disputes?payment=${p.id}`)).body.data[0];
    for (const [path, body] of [[`payments/${p.id}/refund`, { reason: 'duplicate' }], [`payments/${p.id}/capture`, {}], [`disputes/${d.id}/accept`, {}]] as const) assert.equal((await viewer.call('POST', `/dashboard/${path}`, body)).status, 403, path);

    const once = { 'idempotency-key': `k-${p.id}` };
    for (let i = 0; i < 2; i++) assert.equal((await clerk.call('POST', `/dashboard/payments/${p.id}/refund`, { amount: 100, reason: 'duplicate', despite_dispute: true }, once)).status, 200);
    assert.equal((await look(p.id)).amount_refunded, 100, 'a double click refunds once');
    assert.equal((await clerk.call('POST', `/dashboard/disputes/${d.id}/evidence`, { text: 'Delivered on 3 May', submit: true })).status, 200);

    const seen = (await viewer.call('GET', `/dashboard/payments/${p.id}`)).body;
    assert.ok(!JSON.stringify(seen).includes('secret@customer.test') && !JSON.stringify(seen).includes('private') && !('client_secret' in seen), 'no customer data');
    const calls = seen.timeline.filter((e: any) => e.type === 'channel.call');
    assert.deepEqual(calls.map((c: any) => [c.operation, c.outcome]), [['pay', 'ok'], ['refund', 'ok'], ['evidence', 'ok']]);
    assert.ok(calls.every((c: any) => Number.isInteger(c.ms) && c.ms >= 0));
    const by = (type: string) => seen.timeline.find((e: any) => e.type === type);
    assert.equal(by('refund.created').actor.email, clerk.email);
    assert.equal(by('dispute.evidence_submitted').data.evidence.text, 'Delivered on 3 May');
    assert.deepEqual(seen.timeline.slice(0, 4).map((e: any) => e.operation ?? e.type), ['payment.created', 'pay', 'payment.succeeded', 'dispute.created'], 'in order');
    const listed = (await viewer.call('GET', `/dashboard/disputes?search=${p.id}`)).body.data.find((x: any) => x.id === d.id);
    assert.deepEqual([listed.status, listed.defence.length, listed.defence[0].actor.email], ['under_review', 1, clerk.email]);

    const found = (await viewer.call('GET', `/dashboard/payments?search=${p.id}`)).body.data;
    assert.deepEqual(found.map((x: any) => x.id), [p.id]);
    assert.equal((await viewer.call('GET', '/dashboard/payments?status=refunded')).body.data.some((x: any) => x.id === p.id), true);
    await s.db.run("DELETE FROM sessions");
    await s.db.run("DELETE FROM staff WHERE email LIKE 'm%@x.test'");
  });

  // ------------------------------------------------------- policies

  test('policy updates: each has a source, and only fitting ones concern the merchant', async () => {
    await make({ country: 'AU', currency: 'AUD' });
    const { data, reviewed } = (await s.get('/v1/policies')).body;
    assert.match(reviewed, /^\d{4}-/);
    assert.ok(data.length >= 10 && data.every((u: any) => u.sources.length && u.sources.every((x: any) => x.url.startsWith('https://'))));
    const get = (id: string) => data.find((u: any) => u.id === id);
    assert.deepEqual(get('au-surcharge').concerns.countries, ['AU']);
    assert.equal(get('uk-bnpl').concerns, null);
    assert.equal(get('stripe-multicapture').concerns, null, 'Stripe is not connected here');
    for (const bad of [{}, { reviewed: '2026-01-01', updates: [{ id: 'x' }] }, { reviewed: '2026-01-01', updates: [{ id: 'x', title: 't', summary: 's', action: 'a', effective: null, sources: [{ name: 'n', url: 'javascript:alert(1)' }] }] }]) assert.throws(() => checkPolicies(bad));
  });
});

test('overview: what switching channels saved, and how fast channels answer', async () => {
  const s = await start({ MOLLIE_TEST_API_KEY: 'test_a' });
  const api = fakeApi(() => ({ status: 503, body: {} }));
  try {
    await s.db.run('DELETE FROM settings');
    await s.db.run('DELETE FROM channel_calls'); // other tests share this database
    const [old] = await s.db.all('SELECT COUNT(*) AS n FROM attempts');
    await s.put('/v1/routing', { rules: [], default: { route: ['mollie', 'simulator'], strategy: 'order' }, explore: 0 });
    const p = (await s.post('/v1/payments', { amount: 1000, currency: 'EUR', country: 'DE', payment_methods: { simulator: { token: 'sim_success' } } })).body;
    assert.deepEqual([p.status, p.channel], ['succeeded', 'simulator'], JSON.stringify(p));
    const { Insights } = await import('../src/core/insights.ts');
    const insights = new Insights(s.service);
    const o = await insights.overview('test', 30);
    const move = o.switching.find((m) => m.from === 'mollie' && m.to === 'simulator')!;
    assert.ok(move.payments >= 1 && move.saved >= 1 && move.reasons.error! >= 1);
    if (Number(old!.n) === 0) assert.deepEqual(o.approval, { payments: 1, approved: 1, first_try: 0, saved_by_switching: 1 });
    const slow = o.latency.find((l) => l.channel === 'mollie' && l.operation === 'pay')!;
    assert.ok(slow.failed >= 1 && slow.typical_ms! >= 300, 'the retry pause is part of the time the customer waited');
    assert.equal((await insights.payments('test', { status: 'switched' })).data[0]!.id, p.id);
  } finally {
    api.restore();
    await s.db.run('DELETE FROM settings');
    await s.stop();
  }
});

test('settlement amounts and files are read exactly', () => {
  for (const [text, currency, want] of [['1,234.50', 'EUR', 123450], ['1.234,50', 'EUR', 123450], ['12,5', 'EUR', 1250], ['1,234', 'USD', 123400], ['-3', 'USD', -300], ['(12.00)', 'USD', -1200], ['1000', 'JPY', 1000], ['1.234', 'KWD', 1234], ['', 'USD', 0], ['0.29', 'USD', 29], ['1.005', 'USD', 101]] as const) assert.equal(money(text, currency), want, `${text} ${currency}`);
  assert.throws(() => money('1.2.3', 'USD'));
  const odd = readFile('a;b\n"x;1";"say ""hi"""\n');
  assert.deepEqual([odd.format, odd.columns], [null, ['a', 'b']]);
  const guess = readFile('Payment ID,Type,Amount,Currency,Fee,Created\n1,sale,5,USD,0,2026-01-01\n').guess;
  assert.deepEqual(guess, { reference: 'Payment ID', type: 'Type', currency: 'Currency', gross: 'Amount', fee: 'Fee', date: 'Created' });
});

test('settlement files: Stripe, Adyen and PayPal are recognised and matched; differences are named', async () => {
  const s = await start({ STRIPE_TEST_SECRET_KEY: 'sk_test_x', STRIPE_TEST_PUBLISHABLE_KEY: 'pk_test_x', ADYEN_TEST_API_KEY: 'x', ADYEN_TEST_HMAC_KEY: '00', ADYEN_TEST_MERCHANT_ACCOUNT: 'M', PAYPAL_TEST_CLIENT_ID: 'a', PAYPAL_TEST_CLIENT_SECRET: 'b' });
  const run = Date.now().toString(36);
  try {
    const paid = async (processor: string, n: number, amount: number, more = {}) => {
      const p = (await s.post('/v1/payments', { amount, currency: 'EUR' })).body;
      const row = { status: 'succeeded', processor, channel: processor, attempt: 1, amount_captured: amount, reference: `${processor}-${run}-${n}`, ...more };
      await s.db.run(`UPDATE payments SET ${Object.keys(row).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...Object.values(row), p.id]);
      return { id: p.id as string, ref: row.reference };
    };
    const [a, b, c, gone] = [await paid('stripe', 1, 5000), await paid('stripe', 2, 7000, { amount_refunded: 1000 }), await paid('stripe', 3, 900), await paid('stripe', 4, 333)];
    const day = new Date().toISOString().slice(0, 10);
    const csv = `balance_transaction_id,created_utc,available_on,currency,gross,fee,net,reporting_category,source_id,payment_intent_id
t1,${day} 00:00:00,,eur,50.00,1.70,48.30,charge,ch1,${a.ref}
t2,${day} 00:00:00,,eur,70.00,2.30,67.70,charge,ch2,${b.ref}
t3,${day} 00:00:00,,eur,-10.00,0.00,-10.00,refund,re2,${b.ref}
t4,${day} 00:00:00,,eur,8.00,0.30,7.70,charge,ch3,${c.ref}
t5,${day} 23:59:59,,eur,12.00,0.50,11.50,charge,ch9,pi_unknown
t6,${day} 23:59:59,,eur,-125.20,0,-125.20,payout,po1,
`;
    const body = { channel: 'stripe', name: 'payout.csv', content: csv };
    const dry = (await s.post('/v1/settlements', { ...body, dry_run: true })).body;
    assert.deepEqual([dry.object, dry.format.id, dry.lines], ['settlement_preview', 'stripe', 6]);
    const r = (await s.post('/v1/settlements', body)).body;
    assert.deepEqual([r.lines, r.matched], [6, 2], JSON.stringify(r));
    assert.deepEqual(r.totals.find((t: any) => t.kind === 'payment'), { kind: 'payment', currency: 'EUR', net_currency: 'EUR', lines: 4, gross: 14000, fee: -480, net: 13520 });
    const by = (kind: string) => r.differences.filter((d: any) => d.kind === kind);
    assert.deepEqual(by('payment_amount').map((d: any) => [d.payment, d.expected, d.found]), [[c.id, 900, 800]]);
    assert.deepEqual(by('unknown').map((d: any) => [d.reference, d.found]), [['pi_unknown', 1200]]);
    assert.ok(by('missing').some((d: any) => d.payment === gone.id && d.expected === 333));
    assert.equal((await s.post('/v1/settlements', body)).body.error.code, 'already_imported');
    assert.match((await s.post('/v1/settlements', { ...body, channel: 'adyen' })).body.error.message, /looks like a file from Stripe/);

    // The rest of a payment arrives in a later file: together they are right.
    const later = (await s.post('/v1/settlements', { ...body, content: csv.split('\n').slice(0, 1).concat(`t7,${day} 00:00:00,,eur,1.00,0,1.00,charge,ch3b,${c.ref}`).join('\n') })).body;
    assert.ok(!later.differences.some((d: any) => d.kind === 'payment_amount'));

    const x = await paid('adyen', 1, 2500);
    const adyen = `Company Account,Merchant Account,Psp Reference,Merchant Reference,Payment Method,Creation Date,TimeZone,Type,Modification Reference,Gross Currency,Gross Debit (GC),Gross Credit (GC),Exchange Rate,Net Currency,Net Debit (NC),Net Credit (NC),Commission (NC),Markup (NC),Scheme Fees (NC),Interchange (NC)
C,M,OTHER,${x.id}:1,visa,${day} 00:00:00,CET,Settled,,EUR,,25.00,1,EUR,,24.60,,0.10,0.05,0.25
C,M,,,,${day} 00:00:00,CET,MerchantPayout,,EUR,24.60,,1,EUR,24.60,,,,,
`;
    const ra = (await s.post('/v1/settlements', { channel: 'adyen', name: 'a.csv', content: adyen })).body;
    assert.deepEqual([ra.matched, ra.totals.find((t: any) => t.kind === 'payment').fee, ra.totals.find((t: any) => t.kind === 'payout').net], [1, -40, -2460], JSON.stringify(ra));

    const y = await paid('paypal', 1, 4200);
    const paypal = `"RH","2026/01/01 00:00:00 +0000","A","X","011"
"FH","01"
"SH","2026/01/01 00:00:00 +0000","2026/01/01 23:59:59 +0000","X",""
"CH","Transaction ID","Invoice ID","PayPal Reference ID","PayPal Reference ID Type","Transaction Event Code","Transaction Initiation Date","Transaction Completion Date","Transaction Debit or Credit","Gross Transaction Amount","Gross Transaction Currency","Fee Debit or Credit","Fee Amount","Fee Currency","Custom Field"
"SB","${y.ref}","","","","T0006","${day.replaceAll('-', '/')} 00:00:00 +0000","${day.replaceAll('-', '/')} 00:00:00 +0000","CR","4200","EUR","DR","172","EUR","${y.id}:1"
"SF","EUR","4200","0","0","0","0"
`;
    const rp = (await s.post('/v1/settlements', { channel: 'paypal', name: 'p.csv', content: paypal })).body;
    assert.deepEqual([rp.lines, rp.matched, rp.totals[0].fee, rp.totals[0].net], [1, 1, -172, 4028], JSON.stringify(rp));

    // Any other layout, once the columns are named. A row that cannot be read stops the import.
    const own = { channel: 'paypal', name: 'own.csv', content: `Ref;Kind;Total;Cur\n${y.ref};refund;5,00;EUR\n` };
    assert.equal((await s.post('/v1/settlements', own)).body.format, null);
    const mapping = { reference: 'Ref', type: 'Kind', gross: 'Total', currency: 'Cur' };
    const ro = (await s.post('/v1/settlements', { ...own, mapping })).body;
    assert.deepEqual(ro.differences.filter((d: any) => d.kind === 'refund_amount').map((d: any) => [d.expected, d.found]), [[0, 500]], JSON.stringify(ro));
    assert.match((await s.post('/v1/settlements', { ...own, mapping, content: own.content + 'x;sale;abc;EURO\n' })).body.error.message, /1 of 2 rows cannot be read. Row 3/);

    assert.ok((await s.get('/v1/settlements')).body.data.length >= 5);
    const del = await fetch(`${s.url}/v1/settlements/${ro.id}`, { method: 'DELETE', headers: { authorization: 'Bearer test_key_0123456789abcdef0123456789' } });
    assert.equal(del.status, 200);
    assert.equal((await s.get(`/v1/settlements/${ro.id}`)).status, 404);
  } finally {
    await s.db.run('DELETE FROM settlement_lines');
    await s.db.run('DELETE FROM settlements');
    await s.stop();
  }
});

test('Stripe, Checkout.com and Mercado Pago get tokens, brands, plans and partial captures in their own words', async () => {
  const s = await start({ STRIPE_TEST_SECRET_KEY: 'sk_test_x', STRIPE_TEST_PUBLISHABLE_KEY: 'pk_test_x', STRIPE_TEST_MULTICAPTURE: 'true', CHECKOUT_COM_TEST_SECRET_KEY: 'sk_sbox_x', CHECKOUT_COM_TEST_PUBLIC_KEY: 'pk_sbox_x', CHECKOUT_COM_TEST_PROCESSING_CHANNEL_ID: 'pc_1', MERCADO_PAGO_TEST_ACCESS_TOKEN: 'x', MERCADO_PAGO_TEST_PUBLIC_KEY: 'y' });
  let got = 0;
  const card = { brand: 'visa', network: 'cartes_bancaires', funding: 'credit', country: 'FR', last4: '1001' };
  const run = Math.random().toString(36).slice(2);
  const api = fakeApi(({ method, url, body }) => {
    const p = url.pathname;
    if (url.host === 'api.stripe.com') {
      const q = new URLSearchParams(body);
      const pi = { id: `pi_${run}`, currency: q.get('currency') ?? 'eur', latest_charge: { payment_method_details: { card } } };
      if (p.endsWith('/cancel')) return { body: { ...pi, status: 'canceled' } };
      if (p.endsWith('/capture')) {
        const final = q.get('final_capture') !== 'false';
        got += Number(q.get('amount_to_capture'));
        return { body: { ...pi, status: final ? 'succeeded' : 'requires_capture', amount_received: got } };
      }
      if (method === 'POST' && !q.has('confirm')) return { body: { ...pi, status: 'requires_confirmation', payment_method_options: { card: { installments: { available_plans: [{ count: 3, interval: 'month', type: 'fixed_count' }, { type: 'revolving' }, { count: 24, interval: 'month', type: 'fixed_count' }] } } } } };
      return { body: { ...pi, status: q.get('capture_method') === 'manual' ? 'requires_capture' : 'succeeded', amount_received: q.get('capture_method') === 'manual' ? 0 : Number(q.get('amount')) } };
    }
    if (url.host.endsWith('checkout.com')) {
      if (p.endsWith('/captures')) return { status: 202, body: { action_id: 'a' } };
      return { status: 201, body: { id: `pay_cko_${run}`, status: 'Authorized', source: { scheme: 'Visa', card_type: 'CREDIT', card_category: 'COMMERCIAL', issuer_country: 'GB', last4: '4242' } } };
    }
    return { body: { id: 9001, status: 'approved', transaction_amount: 100, currency_id: 'MXN', payment_method_id: 'master', payment_type_id: 'credit_card', card: { last_four_digits: '0604' } } };
  });
  const last = (host: string, end: string) => api.calls.filter((c) => c.url.host.endsWith(host) && c.url.pathname.endsWith(end)).at(-1)!;
  try {
    const p = (await s.post('/v1/payments', { amount: 1000, currency: 'EUR', country: 'FR', capture_method: 'manual', channel: 'stripe', payment_method: { token: 'pm_1', network: 'cartes_bancaires' } })).body;
    assert.deepEqual([p.status, p.card.network, p.card.last4], ['authorized', 'cartes_bancaires', '1001'], JSON.stringify(p));
    let q = new URLSearchParams(last('stripe.com', '/payment_intents').body);
    assert.deepEqual([q.get('payment_method_options[card][network]'), q.get('payment_method_options[card][request_multicapture]')], ['cartes_bancaires', 'if_available']);
    assert.equal((await s.post(`/v1/payments/${p.id}/capture`, { amount: 400, final: false })).body.amount_captured, 400);
    assert.equal(new URLSearchParams(last('stripe.com', '/capture').body).get('final_capture'), 'false');
    const keys = api.calls.filter((c) => c.url.pathname.endsWith('/capture')).map((c) => c.headers.get('idempotency-key'));
    const end = (await s.post(`/v1/payments/${p.id}/capture`, { amount: 400 })).body;
    assert.deepEqual([end.status, end.amount_captured], ['succeeded', 800]);
    assert.ok(!keys.includes(last('stripe.com', '/capture').headers.get('idempotency-key')), 'two captures of the same amount are two captures');

    const m = (await s.post('/v1/payments', { amount: 90_000, currency: 'MXN', country: 'MX', max_installments: 12 })).body;
    assert.deepEqual((await s.post(`/v1/payments/${m.id}/installments`, { channel: 'stripe', payment_method: { token: 'pm_mx' } })).body.data, [{ count: 3 }]);
    await s.post(`/v1/payments/${m.id}/confirm`, { channel: 'stripe', payment_method: { token: 'pm_mx', installments: 3 } });
    q = new URLSearchParams(last('stripe.com', '/payment_intents').body);
    assert.deepEqual([q.get('payment_method_options[card][installments][plan][count]'), q.get('payment_method_types[0]'), q.get('automatic_payment_methods[enabled]')], ['3', null, 'true'], 'newer accounts refuse payment_method_types');

    const c = (await s.post('/v1/payments', { amount: 1000, currency: 'GBP', country: 'GB', capture_method: 'manual', channel: 'checkout_com', payment_method: { token: 'tok_1', network: 'visa' } })).body;
    assert.deepEqual([c.status, c.card.category, c.card.funding], ['authorized', 'commercial', 'credit'], JSON.stringify(c));
    const sent = JSON.parse(last('checkout.com', '/payments').body);
    assert.deepEqual([sent.source.token, sent.processing.preferred_scheme], ['tok_1', 'visa']);
    await s.post(`/v1/payments/${c.id}/capture`, { amount: 400, final: false });
    assert.equal(JSON.parse(last('checkout.com', '/captures').body).capture_type, 'NonFinal');

    const mp = (await s.post('/v1/payments', { amount: 10_000, currency: 'MXN', max_installments: 6, channel: 'mercado_pago', payment_method: { token: { id: 'tk', payment_method_id: 'master', email: 'a@b.test' }, installments: 6 } })).body;
    assert.deepEqual([mp.status, mp.installments, mp.card.network], ['succeeded', 6, 'mastercard'], JSON.stringify(mp));
    const mb = JSON.parse(last('mercadopago.com', '/v1/payments').body);
    assert.deepEqual([mb.installments, mb.transaction_amount, mb.token, mb.payer.email], [6, 100, 'tk', 'a@b.test']);
  } finally {
    api.restore();
    await s.stop();
  }
});
