// ════════════════════════════════════════════════════════
//  KEYBOARD — one document-level keydown handler, and its ORDER is the
//  design: Escape closes an open modal before anything else sees the key,
//  an in-flight keyboard connection owns Tab/arrows/Enter next, and only
//  then do canvas shortcuts run. `onCanvas` (focus on the bare page) and
//  `editing` (a field or contenteditable has focus) are the gates every
//  new binding must check — focus in the chrome keeps its native meaning,
//  so Tab still traverses the toolbar and Enter still presses a button.
// ════════════════════════════════════════════════════════
import '../ui/announce.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { commit } from '../core/commit.js';
import { redo, undo } from '../core/undo.js';
import { runButtonAction } from '../nodes/button.js';
import {
  beginConnLabelEdit, deleteConnection, endKbConnect, kbConnect,
  redrawConnectionsFor, startKbConnect, stepKbConnect,
} from '../nodes/connections.js';
import { dockRoot } from '../nodes/docked-buttons.js';
import { frameContents } from '../nodes/frame.js';
import { scheduleFrameEval, setInteractive } from '../nodes/iframe.js';
import { cropId, enterCrop, exitCrop, nudgeCrop } from '../nodes/image.js';
import { getNode, nodeEls } from '../nodes/registry.js';
import { state } from '../state.js';
import { openMenuForSelection } from '../ui/context-menu.js';
import { ctxViewport, inDock, isDockItem, isDockTab } from '../ui/dock-window.js';
import { helpOpen, setHelpOpen } from '../ui/help.js';
import { frameModal, MODALS } from '../ui/modals.js';
import { hideTextToolbar, textToolbar } from '../ui/rich-text.js';
import { fitToContent, fitToSelection, frameNode } from '../view/fit.js';
import {
  clipboard, copySelection, cutNodes, duplicateSelection, pasteClipboard,
  pointerDropWorld, selectAllNodes,
} from './clipboard.js';
import { deleteNodes } from './delete.js';
import { ensureNodeVisible, spatialNav, tabToNode } from './keyboard-nav.js';
import {
  clearSelection, connCycleFrom, cycleNodeConnections, selectedNodes,
  selectNode,
} from './selection.js';

