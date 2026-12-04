// ════════════════════════════════════════════════════════
//  RIGHT-CLICK CONTEXT MENU — one menu built from an items array, so every
//  node kind gets the same keyboard and screen-reader behaviour for free:
//  role=menu, arrow-key navigation, and focus moved to the first item only
//  when the menu was opened from the keyboard.
// ════════════════════════════════════════════════════════
import '../interaction/touch.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { commit } from '../core/commit.js';
import { ZOOM_SPEED } from '../core/constants.js';
import {
  bringToFront, clipboard, copySelection, cutNodes, duplicateSelection,
  pasteClipboard, selectAllNodes,
} from '../interaction/clipboard.js';
import { deleteNodes } from '../interaction/delete.js';
import { connVisible, selectConn, selectedNodes, selectNode } from '../interaction/selection.js';
import { NODE_COLORS, setNodesColor } from '../nodes/card.js';
import { beginConnLabelEdit, deleteConnection } from '../nodes/connections.js';
import { exitInteract } from '../nodes/iframe.js';
import {
  enterCrop, IMAGE_SHAPES, imageShape, renderImageNode, setImagesShape,
} from '../nodes/image.js';
import { connEls, getNode, nodeEls } from '../nodes/registry.js';
import { beginRename } from '../nodes/rename.js';
import { state } from '../state.js';
import { applyViewport, markPanActive, viewport, zoomAround } from '../view/view.js';
import { ADD_TOOLS } from './add-tools.js';
import {
  dockNode, dockPanel, isDockable, isDockTab, pointerCtx, pointerWorld,
  undockNode,
} from './dock-window.js';
import { buttonMenuItems, isPinned, PINNABLE_KINDS, pinNode } from './pin-dock.js';
import { nodeKind } from './rich-text.js';

const contextMenu = document.createElement('div');
contextMenu.id = 'context-menu';
contextMenu.className = 'hidden';
contextMenu.setAttribute('role', 'menu');
document.body.appendChild(contextMenu);
let ctxDispose = null;
// Arrow-key navigation between items when the menu holds focus (opened by
// keyboard). Enter/Space already activate a focused button natively, and
// Escape closes via the window handler in openContextMenu.
const ctxFocusables = () => [...contextMenu.querySelectorAll('.ctx-item, .ctx-swatch, .ctx-shape')];
contextMenu.addEventListener('keydown', (e) => {
  const foci = ctxFocusables();
  if (!foci.length) return;
  const i = foci.indexOf(document.activeElement);
  if (e.key === 'ArrowDown') { e.preventDefault(); foci[(i + 1 + foci.length) % foci.length].focus(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); foci[(i - 1 + foci.length) % foci.length].focus(); }
  else if (e.key === 'Home') { e.preventDefault(); foci[0].focus(); }
  else if (e.key === 'End') { e.preventDefault(); foci[foci.length - 1].focus(); }
  // Tab leaves a menu (the WAI-ARIA menu pattern) rather than walking focus
  // out past it and stranding it open; closing drops focus to the canvas.
  else if (e.key === 'Tab') { e.preventDefault(); closeContextMenu(); }
});

function closeContextMenu() {
  if (contextMenu.classList.contains('hidden')) return;
  contextMenu.classList.add('hidden');
  contextMenu.innerHTML = '';
  if (ctxDispose) { ctxDispose(); ctxDispose = null; }
}

