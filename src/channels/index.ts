import { readFileSync } from 'node:fs';
import { applePay } from './apple_pay.ts';
import { adyen } from './adyen.ts';
import { airwallex } from './airwallex.ts';
import { alipay } from './alipay.ts';
import { checkoutCom } from './checkout_com.ts';
import { dlocal } from './dlocal.ts';
import { flutterwave } from './flutterwave.ts';
import { googlePay } from './google_pay.ts';
import { klarna } from './klarna.ts';
import { mercadoPago } from './mercado_pago.ts';
import { mollie } from './mollie.ts';
import { paypal } from './paypal.ts';
import { paystack } from './paystack.ts';
import { rapyd } from './rapyd.ts';
import { razorpay } from './razorpay.ts';
import { square } from './square.ts';
import { worldpay } from './worldpay.ts';
import { xendit } from './xendit.ts';
import { simulator } from './simulator.ts';
import { stripe } from './stripe.ts';
import { yuno } from './yuno.ts';
import type { Channel, ChannelDefinition, Mode } from './types.ts';

/**
 * Every channel the platform knows. To add one, write its file and list it here.
 * Wallets go after the acquirers they depend on.
 */
export const definitions: ChannelDefinition[] = [
  stripe, yuno, paypal, adyen, checkoutCom, airwallex, square, klarna, mollie, worldpay, rapyd, alipay,
  razorpay, xendit, mercadoPago, dlocal, paystack, flutterwave,
  simulator,
  applePay, googlePay,
];

export const envName = (id: string, mode: Mode, field: string) => `${id}_${mode}_${field}`.toUpperCase();

export class Registry {
  #channels = new Map<string, Channel>();
  definitions: ChannelDefinition[];

  /** Turn on every channel whose settings are present. A half-configured channel is a startup error. */
  constructor(env: Record<string, string | undefined>, modes: Mode[], defs = definitions) {
    const base = (env.BASE_URL || 'http://localhost:8080').replace(/\/+$/, '');
    this.definitions = defs;
    for (const def of defs)
      for (const mode of modes) {
        if (def.modes && !def.modes.includes(mode)) continue;
        const config: Record<string, string> = {};
        const missing: string[] = [];
        let any = false;
        for (const f of def.config) {
          const name = envName(def.id, mode, f.name);
          const file = env[`${name}_FILE`];
          const value = env[name] || (file ? readFileSync(file, 'utf8') : '');
          if (value) {
            any = true;
            config[f.name] = value;
            if (f.pattern && !f.pattern[mode].test(value)) throw new Error(`${name} does not look like a ${mode}-mode value`);
          } else if (f.default !== undefined) config[f.name] = f.default;
          else if (f.required) missing.push(name);
        }
        if (missing.length && !any) continue; // not configured at all: off
        if (missing.length) throw new Error(`${def.name} (${mode}) is missing ${missing.join(', ')}`);
        const keys = def.config.filter((f) => /webhook|hmac/.test(f.name));
        if (keys.length && !keys.some((f) => config[f.name]) && def.id !== 'simulator') this.#deaf.add(`${mode}:${def.id}`);
        this.#channels.set(`${mode}:${def.id}`, def.create(config, { mode, webhookUrl: `${base}/webhooks/${mode}/${def.id}`, resolve: (id) => this.get(id, mode) }));
      }
  }

  get(id: string, mode: Mode): Channel | undefined {
    return this.#channels.get(`${mode}:${id}`);
  }
  #deaf = new Set<string>();
  /** Can we check the channel's webhooks? Without its secret, every message from it is turned away. */
  webhookReady(id: string, mode: Mode): boolean {
    return !this.#deaf.has(`${mode}:${id}`);
  }
  #takes = new Map<string, string[]>();
  /** Ask the channels which currencies our accounts can take. Whoever does not answer keeps what was known. */
  async learnCurrencies(modes: Mode[]): Promise<void> {
    await Promise.all(modes.flatMap((mode) => this.enabled(mode).map(async ({ id }) => {
      const list = await this.get(id, mode)!.accountCurrencies?.().catch((e) => void console.warn(`${id} (${mode}): could not read the account's currencies: ${e.message}`));
      if (list?.length) this.#takes.set(`${mode}:${id}`, list);
    })));
  }
  /** What a channel takes: its own list, narrowed to what our account there can do. Null: most currencies. */
  currencies(id: string, mode: Mode): string[] | null {
    const known = this.definition(id)?.currencies;
    const account = this.#takes.get(`${mode}:${id}`);
    return account ? account.filter((c) => !known || known.includes(c)) : (known ?? null);
  }
  definition(id: string) {
    return this.definitions.find((d) => d.id === id);
  }
  enabled(mode: Mode) {
    return this.definitions.filter((d) => this.get(d.id, mode));
  }
}
