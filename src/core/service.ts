import { createHash, randomBytes } from 'node:crypto';
import { timedId as id } from './ids.ts';
import type { Registry } from '../channels/index.ts';
import type { CardInfo, Channel, ChannelEvent, ChannelPayment, ChannelRefund, DisputeStatus, Evidence, InstallmentPlan, Mode, PaymentInfo, PaymentMethod, RefundInput } from '../channels/types.ts';
import type { Db, Row, Stmt } from '../db.ts';
import type { Actor } from './staff.ts';
import { deliveries } from './webhooks.ts';
import { DEFAULT_RULES, describeChanges, isHardDecline, plan, type Facts, type Plan, type Ruleset, type Tally, type ThreeDSecure } from './routing.ts';
import { FIELDS, NO_LIMITS, parseChannelSettings, type ChannelSettings, type RoutingData } from './fields.ts';
import { ApiError, ChannelError, invalid, toApiError } from '../errors.ts';

/**
 * Payment status:
 *
 *   requires_payment_method -> processing -> requires_action -> processing ...
 *            ^                     |-> authorized -> succeeded
 *            |--- declined --------|-> succeeded
 *   any status before `succeeded` can end in `canceled`
 *
 * Refunds and disputes do not change the status; look at amount_refunded and the dispute.
 */
export type PaymentStatus = 'requires_payment_method' | 'processing' | 'requires_action' | 'authorized' | 'succeeded' | 'canceled';

const now = () => Math.floor(Date.now() / 1000);
const json = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));
const parse = (v: string | null) => (v ? JSON.parse(v) : null);
/** Tries that say something about the channel. One that follows a decline gets the hard cases, which would make every fallback channel look bad. */
const FRESH = "NOT EXISTS (SELECT 1 FROM attempts b WHERE b.payment_id = a.payment_id AND b.number < a.number AND b.status = 'declined')";
const attemptKey = (p: Row) => `${p.id}:${p.attempt}`;

/** How long an unanswered capture or void blocks another one. */
const OP_STALE = 120;
/** After this long, an attempt the channel has no record of never happened. */
const ATTEMPT_LOST = 15 * 60;
/** Channels forget idempotency keys after about a day; past this, re-sending a refund could pay twice. */
const REFUND_RESEND = 23 * 3600;

/** A channel counts as unhealthy when this many recent tries hit trouble on its side, and at least half of all. */
const TROUBLE = { seconds: 300, errors: 3 };
const TRACK_RECORD = 30 * 86400;
/** A channel that refuses our account will refuse the next customer too. After this long one more may try, in case it was put right. */
const REFUSED = 15 * 60;
export type Health = 'refused' | 'no_answer' | 'approval_drop';
/** Or when, out of this many recent payments, less than half as many are approved as usual. */
const SLUMP = { seconds: 1800, payments: 20 };
/** Cards tried on one payment by its customer in a day. Real people need two or three; card testers need hundreds. */
const MOST_CARDS = 10;

/** How one try to pay ended. `error`: the channel's trouble. `rejected`: our request was wrong. */
type Outcome = 'approved' | 'declined' | 'error' | 'rejected' | 'abandoned';

export interface CreateParams {
  amount: number;
  currency: string;
  capture_method: 'automatic' | 'manual';
  channels: string[] | null;
  description: string | null;
  country: string | null;
  customer: PaymentInfo['customer'];
  metadata: Record<string, string>;
  routing_data?: RoutingData | null;
  max_installments?: number | null;
  /** `first`: ask the customer to agree to later charges. `repeat`: such a later charge, without the customer. */
  recurring?: 'first' | 'repeat' | null;
  subscription_id?: string | null;
  /** Overrides what the routing rule says. */
  three_d_secure?: ThreeDSecure | null;
  /** The merchant's own number for the order. */
  order_id?: string | null;
  /** After this time the checkout is closed. */
  expires_at?: number | null;
  return_url: string | null;
}

type Limits = Record<string, ChannelSettings>;
const versionOf = (value: string | null) => (value === null ? 'initial' : createHash('sha256').update(value).digest('hex').slice(0, 16));

export class Service {
  db: Db;
  registry: Registry;
  baseUrl: string;
  constructor(db: Db, registry: Registry, baseUrl: string) {
    this.db = db;
    this.registry = registry;
    this.baseUrl = baseUrl;
  }

  // ---------------------------------------------------------------- reading

  async find(table: 'payments' | 'refunds' | 'disputes' | 'events', objectId: string, mode: Mode): Promise<Row> {
    const [row] = await this.db.all(`SELECT * FROM ${table} WHERE id = ? AND livemode = ?`, [objectId, mode === 'live']);
    if (!row) throw new ApiError(404, 'not_found', `No such ${table.slice(0, -1)}: ${objectId}`);
    return row;
  }

  async list(table: 'payments' | 'refunds' | 'disputes' | 'events', mode: Mode, q: { limit: number; after?: string; before?: string; payment?: string; status?: string; order_id?: string }) {
    let where = 'livemode = ?';
    const params: unknown[] = [mode === 'live'];
    if (q.payment && (table === 'refunds' || table === 'disputes')) {
      where += ' AND payment_id = ?';
      params.push(q.payment);
    }
    for (const k of ['status', 'order_id'] as const)
      if (q[k] !== undefined && table === 'payments') {
        where += ` AND ${k} = ?`;
        params.push(q[k]);
      }
    // Newest first. `after` pages towards older rows, `before` towards newer ones.
    const cursor = q.before ?? q.after;
    const [cmp, dir] = q.before ? ['>', 'ASC'] : ['<', 'DESC'];
    if (cursor) {
      const a = await this.find(table, cursor, mode);
      where += ` AND (created ${cmp} ? OR (created = ? AND id ${cmp} ?))`;
      params.push(a.created, a.created, a.id);
    }
    const rows = await this.db.all(`SELECT * FROM ${table} WHERE ${where} ORDER BY created ${dir}, id ${dir} LIMIT ?`, [...params, q.limit + 1]);
    const data = rows.slice(0, q.limit);
    if (q.before) data.reverse();
    return { object: 'list', data: data.map((r) => this.view(table, r)), has_more: rows.length > q.limit };
  }

  view(table: 'payments' | 'refunds' | 'disputes' | 'events', r: Row): Record<string, unknown> {
    if (table === 'payments') return this.payment(r);
    if (table === 'refunds') return refundView(r);
    if (table === 'disputes') return disputeView(r);
    return { id: r.id, object: 'event', type: r.type, livemode: Boolean(r.livemode), created: r.created, actor: parse(r.actor), data: parse(r.data) };
  }

  payment(p: Row, secret = true) {
    return {
      id: p.id,
      object: 'payment',
      livemode: Boolean(p.livemode),
      status: p.status as PaymentStatus,
      amount: p.amount,
      amount_captured: p.amount_captured,
      amount_capturable: p.status === 'authorized' ? p.amount - p.amount_captured : 0,
      // `capture` or `void`: sent, and the channel has not said yet that it is done. Until then nothing is.
      pending_operation: (p.pending_op ?? null) as 'capture' | 'void' | null,
      operation_error: parse(p.op_error ?? null) as { operation: 'capture' | 'void'; code: string; message: string } | null,
      // Only what a channel has confirmed. What is still on its way is reserved, but nobody has it yet.
      amount_refunded: p.amount_refunded - p.refund_pending,
      amount_refund_pending: p.refund_pending,
      amount_returned: p.amount_returned,
      currency: p.currency,
      capture_method: p.capture_method,
      max_installments: p.max_installments ?? null,
      installments: p.installments ?? null,
      installment_plan: parse(p.installment_plan ?? null),
      card: parse(p.card ?? null),
      three_d_secure: p.three_d_secure ?? null,
      recurring: p.recurring ?? null,
      subscription: p.subscription_id ?? null,
      channel: p.channel,
      processor: p.processor,
      reference: p.reference,
      channels: parse(p.channels),
      description: p.description,
      order_id: p.order_id ?? null,
      country: p.country,
      customer: parse(p.customer),
      metadata: parse(p.metadata),
      routing_data: parse(p.routing_data ?? null),
      return_url: p.return_url,
      next_action: parse(p.next_action),
      last_error: parse(p.last_error),
      expires_at: p.expires_at ?? null,
      created: p.created,
      // Only for the API key, never in events, webhooks, the checkout or the dashboard.
      ...(secret ? { recurring_token: p.recurring_token ?? null, client_secret: p.client_secret, checkout_url: `${this.baseUrl}/pay/${p.id}#${p.client_secret}` } : {}),
    };
  }

  /** `limits` only where installments matter. */
  info(p: Row, own?: ChannelSettings): PaymentInfo {
    return {
      maxInstallments: p.recurring ? 1 : (p.max_installments ?? own?.installments ?? null), // the customer already agrees to further charges
      id: p.id,
      amount: p.amount,
      currency: p.currency,
      capture: p.capture_method === 'automatic',
      description: p.description ?? p.id,
      country: p.country,
      customer: parse(p.customer),
      ...(p.recurring ? { recurring: 'first' as const } : {}), // whoever sees the checkout is the customer
      returnUrl: `${this.baseUrl}/pay/${p.id}`,
    };
  }

  /** The channel a payment may use, or an error that says why not. */
  async channelFor(p: Row, channelId: string): Promise<Channel> {
    const allowed: string[] | null = parse(p.channels);
    const ch = this.registry.get(channelId, p.livemode ? 'live' : 'test');
    if (!ch || (allowed && !allowed.includes(channelId))) throw invalid(`Channel "${channelId}" is not enabled for this payment`, 'channel');
    const why = this.unfit(p, channelId, await this.limits(p.livemode ? 'live' : 'test'));
    if (why) throw invalid(`Channel "${channelId}" ${why.message}`, why.param);
    return ch;
  }

