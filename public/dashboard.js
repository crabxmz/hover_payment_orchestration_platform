// The merchant dashboard: signing in, the frame, routing, channels, staff and the change log. The other pages
// are in dashboard-pages.js, dragging in dashboard-drag.js. No framework, no build step.
// Everything is put on the page as text, never as HTML, so names and metadata cannot inject code.

import { draggable } from './dashboard-drag.js';
import { makePages } from './dashboard-pages.js';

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

async function api(method, path, body, more = {}) {
  let res;
  try {
    res = await fetch(path, { method, headers: { 'x-hover-dashboard': mode, ...more, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(method === 'GET' ? 30_000 : 120_000) }); // a connection can hang without ever breaking
  } catch {}
  const data = await res?.json().catch(() => undefined); // `null` is an answer too: nobody is signed in
  // `lost`: nobody can say what the server did. That is not a no.
  if (!res || (data === undefined && (res.ok || res.status >= 500))) throw Object.assign(new Error('The server cannot be reached. Check your connection and try again'), { lost: true });
  if (res.ok) return data;
  const e = Object.assign(new Error(data?.error?.message ?? `The server answered ${res.status}`), { code: data?.error?.code });
  if (e.code === 'signed_out') (stash(), login('Your session has ended. Sign in again.'));
  throw e;
}

// ------------------------------------------------------------------- state

let mode = 'test'; // which mode is on screen; the server checks that this person may see it
let me, fields, countries, currencies, channels, saved, draft, tested;
let page = 'overview';
const copy = (v) => structuredClone(v);
const canEdit = () => me.staff.role !== 'viewer';
const dirty = () => JSON.stringify(saved) !== JSON.stringify(draft);
const field = (id) => fields.find((f) => f.id === id);
const connected = () => channels.filter((c) => c.enabled);
const channelName = (id) => channels.find((c) => c.id === id)?.name ?? id;

const regions = new Intl.DisplayNames('en', { type: 'region' });
const money = new Intl.DisplayNames('en', { type: 'currency' });
const digits = (code) => currencies.find((c) => c.code === code)?.exponent ?? 2;
const toMajor = (n, code) => (n / 10 ** digits(code)).toFixed(digits(code));
/** What a person typed, in the smallest unit. Never rounded: an amount this currency does not have is refused, not changed. */
function toMinor(text, code) {
  const [, whole, part = ''] = /^(\d*)(?:\.(\d*))?$/.exec(String(text).trim()) ?? [];
  if (!whole && !part) throw new Error('Enter an amount as a number, for example 12.');
  const exact = part.replace(/0+$/, '');
  const k = digits(code);
  if (exact.length > k) throw new Error(k ? `${code} has ${k} decimals at most, so ${text} is not an exact amount.` : `${code} has no decimals. Enter a whole amount.`);
  return Number(`${whole || 0}${exact.padEnd(k, '0')}`);
}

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
const switcher = (text, on, set, disabled = !canEdit()) => h('label', { class: 'switch' }, h('input', { type: 'checkbox', role: 'switch', checked: on, disabled, onchange: (e) => set(e.target.checked, e.target) }), h('span', {}, text));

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

/** `guard`: work goes into this one, so ask before throwing it away. True, or a function that says if there is any. */
function openDialog(title, content, { done, submit, remove, keepOpen, back = 'Cancel', guard }) {
  let touched = false;
  const leave = () => {
    const sending = form.querySelector('footer .btn:not(.plain)').disabled;
    if (!sending && touched && (typeof guard === 'function' ? guard() : guard) && !confirm('Close this and lose what you entered?')) return;
    d.close();
  };
  const error = h('p', { class: 'bad', role: 'alert', hidden: true });
  const form = h('form', { novalidate: true, oninput: () => (error.hidden = true), onsubmit: async (e) => {
    e.preventDefault();
    if (document.activeElement?.tagName === 'INPUT') document.activeElement.blur(); // takes over a value still being typed
    if (form.querySelector(':invalid')) return form.reportValidity();
    const go = form.querySelector('footer .btn:not(.plain)');
    if (go.disabled) return;
    go.disabled = true;
    try {
      await submit();
      error.hidden = true;
      if (keepOpen) return;
      d.close();
      done?.();
    } catch (x) {
      error.textContent = x.message;
      error.hidden = false;
      error.scrollIntoView({ block: 'nearest' });
    } finally {
      go.disabled = false;
    }
  } }, h('h2', {}, title), content, error, h('footer', {},
    remove && h('button', { type: 'button', class: 'text', onclick: () => (d.close(), remove()) }, 'Delete rule'),
    h('button', { type: 'button', class: 'btn plain', onclick: leave }, keepOpen ? 'Close' : back),
    h('button', { class: 'btn' }, 'Done')));
  const d = h('dialog', { 'aria-label': title, onclose: () => d.remove(), oncancel: (e) => e.target === d && (e.preventDefault(), leave()), onkeydown: (e) => e.key === 'Escape' && (e.preventDefault(), leave()),
    oninput: () => (touched = true), onchange: () => (touched = true), onclick: (e) => e.target.closest('button') && !e.target.closest('footer') && (touched = true) }, form);
  document.body.append(d);
  d.showModal();
  return {
    button: (text) => (form.querySelector('footer .btn:not(.plain)').textContent = text),
    say: (text) => ((error.textContent = text), (error.hidden = false)),
    isOpen: () => d.open,
  };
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
      ...conds.map((c, i) => h('div', { class: 'cond' }, fieldPicker(c, i), h('div', {}, valueInput(c), field(c.id)?.sent && h('p', { class: 'small soft' }, 'Matches only if your server sends this, or if an earlier try showed us the card.')), h('button', { type: 'button', class: 'icon', 'aria-label': 'Remove condition', onclick: () => (conds.splice(i, 1), drawConds()) }, '×'))),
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
    askInput(rule),
  ], {
    guard: true,
    remove: old && (() => {
      draft.rules.splice(index, 1);
      drawRouting();
      toast('Rule deleted. Save to apply');
    }),
    done: drawRouting,
    submit: () => {
      const next = { name: name.value.trim(), when: {}, strategy: rule.strategy, ...asked(rule) };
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
  const ask = { three_d_secure: draft.default.three_d_secure };
  const box = h('div', { class: 'branch', hidden: all }, routeInput(route));
  const kind = (value, text) => h('label', {}, h('input', { type: 'radio', name: 'kind', checked: all === value, onchange: () => ((all = value), (box.hidden = all)) }), text);
  openDialog('All other payments', [
    h('div', { class: 'options' }, kind(true, 'Every channel that can take the payment'), kind(false, 'Only these channels')), box,
    labeled('Try the channels', select([['smart', 'Best expected result first'], ['order', 'In the order written']], strategy, (v) => (strategy = v))),
    askInput(ask),
  ], { guard: true, done: drawRouting, submit: () => {
    if (!all && !route.length) throw new Error('Choose at least one channel.');
    draft.default = { ...(all ? {} : { route }), strategy, ...asked(ask) };
  } });
}

// ------------------------------------------------------------- routing page

const isOn = (id) => connected().some((c) => c.id === id && c.settings.active);
/** A route as chips in the order they are tried. With `changed`, chips can be dragged in, out and around. */
function pathOf(route, changed) {
  const chips = route.map((id, i) => h('span', { class: `chan${isOn(id) ? '' : ' gone'}`, title: isOn(id) ? undefined : 'Off: payments skip it' }, channelName(id), changed && route.length > 1 && h('button', { class: 'x', 'aria-label': `Remove ${channelName(id)} from this route`, onclick: () => (route.splice(i, 1), changed()) }, '×')));
  const el = h('div', { class: 'path' }, chips.flatMap((c, i) => [i > 0 && h('span', { class: 'then' }, 'then'), c]));
  if (changed) {
    const zone = { el, items: chips, route, drop: (index) => {
      const { id, from, at } = dragging;
      if (from === route) {
        route.splice(at, 1);
        route.splice(index > at ? index - 1 : index, 0, id);
      } else {
        if (route.includes(id)) return toast(`${channelName(id)} is already on this route`);
        if (from?.length === 1) return toast('A route needs at least one channel. Drag another one in first');
        from?.splice(at, 1);
        route.splice(index, 0, id);
      }
      changed();
    } };
    routeZones.push(zone);
    for (const [i, chip] of chips.entries()) dragChannel(chip, { id: route[i], from: route, at: i }, () => {
      if (route.length === 1) return toast('A route needs at least one channel');
      route.splice(i, 1);
      changed();
    });
  }
  return el;
}
const ASK = [['automatic', 'Let the bank decide'], ['after_decline', 'Ask once a card was declined'], ['challenge', 'Always ask']];
const askInput = (o) => h('div', {}, labeled('3D Secure, where the customer confirms at their bank', select(ASK, o.three_d_secure ?? 'automatic', (v) => (o.three_d_secure = v))), h('p', { class: 'soft small' }, 'For cards. The bank has the last word. Channels that cannot ask are left out while it applies.'));
const asked = (o) => (o.three_d_secure && o.three_d_secure !== 'automatic' ? { three_d_secure: o.three_d_secure } : {});
const askText = (o) => o.three_d_secure && h('p', { class: 'soft small' }, o.three_d_secure === 'challenge' ? 'Always asks for 3D Secure' : 'Asks for 3D Secure once a card was declined');
let routeZones = []; // where a channel can land; made anew with every drawing
let dragging;
function dragChannel(el, what, outside) {
  el.addEventListener('pointerdown', () => (dragging = what), { capture: true });
  draggable(el, el, { label: channelName(what.id), outside, zones: () => routeZones });
}
const smart = (s) => s === 'smart' && h('span', { class: 'then' }, 'best expected result first');

let testForm; // survives redraws, so that what was typed stays
function drawRouting() {
  if (page !== 'routing') return;
  const focus = document.activeElement?.dataset?.key;
  routeZones = [];
  const missed = new Map((tested?.passed ?? []).map((p) => [p.rule, p]));
  const move = (i, by) => () => {
    const [r] = draft.rules.splice(i, 1);
    draft.rules.splice(i + by, 0, r);
    changed();
  };
  const changed = () => ((tested = undefined), drawRouting(), testForm.again());
  const drag = canEdit() ? changed : undefined;
  const ruleItems = [];
  const rule = (r, i) => {
    const miss = missed.get(r.name);
    const parts = sentences(r.when);
    const total = r.split?.reduce((n, s) => n + s.weight, 0);
    const grip = h('button', { class: 'handle', 'data-key': `grip${r.name}`, 'aria-label': `Move ${r.name}. Drag, or press the up and down arrow keys`, title: 'Drag to change the order', onkeydown: (e) => {
      const by = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
      if (!by || !draft.rules[i + by]) return;
      e.preventDefault();
      move(i, by)();
    } });
    const li = h('li', { class: `stop${r.active === false ? ' off' : ''}${tested?.rule === r.name ? ' hit' : ''}` }, h('div', { class: 'body' },
      h('div', { class: 'row' }, h('div', { class: 'title' }, canEdit() && grip, h('h2', {}, r.name)), h('div', { class: 'tools' },
        switcher(r.active === false ? 'Off' : 'On', r.active !== false, (on) => (on ? delete r.active : (r.active = false), changed())),
        canEdit() && [h('button', { class: 'icon', 'data-key': `up${r.name}`, 'aria-label': `Move ${r.name} up`, disabled: !i, onclick: move(i, -1) }, '↑'),
        h('button', { class: 'icon', 'data-key': `down${r.name}`, 'aria-label': `Move ${r.name} down`, disabled: i === draft.rules.length - 1, onclick: move(i, 1) }, '↓'),
        h('button', { class: 'text', 'aria-label': `Edit ${r.name}`, onclick: () => editRule(i) }, 'Edit')])),
      h('p', { class: 'when' }, parts.length ? parts.flatMap(([label, text], k) => [k ? ', and ' : 'If ', h('b', {}, label.replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase())), ` ${text}`]) : 'Every payment that gets this far'),
      (r.split ?? [r]).map((s) => h('div', { class: 'way' }, r.split && h('span', { class: 'share' }, `${Math.round((s.weight / total) * 1000) / 10}%`), pathOf(s.route, drag), smart(r.strategy))),
      askText(r),
      miss && r.active !== false && h('p', { class: 'missed' }, missText(miss, r))));
    ruleItems.push(li);
    draggable(grip, li, { label: r.name, zones: () => [{ el: list, items: ruleItems, vertical: true, drop: (to) => {
      if (to === i || to === i + 1) return;
      draft.rules.splice(i, 1);
      draft.rules.splice(to > i ? to - 1 : to, 0, r);
      changed();
    } }] });
    return li;
  };
  const list = h('ol', { class: 'track' });
  const listAll = draft.rules.map(rule);
  list.append(...[
    h('li', { class: 'stop start' }, h('p', { class: 'soft' }, draft.rules.length ? 'New payment' : 'New payment. You have no rules yet, so all of them go to the last stop.')),
    listAll,
    h('li', { class: `stop last${tested?.rule === 'default' ? ' hit' : ''}` }, h('div', { class: 'body' }, h('div', { class: 'row' }, h('h2', {}, 'All other payments'), canEdit() && h('button', { class: 'text', 'aria-label': 'Edit all other payments', onclick: editDefault }, 'Edit')),
      h('div', { class: 'way' }, draft.default.route ? pathOf(draft.default.route, drag) : h('span', {}, 'Every channel that can take the payment'), smart(draft.default.strategy)), askText(draft.default))),
  ].flat());
  const tray = canEdit() && h('div', { class: 'tray' }, h('p', {}, h('strong', {}, 'Channels. '), 'Drag one onto a rule. Drag it off to remove it.'), h('div', { class: 'path' }, connected().map((c) => {
    const chip = h('span', { class: `chan${c.settings.active ? '' : ' gone'}` }, c.name);
    dragChannel(chip, { id: c.id });
    return chip;
  })));
  app.replaceChildren(header(), h('main', { class: 'in' },
    h('div', { class: 'head' }, h('div', {}, h('h1', {}, 'Routing'), h('p', {}, 'A payment goes down the line and leaves it at the first rule that fits. Drag rules to change their order.')), canEdit() ? h('button', { class: 'btn', onclick: () => editRule() }, 'New rule') : h('p', { class: 'small' }, 'Your role can look and test, but not change anything.')),
    h('div', { class: 'desk' },
      h('div', {},
        tray, list,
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

/** Fees as they are being typed, so that a half-finished one survives a redraw. */
const feeText = new Map();
let feeNote = []; // what the last save changed
const feeOf = (id) => {
  const cost = draft.costs[id];
  if (!feeText.has(id)) feeText.set(id, { percent: cost ? String(cost.percent) : '', fixed: Object.entries(cost?.fixed ?? {}).map(([code, n]) => ({ code, text: toMajor(n, code) })) });
  return feeText.get(id);
};
function feeFaults() {
  return [...feeText].flatMap(([id, f]) => [
    ...(Number(f.percent) > 100 || Number(f.percent) < 0 ? [`${channelName(id)}: a fee is between 0 and 100 percent.`] : []),
    ...f.fixed.flatMap((x) => {
      try {
        return toMinor(x.text, x.code) && [];
      } catch (e) {
        return [x.text === '' ? `${channelName(id)}: enter the fixed fee in ${x.code}, or remove the line.` : `${channelName(id)}: ${e.message}`];
      }
    }),
  ]).filter((x) => typeof x === 'string');
}
function feeChanges(a, b) {
  const out = [];
  for (const id of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if ((a[id]?.percent ?? 0) !== (b[id]?.percent ?? 0)) out.push(`${channelName(id)}: ${a[id]?.percent ?? 0}% is now ${b[id]?.percent ?? 0}%`);
    for (const c of new Set([...Object.keys(a[id]?.fixed ?? {}), ...Object.keys(b[id]?.fixed ?? {})])) {
      const say = (n) => (n === undefined ? 'no fee' : `${toMajor(n, c)} ${c}`);
      if (a[id]?.fixed?.[c] !== b[id]?.fixed?.[c]) out.push(`${channelName(id)}: ${say(a[id]?.fixed?.[c])} is now ${say(b[id]?.fixed?.[c])}`);
    }
  }
  return out;
}

function settings() {
  const set = (k) => (e) => ((draft[k] = Number(e.target.value)), drawSave());
  /** A percentage, and any number of fixed fees, each in a currency of its own. Choosing a currency adds a line; it never changes another one. */
  const fee = (c) => {
    const f = feeOf(c.id);
    const lines = h('div', { class: 'fixed' });
    const percent = h('input', { type: 'number', min: 0, max: 100, step: 'any', value: f.percent, 'aria-label': `${c.name} percent`, oninput: () => ((f.percent = percent.value), write()) });
    function write() {
      try {
        const fixed = Object.fromEntries(f.fixed.map((x) => [x.code, toMinor(x.text, x.code)]));
        if (f.percent === '' && !f.fixed.length) delete draft.costs[c.id];
        else draft.costs[c.id] = { percent: Number(f.percent) || 0, fixed };
      } catch {} // feeFaults names it
      drawSave();
    }
    const draw = () => lines.replaceChildren(
      ...f.fixed.map((x, i) => h('div', { class: 'one' }, h('span', {}, x.code), h('input', { type: 'number', min: 0, step: 'any', value: x.text, 'aria-label': `${c.name} fixed fee in ${x.code}`, oninput: (e) => ((x.text = e.target.value), write()) }), h('button', { type: 'button', class: 'icon', 'aria-label': `Remove the ${x.code} fee of ${c.name}`, onclick: () => (f.fixed.splice(i, 1), draw(), write()) }, '×'))),
      select([['', f.fixed.length ? 'Add a currency' : 'No fixed fee'], ...currencies.filter((x) => !f.fixed.some((y) => y.code === x.code)).map((x) => [x.code, x.code])], '', (code) => code && (f.fixed.push({ code, text: '' }), draw(), write(), lines.querySelector('.one:last-of-type input').focus()), { 'aria-label': `Add a fixed fee for ${c.name} in another currency` }));
    draw();
    return h('tr', {}, h('td', {}, c.name), h('td', {}, percent), h('td', {}, lines));
  };
  return h('fieldset', { class: 'settings', disabled: !canEdit() },
    h('div', {}, h('h2', {}, 'Fallback and checkout'), h('div', { class: 'grid' },
      h('div', {}, labeled('Channels to try per payment', h('input', { type: 'number', min: 1, max: 10, step: 1, value: draft.max_attempts, oninput: set('max_attempts') })), h('small', {}, 'After this many failures the payment is declined.')),
      h('div', {}, labeled('Payments used to compare channels, in percent', h('input', { type: 'number', min: 0, max: 50, value: draft.explore, oninput: set('explore') })), h('small', {}, 'With “best expected result first”, this share goes to another channel so its numbers stay current.')),
      h('div', {}, labeled('Customers see at checkout', select([['best', 'One card option, chosen by routing'], ['all', 'Every channel']], draft.checkout, (v) => ((draft.checkout = v), drawRouting()))), h('small', {}, draft.checkout === 'best' ? 'Your rules pick the card processor. Wallets and PayPal are shown next to it.' : 'The customer picks, so your rules do not apply at checkout, only to payments your server sends.')))),
    h('div', {}, h('h2', {}, 'What each channel charges you'), h('p', { class: 'soft' }, 'Used by “best expected result first” to weigh approval rates against cost.'),
      h('div', { class: 'scroll' }, h('table', { class: 'fees' }, h('thead', {}, h('tr', {}, ['Channel', 'Percent', 'Fixed fee per payment, by currency'].map((t) => h('th', {}, t)))), h('tbody', {}, connected().map(fee)))), feeNote.length > 0 && h('div', { class: 'help', role: 'status' }, h('strong', {}, 'Saved, and read back from the server'), h('ul', {}, feeNote.map((x) => h('li', {}, x))))));
}

function saveBar() {
  return h('div', { class: 'save', id: 'save', hidden: !dirty() && !feeFaults().length, role: 'region', 'aria-label': 'Unsaved changes' }, h('div', { class: 'in' }, h('p', {}, mode === 'live' ? 'Unsaved changes. Saving applies them to live payments at once.' : 'Unsaved changes'),
    h('button', { class: 'text', onclick: () => ((draft = copy(saved)), feeText.clear(), (feeNote = []), (tested = undefined), drawRouting()) }, 'Discard'),
    h('button', { class: 'btn', onclick: async (e) => {
      e.target.disabled = true;
      try {
        const [fault] = feeFaults();
        if (fault) throw new Error(fault);
        const before = saved.costs;
        const refused = await api('PUT', '/v1/routing', draft).then(() => null, (x) => x);
        if (refused?.code === 'signed_out') return;
        // What is really in force, not what we meant to send. An answer can get lost although the change was made, and the
        // next try is then refused, because the rules are no longer the old ones: they are ours.
        const now = await api('GET', '/v1/routing').catch((x) => {
          throw refused?.lost ? new Error('No answer came back, so we cannot say yet if this was saved. Press Save routing again to find out') : x;
        });
        if (refused && !sameRules(now, draft)) throw refused.lost ? new Error('No answer came back, and the old rules are still in force. Try again') : refused;
        saved = now;
        feeNote = feeChanges(before, saved.costs);
        feeText.clear();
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
/** Equal, whatever order the fields come in and whichever version they are. */
function sameRules(a, b) {
  const plain = (v) => (Array.isArray(v) ? v.map(plain) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, plain(v[k])])) : v);
  const text = ({ version, object, livemode, ...rules }) => JSON.stringify(plain(rules));
  return text(a) === text(b);
}
const drawSave = () => (document.getElementById('save').hidden = !dirty() && !feeFaults().length);

/** Try a payment against the rules on screen, saved or not. */
function makeTester() {
  const v = { amount: '100.00', currency: 'USD', country: 'US' };
  const out = h('div', { 'aria-live': 'polite' });
  const text = (k, label, props = {}, cls) => labeled(label, h('input', { value: v[k] ?? '', ...props, oninput: (e) => (v[k] = e.target.value) }), cls);
  const pick = (k, label, options, cls) => labeled(label, select(options, v[k] ?? '', (x) => (v[k] = x)), cls);
  const choice = (id) => pick(id, field(id).label, [['', field(id).sent ? 'Not known' : 'Automatic'], ...field(id).values.map((x) => [x, word(x)])].filter(([x]) => x !== 'automatic'));
  let ran = false;
  async function run() {
    const data = {};
    for (const f of fields) if (f.sent && v[f.id] && !f.id.startsWith('item_')) data[f.id] = f.type === 'number' ? Number(v[f.id]) : v[f.id];
    const item = Object.fromEntries(['id', 'sku', 'category'].filter((k) => v[`item_${k}`]).map((k) => [k, v[`item_${k}`]]));
    if (Object.keys(item).length) data.line_items = [item];
    try {
      tested = await api('POST', '/v1/routing/simulate', { amount: toMinor(v.amount, v.currency), currency: v.currency, country: v.country || undefined, capture_method: v.capture_method || undefined, metadata: v.key ? { [v.key]: v.val ?? '' } : undefined, routing_data: data, routing: draft });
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
    const { active, currencies, countries, installments } = await api('PUT', `/v1/channels/${c.id}`, change);
    c.settings = { active, currencies, countries, installments };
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
    const a = part('Currencies', cur, few(c), manyInput(cur, { known: currencyList(c.currencies), label: 'Currencies' }));
    const b = part('Billing countries', cou, 'All', countryInput(cou, 'Billing countries'));
    let parts = c.settings.installments;
    const plans = c.capabilities?.installments && h('div', {}, h('h2', {}, 'Installments'), labeled('Let customers pay a credit card in monthly parts', select([['', 'Do not offer'], ...[3, 6, 9, 12, 18, 24].map((n) => [String(n), `Up to ${n} months`])], parts ? String(parts) : '', (v) => (parts = v ? Number(v) : null))), h('p', { class: 'soft small' }, 'You are paid at once; the bank collects the parts. The channel decides which cards qualify and may charge you extra.'));
    openDialog(c.name, [h('p', { class: 'about' }, h('strong', {}, me.merchant), h('span', { class: `mode ${mode}` }, mode === 'live' ? 'Live mode' : 'Test mode')), a.el, b.el, plans, h('p', { class: 'soft small' }, 'With a country list, payments that name no billing country skip this channel.')], { guard: true, done: drawChannels, submit: () => {
      // Only what was changed here: a colleague may have changed the rest since this page was drawn.
      const next = { currencies: a.get(), countries: b.get(), ...(plans ? { installments: parts } : {}) };
      const change = Object.fromEntries(Object.entries(next).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(c.settings[k] ?? null)));
      return Object.keys(change).length ? put(c, change) : undefined;
    } }).button('Save channel');
  };
  const NAMES = { credentials: 'Sign in', open_payment_page: 'Open a payment page', read_unpaid_payment: 'Look up an unpaid payment', close_payment_page: 'Close a payment page', purchase: 'Take a payment', retrieve: 'Look it up', partial_refund: 'Refund a part', refund_remainder: 'Refund the rest', authorize_and_capture: 'Authorize, then capture', capture_in_two_parts: 'Capture in two parts', authorize_and_void: 'Authorize, then cancel', decline: 'Understand a declined card' };
  const news = (w) => w.received && (!w.rejected || w.received >= w.rejected) ? `Last message ${when(w.received)}` : w.rejected ? `Turned away a message ${when(w.rejected)}. ${w.error}` : w.ready ? 'No message yet' : 'Not set up: its secret is missing in the server settings';
  /** What to put into the server settings, ready to paste. */
  const connect = (c) => {
    const lines = c.config.map((f) => `${f.required ? '' : '# '}${f.name}=${f.default ?? ''}`).join('\n');
    openDialog(`Connect ${c.name}`, [
      h('p', {}, `Add these to the server settings (the .env file), then restart the server. Keys are never entered or shown here.`),
      h('dl', { class: 'needs' }, c.config.map((f) => [h('dt', {}, h('code', { 'data-id': true }, f.name), !f.required && h('span', { class: 'soft small' }, ' optional')), h('dd', {}, f.help)])),
      h('p', { class: 'small' }, 'Then come back here and press Test.'),
    ], { keepOpen: true, submit: async () => {
      await navigator.clipboard.writeText(lines).catch(() => { throw new Error('The browser did not allow copying. Select the names above instead.'); });
      toast('Settings copied');
    } }).button('Copy settings');
  };
  const look = (c) => {
    const box = h('div', { role: 'status' });
    const w = c.state.webhook;
    openDialog(`Test ${c.name}`, [
      h('p', {}, mode === 'live' ? 'This signs in to the channel. No money moves.' : 'This signs in to the channel’s sandbox and, where that works without a person, takes, refunds and declines test payments.'),
      box,
      c.webhook_url && h('div', {}, h('h2', {}, 'Webhook'), h('p', { class: w.ready && !(w.rejected > (w.received ?? 0)) ? 'soft' : 'bad' }, news(w)), h('p', { class: 'small' }, 'Enter this address at the channel: ', h('code', { 'data-id': true }, c.webhook_url)), !w.ready && h('p', { class: 'small' }, 'Then add the secret it gives you to the server settings as ', h('code', { 'data-id': true }, c.config.find((f) => /WEBHOOK|HMAC/.test(f.name))?.name), ' and restart.')),
    ], { keepOpen: true, submit: async () => {
      box.replaceChildren(h('p', { class: 'soft' }, 'Testing. This can take half a minute…'));
      let r;
      try {
        r = await api('POST', `/dashboard/channels/${c.id}/check`, {});
      } catch (x) {
        box.replaceChildren();
        throw x;
      }
      const done = r.steps.filter((s) => s.status !== 'skipped');
      box.replaceChildren(h('p', { class: r.ok ? 'good' : 'bad' }, r.ok ? 'Everything tested works.' : 'Something does not work.'), h('ul', { class: 'checks' }, done.map((s) => h('li', { class: s.status === 'passed' ? 'good' : 'bad' }, h('strong', {}, NAMES[s.name] ?? s.name), s.status === 'passed' ? ' works' : ` failed: ${s.detail}`))),
        done.length < r.steps.length && mode === 'test' ? h('p', { class: 'soft small' }, 'The rest needs a person, or the channel does not offer it. Pay once through the checkout to be sure.') : '');
    } }).button('Run the test');
  };
  const state = (c) => {
    const s = c.state;
    const [text, cls] = s.health !== 'working' ? [{ approval_drop: 'Approvals dropped', refused: 'Refuses your account' }[s.health] ?? 'Having trouble', 'bad'] : s.last_failure ? ['Last try failed', 'bad'] : ['Working', 'good'];
    return [h('span', { class: `badge ${cls}` }, text), s.last_failure?.message && h('div', { class: 'soft small' }, s.last_failure.message), c.webhook_url && !s.webhook.ready && h('div', { class: 'bad small' }, 'Webhook not set up'), c.webhook_url && s.webhook.rejected > (s.webhook.received ?? 0) && s.webhook.ready && h('div', { class: 'bad small' }, 'Webhook messages are turned away')];
  };
  const few = (c) => (!c.currencies ? 'All it takes' : c.currencies.length <= 3 ? `${c.currencies.join(', ')} only` : `All ${c.currencies.length} it takes`);
  const off = channels.filter((c) => !c.enabled);
  app.replaceChildren(header(), h('main', { class: 'in' },
    h('div', { class: 'head' }, h('div', {}, h('h1', {}, 'Channels'), h('p', {}, 'Choose where each channel may be used. These limits come before every routing rule and apply at once. Refunds and payments already made are not affected.'))),
    h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, ['Channel', 'Right now', 'New payments', 'Currencies', 'Billing countries', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, connected().map((c) => h('tr', {},
        h('td', {}, h('strong', {}, c.name), c.processor !== c.id && h('div', { class: 'soft small' }, `Charged by ${channelName(c.processor)}; its limits apply too`), h('div', { class: 'soft small' }, [c.capabilities?.card_form && 'Card form on your checkout', c.capabilities?.multiple_captures && 'Several captures', c.settings.installments && `Up to ${c.settings.installments} installments`].filter(Boolean).join(', '))),
        h('td', {}, state(c)),
        h('td', {}, switcher(c.settings.active ? 'On' : 'Off', c.settings.active, async (on, input) => {
          input.disabled = true;
          try {
            if (on || mode !== 'live' || confirm(`Stop taking live payments with ${c.name}? Customers of ${me.merchant} no longer see it, from now on.`)) await put(c, { active: on });
          } catch (x) {
            toast(x.message);
          }
          drawChannels();
        })),
        h('td', {}, c.settings.currencies ? names(c.settings.currencies, (x) => x) : h('span', { class: 'soft' }, few(c))),
        h('td', {}, c.settings.countries ? names(c.settings.countries, (x) => regions.of(x)) : h('span', { class: 'soft' }, 'All')),
        h('td', { class: 'nowrap' }, canEdit() && h('button', { class: 'text', 'aria-label': `Test ${c.name}`, onclick: () => look(c) }, 'Test'), canEdit() && h('span', { class: 'gap' }), canEdit() && h('button', { class: 'text', 'aria-label': `Edit ${c.name}`, onclick: () => edit(c) }, 'Edit'))))))),
    off.length > 0 && h('div', { class: 'head' }, h('div', {}, h('h2', {}, 'Not connected'), h('p', {}, 'Choose one to see which keys it needs.'), h('div', { class: 'path' }, off.map((c) => h('button', { class: 'btn plain', 'aria-label': `Connect ${c.name}`, onclick: () => connect(c) }, c.name)))))), saveNote());
}
/** Leaving the routing page keeps the draft; say so. */
const saveNote = () => !dirty() ? '' : h('div', { class: 'save' }, h('div', { class: 'in' }, h('p', {}, 'You have unsaved routing changes.'), h('button', { class: 'btn', onclick: () => go('routing') }, 'Go to routing')));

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
const leave = (question) => !dirty() || confirm(question);
const PAGES = [
  ['', [['overview', 'Overview'], ['payments', 'Payments'], ['subscriptions', 'Subscriptions'], ['chargebacks', 'Chargebacks'], ['settlements', 'Settlements']]],
  ['Set up', [['routing', 'Routing'], ['channels', 'Channels'], ['webhooks', 'Webhooks']]],
  ['Keep up', [['policies', 'Policy updates'], ['activity', 'Activity'], ['staff', 'Staff']]],
];
const allowed = (id) => id !== 'staff' || me.staff.role === 'admin';
function header() {
  const nav = h('nav', { 'aria-label': 'Main', id: 'nav' }, PAGES.map(([title, items]) => h('div', {}, title && h('p', {}, title), items.filter(([id]) => allowed(id)).map(([id, text]) => h('button', { 'aria-current': page === id && 'page', onclick: () => go(id) }, text, id === 'routing' && dirty() && h('span', { class: 'dot', title: 'Unsaved changes' }))))));
  const menu = h('button', { class: 'menu', 'aria-expanded': 'false', 'aria-controls': 'nav', onclick: () => menu.setAttribute('aria-expanded', String(side.classList.toggle('open'))) }, 'Menu');
  const side = h('header', { class: 'side' }, h('div', { class: 'brandline' }, logo(), menu),
    // On a phone the rest is folded away. Whose money this is, and if it is real, must not be.
    h('p', { class: 'where' }, h('strong', {}, me.merchant), h('span', { class: `mode ${mode}` }, mode === 'live' ? 'Live mode' : 'Test mode')),
    h('div', { class: 'shop' }, h('strong', {}, me.merchant),
      me.modes.length > 1
        ? select([['test', 'Test mode'], ['live', 'Live mode']], mode, async (v) => {
            if (!leave('Switch and lose your unsaved routing changes?')) return go(page);
            setMode(v);
            history.replaceState(null, '', `#${page}`); // a payment exists in one mode only
            await load().catch((x) => toast(x.message));
          }, { class: `mode ${mode}`, 'aria-label': 'Mode' })
        : h('span', { class: `mode ${mode}` }, mode === 'live' ? 'Live mode' : 'Test mode')),
    nav,
    h('div', { class: 'you' }, h('button', { class: 'text', title: 'Your account', onclick: account }, me.staff.name), h('button', { class: 'text', onclick: async () => {
      if (!leave('Sign out and lose your unsaved routing changes?')) return;
      try {
        await api('POST', '/dashboard/logout');
        login();
      } catch (x) {
        toast(x.message);
      }
    } }, 'Sign out')));
  return side;
}
function setMode(m) {
  mode = m;
  try {
    sessionStorage.setItem('hover-mode', m);
  } catch {}
}
function enter(session) {
  me = session;
  let last;
  try {
    last = sessionStorage.getItem('hover-mode');
  } catch {}
  setMode(me.modes.includes(last) ? last : me.modes[0]);
}

function account() {
  const box = (text, name) => h('input', { type: 'password', autocomplete: name, required: true });
  const current = box('', 'current-password');
  const next = box('', 'new-password');
  openDialog('Your account', [
    h('p', {}, `${me.staff.name}, ${me.staff.email}`, h('br'), h('span', { class: 'soft' }, `${ROLES[me.staff.role][0]}. ${ROLES[me.staff.role][1]}`)),
    labeled('Current password', current), labeled('New password, at least 12 characters', next),
    h('p', { class: 'soft small' }, 'This signs you out on your other devices.'),
  ], { submit: async () => {
    if (!current.value || !next.value) throw new Error('Enter your current password and a new one.');
    await api('POST', '/dashboard/password', { current: current.value, password: next.value });
    toast('Password changed');
  } }).button('Change password');
}

// --------------------------------------------------------------- staff page

const ROLES = {
  viewer: ['Viewer', 'Sees everything here except staff, without customer names.'],
  editor: ['Editor', 'Also changes routing and channels, and imports settlement files.'],
  admin: ['Admin', 'Also manages staff and webhooks.'],
};
/** One clock for everyone and every page: UTC, as in the overview, the filters and the export. In a table the heading says so. */
const when = (t, zone = true) => `${new Date(t * 1000).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })}${zone ? ' UTC' : ''}`;

/** Asks for role and live access. `get` reads the answer. */
function accessInput(s) {
  let { role, live, money } = s;
  const radio = ([id, [name, text]]) => h('label', { class: 'role' }, h('input', { type: 'radio', name: 'role', checked: role === id, onchange: () => (role = id) }), h('span', {}, h('strong', {}, name), h('br'), h('span', { class: 'soft small' }, text)));
  return {
    el: [h('div', {}, h('h2', {}, 'Role'), Object.entries(ROLES).map(radio)),
      h('div', {}, h('h2', {}, 'Live mode'), switcher('May use live mode, where real money moves', live, (on) => (live = on), !me.staff.live), !me.staff.live && h('p', { class: 'soft small' }, 'Only an admin with live access can give it.')),
      h('div', {}, h('h2', {}, 'Money'), switcher('May refund, capture and answer chargebacks', money, (on) => (money = on), !me.staff.money), !me.staff.money && h('p', { class: 'soft small' }, 'Only an admin who may do this can give it.'))],
    get: () => ({ role, live, money }),
  };
}
function showLink(title, { staff, link, expires }) {
  const input = h('input', { value: link, readonly: true, 'aria-label': 'Link', onfocus: (e) => e.target.select() });
  openDialog(title, [
    h('p', {}, `Send this link to ${staff.name} yourself; the platform does not send email. It lets them choose a password, works once, and ends on ${when(expires)}.`),
    input, h('p', { class: 'soft small' }, 'Whoever has the link can use the account, so send it privately. It is shown only now.'),
  ], { keepOpen: true, submit: async () => {
    input.select();
    await navigator.clipboard.writeText(link).catch(() => {
      throw new Error('The browser did not allow copying. The link is selected; copy it with your keyboard.');
    });
    toast('Link copied');
  } }).button('Copy link');
}
async function drawStaff() {
  const { data } = await api('GET', '/dashboard/staff');
  if (page !== 'staff') return;
  const again = () => drawStaff().catch((x) => toast(x.message));
  const add = () => {
    const name = h('input', { required: true, maxlength: 100, autocomplete: 'off' });
    const email = h('input', { type: 'email', required: true, autocomplete: 'off' });
    const access = accessInput({ role: 'viewer', live: false, money: false });
    let made;
    openDialog('Add a person', [labeled('Name', name), labeled('Email', email), access.el], {
      guard: true,
      submit: async () => (made = await api('POST', '/dashboard/staff', { name: name.value, email: email.value, ...access.get() })),
      done: () => (again(), showLink(`${made.staff.name} is invited`, made)),
    }).button('Create invite link');
  };
  const edit = (s) => {
    const name = h('input', { value: s.name, required: true, maxlength: 100 });
    const access = accessInput(s);
    let active = s.status !== 'off';
    openDialog(s.email, [labeled('Name', name), access.el, h('div', {}, h('h2', {}, 'Account'), switcher('Can sign in', active, (on) => (active = on)), h('p', { class: 'soft small' }, 'Switching this off signs them out everywhere at once.'))], {
      submit: async () => (await api('PUT', `/dashboard/staff/${s.id}`, { name: name.value, active, ...access.get() }), toast(`${name.value} saved`)),
      done: again,
    }).button('Save');
  };
  const newLink = async (s) => {
    if (s.status === 'active' && !confirm(`Create a link that lets ${s.name} choose a new password?`)) return;
    try {
      showLink(`New link for ${s.name}`, await api('POST', `/dashboard/staff/${s.id}/link`));
    } catch (x) {
      toast(x.message);
    }
  };
  const STATUS = { active: 'Active', invited: 'Invited, has not signed in', off: 'Off' };
  app.replaceChildren(header(), h('main', { class: 'in' },
    h('div', { class: 'head' }, h('div', {}, h('h1', {}, 'Staff'), h('p', {}, 'Everyone signs in as themselves, so the activity page shows who changed what. Refunding and capturing is a separate permission.')), h('button', { class: 'btn', onclick: add }, 'Add a person')),
    h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, ['Person', 'Role', 'May refund', 'Modes', 'Account', 'Last sign-in (UTC)', ''].map((t) => h('th', {}, t)))), h('tbody', {}, data.map((s) => {
      const mine = s.id === me.staff.id;
      const barred = mine || (s.live && !me.staff.live) || (s.money && !me.staff.money);
      return h('tr', {}, h('td', {}, h('strong', {}, s.name), mine && ' (you)', h('div', { class: 'soft small' }, s.email)), h('td', {}, ROLES[s.role][0]), h('td', {}, s.money ? 'Yes' : 'No'), h('td', {}, s.live ? 'Test and live' : 'Test'), h('td', {}, STATUS[s.status]), h('td', { class: 'soft', 'data-time': true }, s.last_sign_in ? when(s.last_sign_in, false) : 'Never'),
        h('td', { class: 'actions' }, barred ? h('span', { class: 'soft small' }, mine ? 'Another admin can change your access' : 'Needs an admin with the same access') : [s.status !== 'off' && h('button', { class: 'text', 'aria-label': `New link for ${s.name}`, onclick: () => newLink(s) }, 'New link'), h('button', { class: 'text', 'aria-label': `Edit ${s.name}`, onclick: () => edit(s) }, 'Edit')]));
    }))))), saveNote());
}

// ------------------------------------------------------------ activity page

function describe(e) {
  const d = e.data;
  const access = (x) => `${ROLES[x.role]?.[0] ?? x.role}, ${x.live ? 'test and live' : 'test only'}${x.money ? ', may refund' : ''}`;
  if (e.type === 'routing.updated') return d.changes?.length ? d.changes : [d.changes ? 'Routing saved without changes' : 'Routing changed'];
  if (e.type === 'channel.updated') return [`${channelName(d.id)}: ${d.active ? 'on' : 'off'}, ${d.currencies ? d.currencies.join(', ') : 'all currencies'}, ${d.countries ? d.countries.map((c) => regions.of(c)).join(', ') : 'all countries'}`];
  if (e.type === 'settlement.imported') return [`Imported ${d.name} from ${channelName(d.channel)}, ${d.lines} lines`];
  if (e.type === 'settlement.removed') return [`Removed ${d.name} from ${channelName(d.channel)}`];
  const hook = { 'webhook.added': 'Added the webhook', 'webhook.updated': 'Changed the webhook', 'webhook.removed': 'Removed the webhook', 'webhook.secret_changed': 'Made a new signing secret for' }[e.type];
  if (hook) return [`${hook} ${d.url}`];
  if (e.type === 'staff.invited') return [`Invited ${d.name}: ${access(d)}`];
  if (e.type === 'staff.link_created') return [`Created a new sign-in link for ${d.name}`];
  if (e.type === 'staff.password_set') return ['Chose a new password'];
  if (e.type === 'staff.updated') {
    const out = [];
    if (d.before.active !== d.active) out.push(`Switched ${d.name}'s account ${d.active ? 'on' : 'off'}`);
    if (d.before.role !== d.role || d.before.live !== d.live || Boolean(d.before.money) !== Boolean(d.money)) out.push(`${d.name}'s access: ${access(d.before)} to ${access(d)}`);
    return out.length ? out : [`Updated ${d.name}`];
  }
  return [e.type];
}
async function drawActivity() {
  const rows = h('tbody');
  const more = h('button', { class: 'btn plain', onclick: () => add().catch((x) => toast(x.message)) }, 'Show older');
  let last;
  async function add() {
    const list = await api('GET', `/dashboard/activity${last ? `?before=${last}` : ''}`);
    last = list.data.at(-1)?.id;
    more.hidden = !list.has_more;
    rows.append(...list.data.map((e) => h('tr', {}, h('td', { class: 'soft', 'data-time': true }, when(e.created, false)),
      h('td', {}, e.actor?.type === 'staff' ? [h('strong', {}, e.actor.name), h('div', { class: 'soft small' }, e.actor.email)] : e.actor?.type === 'api_key' ? 'API key' : e.actor?.type === 'command_line' ? 'Server command line' : h('span', { class: 'soft' }, 'Not recorded')),
      h('td', {}, describe(e).map((t) => h('div', {}, t))))));
  }
  await add();
  if (page !== 'activity') return;
  app.replaceChildren(header(), h('main', { class: 'in' },
    h('div', { class: 'head' }, h('div', {}, h('h1', {}, 'Activity'), h('p', {}, `Who changed routing, channels and webhooks in ${mode} mode, and who changed staff access.`))),
    rows.children.length ? [h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, ['When (UTC)', 'Who', 'What'].map((t) => h('th', {}, t)))), rows)), h('p', { class: 'more' }, more)] : h('p', { class: 'soft' }, 'Nothing has been changed yet.')), saveNote());
}

