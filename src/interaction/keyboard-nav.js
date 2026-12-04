// ════════════════════════════════════════════════════════
//  TAB / ARROW NAVIGATION — Tab walks nodes in reading order and
//  arrow keys move to the nearest node in that direction, scrolling
//  the target into view.
// ════════════════════════════════════════════════════════
import '../core/export.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { commit } from '../core/commit.js';
import { nodeEls, nodeGeom } from '../nodes/registry.js';
import { state } from '../state.js';
import { announce } from '../ui/announce.js';
import {
  applyCtxViewport, ctxViewport, dockViewport, inActiveDock, inDock,
  isRegionTab,
} from '../ui/dock-window.js';
import { nodeKind, nodeTitle } from '../ui/rich-text.js';
import { visibleRect } from '../view/fit.js';
import { hydrateAll } from '../view/hydration.js';
import { selectedNodes, selectNode } from './selection.js';

// Nodes in reading order (top-to-bottom, then left-to-right) for Tab nav.
export function orderedNodeIds() {
  hydrateAll();          // Tab order must cover the whole board
  return [...nodeEls.keys()]
    // stowed nodes (inactive dock tabs) are invisible — don't cycle into them;
    // nor into a docked frame, hidden on the canvas but still holding a box
    // (Tab and keyboard connect both read this list)
    .filter((id) => (!inDock(id) || inActiveDock(id)) && !isRegionTab(id))
    .map((id) => ({ id, g: nodeGeom(id) }))
    .filter((o) => o.g)
    .sort((a, b) => (a.g.y - b.g.y) || (a.g.x - b.g.x))
    .map((o) => o.id);
}

// Pan (keeping zoom) just enough to bring a node fully into the visible area.
// Pan (in the node's own window) just enough to bring it into view.
// opts.maxPan caps the pan per call: keyboard nudges pass their own step so
// the viewport FOLLOWS the node at nudge speed instead of jumping the whole
// rescue distance at once when the node starts partly off screen.
export function ensureNodeVisible(id, opts = {}) {
  const g = nodeGeom(id);
  if (!g) return;
  const ctx = inDock(id) ? 'dock' : 'main';
  if (ctx === 'dock' && (!state.dock || state.dock.minimized || !inActiveDock(id))) return;
  const vp = ctxViewport(ctx);
  const z = vp.zoom;
  let r;
  if (ctx === 'dock') {
    const b = dockViewport.getBoundingClientRect();
    r = { x: 0, y: 0, w: b.width, h: b.height };   // panel-relative, like its transform
  } else {
    r = visibleRect();
  }
  const left = g.x * z + vp.x, top = g.y * z + vp.y;
  const right = left + g.w * z, bottom = top + g.h * z;
  let dx = 0, dy = 0;
  if (left < r.x) dx = r.x - left + 20;
  else if (right > r.x + r.w) dx = (r.x + r.w) - right - 20;
  if (top < r.y) dy = r.y - top + 20;
  else if (bottom > r.y + r.h) dy = (r.y + r.h) - bottom - 20;
  if (opts.maxPan != null) {
    dx = Math.max(-opts.maxPan, Math.min(opts.maxPan, dx));
    dy = Math.max(-opts.maxPan, Math.min(opts.maxPan, dy));
  }
  if (dx || dy) { vp.x += dx; vp.y += dy; applyCtxViewport(ctx); commit({ viewportOnly: true }); }
}

export function tabToNode(dir) {
  const order = orderedNodeIds();
  if (!order.length) return;
  const cur = selectedNodes.size === 1 ? [...selectedNodes][0] : null;
  let i;
  if (cur && order.includes(cur)) {
    i = (order.indexOf(cur) + dir + order.length) % order.length;
  } else {
    i = dir > 0 ? 0 : order.length - 1;
  }
  selectNode(order[i]);
  ensureNodeVisible(order[i]);
  announce(`${nodeKind(order[i])} “${nodeTitle(order[i])}”, ${i + 1} of ${order.length}`);
}

// Alt+Arrow: jump selection to the nearest node in that direction. Scored by
// progress along the arrow plus doubled off-axis drift, so a well-aligned
// node beats a slightly-closer diagonal one (the usual spatial-nav weighting).
export function spatialNav(ax, ay) {
  hydrateAll();          // the nearest neighbor may not be rendered yet
  const cur = selectedNodes.size === 1 ? [...selectedNodes][0] : null;
  const cg = cur && nodeGeom(cur);
  if (!cg) { tabToNode(1); return; }   // no anchor: land like Tab does
  const cx = cg.x + cg.w / 2, cy = cg.y + cg.h / 2;
  let best = null, bestScore = Infinity;
  for (const id of nodeEls.keys()) {
    if (id === cur || isRegionTab(id)) continue;   // a docked frame isn't on the canvas
    const g = nodeGeom(id);
    if (!g) continue;
    const dx = (g.x + g.w / 2) - cx, dy = (g.y + g.h / 2) - cy;
    const fwd = dx * ax + dy * ay;
    if (fwd <= 0) continue;             // behind or exactly beside
    const off = Math.abs(dx * ay) + Math.abs(dy * ax);
    const score = fwd + off * 2;
    if (score < bestScore) { bestScore = score; best = id; }
  }
  if (!best) return;                    // edge of the board: stay put
  selectNode(best);
  ensureNodeVisible(best);
  announce(`${nodeKind(best)} “${nodeTitle(best)}”`);
}
