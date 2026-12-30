import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { extname } from 'node:path';
import { safeEqual } from './channels/http.ts';
import { envName, type Registry } from './channels/index.ts';
import { EVIDENCE_CATEGORIES, type Evidence, type Mode, type PaymentMethod } from './channels/types.ts';
import type { Config } from './config.ts';
import { catalog, COUNTRIES, FIELDS, NO_LIMITS, parseRoutingData, type RoutingData } from './core/fields.ts';
import { expired, Service, type CreateParams } from './core/service.ts';
import { Insights } from './core/insights.ts';
import { policies } from './core/policies.ts';
import { MAPPED, Settlements, type Mapping } from './core/settlements.ts';
import { INTERVALS, Subscriptions, type SubscriptionParams } from './core/subscriptions.ts';
import { Upkeep } from './core/upkeep.ts';
import { WEBHOOK_EVENTS, Webhooks } from './core/webhooks.ts';
import { parseRuleset, THREE_D_SECURE, type Ruleset } from './core/routing.ts';
import { actorOf, allows, Staff, type Actor, type Role } from './core/staff.ts';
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
  /** The person at the dashboard. Null for the API key. */
  staff: Row | null;
}
type Result = { status?: number; body: unknown; type?: string; headers?: Record<string, string> };
type Handler = (r: Req) => Promise<Result>;
type Route = { method: string; pattern: RegExp; kind: 'api' | 'open' | Role; limit: number; run: Handler };

const PUBLIC = new URL('../public/', import.meta.url);
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2' };
const KB = 1024;

