/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import pixelmatch from 'pixelmatch';
import { chromium, type Page } from 'playwright-core';
import { PNG } from 'pngjs';

/**
 * Uses the dashboard and the checkout like a person, in a real browser, and looks at every page:
 *   1. checks that hold on any computer: nothing overflows, is cut off, is too pale to read, or lacks a name
 *   2. a comparison with the pictures in ./baseline, to notice what changed
 * `npm run test:visual -- --update` accepts what the pages look like now.
 * Fonts differ between systems, so without a baseline for this one (see `system`) only step 1 can fail.
 */
const update = process.argv.includes('--update');
const system = process.env.VISUAL_BASELINE ?? process.platform;
const dir = new URL(`./baseline/${system}/`, import.meta.url).pathname;
const out = new URL('./output/', import.meta.url).pathname;
mkdirSync(out, { recursive: true });
const problems: string[] = [];
const say = (ok: boolean, text: string) => (console.log(`${ok ? 'ok  ' : 'FAIL'} ${text}`), ok || problems.push(text));

/** Runs in the page. Returns what is wrong with its layout, in words. */
function inspect(): string[] {
  const bad: string[] = [];
  const name = (e: Element) => `<${e.tagName.toLowerCase()}${e.className && typeof e.className === 'string' ? ` class="${e.className}"` : ''}> "${(e.textContent ?? '').trim().slice(0, 40)}"`;
  const root = document.querySelector('dialog[open]') ?? document.body;
  const visible = (e: Element) => e.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && e.getBoundingClientRect().width > 0;
  if (document.documentElement.scrollWidth > innerWidth) bad.push(`the page is wider than the window by ${document.documentElement.scrollWidth - innerWidth}px`);
  const rgb = (c: string) => (/rgba?\(([^)]+)\)/.exec(c)?.[1] ?? '0,0,0,0').split(/[ ,/]+/).map(Number);
  const light = ([r, g, b]: number[]) => [r!, g!, b!].map((v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((n, v, i) => n + v * [0.2126, 0.7152, 0.0722][i]!, 0);
  for (const e of root.querySelectorAll('*')) {
    if (!visible(e) || e.closest('svg, noscript, [aria-hidden=true], .ghost')) continue;
    const style = getComputedStyle(e);
    const own = [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim());
    if (own && !['SELECT', 'OPTION', 'SCRIPT', 'STYLE'].includes(e.tagName)) {
      if (e.scrollWidth > e.clientWidth + 1 && style.overflowX !== 'visible' && style.overflowX !== 'auto' && style.display !== 'inline') bad.push(`text is cut off: ${name(e)}`);
      if (!e.closest(':disabled, .off, label:has(:disabled), fieldset:disabled')) {
        let back: Element | null = e;
        while (back && (rgb(getComputedStyle(back).backgroundColor)[3] ?? 1) < 0.99) back = back.parentElement;
        const [a, b] = [light(rgb(style.color)), light(back ? rgb(getComputedStyle(back).backgroundColor) : [255, 255, 255])];
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        const large = parseFloat(style.fontSize) >= 24 || (parseFloat(style.fontSize) >= 18.6 && Number(style.fontWeight) >= 700);
        if (ratio < (large ? 3 : 4.5)) bad.push(`text is hard to read (contrast ${ratio.toFixed(1)}): ${name(e)}`);
      }
      if (parseFloat(style.fontSize) < 14) bad.push(`text is smaller than 14px: ${name(e)}`);
    }
    if (e.matches('button, a[href], input, select, textarea')) {
      const label = e.getAttribute('aria-label') || (e as HTMLInputElement).labels?.[0]?.textContent || e.textContent || e.getAttribute('title');
      if (!label?.trim()) bad.push(`has no name for a screen reader: ${name(e)}`);
    }
  }
  // Something can hang over the left edge without making the page wider, so the width above does not show it.
  for (const e of root.querySelectorAll('button, a[href], input:not([type=hidden]), select, textarea, h1, h2, h3, summary')) {
    if (!visible(e)) continue;
    let box: Element | null = e.parentElement;
    while (box && !['auto', 'scroll'].includes(getComputedStyle(box).overflowX)) box = box.parentElement;
    const r = e.getBoundingClientRect();
    if (!box && (r.left < -1 || r.right > innerWidth + 1)) bad.push(`hangs over the edge (${Math.round(r.left)} to ${Math.round(r.right)} of ${innerWidth}): ${name(e)}`);
  }
  // Two things to click must not lie on top of each other.
  const targets = [...root.querySelectorAll('button, a[href], input:not([type=hidden]), select, textarea')].filter((e) => visible(e) && !e.closest('.save, .side, p')); // links in running text wrap, so their boxes may touch
  for (const [i, a] of targets.entries())
    for (const b of targets.slice(i + 1)) {
      if (a.contains(b) || b.contains(a)) continue;
      const [x, y] = [a.getBoundingClientRect(), b.getBoundingClientRect()];
      const [w, h] = [Math.min(x.right, y.right) - Math.max(x.left, y.left), Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top)];
      if (w > 3 && h > 3) bad.push(`overlap: ${name(a)} and ${name(b)}`);
    }
  return [...new Set(bad)];
}

