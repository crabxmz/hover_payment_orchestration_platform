// A tiny shop that embeds the checkout. Start the platform with
//   EMBED_ORIGINS=http://localhost:4000 npm start
// then, with the same TEST_API_KEY in .env:
//   npm run example        and open http://localhost:4000
import { createServer } from 'node:http';

const PLATFORM = (process.env.BASE_URL || 'http://localhost:8080').replace(/\/+$/, '');
const PORT = Number(process.env.SHOP_PORT || 4000);
const SHOP = `http://localhost:${PORT}`;

async function platform(path: string, body?: object) {
  const res = await fetch(PLATFORM + path, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${process.env.TEST_API_KEY}`, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const data: any = await res.json();
  if (!res.ok) throw new Error(data.error.message);
  return data;
}

const page = (body: string) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Fern & Fig</title>
<style>body{font:16px/1.55 Georgia,serif;color:#26322b;background:#f4f1ea;margin:0;padding:40px 20px}main{max-width:460px;margin:auto}h1{font-size:28px;margin:0 0 4px}p{margin:0 0 24px}</style>
<main><h1>Fern & Fig</h1>${body}</main></html>`;

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', SHOP);
  let html: string;
  try {
    if (url.pathname === '/') {
      // The price is decided here, on the server, never in the browser.
      const p = await platform('/v1/payments', { amount: 3200, currency: 'USD', country: 'US', description: 'Olive tree, 60 cm', customer: { email: 'ana@example.com' }, return_url: `${SHOP}/thanks` });
      html = page(`<p>Olive tree, 60 cm. $32.00</p>
<hover-checkout url="${p.checkout_url}" accent="#2f6b4a" hide-summary></hover-checkout>
<script src="${PLATFORM}/assets/embed.js"></script>
<script>
  const checkout = document.querySelector('hover-checkout');
  checkout.addEventListener('paid', (e) => location.assign('/thanks?payment=' + e.detail.payment));
</script>`);
    } else if (url.pathname === '/thanks') {
      // Do not believe the browser: ask the platform.
      const id = url.searchParams.get('payment') ?? '';
      const p = await platform(`/v1/payments/${encodeURIComponent(id)}`);
      html = page(p.status === 'succeeded' ? '<p id="thanks">Thank you! Your olive tree is on its way.</p>' : '<p id="thanks">We have not received your payment yet.</p>');
    } else {
      res.writeHead(404).end();
      return;
    }
  } catch (e: any) {
    console.error(e.message);
    html = page('<p>Something went wrong. Please try again.</p>');
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
}).listen(PORT, () => console.log(`Shop on ${SHOP}`));
