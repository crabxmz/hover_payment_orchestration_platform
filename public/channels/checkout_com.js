import { cardForm, problem } from '../card.js';
import { loadScript } from '../pay.js';

// Checkout.com Frames: one frame each for number, expiry and code. It offers the brand choice of a dual-branded card itself.
export async function mount(box, ctx) {
  const form = cardForm(box, ctx);
  form.number.classList.add('card-number-frame');
  form.expiry.classList.add('expiry-date-frame');
  form.cvc.classList.add('cvv-frame');
  await loadScript('https://cdn.checkout.com/js/framesv2.min.js');
  const { Frames } = window;
  await new Promise((ready, fail) => {
    setTimeout(() => fail(new Error('Frames did not start')), 20_000);
    Frames.init({ publicKey: ctx.config.public_key, schemeChoice: true, ready, style: { base: { fontSize: '16px', color: '#17233a' } } });
  });
  Frames.addEventHandler(Frames.Events.PAYMENT_METHOD_CHANGED, (e) => form.setBrands(e.paymentMethod ? [e.paymentMethod.toLowerCase().replace(/[\s-]+/g, '_')] : []));
  return {
    async submit() {
      if (!Frames.isCardValid()) throw problem('Check the card number, expiry date and security code.');
      try {
        const data = await Frames.submitCard();
        const network = data.preferred_scheme?.toLowerCase().replace(/[\s-]+/g, '_');
        return await ctx.follow(await ctx.confirm({ token: data.token, network: network || undefined }));
      } finally {
        Frames.enableSubmitForm(); // for another try
      }
    },
  };
}
