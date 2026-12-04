// ════════════════════════════════════════════════════════
//  PIN DOCK — nodes pinned to the chrome beside the tool
//  palette, so they ride the viewport (quick-nav buttons).
//  A pinned node has NO canvas presence: it never enters
//  nodeEls/pendingNodes, which automatically exempts it
//  from marquee, Tab, fit, search, arrows and frame-carry.
//  Its record keeps x/y untouched, so dropping the `pinned`
//  field puts it back exactly where it was — that is also
//  the self-heal when a kind leaves PINNABLE_KINDS.
//  `pinned` is shared content (epoch ms = dock order), so
//  pins travel to every device through sync/merge.
// ════════════════════════════════════════════════════════
import '../nodes/docked-buttons.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { commit } from '../core/commit.js';
import { copyNodes, cutNodes, duplicateNodes } from '../interaction/clipboard.js';
import { deleteNode } from '../interaction/delete.js';
import { selectedNodes, selectNode } from '../interaction/selection.js';
import { runButtonAction, setButtonAction } from '../nodes/button.js';
import { applyNodeColor, setNodesColor } from '../nodes/card.js';
import { redrawConnectionsFor } from '../nodes/connections.js';
import { detachButton, layoutAttachments } from '../nodes/docked-buttons.js';
import { nodeEls } from '../nodes/registry.js';
import { beginRename, makeRenamable } from '../nodes/rename.js';
import { state } from '../state.js';
import { visibleRect } from '../view/fit.js';
import { pendingNodes } from '../view/hydration.js';
import { renderCard } from './color-filter.js';
import { openContextMenu } from './context-menu.js';
import { openButtonLinkModal } from './modals.js';
import { nodeTitle } from './rich-text.js';

export const PINNABLE_KINDS = new Set(['button']);   // widen deliberately, kind by kind
const pinDock = document.getElementById('pin-dock');

