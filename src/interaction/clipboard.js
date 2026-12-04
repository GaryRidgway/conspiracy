// ════════════════════════════════════════════════════════
//  DUPLICATE / CLIPBOARD — duplicate, copy, cut and paste of nodes,
//  select-all and bring-to-front. Paste lands at the pointer when it
//  is over the canvas, else offset from the previous paste.
// ════════════════════════════════════════════════════════
import './delete.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { commit } from '../core/commit.js';
import { applyNodeZ } from '../nodes/card.js';
import { renderConnection } from '../nodes/connections.js';
import { remapAttachments } from '../nodes/docked-buttons.js';
import { renderIframe, scheduleFrameEval } from '../nodes/iframe.js';
import { getNode, newId, nodeEls } from '../nodes/registry.js';
import { state } from '../state.js';
import { renderCard } from '../ui/color-filter.js';
import { addToDockTab, ctxToWorld, dockMembers, pointerCtx } from '../ui/dock-window.js';
import { isPinned, renderPinDock } from '../ui/pin-dock.js';
import { refreshBrokenLinks } from '../ui/rich-text.js';
import { dockCohort, hydrateAll } from '../view/hydration.js';
import { world } from '../view/view.js';
import { deleteNodes } from './delete.js';
import { selectedNodes, setSelection } from './selection.js';

// Create a node from a plain data object (a deep copy of another node's data);
// returns the new id. Shared by duplicate and paste.
function addNodeFromData(type, data, id) {
  // `dockMembers` is what MAKES a node a dock tab, so an inherited one would
  // mint a second tab claiming the source's members (two homes per node),
  // or, pasted on another board, ids that don't exist there. A copy lands
  // undocked, on the canvas. Dropped before render, which reads the field.
  delete data.dockMembers;
  if (type === 'card') {
    const nid = id || newId('c_');
    state.board.cards[nid] = data;
    // a copy of a pinned button is born pinned: dock chip, not canvas node
    if (isPinned(nid)) renderPinDock(); else renderCard(nid);
    return nid;
  }
  const nid = id || newId('f_'); state.board.iframes[nid] = data; renderIframe(nid); return nid;
}
// Re-create connections from {from,to} pairs, remapping endpoints through
// idMap; only pairs whose BOTH endpoints were cloned carry over.
function remapConnections(pairs, idMap) {
  for (const c of pairs) {
    if (idMap[c.from] && idMap[c.to]) {
      const cid = newId('cn_');
      state.board.connections[cid] = { from: idMap[c.from], to: idMap[c.to] };
      if (c.label) state.board.connections[cid].label = c.label;
      renderConnection(cid);
    }
  }
}

// Duplicate the current selection (nodes + connections between them),
// offset slightly, and select the copies. One undo step.
export function duplicateNodes(ids) {
  if (!ids.length) return;
  const OFF = 24;
  const idMap = {};
  for (const oldId of ids) {
    const n = getNode(oldId);
    if (!n) continue;
    const data = JSON.parse(JSON.stringify(n.data));
    data.x += OFF; data.y += OFF;
    if (data.pinned) data.pinned = Date.now();   // the copy pins after its source
    idMap[oldId] = addNodeFromData(n.type, data);
  }
  remapConnections(Object.values(state.board.connections), idMap);
  remapAttachments(idMap);
  // copies of dock members belong to the same tab as their source
  if (state.dock) {
    for (const [oldId, nid] of Object.entries(idMap)) {
      if (dockMembers.has(oldId)) addToDockTab([nid], dockMembers.get(oldId));
    }
  }
  setSelection(Object.values(idMap));            // pinned copies drop out (no el)
  scheduleFrameEval();
  commit();
}
export const duplicateSelection = () => duplicateNodes([...selectedNodes]);

export function selectAllNodes() { hydrateAll(); setSelection([...nodeEls.keys()]); }

// "Move to top": stamp the selection with z values above every other node,
// preserving the selection's own relative stacking. One undo step.
function maxNodeZ() {
  let max = 0;
  for (const n of Object.values(state.board.cards)) if (n.kind !== 'frame' && n.z > max) max = n.z;
  for (const n of Object.values(state.board.iframes)) if (n.z > max) max = n.z;
  return max;
}
export function bringToFront(ids) {
  // an assembly raises as one unit — a card coming to the front while its
  // docked buttons stay behind looks torn in half
  const expanded = new Set();
  for (const id of ids) for (const cid of dockCohort(id)) expanded.add(cid);
  const domIndex = (id) => {
    const el = nodeEls.get(id);
    return el ? [...world.children].indexOf(el) : -1;
  };
  const movers = [...expanded]
    .map((id) => ({ id, n: getNode(id) }))
    .filter((m) => m.n && m.n.data.kind !== 'frame')   // frames stay behind by design
    .sort((a, b) => ((a.n.data.z || 0) - (b.n.data.z || 0)) || (domIndex(a.id) - domIndex(b.id)));
  if (!movers.length) return;
  let z = maxNodeZ();
  for (const m of movers) {
    m.n.data.z = ++z;
    const el = nodeEls.get(m.id);
    if (el) applyNodeZ(el, m.n.data);
  }
  commit();
}

