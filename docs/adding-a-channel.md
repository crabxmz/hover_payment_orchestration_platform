# Adding a channel

A channel is one server file, one line in a list, and one browser plugin. The core, the API, the database and the checkout page do not change.

## The short way: a hosted payment page

If the channel can host the payment page, set `flow: 'redirect'`. `create()` opens the page and returns `{ reference, status: 'requires_action', nextAction: { type: 'redirect', url } }`. You need no browser plugin, no card data ever reaches you, and `rest()` in `http.ts` does the JSON, logins and errors. `mollie.ts` and `xendit.ts` are good examples of about 65 lines.

- Return `failed`, not `canceled`, when a page expires, so the customer can try again.
- Once paid, `reference` must be the id that refunds and disputes use.
- Implement `void` if the channel can close a page. Without it, customers cannot switch channel.
- Add a stand-in to `test/providers.ts`. The scenario suite then runs by itself, and fails until you do.

Limits go into `needs` and `currencies`. Set `cards: true` if customers see it as "pay by card"; routing may then swap it with other card channels at checkout. Pass the bank's own decline code and message on, because routing reads them to tell a hard decline from a soft one.

## 1. The adapter: `src/channels/acme.ts`

```ts
import { call } from './http.ts';
import type { ChannelDefinition } from './types.ts';

export const acme: ChannelDefinition = {
  id: 'acme',
  name: 'Acme Pay', // what customers see
  config: [{ name: 'api_key', required: true, help: 'Acme API key' }], // read from ACME_TEST_API_KEY, ACME_LIVE_API_KEY
  testMethods: { success: { token: 'tok_ok' }, decline: { token: 'tok_no' } },
  create(config, { mode }) {
    return {
      async ping() { /* throw if the credentials are wrong */ },
      async create(p) { /* charge p.method.token, return { reference, status } */ },
      // retrieve, findAttempt, capture, void, refund, parseWebhook, ...
    };
  },
};
```

`types.ts` documents every method. Only `ping` and `create` are required. Leave out what the channel cannot do, and the API answers `not_supported`. In practice you also want `retrieve` and `parseWebhook`, because recovery depends on them.

Rules that keep money safe:

1. **Send `attempt`, `key` or `refundId` as the channel's idempotency key.** `call()` retries on that basis.
2. **Store `attempt` and `refundId` on the channel's record** (metadata, merchant reference) and return them from `parseWebhook`. That is how a payment is found when its reply was lost.
3. **Throw `ChannelError` with `ambiguous: true` if the channel may have acted.** `call()` does this for timeouts and 5xx. A wrong `false` can charge a customer twice.
4. **Return declines, do not throw them:** `status: 'failed'` with a message the customer may read.
5. **Verify webhook signatures on `raw`,** the exact bytes received, and throw if they do not match.
6. Set `resendRefunds: false` and pass `retry: false` if the channel ignores idempotency keys on refunds.
7. Convert amounts with `toDecimal` and `fromDecimal` if the channel uses decimals.
8. For recurring payments, set `recurring: true` and handle `p.recurring`: after `first`, return a `recurringToken`; for `repeat`, charge that token and never ask the customer anything.
9. If the channel can request a 3D Secure challenge, set `threeDSecure: true` and pass it on when `p.challenge` is set.
10. If the channel can say which currencies the account takes, implement `accountCurrencies`. Customers are then never offered a channel that will refuse them.
11. Implement `findAttempt`, or a card charge whose reply was lost stays open until a webhook comes.

## 2. Register it

Add `acme` to `definitions` in `src/channels/index.ts`. With hundreds of channels this stays cheap: one that has no settings is never created.

## 3. The plugin: `public/channels/acme.js`

```js
export async function mount(box, ctx) {
  // Draw the channel's form in `box`. ctx.config is what clientConfig() returned.
  return {
    async submit() {
      const token = '...'; // from the channel's own browser SDK
      return ctx.follow(await ctx.confirm({ token }));
    },
  };
}
```

`ctx.follow` handles redirects, waiting and the result. Leave out `submit` if the channel draws its own button. List the origins its scripts, frames and requests use in `csp`; the page blocks all others.

## 4. Check it

```sh
npm run verify -- acme
```

Then add tests next to the others in `test/channels.test.ts`; `fakeApi` stands in for the channel.
