import { parseArgs } from 'node:util';
import { loadConfig } from './config.ts';
import { Staff } from './core/staff.ts';
import { openDb } from './db.ts';

// npm run staff -- ana@example.com --name "Ana Silva" --role admin --live --money
try {
  const { values, positionals } = parseArgs({ allowPositionals: true, allowNegative: true, options: { name: { type: 'string' }, role: { type: 'string' }, live: { type: 'boolean' }, money: { type: 'boolean' } } });
  if (positionals.length !== 1) throw new Error('Usage: npm run staff -- <email> --name "<name>" --role <admin|editor|viewer> [--live] [--money]');
  const config = loadConfig(process.env);
  const db = await openDb(config.databaseUrl);
  try {
    const { staff, token } = await new Staff(db).grant({ email: positionals[0]!, ...values });
    console.log(`${staff.name} <${staff.email}>: ${staff.role}, ${staff.live ? 'test and live mode' : 'test mode only'}${staff.money ? ', may refund and capture' : ''}\n`);
    console.log(`Open this link to choose a password. It works once, for 3 days:\n${config.baseUrl}/dashboard#invite=${token}`);
    if (!staff.live && !config.keys.test) console.log('\nThis server runs in live mode only. Add --live, or this person cannot sign in.');
  } finally {
    await db.close();
  }
} catch (e: any) {
  console.error(e.message);
  process.exitCode = 1;
}
