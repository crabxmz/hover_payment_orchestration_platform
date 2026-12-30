import type { Mode } from '../channels/types.ts';
import type { Row, Stmt } from '../db.ts';
import { ApiError } from '../errors.ts';
import { timedId } from './ids.ts';
import type { CreateParams, Service } from './service.ts';
import type { Actor } from './staff.ts';

/**
 * Charge the same amount again and again, with the token the channel returned after the first payment.
 * The card itself stays at the channel. We hold the token only while the subscription runs.
 *
 *   incomplete -> active <-> past_due -> canceled
 *        |          |-> ended (all charges made, or canceled for the end of the period)
 *        |-> canceled (first payment never made)
 *
 * Each period has one payment, however often it is tried, so a customer cannot pay twice for a month.
 */
export type SubscriptionStatus = 'incomplete' | 'active' | 'past_due' | 'canceled' | 'ended';
export const INTERVALS = ['day', 'week', 'month', 'year'] as const;
export type Interval = (typeof INTERVALS)[number];

export interface SubscriptionParams extends Pick<CreateParams, 'amount' | 'currency' | 'channels' | 'description' | 'country' | 'customer' | 'metadata' | 'return_url'> {
  interval: Interval;
  interval_count: number;
  max_charges: number | null;
  /** Start without a checkout, from a token the channel returned earlier. */
  start?: { channel: string; token: string } | null;
}

const DAY = 86400;
/** Days until each further try after a "not now", such as too little money on the account. */
const RETRY = [1, 3, 5];
/** After a "never" no retry makes sense, but the customer gets this long to pay with another card. */
const GRACE = 9 * DAY;
const HOPELESS = RETRY.length + 1;
/** How long one server has to finish a charge before another may look at it. */
const LEASE = 600;
/** A first payment that nobody makes. */
const START_WITHIN = 7 * DAY;
const NEVER = /stolen|lost.?card|pick.?up|fraud|security.?violation|restricted|closed|expired.?card|invalid|incorrect|authenticat|revo(k|cation)|not.?permitted|do.?not.?try|token/i;

const now = () => Math.floor(Date.now() / 1000);
const parse = (v: string | null) => (v ? JSON.parse(v) : null);
const json = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));

