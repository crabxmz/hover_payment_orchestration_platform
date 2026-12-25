# Hover Payment Orchestration Platform

One small payments API in front of many payment channels. Take a payment, refund it, void it and handle chargebacks with the same calls, whichever channel moves the money.

- **Channels:** Stripe, Yuno, Apple Pay, and a built-in simulator that needs no account
- **Small:** Node 22 running TypeScript directly, no build step, no web framework, one dependency (`pg`)
- **Frontend:** a single hosted checkout page
- **Database:** five tables, on Postgres, or on SQLite for testing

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

## API

Send your key as `Authorization: Bearer <key>`. As with Stripe, the key decides the mode: a test key only ever reaches sandboxes and test data. Amounts are whole numbers in the currency's smallest unit (`1050` is $10.50; `1050` JPY is ¥1050).

| Call | What it does |
| --- | --- |
| `POST /v1/payments` | Create a payment. Add `channel` and `payment_method` to pay at once |
| `POST /v1/payments/:id/confirm` | Pay with `channel` and `payment_method: {token, session?}` |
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

Fields for `POST /v1/payments`: `amount`, `currency`, `capture_method` (`automatic` or `manual`), `channels` (limit the choice at checkout), `description`, `country` (Yuno needs it), `customer`, `metadata`, `return_url`.

**Status:** `requires_payment_method`, `processing`, `requires_action`, `authorized`, `succeeded`, `canceled`. A decline answers HTTP 402 and puts the payment back to `requires_payment_method`, so the customer can try again. Refunds show in `amount_refunded`, which includes pending ones.

**Retries:** send an `Idempotency-Key` with every POST. Repeating the request returns the first answer for 24 hours.

**Card numbers** are refused. Channels turn them into tokens in the customer's browser, which keeps them off your server.

## Check a channel's sandbox

```sh
npm run verify                       # everything configured in test mode
npm run verify -- yuno --country CO --currency COP --amount 500000
npm run verify -- stripe --live      # credentials only, never moves money
```

It runs a purchase, a partial refund, the remaining refund, authorize and capture, authorize and void, and a decline, against the channel's real sandbox. It exits with an error if a step fails and writes nothing to your database.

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
src/core/       payments, refunds, disputes, webhooks: the rules, once
src/app.ts      HTTP API and checkout endpoints
src/db.ts       SQLite and Postgres
public/         the checkout page; channels/ holds one small plugin per channel
```

- **An unanswered request is never treated as a failure.** After a timeout the payment stays `processing` and a refund stays `pending`, with its amount reserved, until the channel says what happened.
- **One attempt at a time.** Every change to a payment checks that nobody else changed it meanwhile, so double clicks and parallel refunds cannot charge or pay back twice.
- **Payment webhooks are hints.** We verify the signature, then read the payment from the channel, so late, repeated or out-of-order deliveries do no harm.

To add a channel, see [docs/adding-a-channel.md](docs/adding-a-channel.md).

## Test

```sh
npm run typecheck
npm test
TEST_DATABASE_URL=postgres://user:password@localhost/hover_test npm test
```
