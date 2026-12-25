import { loadScript } from '../pay.js';

export async function mount(box, ctx) {
  const c = ctx.config;
  await loadScript('https://pay.google.com/gp/p/js/pay.js');
  const client = new google.payments.api.PaymentsClient({ environment: c.environment });
  const card = { type: 'CARD', parameters: { allowedAuthMethods: ['PAN_ONLY', 'CRYPTOGRAM_3DS'], allowedCardNetworks: c.networks } };
  const version = { apiVersion: 2, apiVersionMinor: 0 };
  const { result } = await client.isReadyToPay({ ...version, allowedPaymentMethods: [card] });
  if (!result) throw Object.assign(new Error('Google Pay is not available'), { customer: 'Google Pay is not available in this browser.' });

  async function pay() {
    ctx.showError();
    try {
      const data = await client.loadPaymentData({
        ...version,
        allowedPaymentMethods: [{ ...card, tokenizationSpecification: { type: 'PAYMENT_GATEWAY', parameters: c.gateway } }],
        merchantInfo: { merchantName: c.merchant_name, ...(c.merchant_id ? { merchantId: c.merchant_id } : {}) },
        transactionInfo: { totalPriceStatus: 'FINAL', totalPrice: c.amount, currencyCode: c.currency, countryCode: c.country },
      });
      ctx.setBusy(true);
      await ctx.follow(await ctx.confirm({ token: data.paymentMethodData.tokenizationData.token }));
    } catch (e) {
      if (e.statusCode !== 'CANCELED') ctx.showError(e.message ?? 'Google Pay could not take the payment. Try again.');
    }
    ctx.setBusy(false);
  }
  box.append(client.createButton({ onClick: pay, buttonSizeMode: 'fill', buttonType: 'pay', allowedPaymentMethods: [card] }));
}
