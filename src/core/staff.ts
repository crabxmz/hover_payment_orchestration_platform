import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { Mode } from '../channels/types.ts';
import type { Db, Row, Stmt } from '../db.ts';
import { ApiError, invalid } from '../errors.ts';
import { timedId } from './ids.ts';

/** `viewer` looks, `editor` also changes routing and channels, `admin` also manages staff. */
export const ROLES = ['viewer', 'editor', 'admin'] as const;
export type Role = (typeof ROLES)[number];

/** Who made a change, as the event log keeps it. A copy, so it stays true after the person has left. */
export type Actor = { type: 'staff'; id: string; name: string; email: string } | { type: 'api_key' } | { type: 'command_line' } | { type: 'customer' };
export const actorOf = (s: Row): Actor => ({ type: 'staff', id: s.id, name: s.name, email: s.email });
export const allows = (s: Row, role: Role) => ROLES.indexOf(s.role) >= ROLES.indexOf(role);

const SESSION = 12 * 3600;
const INVITE = 3 * 86400;
const TRIES = { max: 10, seconds: 15 * 60 };

const now = () => Math.floor(Date.now() / 1000);
const newId = (prefix: string) => `${prefix}_${randomBytes(12).toString('hex')}`;
const secret = () => randomBytes(32).toString('base64url');
/** Links and sessions are long random values, so a plain hash is enough to make a leaked database useless. */
const digest = (s: string) => createHash('sha256').update(s).digest('hex');

