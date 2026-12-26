import { createHash } from 'node:crypto';
import { invalid } from '../errors.ts';

/**
 * Smart routing: which channel should take this payment, and which one next if it fails.
 * Everything here is pure. The service feeds it the rules, the track record and the payment.
 */
export interface Conditions {
  currency?: string[];
  country?: string[];
  capture_method?: string[];
  amount?: { gte?: number; lt?: number };
  metadata?: Record<string, string[]>;
}
export type Strategy = 'order' | 'smart';
export interface Rule {
  name: string;
  when: Conditions;
  /** Channels to try, best first. */
  route?: string[];
  /** Or: divide the payments between several routes. */
  split?: { route: string[]; weight: number }[];
  /** `order` keeps the route as written, `smart` sorts it by expected result. */
  strategy: Strategy;
}
export interface Ruleset {
  rules: Rule[];
  /** When no rule matches. Without a route: every channel that fits. */
  default: { route?: string[]; strategy: Strategy };
  /** What each channel charges, for `smart`. `fixed` is in the smallest unit of each currency. */
  costs: Record<string, { percent: number; fixed: Record<string, number> }>;
  max_attempts: number;
  /** Percentage of `smart` payments that go to another healthy channel, so that its numbers stay current. */
  explore: number;
  /** `best`: one card option, chosen by routing, next to wallets and the like. `all`: every channel. */
  checkout: 'best' | 'all';
}

export const DEFAULT_RULES: Ruleset = { rules: [], default: { strategy: 'smart' }, costs: {}, max_attempts: 3, explore: 5, checkout: 'all' };

export interface Facts {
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
  max_attempts: number;
}

// ------------------------------------------------------------------ deciding

/** A number from 0 to 1 that is always the same for the same payment, so a retry does not re-roll the dice. */
const dice = (seed: string) => createHash('sha256').update(seed).digest().readUInt32BE(0) / 2 ** 32;