async function look(page: Page, name: string) {
  // Times and ids differ on every run; the rest may not.
  await page.evaluate(() => {
    for (const e of document.querySelectorAll('[data-time]')) e.textContent = '12:00';
    for (const e of document.querySelectorAll('[data-id]')) e.textContent = 'id';
    (document.activeElement as HTMLElement)?.blur?.();
    document.getElementById('toast')?.replaceChildren();
  });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(150);
  const bad = await page.evaluate(inspect);
  say(!bad.length, `${name}: layout${bad.length ? `\n       ${bad.slice(0, 8).join('\n       ')}` : ''}`);
  const dialog = await page.locator('dialog[open]').count();
  const shot = await page.screenshot({ fullPage: !dialog, animations: 'disabled', caret: 'hide' });
  writeFileSync(`${out}${name}.png`, shot);
  const file = `${dir}${name}.png`;
  if (update) return mkdirSync(dir, { recursive: true }), writeFileSync(file, shot);
  if (!existsSync(file)) return console.log(`     ${name}: no picture to compare with for ${system}`);
  const [a, b] = [PNG.sync.read(readFileSync(file)), PNG.sync.read(shot)];
  if (a.width !== b.width || a.height !== b.height) return say(false, `${name}: was ${a.width}x${a.height}, is ${b.width}x${b.height}. See test/visual/output/${name}.png`);
  const diff = new PNG({ width: a.width, height: a.height });
  const share = pixelmatch(a.data, b.data, diff.data, a.width, a.height, { threshold: 0.2 }) / (a.width * a.height);
  if (share > 0.001) writeFileSync(`${out}${name}.diff.png`, PNG.sync.write(diff));
  say(share <= 0.001, `${name}: looks as before${share > 0.001 ? `; no, ${(share * 100).toFixed(2)}% is different. See test/visual/output/${name}.diff.png` : ''}`);
}

