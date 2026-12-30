// Shared by every channel with a hosted page: say where the customer is going, then send them there.
import { t } from '../pay.js';

export function mount(box, ctx) {
  const note = Object.assign(document.createElement('p'), { className: 'note', textContent: t('You will pay on the page of {channel} and then come back here.', { channel: ctx.name }) });
  box.append(note);
  return { submit: async () => ctx.follow(await ctx.confirm()) };
}
