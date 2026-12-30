import { createHash } from 'node:crypto';
import { invalid } from '../errors.ts';
import { toDecimalString } from '../money.ts';
import { FIELDS, fieldValue, type RoutingData } from './fields.ts';

/**
 * Smart routing: which channel should take this payment, and which one next if it fails.
 * Everything here is pure. The service feeds it the rules, the track record and the payment.
 */
export interface Range {
  gte?: number;
  lt?: number;
}
export type Conditions = {
  amount?: Range;
  risk_score?: Range;
  metadata?: Record<string, string[]>;
} & { [field: string]: string[] | Range | Record<string, string[]> | undefined };
export type Strategy = 'order' | 'smart';
/** When to ask the bank for a 3D Secure challenge: never on our own account, always, or once a card was declined. */
export type ThreeDSecure = 'automatic' | 'challenge' | 'after_decline';
export const THREE_D_SECURE: ThreeDSecure[] = ['automatic', 'challenge', 'after_decline'];
export interface Rule {
  name: string;
  /** False: kept, but skipped. */
  active?: boolean;
  when: Conditions;
  /** Channels to try, best first. */
  route?: string[];
  /** Or: divide the payments between several routes. */
  split?: { route: string[]; weight: number }[];
  /** `order` keeps the route as written, `smart` sorts it by expected result. */
  strategy: Strategy;
  three_d_secure?: ThreeDSecure;
}
export interface Ruleset {
  rules: Rule[];
  /** When no rule matches. Without a route: every channel that fits. */
  default: { route?: string[]; strategy: Strategy; three_d_secure?: ThreeDSecure };
  /** What each channel charges, for `smart`. `fixed` is in the smallest unit of each currency. */
  costs: Record<string, { percent: number; fixed: Record<string, number> }>;
  max_attempts: number;
  /** Percentage of `smart` payments that go to another healthy channel, so that its numbers stay current. */
  explore: number;
  /** `best`: one card option, chosen by routing, next to wallets and the like. `all`: every channel. */
  checkout: 'best' | 'all';
}

export const DEFAULT_RULES: Ruleset = { rules: [], default: { strategy: 'smart' }, costs: {}, max_attempts: 3, explore: 5, checkout: 'best' };

export interface Facts extends RoutingData {
  id: string;
  amount: number;
  currency: string;
  country: string | null;
  capture_method: string;
  metadata: Record<string, string>;
}
export interface Tally {
  channel: string;
  currency: string;
  country: string | null;
  approved: number;
  declined: number;
}
export interface Option {
  channel: string;
  /** Expected share of the amount that reaches you: approval rate x (1 - cost). Only with `smart`. */
  score?: number;
  approval_rate?: number;
  /** Moved to the front to keep its numbers current, see `explore`. */
  explored?: true;
  /** Set if the channel was moved to the end. */
  demoted?: 'unhealthy' | 'failed_before';
}
export interface Plan {
  rule: string;
  strategy: Strategy;
  options: Option[];
  skipped: { channel: string; reason: string }[];
  /** The rules before it that did not match: the first condition that failed, and what the payment has there. */
  passed: { rule: string; field: string | null; value: string | number | null }[];
  max_attempts: number;
  /** Whether the next card payment asks for a challenge. */
  three_d_secure: 'automatic' | 'challenge';
}

