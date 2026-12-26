// Drag and drop that works with a mouse, a finger and a pen. Each thing that can be dragged
// also has buttons or keys that do the same, for people who cannot drag.

let active;

/**
 * Make `grip` drag `source` around. `zones()` lists the places it may land:
 * { el, items, vertical?, drop(index) }. `items` are the elements it can land between.
 * `outside` runs when it is let go somewhere else.
 */
export function draggable(grip, source, { zones, outside, label }) {
  grip.classList.add('grip');
  grip.addEventListener('pointerdown', (e) => {
    if (e.button || active) return;
    const from = { x: e.clientX, y: e.clientY };
    let ghost;
    let target;
    let all;
    const mark = document.createElement('span');
    mark.className = 'drop-mark';
    active = true;

    const start = () => {
      const box = source.getBoundingClientRect();
      ghost = document.createElement('div');
      ghost.className = 'ghost';
      ghost.textContent = label;
      document.body.append(ghost);
      source.classList.add('dragged');
      document.body.classList.add('dragging');
      all = zones();
      for (const z of all) z.el.classList.add('zone');
      return box;
    };
    const move = (e) => {
      if (!ghost) {
        if (Math.hypot(e.clientX - from.x, e.clientY - from.y) < 5) return;
        start();
      }
      e.preventDefault();
      ghost.style.translate = `${e.clientX + 12}px ${e.clientY + 8}px`;
      // Near the edge of the window, bring the rest of the page along.
      if (e.clientY < 70) scrollBy(0, -14);
      else if (e.clientY > innerHeight - 70) scrollBy(0, 14);
      const hit = all.find(({ el }) => {
        const r = el.getBoundingClientRect();
        return e.clientX >= r.left - 8 && e.clientX <= r.right + 8 && e.clientY >= r.top - 8 && e.clientY <= r.bottom + 8;
      });
      for (const z of all) z.el.classList.toggle('over', z === hit);
      target = undefined;
      if (!hit) return mark.remove();
      const index = hit.items.filter((el) => {
        const r = el.getBoundingClientRect();
        return hit.vertical ? e.clientY > r.top + r.height / 2 : e.clientY > r.bottom || (e.clientY >= r.top && e.clientX > r.left + r.width / 2);
      }).length;
      mark.classList.toggle('across', Boolean(hit.vertical));
      const next = hit.items[index];
      if (next) next.before(mark);
      else if (hit.items.length) hit.items.at(-1).after(mark);
      else hit.el.append(mark);
      target = { zone: hit, index };
    };
    const end = (e) => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', end);
      removeEventListener('pointercancel', end);
      removeEventListener('keydown', esc);
      active = undefined;
      if (!ghost) return;
      ghost.remove();
      mark.remove();
      source.classList.remove('dragged');
      document.body.classList.remove('dragging');
      for (const z of all) z.el.classList.remove('zone', 'over');
      // The click that follows a drag is not meant for anything.
      addEventListener('click', (c) => (c.stopPropagation(), c.preventDefault()), { capture: true, once: true });
      setTimeout(() => dispatchEvent(new Event('click')));
      if (e.type !== 'pointerup') return;
      if (target) target.zone.drop(target.index);
      else outside?.();
    };
    const esc = (e) => e.key === 'Escape' && end(e);
    addEventListener('pointermove', move, { passive: false });
    addEventListener('pointerup', end);
    addEventListener('pointercancel', end);
    addEventListener('keydown', esc);
  });
}
