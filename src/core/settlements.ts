import { createHash } from 'node:crypto';
import type { Mode } from '../channels/types.ts';
import type { Db, Row, Stmt } from '../db.ts';
import { timedId } from './ids.ts';
import { ApiError, invalid } from '../errors.ts';
import { exponent } from '../money.ts';

/**
 * Settlement files: what a channel says it paid out, compared with what we know was collected.
 * Amounts are signed from the merchant's side: a refund, a chargeback or a fee taken is negative.
 */
export type Kind = 'payment' | 'refund' | 'dispute' | 'fee' | 'payout' | 'other';
interface Line {
  kind: Kind;
  references: string[];
  currency: string;
  gross: number;
  fee: number;
  net: number;
  net_currency: string;
  date: number | null;
}
type Cells = Record<string, string>;
interface Format {
  id: string;
  name: string;
  channel?: string;
  /** The file is in this format if it has all these columns. */
  needs: string[];
  read(c: Cells): Line | null;
}

export const MAPPED = ['reference', 'type', 'currency', 'gross', 'fee', 'net', 'date'] as const;
export type Mapping = Partial<Record<(typeof MAPPED)[number], string>>;

/** "Gross Credit (GC)" and "gross_credit_gc" are the same column. */
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

function parseCsv(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') (cell += '"'), i++;
      else quoted = false;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === delimiter) row.push(cell), (cell = '');
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      if (row.some((x) => x !== '')) rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x !== '')) rows.push(row);
  return rows;
}

/**
 * "1,234.50", "1.234,50", "(12.00)", "-3" in major units -> minor units. `exact`: what a customer paid. It has no
 * fractions of a cent, so an amount that does is misread or damaged, and rounding would hide that. Fees may have them.
 */