  /** Why a channel cannot take this payment, or null if it can. */
  unfit(p: Row, channelId: string, limits: Limits): { message: string; param: string } | null {
    const mode: Mode = p.livemode ? 'live' : 'test';
    const ch = this.registry.get(channelId, mode)!;
    if (p.recurring && !ch.recurring) return { message: 'cannot take recurring payments', param: 'recurring' };
    // A wallet can do what its acquirer can.
    for (const id of new Set([channelId, ch.processor ?? channelId])) {
      const def = this.registry.definition(id)!;
      const own = limits[id] ?? NO_LIMITS;
      if (!own.active) return { message: 'is switched off', param: 'channel' };
      if (own.currencies && !own.currencies.includes(p.currency)) return { message: `is not set up to take ${p.currency}`, param: 'currency' };
      if (own.countries && !own.countries.includes(p.country)) return { message: p.country ? `is not set up to take payments from ${p.country}` : 'needs country on the payment', param: 'country' };
      const takes = this.registry.currencies(id, mode);
      if (takes && !takes.includes(p.currency)) return { message: `does not take ${p.currency}`, param: 'currency' };
      if (p.capture_method === 'manual' && !this.registry.get(id, mode)?.capture && id === (ch.processor ?? channelId)) return { message: 'cannot authorize now and capture later', param: 'capture_method' };
      const info: any = this.info(p);
      const missing = def.needs?.find((path) => !path.split('.').reduce((o, k) => o?.[k], info));
      if (missing) return { message: `needs ${missing} on the payment`, param: missing };
    }
    return null;
  }

