import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { Registry } from '../src/channels/index.ts';
import { loadConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';

export const KEY = 'test_key_0123456789abcdef0123456789';

/** A running server on SQLite in memory, or on TEST_DATABASE_URL. */
export async function start(env: Record<string, string> = {}, { key = KEY, port = 0 } = {}) {
  const all = { TEST_API_KEY: key, SIMULATOR_TEST_WEBHOOK_SECRET: 'simsecret', DATABASE_URL: process.env.TEST_DATABASE_URL ?? ':memory:', ...env };
  const config = loadConfig(all);
  const registry = new Registry(all, config.modes);
  const db = await openDb(config.databaseUrl);
  const { handler, service, subscriptions, webhooks, upkeep, start: background } = createApp(config, db, registry);
  const server = createServer(handler).listen(port);
  await new Promise((r) => server.once('listening', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await realFetch(url + path, {
      method,
      headers: { authorization: `Bearer ${key}`, ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = text;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, body: json, headers: res.headers };
  }
  const get = (path: string, headers?: Record<string, string>) => req('GET', path, undefined, headers);
  const post = (path: string, body: unknown = {}, headers?: Record<string, string>) => req('POST', path, body, headers);
  const put = (path: string, body: unknown) => req('PUT', path, body);
  /** Create and pay in one call. */
  const pay = async (token: string, more: Record<string, unknown> = {}, channel = 'simulator') =>
    (await post('/v1/payments', { amount: 1000, currency: 'usd', channel, payment_method: { token }, ...more })).body;
  const stop = async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await db.close();
  };
  return { req, url, db, service, subscriptions, webhooks, upkeep, background, registry, get, post, put, pay, stop };
}

const realFetch = globalThis.fetch;

/** Stand in for a payment channel's API. */
export function fakeApi(answer: (c: { method: string; url: URL; headers: Headers; body: string }) => { status?: number; body: unknown } | 'timeout') {
  const calls: { method: string; url: URL; headers: Headers; body: string }[] = [];
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const c = { method: init.method ?? 'GET', url: new URL(input), headers: new Headers(init.headers), body: String(init.body ?? '') };
    calls.push(c);
    const a = answer(c);
    if (a === 'timeout') throw new DOMException('slow', 'TimeoutError');
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200 });
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = realFetch) };
}

/** An export, all of it. */
export async function whole(parts: AsyncIterable<string>) {
  let out = '';
  for await (const p of parts) out += p;
  return out;
}

export const rand = () => randomBytes(6).toString('hex');