export function money(v: string | undefined, currency: string, exact = false): number {
  let s = (v ?? '').trim().replace(/[^\d.,()+-]/g, '');
  if (!s) return 0;
  const negative = /^\(.*\)$/.test(s) || s.startsWith('-') || s.endsWith('-');
  s = s.replace(/[()+-]/g, '');
  const comma = s.lastIndexOf(',');
  const dot = s.lastIndexOf('.');
  // The last separator is the decimal one, unless exactly three digits follow a lone comma.
  const decimalComma = comma > dot && !(dot < 0 && /,\d{3}$/.test(s) && exponent(currency) !== 3);
  s = decimalComma ? s.replaceAll('.', '').replace(',', '.') : s.replaceAll(',', '');
  const [whole, part = '', extra] = s.split('.');
  const digits = exponent(currency);
  if (extra !== undefined || !/^\d+$/.test(whole || '0') || !/^\d*$/.test(part)) throw new Error(`"${v}" is not an amount`);
  if (exact && /[1-9]/.test(part.slice(digits))) throw new Error(`"${v}" is not an exact amount in ${currency}, which has ${digits || 'no'} decimals${part.length === 3 ? '. If it means thousands, write it without the separator' : ''}`);
  const n = Number(whole || '0') * 10 ** digits + Math.round(Number(`0.${part || 0}`) * 10 ** digits);
  return negative ? -n : n;
}
const code = (v: string | undefined) => {
  const c = (v ?? '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(c)) throw new Error(`"${v ?? ''}" is not a currency`);
  return c;
};
function date(v: string | undefined): number | null {
  if (!v) return null;
  const s = v.trim();
  if (/^\d{10}$/.test(s)) return Number(s);
  // 03/04/2026 is April in Paris and March in New York. Only a day after the 12th tells them apart; never guess.
  const [, a, b, y, rest] = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(.*)$/.exec(s) ?? [];
  if (y) return a !== b && Number(a) <= 12 && Number(b) <= 12 ? null : date(`${y}-${(Number(a) > 12 ? b! : a!).padStart(2, '0')}-${(Number(a) > 12 ? a! : b!).padStart(2, '0')}${rest}`);
  const t = Date.parse(/^\d{4}[-/]\d\d[-/]\d\d[ T]\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(s) ? `${s.replaceAll('/', '-').replace(' ', 'T')}Z` : /^\d{4}-\d\d-\d\d$|(Z|[A-Z]{3,}|:\d\d.*[+-]\d\d:?\d\d)$/.test(s) ? s.replace(/ ([+-]\d{4})$/, '$1') : `${s} UTC`); // never the server's own time zone
  return Number.isNaN(t) ? null : Math.floor(t / 1000);
}
const some = (...v: (string | undefined)[]) => v.filter((x): x is string => Boolean(x?.trim())).map((x) => x.trim());
function kindOf(type: string): Kind {
  const t = type.toLowerCase();
  if (/charge ?back|dispute|retrieval/.test(t)) return 'dispute';
  if (/refund|return|reversal/.test(t)) return 'refund';
  if (/payout|transfer|withdraw|disburse/.test(t)) return 'payout';
  if (/fee|commission|cost|tax/.test(t)) return 'fee';
  if (/pay|sale|capture|charge|settle|purchase|order/.test(t) || !t) return 'payment';
  return 'other';
}

export const FORMATS: Format[] = [
  {
    id: 'stripe',
    name: 'Stripe: itemized payout reconciliation or balance change',
    channel: 'stripe',
    needs: ['balance_transaction_id', 'reporting_category', 'currency', 'gross', 'fee', 'net'],
    read(c) {
      const own = code(c.currency);
      const kinds: Record<string, Kind> = { charge: 'payment', payment: 'payment', refund: 'refund', refund_failure: 'refund', partial_capture_reversal: 'refund', dispute: 'dispute', dispute_reversal: 'dispute', fee: 'fee', payout: 'payout' };
      // Stripe converts to the payout currency; compare in the currency the customer paid.
      const paid = c.customer_facing_currency && c.customer_facing_amount ? { currency: code(c.customer_facing_currency), gross: money(c.customer_facing_amount, code(c.customer_facing_currency)) } : { currency: own, gross: money(c.gross, own) };
      return { kind: kinds[c.reporting_category!] ?? 'other', references: some(c.payment_intent_id, c.payment_metadata_hover_payment, c.source_id), ...paid, fee: -money(c.fee, own), net: money(c.net, own), net_currency: own, date: date(c.created_utc ?? c.created ?? c.available_on) };
    },
  },
  {
    id: 'adyen',
    name: 'Adyen: settlement details report',
    channel: 'adyen',
    needs: ['psp_reference', 'merchant_reference', 'type', 'gross_currency', 'gross_debit_gc', 'gross_credit_gc', 'net_currency', 'net_debit_nc', 'net_credit_nc'],
    read(c) {
      const t = c.type!;
      const kind: Kind = /^Settled/.test(t) ? 'payment' : /^Refunded/.test(t) ? 'refund' : /Chargeback/.test(t) ? 'dispute' : /Payout|Transfer/.test(t) ? 'payout' : /Fee|Cost|Deduction|Commission/.test(t) ? 'fee' : 'other';
      const net_currency = code(c.net_currency || c.gross_currency);
      const currency = code(c.gross_currency || c.net_currency);
      const fee = [c.commission_nc, c.markup_nc, c.scheme_fees_nc, c.interchange_nc].reduce((n, x) => n + money(x, net_currency), 0);
      return { kind, references: some(c.psp_reference, c.merchant_reference), currency, gross: money(c.gross_credit_gc, currency) - money(c.gross_debit_gc, currency), fee: -fee, net: money(c.net_credit_nc, net_currency) - money(c.net_debit_nc, net_currency), net_currency, date: date(c.booking_date ?? c.creation_date) };
    },
  },
  {
    id: 'paypal',
    name: 'PayPal: settlement report (STL)',
    channel: 'paypal',
    needs: ['transaction_id', 'transaction_event_code', 'transaction_debit_or_credit', 'gross_transaction_amount', 'gross_transaction_currency'],
    read(c) {
      const t = c.transaction_event_code!;
      const kind: Kind = /^T00/.test(t) ? 'payment' : /^T11(06|07)/.test(t) ? 'refund' : /^T(11|12)/.test(t) ? 'dispute' : /^T04/.test(t) ? 'payout' : /^T01/.test(t) ? 'fee' : 'other';
      const currency = code(c.gross_transaction_currency);
      // Whole numbers with two decimals implied, for yen too.
      const amount = (v: string | undefined, side: string | undefined) => (Number(v || 0) / 100) * 10 ** exponent(currency) * (side === 'DR' ? -1 : 1);
      const gross = Math.round(amount(c.gross_transaction_amount, c.transaction_debit_or_credit));
      const fee = Math.round(amount(c.fee_amount, c.fee_debit_or_credit));
      if (!Number.isFinite(gross) || !Number.isFinite(fee)) throw new Error('the amount is not a number');
      return { kind, references: some(c.transaction_id, c.custom_field, c.invoice_id, kind === 'payment' ? undefined : c.paypal_reference_id), currency, gross, fee, net: gross + fee, net_currency: currency, date: date(c.transaction_completion_date) };
    },
  },
];

/** Any other file, once someone has said which column is which. */
function mapped(m: Mapping): Format {
  const col = (c: Cells, k: keyof Mapping) => (m[k] ? c[norm(m[k])] : undefined);
  return {
    id: 'mapped',
    name: 'Own column choice',
    needs: Object.values(m).map(norm),
    read(c) {
      const currency = code(col(c, 'currency'));
      const kind = kindOf(col(c, 'type') ?? '');
      const sign = kind === 'refund' || kind === 'dispute' ? -1 : 1;
      let gross = money(col(c, 'gross'), currency, true);
      if (sign < 0) gross = -Math.abs(gross);
      const fee = -Math.abs(money(col(c, 'fee'), currency));
      return { kind, references: some(col(c, 'reference')), currency, gross, fee, net: m.net ? money(col(c, 'net'), currency) : gross + fee, net_currency: currency, date: date(col(c, 'date')) };
    },
  };
}
const GUESS: Record<(typeof MAPPED)[number], RegExp> = { reference: /reference|payment_id|order_id|transaction_id|^id$/, type: /type|category|event/, currency: /currency/, gross: /gross|^amount|_amount$/, fee: /fee|commission/, net: /net/, date: /date|created|time/ };

export function readFile(text: string, mapping?: Mapping): { format: Format | null; columns: string[]; guess: Mapping; lines: Line[]; problems: { row: number; message: string }[] } {
  const clean = text.replace(/^\uFEFF/, '');
  const head = clean.slice(0, 5000);
  const delimiter = [',', ';', '\t', '|'].sort((a, b) => head.split(b).length - head.split(a).length)[0]!;
  const rows = parseCsv(clean, delimiter);
  const formats = mapping ? [mapped(mapping)] : FORMATS;
  // Some files start with a few lines about themselves, so look for the header.
  for (const [i, row] of rows.slice(0, 20).entries()) {
    const columns = row.map(norm);
    const format = formats.find((f) => f.needs.every((n) => columns.includes(n)));
    if (!format) continue;
    const lines: Line[] = [];
    const problems: { row: number; message: string }[] = [];
    for (const [n, cells] of rows.slice(i + 1).entries()) {
      // PayPal marks what each row is; only SB rows are transactions.
      if (/^(RH|FH|SH|CH|SF|SC|RF|RC|FF)$/.test(cells[0]!) || cells.length < columns.length / 2) continue;
      try {
        const line = format.read(Object.fromEntries(columns.map((c, k) => [c, (cells[k] ?? '').trim()])));
        if (line) lines.push(line);
      } catch (e: any) {
        problems.push({ row: i + n + 2, message: e.message });
      }
    }
    return { format, columns: row, guess: {}, lines, problems };
  }
  const columns = [...rows].slice(0, 20).sort((a, b) => b.filter(Boolean).length - a.filter(Boolean).length)[0] ?? [];
  const guess = Object.fromEntries(MAPPED.map((k) => [k, columns.find((c) => GUESS[k].test(norm(c)))]).filter(([, v]) => v)) as Mapping;
  return { format: null, columns, guess, lines: [], problems: [] };
}

const now = () => Math.floor(Date.now() / 1000);
const LISTED = 500;

export class Settlements {
  db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  /** Find the payment each line is about: by the channel's id, by ours, or through one of our refunds. */
  async #match(lines: Line[], channel: string, live: number): Promise<(string | null)[]> {
    const ours = (r: string) => r.replace(/^(pay_[0-9a-f]+):\d+$/, '$1');
    const all = [...new Set(lines.flatMap((l) => l.references.map(ours)))];
    const found = new Map<string, string>();
    for (let i = 0; i < all.length; i += 200) {
      const some = all.slice(i, i + 200);
      const marks = some.map(() => '?').join(', ');
      const payments = await this.db.all(`SELECT id, reference FROM payments WHERE livemode = ? AND ((processor = ? AND reference IN (${marks})) OR id IN (${marks}))`, [live, channel, ...some, ...some]);
      for (const p of payments) found.set(p.id, p.id).set(p.reference, p.id);
      const refunds = await this.db.all(`SELECT id, reference, payment_id FROM refunds WHERE livemode = ? AND ((processor = ? AND reference IN (${marks})) OR id IN (${marks}))`, [live, channel, ...some, ...some]);
      for (const r of refunds) found.set(r.id, r.payment_id).set(r.reference, r.payment_id);
    }
    return lines.map((l) => l.references.map((r) => found.get(ours(r))).find(Boolean) ?? null);
  }

  async add(mode: Mode, b: { channel: string; name: string; content: string; mapping?: Mapping; dryRun: boolean }) {
    const file = readFile(b.content, b.mapping);
    const { format, lines, problems } = file;
    if (!format) return { object: 'settlement_preview', format: null, columns: file.columns, guess: file.guess, lines: 0, problems: [], sample: [] };
    if (!b.mapping && format.channel !== b.channel) throw invalid(`This looks like a file from ${format.name.split(':')[0]}, not from the channel you chose`, 'channel');
    if (!lines.length) throw invalid(problems[0] ? `No line could be read. Row ${problems[0].row}: ${problems[0].message}` : 'The file has no lines after its header', 'content');
    if (b.dryRun) return { object: 'settlement_preview', format: { id: format.id, name: format.name }, columns: file.columns, guess: {}, lines: lines.length, problems: problems.slice(0, 20), sample: lines.slice(0, 5) };
    // Leaving lines out would make every total wrong without anyone noticing.
    if (problems.length) throw invalid(`${problems.length} of ${problems.length + lines.length} rows cannot be read. Row ${problems[0]!.row}: ${problems[0]!.message}`, 'content');

    const live = Number(mode === 'live');
    const payments = await this.#match(lines, b.channel, live);
    const dates = lines.map((l) => l.date).filter((d) => d !== null);
    const s: Row = { id: timedId('stl'), livemode: live, channel: b.channel, name: b.name, format: format.id, hash: createHash('sha256').update(b.content).digest('hex'), lines: lines.length, first_date: dates.length ? dates.reduce((x, y) => Math.min(x, y)) : null, last_date: dates.length ? dates.reduce((x, y) => Math.max(x, y)) : null, created: now() };
    const cols = Object.keys(s);
    const stmts: Stmt[] = [{ sql: `INSERT INTO settlements (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) ON CONFLICT DO NOTHING`, params: Object.values(s), expect: 1 }];
    for (let i = 0; i < lines.length; i += 200) {
      const part = lines.slice(i, i + 200);
      stmts.push({
        sql: `INSERT INTO settlement_lines (settlement_id, number, kind, reference, payment_id, currency, gross, fee, net, net_currency, date) VALUES ${part.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
        params: part.flatMap((l, k) => [s.id, i + k + 1, l.kind, l.references[0]?.slice(0, 200) ?? null, payments[i + k], l.currency, l.gross, l.fee, l.net, l.net_currency, l.date]),
      });
    }
    if ((await this.db.batch(stmts)) !== -1) throw new ApiError(409, 'already_imported', 'This file has been imported before');
    return this.get(mode, s.id);
  }

  async remove(mode: Mode, id: string) {
    const s = await this.#find(mode, id);
    await this.db.batch([{ sql: 'DELETE FROM settlement_lines WHERE settlement_id = ?', params: [id] }, { sql: 'DELETE FROM settlements WHERE id = ?', params: [id] }]);
    return s;
  }
  async #find(mode: Mode, id: string): Promise<Row> {
    const [s] = await this.db.all('SELECT * FROM settlements WHERE id = ? AND livemode = ?', [id, mode === 'live']);
    if (!s) throw new ApiError(404, 'not_found', `No such settlement: ${id}`);
    return s;
  }
  async list(mode: Mode, q: { limit: number; after?: string }) {
    const rows = await this.db.all(`SELECT id FROM settlements WHERE livemode = ? ${q.after ? 'AND id < ?' : ''} ORDER BY id DESC LIMIT ?`, [mode === 'live', ...(q.after ? [q.after] : []), q.limit + 1]);
    const data = [];
    for (const r of rows.slice(0, q.limit)) {
      const { differences, ...rest } = await this.get(mode, r.id);
      data.push(rest);
    }
    return { object: 'list', data, has_more: rows.length > q.limit };
  }

  /**
   * One file against our records. A payment may be spread over several files (parts captured on
   * different days), so what counts is the sum over all files of the channel.
   */
  async get(mode: Mode, id: string) {
    const s = await this.#find(mode, id);
    const live = Number(mode === 'live');
    const totals = await this.db.all('SELECT kind, currency, net_currency, COUNT(*) AS lines, SUM(gross) AS gross, SUM(fee) AS fee, SUM(net) AS net FROM settlement_lines WHERE settlement_id = ? GROUP BY kind, currency, net_currency ORDER BY net_currency, kind', [id]);
    const compared = await this.db.all(
      `SELECT p.id, p.reference, p.currency, p.amount_captured, p.amount_refunded,
         SUM(CASE WHEN l.kind = 'payment' THEN l.gross ELSE 0 END) AS paid, SUM(CASE WHEN l.kind = 'refund' THEN l.gross ELSE 0 END) AS refunded,
         MIN(CASE WHEN l.kind IN ('payment', 'refund') THEN l.currency END) AS line_currency
       FROM payments p JOIN settlement_lines l ON l.payment_id = p.id
       WHERE p.id IN (SELECT payment_id FROM settlement_lines WHERE settlement_id = ? AND payment_id IS NOT NULL) GROUP BY p.id, p.reference, p.currency, p.amount_captured, p.amount_refunded`,
      [id],
    );
    const differences: Record<string, unknown>[] = [];
    let matched = 0;
    for (const p of compared) {
      const [paid, refunded] = [Number(p.paid), -Number(p.refunded)];
      const base = { payment: p.id, reference: p.reference, currency: p.currency };
      if (p.line_currency && p.line_currency !== p.currency) differences.push({ ...base, kind: 'other_currency', expected: p.currency, found: p.line_currency });
      else if (paid !== 0 && paid !== p.amount_captured) differences.push({ ...base, kind: 'payment_amount', expected: p.amount_captured, found: paid });
      // Refunds often settle in a later file, so only more than we know of is a difference.
      else if (refunded > p.amount_refunded) differences.push({ ...base, kind: 'refund_amount', expected: p.amount_refunded, found: refunded });
      else matched++;
    }
    // Enough of each to look at. How many there are is counted, so that the total is true however long the list.
    const some = async (what: string, from: string, order: string, params: unknown[]) => {
      const rows = await this.db.all(`SELECT ${what} ${from} ORDER BY ${order} LIMIT ${LISTED}`, params);
      return { rows, all: rows.length < LISTED ? rows.length : Number((await this.db.all(`SELECT COUNT(*) AS n ${from}`, params))[0]!.n) };
    };
    const { rows: unknown, all: strangers } = await some('number, kind, reference, currency, gross', "FROM settlement_lines WHERE settlement_id = ? AND payment_id IS NULL AND kind IN ('payment', 'refund', 'dispute')", 'number', [id]);
    for (const l of unknown) differences.push({ payment: null, reference: l.reference, currency: l.currency, kind: 'unknown', line: l.number, line_kind: l.kind, found: l.gross });
    // Payments from the days this file covers that no file mentions.
    const { rows: missing, all: unpaid } = s.first_date === null ? { rows: [], all: 0 } : await some('p.id, p.reference, p.currency, p.amount_captured',
      `FROM payments p WHERE p.livemode = ? AND p.processor = ? AND p.amount_captured > 0 AND p.created >= ? AND p.created <= ?
         AND NOT EXISTS (SELECT 1 FROM settlement_lines l WHERE l.payment_id = p.id AND l.kind = 'payment')`, 'p.created',
      [live, s.channel, s.first_date, s.last_date],
    );
    for (const p of missing) differences.push({ payment: p.id, reference: p.reference, currency: p.currency, kind: 'missing', expected: p.amount_captured });
    const [undated] = await this.db.all("SELECT COUNT(*) AS n FROM settlement_lines WHERE settlement_id = ? AND kind = 'payment' AND date IS NULL", [id]);
    const sums = totals.map((t) => ({ kind: t.kind, currency: t.currency, net_currency: t.net_currency, lines: Number(t.lines), gross: Number(t.gross), fee: Number(t.fee), net: Number(t.net) }));
    return { id: s.id, object: 'settlement', livemode: Boolean(s.livemode), channel: s.channel, name: s.name, format: s.format, lines: s.lines, first_date: s.first_date, last_date: s.last_date, created: s.created, matched, undated: Number(undated!.n), different: differences.length - unknown.length - missing.length + strangers + unpaid, totals: sums, differences };
  }
}
