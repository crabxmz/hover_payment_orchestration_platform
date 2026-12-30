import { cardForm, problem } from '../card.js';
import { t } from '../pay.js';

// Test cards, and what a real channel would know about them. Outcome, brands, funding, country.
const CARDS = {
  4242424242424242: ['sim_success', ['visa'], 'credit', 'US', 'Approved, credit card'],
  4000056655665556: ['sim_success', ['visa'], 'debit', 'US', 'Approved, debit card'],
  5555555555554444: ['sim_success', ['mastercard'], 'credit', 'US', 'Approved, Mastercard'],
  4000002500001001: ['sim_success', ['cartes_bancaires', 'visa'], 'credit', 'FR', 'Two brands: Cartes Bancaires and Visa'],
  4000000000009995: ['sim_decline', ['visa'], 'credit', 'US', 'Declined: insufficient funds'],
  4000002760003184: ['sim_3ds', ['visa'], 'credit', 'DE', 'The bank asks for confirmation'],
  4000000000000259: ['sim_dispute', ['visa'], 'credit', 'US', 'Approved, then a chargeback'],
  4000000000000341: ['sim_later_decline', ['visa'], 'credit', 'US', 'Approved now, later recurring charges decline'],
  4000000000000119: ['sim_timeout', ['visa'], 'credit', 'US', 'Approved, but the answer gets lost'],
};
const digits = (s) => s.replace(/\D/g, '');

export function mount(box, ctx) {
  const form = cardForm(box, ctx);
  const input = (host, props) => {
    const i = Object.assign(document.createElement('input'), { inputMode: 'numeric', autocomplete: 'off', ...props });
    i.setAttribute('aria-label', t(props.label));
    host.append(i);
    host.classList.add('own'); // the input draws the box, not its host
    return i;
  };
  const number = input(form.number, { label: 'Card number', placeholder: '1234 1234 1234 1234', maxLength: 23 });
  const expiry = input(form.expiry, { label: 'Expiry date', placeholder: 'MM / YY', maxLength: 7 });
  const cvc = input(form.cvc, { label: 'Security code', placeholder: 'CVC', maxLength: 4 });

  // Stands in for the channel's tokenization: the number stays in this browser, only its last four digits leave.
  const card = () => CARDS[digits(number.value)];
  const token = (outcome = card()[0]) => [outcome, card()[1].at(-1), card()[2], card()[3], digits(number.value).slice(-4)].join('.');
  let asked = '';
  number.addEventListener('input', async () => {
    const at = number.selectionStart === number.value.length;
    if (at) number.value = digits(number.value).replace(/(.{4})(?=.)/g, '$1 ');
    const n = digits(number.value);
    form.setBrands(card()?.[1] ?? (n[0] === '4' ? ['visa'] : /^5[1-5]/.test(n) ? ['mastercard'] : /^3[47]/.test(n) ? ['amex'] : []));
    if (n === asked) return;
    asked = n;
    if (!card() || ctx.maxInstallments < 2) return form.setPlans([]);
    const plans = await ctx.plans({ token: token() }).catch(() => []);
    if (asked === n) form.setPlans(plans);
  });
  expiry.addEventListener('input', (e) => {
    if (e.inputType?.startsWith('delete')) return;
    const d = digits(expiry.value);
    expiry.value = d.length >= 2 ? `${d.slice(0, 2)} / ${d.slice(2, 4)}` : d;
  });

  const list = document.createElement('details');
  list.className = 'test-cards';
  list.append(Object.assign(document.createElement('summary'), { textContent: t('Test cards') }));
  for (const [n, c] of Object.entries(CARDS)) {
    const b = Object.assign(document.createElement('button'), { type: 'button' });
    b.append(Object.assign(document.createElement('span'), { textContent: n.replace(/(.{4})(?=.)/g, '$1 ') }), c[4]);
    b.addEventListener('click', () => {
      number.value = n;
      number.setSelectionRange(n.length, n.length);
      expiry.value = '12 / 34';
      cvc.value = '123';
      number.dispatchEvent(new Event('input'));
      list.open = false;
    });
    list.append(b);
  }
  box.append(list);

  return {
    async submit() {
      if (!digits(number.value)) throw problem('Enter your card number.');
      if (!card()) throw problem('This is a test checkout. Pick one of the test cards below the form.');
      const [m, y] = [Number(digits(expiry.value).slice(0, 2)), 2000 + Number(digits(expiry.value).slice(2))];
      if (!(m >= 1 && m <= 12) || digits(expiry.value).length !== 4) throw problem('Enter the expiry date as month and year, for example 12 / 34.');
      if (new Date(y, m, 1) <= new Date()) throw problem('This card has expired.');
      if (!/^\d{3,4}$/.test(cvc.value)) throw problem('Enter the 3 or 4 digit security code.');
      const pay = (outcome) => ctx.confirm({ token: token(outcome), network: form.network(), installments: form.installments() });
      const p = await pay();
      if (p.status !== 'requires_action') return ctx.follow(p);
      const yes = window.confirm('Simulated bank check. Approve this payment?');
      return ctx.follow(await pay(yes ? 'sim_verified' : 'sim_decline'));
    },
  };
}