  /** The channel that holds the money, with the method we are about to call. */
  #processor<K extends keyof Channel>(row: Row, method: K): Channel & Required<Pick<Channel, K>> {
    const ch = this.registry.get(row.processor, row.livemode ? 'live' : 'test');
    if (!ch) throw new ApiError(409, 'channel_not_configured', `Channel "${row.processor}" is no longer configured`);
    if (!ch[method]) throw new ApiError(400, 'not_supported', `Channel "${row.processor}" does not support this operation`);
    return ch as any;
  }

  // ---------------------------------------------------------------- writing

  /** A payment as events store it. The next action can hold a channel's client secret, which has no place in a log. */
  #snapshot(p: Row) {
    const { next_action, ...rest } = this.payment(p, false);
    return rest;
  }

  /** Called after an event was written, so that webhooks go out at once. */
  wake = () => {};
  /** Called when a payment of a subscription changed. */
  onSubscriptionPayment?: (p: Row) => Promise<void>;

  /** Write down what happened, and queue it for the merchant's webhooks in the same transaction. */
  event(type: string, livemode: number, object: any, by: Actor | null = null): Stmt[] {
    const paymentId = type.startsWith('payment.') ? object.id : (object?.payment ?? null);
    const eventId = id('evt');
    this.wake();
    return [{ sql: 'INSERT INTO events (id, livemode, type, data, actor, payment_id, created) VALUES (?, ?, ?, ?, ?, ?, ?)', params: [eventId, livemode, type, JSON.stringify(object), json(by), paymentId, now()] }, ...deliveries(eventId, type, livemode)];
  }

  /** Talk to a channel about a payment and write down how long it took and how it ended. */
  async #timed<T>(p: Row, channel: string, operation: string, work: () => Promise<T>): Promise<T> {
    const at = Date.now();
    const start = performance.now();
    let outcome = 'ok';
    let code: string | null = null;
    try {
      const r: any = await work();
      if (r?.status === 'failed') [outcome, code] = ['declined', r.error?.code ?? null];
      return r;
    } catch (e) {
      [outcome, code] = e instanceof ChannelError ? [e.kind, e.code] : ['bug', null];
      throw e;
    } finally {
      const row = { id: id('call'), payment_id: p.payment_id ?? p.id, livemode: p.livemode, channel, operation, outcome, code, ms: Math.round(performance.now() - start), at };
      const { sql, params } = insert('channel_calls', row);
      // The log must never stand in the way of a payment.
      await this.db.run(sql, params).catch((e) => console.error('channel log:', e.message));
      if (Math.random() < 0.01) await this.db.run('DELETE FROM channel_calls WHERE at < ?', [at - 90 * 86400_000]).catch(() => {});
    }
  }

  /**
   * The only way a payment row changes. `fn` looks at the current row and returns
   * the change, or null for none. The write succeeds only if nobody else changed
   * the row meanwhile; otherwise `fn` runs again on the fresh row. The change, its
   * event and any `also` statements commit together.
   */
  async #mutate(paymentId: string, fn: (p: Row) => { set: Row; event?: string; by?: Actor | null; also?: (next: Row) => Stmt[] } | null): Promise<Row> {
    for (let i = 0; i < 50; i++) {
      const [p] = await this.db.all('SELECT * FROM payments WHERE id = ?', [paymentId]);
      if (!p) throw new ApiError(404, 'not_found', `No such payment: ${paymentId}`);
      const change = fn(p);
      if (!change) return p;
      const set: Row = { ...change.set, next_check: null, version: p.version + 1, updated: now() };
      const next = { ...p, ...set };
      const cols = Object.keys(set);
      const failed = await this.db.batch([
        { sql: `UPDATE payments SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ? AND version = ?`, params: [...cols.map((c) => set[c]), p.id, p.version], expect: 1 },
        ...(change.also?.(next) ?? []),
        ...(change.event ? [...this.event(change.event, p.livemode, this.#snapshot(next), change.by)] : []),
      ]);
      if (failed === -1) return next;
      await new Promise((r) => setTimeout(r, Math.random() * 10));
    }
    throw new ApiError(409, 'conflict', 'The payment is being changed by other requests; try again');
  }

  /** A payment that is not stored yet. */
  draft(mode: Mode, c: CreateParams): Row {
    const t = now();
    return {
      id: id('pay'),
      version: 1,
      livemode: Number(mode === 'live'),
      amount: c.amount,
      amount_captured: 0,
      amount_refunded: 0,
      amount_returned: 0,
      refund_pending: 0,
      installment_quote: null,
      installment_plan: null,
      three_d_secure: c.three_d_secure ?? null,
      order_id: c.order_id ?? null,
      expires_at: c.expires_at ?? null,
      next_check: null,
      reopen: 0,
      currency: c.currency,
      status: 'requires_payment_method',
      capture_method: c.capture_method,
      channel: null,
      processor: null,
      reference: null,
      attempt: 0,
      channels: json(c.channels),
      description: c.description,
      country: c.country,
      customer: json(c.customer),
      metadata: JSON.stringify(c.metadata),
      routing_data: json(c.routing_data),
      max_installments: c.max_installments ?? null,
      installments: null,
      card: null,
      recurring: c.recurring ?? null,
      recurring_token: null,
      subscription_id: c.subscription_id ?? null,
      return_url: c.return_url,
      client_secret: randomBytes(24).toString('base64url'),
      next_action: null,
      last_error: null,
      created: t,
      updated: t,
    };
  }

  async createPayment(mode: Mode, c: CreateParams): Promise<Row>;
  /** Null if one of the `also` statements did not get what it expected. */
  async createPayment(mode: Mode, c: CreateParams, also: (p: Row) => Stmt[]): Promise<Row | null>;
  async createPayment(mode: Mode, c: CreateParams, also?: (p: Row) => Stmt[]): Promise<Row | null> {
    const p = this.draft(mode, c);
    const failed = await this.db.batch([...(also?.(p) ?? []), insert('payments', p), ...this.event('payment.created', p.livemode, this.#snapshot(p))]);
    return failed === -1 ? p : null;
  }

  /** `customer`: the customer is at the checkout right now. Decides whether a `repeat` payment may ask them to confirm. */
  async confirm(paymentId: string, channelId: string, method: PaymentMethod, rule: string | null = null, customer = false): Promise<Row> {
    let [p] = await this.db.all('SELECT * FROM payments WHERE id = ?', [paymentId]);
    const ch = await this.channelFor(p!, channelId);
    assertConfirmable(p!);
    if (customer) await this.#limitCards(paymentId);
    if (method.token === '' && this.registry.definition(channelId)!.flow !== 'redirect') throw invalid(`Channel "${channelId}" needs a payment_method`, 'payment_method');
    const own = (await this.limits(p!.livemode ? 'live' : 'test'))[channelId];
    const repeat = p!.recurring === 'repeat' && !customer;
    const parts = method.installments ?? 1;
    if (p!.recurring && parts > 1) throw invalid('A recurring payment cannot also be paid in installments', 'payment_method.installments');
    if (parts > 1) {
      if (!ch.installmentPlans && !ch.cardForm) throw invalid(`Channel "${channelId}" cannot take installments`, 'payment_method.installments');
      const most = this.info(p!, own).maxInstallments ?? 1;
      if (parts > most) throw invalid(most > 1 ? `This payment can be paid in up to ${most} parts` : 'Installments are not switched on for this payment. Set max_installments, or turn them on for the channel', 'payment_method.installments');
    }
    const hosted = this.registry.definition(channelId)!.flow === 'redirect' && method.token === '';
    if (hosted && p!.status === 'requires_action' && p!.channel === channelId) {
      // The customer went back and chose the same channel again: send them to the page that is already open.
      p = await this.sync(p!);
      if (p.status !== 'requires_payment_method') return p;
    }
    const challenge = await this.#challenge(p!, channelId, repeat);
    if (challenge && !ch.threeDSecure) throw new ApiError(400, 'three_d_secure_unavailable', `Channel "${channelId}" cannot ask for 3D Secure, which this payment needs now`, { param: 'channel' });
    if (p!.reference) await this.#retire(p!);
    const before = p!.attempt;

    // Claim the payment. Of two simultaneous confirms, one gets the attempt and one gets a 409.
    p = await this.#mutate(paymentId, (p) => {
      assertConfirmable(p);
      if (p.attempt !== before) throw new ApiError(409, 'conflict', 'Another attempt to pay just started');
      return { set: { status: 'processing', attempt: p.attempt + 1, channel: channelId, processor: ch.processor ?? channelId, reference: null, next_action: null, last_error: null, installments: parts > 1 ? parts : null, installment_plan: parts > 1 ? json((parse(p.installment_quote) as InstallmentPlan[] | null)?.find((x) => x.count === parts)) : null, card: null }, also: (next) => [
          insert('attempts', { id: attemptKey(next), payment_id: p.id, number: next.attempt, livemode: p.livemode, channel: channelId, currency: p.currency, country: p.country, amount: p.amount, rule, status: 'open', code: null, message: null, created: now(), updated: now() }),
        ] };
    });
    const attempt = p!.attempt;

    let result: ChannelPayment;
    try {
      result = await this.#timed(p!, channelId, 'pay', () => ch.create({ ...this.info(p!, own), ...(repeat ? { recurring: 'repeat' as const } : {}), ...(challenge ? { challenge } : {}), attempt: attemptKey(p!), method }));
      if (repeat && result.status === 'requires_action') {
        // Nobody is here to answer the bank. Close it, and let the merchant ask the customer to pay at the checkout.
        const open = result.reference;
        await ch.void?.({ reference: open, key: `${attemptKey(p!)}:absent` }).catch(() => {});
        result = { reference: open, card: result.card, status: 'failed', error: { code: 'authentication_required', message: 'The bank wants the customer to confirm this payment' } };
      }
    } catch (e) {
      if (!(e instanceof ChannelError)) throw e; // unknown bug: stay in `processing`, sync decides
      // Without a reply we have no page to send the customer to, so nobody can pay on it: that is a plain failure.
      if (e.ambiguous && !hosted) {
        // Nobody can tell how this one ended, but that the channel left us waiting counts against it.
        await this.db.run('UPDATE attempts SET trouble = ? WHERE id = ?', [now(), attemptKey(p!)]);
        return (await this.db.all('SELECT * FROM payments WHERE id = ?', [paymentId]))[0]!;
      }
      const row = await this.#apply(paymentId, attempt, { reference: '', status: 'failed', error: { code: e.code, message: e.message } }, false, e.kind === 'declined' ? 'declined' : e.kind === 'invalid' ? 'rejected' : 'error');
      throw toApiError(e, { payment: this.payment(row, false) });
    }
    const row = await this.#apply(paymentId, attempt, result);
    if (result.status === 'failed') throw new ApiError(402, 'declined', result.error?.message ?? 'The payment was declined', { channel_code: result.error?.code, payment: this.payment(row, false) });
    return row;
  }

  async #limitCards(paymentId: string) {
    const [n] = await this.db.all("SELECT COUNT(*) AS n FROM attempts WHERE payment_id = ? AND status = 'declined' AND updated > ?", [paymentId, now() - 86400]);
    if (Number(n!.n) >= MOST_CARDS) throw new ApiError(429, 'too_many_tries', 'Too many cards were declined for this payment. Please contact the shop.');
  }

  /** Channels that take a card, as opposed to a wallet or a bank transfer. */
  takesCards(channelId: string, mode: Mode): boolean {
    return Boolean(this.registry.definition(channelId)?.cards || this.registry.get(channelId, mode)?.cardForm);
  }
  /** Must this channel stay out, now that the payment needs a challenge? */
  cannotAsk(channelId: string, mode: Mode): boolean {
    return this.takesCards(channelId, mode) && !this.registry.get(channelId, mode)?.threeDSecure;
  }
  /** Should this try ask the bank for a challenge? Only for cards: a wallet has already checked who is paying. */
  async #challenge(p: Row, channelId: string, repeat: boolean): Promise<boolean> {
    const mode: Mode = p.livemode ? 'live' : 'test';
    if (repeat || !this.takesCards(channelId, mode)) return false;
    if (!p.three_d_secure) {
      const rules = await this.rules(mode);
      if (![rules.default, ...rules.rules].some((r) => r.three_d_secure)) return false;
    }
    return (await this.route(p)).three_d_secure === 'challenge';
  }

  // ---------------------------------------------------------------- routing

  /** How long the track record may be reused, in seconds. */
  tallyAge = 60;
  #tallies = new Map<number, { at: number; rows: Promise<Tally[]> }>();

  async #setting(key: string): Promise<string | null> {
    return (await this.db.all('SELECT value FROM settings WHERE id = ?', [key]))[0]?.value ?? null;
  }
  /** Change a setting, unless someone else changes it at the same moment; then look again. */
  async #change<T>(key: string, event: string, live: boolean, by: Actor, fn: (old: string | null) => { value: T; event: unknown }): Promise<T> {
    for (let i = 0; i < 10; i++) {
      const old = await this.#setting(key);
      const next = fn(old);
      const value = JSON.stringify(next.value);
      const write = old === null
        ? { sql: 'INSERT INTO settings (id, value, updated) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', params: [key, value, now()], expect: 1 }
        : { sql: 'UPDATE settings SET value = ?, updated = ? WHERE id = ? AND value = ?', params: [value, now(), key, old], expect: 1 };
      if ((await this.db.batch([write, ...this.event(event, Number(live), next.event, by)])) === -1) return next.value;
    }
    throw new ApiError(409, 'conflict', 'These settings are being changed by someone else; try again');
  }

  /** Put something a person did into the log. */
  async note(type: string, mode: Mode, data: object, by: Actor) {
    await this.db.batch([...this.event(type, Number(mode === 'live'), data, by)]);
  }

  async rules(mode: Mode): Promise<Ruleset> {
    return parse(await this.#setting(`routing:${mode}`)) ?? DEFAULT_RULES;
  }
  async rulesVersion(mode: Mode): Promise<string> {
    return versionOf(await this.#setting(`routing:${mode}`));
  }
  /** With `version`: only if the rules are still the ones the caller read. */
  async saveRules(mode: Mode, rules: Ruleset, by: Actor, version?: string): Promise<string> {
    const saved = await this.#change(`routing:${mode}`, 'routing.updated', mode === 'live', by, (old) => {
      if (version !== undefined && version !== versionOf(old)) throw new ApiError(409, 'conflict', 'Someone else changed the routing meanwhile. Load it again, then make your changes');
      return { value: rules, event: { ...rules, changes: describeChanges(parse(old) ?? DEFAULT_RULES, rules) } };
    });
    return versionOf(JSON.stringify(saved));
  }

  /** Changes that people made, newest first. Accounts are shared by both modes, so their changes show in both. */
  async activity(mode: Mode, before?: string) {
    const rows = await this.db.all(
      `SELECT * FROM events WHERE (type LIKE 'staff.%' OR (livemode = ? AND type IN ('routing.updated', 'channel.updated', 'settlement.imported', 'settlement.removed', 'webhook.added', 'webhook.updated', 'webhook.removed', 'webhook.secret_changed'))) ${before ? 'AND id < ?' : ''} ORDER BY id DESC LIMIT 51`,
      [mode === 'live', ...(before ? [before] : [])],
    );
    return { object: 'list', data: rows.slice(0, 50).map((r) => this.view('events', r)), has_more: rows.length > 50 };
  }

  /** The merchant's own limits per channel. */
  async limits(mode: Mode): Promise<Limits> {
    return parse(await this.#setting(`channels:${mode}`)) ?? {};
  }
  async saveLimits(mode: Mode, channelId: string, change: Record<string, unknown>, by: Actor): Promise<ChannelSettings> {
    const takes = this.registry.currencies(channelId, mode) ?? undefined;
    const all = await this.#change(`channels:${mode}`, 'channel.updated', mode === 'live', by, (old) => {
      const limits: Limits = parse(old) ?? {};
      const next = parseChannelSettings(change, limits[channelId] ?? NO_LIMITS, takes);
      return { value: { ...limits, [channelId]: next }, event: { id: channelId, ...next } };
    });
    return all[channelId]!;
  }

  /** Add what the merchant learned about a payment since creating it, e.g. the card or a risk score. */
  async addRoutingData(paymentId: string, data: RoutingData): Promise<Row> {
    return this.#mutate(paymentId, (p) => {
      assertConfirmable(p);
      return { set: { routing_data: JSON.stringify({ ...parse(p.routing_data), ...data }) } };
    });
  }

  /** The monthly plans this card can have, within what the merchant allows. */
  async installmentPlans(p: Row, channelId: string, method: PaymentMethod): Promise<InstallmentPlan[]> {
    const ch = await this.channelFor(p, channelId);
    const info = this.info(p, (await this.limits(p.livemode ? 'live' : 'test'))[channelId]);
    if (!ch.installmentPlans || (info.maxInstallments ?? 1) < 2) return [];
    const plans = await this.#timed(p, channelId, 'installment_plans', () => ch.installmentPlans!({ payment: info, method }));
    const offered = plans.filter((x) => x.count > 1 && x.count <= info.maxInstallments!).sort((a, b) => a.count - b.count);
    // What the customer was told it costs, so that the receipt says the same. The version stays: nothing about the payment has changed.
    if (offered.length) await this.db.run('UPDATE payments SET installment_quote = ? WHERE id = ?', [JSON.stringify(offered), p.id]);
    return offered;
  }

  #trackRecord(live: number): Promise<Tally[]> {
    const known = this.#tallies.get(live);
    if (known && Date.now() - known.at < this.tallyAge * 1000) return known.rows;
    const rows = this.db
      .all(
        `SELECT channel, currency, country, SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved, SUM(CASE WHEN status = 'declined' THEN 1 ELSE 0 END) AS declined
         FROM attempts a WHERE livemode = ? AND updated > ? AND status IN ('approved', 'declined') AND ${FRESH} GROUP BY channel, currency, country`,
        [live, now() - TRACK_RECORD],
      )
      .then((r) => r.map((t) => ({ ...t, approved: Number(t.approved), declined: Number(t.declined) }) as Tally));
    rows.catch(() => this.#tallies.delete(live));
    this.#tallies.set(live, { at: Date.now(), rows });
    return rows;
  }
  /** Channels that payments should avoid for now, and why. */
  async health(live: number): Promise<Map<string, Health>> {
    const t = now();
    const [rows, recent, usual, refused] = await Promise.all([
      this.db.all(
        `SELECT channel, COUNT(*) AS total, SUM(CASE WHEN (status = 'error' AND updated > ?) OR trouble > ? THEN 1 ELSE 0 END) AS errors FROM attempts WHERE livemode = ? AND (updated > ? OR trouble > ?) GROUP BY channel`,
        [t - TROUBLE.seconds, t - TROUBLE.seconds, live, t - TROUBLE.seconds, t - TROUBLE.seconds],
      ),
      this.db.all(`SELECT channel, status, code, message, COUNT(*) AS n FROM attempts a WHERE livemode = ? AND updated > ? AND status IN ('approved', 'declined') AND ${FRESH} GROUP BY channel, status, code, message`, [live, t - SLUMP.seconds]),
      this.#trackRecord(live),
      // Not from before this server started: new keys come with a restart.
      this.db.all(`SELECT channel, MAX(CASE WHEN outcome = 'auth' THEN at ELSE 0 END) AS refused, MAX(CASE WHEN outcome = 'auth' THEN 0 ELSE at END) AS answered FROM channel_calls WHERE livemode = ? AND at > ? AND operation = 'pay' GROUP BY channel`, [live, Math.max((t - REFUSED) * 1000, this.#started)]),
    ]);
    const out = new Map<string, Health>();
    const now30 = new Map<string, { approved: number; total: number }>();
    for (const r of recent) {
      if (r.status === 'declined' && isHardDecline(r.code, r.message)) continue; // the card's fault
      const c = now30.get(r.channel) ?? { approved: 0, total: 0 };
      c.total += Number(r.n);
      if (r.status === 'approved') c.approved += Number(r.n);
      now30.set(r.channel, c);
    }
    for (const [channel, c] of now30) {
      const own = usual.filter((x) => x.channel === channel);
      const approved = own.reduce((n, x) => n + x.approved, 0);
      const total = own.reduce((n, x) => n + x.approved + x.declined, 0);
      if (c.total >= SLUMP.payments && total && c.approved / c.total < approved / total / 2) out.set(channel, 'approval_drop');
    }
    for (const r of rows) if (Number(r.errors) >= TROUBLE.errors && Number(r.errors) * 2 >= Number(r.total)) out.set(r.channel, 'no_answer');
    for (const r of refused) if (Number(r.refused) > Math.max(Number(r.answered), this.#cleared.get(`${live}:${r.channel}`) ?? 0)) out.set(r.channel, 'refused');
    return out;
  }
  #started = Date.now();
  #cleared = new Map<string, number>();
  /** Someone tested the channel and it works: do not hold an earlier refusal against it. */
  works(mode: Mode, channel: string) {
    this.#cleared.set(`${Number(mode === 'live')}:${channel}`, Date.now());
  }
  async #unhealthy(live: number): Promise<Set<string>> {
    return new Set((await this.health(live)).keys());
  }
  #heard = new Map<string, number>();
  /** Remember that a channel called, and whether we could believe it. For people who set a channel up; once a minute is enough. */
  async heardFrom(mode: Mode, channel: string, refused: string | null): Promise<void> {
    const key = `heard:${mode}:${channel}`;
    if ((this.#heard.get(`${key}:${!refused}`) ?? 0) > now() - 60) return;
    this.#heard.set(`${key}:${!refused}`, now());
    const known = parse(await this.#setting(key)) ?? {};
    const value = JSON.stringify(refused ? { ...known, rejected: now(), error: refused } : { ...known, received: now() });
    await this.db.run('INSERT INTO settings (id, value, updated) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET value = excluded.value, updated = excluded.updated', [key, value, now()]);
  }
  /** How each channel does right now: for the list of channels. */
  async channelStates(mode: Mode) {
    const live = Number(mode === 'live');
    const [health, failed, heard] = await Promise.all([
      this.health(live),
      this.db.all(`SELECT channel, message, updated FROM attempts a WHERE livemode = ? AND updated > ? AND status IN ('error', 'rejected') AND NOT EXISTS (SELECT 1 FROM attempts b WHERE b.livemode = a.livemode AND b.channel = a.channel AND b.status = 'approved' AND b.updated >= a.updated) ORDER BY updated DESC LIMIT 200`, [live, now() - 7 * 86400]),
      this.db.all('SELECT id, value FROM settings WHERE id LIKE ?', [`heard:${mode}:%`]),
    ]);
    return (id: string) => {
      const last = failed.find((f) => f.channel === id);
      const seen = parse(heard.find((x) => x.id === `heard:${mode}:${id}`)?.value ?? null);
      return { health: health.get(id) ?? 'working', last_failure: last ? { message: last.message, at: last.updated } : null, webhook: { ready: this.registry.webhookReady(id, mode), received: seen?.received ?? null, rejected: seen?.rejected ?? null, error: seen?.error ?? null } };
    };
  }

  /** Tell the merchant when a channel gets into trouble, and when it is over. Safe on several servers: one of them tells. */
  async watchHealth(mode: Mode): Promise<void> {
    const live = Number(mode === 'live');
    const key = `health:${mode}`;
    const [old, health] = await Promise.all([this.#setting(key), this.health(live)]);
    const before: Record<string, string> = parse(old) ?? {};
    const next = Object.fromEntries([...health].sort(([a], [b]) => (a < b ? -1 : 1)));
    const news = [...Object.keys(next).filter((c) => !before[c]).map((channel) => ['channel.unhealthy', { channel, reason: next[channel] }] as const), ...Object.keys(before).filter((c) => !next[c]).map((channel) => ['channel.recovered', { channel }] as const)];
    if (!news.length) return;
    const value = JSON.stringify(next);
    await this.db.batch([
      old === null ? { sql: 'INSERT INTO settings (id, value, updated) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', params: [key, value, now()], expect: 1 } : { sql: 'UPDATE settings SET value = ?, updated = ? WHERE id = ? AND value = ?', params: [value, now(), key, old], expect: 1 },
      ...news.flatMap(([type, data]) => this.event(type, live, { object: 'channel_health', ...data })),
    ]);
  }

  /** Which channels should take this payment, best first, and why. */
  async route(p: Row, opts: { rules?: Ruleset; method?: string } = {}): Promise<Plan> {
    const mode: Mode = p.livemode ? 'live' : 'test';
    const allowed: string[] | null = parse(p.channels);
    const facts: Facts = { id: p.id, amount: p.amount, currency: p.currency, country: p.country, capture_method: p.capture_method, metadata: parse(p.metadata), ...parse(p.routing_data ?? null) };
    if (opts.method) facts.payment_method_type = opts.method;
    const [limits, rules, tallies, unhealthy, before] = await Promise.all([
      this.limits(mode),
      opts.rules ?? this.rules(mode),
      this.#trackRecord(p.livemode),
      this.#unhealthy(p.livemode),
      this.db.all('SELECT channel, status, code, message FROM attempts WHERE payment_id = ?', [p.id]),
    ]);
    // A wrong card number says nothing about the channel, so a hard decline does not count against it.
    const failed = new Set(before.filter((a) => a.status === 'error' || a.status === 'rejected' || (a.status === 'declined' && !isHardDecline(a.code, a.message))).map((a) => a.channel));
    return plan(rules, facts, {
      channels: this.registry.enabled(mode).map((d) => d.id),
      challenge: (rule) => {
        const wanted = p.three_d_secure ?? rule;
        return wanted === 'challenge' || (wanted === 'after_decline' && before.some((a) => a.status === 'declined' && this.takesCards(a.channel, mode)));
      },
      unfit: (id, challenge) => {
        if (allowed && !allowed.includes(id)) return 'is not allowed for this payment';
        if (challenge && this.cannotAsk(id, mode)) return 'cannot ask for 3D Secure';
        return this.unfit(p, id, limits)?.message ?? null;
      },
      tallies,
      unhealthy,
      failed,
    });
  }

  /**
   * Pay through the best channel, and through the next best one if that fails.
   *
   * Goes on only after a definite "no": the channel was down, refused our request, or sent a decline
   * that another channel may see differently. After an unknown outcome it stops, because a second
   * try could charge the customer twice.
   */
  async confirmBest(paymentId: string, methods: Record<string, PaymentMethod>, opts: { first?: string; method?: string; cardsOnly?: boolean; afterDecline?: boolean; customer?: boolean } = {}): Promise<Row> {
    const [p] = await this.db.all('SELECT * FROM payments WHERE id = ?', [paymentId]);
    assertConfirmable(p!);
    if (p!.recurring === 'repeat' && !opts.customer) throw invalid('The token works only at the channel that returned it. Name that channel', 'channel');
    const { rule, options, max_attempts, strategy } = await this.route(p!, { method: opts.method });
    const usable = (id: string) => {
      const def = this.registry.definition(id)!;
      return (methods[id] || def.flow === 'redirect') && (!opts.cardsOnly || def.cards);
    };
    let order = options.map((o) => o.channel).filter(usable);
    // A token in hand means the customer has already given the card. Unless a rule names the order, use it before sending anyone to another page to type it again.
    if (strategy === 'smart') order = [...order.filter((c) => methods[c]), ...order.filter((c) => !methods[c])];
    // Someone who comes back to an open payment page belongs on that page, not on a new one.
    const first = opts.first ?? (p!.status === 'requires_action' ? p!.channel : undefined);
    if (first && (order.includes(first) || opts.first)) order = [first, ...order.filter((c) => c !== first)];
    if (!order.length) throw new ApiError(400, 'no_route', 'No channel can take this payment. Channels without a hosted page need a token in payment_methods', { rule });

    let declined: ApiError | undefined;
    for (const [i, channel] of order.slice(0, max_attempts).entries()) {
      try {
        return await this.confirm(paymentId, channel, methods[channel] ?? { token: '' }, rule, opts.customer);
      } catch (e) {
        const last = i === Math.min(order.length, max_attempts) - 1;
        // After a decline, the next one may not be able to ask for 3D Secure. The decline is then the answer.
        const unable = e instanceof ApiError && e.code === 'three_d_secure_unavailable';
        if (e instanceof ApiError && e.code === 'declined') declined = e;
        if (unable && last && declined) throw declined;
        if (last || !(e instanceof ApiError) || !this.#worthAnother(e, opts.afterDecline ?? true)) throw e;
      }
    }
    throw new Error('unreachable');
  }
  #worthAnother(e: ApiError, afterDecline: boolean): boolean {
    if (e.code === 'declined') return afterDecline && !isHardDecline(e.extra.channel_code, e.message);
    return ['channel_unavailable', 'channel_auth_failed', 'channel_rejected_request', 'three_d_secure_unavailable'].includes(e.code);
  }

  async attempts(paymentId: string) {
    const rows = await this.db.all('SELECT * FROM attempts WHERE payment_id = ? ORDER BY number', [paymentId]);
    return { object: 'list', data: rows.map((a) => ({ object: 'attempt', number: a.number, channel: a.channel, status: a.status, code: a.code, message: a.message, reference: a.reference ?? null, rule: a.rule, created: a.created })), has_more: false };
  }

  async routingStats(mode: Mode, days: number) {
    const live = Number(mode === 'live');
    const [rows, unhealthy] = await Promise.all([
      this.db.all('SELECT channel, currency, country, status, COUNT(*) AS n FROM attempts WHERE livemode = ? AND updated > ? GROUP BY channel, currency, country, status', [live, now() - days * 86400]),
      this.#unhealthy(live),
    ]);
    const groups = new Map<string, any>();
    for (const r of rows) {
      const key = JSON.stringify([r.channel, r.currency, r.country]);
      const g = groups.get(key) ?? { channel: r.channel, currency: r.currency, country: r.country, approved: 0, declined: 0, error: 0, rejected: 0, abandoned: 0, open: 0 };
      g[r.status] = Number(r.n);
      groups.set(key, g);
    }
    const data = [...groups.values()].map((g) => ({ ...g, approval_rate: g.approved + g.declined ? Math.round((g.approved / (g.approved + g.declined)) * 1e4) / 1e4 : null, healthy: !unhealthy.has(g.channel) }));
    return { object: 'routing_stats', days, data: data.sort((a, b) => a.channel.localeCompare(b.channel) || b.approved - a.approved) };
  }

  /** Make sure an earlier attempt can no longer be paid before starting a new one. */
  async #retire(p: Row) {
    const ch = this.#processor(p, 'retrieve');
    // Close the attempt here first. Otherwise the "canceled" webhook we are about
    // to cause would cancel the payment itself (see #apply).
    await this.#mutate(p.id, (now) =>
      now.attempt === p.attempt && now.status === 'requires_action' && !now.pending_op ? { set: { status: 'requires_payment_method', next_action: null }, also: () => [outcome(p, 'abandoned')] } : null,
    );
    let state: ChannelPayment | null = null;
    try {
      if (ch.void) state = await this.#timed(p, p.processor, 'close', () => ch.void!({ reference: p.reference, key: `${attemptKey(p)}:retire` }));
    } catch {}
    if (state?.status !== 'canceled') {
      state = await this.#timed(p, p.processor, 'read', () => ch.retrieve(p.reference)).catch((e) => {
        // The channel already said that this attempt failed. Tidying up is a courtesy then, not a condition.
        if (p.status === 'requires_payment_method' && e instanceof ChannelError) return null;
        throw e instanceof ChannelError ? toApiError(e) : e;
      });
    }
    if (!state || state.status === 'canceled' || state.status === 'failed') return;
    // Still open, so the customer needs the way back to that page.
    await this.#apply(p.id, p.attempt, { ...state, nextAction: state.nextAction ?? parse(p.next_action) ?? undefined });
    throw new ApiError(409, 'attempt_in_progress', `This payment is still open with ${this.registry.definition(p.channel)?.name ?? p.channel}. Finish it there, or wait for it to expire`);
  }

  /** Bring a payment in line with what the channel reports. Safe to call repeatedly and out of order. */
  async #apply(paymentId: string, attempt: number, s: ChannelPayment, endOp = false, why?: Outcome, by: Actor | null = null): Promise<Row> {
    const row = await this.#mutate(paymentId, (p) => {
      if (p.attempt !== attempt) return null; // news about an attempt we already gave up on
      const set: Row = {};
      let event: string | undefined;
      let ended: Stmt[] = [];
      let known: Stmt[] = []; // the channel's id for this try stays with it, also when the payment moves on
      const settled = p.status === 'succeeded' || p.status === 'canceled';
      const status: PaymentStatus =
        s.status === 'failed' ? 'requires_payment_method' : s.status === 'approved' ? (p.capture_method === 'manual' ? 'authorized' : 'succeeded') : s.status;
      const abandoned = p.status === 'requires_payment_method' && status === 'canceled';
      const backwards = settled || abandoned || (p.status === 'authorized' && (status === 'processing' || status === 'requires_action'));
      if (!backwards) {
        if (s.reference && s.reference !== p.reference) set.reference = s.reference;
        if (set.reference) known = [{ sql: 'UPDATE attempts SET reference = ? WHERE id = ?', params: [set.reference, attemptKey(p)] }];
        const next_action = status === 'requires_action' ? (json(s.nextAction) ?? p.next_action) : null;
        if (next_action !== p.next_action) set.next_action = next_action;
        if (s.card && !p.card) {
          const { last4, ...facts } = cleanCard(s.card);
          set.card = json({ ...facts, last4 });
          // Routing knows the card from now on, should there be another try. What the merchant sent counts more.
          const named = { card_network: facts.network, card_funding: facts.funding, card_category: facts.category, issuer_country: facts.issuer_country };
          set.routing_data = JSON.stringify({ ...JSON.parse(JSON.stringify(named)), ...parse(p.routing_data) });
        }
        if (s.recurringToken && p.recurring && (status === 'succeeded' || status === 'authorized')) set.recurring_token = s.recurringToken;
        if (status === 'canceled' && p.reopen) {
          // The merchant let go of this authorization, not of the sale: the same checkout can be paid another way.
          Object.assign(set, { status: 'requires_payment_method', reopen: 0, reference: null, card: null, installments: null, installment_plan: null, last_error: null });
          event = 'payment.reopened';
          ended = [outcome(p, 'abandoned')];
        } else if (status !== p.status) {
          set.status = status;
          event = `payment.${status === 'requires_payment_method' ? 'failed' : status}`;
          if (status === 'succeeded') set.amount_captured = Math.max(s.captured ?? p.amount, p.amount_captured);
          if (s.status === 'failed') {
            why ??= /expired|cancell?ed/i.test(s.error?.code ?? '') && s.error?.code !== 'expired_card' ? 'abandoned' : s.error?.code === 'attempt_lost' ? 'error' : 'declined';
            set.last_error = json({ type: why === 'error' || why === 'rejected' ? 'channel_error' : 'declined', ...s.error });
            ended = [outcome(p, why, s.error)];
          } else if (status === 'succeeded' || status === 'authorized') ended = [outcome(p, 'approved')];
          else if (status === 'canceled') ended = [outcome(p, 'abandoned')];
        }
        if (status === 'authorized' && (s.captured ?? 0) > p.amount_captured) {
          set.amount_captured = s.captured;
          event ??= 'payment.partially_captured';
        }
      }
      const more = (set.amount_captured ?? 0) - p.amount_captured;
      if (more > 0) ended = [...ended, insert('captures', { id: id('cap'), payment_id: p.id, amount: more, created: now() })];
      const finished = settled || more > 0 || status === 'succeeded' || status === 'canceled';
      if (finished && p.op_error) set.op_error = null;
      if (p.pending_op && (endOp || (finished && !abandoned) || p.op_started < now() - OP_STALE)) {
        Object.assign(set, { pending_op: null, op_started: null });
        // Accepted some time ago, and now the channel says that nothing has come of it. Somebody counts on it, so say so.
        if (!endOp && !finished && (status === 'authorized' || status === 'requires_action')) {
          Object.assign(set, { reopen: 0, op_error: json({ operation: p.pending_op, code: 'not_confirmed', message: 'The channel accepted this, but it was not carried out' }) });
          event ??= `payment.${p.pending_op}_failed`;
        }
      }
      return Object.keys(set).length ? { set, event, by, also: () => [...known, ...ended] } : null;
    });
    // We had closed this payment, and yet the money came.
    if (row.attempt === attempt && row.status === 'canceled') await this.#late(row, attempt, s);
    for (const e of s.events ?? []) await this.handleEvent(row.processor, row.livemode ? 'live' : 'test', e);
    // The payment is settled either way. If this fails, the subscription catches up on its next run.
    if (row.subscription_id) await this.onSubscriptionPayment?.(row).catch((e) => console.error(`subscription ${row.subscription_id}: ${e.message}`));
    return row;
  }

  /**
   * The channel collected money for a try we had given up on: the customer paid on an old page, or after the
   * payment was canceled. Nothing here may move money by itself, so write it down and tell the merchant, once.
   */
  async #late(p: Row, attempt: number, s: ChannelPayment): Promise<void> {
    const holds = s.status === 'authorized' || (s.status === 'approved' && p.capture_method === 'manual');
    if (!holds && s.status !== 'succeeded' && s.status !== 'approved') return;
    if (holds && attempt === p.attempt) return; // a hold that is being released may still show for a moment
    const [a] = await this.db.all('SELECT * FROM attempts WHERE id = ?', [`${p.id}:${attempt}`]);
    if (!a) return;
    const data = { object: 'late_approval', payment: p.id, attempt, channel: a.channel, reference: s.reference, amount: s.captured || p.amount, currency: p.currency, collected: !holds };
    await this.db.batch([
      { sql: "UPDATE attempts SET status = 'approved', code = 'late_approval', message = ?, reference = ?, updated = ? WHERE id = ? AND (code IS NULL OR code <> 'late_approval')", params: ['The channel approved this try after we had given up on it', s.reference, now(), a.id], expect: 1 },
      ...this.event('attempt.approved_late', p.livemode, data),
    ]);
  }

  /** Capture and void: claim the payment, call the channel, apply the answer. */
  async #operate(paymentId: string, op: 'capture' | 'void', from: PaymentStatus[], by: Actor | null, run: (p: Row) => Promise<ChannelPayment>, reopen = false): Promise<Row> {
    const p = await this.#mutate(paymentId, (p) => {
      if (!from.includes(p.status)) throw stateError(p, op);
      if (p.pending_op && p.op_started >= now() - OP_STALE) throw new ApiError(409, 'operation_in_progress', `A ${p.pending_op} of this payment is still running`);
      return { set: { pending_op: op, op_started: now(), op_error: null, reopen: Number(reopen) } };
    });
    try {
      const s = await this.#timed(p, p.processor, op, () => run(p));
      // `processing`: accepted, the result comes by webhook. Keep the claim, so nobody sends a second one meanwhile.
      return await this.#apply(paymentId, p.attempt, s, s.status !== 'processing', undefined, by);
    } catch (e) {
      if (e instanceof ChannelError && e.ambiguous)
        throw new ApiError(502, 'outcome_unknown', `${e.message}. The ${op} may have gone through. We keep asking the channel, so look at the payment again in a few minutes and do not repeat it before`, { payment: this.payment(p, false) });
      await this.#mutate(paymentId, (p) => (p.pending_op ? { set: { pending_op: null, op_started: null, reopen: 0 } } : null));
      throw e instanceof ChannelError ? toApiError(e) : e;
    }
  }

  /**
   * Collect an authorized payment, in one go or in parts. `final: false` keeps the rest on hold for
   * another capture; otherwise the rest goes back to the customer.
   */
  async capture(p: Row, amount: number | undefined, final = true, by: Actor | null = null, seen?: number): Promise<Row> {
    if (seen !== undefined && seen !== p.amount_captured) throw outOfDate('captured', p.amount_captured);
    if (p.status !== 'authorized') throw stateError(p, 'capture');
    const left = p.amount - p.amount_captured;
    const value = amount ?? left;
    if (value > left) throw invalid(p.amount_captured ? `Only ${left} of the authorized ${p.amount} is left to capture` : `Cannot capture more than the authorized ${p.amount}`, 'amount');
    const ch = this.#processor(p, 'capture');
    const last = final || value === left;
    if (!last && !ch.multiCapture) throw new ApiError(400, 'not_supported', `${this.registry.definition(p.processor)?.name ?? p.processor} takes one capture per payment. Capture the whole amount you need at once`);
    const before = p.amount_captured;
    return this.#operate(p.id, 'capture', ['authorized'], by, (p) => {
      if (p.amount_captured !== before) throw new ApiError(409, 'conflict', 'Another capture just went through. Look at the payment again');
      return ch.capture({ reference: p.reference, amount: value, currency: p.currency, key: `${attemptKey(p)}:capture:${before}:${value}`, final: last, before });
    });
  }

  async captures(paymentId: string) {
    const rows = await this.db.all('SELECT * FROM captures WHERE payment_id = ? ORDER BY id', [paymentId]);
    return { object: 'list', data: rows.map((c) => ({ id: c.id, object: 'capture', payment: c.payment_id, amount: c.amount, created: c.created })), has_more: false };
  }

  /** `keepOpen`: give the hold back, but let the customer pay the same checkout another way. */
  async void(p: Row, by: Actor | null = null, keepOpen = false): Promise<Row> {
    if (keepOpen && p.amount_captured > 0) throw invalid('Part of this payment is already captured, so its checkout cannot be opened again. Refund it instead', 'keep_open');
    if (p.status === 'requires_payment_method') {
      if (keepOpen) return p; // it is open
      if (p.reference) await this.#retire(p);
      return this.#mutate(p.id, (now) => {
        if (now.attempt !== p.attempt || now.status !== 'requires_payment_method') throw new ApiError(409, 'conflict', 'The customer just started paying; try again');
        return { set: { status: 'canceled' }, event: 'payment.canceled', by };
      });
    }
    if (p.status !== 'authorized' && p.status !== 'requires_action') throw stateError(p, 'void');
    if (p.amount_captured > 0) {
      // Part of it is paid, so there is nothing to cancel, only a rest to give back.
      const ch = this.#processor(p, 'release');
      return this.#operate(p.id, 'void', ['authorized'], by, (p) => ch.release({ reference: p.reference, key: `${attemptKey(p)}:release`, captured: p.amount_captured }));
    }
    const ch = this.#processor(p, 'void');
    return this.#operate(p.id, 'void', ['authorized', 'requires_action'], by, (p) => ch.void({ reference: p.reference, key: `${attemptKey(p)}:void` }), keepOpen);
  }

  /** Ask the channel for the truth. Repairs anything a lost reply or webhook left open. */
  async sync(p: Row): Promise<Row> {
    if (!p.attempt || p.status === 'succeeded' || p.status === 'canceled') return p;
    const ch = this.#processor(p, 'retrieve');
    let s: ChannelPayment | null = null;
    try {
      s = await this.#timed(p, p.processor, 'read', async () => (p.reference ? ch.retrieve(p.reference) : ((await ch.findAttempt?.(attemptKey(p))) ?? null)));
    } catch (e) {
      throw e instanceof ChannelError ? toApiError(e) : e;
    }
    if (s) return this.#apply(p.id, p.attempt, s);
    if (p.status === 'processing' && !p.reference && ch.findAttempt && p.updated < now() - ATTEMPT_LOST)
      return this.#apply(p.id, p.attempt, { reference: '', status: 'failed', error: { code: 'attempt_lost', message: 'The channel never received this attempt' } });
    return p;
  }

  /** Tell the channel that a token is no longer needed. Best effort: a token we have erased cannot be used by us anyway. */
  async forget(mode: Mode, channelId: string, token: string): Promise<void> {
    await this.registry.get(channelId, mode)?.forget?.(token).catch((e) => console.error(`forget token at ${channelId}: ${e.message}`));
  }
  async forgetToken(p: Row): Promise<Row> {
    if (!p.recurring_token) throw new ApiError(404, 'not_found', 'This payment has no recurring token');
    await this.forget(p.livemode ? 'live' : 'test', p.channel, p.recurring_token);
    return this.#mutate(p.id, () => ({ set: { recurring_token: null } }));
  }

  // ---------------------------------------------------------------- refunds

  /**
   * `seen`: how much was refunded or on its way, as far as the person asking knows. If that is out of date, somebody has
   * refunded meanwhile, perhaps the same person whose answer got lost. Then they should look before they pay twice.
   */
  async refund(p: Row, amount: number | undefined, reason: RefundInput['reason'], by: Actor | null = null, despiteDispute = false, seen?: number): Promise<Row> {
    this.#processor(p, 'refund');
    const disputed = despiteDispute ? 0 : await this.disputed(p);
    let refund: Row;
    // Reserve the amount and record the refund together, before any money moves.
    await this.#mutate(p.id, (p) => {
      if (seen !== undefined && seen !== p.amount_refunded) throw outOfDate('refunded', p.amount_refunded);
      if (p.status !== 'succeeded' && !(p.status === 'authorized' && p.amount_captured > 0)) throw stateError(p, 'refund');
      const left = Math.max(0, p.amount_captured - p.amount_refunded - p.amount_returned);
      const value = amount ?? left;
      if (value <= 0 || value > left) throw new ApiError(400, 'amount_too_large', `Only ${left} of this payment can still be refunded${p.amount_returned ? `, because the bank already took ${p.amount_returned} back` : ''}`, { param: 'amount' });
      if (value > left - disputed)
        throw new ApiError(409, 'dispute_open', `A chargeback over ${disputed} is open for this payment. If you refund now and lose it, you pay twice. Accept the chargeback instead, or send despite_dispute: true if the channel told you to refund`, { disputed });
      const t = now();
      refund = { id: id('re'), payment_id: p.id, livemode: p.livemode, amount: value, currency: p.currency, status: 'pending', reason, processor: p.processor, reference: null, last_error: null, created: t, updated: t };
      return { set: { amount_refunded: p.amount_refunded + value, refund_pending: p.refund_pending + value }, also: () => [insert('refunds', refund), ...this.event('refund.created', p.livemode, refundView(refund), by)] };
    });
    return this.#sendRefund(refund!, p.reference);
  }

  /** How much of a payment an open chargeback may still take. */
  async disputed(p: Row): Promise<number> {
    const open = await this.db.all("SELECT amount, currency FROM disputes WHERE payment_id = ? AND status IN ('needs_response', 'under_review')", [p.id]);
    return Math.min(p.amount_captured, open.reduce((n, d) => n + (d.currency === p.currency ? d.amount : p.amount_captured), 0));
  }

  async #sendRefund(r: Row, paymentReference: string): Promise<Row> {
    const ch = this.#processor(r, 'refund');
    let result: ChannelRefund;
    try {
      result = await this.#timed(r, r.processor, 'refund', () => ch.refund({ paymentReference, refundId: r.id, amount: r.amount, currency: r.currency, reason: r.reason }));
    } catch (e) {
      if (!(e instanceof ChannelError)) throw e;
      if (e.ambiguous) return r; // stays pending with the amount reserved
      const row = await this.#settleRefund(r.id, { reference: null, status: 'failed', error: { code: e.code, message: e.message } });
      throw toApiError(e, { refund: refundView(row) });
    }
    return this.#settleRefund(r.id, result);
  }

  async #settleRefund(refundId: string, s: ChannelRefund): Promise<Row> {
    for (let i = 0; i < 50; i++) {
      const [r] = await this.db.all('SELECT * FROM refunds WHERE id = ?', [refundId]);
      // pending -> succeeded | failed, and banks may still bounce a succeeded one
      const moves = s.status !== r!.status && (r!.status === 'pending' || (r!.status === 'succeeded' && s.status === 'failed'));
      const reference = r!.reference ?? s.reference;
      if (!moves && reference === r!.reference) return r!;
      const next: Row = { ...r!, reference, status: moves ? s.status : r!.status, last_error: moves ? json(s.error) : r!.last_error, updated: now() };
      const stmts: Stmt[] = [
        { sql: 'UPDATE refunds SET reference = ?, status = ?, last_error = ?, updated = ? WHERE id = ? AND status = ?', params: [next.reference, next.status, next.last_error, next.updated, next.id, r!.status], expect: 1 },
      ];
      if (moves) stmts.push(...this.event(`refund.${next.status}`, next.livemode, refundView(next)));
      // A failed refund gives its reservation back; either way it is not pending any more. Plain arithmetic, so it needs no version check, only a new version.
      if (moves)
        stmts.push({ sql: 'UPDATE payments SET amount_refunded = amount_refunded - ?, refund_pending = refund_pending - ?, version = version + 1, updated = ? WHERE id = ?', params: [next.status === 'failed' ? next.amount : 0, r!.status === 'pending' ? next.amount : 0, next.updated, next.payment_id], expect: 1 });
      if ((await this.db.batch(stmts)) === -1) return next;
    }
    throw new ApiError(409, 'conflict', 'The refund is being changed by other requests; try again');
  }

  /** A refund failed and the merchant paid the customer some other way. Nothing is owed any more, so stop asking for it. */
  async settleElsewhere(r: Row, by: Actor): Promise<Row> {
    if (r.status !== 'failed') throw new ApiError(400, 'invalid_state', 'Only a refund that failed can be settled another way', { current_status: r.status });
    if (r.settled) return r;
    const next = { ...r, settled: now() };
    await this.db.batch([{ sql: 'UPDATE refunds SET settled = ? WHERE id = ? AND settled IS NULL', params: [next.settled, r.id], expect: 1 }, ...this.event('refund.settled_elsewhere', r.livemode, refundView(next), by)]);
    return next;
  }
  async syncRefund(r: Row): Promise<Row> {
    if (r.status !== 'pending') return r;
    const [p] = await this.db.all('SELECT * FROM payments WHERE id = ?', [r.payment_id]);
    if (!r.reference) {
      if (r.created < now() - REFUND_RESEND || this.#processor(r, 'refund').resendRefunds === false) throw new ApiError(409, 'manual_check_needed', "This refund cannot be re-sent safely. Look it up in the channel's dashboard");
      return this.#sendRefund(r, p!.reference); // same idempotency key, so it cannot pay twice
    }
    try {
      const ch = this.#processor(r, 'retrieveRefund');
      const s = await this.#timed(r, r.processor, 'read_refund', () => ch.retrieveRefund({ reference: r.reference, paymentReference: p!.reference }));
      return s ? this.#settleRefund(r.id, s) : r;
    } catch (e) {
      throw e instanceof ChannelError ? toApiError(e) : e;
    }
  }

  // --------------------------------------------------- money taken back

  /**
   * The bank took money back from the merchant, usually to give it to the customer. It counts like a refund:
   * what is gone cannot be paid out a second time. Refunds made before stay as they are, even if both add up
   * to more than was collected, because then the merchant really has paid twice and should see it.
   */
  async returnFunds(p: Row, r: { amount: number; reference: string; reason: 'chargeback' | 'bank_return' | 'capture_failed' }, by: Actor | null = null): Promise<Row> {
    const known = async () => (await this.db.all('SELECT * FROM fund_returns WHERE processor = ? AND reference = ?', [p.processor, r.reference]))[0];
    let row = await known();
    if (row) {
      if (row.payment_id !== p.id) throw invalid('This reference belongs to another payment', 'reference');
      return row;
    }
    try {
      await this.#mutate(p.id, (p) => {
        const left = p.amount_captured - p.amount_returned;
        if (r.amount > left) throw new ApiError(400, 'amount_too_large', `Only ${left} of this payment can have been taken back`, { param: 'amount' });
        row = { id: id('ret'), payment_id: p.id, livemode: p.livemode, amount: r.amount, currency: p.currency, reason: r.reason, status: 'taken', processor: p.processor, reference: r.reference, created: now() };
        return { set: { amount_returned: p.amount_returned + r.amount }, also: () => [insert('fund_returns', row!), ...this.event('fund_return.created', p.livemode, returnView(row!), by)] };
      });
    } catch (e) {
      const first = await known(); // a parallel delivery recorded it
      if (!first) throw e;
      return first;
    }
    return row!;
  }
  /** A chargeback that was lost and then won after all. */
  async #restoreFunds(processor: string, reference: string) {
    const [r] = await this.db.all("SELECT * FROM fund_returns WHERE processor = ? AND reference = ? AND status = 'taken'", [processor, reference]);
    if (!r) return;
    await this.db.batch([
      { sql: "UPDATE fund_returns SET status = 'reversed' WHERE id = ? AND status = 'taken'", params: [r.id], expect: 1 },
      { sql: 'UPDATE payments SET amount_returned = amount_returned - ?, version = version + 1, updated = ? WHERE id = ?', params: [r.amount, now(), r.payment_id], expect: 1 },
      ...this.event('fund_return.reversed', r.livemode, returnView({ ...r, status: 'reversed' })),
    ]);
  }
  /** Keep the money in line with how a chargeback stands. Safe to repeat, so an interrupted webhook is made good by the next one. */
  async #disputeMoney(d: Row): Promise<Row> {
    if (d.status === 'won') await this.#restoreFunds(d.processor, d.reference);
    if (d.status !== 'lost') return d;
    const p = await this.#paymentOf(d);
    const most = p.amount_captured - p.amount_returned;
    // In another currency the figure means nothing here; assume the whole payment is gone.
    const amount = d.currency === p.currency ? Math.min(d.amount, most) : most;
    if (amount > 0) await this.returnFunds(p, { amount, reference: d.reference, reason: 'chargeback' });
    return d;
  }
  async returns(paymentId: string) {
    const rows = await this.db.all('SELECT * FROM fund_returns WHERE payment_id = ? ORDER BY id', [paymentId]);
    return { object: 'list', data: rows.map(returnView), has_more: false };
  }

  // ---------------------------------------------------------------- disputes

  async submitEvidence(d: Row, evidence: Evidence, by: Actor | null = null): Promise<Row> {
    if (d.status !== 'needs_response') throw stateError(d, 'answer');
    const ch = this.#processor(d, 'submitEvidence');
    const p = await this.#paymentOf(d);
    try {
      await this.#timed(d, d.processor, 'evidence', () => ch.submitEvidence({ reference: d.reference, paymentReference: p.reference, evidence, key: `${d.id}:evidence:${randomBytes(6).toString('hex')}` }));
    } catch (e) {
      throw e instanceof ChannelError ? toApiError(e) : e;
    }
    // What was sent, by whom and when. The files stay with the channel.
    const sent = { ...disputeView(d), evidence: { text: evidence.text ?? null, files: evidence.files.map((f) => ({ name: f.name, category: f.category })) } };
    await this.db.batch([...this.event(evidence.submit ? 'dispute.evidence_submitted' : 'dispute.evidence_saved', d.livemode, sent, by)]);
    return evidence.submit ? this.#settleDispute(d, 'under_review') : d;
  }

  async acceptDispute(d: Row, by: Actor | null = null): Promise<Row> {
    if (d.status !== 'needs_response') throw stateError(d, 'accept');
    try {
      const ch = this.#processor(d, 'acceptDispute');
      await this.#timed(d, d.processor, 'accept_dispute', () => ch.acceptDispute({ reference: d.reference, key: `${d.id}:accept` }));
    } catch (e) {
      throw e instanceof ChannelError ? toApiError(e) : e;
    }
    await this.db.batch([...this.event('dispute.accepted', d.livemode, disputeView(d), by)]);
    return this.#settleDispute(d, 'lost');
  }

  async #paymentOf(row: Row): Promise<Row> {
    return (await this.db.all('SELECT * FROM payments WHERE id = ?', [row.payment_id]))[0]!;
  }

  async #settleDispute(d: Row, status: DisputeStatus, more: Row = {}): Promise<Row> {
    const next: Row = { ...d, ...more, status, updated: now() };
    const same = status === d.status && next.amount === d.amount && next.evidence_due_by === d.evidence_due_by;
    // Webhooks can arrive late: never go from an outcome back to an open dispute.
    const backwards = (d.status === 'won' || d.status === 'lost') && status !== 'won' && status !== 'lost';
    if (same || backwards) return this.#disputeMoney(d);
    const type = status === 'won' || status === 'lost' ? 'dispute.closed' : 'dispute.updated';
    const failed = await this.db.batch([
      { sql: 'UPDATE disputes SET status = ?, amount = ?, evidence_due_by = ?, updated = ? WHERE id = ? AND status = ?', params: [status, next.amount, next.evidence_due_by, next.updated, d.id, d.status], expect: 1 },
      ...this.event(type, d.livemode, disputeView(next)),
    ]);
    if (failed === -1) return this.#disputeMoney(next);
    const [fresh] = await this.db.all('SELECT * FROM disputes WHERE id = ?', [d.id]);
    return this.#settleDispute(fresh!, status, more);
  }

  // ---------------------------------------------------------------- webhooks

  async handleEvent(processor: string, mode: Mode, e: ChannelEvent): Promise<void> {
    const live = mode === 'live';
    const byReference = async (reference: string) =>
      (await this.db.all('SELECT * FROM payments WHERE processor = ? AND reference = ? AND livemode = ?', [processor, reference, live]))[0];

    if (e.type === 'payment') {
      let p = await byReference(e.reference);
      if (!p && e.attempt) {
        // The webhook beat the reply that carries the reference, the reply was lost, or the channel moved on to a new id.
        const [paymentId, n] = e.attempt.split(':');
        [p] = await this.db.all('SELECT * FROM payments WHERE id = ? AND attempt = ? AND processor = ? AND livemode = ?', [paymentId, Number(n) || 0, processor, live]);
      }
      if (!p) {
        // Perhaps an earlier try of a payment that has moved on since.
        const [a] = await this.db.all('SELECT * FROM attempts WHERE livemode = ? AND (reference = ? OR id = ?)', [live, e.reference, e.attempt ?? '']);
        const ch = this.registry.get(processor, mode);
        if (!a || (this.registry.get(a.channel, mode)?.processor ?? a.channel) !== processor) return;
        const s = e.state ?? (await ch?.retrieve?.(a.reference ?? e.reference));
        if (s) await this.#late(await this.#paymentOf(a), a.number, s);
        return;
      }
      const known = p;
      const s = e.state ?? (await this.#timed(p, processor, 'read', () => this.#processor(known, 'retrieve').retrieve(known.reference ?? e.reference)));
      if (s) await this.#apply(p.id, p.attempt, s);
      // Several channels announce a finished refund only as "something changed on this payment".
      const open = await this.db.all("SELECT * FROM refunds WHERE payment_id = ? AND status = 'pending' AND reference IS NOT NULL", [p.id]);
      if (this.registry.get(processor, mode)?.retrieveRefund) for (const r of open) await this.syncRefund(r);
      return;
    }

    if (e.type === 'operation_failed') {
      const p = await byReference(e.reference);
      if (!p) return;
      const { undone, operation } = e;
      const left = p.amount_captured - p.amount_returned;
      if (undone && p.pending_op !== operation) {
        if (undone.currency === p.currency && left > 0) await this.returnFunds(p, { amount: Math.min(undone.amount, left), reference: undone.reference, reason: 'capture_failed' });
        return;
      }
      await this.#mutate(p.id, (p) => {
        const before = parse(p.op_error ?? null);
        // Told twice, or about something that has worked out since.
        if (p.pending_op !== operation && !(before?.operation === operation && before.code !== e.error.code)) return null;
        return { set: { pending_op: null, op_started: null, reopen: 0, op_error: json({ operation, ...e.error }) }, event: `payment.${operation}_failed` };
      });
      return;
    }

    if (e.type === 'refund') {
      const [known] = await this.db.all('SELECT * FROM refunds WHERE processor = ? AND livemode = ? AND (reference = ? OR id = ?)', [processor, live, e.reference, e.refundId ?? '']);
      if (known) return void (await this.#settleRefund(known.id, { reference: e.reference, status: e.status, error: e.error }));
      const p = await byReference(e.paymentReference);
      if (!p || e.status === 'failed') return;
      // Made in the channel's own dashboard: record it so our balance stays right.
      const t = now();
      const r: Row = { id: id('re'), payment_id: p.id, livemode: p.livemode, amount: e.amount, currency: p.currency, status: e.status, reason: e.reason ?? null, processor, reference: e.reference, last_error: null, created: t, updated: t };
      const failed = await this.db.batch([
        { ...insert('refunds', r, 'ON CONFLICT DO NOTHING'), expect: 1 },
        { sql: 'UPDATE payments SET amount_refunded = amount_refunded + ?, refund_pending = refund_pending + ?, version = version + 1, updated = ? WHERE id = ?', params: [r.amount, r.status === 'pending' ? r.amount : 0, t, p.id] },
        ...this.event('refund.created', p.livemode, refundView(r)),
      ]);
      if (failed !== -1) await this.handleEvent(processor, mode, e); // a parallel delivery recorded it first
      return;
    }

    if (e.type === 'return') {
      const p = await byReference(e.paymentReference);
      const amount = p && e.currency === p.currency ? Math.min(e.amount, p.amount_captured - p.amount_returned) : 0;
      if (p && amount > 0) await this.returnFunds(p, { amount, reference: e.reference, reason: 'bank_return' });
      return;
    }

    const [known] = await this.db.all('SELECT * FROM disputes WHERE processor = ? AND reference = ? AND livemode = ?', [processor, e.reference, live]);
    if (known) return void (await this.#settleDispute(known, e.status, { amount: e.amount, evidence_due_by: e.evidenceDueBy ?? known.evidence_due_by }));
    const p = await byReference(e.paymentReference);
    if (!p) return;
    const t = now();
    const d: Row = { id: id('dp'), payment_id: p.id, livemode: p.livemode, amount: e.amount, currency: e.currency, status: e.status, reason: e.reason ?? null, processor, reference: e.reference, evidence_due_by: e.evidenceDueBy ?? null, created: t, updated: t };
    const failed = await this.db.batch([{ ...insert('disputes', d, 'ON CONFLICT DO NOTHING'), expect: 1 }, ...this.event('dispute.created', p.livemode, disputeView(d))]);
    if (failed !== -1) return this.handleEvent(processor, mode, e);
    await this.#disputeMoney(d);
  }
}

