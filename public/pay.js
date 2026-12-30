// The checkout page. It knows nothing about any single channel: each one brings
// a plugin, /assets/channels/<id>.js, that exports mount(panel, ctx).
import { language, said, t } from './i18n.js';
export { t };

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
const opened = Boolean(secret); // by its link, not on the way back from a bank
try {
  if (secret) sessionStorage.setItem(id, secret);
  else secret = sessionStorage.getItem(id) ?? '';
} catch {}
history.replaceState(null, '', location.pathname);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/** How long to wait for an answer, in milliseconds. A connection can also hang without ever breaking. */
const PATIENCE = { '/confirm': 90_000, '/sync': 30_000, '/session': 30_000, '/installments': 30_000 };
/** `lost`: nobody answered, so nobody knows what the server did. Not the same as a no. */
async function api(path, body) {
  let res, data;
  try {
    res = await fetch(`/checkout/${id}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(PATIENCE[path] ?? 15_000),
    });
    data = await res.json();
  } catch {}
  if (!data || (res.status >= 500 && data.error?.code === 'internal_error') || (!res.ok && !data.error)) throw Object.assign(new Error(t('The connection dropped. Check your internet and try again.')), { lost: true });
  if (!res.ok) throw Object.assign(new Error(), data.error, { message: (data.error.code === 'declined' ? said : t)(data.error.message), status: res.status });
  const p = data.payment ?? data;
  if (p.tries !== undefined) tries = p.tries;
  return data;
}
let tries = 0; // how many times this payment was tried, as far as we know

/** Ask until somebody answers. Only for questions that may be asked twice. Says so on the page when it takes longer. */
async function patient(path, body) {
  for (let i = 0; ; i++) {
    try {
      const data = await api(path, body);
      checking(false);
      return data;
    } catch (e) {
      if (!e.lost) throw (checking(false), e);
      checking(true);
      // At once when the browser says it is online again.
      await new Promise((r) => (setTimeout(r, Math.min(1000 * 2 ** i, 5000)), addEventListener('online', r, { once: true })));
    }
  }
}

/** While we do not know if the customer has paid, nothing here may be pressed. */
let unsure = false;
function checking(on, slow = false) {
  $('checking').lastElementChild.hidden = slow; // the connection is fine then, only the bank takes its time
  if (on === unsure) return;
  unsure = on;
  $('checking').hidden = !on;
  if (!on) return;
  showError();
  setBusy(true);
  tell('unknown', { payment: id });
}

/**
 * Send the payment. If the answer gets lost, find out what became of it before anyone may try again. The same payment
 * cannot be charged twice, but a customer who reads "failed" goes and buys it a second time.
 */
let sent = false; // did the try that runs now get as far as the server?
async function confirm(channel, payment_method) {
  sent = true;
  const before = tries;
  const slow = setTimeout(() => checking(true, true), 10_000); // most answers take two seconds; say something before the customer leaves
  try {
    const p = await api('/confirm', { channel, payment_method });
    checking(false);
    return p;
  } catch (e) {
    if (!e.lost) throw (checking(false), e);
  } finally {
    clearTimeout(slow);
  }
  checking(true);
  let p;
  for (let i = 0; i < 3; i++) {
    p = (await patient('')).payment;
    if (p.tries > before || !['requires_payment_method', 'requires_action'].includes(p.status)) return p;
    await pause(1500); // the request may be slower than our question
  }
  throw Object.assign(new Error(t('The connection dropped before your payment was sent. You have not been charged. Try again.')), { code: 'not_sent' });
}

export function money(amount, currency) {
  const zero = 'BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF'.split(' ');
  const three = 'BHD IQD JOD KWD LYD OMR TND'.split(' ');
  const digits = zero.includes(currency) ? 0 : three.includes(currency) ? 3 : 2;
  return new Intl.NumberFormat(language, { style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount / 10 ** digits);
}

const date = (seconds) => new Intl.DateTimeFormat(language, { dateStyle: 'long', timeZone: 'UTC' }).format(seconds * 1000);

const plugins = new Map(); // channel id -> what mount() returned
const plans = new Map(); // channel id -> the installment plan chosen in its form
let selected;
let busy = false;
let shop = {}; // who sells, and where to ask

function setBusy(on) {
  busy = on;
  $('submit').disabled = on;
  $('pay').setAttribute('aria-busy', on);
  for (const r of document.querySelectorAll('input[name=channel]')) r.disabled = on || r.dataset.broken === 'true';
}
function showError(message) {
  $('error').textContent = message ?? '';
  $('error').hidden = !message;
}
const make = (tag, props = {}, ...children) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
};
/** `lines`: [name, value] pairs below the text, as on a receipt. */
function finish(title, text, { link, lines = [], more = [] } = {}) {
  checking(false);
  $('pay').hidden = true;
  $('result').hidden = false;
  $('result-title').textContent = title;
  $('result-text').textContent = text;
  $('receipt').replaceChildren(...lines.filter(Boolean).flatMap(([k, v]) => [make('dt', { textContent: k }), make('dd', {}, v)]));
  $('receipt').hidden = !lines.filter(Boolean).length;
  $('result-more').replaceChildren(...more.filter(Boolean));
  $('result-link').hidden = !link;
  if (link) $('result-link').href = link;
}
/** Where the customer can ask, if the shop told us. */
function contact() {
  if (!shop.support) return null;
  const mail = !/^https?:/.test(shop.support);
  return [t('Questions?'), make('a', { href: mail ? `mailto:${shop.support}` : shop.support, textContent: mail ? shop.support : new URL(shop.support).host, target: mail ? '' : '_blank', rel: 'noopener' })];
}
const wayBack = (p) => {
  const back = p.return_url && new URL(p.return_url);
  if (back) back.searchParams.set('payment', p.id);
  return back?.href;
};

// What was wrong is being put right.
$('channels').addEventListener('input', () => showError());

/** What happened to the customer's money, in words and as a receipt. Never the price where less, or nothing, was charged. */
function receipt(p) {
  const m = (n) => money(n, p.currency);
  const [held, back, coming, returned] = [p.amount_capturable, p.amount_refunded, p.amount_refund_pending, p.amount_returned];
  const plan = p.installment_plan ?? (p.installments ? (plans.get(selected)?.count === p.installments ? plans.get(selected) : { count: p.installments }) : null);
  let title = t('Payment complete');
  let text = t('{amount} has been paid.', { amount: m(p.amount_captured) });
  if (p.status === 'authorized' && !p.amount_captured) {
    title = t('Payment approved');
    text = t('{amount} is reserved. You have not been charged yet; {merchant} collects it later, for example when your order ships.', { amount: m(p.amount), merchant: shop.merchant });
  } else if (returned && returned >= p.amount_captured - back - coming) {
    title = t('Payment returned');
    text = t('{amount} went back to you through your bank.', { amount: m(returned) });
  } else if (coming) {
    title = t('Refund on its way');
    text = t('{amount} is being refunded. Your bank has not confirmed it yet.', { amount: m(coming) });
  } else if (back) {
    title = back >= p.amount_captured ? t('Refunded') : t('Partly refunded');
    text = t('{amount} has been refunded. Banks often take 5 to 10 days to show it.', { amount: m(back) });
  } else if (held) text = t('{amount} has been charged. Another {rest} is still reserved.', { amount: m(p.amount_captured), rest: m(held) });
  else if (p.amount_released) text = t('{amount} has been charged. The other {rest} that was reserved is released.', { amount: m(p.amount_captured), rest: m(p.amount_released) });
  else if (plan) text = plan.total ? t('You pay {plan}, {total} in total.', { plan: planText(plan, p.currency), total: m(plan.total) }) : t('You pay in {count} monthly parts. Your bank confirms the amount of each.', { count: plan.count });
  const differs = p.amount_captured !== p.amount || back || coming || returned;
  const s = p.subscription;
  const every = s && period(s);
  return {
    title, text,
    lines: [
      (differs || plan) && [t('Order total'), m(p.amount)],
      differs && [t('Charged'), m(p.amount_captured)],
      held > 0 && [t('Reserved, not charged'), m(held)],
      p.amount_released > 0 && [t('Released'), m(p.amount_released)],
      coming > 0 && [t('Refund not confirmed yet'), m(coming)],
      back > 0 && [t('Refunded'), m(back)],
      returned > 0 && [t('Returned by your bank'), m(returned)],
      plan?.total > p.amount && [t('Installment fee'), m(plan.total - p.amount)],
      s && [t('Subscription'), `${m(p.amount)} ${every}${s.max_charges ? `, ${t('{count} payments in all', { count: s.max_charges })}` : ''}`],
      s && ['active', 'past_due'].includes(s.status) && s.next_charge && (s.ends ? [t('Ends on'), date(s.next_charge)] : [t('Next payment'), date(s.next_charge)]),
      s && ['canceled', 'ended'].includes(s.status) && [t('Status'), t('Ended. No further payments')],
      [t('Order number'), p.order],
      contact(),
    ],
    more: s ? manage(p) : [],
  };
}
/** Whoever agrees to further charges must find the way out where they agreed. */
function manage(p) {
  const s = p.subscription;
  const own = make('p', { className: 'note' }, `${t('Keep this link to come back here:')} `, make('a', { href: `${location.pathname}#${secret}`, textContent: t('Your subscription') }));
  if (shop.manage_url) return [make('p', {}, make('a', { href: shop.manage_url, textContent: t('Manage your subscription'), target: '_blank', rel: 'noopener' }))];
  if (!s.can_cancel) return [!['canceled', 'ended'].includes(s.status) && make('p', { className: 'note', textContent: s.ends ? t('Your subscription is canceled. There will be no further payments.') : s.max_charges ? t('It runs for {count} payments. To change it, ask {merchant}.', { count: s.max_charges, merchant: shop.merchant }) : t('It continues until you cancel. To change or cancel it, ask {merchant}.', { merchant: shop.merchant }) }), own];
  const ask = make('button', { type: 'button', className: 'resume', textContent: t('Cancel subscription') });
  const box = make('p', { className: 'note' }, `${t('It continues until you cancel.')} `, ask);
  ask.onclick = () => {
    const yes = make('button', { type: 'button', className: 'resume', textContent: t('Yes, cancel it') });
    const no = make('button', { type: 'button', className: 'resume', textContent: t('Keep it'), onclick: () => settle(p, true) });
    yes.onclick = async () => {
      yes.disabled = no.disabled = true;
      try {
        settle(await api('/cancel_subscription', {}), true);
      } catch (e) {
        yes.disabled = no.disabled = false;
        box.append(make('span', { className: 'wrong', textContent: ` ${e.message}` }));
      }
    };
    box.replaceChildren(`${s.status === 'active' ? t('Cancel it? What you have paid for stays yours until {date}.', { date: date(s.next_charge) }) : t('Cancel it? There will be no further payments.')} `, yes, ' ', no);
  };
  return [box, own];
}

/** Show the payment's state. Returns true when the customer is done here. `again`: only bring the receipt up to date. */
function settle(p, again = false) {
  if (p.status === 'succeeded' || p.status === 'authorized') {
    $('notice').hidden = true;
    const { title, text, lines, more } = receipt(p);
    const back = wayBack(p);
    finish(title, text, { link: embedded ? undefined : back, lines, more });
    if (again) return true;
    tell('paid', { payment: p.id, status: p.status });
    // Someone who opens the link of a paid order wants to read it. After paying, on to the shop; terms need longer to read.
    if (back && !embedded && !justLooking) setTimeout(() => location.assign(back), p.subscription || p.installments ? 8000 : p.status === 'authorized' ? 4000 : 1800);
    else if (p.status === 'authorized') watch(p.status);
    return true;
  }
  if (p.status === 'canceled') {
    const lines = [[t('Order number'), p.order], contact()];
    if (p.expired) finish(t('This payment link has expired'), t('You have not been charged. Ask {merchant} for a new link.', { merchant: shop.merchant }), { link: embedded ? undefined : p.return_url, lines });
    else finish(t('This payment was canceled'), p.return_url ? t('You have not been charged. Go back to the shop to start again.') : t('You have not been charged. Ask {merchant} if you still want to order.', { merchant: shop.merchant }), { link: embedded ? undefined : p.return_url, lines });
    tell('canceled', { payment: p.id });
    return true;
  }
  return false;
}
let justLooking = false;

/**
 * The page stays open, and things go on: the bank decides, the shop collects a hold, or releases it and lets the customer
 * pay another way.
 */
let watching = false;
async function watch(status) {
  if (watching) return;
  watching = true;
  const until = Date.now() + 30 * 60_000;
  for (let i = 1; Date.now() < until; i++) {
    await pause(3000);
    if (document.hidden) continue;
    const view = await (status === 'processing' && i % 4 === 0 ? api('/sync', {}).then(() => api('')) : api('')).catch(() => null);
    const p = view?.payment;
    if (!p || p.status === status || p.status === 'processing') continue;
    watching = false;
    if (p.status !== 'requires_payment_method') return void settle(p, status === 'authorized' && p.status === 'succeeded');
    $('result').hidden = true;
    $('pay').hidden = false;
    setBusy(false);
    draw(view);
    if (status === 'authorized') {
      $('notice').textContent = t('The shop released your earlier payment, so you have not been charged. Choose how to pay.');
      $('notice').hidden = false;
      tell('reopened', { payment: id });
    } else showError(p.last_error ? said(p.last_error.message) : t('The payment did not go through. Try again or pay another way.'));
    return;
  }
}

/** Wait until the channel has decided. */
async function poll() {
  let p;
  for (let i = 0; i < 20; i++) {
    p = await patient('/sync', {}).catch(() => p);
    if (p && p.status !== 'processing') return p;
    await pause(Math.min(1000 + i * 250, 4000));
  }
  tell('processing', { payment: id });
  finish(t('Your payment is still being processed'), t('Do not pay again. This page tells you as soon as your bank has decided.'), { lines: [p && [t('Order number'), p.order], contact()] });
  watch('processing');
  return null;
}
/** What the channel says now. If it cannot be asked, the payment is undecided, not failed. */
const sync = () => patient('/sync', {}).catch(async () => ((p) => (p.status === 'requires_action' ? { ...p, status: 'processing' } : p))((await patient('')).payment));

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
        p = await sync(); // record the failed check now, not when a webhook comes; and perhaps it went through after all
        if (!['processing', 'succeeded', 'authorized'].includes(p.status)) throw e;
      }
      if (p.status === 'requires_action') p = await sync();
    }
  }
  if (p.status === 'processing') p = await poll();
  if (!p || settle(p)) return;
  if (p.status === 'requires_payment_method') throw new Error(p.last_error ? said(p.last_error.message) : t('The payment did not go through. Try again or pay another way.'));
  throw new Error(t('The payment was not confirmed. Try again or pay another way.'));
}

