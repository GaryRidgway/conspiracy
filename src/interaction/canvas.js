// ════════════════════════════════════════════════════════
//  CANVAS PAN / BOX-SELECT / WHEEL / DOUBLE-CLICK — pan by Space+drag,
//  middle-drag or wheel; left-drag on empty canvas box-selects. A pan
//  commits with {viewportOnly:true} so the view never bumps `version`, and
//  every helper takes a `ctx` because the docked frame window reuses all of
//  them against its own viewport.
// ════════════════════════════════════════════════════════
import '../view/hydration.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { commit } from '../core/commit.js';
import { MAX_ZOOM, MIN_ZOOM, ZOOM_SPEED } from '../core/constants.js';
import { exitInteract } from '../nodes/iframe.js';
import { getNode, nodeEls, nodeGeom } from '../nodes/registry.js';
import { state } from '../state.js';
import {
  activeDockTab, applyCtxViewport, applyDockViewport, ctxOrigin, ctxToWorld,
  ctxViewport, dockItemShowing, dockSvg, dockViewport, dockWorld,
  inActiveDock, inDock, isRegionTab,
} from '../ui/dock-window.js';
import { markPanActive, svg, viewport, world } from '../view/view.js';
import { clearSelection, selectedNodes, setSelection } from './selection.js';

// Pan: hold Space + drag (anywhere), middle-mouse drag, or scroll/two-finger.
// Box-select: left-drag on empty canvas.
const selectionBox = document.createElement('div');
selectionBox.id = 'selection-box';
selectionBox.className = 'hidden';
document.body.appendChild(selectionBox);

