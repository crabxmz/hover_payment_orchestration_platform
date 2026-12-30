import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { facts } from '../scripts/facts.ts';
import { definitions } from '../src/channels/index.ts';

test('the website and the README say what the code does', async () => {
  for (const [path, text] of Object.entries(await facts())) assert.ok((await readFile(new URL(`../${path}`, import.meta.url), 'utf8')) === text, `${path} is out of date. Run: npm run facts`);
  const names = JSON.parse(await readFile(new URL('../docs/channels.json', import.meta.url), 'utf8')).map((c: any) => c.site);
  assert.equal(names.length, definitions.filter((d) => d.id !== 'simulator').length, 'a channel is missing from docs/channels.json');
  assert.equal(new Set(names).size, names.length);
});

test('every sentence of the checkout has all its languages, with the same blanks', async () => {
  const read = (f: string) => readFile(new URL(`../public/${f}`, import.meta.url), 'utf8');
  const words = await read('i18n.js');
  const table = new Map([...words.matchAll(/^  '((?:[^'\\]|\\.)+)': \[(.*)\],$/gm)].map((m) => [m[1]!, [...m[2]!.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((x) => x[1]!)]));
  assert.ok(table.size > 100);
  const blanks = (s: string) => [...s.matchAll(/\{\w+\}/g)].map(String).sort().join();
  for (const [en, others] of table) {
    assert.equal(others.length, 5, en);
    for (const o of others) assert.equal(blanks(o), blanks(en), `${en} / ${o}`);
  }
  const channels = ['apple_pay', 'checkout_com', 'google_pay', 'mercado_pago', 'redirect', 'stripe', 'yuno'].map((c) => `channels/${c}.js`);
  for (const f of ['pay.js', 'card.js', ...channels]) for (const m of (await read(f)).matchAll(/(?<![\w.])(?:t|problem)\('((?:[^'\\]|\\.)+)'/g)) assert.ok(table.has(m[1]!), `${f}: "${m[1]}" is not translated`);
});

test('the README explains every error code, and none that does not exist', async () => {
  const src = new URL('../src/', import.meta.url);
  const code = (await Promise.all((await readdir(src, { recursive: true })).filter((f) => f.endsWith('.ts')).map((f) => readFile(new URL(f, src), 'utf8')))).join('\n');
  const used = new Set([...code.matchAll(/new ApiError\([^,]+, '(\w+)'/g)].map((m) => m[1]!));
  for (const c of ['channel_rejected_request', 'channel_auth_failed']) used.add(c);
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  const part = readme.slice(readme.indexOf('\n### Errors\n'), readme.indexOf('\n### Money the bank takes back\n'));
  const table = part.split('\n').filter((l) => l.startsWith('| `') && !l.startsWith('| `code`')).flatMap((l) => l.split('|')[1]!.match(/\w+/g)!);
  const others = part.slice(part.indexOf('Only the dashboard')).match(/`(\w+)`/g)!.map((x) => x.slice(1, -1));
  assert.deepEqual([...table, ...others].sort(), [...used].sort());
});
