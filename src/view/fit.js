import '../ui/context-menu.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { commit } from '../core/commit.js';
import { MAX_ZOOM, MIN_ZOOM } from '../core/constants.js';
import { selectedNodes, selectNode } from '../interaction/selection.js';
import { pagePath, safeDecode } from '../model/sanitize.js';
import { exitInteract } from '../nodes/iframe.js';
import { getNode, nodeEls, nodeGeom } from '../nodes/registry.js';
import { state } from '../state.js';
import { announce } from '../ui/announce.js';
import {
  activeDockTab, applyDockViewport, dockFitRegion, dockMembers, dockPanel,
  dockViewport, inDock, isDockItem, isRegionTab, setActiveDockTab,
  setDockMinimized,
} from '../ui/dock-window.js';
import { settings } from '../ui/settings.js';
import { ensureNode, hydrateAll } from './hydration.js';
import { applyViewport, toWorld, zoomAround } from './view.js';

// (Cards are added from the left tool palette, not by double-clicking the
// canvas — double-click-create fired accidentally right after a box-select.)

// ════════════════════════════════════════════════════════
//  FIT TO CONTENT — zoom-out-only framing of all nodes
//  (interactive zoom-in is a 90% feature)
// ════════════════════════════════════════════════════════
// The on-screen area not covered by the fixed UI chrome (toolbar on top,
// status/zoom along the bottom). Framing centers within this, not the whole
// window, so nodes don't land behind the toolbar.
export function visibleRect() {
  const tb = document.getElementById('toolbar').getBoundingClientRect();
  const top = tb.bottom + 12;
  const bottomChrome = 52;          // status strip / zoom widget
  // the docked panel covers the right side — frame within what's left
  const dockW = state.dock && !state.dock.minimized ? dockPanel.getBoundingClientRect().width : 0;
  return { x: 0, y: top, w: Math.max(200, innerWidth - dockW), h: Math.max(50, innerHeight - top - bottomChrome) };
}

// A node's full on-screen footprint in world units, INCLUDING children that
// overflow its border box — a frame's title tab rides above the frame, and
// plain nodeGeom would let framing math tuck it under the top toolbar.
// Measured from live client rects (then mapped through toWorld), so it holds
// at any zoom. Invisible hover affordances (ports at opacity 0) are skipped
// so they don't pad every card.
function nodeVisualGeom(id) {
  const el = nodeEls.get(id);
  const g = nodeGeom(id);
  if (!el || !g) return g;
  const r = el.getBoundingClientRect();
  if (!r.width && !r.height) return g;
  let left = r.left, top = r.top, right = r.right, bottom = r.bottom;
  for (const child of el.children) {
    // A crop ghost spans the whole picture, well outside the node — counting it
    // would make Fit and fly-to frame a region that vanishes on Escape.
    if (child.classList.contains('crop-layer')) continue;
    const cr = child.getBoundingClientRect();
    if (!cr.width || !cr.height) continue;
    if (getComputedStyle(child).opacity === '0') continue;
    left = Math.min(left, cr.left); top = Math.min(top, cr.top);
    right = Math.max(right, cr.right); bottom = Math.max(bottom, cr.bottom);
  }
  const a = toWorld(left, top), b = toWorld(right, bottom);
  return { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y };
}

// ── Fly-to ──
// Navigation jumps (frameNode, fit-to-content) cut instantly unless the
// settings toggle turns them into one eased camera move. The world point
// under the view centre and log-zoom are interpolated together so the
// flight reads as a single motion, not a pan fighting a zoom.
export let flyRAF = 0;
function cancelFly() {
  if (!flyRAF) return;
  cancelAnimationFrame(flyRAF);
  flyRAF = 0;
  commit({ viewportOnly: true });   // persist wherever the flight was cut short
}
// any manual input takes the camera back immediately
window.addEventListener('wheel', cancelFly, { capture: true, passive: true });
window.addEventListener('pointerdown', cancelFly, { capture: true });
export function setMainViewport(x, y, zoom) {
  cancelFly();
  const v = state.board.viewport;
  const land = () => { v.x = x; v.y = y; v.zoom = zoom; applyViewport(); commit({ viewportOnly: true }); };
  if (!settings.flyTo || document.hidden ||
      (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches)) { land(); return; }
  const r = visibleRect();
  const px = r.x + r.w / 2, py = r.y + r.h / 2;            // screen anchor
  const z0 = v.zoom, z1 = zoom;
  const c0 = { x: (px - v.x) / z0, y: (py - v.y) / z0 };   // world pt at the anchor now
  const c1 = { x: (px - x) / z1, y: (py - y) / z1 };       // …and once landed
  const dist = Math.hypot(c1.x - c0.x, c1.y - c0.y) * Math.max(z0, z1);
  if (dist < 1 && Math.abs(z1 - z0) < 0.001) { land(); return; }
  const ms = Math.min(650, 350 + dist / 12);               // longer hops get more air time
  let t0 = 0;
  const step = (now) => {
    if (!t0) t0 = now;
    const t = Math.min(1, (now - t0) / ms);
    if (t >= 1) { flyRAF = 0; land(); return; }
    const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;   // easeInOutCubic
    const z = z0 * Math.pow(z1 / z0, e);
    v.x = px - (c0.x + (c1.x - c0.x) * e) * z;
    v.y = py - (c0.y + (c1.y - c0.y) * e) * z;
    v.zoom = z;
    applyViewport();
    flyRAF = requestAnimationFrame(step);
  };
  flyRAF = requestAnimationFrame(step);
}

