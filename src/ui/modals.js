// ════════════════════════════════════════════════════════
//  MODALS — the themed dialogs: button link, embed URL, clear board,
//  delete-linked-items and delete board. Each is wired through
//  wireModal() so Escape and focus return behave the same everywhere.
// ════════════════════════════════════════════════════════
import './listbox-nav.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { commit } from '../core/commit.js';
import { boardIsEmpty } from '../core/export.js';
import { libraryEntry } from '../core/library.js';
import { clearSelection } from '../interaction/selection.js';
import { deepLinkNodeId, normalizeUrl } from '../model/sanitize.js';
import { setButtonAction } from '../nodes/button.js';
import { homeFrameId } from '../nodes/frame.js';
import { createIframe, exitInteract, renderIframe, scheduleFrameEval } from '../nodes/iframe.js';
import { getNode, nodeEls } from '../nodes/registry.js';
import { state } from '../state.js';
import { fitToContent, frameNode, setMainViewport, zoomStep, zoomTo100 } from '../view/fit.js';
import { hydrateAll, reconcileToBoard } from '../view/hydration.js';
import { toWorld } from '../view/view.js';
import { removeBoard } from './board-library.js';
import { makeListNav } from './listbox-nav.js';
import { nodeSearchText } from './quick-jump.js';
import { nodeKind, nodeTitle } from './rich-text.js';

const blModal = document.getElementById('button-link-modal');
const blInput = document.getElementById('bl-input');
const blList = document.getElementById('bl-list');
const blUseUrl = document.getElementById('bl-use-url');
const blNav = makeListNav(blList, blInput);
let blButtonId = null;

// Focus trap: while a modal is open, Tab cycles inside it instead of
// wandering into the page behind the overlay. Capture-phase so it wins over
// the canvas Tab handler even when focus has landed on the body.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Tab') return;
  const overlay = document.querySelector('.modal-overlay:not(.hidden)');
  if (!overlay) return;
  const focusables = [...overlay.querySelectorAll('button:not([disabled]), input')]
    .filter((el) => el.offsetParent !== null);
  if (!focusables.length) return;
  e.preventDefault();
  e.stopPropagation();
  const i = focusables.indexOf(document.activeElement);
  const next = i === -1 ? 0
    : (i + (e.shiftKey ? -1 : 1) + focusables.length) % focusables.length;
  focusables[next].focus();
}, true);

// Modals steal keyboard focus on open; put it back where it was on close so
// a keyboard user isn't dumped at the top of the page (WCAG focus order).
let modalReturnFocus = null;
export function rememberModalFocus() { modalReturnFocus = document.activeElement; }
export function restoreModalFocus() {
  const el = modalReturnFocus;
  modalReturnFocus = null;
  if (el && el.isConnected && el.focus && el !== document.body) el.focus();
}

// Registry for the global Escape chain (KEYBOARD) and backdrop-click dismiss.
// open()/close() still own their own focus save/restore — this only
// centralizes the two bits every overlay repeated identically.
export const MODALS = [];
export function wireModal(el, close) {
  // 'click', not 'pointerdown': the backdrop isn't focusable, so mousedown's
  // default focus-shift (to <body>) fires between the two — closing on
  // pointerdown would have restoreModalFocus() win the race and then get
  // silently clobbered by that default action right after.
  el.addEventListener('click', (e) => { if (e.target === el) close(); });
  MODALS.push({ el, close });
}

export function openButtonLinkModal(id) {
  blButtonId = id;
  rememberModalFocus();
  blModal.classList.remove('hidden');
  const a = state.board.cards[id] && state.board.cards[id].action;
  blInput.value = a && a.type === 'url' ? a.target : '';
  renderBlList(blInput.value);
  blInput.focus();
  blInput.select();
}
function closeButtonLinkModal() {
  blModal.classList.add('hidden');
  blButtonId = null;
  restoreModalFocus();
}

