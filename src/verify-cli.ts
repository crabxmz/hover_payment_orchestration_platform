// npm run verify -- stripe [--live] [--currency EUR] [--country DE] [--amount 1000]
import { parseArgs } from 'node:util';
import { Registry } from './channels/index.ts';
import type { Mode } from './channels/types.ts';
import { verifyChannel } from './verify.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { live: { type: 'boolean' }, currency: { type: 'string' }, country: { type: 'string' }, amount: { type: 'string' } },
});
const mode: Mode = values.live ? 'live' : 'test';
let ok = true;
try {
  const registry = new Registry(process.env, [mode]);
  const ids = positionals.length ? positionals : registry.enabled(mode).map((d) => d.id);
  for (const id of ids) {
    const report = await verifyChannel(registry, id, mode, { currency: values.currency, country: values.country, amount: values.amount ? Number(values.amount) : undefined });
    console.log(`\n${id} (${mode})`);
    for (const s of report.steps) console.log(`  ${{ passed: 'ok  ', failed: 'FAIL', skipped: 'skip' }[s.status]}  ${s.name.padEnd(22)} ${String(s.duration_ms).padStart(5)} ms  ${[s.reference, s.detail].filter(Boolean).join('  ')}`);
    ok &&= report.ok;
  }
} catch (e: any) {
  console.error(e.message);
  ok = false;
}
process.exitCode = ok ? 0 : 1;
