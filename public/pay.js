// The checkout page. It knows nothing about any single channel: each one brings
// a plugin, /assets/channels/<id>.js, that exports mount(panel, ctx).
const $ = (id) => document.getElementById(id);
const id = location.pathname.split('/')[2];

// Inside <hover-checkout> we are a frame in the shop's page and report to it. Nothing
// we send is secret, and frame-ancestors decides which sites can be on the other end.
const query = new URLSearchParams(location.search);
const embedded = query.has('embed') && window.parent !== window;
const tell = (type, data = {}) => embedded && window.parent.postMessage({ source: 'hover-checkout', type, ...data }, '*');
if (embedded) {
  document.documentElement.classList.add('embedded');
  if (query.has('hide-summary')) document.documentElement.classList.add('no-summary');
  const accent = query.get('accent');
  if (/^[0-9a-f]{6}$/i.test(accent ?? '')) document.documentElement.style.setProperty('--go', `#${accent}`);
  new ResizeObserver(() => tell('resize', { height: Math.ceil(document.querySelector('main').getBoundingClientRect().height) })).observe(document.querySelector('main'));
}

// The secret arrives after the "#", so it never reaches a server log. Keep it for
// the way back from a bank redirect, and take it out of the address bar.
let secret = location.hash.slice(1);
try {
  if (secret) sessionStorage.setItem(id, secret);
  else secret = sessionStorage.getItem(id) ?? '';
} catch {}
history.replaceState(null, '', location.pathname);

