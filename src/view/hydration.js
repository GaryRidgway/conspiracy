// ════════════════════════════════════════════════════════
//  DEFERRED NODE HYDRATION — first paint renders only what
//  the user can(ish) see; the rest of the board materializes
//  in idle chunks, nearest first. Connections tolerate a
//  pending endpoint (pathBetween → null → no path yet), so
//  arrows to late nodes simply pop in when their end does.
//  RULE: code that needs EVERY node's DOM/geometry calls
//  hydrateAll() first; code that needs one node calls
//  ensureNode(id). Missing a site shows up as a node the
//  user can't Tab to / search / fit — not as data loss
//  (hydration never mutates records).
// ════════════════════════════════════════════════════════
import '../interaction/image-paste.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { updateEmptyState } from '../core/commit.js';
import { exportBoard } from '../core/export.js';
import { deriveDockTabs } from '../core/library.js';
import { markConn, markNode, selectedNodes } from '../interaction/selection.js';
import { redrawConnectionsFor, removeConnEntry, renderConnection } from '../nodes/connections.js';
import { dockRoot, layoutAttachments } from '../nodes/docked-buttons.js';
import { renderIframe, requestIdle, scheduleFrameEval } from '../nodes/iframe.js';
import { exitCrop } from '../nodes/image.js';
import { connEls, getNode, nodeEls } from '../nodes/registry.js';
import { state } from '../state.js';
import { BOARD_LOAD_FAILED, showStorageNotice } from '../sync/drive-sync.js';
import { refreshColorFilter, renderCard } from '../ui/color-filter.js';
import {
  applyDockViewport, inDock, recomputeDockMembers, syncDockPanel,
} from '../ui/dock-window.js';
import { healPins, isPinned, renderPinDock } from '../ui/pin-dock.js';
import { refreshBrokenLinks } from '../ui/rich-text.js';
import { flyRAF } from './fit.js';
import { applyViewport } from './view.js';

export const pendingNodes = new Set();   // ids with data but no DOM yet
let hydrateOrder = [];            // pending ids, nearest-to-viewport first
let hydrateScheduled = false;
const HYDRATE_CHUNK = 24;         // nodes per idle slice

// Cards auto-size, so records without w/h get a generous guess — erring
// big renders a node a beat early, never late.
function estGeom(d) { return { x: d.x, y: d.y, w: d.w || 360, h: d.h || 640 }; }

function nodeNearView(d, marginFrac) {
  const z = state.board.viewport.zoom;
  const g = estGeom(d);
  const left = g.x * z + state.board.viewport.x, top = g.y * z + state.board.viewport.y;
  const mx = innerWidth * marginFrac, my = innerHeight * marginFrac;
  return left < innerWidth + mx && left + g.w * z > -mx &&
         top < innerHeight + my && top + g.h * z > -my;
}

export function renderNodeNow(id) {
  pendingNodes.delete(id);
  if (isPinned(id)) return;         // dock chrome — never materializes on canvas
  if (state.board.cards[id]) { if (!drawNodeSafely(renderCard, id)) return; }
  else if (state.board.iframes[id]) { if (!drawNodeSafely(renderIframe, id)) return; }
  redrawConnectionsFor(id);       // arrows waiting on this endpoint draw now
}

// One node per try. Every full draw (boot, undo, pull, merge, board switch)
// and every lazy hydration loops over records nobody vetted; a throw on one
// used to abort the loop, hiding every node after it — and, mid-hydration,
// breaking Fit, search and Tab, which hydrate first. A failed node is skipped
// (and, already out of pendingNodes, not retried until the next full draw);
// its record is untouched, so nothing is lost.
// A node this call CREATED goes again on failure: it joins the page before its
// body is filled, and a blank but editable copy saved its emptiness over the
// record on the first keystroke. A redraw that fails keeps the last good one.
function drawNodeSafely(render, id) {
  const existed = nodeEls.has(id);
  try { render(id); return true; } catch (err) {
    if (!existed && nodeEls.has(id)) { nodeEls.get(id).remove(); nodeEls.delete(id); }
    console.error('Could not draw ' + id, err);
    showStorageNotice(BOARD_LOAD_FAILED, { label: 'Export', run: exportBoard });
    return false;
  }
}