function insert(table: string, row: Row, tail = ''): Stmt {
  const cols = Object.keys(row);
  return { sql: `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) ${tail}`, params: Object.values(row) };
}

/** Close an attempt. An approval always counts, even if we had given up on the attempt. */
const outcome = (p: Row, status: Outcome, error?: { code: string; message: string }): Stmt => ({
  sql: `UPDATE attempts SET status = ?, code = ?, message = ?, updated = ? WHERE id = ?${status === 'approved' ? '' : " AND status = 'open'"}`,
  params: [status, error?.code ?? null, error?.message ?? null, now(), attemptKey(p)],
});

/** Channels spell the same brand differently: "American Express", "AMERICAN_EXPRESS", "amex". */
const BRANDS: Record<string, string> = { american_express: 'amex', diners_club: 'diners', diners_club_international: 'diners', discover_diners: 'diners', china_unionpay: 'unionpay', china_union_pay: 'unionpay', union_pay: 'unionpay', cb: 'cartes_bancaires' };
const spelled = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().toLowerCase().replace(/[\s-]+/g, '_') : undefined);

/** Keep only what our own lists know, so that a channel's odd spelling cannot end up in a rule. */
function cleanCard(c: CardInfo): CardInfo {
  const known = (field: string, v: string | undefined) => (v && FIELDS.find((f) => f.id === field)!.values!.includes(v) ? v : undefined);
  const network = spelled(c.network);
  return {
    network: known('card_network', network && (BRANDS[network] ?? network)),
    funding: known('card_funding', spelled(c.funding)),
    category: known('card_category', spelled(c.category)),
    issuer_country: /^[A-Z]{2}$/.test(c.issuer_country ?? '') ? c.issuer_country : undefined,
    last4: /^\d{4}$/.test(c.last4 ?? '') ? c.last4 : undefined,
  };
}

