// Pages that show what happened: overview, payments, chargebacks, settlements and policy updates.
// dashboard.js hands over its helpers, so nothing here knows about signing in or routing.

export function makePages(d) {
  const { h, api, labeled, select, openDialog, toast, when, word, regions, go } = d;
  const oops = (x) => toast(x.message);
  const cash = (n, code) => {
    const k = d.digits(code);
    return new Intl.NumberFormat('en', { style: 'currency', currency: code, minimumFractionDigits: k, maximumFractionDigits: k }).format(n / 10 ** k);
  };
  const day = (t) => new Date(t * 1000).toLocaleDateString('en', { dateStyle: 'medium', timeZone: 'UTC' });
  const percent = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : 'No data');
  const time = (ms) => (ms === null ? 'No data' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
  const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const head = (title, text, ...right) => h('div', { class: 'head' }, h('div', {}, h('h1', {}, title), text && h('p', {}, text)), right);
  const table = (cols, rows, cls) => h('div', { class: 'scroll' }, h('table', { class: cls }, h('thead', {}, h('tr', {}, cols.map((c) => h('th', { class: c.num && 'num' }, c.text ?? c)))), rows instanceof Element ? rows : h('tbody', {}, rows)));
  /** Fill `rows` with a page of a list and return the button that adds the next one. No list ends without saying so. */
  const older = (rows, first, line, next) => {
    let last;
    const add = (list) => {
      last = list.data.at(-1)?.id;
      button.hidden = !list.has_more;
      rows.append(...list.data.map(line));
    };
    const button = h('button', { class: 'btn plain', onclick: () => next(last).then(add).catch(oops) }, 'Show older');
    add(first);
    return button;
  };
  const empty = (title, text, ...action) => h('div', { class: 'empty' }, h('h2', {}, title), h('p', {}, text), action);

  const STATUS = {
    incomplete: ['Not started', 'idle'], active: ['Active', 'good'], past_due: ['Payment failed', 'bad'], ended: ['Ended', 'idle'], delivered: ['Delivered', 'good'],
    succeeded: ['Paid', 'good'], authorized: ['Authorized', 'wait'], processing: ['Processing', 'wait'], requires_action: ['Waiting for customer', 'wait'], requires_payment_method: ['Not paid', 'bad'], canceled: ['Canceled', 'idle'],
    pending: ['Pending', 'wait'], failed: ['Failed', 'bad'],
    needs_response: ['Needs your answer', 'bad'], under_review: ['Under review', 'wait'], won: ['Won', 'good'], lost: ['Lost', 'idle'],
    approved: ['Approved', 'good'], declined: ['Declined', 'bad'], error: ['Channel trouble', 'bad'], rejected: ['Refused by channel', 'bad'], abandoned: ['Customer left', 'idle'], open: ['Open', 'wait'],
  };
  const REFUND = { pending: ['Waiting for the channel', 'wait'], succeeded: ['Refunded', 'good'], failed: ['Failed', 'bad'] };
  const badge = (s) => h('span', { class: `badge ${STATUS[s]?.[1] ?? 'idle'}` }, STATUS[s]?.[0] ?? word(s));
  const payState = (p) => (p.pending_operation ? h('span', { class: 'badge wait' }, p.pending_operation === 'capture' ? 'Capture pending' : 'Cancellation pending') : p.amount_returned > 0 && p.amount_returned >= p.amount_captured ? h('span', { class: 'badge bad' }, 'Taken back') : p.status === 'requires_payment_method' && !p.channel ? h('span', { class: 'badge idle' }, 'Not started') : p.status === 'succeeded' && p.amount_refund_pending > 0 && p.amount_refunded + p.amount_refund_pending + p.amount_returned >= p.amount_captured ? h('span', { class: 'badge wait' }, 'Refund pending') : p.amount_refunded && p.amount_refunded + p.amount_returned >= p.amount_captured && p.status === 'succeeded' ? h('span', { class: 'badge idle' }, 'Refunded') : p.amount_refunded > 0 && p.status === 'succeeded' ? h('span', { class: 'badge idle' }, 'Partly refunded') : p.amount_captured && p.status === 'authorized' ? h('span', { class: 'badge wait' }, 'Partly captured') : badge(p.status));
  const cardText = (c) => (c?.network ? `${word(c.network)} ${c.funding ?? ''}${c.last4 ? ` ending ${c.last4}` : ''}`.replace('  ', ' ') : null);
  const link = (text, onclick, props = {}) => h('button', { class: 'text', onclick, ...props }, text);
  const REASON = { product_not_received: 'Goods not received', fraudulent: 'Customer says it was not them', duplicate: 'Charged twice', product_unacceptable: 'Goods not as described', credit_not_processed: 'Refund never came', subscription_canceled: 'Subscription was canceled', unrecognized: 'Customer does not recognise it', general: 'No reason given' };
  const reason = (r) => (r ? (REASON[r] ?? word(r)) : 'No reason given');

  // ---------------------------------------------------------------- overview

  // What somebody is looking at, so that a reload does not throw it away. In this tab, for this person and mode only.
  const VIEW = `hover-view:${d.me().staff.id}:${d.mode()}`;
  const kept = (() => {
    try {
      return JSON.parse(sessionStorage.getItem(VIEW)) ?? {};
    } catch {
      return {};
    }
  })();
  const keep = () => {
    try {
      sessionStorage.setItem(VIEW, JSON.stringify({ days, filter, subs, cases }));
    } catch {}
  };
  let days = kept.days ?? '30';
  const only = (f) => () => Object.assign(filter, ALL, f);
  /** With a few days left, the hour counts. */
  const deadline = (t) => (t * 1000 - Date.now() < 3 * 86400_000 ? when(t) : day(t));
  const period = (redraw) => labeled('Period', select([['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days'], ['365', 'Last year']], days, (v) => ((days = v), redraw().catch(oops))));

  /** Payments per day: approved below, not approved on top. */
  function dailyChart(data, first) {
    const n = Number(days);
    // Up to 31 bars; longer periods are added up into weeks or months.
    const step = days === '365' ? 28 : days === '90' ? 7 : 1;
    // Counted back from today, so that the last bar ends now and not in the future. The first one may be shorter.
    const many = Math.ceil(n / step);
    const bars = Array.from({ length: many }, (_, i) => ({ from: first + Math.max(0, n - (many - i) * step) * 86400, to: first + (n - 1 - (many - 1 - i) * step) * 86400, approved: 0, total: 0 }));
    for (const x of data) {
      const b = bars[many - 1 - Math.floor((n - 1 - (x.day - first) / 86400) / step)];
      if (b) (b.approved += x.approved), (b.total += x.total);
    }
    const max = Math.max(...bars.map((b) => b.total), 1);
    const tip = h('div', { class: 'tip', hidden: true });
    const label = (b) => (b.from === b.to ? day(b.from) : `${day(b.from)} to ${day(b.to)}`);
    const show = (b, el) => {
      tip.replaceChildren(h('strong', {}, label(b)), h('div', {}, `${b.approved} approved`), h('div', {}, `${b.total - b.approved} not approved`));
      tip.hidden = false;
      tip.style.left = `${Math.min(Math.max(el.offsetLeft + el.offsetWidth / 2, 80), el.parentElement.offsetWidth - 80)}px`;
    };
    const plot = h('div', { class: 'plot' }, bars.map((b) => {
      const no = h('span', { class: 'no' });
      const yes = h('span', { class: 'yes' });
      no.style.height = `${((b.total - b.approved) / max) * 100}%`;
      yes.style.height = `${(b.approved / max) * 100}%`;
      const el = h('div', { class: 'bar', tabindex: 0, role: 'img', 'aria-label': `${label(b)}: ${b.approved} approved, ${b.total - b.approved} not approved`, onpointerenter: () => show(b, el), onfocus: () => show(b, el), onpointerleave: () => (tip.hidden = true), onblur: () => (tip.hidden = true) }, b.total - b.approved > 0 && no, b.approved > 0 && yes);
      return el;
    }), tip);
    return h('figure', { class: 'chart' },
      h('figcaption', {}, h('h2', {}, `Payments per ${step === 1 ? 'day' : step === 7 ? 'week' : 'four weeks'}`), h('div', { class: 'legend' }, h('span', {}, h('i', { class: 'yes' }), 'Approved'), h('span', {}, h('i', { class: 'no' }), 'Not approved'))),
      h('div', { class: 'axis' }, h('span', {}, String(max)), h('span', {}, '0')), plot, h('div', { class: 'ends' }, h('span', { 'data-time': true }, day(bars[0].from)), h('span', {}, 'Today, UTC')));
  }

  async function overview() {
    keep();
    const draw = d.at('overview');
    const [o, channelList, stats, stl, pol] = await Promise.all([api('GET', `/dashboard/overview?days=${days}`), d.reloadChannels(), api('GET', `/v1/routing/stats?days=${days}`), api('GET', '/v1/settlements'), api('GET', '/v1/policies')]);
    const sick = [...new Set(stats.data.filter((r) => !r.healthy).map((r) => r.channel))];
    const refused = channelList.filter((c) => c.enabled && c.settings.active && c.state.health === 'refused');
    const deaf = d.connected().filter((c) => c.settings.active && c.webhook_url && !c.state.webhook.ready);
    const differing = stl.data.filter((s) => s.different);
    const recent = pol.data.filter((u) => u.concerns && u.effective && Math.abs(Date.parse(u.effective) - Date.now()) < 120 * 86400_000);
    const todo = [
      o.disputes.to_answer > 0 && ['chargebacks', `${count(o.disputes.to_answer, 'chargeback')} to answer`, o.disputes.first_deadline ? `First deadline: ${deadline(o.disputes.first_deadline)}` : 'Answer before the deadline or the money is gone', () => (cases = { status: 'needs_response', search: '' })],
      o.failed_refunds > 0 && ['payments', `${count(o.failed_refunds, 'payment')} with a refund that failed`, 'The customer did not get the money. Look why, then refund again or pay it back another way', only({ status: 'refund_owed' })],
      o.failed_operations > 0 && ['payments', `${count(o.failed_operations, 'capture or cancellation', 'captures or cancellations')} that did not work`, 'The channel accepted it and then said no. Look why, then try again before the hold ends', only({ status: 'operation_failed' })],
      o.unpaid_subscriptions > 0 && ['subscriptions', `${count(o.unpaid_subscriptions, 'subscription')} with a failed payment`, 'The customer may need to pay with another card', () => (subs = { status: 'past_due', search: '' })],
      o.late_approvals > 0 && ['payments', `${count(o.late_approvals, 'payment')} collected after all in the last 7 days`, 'A channel took money for a try that was given up. Check if the customer paid twice', only({ status: 'late_new' })],
      o.stuck > 0 && ['payments', `${count(o.stuck, 'payment')} without an answer for over an hour`, 'We keep asking the channel. Look them up there if this lasts', only({ status: 'no_answer' })],
      deaf.length > 0 && ['channels', `${deaf.length === 1 ? `${deaf[0].name} cannot` : `${deaf.length} channels cannot`} send us news`, 'Chargebacks never arrive, refunds and slow payments late. Set up the webhook'],
      ...refused.map((c) => ['channels', `${c.name} refuses your account`, 'Customers cannot pay with it. Check its keys, or switch it off']),
      ...sick.filter((id) => !refused.some((c) => c.id === id)).map((c) => ['routing', `${d.channelName(c)} is having trouble`, 'Payments try it last until it recovers']),
      differing.length > 0 && ['settlements', `${count(differing.length, 'settlement file')} with differences${stl.has_more ? ` among the latest ${stl.data.length}` : ''}`, 'What the channel paid is not what you collected'],
      recent.length > 0 && ['policies', `${count(recent.length, 'recent rule change')} for you`, recent[0].title],
    ].filter(Boolean);
    const a = o.approval;
    const kpi = (name, value, note) => h('div', { class: 'kpi' }, h('span', {}, name), h('strong', {}, value), note && h('small', {}, note));
    const OPS = { pay: 'Charge', capture: 'Capture', refund: 'Refund' };
    const slowest = Math.max(...o.latency.map((l) => l.slow_ms ?? 0), 1);
    const bar = (l) => {
      const fill = h('span');
      fill.style.width = `${Math.max((l.typical_ms / slowest) * 100, 1)}%`;
      return h('div', { class: 'speed', title: `${l.calls} requests` }, fill);
    };
    draw(
      head('Overview', null, period(overview)),
      todo.length > 0 && h('section', { class: 'todo' }, h('h2', {}, 'Needs your attention'), h('ul', {}, todo.map(([to, title, text, show]) => h('li', {}, h('button', { onclick: () => (show?.(), go(to)) }, h('strong', {}, title), h('span', { 'data-time': /deadline/.test(text) }, text)))))),
      !a.payments && !o.volume.length
        ? empty('No payments in this period', 'Approval rates, channel switching and response times appear here after the first payment.')
        : [
            h('section', { class: 'kpis' },
              kpi('Collected', o.volume[0] ? cash(o.volume[0].captured, o.volume[0].currency) : 'Nothing yet', [o.volume[0]?.refunded > 0 && `${cash(o.volume[0].refunded, o.volume[0].currency)} of it refunded`, o.volume.length > 1 ? `and ${o.volume.slice(1, 4).map((v) => cash(v.captured, v.currency)).join(', ')}${o.volume.length > 4 ? ' and more' : ''}` : o.volume[0] && count(o.volume[0].payments, 'payment')].filter(Boolean).join(', ')),
              kpi('Approved', percent(a.approved, a.payments), `${a.approved} of ${count(a.payments, 'payment')}`),
              kpi('Saved by switching channel', String(a.saved_by_switching), a.payments ? `Without it: ${percent(a.approved - a.saved_by_switching, a.payments)} approved` : null),
              kpi('Chargebacks', String(Object.values(o.disputes.by_status).reduce((n, x) => n + x, 0)), `${o.disputes.by_status.won ?? 0} won, ${o.disputes.by_status.lost ?? 0} lost`)),
            o.cut_off && h('p', { class: 'notice' }, `There is more than fits here: approval, switching and response times are worked out from the latest ${o.sample.toLocaleString('en')} tries. Choose a shorter period to count every one. Collected amounts and the chart are complete.`),
            dailyChart(o.daily, o.from),
            h('section', {}, h('h2', {}, 'When payments switched channel'), o.switching.length
              ? table(['From', 'To', { text: 'Payments', num: true }, { text: 'Then approved', num: true }, 'Why they moved on'], o.switching.map((m) => h('tr', {}, h('td', {}, d.channelName(m.from)), h('td', {}, d.channelName(m.to)), h('td', { class: 'num' }, m.payments), h('td', { class: 'num' }, m.saved), h('td', { class: 'soft' }, Object.entries(m.reasons).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([r, n]) => `${STATUS[r]?.[0] ?? word(r)} (${n})`).join(', ')))))
              : h('p', { class: 'soft' }, 'No payment needed a second channel.')),
            o.latency.length > 0 && h('section', {}, h('h2', {}, 'How fast channels answer'), h('p', { class: 'soft' }, 'Typical is the middle value. One in twenty requests takes longer than slow.'),
              table(['Channel', 'Request', 'Typical', '', { text: 'Slow', num: true }, { text: 'Failed', num: true }], o.latency.map((l) => h('tr', {}, h('td', {}, d.channelName(l.channel)), h('td', {}, OPS[l.operation]), h('td', { class: 'nowrap' }, time(l.typical_ms)), h('td', { class: 'wide-cell' }, bar(l)), h('td', { class: 'num' }, time(l.slow_ms)), h('td', { class: 'num' }, l.failed))))),
            approvals(stats.data),
          ],
    );
  }
  function approvals(data) {
    const add = (rows) => rows.reduce((t, r) => ({ approved: t.approved + r.approved, declined: t.declined + r.declined, failed: t.failed + r.error + r.rejected }), { approved: 0, declined: 0, failed: 0 });
    const line = (cls, name, t, state) => h('tr', { class: cls }, h('td', {}, name), h('td', { class: 'num' }, percent(t.approved, t.approved + t.declined)), h('td', { class: 'num' }, t.approved), h('td', { class: 'num' }, t.declined), h('td', { class: 'num' }, t.failed), h('td', {}, state));
    const ids = [...new Set(data.map((r) => r.channel))];
    return ids.length > 0 && h('section', {}, h('h2', {}, 'Approval by channel'), h('p', { class: 'soft' }, 'Failed means the channel had trouble or refused the request, not that the bank declined.'),
      table(['Channel', ...['Approval rate', 'Approved', 'Declined', 'Failed'].map((text) => ({ text, num: true })), 'Now'], ids.flatMap((id) => {
        const rows = data.filter((r) => r.channel === id);
        return [line('total', d.channelName(id), add(rows), rows[0].healthy ? 'Working' : h('span', { class: 'bad' }, 'Having trouble, tried last')), ...rows.map((r) => line('part', `${r.currency}, ${r.country ? regions.of(r.country) : 'country not known'}`, add([r]), ''))];
      })));
  }

  // ---------------------------------------------------------------- payments

  const ALL = { status: '', channel: '', search: '', from: '', to: '' };
  const filter = { ...ALL, ...kept.filter };
  /** What the server understands: days in UTC, as everywhere on these pages, become moments, and the last day counts in full. */
  const asked = () => {
    const at = (text, plus) => { const [y, m, n] = text.split('-').map(Number); return Date.UTC(y, m - 1, n + plus) / 1000; };
    return Object.entries({ ...filter, from: filter.from && at(filter.from, 0), to: filter.to && at(filter.to, 1) }).filter(([, v]) => v);
  };
  /** Read our own file back: how many rows, and what they add up to. */
  function tally(text) {
    const sums = { rows: 0, amount: {}, collected: {}, refunded: {} };
    let cells = [''];
    let quoted = false;
    let head;
    const line = () => {
      if (!head) head = Object.fromEntries(cells.map((c, i) => [c.replace('\uFEFF', ''), i]));
      else {
        sums.rows++;
        const code = cells[head.currency];
        for (const k of ['amount', 'collected', 'refunded']) sums[k][code] = (sums[k][code] ?? 0) + d.toMinor(cells[head[k]], code);
      }
      cells = [''];
    };
    for (let i = 0; i < text.length; i++) {
      const x = text[i];
      if (quoted) {
        if (x !== '"') cells[cells.length - 1] += x;
        else if (text[i + 1] === '"') (cells[cells.length - 1] += x), i++;
        else quoted = false;
      } else if (x === '"') quoted = true;
      else if (x === ',') cells.push('');
      else if (x === '\n') line();
      else if (x !== '\r') cells[cells.length - 1] += x;
    }
    return sums;
  }
  const shown = [['', 'All payments'], ['succeeded', 'Paid'], ['authorized', 'Authorized, not captured'], ['failed', 'Not paid'], ['switched', 'Switched channel'], ['refunded', 'With refunds'], ['refund_pending', 'Refund pending'], ['refund_failed', 'With a failed refund'], ['refund_owed', 'Refund failed, still owed'], ['operation_failed', 'Capture or cancellation failed'], ['canceled', 'Canceled'], ['processing', 'Processing'], ['no_answer', 'No answer for an hour'], ['late', 'Collected after all'], ['late_new', 'Collected after all, last 7 days']];
  async function payments() {
    keep();
    const draw = d.at('payments');
    const rows = h('tbody');
    let last;
    const more = h('button', { class: 'btn plain', onclick: () => add().catch(oops) }, 'Show older');
    async function add() {
      const q = new URLSearchParams([...asked(), ...(last ? [['before', last]] : [])]);
      const list = await api('GET', `/dashboard/payments?${q}`);
      last = list.data.at(-1)?.id;
      more.hidden = !list.has_more;
      rows.append(...list.data.map((p) => h('tr', { class: 'click', onclick: () => payment(p.id).catch(oops) },
        h('td', {}, h('button', { class: 'text amount', 'aria-label': `Open payment of ${cash(p.amount, p.currency)}` }, cash(p.amount, p.currency)), h('div', { class: 'soft small' }, [p.order_id, p.description].filter(Boolean).join(', ') || p.id)),
        h('td', {}, payState(p), p.amount_refunded > 0 && p.amount_refunded < p.amount_captured && h('div', { class: 'soft small' }, `${cash(p.amount_refunded, p.currency)} refunded`), p.amount_refund_pending > 0 && p.amount_refund_pending < p.amount_captured && h('div', { class: 'soft small' }, `${cash(p.amount_refund_pending, p.currency)} refund pending`), p.amount_refund_failed > 0 && h('div', { class: 'bad small' }, `${cash(p.amount_refund_failed, p.currency)} refund failed`), p.amount_returned > 0 && p.amount_returned < p.amount_captured && h('div', { class: 'bad small' }, `${cash(p.amount_returned, p.currency)} taken back`)),
        h('td', {}, p.channel ? d.channelName(p.channel) : h('span', { class: 'soft' }, 'None yet'), p.channels_tried > 1 && h('div', { class: 'soft small' }, `After ${count(p.channels_tried - 1, 'other channel')}`)),
        h('td', {}, cardText(p.card) ?? h('span', { class: 'soft' }, '-'), p.installments && h('div', { class: 'soft small' }, `${p.installments} monthly payments`)),
        h('td', { class: 'soft nowrap', 'data-time': true }, when(p.created, false)))));
    }
    await add();
    /** What the filters show, all of it, for a spreadsheet. Says first how much that is, and checks afterwards that it is all there. */
    const download = async () => {
      filter.search = search.value.trim();
      const sum = await api('GET', `/dashboard/payments.summary?${new URLSearchParams(asked())}`);
      const many = (n) => n.toLocaleString('en');
      if (!sum.count) return toast('No payment matches these filters');
      const names = { status: (v) => shown.find(([id]) => id === v)[1], channel: d.channelName, search: (v) => `“${v}”`, from: (v) => `from ${day(Date.parse(v) / 1000)}`, to: (v) => `to ${day(Date.parse(v) / 1000)}` };
      const chosen = Object.entries(filter).filter(([, v]) => v).map(([k, v]) => names[k](v));
      const state = h('p', { role: 'status' });
      openDialog('Download payments', [
        h('p', {}, h('strong', {}, sum.count === 1 ? '1 payment' : `${many(sum.count)} payments`), `: ${chosen.length ? `${chosen.join(', ')}. Days are in UTC.` : 'all there are.'}`),
        table(['Currency', { text: 'Payments', num: true }, { text: 'Amount', num: true }, { text: 'Collected', num: true }, { text: 'Refunded', num: true }], sum.totals.map((x) => h('tr', {}, h('td', {}, x.currency), h('td', { class: 'num' }, many(x.payments)), h('td', { class: 'num' }, cash(x.amount, x.currency)), h('td', { class: 'num' }, cash(x.collected, x.currency)), h('td', { class: 'num' }, cash(x.refunded, x.currency))))),
        sum.count > 1_048_575 && h('p', { class: 'bad' }, 'Excel shows 1,048,576 rows at most. For Excel, download a shorter period at a time.'), state,
      ], { keepOpen: true, submit: async () => {
        state.textContent = 'Making the file…';
        const res = await fetch(`/dashboard/payments.csv?${new URLSearchParams([...asked(), ['upto', sum.upto]])}`, { headers: { 'x-hover-dashboard': d.mode() } }).catch(() => null);
        const text = res?.ok ? await res.text().catch(() => null) : null; // breaks off if the server could not finish
        state.textContent = '';
        if (text === null) throw new Error('The file could not be made. Try again');
        const got = tally(text);
        if (got.rows !== sum.count || sum.totals.some((x) => got.amount[x.currency] !== x.amount)) throw new Error(`The file has ${many(got.rows)} of ${many(sum.count)} payments or other amounts, so it was not saved. Try again`);
        const url = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
        h('a', { href: url, download: `payments-${new Date().toISOString().slice(0, 10)}.csv` }).click();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
        const moved = sum.totals.some((x) => got.collected[x.currency] !== x.collected || got.refunded[x.currency] !== x.refunded);
        state.textContent = moved ? `All ${many(got.rows)} payments are in the file. Some were captured or refunded while it was made, so those sums differ from the ones above.` : `Checked: ${many(got.rows)} rows, and all sums match the ones above.`;
      } }).button('Download');
    };
    // What is typed in the search box counts too, whichever filter is changed.
    const again = () => ((filter.search = search.value.trim()), payments().catch(oops));
    const search = h('input', { type: 'search', value: filter.search, placeholder: 'Order, ID or description', 'aria-label': 'Search payments' });
    const any = Object.values(filter).some(Boolean);
    const date = (k, props) => h('input', { type: 'date', value: filter[k], ...props, onchange: (e) => ((filter[k] = e.target.value), again()) });
    draw(
      head('Payments', 'Open a payment to see every step it took, refund it or capture it.', rows.children.length > 0 && h('button', { class: 'btn plain', onclick: () => download().catch(oops) }, 'Download as CSV')),
      h('form', { class: 'filters', onsubmit: (e) => (e.preventDefault(), again()) },
        h('div', { class: 'grow find' }, labeled('Search', search), h('button', { class: 'btn plain' }, 'Search')),
        labeled('Show', select(shown, filter.status, (v) => ((filter.status = v), again()))),
        labeled('Channel', select([['', 'All channels'], ...d.connected().filter((c) => c.processor === c.id).map((c) => [c.id, c.name])], filter.channel, (v) => ((filter.channel = v), again()))),
        labeled('From (UTC)', date('from', { max: filter.to || null })), labeled('To (UTC)', date('to', { min: filter.from || null }))),
      rows.children.length
        ? [h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, ['Amount', 'Status', 'Channel', 'Card', 'Created (UTC)'].map((t) => h('th', {}, t)))), rows)), h('p', { class: 'more' }, more)]
        : any ? empty('Nothing matches', 'Try another search, or show all payments.', h('button', { class: 'btn plain', onclick: () => (Object.assign(filter, ALL), payments().catch(oops)) }, 'Show all payments')) : empty('No payments yet', 'Payments appear here as soon as your shop creates the first one.'),
    );
  }

  const OPERATION = { pay: 'Charge', capture: 'Capture', void: 'Cancel', close: 'Close the open attempt', read: 'Look up the payment', refund: 'Refund', read_refund: 'Look up the refund', evidence: 'Send evidence', accept_dispute: 'Accept the chargeback', installment_plans: 'Ask for installment plans' };
  const who = (a) => (a?.type === 'customer' ? ' by the customer' : a?.type === 'staff' ? ` by ${a.name}` : a?.type === 'api_key' ? ' by your server' : '');
  function step(e, p, before) {
    const c = p.currency;
    const x = e.data ?? {};
    if (e.type === 'channel.call') return [`${OPERATION[e.operation] ?? word(e.operation)} at ${d.channelName(e.channel)}`, `${e.outcome === 'ok' ? 'Answered' : e.outcome === 'declined' ? `Declined: ${word(e.code ?? 'no reason')}` : e.outcome === 'unavailable' ? `No useful answer (${e.code})` : `Refused: ${word(e.code ?? e.outcome)}`} in ${time(e.ms)}`, e.outcome === 'ok' ? 'call' : 'call bad'];
    const t = {
      'payment.created': ['Payment created', cash(p.amount, c), ''],
      'payment.requires_action': ['Customer sent to confirm', 'On the bank’s or the channel’s page', ''],
      'payment.processing': ['Waiting for the channel', null, ''],
      'payment.authorized': ['Authorized', `${cash(x.amount, c)} held, not yet collected`, 'good'],
      'payment.partially_captured': [`Captured in part${who(e.actor)}`, `${cash(x.amount_captured, c)} collected so far`, 'good'],
      'payment.succeeded': [before ? `Captured${who(e.actor)}` : 'Paid', `${cash(x.amount_captured, c)} collected${x.installments ? `, customer pays in ${x.installments} parts` : ''}`, 'good'],
      'payment.failed': ['Not approved', x.last_error?.message, 'bad'],
      'payment.capture_failed': ['Capture failed', `${x.operation_error?.message ?? 'The channel refused it'}. Nothing was collected for it`, 'bad'],
      'payment.void_failed': ['Cancellation failed', `${x.operation_error?.message ?? 'The channel refused it'}. The money is still on hold`, 'bad'],
      'refund.settled_elsewhere': [`Marked as paid back another way${who(e.actor)}`, cash(x.amount, c), ''],
      'payment.canceled': [`Canceled${who(e.actor)}`, !e.actor && p.expires_at && e.at / 1000 >= p.expires_at ? 'The checkout had expired' : null, ''],
      'attempt.approved_late': [`Try ${x.attempt} went through after all`, `${d.channelName(x.channel)} ${x.collected ? 'collected' : 'holds'} ${cash(x.amount, c)} (${x.reference}). If the customer has paid another way or the order is off, give it back in the channel’s own dashboard`, 'bad'],
      'payment.reopened': [`Hold released${who(e.actor)}`, 'The customer can pay another way in the same checkout', ''],
      'fund_return.created': [`Money taken back${who(e.actor)}`, `${cash(x.amount, c)}${x.reason === 'chargeback' ? ', chargeback lost' : x.reason === 'capture_failed' ? ', because the bank refused the capture after all' : ', returned by the bank'}. It cannot be refunded any more`, 'bad'],
      'fund_return.reversed': ['Money given back to you', cash(x.amount, c), 'good'],
      'refund.created': [`Refund of ${cash(x.amount, c)}${who(e.actor)}`, x.reason ? word(x.reason) : null, ''],
      'refund.succeeded': ['Refund completed', cash(x.amount, c), 'good'],
      'refund.failed': ['Refund failed', x.last_error?.message, 'bad'],
      'dispute.created': ['Chargeback opened', `${cash(x.amount, c)}. ${reason(x.reason)}`, 'bad'],
      'dispute.evidence_saved': [`Evidence saved${who(e.actor)}`, evidenceText(x.evidence), ''],
      'dispute.evidence_submitted': [`Evidence submitted${who(e.actor)}`, evidenceText(x.evidence), ''],
      'dispute.accepted': [`Chargeback accepted${who(e.actor)}`, null, ''],
      'dispute.updated': ['Chargeback updated', STATUS[x.status]?.[0], ''],
      'subscription.payment_link_requested': [`Payment link requested${who(e.actor)}`, 'Your server was asked to send it to the customer', ''],
      'dispute.closed': ['Chargeback closed', STATUS[x.status]?.[0], x.status === 'won' ? 'good' : 'bad'],
    }[e.type];
    return t ?? [e.type, null, ''];
  }
  const evidenceText = (v) => (v ? [v.text && `“${v.text.length > 160 ? `${v.text.slice(0, 160)}…` : v.text}”`, v.files.length && v.files.map((f) => f.name).join(', ')].filter(Boolean).join(' ') : null);

  // What somebody asked for and has not heard about yet, by the page it belongs to. Kept in the browser, so that closing the
  // dialog, reloading or signing in again does not lose it. The server knows what became of it.
  const WAITING = 'hover-waiting';
  const waiting = () => {
    try {
      return JSON.parse(localStorage.getItem(WAITING)) ?? {};
    } catch {
      return {};
    }
  };
  const remember = (place, op) => {
    try {
      const all = waiting();
      if (op) all[place] = op;
      else delete all[place];
      localStorage.setItem(WAITING, JSON.stringify(all));
    } catch {}
  };
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  /** Ask the server what became of it, as long as `on` says so. Null if nobody waits any more. */
  async function outcome(key, on = () => true) {
    for (let i = 0, never = 0; on(); i++) {
      const op = await api('GET', `/dashboard/operations/${key}`).catch((e) => (e.lost ? null : { state: 'failed', error: e.message }));
      if (['done', 'failed', 'cut_short'].includes(op?.state)) return op;
      if (op?.state === 'unknown' && ++never > 2) return op; // it may be slower than our question
      if (op?.state === 'running' && i > 20) return op;
      await pause(op ? 700 : Math.min(1000 + i * 500, 4000));
    }
    return null;
  }
  /** News about something this browser sent earlier from this page, in a sentence. */
  async function recall(place) {
    const op = waiting()[`${d.mode()}/${place}`];
    if (!op) return null;
    const end = await outcome(op.key);
    if (end.state !== 'running') remember(`${d.mode()}/${place}`, null); // otherwise ask again next time
    if (end.state === 'done') return `${op.what}: this went through, although the answer got lost. It is included below, so do not do it again.`;
    if (end.state === 'running') return `${op.what}: the server is still working on it. Look here again in a minute before you do anything.`;
    if (end.state === 'cut_short') return `${op.what}: the server was interrupted while it did this, so check below, and at the channel, whether it happened before you do it again.`;
    return end.state === 'failed' ? `${op.what}: this did not work. ${end.error}` : `${op.what}: this never reached the server, so nothing has happened.`;
  }

  /**
   * Ask, then move money. One key per dialog, so a second click cannot do it twice. If the answer gets lost we find out what
   * happened, here or when the page is opened again, before anyone decides to try once more.
   */
  const act = (path, title, content, button, body, done, back, said = () => 'Done', what = () => button, guard = undefined) => {
    const key = crypto.randomUUID();
    const place = `${d.mode()}/${path.split('/').slice(2, 4).join('/')}`;
    const dialog = openDialog(title, content, { done, back, guard, submit: async () => {
      const send = body();
      remember(place, { key, what: what(send) });
      try {
        const answer = await api('POST', path, send, { 'idempotency-key': key });
        remember(place, null);
        toast(said(answer));
      } catch (e) {
        if (!e.lost) throw (remember(place, null), e);
        dialog.say('No answer came back, so we are checking what happened. Do not do it again elsewhere.');
        const end = await outcome(key, dialog.isOpen);
        if (!end) return; // closed; the page tells it when it is opened again
        remember(place, null);
        if (end.state === 'done') return toast(said(end));
        throw new Error(end.state === 'unknown' ? 'It never reached the server, so nothing has happened. You can try again.' : (end.error ?? 'The server is still working on it. Close this and look at the page again in a minute.'));
      }
    } });
    dialog.button(button);
    return dialog;
  };
  /** Which shop, which mode, which order: the last chance to notice that this is the wrong one. */
  const about = (p) => h('p', { class: 'about' }, h('strong', {}, d.me().merchant), h('span', { class: `mode ${d.mode()}` }, d.mode() === 'live' ? 'Live mode' : 'Test mode'), h('span', {}, p.order_id ? `Order ${p.order_id}` : (p.description ?? 'Payment')), h('code', { 'data-id': true }, p.id.slice(-8)));
  const readAmount = (input, max, code) => {
    const n = d.toMinor(input.value, code);
    if (!(n > 0) || n > max) throw new Error(`Enter an amount up to ${cash(max, code)}.`);
    return n;
  };
  /** An amount to type, repeated on the button in full: "Refund €10.00". */
  function amountInput(max, code, verb, value = '') {
    const input = h('input', { type: 'number', min: 0, step: 'any', value, required: true, placeholder: d.toMajor(0, code) });
    const all = h('button', { type: 'button', class: 'text small', onclick: () => ((input.value = d.toMajor(max, code)), show()) }, `All of it, ${cash(max, code)}`);
    let dialog;
    const show = () => {
      let text = verb;
      try {
        text = `${verb} ${cash(readAmount(input, max, code), code)}`;
      } catch {}
      dialog.button(text);
    };
    input.addEventListener('input', show);
    return { input, el: h('div', {}, labeled(`Amount in ${code}, up to ${cash(max, code)}`, input), all), read: () => readAmount(input, max, code), follow: (x) => ((dialog = x), show()) };
  }
  const refundSaid = ({ refund: r }) => (!r ? 'Refund sent' : r.status === 'succeeded' ? `${cash(r.amount, r.currency)} refunded` : r.status === 'failed' ? `The refund of ${cash(r.amount, r.currency)} failed` : `Refund of ${cash(r.amount, r.currency)} sent. ${d.channelName(r.processor)} has not confirmed it yet`);

  /** Many channels only accept a capture or cancellation and confirm it later. Until then it has not happened. */
  const movedSaid = ({ payment: p }) => {
    if (!p) return 'Sent';
    const at = d.channelName(p.processor);
    if (p.pending_operation) return `${p.pending_operation === 'capture' ? 'Capture' : 'Cancellation'} sent. ${at} has not confirmed it yet`;
    if (p.status === 'canceled') return 'Payment canceled. Nothing was collected';
    if (p.status === 'requires_payment_method') return 'Hold released. The checkout is open again';
    return `${cash(p.amount_captured, p.currency)} collected${p.status === 'authorized' ? ' so far' : ''}`;
  };

  async function payment(id) {
    const draw = d.at(`payments/${id}`);
    const news = await recall(`payments/${id}`);
    const p = await api('GET', `/dashboard/payments/${id}`);
    const again = () => payment(id).catch(oops);
    const c = p.currency;
    const may = d.me().staff.money;
    const given = p.amount_refunded + p.amount_refund_pending;
    const left = Math.max(0, p.amount_captured - given - p.amount_returned);
    /** Always from what is true now: somebody may have refunded or captured since this page was drawn. */
    const refund = async () => {
      const p = await api('GET', `/dashboard/payments/${id}`);
      const before = p.amount_refunded + p.amount_refund_pending;
      const left = Math.max(0, p.amount_captured - before - p.amount_returned);
      if (!left) return toast('Nothing is left to refund'), again();
      const free = Math.max(0, left - p.disputed);
      const amount = amountInput(left, c, 'Refund', p.disputed && free ? d.toMajor(free, c) : '');
      const sure = h('input', { type: 'checkbox' });
      const more = h('input', { type: 'checkbox' });
      const earlier = p.refunds.filter((r) => r.status !== 'failed');
      let why = 'requested_by_customer';
      amount.follow(act(`/dashboard/payments/${id}/refund`, before ? 'Refund more of this payment' : 'Refund this payment', [
        about(p),
        before > 0 && h('div', { class: 'help' }, h('strong', {}, `${cash(before, c)} is already refunded or on its way`), h('ul', {}, earlier.map((r) => h('li', {}, `${cash(r.amount, c)}, `, h('span', { 'data-time': true }, when(r.created)), `. ${REFUND[r.status][0]}`))), h('label', {}, more, ` This is another refund, on top of ${cash(before, c)}`)),
        amount.el, labeled('Reason', select([['requested_by_customer', 'Customer asked for it'], ['duplicate', 'Charged twice'], ['fraudulent', 'Looks like fraud']], why, (v) => (why = v))), h('p', { class: 'soft small' }, 'The money goes back to the card or account the customer paid with. This cannot be undone.'),
        p.disputed > 0 && h('div', {}, h('p', { class: 'bad' }, `A chargeback over ${cash(p.disputed, c)} is open. If you refund now and lose it, you pay twice. Accept the chargeback instead.`), h('label', {}, sure, ' The channel told me to refund anyway'))], 'Refund', () => {
        const n = amount.read();
        if (before && !more.checked) throw new Error(`${cash(before, c)} is already refunded or on its way. If that is the one you meant, close this window. To give back more, tick the box above.`);
        if (p.disputed && n > free && !sure.checked) throw new Error(free ? `Without the disputed part you can refund ${cash(free, c)}. Tick the box to refund more.` : 'Tick the box if the channel told you to refund anyway.');
        return { amount: n, reason: why, seen: before, ...(sure.checked ? { despite_dispute: true } : {}) };
      }, again, undefined, refundSaid, (x) => `Refund of ${cash(x.amount, c)}`));
    };
    const capture = async () => {
      const p = await api('GET', `/dashboard/payments/${id}`);
      const max = p.amount_capturable;
      if (!max) return toast('Nothing is left to capture'), again();
      const amount = amountInput(max, c, 'Capture', d.toMajor(max, c));
      let final = true;
      const pick = (v, text) => h('label', {}, h('input', { type: 'radio', name: 'final', checked: final === v, onchange: () => (final = v) }), text);
      amount.follow(act(`/dashboard/payments/${id}/capture`, 'Capture this payment', [about(p), p.amount_captured > 0 && h('p', {}, `${cash(p.amount_captured, c)} of ${cash(p.amount, c)} is already captured. This comes on top.`), amount.el, p.can.capture_in_parts ? h('div', {}, h('span', { class: 'label' }, 'What about the rest?'), h('div', { class: 'options column' }, pick(true, 'Give the rest back to the customer'), pick(false, 'Keep it on hold, I will capture more later'))) : h('p', { class: 'soft small' }, 'This channel allows one capture. Anything left goes back to the customer.')], 'Capture', () => ({ amount: amount.read(), final, seen: p.amount_captured }), again, undefined, movedSaid, (x) => `Capture of ${cash(x.amount, c)}`));
    };
    // After an hour without a word the channel may never answer. Then people must be able to act again.
    const busy = p.pending_operation && p.operation_since * 1000 > Date.now() - 3600_000;
    const held = p.status === 'authorized' && !busy;
    const failed = p.operation_error;
    /** Failed, and no later refund has made up for it. */
    const owed = (r) => r.status === 'failed' && !r.settled_elsewhere && !p.refunds.some((n) => n.status !== 'failed' && n.id > r.id);
    const settledElsewhere = (r) => act(`/dashboard/refunds/${r.id}/settled`, 'Paid back another way?', [about(p), h('p', {}, `The refund of ${cash(r.amount, c)} failed. Confirm this once you have paid the customer some other way, for example by bank transfer. We stop reminding you; no money moves.`)], 'It is paid back', () => ({}), again, undefined, () => 'Noted. We stop reminding you');
    let keepOpen = false;
    const pickOpen = (v, text) => h('label', {}, h('input', { type: 'radio', name: 'open', checked: keepOpen === v, onchange: () => (keepOpen = v) }), text);
    const cancel = () => act(`/dashboard/payments/${id}/void`, p.amount_captured ? 'Release the rest?' : 'Cancel this payment?', [about(p), h('p', {}, p.amount_captured ? `${cash(p.amount_capturable, c)} is still on hold and goes back to the customer. The ${cash(p.amount_captured, c)} you captured stays yours.` : 'The hold on the customer’s money ends and nothing is collected.'), !p.amount_captured && h('div', { class: 'options column' }, pickOpen(false, 'Close the checkout as well'), pickOpen(true, 'Keep the checkout open, so the customer can pay another way'))], p.amount_captured ? 'Release the rest' : 'Cancel payment', () => (p.amount_captured ? {} : { keep_open: keepOpen }), again, p.amount_captured ? undefined : 'Keep it', movedSaid);
    const facts = [
      ['Amount', cash(p.amount, c)], (p.amount_captured > 0 || p.status === 'authorized') && ['Collected', cash(p.amount_captured, c)], p.amount_capturable > 0 && ['Still on hold', cash(p.amount_capturable, c)], p.status === 'succeeded' && p.amount_captured < p.amount && ['Released, never collected', cash(p.amount - p.amount_captured, c)], p.amount_refunded > 0 && ['Refunded', cash(p.amount_refunded, c)], p.amount_refund_pending > 0 && ['Refund not confirmed yet', cash(p.amount_refund_pending, c)], p.amount_returned > 0 && ['Taken back by the bank', cash(p.amount_returned, c)], p.amount_refunded + p.amount_returned > 0 && ['Left with you', cash(p.amount_captured - p.amount_refunded - p.amount_returned, c)],
      ['Channel', p.channel ? d.channelName(p.channel) : 'None yet'], cardText(p.card) && ['Card', cardText(p.card)], p.recurring && ['Recurring', p.recurring === 'first' ? 'First payment; the customer agreed to more' : 'Charged without the customer'], p.card?.issuer_country && ['Issued in', regions.of(p.card.issuer_country)], p.installments && ['Installments', p.installment_plan?.total ? `${p.installments} monthly payments of ${cash(p.installment_plan.each, c)}. The customer pays ${cash(p.installment_plan.total, c)} in all` : `${p.installments} monthly payments`], p.country && ['Billing country', regions.of(p.country)], p.order_id && ['Order', p.order_id], ['Description', p.description ?? 'None'], p.expires_at && p.status === 'requires_payment_method' && ['Checkout closes', h('span', { 'data-time': true }, when(p.expires_at))], ['Our ID', h('code', { 'data-id': true }, p.id)], p.reference && ['Channel reference', h('code', { 'data-id': true }, p.reference)],
    ].filter(Boolean);
    let paid = false;
    const steps = p.timeline.map((e) => {
      const [title, text, cls] = step(e, p, paid);
      if (e.type === 'payment.authorized') paid = true;
      return h('li', { class: cls }, h('div', {}, h('strong', {}, title), text && h('p', {}, text)), h('time', { 'data-time': true }, new Date(e.at).toLocaleString('en', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZone: 'UTC' })));
    });
    draw(
      h('button', { class: 'text back', onclick: () => payments().catch(oops) }, 'Back to payments'),
      news && h('p', { class: 'news', role: 'status' }, news),
      h('div', { class: 'head tight' }, h('div', {}, h('h1', {}, cash(p.amount, c)), h('p', {}, payState(p))), h('div', { class: 'buttons' },
        may && held && p.can.capture && h('button', { class: 'btn', onclick: () => capture().catch(oops) }, 'Capture'),
        may && held && (p.amount_captured ? p.can.release : p.can.void) && h('button', { class: 'btn plain', onclick: cancel }, p.amount_captured ? 'Release the rest' : 'Cancel payment'),
        may && left > 0 && p.can.refund && h('button', { class: 'btn plain', onclick: () => refund().catch(oops) }, given ? 'Refund more' : 'Refund'),
        !may && (p.status === 'authorized' || left > 0) && h('p', { class: 'soft small' }, 'Your account may not refund or capture.'))),
      p.pending_operation && h('p', { class: 'notice' }, h('strong', {}, `${p.pending_operation === 'capture' ? 'Nothing is collected yet' : 'Nothing is canceled yet'}. `), `${d.channelName(p.processor)} accepted the ${p.pending_operation === 'capture' ? 'capture' : 'cancellation'} and has not confirmed it. `, busy ? 'This page shows it once it has.' : 'That was over an hour ago. Look it up there before you try again, and check that its webhook is set up.'),
      failed && !p.pending_operation && ['authorized', 'requires_action'].includes(p.status) && h('p', { class: 'notice' }, h('strong', {}, `The ${failed.operation === 'capture' ? 'capture' : 'cancellation'} did not work. `), `${failed.message.replace(/\.$/, '')}. ${failed.operation === 'capture' ? 'Nothing was collected for it, so do not ship before a new capture has worked.' : 'The money is still on hold.'}`),
      h('div', { class: 'detail' },
        h('section', {}, h('h2', {}, 'What happened'), h('p', { class: 'soft' }, h('span', { 'data-time': true }, `Started ${when(p.created)}`), '. All times are in UTC.'), h('ol', { class: 'timeline' }, steps)),
        h('aside', {}, h('h2', {}, 'Details'), h('dl', {}, facts.map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])),
          p.attempts.length > 1 && [h('h2', {}, 'Channels tried'), h('ol', { class: 'tries' }, p.attempts.map((a) => h('li', {}, h('span', {}, `${a.number}. ${d.channelName(a.channel)}`), badge(a.status), a.message && h('p', { class: 'soft small' }, a.message))))],
          p.attempts[0]?.rule && h('p', { class: 'soft small' }, p.attempts[0].rule === 'default' ? 'Routed by: all other payments' : `Routed by rule: ${p.attempts[0].rule}`),
          p.refunds.length > 0 && [h('h2', {}, 'Refunds'), h('ol', { class: 'tries' }, p.refunds.map((r) => h('li', {}, h('span', {}, cash(r.amount, c)), h('span', { class: `badge ${REFUND[r.status][1]}` }, REFUND[r.status][0]), h('p', { class: 'soft small', 'data-time': true }, when(r.created)), r.last_error && h('p', { class: 'bad small' }, r.last_error.message), r.settled_elsewhere && h('p', { class: 'soft small' }, 'Paid back another way'), may && owed(r) && link('I paid it back another way', () => settledElsewhere(r), { class: 'text small' }))))],
          p.subscription && link('See the subscription', () => (go('subscriptions', false), subscription(p.subscription).catch(oops))),
          p.disputes.map((x) => link(`Open the chargeback of ${cash(x.amount, x.currency)}`, () => (go('chargebacks', false), chargeback(x.id).catch(oops)))))),
    );
  }

  // ----------------------------------------------------------- subscriptions

  const every = (s) => (s.interval_count === 1 ? `every ${s.interval}` : `every ${s.interval_count} ${s.interval}s`);
  const ENDED = { requested: 'Canceled on request', payment_failed: 'Stopped: the customer did not pay', payment_canceled: 'The first payment was canceled', never_started: 'The customer never made the first payment', no_token: 'Stopped: the channel gave nothing to charge again' };
  let subs = { status: '', search: '', ...kept.subs };
  async function subscriptions() {
    keep();
    const draw = d.at('subscriptions');
    const rows = h('tbody');
    let last;
    const more = h('button', { class: 'btn plain', onclick: () => add().catch(oops) }, 'Show older');
    async function add() {
      const list = await api('GET', `/dashboard/subscriptions?${new URLSearchParams(Object.entries({ ...subs, before: last ?? '' }).filter(([, v]) => v))}`);
      last = list.data.at(-1)?.id;
      more.hidden = !list.has_more;
      rows.append(...list.data.map((s) => h('tr', { class: 'click', onclick: () => subscription(s.id).catch(oops) },
        h('td', {}, h('button', { class: 'text amount', 'aria-label': `Open subscription of ${cash(s.amount, s.currency)} ${every(s)}` }, cash(s.amount, s.currency)), ` ${every(s)}`, h('div', { class: 'soft small' }, s.description ?? s.id)),
        h('td', {}, badge(s.status)),
        h('td', {}, `${s.charges}${s.max_charges ? ` of ${s.max_charges}` : ''} paid`),
        h('td', { class: 'soft nowrap', 'data-time': Boolean(s.next_charge) }, s.cancel_at_period_end ? `Ends ${day(s.next_charge)}` : s.status === 'past_due' ? (s.next_try ? `Tries again ${day(s.next_try)}` : 'Waits for the customer') : s.next_charge ? day(s.next_charge) : '-'))));
    }
    await add();
    const search = h('input', { type: 'search', value: subs.search, placeholder: 'Description or ID', 'aria-label': 'Search subscriptions' });
    const again = () => ((subs.search = search.value.trim()), subscriptions().catch(oops));
    const any = subs.status || subs.search;
    draw(
      head('Subscriptions', 'Charges that repeat. The card stays with the channel; we use the token it returned.'),
      (rows.children.length > 0 || any) && h('form', { class: 'filters', onsubmit: (e) => (e.preventDefault(), again()) }, h('div', { class: 'grow find' }, labeled('Search', search), h('button', { class: 'btn plain' }, 'Search')), labeled('Show', select([['', 'All subscriptions'], ['active', 'Active'], ['past_due', 'Payment failed'], ['incomplete', 'Not started'], ['canceled', 'Canceled'], ['ended', 'Ended']], subs.status, (v) => ((subs.status = v), again())))),
      rows.children.length
        ? [h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, ['Amount', 'Status', 'Payments', 'Next charge'].map((t) => h('th', {}, t)))), rows)), h('p', { class: 'more' }, more)]
        : any ? empty('Nothing matches', 'Try another search, or show all subscriptions.', h('button', { class: 'btn plain', onclick: () => ((subs = { status: '', search: '' }), subscriptions().catch(oops)) }, 'Show all subscriptions')) : empty('No subscriptions yet', 'Your shop creates them with POST /v1/subscriptions. The customer makes the first payment at the checkout; the rest follows on its own.'),
    );
  }

  async function subscription(id) {
    const draw = d.at(`subscriptions/${id}`);
    const news = await recall(`subscriptions/${id}`);
    const s = await api('GET', `/dashboard/subscriptions/${id}`);
    const running = s.status !== 'canceled' && s.status !== 'ended';
    const what = about({ id, description: s.description ?? 'Subscription' });
    const cancel = () => {
      let atEnd = s.status === 'active';
      const pick = (v, text) => h('label', {}, h('input', { type: 'radio', name: 'end', checked: atEnd === v, onchange: () => (atEnd = v) }), text);
      act(`/dashboard/subscriptions/${id}/cancel`, 'Cancel this subscription', [what, s.status === 'active' ? h('div', { class: 'options column' }, pick(true, 'When the paid period ends'), pick(false, 'Now')) : null, h('p', { class: 'soft small' }, 'No further charges are made. Payments already made are not refunded; do that on the payment itself.')], 'Cancel subscription', () => ({ at_period_end: atEnd }), () => subscription(id).catch(oops), 'Keep it', () => (atEnd ? 'It ends when the paid period is over' : 'Subscription canceled'));
    };
    const askLink = () => act(`/dashboard/subscriptions/${id}/payment_link`, 'Have the payment link sent?', [what, h('p', {}, 'Your own server gets a webhook and sends the link to the customer, because only it knows how to reach them. The link itself is never shown here: whoever has it can act as the customer.')], 'Ask your server', () => ({}), () => subscription(id).catch(oops), undefined, () => 'Your server has been asked');
    const facts = [
      ['Amount', `${cash(s.amount, s.currency)} ${every(s)}`], ['Payments made', `${s.charges}${s.max_charges ? ` of ${s.max_charges}` : ''}`],
      s.next_charge && !s.cancel_at_period_end && s.status === 'active' && ['Next charge', h('span', { 'data-time': true }, day(s.next_charge))], s.cancel_at_period_end && running && ['Ends', h('span', { 'data-time': true }, day(s.next_charge))], s.cancel_reason && ['Why it stopped', ENDED[s.cancel_reason] ?? word(s.cancel_reason)],
      ['Channel', s.channel ? d.channelName(s.channel) : 'Chosen at the checkout'], ['Description', s.description ?? 'None'], ['Our ID', h('code', { 'data-id': true }, s.id)],
    ].filter(Boolean);
    const rows = h('tbody');
    const more = older(rows, { data: s.payments, has_more: s.has_more }, (p) => h('tr', { class: 'click', onclick: () => (go('payments', false), payment(p.id).catch(oops)) },
          h('td', {}, h('button', { class: 'text amount', 'aria-label': `Open payment of ${cash(p.amount, p.currency)}` }, cash(p.amount, p.currency))), h('td', {}, payState(p), p.attempts > 1 && h('div', { class: 'soft small' }, `Tried ${p.attempts} times`)), h('td', {}, cardText(p.card) ?? '-'), h('td', { class: 'soft nowrap', 'data-time': true }, when(p.created, false))), async (last) => {
      const next = await api('GET', `/dashboard/subscriptions/${id}?before=${last}`);
      return { data: next.payments, has_more: next.has_more };
    });
    draw(
      h('button', { class: 'text back', onclick: () => subscriptions().catch(oops) }, 'Back to subscriptions'),
      news && h('p', { class: 'news', role: 'status' }, news),
      h('div', { class: 'head tight' }, h('div', {}, h('h1', {}, `${cash(s.amount, s.currency)} ${every(s)}`), h('p', {}, badge(s.status))), running && !s.cancel_at_period_end && (d.me().staff.money ? h('button', { class: 'btn plain', onclick: cancel }, 'Cancel subscription') : h('p', { class: 'soft small' }, 'Your account may not cancel it.'))),
      s.status === 'past_due' && h('p', { class: 'notice' }, h('strong', {}, `${s.last_error?.message ?? 'The last charge failed'}. `), s.next_try ? ['We try again on ', h('span', { 'data-time': true }, day(s.next_try)), '. The customer can also pay with another card at the checkout link of the open payment.'] : 'Trying again would not help. The customer has to confirm it or pay with another card, at the checkout link of the open payment.',
        d.me().staff.money ? h('div', { class: 'buttons' }, h('button', { class: 'btn', onclick: askLink }, 'Ask your server to send the payment link')) : h('span', {}, ' Ask someone who may move money to have the link sent.'),
        s.link_requests.map((r) => h('span', { class: 'small line' }, 'Asked ', h('span', { 'data-time': true }, when(r.created)), `${who(r.actor)}. ${{ delivered: 'Your server took the message', pending: 'The message is on its way to your server', failed: 'Your server did not take the message. Look under Webhooks' }[r.delivery]}.`))),
      h('div', { class: 'detail' },
        h('section', {}, h('h2', {}, 'Payments'), table(['Amount', 'Status', 'Card', 'Created (UTC)'], rows), h('p', { class: 'more' }, more)),
        h('aside', {}, h('h2', {}, 'Details'), h('dl', {}, facts.map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])))),
    );
  }

  // ---------------------------------------------------------------- webhooks

  const GROUPS = { payment: 'Payments', refund: 'Refunds', fund_return: 'Money taken back', dispute: 'Chargebacks', attempt: 'Late approvals', channel: 'Channel health', subscription: 'Subscriptions' };
  const admin = () => d.me().staff.role === 'admin';
  const wants = (e) => (e.events[0] === '*' ? 'All events' : count(e.events.length, 'event type'));
  /** Which events to send: everything, or picked by kind. */
  function eventInput(types, chosen) {
    let all = chosen[0] === '*';
    const set = new Set(all ? [] : chosen);
    const text = (t) => word(t.split('.')[1]);
    const box = h('div', { class: 'eventpick', hidden: all }, Object.entries(GROUPS).map(([g, name]) => h('fieldset', {}, h('legend', {}, name), types.filter((t) => t.startsWith(`${g}.`)).map((t) => h('label', {}, h('input', { type: 'checkbox', checked: set.has(t), onchange: (e) => (e.target.checked ? set.add(t) : set.delete(t)) }), text(t))))));
    const radio = (v, label) => h('label', {}, h('input', { type: 'radio', name: 'which', checked: all === v, onchange: () => ((all = v), (box.hidden = v)) }), label);
    return { el: h('div', {}, h('h2', {}, 'What to send'), h('div', { class: 'options' }, radio(true, 'All events'), radio(false, 'Only these')), box), get: () => {
      if (!all && !set.size) throw new Error('Choose at least one event, or send all.');
      return all ? ['*'] : [...set];
    } };
  }
  function showSecret(e, done) {
    const input = h('input', { value: e.secret, readonly: true, 'aria-label': 'Signing secret', 'data-id': true, onfocus: (x) => x.target.select() });
    openDialog('Your signing secret', [
      h('p', {}, 'Your server uses it to check that a message really comes from us. Store it with your server’s other secrets. It is shown only now.'), input,
      h('p', { class: 'soft small' }, e.old_secret_until ? 'Messages are signed with the old and the new secret for 24 hours, so you can change it without losing any.' : 'If you lose it, make a new one on this page.'),
    ], { keepOpen: true, done, submit: async () => {
      input.select();
      await navigator.clipboard.writeText(e.secret).catch(() => {
        throw new Error('The browser did not allow copying. The secret is selected; copy it with your keyboard.');
      });
      toast('Secret copied');
    } }).button('Copy secret');
  }
  async function webhooks() {
    const draw = d.at('webhooks');
    const { data, event_types } = await api('GET', '/v1/webhook_endpoints');
    const add = () => {
      const url = h('input', { type: 'url', required: true, placeholder: 'https://shop.example.com/webhooks' });
      const text = h('input', { maxlength: 200, placeholder: 'For example: Order system' });
      const events = eventInput(event_types, ['*']);
      let made;
      openDialog('Add a webhook', [labeled('Web address on your server', url), labeled('Name (optional)', text), events.el], {
        guard: true,
        submit: async () => (made = await api('POST', '/v1/webhook_endpoints', { url: url.value.trim(), description: text.value.trim() || null, events: events.get() })),
        done: () => (webhook(made.id).catch(oops), showSecret(made)),
      }).button('Add webhook');
    };
    const button = admin() && h('button', { class: 'btn', onclick: add }, 'Add a webhook');
    draw(
      head('Webhooks', 'We tell your own server when something happens, such as a payment that succeeded. You need no polling.', button),
      data.length
        ? table(['Address', 'Sends', 'Last 24 hours', 'Status'], data.map((e) => h('tr', { class: 'click', onclick: () => webhook(e.id).catch(oops) },
            h('td', { class: 'long' }, link(e.description ?? e.url, null), e.description && h('div', { class: 'soft small' }, e.url)),
            h('td', {}, wants(e)),
            h('td', {}, `${e.last_24_hours.delivered} delivered`, e.last_24_hours.pending + e.last_24_hours.failed > 0 && h('div', { class: 'bad small' }, [e.last_24_hours.pending && `${e.last_24_hours.pending} waiting`, e.last_24_hours.failed && `${e.last_24_hours.failed} failed`].filter(Boolean).join(', '))),
            h('td', {}, h('span', { class: `badge ${e.active ? 'good' : 'idle'}` }, e.active ? 'On' : 'Off')))))
        : empty('No webhooks yet', admin() ? 'Add the address on your server that should receive events.' : 'An admin can add the address on your server that should receive events.'),
    );
  }
  async function webhook(id) {
    const draw = d.at(`webhooks/${id}`);
    const [{ data, event_types }, log] = await Promise.all([api('GET', '/v1/webhook_endpoints'), api('GET', `/v1/webhook_endpoints/${id}/deliveries`)]);
    const e = data.find((x) => x.id === id);
    if (!e) return webhooks();
    const again = () => webhook(id).catch(oops);
    const edit = () => {
      const url = h('input', { type: 'url', required: true, value: e.url });
      const text = h('input', { maxlength: 200, value: e.description ?? '' });
      const events = eventInput(event_types, e.events);
      const before = { url: e.url, description: e.description, events: e.events, active: e.active };
      let on = e.active;
      const state = h('label', { class: 'switch' }, h('input', { type: 'checkbox', role: 'switch', checked: on, onchange: (x) => (on = x.target.checked) }), h('span', {}, 'Send events to this address'));
      openDialog('Edit webhook', [labeled('Web address on your server', url), labeled('Name (optional)', text), state, events.el], { guard: true, submit: async () => {
        // Only what was changed here, so that nobody's change from meanwhile is undone.
        const next = { url: url.value.trim(), description: text.value.trim() || null, events: events.get(), active: on };
        const plain = (v) => JSON.stringify(Array.isArray(v) ? [...v].sort() : v);
        await api('PUT', `/v1/webhook_endpoints/${id}`, Object.fromEntries(Object.entries(next).filter(([k, v]) => plain(v) !== plain(before[k]))));
        toast('Webhook saved');
      }, done: again }).button('Save webhook');
    };
    const remove = () => openDialog('Remove this webhook?', h('p', {}, 'Nothing more is sent there, and its log is deleted. Events that wait for another try are dropped.'), { submit: async () => (await api('DELETE', `/v1/webhook_endpoints/${id}`), toast('Webhook removed')), done: () => webhooks().catch(oops) }).button('Remove webhook');
    const roll = () => {
      let made;
      openDialog('Make a new signing secret?', h('p', {}, 'The old one goes on working for 24 hours. Change it on your server within that time.'), { submit: async () => (made = await api('POST', `/v1/webhook_endpoints/${id}/roll_secret`)), done: () => showSecret(made) }).button('Make new secret');
    };
    const send = (path) => async (x) => {
      const b = x.currentTarget;
      b.disabled = true;
      try {
        const r = await api('POST', path);
        toast(r.status === 'delivered' ? 'Your server answered. It works' : `Not delivered. ${r.error}`);
        await webhook(id);
      } catch (y) {
        oops(y);
        b.disabled = false;
      }
    };
    const line = (x) => h('tr', {}, h('td', {}, h('strong', {}, x.type === 'webhook.test' ? 'Test message' : `${word(x.type.split('.')[0])}: ${word(x.type.split('.')[1]).toLowerCase()}`), h('div', { class: 'soft small' }, h('span', { 'data-time': true }, when(x.created)))),
      h('td', {}, x.status === 'pending' ? h('span', { class: 'badge wait' }, 'Waiting') : badge(x.status)),
      h('td', {}, x.error ?? (x.http_status ? `Answered ${x.http_status}` : 'Not sent yet'), h('div', { class: 'soft small' }, x.ms !== null && h('span', { 'data-time': true }, time(x.ms)), x.ms !== null && ', ', count(x.tries, 'try', 'tries'), x.next_try && [', next ', h('span', { 'data-time': true }, when(x.next_try))])),
      h('td', {}, admin() && h('button', { class: 'text', 'aria-label': `Send ${x.type} again`, onclick: send(`/v1/webhook_deliveries/${x.id}/resend`) }, 'Send again')));
    const rows = h('tbody');
    const more = older(rows, log, line, (last) => api('GET', `/v1/webhook_endpoints/${id}/deliveries?starting_after=${last}`));
    draw(
      h('button', { class: 'text back', onclick: () => webhooks().catch(oops) }, 'Back to webhooks'),
      h('div', { class: 'head tight' }, h('div', {}, h('h1', { class: 'long' }, e.description ?? new URL(e.url).host), h('p', { class: 'long' }, e.url), h('p', {}, h('span', { class: `badge ${e.active ? 'good' : 'idle'}` }, e.active ? 'On' : 'Off'), ` ${wants(e)}`)), admin() && h('div', { class: 'buttons' }, h('button', { class: 'btn', onclick: send(`/v1/webhook_endpoints/${id}/test`) }, 'Send a test'), h('button', { class: 'btn plain', onclick: edit }, 'Edit'), h('button', { class: 'btn plain', onclick: roll }, 'New secret'), h('button', { class: 'btn plain', onclick: remove }, 'Remove'))),
      h('section', {}, h('h2', {}, 'Latest messages'), h('p', { class: 'soft' }, 'If your server does not answer with a 2xx status, we try again for about three days.'),
        log.data.length ? [table(['Event', 'Status', 'Your server', ''], rows), h('p', { class: 'more' }, more)] : h('p', { class: 'soft' }, 'Nothing sent yet. Send a test to see if your server answers.')),
    );
  }

  // ------------------------------------------------------------- chargebacks

  const HELP = {
    product_not_received: ['Tracking number and proof of delivery', 'The address the customer gave', 'Messages about the delivery'],
    fraudulent: ['Earlier orders from the same customer, device or address', 'The 3D Secure result', 'Proof that the customer used the goods or the account'],
    duplicate: ['Both receipts, showing two different orders', 'Proof of a refund, if one was a mistake'],
    product_unacceptable: ['The description the customer saw when buying', 'Photos or a quality report', 'Your answer to the complaint and the return offer'],
    credit_not_processed: ['Your refund policy as shown at checkout', 'Proof of the refund, or why none was due'],
    subscription_canceled: ['Your cancellation policy', 'Log-ins or use after the date of cancellation'],
  };
  const FILE = { receipt: 'Receipt', shipping: 'Shipping proof', refund_policy: 'Refund policy', cancellation_policy: 'Cancellation policy', customer_communication: 'Messages with the customer', service: 'Proof of service', other: 'Other' };

  function answer(x, again) {
    // Kept while it is being written, so that closing the window, a reload or a session that ends does not cost an hour's work.
    const DRAFT = `hover-answer:${d.me().staff.id}:${x.id}`;
    const store = (v) => {
      try {
        if (v) sessionStorage.setItem(DRAFT, v);
        else sessionStorage.removeItem(DRAFT);
      } catch {}
    };
    let before = '';
    try {
      before = sessionStorage.getItem(DRAFT) ?? '';
    } catch {}
    const text = h('textarea', { value: before, oninput: () => store(text.value),  rows: 6, maxlength: 20000, placeholder: 'Say in a few plain sentences why the payment was right. The bank reads this first.' });
    const files = [];
    const list = h('ul', { class: 'files' });
    const drawFiles = () => list.replaceChildren(...files.map((f, i) => h('li', {}, h('span', {}, f.name), select(Object.entries(FILE), f.category, (v) => (f.category = v), { 'aria-label': `What is ${f.name}?` }), h('button', { type: 'button', class: 'icon', 'aria-label': `Remove ${f.name}`, onclick: () => (files.splice(i, 1), drawFiles()) }, '×'))));
    const pick = h('input', { type: 'file', accept: 'application/pdf', multiple: true, onchange: async () => {
      for (const f of pick.files) {
        if (f.size > 1024 * 1024 || f.type !== 'application/pdf') toast(`${f.name}: only PDF files up to 1 MB`);
        else files.push({ name: f.name, category: 'other', content: await base64(f) });
      }
      pick.value = '';
      drawFiles();
    } });
    let submit = true;
    const mode = (v, t) => h('label', {}, h('input', { type: 'radio', name: 'submit', checked: submit === v, onchange: () => (submit = v) }), t);
    act(`/dashboard/disputes/${x.id}/evidence`, 'Answer the chargeback', [
      about({ ...x, id: x.payment }), h('p', {}, `${cash(x.amount, x.currency)}. ${reason(x.reason)}.`, x.evidence_due_by && ` Answer by ${deadline(x.evidence_due_by)}.`),
      HELP[x.reason] && h('div', { class: 'help' }, h('strong', {}, 'What helps with this reason'), h('ul', {}, HELP[x.reason].map((t) => h('li', {}, t)))),
      labeled('Your side of the story', text), labeled('Documents, PDF up to 1 MB each', pick), list,
      h('div', { class: 'options column' }, mode(true, 'Submit to the bank now. You can do this once'), mode(false, 'Save at the channel and submit later')),
    ], 'Send', () => {
      if (!text.value.trim() && !files.length) throw new Error('Write something or add a document.');
      return { text: text.value.trim() || undefined, files: files.length ? files : undefined, submit };
    }, again, undefined, () => (store(''), submit ? 'Answer submitted to the bank' : 'Saved at the channel, not submitted yet'), undefined, () => files.length > 0);
  }
  const base64 = (file) => new Promise((done, fail) => {
    const r = new FileReader();
    r.onload = () => done(r.result.split(',')[1]);
    r.onerror = () => fail(new Error(`${file.name} cannot be read`));
    r.readAsDataURL(file);
  });

  function caseCard(x, again) {
    const may = d.me().staff.money;
    const accept = (x) => act(`/dashboard/disputes/${x.id}/accept`, 'Give up this chargeback?', [about({ ...x, id: x.payment }), h('p', {}, `The customer keeps ${cash(x.amount, x.currency)} and you cannot answer any more.`)], 'Accept the loss', () => ({}), again, undefined, () => `${cash(x.amount, x.currency)} given up`);
      const soon = x.evidence_due_by ? Math.ceil((x.evidence_due_by * 1000 - Date.now()) / 86400_000) : null;
      return h('li', { class: `case ${x.status}` },
        h('div', { class: 'row' }, h('h2', {}, cash(x.amount, x.currency)), badge(x.status)),
        h('p', {}, reason(x.reason), h('span', { class: 'soft' }, `, through ${d.channelName(x.processor)}`)),
        h('p', { class: 'soft small' }, x.order_id && `Order ${x.order_id}. `, 'Case ', h('code', { 'data-id': true }, x.reference)),
        x.status === 'needs_response' && h('p', { class: soon !== null && soon <= 3 ? 'bad' : '' }, x.evidence_due_by ? [h('strong', { 'data-time': true }, soon > 0 ? `${count(soon, 'day')} left` : 'Deadline passed'), h('span', { 'data-time': true }, `, answer by ${deadline(x.evidence_due_by)}`)] : 'The channel gave no deadline. Answer as soon as you can.'),
        x.defence.length > 0 && h('ul', { class: 'defence' }, x.defence.map((e) => h('li', {}, h('strong', {}, e.type === 'dispute.accepted' ? 'Given up' : e.type === 'dispute.evidence_saved' ? 'Evidence saved' : 'Evidence submitted'), h('span', { class: 'soft' }, `${who(e.actor)}, `, h('span', { 'data-time': true }, when(e.created))), e.evidence && h('p', {}, evidenceText(e.evidence))))),
        h('div', { class: 'buttons' }, x.status === 'needs_response' && (may ? [x.can.answer && h('button', { class: 'btn', onclick: () => answer(x, again) }, 'Answer'), x.can.accept && h('button', { class: 'btn plain', onclick: () => accept(x) }, 'Give up'), !x.can.answer && h('p', { class: 'soft' }, `Answer this one at ${d.channelName(x.processor)}.`)] : h('p', { class: 'soft small' }, 'Your account may not answer chargebacks.')), link('See the payment', () => (go('payments', false), payment(x.payment).catch(oops)))));
    }

  let cases = { status: '', search: '', ...kept.cases };
  async function chargebacks() {
    keep();
    const draw = d.at('chargebacks');
    const again = () => chargebacks().catch(oops);
    const list = h('ul', { class: 'cases' });
    const shownText = h('p', { class: 'soft found', role: 'status' });
    const more = h('button', { class: 'btn plain', onclick: () => add().catch(oops) }, 'Show more');
    let next = '';
    let page;
    async function add() {
      page = await api('GET', `/dashboard/disputes?${new URLSearchParams(Object.entries({ ...cases, after: next }).filter(([, v]) => v))}`);
      next = page.next ?? '';
      more.hidden = !page.has_more;
      list.append(...page.data.map((x) => caseCard(x, again)));
      shownText.textContent = `Showing ${list.children.length} of ${count(page.total, 'chargeback')}, the most urgent first.`;
    }
    await add();
    const l = page.last_30_days;
    const rate = l.payments ? (l.disputes / l.payments) * 100 : 0;
    const search = h('input', { type: 'search', value: cases.search, placeholder: 'Case or order number', 'aria-label': 'Search chargebacks' });
    const find = () => ((cases.search = search.value.trim()), again());
    const any = cases.status || cases.search;
    draw(
      head('Chargebacks', 'A customer asked the bank for the money back. Answer in time with proof, or the money is gone.'),
      h('p', { class: 'ratio' }, h('strong', {}, l.payments ? `${rate.toFixed(2)}%` : 'No payments'), ` ${l.payments ? `of payments in the last 30 days became chargebacks (${l.disputes} of ${l.payments}). ` : 'in the last 30 days. '}`, h('span', { class: 'soft' }, 'Visa acts from 1.5% and 1,500 cases a month, counting fraud reports too. '), link('See the rule', () => go('policies'))),
      (list.children.length > 0 || any) && h('form', { class: 'filters', onsubmit: (e) => (e.preventDefault(), find()) }, h('div', { class: 'grow find' }, labeled('Search', search), h('button', { class: 'btn plain' }, 'Search')), labeled('Show', select([['', 'All chargebacks'], ['needs_response', 'Needs your answer'], ['under_review', 'Under review'], ['won', 'Won'], ['lost', 'Lost']], cases.status, (v) => ((cases.status = v), find())))),
      list.children.length ? [shownText, list, h('p', { class: 'more' }, more)]
        : any ? empty('Nothing matches', 'No chargeback has this number or status.', h('button', { class: 'btn plain', onclick: () => ((cases = { status: '', search: '' }), again()) }, 'Show all chargebacks'))
        : empty('No chargebacks', 'If a customer disputes a payment, it shows up here with the deadline and what to send.'),
    );
  }
  async function chargeback(id) {
    const draw = d.at(`chargebacks/${id}`);
    const news = await recall(`disputes/${id}`);
    const x = await api('GET', `/dashboard/disputes/${id}`);
    draw(h('button', { class: 'text back', onclick: () => chargebacks().catch(oops) }, 'Back to chargebacks'), news && h('p', { class: 'news', role: 'status' }, news), head('Chargeback'), h('ul', { class: 'cases' }, caseCard(x, () => chargeback(id).catch(oops))));
  }

  // ------------------------------------------------------------- settlements

  const DIFF = {
    payment_amount: ['Different amount', (x) => `You collected ${cash(x.expected, x.currency)}, the channel paid ${cash(x.found, x.currency)}`],
    refund_amount: ['Larger refund', (x) => `You refunded ${cash(x.expected, x.currency)}, the channel took ${cash(x.found, x.currency)}`],
    other_currency: ['Other currency', (x) => `You charged in ${x.expected}, the file says ${x.found}`],
    unknown: ['Not one of ours', (x) => `Line ${x.line}: ${word(x.line_kind).toLowerCase()} of ${cash(x.found, x.currency)}`],
    missing: ['Not paid out', (x) => `${cash(x.expected, x.currency)} collected, not in any file`],
  };
  const KIND = { payment: 'Payments', refund: 'Refunds', dispute: 'Chargebacks', fee: 'Fees', payout: 'Paid to your bank', other: 'Other' };

  function importFile(file) {
    let channel;
    const list = d.connected().filter((c) => c.processor === c.id);
    let content;
    const mapping = {};
    const pick = h('input', { type: 'file', accept: '.csv,.txt,.tsv,text/csv', required: !file });
    const chan = select([['', 'Choose a channel'], ...list.map((c) => [c.id, c.name])], '', (v) => (channel = v), { required: true });
    const box = h('div');
    let ready = false;
    let made;
    const dialog = openDialog('Import a settlement file', [
      file ? h('p', {}, file.name) : labeled('File from the channel, CSV', pick), labeled('Channel it came from', chan), box,
    ], {
      submit: async () => {
        file ??= pick.files[0];
        content ??= await file.text();
        const body = { channel, name: file.name, content, ...(Object.keys(mapping).length ? { mapping } : {}) };
        if (!ready) {
          const look = await api('POST', '/v1/settlements', { ...body, dry_run: true });
          if (!look.format) {
            Object.assign(mapping, look.guess);
            const cols = [['', 'Not in the file'], ...look.columns.filter(Boolean).map((c) => [c, c])];
            const names = { reference: 'Payment reference', gross: 'Amount', currency: 'Currency', type: 'Kind (sale, refund, ...)', fee: 'Fee', net: 'Paid out', date: 'Date' };
            box.replaceChildren(h('p', {}, 'We do not know this layout. Say which column is which.'), h('div', { class: 'grid' }, Object.entries(names).map(([k, t]) => labeled(t, select(cols, mapping[k] ?? '', (v) => (v ? (mapping[k] = v) : delete mapping[k]))))));
            throw new Error('Check the columns, then continue.');
          }
          ready = true;
          if (!look.problems.length) made = await api('POST', '/v1/settlements', body);
          else throw ((ready = false), new Error(`Row ${look.problems[0].row}: ${look.problems[0].message}`));
        }
      },
      done: () => (toast('File imported'), settlement(made.id).catch(oops)),
    });
    dialog.button('Import');
  }

  async function settlements() {
    const draw = d.at('settlements');
    const list = await api('GET', '/v1/settlements');
    const { data } = list;
    const rows = h('tbody');
    const input = h('input', { type: 'file', accept: '.csv,.txt,.tsv,text/csv', hidden: true, onchange: () => input.files[0] && importFile(input.files[0]) });
    const drop = d.canEdit() && h('label', { class: 'dropfile', ondragover: (e) => (e.preventDefault(), drop.classList.add('over')), ondragleave: () => drop.classList.remove('over'), ondrop: (e) => (e.preventDefault(), drop.classList.remove('over'), e.dataTransfer.files[0] && importFile(e.dataTransfer.files[0])) }, input, h('strong', {}, 'Drop a settlement file here'), h('span', {}, 'or click to choose one. Files from Stripe, Adyen and PayPal are recognised; for others you name the columns.'));
    draw(
      head('Settlements', 'Import the file a channel sends with each payout. We compare it with your payments and show what does not match.'),
      drop,
      data.length
        ? [table(['File', 'Channel', 'Paid out', { text: 'Fees', num: true }, 'Result', 'Covers'], rows), h('p', { class: 'more' }, older(rows, list, (s) => {
            const sums = netOf(s);
            return h('tr', { class: 'click', onclick: () => settlement(s.id).catch(oops) }, h('td', {}, link(s.name, null)), h('td', {}, d.channelName(s.channel)), h('td', {}, sums.map((x) => h('div', {}, cash(x.net, x.currency)))), h('td', { class: 'num' }, sums.map((x) => h('div', {}, x.rate === null ? '-' : `${x.rate.toFixed(2)}%`))), h('td', {}, s.different ? h('span', { class: 'badge bad' }, count(s.different, 'difference')) : h('span', { class: 'badge good' }, 'All match')), h('td', { class: 'soft', 'data-time': true }, s.first_date ? (day(s.first_date) === day(s.last_date) ? day(s.first_date) : `${day(s.first_date)} to ${day(s.last_date)}`) : 'No dates'));
          }, (last) => api('GET', `/v1/settlements?starting_after=${last}`)))]
        : empty('No files yet', 'Download the payout or settlement report from your channel and drop it above.'),
    );
  }
  /** Per payout currency: what reached the merchant, and fees as a share of payments. */
  function netOf(s) {
    const out = new Map();
    for (const t of s.totals) {
      const x = out.get(t.net_currency) ?? { currency: t.net_currency, net: 0, fee: 0, gross: 0 };
      if (t.kind !== 'payout') (x.net += t.net), (x.fee += t.fee);
      if (t.kind === 'payment' && t.currency === t.net_currency) x.gross += t.gross;
      out.set(t.net_currency, x);
    }
    return [...out.values()].map((x) => ({ ...x, rate: x.gross ? (-x.fee / x.gross) * 100 : null }));
  }
  async function settlement(id) {
    const draw = d.at(`settlements/${id}`);
    const s = await api('GET', `/v1/settlements/${id}`);
    const remove = () => openDialog('Remove this file?', h('p', {}, 'Its lines no longer count. You can import it again later. Payments are not touched.'), { submit: async () => (await api('DELETE', `/v1/settlements/${id}`), toast('File removed')), done: () => settlements().catch(oops) }).button('Remove file');
    draw(
      h('button', { class: 'text back', onclick: () => settlements().catch(oops) }, 'Back to settlements'),
      h('div', { class: 'head tight' }, h('div', {}, h('h1', {}, s.name), h('p', {}, `${d.channelName(s.channel)}, ${count(s.lines, 'line')}, ${count(s.matched, 'payment')} matched`)), d.canEdit() && h('button', { class: 'btn plain', onclick: remove }, 'Remove file')),
      h('section', {}, h('h2', {}, 'What the file says'), table(['', { text: 'Lines', num: true }, { text: 'Amount', num: true }, { text: 'Fees', num: true }, { text: 'Net', num: true }], s.totals.map((t) => h('tr', {}, h('td', {}, KIND[t.kind]), h('td', { class: 'num' }, t.lines), h('td', { class: 'num' }, cash(t.gross, t.currency)), h('td', { class: 'num' }, t.fee ? cash(t.fee, t.net_currency) : '-'), h('td', { class: 'num' }, cash(t.net, t.net_currency)))))),
      h('section', {}, h('h2', {}, s.different ? count(s.different, 'difference') : s.undated ? 'Every line in the file matches' : 'Everything matches'),
        s.undated > 0 && h('p', { class: 'notice' }, `${s.undated === s.lines ? 'No line has' : `${count(s.undated, 'payment')} in this file ${s.undated === 1 ? 'has' : 'have'}`} a date we can read for certain, so payments that are missing from the file may not show up here. Use dates like 2026-12-31.`),
        s.different > s.differences.length && h('p', { class: 'notice' }, `The first ${s.differences.length} are listed.`), s.different
        ? table(['What', 'Details', 'Payment'], s.differences.map((x) => h('tr', {}, h('td', {}, h('strong', {}, DIFF[x.kind][0])), h('td', {}, DIFF[x.kind][1](x)), h('td', {}, x.payment ? link('Open payment', () => (go('payments', false), payment(x.payment).catch(oops)), { 'aria-label': `Open payment ${x.payment}` }) : h('code', {}, x.reference ?? 'No reference')))))
        : h('p', { class: 'soft' }, 'Each payment in the file was paid out in full.')),
    );
  }

  // ---------------------------------------------------------------- policies

  let topic = '';
  async function policies() {
    const draw = d.at('policies');
    const { data, reviewed } = await api('GET', '/v1/policies');
    const shown = data.filter((u) => !topic || u.topic === topic);
    const topics = [...new Set(data.map((u) => u.topic))].sort();
    const today = new Date().toISOString().slice(0, 10);
    const place = (u) => [u.countries ? u.countries.map((c) => (c === 'EEA' ? 'EU and EEA' : regions.of(c))) : ['Everywhere'], u.channels?.map((c) => d.channelName(c)), u.networks?.map(word)].filter(Boolean).map((l) => (l.length > 5 ? `${l.slice(0, 4).join(', ')} and ${l.length - 4} more` : l.join(', '))).join('. ');
    const item = (u) => h('li', { class: 'policy' },
      h('div', { class: 'date' }, u.effective ? [h('strong', {}, day(Date.parse(u.effective) / 1000)), h('span', {}, u.effective > today ? 'Coming' : 'In force')] : h('strong', {}, u.expected ?? 'Standing rule')),
      h('div', {}, h('h2', {}, u.title), h('p', {}, u.summary), h('p', { class: 'do' }, h('strong', {}, 'What to do: '), u.action), h('p', { class: 'soft small' }, `${place(u)}. `, 'Source: ', u.sources.flatMap((s, i) => [i > 0 && ', ', h('a', { href: s.url, target: '_blank', rel: 'noopener noreferrer' }, s.name), s.official && ' (official)']))));
    const [mine, rest] = [shown.filter((u) => u.concerns), shown.filter((u) => !u.concerns)];
    draw(
      head('Policy updates', 'Rule changes from regulators, card networks and channels, sorted by what concerns your countries and channels.', labeled('Topic', select([['', 'All topics'], ...topics.map((t) => [t, word(t)])], topic, (v) => ((topic = v), policies().catch(oops))))),
      h('p', { class: 'soft small' }, `Last reviewed ${day(Date.parse(reviewed) / 1000)}. This is general information, not legal advice; check the source before you act.`),
      mine.length > 0 && h('section', {}, h('h2', { class: 'group' }, 'Concerns you'), h('ul', { class: 'policies' }, mine.map(item))),
      rest.length > 0 && h('section', {}, h('h2', { class: 'group' }, 'Other countries and channels'), h('ul', { class: 'policies' }, rest.map(item))),
    );
  }

  const one = { payments: payment, subscriptions: subscription, chargebacks: chargeback, webhooks: webhook, settlements: settlement };
  return { pages: { overview, payments, subscriptions, webhooks, chargebacks, settlements, policies }, one };
}