// A docked group lays out as one unit — hydrating a chip without its card
// (or vice versa) would flash it undocked at its stored position.
export function dockCohort(id) {
  const c = state.board.cards[id];
  const root = (c && c.kind === 'button' && c.attachedTo && dockRoot(id)) || id;
  const ids = [id, root];
  for (const [bid, b] of Object.entries(state.board.cards)) {
    if (b.kind === 'button' && b.attachedTo && dockRoot(bid) === root) ids.push(bid);
  }
  return ids;
}

export function ensureNode(id) {
  if (!pendingNodes.has(id)) return;
  for (const nid of dockCohort(id)) if (pendingNodes.has(nid)) renderNodeNow(nid);
  layoutAttachments();
}

export function hydrateAll() {
  if (!pendingNodes.size) return;
  for (const id of [...pendingNodes]) renderNodeNow(id);
  hydrateOrder = [];
  afterHydration();
}

function afterHydration() {
  layoutAttachments();
  refreshColorFilter();
  scheduleFrameEval();            // fresh iframe nodes join the loading tiers
}

function drainHydration() {
  if (hydrateScheduled || !pendingNodes.size) return;
  hydrateScheduled = true;
  requestIdle(() => {
    hydrateScheduled = false;
    let n = 0;
    while (hydrateOrder.length && n < HYDRATE_CHUNK) {
      const id = hydrateOrder.shift();
      if (!pendingNodes.has(id)) continue;    // ensured/deleted meanwhile
      renderNodeNow(id);
      n++;
    }
    afterHydration();
    if (!hydrateOrder.length && pendingNodes.size) queueHydration();  // stragglers
    else drainHydration();
  });
}

function queueHydration() {
  const cx = innerWidth / 2, cy = innerHeight / 2;
  const z = state.board.viewport.zoom;
  for (const id of [...pendingNodes]) if (!getNode(id)) pendingNodes.delete(id);
  hydrateOrder = [...pendingNodes].map((id) => {
    const g = estGeom(getNode(id).data);
    const fx = (g.x + g.w / 2) * z + state.board.viewport.x;
    const fy = (g.y + g.h / 2) * z + state.board.viewport.y;
    return { id, dist: Math.hypot(fx - cx, fy - cy) };
  }).sort((a, b) => a.dist - b.dist).map((o) => o.id);
  drainHydration();
}

// pan/zoom can expose pending nodes before their idle turn — promote them
// on the same rAF the frame-loading evaluation rides
export function promotePendingInView() {
  if (!pendingNodes.size) return;
  let touched = false;
  let promoted = 0;
  for (const id of [...pendingNodes]) {
    if (flyRAF && promoted >= HYDRATE_CHUNK) break;   // spread a flight's hydration across frames
    const n = getNode(id);
    if (!n) { pendingNodes.delete(id); continue; }
    if (nodeNearView(n.data, 0.25)) { renderNodeNow(id); touched = true; promoted++; }
  }
  if (touched) { layoutAttachments(); refreshColorFilter(); }
}

export function renderAll() {
  healPins();                                  // stale pins from a shrunk allowlist
  pendingNodes.clear();
  recomputeDockMembers();                      // sticky sets → parents, pre-render
  for (const id of Object.keys(state.board.cards)) {
    if (isPinned(id)) continue;                // lives in the pin dock, not the canvas
    if (inDock(id) || nodeNearView(state.board.cards[id], 0.5)) drawNodeSafely(renderCard, id);
    else pendingNodes.add(id);
  }
  for (const id of Object.keys(state.board.iframes)) {
    if (inDock(id) || nodeNearView(state.board.iframes[id], 0.5)) drawNodeSafely(renderIframe, id);
    else pendingNodes.add(id);
  }
  // connections after nodes exist so geometry is available; entries are
  // cheap and pathBetween skips pending endpoints until they hydrate
  for (const id of Object.keys(state.board.connections)) renderConnection(id);
  // transform FIRST: layoutAttachments positions frame-docked buttons from
  // the tab's client rect via toWorld (model viewport) — measuring under a
  // stale DOM transform writes them to garbage coordinates until the next
  // layout pass (the "docked button missing until the frame moves" bug)
  applyViewport();
  applyDockViewport();
  recomputeDockMembers();                      // classes/parents after the render pass
  syncDockPanel();
  layoutAttachments();                         // classes + any layout drift
  refreshColorFilter();
  renderPinDock();
  queueHydration();
}