/** After a try that did not work: is it really so, what does the customer read, and what does the shop hear? */
async function wentWrong(e) {
  if (!sent) {
    // Nothing has left this page yet: an empty field, a typing error, a form that could not make a token.
    showError(e.message);
    tell('invalid', { payment: id, message: e.message });
    return setBusy(false);
  }
  sent = false;
  // Perhaps it was paid meanwhile, say in another tab. Then that is the news, not the failure.
  const view = await patient('').catch(() => null);
  checking(false);
  let now = view?.payment;
  if (now?.status === 'processing') now = await poll();
  if (view && (!now || settle(now))) return;
  // An earlier try is still open somewhere. Only the customer can finish it, so show the way.
  if (e.code === 'attempt_in_progress' && offerReturn(now)) return setBusy(false), showError(e.message);
  const moved = reoffer(view);
  showError(moved ? `${e.message} ${t('You can try again below; we will use another bank connection.')}` : e.message);
  tell('failed', { payment: id, message: e.message, reason: e.code === 'channel_unavailable' || e.code === 'not_sent' ? e.code : 'declined' });
  setBusy(false);
}

/** The button says what pressing it means. */
function updateButton(p) {
  const plan = plans.get(selected);
  const m = (n) => money(n, p.currency);
  $('submit').textContent = plan ? t('Confirm {count} payments', { count: plan.count }) : t('Pay {amount}', { amount: m(p.amount) });
  $('plan').hidden = !plan;
  if (!plan) return;
  $('plan').replaceChildren(
    ...(plan.total
      ? [make('span', { textContent: t('Price {amount}', { amount: m(p.amount) }) }), make('span', { textContent: plan.total > p.amount ? t('Installment fee {amount}', { amount: m(plan.total - p.amount) }) : t('No installment fee') }), make('strong', { textContent: planText(plan, p.currency) }), make('strong', { textContent: t('Total {amount}', { amount: m(plan.total) }) })]
      : [make('span', { textContent: t('Price {amount}', { amount: m(p.amount) }) }), make('strong', { textContent: t('{count} monthly payments', { count: plan.count }) }), make('span', { className: 'wide', textContent: t('Your bank decides about fees and confirms the amount of each payment.') })]),
  );
}
export const planText = (plan, currency) => (plan.each * plan.count === plan.total ? t('{count} × {amount} a month', { count: plan.count, amount: money(plan.each, currency) }) : t('{count} × about {amount} a month', { count: plan.count, amount: money(plan.each, currency) }));

