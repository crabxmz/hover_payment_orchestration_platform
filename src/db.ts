import { DatabaseSync } from 'node:sqlite';

export type Row = Record<string, any>;
export interface Stmt {
  sql: string;
  params: unknown[];
  /** Roll the whole batch back unless exactly this many rows change. */
  expect?: number;
}

/** The whole database surface. Two implementations: SQLite for testing, Postgres for production. */
export interface Db {
  kind: 'sqlite' | 'postgres';
  all(sql: string, params?: unknown[]): Promise<Row[]>;
  run(sql: string, params?: unknown[]): Promise<number>;
  /** Run statements atomically. Returns -1 on commit, or the index of the statement whose `expect` failed. */
  batch(stmts: Stmt[]): Promise<number>;
  close(): Promise<void>;
}

// Written in the subset of SQL both engines share. BIGINT everywhere: a 32-bit
// column overflows at 21 million in currencies such as VND or IDR.
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY,
    version BIGINT NOT NULL,
    livemode BIGINT NOT NULL,
    amount BIGINT NOT NULL,
    amount_captured BIGINT NOT NULL,
    amount_refunded BIGINT NOT NULL,
    currency TEXT NOT NULL,
    status TEXT NOT NULL,
    capture_method TEXT NOT NULL,
    channel TEXT,
    processor TEXT,
    reference TEXT,
    attempt BIGINT NOT NULL,
    pending_op TEXT,
    op_started BIGINT,
    op_error TEXT,
    channels TEXT,
    description TEXT,
    country TEXT,
    customer TEXT,
    metadata TEXT NOT NULL,
    routing_data TEXT,
    max_installments BIGINT,
    installments BIGINT,
    card TEXT,
    recurring TEXT,
    recurring_token TEXT,
    subscription_id TEXT,
    three_d_secure TEXT,
    refund_pending BIGINT NOT NULL DEFAULT 0,
    installment_quote TEXT,
    installment_plan TEXT,
    reopen BIGINT NOT NULL DEFAULT 0,
    amount_returned BIGINT NOT NULL DEFAULT 0,
    order_id TEXT,
    expires_at BIGINT,
    next_check BIGINT,
    return_url TEXT,
    client_secret TEXT NOT NULL,
    next_action TEXT,
    last_error TEXT,
    created BIGINT NOT NULL,
    updated BIGINT NOT NULL,
    CHECK (amount_captured >= 0 AND amount_refunded >= 0)
  )`,
  `CREATE INDEX IF NOT EXISTS payments_reference ON payments (processor, reference)`,
  `CREATE INDEX IF NOT EXISTS payments_created ON payments (livemode, created, id)`,
  `CREATE TABLE IF NOT EXISTS refunds (
    id TEXT PRIMARY KEY,
    payment_id TEXT NOT NULL REFERENCES payments (id),
    livemode BIGINT NOT NULL,
    amount BIGINT NOT NULL,
    currency TEXT NOT NULL,
    status TEXT NOT NULL,
    reason TEXT,
    processor TEXT NOT NULL,
    reference TEXT,
    last_error TEXT,
    settled BIGINT,
    next_check BIGINT,
    created BIGINT NOT NULL,
    updated BIGINT NOT NULL,
    UNIQUE (processor, reference)
  )`,
  `CREATE INDEX IF NOT EXISTS refunds_payment ON refunds (payment_id)`,
  `CREATE INDEX IF NOT EXISTS refunds_created ON refunds (livemode, created, id)`,
  `CREATE TABLE IF NOT EXISTS disputes (
    id TEXT PRIMARY KEY,
    payment_id TEXT NOT NULL REFERENCES payments (id),
    livemode BIGINT NOT NULL,
    amount BIGINT NOT NULL,
    currency TEXT NOT NULL,
    status TEXT NOT NULL,
    reason TEXT,
    processor TEXT NOT NULL,
    reference TEXT NOT NULL,
    evidence_due_by BIGINT,
    created BIGINT NOT NULL,
    updated BIGINT NOT NULL,
    UNIQUE (processor, reference)
  )`,
  `CREATE INDEX IF NOT EXISTS disputes_created ON disputes (livemode, created, id)`,
  `CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    livemode BIGINT NOT NULL,
    type TEXT NOT NULL,
    data TEXT NOT NULL,
    actor TEXT,
    payment_id TEXT,
    created BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS events_created ON events (livemode, created, id)`,
  // Every try to pay, also the failed ones. Routing learns from these. `trouble`: when the channel left us without an answer.
  `CREATE TABLE IF NOT EXISTS attempts (
    id TEXT PRIMARY KEY,
    payment_id TEXT NOT NULL REFERENCES payments (id),
    number BIGINT NOT NULL,
    livemode BIGINT NOT NULL,
    channel TEXT NOT NULL,
    currency TEXT NOT NULL,
    country TEXT,
    amount BIGINT NOT NULL,
    rule TEXT,
    status TEXT NOT NULL,
    code TEXT,
    message TEXT,
    reference TEXT,
    trouble BIGINT,
    created BIGINT NOT NULL,
    updated BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS attempts_payment ON attempts (payment_id)`,
  `CREATE INDEX IF NOT EXISTS attempts_updated ON attempts (livemode, updated)`,
  // Money collected, one row per capture. A direct charge has one.
  `CREATE TABLE IF NOT EXISTS captures (
    id TEXT PRIMARY KEY,
    payment_id TEXT NOT NULL REFERENCES payments (id),
    amount BIGINT NOT NULL,
    created BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS captures_payment ON captures (payment_id)`,
  // Money the bank took back from the merchant: lost chargebacks and other returns. One row each.
  `CREATE TABLE IF NOT EXISTS fund_returns (
    id TEXT PRIMARY KEY,
    payment_id TEXT NOT NULL REFERENCES payments (id),
    livemode BIGINT NOT NULL,
    amount BIGINT NOT NULL,
    currency TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL,
    processor TEXT NOT NULL,
    reference TEXT NOT NULL,
    created BIGINT NOT NULL,
    UNIQUE (processor, reference)
  )`,
  `CREATE INDEX IF NOT EXISTS fund_returns_payment ON fund_returns (payment_id)`,
  // Every request to a channel about a payment: what for, how long it took, how it ended. Kept for 90 days. `at` in milliseconds.
  `CREATE TABLE IF NOT EXISTS channel_calls (
    id TEXT PRIMARY KEY,
    payment_id TEXT NOT NULL,
    livemode BIGINT NOT NULL,
    channel TEXT NOT NULL,
    operation TEXT NOT NULL,
    outcome TEXT NOT NULL,
    code TEXT,
    ms BIGINT NOT NULL,
    at BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS channel_calls_payment ON channel_calls (payment_id)`,
  `CREATE INDEX IF NOT EXISTS channel_calls_at ON channel_calls (livemode, at)`,
  // What channels say they paid out. Amounts in minor units, seen from the merchant: refunds and fees taken are negative.
  `CREATE TABLE IF NOT EXISTS settlements (
    id TEXT PRIMARY KEY,
    livemode BIGINT NOT NULL,
    channel TEXT NOT NULL,
    name TEXT NOT NULL,
    format TEXT NOT NULL,
    hash TEXT NOT NULL,
    lines BIGINT NOT NULL,
    first_date BIGINT,
    last_date BIGINT,
    created BIGINT NOT NULL,
    UNIQUE (livemode, channel, hash)
  )`,
  `CREATE TABLE IF NOT EXISTS settlement_lines (
    settlement_id TEXT NOT NULL REFERENCES settlements (id),
    number BIGINT NOT NULL,
    kind TEXT NOT NULL,
    reference TEXT,
    payment_id TEXT,
    currency TEXT NOT NULL,
    gross BIGINT NOT NULL,
    fee BIGINT NOT NULL,
    net BIGINT NOT NULL,
    net_currency TEXT NOT NULL,
    date BIGINT,
    PRIMARY KEY (settlement_id, number)
  )`,
  `CREATE INDEX IF NOT EXISTS settlement_lines_payment ON settlement_lines (payment_id)`,
  // `events`: "*", or ",type,type,".  `due`: when to look at a subscription next. `token` is the channel's, never a card number.
  `CREATE TABLE IF NOT EXISTS webhook_endpoints (
    id TEXT PRIMARY KEY,
    livemode BIGINT NOT NULL,
    url TEXT NOT NULL,
    description TEXT,
    events TEXT NOT NULL,
    secret TEXT NOT NULL,
    old_secret TEXT,
    old_until BIGINT,
    active BIGINT NOT NULL,
    created BIGINT NOT NULL,
    updated BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id TEXT PRIMARY KEY,
    endpoint_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    livemode BIGINT NOT NULL,
    status TEXT NOT NULL,
    tries BIGINT NOT NULL,
    next_try BIGINT NOT NULL,
    http_status BIGINT,
    error TEXT,
    ms BIGINT,
    created BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS webhook_deliveries_due ON webhook_deliveries (status, next_try)`,
  `CREATE INDEX IF NOT EXISTS webhook_deliveries_endpoint ON webhook_deliveries (endpoint_id, id)`,
  `CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY,
    version BIGINT NOT NULL,
    livemode BIGINT NOT NULL,
    status TEXT NOT NULL,
    amount BIGINT NOT NULL,
    currency TEXT NOT NULL,
    unit TEXT NOT NULL,
    unit_count BIGINT NOT NULL,
    max_charges BIGINT,
    charges BIGINT NOT NULL,
    anchor BIGINT,
    period BIGINT NOT NULL,
    next_charge BIGINT,
    due BIGINT,
    tries BIGINT NOT NULL,
    attempt BIGINT NOT NULL,
    open_payment TEXT,
    latest_payment TEXT,
    channels TEXT,
    channel TEXT,
    token TEXT,
    own_token BIGINT NOT NULL,
    cancel_at_end BIGINT NOT NULL,
    cancel_reason TEXT,
    last_error TEXT,
    description TEXT,
    country TEXT,
    customer TEXT,
    metadata TEXT NOT NULL,
    return_url TEXT,
    created BIGINT NOT NULL,
    updated BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS subscriptions_due ON subscriptions (due)`,
  `CREATE INDEX IF NOT EXISTS subscriptions_open ON subscriptions (open_payment)`,
  `CREATE TABLE IF NOT EXISTS settings (
    id TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated BIGINT NOT NULL
  )`,
  // People who may use the dashboard. `password`, `invite` and session ids are stored as hashes.
  `CREATE TABLE IF NOT EXISTS staff (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    live BIGINT NOT NULL,
    active BIGINT NOT NULL,
    password TEXT,
    invite TEXT UNIQUE,
    invite_until BIGINT,
    last_sign_in BIGINT,
    money BIGINT NOT NULL DEFAULT 0,
    created BIGINT NOT NULL,
    updated BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    staff_id TEXT NOT NULL REFERENCES staff (id),
    until BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sign_in_tries (
    id TEXT PRIMARY KEY,
    tries BIGINT NOT NULL,
    since BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS idempotency_keys (
    id TEXT PRIMARY KEY,
    hash TEXT NOT NULL,
    status BIGINT,
    response TEXT,
    created BIGINT NOT NULL
  )`,
];

const LATER = [
  ['payments', 'routing_data'],
  ['payments', 'max_installments', 'BIGINT'],
  ['payments', 'installments', 'BIGINT'],
  ['payments', 'card'],
  ['payments', 'recurring'],
  ['payments', 'recurring_token'],
  ['payments', 'subscription_id'],
  ['payments', 'three_d_secure'],
  ['payments', 'reopen', 'BIGINT NOT NULL DEFAULT 0'],
  ['payments', 'amount_returned', 'BIGINT NOT NULL DEFAULT 0'],
  ['payments', 'order_id'],
  ['payments', 'expires_at', 'BIGINT'],
  ['payments', 'next_check', 'BIGINT'],
  ['payments', 'refund_pending', 'BIGINT NOT NULL DEFAULT 0'],
  ['payments', 'installment_quote'],
  ['payments', 'installment_plan'],
  ['payments', 'op_error'],
  ['refunds', 'settled', 'BIGINT'],
  ['refunds', 'next_check', 'BIGINT'],
  ['attempts', 'reference'],
  ['attempts', 'trouble', 'BIGINT'],
  ['events', 'actor'],
  ['events', 'payment_id'],
  ['staff', 'money', 'BIGINT NOT NULL DEFAULT 0'],
];

export async function openDb(url: string): Promise<Db> {
  const db = /^postgres(ql)?:/.test(url) ? await postgres(url) : sqlite(url.replace(/^sqlite:/, ''));
  for (const sql of SCHEMA) await db.run(sql);
  // Columns that came later. Only Postgres knows ADD COLUMN IF NOT EXISTS, and only there can two servers start at once.
  let returnsAreNew = false;
  let pendingIsNew = false;
  for (const [table, column, type = 'TEXT'] of LATER) {
    const has = await db.all(`SELECT ${column} FROM ${table} LIMIT 1`).then(() => true, () => false);
    if (!has && column === 'amount_returned') returnsAreNew = true;
    if (!has && column === 'refund_pending') pendingIsNew = true;
    if (!has) await db.run(`ALTER TABLE ${table} ADD COLUMN ${db.kind === 'postgres' ? 'IF NOT EXISTS ' : ''}${column} ${type}`);
  }
  // `amount_refunded` holds what is reserved for refunds; this is the part no channel has confirmed yet.
  if (pendingIsNew) await db.run("UPDATE payments SET refund_pending = (SELECT COALESCE(SUM(r.amount), 0) FROM refunds r WHERE r.payment_id = payments.id AND r.status = 'pending') WHERE amount_refunded > 0");
  // Chargebacks lost before we kept count.
  if (returnsAreNew)
    await db.batch([
      { sql: `INSERT INTO fund_returns SELECT REPLACE(d.id, 'dp_', 'ret_'), d.payment_id, d.livemode, CASE WHEN d.currency = p.currency AND d.amount < p.amount_captured THEN d.amount ELSE p.amount_captured END, p.currency, 'chargeback', 'taken', d.processor, d.reference, d.updated
              FROM disputes d JOIN payments p ON p.id = d.payment_id WHERE d.status = 'lost' ON CONFLICT DO NOTHING`, params: [] },
      { sql: "UPDATE payments SET amount_returned = (SELECT COALESCE(SUM(r.amount), 0) FROM fund_returns r WHERE r.payment_id = payments.id AND r.status = 'taken')", params: [] },
    ]);
  await db.run('CREATE INDEX IF NOT EXISTS events_payment ON events (payment_id)');
  await db.run('CREATE INDEX IF NOT EXISTS payments_order ON payments (order_id)');
  await db.run('CREATE INDEX IF NOT EXISTS payments_status ON payments (status, updated)');
  await db.run('CREATE INDEX IF NOT EXISTS refunds_status ON refunds (status, updated)');
  await db.run('CREATE INDEX IF NOT EXISTS attempts_reference ON attempts (reference)');
  await db.run('CREATE INDEX IF NOT EXISTS idempotency_created ON idempotency_keys (created)');
  await db.run('CREATE INDEX IF NOT EXISTS disputes_payment ON disputes (payment_id)');
  await db.run('CREATE INDEX IF NOT EXISTS payments_subscription ON payments (subscription_id)');
  return db;
}

function sqlite(path: string): Db {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON');
  const clean = (params: unknown[]) => params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? Number(p) : p)) as any[];
  const run = (sql: string, params: unknown[]) => Number(db.prepare(sql).run(...clean(params)).changes);
  return {
    kind: 'sqlite',
    all: async (sql, params = []) => db.prepare(sql).all(...clean(params)) as Row[],
    run: async (sql, params = []) => run(sql, params),
    // No await between BEGIN and COMMIT, so requests cannot interleave on this connection.
    batch: async (stmts) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const [i, s] of stmts.entries()) {
          const n = run(s.sql, s.params);
          if (s.expect !== undefined && n !== s.expect) {
            db.exec('ROLLBACK');
            return i;
          }
        }
        db.exec('COMMIT');
        return -1;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    close: async () => db.close(),
  };
}

async function postgres(url: string): Promise<Db> {
  const { default: pg } = await import('pg');
  pg.types.setTypeParser(20, Number); // BIGINT; every amount is validated as a safe integer
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  pool.on('error', (e) => console.error('postgres pool:', e.message));
  const q = (sql: string) => {
    let n = 0;
    return sql.replace(/\?/g, () => `$${++n}`);
  };
  const clean = (params: unknown[]) => params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? Number(p) : p));
  return {
    kind: 'postgres',
    all: async (sql, params = []) => (await pool.query(q(sql), clean(params))).rows,
    run: async (sql, params = []) => (await pool.query(q(sql), clean(params))).rowCount ?? 0,
    batch: async (stmts) => {
      const c = await pool.connect();
      let broken: Error | undefined;
      try {
        await c.query('BEGIN');
        for (const [i, s] of stmts.entries()) {
          const n = (await c.query(q(s.sql), clean(s.params))).rowCount;
          if (s.expect !== undefined && n !== s.expect) {
            await c.query('ROLLBACK');
            return i;
          }
        }
        await c.query('COMMIT');
        return -1;
      } catch (e) {
        await c.query('ROLLBACK').catch((r) => (broken = r));
        throw e;
      } finally {
        c.release(broken);
      }
    },
    close: () => pool.end(),
  };
}
