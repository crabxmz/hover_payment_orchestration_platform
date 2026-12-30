import { t } from '../pay.js';

const VERSION = 3;

export function mount(box, ctx) {
  if (!window.ApplePaySession?.supportsVersion(VERSION) || !ApplePaySession.canMakePayments())
    throw Object.assign(new Error('Apple Pay is not available'), { customer: 'Apple Pay works in Safari on an iPhone, iPad or Mac with a card in Wallet.' });
  const { merchant_name, merchant_country, networks, currency, amount } = ctx.config;

  const button = Object.assign(document.createElement('button'), { type: 'button', className: 'apple-pay' });
  button.setAttribute('aria-label', t('Pay with {channel}', { channel: 'Apple Pay' }));
  button.addEventListener('click', () => {
    ctx.showError();
    const session = new ApplePaySession(VERSION, {
      countryCode: merchant_country,
      currencyCode: currency,
      supportedNetworks: networks,
      merchantCapabilities: ['supports3DS'],
      total: { label: merchant_name, amount },
    });
    session.onvalidatemerchant = async () => {
      try {
        session.completeMerchantValidation(await ctx.session());
      } catch (e) {
        session.abort();
        ctx.showError(e.message);
      }
    };
    session.onpaymentauthorized = async ({ payment }) => {
      let p;
      try {
        p = await ctx.confirm({ token: payment.token });
        session.completePayment({ status: ApplePaySession.STATUS_SUCCESS });
        await ctx.follow(p);
      } catch (e) {
        if (!p) session.completePayment({ status: ApplePaySession.STATUS_FAILURE });
        await ctx.failed(e);
      }
    };
    session.begin();
  });
  box.append(button);
}
