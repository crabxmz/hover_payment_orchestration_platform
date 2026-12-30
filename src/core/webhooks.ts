import { randomBytes } from 'node:crypto';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, isIPv4 } from 'node:net';
import { hmac } from '../channels/http.ts';
import type { Mode } from '../channels/types.ts';
import type { Db, Row, Stmt } from '../db.ts';
import { ApiError, invalid } from '../errors.ts';
import { timedId } from './ids.ts';

/**
 * Tell the merchant's own server what happened.
 *
 * An event and its deliveries are written in one transaction (see `deliveries`), so nothing is lost if we stop
 * halfway. A delivery is repeated until the server answers 2xx, which means: at least once, in no fixed order.
 */
export const WEBHOOK_EVENTS = [
  'payment.created', 'payment.requires_action', 'payment.processing', 'payment.authorized', 'payment.partially_captured', 'payment.succeeded', 'payment.failed', 'payment.reopened', 'payment.canceled', 'payment.capture_failed', 'payment.void_failed',
  'refund.created', 'refund.succeeded', 'refund.failed', 'refund.settled_elsewhere',
  'fund_return.created', 'fund_return.reversed',
  'dispute.created', 'dispute.updated', 'dispute.evidence_saved', 'dispute.evidence_submitted', 'dispute.accepted', 'dispute.closed',
  'attempt.approved_late', 'channel.unhealthy', 'channel.recovered',
  'subscription.created', 'subscription.activated', 'subscription.renewed', 'subscription.payment_failed', 'subscription.payment_link_requested', 'subscription.updated', 'subscription.canceled', 'subscription.ended',
] as const;
const KNOWN = new Set<string>(WEBHOOK_EVENTS);

const MINUTE = 60;
const HOUR = 3600;
/** Pauses between tries. After the last one, about three days on, we give up; `resend` starts over. */
const PAUSES = [MINUTE, 5 * MINUTE, 30 * MINUTE, 2 * HOUR, 6 * HOUR, 12 * HOUR, 24 * HOUR, 24 * HOUR];
const TIMEOUT = 10_000;
const OLD_SECRET = 24 * HOUR;
const KEEP = 30 * 24 * HOUR;
const MOST = 20;
/** Requests at a time to one address, so that a slow server cannot hold up the others. */
const AT_ONCE = 10;

const now = () => Math.floor(Date.now() / 1000);
const newSecret = () => `whsec_${randomBytes(24).toString('base64url')}`;

/** Statements that queue an event for every address that wants it. */
export function deliveries(eventId: string, type: string, livemode: number): Stmt[] {
  if (!KNOWN.has(type)) return [];
  const t = now();
  return [{
    sql: `INSERT INTO webhook_deliveries (id, endpoint_id, event_id, livemode, status, tries, next_try, created)
          SELECT CAST(? AS TEXT) || '.' || id, id, CAST(? AS TEXT), livemode, 'pending', 0, CAST(? AS BIGINT), CAST(? AS BIGINT) FROM webhook_endpoints
          WHERE livemode = ? AND active = 1 AND (events = '*' OR events LIKE ?)`,
    params: [eventId, eventId, t, t, livemode, `%,${type},%`],
  }];
}

export class Webhooks {
  db: Db;
  /** True only on a developer's own machine: elsewhere, addresses inside our network are off limits. */
  allowPrivate: boolean;
  constructor(db: Db, allowPrivate: boolean) {
    this.db = db;
    this.allowPrivate = allowPrivate;
  }

  // -------------------------------------------------------------- addresses

  async find(mode: Mode, id: string): Promise<Row> {
    const [e] = await this.db.all('SELECT * FROM webhook_endpoints WHERE id = ? AND livemode = ?', [id, mode === 'live']);
    if (!e) throw new ApiError(404, 'not_found', `No such webhook endpoint: ${id}`);
    return e;
  }
  /** `health`: how the last day went. */
  view(e: Row, health?: { delivered: number; pending: number; failed: number }) {
    return { id: e.id, object: 'webhook_endpoint', livemode: Boolean(e.livemode), url: e.url, description: e.description, events: e.events === '*' ? ['*'] : e.events.split(',').filter(Boolean), active: Boolean(e.active), created: e.created, ...(health ? { last_24_hours: health } : {}) };
  }
  async list(mode: Mode) {
    const live = mode === 'live';
    const rows = await this.db.all('SELECT * FROM webhook_endpoints WHERE livemode = ? ORDER BY id', [live]);
    const counts = await this.db.all('SELECT endpoint_id, status, COUNT(*) AS n FROM webhook_deliveries WHERE livemode = ? AND created > ? GROUP BY endpoint_id, status', [live, now() - 24 * HOUR]);
    const n = (id: string, status: string) => Number(counts.find((c) => c.endpoint_id === id && c.status === status)?.n ?? 0);
    return { object: 'list', data: rows.map((e) => this.view(e, { delivered: n(e.id, 'delivered'), pending: n(e.id, 'pending'), failed: n(e.id, 'failed') })), has_more: false };
  }

