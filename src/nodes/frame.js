// ════════════════════════════════════════════════════════
//  FRAME NODE — a named region of the board (Miro-style frame): sits behind
//  everything, its interior is click-through, and only the title tab and
//  resize handle are interactive. Linkable like any node (deep links,
//  buttons, ⌘K). data: { kind:'frame', x, y, w, h, title, moveContents? }.
// ════════════════════════════════════════════════════════
import '../ui/dock-window.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { commit } from '../core/commit.js';
import { startNodeDrag } from '../interaction/drag.js';
import { nodePointerSelect, selectNode } from '../interaction/selection.js';
import { state } from '../state.js';
import { renderCard } from '../ui/color-filter.js';
import { addToDockTab, dockMembers, isDockTab, pointerWorld, worldFor } from '../ui/dock-window.js';
import { copyNodeLink } from '../view/fit.js';
import { hydrateAll } from '../view/hydration.js';
import { applyNodeColor } from './card.js';
import { redrawConnectionsFor } from './connections.js';
import { newId, nodeEls, nodeGeom } from './registry.js';
import { beginRename, makeRenamable } from './rename.js';

export function renderFrameNode(id) {
  const data = state.board.cards[id];
  let el = nodeEls.get(id);
  if (!el) {
    el = document.createElement('div');
    el.className = 'node frame-node';
    el.dataset.id = id;
    // Edge/corner handles come before the tab so the tab paints over the
    // north strip where they meet. SE keeps its own class (the visible
    // bracket other corners mirror via .edge-*).
    el.innerHTML = `
        ${['n', 's', 'e', 'w', 'nw', 'ne', 'sw'].map((d) =>
          `<div class="frame-edge edge-${d}" data-dir="${d}"></div>`).join('')}
        <div class="frame-tab">
          <span class="frame-name" title="Double-click to rename" spellcheck="false"></span>
          <button class="copy-link icon-btn" title="Copy link to this frame"><span class="icon icon-tag"></span></button>
        </div>
        <div class="frame-resize" data-dir="se" title="Resize"></div>`;
    worldFor(id).appendChild(el);
    nodeEls.set(id, el);
    wireFrameNode(id, el);
    // no ports: arrows connect ideas, not regions
  }
  el.style.left = data.x + 'px';
  el.style.top = data.y + 'px';
  el.style.width = data.w + 'px';
  el.style.height = data.h + 'px';
  applyNodeColor(el, data.color);
  el.classList.toggle('frame-docked', isDockTab(id));
  const nameEl = el.querySelector('.frame-name');
  if (document.activeElement !== nameEl) nameEl.textContent = data.title || 'Frame';
  return el;
}

function wireFrameNode(id, el) {
  el.addEventListener('pointerdown', (e) => nodePointerSelect(id, e), true);

  const tab = el.querySelector('.frame-tab');
  const nameEl = el.querySelector('.frame-name');
  tab.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    if (nameEl.isContentEditable) return;
    // while docked, the region's coordinates anchor the panel's contents —
    // moving or resizing it would eject everything; undock first
    if (isDockTab(id)) return;
    startNodeDrag(id, el, e);
  });
  makeRenamable(nameEl, {
    onInput: (v) => { if (!state.board.cards[id]) return; state.board.cards[id].title = v; commit({ coalesce: true, affects: { ids: [id], color: false } }); },
    onCommit: (v) => { if (!state.board.cards[id]) return; state.board.cards[id].title = v; renderFrameNode(id); commit(); },
  });
  el.querySelector('.copy-link').addEventListener('click', (e) => {
    e.stopPropagation();
    copyNodeLink(id, e.currentTarget);
  });

  makeBoxResizable(id, el, {
    selector: '.frame-edge, .frame-resize',
    minW: 200, minH: 140,
    blocked: () => isDockTab(id),   // docked: rect is the panel's anchor
    onResize: () => redrawConnectionsFor(id),
  });
}

