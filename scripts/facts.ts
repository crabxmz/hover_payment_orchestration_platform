import { readFile, writeFile } from 'node:fs/promises';
import { WEBHOOK_EVENTS } from '../src/core/webhooks.ts';

/**
 * What the website and the README claim about the product, made from what is true: the channel list in docs/channels.json,
 * the database schema and the list of webhook events. `npm run facts` writes it into both; test/facts.test.ts fails when they no longer agree.
 *
 * `sandbox` in the list says how far a channel was tried with the provider's real sandbox:
 *   payments  money moved, as far as money moves there     page  its payment page opened     login  only the login
 */
interface Channel { name: string; site: string; how: string; regions: string; pays: string; needs: string; later: string; chargebacks: string; sandbox: 'payments' | 'page' | 'login'; tested: string; short?: string }
const root = new URL('../', import.meta.url);
const read = (path: string) => readFile(new URL(path, root), 'utf8');

function put(text: string, name: string, value: string, [open, close] = ['<!-- ', ' -->']): string {
  const at = new RegExp(`(${open.replace(/[*]/g, '\\*')}${name}(?::[^>]*?)?${close.replace(/[*]/g, '\\*')})[^]*?(${open.replace(/[*]/g, '\\*')}/${name}${close.replace(/[*]/g, '\\*')})`, 'g');
  if (!at.test(text)) throw new Error(`no place for "${name}"`);
  return text.replace(at, (_, a, b) => a + value + b);
}
const html = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;');

/** Both files as they should be. */
export async function facts(): Promise<Record<string, string>> {
  const list: Channel[] = JSON.parse(await read('docs/channels.json'));
  const tables = String((await read('src/db.ts')).match(/CREATE TABLE IF NOT EXISTS/g)!.length);
  const tried = list.filter((c) => c.sandbox === 'payments');
  const row = (cells: string[]) => `| ${cells.map((c) => c || ' ').join(' | ').replace(/ {2,}/g, ' ')} |`;
  const table = [row(['Channel', 'Customer pays on', 'Needs on the payment', 'Capture later', 'Chargebacks reported', 'Tested against the real sandbox']), row(Array(6).fill('---')), ...list.map((c) => row([c.name, c.pays, c.needs, c.later, c.chargebacks, c.tested]))].join('\n');
  const line = (name: string, text: string) => `    <li><b>${html(name)}</b><span>${html(text)}</span></li>`;
  const known = [...tried, ...list.filter((c) => c.sandbox !== 'payments' && c.short)];
  const rest = list.filter((c) => !known.includes(c));
  const proof = [...known.map((c) => line(c.site, c.short ?? c.tested)), line(`The other ${rest.length}`, `${rest.map((c) => c.site).join(', ')}: their servers were reached, but without an account. Payment calls ran only against our own stand-ins, so check them with your keys first`)].join('\n');

  let readme = put(await read('README.md'), 'channels', `\n${table}\n`);
  readme = put(readme, 'tables', tables);
  const kinds = [...new Set(WEBHOOK_EVENTS.map((e) => e.split('.')[0]!))];
  readme = put(readme, 'events', `\n${kinds.map((k) => `- ${WEBHOOK_EVENTS.filter((e) => e.startsWith(`${k}.`)).map((e) => `\`${e}\``).join(', ')}`).join('\n')}\n`);
  let site = put(await read('site/index.html'), 'proof', `\n${proof}\n`);
  for (const [k, v] of [['tables', tables], ['count', String(list.length)], ['sandboxed', String(tried.length)]] as const) site = put(site, k, v);
  site = put(site, 'channels', JSON.stringify(list.map((c) => [c.site, c.how, c.regions])), ['/* ', ' */']);
  return { 'README.md': readme, 'site/index.html': site };
}

if (process.argv[1] === import.meta.filename) for (const [path, text] of Object.entries(await facts())) await writeFile(new URL(path, root), text);
