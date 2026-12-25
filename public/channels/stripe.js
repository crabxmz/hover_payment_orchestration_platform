import { loadScript } from '../pay.js';

export async function mount(box, ctx) {
  const { publishable_key, amount, currency, capture } = ctx.config;
  await loadScript('https://js.stripe.com/v3/'); // Stripe requires loading it from their domain
  const stripe = window.Stripe(publishable_key);
  // The intent is created on our server at confirm time; these values must match it.
  const elements = stripe.elements({ mode: 'payment', amount, currency, ...(capture ? {} : { captureMethod: 'manual' }) });
  const element = elements.create('payment');
  await new Promise((ready, fail) => {
    element.on('ready', ready);
    element.on('loaderror', (e) => fail(new Error(e.error?.message)));
    element.mount(box);
  });
  return {
    async submit() {
      const checked = await elements.submit();
      if (checked.error) throw new Error(checked.error.message);
      const { error, confirmationToken } = await stripe.createConfirmationToken({ elements, params: { return_url: location.href } });
      if (error) throw new Error(error.message);
      const p = await ctx.confirm({ token: confirmationToken.id });
      return ctx.follow(p, async ({ client_secret }) => {
        const { error } = await stripe.handleNextAction({ clientSecret: client_secret });
        if (error) throw new Error(error.message);
      });
    },
  };
}
