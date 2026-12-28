import { randomBytes } from 'node:crypto';
import { exponent } from './money.ts';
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

  // Regional channels are checked in a currency and country they know.
  const own = await ch.accountCurrencies?.().catch(() => undefined);
  const currency = opts.currency ?? (own?.length && !own.includes('USD') ? own[0]! : def.currencies?.includes('USD') === false || channelId === 'razorpay' ? def.currencies![0]! : channelId === 'dlocal' ? 'BRL' : 'USD');
  const country = opts.country ?? COUNTRY[currency] ?? 'US';
  const amount = opts.amount ?? (exponent(currency) === 0 || ['IDR', 'VND', 'NGN', 'ARS', 'COP'].includes(currency) ? 1_000_000 : 1000);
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
    ch.create({ id: `${run}_${n}`, attempt: `${run}_${n}:1`, amount, currency, country, capture, method, description: 'Sandbox verification', customer: { email: 'test@example.com', first_name: 'Test', last_name: 'Customer', document: DOCUMENT[country] ?? '53033315550' }, returnUrl: 'https://example.com/return' });

  const authenticated = await step('credentials', () => ch.ping());
  const why = !authenticated
    ? 'Credentials failed'
    : mode === 'live'
      ? 'Live mode checks credentials only; no money is moved'
      : !def.testMethods
        ? `${def.name} needs a person to pay; do it once through the checkout page`
        : null;
  const { success, decline } = def.testMethods ?? {};
  const guarded = (name: string, fn: Parameters<typeof step>[1]) =>
    step(name, async () => {
      if (why) throw new Skip(why);
      return fn();
    });

  if (def.flow === 'redirect') {
    let page: ChannelPayment | undefined;
    const open = (fn: Parameters<typeof step>[1]) => async () => {
      if (!authenticated || mode === 'live') throw new Skip(authenticated ? why! : 'Credentials failed');
      return fn();
    };
    await step('open_payment_page', open(async () => {
      page = expect(await pay(9, { token: '' }, true), 'requires_action');
      if (!page.nextAction?.url?.startsWith('https://')) throw new Error('the channel sent no page to redirect to');
      return { reference: page.reference, detail: page.nextAction.url };
    }));
    await step('read_unpaid_payment', open(async () => {
      if (!page || !ch.retrieve) throw new Skip('No page to look up');
      return expect(await ch.retrieve(page.reference), 'requires_action');
    }));
    await step('close_payment_page', open(async () => {
      if (!page || !ch.void) throw new Skip(page ? 'This channel cannot close a page; it expires by itself' : 'No page to close');
      const closed = await ch.void({ reference: page.reference, key: `${run}_9:void` }).catch((e) => {
        if (e instanceof ChannelError && e.code === 'page_open') throw new Skip(e.message);
        throw e;
      });
      return expect(closed, 'canceled');
    }));
  }

  let bought: ChannelPayment | undefined;
  await guarded('purchase', async () => (bought = expect(await pay(1, success!, true), 'succeeded')));
  await guarded('retrieve', async () => {
    if (!bought || !ch.retrieve) throw new Skip(bought ? 'Not supported' : 'No purchase to look up');
    const p = await ch.retrieve(bought.reference);
    if (!p) throw new Skip('This channel reports payments by webhook only');
    return expect(p, 'succeeded');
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
    return expect(await ch.capture({ reference: a.reference, amount, currency, key: `${run}_2:capture`, final: true, before: 0 }), 'succeeded', 'processing');
  });
  if (ch.multiCapture)
    await guarded('capture_in_two_parts', async () => {
      const a = expect(await pay(5, success!, false), 'authorized');
      const first = await ch.capture!({ reference: a.reference, amount: half, currency, key: `${run}_5:first`, final: false, before: 0 }).catch((e) => {
        // The account or the card may not allow it. That is a limit to know about, not a fault.
        if (e instanceof ChannelError && e.kind === 'invalid') throw new Skip(`Not available on this account: ${e.message}`);
        throw e;
      });
      expect(first, 'authorized', 'processing');
      return expect(await ch.capture!({ reference: a.reference, amount: amount - half, currency, key: `${run}_5:second`, final: true, before: half }), 'succeeded', 'processing');
    });
  await guarded('authorize_and_void', async () => {
    if (!ch.void || !ch.capture) throw new Skip('Not supported');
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

const COUNTRY: Record<string, string> = { USD: 'US', EUR: 'DE', GBP: 'GB', INR: 'IN', IDR: 'ID', PHP: 'PH', ARS: 'AR', BRL: 'BR', MXN: 'MX', COP: 'CO', CLP: 'CL', PEN: 'PE', NGN: 'NG', GHS: 'GH', KES: 'KE', ZAR: 'ZA', SGD: 'SG', MYR: 'MY', JPY: 'JP' };
/** Made-up tax ids that pass the format check. */
const DOCUMENT: Record<string, string> = { BR: '53033315550', AR: '20123456786', MX: 'GODE561231GR8', CO: '1032456789' };