document.addEventListener('keydown', (e) => {
  // close any open modal first, whatever else is going on
  if (e.key === 'Escape') {
    const open = MODALS.find((m) => !m.el.classList.contains('hidden'));
    if (open) { e.preventDefault(); open.close(); return; }
  }
  // A blocking dialog owns the keyboard: with focus on one of its buttons,
  // Backspace/⌘Z/⌘X… used to act on the board behind it — even delete the
  // very button the button-link dialog was editing. (The help/settings
  // panels and board menu are in MODALS too, but don't block the board.)
  if (document.querySelector('.modal-overlay:not(.hidden)')) return;
  const ae = document.activeElement;
  const editing = ae && (ae.isContentEditable ||
    ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA');
  // Focus inside the context menu: its own handler owns the keys, so board
  // shortcuts mustn't also fire (Delete on a focused item deleted the node).
  const boardKeys = !editing && !(ae && ae.closest && ae.closest('#context-menu'));
  // Focus on the bare page = "the canvas". Focus anywhere else (toolbar,
  // palette, a modal…) means keys should keep their native meaning there —
  // Tab must traverse the chrome, Enter must press the focused button.
  const onCanvas = !ae || ae === document.body;

  // While aiming a keyboard connection, Tab/arrows/Enter/Escape belong to it.
  if (kbConnect) {
    if (e.key === 'Escape') { e.preventDefault(); endKbConnect(false); return; }
    if (e.key === 'Enter') { e.preventDefault(); endKbConnect(true); return; }
    if (e.key === 'Tab' || ARROW_DELTA[e.key]) {
      e.preventDefault();
      const back = e.shiftKey || e.key === 'ArrowLeft' || e.key === 'ArrowUp';
      stepKbConnect(back ? -1 : 1);
      return;
    }
  }

  // A visible edit toolbar/picker whose focus has already left it (the user
  // clicked away mid-edit): Escape dismisses it. When focus is still inside
  // the editing UI, the picker's and body's own Escape handlers take over.
  if (e.key === 'Escape' && !textToolbar.classList.contains('hidden')) {
    const inEditUi = ae && ((ae.closest && (ae.closest('#text-toolbar') || ae.closest('#node-picker'))) ||
      (ae.classList && ae.classList.contains('card-body')));
    if (!inEditUi) {
      e.preventDefault();
      hideTextToolbar();
      return;
    }
  }

  // F6 / Shift+F6 — hop keyboard focus between the app's regions
  // (toolbar → palette → zoom bar → canvas), the standard pane-cycling key.
  // Without it a keyboard user could never reach the chrome at all, since
  // Tab on the canvas cycles board items instead of UI controls.
  if (e.key === 'F6') {
    e.preventDefault();
    cycleFocusRegion(e.shiftKey ? -1 : 1);
    return;
  }

  // Undo / redo — only at the board level when NOT editing text (otherwise
  // let the browser handle native text undo inside the field).
  if (boardKeys && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (e.shiftKey) redo(); else undo();
    return;
  }
  if (boardKeys && e.ctrlKey && e.key.toLowerCase() === 'y') {  // Windows redo
    e.preventDefault();
    redo();
    return;
  }
  if (boardKeys && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'd' && selectedNodes.size) {
    e.preventDefault();        // (also stops the browser's bookmark dialog)
    duplicateSelection();
    return;
  }
  if (boardKeys && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
    e.preventDefault();
    selectAllNodes();
    return;
  }
  if (boardKeys && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c' && selectedNodes.size) {
    e.preventDefault();
    copySelection();
    return;
  }
  if (boardKeys && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'x' && selectedNodes.size) {
    e.preventDefault();
    cutNodes([...selectedNodes]);
    return;
  }
  if (boardKeys && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'v' && clipboard) {
    e.preventDefault();
    const drop = pointerDropWorld();          // land it under the cursor
    pasteClipboard(drop, drop && { intoDock: drop.intoDock });
    return;
  }

  // ? toggles the shortcuts panel (Shift+/ on most layouts) — anywhere but
  // inside a text field, where it must stay a typable character.
  if (boardKeys && e.key === '?') {
    e.preventDefault();
    setHelpOpen(!helpOpen());
    return;
  }
  // Shift+1 — zoom to fit all content (mirrors the Fit button). "1" reports
  // as "!" with Shift on most layouts, so accept either.
  if (boardKeys && e.shiftKey && (e.key === '1' || e.key === '!')) {
    e.preventDefault();
    fitToContent();
    return;
  }
  // Shift+2 — fit the selection, the same pairing Figma uses next to its
  // fit-everything. "2" reports as "@" with Shift on most layouts.
  if (boardKeys && e.shiftKey && (e.key === '2' || e.key === '@')) {
    e.preventDefault();
    fitToSelection();
    return;
  }

  // Tab cycles board items — but ONLY while focus is on the canvas. Once
  // focus is in the chrome, Tab must stay the browser's and move between
  // controls, or the whole UI is unreachable by keyboard.
  if (e.key === 'Tab' && onCanvas && frameModal.classList.contains('hidden')) {
    e.preventDefault();
    tabToNode(e.shiftKey ? -1 : 1);
    return;
  }
  // Alt+Arrow hops to the nearest node in that direction — spatial nav that
  // leaves bare arrows free to nudge (the whiteboard convention). Checked
  // first or the nudge branch below would eat the combo.
  if (onCanvas && e.altKey && !e.metaKey && !e.ctrlKey && ARROW_DELTA[e.key]) {
    e.preventDefault();
    const [ax, ay] = ARROW_DELTA[e.key];
    spatialNav(ax, ay);
    return;
  }
  // Arrow keys move the selection (Shift for fine steps) — the keyboard
  // counterpart of dragging. Rapid presses coalesce into one undo step.
  if (onCanvas && selectedNodes.size && ARROW_DELTA[e.key]) {
    e.preventDefault();
    const step = e.shiftKey ? 1 : 10;
    const [ax, ay] = ARROW_DELTA[e.key];
    // Mid-crop the arrows pan the crop instead of moving the node — moving it
    // would slide the box out from under the ghost the crop is measured
    // against, and it's also the only way to crop without a pointer at all.
    if (cropId) nudgeCrop(ax * step, ay * step);
    else nudgeSelection(ax * step, ay * step);
    return;
  }
  // Enter opens the selected item: edit a card, press a button, zoom to a
  // frame, activate an embed. (Escape backs out of each.)
  if (e.key === 'Enter' && onCanvas && selectedNodes.size === 1) {
    e.preventDefault();
    if (cropId) exitCrop();        // reads as "apply" — the edits are already in
    else openSelectedNode([...selectedNodes][0]);
    return;
  }
  // Enter on a keyboard-selected connection edits its label (the pointer
  // path is a double-click on the line)
  if (e.key === 'Enter' && onCanvas && state.selectedConn) {
    e.preventDefault();
    beginConnLabelEdit(state.selectedConn);
    return;
  }
  // C starts a keyboard connection from the selected node (ports are drag-only)
  if (e.key.toLowerCase() === 'c' && !e.metaKey && !e.ctrlKey && !e.altKey &&
      onCanvas && selectedNodes.size === 1) {
    e.preventDefault();
    startKbConnect([...selectedNodes][0]);
    return;
  }
  // E steps through the selected node's connections (or the next one once a
  // connection is already highlighted); Shift+E steps backward — the keyboard
  // path to selecting an arrow
  if (e.key.toLowerCase() === 'e' && !e.metaKey && !e.ctrlKey && !e.altKey &&
      onCanvas && (state.selectedConn || selectedNodes.size === 1)) {
    e.preventDefault();
    cycleNodeConnections(e.shiftKey ? -1 : 1);
    return;
  }
  // Shift+F10 / the Menu key / bare M open the context menu for the current
  // selection, anchored on it — the keyboard equivalent of a right-click
  if (onCanvas && (selectedNodes.size === 1 || state.selectedConn) &&
      ((e.key === 'F10' && e.shiftKey) || e.key === 'ContextMenu' ||
       (e.key.toLowerCase() === 'm' && !e.metaKey && !e.ctrlKey && !e.altKey))) {
    e.preventDefault();
    openMenuForSelection();
    return;
  }
  if ((e.key === 'Delete' || e.key === 'Backspace') && boardKeys && (selectedNodes.size || state.selectedConn)) {
    e.preventDefault();
    if (state.selectedConn) deleteConnection(state.selectedConn);
    if (selectedNodes.size) deleteNodes([...selectedNodes]);
  }
  if (e.key === 'Escape') {
    if (editing) ae.blur();
    else if (!onCanvas && ae.blur) ae.blur();   // step out of the chrome, back to the canvas
    else if (cropId) exitCrop();
    else if (state.interactiveId) setInteractive(state.interactiveId, false);
    // stepping out of a connection cycle lands back on the node it began
    // from, not all the way to an empty selection
    else if (state.selectedConn && connCycleFrom && getNode(connCycleFrom)) selectNode(connCycleFrom);
    else clearSelection();
  }
});

// Immovable while docked (shared by drag and nudge): a docked REGION's rect
// anchors its tab's contents, and an ITEM has no world coordinates at all.
export function excludeImmovable(ids) {
  if (state.dock) for (const t of state.dock.tabs) ids.delete(t.nodeId);
  for (const nid of [...ids]) if (isDockItem(nid)) ids.delete(nid);
}
const ARROW_DELTA = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
};
// Keyboard move: same semantics as the pointer drag — every selected node
// moves, and a frame set to move its contents carries them along.
function nudgeSelection(dx, dy) {
  const carried = new Set(selectedNodes);
  for (const nid of selectedNodes) {
    const n = getNode(nid);
    if (n && n.data.kind === 'frame' && n.data.moveContents && !isDockTab(nid)) {
      for (const cid of frameContents(nid)) carried.add(cid);
    }
    // a docked button moves as its assembly's root, same as dragging it
    if (n && n.data.kind === 'button' && n.data.attachedTo) {
      const root = dockRoot(nid);
      if (root && root !== nid && nodeEls.get(root)) {
        carried.delete(nid);
        carried.add(root);
      }
    }
  }
  // last, after expansion AND root substitution: a button docked to a frame
  // in the side panel used to swap in that frame and move it
  excludeImmovable(carried);
  for (const nid of carried) {
    const n = getNode(nid);
    if (!n) continue;
    n.data.x += dx; n.data.y += dy;
    const el = nodeEls.get(nid);
    if (el) { el.style.left = n.data.x + 'px'; el.style.top = n.data.y + 'px'; }
    redrawConnectionsFor(nid);
  }
  if (selectedNodes.size === 1) {
    const id = [...selectedNodes][0];
    // follow at nudge speed — a partly off-screen node must not yank the
    // whole viewport into a full rescue on every keypress
    const z = ctxViewport(inDock(id) ? 'dock' : 'main').zoom;
    ensureNodeVisible(id, { maxPan: Math.max(Math.abs(dx), Math.abs(dy)) * z });
  }
  scheduleFrameEval();
  // affects.ids covers every node that actually moved, so a nudge that
  // carries a dock root still re-derives its docked buttons' position
  commit({ coalesce: true, affects: { ids: [...carried], color: false } });   // a burst of nudges undoes as one step
}

