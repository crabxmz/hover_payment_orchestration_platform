/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Page } from 'playwright-core';
import { Staff } from '../../src/core/staff.ts';
import { KEY, start } from '../helpers.ts';

/**
 * The 19 findings of the product review of 30 December 2026, played through by a person's hands in a real browser.
 * Each one is about what somebody is told, compared with what the server knows. Most start where the other tests stop:
 * the server did its work, and the browser never heard about it.
 *
 *   npm run test:review            all
 *   npm run test:review -- 01 02   only these
 */
const only = process.argv.slice(2).filter((a) => /^\d+$/.test(a));
const out = new URL('./output/', import.meta.url).pathname;
mkdirSync(out, { recursive: true });
const failed: string[] = [];
const say = (id: string, ok: boolean, text: string) => (console.log(`${ok ? 'ok  ' : 'FAIL'} ${id} ${text}`), ok || failed.push(`${id} ${text}`));

const freePort = async () => {
  const s = createServer().listen(0);
  await new Promise((r) => s.once('listening', r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
};
const [port, shopPort, sitePort] = [await freePort(), await freePort(), await freePort()];
const base = `http://localhost:${port}`;
const shopUrl = `http://localhost:${shopPort}`;
const s = await start({ DATABASE_URL: ':memory:', BASE_URL: base, MERCHANT_NAME: 'Nightline', MERCHANT_CONTACT: 'help@nightline.example', EMBED_ORIGINS: `${shopUrl},http://localhost:${sitePort}`, MOLLIE_TEST_API_KEY: 'test_x' }, { port });
await s.put('/v1/channels/simulator', { installments: 12 });
await s.put('/v1/channels/mollie', { active: false });
const example = spawn(process.execPath, ['examples/shop.ts'], { cwd: new URL('../../', import.meta.url).pathname, env: { ...process.env, TEST_API_KEY: KEY, BASE_URL: base, SHOP_PORT: String(shopPort) }, stdio: 'ignore' });
let hostPage = '';
const website = createServer(async (req, res) => {
  if (req.url === '/host') return void res.writeHead(200, { 'content-type': 'text/html' }).end(hostPage);
  const name = new URL(req.url!, 'http://x').pathname.slice(1) || 'index.html';
  const body = await readFile(new URL(`../../site/${name}`, import.meta.url)).catch(() => null);
  res.writeHead(body ? 200 : 404, { 'content-type': name.endsWith('.html') ? 'text/html' : name.endsWith('.png') ? 'image/png' : 'text/javascript' }).end(body);
}).listen(sitePort);

const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), args: ['--no-sandbox', '--no-proxy-server'] });
const open = async (o: { width?: number; height?: number; locale?: string; zone?: string } = {}) => {
  const context = await browser.newContext({ viewport: { width: o.width ?? 1360, height: o.height ?? 900 }, locale: o.locale ?? 'en-US', timezoneId: o.zone ?? 'UTC' });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  return page;
};
const read = async (id: string) => (await s.get(`/v1/payments/${id}`)).body;
const make = async (more: object = {}) => (await s.post('/v1/payments', { amount: 8_400, currency: 'EUR', country: 'DE', description: 'Two tickets, Berlin to Prague', channels: ['simulator'], ...more })).body;
const paid = (more: object = {}, token = 'sim_success.visa.credit.DE.4242') => make({ channel: 'simulator', payment_method: { token }, ...more });
const text = (page: Page, sel = 'body') => page.locator(sel).innerText();
const soon = (page: Page, sel: string, ms = 6000) => page.locator(sel).first().waitFor({ timeout: ms }).then(() => true, () => false);
const until = async (ok: () => Promise<boolean>, ms = 9000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (await ok().catch(() => false)) return true;
  return false;
};
const typeCard = async (page: Page | ReturnType<Page['frameLocator']>, number = '4242424242424242') => {
  const f = page.locator('.card-form input');
  await f.nth(0).fill('');
  await f.nth(0).pressSequentially(number);
  await f.nth(1).fill('');
  await f.nth(1).pressSequentially('1234');
  await f.nth(2).fill('123');
};
/** The server gets the request and does the work; the answer never comes back. `after`: these fail too, as with no network. */
const loseReply = async (page: Page, url: RegExp, after: RegExp) => {
  let sent = 0;
  let cut = false;
  const on = async (r: any) => {
    const path = new URL(r.request().url()).pathname;
    if (r.request().method() === 'POST' && url.test(path)) {
      sent++;
      cut = true;
      await r.fetch().catch(() => {});
      return r.abort('internetdisconnected');
    }
    return cut && after.test(path) ? r.abort('internetdisconnected') : r.fallback();
  };
  await page.context().route('**/*', on);
  return { sent: () => sent, back: () => page.context().unroute('**/*', on) };
};

