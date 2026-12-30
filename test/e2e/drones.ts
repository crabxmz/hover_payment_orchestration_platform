import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Page } from 'playwright-core';
import { Staff } from '../../src/core/staff.ts';
import { fakeApi, rand, start } from '../helpers.ts';

/**
 * A shop that sells drones in Brazil, from the first declined card to the refund, in a real browser:
 *
 *   card declined at Stripe -> Checkout.com with a 3D Secure challenge -> authorized -> hold released
 *   -> same checkout page, now Google Pay -> authorized -> captured -> bank takes part back -> rest refunded
 *
 * once each in BRL, USD and CNY. Then the card alone: authorize and capture.
 *
 * Our server, database, checkout page and channel adapters are the real ones. The acquirers are stand-ins: their
 * APIs, their browser scripts, the bank's page and Google Pay's sheet. They keep their own books, which must agree
 * with ours at the end.   npm run test:e2e
 */
const out = new URL('./output/', import.meta.url).pathname;
mkdirSync(out, { recursive: true });
const step = (text: string) => console.log(`ok   ${text}`);

// ------------------------------------------------------------- the acquirers
interface Charge { id: string; amount: number; currency: string; status: string; collected: number; refunded: number; attempt: string; back?: string; asked: string | null }
const books = { stripe: new Map<string, Charge>(), checkout_com: new Map<string, Charge>(), mercado_pago: 0 };
const cko = (c: Charge) => ({ id: c.id, amount: c.amount, currency: c.currency, reference: c.attempt, status: c.status, balances: { total_captured: c.collected }, source: { scheme: 'Visa', card_type: 'CREDIT', issuer_country: 'BR', last4: '3220' }, _links: c.status === 'Pending' ? { redirect: { href: `https://bank.example/3ds/${c.id}` } } : {} });
const pi = (c: Charge) => ({ id: c.id, object: 'payment_intent', amount: c.amount, amount_received: c.collected, currency: c.currency.toLowerCase(), status: c.status, latest_charge: { payment_method_details: { type: 'card', card: { brand: 'mastercard', funding: 'credit', country: 'BR', last4: '4444' } } } });

const spent = new Set<string>(); // Stripe takes each card token once, even if it was only shown to it
const api = fakeApi(({ method, url, body }) => {
  const path = url.pathname.split('/').slice(1);
  if (url.host === 'api.stripe.com') {
    const f = new URLSearchParams(body);
    if (path[1] === 'refunds') {
      const c = books.stripe.get(f.get('payment_intent')!)!;
      const amount = Number(f.get('amount'));
      if (c.refunded + amount > c.collected) return { status: 400, body: { error: { type: 'invalid_request_error', message: 'Refund is more than was collected' } } };
      c.refunded += amount;
      return { body: { id: `re_${rand()}`, object: 'refund', status: 'succeeded', amount } };
    }
    if (path[1] !== 'payment_intents') return { status: 404, body: {} };
    if (method === 'POST' && !path[2]) {
      const token = f.get('payment_method');
      if (token && spent.has(token)) return { status: 400, body: { error: { type: 'invalid_request_error', message: 'The provided PaymentMethod was previously used' } } };
      if (token) spent.add(token);
      if (!f.has('confirm')) return { body: { id: 'pi_plans', status: 'requires_confirmation', payment_method_options: { card: { installments: { available_plans: [3, 6].map((count) => ({ type: 'fixed_count', interval: 'month', count })) } } } } };
      if (f.get('payment_method_options[card][installments][plan][count]') === '3') return { body: { id: `pi_${rand()}`, amount: Number(f.get('amount')), amount_received: Number(f.get('amount')), currency: 'jpy', status: 'succeeded' } };
      const c: Charge = { id: `pi_${rand()}`, amount: Number(f.get('amount')), currency: f.get('currency')!.toUpperCase(), status: 'requires_capture', collected: 0, refunded: 0, attempt: f.get('metadata[hover_attempt]')!, asked: f.get('payment_method_options[card][request_three_d_secure]') };
      books.stripe.set(c.id, c);
      assert.equal(f.get('capture_method'), 'manual');
      if (f.get('payment_method')?.startsWith('pm_declined')) {
        c.status = 'requires_payment_method';
        return { status: 402, body: { error: { type: 'card_error', code: 'card_declined', decline_code: 'do_not_honor', message: 'Your card was declined.', payment_intent: pi(c) } } };
      }
      assert.equal(f.get('payment_method_data[card][token]'), 'tok_googlepay');
      return { body: pi(c) };
    }
    if (path[2] === 'pi_plans') return { body: { id: 'pi_plans', status: 'canceled' } };
    const c = books.stripe.get(path[2]!)!;
    if (path[3] === 'capture') Object.assign(c, { status: 'succeeded', collected: Number(f.get('amount_to_capture')) });
    if (path[3] === 'cancel') c.status = 'canceled';
    return { body: pi(c) };
  }
  if (url.host === 'api.sandbox.checkout.com') {
    const b = body ? JSON.parse(body) : {};
    if (method === 'POST' && !path[1]) {
      const c: Charge = { id: `pay_${rand()}`, amount: b.amount, currency: b.currency, status: 'Pending', collected: 0, refunded: 0, attempt: b.reference, back: b.success_url, asked: b['3ds'].challenge_indicator ?? null };
      assert.deepEqual([b.capture, b.source.token], [false, 'tok_card']);
      books.checkout_com.set(c.id, c);
      return { status: 202, body: cko(c) };
    }
    const c = books.checkout_com.get(path[1]!)!;
    if (path[2] === 'voids') c.status = 'Voided';
    if (path[2] === 'captures') Object.assign(c, { status: 'Captured', collected: b.amount });
    return path[2] ? { status: 202, body: { action_id: `act_${rand()}` } } : { body: cko(c) };
  }
  books.mercado_pago++;
  return { status: 500, body: {} };
});

