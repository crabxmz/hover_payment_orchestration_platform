import type { Mode } from '../channels/types.ts';
import type { Row } from '../db.ts';
import type { Service } from './service.ts';

/**
 * Work that keeps the books right when nobody asks: a reply was lost, a webhook never came, a customer walked away.
 * Each payment and refund still open is looked up at the channel, soon at first and then less and less often.
 */
const MINUTE = 60;
const HOUR = 3600;
const DAY = 24 * HOUR;
/** First look after `first` seconds; then the pause grows with the age, up to `most`. After `giveUp`, a person has to look. */
const OPEN = {
  processing: { first: MINUTE, most: 6 * HOUR, giveUp: 30 * DAY },
  requires_action: { first: 15 * MINUTE, most: 6 * HOUR, giveUp: 30 * DAY },
  authorized: { first: DAY, most: DAY, giveUp: 90 * DAY }, // banks let holds go after some days
  operation: { first: 3 * MINUTE, most: HOUR, giveUp: 30 * DAY }, // a capture or release without an answer
  refund: { first: 5 * MINUTE, most: 12 * HOUR, giveUp: 30 * DAY },
};
/** Someone who is at the bank's page when the checkout closes may finish. */
const FINISH = HOUR;
const AT_ONCE = 5;
const BATCH = 100;

const now = () => Math.floor(Date.now() / 1000);

export class Upkeep {
  service: Service;
  modes: Mode[];
  #currencies = 0;
  constructor(service: Service, modes: Mode[]) {
    this.service = service;
    this.modes = modes;
  }

  async run(): Promise<void> {
    const { db, registry } = this.service;
    const t = now();
    if (t - this.#currencies > HOUR) {
      this.#currencies = t;
      await registry.learnCurrencies(this.modes);
    }
    for (const mode of this.modes) await this.service.watchHealth(mode).catch((e) => console.error('channel health:', e.message));

    const jobs: (() => Promise<unknown>)[] = [];
    const due = async (table: 'payments' | 'refunds', where: string, { first, most, giveUp }: (typeof OPEN)['refund'], work: (row: Row) => Promise<unknown>) => {
      const rows = await db.all(`SELECT * FROM ${table} WHERE ${where} AND updated > ? AND updated <= ? AND (next_check IS NULL OR next_check <= ?) ORDER BY updated LIMIT ${BATCH}`, [t - giveUp, t - first, t]);
      for (const row of rows)
        jobs.push(async () => {
          if (await this.#claim(table, row, t + Math.min(most, Math.max(first, t - row.updated)))) await work(row);
        });
    };
    const look = (p: Row) => this.service.sync(p);
    await due('payments', "status = 'processing' AND pending_op IS NULL", OPEN.processing, look);
    await due('payments', "status = 'requires_action' AND pending_op IS NULL", OPEN.requires_action, look);
    await due('payments', "status = 'authorized' AND pending_op IS NULL", OPEN.authorized, look);
    await due('payments', "status IN ('authorized', 'requires_action') AND pending_op IS NOT NULL", OPEN.operation, look);
    // Without the channel's id, this sends the refund again under the same key, which cannot pay twice.
    await due('refunds', "status = 'pending'", OPEN.refund, (r) => this.service.syncRefund(r));

    const old = await db.all(
      `SELECT * FROM payments WHERE expires_at IS NOT NULL AND ((status = 'requires_payment_method' AND expires_at <= ?) OR (status = 'requires_action' AND expires_at <= ?)) AND (next_check IS NULL OR next_check <= ? OR status = 'requires_payment_method') AND updated > ? ORDER BY expires_at LIMIT ${BATCH}`,
      [t, t - FINISH, t, t - 400 * DAY],
    );
    for (const p of old) jobs.push(async () => void ((await this.#claim('payments', p, t + 10 * MINUTE)) && (await this.service.void(p))));

    let next = 0;
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let job = jobs[next++]; job; job = jobs[next++]) await job().catch((e) => console.warn('upkeep:', e.message));
    }));
  }

  /** Of several servers, one looks. The version stays, because nothing about the payment has changed. */
  async #claim(table: 'payments' | 'refunds', row: Row, next: number): Promise<boolean> {
    const same = row.next_check === null ? 'next_check IS NULL' : 'next_check = ?';
    return (await this.service.db.run(`UPDATE ${table} SET next_check = ? WHERE id = ? AND status = ? AND ${same}`, [next, row.id, row.status, ...(row.next_check === null ? [] : [row.next_check])])) === 1;
  }
}