// Internal clipboard (in-session, works across boards). Copy snapshots the
// selection + its internal connections; paste clones them with a cascading
// offset so repeated pastes don't stack exactly.
export let clipboard = null;
let pasteCount = 0;
// Set by a Cut, spent by the next paste. Cut skips the unlink prompt because
// the items are coming back — so the paste that brings them back reuses
// their ids, and every link and button aimed at them keeps working.
let clipboardIsCut = false;
// When ⌘V pastes internal-clipboard nodes it preventDefaults, and every
// browser we've checked then skips the `paste` event entirely — but the image
// paste handler still double-checks, because a browser that fired both would
// drop a stale screenshot on top of the pasted nodes. That check has to be
// about THIS gesture: keying it off `clipboard` being non-empty (as it once
// was) killed image paste for the rest of the session the moment you copied
// any node at all.
export let nodesPastedAt = -Infinity;
let lastPasteAnchor = null;   // world point the previous paste landed on

// Last known cursor position, and the board point under it. Every paste lands
// there — a screenshot, a copied node — so the two share one reader. Only a
// cursor genuinely over a board surface counts: over the chrome, or before the
// mouse has moved at all, there is no drop point and the caller falls back.
let lastClient = null;
document.addEventListener('pointermove', (e) => { lastClient = { x: e.clientX, y: e.clientY }; }, { passive: true });

export function pointerDropWorld() {
  if (!lastClient) return null;
  const under = document.elementFromPoint(lastClient.x, lastClient.y);
  if (!under || !under.closest('#viewport, #dock-viewport')) return null;
  const ctx = pointerCtx(lastClient.x, lastClient.y);
  return { ...ctxToWorld(ctx, lastClient.x, lastClient.y), intoDock: ctx === 'dock' };
}

export function copyNodes(ids) {
  if (!ids.length) return;
  const nodes = [];
  for (const id of ids) {
    const n = getNode(id);
    if (n) nodes.push({ oldId: id, type: n.type, data: JSON.parse(JSON.stringify(n.data)) });
  }
  const idset = new Set(ids);
  const conns = Object.values(state.board.connections)
    .filter((c) => idset.has(c.from) && idset.has(c.to))
    .map((c) => ({ from: c.from, to: c.to }));
  clipboard = { nodes, conns };
  clipboardIsCut = false;
  pasteCount = 0;
  lastPasteAnchor = null;
}
export const copySelection = () => copyNodes([...selectedNodes]);
export function cutNodes(ids) {
  copyNodes(ids);
  deleteNodes(ids, { ask: false });
  clipboardIsCut = true;
}

// opts.intoDock: the pasted nodes join the active dock tab (membership is
// gesture-based) — set when the paste happened over the panel.
//
// `anchor` (world units) is where the group's top-left goes, and every paste
// gesture supplies one: the cursor for ⌘V, the click point for a context-menu
// "Paste here". Offsetting from the ORIGINAL instead — which ⌘V used to do —
// meant a copy taken from one corner of the board and pasted from the far side
// of it landed back where it came from, off screen, looking like nothing had
// happened at all. Only a paste with no usable cursor (over the chrome, or the
// mouse never moved) still falls back to that.
export function pasteClipboard(anchor, opts) {
  if (!clipboard || !clipboard.nodes.length) return;
  nodesPastedAt = performance.now();
  let dx, dy;
  if (anchor) {
    // Repeat pastes from the SAME spot still cascade, so a second ⌘V doesn't
    // hide exactly behind the first; moving the cursor resets that.
    const near = lastPasteAnchor &&
      Math.abs(lastPasteAnchor.x - anchor.x) < 1 && Math.abs(lastPasteAnchor.y - anchor.y) < 1;
    pasteCount = near ? pasteCount + 1 : 0;
    lastPasteAnchor = { x: anchor.x, y: anchor.y };
    let minX = Infinity, minY = Infinity;
    for (const item of clipboard.nodes) { minX = Math.min(minX, item.data.x); minY = Math.min(minY, item.data.y); }
    const step = 24 * pasteCount;
    dx = anchor.x - minX + step; dy = anchor.y - minY + step;
  } else {
    lastPasteAnchor = null;
    dx = dy = 24 * (++pasteCount);
  }
  // Only when EVERY id is free: a partial reuse would split one group into
  // moved and copied halves. Another board takes them too — links inside
  // the moved group then survive the move.
  const keepIds = clipboardIsCut && clipboard.nodes.every((it) =>
    !Object.hasOwn(state.board.cards, it.oldId) && !Object.hasOwn(state.board.iframes, it.oldId));
  clipboardIsCut = false;
  const idMap = {};
  for (const item of clipboard.nodes) {
    const data = JSON.parse(JSON.stringify(item.data));
    data.x += dx; data.y += dy;
    if (data.pinned) data.pinned = Date.now();   // pasted pins join the dock's tail
    idMap[item.oldId] = addNodeFromData(item.type, data, keepIds ? item.oldId : undefined);
  }
  remapConnections(clipboard.conns, idMap);
  remapAttachments(idMap);
  if (opts && opts.intoDock) addToDockTab(Object.values(idMap));
  setSelection(Object.values(idMap));
  scheduleFrameEval();
  commit();
  if (keepIds) refreshBrokenLinks();   // links to the moved items work again
}