/** Past its date, and nobody has paid. */
export const expired = (p: Row) => Boolean(p.expires_at) && p.expires_at <= now() && p.status === 'requires_payment_method';

function assertConfirmable(p: Row) {
  if (expired(p)) throw new ApiError(400, 'expired', 'This payment has expired. Ask the shop for a new link');
  if (p.pending_op) throw new ApiError(409, 'operation_in_progress', `A ${p.pending_op} of this payment is still running`);
  if (p.status !== 'requires_payment_method' && p.status !== 'requires_action') throw stateError(p, 'pay');
}

const outOfDate = (what: 'refunded' | 'captured', amount: number) => new ApiError(409, 'out_of_date', `More was ${what} meanwhile than this page shows. Look at the payment again before you go on`, { [`amount_${what}`]: amount });
const stateError = (row: Row, verb: string) => new ApiError(400, 'invalid_state', `Cannot ${verb} while the status is "${row.status}"`, { current_status: row.status });

function refundView(r: Row) {
  return { id: r.id, object: 'refund', livemode: Boolean(r.livemode), payment: r.payment_id, amount: r.amount, currency: r.currency, status: r.status, reason: r.reason, processor: r.processor, reference: r.reference, last_error: parse(r.last_error), settled_elsewhere: Boolean(r.settled), created: r.created };
}

function returnView(r: Row) {
  return { id: r.id, object: 'fund_return', livemode: Boolean(r.livemode), payment: r.payment_id, amount: r.amount, currency: r.currency, reason: r.reason, status: r.status, processor: r.processor, reference: r.reference, created: r.created };
}

function disputeView(d: Row) {
  return { id: d.id, object: 'dispute', livemode: Boolean(d.livemode), payment: d.payment_id, amount: d.amount, currency: d.currency, status: d.status, reason: d.reason, processor: d.processor, reference: d.reference, evidence_due_by: d.evidence_due_by, created: d.created };
}