export function isPinned(id) {
  const c = state.board.cards[id];
  return !!(c && c.pinned && PINNABLE_KINDS.has(c.kind));
}
function pinnedIds() {
  return Object.keys(state.board.cards).filter(isPinned)
    .sort((a, b) => state.board.cards[a].pinned - state.board.cards[b].pinned);
}
// Strip stale flags from kinds that have left the allowlist. isPinned()
// already ignores them (the node renders at its stored x/y like any other),
// so this is pure data hygiene — run when a board's content is (re)loaded.
export function healPins() {
  let changed = false;
  for (const c of Object.values(state.board.cards)) {
    if (c.pinned && !PINNABLE_KINDS.has(c.kind)) { delete c.pinned; changed = true; }
  }
  if (changed) commit();
}
export function pinNode(id) {
  const d = state.board.cards[id];
  if (!d || !PINNABLE_KINDS.has(d.kind) || d.pinned) return;
  if (d.attachedTo) { delete d.attachedTo; delete d.attachOrder; }  // pin beats dock
  // A chain's root leaving the canvas frees its followers where they stand;
  // left attached, they'd look free yet follow the chip wherever it unpins.
  for (const c of Object.values(state.board.cards)) {
    if (c.attachedTo === id) { delete c.attachedTo; delete c.attachOrder; }
  }
  d.pinned = Date.now();                     // doubles as the dock sort order
  selectedNodes.delete(id);
  pendingNodes.delete(id);
  const el = nodeEls.get(id);
  if (el) { el.remove(); nodeEls.delete(id); }
  redrawConnectionsFor(id);                  // arrows hide while an end is pinned
  layoutAttachments();
  commit();
  renderPinDock();
}
function unpinNode(id) {
  const d = state.board.cards[id];
  if (!d || !d.pinned) return;
  delete d.pinned;
  // drop it mid-view so the release is visible (its old spot may be far off)
  const r = visibleRect();
  const z = state.board.viewport.zoom;
  d.x = Math.round((r.x + r.w / 2 - state.board.viewport.x) / z - 60);
  d.y = Math.round((r.y + r.h / 2 - state.board.viewport.y) / z - 16);
  renderCard(id);
  redrawConnectionsFor(id);
  selectNode(id);
  commit();
  renderPinDock();
}
export function renderPinDock() {
  if (!pinDock) return;
  const ids = pinnedIds();
  pinDock.classList.toggle('hidden', !ids.length);
  pinDock.innerHTML = '';
  for (const id of ids) {
    const d = state.board.cards[id];
    // same skin as the canvas button — identical markup and classes, so
    // color coding, the icon disc, hover/press all come from .btn-node CSS.
    // Only the behaviors differ: no ports, no drag, chrome-local events.
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'btn-node pin-chip';
    chip.dataset.id = id;
    const a = d.action;
    chip.innerHTML = '<span class="btn-disc"><span class="icon"></span></span><span class="btn-node-label" spellcheck="false"></span>';
    chip.querySelector('.icon').className = 'icon ' +
      (!a || !a.target ? 'icon-add' : a.type === 'url' ? 'icon-link' : 'icon-center_focus_strong');
    chip.querySelector('.btn-node-label').textContent = d.title || 'Button';
    chip.title = !a || !a.target ? 'Click to set this button’s link'
      : a.type === 'url' ? a.target : 'Go to: ' + nodeTitle(a.target);
    applyNodeColor(chip, d.color);
    const labelEl = chip.querySelector('.btn-node-label');
    makeRenamable(labelEl, {
      viaDblclick: false,
      onCommit: (text) => {
        const c = state.board.cards[id];
        if (!c) return;
        c.title = text;
        commit();
        renderPinDock();          // re-derive label/tooltip (empty → 'Button')
      },
    });
    chip.addEventListener('click', () => { if (!labelEl.isContentEditable) runButtonAction(id); });
    chip.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openContextMenu(e.clientX, e.clientY, [
        ...buttonMenuItems(id, labelEl),
        { label: 'Unpin', action: () => unpinNode(id) },
        'sep',
        { label: 'Duplicate', action: () => duplicateNodes([id]) },
        { label: 'Copy', action: () => copyNodes([id]) },
        { label: 'Cut', action: () => { cutNodes([id]); renderPinDock(); } },
        'sep',
        { swatches: true, current: d.color || null, onPick: (key) => setNodesColor([id], key) },
        'sep',
        { label: 'Delete button', danger: true, action: () => deleteNode(id, { after: renderPinDock }) },
      ]);
    });
    pinDock.appendChild(chip);
  }
}
// Everything a button offers wherever it lives — one builder shared by the
// canvas context menu and the chip menu, so the two can't drift.
// labelEl: where Rename edits in place.
export function buttonMenuItems(id, labelEl) {
  const d = state.board.cards[id];
  const configured = d.action && d.action.target;
  const items = [];
  items.push({ label: 'Rename', action: () => beginRename(labelEl) });
  items.push({ label: configured ? 'Change link…' : 'Set link…', action: () => openButtonLinkModal(id) });
  if (configured) items.push({ label: 'Remove link', action: () => setButtonAction(id, null) });
  if (d.attachedTo) items.push({ label: 'Detach', action: () => detachButton(id) });
  return items;
}
// The canvas touch layer stops at the viewport's edge, so the dock wires its
// own long-press → contextmenu (with the same click squelch on fire).
let chipPress = null;
pinDock.addEventListener('pointerdown', (e) => {
  if (e.pointerType !== 'touch') return;
  const chip = e.target.closest('.pin-chip');
  if (!chip) return;
  const x = e.clientX, y = e.clientY;
  chipPress = {
    x, y,
    t: setTimeout(() => {
      chipPress = null;
      state.squelchClickUntil = performance.now() + 400;
      chip.dispatchEvent(new MouseEvent('contextmenu', { clientX: x, clientY: y, bubbles: true, cancelable: true }));
    }, 500),
  };
});
const cancelChipPress = () => { if (chipPress) { clearTimeout(chipPress.t); chipPress = null; } };
pinDock.addEventListener('pointerup', cancelChipPress);
pinDock.addEventListener('pointercancel', cancelChipPress);
pinDock.addEventListener('pointermove', (e) => {
  if (chipPress && Math.hypot(e.clientX - chipPress.x, e.clientY - chipPress.y) > 8) cancelChipPress();
});