const reloadChannels = async () => (channels = named(await api('GET', '/v1/channels')));

/**
 * Where we are, as an address: `payments` or `payments/pay_123`. Every place has its own, so it can be sent to a
 * colleague, reloaded, and left with the browser's Back button. Returns how to draw it, unless the person has moved on.
 */
let turn = 0;
function at(path) {
  const mine = ++turn;
  page = path.split('/')[0];
  if (location.hash !== `#${path}`) history[location.hash && !inviteOf() ? 'pushState' : 'replaceState'](null, '', `#${path}`);
  return (...content) => mine === turn && app.replaceChildren(header(), h('main', { class: 'in' }, content), saveNote());
}
/** Open what an address names. */
async function visit(hash) {
  const [id, item] = hash.slice(1).split('/');
  if (!PAGES.some(([, items]) => items.some(([x]) => x === id)) || !allowed(id)) return go('overview');
  if (!item || !one[id]) return go(id);
  try {
    await one[id](item);
    scrollTo(0, 0);
  } catch (x) {
    toast(x.message);
    history.replaceState(null, '', `#${id}`);
    await go(id);
  }
}
addEventListener('popstate', () => me && saved && !inviteOf() && (document.querySelectorAll('dialog').forEach((d) => d.close()), visit(location.hash)));