async function api(path, body) {
  const res = await fetch(`/checkout/${id}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error.message), data.error, { status: res.status });
  return data;
}

export function money(amount, currency) {
  const zero = 'BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF'.split(' ');
  const three = 'BHD IQD JOD KWD LYD OMR TND'.split(' ');
  const digits = zero.includes(currency) ? 0 : three.includes(currency) ? 3 : 2;
  return new Intl.NumberFormat(undefined, { style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount / 10 ** digits);
}

const plugins = new Map(); // channel id -> what mount() returned
let selected;
let busy = false;

function setBusy(on) {
  busy = on;
  $('submit').disabled = on;
  $('pay').setAttribute('aria-busy', on);
  for (const r of document.querySelectorAll('input[name=channel]')) r.disabled = on;
}
function showError(message) {
  $('error').textContent = message ?? '';
  $('error').hidden = !message;
}
function finish(title, text, link) {
  $('pay').hidden = true;
  $('result').hidden = false;
  $('result-title').textContent = title;
  $('result-text').textContent = text;
  if (link) {
    $('result-link').href = link;
    $('result-link').hidden = false;
  }
}

// What was wrong is being put right.
$('channels').addEventListener('input', () => showError());

/** Show the payment's state. Returns true when the customer is done here. */
function settle(p) {
  if (p.status === 'succeeded' || p.status === 'authorized') {
    $('notice').hidden = true;
    const back = p.return_url && new URL(p.return_url);
    if (back) back.searchParams.set('payment', p.id);
    finish('Payment complete', `${money(p.amount, p.currency)} has been ${p.status === 'authorized' ? 'approved' : 'paid'}.`, embedded ? undefined : back?.href);
    tell('paid', { payment: p.id, status: p.status });
    if (back && !embedded) setTimeout(() => location.assign(back.href), 1800);
    else if (p.status === 'authorized') watch();
    return true;
  }
  if (p.status === 'canceled') {
    finish('This payment was canceled', 'Go back to the shop to start again.', embedded ? undefined : p.return_url);
    tell('canceled', { payment: p.id });
    return true;
  }
  return false;
}

/** Money is only on hold so far. While this page stays open, the shop may release it and let the customer pay another way. */
let watching = false;
async function watch() {
  if (watching) return;
  watching = true;
  const until = Date.now() + 30 * 60_000;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 3000));
    if (document.hidden) continue;
    const view = await api('').catch(() => null);
    if (!view || view.payment.status === 'authorized' || view.payment.status === 'processing') continue;
    watching = false;
    if (view.payment.status !== 'requires_payment_method') return void (view.payment.status === 'canceled' && settle(view.payment));
    $('result').hidden = true;
    $('pay').hidden = false;
    $('notice').textContent = 'The shop released your earlier payment, so you have not been charged. Choose how to pay.';
    $('notice').hidden = false;
    setBusy(false);
    draw(view);
    tell('reopened', { payment: id });
    return;
  }
}

/** Wait until the channel has decided. */
async function poll() {
  let p;
  for (let i = 0; i < 20; i++) {
    p = await api('/sync', {}).catch(() => p);
    if (p && p.status !== 'processing') return p;
    await new Promise((r) => setTimeout(r, Math.min(1000 + i * 250, 4000)));
  }
  tell('processing', { payment: id });
  finish('Your payment is still being processed', 'Do not pay again. The shop will confirm the payment as soon as your bank does.');
  return null;
}

/** Follow a payment from the server's answer to its end. `sdkAction` runs a channel's own 3DS step. */
async function follow(p, sdkAction) {
  if (p.status === 'requires_action') {
    if (p.next_action?.type === 'redirect') {
      // Banks and wallets refuse to run in a frame, so the whole tab has to go there.
      if (embedded) return tell('redirect');
      return location.assign(p.next_action.url);
    }
    if (sdkAction) {
      try {
        await sdkAction(p.next_action ?? {});
      } catch (e) {
        await api('/sync', {}).catch(() => {}); // record the failed check now, not when a webhook comes
        throw e;
      }
      p = await api('/sync', {});
    }
  }
  if (p.status === 'processing') p = await poll();
  if (!p || settle(p)) return;
  if (p.status === 'requires_payment_method') throw new Error(p.last_error?.message ?? 'The payment did not go through. Try again or pay another way.');
  throw new Error('The payment was not confirmed. Try again or pay another way.');
}

async function select(channel, view, panel) {
  selected = channel.id;
  for (const el of document.querySelectorAll('.panel')) el.hidden = el !== panel;
  $('submit').hidden = true;
  if (!plugins.has(channel.id)) {
    panel.innerHTML = '<p class="note">Loading…</p>';
    const ctx = {
      payment: view.payment,
      merchant: view.merchant,
      name: channel.page,
      config: channel.config,
      maxInstallments: channel.max_installments,
      plans: async (payment_method) => (await api('/installments', { channel: channel.id, payment_method })).data,
      session: () => api('/session', { channel: channel.id }),
      confirm: (payment_method) => api('/confirm', { channel: channel.id, payment_method }),
      follow,
      showError,
      setBusy,
    };
    try {
      const { mount } = await import(`/assets/channels/${channel.flow === 'redirect' ? 'redirect' : channel.id}.js`);
      const box = document.createElement('div');
      panel.replaceChildren(box); // SDKs measure their container, so it must be on the page
      plugins.set(channel.id, (await mount(box, ctx)) ?? {});
    } catch (e) {
      console.error(e);
      panel.innerHTML = '<p class="note"></p>';
      panel.firstChild.textContent = e.customer ?? 'This way to pay is not available right now. Choose another one.';
      return;
    }
  }
  if (selected === channel.id) $('submit').hidden = !plugins.get(channel.id).submit;
}

$('submit').addEventListener('click', async () => {
  if (busy) return;
  setBusy(true);
  showError();
  try {
    await plugins.get(selected).submit();
  } catch (e) {
    // Perhaps it was paid meanwhile, say in another tab. Then that is the news, not the failure.
    const view = await api('').catch(() => null);
    let now = view?.payment;
    if (now?.status === 'processing') now = await poll();
    if (view && (!now || settle(now))) return;
    // An earlier try is still open somewhere. Only the customer can finish it, so show the way.
    if (e.code === 'attempt_in_progress' && offerReturn(now)) return setBusy(false), showError(e.message);
    const moved = reoffer(view);
    showError(moved ? `${e.message} You can try again below; we will use another bank connection.` : e.message);
    tell('failed', { payment: id, message: e.message });
  }
  setBusy(false);
});

export function loadScript(src) {
  return new Promise((done, fail) => {
    const s = Object.assign(document.createElement('script'), { src, onload: done, onerror: () => fail(new Error(`could not load ${src}`)) });
    document.head.append(s);
  });
}

async function start() {
  const view = await api('');
  let p = view.payment;
  document.title = `${money(p.amount, p.currency)} · ${view.merchant}`;
  $('merchant').textContent = view.merchant;
  $('amount').textContent = money(p.amount, p.currency);
  $('description').textContent = p.description ?? '';
  $('test').hidden = p.livemode;
  $('agreement').textContent = terms(view);
  $('agreement').hidden = !view.agreement;

  // Back from a redirect, or reloaded while the bank was deciding.
  if (p.status === 'processing' || p.status === 'requires_action') p = await api('/sync', {}).catch(() => p);
  if (p.status === 'processing') {
    $('loading').textContent = 'Checking your payment…';
    p = await poll();
  }
  if (!p || settle(p)) return;
  // The embedded checkout sent the tab here on its way to a bank page (see embed.js).
  if (query.has('continue') && p.next_action?.type === 'redirect') return location.assign(p.next_action.url);

  // Coming back unpaid can change what routing recommends, so ask again.
  draw(p === view.payment ? view : await api(''));
  offerReturn(p);
  if (p.last_error) showError(p.last_error.message);
  tell('ready', { payment: p.id });
}

/** What the customer agrees to by paying, when more charges will follow. */
function terms({ agreement: a, payment: p, merchant }) {
  if (!a) return '';
  if (!a.interval) return `By paying, you allow ${merchant} to charge the same card or account again later, as agreed with them.`;
  const every = a.interval_count === 1 ? `every ${a.interval}` : `every ${a.interval_count} ${a.interval}s`;
  return `${money(p.amount, p.currency)} ${every}, ${a.max_charges ? `${a.max_charges} payments in all` : 'until you cancel'}. By paying, you allow ${merchant} to charge the same card or account each time.`;
}

let offered = '';
function draw(view, prefer) {
  $('loading').hidden = true;
  showError();
  $('submit').textContent = `Pay ${money(view.payment.amount, view.payment.currency)}`;
  offered = view.channels.map((c) => c.id).join();
  plugins.clear();
  for (const el of document.querySelectorAll('.channel')) el.remove();
  $('channels').hidden = !view.channels.length;
  $('submit').hidden = true;
  $('pay').setAttribute('aria-busy', 'false');
  if (!view.channels.length) return showError('No way to pay is set up for this payment. Please contact the shop.');
  const first = view.channels.find((c) => c.id === prefer) ?? view.channels[0];
  for (const channel of view.channels) {
    const box = document.createElement('div');
    box.className = 'channel';
    const label = document.createElement('label');
    const radio = Object.assign(document.createElement('input'), { type: 'radio', name: 'channel', value: channel.id, checked: channel === first });
    const panel = Object.assign(document.createElement('div'), { className: 'panel', hidden: channel !== first });
    label.append(radio, channel.name);
    box.append(label, panel);
    $('channels').append(box);
    radio.addEventListener('change', () => (showError(), select(channel, view, panel)));
    if (channel === first) select(channel, view, panel);
  }
}

/** The way back to a bank's or channel's page that the customer left. Returns false if there is none. */
function offerReturn(p) {
  const url = p?.status === 'requires_action' && p.next_action?.type === 'redirect' && p.next_action.url;
  $('notice').hidden = !url;
  if (!url) return false;
  const go = Object.assign(document.createElement('button'), { type: 'button', className: 'resume', textContent: 'Continue there', onclick: () => (embedded ? tell('redirect') : location.assign(url)) });
  $('notice').replaceChildren('You started this payment and did not finish it on the bank’s or payment page. ', go);
  return true;
}

/** After a failed try, routing may offer another card processor in place of the one that said no. */
function reoffer(view) {
  if (!view || view.channels.map((c) => c.id).join() === offered) return false;
  const added = view.channels.find((c) => !offered.split(',').includes(c.id));
  draw(view, added?.id);
  return Boolean(added); // otherwise one was only taken away
}

start().catch((e) => {
  tell('error', { message: e.message });
  finish(e.status === 404 ? 'This payment link is not valid' : 'Something went wrong', e.status === 404 ? 'Open the link from the shop again.' : 'Reload the page to try again.');
});
