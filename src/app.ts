import { createHash, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname } from 'node:path';
import { safeEqual } from './channels/http.ts';
import type { Registry } from './channels/index.ts';
import { EVIDENCE_CATEGORIES, type Evidence, type Mode, type PaymentMethod } from './channels/types.ts';
import type { Config } from './config.ts';
import { catalog, NO_LIMITS, parseRoutingData, type RoutingData } from './core/fields.ts';
import { Service, type CreateParams } from './core/service.ts';
import { parseRuleset, type Ruleset } from './core/routing.ts';
import type { Db, Row } from './db.ts';
import { ApiError, ChannelError, invalid, toApiError } from './errors.ts';
import { verifyChannel } from './verify.ts';

interface Req {
  params: string[];
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
  raw: Buffer;
  body: Record<string, any>;
  mode: Mode; // set on /v1 routes
}
type Result = { status?: number; body: unknown; type?: string; headers?: Record<string, string> };
type Handler = (r: Req) => Promise<Result>;
type Route = { method: string; pattern: RegExp; kind: 'api' | 'desk' | 'open'; limit: number; run: Handler };

const PUBLIC = new URL('../public/', import.meta.url);
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2' };
const KB = 1024;

export function createApp(config: Config, db: Db, registry: Registry) {
  const service = new Service(db, registry, config.baseUrl);
  const routes: Route[] = [];
  const add = (kind: Route['kind']) => (method: string, path: string, run: Handler, limit = 256 * KB) =>
    routes.push({ method, kind, limit, run, pattern: new RegExp(`^${path.replace(/:\w+/g, '([\\w.-]+)')}$`) });
  const api = add('api');
  const desk = add('desk'); // the merchant API, but the dashboard may call it too
  const open = add('open');
  const ok = (body: unknown, status = 200): Result => ({ status, body });
  const page = (r: Req) => ({ limit: int(r.query.get('limit') ?? 20, 'limit', 1, 100), after: r.query.get('starting_after') ?? undefined, before: r.query.get('ending_before') ?? undefined, payment: r.query.get('payment') ?? undefined });

  // ------------------------------------------------------------ merchant API

  api('POST', '/v1/payments', async (r) => {
    const params = createParams(r.body, registry, r.mode);
    const now = ['payment_method', 'payment_methods', 'channel'].some((k) => r.body[k] !== undefined);
    const confirm = now ? merchantConfirm({ ...r.body, routing_data: undefined }) : null; // validate everything before creating anything
    let p = await service.createPayment(r.mode, params);
    if (confirm) p = await confirm(p.id);
    return ok(service.payment(p), 201);
  });
  api('GET', '/v1/payments', async (r) => ok(await service.list('payments', r.mode, page(r))));
  api('GET', '/v1/payments/:id', async (r) => ok(service.payment(await service.find('payments', r.params[0]!, r.mode))));
  api('POST', '/v1/payments/:id/confirm', async (r) => {
    const p = await service.find('payments', r.params[0]!, r.mode);
    return ok(service.payment(await merchantConfirm(r.body)(p.id)));
  });
  /** With a channel: that one. Without, or with "auto": routing decides. */
  function merchantConfirm(b: Record<string, any>): (id: string) => Promise<Row> {
    const data: RoutingData | null = optional(b.routing_data, parseRoutingData);
    const pay = payWith(b);
    return async (id) => {
      if (data) await service.addRoutingData(id, data);
      return pay(id);
    };
  }
  function payWith(b: Record<string, any>): (id: string) => Promise<Row> {
    if (b.channel !== undefined && b.channel !== 'auto') {
      if (b.payment_methods !== undefined) throw invalid('payment_methods is for routing; with a channel, send payment_method', 'payment_methods');
      const c = confirmParams(b);
      return (id) => service.confirm(id, c.channel, c.method);
    }
    if (b.payment_method !== undefined) throw invalid('A token works at one channel only. Name the channel, or send payment_methods: {"<channel>": {"token": ...}}', 'payment_method');
    const m = b.payment_methods ?? {};
    if (typeof m !== 'object' || Array.isArray(m)) throw invalid('payment_methods must be an object with a method for each channel', 'payment_methods');
    const methods = Object.fromEntries(Object.entries(m).map(([channel, payment_method]) => [channel, confirmParams({ channel, payment_method }).method]));
    return (id) => service.confirmBest(id, methods);
  }
  api('GET', '/v1/payments/:id/attempts', async (r) => ok(await service.attempts((await service.find('payments', r.params[0]!, r.mode)).id)));
  api('GET', '/v1/payments/:id/route', async (r) => ok({ object: 'route', ...(await service.route(await service.find('payments', r.params[0]!, r.mode))) }));

  /** Takes exactly what GET returns, so that rules can be read, changed and sent back. */
  const ruleset = ({ object, livemode, version, ...rules }: Record<string, any>, mode: Mode): Ruleset => parseRuleset(rules, registry.enabled(mode).map((d) => d.id));
  desk('GET', '/v1/routing', async (r) => {
    const version = await service.rulesVersion(r.mode); // first: if someone saves in between, the version is too old, never too new
    return ok({ object: 'routing', livemode: r.mode === 'live', version, ...(await service.rules(r.mode)) });
  });
  desk('PUT', '/v1/routing', async (r) => {
    const rules = ruleset(r.body, r.mode);
    const version = await service.saveRules(r.mode, rules, optional(r.body.version, (v) => str(v, 'version', 64)) ?? undefined);
    return ok({ object: 'routing', livemode: r.mode === 'live', version, ...rules });
  });
  desk('GET', '/v1/routing/fields', async () => ok(catalog()));
  /** What would happen to such a payment? Creates nothing. With `routing`: under those rules instead of the saved ones. */
  desk('POST', '/v1/routing/simulate', async (r) => {
    const rules = r.body.routing === undefined ? undefined : ruleset(object(r.body.routing, 'routing'), r.mode);
    return ok({ object: 'route', ...(await service.route(service.draft(r.mode, createParams(r.body, registry, r.mode)), { rules })) });
  });
  desk('GET', '/v1/routing/stats', async (r) => ok(await service.routingStats(r.mode, int(r.query.get('days') ?? 30, 'days', 1, 365))));
  api('POST', '/v1/payments/:id/capture', async (r) => {
    const p = await service.find('payments', r.params[0]!, r.mode);
    return ok(service.payment(await service.capture(p, optionalAmount(r.body))));
  });
  api('POST', '/v1/payments/:id/void', async (r) => ok(service.payment(await service.void(await service.find('payments', r.params[0]!, r.mode)))));
  api('POST', '/v1/payments/:id/sync', async (r) => ok(service.payment(await service.sync(await service.find('payments', r.params[0]!, r.mode)))));

  api('POST', '/v1/refunds', async (r) => {
    const p = await service.find('payments', str(r.body.payment, 'payment', 64), r.mode);
    const reason = oneOf(r.body.reason ?? 'requested_by_customer', 'reason', ['duplicate', 'fraudulent', 'requested_by_customer'] as const);
    return ok(service.view('refunds', await service.refund(p, optionalAmount(r.body), reason)), 201);
  });
  api('GET', '/v1/refunds', async (r) => ok(await service.list('refunds', r.mode, page(r))));
  api('GET', '/v1/refunds/:id', async (r) => ok(service.view('refunds', await service.find('refunds', r.params[0]!, r.mode))));
  api('POST', '/v1/refunds/:id/sync', async (r) => ok(service.view('refunds', await service.syncRefund(await service.find('refunds', r.params[0]!, r.mode)))));

  api('GET', '/v1/disputes', async (r) => ok(await service.list('disputes', r.mode, page(r))));
  api('GET', '/v1/disputes/:id', async (r) => ok(service.view('disputes', await service.find('disputes', r.params[0]!, r.mode))));
  api('POST', '/v1/disputes/:id/evidence', async (r) => {
    const d = await service.find('disputes', r.params[0]!, r.mode);
    return ok(service.view('disputes', await service.submitEvidence(d, evidenceParams(r.body))));
  }, 8 * 1024 * KB);
  api('POST', '/v1/disputes/:id/accept', async (r) => ok(service.view('disputes', await service.acceptDispute(await service.find('disputes', r.params[0]!, r.mode)))));

  api('GET', '/v1/events', async (r) => ok(await service.list('events', r.mode, page(r))));
  api('GET', '/v1/events/:id', async (r) => ok(service.view('events', await service.find('events', r.params[0]!, r.mode))));

  desk('PUT', '/v1/channels/:id', async (r) => {
    if (!registry.get(r.params[0]!, r.mode)) throw new ApiError(404, 'not_found', `Channel "${r.params[0]}" is not connected in ${r.mode} mode`);
    return ok({ id: r.params[0], object: 'channel_settings', ...(await service.saveLimits(r.mode, r.params[0]!, r.body)) });
  });
  desk('GET', '/v1/channels', async (r) => {
    const limits = await service.limits(r.mode);
    return ok({
      object: 'list',
      data: registry.definitions.map((d) => {
        const ch = registry.get(d.id, r.mode);
        const mover = ch?.processor ? registry.get(ch.processor, r.mode) : ch;
        return {
          id: d.id,
          object: 'channel',
          name: d.name,
          flow: d.flow ?? 'token',
          needs: d.needs ?? [],
          currencies: d.currencies ?? null,
          enabled: Boolean(ch),
          settings: ch ? (limits[d.id] ?? NO_LIMITS) : null,
          processor: ch ? (ch.processor ?? d.id) : null,
          capabilities: mover ? { capture: !!mover.capture, void: !!mover.void, refund: !!mover.refund, dispute_evidence: !!mover.submitEvidence, dispute_accept: !!mover.acceptDispute } : null,
          webhook_url: ch && !ch.processor ? `${config.baseUrl}/webhooks/${r.mode}/${d.id}` : null,
        };
      }),
    });
  });
  api('POST', '/v1/channels/:id/verify', async (r) =>
    ok(
      await verifyChannel(registry, r.params[0]!, r.mode, {
        amount: r.body.amount === undefined ? undefined : amount(r.body.amount),
        currency: r.body.currency === undefined ? undefined : currency(r.body.currency),
        country: r.body.country === undefined ? undefined : country(r.body.country),
      }),
    ),
  );

  // ------------------------------------------------------------ webhooks

  open('POST', '/webhooks/:mode/:channel', async (r) => {
    const mode = r.params[0] as Mode;
    const ch = registry.get(r.params[1]!, mode);
    if (!ch?.parseWebhook) throw new ApiError(404, 'not_found', 'No such webhook endpoint');
    let events;
    try {
      events = await ch.parseWebhook(r.raw, r.headers);
    } catch (e: any) {
      if (e instanceof ChannelError) throw e; // could not check it right now: ask for another delivery
      console.warn(`webhook ${mode}/${r.params[1]} rejected: ${e.message}`);
      throw new ApiError(400, 'invalid_webhook', 'Webhook signature or payload is not valid');
    }
    // An error here answers 5xx, and the channel delivers again. Handling is idempotent.
    for (const e of events) await service.handleEvent(r.params[1]!, mode, e);
    return ok(ch.webhookReply ?? { received: true });
  }, 1024 * KB);

  // ------------------------------------------------------------ checkout page
  // The customer's browser holds one payment's client_secret and can do nothing but pay that payment.

  async function checkoutPayment(r: Req): Promise<Row> {
    const secret = /^Bearer (.+)$/.exec(r.headers.authorization ?? '')?.[1] ?? '';
    const [p] = await db.all('SELECT * FROM payments WHERE id = ?', [r.params[0]]);
    if (!p || !safeEqual(secret, p.client_secret) || !config.modes.includes(p.livemode ? 'live' : 'test')) throw new ApiError(404, 'not_found', 'This payment link is not valid');
    return p;
  }
  const UNAVAILABLE = 'This way to pay is not available right now. Choose another one.';
  const customerView = (p: Row) => {
    const { id, livemode, status, amount, amount_refunded, currency, description, return_url, next_action, last_error } = service.payment(p, false);
    const error = last_error && { message: last_error.type === 'declined' ? last_error.message : UNAVAILABLE };
    return { id, livemode, status, amount, amount_refunded, currency, description, return_url, next_action, last_error: error };
  };

  /** Customers get the reason for a decline, but no channel trouble and no merchant data. */
  async function forCustomer<T>(work: Promise<T>): Promise<T> {
    try {
      return await work;
    } catch (e) {
      const err = e instanceof ChannelError ? toApiError(e) : e;
      if (!(err instanceof ApiError)) throw e;
      if (err.status !== 402 && 'channel_code' in err.extra) {
        console.error('checkout:', err.message);
        throw new ApiError(502, 'channel_unavailable', UNAVAILABLE);
      }
      throw new ApiError(err.status, err.code, err.message);
    }
  }

  async function cardChoice(p: Row): Promise<{ best: boolean; card?: string }> {
    const mode: Mode = p.livemode ? 'live' : 'test';
    if ((await service.rules(mode)).checkout !== 'best') return { best: false };
    const isCard = (id: string) => Boolean(registry.definition(id)!.cards);
    // An open payment page stays the choice; a new one elsewhere could be paid as well.
    if (p.status === 'requires_action' && isCard(p.channel)) return { best: true, card: p.channel };
    const { options } = await service.route(p, { method: 'card' });
    const limits = await service.limits(mode);
    // A route without any card channel must not take the card option away from the customer.
    const card = options.find((o) => isCard(o.channel))?.channel ?? registry.enabled(mode).find((d) => d.cards && !service.unfit(p, d.id, limits))?.id;
    return { best: true, card };
  }

  open('GET', '/checkout/:id', async (r) => {
    const p = await checkoutPayment(r);
    const mode: Mode = p.livemode ? 'live' : 'test';
    const allowed: string[] | null = p.channels ? JSON.parse(p.channels) : null;
    const info = service.info(p);
    const { best, card } = await cardChoice(p);
    const limits = await service.limits(mode);
    const channels = registry
      .enabled(mode)
      // With routing, the customer sees one card option instead of a list of processors.
      .filter((d) => !best || !d.cards || d.id === card)
      .sort((a, b) => (best ? Number(b.cards ?? false) - Number(a.cards ?? false) : 0)) // it keeps its place when the processor changes
      .filter((d) => !allowed || allowed.includes(d.id))
      .filter((d) => !service.unfit(p, d.id, limits))
      .map((d) => ({ id: d.id, name: best && d.cards ? 'Card and more' : d.name, page: d.name, flow: d.flow ?? 'token', config: registry.get(d.id, mode)!.clientConfig?.(info) ?? {} }));
    return ok({ merchant: config.merchantName, payment: customerView(p), channels });
  });
  open('POST', '/checkout/:id/session', async (r) => {
    const p = await checkoutPayment(r);
    const ch = await service.channelFor(p, str(r.body.channel, 'channel', 64));
    if (!ch.clientSession) throw invalid('This channel has no client session', 'channel');
    return ok(await forCustomer(ch.clientSession(service.info(p))));
  });
  open('POST', '/checkout/:id/confirm', async (r) => {
    const p = await checkoutPayment(r);
    const c = confirmParams(r.body);
    // If the chosen card processor is down, move on to the next one with a page of its own.
    // Not after a decline: then the customer should hear about it and decide.
    const swap = registry.definition(c.channel)?.cards && (await service.rules(p.livemode ? 'live' : 'test')).checkout === 'best';
    if (swap) await service.channelFor(p, c.channel);
    const work = swap ? service.confirmBest(p.id, { [c.channel]: c.method }, { first: c.channel, method: 'card', cardsOnly: true, afterDecline: false }) : service.confirm(p.id, c.channel, c.method);
    return ok(customerView(await forCustomer(work)));
  });
  open('POST', '/checkout/:id/sync', async (r) => ok(customerView(await forCustomer(service.sync(await checkoutPayment(r))))));

  const csp = (() => {
    const used = config.modes.flatMap((m) => registry.enabled(m)).map((d) => d.csp ?? {});
    const src = (k: 'script' | 'frame' | 'connect' | 'img') => [...new Set(used.flatMap((c) => c[k] ?? []))].join(' ');
    return [
      "default-src 'none'",
      `script-src 'self' ${src('script')}`,
      `connect-src 'self' ${src('connect')}`,
      `frame-src ${src('frame') || "'none'"}`,
      `img-src 'self' data: ${src('img')}`,
      "style-src 'self' 'unsafe-inline'", // channel SDKs inject styles
      `font-src 'self' data: ${src('img')}`,
      "base-uri 'none'",
      "form-action 'self' https:",
      `frame-ancestors 'self' ${config.embedOrigins.join(' ')}`.trim(), // who may embed the checkout
    ].join('; ');
  })();
  const file = async (path: string, headers: Record<string, string> = {}): Promise<Result> => {
    try {
      return { body: await readFile(new URL(path, PUBLIC)), type: TYPES[extname(path)] ?? 'application/octet-stream', headers };
    } catch {
      throw new ApiError(404, 'not_found', 'Not found');
    }
  };
  open('GET', '/pay/:id', () => file('pay.html', { 'content-security-policy': csp, 'cache-control': 'no-store' }));
  open('GET', '/assets/:file', (r) =>
    // embed.js runs on other sites, so they must be allowed to load it.
    file(r.params[0]!, { 'cache-control': 'no-cache', ...(r.params[0] === 'embed.js' ? { 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' } : {}) }));
  open('GET', '/assets/channels/:file', (r) => file(`channels/${r.params[0]}`, { 'cache-control': 'no-cache' }));

  // ------------------------------------------------------------ dashboard
  // A password of its own, so that staff who manage routing need no API key, which could also move money.

  const HOURS = 12;
  const sign = (mode: Mode, until: number) => `${mode}.${until}.${createHmac('sha256', config.dashboard[mode]!).update(`dashboard:${mode}:${until}`).digest('base64url')}`;
  /** The mode a session cookie is good for. A new password ends all sessions. */
  function session(h: IncomingMessage['headers']): Mode | null {
    const token = /(?:^|;\s*)hover_session=([^;]+)/.exec(h.cookie ?? '')?.[1] ?? '';
    const [mode, until] = token.split('.') as [Mode, string];
    if ((mode !== 'test' && mode !== 'live') || !config.dashboard[mode] || !(Number(until) > Date.now())) return null;
    return safeEqual(token, sign(mode, Number(until))) ? mode : null;
  }
  // Other sites cannot send this header along with the cookie; the browser would ask us first.
  const ours = (h: IncomingMessage['headers']) => h['x-hover-dashboard'] === '1';
  const cookie = (value: string, seconds: number) => ({ 'set-cookie': `hover_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${config.baseUrl.startsWith('https:') ? '; Secure' : ''}` });
  const who = (mode: Mode) => ({ merchant: config.merchantName, livemode: mode === 'live' });

  open('GET', '/dashboard', async () => {
    if (!Object.keys(config.dashboard).length) throw new ApiError(404, 'not_found', 'The dashboard is off. Set TEST_DASHBOARD_PASSWORD or LIVE_DASHBOARD_PASSWORD to turn it on');
    return file('dashboard.html', {
      'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'cache-control': 'no-store',
    });
  });
  open('GET', '/dashboard/session', async (r) => {
    const mode = session(r.headers);
    return ok(mode ? who(mode) : null);
  });
  open('POST', '/dashboard/login', async (r) => {
    const password = str(r.body.password, 'password', 200);
    const mode = ours(r.headers) && config.modes.find((m) => config.dashboard[m] && safeEqual(password, config.dashboard[m]));
    if (!mode) {
      await new Promise((done) => setTimeout(done, 500)); // slows down guessing
      throw new ApiError(401, 'unauthorized', 'That password is not right');
    }
    const until = Date.now() + HOURS * 3600_000;
    return { ...ok(who(mode)), headers: cookie(sign(mode, until), HOURS * 3600) };
  });
  open('POST', '/dashboard/logout', async () => ({ ...ok({}), headers: cookie('', 0) }));

  open('GET', '/.well-known/apple-developer-merchantid-domain-association', async () => {
    if (!config.appleDomainAssociation) throw new ApiError(404, 'not_found', 'Not found');
    return { body: await readFile(config.appleDomainAssociation), type: 'text/plain' };
  });
  open('GET', '/health', async () => {
    await db.all('SELECT 1 AS ok');
    return ok({ ok: true, database: db.kind });
  });

  // ------------------------------------------------------------ plumbing

  function authenticate(h: IncomingMessage['headers'], kind: 'api' | 'desk'): Mode {
    if (kind === 'desk' && !h.authorization && ours(h)) {
      const mode = session(h);
      if (mode) return mode;
      throw new ApiError(401, 'signed_out', 'Your session has ended. Sign in again');
    }
    const [scheme, value = ''] = (h.authorization ?? '').split(' ', 2);
    const key = scheme?.toLowerCase() === 'basic' ? Buffer.from(value, 'base64').toString().split(':')[0]! : scheme?.toLowerCase() === 'bearer' ? value : '';
    for (const mode of config.modes) if (safeEqual(key, config.keys[mode]!)) return mode;
    throw new ApiError(401, 'unauthorized', 'Send your API key as "Authorization: Bearer <key>"');
  }

  /** Same key, same request: same answer, and the work is done once. */
  async function idempotent(route: Route, path: string, r: Req): Promise<Result> {
    const key = r.headers['idempotency-key'];
    if (r.mode === undefined || typeof key !== 'string') return route.run(r);
    if (!key || key.length > 255) throw invalid('Idempotency-Key must have 1 to 255 characters');
    const id = `${r.mode}:${key}`;
    const hash = createHash('sha256').update(`${path}\n`).update(r.raw).digest('hex');
    const cutoff = Math.floor(Date.now() / 1000) - 86400;
    await db.run('DELETE FROM idempotency_keys WHERE created < ?', [cutoff]);
    const mine = await db.run('INSERT INTO idempotency_keys (id, hash, created) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [id, hash, Math.floor(Date.now() / 1000)]);
    if (!mine) {
      const [seen] = await db.all('SELECT * FROM idempotency_keys WHERE id = ?', [id]);
      if (seen && seen.hash !== hash) throw invalid('This Idempotency-Key was used with a different request');
      if (!seen?.response) throw new ApiError(409, 'request_in_progress', 'A request with this Idempotency-Key is still running');
      return { status: seen.status, body: JSON.parse(seen.response), headers: { 'idempotent-replayed': 'true' } };
    }
    let result: Result;
    try {
      result = await route.run(r);
    } catch (e) {
      const err = errorResult(e);
      // Nothing happened on a rejected or conflicting request, so the key may be used again.
      if ([400, 404, 409].includes(err.status!)) await db.run('DELETE FROM idempotency_keys WHERE id = ?', [id]);
      else await db.run('UPDATE idempotency_keys SET status = ?, response = ? WHERE id = ?', [err.status, JSON.stringify(err.body), id]);
      throw e;
    }
    await db.run('UPDATE idempotency_keys SET status = ?, response = ? WHERE id = ?', [result.status ?? 200, JSON.stringify(result.body), id]);
    return result;
  }

  async function dispatch(req: IncomingMessage): Promise<Result> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const matching = routes.filter((x) => x.pattern.test(url.pathname));
    const route = matching.find((x) => x.method === req.method);
    if (!route) throw matching.length ? new ApiError(405, 'method_not_allowed', 'Method not allowed') : new ApiError(404, 'not_found', 'Not found');
    const mode = route.kind !== 'open' ? authenticate(req.headers, route.kind) : (undefined as unknown as Mode);
    const raw = await readBody(req, route.limit);
    let body: Record<string, any> = {};
    if (raw.length && !url.pathname.startsWith('/webhooks/')) {
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        throw invalid('The request body is not valid JSON');
      }
      if (typeof body !== 'object' || body === null || Array.isArray(body)) throw invalid('The request body must be a JSON object');
    }
    const r: Req = { params: route.pattern.exec(url.pathname)!.slice(1), query: url.searchParams, headers: req.headers, raw, body, mode };
    return route.kind !== 'open' && route.method === 'POST' ? idempotent(route, url.pathname, r) : route.run(r);
  }

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    let result: Result;
    try {
      result = await dispatch(req);
    } catch (e) {
      result = errorResult(e);
      if (result.status! >= 500) console.error(`${req.method} ${req.url?.split('?')[0]} ->`, e instanceof ApiError || e instanceof ChannelError ? e.message : e);
    }
    const body = Buffer.isBuffer(result.body) ? result.body : JSON.stringify(result.body);
    res.writeHead(result.status ?? 200, {
      'content-type': result.type ?? 'application/json',
      'content-length': Buffer.byteLength(body),
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin',
      ...(result.type ? {} : { 'cache-control': 'no-store' }),
      ...result.headers,
    });
    res.end(body);
  };
  return { handler, service };
}

function errorResult(e: unknown): Result {
  const err = e instanceof ApiError ? e : e instanceof ChannelError ? toApiError(e) : new ApiError(500, 'internal_error', 'Something went wrong on our side');
  return { status: err.status, body: { error: { code: err.code, message: err.message, ...err.extra } } };
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new ApiError(413, 'too_large', `The request body is larger than ${limit / KB} KB`);
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

// -------------------------------------------------------------- validation

function str(v: unknown, param: string, max: number): string {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw invalid(`${param} must be text of 1 to ${max} characters`, param);
  return v;
}
function object(v: unknown, param: string): Record<string, any> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw invalid(`${param} must be an object`, param);
  return v;
}
const optional = <T>(v: unknown, f: (v: unknown) => T): T | null => (v === undefined || v === null ? null : f(v));
function int(v: unknown, param: string, min: number, max: number): number {
  const n = typeof v === 'string' ? Number(v) : v;
  if (!Number.isInteger(n) || (n as number) < min || (n as number) > max) throw invalid(`${param} must be a whole number from ${min} to ${max}`, param);
  return n as number;
}
function oneOf<const T extends readonly string[]>(v: unknown, param: string, of: T): T[number] {
  if (!of.includes(v as string)) throw invalid(`${param} must be one of: ${of.join(', ')}`, param);
  return v as T[number];
}
function amount(v: unknown): number {
  if (typeof v !== 'number') throw invalid('amount must be a whole number in the smallest currency unit, e.g. 1050 for $10.50', 'amount');
  return int(v, 'amount', 1, 999_999_999_999);
}
const optionalAmount = (b: Record<string, any>) => optional(b.amount, amount) ?? undefined;
function currency(v: unknown): string {
  const c = str(v, 'currency', 3).toUpperCase();
  if (!Intl.supportedValuesOf('currency').includes(c)) throw invalid('currency must be an ISO 4217 code', 'currency');
  return c;
}
function country(v: unknown): string {
  if (!/^[A-Za-z]{2}$/.test(String(v))) throw invalid('country must be a two-letter ISO 3166 code', 'country');
  return String(v).toUpperCase();
}
function webUrl(v: unknown, param: string): string {
  const u = URL.parse(str(v, param, 2048));
  if (!u || !['http:', 'https:'].includes(u.protocol)) throw invalid(`${param} must be an http(s) URL`, param);
  return u.href;
}

function createParams(b: Record<string, any>, registry: Registry, mode: Mode): CreateParams {
  const metadata = b.metadata ?? {};
  if (typeof metadata !== 'object' || Array.isArray(metadata) || Object.keys(metadata).length > 50 || Object.values(metadata).some((v) => typeof v !== 'string' || v.length > 500))
    throw invalid('metadata must be an object of up to 50 text values of up to 500 characters', 'metadata');
  return {
    amount: amount(b.amount),
    currency: currency(b.currency),
    capture_method: oneOf(b.capture_method ?? 'automatic', 'capture_method', ['automatic', 'manual'] as const),
    channels: optional(b.channels, (v) => {
      if (!Array.isArray(v) || !v.length) throw invalid('channels must be a non-empty list of channel ids', 'channels');
      for (const c of v) if (!registry.get(String(c), mode)) throw invalid(`Channel "${c}" is not enabled in ${mode} mode`, 'channels');
      return v.map(String);
    }),
    description: optional(b.description, (v) => str(v, 'description', 255)),
    country: optional(b.country, country),
    customer: optional(b.customer, (v: any) => {
      if (typeof v !== 'object') throw invalid('customer must be an object', 'customer');
      const out: Record<string, string> = {};
      for (const k of ['email', 'first_name', 'last_name', 'document']) if (v[k] != null) out[k] = str(v[k], `customer.${k}`, 255);
      return out;
    }),
    metadata,
    routing_data: optional(b.routing_data, parseRoutingData),
    return_url: optional(b.return_url, (v) => webUrl(v, 'return_url')),
  };
}

function confirmParams(b: Record<string, any>): { channel: string; method: PaymentMethod } {
  const channel = str(b.channel, 'channel', 64);
  const m = b.payment_method;
  // Channels with a hosted page need none; the core rejects a missing token for the others.
  if (m === undefined) return { channel, method: { token: '' } };
  if (typeof m !== 'object' || m === null) throw invalid('payment_method must be an object with a token', 'payment_method');
  if (m.card !== undefined || m.number !== undefined || (typeof m.token === 'string' && looksLikeCard(m.token)))
    throw invalid('Never send card numbers here. Send the token made by the channel in the browser', 'payment_method');
  if (typeof m.token !== 'object' || m.token === null) str(m.token, 'payment_method.token', 20_000);
  return { channel, method: { token: m.token, session: optional(m.session, (v) => str(v, 'payment_method.session', 255)) ?? undefined } };
}

export function looksLikeCard(s: string): boolean {
  const d = s.replace(/[\s-]/g, '');
  if (!/^\d{12,19}$/.test(d)) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2 && (n *= 2) > 9) n -= 9;
    sum += n;
  }
  return sum % 10 === 0;
}

function evidenceParams(b: Record<string, any>): Evidence {
  const text = optional(b.text, (v) => str(v, 'text', 20_000)) ?? undefined;
  const files = optional(b.files, (v) => {
    if (!Array.isArray(v) || v.length > 7) throw invalid('files must be a list of up to 7 files', 'files');
    return v.map((f: any, i) => {
      const content = Buffer.from(typeof f?.content === 'string' ? f.content : '', 'base64');
      if (!content.subarray(0, 5).equals(Buffer.from('%PDF-')) || content.length > 1024 * KB) throw invalid('files need "content": a PDF of up to 1 MB in base64', `files[${i}].content`);
      return { name: str(f.name, `files[${i}].name`, 255), category: oneOf(f.category ?? 'other', `files[${i}].category`, EVIDENCE_CATEGORIES), content };
    });
  }) ?? [];
  if (!text && !files.length) throw invalid('Send text, files or both');
  if (b.submit !== undefined && typeof b.submit !== 'boolean') throw invalid('submit must be true or false', 'submit');
  return { text, files, submit: b.submit ?? false };
}
