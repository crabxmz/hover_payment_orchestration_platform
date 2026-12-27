import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { ChannelError } from '../src/errors.ts';
import { openDb } from '../src/db.ts';
import { fakeApi, rand, start } from './helpers.ts';

// Asking for 3D Secure, letting go of an authorization without losing the sale, and money the bank takes back.
type Shop = Awaited<ReturnType<typeof start>>;
const say = (s: Shop, events: object[]) => {
  const body = JSON.stringify({ events });
  return s.post('/webhooks/test/simulator', body, { 'x-simulator-signature': createHmac('sha256', 'simsecret').update(body).digest('hex') });
};
const read = async (s: Shop, id: string) => (await s.get(`/v1/payments/${id}`)).body;
const events = async (s: Shop, id: string) => (await s.db.all('SELECT type FROM events WHERE payment_id = ? ORDER BY id', [id])).map((e) => e.type);

test('3D Secure: asked for by the payment or the rule, always or after a decline, never of a wallet or a repeat charge', async () => {
  const s = await start({ MOLLIE_TEST_API_KEY: 'test_a' });
  try {
    await s.db.run('DELETE FROM settings');
    const status = async (more: object, token = 'sim_success') => (await s.post('/v1/payments', { amount: 1000, currency: 'EUR', channel: 'simulator', payment_method: { token }, ...more })).body.status;
    assert.equal(await status({}), 'succeeded');
    assert.equal(await status({ three_d_secure: 'challenge' }), 'requires_action');
    assert.equal(await status({ three_d_secure: 'after_decline' }), 'succeeded');
    assert.equal((await s.post('/v1/payments', { amount: 1000, currency: 'EUR', three_d_secure: 'yes' })).status, 400);

    const rule = (three_d_secure: string) => s.put('/v1/routing', { rules: [{ name: 'Drones', when: { country: ['BR'] }, route: ['mollie', 'simulator'], three_d_secure }], default: { route: ['simulator'] } });
    await rule('challenge');
    assert.equal(await status({ country: 'BR' }), 'requires_action');
    assert.equal(await status({ country: 'BR', three_d_secure: 'automatic' }), 'succeeded', 'the payment outranks the rule');
    assert.equal(await status({ country: 'DE' }), 'succeeded');
    // Mollie's own page cannot be told to ask, so it is out while the rule applies.
    const p = (await s.post('/v1/payments', { amount: 1000, currency: 'EUR', country: 'BR' })).body;
    const route = (await s.get(`/v1/payments/${p.id}/route`)).body;
    assert.deepEqual([route.three_d_secure, route.options.map((o: any) => o.channel), route.skipped[0].reason], ['challenge', ['simulator'], 'cannot ask for 3D Secure']);
    assert.equal((await s.post(`/v1/payments/${p.id}/confirm`, { channel: 'mollie' })).body.error.code, 'three_d_secure_unavailable');

    await rule('after_decline');
    const q = (await s.post('/v1/payments', { amount: 1000, currency: 'EUR', country: 'BR' })).body;
    const pay = async (token: string) => s.post(`/v1/payments/${q.id}/confirm`, { channel: 'simulator', payment_method: { token } });
    assert.equal((await s.get(`/v1/payments/${q.id}/route`)).body.three_d_secure, 'automatic');
    assert.equal((await pay('sim_decline')).status, 402);
    assert.equal((await pay('sim_success')).body.status, 'requires_action');
    assert.equal((await pay('sim_verified')).body.status, 'succeeded');

    const { recurring_token: token } = await s.pay('sim_success', { recurring: 'first' });
    assert.equal(await status({ recurring: 'repeat', three_d_secure: 'challenge' }, token), 'succeeded', 'nobody is there to ask');
  } finally {
    await s.db.run('DELETE FROM settings');
    await s.stop();
  }
});

