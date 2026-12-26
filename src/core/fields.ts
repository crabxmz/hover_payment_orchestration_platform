import { invalid } from '../errors.ts';
import { exponent } from '../money.ts';

/** What a rule can look at. The rule parser, the API and the dashboard all read this list. */
export interface Field {
  id: string;
  label: string;
  group: string;
  type: 'currency' | 'country' | 'choice' | 'text' | 'money' | 'number';
  /** All allowed values of a `choice`, or suggestions for a `text`. */
  values?: string[];
  /** Only known if the merchant's server sends it in `routing_data`. */
  sent?: true;
}

const geo = 'Geography and currency';
const card = 'Card';
const kind = 'Payment method and type';
const risk = 'Business and risk';

export const FIELDS: Field[] = [
  { id: 'currency', label: 'Currency', group: geo, type: 'currency' },
  { id: 'country', label: 'Billing country', group: geo, type: 'country' },
  { id: 'shipping_country', label: 'Shipping country', group: geo, type: 'country', sent: true },
  { id: 'issuer_country', label: 'Card issuer country', group: geo, type: 'country', sent: true },
  { id: 'amount', label: 'Amount', group: 'Amount', type: 'money' },
  { id: 'card_network', label: 'Card network', group: card, type: 'choice', sent: true, values: ['visa', 'mastercard', 'amex', 'discover', 'diners', 'jcb', 'unionpay', 'maestro', 'cartes_bancaires', 'elo', 'hipercard', 'rupay', 'mada', 'eftpos', 'interac'] },
  { id: 'card_funding', label: 'Card funding', group: card, type: 'choice', sent: true, values: ['credit', 'debit', 'prepaid'] },
  { id: 'card_category', label: 'Card category', group: card, type: 'choice', sent: true, values: ['consumer', 'commercial'] },
  { id: 'payment_method_type', label: 'Payment method', group: kind, type: 'text', sent: true, values: ['card', 'apple_pay', 'google_pay', 'paypal', 'klarna', 'alipay', 'wechat_pay', 'pix', 'ideal', 'bancontact', 'upi', 'bank_transfer'] },
  { id: 'initiator', label: 'Payment type', group: kind, type: 'choice', sent: true, values: ['customer', 'merchant'] },
  { id: 'capture_method', label: 'Capture', group: kind, type: 'choice', values: ['automatic', 'manual'] },
  { id: 'item_id', label: 'Item ID', group: risk, type: 'text', sent: true },
  { id: 'item_sku', label: 'Item SKU', group: risk, type: 'text', sent: true },
  { id: 'item_category', label: 'Item category', group: risk, type: 'text', sent: true },
  { id: 'three_ds_status', label: '3D Secure result', group: risk, type: 'choice', sent: true, values: ['authenticated', 'attempted', 'failed', 'not_performed'] },
  { id: 'risk_score', label: 'Risk score', group: risk, type: 'number', sent: true },
];

export const COUNTRIES = (
  'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ ' +
  'DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP ' +
  'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ ' +
  'OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ ' +
  'UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'
).split(' ');
export const CURRENCIES = Intl.supportedValuesOf('currency');
export const catalog = () => ({ object: 'routing_fields', data: FIELDS, countries: COUNTRIES, currencies: CURRENCIES.map((code) => ({ code, exponent: exponent(code) })) });

/** Check one value of a field and bring it into its standard form. */
export function fieldValue(f: Field, v: unknown, at: string): string {
  if (typeof v !== 'string' || !v || v.length > 200) throw invalid(`${at} must be text of 1 to 200 characters`, at);
  // A country or card brand that does not exist would never match, and nobody would notice.
  const upper = v.toUpperCase();
  if (f.type === 'country') {
    if (!COUNTRIES.includes(upper)) throw invalid(`${at}: "${v}" is not a two-letter ISO 3166 country code${upper === 'UK' ? '. The United Kingdom is GB' : ''}`, at);
    return upper;
  }
  if (f.type === 'currency') {
    if (!CURRENCIES.includes(upper)) throw invalid(`${at}: "${v}" is not an ISO 4217 currency code`, at);
    return upper;
  }
  if (f.type === 'choice') {
    if (!f.values!.includes(v.toLowerCase())) throw invalid(`${at} must be one of: ${f.values!.join(', ')}`, at);
    return v.toLowerCase();
  }
  return f.id === 'payment_method_type' ? v.toLowerCase() : v;
}