let ready = false; // has the shop heard that the customer can pay?
async function select(channel, view, panel) {
  selected = channel.id;
  for (const el of document.querySelectorAll('.panel')) el.hidden = el !== panel;
  panel.previousElementSibling.querySelector('input').checked = true;
  $('submit').hidden = true;
  $('retry').hidden = true;
  updateButton(view.payment);
  if (!plugins.has(channel.id)) {
    panel.innerHTML = '<p class="note"></p>';
    panel.firstChild.textContent = t('Loading…');
    const ctx = {
      payment: view.payment,
      merchant: view.merchant,
      name: channel.page,
      config: channel.config,
      maxInstallments: channel.max_installments,
      plans: async (payment_method) => (await api('/installments', { channel: channel.id, payment_method })).data,
      setPlan: (plan) => (plan ? plans.set(channel.id, plan) : plans.delete(channel.id), selected === channel.id && updateButton(view.payment)),
      session: () => api('/session', { channel: channel.id }),
      confirm: (payment_method) => confirm(channel.id, payment_method),
      follow,
      failed: wentWrong,
      showError,
      setBusy,
    };
    const drawing = drawn;
    try {
      const until = AbortSignal.timeout(20_000);
      const late = new Promise((_, fail) => until.addEventListener('abort', () => fail(new Error(`${channel.id} did not load in time`)), { once: true }));
      late.catch(() => {});
      // A module that failed to load is remembered as failed, so another try needs another address.
      const { mount } = await Promise.race([late, import(`/assets/channels/${channel.flow === 'redirect' ? 'redirect' : channel.id}.js${retries ? `?again=${retries}` : ''}`)]);
      const box = document.createElement('div');
      panel.replaceChildren(box); // SDKs measure their container, so it must be on the page
      const plugin = (await Promise.race([late, mount(box, ctx)])) ?? {};
      if (drawing !== drawn) return;
      plugins.set(channel.id, plugin);
    } catch (e) {
      console.error(e);
      if (drawing === drawn) broken(channel, view, panel, e.customer);
      return;
    }
  }
  if (selected === channel.id) $('submit').hidden = !plugins.get(channel.id).submit;
  if (!ready) tell('ready', { payment: id });
  ready = true;
}

