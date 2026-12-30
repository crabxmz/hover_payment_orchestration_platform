export type Mode = 'test' | 'live';

/**
 * What the customer pays with. Always a token made by the channel's own client code, never a card number.
 * Empty for a channel with a hosted page: there the customer chooses on that page.
 */
export interface PaymentMethod {
  token: string | Record<string, unknown>;
  /** Set when `token` is a wallet payload that the channel must unwrap. */
  type?: 'apple_pay' | 'google_pay';
  /** Channel checkout session the token belongs to, if the channel uses one. */
  session?: string;
  /** Pay in this many monthly parts. The bank splits it; the merchant is paid at once. Left out: one payment. */
  installments?: number;
  /** For a card with two brands: the one the customer chose, e.g. `cartes_bancaires`. */
  network?: string;
}

/** What a channel tells us about the card behind a token. Never the number. */
export interface CardInfo {
  network?: string;
  funding?: string;
  category?: string;
  issuer_country?: string;
  last4?: string;
}

/** `total` and `each` in minor units, when the channel names them: some banks charge interest. */
export interface InstallmentPlan {
  count: number;
  total?: number;
  each?: number;
}

export interface PaymentInfo {
  id: string;
  amount: number; // integer, minor unit
  currency: string; // ISO 4217, upper case
  capture: boolean;
  description: string;
  country: string | null;
  customer: { email?: string; first_name?: string; last_name?: string; document?: string } | null;
  /** The most monthly parts to offer. Null: the merchant has not said. */
  maxInstallments?: number | null;
  /**
   * `first`: the customer is here and agrees to later charges; answer with a `recurringToken` for them.
   * `repeat`: nobody is here. `method.token` is such a token; if the bank wants the customer, the payment fails.
   */
  recurring?: 'first' | 'repeat';
  /** Ask the bank to make the customer confirm. The bank has the last word. Only set for channels with `threeDSecure`. */
  challenge?: boolean;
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
  /**
   * The channel's id. May change as the payment moves on, e.g. from a checkout page to the payment made on it.
   * Once authorized or succeeded it must be the id that captures, refunds and disputes use.
   */
  reference: string;
  /** `approved`: the bank said yes and the channel does not say whether it captured. The core knows what was asked for. */
  status: 'approved' | 'succeeded' | 'authorized' | 'requires_action' | 'processing' | 'failed' | 'canceled';
  /** Everything captured so far, also while `authorized` with more to come. */
  captured?: number;
  card?: CardInfo;
  /** After a `first` payment: what to charge later ones with. The channel keeps the card, this only points to it. */
  recurringToken?: string;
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
  // Only a channel that cannot be asked may send `state`, and only with a verified signature.
  | { type: 'payment'; reference: string; attempt?: string; state?: ChannelPayment }
  | ({ type: 'refund'; reference: string; paymentReference: string; refundId?: string; amount: number; reason?: string } & Pick<ChannelRefund, 'status' | 'error'>)
  /**
   * A capture or cancel the channel had accepted, and then refused. `undone`: it had even reported it as done, so that
   * this much was counted as collected and never comes.
   */
  | { type: 'operation_failed'; operation: 'capture' | 'void'; reference: string; error: { code: string; message: string }; undone?: { amount: number; currency: string; reference: string } }
  /** Money the bank took back without a chargeback. A lost chargeback needs no such event. `reference` names this one return. */
  | { type: 'return'; reference: string; paymentReference: string; amount: number; currency: string }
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
  /** Null if the channel cannot say. May also finish a payment that the customer has approved (PayPal). */
  retrieve?(reference: string): Promise<ChannelPayment | null>;
  /** Find an attempt whose response we never received. */
  findAttempt?(attempt: string): Promise<ChannelPayment | null>;
  /** Collect `amount`. `final`: nothing more will follow, so free the rest. `before`: collected earlier. */
  capture?(input: { reference: string; amount: number; currency: string; key: string; final: boolean; before: number }): Promise<ChannelPayment>;
  /** True if `capture` may be called several times for one payment. */
  multiCapture?: true;
  /** Free what is left after a partial capture, without collecting more. */
  release?(input: { reference: string; key: string; captured: number }): Promise<ChannelPayment>;
  /** Which monthly plans this card can have. Empty if none. */
  installmentPlans?(input: { payment: PaymentInfo; method: PaymentMethod }): Promise<InstallmentPlan[]>;
  /** True if `create` can ask for a 3D Secure challenge. */
  threeDSecure?: true;
  /** True if `create` understands `recurring`. */
  recurring?: true;
  /** Make a `recurringToken` useless, because it is no longer needed. */
  forget?(token: string): Promise<void>;
  /** True if the customer can type the card on our checkout, in fields that belong to the channel. Needs a plugin of its own. */
  cardForm?: true;
  void?(input: { reference: string; key: string }): Promise<ChannelPayment>;
  refund?(input: RefundInput): Promise<ChannelRefund>;
  retrieveRefund?(input: { reference: string; paymentReference: string }): Promise<ChannelRefund | null>;
  submitEvidence?(input: { reference: string; paymentReference: string; evidence: Evidence; key: string }): Promise<void>;
  acceptDispute?(input: { reference: string; key: string }): Promise<void>;
  /** Verify the signature, then translate. Throw if the signature is wrong. Unsigned webhooks may only carry hints. */
  parseWebhook?(raw: Buffer, headers: Record<string, string | string[] | undefined>): ChannelEvent[] | Promise<ChannelEvent[]>;
  /** What to answer a webhook with, if the channel insists on something. */
  webhookReply?: unknown;
  /** False if the channel ignores repeated refund requests' idempotency keys. Then we never re-send one. */
  resendRefunds?: false;
  /** Values the checkout page's plugin needs. Everything here is public. */
  clientConfig?(payment: PaymentInfo): Record<string, unknown>;
  /** Start a client-side session (Yuno checkout session, Apple Pay merchant session). */
  clientSession?(payment: PaymentInfo): Promise<Record<string, unknown>>;
  /** Wallet payloads this channel can charge, see PaymentMethod.type. */
  wallets?: NonNullable<PaymentMethod['type']>[];
  /** Set when another channel moves the money (Apple Pay). Captures, refunds and webhooks go to that one. */
  processor?: string;
  /** The currencies this account can take, if the channel tells. Payments in others are not sent there. */
  accountCurrencies?(): Promise<string[]>;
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
  /** `redirect`: the customer pays on the channel's hosted page. No token and no plugin needed. Default: `token`. */
  flow?: 'token' | 'redirect';
  /** The customer sees "a card form", not a brand. Routing may swap such channels for one another at checkout. */
  cards?: true;
  /** Fields the channel cannot do without. It is hidden for payments that lack them. */
  needs?: ('country' | 'customer.email' | 'customer.first_name' | 'customer.last_name' | 'customer.document')[];
  /** Leave out if the channel takes most currencies. */
  currencies?: string[];
  config: ConfigField[];
  /** Origins the checkout plugin loads from. */
  csp?: { script?: string[]; frame?: string[]; connect?: string[]; img?: string[] };
  /** Tokens the sandbox check can pay with. Leave out if a real device or person is needed. */
  testMethods?: { success: PaymentMethod; decline: PaymentMethod };
  create(config: Record<string, string>, ctx: { mode: Mode; webhookUrl: string; resolve: (id: string) => Channel | undefined }): Channel;
}