// A plain search term filters board items; anything URL-shaped enables the
// "Link to URL" action instead.
export function looksLikeUrl(v) {
  const s = (v || '').trim();
  return /^https?:\/\/\S+$/i.test(s) || /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(s);
}
function renderBlList(query) {
  hydrateAll();          // search text lives in the DOM
  const raw = (query || '').trim();
  // a pasted Copy-ID deep link names a board item: search by the id in it
  const hashId = deepLinkNodeId(raw);
  const q = (hashId && getNode(hashId) ? hashId : raw).toLowerCase();
  blUseUrl.disabled = !looksLikeUrl(raw);
  blList.innerHTML = '';
  let any = false;
  for (const id of nodeEls.keys()) {
    if (id === blButtonId) continue;                    // a button linking to itself is a no-op
    if (q && !nodeSearchText(id).includes(q)) continue;
    any = true;
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'np-item';
    item.innerHTML = '<span class="np-type"></span><span class="np-label"></span>';
    item.querySelector('.np-type').textContent = nodeKind(id);
    item.querySelector('.np-label').textContent = nodeTitle(id);
    item.addEventListener('click', () => {
      const btn = blButtonId;
      closeButtonLinkModal();
      setButtonAction(btn, { type: 'node', target: id });
    });
    blList.appendChild(item);
  }
  if (!any) {
    const empty = document.createElement('div');
    empty.className = 'np-empty';
    empty.textContent = looksLikeUrl(q) ? 'Press Enter to link this URL' : 'No matching items';
    blList.appendChild(empty);
  }
  blNav.setSel(0);
}
function submitBlUrl() {
  const url = normalizeUrl(blInput.value);
  if (!url || !looksLikeUrl(blInput.value)) { blInput.focus(); return; }
  const btn = blButtonId;
  closeButtonLinkModal();
  setButtonAction(btn, { type: 'url', target: url });
}
blInput.addEventListener('input', () => renderBlList(blInput.value));
blInput.addEventListener('keydown', (e) => {
  // Escape is handled by the global MODALS chain in KEYBOARD.
  if (e.key === 'ArrowDown') { e.preventDefault(); blNav.move(1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); blNav.move(-1); }
  else if (e.key === 'Enter') {
    e.preventDefault();
    // a deep link that resolves on this board beats the "Link to URL" path
    const nid = deepLinkNodeId(blInput.value);
    const sel = blNav.selected() || blList.querySelector('.np-item');
    if (nid && getNode(nid) && sel) { sel.click(); return; }
    if (looksLikeUrl(blInput.value)) { submitBlUrl(); return; }
    if (sel) sel.click();
  }
});
blUseUrl.addEventListener('click', submitBlUrl);
document.getElementById('bl-cancel').addEventListener('click', closeButtonLinkModal);
wireModal(blModal, closeButtonLinkModal);

// ── Themed modal — creates a new frame, or edits an existing frame's URL ──
export const frameModal = document.getElementById('frame-modal');
const frameUrl = document.getElementById('frame-url');
const frameModalTitle = document.getElementById('frame-modal-title');
const frameAddBtn = document.getElementById('frame-add');
let frameModalMode = { type: 'create' };

export function openFrameModal(mode) {
  frameModalMode = mode;
  const isEdit = mode.type === 'edit';
  frameModalTitle.textContent = isEdit ? 'Edit embed URL' : 'Embed a web page';
  frameAddBtn.textContent = isEdit ? 'Save' : 'Add embed';
  rememberModalFocus();
  frameModal.classList.remove('hidden');
  frameUrl.value = isEdit ? (mode.src || '') : '';
  frameUrl.focus();
  frameUrl.select();
}
function closeFrameModal() {
  frameModal.classList.add('hidden');
  restoreModalFocus();
}
function submitFrameModal() {
  const src = normalizeUrl(frameUrl.value);
  if (!src) { frameUrl.focus(); return; }
  const mode = frameModalMode;
  closeFrameModal();
  if (mode.type === 'edit') {
    const data = state.board.iframes[mode.id];
    if (data) {
      data.src = src;
      const el = nodeEls.get(mode.id);
      el.classList.remove('loaded');                 // reset so the new URL lazy-loads
      el.querySelector('.iframe-frame').removeAttribute('src');
      renderIframe(mode.id);                          // refresh label + placeholder host
      scheduleFrameEval();                            // reload if currently in view
      commit();
    }
  } else {
    const c = mode.at || toWorld(innerWidth / 2, innerHeight / 2);
    createIframe(c.x - 240, c.y - 160, src, { intoDock: mode.intoDock });   // panel menu
  }
}

document.getElementById('frame-add').addEventListener('click', submitFrameModal);
document.getElementById('frame-cancel').addEventListener('click', closeFrameModal);
frameUrl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); submitFrameModal(); }
});
wireModal(frameModal, closeFrameModal);

document.getElementById('fitContent').addEventListener('click', fitToContent);

// On-screen zoom widget — always zooms the canvas, regardless of where the
// cursor is, so it never conflicts with an interactive iframe.
document.getElementById('zoomIn').addEventListener('click', () => zoomStep(1));
document.getElementById('zoomOut').addEventListener('click', () => zoomStep(-1));
document.getElementById('zoomReset').addEventListener('click', zoomTo100);
document.getElementById('zoomFit').addEventListener('click', fitToContent);

document.getElementById('resetView').addEventListener('click', () => {
  exitInteract();
  // a frame marked "Use as default view" is home; otherwise the origin is
  const home = homeFrameId();
  if (home) { frameNode(home); return; }
  setMainViewport(0, 0, 1);
});

// ── Clear board (typed-CLEAR confirmation modal) ──
const clearModal = document.getElementById('clear-modal');
const clearInput = document.getElementById('clear-confirm');
const clearConfirmBtn = document.getElementById('clear-confirm-btn');

