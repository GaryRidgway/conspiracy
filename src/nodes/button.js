// ════════════════════════════════════════════════════════
//  BUTTON NODE — a pill that navigates on click: fly to a board item, or
//  open a URL in a new tab. The link is set via the right-click menu (or
//  the modal that opens on creation). data: { kind:'button', title,
//  action?: { type:'node'|'url', target } }.
// ════════════════════════════════════════════════════════
import '../ui/color-filter.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { commit } from '../core/commit.js';
import { startNodeDrag } from '../interaction/drag.js';
import { nodePointerSelect, selectNode } from '../interaction/selection.js';
import { labelFor } from '../model/labels.js';
import { deepLinkNodeId, safeNavUrl } from '../model/sanitize.js';
import { state } from '../state.js';
import { renderCard } from '../ui/color-filter.js';
import { addToDockTab, worldFor } from '../ui/dock-window.js';
import { openButtonLinkModal } from '../ui/modals.js';
import { isPinned, renderPinDock } from '../ui/pin-dock.js';
import { flashNode } from '../ui/quick-jump.js';
import { nodeTitle } from '../ui/rich-text.js';
import { frameNode } from '../view/fit.js';
import { applyNodeColor, applyNodeZ } from './card.js';
import { dockRoot } from './docked-buttons.js';
import { addPorts } from './ports.js';
import { getNode, newId, nodeEls } from './registry.js';

export function renderButton(id) {
  const data = state.board.cards[id];
  let el = nodeEls.get(id);
  if (!el) {
    el = document.createElement('div');
    el.className = 'node btn-node';
    el.dataset.id = id;
    el.innerHTML = `<span class="btn-disc"><span class="icon"></span></span><span class="btn-node-label" spellcheck="false"></span>`;
    worldFor(id).appendChild(el);
    nodeEls.set(id, el);
    wireButton(id, el);
    addPorts(el, id);
  }
  el.style.left = data.x + 'px';
  el.style.top = data.y + 'px';
  applyNodeColor(el, data.color);
  applyNodeZ(el, data);

  const labelEl = el.querySelector('.btn-node-label');
  if (document.activeElement !== labelEl) labelEl.textContent = data.title || 'Button';
  // the icon telegraphs what the click does
  const a = data.action;
  el.querySelector('.icon').className = 'icon ' +
    (!a || !a.target ? 'icon-add' : a.type === 'url' ? 'icon-link' : 'icon-center_focus_strong');
  el.title = !a || !a.target ? 'Click to set this button’s link'
    : a.type === 'url' ? a.target : 'Go to: ' + nodeTitle(a.target);
  return el;
}

function wireButton(id, el) {
  el.addEventListener('pointerdown', (e) => nodePointerSelect(id, e), true);

  const labelEl = el.querySelector('.btn-node-label');
  // Click (press without moving) fires the action; any real movement is a
  // drag. Renaming happens via the context menu, never a click.
  let down = null;
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.classList.contains('port')) return;
    down = { x: e.clientX, y: e.clientY, shift: e.shiftKey };
    if (labelEl.isContentEditable) return;
    // docked: the button is part of its assembly — drag the whole thing by
    // its root (Detach lives in the right-click menu)
    const d = state.board.cards[id];
    const rootId = d.attachedTo ? dockRoot(id) : null;
    const rootEl = rootId && rootId !== id && nodeEls.get(rootId);
    if (rootEl) startNodeDrag(rootId, rootEl, e);
    else startNodeDrag(id, el, e);
  });
  // Run on `click`, not pointerup: a touch gesture that claims the press
  // (long-press menu, pinch) cancels it with a window-level pointercancel and
  // a click squelch, neither of which a pointerup listener here would see.
  // A menu opened from this press (long-press, macOS Ctrl+click) ends it too.
  el.addEventListener('contextmenu', () => { down = null; });
  el.addEventListener('click', (e) => {
    if (!down) return;
    const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4;
    const shift = down.shift;
    down = null;
    if (!moved && !shift && !labelEl.isContentEditable) runButtonAction(id);
  });

  // inline rename (opened from the context menu): commit on blur/Enter
  labelEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); labelEl.blur(); }
  });
  labelEl.addEventListener('input', () => { state.board.cards[id].title = labelEl.textContent; commit({ coalesce: true, affects: { ids: [id], color: false } }); });
  labelEl.addEventListener('blur', () => {
    labelEl.removeAttribute('contenteditable');
    const d = state.board.cards[id];
    if (!d) return;
    d.title = labelEl.textContent.trim();
    renderButton(id);
    commit();
  });
}

export function runButtonAction(id) {
  const data = state.board.cards[id];
  if (!data || data.kind !== 'button') return;
  const a = data.action;
  // no link yet (or the target item was deleted): configure instead
  if (!a || !a.target || (a.type === 'node' && !getNode(a.target))) { openButtonLinkModal(id); return; }
  if (a.type === 'url') {
    // a URL that is really a Copy-ID deep link to an item on this board
    // navigates in place — opening the whole app in a second tab helps no one
    const nid = deepLinkNodeId(a.target);
    if (nid && getNode(nid)) { frameNode(nid); selectNode(nid); flashNode(nid); return; }
    const url = safeNavUrl(a.target);   // untrusted board data — never window.open a javascript: URL
    if (url) window.open(url, '_blank', 'noopener');
  } else {
    frameNode(a.target);
    selectNode(a.target);
    flashNode(a.target);
  }
}

// The stock label a fresh button carries. Anything else is a name the user
// chose, and linking must never overwrite that.
const BUTTON_DEFAULT_TITLE = 'Button';

// What a button linked to `action` should be called. A button's whole purpose
// is its destination, so "Button" tells you nothing that the link doesn't
// already know — and naming it by hand right after choosing the target is a
// step nobody wants. A node target takes the item's own title; a URL takes its
// host, the same shorthand an embed's label uses.
function actionLabel(action) {
  if (!action) return null;
  if (action.type === 'node') return getNode(action.target) ? nodeTitle(action.target) : null;
  if (action.type === 'url') return labelFor(action.target);
  return null;
}

export function setButtonAction(id, action) {
  const data = state.board.cards[id];
  if (!data || data.kind !== 'button') return;
  if (action) data.action = action; else delete data.action;
  // Adopt the target's name, but only over the stock one — never over a name
  // the user typed, and never when unlinking (a button that loses its link
  // keeps the label, which is the only thing left identifying it).
  if (action && (!data.title || data.title === BUTTON_DEFAULT_TITLE)) {
    const label = actionLabel(action);
    if (label) data.title = label;
  }
  if (isPinned(id)) renderPinDock();   // pinned buttons live in the dock, not the canvas
  else renderButton(id);
  commit();
}

export function createButton(worldX, worldY, opts) {   // opts: see createCard
  const id = newId('c_');
  state.board.cards[id] = { kind: 'button', x: Math.round(worldX), y: Math.round(worldY), title: BUTTON_DEFAULT_TITLE };
  if (opts && opts.intoDock) addToDockTab([id]);
  commit();
  renderCard(id);
  selectNode(id);
  openButtonLinkModal(id);   // a button without a link does nothing — set it now
  return id;
}
