// ════════════════════════════════════════════════════════
//  VIEW LAYER — one CSS transform on #world is the camera, and toWorld()
//  is its only inverse. Nearly every choice here is repaint cost: the grid
//  moves by transform rather than background-position, and #world is
//  promoted to a GPU layer only while panning — never while scaling, or
//  the text bitmap-blurs.
// ════════════════════════════════════════════════════════
import '../core/undo.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { commit } from '../core/commit.js';
import { MAX_ZOOM, MIN_ZOOM } from '../core/constants.js';
import { scheduleFrameEval } from '../nodes/iframe.js';
import { state } from '../state.js';
import { announce } from '../ui/announce.js';
import { repositionTextToolbar } from '../ui/rich-text.js';

export const viewport = document.getElementById('viewport');
export const world = document.getElementById('world');
const coordsEl = document.getElementById('coords');
const saveStateEl = document.getElementById('saveState');
const zoomValEl = document.getElementById('zoomReset');

// Dotted grid layer. It's a viewport-sized element moved by transform (GPU)
// rather than a background-position on #viewport — panning a full-screen
// background-position repaints the whole screen every frame, which is the
// dominant per-frame cost during a pan. Since the pattern repeats every tile,
// we only translate it by the sub-tile remainder; a one-tile overhang keeps
// it covering the edges. background-size changes only on zoom (not per pan).
const grid = document.createElement('div');
grid.id = 'grid';
viewport.insertBefore(grid, world);
const GRID_INSET = 160;   // must match #grid's `inset: -160px` in styles.css

let lastTile = 0;
export function applyViewport() {
  const { x, y, zoom } = state.board.viewport;
  world.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
  // Grid: move by transform (GPU) using the sub-tile remainder; resize only
  // when zoom changes it. Avoids a full-screen background repaint per pan.
  // GRID_INSET compensates for #grid's negative inset so the pattern's screen
  // phase is exactly (x mod tile) — i.e. the same mapping the world transform
  // uses. Without it the phase carries a fixed -160px error that changes with
  // tile size, so the dots drift (and don't anchor to the cursor) on zoom.
  const tile = 28 * zoom;
  if (tile !== lastTile) { grid.style.backgroundSize = tile + 'px ' + tile + 'px'; lastTile = tile; }
  const phase = (v) => ((((v + GRID_INSET) % tile) + tile) % tile) + 'px';
  grid.style.transform = 'translate(' + phase(x) + ', ' + phase(y) + ')';
  // the WORLD point at the view's top-left — the pan offset alone is in
  // screen pixels and scales with zoom
  const tl = toWorld(0, 0);
  coordsEl.textContent = `x: ${Math.round(tl.x)}  y: ${Math.round(tl.y)}`;
  if (zoomValEl) zoomValEl.textContent = Math.round(zoom * 100) + '%';
  repositionTextToolbar();   // keep the edit toolbar anchored to its card as the view moves
  scheduleFrameEval();   // pan/zoom can bring frames into (or out of) loadable range
}

export function setSaveState(phase) {
  // only announce entering the error state — dirty/saved churn on every
  // commit would spam the live region
  if (phase === 'error' && !saveStateEl.classList.contains('error')) announce('Save failed');
  saveStateEl.className = 'save ' + phase;
  saveStateEl.textContent =
    phase === 'dirty' ? 'saving…' :
    phase === 'error' ? 'save failed' : 'saved';
}

// screen point → world coordinate (inverse of the viewport transform)
export function toWorld(screenX, screenY) {
  const { x, y, zoom } = state.board.viewport;
  return { x: (screenX - x) / zoom, y: (screenY - y) / zoom };
}

// Zoom to a new level while keeping the screen point (cx, cy) fixed.
// While a pan is in flight we promote #world to a GPU layer (<body.panning>).
// Without it, translating #world repaints the whole viewport every frame —
// fine slowly, but a fast trackpad flick jumps a big distance per frame and
// the repaints fall behind (stutter). A composited layer just moves, no
// repaint, at any speed. Zoom demotes it (zoomAround → endPanLayer) so a
// scaled layer never bitmap-blurs the text.
const PAN_SETTLE_MS = 260;    // idle gap after which motion counts as stopped
let panLayerTimer = null;
export function markPanActive() {
  if (world.style.willChange !== 'transform') world.style.willChange = 'transform';
  if (!document.body.classList.contains('panning')) document.body.classList.add('panning');
  clearTimeout(panLayerTimer);
  panLayerTimer = setTimeout(endPanLayer, PAN_SETTLE_MS);
}
export function endPanLayer() {
  clearTimeout(panLayerTimer);
  world.style.willChange = 'auto';
  document.body.classList.remove('panning');
}

export function zoomAround(nextZoom, cx, cy) {
  const zoom = state.board.viewport.zoom;
  const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, nextZoom));
  if (next === zoom) return;
  endPanLayer();                 // never composite while scaling — keep zoom crisp
  const w = toWorld(cx, cy);
  state.board.viewport.zoom = next;
  state.board.viewport.x = cx - w.x * next;
  state.board.viewport.y = cy - w.y * next;
  applyViewport();
  commit({ viewportOnly: true });
}

// ════════════════════════════════════════════════════════
//  SVG CONNECTION LAYER — lives inside #world, so arrows
//  pan/zoom with the transform; we only redraw on node move.
// ════════════════════════════════════════════════════════
export const SVGNS = 'http://www.w3.org/2000/svg';
export const svg = document.createElementNS(SVGNS, 'svg');
svg.id = 'connections';
svg.innerHTML = `
    <defs>
      <marker id="arrow" viewBox="0 0 10 10" refX="8.5" refY="5"
              markerWidth="7" markerHeight="7" orient="auto-start-reverse">
        <path d="M0,0 L10,5 L0,10 z" fill="context-stroke"></path>
      </marker>
    </defs>`;
world.appendChild(svg);