/** `n` periods after `anchor`. Always counted from the start, so January 31 gives February 28 and then March 31. */
export function addPeriods(anchor: number, interval: Interval, n: number): number {
  if (interval === 'day' || interval === 'week') return anchor + n * DAY * (interval === 'week' ? 7 : 1);
  const d = new Date(anchor * 1000);
  const month = d.getUTCMonth() + n * (interval === 'year' ? 12 : 1);
  const last = new Date(Date.UTC(d.getUTCFullYear(), month + 1, 0)).getUTCDate();
  return Math.floor(Date.UTC(d.getUTCFullYear(), month, Math.min(d.getUTCDate(), last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()) / 1000);
}

export class Subscriptions {
  service: Service;
  constructor(service: Service) {
    this.service = service;
    service.onSubscriptionPayment = async (p) => void (await this.advance(p.subscription_id));
  }
  get #db() {
    return this.service.db;
  }

  // ---------------------------------------------------------------- reading

  async find(id: string, mode: Mode): Promise<Row> {
    const [s] = await this.#db.all('SELECT * FROM subscriptions WHERE id = ? AND livemode = ?', [id, mode === 'live']);
    if (!s) throw new ApiError(404, 'not_found', `No such subscription: ${id}`);
    return s;
  }
  async #fresh(id: string): Promise<Row> {
    return (await this.#db.all('SELECT * FROM subscriptions WHERE id = ?', [id]))[0]!;
  }
  view(s: Row) {
    return {
      id: s.id, object: 'subscription', livemode: Boolean(s.livemode), status: s.status as SubscriptionStatus, amount: s.amount, currency: s.currency, interval: s.unit, interval_count: s.unit_count,
      charges: s.charges, max_charges: s.max_charges, next_charge: s.next_charge, next_try: s.status === 'past_due' && s.tries < HOPELESS ? s.due : null, cancel_at_period_end: Boolean(s.cancel_at_end), cancel_reason: s.cancel_reason,
      channel: s.channel, latest_payment: s.latest_payment, last_error: parse(s.last_error), description: s.description, country: s.country, customer: parse(s.customer), metadata: parse(s.metadata), created: s.created,
    };
  }
  /** `search`: its number, a payment of it, or part of the description. */
  async list(mode: Mode, q: { limit: number; status?: string; before?: string; search?: string }) {
    const params: unknown[] = [mode === 'live', ...(q.status ? [q.status] : []), ...(q.before ? [q.before] : []), ...(q.search ? [q.search, q.search, `%${q.search.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`] : []), q.limit + 1];
    const rows = await this.#db.all(`SELECT * FROM subscriptions WHERE livemode = ? ${q.status ? 'AND status = ?' : ''} ${q.before ? 'AND id < ?' : ''} ${q.search ? "AND (id = ? OR id IN (SELECT subscription_id FROM payments WHERE id = ?) OR LOWER(description) LIKE ? ESCAPE '\\')" : ''} ORDER BY id DESC LIMIT ?`, params);
    return { object: 'list', data: rows.slice(0, q.limit).map((s) => this.view(s)), has_more: rows.length > q.limit };
  }
  async payments(id: string, limit: number, before?: string): Promise<{ rows: Row[]; has_more: boolean }> {
    const rows = await this.#db.all(`SELECT * FROM payments WHERE subscription_id = ? ${before ? 'AND id < ?' : ''} ORDER BY id DESC LIMIT ?`, [id, ...(before ? [before] : []), limit + 1]);
    return { rows: rows.slice(0, limit), has_more: rows.length > limit };
  }

  // --------------------------------------------------------------- starting

  /** Without `start`, the first payment waits at the checkout. With it, the first charge is made now. */
  async create(mode: Mode, c: SubscriptionParams): Promise<{ subscription: Row; payment: Row }> {
    const t = now();
    const s: Row = {
      id: timedId('sub'), version: 1, livemode: Number(mode === 'live'), status: 'incomplete', amount: c.amount, currency: c.currency, unit: c.interval, unit_count: c.interval_count, max_charges: c.max_charges,
      charges: 0, anchor: null, period: 0, next_charge: null, due: t + (c.start ? LEASE : START_WITHIN), tries: 0, attempt: c.start ? 1 : 0, open_payment: null, latest_payment: null,
      channels: json(c.channels), channel: c.start?.channel ?? null, token: c.start?.token ?? null, own_token: 0, cancel_at_end: 0, cancel_reason: null, last_error: null,
      description: c.description, country: c.country, customer: json(c.customer), metadata: JSON.stringify(c.metadata), return_url: c.return_url, created: t, updated: t,
    };
    const p = await this.service.createPayment(mode, this.#payment(s, c.start ? 'repeat' : 'first'), (p) => {
      s.open_payment = s.latest_payment = p.id;
      return [{ sql: `INSERT INTO subscriptions (${Object.keys(s).join(', ')}) VALUES (${Object.keys(s).map(() => '?').join(', ')})`, params: Object.values(s) }, ...this.#event('created', s)];
    });
    let payment = p!;
    if (c.start) {
      try {
        payment = await this.service.confirm(payment.id, c.start.channel, { token: c.start.token });
      } catch (e) {
        await this.#end(await this.#fresh(s.id), 'canceled', 'payment_failed');
        throw e;
      }
    }
    return { subscription: await this.advance(s.id), payment };
  }

  #payment(s: Row, recurring: 'first' | 'repeat'): CreateParams {
    return { amount: s.amount, currency: s.currency, capture_method: 'automatic', channels: parse(s.channels), description: s.description, country: s.country, customer: parse(s.customer), metadata: parse(s.metadata), return_url: s.return_url, recurring, subscription_id: s.id };
  }

  // ------------------------------------------------------------ moving along

  #event(what: string, s: Row, by: Actor | null = null): Stmt[] {
    return this.service.event(`subscription.${what}`, s.livemode, this.view(s), by);
  }
  /** Change a subscription unless someone else just did. */
  async #save(s: Row, set: Row, what?: string, by: Actor | null = null, also: Stmt[] = []): Promise<Row | null> {
    const next: Row = { ...s, ...set, version: s.version + 1, updated: now() };
    const cols = [...Object.keys(set), 'version', 'updated'];
    const failed = await this.#db.batch([
      { sql: `UPDATE subscriptions SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ? AND version = ?`, params: [...cols.map((c) => next[c]), s.id, s.version], expect: 1 },
      ...also,
      ...(what ? this.#event(what, next, by) : []),
    ]);
    return failed === -1 ? next : null;
  }
  #forget(s: Row) {
    return s.own_token && s.token ? this.service.forget(s.livemode ? 'live' : 'test', s.channel, s.token) : undefined;
  }
  /** Stop for good. The token goes, here and at the channel, and an unpaid bill is closed. */
  async #end(s: Row, status: 'canceled' | 'ended', reason: string | null, by: Actor | null = null): Promise<Row> {
    for (let i = 0; i < 20; i++) {
      if (s.status === 'canceled' || s.status === 'ended') return s;
      const next = await this.#save(s, { status, cancel_reason: reason, token: null, next_charge: null, due: null, open_payment: null, attempt: 0 }, status, by);
      if (next) {
        await this.#forget(s);
        if (s.open_payment) {
          const [p] = await this.#db.all('SELECT * FROM payments WHERE id = ?', [s.open_payment]);
          if (p!.status === 'requires_payment_method' || p!.status === 'requires_action') await this.service.void(p!, by).catch((e) => console.error(`subscription ${s.id}: could not close ${p!.id}: ${e.message}`));
        }
        return next;
      }
      s = await this.#fresh(s.id);
    }
    throw new ApiError(409, 'conflict', 'The subscription is being changed by other requests; try again');
  }

  /** Bring a subscription in line with its open payment. Safe to call at any time, any number of times. */
  async advance(id: string): Promise<Row> {
    for (let i = 0; i < 20; i++) {
      const s = await this.#fresh(id);
      if (!s.open_payment || s.status === 'canceled' || s.status === 'ended') return s;
      const [p] = await this.#db.all('SELECT * FROM payments WHERE id = ?', [s.open_payment]);
      const t = now();
      const first = s.status === 'incomplete';

      if (p!.status === 'succeeded') {
        const renewed = p!.recurring_token && p!.recurring_token !== s.token;
        const set: Row = { status: 'active', charges: s.charges + 1, tries: 0, attempt: 0, open_payment: null, last_error: null, ...(renewed ? { token: p!.recurring_token, channel: p!.channel, own_token: 1 } : {}) };
        if (first) Object.assign(set, { anchor: t, period: 0 });
        Object.assign(set, this.#nextDate({ ...s, ...set }));
        // The payment does not need its copy of the token any more.
        const clear = p!.recurring_token ? [{ sql: 'UPDATE payments SET recurring_token = NULL WHERE id = ?', params: [p!.id] }] : [];
        const next = await this.#save(s, set, first ? 'activated' : 'renewed', null, clear);
        if (!next) continue;
        if (renewed) await this.#forget(s); // paid with another card: the old token is of no use
        if (!next.token) return this.#end(next, 'canceled', 'no_token'); // paid once, but the channel gave us nothing to charge again
        return next.max_charges && next.charges >= next.max_charges ? this.#end(next, 'ended', null) : next;
      }
      if (p!.status === 'canceled') {
        if (first) return this.#end(s, 'canceled', 'payment_canceled');
        const next = await this.#save(s, { status: 'active', tries: 0, attempt: 0, open_payment: null, last_error: null, ...this.#nextDate(s) }, 'updated'); // the merchant waived this period
        if (next) return next;
        continue;
      }
      // Only our own tries count. A customer who mistypes at the checkout may go on trying.
      if (p!.status !== 'requires_payment_method' || !s.attempt || p!.attempt < s.attempt) return s;
      if (first) return this.#end(s, 'canceled', 'payment_failed');
      const error = parse(p!.last_error);
      const [tried] = await this.#db.all('SELECT status FROM attempts WHERE id = ?', [`${p!.id}:${p!.attempt}`]);
      if (tried?.status === 'error') {
        // The channel's trouble, not the customer's: try again in an hour, and hold it against nobody.
        const next = await this.#save(s, { attempt: 0, due: t + 3600, last_error: p!.last_error });
        if (next) return next;
        continue;
      }
      const hopeless = NEVER.test(`${error?.code ?? ''}`);
      const tries = hopeless ? HOPELESS : s.tries + 1;
      if (tries >= HOPELESS && !hopeless) return this.#end(s, 'canceled', 'payment_failed');
      const next = await this.#save(s, { status: 'past_due', tries, attempt: 0, last_error: p!.last_error, due: t + (hopeless ? GRACE : RETRY[tries - 1]! * DAY) }, 'payment_failed');
      if (next) return next;
    }
    throw new ApiError(409, 'conflict', 'The subscription is being changed by other requests; try again');
  }
  /** The next date still to come. Periods missed while the server was off, or while unpaid, are not charged later. */
  #nextDate(s: Row): Row {
    let period = s.period;
    let date;
    do date = addPeriods(s.anchor, s.unit, ++period * s.unit_count);
    while (date <= now());
    return { period, next_charge: date, due: date };
  }

  /** Charge everything that is due. Several servers may do this at once. */
  async run(): Promise<number> {
    // Payments whose news reached the payment but not the subscription, say because the server stopped in between.
    const behind = await this.#db.all("SELECT s.id FROM subscriptions s JOIN payments p ON p.id = s.open_payment WHERE s.status IN ('incomplete', 'active', 'past_due') AND p.status IN ('succeeded', 'canceled') LIMIT 100");
    const due = await this.#db.all('SELECT id FROM subscriptions WHERE due <= ? ORDER BY due LIMIT 100', [now()]);
    for (const { id } of behind) await this.advance(id).catch((e) => console.error(`subscription ${id}: ${e.message}`));
    let next = 0;
    await Promise.all(Array.from({ length: 5 }, async () => {
      for (let d = due[next++]; d; d = due[next++]) {
        const { id } = d;
        await this.#charge(id).catch((e) => console.error(`subscription ${id}: ${e.message}`));
      }
    }));
    return due.length;
  }

  async #charge(id: string): Promise<void> {
    const s = await this.#fresh(id);
    const t = now();
    if (s.due === null || s.due > t) return;
    let p: Row | undefined;
    if (s.open_payment) [p] = await this.#db.all('SELECT * FROM payments WHERE id = ?', [s.open_payment]);
    if (p?.status === 'processing' || p?.status === 'requires_action') {
      const busy = p.status === 'processing' || p.updated > t - 3600; // a customer may be at the bank's page right now
      p = await this.service.sync(p).catch(() => p!);
      if (busy && (p.status === 'processing' || p.status === 'requires_action')) return void (await this.#save(s, { due: t + 3600 }));
    }
    if (p && (p.status === 'succeeded' || p.status === 'canceled' || (s.attempt && p.attempt >= s.attempt && p.status === 'requires_payment_method'))) return void (await this.advance(id));
    if (s.status === 'incomplete') return void (await this.#end(s, 'canceled', 'never_started'));
    if (s.cancel_at_end) return void (await this.#end(s, 'ended', 'requested'));
    if (s.tries >= HOPELESS) return void (await this.#end(s, 'canceled', 'payment_failed'));

    // Claim the period before any money moves. Of two servers, one gets it.
    const claim = { attempt: (p?.attempt ?? 0) + 1, due: t + LEASE };
    if (p) {
      if (!(await this.#save(s, claim))) return;
    } else {
      const made = await this.service.createPayment(s.livemode ? 'live' : 'test', this.#payment(s, 'repeat'), (p) => [
        { sql: 'UPDATE subscriptions SET open_payment = ?, latest_payment = ?, attempt = ?, due = ?, version = version + 1, updated = ? WHERE id = ? AND version = ?', params: [p.id, p.id, claim.attempt, claim.due, t, s.id, s.version], expect: 1 },
      ]);
      if (!made) return;
      p = made;
    }
    try {
      await this.service.confirm(p.id, s.channel, { token: s.token });
    } catch (e: any) {
      if (!(e instanceof ApiError)) throw e;
      const [after] = await this.#db.all('SELECT attempt FROM payments WHERE id = ?', [p.id]);
      if (after!.attempt < claim.attempt) {
        // It never got to the channel: switched off, not configured, or the customer is paying right now.
        const f = await this.#fresh(id);
        if (f.attempt) await this.#save(f, { attempt: 0, due: t + 3600, last_error: json({ type: 'channel_error', code: e.code, message: e.message }) });
        return;
      }
    }
    await this.advance(id);
  }

  /**
   * Someone at the dashboard wants the customer to pay an open bill. We know no way to reach customers, and staff must not see
   * the payment's link, which is as good as a key. So the merchant's own server is asked: it reads the link with its API key and sends it.
   */
  async requestLink(s: Row, by: Actor): Promise<void> {
    const [p] = s.open_payment ? await this.#db.all('SELECT status FROM payments WHERE id = ?', [s.open_payment]) : [];
    if (s.status !== 'past_due' || (p?.status !== 'requires_payment_method' && p?.status !== 'requires_action')) throw new ApiError(400, 'invalid_state', 'This subscription has no unpaid bill the customer could pay', { current_status: s.status });
    const type = 'subscription.payment_link_requested';
    const [listens] = await this.#db.all("SELECT id FROM webhook_endpoints WHERE livemode = ? AND active = 1 AND (events = '*' OR events LIKE ?) LIMIT 1", [s.livemode, `%,${type},%`]);
    if (!listens) throw new ApiError(409, 'nobody_listens', 'No server of yours hears about this. An admin has to add a webhook that receives "Subscriptions: payment link requested"');
    const [last] = await this.linkRequests(s);
    if (last && last.created > now() - 600) throw new ApiError(409, 'just_asked', 'Your server was asked less than ten minutes ago. Give it a moment');
    await this.#db.batch([...this.service.event(type, s.livemode, { ...this.view(s), payment: s.open_payment }, by)]);
  }
  /** Who asked for the link of the open bill, and if the merchant's server took the message. Newest first. */
  async linkRequests(s: Row) {
    if (!s.open_payment) return [];
    const rows = await this.#db.all("SELECT id, actor, created FROM events WHERE payment_id = ? AND type = 'subscription.payment_link_requested' ORDER BY id DESC LIMIT 5", [s.open_payment]);
    return Promise.all(rows.map(async (e) => {
      const sent = await this.#db.all('SELECT status FROM webhook_deliveries WHERE event_id = ?', [e.id]);
      return { created: Number(e.created), actor: parse(e.actor), delivery: sent.some((d) => d.status === 'delivered') ? 'delivered' : sent.some((d) => d.status === 'pending') ? 'pending' : 'failed' };
    }));
  }

  // --------------------------------------------------------------- stopping

  /** Now, or once the period that is paid for has passed. */
  async cancel(s: Row, atPeriodEnd: boolean, by: Actor | null = null): Promise<Row> {
    for (let i = 0; i < 20; i++) {
      if (s.status === 'canceled' || s.status === 'ended') throw new ApiError(400, 'invalid_state', `This subscription is already ${s.status}`, { current_status: s.status });
      if (s.attempt && s.due > now()) {
        const [p] = await this.#db.all('SELECT attempt FROM payments WHERE id = ?', [s.open_payment]);
        if (p!.attempt < s.attempt) throw new ApiError(409, 'operation_in_progress', 'A charge is being made this very moment. Try again in a minute');
      }
      if (!atPeriodEnd || s.status !== 'active') {
        // Without a due date no new charge can start while we end it.
        const next = await this.#save(s, { due: null });
        if (next) return this.#end(next, 'canceled', 'requested', by);
      } else {
        const next = await this.#save(s, { cancel_at_end: 1 }, 'updated', by);
        if (next) return next;
      }
      s = await this.#fresh(s.id);
    }
    throw new ApiError(409, 'conflict', 'The subscription is being changed by other requests; try again');
  }
}