// What the acquirers' scripts do in the customer's browser: take the card, give a token. The number goes nowhere else.
const SCRIPTS: Record<string, string> = {
  'https://js.stripe.com/v3/': `window.Stripe = () => { const box = {}; return {
    elements: () => ({ create: (kind) => { const input = document.createElement('input'); input.setAttribute('aria-label', kind); box[kind] = input; return {
      mount: (host) => { host.append(input); input.oninput = () => input.go?.({ complete: input.value.length > 2, brand: 'visa' }); }, on: (e, go) => { input.go = go; } }; } }),
    createPaymentMethod: async () => ({ paymentMethod: { id: 'pm_declined_' + Math.random().toString(36).slice(2), card: { networks: { available: ['visa'] } } } }) }; };`,
  'https://cdn.checkout.com/js/framesv2.min.js': `window.Frames = { Events: { PAYMENT_METHOD_CHANGED: 'x' }, addEventHandler() {}, enableSubmitForm() {}, isCardValid: () => [...document.querySelectorAll('.frame')].every((i) => i.value),
    submitCard: async () => ({ token: 'tok_card' }), init(o) { for (const k of ['card-number', 'expiry-date', 'cvv']) { const i = document.createElement('input'); i.className = 'frame'; i.setAttribute('aria-label', k); const f = document.querySelector('.' + k + '-frame'); f.append(i); const fill = document.createElement('input'); fill.disabled = true; fill.hidden = true; f.append(fill); } // the real one adds inputs for autofill, too
 o.ready(); } };`,
  'https://pay.google.com/gp/p/js/pay.js': `window.google = { payments: { api: { PaymentsClient: class {
    async isReadyToPay() { return { result: true }; }
    createButton({ onClick }) { const b = document.createElement('button'); b.type = 'button'; b.textContent = 'Buy with Google Pay'; b.onclick = onClick; return b; }
    async loadPaymentData(r) { window.sheet = r.transactionInfo; return { paymentMethodData: { tokenizationData: { token: '{"id":"tok_googlepay"}' } } }; } } } } };`,
};