/** What changed between two rulesets, in words, for the change log. */
export function describeChanges(a: Ruleset, b: Ruleset): string[] {
  const same = (x: unknown, y: unknown) => stable(x) === stable(y);
  const out: string[] = [];
  const old = new Map(a.rules.map((r) => [r.name, r]));
  for (const r of b.rules) {
    const was = old.get(r.name);
    if (!was) {
      out.push(`Rule "${r.name}" added`);
      continue;
    }
    const { active: on = true, ...now } = r;
    const { active: wasOn = true, ...before } = was;
    if (!same(now, before)) out.push(`Rule "${r.name}" changed`);
    if (on !== wasOn) out.push(`Rule "${r.name}" switched ${on ? 'on' : 'off'}`);
  }
  for (const r of a.rules) if (!b.rules.some((x) => x.name === r.name)) out.push(`Rule "${r.name}" deleted`);
  const order = (from: Ruleset, other: Ruleset) => from.rules.map((r) => r.name).filter((n) => other.rules.some((r) => r.name === n));
  if (!same(order(a, b), order(b, a))) out.push('Order of rules changed');
  if (!same(a.default, b.default)) out.push('Route for all other payments changed');
  for (const id of [...new Set([...Object.keys(a.costs), ...Object.keys(b.costs)])].sort()) {
    const [was, is] = [a.costs[id], b.costs[id]];
    if ((was?.percent ?? 0) !== (is?.percent ?? 0)) out.push(`Fee of ${id}: ${was?.percent ?? 0}% to ${is?.percent ?? 0}%`);
    for (const c of [...new Set([...Object.keys(was?.fixed ?? {}), ...Object.keys(is?.fixed ?? {})])].sort()) {
      const say = (n: number | undefined) => (n === undefined ? 'none' : toDecimalString(n, c));
      if (was?.fixed[c] !== is?.fixed[c]) out.push(`Fixed fee of ${id} in ${c}: ${say(was?.fixed[c])} to ${say(is?.fixed[c])}`);
    }
  }
  if (a.max_attempts !== b.max_attempts) out.push(`Channels to try per payment: ${a.max_attempts} to ${b.max_attempts}`);
  if (a.explore !== b.explore) out.push(`Payments used to compare channels: ${a.explore}% to ${b.explore}%`);
  if (a.checkout !== b.checkout) out.push(b.checkout === 'best' ? 'Checkout now shows one card option' : 'Checkout now shows every channel');
  return out;
}
/** JSON that does not depend on the order of an object's fields. */
const stable = (v: unknown): string =>
  JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

// ------------------------------------------------------------------ deciding

/** A number from 0 to 1 that is always the same for the same payment, so a retry does not re-roll the dice. */
const dice = (seed: string) => createHash('sha256').update(seed).digest().readUInt32BE(0) / 2 ** 32;

/** What the payment has in a field. Several values for items, none if it is not known. */
function values(f: Facts, field: string): (string | number)[] {
  const v = field.startsWith('item_')
    ? f.line_items?.map((i) => i[field.slice(5) as 'id'])
    : field.startsWith('metadata.') ? f.metadata[field.slice(9)] : field === 'initiator' ? (f.initiator ?? 'customer') : (f as any)[field];
  return [v].flat().filter((x) => x !== undefined && x !== null);
}

/** The first condition the payment does not meet, or null if it meets all. A field we know nothing about is never met. */
export function mismatch(w: Conditions, f: Facts): string | null {
  const { metadata, ...rest } = w;
  for (const [field, want] of [...Object.entries(rest), ...Object.entries(metadata ?? {}).map(([k, v]) => [`metadata.${k}`, v] as const)]) {
    if (want === undefined) continue;
    const has = values(f, field);
    const met = Array.isArray(want) ? has.some((v) => want.includes(v as string)) : has.some((v) => (v as number) >= ((want as Range).gte ?? -Infinity) && (v as number) < ((want as Range).lt ?? Infinity));
    if (!met) return field;
  }
  return null;
}

const TRUST = 20; // how many payments it takes before a number outweighs the broader one behind it
const START = 0.8; // what we expect of a channel we know nothing about

/**
 * Approval rate for this kind of payment. Narrow numbers (channel + currency + country)
 * are the most telling but the scarcest, so each level leans on the broader one until it
 * has enough payments of its own.
 */
export function approvalRate(tallies: Tally[], channel: string, f: Pick<Facts, 'currency' | 'country'>): number {
  const own = tallies.filter((t) => t.channel === channel);
  const levels = [own, own.filter((t) => t.currency === f.currency), own.filter((t) => t.currency === f.currency && t.country === f.country)];
  return levels.reduce((rate, rows) => {
    const approved = rows.reduce((n, t) => n + t.approved, 0);
    const total = rows.reduce((n, t) => n + t.approved + t.declined, 0);
    return (approved + rate * TRUST) / (total + TRUST);
  }, START);
}