// Sync the DOM to the current board WITHOUT tearing everything down:
// existing nodes are updated in place (so a moved iframe keeps its loaded
// page — no reload), only added/removed nodes are created/destroyed.
// Used by undo/redo and import. Viewport is left as-is.
export function reconcileToBoard() {
  // Every caller here replaces content wholesale — undo, import, a Drive pull,
  // a merge, a board switch. A crop session's ghost was derived from a box that
  // may no longer exist, so the mode can't survive any of them.
  exitCrop();
  for (const id of [...nodeEls.keys()]) {
    // gone from the data, or pinned (undo/remote can flip the flag): either
    // way the node no longer belongs on the canvas
    if ((!state.board.cards[id] && !state.board.iframes[id]) || isPinned(id)) {
      nodeEls.get(id).remove(); nodeEls.delete(id);
      if (state.interactiveId === id) state.interactiveId = null;
    }
  }
  for (const id of [...connEls.keys()]) {
    if (!state.board.connections[id]) removeConnEntry(id);
  }
  // Ids still waiting to draw from the OLD content (a board switch mid-
  // hydration, a merge deleting an undrawn node) have no record any more;
  // queueHydration below would read them and throw, aborting the caller.
  for (const id of [...pendingNodes]) {
    if ((!state.board.cards[id] && !state.board.iframes[id]) || isPinned(id)) pendingNodes.delete(id);
  }
  // existing nodes update in place (undo/redo touches few); only NEW
  // off-screen nodes defer — e.g. switching to a big board hydrates lazily
  // docked frames are real content now (dockMembers) — re-derive tabs from
  // whatever the cards say, so undo/redo/remote merge can add or drop a
  // dock exactly like any other content change
  state.dock = deriveDockTabs(state.dock);
  recomputeDockMembers();          // sets first (parents drive rendering)…
  for (const id of Object.keys(state.board.cards)) {
    if (isPinned(id)) continue;
    if (inDock(id) || nodeEls.has(id) || nodeNearView(state.board.cards[id], 0.5)) drawNodeSafely(renderCard, id);
    else pendingNodes.add(id);
  }
  for (const id of Object.keys(state.board.iframes)) {
    if (inDock(id) || nodeEls.has(id) || nodeNearView(state.board.iframes[id], 0.5)) drawNodeSafely(renderIframe, id);
    else pendingNodes.add(id);
  }
  for (const id of Object.keys(state.board.connections)) renderConnection(id);
  applyViewport();                 // before layoutAttachments — see renderAll
  // …and the PANEL's transform too, for the same reason renderAll applies
  // both: a reconcile can bring a dock into existence (a pull delivering the
  // frames, a redo re-docking one) or switch which tab is active, and the
  // panel would otherwise keep whatever transform was last applied — identity,
  // if there was no dock at boot. The tab's stored pan/zoom is restored in the
  // model by deriveDockTabs (BOARD STORAGE); this is what paints it.
  applyDockViewport();
  recomputeDockMembers();          // …and again now every element exists
  syncDockPanel();                 // docked frame's title may have changed
  layoutAttachments();
  refreshBrokenLinks();            // an undo/merge can delete or restore a link's target
  for (const id of [...selectedNodes]) if (!nodeEls.has(id)) selectedNodes.delete(id);
  if (state.selectedConn && !connEls.has(state.selectedConn)) state.selectedConn = null;
  // Re-stamp what survived: a wholesale replacement can destroy and recreate an
  // element, and the new one comes back without the class even though its id
  // never left the selection.
  for (const id of selectedNodes) markNode(id, true);
  if (state.selectedConn) markConn(state.selectedConn, true);
  updateEmptyState();
  refreshColorFilter();
  renderPinDock();
  queueHydration();
}
