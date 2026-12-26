import { randomBytes } from 'node:crypto';

let last = 0;
/** Ids sort by creation time, so lists and events keep their order within a second. */
export const timedId = (prefix: string) => {
  last = Math.max(last + 1, Date.now() * 1000); // microseconds, always increasing
  return `${prefix}_${last.toString(16).padStart(14, '0')}${randomBytes(8).toString('hex')}`;
};