const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((done, fail) => scrypt(password.normalize('NFKC'), salt, 32, { N: 2 ** 15, r: 8, p: 3, maxmem: 2 ** 26 }, (e, key) => (e ? fail(e) : done(key))));
async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('base64url')}.${(await derive(password, salt)).toString('base64url')}`;
}
async function checkPassword(password: string, stored: string | null): Promise<boolean> {
  // Same work for people who do not exist, or the time it takes would give them away.
  const [salt, key] = (stored ?? `${'A'.repeat(22)}.${'A'.repeat(43)}`).split('.').map((s) => Buffer.from(s!, 'base64url'));
  return timingSafeEqual(await derive(password, salt!), key!) && stored !== null;
}

function email(v: unknown): string {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  if (s.length > 200 || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(s)) throw invalid('Enter a valid email address', 'email');
  return s;
}
function personName(v: unknown): string {
  if (typeof v !== 'string' || !v.trim() || v.length > 100) throw invalid('Enter a name of up to 100 characters', 'name');
  return v.trim();
}
function role(v: unknown): Role {
  if (!ROLES.includes(v as Role)) throw invalid(`role must be one of: ${ROLES.join(', ')}`, 'role');
  return v as Role;
}
function flag(v: unknown, name: string): boolean {
  if (typeof v !== 'boolean') throw invalid(`${name} must be true or false`, name);
  return v;
}
function newPassword(v: unknown, s: Row): string {
  if (typeof v !== 'string' || v.length < 12 || v.length > 200) throw invalid('The password needs at least 12 characters', 'password');
  if (new Set(v).size < 5 || v.toLowerCase().includes(s.email.split('@')[0]) && v.length < 20) throw invalid('This password is too easy to guess. Try a few unrelated words', 'password');
  return v;
}

export class Staff {
  db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  view(s: Row) {
    return { id: s.id, object: 'staff', email: s.email, name: s.name, role: s.role as Role, live: Boolean(s.live), money: Boolean(s.money), status: !s.active ? 'off' : s.password ? 'active' : 'invited', last_sign_in: s.last_sign_in, created: s.created };
  }
  async #one(where: string, value: unknown): Promise<Row | undefined> {
    return (await this.db.all(`SELECT * FROM staff WHERE ${where} = ?`, [value]))[0];
  }
  async list() {
    return { object: 'list', data: (await this.db.all('SELECT * FROM staff ORDER BY active DESC, name, id')).map((s) => this.view(s)), has_more: false };
  }
  #event(type: string, by: Actor, mode: Mode, s: Row, more: object = {}): Stmt {
    const data = { id: s.id, name: s.name, email: s.email, role: s.role, live: Boolean(s.live), money: Boolean(s.money), active: Boolean(s.active), ...more };
    return { sql: 'INSERT INTO events (id, livemode, type, data, actor, created) VALUES (?, ?, ?, ?, ?, ?)', params: [timedId('evt'), mode === 'live', type, JSON.stringify(data), JSON.stringify(by), now()] };
  }

  // ------------------------------------------------------------- managing

  /** Whoever cannot use live mode must not hand it out, nor reach it through the account of someone who can. */
  #mayManage(me: Row, target: Row) {
    if (me.id === target.id) throw new ApiError(403, 'forbidden', 'You cannot change your own access. Ask another admin');
    if (target.live && !me.live) throw new ApiError(403, 'forbidden', 'Only an admin with live access can manage someone who has it');
    if (target.money && !me.money) throw new ApiError(403, 'forbidden', 'Only an admin who may move money can manage someone who may');
  }

  async invite(me: Row, mode: Mode, b: Record<string, unknown>) {
    const s = await this.#add({ email: email(b.email), name: personName(b.name), role: role(b.role), live: flag(b.live ?? false, 'live'), money: flag(b.money ?? false, 'money') }, (s) => this.#mayManage(me, s));
    return this.#link(s, actorOf(me), mode, 'staff.invited');
  }
  async #add(p: { email: string; name: string; role: Role; live: boolean; money: boolean }, check: (s: Row) => void = () => {}): Promise<Row> {
    const s: Row = { id: newId('staff'), email: p.email, name: p.name, role: p.role, live: Number(p.live), money: Number(p.money), active: 1, password: null, invite: null, invite_until: null, last_sign_in: null, created: now(), updated: now() };
    check(s);
    const cols = Object.keys(s);
    const added = await this.db.run(`INSERT INTO staff (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) ON CONFLICT DO NOTHING`, Object.values(s));
    if (!added) throw new ApiError(409, 'conflict', `${p.email} already has an account`);
    return s;
  }
  /** A link that works once, to choose a password. The password in use, if any, stays valid until then. */
  async #link(s: Row, by: Actor, mode: Mode, event: string) {
    const token = secret();
    await this.db.batch([{ sql: 'UPDATE staff SET invite = ?, invite_until = ?, updated = ? WHERE id = ?', params: [digest(token), now() + INVITE, now(), s.id] }, this.#event(event, by, mode, s)]);
    return { staff: this.view(s), token, expires: now() + INVITE };
  }
  async #target(id: string): Promise<Row> {
    const s = await this.#one('id', id);
    if (!s) throw new ApiError(404, 'not_found', 'This account does not exist');
    return s;
  }
  async newLink(me: Row, mode: Mode, id: string) {
    const s = await this.#target(id);
    this.#mayManage(me, s);
    if (!s.active) throw invalid('This account is off. Turn it on first');
    return this.#link(s, actorOf(me), mode, 'staff.link_created');
  }

  async update(me: Row, mode: Mode, id: string, b: Record<string, unknown>) {
    const s = await this.#target(id);
    this.#mayManage(me, s);
    const next = { ...s };
    for (const [k, v] of Object.entries(b)) {
      if (k === 'name') next.name = personName(v);
      else if (k === 'role') next.role = role(v);
      else if (k === 'live' || k === 'money' || k === 'active') next[k] = Number(flag(v, k));
      else throw invalid(`Unknown field "${k}". Known: name, role, live, money, active`, k);
    }
    this.#mayManage(me, next);
    await this.#save(s, next, actorOf(me), mode);
    return this.view(next);
  }
  async #save(old: Row, s: Row, by: Actor, mode: Mode) {
    const stmts: Stmt[] = [
      { sql: 'UPDATE staff SET name = ?, role = ?, live = ?, money = ?, active = ?, updated = ? WHERE id = ? AND role = ? AND live = ? AND money = ? AND active = ?', params: [s.name, s.role, s.live, s.money, s.active, now(), s.id, old.role, old.live, old.money, old.active], expect: 1 },
      this.#event('staff.updated', by, mode, s, { before: { role: old.role, live: Boolean(old.live), money: Boolean(old.money), active: Boolean(old.active) } }),
    ];
    if (!s.active) stmts.push({ sql: 'DELETE FROM sessions WHERE staff_id = ?', params: [s.id] }, { sql: 'UPDATE staff SET invite = NULL WHERE id = ?', params: [s.id] });
    if ((await this.db.batch(stmts)) !== -1) throw new ApiError(409, 'conflict', 'Someone else changed this account meanwhile. Load the page again');
  }

  /** For the command line: whoever has a shell on the server can let the first admin in, or a locked-out one back in. */
  async grant(b: { email: string; name?: string; role?: string; live?: boolean; money?: boolean }) {
    const by: Actor = { type: 'command_line' };
    const known = await this.#one('email', email(b.email));
    if (!known) return this.#link(await this.#add({ email: email(b.email), name: personName(b.name ?? b.email.split('@')[0]), role: role(b.role), live: b.live ?? false, money: b.money ?? false }), by, 'test', 'staff.invited');
    const next = { ...known, name: b.name === undefined ? known.name : personName(b.name), role: b.role === undefined ? known.role : role(b.role), live: b.live === undefined ? known.live : Number(b.live), money: b.money === undefined ? known.money : Number(b.money), active: 1 };
    await this.#save(known, next, by, 'test');
    return this.#link(next, by, 'test', 'staff.link_created');
  }

  // ------------------------------------------------------------ signing in

  /** Count a try before looking at the password, so that parallel guesses cannot slip through. Counts unknown addresses too: a lock must not reveal who has an account. */
  async #countTry(address: string) {
    const id = digest(address);
    await this.db.run('DELETE FROM sign_in_tries WHERE since < ?', [now() - TRIES.seconds]);
    const [row] = await this.db.all('INSERT INTO sign_in_tries (id, tries, since) VALUES (?, 1, ?) ON CONFLICT (id) DO UPDATE SET tries = sign_in_tries.tries + 1 RETURNING tries', [id, now()]);
    if (Number(row!.tries) > TRIES.max) throw new ApiError(429, 'too_many_tries', 'Too many wrong passwords. Wait 15 minutes, or ask an admin for a new link');
    return () => this.db.run('DELETE FROM sign_in_tries WHERE id = ?', [id]);
  }

  async signIn(address: unknown, password: unknown): Promise<{ staff: Row; token: string; seconds: number }> {
    const who = typeof address === 'string' ? address.trim().toLowerCase().slice(0, 200) : '';
    const clear = await this.#countTry(who);
    const s = await this.#one('email', who);
    const right = await checkPassword(typeof password === 'string' ? password.slice(0, 200) : '', s?.active ? s.password : null);
    if (!right) throw new ApiError(401, 'wrong_password', 'Email or password is not right');
    await clear();
    return this.#start(s!);
  }
  async #start(s: Row) {
    const token = secret();
    await this.db.batch([
      { sql: 'DELETE FROM sessions WHERE until < ?', params: [now()] },
      { sql: 'INSERT INTO sessions (id, staff_id, until) VALUES (?, ?, ?)', params: [digest(token), s.id, now() + SESSION] },
      { sql: 'UPDATE staff SET last_sign_in = ? WHERE id = ?', params: [now(), s.id] },
    ]);
    return { staff: s, token, seconds: SESSION };
  }
  /** Read on every request, so a changed role or a closed account counts at once. */
  async bySession(token: string): Promise<Row | null> {
    if (!token) return null;
    const [s] = await this.db.all('SELECT staff.* FROM sessions JOIN staff ON staff.id = sessions.staff_id WHERE sessions.id = ? AND sessions.until > ? AND staff.active = 1', [digest(token), now()]);
    return s ?? null;
  }
  async signOut(token: string) {
    await this.db.run('DELETE FROM sessions WHERE id = ?', [digest(token)]);
  }

  async byInvite(token: unknown): Promise<Row> {
    const s = typeof token === 'string' && token ? await this.#one('invite', digest(token)) : undefined;
    if (!s?.active || s.invite_until < now()) throw new ApiError(404, 'link_expired', 'This link has been used or has expired. Ask an admin for a new one');
    return s;
  }
  async acceptInvite(token: unknown, password: unknown) {
    const s = await this.byInvite(token);
    const hash = await hashPassword(newPassword(password, s));
    // Of two people with the same link, one gets in. Older sessions end: a new password is often asked for because of them.
    const failed = await this.db.batch([
      { sql: 'UPDATE staff SET password = ?, invite = NULL, invite_until = NULL, updated = ? WHERE id = ? AND invite = ? AND active = 1', params: [hash, now(), s.id, s.invite], expect: 1 },
      { sql: 'DELETE FROM sessions WHERE staff_id = ?', params: [s.id] },
      { sql: 'DELETE FROM sign_in_tries WHERE id = ?', params: [digest(s.email)] },
      this.#event('staff.password_set', actorOf(s), 'test', s),
    ]);
    if (failed !== -1) throw new ApiError(404, 'link_expired', 'This link has been used or has expired. Ask an admin for a new one');
    return this.#start(s);
  }
  async changePassword(s: Row, mode: Mode, current: unknown, next: unknown) {
    const password = newPassword(next, s);
    const clear = await this.#countTry(s.email);
    if (!(await checkPassword(typeof current === 'string' ? current.slice(0, 200) : '', s.password))) throw invalid('Your current password is not right', 'current');
    await clear();
    await this.db.batch([
      { sql: 'UPDATE staff SET password = ?, invite = NULL, updated = ? WHERE id = ?', params: [await hashPassword(password), now(), s.id] },
      { sql: 'DELETE FROM sessions WHERE staff_id = ?', params: [s.id] },
      this.#event('staff.password_set', actorOf(s), mode, s),
    ]);
    return this.#start(s);
  }
}
