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

/** `from` and `to` in Unix seconds; `to` is not included. */
export interface PaymentFilter { status?: string; channel?: string; search?: string; from?: number; to?: number }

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
    if (q.status === 'refunded') and('p.amount_refunded > 0');
    else if (q.status === 'switched') and('(SELECT COUNT(DISTINCT a.channel) FROM attempts a WHERE a.payment_id = p.id) > 1');
    else if (q.status === 'failed') and("p.status = 'requires_payment_method' AND p.attempt > 0");
    else if (q.status === 'late') and("EXISTS (SELECT 1 FROM attempts x WHERE x.payment_id = p.id AND x.code = 'late_approval')");
    else if (q.status) and('p.status = ?', q.status);
    if (q.channel) and('p.processor = ?', q.channel);
    if (q.search) {
      // Ids exactly; what people type from memory also in part and in any case.
      const part = `%${q.search.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`;
      and("(p.id = ? OR p.reference = ? OR LOWER(p.order_id) LIKE ? ESCAPE '\\' OR LOWER(p.description) LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM attempts x WHERE x.payment_id = p.id AND x.reference = ?))", q.search, q.search, part, part, q.search);
    }
    if (q.from !== undefined) and('p.created >= ?', q.from);
    if (q.to !== undefined) and('p.created < ?', q.to);
    if (q.before) and('p.id < ?', q.before);
    return { where, params };
  }
  /** The same list as a file for a spreadsheet, newest first. Amounts in major units. */
  async csv(mode: Mode, q: PaymentFilter): Promise<string> {
    const { where, params } = this.#where(mode, q);
    const rows = await this.db.all(`SELECT p.* FROM payments p WHERE ${where} ORDER BY p.id DESC LIMIT ${MOST}`, params);
    // A spreadsheet runs a cell that starts like a formula.
    const cell = (v: unknown) => {
      const s = String(v ?? '');
      const safe = typeof v === 'string' && /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
      return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
    };
    const head = ['payment', 'order', 'created_utc', 'status', 'currency', 'amount', 'collected', 'refunded', 'taken_back', 'channel', 'channel_reference', 'card_network', 'card_last4', 'country', 'description'];
    const lines = rows.map((p) => {
      const card = parse(p.card ?? null);
      const n = (x: number) => ({ toString: () => toDecimalString(x, p.currency) });
      return [p.id, p.order_id, new Date(p.created * 1000).toISOString(), p.status, p.currency, n(p.amount), n(p.amount_captured), n(p.amount_refunded), n(p.amount_returned), p.channel, p.reference, card?.network, card?.last4, p.country, p.description].map(cell).join(',');
    });
    return `\uFEFF${[head.join(','), ...lines].join('\r\n')}\r\n`;
  }

  async payments(mode: Mode, q: PaymentFilter & { before?: string }) {
    const { where, params } = this.#where(mode, q);
    const rows = await this.db.all(`SELECT p.*, (SELECT COUNT(DISTINCT a.channel) FROM attempts a WHERE a.payment_id = p.id) AS tried FROM payments p WHERE ${where} ORDER BY p.id DESC LIMIT 26`, params);
    return { object: 'list', data: rows.slice(0, 25).map((p) => ({ ...this.#payment(p), channels_tried: Number(p.tried) })), has_more: rows.length > 25 };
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
        const { amount, amount_captured, amount_refunded, status, channel, installments, reason, last_error, evidence, reference, collected, attempt } = d;
        return { id: e.id, at: Math.floor(madeAt(e.id) / 1000), type: e.type, actor: parse(e.actor), data: { amount, amount_captured, amount_refunded, status, channel, installments, reason, last_error, evidence, ...(e.type === 'attempt.approved_late' ? { reference, collected, attempt } : {}) } };
      }),
      ...calls.map((c) => ({ id: c.id, at: Number(c.at), type: 'channel.call', channel: c.channel, operation: c.operation, outcome: c.outcome, code: c.code, ms: c.ms })),
    ]
      .sort((a, b) => madeAt(a.id) - madeAt(b.id)) // a call gets its id when it is answered, just before what follows from it
      .map(({ id, ...e }) => e);
    const mover = p.processor ? this.service.registry.get(p.processor, mode) : undefined;
    return {
      ...this.#payment(p),
      disputed: await this.service.disputed(p),
      attempts: attempts.data,
      captures: captures.data,
      refunds: refunds.map((r) => this.service.view('refunds', r)),
      disputes: disputes.map((d) => this.service.view('disputes', d)),
      can: { capture: !!mover?.capture, capture_in_parts: !!mover?.multiCapture, void: !!mover?.void, release: !!mover?.release, refund: !!mover?.refund, answer: !!mover?.submitEvidence, accept: !!mover?.acceptDispute },
      timeline,
    };
  }

  async disputes(mode: Mode) {
    const live = Number(mode === 'live');
    const rows = await this.db.all("SELECT * FROM disputes WHERE livemode = ? ORDER BY CASE WHEN status = 'needs_response' THEN 0 WHEN status = 'under_review' THEN 1 ELSE 2 END, COALESCE(evidence_due_by, 9999999999), id DESC LIMIT 200", [live]);
    const log = await this.db.all("SELECT data, actor, type, created FROM events WHERE livemode = ? AND type IN ('dispute.evidence_saved', 'dispute.evidence_submitted', 'dispute.accepted') ORDER BY id DESC LIMIT 500", [live]);
    const since = now() - 30 * 86400;
    const [paid] = await this.db.all('SELECT COUNT(*) AS n FROM payments WHERE livemode = ? AND amount_captured > 0 AND created > ?', [live, since]);
    const [open] = await this.db.all('SELECT COUNT(*) AS n FROM disputes WHERE livemode = ? AND created > ?', [live, since]);
    return {
      object: 'list',
      data: rows.map((d) => {
        const ch = this.service.registry.get(d.processor, mode);
        return { ...this.service.view('disputes', d), can: { answer: !!ch?.submitEvidence, accept: !!ch?.acceptDispute }, defence: log.map((e) => ({ type: e.type, created: e.created, actor: parse(e.actor), data: parse(e.data) })).filter((e) => e.data.id === d.id).map(({ data, ...e }) => ({ ...e, evidence: data.evidence ?? null })) };
      }),
      last_30_days: { payments: Number(paid!.n), disputes: Number(open!.n) },
      has_more: false,
    };
  }

  /** How the period went: volume, approval, what switching channels saved, and how fast channels answer. */
  async overview(mode: Mode, days: number) {
    const live = Number(mode === 'live');
    const since = now() - days * 86400;
    const [volume, daily, attempts, calls, disputes, due, stuck, late] = await Promise.all([
      this.db.all('SELECT currency, COUNT(*) AS n, SUM(amount_captured) AS captured, SUM(amount_refunded) AS refunded FROM payments WHERE livemode = ? AND amount_captured > 0 AND created > ? GROUP BY currency ORDER BY n DESC', [live, since]),
      // Counted like the approval rate: only payments a channel or bank has decided. Someone who never paid was not refused.
      this.db.all(
        `SELECT day, SUM(won) AS approved, COUNT(*) AS total FROM (
           SELECT p.created - p.created % 86400 AS day, MAX(CASE WHEN a.status = 'approved' THEN 1 ELSE 0 END) AS won
           FROM payments p JOIN attempts a ON a.payment_id = p.id WHERE p.livemode = ? AND p.created > ? AND a.status NOT IN ('open', 'abandoned') GROUP BY p.id, p.created
         ) d GROUP BY day ORDER BY day`,
        [live, since],
      ),
      this.db.all('SELECT payment_id, number, channel, status, code, message FROM attempts WHERE livemode = ? AND created > ? ORDER BY payment_id DESC, number LIMIT ?', [live, since, MOST]),
      this.db.all("SELECT channel, operation, outcome, ms FROM channel_calls WHERE livemode = ? AND at > ? AND operation IN ('pay', 'capture', 'refund') ORDER BY at DESC LIMIT ?", [live, since * 1000, MOST]),
      this.db.all('SELECT status, COUNT(*) AS n FROM disputes WHERE livemode = ? AND created > ? GROUP BY status', [live, since]),
      this.db.all("SELECT COUNT(*) AS n, MIN(evidence_due_by) AS first FROM disputes WHERE livemode = ? AND status = 'needs_response'", [live]),
      this.db.all("SELECT COUNT(*) AS n FROM payments WHERE livemode = ? AND status = 'processing' AND updated < ?", [live, now() - 3600]),
      this.db.all("SELECT COUNT(*) AS n FROM attempts WHERE livemode = ? AND code = 'late_approval' AND updated > ?", [live, now() - 7 * 86400]),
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
      cut_off: attempts.length === MOST || calls.length === MOST,
    };
  }
}