test('3D Secure: what Stripe and Checkout.com are sent; a wallet at Stripe is not asked', async () => {
  const s = await start({ STRIPE_TEST_SECRET_KEY: 'sk_test_x', STRIPE_TEST_PUBLISHABLE_KEY: 'pk_test_x', GOOGLE_PAY_TEST_MERCHANT_NAME: 'x', CHECKOUT_COM_TEST_SECRET_KEY: 'sk_sbox_x', CHECKOUT_COM_TEST_PROCESSING_CHANNEL_ID: 'pc_x', CHECKOUT_COM_TEST_PUBLIC_KEY: 'pk_sbox_x' });
  const api = fakeApi((c) => (c.url.pathname === '/hosted-payments' ? { status: 201, body: { id: `hpp_${rand()}`, _links: { redirect: { href: 'https://page.test/' } } } } : c.url.host === 'api.stripe.com' ? { body: { id: `pi_${rand()}`, currency: 'usd', amount: 1000, amount_received: 1000, status: 'succeeded' } } : { body: { id: `pay_${rand()}`, status: 'Authorized', amount: 1000, currency: 'USD' } }));
  try {
    for (const [three_d_secure, stripe, cko] of [['challenge', 'challenge', 'challenge_requested'], ['automatic', null, undefined]] as const) {
      await s.pay('pm_1', { three_d_secure }, 'stripe');
      assert.equal(new URLSearchParams(api.calls.at(-1)!.body).get('payment_method_options[card][request_three_d_secure]'), stripe);
      await s.pay('tok_1', { three_d_secure, country: 'BR' }, 'checkout_com');
      assert.equal(JSON.parse(api.calls.at(-1)!.body)['3ds'].challenge_indicator, cko);
    }
    // Checkout.com's own page can be told as well.
    const page = (await s.post('/v1/payments', { amount: 1000, currency: 'USD', country: 'BR', channel: 'checkout_com', three_d_secure: 'challenge' })).body;
    assert.ok(page.id, JSON.stringify(page));
    assert.equal(JSON.parse(api.calls.findLast((c) => c.url.pathname === '/hosted-payments')!.body)['3ds'].challenge_indicator, 'challenge_requested');
    // Stripe refuses every authorization that mentions multicapture if the account does not have it.
    const hold = await s.pay('pm_1', { capture_method: 'manual' }, 'stripe');
    assert.ok(!api.calls.at(-1)!.body.includes('multicapture'));
    assert.ok(hold.id);
    assert.equal((await s.pay('{"id":"tok_1"}', { three_d_secure: 'challenge' }, 'google_pay')).status, 'succeeded');
    assert.equal(new URLSearchParams(api.calls.at(-1)!.body).get('payment_method_options[card][request_three_d_secure]'), null);
  } finally {
    api.restore();
    await s.stop();
  }
});

test('checkout.com: a decline after 3D Secure gives the reason', async () => {
  const s = await start({ CHECKOUT_COM_TEST_SECRET_KEY: 'sk_sbox_x', CHECKOUT_COM_TEST_PROCESSING_CHANNEL_ID: 'pc_x', CHECKOUT_COM_TEST_PUBLIC_KEY: 'pk_sbox_x' });
  let reason = ['20005', 'Declined - Do Not Honour'];
  const pay = `pay_${rand()}`;
  // As the real sandbox answers: the payment says only "Declined", its actions say why.
  const api = fakeApi((c) => {
    if (c.method === 'POST') return { status: 202, body: { id: pay + reason[0], status: 'Pending', _links: { redirect: { href: 'https://3ds.test/' } } } };
    if (c.url.pathname.endsWith('/actions')) return { body: [{ id: 'act_1', type: 'Authorization', approved: false, response_code: reason[0], response_summary: reason[1] }] };
    return { body: { id: pay + reason[0], status: 'Declined', amount: 1000, currency: 'USD' } };
  });
  try {
    await s.db.run('DELETE FROM settings');
    for (const [code, text] of [['20005', 'Declined - Do Not Honour'], ['30043', 'Stolen Card - Pick Up']] as const) {
      reason = [code, text];
      const p = await s.pay('tok_1', { country: 'BR' }, 'checkout_com');
      const after = (await s.post(`/v1/payments/${p.id}/sync`)).body;
      assert.deepEqual([after.status, after.last_error.code, after.last_error.message], ['requires_payment_method', code, text]);
      assert.equal((await s.get(`/v1/payments/${p.id}/attempts`)).body.data[0].code, code);
    }
  } finally {
    api.restore();
    await s.stop();
  }
});

