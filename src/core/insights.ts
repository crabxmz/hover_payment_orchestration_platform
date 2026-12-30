import type { Mode } from '../channels/types.ts';
import type { Db, Row } from '../db.ts';
import { ApiError } from '../errors.ts';
import { toDecimalString } from '../money.ts';
import type { Service } from './service.ts';

/** Read-only views for the dashboard: payments with their full history, and how channels behave. */
const parse = (v: string | null) => (v ? JSON.parse(v) : null);
const now = () => Math.floor(Date.now() / 1000);
/** Our ids start with the time they were made, in microseconds. */
const madeAt = (id: string) => parseInt(id.split('_')[1]!.slice(0, 14), 16);
const quantile = (sorted: number[], q: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]! : null);
/** Enough for steady numbers, little enough to add up in memory. */
const MOST = 50_000;

/** `from` and `to` in Unix seconds; `to` is not included. `upto`: the newest payment to count, so that an export and its totals speak of the same ones. */
export interface PaymentFilter { status?: string; channel?: string; search?: string; from?: number; to?: number; upto?: string }
/** Rows read at a time for an export. */
const CHUNK = 2_000;
const CASES = 25;
/** Most urgent first. The same words decide the order and where a page starts. */
const RANK = "CASE WHEN d.status = 'needs_response' THEN 0 WHEN d.status = 'under_review' THEN 1 ELSE 2 END";
const DUE = 'COALESCE(d.evidence_due_by, 9999999999)';
const FAILED = "(SELECT COALESCE(SUM(r.amount), 0) FROM refunds r WHERE r.payment_id = p.id AND r.status = 'failed') AS refund_failed";

/**
 * What needs a person. The overview counts with the same words that the payment filter uses, so a number there and the
 * list behind it always agree.
 */
const NEEDS: Record<string, () => [sql: string, ...params: unknown[]]> = {
  // Until a later refund went out or somebody said it was settled another way, however long ago it failed.
  refund_owed: () => ["EXISTS (SELECT 1 FROM refunds r WHERE r.payment_id = p.id AND r.status = 'failed' AND r.settled IS NULL AND NOT EXISTS (SELECT 1 FROM refunds n WHERE n.payment_id = p.id AND n.status <> 'failed' AND n.id > r.id))"],
  no_answer: () => ["((p.status = 'processing' AND p.updated < ?) OR (p.pending_op IS NOT NULL AND p.op_started < ?))", now() - 3600, now() - 3600],
  late_new: () => ["EXISTS (SELECT 1 FROM attempts x WHERE x.payment_id = p.id AND x.code = 'late_approval' AND x.updated > ?)", now() - 7 * 86400],
  operation_failed: () => ["p.op_error IS NOT NULL AND p.status IN ('authorized', 'requires_action')"],
};

export class Insights {
  db: Db;
  service: Service;
  constructor(service: Service) {
    this.service = service;
    this.db = service.db;
  }

