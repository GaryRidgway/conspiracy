// ════════════════════════════════════════════════════════
//  PORTS — hover a node to reveal handles; drag one to a
//  target node to create a connection (Miro / FigJam model)
// ════════════════════════════════════════════════════════
import '../interaction/drag.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { dockSvg, inDock, pointerWorld } from '../ui/dock-window.js';
import { svg, SVGNS } from '../view/view.js';
import { borderPoint, createConnection } from './connections.js';
import { nodeGeom } from './registry.js';

// Reveal radius around each handle, in screen px (zoom-independent feel).
const PORT_NEAR_PX = 48;
export function addPorts(el, id) {
  const ports = [];
  for (const side of ['top', 'right', 'bottom', 'left']) {
    const port = document.createElement('div');
    port.className = 'port ' + side;
    port.dataset.side = side;
    port.addEventListener('pointerdown', (e) => startConnectionDrag(id, e));
    el.appendChild(port);
    ports.push(port);
  }
  // A handle lights only while the cursor is near it (CSS keeps them all
  // grabbable on hover regardless) — all four lit on every hover reads as
  // permanent chrome on a busy board.
  el.addEventListener('pointermove', (e) => {
    // mid-drag, skip the getBoundingClientRect (it would force a layout on
    // the frame the drag's writes just dirtied). Clear any lit port first,
    // though: a handle lit while grabbing the card would otherwise stay
    // stuck on through the whole drag — and a visible port inflates the
    // node's nodeVisualGeom bounds, throwing off a later fly-to.
    if (el.classList.contains('dragging')) {
      for (const p of ports) p.classList.remove('near');
      return;
    }
    const r = el.getBoundingClientRect();
    const mx = r.left + r.width / 2, my = r.top + r.height / 2;
    const at = { top: [mx, r.top], right: [r.right, my], bottom: [mx, r.bottom], left: [r.left, my] };
    for (const p of ports) {
      const [px, py] = at[p.dataset.side];
      p.classList.toggle('near', Math.hypot(e.clientX - px, e.clientY - py) < PORT_NEAR_PX);
    }
  });
  el.addEventListener('pointerleave', () => { for (const p of ports) p.classList.remove('near'); });
}

function startConnectionDrag(fromId, e) {
  if (e.button !== 0) return;
  // No anchor, no connection: the rubber band has to start at the source's
  // border, and a node with no geometry (an item tab's, laid out by the
  // panel) has no border in world space to leave from. Its ports are hidden
  // for the same reason, so this is the belt to that braces.
  if (!nodeGeom(fromId)) return;
  e.preventDefault();
  e.stopPropagation();
  const pid = e.pointerId;

  const temp = document.createElementNS(SVGNS, 'path');
  temp.setAttribute('class', 'conn-temp');
  temp.setAttribute('marker-end', 'url(#arrow)');
  (inDock(fromId) ? dockSvg : svg).appendChild(temp);   // draw in the source's window

  // A target needs a border to land on, same as the source above: an item
  // tab's node has none in world space, and an arrow to it would be saved
  // but never drawn. Hover and drop share this so they can't disagree.
  const targetAt = (ev) => {
    const under = document.elementFromPoint(ev.clientX, ev.clientY);
    const t = under && under.closest('.node');
    return t && t.dataset.id !== fromId && nodeGeom(t.dataset.id) ? t : null;
  };
  let hoverEl = null;
  const setHover = (el) => {
    if (hoverEl === el) return;
    if (hoverEl) hoverEl.classList.remove('drop-target');
    hoverEl = el;
    if (hoverEl) hoverEl.classList.add('drop-target');
  };

  const onMove = (ev) => {
    if (ev.pointerId !== pid) return;
    const w = pointerWorld(ev);
    const g = nodeGeom(fromId);
    const a = borderPoint(g, w.x, w.y);
    temp.setAttribute('d', `M${a.x},${a.y} L${w.x},${w.y}`);

    setHover(targetAt(ev));
  };
  const onUp = (ev) => {
    if (ev.pointerId !== pid) return;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    temp.remove();
    setHover(null);
    const target = targetAt(ev);
    if (target) createConnection(fromId, target.dataset.id);
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
}
