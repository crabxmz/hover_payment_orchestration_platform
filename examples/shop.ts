// A tiny shop that embeds the checkout. Start the platform with
//   EMBED_ORIGINS=http://localhost:4000 npm start
// then, with the same TEST_API_KEY in .env:
//   npm run example        and open http://localhost:4000
//
// The part worth copying is `paymentFor`: one order has one payment, however often its page is opened.
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

const PLATFORM = (process.env.BASE_URL || 'http://localhost:8080').replace(/\/+$/, '');
const PORT = Number(process.env.SHOP_PORT || 4000);
const SHOP = `http://localhost:${PORT}`;

async function platform(path: string, body?: object, headers: Record<string, string> = {}): Promise<any> {
  const res = await fetch(PLATFORM + path, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${process.env.TEST_API_KEY}`, 'content-type': 'application/json', ...headers },
    body: body && JSON.stringify(body),
  });
  const data: any = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error.message), { code: data.error.code });
  return data;
}

/**
 * The payment of an order. Reloading, going back, a second tab or a restart of this shop must all lead to the same one:
 * a new payment for an order that may already be paid is how customers get charged twice.
 */
async function paymentFor(order: string) {
  const { data } = await platform(`/v1/payments?order_id=${encodeURIComponent(order)}&limit=100`);
  // Only a payment that is closed, with nothing collected, may be followed by another one.
  const open = data.find((p: any) => p.status !== 'canceled' || p.amount_captured > 0);
  if (open) return open;
  // Two tabs at the same moment send the same key, and get the same payment. The price is decided here, never in the browser.
  const create = () => platform('/v1/payments', { amount: 3200, currency: 'USD', country: 'US', description: 'Olive tree, 60 cm', order_id: order, customer: { email: 'ana@example.com' }, return_url: `${SHOP}/thanks` }, { 'idempotency-key': `${order}:${data.length + 1}` });
  for (let i = 0; ; i++) {
    try {
      return await create();
    } catch (e: any) {
      // The other tab's request is still running, or its answer got lost. Ask again, with the same key.
      if (i > 10 || (e.code && e.code !== 'request_in_progress')) throw e;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

const page = (body: string) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Fern & Fig</title>
<style>body{font:16px/1.55 Georgia,serif;color:#26322b;background:#f4f1ea;margin:0;padding:40px 20px}main{max-width:460px;margin:auto}h1{font-size:28px;margin:0 0 4px}p{margin:0 0 24px}a{color:inherit}</style>
<main><h1>Fern & Fig</h1>${body}</main></html>`;
const thanks = (p: any) =>
  p.status === 'succeeded' || p.status === 'authorized'
    ? `<p id="thanks">Thank you! Your olive tree is on its way.</p><p>Order ${p.order_id}. <a href="/new">Order another one</a></p>`
    : p.status === 'processing' ? '<p id="thanks">Your bank is still deciding. Please do not pay again; reload this page in a minute.</p>'
    : '<p id="thanks">We have not received your payment yet.</p><p><a href="/">Back to your order</a></p>';

const newOrder = () => `FF-${randomUUID().slice(0, 8)}`;
const cookie = (order: string) => `order=${order}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`;

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', SHOP);
  const headers: Record<string, string> = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
  let html: string;
  try {
    if (url.pathname === '/new') {
      // Only this starts a new order: the customer asked for one.
      res.writeHead(303, { location: '/', 'set-cookie': cookie(newOrder()) }).end();
      return;
    }
    if (url.pathname === '/') {
      const order = /(?:^|;\s*)order=(FF-\w+)/.exec(req.headers.cookie ?? '')?.[1] ?? newOrder();
      headers['set-cookie'] = cookie(order);
      const p = await paymentFor(order);
      if (p.status === 'succeeded' || p.status === 'authorized') html = page(thanks(p));
      else
        html = page(`<p>Olive tree, 60 cm. $32.00</p>
<hover-checkout url="${p.checkout_url}" accent="#2f6b4a" hide-summary></hover-checkout>
<script src="${PLATFORM}/assets/embed.js"></script>
<script>
  const checkout = document.querySelector('hover-checkout');
  checkout.addEventListener('paid', (e) => location.assign('/thanks?payment=' + e.detail.payment));
  // 'unknown' means the connection dropped after paying. The checkout keeps asking; offer nothing else meanwhile.
</script>`);
    } else if (url.pathname === '/thanks') {
      // Do not believe the browser: ask the platform.
      html = page(thanks(await platform(`/v1/payments/${encodeURIComponent(url.searchParams.get('payment') ?? '')}`)));
    } else {
      res.writeHead(404).end();
      return;
    }
  } catch (e: any) {
    console.error(e.message);
    html = page('<p>Something went wrong. Reload the page to see how your order stands.</p>');
  }
  res.writeHead(200, headers).end(html);
}).listen(PORT, () => console.log(`Shop on ${SHOP}`));