function openSelectedNode(id) {
  const data = state.board.cards[id];
  if (data && data.kind === 'button') { runButtonAction(id); return; }
  if (data && data.kind === 'frame') { frameNode(id); return; }
  if (data && data.kind === 'image') { enterCrop(id); return; }
  if (data) {                                    // plain card → edit its body
    const el = nodeEls.get(id);
    const bodyEl = el && el.querySelector('.card-body');
    if (!bodyEl) return;
    bodyEl.focus();
    const r = document.createRange();            // caret at the end, not a full select
    r.selectNodeContents(bodyEl); r.collapse(false);
    const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
    return;
  }
  if (state.board.iframes[id]) setInteractive(id, true);   // embed → interact mode
}

// F6 pane cycling: canvas → toolbar → palette → zoom bar → settings → help → canvas.
const FOCUS_REGIONS = ['#toolbar', '#tools', '#zoombar', '#settings-wrap', '#help-wrap'];
function cycleFocusRegion(dir) {
  const ae = document.activeElement;
  const cur = FOCUS_REGIONS.findIndex((sel) => ae && ae.closest && ae.closest(sel));
  let next = cur === -1 ? (dir > 0 ? 0 : FOCUS_REGIONS.length - 1) : cur + dir;
  if (next < 0 || next >= FOCUS_REGIONS.length) {          // wrapped → back to the canvas
    if (ae && ae.blur) ae.blur();
    return;
  }
  const target = document.querySelector(FOCUS_REGIONS[next] + ' button:not([disabled]):not(.hidden)');
  if (target) target.focus();
}

// While Ctrl/⌘ is held, let the canvas capture the wheel even over an
// interactive frame (CSS drops the frame's pointer-events), so zoom works
// there instead of triggering the browser's own page zoom. Best-effort: it
// can't help once keyboard focus is inside a cross-origin frame, nor for
// trackpad pinch (which has no real key press) — exit interact mode for those.
const onModifier = (e) => {
  document.body.classList.toggle('zoom-modifier', e.ctrlKey || e.metaKey);
};
window.addEventListener('keydown', onModifier);
window.addEventListener('keyup', onModifier);
window.addEventListener('blur', () => document.body.classList.remove('zoom-modifier'));
