import { invalid } from './errors.ts';

// ISO 4217 currencies whose minor unit is not 1/100.
const ZERO = new Set('BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF'.split(' '));
const THREE = new Set('BHD IQD JOD KWD LYD OMR TND'.split(' '));

/** Decimal places of a currency. Amounts in this system are always integers in the minor unit. */
export const exponent = (currency: string) => (ZERO.has(currency) ? 0 : THREE.has(currency) ? 3 : 2);

/** 1050 USD -> 10.5, for channels that take decimal amounts. */
export const toDecimal = (amount: number, currency: string) =>
  Number((amount / 10 ** exponent(currency)).toFixed(exponent(currency)));

/** 1050 USD -> "10.50" */
export const toDecimalString = (amount: number, currency: string) => toDecimal(amount, currency).toFixed(exponent(currency));

export const fromDecimal = (value: number, currency: string) => Math.round(value * 10 ** exponent(currency));

/** Convert between our exponent and the one a channel uses for the same currency. */
export function rescale(amount: number, from: number, to: number): number {
  const out = to >= from ? amount * 10 ** (to - from) : amount / 10 ** (from - to);
  if (!Number.isSafeInteger(out)) throw invalid('This channel cannot represent that amount in this currency', 'amount');
  return out;
}
