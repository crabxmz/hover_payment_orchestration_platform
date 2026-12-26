import type { Mode } from './channels/types.ts';

export interface Config {
  port: number;
  baseUrl: string;
  databaseUrl: string;
  merchantName: string;
  /** Sites that may show the checkout inside their own pages. */
  embedOrigins: string[];
  keys: Partial<Record<Mode, string>>;
  modes: Mode[];
  /** Opens the dashboard, which manages routing and channels but moves no money. */
  dashboard: Partial<Record<Mode, string>>;
  appleDomainAssociation?: string;
}

/** The API key decides the mode, as with Stripe: a test key can never touch live channels. */
export function loadConfig(env: Record<string, string | undefined>): Config {
  const port = Number(env.PORT || 8080);
  const baseUrl = (env.BASE_URL || `http://localhost:${port}`).replace(/\/+$/, '');
  const databaseUrl = env.DATABASE_URL || 'sqlite:hover.db';
  const keys: Config['keys'] = {};
  if (env.TEST_API_KEY) keys.test = env.TEST_API_KEY;
  if (env.LIVE_API_KEY) keys.live = env.LIVE_API_KEY;
  const modes = Object.keys(keys) as Mode[];

  if (!modes.length) throw new Error('Set TEST_API_KEY, LIVE_API_KEY or both');
  for (const mode of modes) if (keys[mode]!.length < 24) throw new Error(`${mode.toUpperCase()}_API_KEY must have at least 24 characters. Make one with: openssl rand -hex 24`);
  if (keys.test === keys.live) throw new Error('TEST_API_KEY and LIVE_API_KEY must differ');
  if (keys.live) {
    if (!/^postgres(ql)?:/.test(databaseUrl)) throw new Error('Live mode needs Postgres. SQLite is for testing; set DATABASE_URL=postgres://...');
    if (!baseUrl.startsWith('https://')) throw new Error('Live mode needs an https:// BASE_URL');
  }
  const dashboard: Config['dashboard'] = {};
  for (const mode of ['test', 'live'] as const) {
    const name = `${mode.toUpperCase()}_DASHBOARD_PASSWORD`;
    const password = env[name];
    if (!password) continue;
    if (!keys[mode]) throw new Error(`${name} is set, but ${mode.toUpperCase()}_API_KEY is not`);
    if (password.length < 16) throw new Error(`${name} must have at least 16 characters. Make one with: openssl rand -hex 16`);
    if (password === keys.test || password === keys.live) throw new Error(`${name} must differ from the API keys, which can also move money`);
    dashboard[mode] = password;
  }
  if (dashboard.test && dashboard.test === dashboard.live) throw new Error('TEST_DASHBOARD_PASSWORD and LIVE_DASHBOARD_PASSWORD must differ');
  const embedOrigins = (env.EMBED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const o of embedOrigins) if (URL.parse(o)?.origin !== o) throw new Error(`EMBED_ORIGINS: "${o}" must look like https://shop.example.com, without a path`);
  if (keys.live && embedOrigins.some((o) => !o.startsWith('https://'))) throw new Error('Live mode needs https:// in EMBED_ORIGINS');
  return { dashboard, embedOrigins, port, baseUrl, databaseUrl, merchantName: env.MERCHANT_NAME || 'Checkout', keys, modes, appleDomainAssociation: env.APPLE_PAY_DOMAIN_ASSOCIATION_FILE };
}
