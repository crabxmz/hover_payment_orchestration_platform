import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { after, before, beforeEach, describe, test } from 'node:test';
import { DEFAULT_RULES, describeChanges, parseRuleset } from '../src/core/routing.ts';
import { Staff } from '../src/core/staff.ts';
import { KEY, start } from './helpers.ts';

const PASSWORD = 'olive tree by the window';
type Server = Awaited<ReturnType<typeof start>>;

/** A browser at the dashboard: keeps its cookie, names the mode it shows. */
function browser(s: Server, mode = 'test') {
  const b: { cookie: string; mode: string; call(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; set: string | null; body: any }>; signIn(email: string, password?: string): ReturnType<typeof b.call> } = {
    cookie: '',
    mode,
    async call(method: string, path: string, body?: unknown, headers: Record<string, string> = { 'x-hover-dashboard': b.mode }) {
      const res = await fetch(s.url + path, { method, headers: { ...headers, cookie: b.cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
      const set = res.headers.get('set-cookie');
      if (set) b.cookie = set.split(';')[0]!;
      return { status: res.status, set, body: (await res.json()) as any };
    },
    signIn: (email: string, password = PASSWORD) => b.call('POST', '/dashboard/login', { email, password }),
  };
  return b;
}
const tokenOf = (link: string) => link.split('#invite=')[1]!;

describe('staff', () => {
  let s: Server;
  before(async () => (s = await start({ MOLLIE_TEST_API_KEY: 'test_a' })));
  after(() => s.stop());
  beforeEach(async () => {
    for (const t of ['sessions', 'staff', 'sign_in_tries', 'settings']) await s.db.run(`DELETE FROM ${t}`);
    await s.db.run("DELETE FROM events WHERE type LIKE 'staff.%' OR type LIKE 'settlement.%' OR type LIKE 'webhook.%' OR type IN ('routing.updated', 'channel.updated')");
  });
  /** Someone who has set a password, signed in. */
  async function person(email: string, role: string, live = false) {
    const { token } = await new Staff(s.db).grant({ email, name: email.split('@')[0], role, live });
    const b = browser(s);
    const r = await b.call('POST', '/dashboard/invite', { token, password: PASSWORD });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return Object.assign(b, { id: r.body.staff.id as string });
  }

  test('each role can do its part and nothing more', async () => {
    const people = { viewer: await person('v@x.test', 'viewer'), editor: await person('e@x.test', 'editor'), admin: await person('a@x.test', 'admin') };
    const calls: [string, string, unknown, string[]][] = [
      ['GET', '/v1/routing', undefined, ['viewer', 'editor', 'admin']],
      ['GET', '/v1/channels', undefined, ['viewer', 'editor', 'admin']],
      ['GET', '/v1/routing/stats', undefined, ['viewer', 'editor', 'admin']],
      ['GET', '/dashboard/activity', undefined, ['viewer', 'editor', 'admin']],
      ['POST', '/v1/routing/simulate', { amount: 100, currency: 'USD' }, ['viewer', 'editor', 'admin']],
      ['PUT', '/v1/routing', { rules: [] }, ['editor', 'admin']],
      ['PUT', '/v1/channels/mollie', { active: false }, ['editor', 'admin']],
      ['GET', '/dashboard/staff', undefined, ['admin']],
      ['POST', '/dashboard/staff', { email: 'new@x.test', name: 'New', role: 'viewer' }, ['admin']],
      ['PUT', `/dashboard/staff/${people.viewer.id}`, { name: 'V' }, ['admin']],
      ['POST', `/dashboard/staff/${people.viewer.id}/link`, {}, ['admin']],
      ['GET', '/v1/payments', undefined, []],
      ['POST', '/v1/payments', { amount: 100, currency: 'USD' }, []],
      ['POST', '/v1/refunds', {}, []],
      ['GET', '/v1/events', undefined, []],
      ['POST', '/v1/channels/simulator/verify', {}, []],
    ];
    for (const [method, path, body, may] of calls)
      for (const [role, b] of Object.entries(people)) {
        const { status } = await b.call(method, path, body);
        assert.equal(status < 300, may.includes(role), `${role} ${method} ${path}: ${status}`);
      }
    // The API key is for servers; it does not manage people.
    assert.equal((await s.get('/dashboard/staff')).status, 401);
    assert.equal((await s.post('/dashboard/staff', { email: 'x@x.test', name: 'X', role: 'admin' })).status, 401);
    assert.equal((await s.get('/dashboard/staff', { 'x-hover-dashboard': 'test' })).status, 401);
  });

  test('invite: works once, checks the password, and ends', async () => {
    const admin = await person('a@x.test', 'admin');
    const made = await admin.call('POST', '/dashboard/staff', { email: ' Ben@X.test ', name: 'Ben', role: 'editor' });
    assert.deepEqual([made.status, made.body.staff.email, made.body.staff.status, made.body.staff.live], [201, 'ben@x.test', 'invited', false]);
    const token = tokenOf(made.body.link);
    assert.ok(!JSON.stringify(await s.db.all('SELECT * FROM staff')).includes(token) && !JSON.stringify(await s.db.all('SELECT * FROM events')).includes(token), 'the link is not stored');
    assert.equal((await admin.call('POST', '/dashboard/staff', { email: 'ben@x.test', name: 'B', role: 'viewer' })).status, 409);

    const ben = browser(s);
    assert.equal((await ben.signIn('ben@x.test', '')).status, 401);
    assert.deepEqual((await ben.call('POST', '/dashboard/invite', { token })).body, { name: 'Ben', email: 'ben@x.test' });
    for (const password of ['short', 'aaaaaaaaaaaaaa', 'ben123456789', 12345678901234]) assert.equal((await ben.call('POST', '/dashboard/invite', { token, password })).status, 400, String(password));
    const both = await Promise.all([ben.call('POST', '/dashboard/invite', { token, password: PASSWORD }), browser(s).call('POST', '/dashboard/invite', { token, password: 'someone else was faster' })]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 404]);
    assert.equal((await ben.call('POST', '/dashboard/invite', { token, password: PASSWORD })).status, 404);

    const link = tokenOf((await admin.call('POST', '/dashboard/staff', { email: 'late@x.test', name: 'Late', role: 'viewer' })).body.link);
    await s.db.run('UPDATE staff SET invite_until = 1 WHERE email = ?', ['late@x.test']);
    assert.equal((await ben.call('POST', '/dashboard/invite', { token: link })).status, 404);
    for (const bad of ['', null, 'x', {}, undefined]) assert.equal((await ben.call('POST', '/dashboard/invite', { token: bad })).status, 404);
  });

  test('sessions: hashed, private to the browser, and gone the moment access changes', async () => {
    const admin = await person('a@x.test', 'admin');
    const eve = await person('eve@x.test', 'editor');
    const again = browser(s);
    const r = await again.signIn('EVE@x.test');
    assert.match(r.set!, /HttpOnly; SameSite=Strict; Max-Age=43200/);
    assert.ok(!JSON.stringify(r.body).includes(again.cookie.split('=')[1]!));
    assert.ok(!JSON.stringify(await s.db.all('SELECT * FROM sessions')).includes(again.cookie.split('=')[1]!));
    // Another site can make the browser send the cookie at most, not our header.
    assert.equal((await eve.call('PUT', '/v1/channels/mollie', { active: true }, {})).status, 401);
    assert.equal((await browser(s).call('POST', '/dashboard/login', { email: 'eve@x.test', password: PASSWORD }, {})).status, 403);

    await admin.call('PUT', `/dashboard/staff/${eve.id}`, { role: 'viewer' });
    assert.equal((await eve.call('PUT', '/v1/channels/mollie', { active: true })).status, 403);
    await admin.call('PUT', `/dashboard/staff/${eve.id}`, { active: false });
    assert.deepEqual([(await eve.call('GET', '/v1/routing')).status, (await again.call('GET', '/v1/routing')).status], [401, 401]);
    assert.equal((await eve.signIn('eve@x.test')).status, 401);
    await admin.call('PUT', `/dashboard/staff/${eve.id}`, { active: true });
    assert.equal((await eve.call('GET', '/v1/routing')).status, 401, 'old sessions stay ended');
    assert.equal((await eve.signIn('eve@x.test')).status, 200);
    await s.db.run('UPDATE sessions SET until = 1 WHERE staff_id = ?', [eve.id]);
    assert.equal((await eve.call('GET', '/v1/routing')).status, 401);

    await admin.call('POST', '/dashboard/logout');
    assert.equal((await s.db.all('SELECT * FROM sessions WHERE staff_id = ?', [admin.id])).length, 0);
  });

  test('changing your password needs the old one and ends other sessions', async () => {
    const eve = await person('eve@x.test', 'viewer');
    const phone = browser(s);
    await phone.signIn('eve@x.test');
    assert.equal((await eve.call('POST', '/dashboard/password', { current: 'wrong', password: 'a completely new one' })).status, 400);
    assert.equal((await eve.call('POST', '/dashboard/password', { current: PASSWORD, password: 'a completely new one' })).status, 200);
    assert.deepEqual([(await eve.call('GET', '/v1/routing')).status, (await phone.call('GET', '/v1/routing')).status], [200, 401]);
    assert.deepEqual([(await phone.signIn('eve@x.test')).status, (await phone.signIn('eve@x.test', 'a completely new one')).status], [401, 200]);
  });

  test('guessing passwords is stopped, also in parallel, without telling who has an account', async () => {
    await person('eve@x.test', 'viewer');
    for (const email of ['eve@x.test', 'nobody@x.test']) {
      const tries = await Promise.all(Array.from({ length: 14 }, (_, i) => browser(s).signIn(email, `wrong ${i}`)));
      assert.deepEqual([tries.filter((r) => r.status === 401).length, tries.filter((r) => r.status === 429).length], [10, 4], email);
    }
    assert.equal((await browser(s).signIn('eve@x.test')).status, 429);
    await s.db.run('UPDATE sign_in_tries SET since = since - 1000');
    assert.equal((await browser(s).signIn('eve@x.test')).status, 200);
  });

  test('nobody can raise their own access or lock out the last admin', async () => {
    const a = await person('a@x.test', 'admin');
    const boss = await person('boss@x.test', 'admin', true);
    for (const body of [{ live: true }, { role: 'viewer' }, { active: false }]) assert.equal((await a.call('PUT', `/dashboard/staff/${a.id}`, body)).status, 403);
    // Without live access: no giving it, and no way into the account of someone who has it.
    assert.equal((await a.call('POST', '/dashboard/staff', { email: 'n@x.test', name: 'N', role: 'viewer', live: true })).status, 403);
    assert.equal((await a.call('POST', `/dashboard/staff/${boss.id}/link`)).status, 403);
    assert.equal((await a.call('PUT', `/dashboard/staff/${boss.id}`, { live: false })).status, 403);
    assert.equal((await boss.call('PUT', `/dashboard/staff/${a.id}`, { live: true })).status, 200);
    assert.equal((await a.call('PUT', `/dashboard/staff/${boss.id}`, { password: 'x' })).status, 400);
  });

  test('the log says who changed what, for people and for the API key', async () => {
    const eve = await person('eve@x.test', 'editor');
    const rule = { name: 'EU', when: { country: ['DE'] }, route: ['mollie'] };
    await eve.call('PUT', '/v1/routing', { rules: [rule], checkout: 'best' });
    await eve.call('PUT', '/v1/channels/mollie', { countries: ['DE'] });
    await s.put('/v1/routing', { rules: [{ ...rule, active: false }], checkout: 'best' });
    const { data } = (await eve.call('GET', '/dashboard/activity')).body;
    assert.deepEqual(data.slice(0, 3).map((e: any) => [e.actor.email ?? e.actor.type, e.type, e.data.changes?.join()]), [
      ['api_key', 'routing.updated', 'Rule "EU" switched off'],
      ['eve@x.test', 'channel.updated', undefined],
      ['eve@x.test', 'routing.updated', 'Rule "EU" added'],
    ]);
    assert.deepEqual(data.slice(3).map((e: any) => [e.actor.type, e.type]), [['staff', 'staff.password_set'], ['command_line', 'staff.invited']]);
    assert.ok(!JSON.stringify(data).includes(PASSWORD));
    assert.equal((await s.get('/v1/events?limit=100')).body.data.find((e: any) => e.type === 'channel.updated').actor.name, 'eve');
  });
});

test('live mode: only for staff who were given it', async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return t.skip('live mode needs Postgres');
  const s = await start({ LIVE_API_KEY: `live_${KEY}`, BASE_URL: 'https://pay.example.com', SQUARE_LIVE_ACCESS_TOKEN: 'x', SQUARE_LIVE_LOCATION_ID: 'L' });
  try {
    const staff = new Staff(s.db);
    for (const [email, live] of [['plain@l.test', false], ['live@l.test', true]] as const) {
      const { token } = await staff.grant({ email, role: 'admin', live });
      const b = browser(s, 'live');
      const r = await b.call('POST', '/dashboard/invite', { token, password: PASSWORD });
      assert.match(r.set!, /; Secure/);
      assert.deepEqual(r.body.modes, live ? ['test', 'live'] : ['test']);
      assert.equal((await b.call('GET', '/v1/routing')).status, live ? 200 : 403);
      if (live) assert.equal((await b.call('GET', '/v1/routing')).body.livemode, true);
      b.mode = 'test';
      assert.equal((await b.call('GET', '/v1/routing')).body.livemode, false);
    }
  } finally {
    await s.db.run("DELETE FROM sessions");
    await s.db.run("DELETE FROM staff WHERE email LIKE '%@l.test'");
    await s.stop();
  }
});

test('the command makes the first admin and lets a locked-out one back in', async () => {
  const file = `/tmp/hover-staff-${process.pid}.db`;
  const env = { PATH: process.env.PATH, TEST_API_KEY: KEY, DATABASE_URL: `sqlite:${file}`, BASE_URL: 'http://localhost:8080' };
  const run = (...args: string[]) => new Promise<{ code: number; out: string }>((done) => execFile(process.execPath, ['src/staff-cli.ts', ...args], { env }, (e, out, err) => done({ code: e ? Number(e.code) : 0, out: out + err })));
  try {
    assert.equal((await run()).code, 1);
    assert.match((await run('ana@x.test')).out, /role must be one of/);
    const first = await run('ana@x.test', '--name', 'Ana Silva', '--role', 'admin');
    assert.match(first.out, /Ana Silva <ana@x\.test>: admin, test mode only[^]*http:\/\/localhost:8080\/dashboard#invite=[\w-]{43}/);
    const s = await start({ DATABASE_URL: env.DATABASE_URL });
    const b = browser(s);
    await b.call('POST', '/dashboard/invite', { token: /invite=([\w-]+)/.exec(first.out)![1], password: PASSWORD });
    await s.db.run('UPDATE staff SET active = 0');
    const back = await run('ana@x.test');
    assert.match(back.out, /admin, test mode only/);
    assert.equal((await b.call('POST', '/dashboard/invite', { token: /invite=([\w-]+)/.exec(back.out)![1], password: 'another good password' })).status, 200);
    await s.stop();
  } finally {
    for (const end of ['', '-wal', '-shm']) await rm(file + end, { force: true });
  }
});

test('changes are described in words', () => {
  const known = ['a', 'b'];
  const rule = (name: string, more = {}) => ({ name, when: { country: ['DE'], currency: ['EUR'] }, route: ['a'], ...more });
  const set = (rules: object[], more = {}) => parseRuleset({ rules, checkout: 'all', ...more }, known);
  const x = set([rule('1'), rule('2'), rule('3')]);
  assert.deepEqual(describeChanges(x, set([{ route: ['a'], when: { currency: ['EUR'], country: ['DE'] }, name: '1' }, rule('2'), rule('3')])), []);
  assert.deepEqual(describeChanges(x, set([rule('3'), rule('1', { route: ['b'] }), rule('4')], { max_attempts: 2, checkout: 'best' })), ['Rule "1" changed', 'Rule "4" added', 'Rule "2" deleted', 'Order of rules changed', 'Channels to try per payment: 3 to 2', 'Checkout now shows one card option']);
  assert.deepEqual(describeChanges(DEFAULT_RULES, set([], { costs: { a: { percent: 1 } }, default: { route: ['a'] }, checkout: 'best' })), ['Route for all other payments changed', 'Channel fees changed']);
});