// opts.clearOnTap: touch pans where the mouse box-selects, so the touch
// caller re-creates "tap empty space to deselect" here. Only a genuine
// pointerup counts — a pointercancel is the view reclaiming the finger
// (pinch/long-press), and deselecting then would be a surprise.
export function startPan(e, opts = {}) {
  exitInteract();
  const ctx = opts.ctx || 'main';
  const vpEl = ctx === 'dock' ? dockViewport : viewport;
  const vp = ctxViewport(ctx);
  vpEl.classList.add('panning');
  const startX = e.clientX, startY = e.clientY;
  const pid = e.pointerId;
  const ox = vp.x, oy = vp.y;
  let moved = false;
  const onMove = (ev) => {
    if (ev.pointerId !== pid) return;
    vp.x = ox + (ev.clientX - startX);
    vp.y = oy + (ev.clientY - startY);
    applyCtxViewport(ctx);
    if (ctx === 'main') markPanActive();
    moved = true;
  };
  const onUp = (ev) => {
    if (ev.pointerId !== pid) return;
    vpEl.classList.remove('panning');
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    if (moved) commit({ viewportOnly: true });
    else if (opts.clearOnTap && ev.type === 'pointerup') clearSelection();
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
}

function rectsOverlap(ax, ay, aw, ah, bx, by, bw, bh) {
  return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;
}
// opts.onTap: replaces the plain-click default (clear selection) — the touch
// long-press marquee uses it to open the canvas menu on press-without-drag.
export function startBoxSelect(e, opts = {}) {
  exitInteract();
  const ctx = opts.ctx || 'main';
  const vpEl = ctx === 'dock' ? dockViewport : viewport;
  if (!e.shiftKey) clearSelection();
  const baseSel = new Set(selectedNodes);
  const sx = e.clientX, sy = e.clientY;
  const pid = e.pointerId;
  let moved = false;
  // collapse to a zero-size rect at the start point BEFORE showing, so the
  // previous selection's rectangle never flashes
  selectionBox.style.left = sx + 'px'; selectionBox.style.top = sy + 'px';
  selectionBox.style.width = '0px'; selectionBox.style.height = '0px';
  selectionBox.classList.remove('hidden');
  vpEl.classList.add('selecting');
  const onMove = (ev) => {
    if (ev.pointerId !== pid) return;
    const x = Math.min(sx, ev.clientX), y = Math.min(sy, ev.clientY);
    const w = Math.abs(ev.clientX - sx), h = Math.abs(ev.clientY - sy);
    selectionBox.style.left = x + 'px'; selectionBox.style.top = y + 'px';
    selectionBox.style.width = w + 'px'; selectionBox.style.height = h + 'px';
    if (w > 3 || h > 3) moved = true;
    const a = ctxToWorld(ctx, x, y), b = ctxToWorld(ctx, x + w, y + h);   // box in world coords
    const sel = new Set(baseSel);
    for (const id of nodeEls.keys()) {
      if ((ctx === 'dock' ? !inActiveDock(id) : inDock(id))) continue;   // marquee stays in its window
      if (isRegionTab(id)) continue;                    // docked outlines are stowed chrome

      const g = nodeGeom(id);
      if (!g) continue;
      // frames span whole regions — mere overlap would grab them (and drag
      // their contents) on almost any marquee, so a frame joins only when
      // the box swallows it whole
      const n = getNode(id);
      if (n && n.data.kind === 'frame') {
        if (g.x >= a.x && g.y >= a.y && g.x + g.w <= b.x && g.y + g.h <= b.y) sel.add(id);
      } else if (rectsOverlap(g.x, g.y, g.w, g.h, a.x, a.y, b.x - a.x, b.y - a.y)) {
        sel.add(id);
      }
    }
    setSelection([...sel]);
  };
  const onUp = (ev) => {
    if (ev.pointerId !== pid) return;
    selectionBox.classList.add('hidden');
    vpEl.classList.remove('selecting');
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    // A cancel is the gesture being taken away (a second finger starting a
    // pinch, the OS claiming the touch), never a tap — as in startPan.
    if (!moved && ev.type === 'pointerup') {
      if (opts.onTap) opts.onTap();
      else if (!e.shiftKey) clearSelection();   // a plain click on empty space
    }
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
}

// Space-drag pans anywhere — capture phase so it beats node drag/select.
viewport.addEventListener('pointerdown', (e) => {
  if (state.spaceHeld && e.button === 0) { e.preventDefault(); e.stopPropagation(); startPan(e); }
}, true);

// Empty-canvas gestures: middle-drag pans, left-drag box-selects.
// A finger pans — the marquee lives behind long-press (see TOUCH GESTURES).
viewport.addEventListener('pointerdown', (e) => {
  if (e.target !== viewport && e.target !== world && e.target !== svg) return;
  if (e.button === 1) { e.preventDefault(); startPan(e); return; }
  if (e.pointerType === 'touch') { startPan(e, { clearOnTap: true }); return; }
  if (e.button !== 0 || state.spaceHeld) return;
  startBoxSelect(e);
});

// ── The docked panel is a second window: same gesture grammar, its own
//    viewport. Handlers mirror the canvas ones with ctx:'dock'. ──
const dockEmpty = (t) => t === dockViewport || t === dockWorld || t === dockSvg;
dockViewport.addEventListener('pointerdown', (e) => {
  if (dockItemShowing()) return;     // an item tab has no camera to move
  if (state.spaceHeld && e.button === 0) { e.preventDefault(); e.stopPropagation(); startPan(e, { ctx: 'dock' }); }
}, true);
dockViewport.addEventListener('pointerdown', (e) => {
  if (!dockEmpty(e.target)) return;
  if (e.button === 1) { e.preventDefault(); startPan(e, { ctx: 'dock' }); return; }
  if (e.pointerType === 'touch') { startPan(e, { ctx: 'dock', clearOnTap: true }); return; }
  if (e.button !== 0 || state.spaceHeld) return;
  startBoxSelect(e, { ctx: 'dock' });
});
let dockWheelRAF = 0;
dockViewport.addEventListener('wheel', (e) => {
  if (!state.dock || dockItemShowing()) return;   // no camera; let the item scroll itself
  e.preventDefault();
  exitInteract();
  const v = activeDockTab().viewport;
  if (e.ctrlKey) {   // ctrl+scroll / trackpad pinch zooms about the cursor
    const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, v.zoom * Math.exp(-e.deltaY * ZOOM_SPEED)));
    if (next === v.zoom) return;
    const w = ctxToWorld('dock', e.clientX, e.clientY);
    const o = ctxOrigin('dock');
    v.zoom = next;
    v.x = (e.clientX - o.x) - w.x * next;
    v.y = (e.clientY - o.y) - w.y * next;
    applyDockViewport();
    commit({ viewportOnly: true });
    return;
  }
  v.x -= e.deltaX;
  v.y -= e.deltaY;
  if (!dockWheelRAF) {
    dockWheelRAF = requestAnimationFrame(() => {
      dockWheelRAF = 0;
      applyDockViewport();
      commit({ viewportOnly: true });
    });
  }
}, { passive: false });