/** This way to pay does not start. Open the next one; if there is none, offer to try again or to go back. */
function broken(channel, view, panel, why) {
  panel.innerHTML = '<p class="note"></p>';
  panel.firstChild.textContent = why ? t(why) : t('Not available right now.');
  const radio = panel.previousElementSibling.querySelector('input');
  radio.disabled = true;
  radio.dataset.broken = true;
  if (selected !== channel.id) return;
  const next = view.channels.map((c) => [c, document.querySelector(`input[name=channel][value="${CSS.escape(c.id)}"]`)]).find(([, r]) => r && r.dataset.broken !== 'true');
  if (next) {
    select(next[0], view, next[1].closest('.channel').querySelector('.panel'));
    panel.hidden = false; // so that it says why the other one opened
    return;
  }
  stuck(view.payment);
}
let retries = 0;
function stuck(p) {
  tell('unavailable', { payment: id });
  const again = make('button', { type: 'button', textContent: t('Try again') });
  again.onclick = async () => {
    again.disabled = true;
    retries++;
    draw(await patient(''));
    setBusy(false);
  };
  const back = !embedded && p.return_url && make('a', { href: p.return_url, textContent: t('Back to the shop') });
  const ask = contact();
  $('retry').replaceChildren(make('p', { textContent: t('No way to pay works right now. You have not been charged.') }), again, ...(back ? [back] : []), ...(ask ? [make('p', { className: 'note' }, `${ask[0]} `, ask[1])] : []));
  $('retry').hidden = false;
}