export function createApp(config: Config, db: Db, registry: Registry) {
  const service = new Service(db, registry, config.baseUrl);
  const routes: Route[] = [];
  const add = (kind: Route['kind']) => (method: string, path: string, run: Handler, limit = 256 * KB) =>
    routes.push({ method, kind, limit, run, pattern: new RegExp(`^${path.replaceAll('.', '\\.').replace(/:\w+/g, '([\\w.-]+)')}$`) });
  const api = add('api');
  // Also open to people at the dashboard who have at least this role.
  const view = add('viewer');
  const edit = add('editor');
  const admin = add('admin');
  const staff = new Staff(db);
  const insights = new Insights(service);
  const settlements = new Settlements(db);
  const subscriptions = new Subscriptions(service);
  const upkeep = new Upkeep(service, config.modes);
  const webhooks = new Webhooks(db, /^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(config.baseUrl));
  const by = (r: Req): Actor => (r.staff ? actorOf(r.staff) : { type: 'api_key' });
  const open = add('open');
  const ok = (body: unknown, status = 200): Result => ({ status, body });
  const page = (r: Req) => ({ limit: int(r.query.get('limit') ?? 20, 'limit', 1, 100), after: r.query.get('starting_after') ?? undefined, before: r.query.get('ending_before') ?? undefined, payment: r.query.get('payment') ?? undefined });

  // ------------------------------------------------------------ merchant API

  api('POST', '/v1/payments', async (r) => {
    const params = createParams(r.body, registry, r.mode);
    const now = ['payment_method', 'payment_methods', 'channel'].some((k) => r.body[k] !== undefined);
    if (params.recurring === 'repeat' && !now) throw invalid('A repeat payment is made at once. Send channel and payment_method: {"token": <recurring_token of the first payment>}', 'payment_method');
    const confirm = now ? merchantConfirm({ ...r.body, routing_data: undefined }) : null; // validate everything before creating anything
    let p = await service.createPayment(r.mode, params);
    if (confirm)
      try {
        p = await confirm(p.id);
      } catch (e) {
        // The payment exists all the same. Without its id the merchant could neither use nor find it.
        if (e instanceof ApiError) e.extra.payment ??= service.payment(await service.find('payments', p.id, r.mode), false);
        throw e;
      }
    return ok(service.payment(p), 201);
  });
  api('GET', '/v1/payments', async (r) => ok(await service.list('payments', r.mode, { ...page(r), status: optional(r.query.get('status'), (v) => oneOf(v, 'status', PAYMENT_STATUSES)) ?? undefined, order_id: r.query.get('order_id') ?? undefined })));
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
  /** The merchant no longer wants to charge this customer: make the token useless. */
  api('DELETE', '/v1/payments/:id/recurring_token', async (r) => ok(service.payment(await service.forgetToken(await service.find('payments', r.params[0]!, r.mode)))));
  api('GET', '/v1/payments/:id/attempts', async (r) => ok(await service.attempts((await service.find('payments', r.params[0]!, r.mode)).id)));
  api('GET', '/v1/payments/:id/route', async (r) => ok({ object: 'route', ...(await service.route(await service.find('payments', r.params[0]!, r.mode))) }));

  /** Takes exactly what GET returns, so that rules can be read, changed and sent back. */
  const ruleset = ({ object, livemode, version, ...rules }: Record<string, any>, mode: Mode): Ruleset => parseRuleset(rules, registry.enabled(mode).map((d) => d.id));
  view('GET', '/v1/routing', async (r) => {
    const version = await service.rulesVersion(r.mode); // first: if someone saves in between, the version is too old, never too new
    return ok({ object: 'routing', livemode: r.mode === 'live', version, ...(await service.rules(r.mode)) });
  });
  edit('PUT', '/v1/routing', async (r) => {
    const rules = ruleset(r.body, r.mode);
    const version = await service.saveRules(r.mode, rules, by(r), optional(r.body.version, (v) => str(v, 'version', 64)) ?? undefined);
    return ok({ object: 'routing', livemode: r.mode === 'live', version, ...rules });
  });
  view('GET', '/v1/routing/fields', async () => ok(catalog()));
  /** What would happen to such a payment? Creates nothing. With `routing`: under those rules instead of the saved ones. */
  view('POST', '/v1/routing/simulate', async (r) => {
    const rules = r.body.routing === undefined ? undefined : ruleset(object(r.body.routing, 'routing'), r.mode);
    return ok({ object: 'route', ...(await service.route(service.draft(r.mode, createParams(r.body, registry, r.mode)), { rules })) });
  });
  view('GET', '/v1/routing/stats', async (r) => ok(await service.routingStats(r.mode, int(r.query.get('days') ?? 30, 'days', 1, 365))));
  api('POST', '/v1/payments/:id/capture', async (r) => {
    const p = await service.find('payments', r.params[0]!, r.mode);
    return ok(service.payment(await service.capture(p, optionalAmount(r.body), bool(r.body.final ?? true, 'final'))));
  });
  api('GET', '/v1/payments/:id/captures', async (r) => ok(await service.captures((await service.find('payments', r.params[0]!, r.mode)).id)));
  api('POST', '/v1/payments/:id/installments', async (r) => {
    const p = await service.find('payments', r.params[0]!, r.mode);
    const c = confirmParams(r.body);
    return ok({ object: 'list', data: await service.installmentPlans(p, c.channel, c.method), has_more: false });
  });
  api('POST', '/v1/payments/:id/void', async (r) => ok(service.payment(await service.void(await service.find('payments', r.params[0]!, r.mode), null, bool(r.body.keep_open ?? false, 'keep_open')))));
  /** For acquirers that tell the merchant about money taken back by letter or file, not by webhook. */
  api('POST', '/v1/payments/:id/returns', async (r) => {
    const p = await service.find('payments', r.params[0]!, r.mode);
    return ok(await service.returnFunds(p, { amount: amount(r.body.amount), reference: str(r.body.reference, 'reference', 200), reason: oneOf(r.body.reason ?? 'bank_return', 'reason', ['bank_return', 'chargeback'] as const) }, by(r)).then(() => service.returns(p.id)), 201);
  });
  api('GET', '/v1/payments/:id/returns', async (r) => ok(await service.returns((await service.find('payments', r.params[0]!, r.mode)).id)));
  api('POST', '/v1/payments/:id/sync', async (r) => ok(service.payment(await service.sync(await service.find('payments', r.params[0]!, r.mode)))));

  // Charges that repeat, with the token the channel returned after the first one.
  api('POST', '/v1/subscriptions', async (r) => {
    const { subscription, payment } = await subscriptions.create(r.mode, subscriptionParams(r.body, registry, r.mode));
    const { checkout_url } = service.payment(payment);
    return ok({ ...subscriptions.view(subscription), checkout_url: subscription.status === 'incomplete' ? checkout_url : null }, 201);
  });
  api('GET', '/v1/subscriptions', async (r) => ok(await subscriptions.list(r.mode, { limit: page(r).limit, before: page(r).after, status: r.query.get('status') ?? undefined })));
  api('GET', '/v1/subscriptions/:id', async (r) => ok(subscriptions.view(await subscriptions.find(r.params[0]!, r.mode))));
  api('GET', '/v1/subscriptions/:id/payments', async (r) => {
    const { rows, has_more } = await subscriptions.payments((await subscriptions.find(r.params[0]!, r.mode)).id, int(r.query.get('limit') ?? 100, 'limit', 1, 100), r.query.get('starting_after') ?? undefined);
    return ok({ object: 'list', data: rows.map((p) => service.payment(p)), has_more });
  });
  api('POST', '/v1/subscriptions/:id/cancel', async (r) => ok(subscriptions.view(await subscriptions.cancel(await subscriptions.find(r.params[0]!, r.mode), bool(r.body.at_period_end ?? false, 'at_period_end')))));

  // Where the merchant's own servers want to hear about events. Only admins: this sends payment data elsewhere.
  const noted = async (r: Req, type: string, e: { id: string; url: string }) => service.note(type, r.mode, { id: e.id, url: e.url }, by(r));
  view('GET', '/v1/webhook_endpoints', async (r) => ok({ ...(await webhooks.list(r.mode)), event_types: WEBHOOK_EVENTS }));
  view('GET', '/v1/webhook_endpoints/:id', async (r) => ok(webhooks.view(await webhooks.find(r.mode, r.params[0]!))));
  view('GET', '/v1/webhook_endpoints/:id/deliveries', async (r) => ok(await webhooks.deliveries(r.mode, r.params[0]!, r.query.get('starting_after') ?? undefined)));
  admin('POST', '/v1/webhook_endpoints', async (r) => {
    const e = await webhooks.add(r.mode, r.body);
    await noted(r, 'webhook.added', e);
    return ok(e, 201);
  });
  admin('PUT', '/v1/webhook_endpoints/:id', async (r) => {
    const e = await webhooks.update(r.mode, r.params[0]!, r.body);
    await noted(r, 'webhook.updated', e);
    return ok(e);
  });
  admin('DELETE', '/v1/webhook_endpoints/:id', async (r) => {
    const e = await webhooks.remove(r.mode, r.params[0]!);
    await noted(r, 'webhook.removed', e);
    return ok({ id: e.id, object: 'webhook_endpoint', deleted: true });
  });
  admin('POST', '/v1/webhook_endpoints/:id/roll_secret', async (r) => {
    const e = await webhooks.roll(r.mode, r.params[0]!);
    await noted(r, 'webhook.secret_changed', e);
    return ok(e);
  });
  admin('POST', '/v1/webhook_endpoints/:id/test', async (r) => ok(await webhooks.test(r.mode, r.params[0]!)));
  admin('POST', '/v1/webhook_deliveries/:id/resend', async (r) => ok(await webhooks.resend(r.mode, r.params[0]!)));

  api('POST', '/v1/refunds', async (r) => {
    const p = await service.find('payments', str(r.body.payment, 'payment', 64), r.mode);
    const reason = oneOf(r.body.reason ?? 'requested_by_customer', 'reason', ['duplicate', 'fraudulent', 'requested_by_customer'] as const);
    return ok(service.view('refunds', await service.refund(p, optionalAmount(r.body), reason, by(r), bool(r.body.despite_dispute ?? false, 'despite_dispute'))), 201);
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

  // Settlement files, as downloaded from the channel.
  view('GET', '/v1/settlements', async (r) => ok(await settlements.list(r.mode, { limit: int(r.query.get('limit') ?? 25, 'limit', 1, 100), after: r.query.get('starting_after') ?? undefined })));
  view('GET', '/v1/settlements/:id', async (r) => ok(await settlements.get(r.mode, r.params[0]!)));
  edit('POST', '/v1/settlements', async (r) => {
    const channel = str(r.body.channel, 'channel', 64);
    if (!registry.get(channel, r.mode)) throw invalid(`Channel "${channel}" is not connected in ${r.mode} mode`, 'channel');
    const mapping = optional(r.body.mapping, (v) => {
      const m = object(v, 'mapping');
      for (const k of Object.keys(m)) if (!(MAPPED as readonly string[]).includes(k)) throw invalid(`mapping has an unknown field "${k}". Known: ${MAPPED.join(', ')}`, 'mapping');
      for (const k of ['reference', 'currency', 'gross']) str(m[k], `mapping.${k}`, 200);
      return m as Mapping;
    });
    const added: any = await settlements.add(r.mode, { channel, name: str(r.body.name, 'name', 200), content: str(r.body.content, 'content', 20 * 1024 * KB), mapping: mapping ?? undefined, dryRun: bool(r.body.dry_run ?? false, 'dry_run') });
    if (added.object === 'settlement') await service.note('settlement.imported', r.mode, { id: added.id, name: added.name, channel, lines: added.lines }, by(r));
    return ok(added, added.object === 'settlement' ? 201 : 200);
  }, 24 * 1024 * KB);
  edit('DELETE', '/v1/settlements/:id', async (r) => {
    const s = await settlements.remove(r.mode, r.params[0]!);
    await service.note('settlement.removed', r.mode, { id: s.id, name: s.name, channel: s.channel, lines: s.lines }, by(r));
    return ok({ id: s.id, object: 'settlement', deleted: true });
  });
  view('GET', '/v1/policies', async (r) => ok(await policies(service, r.mode, config.policyUrl)));

  api('GET', '/v1/events', async (r) => ok(await service.list('events', r.mode, page(r))));
  api('GET', '/v1/events/:id', async (r) => ok(service.view('events', await service.find('events', r.params[0]!, r.mode))));

  edit('PUT', '/v1/channels/:id', async (r) => {
    if (!registry.get(r.params[0]!, r.mode)) throw new ApiError(404, 'not_found', `Channel "${r.params[0]}" is not connected in ${r.mode} mode`);
    return ok({ id: r.params[0], object: 'channel_settings', ...(await service.saveLimits(r.mode, r.params[0]!, r.body, by(r))) });
  });
  view('GET', '/v1/channels', async (r) => {
    const [limits, stateOf] = await Promise.all([service.limits(r.mode), service.channelStates(r.mode)]);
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
          currencies: ch ? registry.currencies(d.id, r.mode) : (d.currencies ?? null),
          enabled: Boolean(ch),
          settings: ch ? (limits[d.id] ?? NO_LIMITS) : null,
          processor: ch ? (ch.processor ?? d.id) : null,
          capabilities: mover ? { capture: !!mover.capture, multiple_captures: !!mover.multiCapture, three_d_secure: !!ch!.threeDSecure, recurring: !!ch!.recurring, installments: !!(mover.installmentPlans || ch!.cardForm && d.id === 'mercado_pago'), card_form: !!ch!.cardForm, void: !!mover.void, refund: !!mover.refund, dispute_evidence: !!mover.submitEvidence, dispute_accept: !!mover.acceptDispute } : null,
          webhook_url: ch && !ch.processor ? `${config.baseUrl}/webhooks/${r.mode}/${d.id}` : null,
          state: ch ? stateOf(d.id) : null,
          // The names of its server settings, never their values.
          config: d.config.map((f) => ({ name: envName(d.id, r.mode, f.name), required: !!f.required, default: f.default ?? null, help: f.help })),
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
      await service.heardFrom(mode, r.params[1]!, registry.webhookReady(r.params[1]!, mode) ? 'The signature did not match. Compare the secret here with the one at the channel' : 'The webhook secret is missing in the server settings').catch(() => {});
      throw new ApiError(400, 'invalid_webhook', 'Webhook signature or payload is not valid');
    }
    await service.heardFrom(mode, r.params[1]!, null).catch(() => {});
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
  /** What a customer reads about a decline. Banks write "Do Not Honor"; and a thief must not learn that the bank knows. */
  const forEyes = (code: unknown, message: string) => {
    const said = `${code ?? ''} ${message}`;
    if (/stolen|lost|pick.?up|fraud|security.?violation|restricted|suspect|risk|black.?list/i.test(said)) return 'The card was declined. Try another card or ask your bank.';
    if (/insufficient|not.?enough|balance/i.test(said)) return 'There is not enough money on this card. Try another card or pay another way.';
    if (/expired.?card|card.?(is |has )?expired/i.test(said)) return 'This card has expired. Use another one.';
    if (/cvc|cvv|security.?code/i.test(said)) return 'The security code is not right. Check it and try again.';
    if (/authenticat|3d.?s/i.test(said)) return 'Your bank could not confirm that it was you. Try again or pay another way.';
    if (/[.!?]$/.test(message.trim())) return message; // written for people
    return 'The card was declined. Try another card or ask your bank.';
  };
  /** Can this customer stop the subscription here? Not if the merchant has a page for it, nor a fixed number of payments they agreed to. */
  const cancelsHere = (s: Row) => !config.manageUrl && !s.max_charges;
  const customerView = async (p: Row) => {
    const { id, livemode, status, amount, amount_captured, amount_capturable, amount_refunded, amount_refund_pending, amount_returned, currency, description, order_id, return_url, next_action, last_error, installments, installment_plan } = service.payment(p, false);
    const error = last_error && { message: last_error.type === 'declined' ? forEyes(last_error.code, last_error.message) : UNAVAILABLE };
    const s = p.subscription_id ? await subscriptions.find(p.subscription_id, livemode ? 'live' : 'test') : null;
    // The clean-up closes a payment some time after its date; to the customer it ran out all the same.
    const late = expired(p) || (status === 'canceled' && p.expires_at !== null && p.expires_at <= p.updated);
    return {
      id, livemode, status: expired(p) ? 'canceled' : status, expired: late, tries: p.attempt, amount, amount_captured, amount_capturable, amount_released: status === 'succeeded' ? Math.max(0, amount - amount_captured) : 0, amount_refunded, amount_refund_pending, amount_returned,
      currency, description, order: order_id ?? id.slice(-8), return_url, next_action, last_error: error, installments, installment_plan,
      subscription: s && { status: s.status, interval: s.unit, interval_count: s.unit_count, charges: s.charges, max_charges: s.max_charges, next_charge: s.next_charge, ends: Boolean(s.cancel_at_end), can_cancel: cancelsHere(s) && (s.status === 'active' || s.status === 'past_due') && !s.cancel_at_end },
    };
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
      if (err.code === 'attempt_in_progress') throw new ApiError(err.status, err.code, 'An earlier try is still waiting for you at your bank. Finish it there, or pay another way in a few minutes.');
      if (err.code === 'invalid_state') throw new ApiError(err.status, err.code, 'This payment cannot be paid here any more. Reload the page to see how it stands.');
      throw new ApiError(err.status, err.code, err.status === 402 ? forEyes(err.extra.channel_code, err.message) : err.message);
    }
  }

  async function cardChoice(p: Row): Promise<{ best: boolean; card?: string }> {
    const mode: Mode = p.livemode ? 'live' : 'test';
    if ((await service.rules(mode)).checkout !== 'best') return { best: false };
    const isCard = (id: string) => Boolean(registry.definition(id)!.cards);
    // An open payment page stays the choice; a new one elsewhere could be paid as well.
    if (p.status === 'requires_action' && isCard(p.channel)) return { best: true, card: p.channel };
    const { options, three_d_secure } = await service.route(p, { method: 'card' });
    const limits = await service.limits(mode);
    const allowed: string[] | null = p.channels ? JSON.parse(p.channels) : null;
    // A route without any card channel must not take the card option away from the customer.
    const card = options.find((o) => isCard(o.channel))?.channel ?? registry.enabled(mode).find((d) => d.cards && (!allowed || allowed.includes(d.id)) && !service.unfit(p, d.id, limits) && !(three_d_secure === 'challenge' && service.cannotAsk(d.id, mode)))?.id;
    return { best: true, card };
  }

  open('GET', '/checkout/:id', async (r) => {
    const p = await checkoutPayment(r);
    const mode: Mode = p.livemode ? 'live' : 'test';
    const allowed: string[] | null = p.channels ? JSON.parse(p.channels) : null;
    const { best, card } = await cardChoice(p);
    // Once this payment needs a 3D Secure challenge, card channels that cannot ask for one are out.
    const challenge = (await service.route(p)).three_d_secure === 'challenge';
    const sub = p.subscription_id ? await subscriptions.find(p.subscription_id, mode) : null;
    // What the customer agrees to by paying.
    const agreement = p.recurring ? { interval: sub?.unit ?? null, interval_count: sub?.unit_count ?? null, max_charges: sub?.max_charges ?? null } : null;
    const [limits, health] = await Promise.all([service.limits(mode), service.health(p.livemode)]);
    const usable = registry
      .enabled(mode)
      // With routing, the customer sees one card option instead of a list of processors.
      .filter((d) => !best || !d.cards || d.id === card)
      .sort((a, b) => (best ? Number(b.cards ?? false) - Number(a.cards ?? false) : 0)) // it keeps its place when the processor changes
      .filter((d) => !allowed || allowed.includes(d.id))
      .filter((d) => !service.unfit(p, d.id, limits) && !(challenge && service.cannotAsk(d.id, mode)))
      .map((d) => {
        const ch = registry.get(d.id, mode)!;
        const own = service.info(p, limits[d.id]);
        // `cardForm`: the customer types the card here, in fields that belong to the channel.
        return { id: d.id, name: best && d.cards && d.id !== 'stripe' ? 'Card' : d.name, page: d.name, flow: ch.cardForm ? 'token' : (d.flow ?? 'token'), max_installments: own.maxInstallments ?? 1, config: ch.clientConfig?.(own) ?? {} };
      });
    // A channel that just refused our account would refuse this customer too. If nothing else is left, trying beats an empty page.
    const working = usable.filter((c) => health.get(c.id) !== 'refused');
    return ok({ merchant: config.merchantName, support: config.merchantContact ?? null, manage_url: sub ? (config.manageUrl ?? null) : null, payment: await customerView(p), agreement, channels: working.length ? working : usable });
  });
  open('POST', '/checkout/:id/session', async (r) => {
    const p = await checkoutPayment(r);
    const ch = await service.channelFor(p, str(r.body.channel, 'channel', 64));
    if (!ch.clientSession) throw invalid('This channel has no client session', 'channel');
    return ok(await forCustomer(ch.clientSession(service.info(p))));
  });
  open('POST', '/checkout/:id/installments', async (r) => {
    const p = await checkoutPayment(r);
    const c = confirmParams(r.body);
    return ok({ data: await forCustomer(service.installmentPlans(p, c.channel, c.method)) });
  });
  open('POST', '/checkout/:id/confirm', async (r) => {
    const p = await checkoutPayment(r);
    const c = confirmParams(r.body);
    // If the chosen card processor is down, move on to the next one with a page of its own.
    // Not after a decline: then the customer should hear about it and decide.
    const swap = registry.definition(c.channel)?.cards && (await service.rules(p.livemode ? 'live' : 'test')).checkout === 'best';
    if (swap) await service.channelFor(p, c.channel);
    const work = swap ? service.confirmBest(p.id, { [c.channel]: c.method }, { first: c.channel, method: 'card', cardsOnly: true, afterDecline: false, customer: true }) : service.confirm(p.id, c.channel, c.method, null, true);
    return ok(await customerView(await forCustomer(work)));
  });
  /** No further charges. What is paid for stays, so it ends with the period. */
  open('POST', '/checkout/:id/cancel_subscription', async (r) => {
    const p = await checkoutPayment(r);
    const s = p.subscription_id ? await subscriptions.find(p.subscription_id, p.livemode ? 'live' : 'test') : null;
    if (!s || !cancelsHere(s)) throw new ApiError(400, 'not_supported', 'Ask the shop to cancel this subscription');
    if (!s.cancel_at_end) await subscriptions.cancel(s, true, { type: 'customer' });
    return ok(await customerView((await db.all('SELECT * FROM payments WHERE id = ?', [p.id]))[0]!));
  });
  open('POST', '/checkout/:id/sync', async (r) => ok(await customerView(await forCustomer(service.sync(await checkoutPayment(r))))));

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
  // Everyone signs in as themselves. Nobody who works here needs the API key, which could also move money.

  const token = (h: IncomingMessage['headers']) => /(?:^|;\s*)hover_session=([^;]+)/.exec(h.cookie ?? '')?.[1] ?? '';
  // The dashboard names the mode it shows. Other sites cannot send this header along with the cookie; the browser would ask us first.
  const shown = (h: IncomingMessage['headers']): Mode | null => (h['x-hover-dashboard'] === 'live' ? 'live' : h['x-hover-dashboard'] === 'test' ? 'test' : null);
  const fromDashboard = (r: Req) => {
    if (!shown(r.headers)) throw new ApiError(403, 'forbidden', 'This call is for the dashboard only');
  };
  const cookie = (value: string, seconds: number) => ({ 'set-cookie': `hover_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${config.baseUrl.startsWith('https:') ? '; Secure' : ''}` });
  const modesOf = (s: Row) => config.modes.filter((m) => m === 'test' || s.live);
  const who = (s: Row) => ({ merchant: config.merchantName, staff: staff.view(s), modes: modesOf(s) });
  const signedIn = (s: { staff: Row; token: string; seconds: number }): Result => {
    if (!modesOf(s.staff).length) throw new ApiError(403, 'forbidden', 'This server runs in live mode only, and you do not have live access. Ask an admin');
    return { ...ok(who(s.staff)), headers: cookie(s.token, s.seconds) };
  };

  open('GET', '/dashboard', () =>
    file('dashboard.html', {
      'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'cache-control': 'no-store',
    }),
  );
  open('GET', '/dashboard/session', async (r) => {
    const s = await staff.bySession(token(r.headers));
    return ok(s && modesOf(s).length ? who(s) : null);
  });
  /** On a new server nobody can sign in yet. Then the page should say how the first account is made, not ask for a password. */
  open('GET', '/dashboard/setup', async () => ok({ accounts: (await db.all('SELECT id FROM staff LIMIT 1')).length > 0 }));
  open('POST', '/dashboard/login', async (r) => (fromDashboard(r), signedIn(await staff.signIn(r.body.email, r.body.password))));
  open('POST', '/dashboard/logout', async (r) => {
    fromDashboard(r);
    await staff.signOut(token(r.headers));
    return { ...ok({}), headers: cookie('', 0) };
  });
  open('POST', '/dashboard/invite', async (r) => {
    fromDashboard(r);
    if (r.body.password !== undefined) return signedIn(await staff.acceptInvite(r.body.token, r.body.password));
    const { name, email } = await staff.byInvite(r.body.token);
    return ok({ name, email });
  });
  view('POST', '/dashboard/password', async (r) => signedIn(await staff.changePassword(r.staff!, r.mode, r.body.current, r.body.password)));
  const days = (r: Req) => int(r.query.get('days') ?? 30, 'days', 1, 365);
  view('GET', '/dashboard/overview', async (r) => ok(await insights.overview(r.mode, days(r))));
  // Staff see subscriptions, not people.
  const subscriptionView = (s: Row) => {
    const { customer, metadata, ...rest } = subscriptions.view(s);
    return rest;
  };
  view('GET', '/dashboard/subscriptions', async (r) => {
    const list = await subscriptions.list(r.mode, { limit: 25, status: r.query.get('status') || undefined, before: r.query.get('before') || undefined, search: r.query.get('search')?.trim() || undefined });
    return ok({ ...list, data: list.data.map(({ customer, metadata, ...rest }) => rest) });
  });
  view('GET', '/dashboard/subscriptions/:id', async (r) => {
    const s = await subscriptions.find(r.params[0]!, r.mode);
    const { rows, has_more } = await subscriptions.payments(s.id, 25, r.query.get('before') || undefined);
    const payments = rows.map((p) => ({ id: p.id, status: p.status, amount: p.amount, currency: p.currency, amount_captured: p.amount_captured, amount_refunded: p.amount_refunded - p.refund_pending, amount_refund_pending: p.refund_pending, amount_returned: p.amount_returned, channel: p.channel, attempts: p.attempt, last_error: p.last_error ? JSON.parse(p.last_error) : null, card: p.card ? JSON.parse(p.card) : null, created: p.created }));
    return ok({ ...subscriptionView(s), payments, has_more, link_requests: await subscriptions.linkRequests(s) });
  });
  view('GET', '/dashboard/disputes', async (r) => {
    const q = (k: string) => r.query.get(k)?.trim() || undefined;
    return ok(await insights.disputes(r.mode, { status: q('status'), search: q('search'), after: optional(q('after'), (v) => { if (!/^\d\.\d+\.\w+$/.test(String(v))) throw invalid('after is not a place in this list', 'after'); return String(v); }) ?? undefined }));
  });
  view('GET', '/dashboard/disputes/:id', async (r) => ok((await insights.disputes(r.mode, { id: r.params[0]! })).data[0]));
  const paymentFilter = (r: Req) => {
    const q = (k: string) => r.query.get(k)?.trim() || undefined;
    const time = (k: string) => optional(q(k), (v) => int(v, k, 0, 1e11)) ?? undefined;
    return { status: q('status'), channel: q('channel'), search: q('search'), from: time('from'), to: time('to'), upto: q('upto') };
  };
  view('GET', '/dashboard/payments', async (r) => {
    return ok(await insights.payments(r.mode, { ...paymentFilter(r), before: r.query.get('before') || undefined }));
  });
  view('GET', '/dashboard/payments/:id', async (r) => ok(await insights.payment(r.mode, r.params[0]!)));

  view('GET', '/dashboard/payments.csv', async (r) => {
    return { body: insights.csv(r.mode, paymentFilter(r)), type: 'text/csv; charset=utf-8', headers: { 'cache-control': 'no-store' } };
  });
  view('GET', '/dashboard/payments.summary', async (r) => ok(await insights.summary(r.mode, paymentFilter(r))));
  /**
   * What became of something a person sent whose answer got lost. `unknown`: it never arrived, or was refused before anything
   * happened. Asking moves no money, whatever the answer.
   */
  view('GET', '/dashboard/operations/:key', async (r) => {
    const [seen] = await db.all('SELECT status, response, created FROM idempotency_keys WHERE id = ?', [`${r.mode}:${r.params[0]}`]);
    const answer = seen?.response ? JSON.parse(seen.response) : null;
    return ok({ object: 'operation', state: !seen ? 'unknown' : !answer ? (cutShort(seen) ? 'cut_short' : 'running') : seen.status < 300 ? 'done' : 'failed', error: answer?.error?.message ?? null, refund: answer?.refund ?? null, payment: answer?.payment ?? null });
  });
  /** Try the connection. In test mode this makes a few sandbox payments; in live mode it only signs in. */
  edit('POST', '/dashboard/channels/:id/check', async (r) => {
    const result = await verifyChannel(registry, r.params[0]!, r.mode);
    if (result.ok && r.mode === 'test') service.works(r.mode, r.params[0]!); // in live mode it only signed in
    return ok(result);
  });

  /** How a payment stands after a capture or cancel: many channels only accept those and say later whether it is done. */
  const standing = (p: Row) => {
    const { status, amount, amount_captured, currency, processor, pending_operation } = service.payment(p, false);
    return { status, amount, amount_captured, currency, processor, pending_operation };
  };
  // Moving money from the dashboard is a permission of its own, whatever the role.
  const move = (path: string, run: (r: Req, by: Actor) => Promise<unknown>, limit?: number) =>
    view('POST', path, async (r) => {
      if (!r.staff!.money) throw new ApiError(403, 'forbidden', 'Your account may not move money. Ask an admin who may');
      const result = (await run(r, by(r))) as Row;
      return ok({ done: true, ...(path.endsWith('/refund') ? { refund: service.view('refunds', result) } : {}), ...(/\/(capture|void)$/.test(path) ? { payment: standing(result) } : {}) });
    }, limit);
  const payment = (r: Req) => service.find('payments', r.params[0]!, r.mode);
  /** What the page showed as refunded or captured when the person decided. */
  const seen = (r: Req) => optional(r.body.seen, (v) => int(v, 'seen', 0, 999_999_999_999)) ?? undefined;
  const dispute = (r: Req) => service.find('disputes', r.params[0]!, r.mode);
  move('/dashboard/payments/:id/refund', async (r, by) => service.refund(await payment(r), optionalAmount(r.body), oneOf(r.body.reason, 'reason', ['duplicate', 'fraudulent', 'requested_by_customer'] as const), by, bool(r.body.despite_dispute ?? false, 'despite_dispute'), seen(r)));
  move('/dashboard/payments/:id/capture', async (r, by) => service.capture(await payment(r), optionalAmount(r.body), bool(r.body.final ?? true, 'final'), by, seen(r)));
  move('/dashboard/payments/:id/void', async (r, by) => service.void(await payment(r), by, bool(r.body.keep_open ?? false, 'keep_open')));
  move('/dashboard/subscriptions/:id/cancel', async (r, by) => subscriptions.cancel(await subscriptions.find(r.params[0]!, r.mode), bool(r.body.at_period_end, 'at_period_end'), by));
  move('/dashboard/subscriptions/:id/payment_link', async (r, by) => subscriptions.requestLink(await subscriptions.find(r.params[0]!, r.mode), by));
  move('/dashboard/refunds/:id/settled', async (r, by) => service.settleElsewhere(await service.find('refunds', r.params[0]!, r.mode), by));
  move('/dashboard/disputes/:id/evidence', async (r, by) => service.submitEvidence(await dispute(r), evidenceParams(r.body), by), 8 * 1024 * KB);
  move('/dashboard/disputes/:id/accept', async (r, by) => service.acceptDispute(await dispute(r), by));

  view('GET', '/dashboard/activity', async (r) => ok(await service.activity(r.mode, r.query.get('before') ?? undefined)));

  const link = ({ token, ...rest }: { token: string }) => ({ ...rest, link: `${config.baseUrl}/dashboard#invite=${token}` });
  admin('GET', '/dashboard/staff', async () => ok(await staff.list()));
  admin('POST', '/dashboard/staff', async (r) => ok(link(await staff.invite(r.staff!, r.mode, r.body)), 201));
  admin('PUT', '/dashboard/staff/:id', async (r) => ok(await staff.update(r.staff!, r.mode, r.params[0]!, r.body)));
  admin('POST', '/dashboard/staff/:id/link', async (r) => ok(link(await staff.newLink(r.staff!, r.mode, r.params[0]!))));

  open('GET', '/.well-known/apple-developer-merchantid-domain-association', async () => {
    if (!config.appleDomainAssociation) throw new ApiError(404, 'not_found', 'Not found');
    return { body: await readFile(config.appleDomainAssociation), type: 'text/plain' };
  });
  /** Someone who opens the bare address should see that it runs, and where to go. */
  open('GET', '/', async () => ({
    type: 'text/html; charset=utf-8',
    headers: { 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'", 'cache-control': 'no-store' },
    body: Buffer.from(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Hover is running</title>
<style>body{font:17px/1.55 system-ui,sans-serif;color:#22103a;max-width:560px;margin:14vh auto 0;padding:0 20px}h1{font-size:30px;line-height:1.15;margin:0 0 8px}ul{padding-left:20px}li{margin:10px 0}a{color:inherit;font-weight:700}</style>
<h1>The payment server is running</h1><p>Customers never need this page; they get a payment link of their own.</p>
<ul><li><a href="/dashboard">Open the dashboard</a> to follow payments. The first account is made on the server with <code>npm run staff</code>.</li>
<li><a href="https://github.com/crabxmz/hover_payment_orchestration_platform#start">Read the guide</a> to take a first test payment.</li><li><a href="/health">See if the database answers</a></li></ul></html>`),
  }));
  open('GET', '/health', async () => {
    await db.all('SELECT 1 AS ok');
    return ok({ ok: true, database: db.kind });
  });

  // ------------------------------------------------------------ plumbing

  /** The API key, or on routes with a role, someone signed in at the dashboard. /dashboard/ routes are for people only. */
  async function authenticate(h: IncomingMessage['headers'], kind: 'api' | Role, path: string): Promise<{ mode: Mode; staff: Row | null }> {
    const mode = shown(h);
    if (kind !== 'api' && !h.authorization && mode) {
      const s = await staff.bySession(token(h));
      if (!s) throw new ApiError(401, 'signed_out', 'Your session has ended. Sign in again');
      if (!modesOf(s).includes(mode)) throw new ApiError(403, 'forbidden', `You do not have access to ${mode} mode`);
      if (!allows(s, kind)) throw new ApiError(403, 'forbidden', kind === 'admin' ? 'Only admins can do this' : 'Your account can look but not change anything. Ask an admin for the editor role');
      return { mode, staff: s };
    }
    if (path.startsWith('/dashboard/')) throw new ApiError(401, 'signed_out', 'Sign in at the dashboard');
    const [scheme, value = ''] = (h.authorization ?? '').split(' ', 2);
    const key = scheme?.toLowerCase() === 'basic' ? Buffer.from(value, 'base64').toString().split(':')[0]! : scheme?.toLowerCase() === 'bearer' ? value : '';
    for (const mode of config.modes) if (safeEqual(key, config.keys[mode]!)) return { mode, staff: null };
    throw new ApiError(401, 'unauthorized', 'Send your API key as "Authorization: Bearer <key>"');
  }

  /** Nothing here takes ten minutes. The server stopped in the middle, and nobody wrote down how far it got. */
  const cutShort = (op: Row) => !op.response && op.created < Math.floor(Date.now() / 1000) - 600;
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
      if (seen && cutShort(seen)) throw new ApiError(409, 'outcome_unknown', 'An earlier request with this Idempotency-Key was cut off, and part of it may have happened. Look it up first, a payment by its order_id for example. If it is not there, send it again with a new key');
      if (!seen?.response) throw new ApiError(409, 'request_in_progress', 'A request with this Idempotency-Key is still running');
      return { status: seen.status, body: JSON.parse(seen.response), headers: { 'idempotent-replayed': 'true' } };
    }
    let result: Result;
    try {
      result = await route.run(r);
    } catch (e) {
      const err = errorResult(e);
      // Nothing happened on a rejected or conflicting request, so the key may be used again. Unless a payment was created.
      const made = path === '/v1/payments' && (err.body as any).error.payment;
      if (!made && [400, 404, 409].includes(err.status!)) await db.run('DELETE FROM idempotency_keys WHERE id = ?', [id]);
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
    const auth = route.kind !== 'open' ? await authenticate(req.headers, route.kind, url.pathname) : { mode: undefined as unknown as Mode, staff: null };
    const raw = await readBody(req, route.limit);
    let body: Record<string, any> = {};
    if (raw.length && !url.pathname.startsWith('/webhooks/')) {
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        throw invalid('The request body is not valid JSON');
      }
      if (typeof body !== 'object' || body === null || Array.isArray(body)) throw invalid('The request body must be a JSON object');
      refuseCardData(body);
      if (/^\/v1\/(payments|subscriptions|refunds)/.test(url.pathname)) refuseCardNumbers(body);
    }
    const r: Req = { params: route.pattern.exec(url.pathname)!.slice(1), query: url.searchParams, headers: req.headers, raw, body, ...auth };
    // Answers with sign-in links or sessions must not be kept for replay.
    const keep = !auth.staff || /^\/dashboard\/(payments|refunds|disputes|subscriptions)\//.test(url.pathname);
    return route.kind !== 'open' && keep && route.method === 'POST' ? idempotent(route, url.pathname, r) : route.run(r);
  }

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    let result: Result;
    try {
      result = await dispatch(req);
    } catch (e) {
      result = errorResult(e);
      if (result.status! >= 500) console.error(`${req.method} ${req.url?.split('?')[0]} ->`, e instanceof ApiError || e instanceof ChannelError ? e.message : e);
    }
    const plain = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin' };
    if (typeof (result.body as any)?.[Symbol.asyncIterator] === 'function') {
      res.writeHead(result.status ?? 200, { 'content-type': result.type!, ...plain, ...result.headers });
      // If this breaks off, so does the connection: half a file must not look like a whole one.
      return void (await pipeline(Readable.from(result.body as AsyncIterable<string>), res).catch((e) => console.error('export:', e.message)));
    }
    const body = Buffer.isBuffer(result.body) ? result.body : JSON.stringify(result.body);
    res.writeHead(result.status ?? 200, {
      'content-type': result.type ?? 'application/json',
      'content-length': Buffer.byteLength(body),
      ...plain,
      ...(result.type ? {} : { 'cache-control': 'no-store' }),
      ...result.headers,
    });
    res.end(body);
  };

  /** Work that nobody asks for by a request: sending webhooks and charging subscriptions. Returns how to stop it. */
  function start(): () => Promise<void> {
    const loops = [
      loop(5_000, async () => { while (await webhooks.run()); }),
      loop(20_000, () => subscriptions.run()),
      loop(20_000, () => upkeep.run()),
    ];
    loops[2]!.soon(); // whatever was left open when the server stopped
    service.wake = loops[0]!.soon;
    return async () => {
      service.wake = () => {};
      await Promise.all(loops.map((l) => l.stop()));
    };
  }
  return { handler, service, subscriptions, webhooks, upkeep, start };
}

/** Run something every `ms`, never twice at a time. `soon`: also shortly from now. */
function loop(ms: number, work: () => Promise<unknown>) {
  let running: Promise<unknown> | undefined;
  let again = false;
  let early: NodeJS.Timeout | undefined;
  const run = () => {
    if (running) return void (again = true);
    running = work()
      .catch((e) => console.error('background work:', e.message))
      .finally(() => {
        running = undefined;
        if (again) (again = false), soon();
      });
  };
  // A moment later, so that the transaction that asked for it is through.
  const soon = () => (early ??= setTimeout(() => ((early = undefined), run()), 100));
  const timer = setInterval(run, ms);
  return { soon, stop: async () => (clearInterval(timer), clearTimeout(early), (again = false), void (await running)) };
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
function bool(v: unknown, param: string): boolean {
  if (typeof v !== 'boolean') throw invalid(`${param} must be true or false`, param);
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
  const c = String(v).toUpperCase();
  // Channels would refuse it much later, in front of the customer.
  if (!COUNTRIES.includes(c)) throw invalid(`country must be a two-letter ISO 3166 code${c === 'UK' ? '. The United Kingdom is GB' : ''}`, 'country');
  return c;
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
      if (out.email && !/^[^\s@]+@[^\s@]+\.[^\s@.]+$/.test(out.email)) throw invalid('customer.email is not an email address', 'customer.email');
      return out;
    }),
    metadata,
    routing_data: optional(b.routing_data, parseRoutingData),
    three_d_secure: optional(b.three_d_secure, (v) => oneOf(v, 'three_d_secure', THREE_D_SECURE)),
    recurring: optional(b.recurring, (v) => oneOf(v, 'recurring', ['first', 'repeat'] as const)),
    max_installments: optional(b.max_installments, (v) => int(v, 'max_installments', 1, 48)),
    order_id: optional(b.order_id, (v) => str(v, 'order_id', 100)),
    expires_at: optional(b.expires_at, (v) => {
      const t = Math.floor(Date.now() / 1000);
      if (typeof v !== 'number' || !Number.isInteger(v) || v < t + 60 || v > t + 366 * 86400) throw invalid('expires_at must be a time in Unix seconds, from one minute to one year ahead', 'expires_at');
      return v;
    }),
    return_url: optional(b.return_url, (v) => webUrl(v, 'return_url')),
  };
}

function subscriptionParams(b: Record<string, any>, registry: Registry, mode: Mode): SubscriptionParams {
  for (const k of ['capture_method', 'max_installments', 'recurring', 'routing_data', 'three_d_secure', 'order_id', 'expires_at']) if (b[k] !== undefined) throw invalid(`${k} does not work with subscriptions`, k);
  const { amount, currency, channels, description, country, customer, metadata, return_url } = createParams(b, registry, mode);
  const start = b.channel === undefined && b.payment_method === undefined ? null : confirmParams(b);
  if (start) {
    const ch = registry.get(start.channel, mode);
    if (!ch?.recurring) throw invalid(`Channel "${start.channel}" ${ch ? 'cannot take recurring payments' : `is not enabled in ${mode} mode`}`, 'channel');
    if (channels && !channels.includes(start.channel)) throw invalid('channels does not include channel', 'channels');
    if (typeof start.method.token !== 'string' || !start.method.token) throw invalid('payment_method.token must be the recurring_token of an earlier payment', 'payment_method');
  }
  const interval = oneOf(b.interval, 'interval', INTERVALS);
  return {
    amount, currency, channels, description, country, customer, metadata, return_url, interval,
    interval_count: int(b.interval_count ?? 1, 'interval_count', 1, { day: 365, week: 52, month: 12, year: 1 }[interval]),
    max_charges: optional(b.max_charges, (v) => int(v, 'max_charges', 2, 1000)),
    start: start && { channel: start.channel, token: start.method.token as string },
  };
}

const PAYMENT_STATUSES = ['requires_payment_method', 'processing', 'requires_action', 'authorized', 'succeeded', 'canceled'] as const;
const NETWORKS = FIELDS.find((f) => f.id === 'card_network')!.values!;
function confirmParams(b: Record<string, any>): { channel: string; method: PaymentMethod } {
  const channel = str(b.channel, 'channel', 64);
  const m = b.payment_method;
  // Channels with a hosted page need none; the core rejects a missing token for the others.
  if (m === undefined) return { channel, method: { token: '' } };
  if (typeof m !== 'object' || m === null) throw invalid('payment_method must be an object with a token', 'payment_method');
  const more = { installments: optional(m.installments, (v) => int(v, 'payment_method.installments', 1, 48)) ?? undefined, network: optional(m.network, (v) => oneOf(v, 'payment_method.network', NETWORKS)) ?? undefined };
  if (m.card !== undefined || m.number !== undefined || (typeof m.token === 'string' && looksLikeCard(m.token)))
    throw invalid('Never send card numbers here. Send the token made by the channel in the browser', 'payment_method');
  if (typeof m.token !== 'object' || m.token === null) str(m.token, 'payment_method.token', 20_000);
  return { channel, method: { token: m.token, session: optional(m.session, (v) => str(v, 'payment_method.session', 255)) ?? undefined, ...more } };
}

/** Card details have no business here under any name. Refuse them before anything is stored or logged. */
function refuseCardData(v: unknown): void {
  if (typeof v !== 'object' || v === null) return;
  for (const [k, x] of Object.entries(v)) {
    if (/^(card_?number|pan|cvc2?|cvv2?|card_?security_?code)$/i.test(k)) throw invalid(`Never send card details here ("${k}"). Send the token made by the channel in the browser`, k);
    refuseCardData(x);
  }
}

/** Texts that end up in our database: a card number typed into a note or an email field must not. Tokens belong to the channels. */
function refuseCardNumbers(v: unknown, at = ''): void {
  if (typeof v === 'string') {
    // Only what a card network issues, so that long order numbers pass.
    for (const [run] of v.matchAll(/(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g)) {
      const d = run.replace(/[ -]/g, '');
      if (/^(4(\d{12}|\d{15}|\d{18})|(5[1-5]|2[2-7])\d{14}|3[47]\d{13}|(6011|65\d\d|64[4-9]\d|35\d\d|62\d\d)\d{12}|3(0[0-5]|[689]\d)\d{11})$/.test(d) && looksLikeCard(d)) throw invalid(`${at} holds what looks like a card number. Never send card numbers here`, at);
    }
  } else if (typeof v === 'object' && v !== null) for (const [k, x] of Object.entries(v)) if (!/^payment_methods?$/.test(k)) refuseCardNumbers(x, at ? `${at}.${k}` : k);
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
