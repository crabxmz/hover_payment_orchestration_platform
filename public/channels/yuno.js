import { loadScript } from '../pay.js';

export async function mount(box, ctx) {
  if (!window.Yuno) await loadScript('https://sdk-web.y.uno/v1.9/main.js');
  const yuno = await window.Yuno.initialize(ctx.config.public_api_key);
  box.id = 'yuno-root';
  let session = (await ctx.session()).checkout_session;

  async function pay(token) {
    ctx.showError();
    ctx.setBusy(true);
    try {
      const p = await ctx.confirm({ token, session });
      await ctx.follow(p, () => yuno.continuePayment({ showPaymentStatus: false }));
    } catch (e) {
      ctx.showError(e.message);
      // A session takes one payment, so a second try needs a new one.
      session = (await ctx.session()).checkout_session;
      await yuno.updateCheckoutSession(session);
    }
    ctx.setBusy(false);
  }

  await yuno.startCheckout({
    checkoutSession: session,
    elementSelector: '#yuno-root',
    countryCode: ctx.config.country,
    language: navigator.language.slice(0, 2),
    showLoading: true,
    showPaymentStatus: false,
    automaticallyUnmount: false,
    renderMode: { type: 'element', elementSelector: '#yuno-root' },
    // Yuno's docs use both names, depending on the SDK version.
    createPayment: pay,
    yunoCreatePayment: pay,
    error: (message) => ctx.showError(typeof message === 'string' ? message : 'Yuno could not take the payment. Try again.'),
  });
  await yuno.mountCheckout();
  return { submit: () => yuno.startPayment() };
}