  #url(v: unknown): string {
    const u = typeof v === 'string' && v.length <= 2048 ? URL.parse(v) : null;
    if (!u || !['http:', 'https:'].includes(u.protocol)) throw invalid('url must be a web address such as https://shop.example.com/webhooks', 'url');
    if (u.username || u.password) throw invalid('url must not contain a user name or password. Check our signature instead', 'url');
    if (this.allowPrivate) return u.href;
    if (u.protocol !== 'https:') throw invalid('url must start with https://, because messages hold payment details', 'url');
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if ((isIP(host) && !isPublic(host)) || host === 'localhost' || /\.(localhost|local|internal)$/.test(host)) throw invalid('url must be reachable from the internet', 'url');
    return u.href;
  }
  #events(v: unknown): string {
    if (!Array.isArray(v) || !v.length) throw invalid('events must be a list of event types, or ["*"] for all', 'events');
    if (v.includes('*')) return '*';
    for (const e of v) if (!KNOWN.has(e)) throw invalid(`Unknown event type "${e}". Known: ${WEBHOOK_EVENTS.join(', ')}`, 'events');
    return `,${[...new Set(v)].join(',')},`;
  }
  #description(v: unknown): string | null {
    if (v === undefined || v === null || v === '') return null;
    if (typeof v !== 'string' || v.length > 200) throw invalid('description must be text of up to 200 characters', 'description');
    return v;
  }

  /** The same address twice would get every event twice, for instance when someone adds it again after a lost answer. */
  async #free(live: number, url: string, but = '') {
    const [same] = await this.db.all('SELECT id FROM webhook_endpoints WHERE livemode = ? AND url = ? AND id <> ?', [live, url, but]);
    if (same) throw new ApiError(409, 'already_exists', 'This address is already in the list. If you do not have its signing secret, open it and make a new one', { webhook_endpoint: same.id });
  }
  /** The answer holds the signing secret. It is not shown again. */
  async add(mode: Mode, b: Record<string, unknown>) {
    const live = Number(mode === 'live');
    const [{ n } = { n: 0 }] = await this.db.all('SELECT COUNT(*) AS n FROM webhook_endpoints WHERE livemode = ?', [live]);
    if (Number(n) >= MOST) throw invalid(`There can be ${MOST} webhook addresses. Remove one first`);
    await this.#free(live, this.#url(b.url));
    const e: Row = { id: timedId('we'), livemode: live, url: this.#url(b.url), description: this.#description(b.description), events: this.#events(b.events ?? ['*']), secret: newSecret(), old_secret: null, old_until: null, active: 1, created: now(), updated: now() };
    await this.db.run(`INSERT INTO webhook_endpoints (${Object.keys(e).join(', ')}) VALUES (${Object.keys(e).map(() => '?').join(', ')})`, Object.values(e));
    return { ...this.view(e), secret: e.secret as string };
  }
  async update(mode: Mode, id: string, b: Record<string, unknown>) {
    const e = await this.find(mode, id);
    if (b.active !== undefined && typeof b.active !== 'boolean') throw invalid('active must be true or false', 'active');
    const next = { ...e, url: b.url === undefined ? e.url : this.#url(b.url), events: b.events === undefined ? e.events : this.#events(b.events), description: b.description === undefined ? e.description : this.#description(b.description), active: Number(b.active ?? e.active), updated: now() };
    if (next.url !== e.url) await this.#free(e.livemode, next.url, id);
    await this.db.run('UPDATE webhook_endpoints SET url = ?, events = ?, description = ?, active = ?, updated = ? WHERE id = ?', [next.url, next.events, next.description, next.active, next.updated, id]);
    return this.view(next);
  }
  async remove(mode: Mode, id: string) {
    const e = await this.find(mode, id);
    await this.db.batch([{ sql: 'DELETE FROM webhook_deliveries WHERE endpoint_id = ?', params: [id] }, { sql: 'DELETE FROM webhook_endpoints WHERE id = ?', params: [id] }]);
    return this.view(e);
  }
  /** A new secret. For a day we sign with the old one too, so the merchant can switch without losing messages. */
  async roll(mode: Mode, id: string) {
    const e = await this.find(mode, id);
    const secret = newSecret();
    const until = now() + OLD_SECRET;
    await this.db.run('UPDATE webhook_endpoints SET secret = ?, old_secret = ?, old_until = ?, updated = ? WHERE id = ?', [secret, e.secret, until, now(), id]);
    return { ...this.view(e), secret, old_secret_until: until };
  }

  // ------------------------------------------------------------- deliveries

  #delivery(d: Row) {
    return { id: d.id, object: 'webhook_delivery', endpoint: d.endpoint_id, event: d.event_id, type: d.type, status: d.status, tries: d.tries, http_status: d.http_status, error: d.error, ms: d.ms, next_try: d.status === 'pending' ? d.next_try : null, created: d.created };
  }
  async #one(mode: Mode, id: string): Promise<Row> {
    const [d] = await this.db.all('SELECT d.*, e.type FROM webhook_deliveries d JOIN events e ON e.id = d.event_id WHERE d.id = ? AND d.livemode = ?', [id, mode === 'live']);
    if (!d) throw new ApiError(404, 'not_found', `No such webhook delivery: ${id}`);
    return d;
  }
  async deliveries(mode: Mode, endpointId: string, before?: string) {
    await this.find(mode, endpointId);
    const rows = await this.db.all(`SELECT d.*, e.type FROM webhook_deliveries d JOIN events e ON e.id = d.event_id WHERE d.endpoint_id = ? ${before ? 'AND d.id < ?' : ''} ORDER BY d.id DESC LIMIT 26`, [endpointId, ...(before ? [before] : [])]);
    return { object: 'list', data: rows.slice(0, 25).map((d) => this.#delivery(d)), has_more: rows.length > 25 };
  }
  /** Send once more, now. The same event id as before, so the merchant can tell. */
  async resend(mode: Mode, id: string) {
    const d = await this.#one(mode, id);
    await this.db.run("UPDATE webhook_deliveries SET status = 'pending', tries = 0, next_try = ? WHERE id = ?", [now(), id]);
    await this.#send({ ...d, tries: 0 });
    return this.#delivery(await this.#one(mode, id));
  }
  /** Send a made-up event to one address and say how it went. */
  async test(mode: Mode, endpointId: string) {
    const e = await this.find(mode, endpointId);
    const id = timedId('evt');
    const t = now();
    await this.db.batch([
      { sql: 'INSERT INTO events (id, livemode, type, data, created) VALUES (?, ?, ?, ?, ?)', params: [id, e.livemode, 'webhook.test', JSON.stringify({ message: 'It works' }), t] },
      // No second try: whoever pressed the button is looking at the answer.
      { sql: "INSERT INTO webhook_deliveries (id, endpoint_id, event_id, livemode, status, tries, next_try, created) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)", params: [`${id}.${e.id}`, e.id, id, e.livemode, PAUSES.length, t + HOUR, t] },
    ]);
    await this.#send({ id: `${id}.${e.id}`, tries: PAUSES.length });
    return this.#delivery(await this.#one(mode, `${id}.${e.id}`));
  }

  /** Send everything that is due. Several servers may do this at once: each delivery is claimed first. */
  async run(): Promise<number> {
    const due = await this.db.all("SELECT d.id, d.tries, d.endpoint_id FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id WHERE d.status = 'pending' AND d.next_try <= ? AND e.active = 1 ORDER BY d.next_try, d.id LIMIT 500", [now()]);
    const taken = new Map<string, number>();
    const mine = due.filter((d) => {
      const n = (taken.get(d.endpoint_id) ?? 0) + 1;
      taken.set(d.endpoint_id, n);
      return n <= AT_ONCE;
    });
    await Promise.all(mine.map((d) => this.#send(d).catch((e) => console.error('webhook:', e.message))));
    if (Math.random() < 0.001) await this.db.run("DELETE FROM webhook_deliveries WHERE status <> 'pending' AND created < ?", [now() - KEEP]);
    return mine.length;
  }

  async #send(d: Row) {
    // Whoever raises the count sends it. If we die on the way, it is due again in two minutes.
    if (!(await this.db.run("UPDATE webhook_deliveries SET tries = tries + 1, next_try = ? WHERE id = ? AND tries = ? AND status = 'pending'", [now() + 120, d.id, d.tries]))) return;
    const [x] = await this.db.all('SELECT e.*, w.url, w.secret, w.old_secret, w.old_until FROM webhook_deliveries d JOIN events e ON e.id = d.event_id JOIN webhook_endpoints w ON w.id = d.endpoint_id WHERE d.id = ?', [d.id]);
    if (!x) return;
    // Without the actor: which member of staff did it is not the other server's business.
    const body = JSON.stringify({ id: x.id, object: 'event', type: x.type, livemode: Boolean(x.livemode), created: x.created, data: JSON.parse(x.data) });
    const t = now();
    const secrets = [x.secret, ...(x.old_until > t ? [x.old_secret] : [])];
    const start = performance.now();
    let status: number | null = null;
    let error: string | null = null;
    try {
      status = await this.#post(x.url, body, { 'hover-signature': [`t=${t}`, ...secrets.map((s) => `v1=${hmac(s, `${t}.${body}`, 'hex')}`)].join(','), 'hover-event-id': x.id });
      if (status < 200 || status > 299) error = status >= 300 && status < 400 ? 'It redirects. Enter the final address' : `It answered ${status}`;
    } catch (e: any) {
      error = e.message;
    }
    const tries = d.tries + 1;
    const pause = PAUSES[tries - 1];
    const next = error === null ? 'delivered' : pause ? 'pending' : 'failed';
    await this.db.run('UPDATE webhook_deliveries SET status = ?, http_status = ?, error = ?, ms = ?, next_try = ? WHERE id = ? AND tries = ?', [next, status, error, Math.round(performance.now() - start), now() + (pause ?? 0), d.id, tries]);
  }

  /** Only the status comes back. The reply's text is never read, so nobody can use us to look at other servers. */
  #post(url: string, body: string, headers: Record<string, string>): Promise<number> {
    const u = new URL(url);
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (!this.allowPrivate && isIP(host) && !isPublic(host)) return Promise.reject(new Error(PRIVATE));
    // Checked at the moment of connecting: a name can point somewhere else tomorrow.
    const lookup = (name: string, opts: any, done: (e: Error | null, a?: any, family?: number) => void) =>
      dnsLookup(name, { ...opts, all: true }, (e, answer) => {
        if (e) return done(e);
        const found = answer as unknown as LookupAddress[];
        const good = this.allowPrivate ? found : found.filter((a) => isPublic(a.address));
        if (!good.length) return done(new Error(PRIVATE));
        if (opts.all) done(null, good);
        else done(null, good[0]!.address, good[0]!.family);
      });
    return new Promise((resolve, reject) => {
      const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(u, { method: 'POST', agent: false, lookup: lookup as any, signal: AbortSignal.timeout(TIMEOUT), headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'user-agent': 'Hover-Webhooks/1', ...headers } }, (res) => {
        resolve(res.statusCode!);
        res.destroy();
      });
      req.on('error', (e: any) => {
        const why = e.name === 'TimeoutError' || e.name === 'AbortError' ? `No answer within ${TIMEOUT / 1000} seconds` : e.message === PRIVATE ? PRIVATE : e.code === 'ENOTFOUND' ? 'This web address does not exist' : e.code === 'ECONNREFUSED' ? 'Nothing is listening there' : /CERT|SSL|TLS|ALTNAME/i.test(e.code ?? '') ? 'Its HTTPS certificate is not valid' : `Could not connect (${e.code ?? e.message})`;
        reject(new Error(why));
      });
      req.end(body);
    });
  }
}

const PRIVATE = 'This address is not on the public internet';
const inside = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]] as const) inside.addSubnet(net, bits);
// Ways to write an IPv4 address inside an IPv6 one, and ranges for examples.
for (const [net, bits] of [['2001::', 32], ['2001:db8::', 32], ['2002::', 16]] as const) inside.addSubnet(net, bits, 'ipv6');
const outside = new BlockList();
outside.addSubnet('2000::', 3, 'ipv6'); // the public part of IPv6; everything else is local or special
export const isPublic = (ip: string) => (isIPv4(ip) ? !inside.check(ip) : outside.check(ip, 'ipv6') && !inside.check(ip, 'ipv6'));
