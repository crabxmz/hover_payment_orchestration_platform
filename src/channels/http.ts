import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { ChannelError, type ChannelErrorKind } from '../errors.ts';

export interface Reply {
  status: number;
  body: any;
}

/**
 * HTTP for channel adapters. Unless `retry` is false, retries once on network errors and 5xx, which is
 * safe because adapters send an idempotency key with everything that changes state.
 * Returns 2xx and conclusive 4xx replies; throws ChannelError for the rest.
 */
export async function call(
  channel: string,
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string | FormData; timeoutMs?: number; retry?: boolean; understands403?: (body: any) => boolean } = {},
): Promise<Reply> {
  let uncertain = false; // an earlier try may have reached the channel
  for (let tries = 0; ; tries++) {
    let reply: Reply | undefined;
    let why = '';
    try {
      const res = await fetch(url, { method: init.method ?? 'GET', headers: init.headers, body: init.body, redirect: 'error', signal: AbortSignal.timeout(init.timeoutMs ?? 30_000) });
      const text = await res.text();
      let body: any = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {}
      reply = { status: res.status, body };
    } catch (e: any) {
      why = e.name === 'TimeoutError' ? 'timed out' : `could not be reached (${e.cause?.code ?? e.message})`;
    }
    if (reply && reply.status < 500) {
      if (reply.status === 403 && reply.body === null)
        throw new ChannelError('unavailable', 'blocked', `${channel} blocked the request before looking at our credentials (HTTP 403). Our server's address or country may not be allowed`, uncertain);
      if (reply.status === 403 && !uncertain && init.understands403?.(reply.body)) return reply;
      if (reply.status === 401) throw new ChannelError('auth', '401', `${channel} rejected our credentials (HTTP 401)`, uncertain);
      if (reply.status === 403) throw new ChannelError('auth', '403', `${channel} rejected our credentials, or our account may not do this (HTTP 403)`, uncertain);
      if (reply.status === 429) throw new ChannelError('unavailable', '429', `${channel} is rate limiting us`, uncertain);
      // 409: a request with the same idempotency key is still running over there.
      if (reply.status === 409) throw new ChannelError('unavailable', '409', `${channel} is still processing an identical request`, true);
      return reply;
    }
    uncertain = true;
    if (tries >= 1 || init.retry === false) throw new ChannelError('unavailable', reply ? String(reply.status) : 'network', `${channel} ${reply ? `returned HTTP ${reply.status}` : why}`, true);
    await new Promise((r) => setTimeout(r, 300 + Math.random() * 300));
  }
}

export const hmac = (secret: string | Buffer, data: string | Buffer, encoding: 'hex' | 'base64', algorithm = 'sha256') => createHmac(algorithm, secret).update(data).digest(encoding);

export function safeEqual(a: string, b: string): boolean {
  const h = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(h(a), h(b));
}

export const header = (headers: Record<string, string | string[] | undefined>, name: string) => {
  const v = headers[name];
  return (Array.isArray(v) ? v[0] : v) ?? '';
};

export type Send = (method: string, path: string, data?: unknown, opts?: { headers?: Record<string, string>; retry?: boolean }) => Promise<any>;

/**
 * JSON requests to one channel. GET answers null on 404. A rejected request becomes
 * a ChannelError with the message `explain` finds in the reply. A 403 counts as
 * bad credentials, unless `explain` knows better and names the `kind`.
 */
export function rest(
  name: string,
  base: string,
  headers: (method: string, path: string, body: string) => Record<string, string> | Promise<Record<string, string>>,
  explain: (body: any) => { code?: unknown; message?: unknown; declined?: boolean; kind?: ChannelErrorKind; details?: unknown } | undefined,
): Send {
  return async (method, path, data, opts = {}) => {
    const body = data === undefined ? '' : JSON.stringify(data);
    const auth = await headers(method, path, body);
    const r = await call(name, base + path, {
      method,
      headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), ...auth, ...opts.headers },
      body: body || undefined,
      retry: opts.retry,
      understands403: (b) => !!explain(b)?.kind,
    });
    if (r.status < 300) return r.body;
    if (r.status === 404 && method === 'GET') return null;
    const e = explain(r.body);
    const error = new ChannelError(e?.kind ?? (e?.declined ? 'declined' : 'invalid'), String(e?.code ?? r.status), String(e?.message ?? `${name} returned HTTP ${r.status}`));
    error.details = e?.details;
    throw error;
  };
}

/** Get a bearer token once and share it until shortly before it expires. */
export function cachedToken(fetchToken: () => Promise<{ token: string; seconds: number }>): () => Promise<string> {
  let current: Promise<{ token: string; until: number }> | undefined;
  return async () => {
    const known = await current?.catch(() => undefined);
    if (!known || known.until < Date.now()) {
      const next = fetchToken().then((t) => ({ token: t.token, until: Date.now() + (t.seconds - 60) * 1000 }));
      next.catch(() => {});
      current = next;
    }
    return (await current!).token;
  };
}

/** Our attempt keys look like pay_123:1. For channels that allow only letters, digits and dashes. */
export const dashed = (attempt: string) => attempt.replace(/[_:]/g, '-');
export const undashed = (ref: unknown) => /^pay-([0-9a-z]+)-(\d+)$/.exec(String(ref ?? ''))?.slice(1).reduce((a, b) => `pay_${a}:${b}`);

export const https = (url: string) => (url.startsWith('https://') ? url : undefined);
