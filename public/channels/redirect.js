// Shared by every channel with a hosted page: say where the customer is going, then send them there.
export function mount(box, ctx) {
  const note = Object.assign(document.createElement('p'), { className: 'note', textContent: `You will pay on ${ctx.name}'s own page and then come back here.` });
  box.append(note);
  return { submit: async () => ctx.follow(await ctx.confirm()) };
}
