import { cardForm, problem } from '../card.js';
import { loadScript } from '../pay.js';

// Checkout.com Frames: one frame each for number, expiry and code. It offers the brand choice of a dual-branded card itself.
// It spells brands its own way.
const brand = (name) => {
  const b = name?.toLowerCase().replace(/[\s-]+/g, '_');
  return { american_express: 'amex', diners_club: 'diners', diners_club_international: 'diners', union_pay: 'unionpay' }[b] ?? b;
};
const FIELDS = { 'card-number': 'card number', 'expiry-date': 'expiry date', cvv: 'security code' };

export async function mount(box, ctx) {
  const form = cardForm(box, ctx);
  form.number.classList.add('card-number-frame');
  form.expiry.classList.add('expiry-date-frame');
  form.cvc.classList.add('cvv-frame');
  await loadScript('https://cdn.checkout.com/js/framesv2.min.js');
  const { Frames } = window;
  await new Promise((ready, fail) => {
    setTimeout(() => fail(new Error('Frames did not start')), 20_000);
    Frames.init({ publicKey: ctx.config.public_key, schemeChoice: true, ready, style: { base: { fontSize: '16px', color: '#17233a' }, invalid: { color: '#b3261e' }, placeholder: { base: { color: '#5b667a' } } },
      localization: { cardNumberPlaceholder: '1234 1234 1234 1234', expiryMonthPlaceholder: 'MM', expiryYearPlaceholder: 'YY', cvvPlaceholder: 'CVC' } });
  });
  Frames.addEventHandler(Frames.Events.PAYMENT_METHOD_CHANGED, (e) => form.setBrands(e.paymentMethod ? [brand(e.paymentMethod)] : []));
  const fields = Object.fromEntries(Object.keys(FIELDS).map((k) => [k, { isValid: false, isEmpty: true }]));
  Frames.addEventHandler(Frames.Events.FRAME_VALIDATION_CHANGED, (e) => (fields[e.element] = e));
  return {
    async submit() {
      if (!Frames.isCardValid()) {
        const list = (want) => Object.keys(FIELDS).filter((k) => want(fields[k])).map((k) => FIELDS[k]);
        const wrong = list((f) => !f.isValid && !f.isEmpty);
        const empty = list((f) => f.isEmpty);
        const and = (l) => (l.length < 2 ? l.join('') : `${l.slice(0, -1).join(', ')} and ${l.at(-1)}`);
        throw problem(wrong.length ? `Check the ${and(wrong)}.` : empty.length ? `Fill in the ${and(empty)}.` : 'Check the card number, expiry date and security code.');
      }
      try {
        const data = await Frames.submitCard();
        const network = brand(data.preferred_scheme);
        return await ctx.follow(await ctx.confirm({ token: data.token, network: network || undefined }));
      } finally {
        Frames.enableSubmitForm(); // for another try
      }
    },
  };
}