// Always the same day, or "recent" and "soon" would change the pictures. It is the day the policy list was reviewed.
const RealDate = Date;
const shift = RealDate.parse('2026-12-26T12:00:00Z') - RealDate.now();
globalThis.Date = class extends RealDate {
  constructor(...a: any[]) {
    super(...((a.length ? a : [Date.now()]) as [number]));
  }
  static override now = () => RealDate.now() + shift;
} as DateConstructor;
const { demo } = await import('./demo.ts');
const { start } = await import('../helpers.ts');
const shop = await demo();
const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), args: ['--no-sandbox', '--no-proxy-server', '--font-render-hinting=none', '--disable-lcd-text'] });
const open = async (width = 1360, height = 900, locale = 'en-US') => {
  const context = await browser.newContext({ viewport: { width, height }, locale, timezoneId: 'UTC', hasTouch: width < 600 });
  await context.clock.setFixedTime(Date.now()); // timers go on as usual
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (e) => say(false, `script error: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && !/status of 4|net::ERR_INTERNET_DISCONNECTED/.test(m.text()) && say(false, `console: ${m.text()}`));
  return page;
};
const join = async (page: Page, link: string) => {
  await page.goto(link);
  await page.getByLabel(/^Password/).fill('olive tree by the window');
  await page.getByText('Set password and sign in').click();
  await page.locator('h1', { hasText: 'Overview' }).waitFor();
};
const PAGES = ['Overview', 'Payments', 'Subscriptions', 'Chargebacks', 'Settlements', 'Routing', 'Channels', 'Webhooks', 'Policy updates', 'Activity', 'Staff'];
const to = async (page: Page, name: string) => {
  const menu = page.locator('.menu');
  if (await menu.isVisible()) await menu.click();
  await page.locator('nav').getByRole('button', { name }).click();
  await page.locator('h1', { hasText: name }).waitFor();
};
const slug = (s: string) => s.toLowerCase().replace(/\W+/g, '-');
/** Drag from the middle of one thing to a point in another, slowly enough to be a drag. */
async function drag(page: Page, from: ReturnType<Page['locator']>, target: ReturnType<Page['locator']>, at: { x: number; y: number }) {
  await from.scrollIntoViewIfNeeded();
  const [a, b] = [(await from.boundingBox())!, (await target.boundingBox())!];
  await page.mouse.move(a.x + Math.min(a.width / 2, 20), a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + 40, a.y + a.height / 2 + 6, { steps: 3 });
  await page.mouse.move(b.x + b.width * at.x, b.y + b.height * at.y, { steps: 8 });
}

try {
  // -------------------------------------------------------------- dashboard, as an admin
  const page = await open();
  await page.goto(shop.link);
  await page.getByText('Welcome, Ana Silva').waitFor();
  await look(page, 'sign-in');
  const seen = await page.evaluate(() => new Date().toISOString()); 
  say(seen.startsWith('2026-12-26'), `the page lives on the fixed day (${seen})`);
  await join(page, shop.link);
  for (const name of PAGES) {
    await to(page, name);
    await look(page, slug(name));
  }

  await to(page, 'Payments');
  await page.getByText('Six lemon trees').click();
  await page.locator('.timeline').waitFor();
  const story = await page.locator('.timeline li strong').allTextContents();
  say(story[0] === 'Payment created' && story.filter((x) => x === 'Captured in part').length === 2, `payment: the story is in order (${story.join(' > ')})`);
  await look(page, 'payment');
  await page.getByRole('button', { name: 'Capture', exact: true }).click();
  await page.locator('dialog .about').waitFor();
  await look(page, 'capture');
  await page.getByLabel(/^Amount/).fill('60');
  await page.getByLabel('Keep it on hold').check();
  await page.locator('dialog').getByRole('button', { name: 'Capture €60.00' }).click();
  await page.getByText('€380.00', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Refund more' }).click();
  await page.getByLabel(/^Amount/).fill('999');
  await page.locator('dialog .btn:not(.plain)').click();
  say(await page.locator('dialog').isVisible(), 'refund: more than was collected is refused');
  await page.getByLabel(/^Amount/).fill('340');
  await page.locator('dialog .btn:not(.plain)').click();
  await page.getByText('is already refunded or on its way. If that').waitFor();
  await page.getByLabel('This is another refund').check();
  await look(page, 'refund-more');
  await page.locator('dialog .btn:not(.plain)').click();
  await page.getByText('€380.00', { exact: true }).nth(1).waitFor();
  say(true, 'payment: captured another part, then refunded everything collected');

  await to(page, 'Chargebacks');
  await page.getByRole('button', { name: 'Answer', exact: true }).click();
  await page.getByLabel('Your side of the story').fill('Delivered and signed for.');
  await page.locator('dialog input[type=file]').setInputFiles({ name: 'proof.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 proof') });
  await page.getByText('proof.pdf').waitFor();
  await look(page, 'answer-chargeback');
  await page.locator('dialog').getByRole('button', { name: 'Send' }).click();
  await page.locator('.badge', { hasText: 'Under review' }).first().waitFor();
  say((await page.locator('.defence').first().textContent())!.includes('by Ana Silva'), 'chargeback: the answer is logged with a name');

  await to(page, 'Settlements');
  await page.getByText('payout-week-2.csv').click();
  await page.getByText('Not one of ours').waitFor();
  await look(page, 'settlement');
  await to(page, 'Settlements');
  await page.locator('.dropfile input').setInputFiles({ name: 'other.csv', mimeType: 'text/csv', buffer: Buffer.from('Ref;Kind;Total;Cur\nabc;sale;5,00;EUR\n') });
  await page.getByLabel('Channel it came from').selectOption('simulator');
  await page.locator('dialog').getByRole('button', { name: 'Import' }).click();
  await page.getByText('We do not know this layout').waitFor();
  await page.getByLabel('Payment reference').selectOption('Ref');
  await page.getByLabel(/^Amount/).selectOption('Total');
  await page.getByLabel(/^Currency/).selectOption('Cur');
  await page.getByLabel(/^Kind/).selectOption('Kind');
  await look(page, 'settlement-columns');
  await page.locator('dialog').getByRole('button', { name: 'Import' }).click();
  await page.locator('h1', { hasText: 'other.csv' }).waitFor();
  say(true, 'settlement: a file with an unknown layout is imported after naming the columns');

  // -------------------------------------------------------------- drag and drop
  await to(page, 'Routing');
  const rules = () => page.locator('.stop h2').allTextContents();
  const route = async (n: number) => (await page.locator('.track .path').nth(n).locator('.chan').allTextContents()).map((t) => t.replace('×', ''));
  await drag(page, page.locator('.handle').nth(1), page.locator('.stop').nth(1), { x: 0.3, y: 0.1 });
  await look(page, 'dragging-a-rule');
  await page.mouse.up();
  say((await rules())[0] === 'Large commercial cards', `drag: a rule moves to the top (${(await rules()).join(', ')})`);
  await drag(page, page.locator('.tray .chan', { hasText: 'Klarna' }), page.locator('.track .path').nth(0), { x: 0.02, y: 0.5 });
  await page.mouse.up();
  say((await route(0)).join() === 'Klarna,Adyen,Simulator', `drag: a channel lands where it is dropped (${await route(0)})`);
  await drag(page, page.locator('.track .path').nth(0).locator('.chan').nth(2), page.locator('.track .path').nth(0).locator('.chan').nth(1), { x: 0.1, y: 0.5 });
  await page.mouse.up();
  say((await route(0)).join() === 'Klarna,Simulator,Adyen', `drag: channels change places (${await route(0)})`);
  await drag(page, page.locator('.track .path').nth(0).locator('.chan').nth(0), page.locator('.tester'), { x: 0.5, y: 0.9 });
  await page.mouse.up();
  say((await route(0)).join() === 'Simulator,Adyen', `drag: letting go outside removes it (${await route(0)})`);
  await page.locator('.handle').nth(0).focus();
  await page.keyboard.press('ArrowDown');
  say((await rules())[1] === 'Large commercial cards', 'keyboard: the arrow keys move a rule too');
  await look(page, 'routing-changed');
  await page.getByRole('button', { name: 'Edit France and Germany' }).click();
  await look(page, 'edit-rule');
  await page.getByLabel('3D Secure, where').selectOption('after_decline');
  await page.locator('dialog').getByRole('button', { name: 'Done' }).click();
  await page.getByText('Asks for 3D Secure once a card was declined').waitFor();
  await page.getByText('Save routing').click();
  await page.getByText('Routing saved').waitFor();
  const saved = (await shop.get('/v1/routing')).body.rules.map((r: any) => [r.name, r.route?.join()]);
  say(JSON.stringify(saved[1]) === '["Large commercial cards","simulator,adyen"]', `drag: saved on the server (${JSON.stringify(saved)})`);

  await to(page, 'Channels');
  await page.getByRole('button', { name: 'Edit Simulator' }).click();
  await look(page, 'edit-channel');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await to(page, 'Staff');
  await page.getByRole('button', { name: 'Add a person' }).click();
  await look(page, 'add-person');

  await page.getByRole('button', { name: 'Cancel' }).click();

  // -------------------------------------------------------------- subscriptions and webhooks
  await to(page, 'Subscriptions');
  await page.getByText('Garden care').click();
  await page.getByText('The card was reported stolen').waitFor();
  await look(page, 'subscription-unpaid');
  await to(page, 'Subscriptions');
  await page.getByText('Flower box').click();
  await page.getByRole('button', { name: 'Cancel subscription' }).click();
  await look(page, 'cancel-subscription');
  await page.locator('dialog').getByRole('button', { name: 'Cancel subscription' }).click();
  await page.getByText('Ends', { exact: true }).waitFor();
  say(true, 'subscription: canceled for the end of the period');

  const got: string[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    got.push(JSON.parse(body).type);
    res.end();
  }).listen(4010, 'localhost');
  await to(page, 'Webhooks');
  await page.getByRole('button', { name: 'Add a webhook' }).click();
  await page.getByLabel('Web address on your server').fill('http://localhost:4010/hooks');
  await page.getByLabel('Only these').check();
  await page.locator('dialog').getByRole('button', { name: 'Add webhook' }).click();
  await page.getByText('Choose at least one event').waitFor();
  await page.locator('fieldset', { hasText: 'Refunds' }).getByLabel('Succeeded').check();
  await look(page, 'add-webhook');
  await page.locator('dialog').getByRole('button', { name: 'Add webhook' }).click();
  await page.getByText('Your signing secret').waitFor();
  say(/^whsec_/.test(await page.getByRole('textbox', { name: 'Signing secret' }).inputValue()), 'webhook: the secret is shown once');
  await page.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('button', { name: 'Send a test' }).click();
  await page.getByText('Test message').first().waitFor();
  await page.locator('td').getByText('Delivered', { exact: true }).waitFor();
  say(got.join() === 'webhook.test', `webhook: a test arrives (${got})`);
  server.close();
  await to(page, 'Webhooks');
  await page.getByText('Order system').click();
  await page.getByText('It answered 503').waitFor();
  await look(page, 'webhook');

  const ask = (await shop.get('/v1/routing')).body.rules[0];
  say(ask.three_d_secure === 'after_decline', 'rule: 3D Secure after a decline is saved');
  const held = (await shop.post('/v1/payments', { amount: 7_700, currency: 'EUR', country: 'US', description: 'Watering can', capture_method: 'manual', channel: 'simulator', payment_method: { token: 'sim_success' } })).body;
  await to(page, 'Payments');
  await page.getByText('€77.00').click();
  await page.getByRole('button', { name: 'Cancel payment' }).click();
  await page.getByLabel('Keep the checkout open').check();
  await look(page, 'release-hold');
  await page.locator('dialog').getByRole('button', { name: 'Cancel payment' }).click();
  await page.getByText('Hold released by Ana Silva').waitFor();
  say((await shop.get(`/v1/payments/${held.id}`)).body.status === 'requires_payment_method', 'payment: hold released, checkout still open');

  // A channel that only accepts a capture, then says no; and a refund that failed.
  const sim: any = shop.registry.get('simulator', 'test');
  const real = [sim.capture, sim.refund];
  sim.capture = async ({ reference }: any) => ({ reference, status: 'processing' });
  sim.refund = async ({ refundId }: any) => ({ reference: `f_${refundId}`, status: 'failed', error: { code: 'x', message: 'The account is closed' } });
  const slow = (await shop.post('/v1/payments', { amount: 8_800, currency: 'EUR', country: 'US', description: 'Hedge cutter', capture_method: 'manual', channel: 'simulator', payment_method: { token: 'sim_success' } })).body;
  await shop.post(`/v1/payments/${slow.id}/capture`);
  await to(page, 'Payments');
  await page.getByText('€88.00').click();
  await page.getByText('Nothing is collected yet').waitFor();
  await look(page, 'capture-pending');
  await shop.service.handleEvent('simulator', 'test', { type: 'operation_failed', operation: 'capture', reference: slow.reference, error: { code: 'x', message: 'The hold has expired' } });
  await to(page, 'Payments');
  await page.getByText('€88.00').click();
  await page.getByText('The capture did not work').waitFor();
  await look(page, 'capture-failed');
  const owed = (await shop.post('/v1/payments', { amount: 9_900, currency: 'EUR', country: 'US', description: 'Rain barrel', channel: 'simulator', payment_method: { token: 'sim_success' } })).body;
  await shop.post('/v1/refunds', { payment: owed.id });
  [sim.capture, sim.refund] = real;
  await to(page, 'Overview');
  await page.locator('.todo button', { hasText: 'refund that failed' }).click();
  await page.getByText('Rain barrel').click();
  await page.getByRole('button', { name: 'I paid it back another way' }).click();
  await page.locator('dialog .about').waitFor();
  await look(page, 'refund-paid-back');
  await page.locator('dialog').getByRole('button', { name: 'It is paid back' }).click();
  await page.getByText('Marked as paid back another way by Ana Silva').waitFor();
  await to(page, 'Overview');
  say(!(await page.locator('.todo', { hasText: 'refund that failed' }).count()), 'payment: a refund paid back another way is no longer asked for');
  await to(page, 'Payments');
  await page.getByRole('button', { name: 'Show all payments' }).click();
  await page.getByText('Rain barrel').waitFor();

  const fresh = await start({ DATABASE_URL: ':memory:' });
  const first = await open();
  await first.goto(`${fresh.url}/dashboard`);
  await first.getByText('Nobody has an account yet').waitFor();
  await look(first, 'first-run');
  await fresh.stop();

  // -------------------------------------------------------------- without permission, and on a phone
  const viewer = await open();
  await join(viewer, shop.viewer);
  await to(viewer, 'Payments');
  await viewer.locator('tr.click').first().click();
  await viewer.locator('.timeline').waitFor();
  say(!(await viewer.getByRole('button', { name: /^Refund/ }).count()), 'viewer: no refund button');
  await to(viewer, 'Routing');
  say(!(await viewer.locator('.tray, .handle').count()), 'viewer: nothing to drag');

  const phone = await open(390, 844);
  await phone.context().addCookies((await page.context().cookies()).map((c) => c));
  await phone.goto(`${shop.url}/dashboard`);
  await phone.locator('h1', { hasText: 'Overview' }).waitFor();
  await phone.locator('.menu').click();
  await look(phone, 'phone-menu');
  await phone.locator('.menu').click();
  for (const name of PAGES) {
    await to(phone, name);
    await look(phone, `phone-${slug(name)}`);
  }

  await to(phone, 'Payments');
  await phone.locator('tr.click', { hasText: 'Flower box' }).first().click();
  await phone.locator('.timeline').waitFor();
  await phone.getByRole('button', { name: 'Refund', exact: true }).click();
  await phone.locator('dialog').getByLabel(/^Amount/).fill('5');
  await look(phone, 'phone-refund');
  await phone.getByRole('button', { name: 'Cancel', exact: true }).click();

  // What each kind of worker looks for: a file for the books, one case, a fee in two currencies.
  await to(page, 'Payments');
  await page.getByRole('button', { name: 'Download as CSV' }).click();
  await page.locator('dialog table').waitFor();
  await look(page, 'download');
  await page.getByRole('button', { name: 'Close' }).click();
  await to(page, 'Chargebacks');
  await page.getByLabel(/^Show/).selectOption('won');
  await page.getByText('Showing 1 of 1 chargeback').waitFor();
  await look(page, 'chargebacks-won');

  // -------------------------------------------------------------- checkout
  const pay = async (more: object) => (await shop.post('/v1/payments', { amount: 34_000, currency: 'EUR', country: 'FR', description: 'Oak table', order_id: 'O-1', channels: ['simulator'], ...more })).body;
  const here = (url: string) => shop.url + url.slice(url.indexOf('/pay/'));
  const buyer = await open(900, 900);
  let asked = '';
  buyer.on('request', (r) => (asked += `${r.url()} ${r.postData() ?? ''}\n`));
  const p = await pay({ max_installments: 12 });
  await buyer.goto(here(p.checkout_url));
  await buyer.getByLabel('Card number', { exact: true }).last().waitFor();
  await look(buyer, 'checkout-empty');
  await buyer.getByRole('button', { name: /^Pay/ }).click();
  await buyer.getByText('Enter your card number.').waitFor();
  const type = async (page: Page, number: string) => {
    await page.locator('.card-form input').nth(0).pressSequentially(number);
    await page.locator('.card-form input').nth(1).pressSequentially('1234');
    await page.locator('.card-form input').nth(2).pressSequentially('123');
  };
  await type(buyer, '4000002500001001');
  await buyer.getByText('Your card has two brands').waitFor();
  say(!(await buyer.getByText('Enter your card number.').isVisible()), 'checkout: the message goes away once it is put right');
  await buyer.getByLabel('How to pay').selectOption('6');
  await look(buyer, 'checkout-two-brands');
  await buyer.getByLabel('Visa').check();
  await buyer.getByRole('button', { name: 'Confirm 6 payments' }).click();
  await buyer.getByText('Payment complete').waitFor();
  const done = (await shop.get(`/v1/payments/${p.id}`)).body;
  say(done.card.network === 'visa' && done.installments === 6 && done.card.last4 === '1001', `checkout: brand and installments arrive (${JSON.stringify(done.card)}, ${done.installments})`);
  say(!asked.replace(/\s/g, '').includes('4000002500001001'), 'checkout: the card number never left the browser');
  await look(buyer, 'checkout-paid');

  const states: [string, any][] = [
    ['held', await pay({ capture_method: 'manual', channel: 'simulator', payment_method: { token: 'sim_success' } })],
    ['partly', await pay({ capture_method: 'manual', channel: 'simulator', payment_method: { token: 'sim_success' } })],
  ];
  await shop.post(`/v1/payments/${states[1]![1].id}/capture`, { amount: 10_000 });
  for (const [name, p] of states) {
    await buyer.goto('about:blank');
    await buyer.goto(here(p.checkout_url));
    await buyer.locator('#result').waitFor();
    await look(buyer, `checkout-${name}`);
  }
  // The connection drops just after paying.
  const lost = await pay({});
  await buyer.goto('about:blank');
  await buyer.goto(here(lost.checkout_url));
  await buyer.locator('.card-form input').first().waitFor();
  await type(buyer, '4242424242424242');
  await buyer.route('**/checkout/**', (r) => r.abort('internetdisconnected'));
  await buyer.getByRole('button', { name: /^Pay/ }).click();
  await buyer.getByText('Do not pay again').waitFor();
  await look(buyer, 'checkout-unsure');
  await buyer.unroute('**/checkout/**');
  await buyer.getByText('You have not been charged. Try again.').waitFor();
  say(await buyer.getByRole('button', { name: /^Pay/ }).isEnabled(), 'checkout: back online, it says that nothing was sent and lets the customer try again');
  for (const [locale, word] of [['zh-CN', '卡号'], ['es-MX', 'Número de tarjeta'], ['pt-BR', 'Número do cartão'], ['fr-FR', 'Numéro de carte'], ['de-DE', 'Kartennummer']] as const) {
    const foreign = await open(390, 844, locale);
    const p = await pay({ max_installments: 12, order_id: 'O-1' });
    await foreign.goto(here(p.checkout_url));
    await foreign.locator('.card-form input').first().waitFor();
    await type(foreign, '4242424242424242');
    await foreign.locator('.card-form select').selectOption('12');
    say((await foreign.locator('.card-form').innerText()).includes(word), `checkout in ${locale}`);
    await look(foreign, `checkout-${locale.slice(0, 2)}`);
    await foreign.locator('#submit').click();
    await foreign.locator('#result').waitFor();
    await look(foreign, `checkout-${locale.slice(0, 2)}-paid`);
  }

  const sub = (await shop.post('/v1/subscriptions', { amount: 1_900, currency: 'EUR', interval: 'month', description: 'Flower box' })).body;
  const joiner = await open(900, 900);
  await joiner.goto(here(sub.checkout_url));
  await joiner.getByLabel('Card number', { exact: true }).last().waitFor();
  await type(joiner, '4242424242424242');
  await look(joiner, 'checkout-subscription');
  await joiner.getByRole('button', { name: /^Pay/ }).click();
  await joiner.getByText('Payment complete').waitFor();
  const running = (await shop.get(`/v1/subscriptions/${sub.id}`)).body;
  say(running.status === 'active' && running.charges === 1, `checkout: the subscription runs (${running.status})`);
  await look(joiner, 'checkout-subscribed');
  await joiner.getByRole('button', { name: 'Cancel subscription' }).click();
  await joiner.getByRole('button', { name: 'Yes, cancel it' }).click();
  await joiner.getByText('Your subscription is canceled').waitFor();
  say((await shop.get(`/v1/subscriptions/${sub.id}`)).body.cancel_at_period_end, 'receipt: the customer cancels the subscription for the end of the period');

  const small = await open(390, 844);
  await small.goto(here((await pay({ max_installments: 12 })).checkout_url));
  await small.getByLabel('Card number', { exact: true }).last().waitFor();
  await type(small, '4000000000009995');
  await look(small, 'phone-checkout');
  await small.getByRole('button', { name: /^Pay/ }).click();
  await small.getByText('There is not enough money on this card').waitFor();
  await look(small, 'phone-checkout-declined');

  // -------------------------------------------------------------- the product website
  const site = createServer((req, res) => {
    const name = req.url === '/' ? 'index.html' : req.url!.slice(1);
    try {
      res.writeHead(200, { 'content-type': name.endsWith('.png') ? 'image/png' : 'text/html' }).end(readFileSync(new URL(`../../site/${name}`, import.meta.url)));
    } catch {
      res.writeHead(404).end();
    }
  }).listen(4011, 'localhost');
  for (const width of [1360, 768, 390, 320]) {
    const visitor = await open(width, 844);
    await visitor.route(/fonts\.g/, (r) => r.fulfill({ contentType: 'text/css', body: '' }));
    await visitor.goto('http://localhost:4011/');
    await visitor.waitForTimeout(200);
    say(!(await visitor.evaluate(inspect)).length, `website at ${width}px: layout ${(await visitor.evaluate(inspect)).slice(0, 5).join('; ')}`);
    if (width < 860) {
      await visitor.locator('.menu summary').click();
      const bad = (await visitor.evaluate(inspect)).filter((b) => !/^overlap/.test(b)); // an open menu lies on the page
      say(!bad.length, `website at ${width}px: the open menu ${bad.slice(0, 3).join('; ')}`);
    }
  }
  site.close();
} catch (e: any) {
  say(false, `stopped: ${e.message}`);
} finally {
  await browser.close();
  await shop.stop();
}
console.log(problems.length ? `\n${problems.length} problems` : '\nEverything looks right');
process.exit(problems.length ? 1 : 0);
