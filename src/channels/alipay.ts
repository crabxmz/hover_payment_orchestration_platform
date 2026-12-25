import { createSign, createVerify } from 'node:crypto';
import { ChannelError } from '../errors.ts';
import { dashed, header, rest, undashed } from './http.ts';
import type { ChannelDefinition, ChannelPayment, ChannelRefund } from './types.ts';

const pem = (key: string, kind: 'PRIVATE' | 'PUBLIC') => (key.includes('-----') ? key : `-----BEGIN ${kind} KEY-----\n${key.match(/.{1,64}/g)!.join('\n')}\n-----END ${kind} KEY-----`);

/** Alipay outside mainland China runs on Antom, which also offers the other Alipay+ wallets. */
export const alipay: ChannelDefinition = {
  id: 'alipay',
  name: 'Alipay',
  flow: 'redirect',
  config: [
    { name: 'client_id', required: true, help: 'Client ID from the Antom Dashboard', pattern: { test: /^SANDBOX_/, live: /^(?!SANDBOX_)/ } },
    { name: 'private_key', required: true, help: 'Your RSA private key (PEM, or its base64 text)' },
    { name: 'public_key', required: true, help: "Antom's public key from the same page" },
    { name: 'method', default: 'ALIPAY_CN', help: 'Which wallet: ALIPAY_CN, ALIPAY_HK, GCASH, KAKAOPAY, ...' },
    { name: 'settlement_currency', default: 'USD', help: 'Currency you are paid out in' },
    { name: 'domain', default: 'open-sea-global.alipay.com', help: 'Gateway for your region' },
  ],
  create(config, { mode, webhookUrl }) {
    const root = mode === 'live' ? '/ams/api/v1' : '/ams/sandbox/api/v1';
    const privateKey = pem(config.private_key!, 'PRIVATE');
    const publicKey = pem(config.public_key!, 'PUBLIC');
    const send = rest(
      'Alipay',
      `https://${config.domain}`,
      (method, path, body) => {
        const time = String(Date.now());
        const signature = createSign('RSA-SHA256').update(`${method} ${path}\n${config.client_id}.${time}.${body}`).sign(privateKey, 'base64');
        return { 'client-id': config.client_id!, 'request-time': time, signature: `algorithm=RSA256, keyVersion=1, signature=${encodeURIComponent(signature)}` };
      },
      (b) => ({ code: b?.result?.resultCode, message: b?.result?.resultMessage }),
    );
    /** Antom answers HTTP 200 for everything. F: failed. U: unknown or still running. */
    async function ask(path: string, data: unknown): Promise<any> {
      const r = await send('POST', root + path, data);
      const { resultStatus, resultCode, resultMessage } = r?.result ?? {};
      if (/INVALID_SIGNATURE|KEY_NOT_FOUND|INVALID_CLIENT|CLIENT_INVALID/.test(resultCode) || /client-id not found/.test(resultMessage)) throw new ChannelError('auth', resultCode, 'Alipay rejected our credentials');
      if (resultStatus === 'F') throw new ChannelError('invalid', resultCode, resultMessage);
      if (resultStatus === 'U' && resultCode === 'UNKNOWN_EXCEPTION') throw new ChannelError('unavailable', resultCode, resultMessage, true);
      return r;
    }
    const money = (amount: number, currency: string) => ({ value: String(amount), currency });
    const toRefund = (r: any): ChannelRefund => {
      const status = r.refundStatus ?? (r.result.resultStatus === 'S' ? 'SUCCESS' : 'PROCESSING');
      return status === 'FAIL' ? { reference: r.refundId, status: 'failed', error: { code: 'failed', message: 'Alipay could not complete the refund' } } : { reference: r.refundId, status: status === 'SUCCESS' ? 'succeeded' : 'pending' };
    };

    return {
      async ping() {
        try {
          await ask('/payments/inquiryPayment', { paymentRequestId: 'hover-credentials-check' });
        } catch (e) {
          if (!(e instanceof ChannelError) || e.kind !== 'invalid') throw e; // "no such order" means the keys work
        }
      },
      async create(p) {
        const r = await ask('/payments/pay', {
          productCode: 'CASHIER_PAYMENT',
          paymentRequestId: dashed(p.attempt),
          order: { referenceOrderId: p.id, orderDescription: p.description.slice(0, 256), orderAmount: money(p.amount, p.currency) },
          paymentAmount: money(p.amount, p.currency),
          paymentMethod: { paymentMethodType: config.method },
          settlementStrategy: { settlementCurrency: config.settlement_currency },
          env: { terminalType: 'WEB' },
          paymentNotifyUrl: webhookUrl,
          paymentRedirectUrl: p.returnUrl,
        });
        const url = r.normalUrl ?? r.redirectActionForm?.redirectUrl;
        return url ? { reference: r.paymentId, status: 'requires_action', nextAction: { type: 'redirect', url } } : { reference: r.paymentId, status: 'processing' };
      },
      async retrieve(reference): Promise<ChannelPayment> {
        const r = await ask('/payments/inquiryPayment', { paymentId: reference });
        switch (r.paymentStatus) {
          case 'SUCCESS':
            return { reference, status: 'succeeded', captured: Number(r.paymentAmount.value) };
          case 'FAIL':
            return { reference, status: 'failed', error: { code: r.paymentResultCode ?? 'failed', message: r.paymentResultMessage ?? 'The payment failed' } };
          case 'CANCELLED':
            return { reference, status: 'canceled' };
          case 'PENDING':
            return { reference, status: 'processing' };
          default:
            return { reference, status: 'requires_action' }; // PROCESSING: waiting for the customer
        }
      },
      async void({ reference }) {
        await ask('/payments/cancel', { paymentId: reference });
        return { reference, status: 'canceled' };
      },
      async refund(r) {
        return toRefund(await ask('/payments/refund', { paymentId: r.paymentReference, refundRequestId: r.refundId, refundAmount: money(r.amount, r.currency) }));
      },
      retrieveRefund: async ({ reference }) => toRefund(await ask('/payments/inquiryRefund', { refundId: reference })),

      webhookReply: { result: { resultCode: 'SUCCESS', resultStatus: 'S', resultMessage: 'success' } },
      parseWebhook(raw, h) {
        const signature = decodeURIComponent(/signature=([^,\s]+)/.exec(header(h, 'signature'))?.[1] ?? '');
        const content = `POST ${new URL(webhookUrl).pathname}\n${header(h, 'client-id')}.${header(h, 'request-time')}.${raw.toString('utf8')}`;
        if (header(h, 'client-id') !== config.client_id || !createVerify('RSA-SHA256').update(content).verify(publicKey, signature, 'base64')) throw new Error('bad signature');
        const b = JSON.parse(raw.toString('utf8'));
        return b.paymentId ? [{ type: 'payment', reference: b.paymentId, attempt: undashed(b.paymentRequestId) }] : [];
      },
    };
  },
};
