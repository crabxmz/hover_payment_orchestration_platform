// The merchant dashboard: routing rules, channel limits and results. No framework, no build step.
// Everything is put on the page as text, never as HTML, so names and metadata cannot inject code.

const app = document.getElementById('app');
const toastBox = document.getElementById('toast');

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.flat(9).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}
let toastTimer;
function toast(text) {
  toastBox.textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastBox.textContent = ''), 3500);
}

async function api(method, path, body) {
  let res;
  try {
    res = await fetch(path, { method, headers: { 'x-hover-dashboard': '1', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
  } catch {
    throw new Error('The server cannot be reached. Check your connection and try again');
  }
  const data = await res.json().catch(() => null);
  if (res.ok) return data;
  const e = Object.assign(new Error(data?.error?.message ?? `The server answered ${res.status}`), { code: data?.error?.code });
  if (e.code === 'signed_out') login('Your session has ended. Sign in again.');
  throw e;
}

// ------------------------------------------------------------------- state

let me, fields, countries, currencies, channels, saved, draft, tested;
let page = 'routing';
const copy = (v) => structuredClone(v);
const dirty = () => JSON.stringify(saved) !== JSON.stringify(draft);
const field = (id) => fields.find((f) => f.id === id);
const connected = () => channels.filter((c) => c.enabled);
const channelName = (id) => channels.find((c) => c.id === id)?.name ?? id;

const regions = new Intl.DisplayNames('en', { type: 'region' });
const money = new Intl.DisplayNames('en', { type: 'currency' });
const digits = (code) => currencies.find((c) => c.code === code)?.exponent ?? 2;
const toMajor = (n, code) => (n / 10 ** digits(code)).toFixed(digits(code));
const toMinor = (text, code) => Math.round(Number(text) * 10 ** digits(code));

const WORDS = { amex: 'American Express', jcb: 'JCB', unionpay: 'UnionPay', cartes_bancaires: 'Cartes Bancaires', rupay: 'RuPay', wechat_pay: 'WeChat Pay', paypal: 'PayPal', ideal: 'iDEAL', upi: 'UPI', eftpos: 'eftpos', mada: 'mada', customer: 'Customer-initiated (CIT)', merchant: 'Merchant-initiated (MIT)', not_performed: 'Not performed' };
const word = (v) => WORDS[v] ?? v.charAt(0).toUpperCase() + v.slice(1).replaceAll('_', ' ');
const show = (f, v) => (f?.type === 'country' ? regions.of(v) : f?.type === 'choice' || f?.id === 'payment_method_type' ? word(v) : v);
const either = (list) => (list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} or ${list.at(-1)}`);

/** A rule's conditions as [label, text], for reading. */
function sentences(when) {
  return Object.entries(when).flatMap(([id, want]) => {
    if (id === 'metadata') return Object.entries(want).map(([k, v]) => [`Metadata ${k}`, `is ${either(v)}`]);
    const f = field(id);
    if (Array.isArray(want)) return [[f.label, `is ${either(want.length > 8 ? [...want.slice(0, 6).map((v) => show(f, v)), `${want.length - 6} more`] : want.map((v) => show(f, v)))}`]];
    const say = (n) => (id === 'amount' ? `${toMajor(n, when.currency[0])} ${when.currency[0]}` : n);
    return [[f.label, [want.gte !== undefined && `is ${say(want.gte)} or more`, want.lt !== undefined && `${want.gte === undefined ? 'is ' : ''}below ${say(want.lt)}`].filter(Boolean).join(' and ')]];
  });
}

// ------------------------------------------------------------------ inputs

const labeled = (text, input, cls) => h('label', { class: cls }, h('span', {}, text), input);
const select = (options, value, onchange, props = {}) => h('select', { ...props, onchange: (e) => onchange(e.target.value) }, options.map(([v, text]) => h('option', { value: v, selected: v === value }, text)));
const switcher = (text, on, set) => h('label', { class: 'switch' }, h('input', { type: 'checkbox', role: 'switch', checked: on, onchange: (e) => set(e.target.checked, e.target) }), h('span', {}, text));

const EEA = 'AT BE BG CY CZ DE DK EE ES FI FR GR HR HU IE IS IT LI LT LU LV MT NL NO PL PT RO SE SI SK'.split(' ');
let lists = 0;
/** Several values: chips to remove, and a box to add more. `known` is [value, text] pairs. */
function manyInput(list, { known, free, label, extra }) {
  const id = `known-${++lists}`;
  const chips = h('div', { class: 'chips' });
  const input = h('input', { list: known.length ? id : undefined, 'aria-label': label, placeholder: known.length ? 'Type to search, then Enter' : 'Type a value, then Enter', autocomplete: 'off' });
  const text = (v) => known.find((k) => k[0] === v)?.[1] ?? v;
  const draw = () => chips.replaceChildren(...list.map((v, i) => h('button', { type: 'button', 'aria-label': `Remove ${text(v)}`, onclick: () => (list.splice(i, 1), draw(), input.focus()) }, text(v))));
  const add = (last) => {
    const typed = input.value.trim();
    if (!typed) return true;
    const low = typed.toLowerCase();
    const hit = known.find(([v, t]) => v.toLowerCase() === low || t.toLowerCase() === low) ?? (last ? known.filter(([v, t]) => `${t} ${v}`.toLowerCase().includes(low)).find((_, i, all) => all.length === 1) : undefined);
    if (!hit && !free) {
      if (last) input.setCustomValidity(`"${typed}" is not in the list`), input.reportValidity();
      return false;
    }
    const v = hit?.[0] ?? typed;
    if (!list.includes(v)) list.push(v);
    input.value = '';
    draw();
    return true;
  };
  input.addEventListener('input', (e) => (input.setCustomValidity(''), !(e.inputType ?? '').startsWith('insertText') && !free && !(e.inputType ?? '').startsWith('delete') && add(false)));
  input.addEventListener('keydown', (e) => e.key === 'Enter' && (e.preventDefault(), add(true)));
  input.addEventListener('blur', () => add(true));
  draw();
  const el = h('div', {}, chips, input, known.length > 0 && h('datalist', { id }, known.map(([v, t]) => h('option', { value: t === v ? v : t }))), extra && h('button', { type: 'button', class: 'text small', onclick: () => (extra.values.forEach((v) => list.includes(v) || list.push(v)), draw()) }, extra.text));
  return el;
}
const countryList = () => countries.map((c) => [c, regions.of(c)]).sort((a, b) => a[1].localeCompare(b[1]));
const currencyList = (only) => currencies.filter((c) => !only || only.includes(c.code)).map((c) => [c.code, `${c.code}, ${money.of(c.code)}`]);
const countryInput = (list, label) => manyInput(list, { known: countryList(), label, extra: { text: 'Add all EU and EEA countries', values: EEA } });

/** Channels in the order they are tried. */
function routeInput(route) {
  const box = h('div');
  const draw = () => {
    const move = (i, by) => () => {
      const [c] = route.splice(i, 1);
      route.splice(i + by, 0, c);
      draw();
    };
    const left = connected().filter((c) => !route.includes(c.id));
    box.replaceChildren(
      h('ol', {}, route.map((id, i) => h('li', {}, h('span', {}, `${i + 1}. ${channelName(id)}`),
        h('button', { type: 'button', class: 'icon', 'aria-label': `Move ${channelName(id)} up`, disabled: !i, onclick: move(i, -1) }, '↑'),
        h('button', { type: 'button', class: 'icon', 'aria-label': `Move ${channelName(id)} down`, disabled: i === route.length - 1, onclick: move(i, 1) }, '↓'),
        h('button', { type: 'button', class: 'icon', 'aria-label': `Remove ${channelName(id)}`, onclick: () => (route.splice(i, 1), draw()) }, '×')))),
      left.length ? select([['', route.length ? 'Add a fallback channel' : 'Choose a channel'], ...left.map((c) => [c.id, c.name])], '', (v) => v && (route.push(v), draw()), { 'aria-label': 'Add a channel' }) : '',
    );
  };
  draw();
  return box;
}

function openDialog(title, content, { done, submit, remove }) {
  const error = h('p', { class: 'bad', role: 'alert', hidden: true });
  const form = h('form', { novalidate: true, onsubmit: async (e) => {
    e.preventDefault();
    if (document.activeElement?.tagName === 'INPUT') document.activeElement.blur(); // takes over a value still being typed
    if (form.querySelector(':invalid')) return form.reportValidity();
    try {
      await submit();
      d.close();
      done?.();
    } catch (x) {
      error.textContent = x.message;
      error.hidden = false;
      error.scrollIntoView({ block: 'nearest' });
    }
  } }, h('h2', {}, title), content, error, h('footer', {},
    remove && h('button', { type: 'button', class: 'text', onclick: () => (d.close(), remove()) }, 'Delete rule'),
    h('button', { type: 'button', class: 'btn plain', onclick: () => d.close() }, 'Cancel'),
    h('button', { class: 'btn' }, 'Done')));
  const d = h('dialog', { 'aria-label': title, onclose: () => d.remove() }, form);
  document.body.append(d);
  d.showModal();
  return { button: (text) => (form.querySelector('footer .btn:not(.plain)').textContent = text) };
}

// ----------------------------------------------------------- the rule editor

function editRule(index) {
  const old = index === undefined ? undefined : draft.rules[index];
  const rule = copy(old ?? { name: '', when: {}, route: [], strategy: 'order' });
  // While editing, conditions are a list, so that a half-filled one has a place.
  const conds = Object.entries(rule.when).flatMap(([id, v]) => (id === 'metadata' ? Object.entries(v).map(([key, values]) => ({ id: 'metadata', key, values })) : Array.isArray(v) ? { id, values: v } : { id, from: v.gte, to: v.lt }));
  const inCurrency = rule.when.currency?.[0];
  for (const c of conds) if (c.id === 'amount') for (const k of ['from', 'to']) if (c[k] !== undefined) c[k] = toMajor(c[k], inCurrency);
  const branches = rule.split ?? [{ route: rule.route, weight: 100 }];
  let split = Boolean(rule.split);

  const name = h('input', { value: rule.name, maxlength: 100, required: true, placeholder: 'For example: Brazilian cards' });
  const condBox = h('div');
  const routeBox = h('div', { class: 'routes' });
  const strategy = select([['order', 'In the order written'], ['smart', 'Best expected result first']], rule.strategy, (v) => (rule.strategy = v));

  const groups = [...new Set(fields.map((f) => f.group))];
  const fieldPicker = (c, i) => h('select', { 'aria-label': 'Field', onchange: (e) => ((conds[i] = { id: e.target.value, values: [] }), drawConds()) },
    groups.map((g) => h('optgroup', { label: g }, fields.filter((f) => f.group === g).map((f) => h('option', { value: f.id, selected: f.id === c.id, disabled: f.id !== c.id && conds.some((x) => x.id === f.id) }, f.label)), g === groups.at(-1) && h('option', { value: 'metadata', selected: c.id === 'metadata' }, 'Metadata'))));
  function valueInput(c) {
    const f = field(c.id);
    if (c.id === 'metadata') return h('div', {}, h('input', { value: c.key ?? '', 'aria-label': 'Metadata key', placeholder: 'Key, for example: tier', oninput: (e) => (c.key = e.target.value.trim()) }), h('div', { class: 'small soft' }, 'is any of'), manyInput(c.values, { known: [], free: true, label: 'Metadata values' }));
    if (f.type === 'country') return countryInput(c.values, f.label);
    if (f.type === 'currency') return manyInput(c.values, { known: currencyList(), label: f.label });
    if (f.type === 'text') return manyInput(c.values, { known: (f.values ?? []).map((v) => [v, word(v)]), free: true, label: f.label });
    if (f.type === 'choice') return h('div', { class: 'picks' }, f.values.map((v) => h('label', {}, h('input', { type: 'checkbox', checked: c.values.includes(v), onchange: (e) => (c.values = e.target.checked ? [...c.values, v] : c.values.filter((x) => x !== v)) }), word(v))));
    const box = (k, text) => labeled(text, h('input', { type: 'number', min: 0, step: 'any', value: c[k] ?? '', oninput: (e) => (c[k] = e.target.value === '' ? undefined : e.target.value) }));
    return h('div', {}, h('div', { class: 'pair' }, box('from', 'From'), box('to', 'Below')), h('p', { class: 'small soft' }, c.id === 'amount' ? 'In the currency of this rule, for example 100.00. Add a condition with exactly one currency.' : 'From 0 to 100, as your fraud tool sends it.'));
  }
  function drawConds() {
    condBox.replaceChildren(
      ...conds.map((c, i) => h('div', { class: 'cond' }, fieldPicker(c, i), h('div', {}, valueInput(c), field(c.id)?.sent && h('p', { class: 'small soft' }, 'Matches only if your server sends this with the payment.')), h('button', { type: 'button', class: 'icon', 'aria-label': 'Remove condition', onclick: () => (conds.splice(i, 1), drawConds()) }, '×'))),
      h('button', { type: 'button', class: 'text', onclick: () => {
        conds.push({ id: ['currency', 'country', 'card_network', 'card_funding'].find((id) => !conds.some((c) => c.id === id)) ?? 'metadata', values: [] });
        drawConds();
        condBox.querySelector('.cond:last-of-type select')?.focus();
      } }, conds.length ? 'Add another condition' : 'Add a condition'),
      conds.length ? '' : h('p', { class: 'small soft' }, 'Without conditions, this rule takes every payment that reaches it.'),
    );
  }
  function drawRoutes() {
    const sum = branches.reduce((n, b) => n + (Number(b.weight) || 0), 0);
    routeBox.replaceChildren(
      ...(split ? branches : branches.slice(0, 1)).map((b, i) => h('div', { class: 'branch' },
        split && h('header', {}, h('input', { type: 'number', min: 1, max: 10000, step: 1, required: true, value: b.weight, 'aria-label': `Share of route ${i + 1}`, oninput: (e) => (b.weight = Number(e.target.value)), onchange: drawRoutes }), h('span', { class: 'soft' }, sum === 100 ? 'percent of payments' : `parts of ${sum}`),
          branches.length > 2 && h('button', { type: 'button', class: 'text small', onclick: () => (branches.splice(i, 1), drawRoutes()) }, 'Remove')),
        routeInput(b.route))),
      split ? h('button', { type: 'button', class: 'text', onclick: () => (branches.push({ route: [], weight: 10 }), drawRoutes()) }, 'Add another route') : '',
    );
  }
  const kind = (value, text) => h('label', {}, h('input', { type: 'radio', name: 'kind', checked: split === value, onchange: () => {
    split = value;
    if (split && branches.length < 2) (branches[0].weight = 50), branches.push({ route: [], weight: 50 });
    drawRoutes();
  } }), text);
  drawConds();
  drawRoutes();

  openDialog(old ? 'Edit rule' : 'New rule', [
    labeled('Name', name),
    h('div', {}, h('h2', {}, 'When all of these are true'), condBox),
    h('div', {}, h('h2', {}, 'Send the payment to'), h('div', { class: 'options' }, kind(false, 'One route'), kind(true, 'Split between routes')), h('br'), routeBox),
    labeled('Try the channels', strategy),
  ], {
    remove: old && (() => {
      draft.rules.splice(index, 1);
      drawRouting();
      toast('Rule deleted. Save to apply');
    }),
    done: drawRouting,
    submit: () => {
      const next = { name: name.value.trim(), when: {}, strategy: rule.strategy };
      if (!next.name) throw new Error('Give the rule a name.');
      if (next.name === 'default' || draft.rules.some((r, i) => i !== index && r.name === next.name)) throw new Error(`Another rule is already called "${next.name}". Choose a different name.`);
      if (old?.active === false) next.active = false;
      for (const c of conds) {
        const label = field(c.id)?.label ?? 'Metadata';
        if (c.id === 'metadata') {
          if (!c.key || !c.values.length) throw new Error('Metadata needs a key and at least one value.');
          (next.when.metadata ??= {})[c.key] = c.values;
        } else if (c.values && !['money', 'number'].includes(field(c.id).type)) {
          if (!c.values.length) throw new Error(`${label} has no value yet. Choose one, or remove the condition.`);
          next.when[c.id] = c.values;
        } else {
          const code = conds.find((x) => x.id === 'currency')?.values;
          if (c.from === undefined && c.to === undefined) throw new Error(`${label} needs a "From" or a "Below" value.`);
          if (c.id === 'amount' && code?.length !== 1) throw new Error('An amount needs a condition with exactly one currency, because 100 means something different in each.');
          const n = (v) => (c.id === 'amount' ? toMinor(v, code[0]) : Number(v));
          next.when[c.id] = { ...(c.from !== undefined ? { gte: n(c.from) } : {}), ...(c.to !== undefined ? { lt: n(c.to) } : {}) };
          if (next.when[c.id].gte >= next.when[c.id].lt) throw new Error(`${label}: "From" must be less than "Below".`);
        }
      }
      if ((split ? branches : branches.slice(0, 1)).some((b) => !b.route.length)) throw new Error('Choose at least one channel for every route.');
      if (split) next.split = branches;
      else next.route = branches[0].route;
      if (saved.version === 'initial') draft.checkout = 'best'; // the first rule should count at checkout too
      if (old) draft.rules[index] = next;
      else draft.rules.push(next);
    },
  });
}

function editDefault() {
  const route = [...(draft.default.route ?? [])];
  let all = !draft.default.route;
  let strategy = draft.default.strategy;
  const box = h('div', { class: 'branch', hidden: all }, routeInput(route));
  const kind = (value, text) => h('label', {}, h('input', { type: 'radio', name: 'kind', checked: all === value, onchange: () => ((all = value), (box.hidden = all)) }), text);
  openDialog('All other payments', [
    h('div', { class: 'options' }, kind(true, 'Every channel that can take the payment'), kind(false, 'Only these channels')), box,
    labeled('Try the channels', select([['smart', 'Best expected result first'], ['order', 'In the order written']], strategy, (v) => (strategy = v))),
  ], { done: drawRouting, submit: () => {
    if (!all && !route.length) throw new Error('Choose at least one channel.');
    draft.default = { ...(all ? {} : { route }), strategy };
  } });
}

// ------------------------------------------------------------- routing page

const pathOf = (route) => route.flatMap((id, i) => [i > 0 && h('span', { class: 'then' }, 'then'), h('span', { class: `chan${connected().some((c) => c.id === id && c.settings.active) ? '' : ' gone'}`, title: connected().some((c) => c.id === id && c.settings.active) ? undefined : 'Off: payments skip it' }, channelName(id))]);
const smart = (s) => s === 'smart' && h('span', { class: 'then' }, 'best expected result first');

let testForm; // survives redraws, so that what was typed stays
function drawRouting() {
  if (page !== 'routing') return;
  const focus = document.activeElement?.dataset?.key;
  const missed = new Map((tested?.passed ?? []).map((p) => [p.rule, p]));
  const move = (i, by) => () => {
    const [r] = draft.rules.splice(i, 1);
    draft.rules.splice(i + by, 0, r);
    changed();
  };
  const changed = () => ((tested = undefined), drawRouting(), testForm.again());
  const rule = (r, i) => {
    const miss = missed.get(r.name);
    const parts = sentences(r.when);
    const total = r.split?.reduce((n, s) => n + s.weight, 0);
    return h('li', { class: `stop${r.active === false ? ' off' : ''}${tested?.rule === r.name ? ' hit' : ''}` }, h('div', { class: 'body' },
      h('div', { class: 'row' }, h('h2', {}, r.name), h('div', { class: 'tools' },
        switcher(r.active === false ? 'Off' : 'On', r.active !== false, (on) => (on ? delete r.active : (r.active = false), changed())),
        h('button', { class: 'icon', 'data-key': `up${r.name}`, 'aria-label': `Move ${r.name} up`, disabled: !i, onclick: move(i, -1) }, '↑'),
        h('button', { class: 'icon', 'data-key': `down${r.name}`, 'aria-label': `Move ${r.name} down`, disabled: i === draft.rules.length - 1, onclick: move(i, 1) }, '↓'),
        h('button', { class: 'text', 'aria-label': `Edit ${r.name}`, onclick: () => editRule(i) }, 'Edit'))),
      h('p', { class: 'when' }, parts.length ? parts.flatMap(([label, text], k) => [k ? ', and ' : 'If ', h('b', {}, label.replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase())), ` ${text}`]) : 'Every payment that gets this far'),
      r.split ? r.split.map((s) => h('div', { class: 'path' }, h('span', { class: 'share' }, `${Math.round((s.weight / total) * 1000) / 10}%`), pathOf(s.route), smart(r.strategy))) : h('div', { class: 'path' }, pathOf(r.route), smart(r.strategy)),
      miss && r.active !== false && h('p', { class: 'missed' }, missText(miss, r))));
  };
  const listAll = draft.rules.map(rule);
  app.replaceChildren(header(), h('main', { class: 'in' },
    h('div', { class: 'head' }, h('div', {}, h('h1', {}, 'Routing'), h('p', {}, 'A payment goes down the line and leaves it at the first rule that fits. If a channel fails, the next one on the route is tried.')), h('button', { class: 'btn', onclick: () => editRule() }, 'New rule')),
    h('div', { class: 'desk' },
      h('div', {},
        h('ol', { class: 'track' },
          h('li', { class: 'stop start' }, h('p', { class: 'soft' }, draft.rules.length ? 'New payment' : 'New payment. You have no rules yet, so all of them go to the last stop.')),
          listAll,
          h('li', { class: `stop${tested?.rule === 'default' ? ' hit' : ''}` }, h('div', { class: 'body' }, h('div', { class: 'row' }, h('h2', {}, 'All other payments'), h('button', { class: 'text', 'aria-label': 'Edit all other payments', onclick: editDefault }, 'Edit')),
            h('div', { class: 'path' }, draft.default.route ? pathOf(draft.default.route) : h('span', {}, 'Every channel that can take the payment'), smart(draft.default.strategy))))),
        settings()),
      testForm.el)), saveBar());
  if (focus) document.querySelector(`[data-key="${CSS.escape(focus)}"]`)?.focus();
}
function missText(m, r) {
  const f = field(m.field);
  const label = f?.label ?? `Metadata ${m.field.slice(9)}`;
  if (m.value === null) return `Passed by: ${label} is not known`;
  const value = m.field === 'amount' ? `${toMajor(m.value, r.when.currency[0])} ${r.when.currency[0]}` : f && !f.id.startsWith('item_') ? show(f, String(m.value)) : m.value;
  return `Passed by: ${label} is ${value}`;
}

function settings() {
  const set = (k) => (e) => ((draft[k] = Number(e.target.value)), drawSave());
  const fee = (c) => {
    const cost = draft.costs[c.id];
    const [code, fixed] = Object.entries(cost?.fixed ?? {})[0] ?? ['USD', undefined];
    const more = Object.keys(cost?.fixed ?? {}).length > 1;
    const percent = h('input', { type: 'number', min: 0, max: 100, step: 'any', value: cost?.percent ?? '', 'aria-label': `${c.name} percent`, oninput: write });
    const amount = h('input', { type: 'number', min: 0, step: 'any', value: fixed === undefined ? '' : toMajor(fixed, code), 'aria-label': `${c.name} fixed fee`, oninput: write });
    const cur = h('select', { 'aria-label': `${c.name} fee currency`, onchange: write }, currencies.map((x) => h('option', { selected: x.code === code }, x.code)));
    function write() {
      if (percent.value === '' && amount.value === '') delete draft.costs[c.id];
      else {
        const kept = { ...draft.costs[c.id]?.fixed };
        delete kept[row.code];
        row.code = cur.value;
        if (amount.value !== '') kept[cur.value] = toMinor(amount.value, cur.value);
        draft.costs[c.id] = { percent: Number(percent.value) || 0, fixed: kept };
      }
      drawSave();
    }
    const row = h('tr', {}, h('td', {}, c.name, more && h('span', { class: 'soft small' }, ` and fees in ${Object.keys(cost.fixed).length - 1} more currencies`)), h('td', {}, percent), h('td', {}, amount), h('td', {}, cur));
    row.code = code;
    return row;
  };
  return h('section', { class: 'settings' },
    h('div', {}, h('h2', {}, 'Fallback and checkout'), h('div', { class: 'grid' },
      h('div', {}, labeled('Channels to try per payment', h('input', { type: 'number', min: 1, max: 10, step: 1, value: draft.max_attempts, oninput: set('max_attempts') })), h('small', {}, 'After this many failures the payment is declined.')),
      h('div', {}, labeled('Payments used to compare channels, in percent', h('input', { type: 'number', min: 0, max: 50, value: draft.explore, oninput: set('explore') })), h('small', {}, 'With “best expected result first”, this share goes to another channel so its numbers stay current.')),
      h('div', {}, labeled('Customers see at checkout', select([['best', 'One card option, chosen by routing'], ['all', 'Every channel']], draft.checkout, (v) => ((draft.checkout = v), drawRouting()))), h('small', {}, draft.checkout === 'best' ? 'Your rules pick the card processor. Wallets and PayPal are shown next to it.' : 'The customer picks, so your rules do not apply at checkout, only to payments your server sends.')))),
    h('div', {}, h('h2', {}, 'What each channel charges you'), h('p', { class: 'soft' }, 'Used by “best expected result first” to weigh approval rates against cost.'),
      h('div', { class: 'scroll' }, h('table', { class: 'fees' }, h('thead', {}, h('tr', {}, ['Channel', 'Percent', 'Fixed fee', 'Currency'].map((t) => h('th', {}, t)))), h('tbody', {}, connected().map(fee))))));
}

function saveBar() {
  return h('div', { class: 'save', id: 'save', hidden: !dirty(), role: 'region', 'aria-label': 'Unsaved changes' }, h('div', { class: 'in' }, h('p', {}, me.livemode ? 'Unsaved changes. Saving applies them to live payments at once.' : 'Unsaved changes'),
    h('button', { class: 'text', onclick: () => ((draft = copy(saved)), (tested = undefined), drawRouting()) }, 'Discard'),
    h('button', { class: 'btn', onclick: async (e) => {
      e.target.disabled = true;
      try {
        saved = await api('PUT', '/v1/routing', draft);
        draft = copy(saved);
        drawRouting();
        toast('Routing saved');
      } catch (x) {
        e.target.disabled = false;
        const p = document.querySelector('#save p');
        if (p) (p.textContent = x.message), (p.className = 'bad');
      }
    } }, 'Save routing')));
}
const drawSave = () => (document.getElementById('save').hidden = !dirty());

/** Try a payment against the rules on screen, saved or not. */
function makeTester() {
  const v = { amount: '100.00', currency: 'USD', country: 'US' };
  const out = h('div', { 'aria-live': 'polite' });
  const text = (k, label, props = {}, cls) => labeled(label, h('input', { value: v[k] ?? '', ...props, oninput: (e) => (v[k] = e.target.value) }), cls);
  const pick = (k, label, options, cls) => labeled(label, select(options, v[k] ?? '', (x) => (v[k] = x)), cls);
  const choice = (id) => pick(id, field(id).label, [['', field(id).sent ? 'Not known' : 'Automatic'], ...field(id).values.map((x) => [x, word(x)])].filter(([x]) => x !== 'automatic'));
  let ran = false;
  async function run() {
    const amount = toMinor(v.amount, v.currency);
    const data = {};
    for (const f of fields) if (f.sent && v[f.id] && !f.id.startsWith('item_')) data[f.id] = f.type === 'number' ? Number(v[f.id]) : v[f.id];
    const item = Object.fromEntries(['id', 'sku', 'category'].filter((k) => v[`item_${k}`]).map((k) => [k, v[`item_${k}`]]));
    if (Object.keys(item).length) data.line_items = [item];
    try {
      tested = await api('POST', '/v1/routing/simulate', { amount, currency: v.currency, country: v.country || undefined, capture_method: v.capture_method || undefined, metadata: v.key ? { [v.key]: v.val ?? '' } : undefined, routing_data: data, routing: draft });
      ran = true;
      const splitRule = draft.rules.find((r) => r.name === tested.rule)?.split;
      out.replaceChildren(h('div', { class: 'result' },
        h('h2', {}, tested.options.length ? `Goes to ${channelName(tested.options[0].channel)}` : 'No channel can take this payment'),
        h('p', { class: 'soft' }, tested.rule === 'default' ? 'No rule fits, so it reaches the last stop.' : `Rule: ${tested.rule}`, splitRule && '. The split chose this route for this test; another test may land on the other one.'),
        h('ol', {}, tested.options.slice(0, tested.max_attempts).map((o, i) => h('li', {}, h('span', {}, `${i + 1}. ${channelName(o.channel)}`), h('span', { class: 'soft small' }, [o.approval_rate !== undefined && `${Math.round(o.approval_rate * 1000) / 10}% expected approval`, o.demoted === 'unhealthy' && 'having trouble', o.explored && 'first this time, to compare'].filter(Boolean).join(', ')))),
          tested.skipped.map((s) => h('li', { class: 'soft' }, h('span', {}, channelName(s.channel)), h('span', { class: 'small' }, `Skipped: ${s.reason}`))))));
      drawRouting();
    } catch (x) {
      tested = undefined;
      out.replaceChildren(h('p', { class: 'result bad' }, x.message));
    }
  }
  const all = countryList();
  const place = (k, label) => pick(k, label, [['', 'Not known'], ...all]);
  const el = h('aside', { class: 'tester', 'aria-label': 'Test a payment' }, h('h2', {}, 'Test a payment'), h('p', { class: 'soft small' }, 'Shows where it would go with the rules on this page, saved or not. Nothing is charged.'),
    h('form', { onsubmit: (e) => (e.preventDefault(), run()) },
      text('amount', 'Amount', { type: 'number', min: 0.01, step: 'any', required: true }), pick('currency', 'Currency', currencies.map((c) => [c.code, c.code])),
      h('div', { class: 'wide' }, place('country', 'Billing country')),
      h('details', { class: 'wide' }, h('summary', {}, 'Card'), h('div', { class: 'grid' }, choice('card_network'), choice('card_funding'), choice('card_category'), place('issuer_country', 'Issuer country'))),
      h('details', { class: 'wide' }, h('summary', {}, 'Payment method and shipping'), h('div', { class: 'grid' }, pick('payment_method_type', 'Payment method', [['', 'Not known'], ...field('payment_method_type').values.map((x) => [x, word(x)])]), choice('initiator'), choice('capture_method'), place('shipping_country', 'Shipping country'))),
      h('details', { class: 'wide' }, h('summary', {}, 'Items, risk and metadata'), h('div', { class: 'grid' }, text('item_category', 'Item category'), text('item_sku', 'Item SKU'), text('item_id', 'Item ID'), text('risk_score', 'Risk score', { type: 'number', min: 0, max: 100, step: 'any' }), choice('three_ds_status'), h('span'), text('key', 'Metadata key'), text('val', 'Metadata value'))),
      h('button', { class: 'btn wide' }, 'Test payment')), out);
  return { el, again: () => ran && run() };
}

// ------------------------------------------------------------ channels page

function drawChannels() {
  if (page !== 'channels') return;
  const names = (list, f) => (list.length > 6 ? `${list.length} selected: ${list.slice(0, 4).map(f).join(', ')} and more` : list.map(f).join(', '));
  const put = async (c, change) => {
    const { active, currencies, countries } = await api('PUT', `/v1/channels/${c.id}`, change);
    c.settings = { active, currencies, countries };
    tested = undefined;
    toast(`${c.name} saved`);
  };
  const edit = (c) => {
    const cur = [...(c.settings.currencies ?? [])];
    const cou = [...(c.settings.countries ?? [])];
    const part = (title, list, all, input) => {
      const box = h('div', { hidden: !list.length }, input);
      let any = !list.length;
      const radio = (value, text) => h('label', {}, h('input', { type: 'radio', name: title, checked: any === value, onchange: () => ((any = value), (box.hidden = any)) }), text);
      return { el: h('div', {}, h('h2', {}, title), h('div', { class: 'options' }, radio(true, all), radio(false, 'Only these')), h('br'), box), get: () => {
        if (!any && !list.length) throw new Error(`${title}: choose at least one, or allow all.`);
        return any ? null : list;
      } };
    };
    const a = part('Currencies', cur, c.currencies ? `All ${c.currencies.length} it takes` : 'All it takes', manyInput(cur, { known: currencyList(c.currencies), label: 'Currencies' }));
    const b = part('Billing countries', cou, 'All', countryInput(cou, 'Billing countries'));
    openDialog(c.name, [a.el, b.el, h('p', { class: 'soft small' }, 'With a country list, payments that name no billing country skip this channel.')], { done: drawChannels, submit: () => put(c, { currencies: a.get(), countries: b.get() }) }).button('Save channel');
  };
  const off = channels.filter((c) => !c.enabled);
  app.replaceChildren(header(), h('main', { class: 'in' },
    h('div', { class: 'head' }, h('div', {}, h('h1', {}, 'Channels'), h('p', {}, 'Choose where each channel may be used. These limits come before every routing rule and apply at once. Refunds and payments already made are not affected.'))),
    h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, ['Channel', 'New payments', 'Currencies', 'Billing countries', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, connected().map((c) => h('tr', {},
        h('td', {}, h('strong', {}, c.name), c.processor !== c.id && h('div', { class: 'soft small' }, `Charged by ${channelName(c.processor)}; its limits apply too`)),
        h('td', {}, switcher(c.settings.active ? 'On' : 'Off', c.settings.active, async (on, input) => {
          input.disabled = true;
          try {
            await put(c, { active: on });
          } catch (x) {
            toast(x.message);
          }
          drawChannels();
        })),
        h('td', {}, c.settings.currencies ? names(c.settings.currencies, (x) => x) : h('span', { class: 'soft' }, c.currencies ? `All ${c.currencies.length} it takes` : 'All it takes')),
        h('td', {}, c.settings.countries ? names(c.settings.countries, (x) => regions.of(x)) : h('span', { class: 'soft' }, 'All')),
        h('td', {}, h('button', { class: 'text', 'aria-label': `Edit ${c.name}`, onclick: () => edit(c) }, 'Edit'))))))),
    off.length > 0 && h('div', { class: 'head' }, h('div', {}, h('h2', {}, 'Not connected'), h('p', {}, `${off.map((c) => c.name).join(', ')}. To connect one, add its keys to the server settings and restart.`)))), saveNote());
}
/** Leaving the routing page keeps the draft; say so. */
const saveNote = () => !dirty() ? '' : h('div', { class: 'save' }, h('div', { class: 'in' }, h('p', {}, 'You have unsaved routing changes.'), h('button', { class: 'btn', onclick: () => go('routing') }, 'Go to routing')));

// ------------------------------------------------------------- results page

let days = '30';
async function drawResults() {
  const { data } = await api('GET', `/v1/routing/stats?days=${days}`);
  if (page !== 'results') return;
  const add = (rows) => rows.reduce((t, r) => ({ approved: t.approved + r.approved, declined: t.declined + r.declined, failed: t.failed + r.error + r.rejected }), { approved: 0, declined: 0, failed: 0 });
  const rate = (t) => (t.approved + t.declined ? `${((t.approved / (t.approved + t.declined)) * 100).toFixed(1)}%` : 'No data');
  const line = (cls, name, t, state) => h('tr', { class: cls }, h('td', {}, name), h('td', { class: 'num' }, rate(t)), h('td', { class: 'num' }, t.approved), h('td', { class: 'num' }, t.declined), h('td', { class: 'num' }, t.failed), h('td', {}, state));
  const ids = [...new Set(data.map((r) => r.channel))];
  app.replaceChildren(header(), h('main', { class: 'in' },
    h('div', { class: 'head' }, h('div', {}, h('h1', {}, 'Results'), h('p', {}, 'How each channel did with the payments sent to it. Failed means the channel had trouble or refused the request, not that the bank declined.')), labeled('Period', select([['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days'], ['365', 'Last year']], days, (v) => ((days = v), drawResults().catch((x) => toast(x.message)))))),
    ids.length ? h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Channel'), ['Approval rate', 'Approved', 'Declined', 'Failed'].map((t) => h('th', { class: 'num' }, t)), h('th', {}, 'Now'))), h('tbody', {}, ids.flatMap((id) => {
      const rows = data.filter((r) => r.channel === id);
      return [line('total', channelName(id), add(rows), rows[0].healthy ? 'Working' : h('span', { class: 'bad' }, 'Having trouble, tried last')), ...rows.map((r) => line('part', `${r.currency}, ${r.country ? regions.of(r.country) : 'country not known'}`, add([r]), ''))];
    })))) : h('p', { class: 'soft' }, 'No payments in this period yet. Results appear here after the first one.')), saveNote());
}

// ------------------------------------------------------------------- frame

const logo = () => {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 30 30', fill: 'none', stroke: 'currentColor', 'stroke-width': 4, 'aria-hidden': 'true' })) svg.setAttribute(k, v);
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M2 15h8c6 0 5-9 11-9h7M10 15c6 0 5 9 11 9h7');
  svg.append(path);
  return h('div', { class: 'logo' }, svg, 'Hover');
};
function header() {
  return h('header', { class: 'top' }, h('div', { class: 'in' }, logo(),
    h('nav', { 'aria-label': 'Main' }, [['routing', 'Routing'], ['channels', 'Channels'], ['results', 'Results']].map(([id, text]) => h('button', { 'aria-current': page === id && 'page', onclick: () => go(id) }, text))),
    h('span', {}, me.merchant), h('span', { class: `mode${me.livemode ? ' live' : ''}` }, me.livemode ? 'Live mode' : 'Test mode'),
    h('button', { class: 'text', onclick: async () => {
      if (dirty() && !confirm('Sign out and lose your unsaved routing changes?')) return;
      await api('POST', '/dashboard/logout').catch(() => {});
      login();
    } }, 'Sign out')));
}
async function go(id) {
  page = id;
  history.replaceState(null, '', `#${id}`);
  try {
    if (id === 'routing') drawRouting();
    else if (id === 'channels') drawChannels();
    else await drawResults();
  } catch (x) {
    toast(x.message);
  }
}

function login(note) {
  me = saved = draft = tested = undefined;
  document.querySelectorAll('dialog').forEach((d) => d.close());
  const error = h('p', { class: 'bad', role: 'alert' }, note ?? '');
  const password = h('input', { type: 'password', name: 'password', autocomplete: 'current-password', required: true });
  const button = h('button', { class: 'btn' }, 'Sign in');
  app.replaceChildren(h('main', { class: 'login' }, logo(), h('form', { onsubmit: async (e) => {
    e.preventDefault();
    button.disabled = true;
    try {
      me = await api('POST', '/dashboard/login', { password: password.value });
      await load();
    } catch (x) {
      error.textContent = x.message;
      button.disabled = false;
      password.select();
    }
  } }, h('h1', {}, 'Sign in'), labeled('Dashboard password', password), error, button)));
  password.focus();
}

async function load() {
  const [catalog, list, routing] = await Promise.all([api('GET', '/v1/routing/fields'), api('GET', '/v1/channels'), api('GET', '/v1/routing')]);
  ({ data: fields, countries, currencies } = catalog);
  // Stripe's name is what customers read at checkout; here it is about the provider.
  channels = list.data.map((c) => (c.id === 'stripe' ? { ...c, name: 'Stripe' } : c));
  saved = routing;
  draft = copy(saved);
  testForm = makeTester();
  await go(['channels', 'results'].includes(location.hash.slice(1)) ? location.hash.slice(1) : 'routing');
}

addEventListener('beforeunload', (e) => saved && dirty() && e.preventDefault());
try {
  me = await api('GET', '/dashboard/session');
  if (me) await load();
  else login();
} catch (x) {
  if (!document.querySelector('.login')) app.replaceChildren(h('main', { class: 'login' }, h('p', { class: 'bad' }, x.message)));
}