export interface Item {
  id?: string;
  sku?: string;
  category?: string;
}
/** What the merchant's server knows about a payment and we cannot see. Used for routing only. */
export interface RoutingData {
  shipping_country?: string;
  issuer_country?: string;
  card_network?: string;
  card_funding?: string;
  card_category?: string;
  payment_method_type?: string;
  initiator?: string;
  three_ds_status?: string;
  risk_score?: number;
  line_items?: Item[];
}

export function parseRoutingData(v: unknown): RoutingData {
  const at = 'routing_data';
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw invalid(`${at} must be an object`, at);
  const plain = FIELDS.filter((f) => f.sent && f.type !== 'number' && !f.id.startsWith('item_'));
  const out: Record<string, unknown> = {};
  for (const [k, value] of Object.entries(v)) {
    const f = plain.find((f) => f.id === k);
    if (f) out[k] = fieldValue(f, value, `${at}.${k}`);
    else if (k === 'risk_score') {
      if (typeof value !== 'number' || !(value >= 0 && value <= 100)) throw invalid(`${at}.risk_score must be a number from 0 to 100`, `${at}.risk_score`);
      out[k] = value;
    } else if (k === 'line_items') {
      if (!Array.isArray(value) || value.length > 200) throw invalid(`${at}.line_items must be a list of up to 200 items`, `${at}.line_items`);
      out[k] = value.map((raw, i) => {
        const where = `${at}.line_items[${i}]`;
        if (typeof raw !== 'object' || raw === null) throw invalid(`${where} must be an object`, where);
        const item: Record<string, string> = {};
        for (const [name, x] of Object.entries(raw)) {
          const f = FIELDS.find((f) => f.id === `item_${name}`);
          if (!f) throw invalid(`${where} has an unknown field "${name}". Known: id, sku, category`, where);
          item[name] = fieldValue(f, x, `${where}.${name}`);
        }
        return item;
      });
    } else throw invalid(`${at} has an unknown field "${k}". Known: ${[...plain.map((f) => f.id), 'risk_score', 'line_items'].join(', ')}`, at);
  }
  return out;
}

/** The merchant's own limits for a channel, on top of what the channel itself can do. Null: no limit. */
export interface ChannelSettings {
  active: boolean;
  currencies: string[] | null;
  countries: string[] | null;
  /** Offer up to this many monthly parts. Null: do not offer. */
  installments: number | null;
}
export const NO_LIMITS: ChannelSettings = { active: true, currencies: null, countries: null, installments: null };

export function parseChannelSettings(b: Record<string, unknown>, now: ChannelSettings, takes: string[] | undefined): ChannelSettings {
  const out = { ...now };
  for (const [k, v] of Object.entries(b)) {
    if (k === 'active') {
      if (typeof v !== 'boolean') throw invalid('active must be true or false', k);
      out.active = v;
    } else if (k === 'currencies' || k === 'countries') {
      if (v !== null && (!Array.isArray(v) || !v.length || v.length > 300)) throw invalid(`${k} must be a non-empty list, or null for no limit. To stop using the channel, set active to false`, k);
      const f = FIELDS.find((f) => f.id === (k === 'currencies' ? 'currency' : 'country'))!;
      out[k] = v && [...new Set((v as unknown[]).map((x, i) => fieldValue(f, x, `${k}[${i}]`)))].sort();
      const alien = k === 'currencies' && takes && out.currencies?.find((c) => !takes.includes(c));
      if (alien) throw invalid(`This channel does not take ${alien}. It takes ${takes.join(', ')}`, k);
    } else if (k === 'installments') {
      if (v !== null && (!Number.isInteger(v) || (v as number) < 2 || (v as number) > 48)) throw invalid('installments must be a whole number from 2 to 48, or null for none', k);
      out.installments = v as number | null;
    } else throw invalid(`Unknown field "${k}". Known: active, currencies, countries, installments`, k);
  }
  return out;
}