const round = (n: number) => Math.round(n * 1e4) / 1e4;

export function plan(
  rules: Ruleset,
  f: Facts,
  ctx: { channels: string[]; challenge?: (rule: ThreeDSecure) => boolean; unfit: (channel: string, challenge: boolean) => string | null; tallies: Tally[]; unhealthy: Set<string>; failed: Set<string> },
): Plan {
  const passed: Plan['passed'] = [];
  const rule = rules.rules.find((r) => {
    const field = r.active === false ? null : mismatch(r.when, f);
    if (r.active !== false && field === null) return true;
    passed.push({ rule: r.name, field, value: field === null ? null : values(f, field).join(', ') || null });
  });
  let route = rule ? rule.route : rules.default.route;
  if (rule?.split) {
    const total = rule.split.reduce((n, s) => n + s.weight, 0);
    let at = dice(`${f.id}:${rule.name}`) * total;
    route = (rule.split.find((s) => (at -= s.weight) < 0) ?? rule.split.at(-1)!).route;
  }
  const strategy = (rule ?? rules.default).strategy;
  const challenge = ctx.challenge?.((rule ?? rules.default).three_d_secure ?? 'automatic') ?? false;

  const skipped: Plan['skipped'] = [];
  let options: Option[] = [];
  for (const channel of route ?? ctx.channels) {
    const reason = ctx.channels.includes(channel) ? ctx.unfit(channel, challenge) : 'is not enabled';
    if (reason) skipped.push({ channel, reason });
    else options.push({ channel });
  }

  if (strategy === 'smart') {
    for (const o of options) {
      const rate = approvalRate(ctx.tallies, o.channel, f);
      const c = rules.costs[o.channel];
      const cost = c ? c.percent / 100 + (c.fixed[f.currency] ?? 0) / f.amount : 0;
      Object.assign(o, { approval_rate: round(rate), score: round(rate * Math.max(0, 1 - cost)) });
    }
    options.sort((a, b) => b.score! - a.score!);
    const others = options.slice(1).filter((o) => !ctx.unhealthy.has(o.channel) && !ctx.failed.has(o.channel));
    const d = (dice(`${f.id}:explore`) * 100) / rules.explore; // below 1 for the chosen few, and then evenly spread
    if (others.length && d < 1) {
      const pick = others[Math.floor(d * others.length)]!;
      options = [{ ...pick, explored: true }, ...options.filter((o) => o !== pick)];
    }
  }
  // Troubled channels go last instead of out: if all are in trouble, trying one still beats refusing the customer.
  for (const o of options) if (ctx.failed.has(o.channel)) o.demoted = 'failed_before'; else if (ctx.unhealthy.has(o.channel)) o.demoted = 'unhealthy';
  options = [...options.filter((o) => !o.demoted), ...options.filter((o) => o.demoted === 'unhealthy'), ...options.filter((o) => o.demoted === 'failed_before')];
  return { rule: rule?.name ?? 'default', strategy, options, skipped, passed, max_attempts: rules.max_attempts, three_d_secure: challenge ? 'challenge' : 'automatic' };
}

/**
 * Declines that another channel would only repeat: the card or the account is the problem,
 * not the route. Trying these again elsewhere costs fees and looks like card testing.
 */
const HARD = /stolen|lost.?card|pick.?up|fraud|security.?violation|blocked|restricted|closed.?account|expired|insufficient|not.?enough|balance|limit.?exceeded|invalid.?(number|card|account|cvc|cvv|expir)|incorrect|cvc|cvv|authenticat|3d.?s|revo(k|cation)|customer.?cancel|cancell?ed/i;
export const isHardDecline = (code: unknown, message: unknown) => HARD.test(`${code ?? ''} ${message ?? ''}`);