// ── 8-way box resize, shared by frames and image nodes. (The embed node's
// single-corner makeResizable stays separate: it re-lays out a live page on
// every move, and it resizes a board.iframes record, not a card.) ──
export function makeBoxResizable(id, el, opts) {
  for (const handle of el.querySelectorAll(opts.selector)) {
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (opts.blocked && opts.blocked()) return;
      e.preventDefault();
      e.stopPropagation();
      selectNode(id);
      const dir = handle.dataset.dir;
      const data = state.board.cards[id];
      if (!data) return;
      const start = pointerWorld(e);
      const pid = e.pointerId;
      const o = { x: data.x, y: data.y, w: data.w, h: data.h };
      const aspect = o.w / Math.max(1, o.h);
      let moved = false;
      if (opts.onStart) opts.onStart();
      const onMove = (ev) => {
        if (ev.pointerId !== pid) return;
        const now = pointerWorld(ev);
        const dx = now.x - start.x, dy = now.y - start.y;
        // One aspect ratio to hold for this frame of the drag, or null for a
        // free rect — the caller decides from the direction and the live
        // modifier state, so "which key means what" lives with the node type
        // rather than in here. The dominant delta drives the other dimension,
        // so the pointer stays on the edge it grabbed.
        const lock = opts.lockAspect ? opts.lockAspect(ev, dir, aspect) : null;
        // Measure the drag from a rect that ALREADY holds the ratio. A locked
        // drag can only ever land on its own ratio, so deltas taken from a free
        // starting rect spend their opening stretch walking to it and buy
        // nothing: hold the square lock on a 240×120 crop window and the box has
        // to become 120×120, so the first 120px of horizontal drag lands on
        // 120×120 whichever way it goes — both directions identical, the handle
        // dead — while the other axis, already on ratio, tracks the pointer from
        // the first pixel. One axis live and one numb is the report this came
        // from. `base` is the largest ratio-holding rect INSIDE the start, so the
        // snap to ratio happens once, up front, and every pixel after it moves
        // something. (Unlocked, and on an ordinary resize where the lock IS the
        // box's own ratio, base is the start — nothing changes.)
        const base = !lock || Math.abs(o.w - o.h * lock) < 0.5 ? o
          : o.w > o.h * lock ? { w: o.h * lock, h: o.h } : { w: o.w, h: o.w / lock };
        let w = dir.includes('e') ? base.w + dx : dir.includes('w') ? base.w - dx : base.w;
        let h = dir.includes('s') ? base.h + dy : dir.includes('n') ? base.h - dy : base.h;
        // What the pointer asked for on each axis independently, kept aside
        // before the ratio lock overwrites one of them: a clamp that finds the
        // dominant axis blocked needs to know what the OTHER axis wanted, or
        // that half of the movement is simply lost (see clampCropBox).
        const want = { w, h };
        if (lock) {
          if (Math.abs(w - base.w) >= Math.abs(h - base.h)) h = w / lock; else w = h * lock;
          // Floor the PAIR, not each axis: clamping one side up to the minimum on
          // its own breaks the very ratio the user is holding a key to keep, so a
          // locked crop dragged down to the limit would go square on them. The
          // floor is the smallest rect ON this ratio that clears both minimums —
          // a rect rather than a scale factor because a drag that runs the size
          // straight through zero has no factor to give.
          const fw = Math.max(opts.minW, opts.minH * lock);
          if (!(w >= fw)) { w = fw; h = fw / lock; }   // !( ) so NaN floors too
        }
        data.w = Math.max(opts.minW, Math.round(w));
        data.h = Math.max(opts.minH, Math.round(h));
        // West/north sides move x/y with the size so the opposite edge stays
        // pinned (a frame's contents keep their world positions).
        if (dir.includes('w')) data.x = o.x + o.w - data.w;
        if (dir.includes('n')) data.y = o.y + o.h - data.h;
        // One bag rather than a positional tail: this list has grown twice, and
        // both times a wrapper that named its parameters silently dropped the new
        // one — a fix that then looked like it did nothing at all.
        if (opts.clamp) opts.clamp(data, o, { dir, lock, want, base });
        el.style.left = data.x + 'px';
        el.style.top = data.y + 'px';
        el.style.width = data.w + 'px';
        el.style.height = data.h + 'px';
        if (opts.onResize) opts.onResize(data);
        moved = true;
      };
      const onUp = (ev) => {
        if (ev.pointerId !== pid) return;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        if (opts.onEnd) opts.onEnd();
        if (moved) commit();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
  }
}

export function createFrameNode(worldX, worldY, opts) {   // opts: see createCard
  const id = newId('c_');
  state.board.cards[id] = { kind: 'frame', x: Math.round(worldX), y: Math.round(worldY), w: 640, h: 400, title: 'Frame' };
  if (opts && opts.intoDock) addToDockTab([id]);
  commit();
  const el = renderCard(id);
  selectNode(id);
  beginRename(el.querySelector('.frame-name'));
  return id;
}

// The frame marked (via right-click) as the board's default view — what the
// Reset button frames instead of snapping to the origin. Stored as a field
// ON the frame's record, never a top-level board field: top-level fields are
// dropped by deployed clients' mergeBoards (see ARCHITECTURE.md). Lowest id
// wins if a merge ever leaves two frames flagged, so every device agrees.
export function homeFrameId() {
  let best = null;
  for (const [id, c] of Object.entries(state.board.cards)) {
    if (c.kind === 'frame' && c.homeView && (!best || id < best)) best = id;
  }
  return best;
}

// Ids of nodes sitting fully inside the frame's rectangle — what a
// "moves its contents" frame carries along when dragged.
export function frameContents(frameId) {
  hydrateAll();          // carries DATA along on drag — must see every node
  const fg = nodeGeom(frameId);
  if (!fg) return [];
  const out = [];
  // Only the frame's own window — the canvas, or the one panel tab it sits in.
  // A docked tab's members keep world coordinates (stowed, not moved), so a
  // canvas frame overlapping that spot used to sweep them out of the panel;
  // and a docked frame's own hidden canvas element is chrome, not content.
  const home = dockMembers.get(frameId);
  for (const nid of nodeEls.keys()) {
    if (nid === frameId || dockMembers.get(nid) !== home || isDockTab(nid)) continue;
    const g = nodeGeom(nid);
    if (g && g.x >= fg.x && g.y >= fg.y && g.x + g.w <= fg.x + fg.w && g.y + g.h <= fg.y + fg.h) out.push(nid);
  }
  return out;
}
