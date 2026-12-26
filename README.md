# Hover Payment Orchestration Platform

One small payments API in front of many payment channels. Take a payment, refund it, void it and handle chargebacks with the same calls, whichever channel moves the money.

- **20 channels:** Stripe, Yuno, PayPal, Adyen, Checkout.com, Airwallex, Square, Klarna, Mollie, Worldpay, Rapyd, Alipay, Razorpay, Xendit, Mercado Pago, dLocal, Paystack, Flutterwave, Apple Pay and Google Pay, plus a built-in simulator that needs no account
- **Smart routing:** rules, traffic splits, automatic choice by approval rate and cost, and fallback to the next channel
- **Small:** Node 22 running TypeScript directly, no build step, no web framework, one dependency (`pg`)
- **Frontend:** one checkout page, as a link or inside your own site with `<hover-checkout>`, and a [dashboard](#dashboard) for routing and channels
- **Database:** ten tables, on Postgres, or on SQLite for testing

## Start

```sh
npm install
cp .env.example .env      # set TEST_API_KEY: openssl rand -hex 24
npm start
```

Take a first payment with the simulator:

```sh
curl localhost:8080/v1/payments -H "Authorization: Bearer $TEST_API_KEY" \
  -d '{"amount": 1050, "currency": "USD", "description": "Order 7"}'
```

Open the `checkout_url` from the answer, or pay without a browser by adding
`"channel": "simulator", "payment_method": {"token": "sim_success"}`.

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

| Event | When | `event.detail` |
| --- | --- | --- |
| `ready` | The form is shown | `payment` |
| `paid` | The payment succeeded or was authorized | `payment`, `status` |
| `failed` | A try was declined; the customer can try again | `payment`, `message` |
| `processing` | The bank has not decided yet | `payment` |
| `canceled` | The payment was canceled | `payment` |
| `error` | The checkout could not be shown | `message` |

It is a standard custom element without dependencies, so it works in plain HTML, Vue and Svelte as is, and in React 19 (`<hover-checkout url={url} onpaid={...} />`; in older versions, add the listener through a ref). It grows with its content. Card details stay in the channel's own frame and never touch your page.

- **Set `return_url` on the payment.** Channels with a page of their own, and some bank checks, take over the whole tab. Afterwards the customer lands on `return_url` with `?payment=<id>`.
- **Never ship on the `paid` event alone.** Anyone can fake it in their own browser. Ask `GET /v1/payments/:id` from your server first.

`examples/shop.ts` is a complete shop in one file: start the platform with `EMBED_ORIGINS=http://localhost:4000 npm start`, then run `npm run example`.

## Dashboard

Create the first account on the server. The command prints a link to choose a password:

```sh
npm run staff -- ana@example.com --name "Ana Silva" --role admin --live
```

In Docker, run `node src/staff-cli.ts` with the same arguments inside the container. After that, admins add everyone else under *Staff* at `/dashboard`.

- **Routing:** build rules, order them, split traffic, switch a rule off, set fees and fallback. *Test a payment* shows where a payment would go under the rules on screen, before you save, and why each earlier rule let it pass.
- **Channels:** switch a channel off for new payments, or limit it to some currencies and billing countries. This counts everywhere, also when a request names the channel. Refunds and running payments are not affected.
- **Results:** approval rate, declines and failures for each channel, currency and country.

- **Activity:** who changed routing, channels or staff access, when, and what changed. Changes made with the API key show as such.
- **Staff:** add people, change their access, or switch an account off.

| Role | |
| --- | --- |
| Viewer | Sees routing, channels, results and activity; can test a payment |
| Editor | Also changes routing and channels |
| Admin | Also manages staff |

Live mode is a separate permission. Only an admin who has it can give it, or manage someone who has it. No role can charge, refund or read payments; that takes the API key.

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
| `strategy` | `order` (as written) or `smart` |
| `costs` | What each channel charges; used by `smart` |
| `max_attempts` | Channels to try per payment, default 3 |
| `explore` | Percentage of `smart` payments sent to another healthy channel to keep its numbers current, default 5 |
| `checkout` | `best`: the customer sees one card option, chosen by routing, next to PayPal, wallets and so on. `all`: every channel. Before you save rules it is `all`, afterwards `best` |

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

**`smart`** ranks channels by the share of the amount you can expect to receive: approval rate × (1 − cost). The rate comes from your last 30 days, for the same currency and country where there is enough data and from broader numbers where there is not. New channels start at 80%.

**When a channel fails**, the next one is tried after an outage, a refused request, or a decline that another bank connection may see differently (`do_not_honor`, for example). It stops after:

- a **hard decline**: stolen or expired card, wrong CVC, insufficient funds, failed 3D Secure. Another channel would only repeat it.
- an **unknown outcome**, such as a timeout during a charge. A second try could charge the customer twice.

A channel with three or more failures of its own in five minutes, making up at least half its tries, goes to the end of the line until it has been quiet for five minutes.

**What fallback can do depends on the token.** Card tokens work only at the channel that made them, and this platform never sees card numbers. So:

- **Hosted pages** fall back by themselves when a page cannot be opened.
- **At checkout**, a declined customer is offered the next card processor and enters the card again there.
- **From your server**, send a token for each channel you hold one for. Then fallback needs no customer: `"payment_methods": {"stripe": {"token": "pm_..."}, "adyen": {"token": "..."}}`.

Retrying the same card elsewhere without asking again, as Primer does, needs a card vault that stores card numbers, and with it a PCI DSS assessment. That is deliberately not included.

| Call | |
| --- | --- |
| `GET`, `PUT /v1/routing` | Read or replace the rules. Test and live mode have their own |
| `POST /v1/routing/simulate` | Where would a payment with these fields go, and why? Creates nothing. Add `routing` to try rules without saving them |
| `GET /v1/routing/fields` | Every condition with its allowed values |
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
| `POST /v1/payments/:id/capture` | Collect an authorized payment, in full or `amount` |
| `POST /v1/payments/:id/void` | Cancel a payment that has not been captured |
| `POST /v1/payments/:id/sync` | Ask the channel for the current state |
| `POST /v1/refunds` | Refund `payment`, in full or `amount`; optional `reason` |
| `POST /v1/refunds/:id/sync` | Settle a refund that is still `pending` |
| `POST /v1/disputes/:id/evidence` | Answer a chargeback: `text`, `files` (PDF). Final once you send `submit: true` |
| `POST /v1/disputes/:id/accept` | Give up a chargeback |
| `GET /v1/{payments,refunds,disputes,events}` | List, newest first: `limit`, `starting_after` (older), `ending_before` (newer). Add `/:id` for one |
| `GET /v1/channels` | What is switched on, what it can do, and its webhook URL |
| `POST /v1/channels/:id/verify` | Check a channel against its sandbox |

Fields for `POST /v1/payments`: `amount`, `currency`, `capture_method` (`automatic` or `manual`), `channels` (limit the choice at checkout), `description`, `country`, `customer` (`email`, `first_name`, `last_name`, `document`), `metadata`, `routing_data`, `return_url`.

**Status:** `requires_payment_method`, `processing`, `requires_action`, `authorized`, `succeeded`, `canceled`. A decline answers HTTP 402 and puts the payment back to `requires_payment_method`, so the customer can try again. Refunds show in `amount_refunded`, which includes pending ones.

**Retries:** send an `Idempotency-Key` with every POST. Repeating the request returns the first answer for 24 hours.

**Card numbers** are refused. Channels turn them into tokens in the customer's browser, which keeps them off your server.

## Check a channel's sandbox

```sh
npm run verify                       # everything configured in test mode
npm run verify -- yuno --country CO --currency COP --amount 500000
npm run verify -- stripe --live      # credentials only, never moves money
```

It runs against the channel's real sandbox. Where the channel has test tokens (Stripe, PayPal, Yuno, Adyen, Square), that means a purchase, a partial refund, the remaining refund, authorize and capture, authorize and void, and a decline. Channels with a hosted page get a page opened, read and closed; then pay once by hand through the checkout. It exits with an error if a step fails and writes nothing to your database.

## Channels

| Channel | Customer pays on | Needs on the payment | Capture later | Chargebacks reported | Tested against the real sandbox |
| --- | --- | --- | --- | --- | --- |
| Stripe | our checkout | | yes | yes | **payments, 3D Secure, refunds, chargeback**; also Bancontact, EPS, KakaoPay, Naver Pay, PAYCO, Samsung Pay and WeChat Pay |
| Yuno | our checkout | `country` | yes | yes | login only |
| PayPal | its page | | | yes | **payments, refunds, declines** with PayPal's test card; its page opens, but no buyer has paid on it yet |
| Adyen | its page | | yes | yes | login only |
| Checkout.com | its page | `country` | yes | yes | login only |
| Airwallex | its page | | yes | yes | **payments, 3D Secure, declines, capture later, void, refunds** |
| Square | its page | | | yes | login only |
| Klarna | its page | `country` | yes | | real login works; payments **not yet**: our test account may not take any |
| Mollie | its page | | | | login only |
| Worldpay | its page | | | | login only |
| Rapyd | its page | `country` | | yes | login only |
| Alipay (Antom) | its page | | | | login only |
| Razorpay | its page | | | yes | login only |
| Xendit | its page | | | | login only |
| Mercado Pago | its page | | | | login only |
| dLocal | its page | `country`, full `customer` | | | login only |
| Paystack | its page | `customer.email` | | yes | login only |
| Flutterwave | its page | `customer.email` | | | login only |
| Apple Pay | our checkout, charged by Stripe or Yuno | | as the acquirer | as the acquirer | login only |
| Google Pay | our checkout, charged by Stripe | | as Stripe | as Stripe | **payment, decline and refund** with Stripe's test token; not yet with a real wallet |

"Login only" means the real server refused a made-up key as expected. The payment calls were tested against stand-ins of our own (`test/providers.ts`), so run `npm run verify` with your keys before you rely on a channel.

The checkout hides a channel that does not take the payment's currency, lacks a field it needs, or cannot capture later when you ask for that. `GET /v1/channels` lists these limits.

Good to know:

- **PayPal** money moves only when we collect it after the customer's approval. That happens when they come back, on the webhook, or on `sync`.
- **Adyen** reports results only by webhook, so set it up first.
- **Airwallex** uses its Checkout Sessions. Refunds stay `pending` until Airwallex has settled them. Subscribe the webhook to `checkout_session.*`, `payment_intent.*`, `refund.*` and `payment_dispute.*`.
- **Klarna** answers `INVALID_OPERATION` when the login is right but Klarna Payments is off for the account. Turn it on in the Klarna portal, or ask Klarna support. Capturing less than the full amount releases the rest.
- **Checkout.com, Worldpay, Rapyd, dLocal, Paystack, Flutterwave:** an open payment page cannot be closed from outside. Until it is paid or expires, the customer cannot switch to another channel for that payment. This prevents double charges.
- **Razorpay, Worldpay, Paystack, Flutterwave** cannot tell a repeated refund request from a new one. If the reply to a refund is lost, we do not send it again; check their dashboard.

Not included: Braintree (needs its own card form; PayPal covers most of it), Amazon Pay, Affirm, Authorize.Net, Cybersource, and WeChat Pay on its own, which has no sandbox. WeChat Pay can be offered through Stripe, Adyen or Checkout.com.

## Set up the channels

Settings are in [`.env.example`](.env.example). A channel is on when its settings are present. Point its webhooks at `/webhooks/<test|live>/<channel>`; without webhooks, refund results, chargebacks and slow payments only arrive when you call `sync`, and chargebacks not at all.

**Stripe.** Subscribe the webhook to `payment_intent.*`, `refund.*` and `charge.dispute.*`.

**Yuno.** Turn on HMAC signatures for the webhook. For sandbox checks, connect the *Yuno Test Payment Gateway* and route cards to it. Checks use the DIRECT workflow, which your Yuno account must allow.

**Apple Pay** is a wallet: it hands over an encrypted card and does not move money. So it needs an *acquirer*, Stripe or Yuno, which charges the card and later handles its refunds and chargebacks. You need an Apple Developer account, a merchant ID, a Merchant Identity certificate, and the checkout domain registered with Apple. The *Payment Processing* certificate must be made from a signing request that your acquirer gives you, because only they can decrypt the card. If Stripe is your only acquirer, consider its own Apple Pay button in the Stripe form instead: register your domain with Stripe and nothing else is needed.

## Go live

Set `LIVE_API_KEY`, a Postgres `DATABASE_URL` and an `https://` `BASE_URL`; the server refuses to start in live mode without them. Before real money moves:

- Pass `npm run verify` for each channel, then take one payment through the checkout page and refund it.
- Put a proxy with TLS and rate limiting in front.
- Call `sync` regularly on payments and refunds that stay open for more than a few minutes.
- Read new events with `GET /v1/events?ending_before=<last event you saw>`, and re-read the last minute each time, since parallel requests can finish out of order. The platform does not send webhooks of its own yet.

## How it works

```
src/channels/   one file per channel; types.ts is the contract
src/core/       payments, refunds, disputes, webhooks: the rules, once; routing.ts decides where payments go, fields.ts lists what rules can look at, staff.ts is the dashboard's accounts
src/app.ts      HTTP API and checkout endpoints
src/db.ts       SQLite and Postgres
public/         the checkout page and the dashboard; channels/ holds plugins, one shared by all hosted pages
site/           the product website: static files, ready for any web host
```

- **An unanswered request is never treated as a failure.** After a timeout the payment stays `processing` and a refund stays `pending`, with its amount reserved, until the channel says what happened.
- **One attempt at a time.** Every change to a payment checks that nobody else changed it meanwhile, so double clicks and parallel refunds cannot charge or pay back twice.
- **Payment webhooks are hints.** We verify the signature, then read the payment from the channel, so late, repeated or out-of-order deliveries do no harm.

To add a channel, see [docs/adding-a-channel.md](docs/adding-a-channel.md).

## Test

`test/scenarios.test.ts` puts every hosted-page channel through the same bad day: triple webhooks, forged webhooks, webhooks that never come, customers who go back or switch channel, declines, outages, rate limits, partial and excess refunds, lost refund replies, and chargebacks.

```sh
npm run typecheck
npm test
TEST_DATABASE_URL=postgres://user:password@localhost/hover_test npm test
```
