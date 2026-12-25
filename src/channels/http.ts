import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { ChannelError } from '../errors.ts';

export interface Reply {
  status: number;
  body: any;
}

/**
 * HTTP for channel adapters. Retries once on network errors and 5xx, which is
 * safe because adapters send an idempotency key with everything that changes state.
 * Returns 2xx and conclusive 4xx replies; throws ChannelError for the rest.
 */
export async function call(
  channel: string,
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string | FormData; timeoutMs?: number } = {},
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
      if (reply.status === 401 || reply.status === 403)
        throw new ChannelError('auth', String(reply.status), `${channel} rejected our credentials (HTTP ${reply.status})`, uncertain);
      if (reply.status === 429) throw new ChannelError('unavailable', '429', `${channel} is rate limiting us`, uncertain);
      // 409: a request with the same idempotency key is still running over there.
      if (reply.status === 409) throw new ChannelError('unavailable', '409', `${channel} is still processing an identical request`, true);
      return reply;
    }
    uncertain = true;
    if (tries >= 1) throw new ChannelError('unavailable', reply ? String(reply.status) : 'network', `${channel} ${reply ? `returned HTTP ${reply.status}` : why}`, true);
    await new Promise((r) => setTimeout(r, 300 + Math.random() * 300));
  }
}

export const hmac = (secret: string, data: string | Buffer, encoding: 'hex' | 'base64') => createHmac('sha256', secret).update(data).digest(encoding);

export function safeEqual(a: string, b: string): boolean {
  const h = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(h(a), h(b));
}

export const header = (headers: Record<string, string | string[] | undefined>, name: string) => {
  const v = headers[name];
  return (Array.isArray(v) ? v[0] : v) ?? '';
};
