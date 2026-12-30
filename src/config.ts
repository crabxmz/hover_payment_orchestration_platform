import type { Mode } from './channels/types.ts';

export interface Config {
  port: number;
  baseUrl: string;
  databaseUrl: string;
  merchantName: string;
  /** Where customers can ask: an email address or a web page. */
  merchantContact?: string;
  /** The merchant's own page for managing subscriptions. Without it, customers cancel at our receipt. */
  manageUrl?: string;
  /** Sites that may show the checkout inside their own pages. */
  embedOrigins: string[];
  keys: Partial<Record<Mode, string>>;
  modes: Mode[];
  /** Where to look for a newer list of policy updates. */
  policyUrl?: string;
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
  const embedOrigins = (env.EMBED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const o of embedOrigins) if (URL.parse(o)?.origin !== o) throw new Error(`EMBED_ORIGINS: "${o}" must look like https://shop.example.com, without a path`);
  if (keys.live && embedOrigins.some((o) => !o.startsWith('https://'))) throw new Error('Live mode needs https:// in EMBED_ORIGINS');
  const contact = env.MERCHANT_CONTACT?.trim() || undefined;
  if (contact && !/^[^\s@]+@[^\s@]+\.[^\s@.]+$/.test(contact) && !/^https?:$/.test(URL.parse(contact)?.protocol ?? '')) throw new Error('MERCHANT_CONTACT must be an email address or an http(s) address');
  const manageUrl = env.SUBSCRIPTION_MANAGE_URL?.trim() || undefined;
  if (manageUrl && !/^https?:$/.test(URL.parse(manageUrl)?.protocol ?? '')) throw new Error('SUBSCRIPTION_MANAGE_URL must be an http(s) address');
  return { merchantContact: contact, manageUrl, policyUrl: env.POLICY_URL || undefined, embedOrigins, port, baseUrl, databaseUrl, merchantName: env.MERCHANT_NAME || 'Checkout', keys, modes, appleDomainAssociation: env.APPLE_PAY_DOMAIN_ASSOCIATION_FILE };
}
