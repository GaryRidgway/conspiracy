// ════════════════════════════════════════════════════════
//  SELECTION — a set of nodes, or a single connection
// ════════════════════════════════════════════════════════
import '../nodes/registry.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { cropId, exitCrop } from '../nodes/image.js';
import { connEls, connsByNode, getNode, nodeEls } from '../nodes/registry.js';
import { state } from '../state.js';
import { announce } from '../ui/announce.js';
import { nodeTitle } from '../ui/rich-text.js';

export const selectedNodes = new Set();   // node ids
// root id → its docked buttons' ids. layoutAttachments already computes this
// exact map every commit/reconcile (the only points attachedTo can change),
// so markNode reuses it instead of rescanning board.cards per call — a
// marquee drag calls markNode once per newly (de)selected node per pointer
// move, which was O(changed × cards) before this cache.
// (held in state.dockRootButtons — see src/state.js)

export function markNode(id, on) {
  const el = nodeEls.get(id);
  if (el) el.classList.toggle('selected', on);
  // a selected root lights up its docked buttons too — they move as one,
  // so they should read as one (visual only: NOT in selectedNodes, or a
  // delete would cascade instead of orphaning)
  const kids = state.dockRootButtons.get(id);
  if (kids) for (const bid of kids) {
    const bel = nodeEls.get(bid);
    if (bel) bel.classList.toggle('co-selected', on);
  }
}
export function markConn(id, on) {
  const entry = connEls.get(id);
  if (!entry) return;
  entry.g.classList.toggle('selected', on);
  entry.labelEl.classList.toggle('selected', on);
}
function deselectConn() {
  if (state.selectedConn) markConn(state.selectedConn, false);
  state.selectedConn = null;
}
export function clearSelection() {
  for (const id of selectedNodes) markNode(id, false);
  selectedNodes.clear();
  deselectConn();
  cropFollowsSelection();
}
// Crop mode belongs to a SELECTED image: the arrows and Enter act on it, so
// once any selection change (Tab, ⌘K, select-all, box-select) drops the image
// they'd steer a crop nobody is looking at. Every selection path ends here.
function cropFollowsSelection() {
  if (cropId && !selectedNodes.has(cropId)) exitCrop();
}
// select a single node (default), or add it to the current selection
export function selectNode(id, opts) {
  deselectConn();
  if (!(opts && opts.add)) { for (const sid of selectedNodes) if (sid !== id) markNode(sid, false); selectedNodes.clear(); }
  if (id && nodeEls.has(id)) { selectedNodes.add(id); markNode(id, true); }
  cropFollowsSelection();
}
function toggleNodeSelection(id) {
  deselectConn();
  if (selectedNodes.has(id)) { selectedNodes.delete(id); markNode(id, false); }
  else if (nodeEls.has(id)) { selectedNodes.add(id); markNode(id, true); }
  cropFollowsSelection();
}
// replace the node selection with exactly these ids (used by box-select)
export function setSelection(ids) {
  deselectConn();
  const next = new Set(ids);
  for (const id of selectedNodes) if (!next.has(id)) markNode(id, false);
  for (const id of next) if (!selectedNodes.has(id)) markNode(id, true);
  selectedNodes.clear();
  for (const id of next) if (nodeEls.has(id)) selectedNodes.add(id);
  cropFollowsSelection();
}
export function selectConn(id) {
  clearSelection();
  if (!connEls.has(id)) return;
  state.selectedConn = id;
  markConn(id, true);
}
// A connection is a valid keyboard target only when its <g> exists and
// isn't hidden: a spanning arrow (one end docked) is display:none, so
// cycling to it or opening its menu would give no on-screen feedback.
export function connVisible(id) {
  const en = connEls.get(id);
  return !!en && en.g.style.display !== 'none';
}
// Keyboard reach for connections (ports/arrows are otherwise pointer-only):
// with a node selected, E steps through just that node's connections (Shift+E
// steps backward, mirroring Tab/Shift+Tab), Escape returns to the node, Enter
// edits the highlighted arrow's label. The anchor node is remembered here
// rather than kept in selectedNodes (selectConn clears those) — and it's
// re-derived from the live connection if it ever goes stale, so no separate
// invalidation is needed.
export let connCycleFrom = null;
export function cycleNodeConnections(dir) {
  if (!state.selectedConn) {
    if (selectedNodes.size !== 1) return;    // need exactly one node to start
    connCycleFrom = [...selectedNodes][0];
  } else if (!connCycleFrom || !getNode(connCycleFrom)) {
    const c = state.board.connections[state.selectedConn];   // mid-cycle but anchor lost
    connCycleFrom = c ? c.from : null;
  }
  if (!connCycleFrom) return;
  const set = connsByNode.get(connCycleFrom);
  const ids = (set ? [...set] : []).filter(connVisible).sort();
  if (!ids.length) { announce('No connections on this item'); return; }
  const cur = state.selectedConn ? ids.indexOf(state.selectedConn) : -1;
  // fresh start (nothing highlighted yet): forward lands on the first arrow,
  // backward on the last — so Shift+E from the node reaches the end directly
  const next = cur === -1
    ? ids[dir < 0 ? ids.length - 1 : 0]
    : ids[(cur + dir + ids.length) % ids.length];
  selectConn(next);
  const c = state.board.connections[next];
  const other = c.from === connCycleFrom ? c.to : c.from;
  announce(`Connection to ${nodeTitle(other)}${c.label ? ', ' + c.label : ''}. `
    + `${ids.indexOf(next) + 1} of ${ids.length}. Enter to label, Delete to remove.`);
}
// pointerdown on a node: shift toggles; otherwise select just it — but keep
// an existing multi-selection intact when pressing on an already-selected
// node, so it can be dragged as a group.
export function nodePointerSelect(id, e) {
  if (e.shiftKey) toggleNodeSelection(id);
  else if (!selectedNodes.has(id)) selectNode(id);
}
