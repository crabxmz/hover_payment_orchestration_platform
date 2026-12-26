// Pages that show what happened: overview, payments, chargebacks, settlements and policy updates.
// dashboard.js hands over its helpers, so nothing here knows about signing in or routing.

export function makePages(d) {
  const { h, api, labeled, select, openDialog, toast, when, word, regions, draw, go } = d;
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
  const table = (cols, rows, cls) => h('div', { class: 'scroll' }, h('table', { class: cls }, h('thead', {}, h('tr', {}, cols.map((c) => h('th', { class: c.num && 'num' }, c.text ?? c)))), h('tbody', {}, rows)));
  const empty = (title, text, ...action) => h('div', { class: 'empty' }, h('h2', {}, title), h('p', {}, text), action);

  const STATUS = {
    succeeded: ['Paid', 'good'], authorized: ['Authorized', 'wait'], processing: ['Processing', 'wait'], requires_action: ['Waiting for customer', 'wait'], requires_payment_method: ['Not paid', 'bad'], canceled: ['Canceled', 'idle'],
    pending: ['Pending', 'wait'], failed: ['Failed', 'bad'],
    needs_response: ['Needs your answer', 'bad'], under_review: ['Under review', 'wait'], won: ['Won', 'good'], lost: ['Lost', 'idle'],
    approved: ['Approved', 'good'], declined: ['Declined', 'bad'], error: ['Channel trouble', 'bad'], rejected: ['Refused by channel', 'bad'], abandoned: ['Customer left', 'idle'], open: ['Open', 'wait'],
  };
  const badge = (s) => h('span', { class: `badge ${STATUS[s]?.[1] ?? 'idle'}` }, STATUS[s]?.[0] ?? word(s));
  const payState = (p) => (p.status === 'requires_payment_method' && !p.channel ? h('span', { class: 'badge idle' }, 'Not started') : p.amount_refunded && p.amount_refunded === p.amount_captured && p.status === 'succeeded' ? h('span', { class: 'badge idle' }, 'Refunded') : p.amount_captured && p.status === 'authorized' ? h('span', { class: 'badge wait' }, 'Partly captured') : badge(p.status));
  const cardText = (c) => (c?.network ? `${word(c.network)} ${c.funding ?? ''}${c.last4 ? ` ending ${c.last4}` : ''}`.replace('  ', ' ') : null);
  const link = (text, onclick, props = {}) => h('button', { class: 'text', onclick, ...props }, text);
  const REASON = { product_not_received: 'Goods not received', fraudulent: 'Customer says it was not them', duplicate: 'Charged twice', product_unacceptable: 'Goods not as described', credit_not_processed: 'Refund never came', subscription_canceled: 'Subscription was canceled', unrecognized: 'Customer does not recognise it', general: 'No reason given' };
  const reason = (r) => (r ? (REASON[r] ?? word(r)) : 'No reason given');

  // ---------------------------------------------------------------- overview

  let days = '30';
  const period = (redraw) => labeled('Period', select([['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days'], ['365', 'Last year']], days, (v) => ((days = v), redraw().catch(oops))));

  /** Payments per day: approved below, not approved on top. */
  function dailyChart(data) {
    const first = Math.floor(Date.now() / 86400_000) * 86400 - (Number(days) - 1) * 86400;
    // Up to 31 bars; longer periods are added up into weeks or months.
    const step = days === '365' ? 28 : days === '90' ? 7 : 1;
    const bars = Array.from({ length: Math.ceil(Number(days) / step) }, (_, i) => ({ from: first + i * step * 86400, approved: 0, total: 0 }));
    for (const x of data) {
      const b = bars[Math.floor((x.day - first) / 86400 / step)];
      if (b) (b.approved += x.approved), (b.total += x.total);
    }
    const max = Math.max(...bars.map((b) => b.total), 1);
    const tip = h('div', { class: 'tip', hidden: true });
    const label = (b) => (step === 1 ? day(b.from) : `${day(b.from)} to ${day(b.from + (step - 1) * 86400)}`);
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
      h('div', { class: 'axis' }, h('span', {}, String(max)), h('span', {}, '0')), plot, h('div', { class: 'ends' }, h('span', { 'data-time': true }, day(bars[0].from)), h('span', {}, 'Today')));
  }

  async function overview() {
    const [o, stats, stl, pol] = await Promise.all([api('GET', `/dashboard/overview?days=${days}`), api('GET', `/v1/routing/stats?days=${days}`), api('GET', '/v1/settlements'), api('GET', '/v1/policies')]);
    const sick = [...new Set(stats.data.filter((r) => !r.healthy).map((r) => r.channel))];
    const differing = stl.data.filter((s) => s.different);
    const recent = pol.data.filter((u) => u.concerns && u.effective && Math.abs(Date.parse(u.effective) - Date.now()) < 120 * 86400_000);
    const todo = [
      o.disputes.to_answer > 0 && ['chargebacks', `${count(o.disputes.to_answer, 'chargeback')} to answer`, o.disputes.first_deadline ? `First deadline: ${day(o.disputes.first_deadline)}` : 'Answer before the deadline or the money is gone'],
      ...sick.map((c) => ['routing', `${d.channelName(c)} is having trouble`, 'Payments try it last until it recovers']),
      differing.length > 0 && ['settlements', `${count(differing.length, 'settlement file')} with differences`, 'What the channel paid is not what you collected'],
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
      todo.length > 0 && h('section', { class: 'todo' }, h('h2', {}, 'Needs your attention'), h('ul', {}, todo.map(([to, title, text]) => h('li', {}, h('button', { onclick: () => go(to) }, h('strong', {}, title), h('span', { 'data-time': /deadline/.test(text) }, text)))))),
      !a.payments && !o.volume.length
        ? empty('No payments in this period', 'Approval rates, channel switching and response times appear here after the first payment.')
        : [
            h('section', { class: 'kpis' },
              kpi('Collected', o.volume[0] ? cash(o.volume[0].captured, o.volume[0].currency) : 'Nothing yet', o.volume.length > 1 ? `and ${o.volume.slice(1, 4).map((v) => cash(v.captured, v.currency)).join(', ')}${o.volume.length > 4 ? ' and more' : ''}` : o.volume[0] && count(o.volume[0].payments, 'payment')),
              kpi('Approved', percent(a.approved, a.payments), `${a.approved} of ${count(a.payments, 'payment')}`),
              kpi('Saved by switching channel', String(a.saved_by_switching), a.payments ? `Without it: ${percent(a.approved - a.saved_by_switching, a.payments)} approved` : null),
              kpi('Chargebacks', String(Object.values(o.disputes.by_status).reduce((n, x) => n + x, 0)), `${o.disputes.by_status.won ?? 0} won, ${o.disputes.by_status.lost ?? 0} lost`)),
            dailyChart(o.daily),
            h('section', {}, h('h2', {}, 'When payments switched channel'), o.switching.length
              ? table(['From', 'To', { text: 'Payments', num: true }, { text: 'Then approved', num: true }, 'Why they moved on'], o.switching.map((m) => h('tr', {}, h('td', {}, d.channelName(m.from)), h('td', {}, d.channelName(m.to)), h('td', { class: 'num' }, m.payments), h('td', { class: 'num' }, m.saved), h('td', { class: 'soft' }, Object.entries(m.reasons).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([r, n]) => `${STATUS[r]?.[0] ?? word(r)} (${n})`).join(', ')))))
              : h('p', { class: 'soft' }, 'No payment needed a second channel.')),
            o.latency.length > 0 && h('section', {}, h('h2', {}, 'How fast channels answer'), h('p', { class: 'soft' }, 'Typical is the middle value. One in twenty requests takes longer than slow.'),
              table(['Channel', 'Request', 'Typical', '', { text: 'Slow', num: true }, { text: 'No answer', num: true }], o.latency.map((l) => h('tr', {}, h('td', {}, d.channelName(l.channel)), h('td', {}, OPS[l.operation]), h('td', { class: 'nowrap' }, time(l.typical_ms)), h('td', { class: 'wide-cell' }, bar(l)), h('td', { class: 'num' }, time(l.slow_ms)), h('td', { class: 'num' }, l.failed))))),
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

  const filter = { status: '', channel: '', search: '' };
  async function payments() {
    const rows = h('tbody');
    let last;
    const more = h('button', { class: 'btn plain', onclick: () => add().catch(oops) }, 'Show older');
    async function add() {
      const q = new URLSearchParams(Object.entries({ ...filter, before: last ?? '' }).filter(([, v]) => v));
      const list = await api('GET', `/dashboard/payments?${q}`);
      last = list.data.at(-1)?.id;
      more.hidden = !list.has_more;
      rows.append(...list.data.map((p) => h('tr', { class: 'click', onclick: () => payment(p.id).catch(oops) },
        h('td', {}, h('button', { class: 'text amount', 'aria-label': `Open payment of ${cash(p.amount, p.currency)}` }, cash(p.amount, p.currency)), h('div', { class: 'soft small' }, p.description ?? p.id)),
        h('td', {}, payState(p), p.amount_refunded > 0 && p.amount_refunded < p.amount_captured && h('div', { class: 'soft small' }, `${cash(p.amount_refunded, p.currency)} refunded`)),
        h('td', {}, p.channel ? d.channelName(p.channel) : h('span', { class: 'soft' }, 'None yet'), p.channels_tried > 1 && h('div', { class: 'soft small' }, `After ${count(p.channels_tried - 1, 'other channel')}`)),
        h('td', {}, cardText(p.card) ?? h('span', { class: 'soft' }, '-'), p.installments && h('div', { class: 'soft small' }, `${p.installments} monthly payments`)),
        h('td', { class: 'soft nowrap', 'data-time': true }, when(p.created)))));
    }
    await add();
    const again = () => payments().catch(oops);
    const search = h('input', { type: 'search', value: filter.search, placeholder: 'Payment ID, channel reference or description', 'aria-label': 'Search payments' });
    const any = filter.status || filter.channel || filter.search;
    draw(
      head('Payments', 'Open a payment to see every step it took, refund it or capture it.'),
      h('form', { class: 'filters', onsubmit: (e) => (e.preventDefault(), (filter.search = search.value.trim()), again()) },
        labeled('Search', search, 'grow'),
        labeled('Show', select([['', 'All payments'], ['succeeded', 'Paid'], ['authorized', 'Authorized, not captured'], ['failed', 'Not paid'], ['switched', 'Switched channel'], ['refunded', 'With refunds'], ['canceled', 'Canceled']], filter.status, (v) => ((filter.status = v), again()))),
        labeled('Channel', select([['', 'All channels'], ...d.connected().filter((c) => c.processor === c.id).map((c) => [c.id, c.name])], filter.channel, (v) => ((filter.channel = v), again())))),
      rows.children.length
        ? [h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, ['Amount', 'Status', 'Channel', 'Card', 'Created'].map((t) => h('th', {}, t)))), rows)), h('p', { class: 'more' }, more)]
        : any ? empty('Nothing matches', 'Try another search, or show all payments.', h('button', { class: 'btn plain', onclick: () => (Object.assign(filter, { status: '', channel: '', search: '' }), again()) }, 'Show all payments')) : empty('No payments yet', 'Payments appear here as soon as your shop creates the first one.'),
    );
  }

  const OPERATION = { pay: 'Charge', capture: 'Capture', void: 'Cancel', close: 'Close the open attempt', read: 'Look up the payment', refund: 'Refund', read_refund: 'Look up the refund', evidence: 'Send evidence', accept_dispute: 'Accept the chargeback', installment_plans: 'Ask for installment plans' };
  const who = (a) => (a?.type === 'staff' ? ` by ${a.name}` : a?.type === 'api_key' ? ' by your server' : '');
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
      'payment.canceled': [`Canceled${who(e.actor)}`, null, ''],
      'refund.created': [`Refund of ${cash(x.amount, c)}${who(e.actor)}`, x.reason ? word(x.reason) : null, ''],
      'refund.succeeded': ['Refund completed', cash(x.amount, c), 'good'],
      'refund.failed': ['Refund failed', x.last_error?.message, 'bad'],
      'dispute.created': ['Chargeback opened', `${cash(x.amount, c)}. ${reason(x.reason)}`, 'bad'],
      'dispute.evidence_saved': [`Evidence saved${who(e.actor)}`, evidenceText(x.evidence), ''],
      'dispute.evidence_submitted': [`Evidence submitted${who(e.actor)}`, evidenceText(x.evidence), ''],
      'dispute.accepted': [`Chargeback accepted${who(e.actor)}`, null, ''],
      'dispute.updated': ['Chargeback updated', STATUS[x.status]?.[0], ''],
      'dispute.closed': ['Chargeback closed', STATUS[x.status]?.[0], x.status === 'won' ? 'good' : 'bad'],
    }[e.type];
    return t ?? [e.type, null, ''];
  }
  const evidenceText = (v) => (v ? [v.text && `“${v.text.length > 160 ? `${v.text.slice(0, 160)}…` : v.text}”`, v.files.length && v.files.map((f) => f.name).join(', ')].filter(Boolean).join(' ') : null);

  /** Ask, then move money. One key per dialog, so a second click cannot do it twice. */
  const act = (path, title, content, button, body, done) => {
    const key = crypto.randomUUID();
    openDialog(title, content, { submit: async () => (await api('POST', path, body(), { 'idempotency-key': key }), toast('Done')), done }).button(button);
  };
  const amountInput = (max, code) => h('input', { type: 'number', min: 0, step: 'any', max: max / 10 ** d.digits(code), value: d.toMajor(max, code), required: true });
  const readAmount = (input, max, code) => {
    const n = d.toMinor(input.value, code);
    if (!(n > 0) || n > max) throw new Error(`Enter an amount up to ${cash(max, code)}.`);
    return n;
  };

  async function payment(id) {
    const p = await api('GET', `/dashboard/payments/${id}`);
    const again = () => payment(id).catch(oops);
    const c = p.currency;
    const may = d.me().staff.money;
    const left = p.amount_captured - p.amount_refunded;
    const refund = () => {
      const amount = amountInput(left, c);
      let why = 'requested_by_customer';
      act(`/dashboard/payments/${id}/refund`, 'Refund this payment', [labeled(`Amount in ${c}, up to ${cash(left, c)}`, amount), labeled('Reason', select([['requested_by_customer', 'Customer asked for it'], ['duplicate', 'Charged twice'], ['fraudulent', 'Looks like fraud']], why, (v) => (why = v))), h('p', { class: 'soft small' }, 'The money goes back to the card or account the customer paid with. This cannot be undone.')], 'Refund', () => ({ amount: readAmount(amount, left, c), reason: why }), again);
    };
    const capture = () => {
      const max = p.amount_capturable;
      const amount = amountInput(max, c);
      let final = true;
      const pick = (v, text) => h('label', {}, h('input', { type: 'radio', name: 'final', checked: final === v, onchange: () => (final = v) }), text);
      act(`/dashboard/payments/${id}/capture`, 'Capture this payment', [labeled(`Amount in ${c}, up to ${cash(max, c)}`, amount), p.can.capture_in_parts ? h('div', {}, h('span', { class: 'label' }, 'What about the rest?'), h('div', { class: 'options column' }, pick(true, 'Give the rest back to the customer'), pick(false, 'Keep it on hold, I will capture more later'))) : h('p', { class: 'soft small' }, 'This channel allows one capture. Anything left goes back to the customer.')], 'Capture', () => ({ amount: readAmount(amount, max, c), final }), again);
    };
    const cancel = () => act(`/dashboard/payments/${id}/void`, p.amount_captured ? 'Release the rest?' : 'Cancel this payment?', h('p', {}, p.amount_captured ? `${cash(p.amount_capturable, c)} is still on hold and goes back to the customer. The ${cash(p.amount_captured, c)} you captured stays yours.` : 'The hold on the customer’s money ends and nothing is collected.'), p.amount_captured ? 'Release the rest' : 'Cancel payment', () => ({}), again);
    const facts = [
      ['Amount', cash(p.amount, c)], p.amount_captured > 0 && ['Collected', cash(p.amount_captured, c)], p.amount_capturable > 0 && ['Still on hold', cash(p.amount_capturable, c)], p.amount_refunded > 0 && ['Refunded', cash(p.amount_refunded, c)],
      ['Channel', p.channel ? d.channelName(p.channel) : 'None yet'], cardText(p.card) && ['Card', cardText(p.card)], p.card?.issuer_country && ['Issued in', regions.of(p.card.issuer_country)], p.installments && ['Installments', `${p.installments} monthly payments`], p.country && ['Billing country', regions.of(p.country)], ['Description', p.description ?? 'None'], ['Our ID', h('code', { 'data-id': true }, p.id)], p.reference && ['Channel reference', h('code', { 'data-id': true }, p.reference)],
    ].filter(Boolean);
    let paid = false;
    const steps = p.timeline.map((e) => {
      const [title, text, cls] = step(e, p, paid);
      if (e.type === 'payment.authorized') paid = true;
      return h('li', { class: cls }, h('div', {}, h('strong', {}, title), text && h('p', {}, text)), h('time', { 'data-time': true }, new Date(e.at).toLocaleTimeString('en', { hour12: false })));
    });
    draw(
      h('button', { class: 'text back', onclick: () => payments().catch(oops) }, 'Back to payments'),
      h('div', { class: 'head tight' }, h('div', {}, h('h1', {}, cash(p.amount, c)), h('p', {}, payState(p))), h('div', { class: 'buttons' },
        may && p.status === 'authorized' && p.can.capture && h('button', { class: 'btn', onclick: capture }, 'Capture'),
        may && p.status === 'authorized' && (p.amount_captured ? p.can.release : p.can.void) && h('button', { class: 'btn plain', onclick: cancel }, p.amount_captured ? 'Release the rest' : 'Cancel payment'),
        may && left > 0 && p.can.refund && h('button', { class: 'btn plain', onclick: refund }, 'Refund'),
        !may && (p.status === 'authorized' || left > 0) && h('p', { class: 'soft small' }, 'Your account may not refund or capture.'))),
      h('div', { class: 'detail' },
        h('section', {}, h('h2', {}, 'What happened'), h('p', { class: 'soft' }, h('span', { 'data-time': true }, `Started ${when(p.created)}`)), h('ol', { class: 'timeline' }, steps)),
        h('aside', {}, h('h2', {}, 'Details'), h('dl', {}, facts.map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])),
          p.attempts.length > 1 && [h('h2', {}, 'Channels tried'), h('ol', { class: 'tries' }, p.attempts.map((a) => h('li', {}, h('span', {}, `${a.number}. ${d.channelName(a.channel)}`), badge(a.status), a.message && h('p', { class: 'soft small' }, a.message))))],
          p.attempts[0]?.rule && h('p', { class: 'soft small' }, p.attempts[0].rule === 'default' ? 'Routed by: all other payments' : `Routed by rule: ${p.attempts[0].rule}`),
          p.disputes.length > 0 && link('See the chargeback', () => go('chargebacks')))),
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
    const text = h('textarea', { rows: 6, maxlength: 20000, placeholder: 'Say in a few plain sentences why the payment was right. The bank reads this first.' });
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
      h('p', {}, `${cash(x.amount, x.currency)}. ${reason(x.reason)}.`, x.evidence_due_by && ` Answer by ${day(x.evidence_due_by)}.`),
      HELP[x.reason] && h('div', { class: 'help' }, h('strong', {}, 'What helps with this reason'), h('ul', {}, HELP[x.reason].map((t) => h('li', {}, t)))),
      labeled('Your side of the story', text), labeled('Documents, PDF up to 1 MB each', pick), list,
      h('div', { class: 'options column' }, mode(true, 'Submit to the bank now. You can do this once'), mode(false, 'Save at the channel and submit later')),
    ], 'Send', () => {
      if (!text.value.trim() && !files.length) throw new Error('Write something or add a document.');
      return { text: text.value.trim() || undefined, files: files.length ? files : undefined, submit };
    }, again);
  }
  const base64 = (file) => new Promise((done, fail) => {
    const r = new FileReader();
    r.onload = () => done(r.result.split(',')[1]);
    r.onerror = () => fail(new Error(`${file.name} cannot be read`));
    r.readAsDataURL(file);
  });

  async function chargebacks() {
    const { data, last_30_days: l } = await api('GET', '/dashboard/disputes');
    const again = () => chargebacks().catch(oops);
    const may = d.me().staff.money;
    const accept = (x) => act(`/dashboard/disputes/${x.id}/accept`, 'Give up this chargeback?', h('p', {}, `The customer keeps ${cash(x.amount, x.currency)} and you cannot answer any more.`), 'Accept the loss', () => ({}), again);
    const card = (x) => {
      const soon = x.evidence_due_by ? Math.ceil((x.evidence_due_by * 1000 - Date.now()) / 86400_000) : null;
      return h('li', { class: `case ${x.status}` },
        h('div', { class: 'row' }, h('h2', {}, cash(x.amount, x.currency)), badge(x.status)),
        h('p', {}, reason(x.reason), h('span', { class: 'soft' }, `, through ${d.channelName(x.processor)}`)),
        x.status === 'needs_response' && h('p', { class: soon !== null && soon <= 3 ? 'bad' : '' }, x.evidence_due_by ? [h('strong', { 'data-time': true }, soon > 0 ? `${count(soon, 'day')} left` : 'Deadline passed'), h('span', { 'data-time': true }, `, answer by ${day(x.evidence_due_by)}`)] : 'The channel gave no deadline. Answer as soon as you can.'),
        x.defence.length > 0 && h('ul', { class: 'defence' }, x.defence.map((e) => h('li', {}, h('strong', {}, e.type === 'dispute.accepted' ? 'Given up' : e.type === 'dispute.evidence_saved' ? 'Evidence saved' : 'Evidence submitted'), h('span', { class: 'soft' }, `${who(e.actor)}, `, h('span', { 'data-time': true }, when(e.created))), e.evidence && h('p', {}, evidenceText(e.evidence))))),
        h('div', { class: 'buttons' }, x.status === 'needs_response' && (may ? [x.can.answer && h('button', { class: 'btn', onclick: () => answer(x, again) }, 'Answer'), x.can.accept && h('button', { class: 'btn plain', onclick: () => accept(x) }, 'Give up'), !x.can.answer && h('p', { class: 'soft' }, `Answer this one at ${d.channelName(x.processor)}.`)] : h('p', { class: 'soft small' }, 'Your account may not answer chargebacks.')), link('See the payment', () => (go('payments', false), payment(x.payment).catch(oops)))));
    };
    const rate = l.payments ? (l.disputes / l.payments) * 100 : 0;
    draw(
      head('Chargebacks', 'A customer asked the bank for the money back. Answer in time with proof, or the money is gone.'),
      h('p', { class: 'ratio' }, h('strong', {}, l.payments ? `${rate.toFixed(2)}%` : 'No payments'), ` ${l.payments ? `of payments in the last 30 days became chargebacks (${l.disputes} of ${l.payments}). ` : 'in the last 30 days. '}`, h('span', { class: 'soft' }, 'Visa acts from 1.5% and 1,500 cases a month, counting fraud reports too. '), link('See the rule', () => go('policies'))),
      data.length ? h('ul', { class: 'cases' }, data.map(card)) : empty('No chargebacks', 'If a customer disputes a payment, it shows up here with the deadline and what to send.'),
    );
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
    const { data } = await api('GET', '/v1/settlements');
    const input = h('input', { type: 'file', accept: '.csv,.txt,.tsv,text/csv', hidden: true, onchange: () => input.files[0] && importFile(input.files[0]) });
    const drop = d.canEdit() && h('label', { class: 'dropfile', ondragover: (e) => (e.preventDefault(), drop.classList.add('over')), ondragleave: () => drop.classList.remove('over'), ondrop: (e) => (e.preventDefault(), drop.classList.remove('over'), e.dataTransfer.files[0] && importFile(e.dataTransfer.files[0])) }, input, h('strong', {}, 'Drop a settlement file here'), h('span', {}, 'or click to choose one. Files from Stripe, Adyen and PayPal are recognised; for others you name the columns.'));
    draw(
      head('Settlements', 'Import the file a channel sends with each payout. We compare it with your payments and show what does not match.'),
      drop,
      data.length
        ? table(['File', 'Channel', 'Paid out', { text: 'Fees', num: true }, 'Result', 'Covers'], data.map((s) => {
            const sums = netOf(s);
            return h('tr', { class: 'click', onclick: () => settlement(s.id).catch(oops) }, h('td', {}, link(s.name, null)), h('td', {}, d.channelName(s.channel)), h('td', {}, sums.map((x) => h('div', {}, cash(x.net, x.currency)))), h('td', { class: 'num' }, sums.map((x) => h('div', {}, x.rate === null ? '-' : `${x.rate.toFixed(2)}%`))), h('td', {}, s.different ? h('span', { class: 'badge bad' }, count(s.different, 'difference')) : h('span', { class: 'badge good' }, 'All match')), h('td', { class: 'soft', 'data-time': true }, s.first_date ? (day(s.first_date) === day(s.last_date) ? day(s.first_date) : `${day(s.first_date)} to ${day(s.last_date)}`) : 'No dates'));
          }))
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
    const s = await api('GET', `/v1/settlements/${id}`);
    const remove = () => openDialog('Remove this file?', h('p', {}, 'Its lines no longer count. You can import it again later. Payments are not touched.'), { submit: async () => (await api('DELETE', `/v1/settlements/${id}`), toast('File removed')), done: () => settlements().catch(oops) }).button('Remove file');
    draw(
      h('button', { class: 'text back', onclick: () => settlements().catch(oops) }, 'Back to settlements'),
      h('div', { class: 'head tight' }, h('div', {}, h('h1', {}, s.name), h('p', {}, `${d.channelName(s.channel)}, ${count(s.lines, 'line')}, ${count(s.matched, 'payment')} matched`)), d.canEdit() && h('button', { class: 'btn plain', onclick: remove }, 'Remove file')),
      h('section', {}, h('h2', {}, 'What the file says'), table(['', { text: 'Lines', num: true }, { text: 'Amount', num: true }, { text: 'Fees', num: true }, { text: 'Net', num: true }], s.totals.map((t) => h('tr', {}, h('td', {}, KIND[t.kind]), h('td', { class: 'num' }, t.lines), h('td', { class: 'num' }, cash(t.gross, t.currency)), h('td', { class: 'num' }, t.fee ? cash(t.fee, t.net_currency) : '-'), h('td', { class: 'num' }, cash(t.net, t.net_currency)))))),
      h('section', {}, h('h2', {}, s.different ? count(s.different, 'difference') : 'Everything matches'), s.different
        ? table(['What', 'Details', 'Payment'], s.differences.map((x) => h('tr', {}, h('td', {}, h('strong', {}, DIFF[x.kind][0])), h('td', {}, DIFF[x.kind][1](x)), h('td', {}, x.payment ? link('Open payment', () => (go('payments', false), payment(x.payment).catch(oops)), { 'aria-label': `Open payment ${x.payment}` }) : h('code', {}, x.reference ?? 'No reference')))))
        : h('p', { class: 'soft' }, 'Each payment in the file was paid out in full.')),
    );
  }

  // ---------------------------------------------------------------- policies

  let topic = '';
  async function policies() {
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

  return { overview, payments, chargebacks, settlements, policies };
}
