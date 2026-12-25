const OUTCOMES = [
  ['sim_success', 'Approve'],
  ['sim_decline', 'Decline: insufficient funds'],
  ['sim_3ds', 'Ask the customer to confirm (3DS)'],
  ['sim_timeout', 'Approve, but lose the reply'],
  ['sim_dispute', 'Approve, then open a dispute'],
];

export function mount(box, ctx) {
  const select = document.createElement('select');
  select.setAttribute('aria-label', 'Simulated outcome');
  for (const [value, text] of OUTCOMES) select.append(new Option(text, value));
  box.append(select);
  return {
    async submit() {
      const p = await ctx.confirm({ token: select.value });
      if (p.status !== 'requires_action') return ctx.follow(p);
      const yes = window.confirm('Simulated bank check. Approve this payment?');
      return ctx.follow(await ctx.confirm({ token: yes ? 'sim_success' : 'sim_decline' }));
    },
  };
}
