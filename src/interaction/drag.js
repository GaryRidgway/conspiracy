// ════════════════════════════════════════════════════════
//  SHARED DRAG — move any node by a handle
// ════════════════════════════════════════════════════════
import './selection.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { commit } from '../core/commit.js';
import { redrawConnectionsFor } from '../nodes/connections.js';
import {
  attachButton, buildSnapCandidates, findSnapTarget, layoutAttachmentsFor,
} from '../nodes/docked-buttons.js';
import { frameContents } from '../nodes/frame.js';
import { scheduleFrameEval } from '../nodes/iframe.js';
import { getNode, nodeEls } from '../nodes/registry.js';
import { state } from '../state.js';
import {
  addToDockTab, dockWorld, inDock, isDockItem, pointerCtx, pointerWorld,
  removeFromDock,
} from '../ui/dock-window.js';
import { world } from '../view/view.js';
import { excludeImmovable } from './keyboard.js';
import { selectedNodes, selectNode } from './selection.js';

export function startNodeDrag(id, el, e) {
  if (e.button !== 0) return;
  // An ITEM tab's node has no world position — the panel lays it out — so
  // there is nothing for a drag to move. Undock it to get it back on the
  // board (the header button, or its own menu).
  if (isDockItem(id)) return;
  e.preventDefault();
  // Return keyboard focus to the page so a follow-up ⌘/Ctrl+Z reaches us.
  // An embedded page (e.g. Google Docs) can hold focus inside its <iframe>,
  // which would otherwise swallow the shortcut; a focused text field would
  // send it to native text undo. The drag's preventDefault keeps that focus,
  // so blur it explicitly.
  const ae = document.activeElement;
  if (ae && ae.blur && (ae.tagName === 'IFRAME' || ae.isContentEditable ||
      ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) ae.blur();
  // selection was set by the node's capture-phase pointerdown; if this node
  // isn't in the selection (edge case), fall back to selecting just it —
  // unless Shift is held: then that handler just toggled it OUT, and
  // re-selecting it alone would collapse the rest of the selection.
  if (!selectedNodes.has(id)) {
    if (e.shiftKey) return;
    selectNode(id);
  }

  // move every selected node together — and a frame set to move its
  // contents also carries whatever sits fully inside it right now
  const carried = new Set(selectedNodes);
  // A docked frame can't carry anything, so drop those owners before expanding…
  if (state.dock) for (const t of state.dock.tabs) carried.delete(t.nodeId);
  for (const nid of [...carried]) {
    const n = getNode(nid);
    if (n && n.data.kind === 'frame' && n.data.moveContents) {
      for (const cid of frameContents(nid)) carried.add(cid);
    }
  }
  // …and apply the exclusions again AFTER, so nothing the expansion added
  // slips past: immovable while docked — a REGION's rect anchors its tab's
  // contents, and an ITEM has no world coordinates at all
  excludeImmovable(carried);
  const movers = [...carried].map((nid) => {
    const d = getNode(nid).data;
    return { nid, d, ox: d.x, oy: d.y, el: nodeEls.get(nid) };
  });
  // pointerWorld (not toWorld): the drag may start in — or cross into — the
  // docked panel; both windows share world units, so the delta math is
  // uniform and a drop over the other window lands where the cursor points
  const start = pointerWorld(e);
  const pid = e.pointerId;      // a second finger must never steer this drag
  let moved = false;
  let dragCtx = pointerCtx(e.clientX, e.clientY);
  movers.forEach((m) => m.el.classList.add('dragging'));
  state.dragSizeCache = new Map();    // sizes are frozen for the gesture — see nodeGeom
  const moverIds = movers.map((m) => m.nid);

  // a single dragged free button can dock: track the zone under it live.
  // Every other node's position is static for the gesture's duration, so
  // the candidate zones are computed once here rather than per move.
  const snapButton = movers.length === 1 && movers[0].d.kind === 'button' &&
    !movers[0].d.attachedTo ? movers[0].nid : null;
  const snapCandidates = snapButton ? buildSnapCandidates(snapButton) : null;
  let snapTarget = null;
  const setSnapTarget = (tid) => {
    if (snapTarget === tid) return;
    const prev = snapTarget && nodeEls.get(snapTarget);
    if (prev) prev.classList.remove('snap-target');
    snapTarget = tid;
    const next = snapTarget && nodeEls.get(snapTarget);
    if (next) next.classList.add('snap-target');
  };

  const onMove = (ev) => {
    if (ev.pointerId !== pid) return;
    const now = pointerWorld(ev);
    // the ghost follows the cursor across windows: without this, dragging
    // toward the panel leaves the element rendering in its OLD window (at
    // the region's canvas coordinates — visually "wrapped" away from the
    // cursor). Reparent on crossing so it stays under the pointer.
    const pctx = pointerCtx(ev.clientX, ev.clientY);
    if (pctx !== dragCtx) {
      dragCtx = pctx;
      const w = pctx === 'dock' ? dockWorld : world;
      for (const m of movers) if (m.el.parentElement !== w) w.appendChild(m.el);
    }
    const dx = Math.round(now.x - start.x), dy = Math.round(now.y - start.y);
    // Positions first, then redraws, then the one measuring pass below
    // (layoutAttachmentsFor). Redraws read only cached sizes (dragSizeCache)
    // and record x/y, so they force no layout — a frame measures once.
    for (const m of movers) {
      m.d.x = m.ox + dx; m.d.y = m.oy + dy;
      m.el.style.left = m.d.x + 'px';
      m.el.style.top = m.d.y + 'px';
    }
    for (const m of movers) redrawConnectionsFor(m.nid);
    if (dx || dy) moved = true;
    // docked buttons ride along live — but only assemblies whose ROOT is
    // being dragged can move (topology is frozen until the drop), so skip
    // the full-board pass and re-derive just those
    layoutAttachmentsFor(moverIds);
    // snap zones only make sense in the window the pointer is actually in
    if (snapButton) setSnapTarget(pctx === (inDock(snapButton) ? 'dock' : 'main') ? findSnapTarget(snapButton, snapCandidates) : null);
    scheduleFrameEval();
  };
  const onUp = (ev) => {
    if (ev.pointerId !== pid) return;
    state.dragSizeCache = null;   // before the drop acts: docking/committing can resize
    movers.forEach((m) => m.el.classList.remove('dragging'));
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    if (snapButton && snapTarget) { attachButton(snapButton, snapTarget); moved = true; }
    setSnapTarget(null);
    // membership follows the DROP gesture, and the drop position is LAW —
    // the panel is a free work surface (membership is sticky, so nothing
    // needs to sit inside the frame's rect): released over the panel →
    // join the active tab right where it landed; over the canvas → leave
    if (moved && state.dock) {
      if (pointerCtx(ev.clientX, ev.clientY) === 'dock') addToDockTab(movers.map((m) => m.nid));
      else removeFromDock(movers.map((m) => m.nid));
    }
    if (moved) commit();
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
}