// items: array of 'sep' or { label, hint?, danger?, action }
// opts.focus (keyboard-opened menus) moves focus to the first item so the
// arrow-key nav above has somewhere to start.
export function openContextMenu(x, y, items, opts) {
  // A menu can open over one already showing (right-click, then Shift+F10).
  // Its window listeners must go first: overwriting ctxDispose leaked a
  // capture-phase Escape handler that swallowed every Escape until reload.
  if (ctxDispose) { ctxDispose(); ctxDispose = null; }
  contextMenu.innerHTML = '';
  for (const it of items) {
    if (it === 'sep') {
      const s = document.createElement('div');
      s.className = 'ctx-sep';
      contextMenu.appendChild(s);
      continue;
    }
    if (it.swatches) {
      const row = document.createElement('div');
      row.className = 'ctx-swatches';
      const none = document.createElement('button');
      none.type = 'button';
      none.className = 'ctx-swatch ctx-swatch-none' + (it.current ? '' : ' active');
      none.title = 'No color';
      none.setAttribute('aria-label', 'No color');
      none.setAttribute('role', 'menuitemradio');
      none.setAttribute('aria-checked', String(!it.current));
      none.addEventListener('click', () => { closeContextMenu(); it.onPick(null); });
      row.appendChild(none);
      for (const c of NODE_COLORS) {
        const sw = document.createElement('button');
        sw.type = 'button';
        sw.className = 'ctx-swatch' + (it.current === c.key ? ' active' : '');
        sw.title = c.label;
        sw.setAttribute('aria-label', c.label);
        sw.setAttribute('role', 'menuitemradio');
        sw.setAttribute('aria-checked', String(it.current === c.key));
        sw.style.setProperty('--sw', c.hex);
        sw.addEventListener('click', () => { closeContextMenu(); it.onPick(c.key); });
        row.appendChild(sw);
      }
      contextMenu.appendChild(row);
      continue;
    }
    // Shape row: same grammar as the swatches, previewing each mask with a
    // chip clipped by the very rule the node uses.
    if (it.shapes) {
      const row = document.createElement('div');
      row.className = 'ctx-swatches';
      for (const s of IMAGE_SHAPES) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'ctx-shape' + (it.current === s.key ? ' active' : '');
        chip.dataset.shape = s.key;
        chip.innerHTML = '<span class="shape-fill"></span>';
        chip.title = s.label;
        chip.setAttribute('aria-label', s.label);
        chip.setAttribute('role', 'menuitemradio');
        chip.setAttribute('aria-checked', String(it.current === s.key));
        chip.addEventListener('click', () => { closeContextMenu(); it.onPick(s.key); });
        row.appendChild(chip);
      }
      contextMenu.appendChild(row);
      continue;
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ctx-item' + (it.danger ? ' danger' : '');
    b.setAttribute('role', 'menuitem');
    b.innerHTML = `<span class="ctx-label"></span>` + (it.hint ? `<span class="ctx-hint"></span>` : '');
    b.querySelector('.ctx-label').textContent = it.label;
    if (it.hint) b.querySelector('.ctx-hint').textContent = it.hint;
    b.addEventListener('click', () => { closeContextMenu(); it.action(); });
    contextMenu.appendChild(b);
  }
  contextMenu.classList.remove('hidden');
  // position, clamped so the whole menu stays on-screen
  const r = contextMenu.getBoundingClientRect();
  contextMenu.style.left = Math.max(6, Math.min(x, innerWidth - r.width - 6)) + 'px';
  contextMenu.style.top = Math.max(6, Math.min(y, innerHeight - r.height - 6)) + 'px';
  // keyboard-opened: land focus on the first item so arrows/Enter work and a
  // screen reader enters the menu. (Closing clears innerHTML, which drops
  // focus back to the body — i.e. back to the canvas.)
  if (opts && opts.focus) { const f = ctxFocusables()[0]; if (f) f.focus(); }

  const onDown = (e) => { if (!contextMenu.contains(e.target)) closeContextMenu(); };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeContextMenu(); } };
  window.addEventListener('pointerdown', onDown, true);
  window.addEventListener('wheel', closeContextMenu, { passive: true });
  window.addEventListener('keydown', onKey, true);
  ctxDispose = () => {
    window.removeEventListener('pointerdown', onDown, true);
    window.removeEventListener('wheel', closeContextMenu);
    window.removeEventListener('keydown', onKey, true);
  };
}

// A right-click can itself focus an always-editable card body, so we can't
// judge "was the user editing?" from activeElement after the fact — record it
// at pointerdown, before focus moves.
let ctxPreActive = null;
const recordCtxPreActive = (e) => {
  // touch too: a long-press may become a contextmenu, and the same
  // "was the user editing?" question applies to it
  if (e.button === 2 || e.pointerType === 'touch') ctxPreActive = document.activeElement;
};
viewport.addEventListener('pointerdown', recordCtxPreActive, true);
dockPanel.addEventListener('pointerdown', recordCtxPreActive, true);