// ------------------------------------------------------------------ the shop
const free = createServer().listen(0);
await new Promise((r) => free.once('listening', r));
const { port } = free.address() as AddressInfo;
await new Promise((r) => free.close(r));
const site = `http://localhost:${port}`;
const shop = await start({
  BASE_URL: site, MERCHANT_NAME: 'Drone Brasil',
  STRIPE_TEST_SECRET_KEY: 'sk_test_x', STRIPE_TEST_PUBLISHABLE_KEY: 'pk_test_x', STRIPE_TEST_WEBHOOK_SECRET: 'whsec_s',
  CHECKOUT_COM_TEST_SECRET_KEY: 'sk_sbox_x', CHECKOUT_COM_TEST_PROCESSING_CHANNEL_ID: 'pc_x', CHECKOUT_COM_TEST_PUBLIC_KEY: 'pk_sbox_x', CHECKOUT_COM_TEST_WEBHOOK_SECRET: 'cko_s',
  MERCADO_PAGO_TEST_ACCESS_TOKEN: 'x', MERCADO_PAGO_TEST_PUBLIC_KEY: 'x',
  GOOGLE_PAY_TEST_MERCHANT_NAME: 'Drone Brasil', GOOGLE_PAY_TEST_COUNTRY: 'BR',
}, { port });
const background = shop.background();
const stripeSays = (type: string, object: object) => {
  const body = JSON.stringify({ type, data: { object } });
  const t = Math.floor(Date.now() / 1000);
  return shop.post('/webhooks/test/stripe', body, { 'stripe-signature': `t=${t},v1=${createHmac('sha256', 'whsec_s').update(`${t}.${body}`).digest('hex')}` });
};
const checkoutComSays = (type: string, c: Charge) => {
  const body = JSON.stringify({ type, data: { id: c.id, reference: c.attempt, amount: c.amount, currency: c.currency } });
  return shop.post('/webhooks/test/checkout_com', body, { 'cko-signature': createHmac('sha256', 'cko_s').update(body).digest('hex') });
};
/** The merchant's own server, which hears about everything by webhook. */
const heard: { type: string; payment: string }[] = [];
const orders = createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const e = JSON.parse(body);
  heard.push({ type: e.type, payment: e.data.payment ?? e.data.id });
  res.end();
}).listen(0);
await new Promise((r) => orders.once('listening', r));

const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), args: ['--no-sandbox', '--no-proxy-server'] });
const customer = await browser.newContext({ viewport: { width: 900, height: 900 }, locale: 'pt-BR' });
const sentByBrowser: string[] = [];
customer.on('request', (r) => sentByBrowser.push(`${r.url()} ${r.postData() ?? ''}`));
for (const [url, body] of Object.entries(SCRIPTS)) await customer.route(url, (r) => r.fulfill({ contentType: 'text/javascript', body }));
await customer.route('https://bank.example/**', (r) => {
  const c = books.checkout_com.get(new URL(r.request().url()).pathname.split('/')[2]!)!;
  if (r.request().method() !== 'POST') return r.fulfill({ contentType: 'text/html', body: '<form method="post"><h1>Seu banco</h1><button>Confirmar compra</button></form>' });
  c.status = 'Authorized';
  return r.fulfill({ status: 303, headers: { location: c.back! } });
});
const open = async (context = customer): Promise<Page> => {
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on('pageerror', (e) => assert.fail(`script error on ${page.url()}: ${e.message}`));
  return page;
};
const read = async (id: string) => (await shop.get(`/v1/payments/${id}`)).body;
const card = '4000000000003220';
const typeCard = async (page: Page, [number, expiry, cvc]: [string, string, string]) => {
  await page.getByLabel(number, { exact: true }).fill(card);
  await page.getByLabel(expiry, { exact: true }).fill('12/34');
  await page.getByLabel(cvc, { exact: true }).fill('123');
  await page.locator('#submit').click();
};
const STRIPE: [string, string, string] = ['cardNumber', 'cardExpiry', 'cardCvc'];
const CKO: [string, string, string] = ['card-number', 'expiry-date', 'cvv'];

/** From the first card to an authorization at the second acquirer. */
async function payByCard(amount: number, currency: string) {
  const p = (await shop.post('/v1/payments', { amount, currency, country: 'BR', description: 'Drone Falcão 4K', capture_method: 'manual', customer: { email: 'ana@example.com', first_name: 'Ana', last_name: 'Silva', document: '53033315550' } })).body;
  const page = await open();
  await page.goto(p.checkout_url);
  await typeCard(page, STRIPE);
  await page.getByText('O cartão foi recusado').waitFor();
  assert.deepEqual((await shop.get(`/v1/payments/${p.id}/route`)).body.options[0].channel, 'checkout_com');
  step(`${currency}: the first card is declined at Stripe, the checkout moves to Checkout.com`);

  // Each field has its box, whatever the channel's script puts inside.
  for (const f of ['card-number', 'expiry-date', 'cvv']) assert.equal(await page.locator(`.${f}-frame`).evaluate((e) => getComputedStyle(e).borderTopWidth), '1px', f);
  await typeCard(page, CKO);
  await page.getByRole('button', { name: 'Confirmar compra' }).waitFor();
  const charge = [...books.checkout_com.values()].at(-1)!;
  assert.deepEqual([charge.asked, charge.amount, charge.currency], ['challenge_requested', amount, currency]);
  assert.equal([...books.stripe.values()].at(-1)!.asked, null, 'the first try did not ask');
  assert.equal((await read(p.id)).status, 'requires_action', 'nothing is approved before the customer confirms');
  await page.getByRole('button', { name: 'Confirmar compra' }).click();
  await page.getByText('Pagamento autorizado').waitFor();
  assert.match(await page.locator('#result-text').innerText(), /Nada foi cobrado ainda/, 'a hold is not called a payment');
  const held = await read(p.id);
  assert.deepEqual([held.status, held.channel, held.amount_captured, held.amount_capturable], ['authorized', 'checkout_com', 0, amount]);
  step(`${currency}: 3D Secure is asked for and confirmed at the bank; the card is authorized, nothing collected`);
  return { p, page, charge };
}