// ---------------------------------------------------------------- validation
// Strict on purpose: a misspelled field that is silently ignored would send money the wrong way.

function object(v: unknown, at: string, keys: string[]): Record<string, any> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw invalid(`${at} must be an object`, at);
  for (const k of Object.keys(v)) if (!keys.includes(k)) throw invalid(`${at} has an unknown field "${k}". Known: ${keys.join(', ')}`, at);
  return v;
}
function list(v: unknown, at: string, ok: RegExp): string[] {
  if (!Array.isArray(v) || !v.length || v.length > 250) throw invalid(`${at} must be a non-empty list`, at);
  return v.map((x) => {
    if (typeof x !== 'string' || !ok.test(x)) throw invalid(`${at} has a value that does not fit: ${JSON.stringify(x)}`, at);
    return x;
  });
}
function number(v: unknown, at: string, min: number, max: number, whole = false): number {
  if (typeof v !== 'number' || !(v >= min && v <= max) || (whole && !Number.isInteger(v))) throw invalid(`${at} must be a ${whole ? 'whole ' : ''}number from ${min} to ${max}`, at);
  return v;
}
function choice<T extends string>(v: unknown, at: string, of: T[]): T {
  if (!of.includes(v as T)) throw invalid(`${at} must be one of: ${of.join(', ')}`, at);
  return v as T;
}