$('submit').addEventListener('click', async () => {
  if (busy) return;
  setBusy(true);
  showError();
  try {
    await plugins.get(selected).submit();
    if (!$('pay').hidden && !unsure && embedded) setBusy(false); // the whole tab goes to the bank; if it cannot, the button must work
  } catch (e) {
    await wentWrong(e);
  }
});

export function loadScript(src) {
  return new Promise((done, fail) => {
    const s = Object.assign(document.createElement('script'), { src, onload: done, onerror: () => fail(new Error(`could not load ${src}`)) });
    document.head.append(s);
  });
}

/** Words that stand in the page itself. */
function translate() {
  for (const e of document.querySelectorAll('[data-t]')) e.textContent = t(e.textContent);
}
function greet(view) {
  shop = view;
  const p = view.payment;
  document.title = `${money(p.amount, p.currency)} · ${view.merchant}`;
  $('merchant').textContent = view.merchant;
  $('amount').textContent = money(p.amount, p.currency);
  $('description').textContent = p.description ?? '';
  $('test').hidden = p.livemode;
  $('agreement').textContent = terms(view);
  $('agreement').hidden = !view.agreement;
}

async function start() {
  translate();
  const view = await patient('');
  setBusy(false);
  let p = view.payment;
  greet(view);
  justLooking = opened && (p.status === 'succeeded' || p.status === 'authorized');

  // Back from a redirect, or reloaded while the bank was deciding.
  if (p.status === 'processing' || p.status === 'requires_action') p = await api('/sync', {}).catch(() => p);
  if (p.status === 'processing') {
    $('loading').textContent = t('Checking your payment…');
    p = await poll();
  }
  if (!p || settle(p)) return;
  // The embedded checkout sent the tab here on its way to a bank page (see embed.js).
  if (query.has('continue') && p.next_action?.type === 'redirect') return location.assign(p.next_action.url);

  // Coming back unpaid can change what routing recommends, so ask again.
  draw(p === view.payment ? view : await patient(''));
  offerReturn(p);
  if (p.last_error) showError(said(p.last_error.message));
}

