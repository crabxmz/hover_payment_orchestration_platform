import { cardForm, problem } from '../card.js';
import { loadScript, t } from '../pay.js';

// Two tabs: our card form with Stripe's fields in it, and Stripe's own element for the many other ways to pay.
const STYLE = { base: { fontSize: '16px', color: '#17233a', fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif', '::placeholder': { color: '#5b667a' } }, invalid: { color: '#b3261e' } };

export async function mount(box, ctx) {
  await loadScript('https://js.stripe.com/v3/'); // Stripe requires loading it from their domain
  const stripe = window.Stripe(ctx.config.publishable_key, { locale: document.documentElement.lang.startsWith('zh') ? 'zh' : document.documentElement.lang.startsWith('pt') ? 'pt-BR' : document.documentElement.lang });
  const next = async ({ client_secret }) => {
    const { error } = await stripe.handleNextAction({ clientSecret: client_secret });
    if (error) throw new Error(error.message);
  };
  const panels = { card: document.createElement('div'), other: document.createElement('div') };
  const tabs = Object.assign(document.createElement('div'), { className: 'tabs' });
  tabs.setAttribute('role', 'tablist');
  const made = {};
  let open;
  async function show(id) {
    open = id;
    for (const t of tabs.children) t.setAttribute('aria-selected', String(t.dataset.id === id));
    for (const [k, p] of Object.entries(panels)) p.hidden = k !== id;
    made[id] ??= (id === 'card' ? card : other)(panels[id]);
    await made[id];
  }
  for (const [id, text] of [['card', 'Card'], ['other', 'Other ways to pay']]) {
    const b = Object.assign(document.createElement('button'), { type: 'button', textContent: t(text), onclick: () => (ctx.showError(), show(id)).catch((e) => ctx.showError(e.message)) });
    b.setAttribute('role', 'tab');
    b.dataset.id = id;
    tabs.append(b);
  }
  box.append(tabs, panels.card, panels.other);

  async function card(panel) {
    const form = cardForm(panel, { ...ctx, name: 'Stripe' });
    const elements = stripe.elements();
    const parts = { number: elements.create('cardNumber', { style: STYLE }), expiry: elements.create('cardExpiry', { style: STYLE }), cvc: elements.create('cardCvc', { style: STYLE }) };
    const complete = {};
    const wrong = {}; // what Stripe says about a field
    let method; // the token for what is in the fields now
    let edits = 0;
    const tokenize = () =>
      (method ??= stripe.createPaymentMethod({ type: 'card', card: parts.number }).then(({ paymentMethod, error }) => {
        if (error) throw problem(error.message);
        return paymentMethod;
      }));
    for (const [k, part] of Object.entries(parts)) {
      part.mount(form[k]);
      part.on('change', async (e) => {
        complete[k] = e.complete;
        wrong[k] = e.error?.message;
        method = undefined;
        const edit = ++edits;
        if (k === 'number') form.setBrands(e.brand && e.brand !== 'unknown' ? [e.brand] : []);
        if (!complete.number || !complete.expiry || !complete.cvc) return form.setPlans([]);
        const pm = await tokenize().catch(() => null);
        if (!pm || edit !== edits) return; // changed meanwhile, or Stripe says no; submitting will tell why
        const names = pm.card.networks?.available ?? [];
        if (names.length > 1) form.setBrands(names);
        if (!(ctx.maxInstallments > 1)) return form.setPlans([]);
        method = undefined; // asking for the plans spends this token; paying makes a new one
        const plans = await ctx.plans({ token: pm.id }).catch(() => []);
        if (edit === edits) form.setPlans(plans);
      });
    }
    return {
      async submit() {
        const fault = wrong.number ?? wrong.expiry ?? wrong.cvc;
        if (fault) throw problem(fault);
        if (!complete.number || !complete.expiry || !complete.cvc) throw problem('Fill in the card number, expiry date and security code.');
        const choice = { network: form.network(), installments: form.installments() };
        const pm = await tokenize();
        method = undefined; // Stripe takes each token once
        return ctx.follow(await ctx.confirm({ token: pm.id, ...choice }), next);
      },
    };
  }

  async function other(panel) {
    const { amount, currency, capture, recurring } = ctx.config;
    // The intent is created on our server at confirm time; these values must match it.
    const elements = stripe.elements({ mode: 'payment', amount, currency, ...(capture ? {} : { captureMethod: 'manual' }), ...(recurring ? { setupFutureUsage: 'off_session' } : {}) });
    const element = elements.create('payment');
    await new Promise((ready, fail) => {
      element.on('ready', ready);
      element.on('loaderror', (e) => fail(new Error(e.error?.message)));
      element.mount(panel);
    });
    return {
      async submit() {
        const checked = await elements.submit();
        if (checked.error) throw problem(checked.error.message);
        const { error, confirmationToken } = await stripe.createConfirmationToken({ elements, params: { return_url: location.href } });
        if (error) throw new Error(error.message);
        return ctx.follow(await ctx.confirm({ token: confirmationToken.id }), next);
      },
    };
  }

  await show('card');
  return { submit: async () => (await made[open]).submit() };
}
