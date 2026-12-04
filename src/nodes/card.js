// ════════════════════════════════════════════════════════
//  CARD NODE — the per-node presentation every kind shares: the colour
//  accent and the explicit z stamp. Both are ordinary data fields, so they
//  persist, three-way-merge and undo for free; a colour edit deliberately
//  writes each docked button's own field too, because the assembly reads
//  as one object.
// ════════════════════════════════════════════════════════
import './rename.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { commit } from '../core/commit.js';
import { isDockTab, syncDockPanel } from '../ui/dock-window.js';
import { isPinned, renderPinDock } from '../ui/pin-dock.js';
import { redrawConnectionsFor, saturate } from './connections.js';
import { withDockedButtons } from './docked-buttons.js';
import { CROP_Z, cropId } from './image.js';
import { getNode, nodeEls } from './registry.js';

// ── Node color coding ──────────────────────────────────────────────────
// A per-node accent used to tint the heading and border (see .colored CSS).
// Stored as a palette key on the node's data (data.color); absent = default.
// It's just another data field, so it persists and 3-way-merges for free.
export const NODE_COLORS = [
  { key: 'red',    label: 'Red',    hex: '#F87171' },
  { key: 'amber',  label: 'Amber',  hex: '#F8CF5F' },
  { key: 'green',  label: 'Green',  hex: '#5AD19A' },
  { key: 'blue',   label: 'Blue',   hex: '#6BA6FF' },
  { key: 'purple', label: 'Purple', hex: '#B08CFF' },
  { key: 'pink',   label: 'Pink',   hex: '#F17FB8' },
  { key: 'gray',   label: 'Gray',   hex: '#9AA3B7' },
];
export function applyNodeColor(el, color) {
  const c = color && NODE_COLORS.find((x) => x.key === color);
  if (c) {
    el.style.setProperty('--node-color', c.hex);
    el.style.setProperty('--node-color-hi', saturate(c.hex));   // selection highlight
    el.classList.add('colored');
  } else {
    el.style.removeProperty('--node-color');
    el.style.removeProperty('--node-color-hi');
    el.classList.remove('colored');
  }
}
// Stacking: nodes without a z stack by DOM (insertion) order; "Move to top"
// stamps an explicit data.z above everything else. Values stay inside
// #world's stacking context, so they can grow without ever covering the
// fixed chrome. Frames are excluded — they sit at z -1 by design.
// An image mid-crop keeps its lift (CROP_Z) through any re-render — its
// ghost spills past the box and must stay over the neighbours it overlaps.
export function applyNodeZ(el, data) {
  if (cropId && el.dataset.id === cropId) { el.style.zIndex = CROP_Z; return; }
  el.style.zIndex = data.z != null ? String(data.z) : '';
}
// Set (or clear, color=null) the color of the given nodes in one undo step.
// Docked buttons come along: the assembly reads as one object, so leaving the
// tabs grey under a red card looks like a half-finished edit. Unlike the
// selection cascade (co-selected is visual only, or a delete would take the
// buttons with it) this really does write each button's own color field —
// it's an ordinary per-field edit, so it merges and undoes like any other,
// and a button detached later keeps the colour it was given.
export function setNodesColor(ids, color) {
  const targets = withDockedButtons(ids);
  let changed = false;
  for (const id of targets) {
    const node = getNode(id);
    if (!node) continue;
    if (color) node.data.color = color; else delete node.data.color;
    const el = nodeEls.get(id);
    if (el) applyNodeColor(el, color);
    redrawConnectionsFor(id);          // connections fade to the new color
    changed = true;
  }
  if (!changed) return;
  if (targets.some((id) => isPinned(id))) renderPinDock();   // chips tint too
  if (targets.some((id) => isDockTab(id))) syncDockPanel();   // tab/pill tints too
  commit();
}