const onCanvasContextMenu = (e, menuOpts) => {
  // if the user was already editing text (or is inside an interactive frame),
  // leave the native menu alone for paste/spellcheck
  const pa = ctxPreActive;
  if (pa && (pa.tagName === 'IFRAME' ||
      ((pa.isContentEditable || pa.tagName === 'INPUT' || pa.tagName === 'TEXTAREA') && pa.contains(e.target)))) return;
  e.preventDefault();
  const world = pointerWorld(e);   // "here" respects whichever window was clicked
  // membership is sticky, so panel creations join the active tab and land
  // exactly where clicked — no clamping to the frame's rect
  const inDockMenu = pointerCtx(e.clientX, e.clientY) === 'dock';
  const nodeEl = e.target.closest && e.target.closest('.node');
  const connG = e.target.closest && e.target.closest('.conn');
  const items = [];

  if (nodeEl) {
    const id = nodeEl.dataset.id;
    if (!selectedNodes.has(id)) selectNode(id);     // right-click grabs the node it's on
    const many = selectedNodes.size > 1;
    const gn0 = getNode(id);
    const isButton = gn0 && gn0.type === 'card' && gn0.data.kind === 'button';
    const isFrameRegion = gn0 && gn0.type === 'card' && gn0.data.kind === 'frame';
    const isImage = gn0 && gn0.type === 'card' && gn0.data.kind === 'image';
    if (isFrameRegion) {
      const on = !!gn0.data.moveContents;
      items.push({
        label: (on ? '✓ ' : '') + 'Move items with frame',
        action: () => {
          if (on) delete gn0.data.moveContents; else gn0.data.moveContents = true;
          commit();
        },
      });
      const isHome = !!gn0.data.homeView;
      items.push({
        label: (isHome ? '✓ ' : '') + 'Use as default view',
        action: () => {
          // at most one home frame: clear the flag everywhere before setting
          for (const c of Object.values(state.board.cards)) if (c.kind === 'frame') delete c.homeView;
          if (!isHome) gn0.data.homeView = true;
          commit();
        },
      });
      items.push({ label: 'Rename', action: () => beginRename(nodeEl.querySelector('.frame-name')) });
      items.push('sep');
    }
    if (isButton) {
      items.push(...buttonMenuItems(id, nodeEl.querySelector('.btn-node-label')));
      items.push('sep');
    }
    if (isImage) {
      // The label is the image's alt text as well as its search name, so it
      // needs a route that doesn't depend on finding a hover-only target.
      items.push({ label: 'Rename', action: () => beginRename(nodeEl.querySelector('.image-label')) });
      items.push({ label: 'Crop', hint: '2×click', action: () => enterCrop(id) });
      if (gn0.data.crop) {
        items.push({
          label: 'Reset crop',
          action: () => { delete gn0.data.crop; renderImageNode(id); commit(); },
        });
      }
      items.push({ shapes: true, current: imageShape(gn0.data), onPick: (key) => setImagesShape([...selectedNodes], key) });
      items.push('sep');
    }
    // Both docks are kind-agnostic here on purpose: widening PINNABLE_KINDS
    // or DOCKABLE_KINDS lights these up for more node types with no further
    // menu work. Docking is a single-node action — a tab has one owner — so
    // it stands down on a multi-selection rather than silently picking one.
    if (isDockable(id) && !isPinned(id) && !many) {
      items.push(isDockTab(id)
        ? { label: 'Undock from side panel', action: () => undockNode(id) }
        : { label: 'Dock to side panel', action: () => dockNode(id) });
      items.push('sep');
    }
    if (gn0 && gn0.type === 'card' && PINNABLE_KINDS.has(gn0.data.kind) && !gn0.data.pinned) {
      items.push({ label: 'Pin to toolbar', action: () => pinNode(id) });
      items.push('sep');
    }
    items.push({ label: many ? 'Duplicate selection' : 'Duplicate', hint: '⌘D', action: duplicateSelection });
    items.push({ label: 'Copy', hint: '⌘C', action: copySelection });
    items.push({ label: 'Cut', hint: '⌘X', action: () => cutNodes([...selectedNodes]) });
    if (clipboard) items.push({ label: 'Paste here', hint: '⌘V', action: () => pasteClipboard(world, { intoDock: inDockMenu }) });
    // frames can't come forward (always behind by design), so only offer the
    // item when the selection holds something stackable
    if ([...selectedNodes].some((nid) => { const n = getNode(nid); return n && n.data.kind !== 'frame'; })) {
      items.push({ label: many ? 'Move selection to top' : 'Move to top', action: () => bringToFront([...selectedNodes]) });
    }
    items.push('sep');
    const gn = getNode(id);
    const curColor = (gn && gn.data.color) || null;   // reflects the right-clicked node
    items.push({ swatches: true, current: curColor, onPick: (key) => setNodesColor([...selectedNodes], key) });
    items.push('sep');
    items.push({ label: many ? 'Delete selection' : 'Delete ' + nodeKind(id).toLowerCase(), hint: 'Del', danger: true, action: () => deleteNodes([...selectedNodes]) });
  } else if (connG) {
    const id = connG.dataset.id;
    selectConn(id);
    const hasLabel = !!(state.board.connections[id] && state.board.connections[id].label);
    items.push({ label: hasLabel ? 'Edit label' : 'Add label', hint: '2×click', action: () => beginConnLabelEdit(id) });
    items.push('sep');
    items.push({ label: 'Delete connection', hint: 'Del', danger: true, action: () => deleteConnection(id) });
  } else {
    // creations from the panel menu join the active tab (membership is
    // gesture-based; the embed modal carries the flag through its submit)
    for (const t of ADD_TOOLS) {
      items.push({ label: t.menu, action: () => t.at(world, { intoDock: inDockMenu }) });
    }
    if (clipboard) items.push({ label: 'Paste here', hint: '⌘V', action: () => pasteClipboard(world, { intoDock: inDockMenu }) });
    items.push('sep');
    items.push({ label: 'Select all', hint: '⌘A', action: selectAllNodes });
  }
  openContextMenu(e.clientX, e.clientY, items, menuOpts);
};
viewport.addEventListener('contextmenu', onCanvasContextMenu);
dockPanel.addEventListener('contextmenu', onCanvasContextMenu);

