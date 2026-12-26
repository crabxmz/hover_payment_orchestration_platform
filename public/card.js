// The card form every card channel shares. It draws the labels, the brand choice and the
// installment plans. The fields themselves belong to the channel (see channels/*.js), so
// the card number goes from the customer's browser to the channel and never through us.
import { money } from './pay.js';

const NAMES = { visa: 'Visa', mastercard: 'Mastercard', amex: 'American Express', discover: 'Discover', diners: 'Diners Club', jcb: 'JCB', unionpay: 'UnionPay', maestro: 'Maestro', cartes_bancaires: 'Cartes Bancaires', elo: 'Elo', hipercard: 'Hipercard', eftpos: 'eftpos' };
export const brandName = (b) => NAMES[b] ?? b;
let forms = 0;

function el(tag, props = {}, ...children) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
}

export function cardForm(box, ctx) {
  const n = ++forms;
  const field = (id, text) => {
    const host = el('div', { className: 'field', id: `card-${id}-${n}` });
    const label = el('div', { className: 'field-name', id: `card-${id}-name-${n}`, textContent: text });
    host.setAttribute('role', 'group');
    host.setAttribute('aria-labelledby', label.id);
    return { host, row: el('div', { className: 'row' }, label, host) };
  };
  const number = field('number', 'Card number');
  const expiry = field('expiry', 'Expiry date');
  const cvc = field('cvc', 'Security code');
  const brand = el('span', { className: 'brand' });
  number.row.querySelector('.field-name').append(brand);
  brand.setAttribute('aria-live', 'polite');

  const brands = el('fieldset', { className: 'brands', hidden: true });
  const plans = el('select', { id: `card-plans-${n}` });
  const plansRow = el('div', { className: 'row', hidden: true }, el('label', { className: 'field-name', htmlFor: plans.id, textContent: 'How to pay' }), plans);
  const more = el('div', { className: 'more' }); // room for a channel's own questions, such as a tax id
  box.append(el('div', { className: 'card-form' }, number.row, el('div', { className: 'two' }, expiry.row, cvc.row), more, brands, plansRow, el('p', { className: 'note safe', textContent: `Your card number goes straight to ${ctx.name}. The shop never sees or stores it.` })));

  let chosen;
  let shown = '';
  return {
    number: number.host,
    expiry: expiry.host,
    cvc: cvc.host,
    more,
    /** One brand is shown; with two, the customer chooses. Rules in Europe ask for that. */
    setBrands(list) {
      if (list.join() === shown) return;
      shown = list.join();
      chosen = undefined;
      brand.textContent = list.length === 1 ? brandName(list[0]) : '';
      brands.hidden = list.length < 2;
      brands.replaceChildren(
        el('legend', { textContent: 'Your card has two brands. Pay with' }),
        ...(list.length < 2 ? [] : list).map((b, i) => {
          const radio = el('input', { type: 'radio', name: `brand-${n}`, value: b, checked: i === 0, onchange: () => (chosen = b) });
          return el('label', {}, radio, brandName(b));
        }),
      );
      if (list.length > 1) chosen = list[0];
    },
    network: () => chosen,
    /** `each` and `total` in minor units, if the channel names them. */
    setPlans(list) {
      const before = plans.value;
      const { amount, currency } = ctx.payment;
      plansRow.hidden = !list.length;
      plans.replaceChildren(
        new Option(`${money(amount, currency)} now`, '1'),
        ...list.map((p) => {
          const each = p.each ?? Math.ceil(amount / p.count);
          const extra = p.total && p.total > amount ? `, ${money(p.total, currency)} in total` : p.total === amount ? ', no interest' : '';
          return new Option(`${p.count} monthly payments of ${p.each ? '' : 'about '}${money(each, currency)}${extra}`, String(p.count));
        }),
      );
      plans.value = list.some((p) => String(p.count) === before) ? before : '1';
    },
    installments: () => (Number(plans.value) > 1 ? Number(plans.value) : undefined),
    focus: () => box.querySelector('input')?.focus(),
  };
}

/** Text the customer can act on. */
export const problem = (message) => Object.assign(new Error(message), { customer: message });
