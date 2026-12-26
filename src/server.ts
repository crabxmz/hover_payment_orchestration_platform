import { createServer } from 'node:http';
import { createApp } from './app.ts';
import { Registry } from './channels/index.ts';
import { loadConfig } from './config.ts';
import { openDb } from './db.ts';

try {
  const config = loadConfig(process.env);
  const registry = new Registry(process.env, config.modes);
  const db = await openDb(config.databaseUrl);
  const { handler, start } = createApp(config, db, registry);
  const server = createServer(handler);
  let stop = async () => {};
  server.on('error', (e) => {
    console.error(`Cannot start: ${e.message}`);
    process.exit(1);
  });
  server.listen(config.port, () => {
    stop = start();
    console.log(`Listening on ${config.baseUrl} (${db.kind})`);
    if (process.env.TEST_DASHBOARD_PASSWORD || process.env.LIVE_DASHBOARD_PASSWORD) console.warn('  The shared dashboard password is no longer used. Give each person an account: npm run staff');
    for (const m of config.modes) console.log(`  ${m}: ${registry.enabled(m).map((d) => d.id).join(', ') || 'no channels configured'}`);
  });
  // Let running payments finish before exiting.
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => {
      server.close(() => stop().then(() => db.close()).then(() => process.exit(0)));
      server.closeIdleConnections();
    });
} catch (e: any) {
  console.error(`Cannot start: ${e.message}`);
  process.exit(1);
}
