export type Mode = 'test' | 'live';

/** What the customer pays with. Always a token made by the channel's own client code, never a card number. */
export interface PaymentMethod {
  token: string | Record<string, unknown>;
  /** Set when `token` is a wallet payload that the channel must unwrap. */
  type?: 'apple_pay';
  /** Channel checkout session the token belongs to, if the channel uses one. */
  session?: string;
}

export interface PaymentInfo {
  id: string;
  amount: number; // integer, minor unit
  currency: string; // ISO 4217, upper case
  capture: boolean;
  description: string;
  country: string | null;
  customer: { email?: string; first_name?: string; last_name?: string } | null;
  /** Where the channel sends the customer back to after a redirect. */
  returnUrl: string;
}

export interface CreateInput extends PaymentInfo {
  /** Unique per attempt. Use it as the channel's idempotency key AND store it on the channel's record. */
  attempt: string;
  method: PaymentMethod;
}

export interface NextAction {
  type: 'redirect' | 'sdk';
  url?: string;
  client_secret?: string;
}

export interface ChannelPayment {
  reference: string;
  status: 'succeeded' | 'authorized' | 'requires_action' | 'processing' | 'failed' | 'canceled';
  captured?: number;
  nextAction?: NextAction;
  error?: { code: string; message: string };
  /** Follow-up events the channel reported in the same breath. Only the simulator uses this. */
  events?: ChannelEvent[];
}

export interface ChannelRefund {
  reference: string | null;
  status: 'pending' | 'succeeded' | 'failed';
  error?: { code: string; message: string };
}

export type DisputeStatus = 'needs_response' | 'under_review' | 'won' | 'lost';

/** A webhook, translated. */
export type ChannelEvent =
  // A hint that a payment changed. The core re-reads the payment, so order and duplicates do not matter.
  | { type: 'payment'; reference: string; attempt?: string }
  | ({ type: 'refund'; reference: string; paymentReference: string; refundId?: string; amount: number; reason?: string } & Pick<ChannelRefund, 'status' | 'error'>)
  | { type: 'dispute'; reference: string; paymentReference: string; amount: number; currency: string; reason?: string; status: DisputeStatus; evidenceDueBy?: number };

export interface RefundInput {
  paymentReference: string;
  /** Our refund id. Use it as the idempotency key AND store it on the channel's record. */
  refundId: string;
  amount: number;
  currency: string;
  reason: 'duplicate' | 'fraudulent' | 'requested_by_customer';
}

export const EVIDENCE_CATEGORIES = ['receipt', 'shipping', 'refund_policy', 'cancellation_policy', 'customer_communication', 'service', 'other'] as const;
export interface Evidence {
  text?: string;
  files: { name: string; category: (typeof EVIDENCE_CATEGORIES)[number]; content: Buffer }[]; // PDF
  submit: boolean;
}

/**
 * One payment channel in one mode. Only `ping` and `create` are required;
 * leave out what the channel cannot do and the API reports it as unsupported.
 *
 * Throw ChannelError on failure, with `ambiguous: true` whenever the channel might have acted.
 */
export interface Channel {
  /** Check credentials without moving money. */
  ping(): Promise<void>;
  create(input: CreateInput): Promise<ChannelPayment>;
  retrieve?(reference: string): Promise<ChannelPayment | null>;
  /** Find an attempt whose response we never received. */
  findAttempt?(attempt: string): Promise<ChannelPayment | null>;
  capture?(input: { reference: string; amount: number; currency: string; key: string }): Promise<ChannelPayment>;
  void?(input: { reference: string; key: string }): Promise<ChannelPayment>;
  refund?(input: RefundInput): Promise<ChannelRefund>;
  retrieveRefund?(input: { reference: string; paymentReference: string }): Promise<ChannelRefund | null>;
  submitEvidence?(input: { reference: string; paymentReference: string; evidence: Evidence; key: string }): Promise<void>;
  acceptDispute?(input: { reference: string; key: string }): Promise<void>;
  /** Verify the signature, then translate. Throw if the signature is wrong. */
  parseWebhook?(raw: Buffer, headers: Record<string, string | string[] | undefined>): ChannelEvent[];
  /** Values the checkout page's plugin needs. Everything here is public. */
  clientConfig?(payment: PaymentInfo): Record<string, unknown>;
  /** Start a client-side session (Yuno checkout session, Apple Pay merchant session). */
  clientSession?(payment: PaymentInfo): Promise<Record<string, unknown>>;
  /** False hides the channel for this payment, e.g. unsupported country. */
  available?(payment: PaymentInfo): boolean;
  /** Wallet payloads this channel can charge, see PaymentMethod.type. */
  wallets?: NonNullable<PaymentMethod['type']>[];
  /** Set when another channel moves the money (Apple Pay). Captures, refunds and webhooks go to that one. */
  processor?: string;
}

export interface ConfigField {
  name: string; // STRIPE + TEST + secret_key -> STRIPE_TEST_SECRET_KEY
  required?: boolean;
  default?: string;
  help: string;
  /** Rejects a live key in test mode and the other way round. */
  pattern?: Record<Mode, RegExp>;
}

export interface ChannelDefinition {
  id: string;
  name: string;
  modes?: Mode[];
  config: ConfigField[];
  /** Origins the checkout plugin loads from. */
  csp?: { script?: string[]; frame?: string[]; connect?: string[]; img?: string[] };
  /** Tokens the sandbox check can pay with. Leave out if a real device or person is needed. */
  testMethods?: { success: PaymentMethod; decline: PaymentMethod };
  create(config: Record<string, string>, ctx: { mode: Mode; resolve: (id: string) => Channel | undefined }): Channel;
}