const { token } = await new Staff(s.db).grant({ email: 'ana@example.com', name: 'Ana Silva', role: 'admin', money: true });
const desk = await open();
await desk.goto(`${base}/dashboard#invite=${token}`);
await desk.getByLabel(/^Password/).fill('olive tree by the window');
await desk.getByText('Set password and sign in').click();
await desk.locator('h1', { hasText: 'Overview' }).waitFor();
const cookies = await desk.context().cookies();
const staffPage = async (o: Parameters<typeof open>[0] = {}) => {
  const p = await open(o);
  await p.context().addCookies(cookies);
  return p;
};
const visit = async (page: Page, where: string) => {
  await page.goto('about:blank');
  await page.goto(`${base}/dashboard#${where}`);
  await page.locator('main h1').waitFor();
};
const submit = (page: Page) => page.locator('dialog[open] footer .btn:not(.plain)');
const refundButton = (page: Page) => page.locator('.head').getByRole('button', { name: /refund/i }).first();
const refunds = async (id: string) => (await s.get(`/v1/refunds?payment=${id}`)).body.data as any[];
const seconds = () => Math.floor(Date.now() / 1000);

const checks: Record<string, () => Promise<void>> = {
  /** Pay, lose the answer, come back, reload the shop, pay again if the shop lets me. */
  '01': async () => {
    const page = await open({ width: 900 });
    const events: string[] = [];
    await page.exposeFunction('heard', (t: string) => events.push(t));
    await page.addInitScript(() => addEventListener('DOMContentLoaded', () => ['ready', 'paid', 'failed', 'invalid', 'unknown', 'processing', 'unavailable'].forEach((t) => document.addEventListener(t, (e) => e.target instanceof HTMLElement && e.target.localName === 'hover-checkout' && (window as any).heard(t), true))));
    if (!(await until(async () => (await fetch(shopUrl)).ok))) throw new Error('the shop does not start');
    await page.goto(shopUrl);
    const frame = page.frameLocator('hover-checkout iframe');
    await frame.locator('.card-form input').first().waitFor();
    const before = (await s.get('/v1/payments?limit=100')).body.data.map((p: any) => p.id);
    await typeCard(frame);
    const net = await loseReply(page, /\/confirm$/, /^\/checkout\//);
    await frame.locator('#submit').click();
    await page.waitForTimeout(1500);
    const said = await frame.locator('main').innerText();
    const button = frame.locator('#submit');
    const canPay = (await button.isVisible()) && (await button.isEnabled());
    await page.screenshot({ path: `${out}01.png` });
    say('01', !canPay && !/failed to fetch/i.test(said), `answer lost: the button is ${canPay ? 'open to press again' : 'locked'}, the customer reads "${/failed to fetch/i.exec(said)?.[0] ?? /[^\n]*again[^\n]*/i.exec(said)?.[0] ?? said.slice(0, 80)}"`);
    say('01', !events.includes('failed'), `answer lost: the shop hears ${events.join(', ')}`);
    await net.back();
    // The customer waits: the page must find out by itself.
    say('01', await until(async () => events.includes('paid') || page.url().includes('/thanks'), 12_000), 'back online: the page finds the payment by itself');
    // Or reloads the shop, goes back, opens a second tab. Same basket.
    const buyAgain = async (p: Page) => {
      await p.goto(shopUrl);
      const f = p.frameLocator('hover-checkout iframe');
      if (!(await f.locator('.card-form input').first().waitFor({ timeout: 2500 }).then(() => true, () => false))) return;
      await typeCard(f);
      await f.locator('#submit').click();
      await p.waitForTimeout(1200);
    };
    await buyAgain(page);
    const tab = await page.context().newPage();
    await buyAgain(tab);
    const all = (await s.get('/v1/payments?limit=100')).body.data.filter((p: any) => p.description?.startsWith('Olive tree'));
    const won = all.filter((p: any) => p.status === 'succeeded');
    say('01', won.length === 1, `reload, and a second tab: ${won.length} successful payment(s) for one $32 tree, $${won.length * 32} collected`);
    // A new order on purpose still works.
    const again = page.getByRole('link', { name: /another/i });
    if (await again.count()) {
      await again.first().click();
      const f = page.frameLocator('hover-checkout iframe');
      await f.locator('.card-form input').first().waitFor();
      await typeCard(f);
      await f.locator('#submit').click();
      await page.waitForURL(/thanks/);
      const now = (await s.get('/v1/payments?limit=100')).body.data.filter((p: any) => p.description?.startsWith('Olive tree') && p.status === 'succeeded');
      say('01', now.length === 2, `a second order made on purpose is paid (${now.length})`);
    }
    void before;
    await page.context().close();
  },

  /** Refund 10, lose the answer, close, open again, refund 10. */
  '02': async () => {
    for (const how of ['reopen', 'reload', 'other browser'] as const) {
      const p = await paid();
      let page = await staffPage();
      await visit(page, `payments/${p.id}`);
      await refundButton(page).click();
      await page.locator('dialog').getByLabel(/^Amount/).fill('10');
      const net = await loseReply(page, /\/refund$/, /^\/dashboard\//);
      await submit(page).click();
      await page.waitForTimeout(700);
      if (how === 'reopen') await page.screenshot({ path: `${out}02.png` });
      const cancel = page.locator('dialog[open] .btn.plain');
      if (await cancel.count()) await cancel.first().click();
      await net.back();
      if (how === 'reload') await visit(page, `payments/${p.id}`);
      if (how === 'other browser') {
        page = await staffPage();
        await visit(page, `payments/${p.id}`);
      }
      await page.waitForTimeout(600);
      await refundButton(page).click();
      await page.locator('dialog[open]').waitFor();
      const most = /up to (\S+)/.exec(await text(page, 'dialog'))?.[1];
      await page.locator('dialog').getByLabel(/^Amount/).fill('10');
      await submit(page).click();
      await page.waitForTimeout(600);
      const list = await refunds(p.id);
      say('02', list.length === 1 && most === '€74.00', `${how}: ${list.length} refund(s), €${list.reduce((n, r) => n + r.amount, 0) / 100} in all; the dialog offers up to ${most}`);
      if (list.length > 1) continue;
      const more = page.locator('dialog').getByLabel(/another refund/i);
      await more.check();
      await submit(page).click();
      say('02', await until(async () => (await refunds(p.id)).length === 2), `${how}: a second refund made on purpose goes through`);
      await page.context().close();
    }
  },

  /** What the customer reads, next to what was collected. */
  '03': async () => {
    const look = async (p: any) => {
      const page = await open({ width: 700 });
      await page.goto(p.checkout_url);
      await page.locator('#result').waitFor();
      const t = (await text(page, '#result')).replace(/\s+/g, ' ');
      await page.screenshot({ path: `${out}03.png` });
      await page.context().close();
      return t;
    };
    const p = await paid({ capture_method: 'manual' });
    let t = await look(p);
    say('03', /not been charged/i.test(t) && !/payment complete/i.test(t), `held 84, collected 0: "${t}"`);
    await s.post(`/v1/payments/${p.id}/capture`, { amount: 3000 });
    t = await look(p);
    say('03', /€30\.00/.test(t) && /€54\.00/.test(t) && !/84\.00 has been paid/.test(t), `collected 30, released 54: "${t}"`);
    await s.post('/v1/refunds', { payment: p.id });
    t = await look(p);
    say('03', /refund/i.test(t) && /€30\.00/.test(t) && /help@nightline/.test(t), `refunded 30: "${t}"`);
  },

  /** The channel has only accepted the refund. */
  '04': async () => {
    const ch: any = s.registry.get('simulator', 'test');
    const real = [ch.refund, ch.retrieveRefund];
    ch.refund = async ({ refundId }: any) => ({ reference: `slow_${refundId}`, status: 'pending' });
    ch.retrieveRefund = async ({ reference }: any) => ({ reference, status: 'failed', error: { code: 'refund_declined', message: 'The bank turned the refund down' } });
    try {
      const p = await paid({ description: 'Slow refund', order_id: 'slow-1' });
      await visit(desk, `payments/${p.id}`);
      await refundButton(desk).click();
      await desk.locator('dialog').getByLabel(/^Amount/).fill('84');
      await submit(desk).click();
      await desk.locator('dialog').waitFor({ state: 'detached' });
      await desk.waitForTimeout(500);
      const badge = await text(desk, '.head .badge');
      const toast = await text(desk, '#toast');
      const csv = async () => (await (await fetch(`${base}/dashboard/payments.csv?search=slow-1`, { headers: { 'x-hover-dashboard': 'test', cookie: cookies.map((c) => `${c.name}=${c.value}`).join('; ') } })).text()).replace('\uFEFF', '').trim().split('\r\n').map((l) => l.split(','));
      const cell = async (k: string) => ((c) => c[1]?.[c[0]!.indexOf(k)])(await csv());
      say('04', !/^refunded$/i.test(badge) && !/^done$/i.test(toast), `still pending: the page says "${badge}", the message "${toast}"`);
      say('04', (await cell('refunded')) === '0.00' && (await cell('refund_pending')) === '84.00', `still pending: the file says refunded ${await cell('refunded')}, pending ${await cell('refund_pending')}`);
      say('04', (await s.post('/v1/refunds', { payment: p.id, amount: 1 })).status === 400, 'still pending: the amount stays reserved');
      const [r] = await refunds(p.id);
      await s.post(`/v1/refunds/${r.id}/sync`);
      await visit(desk, `payments/${p.id}`);
      say('04', /failed/i.test(await text(desk, 'aside')) && (await cell('refund_failed')) === '84.00' && (await read(p.id)).amount_refunded === 0, `turned down: the page and the file say so (failed ${await cell('refund_failed')})`);
    } finally {
      [ch.refund, ch.retrieveRefund] = real;
    }
  },

  '05': async () => {
    for (const [currency, amount, typed] of [['JPY', 5000, '100.6'], ['USD', 5000, '10.999']] as const) {
      const p = await paid({ currency, amount });
      await visit(desk, `payments/${p.id}`);
      await refundButton(desk).click();
      await desk.locator('dialog').getByLabel(/^Amount/).fill(typed);
      await submit(desk).click();
      await desk.waitForTimeout(500);
      const [r] = await refunds(p.id);
      say('05', !r, `${typed} ${currency}: ${r ? `refunded ${currency === 'JPY' ? r.amount : r.amount / 100}` : `refused, "${await desk.locator('dialog [role=alert]').innerText()}"`}`);
      if (r) continue;
      await desk.locator('dialog').getByLabel(/^Amount/).fill('12');
      say('05', /12/.test(await submit(desk).innerText()), `the button repeats it: "${await submit(desk).innerText()}"`);
      await desk.locator('dialog .btn.plain').first().click();
    }
  },

  '06': async () => {
    const p = await make({ amount: 12_000, max_installments: 12 });
    const page = await open({ width: 390, height: 844 });
    await page.goto(p.checkout_url);
    await page.locator('.card-form input').first().waitFor();
    await typeCard(page);
    await page.locator('.card-form select').selectOption('12');
    const cut = await page.locator('.card-form select').evaluate((e: HTMLSelectElement) => {
      const c = document.createElement('canvas').getContext('2d')!;
      c.font = getComputedStyle(e).font;
      return c.measureText(e.selectedOptions[0]!.text).width + 40 > e.clientWidth;
    });
    const form = (await text(page, '#pay')).replace(/\s+/g, ' ');
    const button = await text(page, '#submit');
    await page.screenshot({ path: `${out}06.png`, fullPage: true });
    say('06', !cut && !/^Pay €120\.00$/.test(button) && /€12\.00/.test(form) && /€132\.00/.test(form.replace(/12 monthly.*?total/, '')), `12 parts: the choice is ${cut ? 'cut off' : 'readable'}, the button says "${button}"`);
    await page.locator('#submit').click();
    await page.locator('#result').waitFor();
    const t = (await text(page, '#result')).replace(/\s+/g, ' ');
    say('06', /€132\.00/.test(t) && /€11\.00/.test(t), `the receipt: "${t}"`);
    await page.context().close();
  },

  '07': async () => {
    const host = async (p: any, block?: RegExp) => {
      const page = await open({ width: 700 });
      if (block) await page.route(block, (r) => r.abort());
      hostPage = `<hover-checkout url="${p.checkout_url}"></hover-checkout><script>window.got=[];for(const t of ['ready','failed','invalid','unknown','unavailable','error'])document.querySelector('hover-checkout').addEventListener(t,()=>got.push(t))</script><script src="${base}/assets/embed.js"></script>`;
      await page.goto(`http://localhost:${sitePort}/host`);
      await page.waitForTimeout(1800);
      return { page, got: () => page.evaluate(() => (window as any).got as string[]), frame: page.frameLocator('iframe') };
    };
    const a = await host(await make(), /channels\/simulator\.js/);
    const way = await a.frame.getByRole('button', { name: /try again/i }).isVisible();
    say('07', !(await a.got()).includes('ready') && way, `the only channel does not load: the shop hears "${await a.got()}", a way on: ${way ? 'yes' : 'none'}`);
    await a.page.screenshot({ path: `${out}07.png` });
    if (way) {
      await a.page.unroute(/channels\/simulator\.js/);
      await a.frame.getByRole('button', { name: /try again/i }).click();
      say('07', await a.frame.locator('.card-form input').first().waitFor().then(() => true, () => false), 'try again brings the form back');
    }
    await a.page.context().close();
    await s.put('/v1/channels/mollie', { active: true });
    const two = await host(await make({ channels: ['simulator', 'mollie'] }), /channels\/simulator\.js/);
    say('07', await two.frame.locator('#submit').isVisible(), 'one of two channels does not load: the other one is ready to use');
    await two.page.context().close();
    await s.put('/v1/channels/mollie', { active: false });
    const closed = await make();
    await s.put('/v1/channels/simulator', { active: false });
    const b = await host(closed);
    say('07', !(await b.got()).includes('ready'), `the only channel is switched off: the shop hears "${await b.got()}"`);
    await b.page.context().close();
    await s.put('/v1/channels/simulator', { active: true });
    const p = await make();
    const c = await host(p);
    await c.frame.locator('#submit').click();
    await c.page.waitForTimeout(500);
    const tries = (await s.get(`/v1/payments/${p.id}/attempts`)).body.data.length;
    say('07', !(await c.got()).includes('failed'), `an empty form: ${tries} tries at the bank, the shop hears "${await c.got()}"`);
    await c.page.context().close();
  },

  '08': async () => {
    const rules = (await s.get('/v1/routing')).body;
    await s.put('/v1/routing', { ...rules, costs: {} });
    const row = (page: Page) => page.locator('table.fees tbody tr', { hasText: 'Simulator' });
    await visit(desk, 'routing');
    await row(desk).getByLabel('Simulator percent').fill('2.9');
    await desk.getByText('Save routing').click();
    await desk.waitForTimeout(600);
    const costs = async () => (await s.get('/v1/routing')).body.costs.simulator;
    say('08', (await costs())?.percent === 2.9, `only 2.9%: ${(await costs())?.percent ? 'saved' : `not saved, "${await text(desk, '#save p')}"`}`);
    await desk.evaluate(() => (window.onbeforeunload = null));
    await s.put('/v1/routing', { ...(await s.get('/v1/routing')).body, costs: { simulator: { percent: 2.9, fixed: { USD: 30, EUR: 20 } } } });
    const page = await staffPage();
    page.on('dialog', (d) => d.accept());
    await visit(page, 'routing');
    const shown = await row(page).locator('input').evaluateAll((l) => l.map((i) => (i as HTMLInputElement).value));
    say('08', shown.some((v) => Number(v) === 0.3) && shown.some((v) => Number(v) === 0.2), `fees of $0.30 and €0.20: the page shows ${shown.join(', ')}`);
    const pick = row(page).locator('select');
    await pick.selectOption('EUR').catch(() => {});
    if (await page.locator('#save').isVisible()) await page.getByText('Save routing').click();
    await page.waitForTimeout(500);
    say('08', JSON.stringify((await costs()).fixed) === '{"USD":30,"EUR":20}', `after using the currency list: ${JSON.stringify((await costs()).fixed)}`);
    await s.put('/v1/routing', { ...(await s.get('/v1/routing')).body, costs: {} });
    await page.context().close();
  },

  '09': async () => {
    const p = await paid({ description: 'Many cases' });
    const t = seconds();
    for (let i = 0; i < 201; i++)
      await s.db.run("INSERT INTO disputes (id, payment_id, livemode, amount, currency, status, reason, processor, reference, evidence_due_by, created, updated) VALUES (?, ?, 0, 100, 'EUR', 'needs_response', 'general', 'simulator', ?, ?, ?, ?)", [`dp_rev${String(i).padStart(4, '0')}`, p.id, `case_${i}`, t + 86400 * 5 + (i % 7) * 60, t, t]);
    await visit(desk, 'overview');
    const todo = /(\d+) chargebacks? to answer/.exec(await text(desk, 'main'))?.[1];
    await visit(desk, 'chargebacks');
    const more = desk.getByRole('button', { name: 'Show more' });
    for (let i = 0; i < 20 && (await more.count()) && (await more.isVisible()); i++) {
      const n = await desk.locator('.cases > li').count();
      await more.click();
      await until(async () => (await desk.locator('.cases > li').count()) > n);
    }
    const seen = await desk.locator('.cases > li').count();
    say('09', seen >= 201 && Number(todo) <= seen, `${todo} to answer on the overview, ${seen} on the page`);
    await visit(desk, `payments/${p.id}`);
    say('09', /case|chargeback/i.test(await text(desk, 'aside')) && (await desk.locator('aside').getByRole('button', { name: /chargeback/i }).count()) >= 1, 'the payment leads to its chargeback');
    await s.db.run("DELETE FROM disputes WHERE id LIKE 'dp_rev%'");
  },

  '10': async () => {
    const [row] = await s.db.all('SELECT * FROM payments LIMIT 1');
    const cols = Object.keys(row!);
    const t = seconds() - 400 * 86400;
    for (let i = 0; i < 50_001; i += 1000) {
      const n = Math.min(1000, 50_001 - i);
      const many = Array.from({ length: n }, (_, k) => ({ ...row, id: `pay_0000${String(i + k).padStart(10, '0')}aa`, client_secret: 'x', created: t, updated: t, description: 'Bulk', order_id: `bulk-${i + k}`, amount: 100, amount_captured: 100, status: 'succeeded', subscription_id: null }) as Record<string, unknown>);
      await s.db.batch(many.map((m) => ({ sql: `INSERT INTO payments (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, params: cols.map((c) => m[c]) })));
    }
    try {
      const res = await fetch(`${base}/dashboard/payments.csv?search=bulk-`, { headers: { 'x-hover-dashboard': 'test', cookie: cookies.map((c) => `${c.name}=${c.value}`).join('; ') } });
      const lines = (await res.text()).trim().split('\r\n').length - 1;
      say('10', lines === 50_001, `50,001 payments match, the file has ${lines} rows`);
      await visit(desk, 'payments');
      await desk.getByLabel('Search payments').fill('bulk-');
      await desk.keyboard.press('Enter');
      await desk.waitForTimeout(1500);
      await desk.getByRole('button', { name: /Download/ }).click();
      say('10', await soon(desk, 'dialog >> text=/50,001/', 15_000), 'the number of rows is named before the download');
      if (await desk.locator('dialog[open]').count()) {
        const file = desk.waitForEvent('download', { timeout: 60_000 });
        await submit(desk).click();
        await file;
        say('10', await soon(desk, 'dialog >> text=/match/i', 60_000), `after the download: "${(await text(desk, 'dialog [role=status]')).trim()}"`);
        await desk.locator('dialog .btn.plain').first().click();
      }
    } finally {
      await s.db.run("DELETE FROM payments WHERE id LIKE 'pay_0000%'");
    }
  },

  '11': async () => {
    const sub = (await s.post('/v1/subscriptions', { amount: 2_900, currency: 'EUR', interval: 'week', description: 'Garden care' })).body;
    await s.post(`/v1/payments/${sub.latest_payment}/confirm`, { channel: 'simulator', payment_method: { token: 'sim_later_stolen.visa.credit.DE.4242' } });
    const fine = (await s.post('/v1/subscriptions', { amount: 1_900, currency: 'EUR', interval: 'month', description: 'Flower box' })).body;
    await s.post(`/v1/payments/${fine.latest_payment}/confirm`, { channel: 'simulator', payment_method: { token: 'sim_success.visa.credit.DE.4242' } });
    await s.db.run('UPDATE subscriptions SET due = 1 WHERE id = ?', [sub.id]);
    await s.subscriptions.run();
    const page = await staffPage();
    await visit(page, 'subscriptions');
    await page.getByLabel(/^Show/).selectOption('active');
    await page.waitForTimeout(400);
    await page.locator('nav').getByRole('button', { name: 'Overview' }).click();
    await page.getByText(/with a failed payment/).click();
    await page.locator('h1', { hasText: 'Subscriptions' }).waitFor();
    await page.waitForTimeout(500);
    const list = await text(page, 'table');
    say('11', list.includes('Garden care') && !list.includes('Flower box'), `Active was chosen before; the alert opens: ${list.split('\n').filter((l) => /care|box/.test(l)).join(', ')}`);
    await visit(page, `subscriptions/${sub.id}`);
    const ask = page.getByRole('button', { name: /payment link/i });
    say('11', (await ask.count()) > 0, `a way to get the link to the customer: ${(await ask.count()) ? await ask.first().innerText() : 'none'}`);
    say('11', !(await page.content()).includes('#') || !/pay\/pay_\w+#/.test(await page.content()), 'the secret of the payment is not on the page');
    await page.context().close();
  },

  '12': async () => {
    const p = await paid({ order_id: 'NL-2048' });
    const page = await staffPage({ width: 390, height: 844 });
    await visit(page, `payments/${p.id}`);
    const top = await page.locator('.side').innerText();
    say('12', /Nightline/.test(top) && /test/i.test(top), `with the menu closed the phone shows: "${top.replace(/\s+/g, ' ')}"`);
    await refundButton(page).click();
    const value = await page.locator('dialog').getByLabel(/^Amount/).inputValue();
    if (!value) await page.locator('dialog').getByLabel(/^Amount/).fill('10');
    const d = (await text(page, 'dialog')).replace(/\s+/g, ' ');
    await page.screenshot({ path: `${out}12.png` });
    say('12', /Nightline/.test(d) && /NL-2048/.test(d) && /€10\.00/.test(await submit(page).innerText()), `the dialog starts with "${value}", its button says "${await submit(page).innerText()}"`);
    await page.context().close();
  },

  '13': async () => {
    for (const width of [320, 360, 375, 390, 414]) {
      const page = await open({ width, height: 800 });
      await page.goto(`http://localhost:${sitePort}/`);
      await page.locator('.menu summary').click();
      const [left, right] = await page.locator('.menu .drop').evaluate((e) => [e.getBoundingClientRect().left, e.getBoundingClientRect().right]);
      say('13', left! >= 0 && right! <= width, `menu at ${width}px: from ${Math.round(left!)} to ${Math.round(right!)}`);
      if (width === 320) {
        // Do any words of the routing example lie on one another?
        const over = await page.evaluate(() => {
          const boxes = [...document.querySelectorAll('.yard b, .yard span')].map((e) => { const r = document.createRange(); r.selectNodeContents(e); return r.getBoundingClientRect(); }).filter((b) => b.width);
          let n = 0;
          boxes.forEach((a, i) => boxes.slice(i + 1).forEach((b) => (n += Number(Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 3))));
          return n;
        });
        say('13', !over, `routing example at 320px: ${over} texts lie on top of others`);
      }
      await page.context().close();
    }
  },

  '14': async () => {
    const html = (await readFile(new URL('../../site/index.html', import.meta.url), 'utf8')).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const schema = await readFile(new URL('../../src/db.ts', import.meta.url), 'utf8');
    const tables = schema.match(/CREATE TABLE IF NOT EXISTS/g)!.length;
    const claimed = /(\d+) database tables/.exec(html)?.[1];
    say('14', !/Not included:[^.]*(subscriptions|webhooks)/.test(html), 'the website does not deny subscriptions and webhooks, which exist');
    say('14', claimed === undefined || Number(claimed) === tables, `tables: the website says ${claimed}, the code has ${tables}`);
    say('14', !/The other 16/.test(html), 'channels that ran on a real sandbox are not listed as untested');
  },

  '15': async () => {
    const page = await open();
    await page.goto(`http://localhost:${sitePort}/`);
    const links = await page.locator('.cta a').evaluateAll((l) => l.map((a) => `${a.textContent!.trim()} > ${a.getAttribute('href')}`));
    say('15', links.some((l) => /#try/.test(l)), `first screen: ${links.join(', ')}`);
    if (await page.locator('#try').count()) {
      const box = page.locator('#try');
      await box.getByRole('button', { name: /insufficient|declined/i }).first().click();
      await box.getByRole('button', { name: /^Pay/ }).click();
      await box.getByText(/not enough money/i).first().waitFor();
      await box.getByRole('button', { name: /approved/i }).first().click();
      await box.getByRole('button', { name: /^Pay/ }).click();
      await box.getByText(/Payment complete/).waitFor();
      const order = /HV-\d+/.exec(await box.innerText())![0]!;
      await box.getByRole('button', { name: /back office/i }).first().click();
      say('15', (await box.innerText()).includes(order) && /declined/i.test(await box.innerText()), `a visitor pays, and finds ${order} in the back office`);
      await box.getByRole('button', { name: /^Refund/ }).click();
      say('15', await box.getByText(/Refund completed/).waitFor().then(() => true, () => false), 'and refunds it');
    }
    const root = await fetch(`${base}/`);
    say('15', root.status === 200 && /\/dashboard/.test(await root.text()), `the server's own address answers ${root.status}`);
    const start = await page.locator('#start').innerText();
    say('15', /cd hover/.test(start) && /22\.\d+/.test(start) && /npm run staff/.test(start), 'the steps name the folder, the Node version and the first account');
    await page.context().close();
  },

  '16': async () => {
    await paid({ description: 'Oak table' });
    await paid({ description: 'Pine chair' });
    const page = await staffPage();
    await visit(page, 'payments');
    await page.getByLabel('Search payments').fill('Oak table');
    await page.getByLabel(/^Show/).selectOption('succeeded');
    await page.waitForTimeout(700);
    const kept = await page.getByLabel('Search payments').inputValue();
    say('16', kept === 'Oak table' && !(await text(page, 'table')).includes('Pine chair'), `typed "Oak table", then chose a status: the box holds "${kept}"`);
    await page.locator('tr.click').first().click();
    await page.getByText('Back to payments').click();
    await page.waitForTimeout(500);
    say('16', (await page.getByLabel('Search payments').inputValue()) === 'Oak table', 'the search is still there on the way back');
    await page.context().close();
  },

  '17': async () => {
    const page = await staffPage({ zone: 'Asia/Shanghai' });
    await visit(page, 'overview');
    await page.getByLabel('Period').selectOption('365');
    await page.waitForTimeout(700);
    const label = (await page.locator('.bar').last().getAttribute('aria-label'))!;
    const end = Date.parse(`${/to (\w+ \d+, \d+)/.exec(label)?.[1] ?? /^(\w+ \d+, \d+)/.exec(label)?.[1]} UTC`);
    say('17', end <= Date.now(), `the last bar: ${label}`);
    const p = await paid();
    await visit(page, `payments/${p.id}`);
    const first = await page.locator('.timeline time').first().innerText();
    say('17', /[A-Z][a-z]{2} \d+/.test(first) && /UTC/.test(await text(page, 'main')), `a step in the story is dated "${first}"`);
    // Half past one in the morning in Shanghai is still the day before in UTC. Every page must say the same day.
    const at = Math.floor(Date.UTC(2026, 10, 10, 17, 30) / 1000);
    await s.db.run('UPDATE payments SET created = ? WHERE id = ?', [at, p.id]);
    await visit(page, 'payments');
    await page.getByLabel(/^From/).fill('2026-11-10');
    await page.getByLabel(/^To/).fill('2026-11-10');
    await page.waitForTimeout(800);
    const row = await page.locator('main').innerText();
    say('17', /Nov 10, 2026/.test(row), `made on 10 November UTC, seen from Shanghai with a filter for that day: ${/Nov \d+, 2026[^\n]*/.exec(row)?.[0] ?? 'nothing found'}`);
    await page.context().close();
  },

  '18': async () => {
    const sub = (await s.post('/v1/subscriptions', { amount: 1_900, currency: 'EUR', interval: 'month', description: 'Flower box' })).body;
    const page = await open({ width: 700 });
    await page.goto(sub.checkout_url);
    await page.locator('.card-form input').first().waitFor();
    await typeCard(page);
    await page.locator('#submit').click();
    await page.locator('#result').waitFor();
    await page.waitForTimeout(500);
    const t = (await text(page, '#result')).replace(/\s+/g, ' ');
    await page.screenshot({ path: `${out}18.png` });
    say('18', /next payment/i.test(t) && /every month/i.test(t) && /cancel/i.test(t), `the receipt: "${t}"`);
    await page.context().close();
  },

  '19': async () => {
    const p = await make({ order_id: 'NL-77', expires_at: seconds() + 90 });
    await s.db.run('UPDATE payments SET expires_at = ? WHERE id = ?', [seconds() - 5, p.id]);
    const page = await open({ width: 700 });
    for (const when of ['before', 'after'] as const) {
      if (when === 'after') await s.upkeep.run();
      await page.goto('about:blank');
      await page.goto(p.checkout_url);
      await page.locator('#result').waitFor();
      const t = (await text(page, '#result')).replace(/\s+/g, ' ');
      say('19', /expired/i.test(t) && /help@nightline/.test(t) && /NL-77/.test(t), `out of date, ${when} the clean-up: "${t}"`);
    }
    await page.context().close();
    const zh = await open({ width: 700, locale: 'zh-CN' });
    await zh.goto((await make()).checkout_url);
    await zh.locator('.card-form input').first().waitFor();
    const form = (await text(zh, '#pay')).replace(/\s+/g, ' ');
    await zh.screenshot({ path: `${out}19.png`, fullPage: true });
    say('19', /卡号/.test(form) && !/Card number|Expiry date|Pay with/.test(form), `in a Chinese browser: "${form.slice(0, 70)}"`);
    await zh.context().close();
  },
};

try {
  for (const [id, check] of Object.entries(checks).sort()) {
    if (only.length && !only.includes(id)) continue;
    try {
      await check();
    } catch (e: any) {
      say(id, false, `stopped: ${e.message.split('\n')[0]}`);
    }
    for (const d of await desk.locator('dialog[open]').all()) await d.evaluate((x: HTMLDialogElement) => x.close()).catch(() => {});
  }
} finally {
  await browser.close();
  example.kill();
  website.close();
  await s.stop();
}
const bad = [...new Set(failed.map((f) => f.slice(0, 2)))];
console.log(failed.length ? `\n${failed.length} checks fail, in findings ${bad.join(', ')}` : '\nNone of the findings is left');
process.exit(failed.length ? 1 : 0);