test('checkout.com: a customer who leaves the bank page or the checkout does not leave the payment open', async () => {
  const s = await start({ CHECKOUT_COM_TEST_SECRET_KEY: 'sk_sbox_x', CHECKOUT_COM_TEST_PROCESSING_CHANNEL_ID: 'pc_x', CHECKOUT_COM_TEST_PUBLIC_KEY: 'pk_sbox_x', CHECKOUT_COM_TEST_WEBHOOK_SECRET: 'w' });
  let [ref, status] = ['', 'Pending'];
  const api = fakeApi((c) => {
    if (c.url.pathname === '/hosted-payments') return { status: 201, body: { id: `hpp_${ref}`, _links: { redirect: { href: 'https://page.test/' } } } };
    if (c.url.pathname.endsWith('/refunds')) return { status: 202, body: { action_id: `act_${rand()}` } };
    if (c.method === 'POST') return { status: 202, body: { id: ref, status: 'Pending', _links: { redirect: { href: 'https://3ds.test/' } } } };
    return { body: c.url.pathname.endsWith('/actions') ? [] : { id: ref, payment_id: ref, status, amount: 1000, currency: 'USD' } };
  });
  const hook = (type: string, data: object) => {
    const body = JSON.stringify({ type, data });
    return s.post('/webhooks/test/checkout_com', body, { 'cko-signature': createHmac('sha256', 'w').update(body).digest('hex') });
  };
  try {
    // Shapes as the real sandbox sends them: a decline names the payment `id`, an ended bank check `payment_id`.
    for (const [type, field, at] of [['payment_declined', 'id', 'Declined'], ['authentication_expired', 'payment_id', 'Expired']] as const) {
      for (const [token, want] of [['tok_1', 'requires_payment_method'], ['', 'requires_action']] as const) {
        [ref, status] = [`pay_${rand()}`, 'Pending'];
        const p = (await s.post('/v1/payments', { amount: 1000, currency: 'USD', country: 'BR', channel: 'checkout_com', ...(token ? { payment_method: { token } } : {}) })).body;
        assert.equal(p.status, 'requires_action', JSON.stringify(p));
        status = at;
        assert.equal((await hook(type, { [field]: ref, reference: `${p.id}:1` })).status, 200);
        assert.equal((await read(s, p.id)).status, want, `${type}, ${token ? 'our form' : 'their page, where another card may follow'}`);
      }
    }

    // A refund that went out and bounced, and a chargeback lost, then won in arbitration.
    [ref, status] = [`pay_${rand()}`, 'Captured'];
    const p = (await s.post('/v1/payments', { amount: 1000, currency: 'USD', country: 'BR', channel: 'checkout_com', payment_method: { token: 'tok_1' } })).body;
    assert.equal((await s.post(`/v1/payments/${p.id}/sync`)).body.status, 'succeeded');
    const refund = (await s.post('/v1/refunds', { payment: p.id, amount: 400 })).body;
    const about = { id: ref, action_id: refund.reference, reference: refund.id, amount: 400, currency: 'USD' };
    await hook('payment_refunded', about);
    assert.equal((await read(s, p.id)).amount_refunded, 400);
    await hook('payment_refund_returned', { ...about, action_id: `act_${rand()}` });
    assert.equal((await read(s, p.id)).amount_refunded, 0);
    const dispute = { id: `dsp_${rand()}`, payment_id: ref, amount: 1000, currency: 'USD', category: 'fraudulent' };
    for (const [type, taken] of [['dispute_lost', 1000], ['dispute_arbitration_sent_to_scheme', 1000], ['dispute_arbitration_won', 0]] as const) {
      await hook(type, dispute);
      assert.equal((await read(s, p.id)).amount_returned, taken, type);
    }
  } finally {
    api.restore();
    await s.stop();
  }
});