const period = (s) => (s.interval_count === 1 ? t(`every ${s.interval}`) : t(`every {count} ${s.interval}s`, { count: s.interval_count }));
/** What the customer agrees to by paying, when more charges will follow. */
function terms({ agreement: a, payment: p, merchant }) {
  if (!a) return '';
  if (!a.interval) return t('By paying, you allow {merchant} to charge the same card or account again later, as agreed with them.', { merchant });
  const how = `${money(p.amount, p.currency)} ${period(a)}, ${a.max_charges ? t('{count} payments in all', { count: a.max_charges }) : t('until you cancel')}`;
  return `${how}. ${t('By paying, you allow {merchant} to charge the same card or account each time.', { merchant })}`;
}

let offered = '';
let drawn = 0;
function draw(view, prefer) {
  drawn++;
  shop = view;
  $('loading').hidden = true;
  $('retry').hidden = true;
  showError();
  offered = view.channels.map((c) => c.id).join();
  plugins.clear();
  plans.clear();
  for (const el of document.querySelectorAll('.channel')) el.remove();
  $('channels').hidden = !view.channels.length;
  $('submit').hidden = true;
  $('plan').hidden = true;
  $('pay').setAttribute('aria-busy', 'false');
  if (!view.channels.length) return stuck(view.payment);
  const first = view.channels.find((c) => c.id === prefer) ?? view.channels[0];
  for (const channel of view.channels) {
    const radio = make('input', { type: 'radio', name: 'channel', value: channel.id, checked: channel === first });
    const panel = make('div', { className: 'panel', hidden: channel !== first });
    $('channels').append(make('div', { className: 'channel' }, make('label', {}, radio, t(channel.name)), panel));
    radio.addEventListener('change', () => (showError(), select(channel, view, panel)));
  }
  select(first, view, document.querySelector(`input[name=channel][value="${CSS.escape(first.id)}"]`).closest('.channel').querySelector('.panel'));
}

/** The way back to a bank's or channel's page that the customer left. Returns false if there is none. */
function offerReturn(p) {
  const url = p?.status === 'requires_action' && p.next_action?.type === 'redirect' && p.next_action.url;
  $('notice').hidden = !url;
  if (!url) return false;
  const go = make('button', { type: 'button', className: 'resume', textContent: t('Continue there'), onclick: () => (embedded ? tell('redirect') : location.assign(url)) });
  $('notice').replaceChildren(`${t('You started this payment and did not finish it on the bank’s or payment page.')} `, go);
  return true;
}

/** After a failed try, routing may offer another card processor in place of the one that said no. */
function reoffer(view) {
  if (!view || view.channels.map((c) => c.id).join() === offered) return false;
  const added = view.channels.find((c) => !offered.split(',').includes(c.id));
  draw(view, added?.id);
  return Boolean(added); // otherwise one was only taken away
}

// Back from the bank by the browser's Back button, the page would wake up as it was: busy, and out of date.
addEventListener('pageshow', (e) => e.persisted && location.reload());

start().catch((e) => {
  tell('error', { message: e.message });
  if (e.status === 404) return finish(t('This payment link is not valid'), t('Open the link from the shop again.'));
  console.error(e);
  finish(t('Something went wrong'), t('Reload the page to see how your payment stands.'));
});
