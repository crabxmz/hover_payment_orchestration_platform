import { cardForm, problem } from '../card.js';
import { loadScript, t } from '../pay.js';

// Mercado Pago's secure fields. It also wants the holder's name, email and, in most countries, a tax id.
const BRAND = { master: 'mastercard', debmaster: 'mastercard', debvisa: 'visa' };

export async function mount(box, ctx) {
  await loadScript('https://sdk.mercadopago.com/js/v2');
  const mp = new window.MercadoPago(ctx.config.public_key);
  const form = cardForm(box, ctx);
  const fields = { number: mp.fields.create('cardNumber', { placeholder: '1234 1234 1234 1234' }), expiry: mp.fields.create('expirationDate', { placeholder: 'MM/YY' }), cvc: mp.fields.create('securityCode', { placeholder: 'CVC' }) };
  for (const [k, f] of Object.entries(fields)) f.mount(form[k].id);

  const ask = (name, text, props = {}) => {
    const input = Object.assign(document.createElement(props.options ? 'select' : 'input'), { id: `mp-${name}`, ...props });
    for (const o of props.options ?? []) input.append(new Option(o.name, o.id));
    const row = Object.assign(document.createElement('div'), { className: 'row' });
    row.append(Object.assign(document.createElement('label'), { className: 'field-name', htmlFor: input.id, textContent: t(text) }), input);
    form.more.append(row);
    return input;
  };
  const holder = ask('name', 'Name on the card', { autocomplete: 'cc-name' });
  const email = ctx.config.email ? { value: ctx.config.email } : ask('email', 'Email', { type: 'email', autocomplete: 'email' });
  const types = await mp.getIdentificationTypes().catch(() => []); // Mexico has none
  const kind = types.length ? ask('kind', 'Type of ID', { options: types }) : null;
  const id = kind && ask('id', 'ID number', { inputMode: 'numeric' });

  let method;
  let issuer;
  let latest;
  fields.number.on('binChange', async ({ bin }) => {
    latest = bin;
    method = issuer = undefined;
    if (!bin) return form.setBrands([]), form.setPlans([]);
    const { results } = await mp.getPaymentMethods({ bin }).catch(() => ({ results: [] }));
    if (latest !== bin || !results[0]) return;
    method = results[0];
    issuer = method.issuer?.id;
    form.setBrands([BRAND[method.id] ?? method.id]);
    const [offer] = ctx.maxInstallments > 1 ? await mp.getInstallments({ amount: String(ctx.config.amount), bin, paymentTypeId: method.payment_type_id }).catch(() => []) : [];
    if (latest !== bin) return;
    // Mercado Pago counts in whole currency; we count in the smallest unit.
    const unit = ctx.payment.amount / ctx.config.amount;
    form.setPlans((offer?.payer_costs ?? []).filter((c) => c.installments > 1 && c.installments <= ctx.maxInstallments).map((c) => ({ count: c.installments, each: Math.round(c.installment_amount * unit), total: Math.round(c.total_amount * unit) })));
  });

  return {
    async submit() {
      if (!method) throw problem('Enter your card number.');
      if (!holder.value.trim() || !email.value.trim() || (id && !id.value.trim())) throw problem('Fill in every field.');
      let token;
      try {
        token = await mp.fields.createCardToken({ cardholderName: holder.value.trim(), ...(id ? { identificationType: kind.value, identificationNumber: id.value.trim() } : {}) });
      } catch {
        throw problem('Check the card number, expiry date and security code.');
      }
      return ctx.follow(await ctx.confirm({ token: { id: token.id, payment_method_id: method.id, issuer_id: issuer, email: email.value.trim() }, installments: form.installments() }));
    },
  };
}
