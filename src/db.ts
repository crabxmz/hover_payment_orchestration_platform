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
    channels TEXT,
    description TEXT,
    country TEXT,
    customer TEXT,
    metadata TEXT NOT NULL,
    routing_data TEXT,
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
    created BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS events_created ON events (livemode, created, id)`,
  // Every try to pay, also the failed ones. Routing learns from these.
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
    created BIGINT NOT NULL,
    updated BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS attempts_payment ON attempts (payment_id)`,
  `CREATE INDEX IF NOT EXISTS attempts_updated ON attempts (livemode, updated)`,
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

export async function openDb(url: string): Promise<Db> {
  const db = /^postgres(ql)?:/.test(url) ? await postgres(url) : sqlite(url.replace(/^sqlite:/, ''));
  for (const sql of SCHEMA) await db.run(sql);
  // Columns that came later. Only Postgres knows ADD COLUMN IF NOT EXISTS, and only there can two servers start at once.
  for (const [table, column] of [['payments', 'routing_data'], ['events', 'actor']]) {
    const has = await db.all(`SELECT ${column} FROM ${table} LIMIT 1`).then(() => true, () => false);
    if (!has) await db.run(`ALTER TABLE ${table} ADD COLUMN ${db.kind === 'postgres' ? 'IF NOT EXISTS ' : ''}${column} TEXT`);
  }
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