test('keep_open: the hold is given back and the same checkout takes another payment, once', async () => {
  const s = await start();
  try {
    const hold = (more = {}) => s.pay('sim_success.visa.credit.FR.1001', { capture_method: 'manual', ...more });
    const p = await hold();
    assert.equal(p.status, 'authorized');
    const open = (await s.post(`/v1/payments/${p.id}/void`, { keep_open: true })).body;
    assert.deepEqual([open.status, open.amount_capturable, open.card, open.reference], ['requires_payment_method', 0, null, null]);
    assert.equal((await s.post(`/v1/payments/${p.id}/void`, { keep_open: true })).body.status, 'requires_payment_method', 'twice does no harm');
    assert.equal((await s.post(`/v1/payments/${p.id}/capture`)).status, 400, 'the old hold cannot be collected');
    // A late echo of the canceled authorization must not close the checkout.
    await say(s, [{ type: 'payment', reference: p.reference, attempt: `${p.id}:1`, state: { reference: p.reference, status: 'canceled' } }]);
    assert.equal((await read(s, p.id)).status, 'requires_payment_method');

    const again = await Promise.all([1, 2].map(() => s.post(`/checkout/${p.id}/confirm`, { channel: 'simulator', payment_method: { token: 'sim_success.mastercard.debit.DE.4444' } }, { authorization: `Bearer ${p.client_secret}` })));
    assert.equal(again.filter((r) => r.status === 200).length, 1);
    const done = (await s.post(`/v1/payments/${p.id}/capture`)).body;
    assert.deepEqual([done.status, done.amount_captured, done.card.last4], ['succeeded', 1000, '4444']);
    assert.deepEqual(await events(s, p.id), ['payment.created', 'payment.authorized', 'payment.reopened', 'payment.authorized', 'payment.succeeded']);

    // Without it, a canceled payment is over. After a partial capture there is nothing to reopen.
    const q = await hold();
    assert.equal((await s.post(`/v1/payments/${q.id}/void`)).body.status, 'canceled');
    const r = await hold();
    await s.post(`/v1/payments/${r.id}/capture`, { amount: 100, final: false });
    assert.equal((await s.post(`/v1/payments/${r.id}/void`, { keep_open: true })).status, 400);
    assert.equal((await read(s, r.id)).amount_captured, 100);
  } finally {
    await s.stop();
  }
});

test('keep_open: a refused or unanswered cancellation leaves the hold as it is; the bank ending a hold still closes the payment', async () => {
  const s = await start();
  const ch = s.registry.get('simulator', 'test')!;
  const { void: cancel } = ch;
  try {
    const p = await s.pay('sim_success', { capture_method: 'manual' });
    ch.void = async () => Promise.reject(new ChannelError('invalid', 'no', 'Too late'));
    assert.equal((await s.post(`/v1/payments/${p.id}/void`, { keep_open: true })).status, 400);
    assert.equal((await read(s, p.id)).status, 'authorized');
    // That wish is forgotten: if the bank lets the hold expire now, the payment is over.
    await say(s, [{ type: 'payment', reference: p.reference, state: { reference: p.reference, status: 'canceled' } }]);
    assert.equal((await read(s, p.id)).status, 'canceled');

    const q = await s.pay('sim_success', { capture_method: 'manual' });
    ch.void = async (x) => (await cancel!(x), Promise.reject(new ChannelError('unavailable', 'network', 'gone', true)));
    assert.equal((await s.post(`/v1/payments/${q.id}/void`, { keep_open: true })).status, 502);
    assert.equal((await s.post(`/v1/payments/${q.id}/sync`)).body.status, 'requires_payment_method', 'sync finds that it worked');
  } finally {
    ch.void = cancel;
    await s.stop();
  }
});