export function parseRuleset(body: unknown, known: string[]): Ruleset {
  const b = object(body, 'routing', ['rules', 'default', 'costs', 'max_attempts', 'explore', 'checkout']);
  const channel = (id: string, at: string) => {
    if (!known.includes(id)) throw invalid(`${at}: channel "${id}" is not enabled. Enabled: ${known.join(', ')}`, at);
    return id;
  };
  const route = (v: unknown, at: string) => {
    const r = list(v, at, /./).map((c) => channel(c, at));
    if (new Set(r).size !== r.length) throw invalid(`${at} names a channel twice`, at);
    return r;
  };
  const MAX = Number.MAX_SAFE_INTEGER;

  if (b.rules !== undefined && (!Array.isArray(b.rules) || b.rules.length > 200)) throw invalid('rules must be a list of up to 200 rules', 'rules');
  const rules = ((b.rules ?? []) as unknown[]).map((raw, i): Rule => {
    const at = `rules[${i}]`;
    const r = object(raw, at, ['name', 'active', 'when', 'route', 'split', 'strategy', 'three_d_secure']);
    if (typeof r.name !== 'string' || !r.name.trim() || r.name.length > 100) throw invalid(`${at}.name must be text of 1 to 100 characters`, `${at}.name`);
    if (r.name === 'default') throw invalid('"default" is taken; name the rule differently', `${at}.name`);
    if ((r.route === undefined) === (r.split === undefined)) throw invalid(`${at} needs either route or split`, at);
    const w = object(r.when ?? {}, `${at}.when`, [...FIELDS.map((f) => f.id), 'metadata']);
    const when: Conditions = {};
    for (const f of FIELDS) {
      const v = w[f.id];
      const here = `${at}.when.${f.id}`;
      if (v === undefined) continue;
      if (f.type !== 'money' && f.type !== 'number') {
        when[f.id] = list(v, here, /./).map((x) => fieldValue(f, x, here));
        continue;
      }
      const raw = object(v, here, ['gte', 'lt']);
      const range: Range = {};
      for (const k of ['gte', 'lt'] as const) if (raw[k] !== undefined) range[k] = number(raw[k], `${here}.${k}`, 0, f.type === 'money' ? MAX : 101, f.type === 'money');
      if (range.gte === undefined && range.lt === undefined) throw invalid(`${here} needs gte, lt or both`, here);
      if (range.gte !== undefined && range.lt !== undefined && range.gte >= range.lt) throw invalid(`${here}: gte must be below lt, or nothing ever matches`, here);
      when[f.id] = range;
    }
    if (when.amount) {
      // 5000 is $50 but ¥5,000. Comparing across currencies is almost always a mistake.
      if ((when.currency as string[] | undefined)?.length !== 1) throw invalid(`${at}.when.amount needs exactly one currency next to it, because amounts mean something different in each`, `${at}.when.amount`);
    }
    if (w.metadata !== undefined) {
      if (typeof w.metadata !== 'object' || w.metadata === null || Array.isArray(w.metadata)) throw invalid(`${at}.when.metadata must be an object`, `${at}.when.metadata`);
      when.metadata = Object.fromEntries(Object.entries(w.metadata).map(([k, v]) => [k, list(v, `${at}.when.metadata.${k}`, /^[^]*$/)]));
    }
    const rule: Rule = { name: r.name, when, strategy: choice(r.strategy ?? 'order', `${at}.strategy`, ['order', 'smart']) };
    if (r.active !== undefined && typeof r.active !== 'boolean') throw invalid(`${at}.active must be true or false`, `${at}.active`);
    if (r.active === false) rule.active = false;
    if (r.three_d_secure !== undefined && choice(r.three_d_secure, `${at}.three_d_secure`, THREE_D_SECURE) !== 'automatic') rule.three_d_secure = r.three_d_secure;
    if (r.route !== undefined) rule.route = route(r.route, `${at}.route`);
    else {
      if (!Array.isArray(r.split) || r.split.length < 2) throw invalid(`${at}.split must list at least two routes`, `${at}.split`);
      rule.split = r.split.map((s: unknown, k: number) => {
        const o = object(s, `${at}.split[${k}]`, ['route', 'weight']);
        return { route: route(o.route, `${at}.split[${k}].route`), weight: number(o.weight, `${at}.split[${k}].weight`, 1, 10_000, true) };
      });
    }
    return rule;
  });
  if (new Set(rules.map((r) => r.name)).size !== rules.length) throw invalid('Every rule needs its own name', 'rules');

  const d = object(b.default ?? {}, 'default', ['route', 'strategy', 'three_d_secure']);
  const ask = choice(d.three_d_secure ?? 'automatic', 'default.three_d_secure', THREE_D_SECURE);
  if (b.costs !== undefined && (typeof b.costs !== 'object' || b.costs === null || Array.isArray(b.costs))) throw invalid('costs must be an object', 'costs');
  const costs = Object.fromEntries(
    Object.entries(b.costs ?? {}).map(([id, raw]) => {
      const c = object(raw, `costs.${channel(id, 'costs')}`, ['percent', 'fixed']);
      const fixed = Object.entries(typeof c.fixed === 'object' && c.fixed ? c.fixed : {});
      if (c.fixed !== undefined && (typeof c.fixed !== 'object' || c.fixed === null || Array.isArray(c.fixed))) throw invalid(`costs.${id}.fixed must name a currency, e.g. {"USD": 30}`, `costs.${id}.fixed`);
      for (const [k] of fixed) if (!Intl.supportedValuesOf('currency').includes(k.toUpperCase())) throw invalid(`costs.${id}.fixed: "${k}" is not an ISO 4217 currency`, `costs.${id}.fixed.${k}`);
      return [id, { percent: number(c.percent ?? 0, `costs.${id}.percent`, 0, 100), fixed: Object.fromEntries(fixed.map(([k, v]) => [k.toUpperCase(), number(v, `costs.${id}.fixed.${k}`, 0, MAX, true)])) }];
    }),
  );
  return {
    rules,
    default: { ...(d.route !== undefined ? { route: route(d.route, 'default.route') } : {}), strategy: choice(d.strategy ?? (d.route ? 'order' : 'smart'), 'default.strategy', ['order', 'smart']), ...(ask === 'automatic' ? {} : { three_d_secure: ask }) },
    costs,
    max_attempts: number(b.max_attempts ?? 3, 'max_attempts', 1, 10, true),
    explore: number(b.explore ?? 5, 'explore', 0, 50),
    checkout: choice(b.checkout ?? 'best', 'checkout', ['best', 'all']),
  };
}