/** Open a page. `show: false` only marks it as open; the caller draws something deeper inside it. */
async function go(id, show = true) {
  at(id);
  if (!show) return;
  try {
    await { routing: drawRouting, channels: async () => (await reloadChannels(), drawChannels()), activity: drawActivity, staff: drawStaff, ...pages }[id]();
    scrollTo(0, 0);
  } catch (x) {
    toast(x.message);
  }
}

// Unsaved routing, for when the session ends in the middle of the work. Only for the same person, in this tab.
const DRAFT = 'hover-draft';
function stash() {
  try {
    if (me && saved && dirty()) sessionStorage.setItem(DRAFT, JSON.stringify({ staff: me.staff.id, mode, draft }));
  } catch {}
}
function unstash() {
  let kept;
  try {
    kept = JSON.parse(sessionStorage.getItem(DRAFT));
    if (kept?.staff !== me.staff.id || kept.mode !== mode) return;
    sessionStorage.removeItem(DRAFT);
  } catch {
    return;
  }
  if (kept.draft.version !== saved.version) return toast('Someone changed the routing meanwhile, so your unsaved changes no longer fit and were dropped');
  draft = kept.draft;
  toast('Your unsaved routing changes are still here');
}

/** A small form in the middle of the page, for signing in and for choosing a password. */
function door(title, intro, inputs, action, submit, note) {
  me = saved = draft = tested = undefined;
  document.querySelectorAll('dialog').forEach((d) => d.close());
  const error = h('p', { class: 'bad', role: 'alert' }, note ?? '');
  const button = h('button', { class: 'btn' }, action);
  app.replaceChildren(h('main', { class: 'login' }, logo(), h('form', { onsubmit: async (e) => {
    e.preventDefault();
    button.disabled = true;
    error.textContent = '';
    try {
      enter(await submit());
      await load();
    } catch (x) {
      error.textContent = x.message;
      button.disabled = false;
    }
  } }, h('h1', {}, title), intro && h('p', { class: 'soft' }, intro), inputs, error, button)));
  app.querySelector('input:not([readonly])').focus();
}
function login(note) {
  const email = h('input', { type: 'email', name: 'email', autocomplete: 'username', required: true });
  const password = h('input', { type: 'password', name: 'password', autocomplete: 'current-password', required: true });
  door('Sign in', null, [labeled('Email', email), labeled('Password', password)], 'Sign in', () => api('POST', '/dashboard/login', { email: email.value, password: password.value }), note);
  const form = app.querySelector('form');
  api('GET', '/dashboard/setup').then(({ accounts }) => accounts || form.querySelector('h1').after(h('div', { class: 'help' }, h('strong', {}, 'Nobody has an account yet'), h('p', {}, 'Make the first one on the server. The command prints a link to choose a password:'), h('code', {}, 'npm run staff -- you@example.com --name "Your Name" --role admin --money'))), () => {});
}
async function invited(token) {
  // Out of the address bar and the history: the link is as good as a password.
  history.replaceState(null, '', location.pathname);
  let who;
  try {
    who = await api('POST', '/dashboard/invite', { token });
  } catch (x) {
    return login(x.message);
  }
  const email = h('input', { type: 'email', value: who.email, readonly: true, autocomplete: 'username' });
  const password = h('input', { type: 'password', name: 'password', autocomplete: 'new-password', required: true, minlength: 12 });
  door(`Welcome, ${who.name}`, 'Choose a password for your account.', [labeled('Email', email), labeled('Password, at least 12 characters', password)], 'Set password and sign in', () => api('POST', '/dashboard/invite', { token, password: password.value }));
}

