import { randomBytes } from 'node:crypto';
import type { Registry } from './channels/index.ts';
import type { ChannelPayment, Mode, PaymentMethod } from './channels/types.ts';
import { ApiError, ChannelError, invalid } from './errors.ts';

export interface VerifyStep {
  name: string;
  status: 'passed' | 'failed' | 'skipped';
  duration_ms: number;
  reference?: string;
  detail?: string;
}

/**
 * Run a channel through its real sandbox: credentials, purchase, refunds,
 * authorize and capture, void, decline. Talks to the channel directly and
 * writes nothing to our database. In live mode it only checks credentials.
 */
export async function verifyChannel(registry: Registry, channelId: string, mode: Mode, opts: { amount?: number; currency?: string; country?: string } = {}) {
  const def = registry.definition(channelId);
  if (!def) throw new ApiError(404, 'not_found', `No such channel: ${channelId}`);
  const ch = registry.get(channelId, mode);
  if (!ch) throw invalid(`Channel "${channelId}" is not configured in ${mode} mode`);

  const { amount = 1000, currency = 'USD', country = 'US' } = opts;
  if (amount < 2) throw invalid('amount must be at least 2, so that it can be refunded in two parts', 'amount');
  const run = `verify${randomBytes(8).toString('hex')}`;
  const steps: VerifyStep[] = [];

  async function step(name: string, fn: () => Promise<{ reference?: string | null; detail?: string } | void>) {
    const start = Date.now();
    const done = (status: VerifyStep['status'], more: Partial<VerifyStep> = {}) => steps.push({ name, status, duration_ms: Date.now() - start, ...more });
    try {
      const r = await fn();
      done('passed', { reference: r?.reference ?? undefined, detail: r?.detail });
      return true;
    } catch (e: any) {
      if (e instanceof Skip) done('skipped', { detail: e.message });
      else done('failed', { detail: e instanceof ChannelError ? `${e.message} [${e.code}]` : String(e.message ?? e) });
      return false;
    }
  }
  const expect = (p: ChannelPayment | null, ...want: ChannelPayment['status'][]) => {
    if (!p || !want.includes(p.status)) throw new Error(`expected ${want.join(' or ')}, got ${p ? p.status : 'nothing'}${p?.error ? `: ${p.error.message}` : ''}`);
    return p;
  };
  const pay = (n: number, method: PaymentMethod, capture: boolean) =>
    ch.create({ id: `${run}_${n}`, attempt: `${run}_${n}:1`, amount, currency, country, capture, method, description: 'Sandbox verification', customer: null, returnUrl: 'https://example.com/return' });

  const authenticated = await step('credentials', () => ch.ping());
  const why = !authenticated
    ? 'Credentials failed'
    : mode === 'live'
      ? 'Live mode checks credentials only; no money is moved'
      : !def.testMethods
        ? `${def.name} needs a person with a device; pay once through the checkout page`
        : null;
  const { success, decline } = def.testMethods ?? {};
  const guarded = (name: string, fn: Parameters<typeof step>[1]) =>
    step(name, async () => {
      if (why) throw new Skip(why);
      return fn();
    });

  let bought: ChannelPayment | undefined;
  await guarded('purchase', async () => (bought = expect(await pay(1, success!, true), 'succeeded')));
  await guarded('retrieve', async () => {
    if (!bought || !ch.retrieve) throw new Skip(bought ? 'Not supported' : 'No purchase to look up');
    return expect(await ch.retrieve(bought.reference), 'succeeded');
  });
  const half = Math.floor(amount / 2);
  let half1ok = false;
  for (const [name, value] of [['partial_refund', half], ['refund_remainder', amount - half]] as const)
    await guarded(name, async () => {
      if (!ch.refund) throw new Skip('Not supported');
      if (!bought) throw new Skip('No purchase to refund');
      if (name === 'refund_remainder' && !half1ok) throw new Skip('The partial refund did not complete');
      const r = await ch.refund({ paymentReference: bought.reference, refundId: `${run}_${name}`, amount: value, currency, reason: 'requested_by_customer' });
      if (r.status === 'failed') throw new Error(r.error?.message ?? 'refund failed');
      half1ok = true;
      return { reference: r.reference, detail: r.status };
    });
  await guarded('authorize_and_capture', async () => {
    if (!ch.capture) throw new Skip('Not supported');
    const a = expect(await pay(2, success!, false), 'authorized');
    return expect(await ch.capture({ reference: a.reference, amount, currency, key: `${run}_2:capture` }), 'succeeded', 'processing');
  });
  await guarded('authorize_and_void', async () => {
    if (!ch.void) throw new Skip('Not supported');
    const a = expect(await pay(3, success!, false), 'authorized');
    return expect(await ch.void({ reference: a.reference, key: `${run}_3:void` }), 'canceled', 'processing');
  });
  await guarded('decline', async () => {
    const p = expect(await pay(4, decline!, true), 'failed');
    return { reference: p.reference, detail: p.error?.code };
  });

  return { object: 'channel_verification', channel: channelId, livemode: mode === 'live', ok: steps.every((s) => s.status !== 'failed'), steps };
}

class Skip extends Error {}