  /** Without the customer: staff see payments, not people. */
  #payment(p: Row) {
    const { customer, metadata, return_url, next_action, channels, ...rest } = this.service.payment(p, false);
    return rest;
  }

  #where(mode: Mode, q: PaymentFilter & { before?: string }) {
    let where = 'p.livemode = ?';
    const params: unknown[] = [mode === 'live'];
    const and = (sql: string, ...v: unknown[]) => ((where += ` AND ${sql}`), params.push(...v));
    if (q.status === 'refunded') and('p.amount_refunded > p.refund_pending');
    else if (q.status === 'refund_pending') and('p.refund_pending > 0');
    else if (q.status === 'refund_failed') and("EXISTS (SELECT 1 FROM refunds r WHERE r.payment_id = p.id AND r.status = 'failed')");
    else if (q.status === 'switched') and('(SELECT COUNT(DISTINCT a.channel) FROM attempts a WHERE a.payment_id = p.id) > 1');
    else if (q.status === 'failed') and("p.status = 'requires_payment_method' AND p.attempt > 0");
    else if (q.status === 'late') and("EXISTS (SELECT 1 FROM attempts x WHERE x.payment_id = p.id AND x.code = 'late_approval')");
    else if (q.status && NEEDS[q.status]) and(...NEEDS[q.status]!());
    else if (q.status) and('p.status = ?', q.status);
    if (q.channel) and('p.processor = ?', q.channel);
    if (q.search) {
      // Ids exactly; what people type from memory also in part and in any case.
      const part = `%${q.search.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`;
      and("(p.id = ? OR p.reference = ? OR LOWER(p.order_id) LIKE ? ESCAPE '\\' OR LOWER(p.description) LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM attempts x WHERE x.payment_id = p.id AND x.reference = ?))", q.search, q.search, part, part, q.search);
    }
    if (q.from !== undefined) and('p.created >= ?', q.from);
    if (q.to !== undefined) and('p.created < ?', q.to);
    if (q.upto) and('p.id <= ?', q.upto);
    if (q.before) and('p.id < ?', q.before);
    return { where, params };
  }
  /** How many payments the filters find and what they add up to, for checking an export. */
  async summary(mode: Mode, q: PaymentFilter) {
    const { where, params } = this.#where(mode, q);
    const rows = await this.db.all(`SELECT p.currency, COUNT(*) AS n, MAX(p.id) AS newest, SUM(p.amount) AS amount, SUM(p.amount_captured) AS collected, SUM(p.amount_refunded - p.refund_pending) AS refunded FROM payments p WHERE ${where} GROUP BY p.currency ORDER BY n DESC, p.currency`, params);
    return {
      object: 'payment_summary',
      count: rows.reduce((n, r) => n + Number(r.n), 0),
      upto: rows.map((r) => r.newest as string).sort().at(-1) ?? null,
      totals: rows.map((r) => ({ currency: r.currency, payments: Number(r.n), amount: Number(r.amount), collected: Number(r.collected), refunded: Number(r.refunded) })),
    };
  }
  /** The same list as a file for a spreadsheet, newest first and complete, however long. Amounts in major units. */
  async *csv(mode: Mode, q: PaymentFilter): AsyncGenerator<string> {
    // A spreadsheet runs a cell that starts like a formula.
    const cell = (v: unknown) => {
      const s = String(v ?? '');
      const safe = typeof v === 'string' && /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
      return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
    };
    const head = ['payment', 'order', 'created_utc', 'status', 'currency', 'amount', 'collected', 'refunded', 'refund_pending', 'refund_failed', 'taken_back', 'channel', 'channel_reference', 'card_network', 'card_last4', 'country', 'description'];
    const line = (p: Row) => {
      const card = parse(p.card ?? null);
      const n = (x: number) => ({ toString: () => toDecimalString(x, p.currency) });
      return [p.id, p.order_id, new Date(p.created * 1000).toISOString(), p.status, p.currency, n(p.amount), n(p.amount_captured), n(p.amount_refunded - p.refund_pending), n(p.refund_pending), n(Number(p.refund_failed)), n(p.amount_returned), p.channel, p.reference, card?.network, card?.last4, p.country, p.description].map(cell).join(',');
    };
    yield `\uFEFF${head.join(',')}\r\n`;
    for (let before: string | undefined; ; ) {
      const { where, params } = this.#where(mode, { ...q, before });
      const rows = await this.db.all(`SELECT p.*, ${FAILED} FROM payments p WHERE ${where} ORDER BY p.id DESC LIMIT ${CHUNK}`, params);
      if (rows.length) yield `${rows.map(line).join('\r\n')}\r\n`;
      if (rows.length < CHUNK) return;
      before = rows.at(-1)!.id;
      await new Promise((r) => setImmediate(r)); // let customers pay meanwhile
    }
  }

  async payments(mode: Mode, q: PaymentFilter & { before?: string }) {
    const { where, params } = this.#where(mode, q);
    const rows = await this.db.all(`SELECT p.*, (SELECT COUNT(DISTINCT a.channel) FROM attempts a WHERE a.payment_id = p.id) AS tried, ${FAILED} FROM payments p WHERE ${where} ORDER BY p.id DESC LIMIT 26`, params);
    return { object: 'list', data: rows.slice(0, 25).map((p) => ({ ...this.#payment(p), channels_tried: Number(p.tried), amount_refund_failed: Number(p.refund_failed) })), has_more: rows.length > 25 };
  }

  /** One payment and everything that happened to it, oldest first. */
  async payment(mode: Mode, id: string) {
    const [p] = await this.db.all('SELECT * FROM payments WHERE id = ? AND livemode = ?', [id, mode === 'live']);
    if (!p) throw new ApiError(404, 'not_found', `No such payment: ${id}`);
    const by = (table: string, order = 'id') => this.db.all(`SELECT * FROM ${table} WHERE payment_id = ? ORDER BY ${order}`, [id]);
    const [attempts, captures, refunds, disputes, events, calls] = await Promise.all([this.service.attempts(id), this.service.captures(id), by('refunds'), by('disputes'), by('events'), by('channel_calls', 'at, id')]);
    const timeline = [
      ...events.map((e) => {
        const d = parse(e.data);
        const { amount, amount_captured, amount_refunded, status, channel, installments, reason, last_error, operation_error, evidence, reference, collected, attempt } = d;
        return { id: e.id, at: Math.floor(madeAt(e.id) / 1000), type: e.type, actor: parse(e.actor), data: { amount, amount_captured, amount_refunded, status, channel, installments, reason, last_error, operation_error, evidence, ...(e.type === 'attempt.approved_late' ? { reference, collected, attempt } : {}) } };
      }),
      ...calls.map((c) => ({ id: c.id, at: Number(c.at), type: 'channel.call', channel: c.channel, operation: c.operation, outcome: c.outcome, code: c.code, ms: c.ms })),
    ]
      .sort((a, b) => madeAt(a.id) - madeAt(b.id)) // a call gets its id when it is answered, just before what follows from it
      .map(({ id, ...e }) => e);
    const mover = p.processor ? this.service.registry.get(p.processor, mode) : undefined;
    return {
      ...this.#payment(p),
      disputed: await this.service.disputed(p),
      operation_since: p.pending_op ? p.op_started : null,
      attempts: attempts.data,
      captures: captures.data,
      refunds: refunds.map((r) => this.service.view('refunds', r)),
      disputes: disputes.map((d) => this.service.view('disputes', d)),
      can: { capture: !!mover?.capture, capture_in_parts: !!mover?.multiCapture, void: !!mover?.void, release: !!mover?.release, refund: !!mover?.refund, answer: !!mover?.submitEvidence, accept: !!mover?.acceptDispute },
      timeline,
    };
  }

  /** One chargeback, or a page of them. `search` finds a case by its number here or at the channel, its payment or its order. */
  async disputes(mode: Mode, q: { id?: string; status?: string; search?: string; after?: string } = {}) {
    const live = Number(mode === 'live');
    let where = 'd.livemode = ?';
    const params: unknown[] = [live];
    const and = (sql: string, ...v: unknown[]) => ((where += ` AND ${sql}`), params.push(...v));
    if (q.id) and('d.id = ?', q.id);
    if (q.status) and('d.status = ?', q.status);
    if (q.search) and("(d.id = ? OR d.reference = ? OR d.payment_id = ? OR LOWER(p.order_id) = ?)", q.search, q.search, q.search, q.search.toLowerCase());
    const [found] = await this.db.all(`SELECT COUNT(*) AS n FROM disputes d JOIN payments p ON p.id = d.payment_id WHERE ${where}`, params);
    if (q.id && !Number(found!.n)) throw new ApiError(404, 'not_found', `No such chargeback: ${q.id}`);
    if (q.after) {
      // Where the last page ended, in the order's own terms: a case that was answered meanwhile moves no other one.
      const [rank, due, id] = q.after.split('.');
      and(`(${RANK} > ? OR (${RANK} = ? AND (${DUE} > ? OR (${DUE} = ? AND d.id < ?))))`, Number(rank), Number(rank), Number(due), Number(due), id);
    }
    const rows = await this.db.all(`SELECT d.*, p.order_id, ${RANK} AS rnk, ${DUE} AS due FROM disputes d JOIN payments p ON p.id = d.payment_id WHERE ${where} ORDER BY ${RANK}, ${DUE}, d.id DESC LIMIT ${CASES + 1}`, params);
    const page = rows.slice(0, CASES);
    const ids = [...new Set(page.map((d) => d.payment_id))];
    const log = ids.length ? await this.db.all(`SELECT data, actor, type, created FROM events WHERE livemode = ? AND type IN ('dispute.evidence_saved', 'dispute.evidence_submitted', 'dispute.accepted') AND (payment_id IS NULL OR payment_id IN (${ids.map(() => '?').join(', ')})) ORDER BY id DESC`, [live, ...ids]) : [];
    const answers = log.map((e) => ({ type: e.type, created: e.created, actor: parse(e.actor), data: parse(e.data) }));
    const since = now() - 30 * 86400;
    const [paid] = await this.db.all('SELECT COUNT(*) AS n FROM payments WHERE livemode = ? AND amount_captured > 0 AND created > ?', [live, since]);
    const [open] = await this.db.all('SELECT COUNT(*) AS n FROM disputes WHERE livemode = ? AND created > ?', [live, since]);
    const last = page.at(-1);
    return {
      object: 'list',
      data: page.map((d) => {
        const ch = this.service.registry.get(d.processor, mode);
        return { ...this.service.view('disputes', d), order_id: d.order_id ?? null, can: { answer: !!ch?.submitEvidence, accept: !!ch?.acceptDispute }, defence: answers.filter((e) => e.data.id === d.id).map(({ data, ...e }) => ({ ...e, evidence: data.evidence ?? null })) };
      }),
      last_30_days: { payments: Number(paid!.n), disputes: Number(open!.n) },
      total: Number(found!.n),
      has_more: rows.length > CASES,
      next: rows.length > CASES ? `${last!.rnk}.${last!.due}.${last!.id}` : null,
    };
  }

  /** How the period went: volume, approval, what switching channels saved, and how fast channels answer. */
  async overview(mode: Mode, days: number) {
    const live = Number(mode === 'live');
    // Whole days in UTC, today included: the same days as in the chart and in the payment filter.
    const since = Math.floor(now() / 86400) * 86400 - (days - 1) * 86400;
    const needs = (status: string) => {
      const { where, params } = this.#where(mode, { status });
      return this.db.all(`SELECT COUNT(*) AS n FROM payments p WHERE ${where}`, params);
    };
    const [volume, daily, attempts, calls, disputes, due, stuck, late, bounced, undone, unpaid] = await Promise.all([
      this.db.all('SELECT currency, COUNT(*) AS n, SUM(amount_captured) AS captured, SUM(amount_refunded - refund_pending) AS refunded FROM payments WHERE livemode = ? AND amount_captured > 0 AND created >= ? GROUP BY currency ORDER BY n DESC', [live, since]),
      // Counted like the approval rate: only payments a channel or bank has decided. Someone who never paid was not refused.
      this.db.all(
        `SELECT day, SUM(won) AS approved, COUNT(*) AS total FROM (
           SELECT p.created - p.created % 86400 AS day, MAX(CASE WHEN a.status = 'approved' THEN 1 ELSE 0 END) AS won
           FROM payments p JOIN attempts a ON a.payment_id = p.id WHERE p.livemode = ? AND p.created >= ? AND a.status NOT IN ('open', 'abandoned') GROUP BY p.id, p.created
         ) d GROUP BY day ORDER BY day`,
        [live, since],
      ),
      this.db.all('SELECT payment_id, number, channel, status, code, message FROM attempts WHERE livemode = ? AND created > ? ORDER BY payment_id DESC, number LIMIT ?', [live, since, MOST]),
      this.db.all("SELECT channel, operation, outcome, ms FROM channel_calls WHERE livemode = ? AND at > ? AND operation IN ('pay', 'capture', 'refund') ORDER BY at DESC LIMIT ?", [live, since * 1000, MOST]),
      this.db.all('SELECT status, COUNT(*) AS n FROM disputes WHERE livemode = ? AND created > ? GROUP BY status', [live, since]),
      this.db.all("SELECT COUNT(*) AS n, MIN(evidence_due_by) AS first FROM disputes WHERE livemode = ? AND status = 'needs_response'", [live]),
      needs('no_answer'),
      needs('late_new'),
      needs('refund_owed'),
      needs('operation_failed'),
      this.db.all("SELECT COUNT(*) AS n FROM subscriptions WHERE livemode = ? AND status = 'past_due'", [live]),
    ]);

    const byPayment = new Map<string, Row[]>();
    for (const a of attempts) byPayment.set(a.payment_id, [...(byPayment.get(a.payment_id) ?? []), a]);
    const moves = new Map<string, { from: string; to: string; payments: number; saved: number; reasons: Record<string, number> }>();
    let [tried, first, approved, saved] = [0, 0, 0, 0];
    for (const list of byPayment.values()) {
      if (list.every((a) => a.status === 'open' || a.status === 'abandoned')) continue; // the customer left; nobody decided
      tried++;
      const won = list.find((a) => a.status === 'approved');
      if (won) approved++;
      if (won && won === list[0]) first++;
      for (const [i, a] of list.entries()) {
        const next = list[i + 1];
        if (!next || next.channel === a.channel) continue;
        const key = `${a.channel}>${next.channel}`;
        const m = moves.get(key) ?? { from: a.channel, to: next.channel, payments: 0, saved: 0, reasons: {} as Record<string, number> };
        m.payments++;
        const why = a.status === 'declined' ? (a.code ?? 'declined') : a.status;
        m.reasons[why] = (m.reasons[why] ?? 0) + 1;
        if (next === won) m.saved++;
        moves.set(key, m);
        if (next === won) saved++;
      }
    }
    const times = new Map<string, { channel: string; operation: string; ms: number[]; failed: number }>();
    for (const c of calls) {
      const key = `${c.channel}:${c.operation}`;
      const t = times.get(key) ?? { channel: c.channel, operation: c.operation, ms: [] as number[], failed: 0 };
      t.ms.push(Number(c.ms));
      if (c.outcome === 'unavailable' || c.outcome === 'auth' || c.outcome === 'bug') t.failed++;
      times.set(key, t);
    }
    return {
      object: 'overview',
      days,
      volume: volume.map((v) => ({ currency: v.currency, payments: Number(v.n), captured: Number(v.captured), refunded: Number(v.refunded) })),
      daily: daily.map((d) => ({ day: Number(d.day), approved: Number(d.approved), total: Number(d.total) })),
      approval: { payments: tried, approved, first_try: first, saved_by_switching: saved },
      switching: [...moves.values()].sort((a, b) => b.payments - a.payments).slice(0, 20),
      latency: [...times.values()]
        .map(({ ms, ...t }) => {
          ms.sort((a, b) => a - b);
          return { ...t, calls: ms.length, typical_ms: quantile(ms, 0.5), slow_ms: quantile(ms, 0.95) };
        })
        .sort((a, b) => a.operation.localeCompare(b.operation) || (a.typical_ms ?? 0) - (b.typical_ms ?? 0)),
      disputes: { by_status: Object.fromEntries(disputes.map((d) => [d.status, Number(d.n)])), to_answer: Number(due[0]!.n), first_deadline: due[0]!.first },
      stuck: Number(stuck[0]!.n),
      late_approvals: Number(late[0]!.n),
      failed_refunds: Number(bounced[0]!.n),
      failed_operations: Number(undone[0]!.n),
      unpaid_subscriptions: Number(unpaid[0]!.n),
      from: since,
      until: now(),
      sample: MOST,
      cut_off: attempts.length === MOST || calls.length === MOST,
    };
  }
}