/** Pages that need nothing but data. Each draws only while it is still the open one. */
const pages = {};
const one = {}; // pages about a single thing
function setPages() {
  const made = makePages({ h, api, labeled, select, openDialog, toast, when, word, regions, digits, toMajor, toMinor, channelName, connected, canEdit, go, at, reloadChannels, me: () => me, mode: () => mode });
  Object.assign(pages, made.pages);
  Object.assign(one, made.one);
}

// Stripe's name is what customers read at checkout; here it is about the provider.
const named = (list) => list.data.map((c) => (c.id === 'stripe' ? { ...c, name: 'Stripe' } : c));

async function load() {
  const [catalog, list, routing] = await Promise.all([api('GET', '/v1/routing/fields'), api('GET', '/v1/channels'), api('GET', '/v1/routing')]);
  ({ data: fields, countries, currencies } = catalog);
  channels = named(list);
  saved = routing;
  draft = copy(saved);
  unstash();
  feeText.clear();
  feeNote = [];
  testForm = makeTester();
  tested = undefined;
  setPages();
  await visit(location.hash);
}

addEventListener('beforeunload', (e) => saved && dirty() && e.preventDefault());
const inviteOf = () => /^#invite=([\w-]+)$/.exec(location.hash)?.[1];
addEventListener('hashchange', () => inviteOf() && invited(inviteOf()));
try {
  const session = inviteOf() ? null : await api('GET', '/dashboard/session');
  if (inviteOf()) await invited(inviteOf());
  else if (session) (enter(session), await load());
  else login();
} catch (x) {
  if (!document.querySelector('.login')) app.replaceChildren(h('main', { class: 'login' }, h('p', { class: 'bad' }, x.message)));
}