export function matches(w: Conditions, f: Facts): boolean {
  if (w.currency && !w.currency.includes(f.currency)) return false;
  if (w.country && !w.country.includes(f.country ?? '')) return false;
  if (w.capture_method && !w.capture_method.includes(f.capture_method)) return false;
  if (w.amount?.gte !== undefined && f.amount < w.amount.gte) return false;
  if (w.amount?.lt !== undefined && f.amount >= w.amount.lt) return false;
  return Object.entries(w.metadata ?? {}).every(([k, values]) => values.includes(f.metadata[k] ?? ''));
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
  ctx: { channels: string[]; unfit: (channel: string) => string | null; tallies: Tally[]; unhealthy: Set<string>; failed: Set<string> },
): Plan {
  const rule = rules.rules.find((r) => matches(r.when, f));
  let route = rule ? rule.route : rules.default.route;
  if (rule?.split) {
    const total = rule.split.reduce((n, s) => n + s.weight, 0);
    let at = dice(`${f.id}:${rule.name}`) * total;
    route = (rule.split.find((s) => (at -= s.weight) < 0) ?? rule.split.at(-1)!).route;
  }
  const strategy = (rule ?? rules.default).strategy;

  const skipped: Plan['skipped'] = [];
  let options: Option[] = [];
  for (const channel of route ?? ctx.channels) {
    const reason = ctx.channels.includes(channel) ? ctx.unfit(channel) : 'is not enabled';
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
  return { rule: rule?.name ?? 'default', strategy, options, skipped, max_attempts: rules.max_attempts };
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
function list(v: unknown, at: string, ok: RegExp, fix = (s: string) => s): string[] {
  if (!Array.isArray(v) || !v.length || v.length > 250) throw invalid(`${at} must be a non-empty list`, at);
  return v.map((x) => {
    if (typeof x !== 'string' || !ok.test(x)) throw invalid(`${at} has a value that does not fit: ${JSON.stringify(x)}`, at);
    return fix(x);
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
  const upper = (s: string) => s.toUpperCase();
  const MAX = Number.MAX_SAFE_INTEGER;

  if (b.rules !== undefined && (!Array.isArray(b.rules) || b.rules.length > 200)) throw invalid('rules must be a list of up to 200 rules', 'rules');
  const rules = ((b.rules ?? []) as unknown[]).map((raw, i): Rule => {
    const at = `rules[${i}]`;
    const r = object(raw, at, ['name', 'when', 'route', 'split', 'strategy']);
    if (typeof r.name !== 'string' || !r.name.trim() || r.name.length > 100) throw invalid(`${at}.name must be text of 1 to 100 characters`, `${at}.name`);
    if (r.name === 'default') throw invalid('"default" is taken; name the rule differently', `${at}.name`);
    if ((r.route === undefined) === (r.split === undefined)) throw invalid(`${at} needs either route or split`, at);
    const w = object(r.when ?? {}, `${at}.when`, ['currency', 'country', 'capture_method', 'amount', 'metadata']);
    const when: Conditions = {};
    if (w.currency !== undefined) when.currency = list(w.currency, `${at}.when.currency`, /^[A-Za-z]{3}$/, upper);
    if (w.country !== undefined) when.country = list(w.country, `${at}.when.country`, /^[A-Za-z]{2}$/, upper);
    if (w.capture_method !== undefined) when.capture_method = list(w.capture_method, `${at}.when.capture_method`, /^(automatic|manual)$/);
    if (w.amount !== undefined) {
      const a = object(w.amount, `${at}.when.amount`, ['gte', 'lt']);
      when.amount = {};
      for (const k of ['gte', 'lt'] as const) if (a[k] !== undefined) when.amount[k] = number(a[k], `${at}.when.amount.${k}`, 0, MAX, true);
      // 5000 is $50 but ¥5,000. Comparing across currencies is almost always a mistake.
      if (when.currency?.length !== 1) throw invalid(`${at}.when.amount needs exactly one currency next to it, because amounts mean something different in each`, `${at}.when.amount`);
    }
    if (w.metadata !== undefined) {
      if (typeof w.metadata !== 'object' || w.metadata === null || Array.isArray(w.metadata)) throw invalid(`${at}.when.metadata must be an object`, `${at}.when.metadata`);
      when.metadata = Object.fromEntries(Object.entries(w.metadata).map(([k, v]) => [k, list(v, `${at}.when.metadata.${k}`, /^[^]*$/)]));
    }
    const rule: Rule = { name: r.name, when, strategy: choice(r.strategy ?? 'order', `${at}.strategy`, ['order', 'smart']) };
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

  const d = object(b.default ?? {}, 'default', ['route', 'strategy']);
  if (b.costs !== undefined && (typeof b.costs !== 'object' || b.costs === null || Array.isArray(b.costs))) throw invalid('costs must be an object', 'costs');
  const costs = Object.fromEntries(
    Object.entries(b.costs ?? {}).map(([id, raw]) => {
      const c = object(raw, `costs.${channel(id, 'costs')}`, ['percent', 'fixed']);
      const fixed = Object.entries(typeof c.fixed === 'object' && c.fixed ? c.fixed : {});
      if (c.fixed !== undefined && !fixed.length) throw invalid(`costs.${id}.fixed must name a currency, e.g. {"USD": 30}`, `costs.${id}.fixed`);
      return [id, { percent: number(c.percent ?? 0, `costs.${id}.percent`, 0, 100), fixed: Object.fromEntries(fixed.map(([k, v]) => [k.toUpperCase(), number(v, `costs.${id}.fixed.${k}`, 0, MAX, true)])) }];
    }),
  );
  return {
    rules,
    default: { ...(d.route !== undefined ? { route: route(d.route, 'default.route') } : {}), strategy: choice(d.strategy ?? (d.route ? 'order' : 'smart'), 'default.strategy', ['order', 'smart']) },
    costs,
    max_attempts: number(b.max_attempts ?? 3, 'max_attempts', 1, 10, true),
    explore: number(b.explore ?? 5, 'explore', 0, 50),
    checkout: choice(b.checkout ?? 'best', 'checkout', ['best', 'all']),
  };
}