try {
  const set = await shop.put('/v1/routing', { rules: [{ name: 'Drones in Brazil', when: { country: ['BR'], currency: ['BRL', 'USD', 'CNY'] }, route: ['stripe', 'checkout_com', 'mercado_pago'], three_d_secure: 'after_decline' }] });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  await shop.put('/v1/channels/simulator', { active: false });
  await shop.post('/v1/webhook_endpoints', { url: `http://localhost:${(orders.address() as AddressInfo).port}/` });
  for (const [currency, can] of [['BRL', 3], ['USD', 2], ['CNY', 2]] as const) {
    const r = (await shop.post('/v1/routing/simulate', { amount: 100, currency, country: 'BR', capture_method: 'manual' })).body;
    assert.deepEqual([r.rule, r.options.length], ['Drones in Brazil', can]);
  }
  step('three acquirers are set up; all take BRL, Stripe and Checkout.com also USD and CNY');

  let last = '';
  for (const [amount, currency, taken] of [[499_900, 'BRL', 100_000], [89_900, 'USD', 20_000], [649_900, 'CNY', 130_000]] as const) {
    const { p, page, charge } = await payByCard(amount, currency);
    last = p.id;

    const release = await shop.post(`/v1/payments/${p.id}/void`, { keep_open: true });
    assert.equal(release.status, 200, JSON.stringify(release.body));
    assert.equal((await shop.post(`/v1/payments/${p.id}/capture`)).status, 409, 'no capture while the hold is being released');
    assert.equal((await checkoutComSays('payment_voided', charge)).status, 200);
    await page.getByText('A loja liberou seu pagamento anterior').waitFor();
    assert.deepEqual([charge.status, charge.collected, (await read(p.id)).status], ['Voided', 0, 'requires_payment_method']);
    await page.locator('#submit', { hasText: /^Pagar .*\d/ }).waitFor();
    assert.equal(await page.getByText('Carregando').isVisible(), false);
    if (currency === 'BRL') await page.screenshot({ path: `${out}released.png` });
    step(`${currency}: the hold is released, and the page the customer still has open offers to pay again`);

    await page.getByLabel('Google Pay').check();
    await page.getByRole('button', { name: 'Buy with Google Pay' }).click();
    await page.getByText('Pagamento autorizado').waitFor();
    assert.deepEqual(await page.evaluate(() => [(window as any).sheet.currencyCode, (window as any).sheet.totalPrice, (window as any).sheet.countryCode]), [currency, (amount / 100).toFixed(2), 'BR']);
    const wallet = [...books.stripe.values()].at(-1)!;
    assert.equal(wallet.asked, null, 'a wallet is not asked for 3D Secure');
    assert.equal((await read(p.id)).status, 'authorized');
    const paid = (await shop.post(`/v1/payments/${p.id}/capture`)).body;
    assert.deepEqual([paid.status, paid.channel, paid.amount_captured, wallet.collected], ['succeeded', 'google_pay', amount, amount]);
    step(`${currency}: Google Pay in the same checkout session, authorized and captured`);

    const dispute = { id: `dp_${rand()}`, object: 'dispute', payment_intent: wallet.id, amount: taken, currency: currency.toLowerCase(), reason: 'general', status: 'lost' };
    for (let i = 0; i < 2; i++) assert.equal((await stripeSays('charge.dispute.closed', dispute)).status, 200); // webhooks come twice
    assert.equal((await read(p.id)).amount_returned, taken);
    step(`${currency}: the bank takes part of the money back, counted once`);

    assert.equal((await shop.post('/v1/refunds', { payment: p.id, amount })).status, 400, 'not the full amount any more');
    const refund = (await shop.post('/v1/refunds', { payment: p.id })).body;
    assert.deepEqual([refund.status, refund.amount], ['succeeded', amount - taken]);
    assert.equal((await shop.post('/v1/refunds', { payment: p.id, amount: 1 })).status, 400);
    const end = await read(p.id);
    assert.equal(end.amount_captured, end.amount_refunded + end.amount_returned);
    assert.equal(wallet.refunded + taken, wallet.collected, "the acquirer's books agree");
    step(`${currency}: the rest is refunded, and not a cent more`);
    await page.close();
  }

  // The card on its own: authorize, then capture.
  const { p, page, charge } = await payByCard(499_900, 'BRL');
  await shop.post(`/v1/payments/${p.id}/capture`);
  await checkoutComSays('payment_captured', charge);
  const captured = await read(p.id);
  assert.deepEqual([captured.status, captured.amount_captured, charge.collected], ['succeeded', 499_900, 499_900]);
  await page.close();
  step('BRL: an authorized card is captured');

  // In yen, in three parts. Stripe names the plans once it has seen the card.
  await shop.put('/v1/channels/stripe', { installments: 12 });
  const yen = (await shop.post('/v1/payments', { amount: 30_000, currency: 'JPY', country: 'JP', channels: ['stripe'] })).body;
  const inParts = await open();
  await inParts.goto(yen.checkout_url);
  for (const [k, v] of [[STRIPE[0], card], [STRIPE[1], '12/34'], [STRIPE[2], '123']] as const) await inParts.getByLabel(k, { exact: true }).fill(v);
  await inParts.getByLabel('Como pagar').selectOption('3');
  await inParts.locator('#submit').click();
  await inParts.getByText('Pagamento concluído').waitFor();
  assert.deepEqual(((p) => [p.status, p.installments])(await read(yen.id)), ['succeeded', 3]);
  await inParts.close();
  step('JPY: paid in three installments');

  // ------------------------------------------------------------ what is left behind
  assert.equal(books.mercado_pago, 0, 'the third acquirer cannot ask for 3D Secure, so it was left out');
  assert.ok(!sentByBrowser.some((r) => r.replace(/\D/g, '').includes(card)), 'the card number was sent nowhere');
  const order = ['payment.created', 'payment.failed', 'payment.requires_action', 'payment.authorized', 'payment.reopened', 'payment.authorized', 'payment.succeeded', 'dispute.created', 'fund_return.created', 'refund.created', 'refund.succeeded'];
  const story = (await shop.db.all('SELECT type FROM events WHERE payment_id = ? ORDER BY id', [last])).map((e) => e.type);
  assert.deepEqual(story, order);
  for (let i = 0; i < 100 && heard.filter((h) => h.payment === last).length < order.length; i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(heard.filter((h) => h.payment === last).map((h) => h.type).sort(), [...order].sort());
  step(`the log and the merchant's server both have the whole story: ${order.join(', ')}`);

  const { token } = await new Staff(shop.db).grant({ email: 'ana@example.com', name: 'Ana Silva', role: 'admin', money: true });
  const staff = await open(await browser.newContext({ viewport: { width: 1360, height: 900 }, locale: 'en-US' }));
  await staff.goto(`${site}/dashboard#invite=${token}`);
  await staff.getByLabel(/^Password/).fill('olive tree by the window');
  await staff.getByText('Set password and sign in').click();
  await staff.locator('nav').getByRole('button', { name: 'Payments' }).click();
  await staff.getByText('CN¥6,499.00').click();
  for (const text of ['Refunded', 'Hold released', 'Money taken back', 'Refund completed']) await staff.getByText(text, { exact: true }).first().waitFor();
  await staff.screenshot({ path: `${out}dashboard.png`, fullPage: true });
  step('the dashboard shows it to the staff');

  // The next morning: no invite link, just the address and a password.
  await staff.getByRole('button', { name: 'Sign out' }).click();
  await staff.getByRole('button', { name: 'Sign in' }).waitFor();
  await staff.goto('about:blank');
  await staff.goto(`${site}/dashboard`);
  await staff.getByLabel('Email').fill('ana@example.com');
  await staff.getByLabel('Password').fill('not the password');
  await staff.getByRole('button', { name: 'Sign in' }).click();
  await staff.locator('.bad', { hasText: /password/i }).waitFor();
  await staff.getByLabel('Password').fill('olive tree by the window');
  await staff.getByRole('button', { name: 'Sign in' }).click();
  await staff.locator('h1', { hasText: 'Overview' }).waitFor();
  step('staff can sign out, come back to the plain address and sign in');
  console.log('\nThe drone shop works from end to end');
} finally {
  await browser.close();
  await background();
  api.restore();
  await shop.stop();
  await new Promise((r) => orders.close(r));
}