function doClearBoard() {
  state.board.cards = {}; state.board.iframes = {}; state.board.connections = {};
  // The same teardown undo and merges use, not a hand-rolled subset: it also
  // closes the dock, drops pinned chips, exits crop and prunes pendingNodes.
  clearSelection();
  reconcileToBoard();
  commit();
}
function openClearModal() {
  if (boardIsEmpty()) return;            // nothing to clear
  rememberModalFocus();
  clearModal.classList.remove('hidden');
  clearInput.value = '';
  clearConfirmBtn.disabled = true;
  clearInput.focus();
}
function closeClearModal() { clearModal.classList.add('hidden'); restoreModalFocus(); }
function confirmClear() {
  if (clearInput.value !== 'CLEAR') return;
  closeClearModal();
  doClearBoard();
}

document.getElementById('clearBoard').addEventListener('click', openClearModal);
clearInput.addEventListener('input', () => { clearConfirmBtn.disabled = clearInput.value !== 'CLEAR'; });
clearInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); confirmClear(); }
});
clearConfirmBtn.addEventListener('click', confirmClear);
document.getElementById('clear-cancel').addEventListener('click', closeClearModal);
wireModal(clearModal, closeClearModal);

// ── Delete linked items (unlink / keep / cancel) — see deleteNodes ──
const unlinkModal = document.getElementById('unlink-modal');
const unlinkTitle = document.getElementById('unlink-title');
const unlinkNote = document.getElementById('unlink-note');
let unlinkGo = null;
const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
export function openUnlinkModal(ids, refs, go) {
  if (!unlinkModal.classList.contains('hidden')) return;   // a repeat Delete keypress
  unlinkGo = go;
  const cards = refs.filter((r) => r.kind === 'card');
  const buttons = refs.length - cards.length;
  const links = cards.reduce((n, r) => n + r.count, 0);
  unlinkTitle.textContent = ids.length === 1
    ? 'Delete “' + nodeTitle(ids[0]) + '”?'
    : 'Delete ' + ids.length + ' items?';
  const from = [];
  // "2 cards" when each holds one link; "3 links in 2 cards" otherwise
  if (links) from.push(links === cards.length ? plural(links, 'card')
    : plural(links, 'link') + ' in ' + plural(cards.length, 'card'));
  if (buttons) from.push(plural(buttons, 'button'));
  const what = [];
  if (links) what.push('keeps the linked text');
  if (buttons) what.push((buttons === 1 ? 'clears the button’s' : 'clears those buttons’') + ' target');
  unlinkNote.textContent = (ids.length === 1 ? 'It is' : 'They are') + ' linked from ' +
    from.join(' and ') + '. Unlinking ' + what.join(' and ') + '.';
  rememberModalFocus();
  unlinkModal.classList.remove('hidden');
  document.getElementById('unlink-confirm').focus();
}
function closeUnlinkModal() { unlinkModal.classList.add('hidden'); unlinkGo = null; restoreModalFocus(); }
function finishUnlink(unlink) {
  const go = unlinkGo;
  closeUnlinkModal();
  if (go) go(unlink);
}
document.getElementById('unlink-confirm').addEventListener('click', () => finishUnlink(true));
document.getElementById('unlink-keep').addEventListener('click', () => finishUnlink(false));
document.getElementById('unlink-cancel').addEventListener('click', closeUnlinkModal);
wireModal(unlinkModal, closeUnlinkModal);

// ── Delete board (typed-DELETE confirmation modal) ──
// Clearing a board demands typed confirmation; deleting a whole board is
// strictly bigger, so it can't hide behind a double-click on a trash icon.
const deleteBoardModal = document.getElementById('delete-board-modal');
const deleteBoardInput = document.getElementById('delete-board-confirm');
const deleteBoardBtn = document.getElementById('delete-board-btn');
let deleteBoardTarget = null;
export function openDeleteBoardModal(id) {
  const entry = libraryEntry(id);
  if (!entry) return;
  deleteBoardTarget = id;
  document.getElementById('delete-board-name').textContent = entry.name;
  // a Drive-backed board only leaves this device — its file survives
  document.getElementById('delete-board-note').textContent = entry.mode === 'drive'
    ? 'This removes the board from this device. Its file stays in your Google Drive.'
    : 'This permanently deletes the board and everything on it. There is no undo.';
  rememberModalFocus();
  deleteBoardModal.classList.remove('hidden');
  deleteBoardInput.value = '';
  deleteBoardBtn.disabled = true;
  deleteBoardInput.focus();
}
function closeDeleteBoardModal() {
  deleteBoardTarget = null;
  deleteBoardModal.classList.add('hidden');
  restoreModalFocus();
}
function confirmDeleteBoard() {
  if (deleteBoardInput.value !== 'DELETE' || !deleteBoardTarget) return;
  const id = deleteBoardTarget;
  closeDeleteBoardModal();
  removeBoard(id);
}
deleteBoardInput.addEventListener('input', () => { deleteBoardBtn.disabled = deleteBoardInput.value !== 'DELETE'; });
deleteBoardInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); confirmDeleteBoard(); }
});
deleteBoardBtn.addEventListener('click', confirmDeleteBoard);
document.getElementById('delete-board-cancel').addEventListener('click', closeDeleteBoardModal);
wireModal(deleteBoardModal, closeDeleteBoardModal);
