/** An error the API caller sees. */
export class ApiError extends Error {
  status: number;
  code: string;
  extra: Record<string, unknown>;
  constructor(status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const invalid = (message: string, param?: string) =>
  new ApiError(400, 'invalid_request', message, param ? { param } : {});

export type ChannelErrorKind = 'declined' | 'invalid' | 'auth' | 'unavailable';

/**
 * A failure reported by, or on the way to, a payment channel.
 *
 * `ambiguous` is the important part: true means the channel may have acted on
 * the request (timeout, 5xx). The core then never assumes failure; it leaves the
 * operation open until the channel tells us what happened.
 */
export class ChannelError extends Error {
  kind: ChannelErrorKind;
  code: string;
  ambiguous: boolean;
  /** The channel's own extra data, for the adapter to look at. */
  details?: any;
  constructor(kind: ChannelErrorKind, code: string, message: string, ambiguous = false) {
    super(message);
    this.kind = kind;
    this.code = code;
    this.ambiguous = ambiguous;
  }
}

export function toApiError(e: ChannelError, extra: Record<string, unknown> = {}): ApiError {
  const status = { declined: 402, invalid: 400, auth: 502, unavailable: 502 }[e.kind];
  const code = { declined: 'declined', invalid: 'channel_rejected_request', auth: 'channel_auth_failed', unavailable: 'channel_unavailable' }[e.kind];
  return new ApiError(status, code, e.message, { channel_code: e.code, ...extra });
}