// Frame a single node: zoom the canvas so it (nearly) fills the visible area,
// centered. With the 1440px logical-width iframes, this reads as a crisp
// full-window view of the embed.
export function frameNode(id) {
  // navigation into the docked window pans the PANEL, not the canvas
  // (activating the owning tab first if it isn't the visible one). A REGION
  // has no element to centre on — it IS the tab's extent, so fit it; a node
  // tab's owner is ordinary panel content and falls through to the centring
  // path below, which is what makes "go to that docked card" land on it.
  if (isRegionTab(id)) { setDockMinimized(false); setActiveDockTab(id); dockFitRegion(); return; }
  // an ITEM (or a button on its tray) fills the panel already: raising its tab
  // is the whole navigation
  if (isDockItem(id)) { setDockMinimized(false); setActiveDockTab(dockMembers.get(id)); return; }
  if (inDock(id)) {
    setDockMinimized(false);
    setActiveDockTab(dockMembers.get(id));
    const g = nodeGeom(id);
    const r = dockViewport.getBoundingClientRect();
    if (!g || !r.width) return;
    const pad = 24;
    // cap at 100%: the panel is a notes/jumplink surface — blowing a small
    // card up to fill it would hide everything around the target
    const zoom = Math.max(MIN_ZOOM, Math.min(1,
      Math.min(r.width / (g.w + pad * 2), r.height / (g.h + pad * 2))));
    activeDockTab().viewport = {
      x: (r.width - g.w * zoom) / 2 - g.x * zoom,
      y: (r.height - g.h * zoom) / 2 - g.y * zoom,
      zoom,
    };
    applyDockViewport();
    commit({ viewportOnly: true });
    return;
  }
  ensureNode(id);        // deep links / jumps can target a pending node
  const g = nodeVisualGeom(id);
  if (!g) return;
  const r = visibleRect();
  const pad = 24;
  const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM,
    Math.min(r.w / (g.w + pad * 2), r.h / (g.h + pad * 2))));
  setMainViewport(
    r.x + r.w / 2 - (g.x + g.w / 2) * zoom,
    r.y + r.h / 2 - (g.y + g.h / 2) * zoom,
    zoom);
}

function nodeLink(id) {
  return location.origin + pagePath(location.pathname) + '#node=' + encodeURIComponent(id);
}
export function copyNodeLink(id, btn) {
  const flash = () => {
    announce('ID copied');
    const icon = btn && btn.querySelector('.icon');
    if (!icon) return;
    icon.classList.replace('icon-tag', 'icon-check');
    setTimeout(() => { icon.classList.replace('icon-check', 'icon-tag'); }, 900);
  };
  const url = nodeLink(id);
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).then(flash, () => fallbackCopy(url, flash));
  } else {
    fallbackCopy(url, flash);
  }
}
function fallbackCopy(text, done) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); if (done) done(); } catch (e) { /* ignore */ }
  ta.remove();
}
// Frame (and select) the node named in the URL hash, e.g. #node=c_a1
export function focusFromHash() {
  const m = location.hash.match(/^#node=(.+)$/);
  if (!m) return;
  const id = safeDecode(m[1]);
  if (id && getNode(id)) { frameNode(id); selectNode(id); }
}

// Step zoom / reset, centered on the visible area. Used by the zoom widget.
export function zoomStep(dir) {
  exitInteract();
  const r = visibleRect();
  zoomAround(state.board.viewport.zoom * (dir > 0 ? 1.25 : 1 / 1.25), r.x + r.w / 2, r.y + r.h / 2);
}
export function zoomTo100() {
  exitInteract();
  const r = visibleRect();
  zoomAround(1, r.x + r.w / 2, r.y + r.h / 2);
}

// Frame a set of nodes in the main view. Shared by Fit (everything) and
// fit-selected, so both land their subject with the same padding and the
// same centring — only the zoom ceiling differs.
function fitToNodes(ids, maxZoom) {
  if (!ids.length) return;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const id of ids) {
    const g = nodeGeom(id);
    if (!g) continue;
    minX = Math.min(minX, g.x); minY = Math.min(minY, g.y);
    maxX = Math.max(maxX, g.x + g.w); maxY = Math.max(maxY, g.y + g.h);
  }
  if (minX === Infinity) return;
  const r = visibleRect();
  const pad = 80;
  const bw = (maxX - minX) + pad * 2;
  const bh = (maxY - minY) + pad * 2;
  // Floored like every other zoom path: below MIN_ZOOM the next zoom-out
  // would clamp UP to it, i.e. "zoom out" would jump in. A board too spread
  // to fit at the floor shows its middle instead of everything.
  const zoom = Math.max(MIN_ZOOM, Math.min(maxZoom, r.w / bw, r.h / bh));
  setMainViewport(
    r.x + (r.w - bw * zoom) / 2 - (minX - pad) * zoom,
    r.y + (r.h - bh * zoom) / 2 - (minY - pad) * zoom,
    zoom);
}

export function fitToContent() {
  exitInteract();
  hydrateAll();          // framing "everything" needs every node's geometry
  // docked-window contents are framed by their panel, not the canvas
  // Never zooms past 100%: "show me everything" is a pull-back, and a board
  // holding one card shouldn't magnify it.
  fitToNodes([...nodeEls.keys()].filter((id) => !inDock(id)), 1);
}

// Fit-selected DOES zoom in — "show me this" is the opposite request, and it's
// the only way to close in on one item without hunting the zoom control.
// Selection is already element-backed (setSelection filters by nodeEls), so
// unlike Fit it needs no hydration pass.
export function fitToSelection() {
  exitInteract();
  const ids = [...selectedNodes].filter((id) => !inDock(id));
  if (!ids.length) { announce('Nothing selected to fit'); return; }
  fitToNodes(ids, MAX_ZOOM);
}