// Keyboard equivalent of a right-click. Selection is virtual — no node holds
// DOM focus — so there's nothing for the browser's own ContextMenu key to
// aim at; this drives the SAME onCanvasContextMenu with a synthetic event
// pointed at the selected node (or connection) and its on-screen anchor.
export function openMenuForSelection() {
  let target, cx, cy;
  if (state.selectedConn) {
    if (!connVisible(state.selectedConn)) return;
    const entry = connEls.get(state.selectedConn);
    const r = entry.g.getBoundingClientRect();
    target = entry.g; cx = r.left + r.width / 2; cy = r.top + r.height / 2;
  } else if (selectedNodes.size === 1) {
    const el = nodeEls.get([...selectedNodes][0]);
    if (!el) return;
    const r = el.getBoundingClientRect();
    target = el; cx = r.left + Math.min(28, r.width / 2); cy = r.top + Math.min(28, r.height / 2);
  } else return;
  ctxPreActive = null;   // synthetic, not a pointerdown — no "was editing" state applies
  onCanvasContextMenu({ target, clientX: cx, clientY: cy, button: 0, preventDefault() {} }, { focus: true });
}

// How did the focused element get focus? Recorded AT focus time, from the
// last input: :focus-visible can't answer this for Space, because any key
// press — Space itself included — promotes a mouse-focused button to
// focus-visible. Focus that a dialog restores after a mouse click counts as
// pointer focus too, which is what the user would expect.
let lastInputPointer = false;
const pointerFocused = new WeakSet();
window.addEventListener('pointerdown', () => { lastInputPointer = true; }, true);
window.addEventListener('keydown', (e) => { if (e.code !== 'Space') lastInputPointer = false; }, true);
document.addEventListener('focusin', (e) => {
  if (lastInputPointer) pointerFocused.add(e.target); else pointerFocused.delete(e.target);
});

window.addEventListener('keydown', (e) => {
  if (e.code !== 'Space') return;
  const ae = document.activeElement;
  if (ae && (ae.isContentEditable || ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) return;
  // Space is the native "press" for a focused control. Keep it where the
  // user means a press: inside a dialog (nothing to pan behind one), or on a
  // control reached by keyboard. A MOUSE click leaves Chrome's focus on the
  // button, and there Space must stay pan — not press that button again.
  if (document.querySelector('.modal-overlay:not(.hidden)')) return;
  if (ae && ae !== document.body && !pointerFocused.has(ae)) return;
  e.preventDefault();                  // don't scroll / click a mouse-focused button
  if (!state.spaceHeld) { state.spaceHeld = true; document.body.classList.add('space-pan'); }
});
window.addEventListener('keyup', (e) => {
  if (e.code === 'Space') { state.spaceHeld = false; document.body.classList.remove('space-pan'); }
});
window.addEventListener('blur', () => { state.spaceHeld = false; document.body.classList.remove('space-pan'); });

// Insurance against focus-scroll: if anything ever manages to scroll the
// container (e.g. a loading iframe grabbing focus), snap it back — we drive
// the view with transform, never native scroll. (overflow:clip should already
// prevent this; this catches the document-level case too.)
const pinScroll = (el) => { if (el && (el.scrollLeft || el.scrollTop)) { el.scrollLeft = 0; el.scrollTop = 0; } };
viewport.addEventListener('scroll', () => pinScroll(viewport), { passive: true });
window.addEventListener('scroll', () => { pinScroll(document.scrollingElement); pinScroll(document.body); }, { passive: true });

let wheelRAF = 0;
viewport.addEventListener('wheel', (e) => {
  e.preventDefault();
  exitInteract();
  // Ctrl+scroll, and trackpad pinch (which the browser reports as a
  // wheel event with ctrlKey set), zoom about the cursor. Plain
  // scroll / two-finger swipe pans.
  if (e.ctrlKey) {
    zoomAround(state.board.viewport.zoom * Math.exp(-e.deltaY * ZOOM_SPEED), e.clientX, e.clientY);
    return;
  }
  // Pan: accumulate deltas now, apply once per animation frame. Wheel events
  // can arrive several per frame; coalescing avoids redundant transform/grid
  // repaints and keeps the motion locked to the paint cycle.
  state.board.viewport.x -= e.deltaX;
  state.board.viewport.y -= e.deltaY;
  markPanActive();
  if (!wheelRAF) {
    wheelRAF = requestAnimationFrame(() => {
      wheelRAF = 0;
      applyViewport();
      commit({ viewportOnly: true });
    });
  }
}, { passive: false });