test('money taken back: counted once, limits refunds, and comes back if the chargeback is won after all', async () => {
  const s = await start();
  try {
    const p = await s.pay('sim_success');
    const ref = rand();
    const lost = { type: 'dispute', reference: ref, paymentReference: p.reference, amount: 300, currency: 'USD', reason: 'fraudulent', status: 'lost' };
    await Promise.all([say(s, [lost]), say(s, [lost]), say(s, [lost])]);
    assert.equal((await read(s, p.id)).amount_returned, 300);
    const refund = (amount?: number) => s.post('/v1/refunds', { payment: p.id, amount });
    const tooMuch = await refund(800);
    assert.deepEqual([tooMuch.status, tooMuch.body.error.message], [400, 'Only 700 of this payment can still be refunded, because the bank already took 300 back']);
    assert.equal((await refund()).body.amount, 700, 'without an amount: what is left');
    assert.equal((await refund(1)).status, 400);

    await say(s, [{ ...lost, status: 'won' }]);
    await say(s, [{ ...lost, status: 'won' }]);
    assert.equal((await read(s, p.id)).amount_returned, 0);
    assert.equal((await refund()).body.amount, 300);
    assert.deepEqual((await events(s, p.id)).filter((e) => e.startsWith('fund_return')), ['fund_return.created', 'fund_return.reversed']);

    // An open chargeback takes nothing yet. In another currency, a lost one counts for the whole payment.
    const q = await s.pay('sim_success');
    const open = { ...lost, reference: rand(), paymentReference: q.reference, amount: 5, currency: 'EUR', status: 'needs_response' };
    await say(s, [open]);
    assert.equal((await read(s, q.id)).amount_returned, 0);
    await say(s, [{ ...open, status: 'lost' }]);
    assert.equal((await read(s, q.id)).amount_returned, 1000);
  } finally {
    await s.stop();
  }
});

test('money taken back: reported by the channel or recorded by the merchant, never more than was collected', async () => {
  const s = await start();
  try {
    const p = await s.pay('sim_success');
    const [a, b] = [rand(), rand()];
    await say(s, [{ type: 'return', reference: a, paymentReference: p.reference, amount: 250, currency: 'USD' }]);
    const record = (body: object) => s.post(`/v1/payments/${p.id}/returns`, body);
    const made = await record({ amount: 150, reference: b });
    assert.equal(made.status, 201);
    assert.equal((await record({ amount: 150, reference: b })).body.data.length, 2, 'the same reference counts once');
    assert.equal((await record({ amount: 601, reference: rand() })).status, 400);
    assert.equal((await record({ amount: 1 })).status, 400);
    assert.deepEqual((await s.get(`/v1/payments/${p.id}/returns`)).body.data.map((r: any) => [r.reference, r.amount, r.reason, r.status]), [[a, 250, 'bank_return', 'taken'], [b, 150, 'bank_return', 'taken']]);
    assert.equal((await read(s, p.id)).amount_returned, 400);

    // Refunded first, then charged back as well: the merchant has paid twice, and both show.
    const q = await s.pay('sim_success');
    await s.post('/v1/refunds', { payment: q.id });
    await say(s, [{ type: 'dispute', reference: rand(), paymentReference: q.reference, amount: 1000, currency: 'USD', status: 'lost' }]);
    const twice = await read(s, q.id);
    assert.deepEqual([twice.amount_refunded, twice.amount_returned], [1000, 1000]);
    assert.equal((await s.post('/v1/refunds', { payment: q.id })).status, 400);
  } finally {
    await s.stop();
  }
});

test('money taken back: chargebacks lost before this was counted are added when the database is upgraded', async () => {
  const s = await start({ DATABASE_URL: `sqlite:/tmp/hover-${rand()}.db` });
  const [{ file } = { file: '' }] = await s.db.all('PRAGMA database_list');
  const p = await s.pay('sim_success');
  await say(s, [{ type: 'dispute', reference: rand(), paymentReference: p.reference, amount: 300, currency: 'USD', status: 'lost' }]);
  await s.db.run('DROP TABLE fund_returns');
  await s.db.run('ALTER TABLE payments DROP COLUMN amount_returned');
  await s.stop();
  for (let i = 0; i < 2; i++) {
    const db = await openDb(`sqlite:${file}`);
    assert.equal((await db.all('SELECT amount_returned FROM payments WHERE id = ?', [p.id]))[0]!.amount_returned, 300);
    assert.equal((await db.all('SELECT * FROM fund_returns')).length, 1);
    await db.close();
  }
});
