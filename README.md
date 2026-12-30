# Hover Payment Orchestration Platform

One small payments API in front of many payment channels. Take a payment, refund it, void it and handle chargebacks with the same calls, whichever channel moves the money.

- **20 channels:** Stripe, Yuno, PayPal, Adyen, Checkout.com, Airwallex, Square, Klarna, Mollie, Worldpay, Rapyd, Alipay, Razorpay, Xendit, Mercado Pago, dLocal, Paystack, Flutterwave, Apple Pay and Google Pay, plus a built-in simulator that needs no account
- **Smart routing:** rules, traffic splits, automatic choice by approval rate and cost, and fallback to the next channel
- **Small:** Node 22 running TypeScript directly, no build step, no web framework, one dependency (`pg`)
- **Frontend:** one checkout page, as a link or inside your own site with `<hover-checkout>`, and a [dashboard](#dashboard) to follow payments, answer chargebacks, check payouts and route by drag and drop
- **Card forms** that send the number straight to the channel, with installments and a choice of brand on dual-branded cards
- **Recurring payments** and subscriptions with the token a channel returns; no card is stored
- **Webhooks** to your own server: signed, retried, with a log
- **Database:** <!-- tables -->18<!-- /tables --> tables, on Postgres, or on SQLite for testing

## Start

You need Node 22.18 or newer.

```sh
git clone https://github.com/crabxmz/hover_payment_orchestration_platform
cd hover_payment_orchestration_platform
npm install
echo "TEST_API_KEY=$(openssl rand -hex 24)" > .env      # all other settings: .env.example
npm start                                               # http://localhost:8080
```

Take a first payment with the simulator, in a second window in the same folder:

```sh
export $(grep TEST_API_KEY .env)
curl localhost:8080/v1/payments -H "Authorization: Bearer $TEST_API_KEY" \
  -d '{"amount": 1050, "currency": "USD", "description": "Order 7"}'
```

Open the `checkout_url` from the answer, or pay without a browser by adding
`"channel": "simulator", "payment_method": {"token": "sim_success"}`.

Then [make yourself an account](#dashboard) and find the payment at `http://localhost:8080/dashboard`.

## Put the checkout into your own site

Your server creates a payment and passes its `checkout_url` to your page:

```html
<hover-checkout url="CHECKOUT_URL"></hover-checkout>
<script src="https://pay.example.com/assets/embed.js"></script>
<script>
  document.querySelector('hover-checkout')
    .addEventListener('paid', (e) => location.assign('/thanks?payment=' + e.detail.payment));
</script>
```

List your site in the platform's settings, or browsers will refuse to show it: `EMBED_ORIGINS=https://shop.example.com`.

| Attribute | |
| --- | --- |
| `url` | The payment's `checkout_url` |
| `accent` | Button color, e.g. `#2f6b4a` |
| `hide-summary` | Leave out shop name, amount and description |
| `lang` | Language of the checkout, e.g. `es`. Otherwise the browser's: English, Chinese, Spanish, Portuguese, French or German |

| Event | When | `event.detail` |
| --- | --- | --- |
| `ready` | The customer can pay now: at least one way to pay has started | `payment` |
| `paid` | The payment succeeded or was authorized | `payment`, `status` |
| `failed` | A try did not work; the customer can try again | `payment`, `message`, `reason`: `declined`, `channel_unavailable` or `not_sent` |
| `invalid` | The form is not filled in correctly. Nothing was sent to the bank | `payment`, `message` |
| `unknown` | The customer pressed pay and no answer came: the connection dropped, or the bank takes more than ten seconds. The checkout locks itself, asks again, and then sends one of the other events | `payment` |
| `unavailable` | No way to pay works right now. The checkout offers to try again | `payment` |
| `processing` | The bank has not decided yet | `payment` |
| `canceled` | The payment was canceled | `payment` |
| `reopened` | You released an authorization and kept the checkout open; it was `paid`, now it is not | `payment` |
| `error` | The checkout could not be shown. The customer sees a link to its own page instead | `message` |

It is a standard custom element without dependencies, so it works in plain HTML, Vue and Svelte as is, and in React 19 (`<hover-checkout url={url} onpaid={...} />`; in older versions, add the listener through a ref). It grows with its content. Card details stay in the channel's own frame and never touch your page.

- **Set `return_url` on the payment.** Channels with a page of their own, and some bank checks, take over the whole tab. Afterwards the customer lands on `return_url` with `?payment=<id>`.
- **One order, one payment.** Store the payment's id with your order, and use the same payment when the page is reloaded, opened twice or left and opened again. Create another one only after the first is `canceled` with nothing collected. Send `order_id` and an `Idempotency-Key`, so that a repeated request cannot make a second payment. A customer whose connection dropped may have paid already: a new payment for the same order is how people get charged twice.
- **Never ship on the `paid` event alone.** Anyone can fake it in their own browser. Ask `GET /v1/payments/:id` from your server first.

`examples/shop.ts` is a complete shop in one file, including `paymentFor(order)`, which does the above: start the platform with `EMBED_ORIGINS=http://localhost:4000 npm start`, then run `npm run example`.

## Dashboard

Create the first account on the server. The command prints a link to choose a password:

```sh
npm run staff -- ana@example.com --name "Ana Silva" --role admin --live --money
```

In Docker, run `node src/staff-cli.ts` with the same arguments inside the container. After that, admins add everyone else under *Staff* at `/dashboard`.

- **Overview:** what needs you today, including channels in trouble, payments without an answer and [money that came after all](#money-that-came-after-all), approval rate, payments saved by switching channel, and how fast each channel answers.
- **Payments:** the full story of each one: every request to a channel and how long it took, every switch and why, captures, refunds, chargebacks and who did what. Refund, capture or release from here; what a channel has only accepted shows as pending until it is confirmed. A refund that failed stays on the overview until you refund again or mark it as paid back another way. Search by order number or description, also in part, filter by date, and download the list as CSV: complete, however long, and checked against its totals. If the answer to a refund or capture gets lost, the page finds out what happened before you can do it again, also after a reload or in another browser. Every payment has its own address, to send to a colleague.
- **Subscriptions:** what runs, what was not paid and why, with search by description or ID. Ask your server to send the customer the [payment link](#recurring-payments) of an unpaid bill. Cancel now or when the paid period ends.
- **Chargebacks:** all of them, the most urgent first, with search by case, payment or order number; the deadline, what helps with this reason, and your answer with documents. Every answer is logged.
- **Settlements:** import a [settlement file](#settlement-files) and see what does not match.
- **Routing:** drag rules into order and channels onto them, or use the arrow keys. Split traffic, switch a rule off, set fees and fallback. *Test a payment* shows where a payment would go under the rules on screen, before you save, and why each earlier rule let it pass.
- **Channels:** see how each one does right now and which keys a new one needs, *Test* the connection, and see if its webhooks reach you. Switch a channel off for new payments, limit it to some currencies and billing countries, or allow installments. This counts everywhere, also when a request names the channel. Refunds and running payments are not affected.
- **Webhooks:** [addresses on your server](#webhooks-to-your-server), a test button, and a log of every message.
- **Policy updates:** [rule changes](#policy-updates) that touch your countries and channels.
- **Activity:** who changed routing, channels, settlement files or staff access, when, and what changed. Changes made with the API key show as such.
- **Staff:** add people, change their access, or switch an account off.

| Role | |
| --- | --- |
| Viewer | Sees every page; can test a payment |
| Editor | Also changes routing and channels |
| Admin | Also manages staff and webhooks |

All dates and times are in UTC, on every page, in the filters and in the export.

Two permissions are separate from the role:

- **Live mode.** Only an admin who has it can give it, or manage someone who has it.
- **Moving money** (`--money`): refund, capture, release, cancel subscriptions and answer chargebacks. Accounts made before this existed do not have it; an admin can switch it on under *Staff*.

Nobody can charge a customer from the dashboard; that takes the API key. It shows amounts, card brand and last four digits, never the customer's name, email or address.

To look around first, `npm run demo` opens a shop with a month of made-up payments and prints a link.

- **Links** for new accounts and forgotten passwords work once, for 3 days. The platform sends no email, so pass them on yourself, privately.
- **Switching an account off**, or changing its role, counts at once. Sessions last 12 hours.
- **After 10 wrong passwords** in 15 minutes, that email address has to wait. An admin can create a new link meanwhile.
- **Nobody can change their own access**, so the last admin cannot be locked out by accident. If all admins are gone, run the command above again: it also restores an existing account.
- **No second factor yet.** For live mode, put the dashboard behind your VPN or single sign-on proxy as well.
- If two people edit the rules, the second to save is told to load them again.

## Smart routing

Leave out the channel, or send `"channel": "auto"`, and the platform picks one:

```sh
curl localhost:8080/v1/payments -H "Authorization: Bearer $TEST_API_KEY" \
  -d '{"amount": 4200, "currency": "USD", "country": "US", "channel": "auto"}'
```

Set your rules with `PUT /v1/routing`. The first rule that matches decides:

```json
{
  "rules": [
    { "name": "Brazil goes local", "when": { "country": ["BR"], "currency": ["BRL"] }, "route": ["mercado_pago", "dlocal"] },
    { "name": "Large orders", "when": { "currency": ["USD"], "amount": { "gte": 100000 } }, "route": ["stripe", "adyen"] },
    { "name": "Test Adyen in Germany", "when": { "country": ["DE"] },
      "split": [{ "route": ["stripe", "adyen"], "weight": 80 }, { "route": ["adyen", "stripe"], "weight": 20 }] }
  ],
  "default": { "strategy": "smart" },
  "costs": { "stripe": { "percent": 2.9, "fixed": { "USD": 30 } }, "paypal": { "percent": 3.49, "fixed": { "USD": 49 } } }
}
```

| Field | |
| --- | --- |
| `when` | The [conditions](#what-a-rule-can-look-at). All must match |
| `active` | `false` keeps the rule but skips it |
| `route` | Channels to try, in order |
| `split` | Divides payments between routes by `weight`. A payment always stays in its group |
| `three_d_secure` | For cards: `automatic` (the bank decides), `challenge` (always [ask](#3d-secure)) or `after_decline`. Also in `default` |
| `strategy` | `order` (as written) or `smart` |
| `costs` | What each channel charges; used by `smart`. `percent`, and `fixed` with an amount for each currency that has one |
| `max_attempts` | Channels to try per payment, default 3 |
| `explore` | Percentage of `smart` payments sent to another healthy channel to keep its numbers current, default 5 |
| `checkout` | `best`: the customer sees one card option, chosen by routing, next to PayPal, wallets and so on. `all`: every channel. Default `best` |

### What a rule can look at

| Group | Conditions | |
| --- | --- | --- |
| Geography and currency | `currency`, `country` (billing) | from the payment |
| | `shipping_country`, `issuer_country` | sent by you |
| Card | `card_network`, `card_funding` (`credit`, `debit`, `prepaid`), `card_category` (`consumer`, `commercial`) | sent by you |
| Amount | `amount`: `gte`, `lt`; needs exactly one `currency` | from the payment |
| Payment method and type | `payment_method_type` (`card`, `apple_pay`, `paypal`, ...) | sent by you; `card` for the card option at checkout |
| | `initiator`: `customer` (CIT, the default) or `merchant` (MIT) | sent by you |
| | `capture_method` | from the payment |
| Business and risk | `metadata` | from the payment |
| | `item_id`, `item_sku`, `item_category`: any item matches | sent by you as `line_items` |
| | `three_ds_status` (`authenticated`, `attempted`, `failed`, `not_performed`), `risk_score` from 0 to 100: `gte`, `lt` | sent by you |

"Sent by you" means in `routing_data`, when you create the payment or confirm it:

```json
{ "amount": 90000, "currency": "USD", "country": "US", "channel": "auto",
  "routing_data": { "card_network": "amex", "card_category": "commercial", "issuer_country": "US", "risk_score": 12,
                    "line_items": [{ "sku": "tree-1", "category": "plants" }] } }
```

- **A condition on something not sent never matches**, and the payment goes on to the next rule. At our own checkout the customer types the card on the channel's page after routing has decided, so card conditions work only if your server already knows the card, for example from a vault or a BIN lookup.
- **`routing_data` only picks the route.** Marking a payment as merchant-initiated or 3D Secure authenticated does not tell the channel so.

**`smart`** ranks channels by the share of the amount you can expect to receive: approval rate × (1 − cost). The rate comes from your last 30 days, for the same currency and country where there is enough data and from broader numbers where there is not. New channels start at 80%. A try that follows a decline does not count: a fallback channel gets the hard cases, and would look bad for that alone.

**When a channel fails**, the next one is tried after an outage, a refused request, or a decline that another bank connection may see differently (`do_not_honor`, for example). It stops after:

- a **hard decline**: stolen or expired card, wrong CVC, insufficient funds, failed 3D Secure. Another channel would only repeat it.
- an **unknown outcome**, such as a timeout during a charge. A second try could charge the customer twice.

A channel goes to the end of the line for a while when it is in trouble:

- **It refuses your account:** wrong keys, or a product that is not switched on. One refusal is enough. Customers at checkout do not see the channel either, unless it is the only one left. It is tried again after 15 minutes, after a restart, or once *Test* under *Channels* succeeds.
- **No answer:** three or more failures or timeouts of its own in five minutes, making up at least half its tries.
- **Approvals drop:** of the last 20 or more payments within 30 minutes, less than half as many are approved as usual. Declines that are the card's fault do not count.

Your server hears about it with the events `channel.unhealthy` and `channel.recovered`; connect them to your chat or pager.

**What fallback can do depends on the token.** Card tokens work only at the channel that made them, and this platform never sees card numbers. So:

- **Hosted pages** fall back by themselves when a page cannot be opened.
- **At checkout**, a declined customer is offered the next card processor and enters the card again there.
- **From your server** without a rule that names an order, a channel you send a token for goes before one with a page of its own: the customer has already given the card.
- **For fallback from your server**, send a token for each channel you hold one for. Then fallback needs no customer: `"payment_methods": {"stripe": {"token": "pm_..."}, "adyen": {"token": "..."}}`.

Retrying the same card elsewhere without asking again, as Primer does, needs a card vault that stores card numbers, and with it a PCI DSS assessment. That is deliberately not included.

| Call | |
| --- | --- |
| `GET`, `PUT /v1/routing` | Read or replace the rules. Test and live mode have their own |
| `POST /v1/routing/simulate` | Where would a payment with these fields go, and why? Creates nothing. Add `routing` to try rules without saving them |
| `GET /v1/routing/fields` | Every condition with its allowed values |
| `GET /v1/channels` | Also lists the names of the settings each channel needs, never their values |
| `PUT /v1/channels/:id` | Your limits for a channel: `active`, `currencies`, `countries` (`null` for no limit) |
| `GET /v1/routing/stats?days=30` | Results per channel, currency and country |
| `GET /v1/payments/:id/attempts` | Every try of a payment, with rule, result and reason |
| `GET /v1/payments/:id/route` | Where this payment would go now |

## API

Send your key as `Authorization: Bearer <key>`. As with Stripe, the key decides the mode: a test key only ever reaches sandboxes and test data. Amounts are whole numbers in the currency's smallest unit (`1050` is $10.50; `1050` JPY is ¥1050).

| Call | What it does |
| --- | --- |
| `POST /v1/payments` | Create a payment. Add `channel` and `payment_method` to pay at once |
| `POST /v1/payments/:id/confirm` | Pay with `channel`, or let [routing](#smart-routing) choose. Channels with a hosted page answer with `next_action.url`; the others need `payment_method: {token, session?}` |
| `POST /v1/payments/:id/capture` | Collect an authorized payment, in full or `amount`. With `final: false` the rest stays on hold for [more captures](#capture-in-parts) |
| `GET /v1/payments/:id/captures` | Each capture so far |
| `POST /v1/payments/:id/void` | Cancel a payment, or release what has not been captured. With `keep_open: true` the customer can [pay another way](#release-a-hold-and-keep-the-sale) |
| `POST /v1/payments/:id/returns`, `GET` | Record [money the bank took back](#money-the-bank-takes-back): `amount`, `reference` |
| `POST /v1/payments/:id/installments` | Installment plans for a card: `channel`, `payment_method: {token}` |
| `POST /v1/payments/:id/sync` | Ask the channel for the current state |
| `POST /v1/refunds` | Refund `payment`, in full or `amount`; optional `reason`. Refused while a [chargeback](#refunds-and-open-chargebacks) is open over that money |
| `POST /v1/refunds/:id/sync` | Settle a refund that is still `pending` |
| `POST /v1/disputes/:id/evidence` | Answer a chargeback: `text`, `files` (PDF). Final once you send `submit: true` |
| `POST /v1/disputes/:id/accept` | Give up a chargeback |
| `POST /v1/subscriptions`, `GET`, `GET /:id`, `GET /:id/payments` | [Charges that repeat](#recurring-payments) |
| `POST /v1/subscriptions/:id/cancel` | Stop now, or with `at_period_end: true` later |
| `DELETE /v1/payments/:id/recurring_token` | Make a returned token useless |
| `POST /v1/webhook_endpoints`, `GET`, `PUT /:id`, `DELETE /:id` | [Webhooks](#webhooks-to-your-server): `url`, `events`, `description`, `active` |
| `POST /v1/webhook_endpoints/:id/{test,roll_secret}`, `GET /:id/deliveries` | Try it, change the secret, see what was sent |
| `POST /v1/webhook_deliveries/:id/resend` | Send a message again |
| `GET /v1/settlements`, `/:id`, `DELETE /:id` | Imported settlement files and what does not match |
| `POST /v1/settlements` | Import one: `channel`, `name`, `content`, optional `mapping`. `dry_run: true` only reads it |
| `GET /v1/policies` | [Policy updates](#policy-updates), those that touch you first |
| `GET /v1/{payments,refunds,disputes,events}` | List, newest first: `status` and `order_id` (payments), `payment` (refunds, disputes), `limit`, `starting_after` (older), `ending_before` (newer). Add `/:id` for one. Every list says `has_more` when there is more |
| `GET /v1/channels` | What is switched on, what it can do, and its webhook URL |
| `POST /v1/channels/:id/verify` | Check a channel against its sandbox |

Fields for `POST /v1/payments`: `amount`, `currency`, `capture_method` (`automatic` for a sale, `manual` to authorize now and capture later), `order_id` (your own number, to search by), `expires_at` (Unix seconds; the checkout closes then), `max_installments` (at checkout), `recurring` (`first` or `repeat`), `three_d_secure` (outranks the routing rule), `channels` (limit the choice at checkout), `description`, `country`, `customer` (`email`, `first_name`, `last_name`, `document`), `metadata`, `routing_data`, `return_url`.

**Status:** `requires_payment_method`, `processing`, `requires_action`, `authorized`, `succeeded`, `canceled`. A decline answers HTTP 402 and puts the payment back to `requires_payment_method`, so the customer can try again. Refunds show in `amount_refunded` once the channel has confirmed them. Until then they are in `amount_refund_pending`; that part is reserved and cannot be refunded again.

**Accepted is not done:** some channels, among them Adyen and Checkout.com, only accept a capture or cancellation and confirm it later. Until then `pending_operation` is `capture` or `void`, and `amount_captured` stays as it was. Ship when `payment.succeeded` or `payment.partially_captured` arrives. If the channel says no after all, you get `payment.capture_failed` or `payment.void_failed`, with the reason in `operation_error`.

**Retries:** send an `Idempotency-Key` with every POST. Repeating the request returns the first answer for 24 hours. If a payment was created but could not be paid, the error holds it as `error.payment`.

**At checkout,** a customer can have 10 cards declined per payment and day, so that nobody can test stolen cards on your link. Customers read plain words for a decline, never that a card was reported stolen; the full reason is in `last_error` and the dashboard.

**The receipt** at the same link says what really happened to the money: reserved, charged, released, refunded or still on its way back. Set `MERCHANT_CONTACT`, and it also says where to ask.

### Card details

The customer types the card on your checkout page, and the number goes from the browser to the channel, which answers with a token. The platform only ever sees the token. It stores no card number, expiry date or security code, and refuses any request that contains one.

| Card form | How |
| --- | --- |
| Stripe | Stripe's own fields, in frames from Stripe |
| Checkout.com, with its public key | Frames from Checkout.com. Without the key: their page |
| Mercado Pago, with its public key | Fields from Mercado Pago. Without the key: their page |
| Simulator | A made-up card form for testing. Use only its test cards |

- **Dual-branded cards** (such as Cartes Bancaires with Visa): the customer picks the brand, as EU rules ask. With your own token, send `payment_method.network`.
- **Installments:** allow them for the channel, then set `max_installments` on the payment. The channel says which plans the card gets. With your own token, send `payment_method.installments`. At Stripe, asking for the plans uses the token up; make a new one for the payment. The customer sees price, fee and total before paying, and again on the receipt (`installment_plan`). Where the channel names no amounts, as Stripe, the checkout says that the bank decides.

This usually means the short PCI questionnaire (SAQ A), but your acquirer decides that. Not legal advice.

### 3D Secure

By default the bank decides whether the customer must confirm a card payment. You can ask for it, on the payment or in a routing rule: `challenge` asks every time, `after_decline` once a card was declined for this payment. The second is a middle way: most customers are not bothered, and a second card gets a closer look.

- **It is a request.** The customer's bank has the last word and may approve without asking.
- **Works with** Stripe, Checkout.com and the simulator. While a payment needs it, other card channels are left out, because their pages cannot be told to ask.
- **Not for wallets**, which check the customer themselves, nor for repeat charges, where nobody is there to confirm.

### Release a hold and keep the sale

`POST /v1/payments/:id/void` with `{"keep_open": true}` gives an authorized amount back without ending the payment. The same `checkout_url` works again, and a checkout page that is still open notices by itself and lets the customer pay another way. Only before the first capture. Some channels, such as Checkout.com, confirm the release by webhook a moment later; until then nothing can be captured or paid. The event is `payment.reopened`.

### Errors

Every error is `{"error": {"code", "message"}}`, some with more fields. Decide by `code`; `message` is for people.

| `code` | HTTP | What it means for you |
| --- | --- | --- |
| `invalid_request` | 400 | Something in the request is wrong; `param` says what |
| `invalid_state` | 400 | The payment is not in a state that allows this; see `current_status` |
| `amount_too_large` | 400 | More than what is left to capture or refund |
| `not_supported` | 400 | The channel cannot do this |
| `no_route` | 400 | No channel can take this payment |
| `three_d_secure_unavailable` | 400 | A 3D Secure check is needed and this channel cannot ask for one |
| `expired` | 400 | The payment is past its `expires_at` |
| `channel_rejected_request` | 400 | The channel found a fault in the request; see `channel_code` |
| `invalid_webhook` | 400 | To a channel: its message was not signed as it should be |
| `declined` | 402 | The bank said no. The customer can try again |
| `unauthorized` | 401 | The API key is missing or wrong |
| `not_found` | 404 | There is no such thing in this mode |
| `method_not_allowed` | 405 | The address exists, but not for this method |
| `already_exists`, `already_imported` | 409 | It is there already: the webhook address, or the settlement file |
| `attempt_in_progress` | 409 | The customer is still busy with an earlier try |
| `channel_not_configured` | 409 | The channel of this payment is no longer connected |
| `conflict` | 409 | Somebody else changed the same thing at the same moment. Read it again |
| `dispute_open` | 409 | A chargeback is open over this money. See [below](#refunds-and-open-chargebacks) |
| `manual_check_needed` | 409 | Nobody can say if this refund was made. Look it up at the channel |
| `operation_in_progress` | 409 | An earlier capture or cancellation is not finished |
| `request_in_progress` | 409 | The first request with this `Idempotency-Key` is still running. Ask again in a moment |
| `outcome_unknown` | 409, 502 | It may have happened. Look it up before you repeat it |
| `too_large` | 413 | The request body is too large |
| `too_many_tries` | 429 | Too many cards were declined for this payment |
| `internal_error` | 500 | Our fault. Repeat it with the same `Idempotency-Key` |
| `channel_unavailable`, `channel_auth_failed` | 502 | The channel does not answer, or refuses your keys |

Only the dashboard sees `signed_out`, `wrong_password`, `link_expired`, `forbidden`, `out_of_date` (the page was older than the payment), `just_asked` and `nobody_listens` (about sending a payment link).

### Money the bank takes back

When you lose a chargeback, the bank takes the money. It shows in `amount_returned`, with the event `fund_return.created`, and counts like a refund: only what is left can still be refunded, so the customer is not paid twice. If the chargeback is won after all, the amount comes back with `fund_return.reversed`. The same happens when a bank confirms a capture and refuses it afterwards; the `reason` is then `capture_failed`.

Lost chargebacks are counted by themselves for channels that report them. For any other return, such as one your acquirer tells you about by letter, record it with `POST /v1/payments/:id/returns`. The `reference` counts once, so repeating the call is safe.

### Refunds and open chargebacks

While a chargeback is open, the bank holds or has taken the money. A refund on top of it pays the customer twice if you lose, so it answers `409 dispute_open`. Accept the chargeback instead. If your channel asks for a refund, as with an inquiry that is not a chargeback yet, send `despite_dispute: true`.

### Money that came after all

A customer can pay on an old page after you canceled the payment, or after paying another way. The payment stays as it is, because nothing here moves money by itself, but you hear about it once: the event `attempt.approved_late`, with the channel and its reference, and a line on the dashboard. Give the money back in the channel's own dashboard, or keep it if the order still stands.

### Capture in parts

```sh
curl localhost:8080/v1/payments/$ID/capture -H "Authorization: Bearer $TEST_API_KEY" -d '{"amount": 1000, "final": false}'
```

Repeat it for each delivery; the last one without `final`, or release the rest with `void`. Works with Stripe (if your account has multicapture: set `STRIPE_*_MULTICAPTURE=true`), Checkout.com, Klarna and the simulator. Channels that allow one capture say so and leave the payment as it was. What has been captured can be refunded, in full or in part, while the rest is on hold.

## Recurring payments

**No card is saved here.** The channel keeps the card and returns a token after the first payment. Later charges use that token, which works only at that channel and with your keys. Works with Stripe and the simulator so far.

**You decide when to charge.** Take the first payment with `"recurring": "first"`. The checkout tells the customer that more charges will follow. Then read the payment: it has a `recurring_token`.

```sh
curl localhost:8080/v1/payments -H "Authorization: Bearer $TEST_API_KEY" -d '{
  "amount": 900, "currency": "EUR", "recurring": "repeat",
  "channel": "stripe", "payment_method": {"token": "<recurring_token>"}}'
```

If the bank wants the customer to confirm, the charge fails with `authentication_required`. Send the customer the payment's `checkout_url`; there they can confirm it or use another card.

**Or let the platform charge on a schedule:**

```sh
curl localhost:8080/v1/subscriptions -H "Authorization: Bearer $TEST_API_KEY" -d '{
  "amount": 1900, "currency": "EUR", "interval": "month", "description": "Flower box"}'
```

Send the customer to the `checkout_url` in the answer. Or start at once from a token you already have, with `channel` and `payment_method`. Also: `interval_count`, `max_charges`, `customer`, `country`, `metadata`, `return_url`.

- **Dates** count from the first payment, in UTC. January 31 is followed by the last day of February, then March 31.
- **Too little money:** tried again after 1, 3 and 5 more days, then canceled. The events are `subscription.payment_failed` and `subscription.canceled`.
- **Stolen card, or the bank wants the customer:** not tried again. The customer has 9 days to pay with another card at the `checkout_url` of `latest_payment`, and the new card is used from then on.
- **The channel is down or switched off:** tried again every hour, and not counted against the customer.
- **After an outage** of ours, each subscription is charged once, not once for every missed period.
- **The customer can cancel** at the link of any payment of the subscription, which shows the next date, too: it then ends with the period that is paid for. Not offered with `max_charges`. If you have a page of your own for this, set `SUBSCRIPTION_MANAGE_URL`, and the receipt leads there instead.
- **Sending the payment link:** staff can ask for it under *Subscriptions*. Your server then gets `subscription.payment_link_requested` with the `payment`; read its `checkout_url` with `GET /v1/payments/:id` and send it to the customer. Staff never see the link.
- **When it ends,** the token is erased here and at the channel.

The token is shown only to your API key, never in events, webhooks or the dashboard. Many countries also want you to announce renewals; that part is yours.

## Webhooks to your server

Add your address under *Webhooks* in the dashboard, or with `POST /v1/webhook_endpoints`. Choose all events or only some. The answer holds a signing secret, shown once. Check it on every message:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

// `body` is the raw request body, before any JSON parsing.
function fromHover(header, body, secret) {
  const parts = header.split(',').map((p) => p.split('='));
  const time = parts.find(([k]) => k === 't')?.[1];
  const good = createHmac('sha256', secret).update(`${time}.${body}`).digest();
  return Math.abs(Date.now() / 1000 - time) < 300 && parts.some(([k, v]) => k === 'v1' && v.length === 64 && timingSafeEqual(Buffer.from(v, 'hex'), good));
}
// fromHover(req.headers['hover-signature'], body, process.env.HOVER_WEBHOOK_SECRET)
```

These are the events you can choose from:

<!-- events -->
- `payment.created`, `payment.requires_action`, `payment.processing`, `payment.authorized`, `payment.partially_captured`, `payment.succeeded`, `payment.failed`, `payment.reopened`, `payment.canceled`, `payment.capture_failed`, `payment.void_failed`
- `refund.created`, `refund.succeeded`, `refund.failed`, `refund.settled_elsewhere`
- `fund_return.created`, `fund_return.reversed`
- `dispute.created`, `dispute.updated`, `dispute.evidence_saved`, `dispute.evidence_submitted`, `dispute.accepted`, `dispute.closed`
- `attempt.approved_late`
- `channel.unhealthy`, `channel.recovered`
- `subscription.created`, `subscription.activated`, `subscription.renewed`, `subscription.payment_failed`, `subscription.payment_link_requested`, `subscription.updated`, `subscription.canceled`, `subscription.ended`
<!-- /events -->

- **Answer with a 2xx status within 10 seconds,** then do the work. Anything else is tried again for about three days, with growing pauses.
- **A message can come twice or out of order.** Remember the event `id`, and read the payment from the API when the order matters.
- **New secret:** for 24 hours messages carry both signatures, so you can switch without losing any.
- **One address, one entry.** The same address twice would get everything twice, so it is refused.
- **Addresses** must use `https://` and be on the public internet. On your own computer, `http://localhost` works too, as long as `BASE_URL` is on localhost.

## Settlement files

Import the file a channel sends with a payout, under *Settlements* or with the API. Stripe (itemized payout reconciliation or balance change), Adyen (settlement detail report) and PayPal (settlement report) are recognised; for other CSV files you name the columns. Each line is matched to a payment or refund, and you see different amounts, payments missing from the file, and lines that are not yours. The same file is not taken twice.

Nothing in a file is guessed. An amount its currency cannot have, such as 10.005 EUR, stops the import, and so does 1.234 EUR, which could mean either of two amounts. Dates count in UTC; one like 03/04/2026, which means different days in different countries, is left out, and the page says that missing payments may then go unnoticed.

## Policy updates

`policies/updates.json` holds changes in card scheme rules and law by country and channel, each with its date, what to do and a link to the source. The dashboard puts those that touch your countries and channels first.

It is a list people review, not a live feed: the dashboard shows when it was last reviewed. Add entries to the file, or point `POLICY_URL` at a list you keep up to date. Not legal advice.

## Check a channel's sandbox

```sh
npm run verify                       # everything configured in test mode
npm run verify -- yuno --country CO --currency COP --amount 500000
npm run verify -- stripe --live      # credentials only, never moves money
```

It runs against the channel's real sandbox. Where the channel has test tokens (Stripe, PayPal, Yuno, Adyen, Square), that means a purchase, a partial refund, the remaining refund, authorize and capture, authorize and void, and a decline. Channels with a hosted page get a page opened, read and closed; then pay once by hand through the checkout. It exits with an error if a step fails and writes nothing to your database.

## Channels

<!-- channels: made by npm run facts from docs/channels.json -->
| Channel | Customer pays on | Needs on the payment | Capture later | Chargebacks reported | Tested against the real sandbox |
| --- | --- | --- | --- | --- | --- |
| Stripe | our checkout | | yes; in parts if enabled | yes | **card form, 3D Secure, decline, authorize, capture, cancel, refund, chargeback, brand choice, installments (JPY), recurring, subscriptions** in BRL, USD, CNY; event messages replayed into the webhook handler; also Bancontact, EPS, KakaoPay, Naver Pay, PAYCO, Samsung Pay and WeChat Pay |
| Yuno | our checkout | `country` | yes | yes | login only |
| PayPal | its page | | | yes | **payments, refunds, declines** with PayPal's test card; its page opens, but no buyer has paid on it yet |
| Adyen | its page | | yes | yes | login only |
| Checkout.com | its page, or our checkout | `country` | yes, in parts | yes | **card form, 3D Secure with and without a challenge, failed challenge, customer who leaves the bank's page, lost reply, decline, capture in parts, cancel, keep open, refund** in BRL, most also in USD and CNY. Its real event messages were replayed into the webhook handler; delivery over the internet is not tried yet |
| Airwallex | its page | | yes | yes | **payments, 3D Secure, declines, capture later, capture in part, void, refunds** |
| Square | its page | | | yes | **payment on its page, refunds, decline** in JPY |
| Klarna | its page | `country` | yes, in parts | | real login works; payments **not yet**: our test account may not take any |
| Mollie | its page | | | | login only |
| Worldpay | its page | | | | login only |
| Rapyd | its page | `country` | | yes | login only |
| Alipay (Antom) | its page | | | | login only |
| Razorpay | its page | | | yes | login only |
| Xendit | its page | | | | login only |
| Mercado Pago | its page, or our checkout | | with the card form | | login only |
| dLocal | its page | `country`, full `customer` | | | login only |
| Paystack | its page | `customer.email` | | yes | its page opens (XOF); a test card was charged through its API and read back, but nobody has paid on the page yet |
| Flutterwave | its page | `customer.email` | | | login only |
| Apple Pay | our checkout, charged by Stripe or Yuno | | as the acquirer | as the acquirer | login only |
| Google Pay | our checkout, charged by Stripe | | as Stripe | as Stripe | **payment, decline and refund** with Stripe's test token; not yet with a real wallet |
<!-- /channels -->

"Login only" means the real server refused a made-up key as expected. The payment calls were tested against stand-ins of our own (`test/providers.ts`), so run `npm run verify` with your keys before you rely on a channel.

**Not yet run against any real account:** Google Pay's own payment sheet (its charge at Stripe is), captures in parts at Stripe and Klarna, Mercado Pago's card form, and webhooks arriving over the internet. These were built from the channels' documentation and tested with stand-ins.

The checkout hides a channel that does not take the payment's currency (at Square and Paystack: the currencies of your own account), lacks a field it needs, or cannot capture later when you ask for that. `GET /v1/channels` lists these limits.

To receive real webhooks on your own computer, give it a public address for the time of the test:

```sh
cloudflared tunnel --url http://localhost:8080    # prints https://<something>.trycloudflare.com
BASE_URL=https://<something>.trycloudflare.com npm start
```

Then enter `https://<something>.trycloudflare.com/webhooks/test/<channel>` at the channel. While the tunnel runs, anyone with the address can reach your server, so use test keys only and stop it afterwards.

Good to know:

- **Checkout.com:** add the webhook as a workflow, with its signature key as `CHECKOUT_COM_TEST_WEBHOOK_SECRET`. Subscribe it to the payment (`gateway`), `dispute` and authentication (`sessions`) events; the last ones close a payment when the customer leaves the bank's page.
- **PayPal** money moves only when we collect it after the customer's approval. That happens when they come back, on the webhook, on `sync`, or when we ask by ourselves.
- **Adyen** reports results only by webhook, so set it up first.
- **Airwallex** uses its Checkout Sessions. Refunds stay `pending` until Airwallex has settled them. Subscribe the webhook to `checkout_session.*`, `payment_intent.*`, `refund.*` and `payment_dispute.*`.
- **Square** finds its location by itself if the account has one. With several, set `SQUARE_*_LOCATION_ID`: money lands there.
- **Klarna** answers `INVALID_OPERATION` when the login is right but Klarna Payments is off for the account. Turn it on in the Klarna portal, or ask Klarna support. A final capture of less than the full amount releases the rest.
- **Checkout.com, Worldpay, Rapyd, dLocal, Paystack, Flutterwave:** an open payment page cannot be closed from outside. Until it is paid or expires, the customer cannot switch to another channel for that payment. This prevents double charges.
- **Razorpay, Worldpay, Paystack, Flutterwave** cannot tell a repeated refund request from a new one. If the reply to a refund is lost, we do not send it again; check their dashboard.

Not included: Braintree (needs its own card form; PayPal covers most of it), Amazon Pay, Affirm, Authorize.Net, Cybersource, and WeChat Pay on its own, which has no sandbox. WeChat Pay can be offered through Stripe, Adyen or Checkout.com.

## Set up the channels

Settings are in [`.env.example`](.env.example). A channel is on when its settings are present. Point its webhooks at `/webhooks/<test|live>/<channel>`; without webhooks, refund results and slow payments arrive only when we [ask](#how-it-works), and chargebacks not at all.

**Stripe.** Subscribe the webhook to `payment_intent.*`, `refund.*` and `charge.dispute.*`.

**Yuno.** Turn on HMAC signatures for the webhook. For sandbox checks, connect the *Yuno Test Payment Gateway* and route cards to it. Checks use the DIRECT workflow, which your Yuno account must allow.

**Apple Pay** is a wallet: it hands over an encrypted card and does not move money. So it needs an *acquirer*, Stripe or Yuno, which charges the card and later handles its refunds and chargebacks. You need an Apple Developer account, a merchant ID, a Merchant Identity certificate, and the checkout domain registered with Apple. The *Payment Processing* certificate must be made from a signing request that your acquirer gives you, because only they can decrypt the card. If Stripe is your only acquirer, consider its own Apple Pay button in the Stripe form instead: register your domain with Stripe and nothing else is needed.

## Go live

Set `LIVE_API_KEY`, a Postgres `DATABASE_URL` and an `https://` `BASE_URL`; the server refuses to start in live mode without them. Before real money moves:

- Pass `npm run verify` for each channel, then take one payment through the checkout page and refund it.
- Put a proxy with TLS and rate limiting in front.
- Set up each channel's webhook, then look at *Channels* in the dashboard: it says if messages arrive or are turned away.
- Add a [webhook](#webhooks-to-your-server) for your order system. To catch up on anything missed, read `GET /v1/events?ending_before=<last event you saw>`.

## How it works

```
src/channels/   one file per channel; types.ts is the contract
src/core/       payments, refunds, disputes, webhooks: the rules, once; routing.ts decides where payments go, fields.ts lists what rules can look at, staff.ts is the dashboard's accounts, insights.ts the numbers and stories behind it, settlements.ts reads settlement files, upkeep.ts looks after whatever stayed open, subscriptions.ts charges on schedule, webhooks.ts tells your server
src/app.ts      HTTP API and checkout endpoints
src/db.ts       SQLite and Postgres
public/         the checkout page and the dashboard; channels/ holds plugins, one shared by all hosted pages
site/           the product website: static files, ready for any web host. It and this file get their claims from docs/channels.json and the code: npm run facts
```

- **An unanswered request is never treated as a failure.** After a timeout the payment stays `processing` and a refund stays `pending`, with its amount reserved, until the channel says what happened.
- **Nothing stays open because a message got lost.** Every open payment, capture and refund is looked up at the channel: after a minute if a charge had no answer, later for a customer at a bank's page, then less and less often for 30 days. Several servers share the work.
- **One attempt at a time.** Every change to a payment checks that nobody else changed it meanwhile, so double clicks and parallel refunds cannot charge or pay back twice.
- **Payment webhooks are hints.** We verify the signature, then read the payment from the channel, so late, repeated or out-of-order deliveries do no harm.

To add a channel, see [docs/adding-a-channel.md](docs/adding-a-channel.md).

## Test

`test/scenarios.test.ts` puts every hosted-page channel through the same bad day: triple webhooks, forged webhooks, webhooks that never come, customers who go back or switch channel, declines, outages, rate limits, partial and excess refunds, lost refund replies, and chargebacks.

`npm run test:review` plays what goes wrong between a server and a person: the answer to a payment or refund gets lost, somebody reloads, opens a second tab or the dialog again, a channel's form does not load, a refund waits for the bank, a list is longer than a page. It compares what the screen says with what the server knows, each finding of our product review by its number; from 21 on, the same kinds of mistake in other places. `npm run test:review -- 01 02` runs only some.

`npm run test:e2e` runs a drone shop in Brazil through a whole sale, in BRL, USD and CNY: card declined at Stripe, 3D Secure at Checkout.com, authorized, released, Google Pay in the same checkout, captured, partly taken back by the bank, and the rest refunded. The acquirers are stand-ins that keep their own books, which must agree with ours.

`npm run test:visual` uses the dashboard and the checkout in a real browser, on a computer and a phone: it drags rules and channels, captures, refunds, answers a chargeback, imports a file and pays with a dual-branded card. On every page it checks that nothing overflows, overlaps, is cut off, too pale to read or without a name for screen readers, and compares it with the picture in `test/visual/baseline`. After a change you meant to make, run `npm run test:visual -- --update` and look at the pictures before you commit them.

```sh
npm run typecheck
npm test
npm run test:visual     # needs Chrome
npm run test:review     # needs Chrome
npm run test:e2e        # needs Chrome
TEST_DATABASE_URL=postgres://user:password@localhost/hover_test npm test
```
