import { readFile } from 'node:fs/promises';
import type { Service } from './service.ts';
import type { Mode } from '../channels/types.ts';

const EEA = 'AT BE BG CY CZ DE DK EE ES FI FR GR HR HU IE IS IT LI LT LU LV MT NL NO PL PT RO SE SI SK'.split(' ');
/** A currency used in one country says where a merchant sells, if payments name no country. */
const HOME: Record<string, string> = { USD: 'US', GBP: 'GB', AUD: 'AU', CAD: 'CA', NZD: 'NZ', JPY: 'JP', INR: 'IN', MXN: 'MX', BRL: 'BR', SGD: 'SG', HKD: 'HK', KRW: 'KR', EUR: 'EEA', SEK: 'SE', DKK: 'DK', NOK: 'NO', PLN: 'PL', CZK: 'CZ', HUF: 'HU', RON: 'RO', ISK: 'IS' };

interface Update {
  id: string;
  title: string;
  summary: string;
  action: string;
  topic: string;
  effective: string | null;
  expected?: string;
  countries?: string[];
  channels?: string[];
  networks?: string[];
  sources: { name: string; url: string; official: boolean }[];
}
interface Policies {
  reviewed: string;
  updates: Update[];
}

export function checkPolicies(v: any): Policies {
  const text = (x: unknown) => typeof x === 'string' && x.length > 0 && x.length < 2000;
  const fine =
    /^\d{4}-\d\d-\d\d$/.test(v?.reviewed) &&
    Array.isArray(v.updates) &&
    v.updates.every((u: any) => text(u.id) && text(u.title) && text(u.summary) && text(u.action) && (u.effective === null || /^\d{4}-\d\d-\d\d$/.test(u.effective)) && Array.isArray(u.sources) && u.sources.length > 0 && u.sources.every((s: any) => text(s.name) && /^https:\/\//.test(s.url)));
  if (!fine) throw new Error('not a list of policy updates');
  return v;
}

let current: { at: number; policies: Policies } | undefined;
/** The list that came with this version or, with POLICY_URL, a newer one from there, looked up once a day. */
async function load(url: string | undefined): Promise<Policies> {
  if (current && Date.now() - current.at < 86400_000) return current.policies;
  let policies = checkPolicies(JSON.parse(await readFile(new URL('../../policies/updates.json', import.meta.url), 'utf8')));
  if (url) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const newer = checkPolicies(await res.json());
      if (newer.reviewed >= policies.reviewed) policies = newer;
    } catch (e: any) {
      console.warn(`policy updates from ${url}: ${e.message}. Showing the list of this version`);
    }
  }
  current = { at: Date.now(), policies };
  return policies;
}

/** Policy changes, each with the reason it concerns this merchant, or null if it does not seem to. */
export async function policies(service: Service, mode: Mode, url: string | undefined) {
  const { reviewed, updates } = await load(url);
  const live = Number(mode === 'live');
  const [seen, limits] = await Promise.all([service.db.all('SELECT DISTINCT country, currency FROM payments WHERE livemode = ? AND created > ?', [live, Math.floor(Date.now() / 1000) - 180 * 86400]), service.limits(mode)]);
  const enabled = service.registry.enabled(mode).map((d) => d.id);
  const places = new Set<string>([...seen.flatMap((s) => (s.country ? [s.country] : HOME[s.currency] ? [HOME[s.currency]!] : [])), ...enabled.flatMap((id) => limits[id]?.countries ?? [])]);
  const data = updates.map((u) => {
    const wide = (u.countries ?? []).flatMap((c) => (c === 'EEA' ? ['EEA', ...EEA] : [c]));
    const where = wide.filter((c) => places.has(c));
    const through = (u.channels ?? []).filter((c) => enabled.includes(c));
    const concerns = (!u.countries || where.length > 0) && (!u.channels || through.length > 0);
    return { ...u, concerns: concerns ? { countries: where, channels: through } : null };
  });
  data.sort((a, b) => Number(Boolean(b.concerns)) - Number(Boolean(a.concerns)) || (b.effective ?? '').localeCompare(a.effective ?? ''));
  return { object: 'list', reviewed, data, has_more: false };
}
