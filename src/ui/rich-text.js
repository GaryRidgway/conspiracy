// ════════════════════════════════════════════════════════
//  RICH TEXT — card bodies are sanitized HTML, edited with a
//  mini toolbar (bold / italic / list) and inline node links.
// ════════════════════════════════════════════════════════
import '../interaction/keyboard.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { ASSETS } from '../core/assets.js';
import { commit } from '../core/commit.js';
import { undo, undoWouldRestore } from '../core/undo.js';
import { selectNode } from '../interaction/selection.js';
import { CARD_KIND_LABEL, recordTitle } from '../model/labels.js';
import { deepLinkNodeId, normalizeUrl, sanitizeHtml } from '../model/sanitize.js';
import { redrawConnectionsFor } from '../nodes/connections.js';
import { getNode, nodeEls } from '../nodes/registry.js';
import { state } from '../state.js';
import { frameNode } from '../view/fit.js';
import { hydrateAll } from '../view/hydration.js';
import { ctxViewport, inDock } from './dock-window.js';
import { makeListNav } from './listbox-nav.js';
import { looksLikeUrl } from './modals.js';

// The other half of the sanitizer's image contract: a stored `<img
// data-asset>` has no src, so give it one from the asset store. Idempotent —
// renderCard calls it on every render, and a card re-renders constantly.
//
// Async by nature (IndexedDB), so it re-checks the element before writing:
// a pull can replace the whole body between the query and its answer.
export function hydrateAssets(root) {
  for (const img of root.querySelectorAll('img[data-asset]')) {
    const id = img.dataset.asset;
    if (img.dataset.assetLoaded === id) continue;
    ASSETS.url(id).then((u) => {
      if (!img.isConnected || img.dataset.asset !== id) return;
      if (u) { img.src = u; img.dataset.assetLoaded = id; img.classList.remove('asset-missing'); }
      // No bytes on this device: a board synced before its images arrived, or
      // an evicted store. Show a sized placeholder rather than nothing, and
      // leave assetLoaded unset so a later render tries again.
      else img.classList.add('asset-missing');
    });
  }
}

// Follow a link inside a card body: node links frame their target;
// external (http) links open in a new tab.
export function followLink(a) {
  const href = a.getAttribute('href');
  const nid = linkTargetId(a);
  if (nid && getNode(nid)) { frameNode(nid); selectNode(nid); return; }
  // a deleted target: say so rather than doing nothing (or, for a deep
  // link, opening the whole app in a new tab only to land on nothing)
  if (nid) { explainBrokenLink(nid); return; }
  if (href && /^https?:/i.test(href)) window.open(href, '_blank', 'noopener');
}
// The board item a card-body link names: a chip's data-node, or a pasted
// Copy-ID deep link — still a node link, just spelled as a URL.
export function linkTargetId(a) {
  return a.dataset.node || deepLinkNodeId(a.getAttribute('href'));
}

// A link whose item is gone shows as broken (dimmed, ⚠). Derived view state,
// never stored: sanitizeHtml drops the class and title on the way into a
// record, so an undo or merge that restores the item heals the link on the
// next refresh, and nothing about it syncs. Refreshed by renderCard (its own
// body), reconcileToBoard (undo/pull/merge), deleteNodes and a paste that
// brings cut items back under their old ids.
export function refreshBrokenLinks(root) {
  for (const a of (root || document).querySelectorAll('.card-body a[href]')) {
    const id = linkTargetId(a);
    const broken = !!id && !getNode(id);
    if (a.classList.contains('link-broken') === broken) continue;
    a.classList.toggle('link-broken', broken);
    if (broken) a.title = 'Linked item was deleted';
    else a.removeAttribute('title');
  }
}

// Same non-blocking shape as the merge/storage notices, in its own slot.
const linkNotice = document.createElement('div');
linkNotice.id = 'link-notice';
linkNotice.className = 'app-notice hidden';
linkNotice.setAttribute('role', 'status');
linkNotice.innerHTML =
  '<span class="notice-text"></span>' +
  '<button class="notice-show hidden" type="button">Undo</button>' +
  '<button class="notice-dismiss" type="button" title="Dismiss" aria-label="Dismiss">×</button>';
document.body.appendChild(linkNotice);
let linkNoticeTimer = null;
let linkNoticeId = null;
const hideLinkNotice = () => { linkNotice.classList.add('hidden'); clearTimeout(linkNoticeTimer); };
linkNotice.querySelector('.notice-dismiss').addEventListener('click', hideLinkNotice);
// Re-check at click time: the button lives 6 s, and an edit made meanwhile
// would otherwise be what this Undo reverts, with the item still gone.
linkNotice.querySelector('.notice-show').addEventListener('click', () => {
  hideLinkNotice();
  if (undoWouldRestore(linkNoticeId)) undo();
});
// Offer Undo only when the very next undo step is the one that restores it.
function explainBrokenLink(id) {
  linkNoticeId = id;
  const canUndo = undoWouldRestore(id);
  linkNotice.querySelector('.notice-text').textContent = canUndo
    ? 'The item this links to was just deleted.'
    : 'The item this links to was deleted.';
  linkNotice.querySelector('.notice-show').classList.toggle('hidden', !canUndo);
  linkNotice.classList.remove('hidden');
  clearTimeout(linkNoticeTimer);
  linkNoticeTimer = setTimeout(hideLinkNotice, 6000);
}
// Track ⌘/Ctrl so the CSS can show a hand over links in the card being
// edited only while a click would follow them. Observes, never intercepts:
// no preventDefault, so it needs no onCanvas/editing guard. pointermove
// catches a modifier pressed while another window had focus.
const syncLinkMod = (e) => document.body.classList.toggle('link-mod', e.metaKey || e.ctrlKey);
window.addEventListener('keydown', syncLinkMod);
window.addEventListener('keyup', syncLinkMod);
window.addEventListener('pointermove', syncLinkMod, { passive: true });
window.addEventListener('blur', () => document.body.classList.remove('link-mod'));

export function saveCardBody(id, bodyEl) {
  const data = state.board.cards[id];
  if (!data) return;
  data.body = sanitizeHtml(bodyEl.innerHTML);
  redrawConnectionsFor(id);   // body height may have changed
  commit({ coalesce: true, affects: { ids: [id], color: false } });
}

export function nodeTitle(id) {
  const n = getNode(id);
  return n ? recordTitle(n.type, n.data) : 'node';
}
export function nodeKind(id) {
  const n = getNode(id);
  if (!n) return '';
  if (n.type === 'card') return CARD_KIND_LABEL[n.data.kind] || 'Card';
  return 'Embed';
}

// ── floating toolbar ──
let savedRange = null;        // selection captured when opening the picker
let editingLink = null;       // an existing link (node chip or web link) the picker will re-target

// The link the caret/selection is currently on (so the link button edits
// it instead of inserting a new one), or null.
function linkAtSelection(bodyEl) {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return null;
  const r = sel.getRangeAt(0);
  if (!bodyEl.contains(r.startContainer)) return null;
  const LINK = 'a.node-link, a[href]';
  const isLink = (n) => (n && n.nodeType === 1 && n.matches && n.matches(LINK)) ? n : null;
  // 1) caret inside a link: the usual case for a web link (its text is
  //    editable), rare for a chip (contenteditable=false). Both ends must sit
  //    in the SAME link — a drag that starts on a link's text and runs on
  //    past it is a request to link that wider text, not to edit the link.
  const linkAround = (cont) => {
    const el = cont.nodeType === 3 ? cont.parentElement : cont;
    const a = el && el.closest && el.closest(LINK);
    return a && bodyEl.contains(a) ? a : null;
  };
  const anc = linkAround(r.startContainer);
  if (anc) return linkAround(r.endContainer) === anc ? anc : null;
  if (!r.collapsed && linkAround(r.endContainer)) return null;
  // 2) element container: chip selected, or sitting at / just before the offset
  const fromEl = (cont, off) => cont && cont.nodeType === 1
    ? (isLink(cont.childNodes[off]) || isLink(cont.childNodes[off - 1])) : null;
  // 3) text container: chip is the adjacent sibling of the caret
  const fromText = (cont, off) => {
    if (!cont || cont.nodeType !== 3) return null;
    if (off === 0) return isLink(cont.previousSibling);
    if (off === cont.length) return isLink(cont.nextSibling);
    return null;
  };
  return fromEl(r.startContainer, r.startOffset) || fromEl(r.endContainer, r.endOffset)
      || fromText(r.startContainer, r.startOffset) || fromText(r.endContainer, r.endOffset);
}
export const textToolbar = document.getElementById('text-toolbar');
const nodePicker = document.getElementById('node-picker');
const npFilter = document.getElementById('np-filter');
const npList = document.getElementById('np-list');
const npNav = makeListNav(npList, npFilter);

// The node the toolbar is anchored to, so it can re-track the card as the
// board pans/zooms (the toolbar is fixed-positioned in screen space).
let textToolbarEl = null;
// Clamping keeps the controls fully readable while their card is partly on
// screen (e.g. hugging a screen edge). Once the card is completely out of
// view the clamp must release so they scroll off WITH the card — otherwise
// they hug the edge, detached from anything visible.
const anchorOnScreen = (r) =>
  r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight;

// Off/return glide, shared by the toolbar and its picker.
//
// On screen the controls track the card every frame with NO transition
// (instant, no lag). The 0.3s ease runs only around the two crossings, and the
// two directions are NOT symmetric:
//
//  • Leaving: the card is fleeing, so re-pointing the target every frame would
//    restart the ease and the control could never keep up — it'd hang at the
//    edge. So we ease ONCE to a fully-off target, then FREEZE (a released flag)
//    until the card comes back.
//  • Returning: the card comes to REST, so we CHASE it — each frame eases
//    toward its CURRENT spot (never a stale one it can overshoot past) and lock
//    on the moment the control lands within LOCK_DIST. That kills both the
//    overshoot and the freeze-then-snap.
//
// A `.gliding` class carries the transition; a settle timer re-runs the
// positioner after an ease so a card at rest still locks with no further pans.
const GLIDE_MS = 300;
const LOCK_DIST = 40;   // px: how near the card the returning control locks on
// Push a control fully off screen toward whichever edge(s) its card exited,
// keeping its natural coordinate on the perpendicular axis so it slides
// straight off rather than diagonally to a corner.
function offScreenTarget(r, natLeft, natTop, w, h) {
  let left = natLeft, top = natTop;
  if (r.right <= 0) left = -w - 24;
  else if (r.left >= innerWidth) left = innerWidth + 24;
  if (r.bottom <= 0) top = -h - 24;
  else if (r.top >= innerHeight) top = innerHeight + 24;
  return { left, top };
}
function glideTo(el, left, top, onSettle) {
  clearTimeout(el._glideTimer);
  if (!el.classList.contains('gliding')) { el.classList.add('gliding'); void el.offsetWidth; }
  el.style.left = left + 'px';
  el.style.top = top + 'px';
  el._glideTimer = setTimeout(onSettle, GLIDE_MS + 40);   // re-evaluate once the ease lands
}
function lockTo(el, left, top) {
  clearTimeout(el._glideTimer);
  el.classList.remove('gliding');
  el.style.left = left + 'px';
  el.style.top = top + 'px';
}
const near = (el, left, top) => {
  const c = el.getBoundingClientRect();
  return Math.abs(c.left - left) <= LOCK_DIST && Math.abs(c.top - top) <= LOCK_DIST;
};

let toolbarReleased = false;
// Returns true if it (re)positioned, false if it left a frozen off-screen
// toolbar untouched — so the picker only re-tracks when the toolbar moved.
// The floating editing chrome scales with the card's own window zoom
// (main canvas or docked panel), clamped so it never becomes unusably
// small or comically large — otherwise a zoomed panel card gets a toolbar
// wildly out of proportion with the text being edited.
function editUiScale(cardEl) {
  const id = cardEl && cardEl.dataset && cardEl.dataset.id;
  const z = id && inDock(id) && state.dock ? ctxViewport('dock').zoom : state.board.viewport.zoom;
  return Math.max(0.7, Math.min(1.6, z));
}
function positionTextToolbar(cardEl) {
  const r = cardEl.getBoundingClientRect();
  textToolbar.style.transformOrigin = '0 0';
  textToolbar.style.transform = `scale(${editUiScale(cardEl)})`;
  const tb = textToolbar.getBoundingClientRect();     // post-scale footprint
  const th = tb.height, tw = tb.width;
  let left = Math.max(8, Math.min(r.left, innerWidth - tw - 8));
  let top = r.top - th - 8;
  if (top < 8) top = r.bottom + 8;                          // flip below when clipped above
  top = Math.max(8, Math.min(top, innerHeight - th - 8));   // …and never off the bottom
  if (!anchorOnScreen(r)) {
    if (toolbarReleased) return false;                      // fleeing card → freeze, don't chase
    toolbarReleased = true;                                 // just crossed off → one ease out
    const t = offScreenTarget(r, left, top, tw, th);
    glideTo(textToolbar, t.left, t.top, repositionTextToolbar);
    return true;
  }
  if (toolbarReleased) {                                    // returning → chase the card, lock when near
    if (near(textToolbar, left, top)) { toolbarReleased = false; lockTo(textToolbar, left, top); }
    else glideTo(textToolbar, left, top, repositionTextToolbar);
    return true;
  }
  lockTo(textToolbar, left, top);                           // steady on-screen tracking → instant
  return true;
}
// Cards auto-size to their text, so typing moves the anchor the toolbar is
// pinned to. That only matters below the card — a card grows DOWNWARD from a
// fixed top edge, so the flipped-below toolbar is the one that ends up
// sitting on the text it belongs to. Observed rather than driven from the
// body's `input` handler: growth is rarer than keystrokes, and the
// positioner reads layout, so per-keystroke would thrash it.
const editedCardResize = new ResizeObserver(() => repositionTextToolbar());

export function showTextToolbar(cardEl) {
  textToolbarEl = cardEl;
  toolbarReleased = false;
  textToolbar.classList.remove('gliding');
  clearTimeout(textToolbar._glideTimer);
  textToolbar.classList.remove('hidden');
  positionTextToolbar(cardEl);
  refreshTextToolbarState();         // opens showing where the caret already is
  editedCardResize.disconnect();     // one card at a time — the focused one
  editedCardResize.observe(cardEl);
}
export function repositionTextToolbar() {
  if (textToolbarEl && !textToolbar.classList.contains('hidden')) {
    const moved = positionTextToolbar(textToolbarEl);
    // the node picker hangs off the toolbar's link button — move it with the
    // toolbar, but only when the toolbar actually moved (so a frozen
    // off-screen toolbar doesn't drag the picker along frame after frame)
    if (moved && !nodePicker.classList.contains('hidden')) positionNodePicker();
  }
}
export function hideTextToolbar() {
  editedCardResize.disconnect();
  textToolbar.classList.add('hidden');
  textToolbarEl = null;
  closeNodePicker();
  state.activeBody = null;
}
export function hideTextToolbarIfIdle() {
  const ae = document.activeElement;
  if (ae && (ae.closest('#text-toolbar') || ae.closest('#node-picker'))) return;
  if (ae && ae.classList && ae.classList.contains('card-body')) return;
  hideTextToolbar();
}

document.execCommand('styleWithCSS', false, false);  // prefer <b>/<i> over inline styles
textToolbar.querySelectorAll('[data-cmd]').forEach((btn) => {
  btn.addEventListener('mousedown', (e) => e.preventDefault());  // keep the selection
  btn.addEventListener('click', () => {
    document.execCommand(btn.dataset.cmd, false);
    if (state.activeBody) saveCardBody(state.activeBody.id, state.activeBody.el);
    refreshTextToolbarState();     // the command just changed what it reports
  });
});

// Light up whichever commands are already in force at the caret. Without this
// the buttons are pure actions with no state, so mid-sentence there's no way
// to tell whether the next character comes out bold — and no way to see that
// a click turned bold OFF rather than on.
function refreshTextToolbarState() {
  if (!state.activeBody || textToolbar.classList.contains('hidden')) return;
  for (const btn of textToolbar.querySelectorAll('[data-cmd]')) {
    // queryCommandState throws on some commands in some engines, and reports
    // against the document selection — which is still inside the body here,
    // because the buttons preventDefault their mousedown.
    let on;
    try { on = document.queryCommandState(btn.dataset.cmd); } catch { on = false; }
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
  }
}
// selectionchange is the only event that fires for every way the caret can
// move — typing, arrows, clicking, and the browser's own ⌘B.
document.addEventListener('selectionchange', refreshTextToolbarState);

// ── inline node links ──
const ttLink = document.getElementById('tt-link');
// Capture where the link goes BEFORE focus leaves the card. mousedown is the
// last moment a pointer press still has it; a keyboard or screen-reader
// activation fires click alone, so click captures too unless mousedown just
// did — otherwise it would reuse a range left over from an earlier pick.
let linkCaptured = false;
function captureLinkTarget() {
  const sel = window.getSelection();
  const r = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
  savedRange = r && state.activeBody && state.activeBody.el.contains(r.startContainer) ? r.cloneRange() : null;
  // if the caret/selection is on an existing link, the picker re-targets it
  editingLink = state.activeBody ? linkAtSelection(state.activeBody.el) : null;
}
ttLink.addEventListener('mousedown', (e) => {
  e.preventDefault();
  captureLinkTarget();
  linkCaptured = true;
  // A press released elsewhere never clicks; left set, the flag made a later
  // keyboard press reuse this spot. A release ON the button clicks, and the
  // click clears it. Capture phase: the canvas stops some releases bubbling.
  window.addEventListener('mouseup', (ev) => { if (!ttLink.contains(ev.target)) linkCaptured = false; },
    { once: true, capture: true });
});
ttLink.addEventListener('click', () => {
  if (!linkCaptured) captureLinkTarget();
  linkCaptured = false;
  openNodePicker();
});

let pickerReleased = false;
function positionNodePicker() {
  if (!textToolbarEl) return;
  const cardR = textToolbarEl.getBoundingClientRect();
  // Anchor to the toolbar's TARGET position (its inline left/top) plus the
  // link button's fixed offset within it — NOT the button's live rect. While
  // the toolbar glides its rect is mid-transition; reading it would make the
  // picker chase a moving anchor. The target keeps the picker glued to it.
  const barLeft = parseFloat(textToolbar.style.left) || 0;
  const barTop = parseFloat(textToolbar.style.top) || 0;
  // the picker matches the toolbar's zoom-scale; anchor math multiplies the
  // link button's UNSCALED offsets by the same factor
  const s = editUiScale(textToolbarEl);
  nodePicker.style.transformOrigin = '0 0';
  nodePicker.style.transform = `scale(${s})`;
  const pr = nodePicker.getBoundingClientRect();
  const pw = pr.width, ph = pr.height;
  let left = Math.max(8, Math.min(barLeft + ttLink.offsetLeft * s, innerWidth - pw - 8));
  const top = barTop + (ttLink.offsetTop + ttLink.offsetHeight) * s + 6;
  if (!anchorOnScreen(cardR)) {                             // fleeing card → ease off once, freeze
    if (pickerReleased) return;
    pickerReleased = true;
    const t = offScreenTarget(cardR, left, top, pw, ph);
    glideTo(nodePicker, t.left, t.top, positionNodePicker);
    return;
  }
  if (pickerReleased) {                                     // returning → chase, lock when near
    if (near(nodePicker, left, top)) { pickerReleased = false; lockTo(nodePicker, left, top); }
    else glideTo(nodePicker, left, top, positionNodePicker);
    return;
  }
  lockTo(nodePicker, left, top);                            // steady tracking → instant
}
function isWebLink(a) { return !!a && !a.classList.contains('node-link'); }
let pickerFor = null;          // id of the card the open picker belongs to
function openNodePicker() {
  if (!state.activeBody) return;
  pickerFor = state.activeBody.id;
  // editing a web link: start from its current URL so a typo fix is one
  // keystroke away (it's selected, so typing a search replaces it)
  const prefill = isWebLink(editingLink) ? (editingLink.getAttribute('href') || '') : '';
  renderPickerList(prefill);
  pickerReleased = false;
  nodePicker.classList.remove('gliding');
  clearTimeout(nodePicker._glideTimer);
  nodePicker.classList.remove('hidden');
  positionNodePicker();
  npFilter.value = prefill;
  npFilter.placeholder = editingLink ? 'Change link target…' : 'Search this board, or paste an ID or URL…';
  npFilter.focus();
  npFilter.select();
}
function closeNodePicker() {
  nodePicker.classList.add('hidden');
  editingLink = null;
  savedRange = null;           // never carried into a later pick
  pickerFor = null;
}
// Focus moved into a different card while the picker was open: its saved
// range and link belong to the card it was opened from, so close it rather
// than let a pick land in one card while another card's record is saved.
export function closeNodePickerForOtherCard(id) {
  if (pickerFor && pickerFor !== id && !nodePicker.classList.contains('hidden')) closeNodePicker();
}

function renderPickerList(filter) {
  hydrateAll();          // search text lives in the DOM
  // accept a pasted "#node=ID" / full deep link, else plain text/id
  const raw = (filter || '').trim();
  const deepId = deepLinkNodeId(raw);
  const f = (deepId || raw).toLowerCase();

  npList.innerHTML = '';
  // re-targeting an existing chip: offer the way OUT of having a link at
  // all — unwrap it to plain text (there's no other affordance for this)
  if (editingLink) {
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'np-item np-remove';
    rm.innerHTML = '<span class="np-type">unlink</span><span class="np-label">Remove link</span>';
    rm.addEventListener('mousedown', (e) => e.preventDefault());
    rm.addEventListener('click', removeEditingLink);
    npList.appendChild(rm);
  }
  const ids = [...nodeEls.keys()].filter((id) => !state.activeBody || id !== state.activeBody.id);
  let any = false;
  for (const id of ids) {
    const kind = nodeKind(id);
    const primary = nodeTitle(id);
    const hay = (kind + ' ' + primary + ' ' + id).toLowerCase();  // match label OR id
    if (f && !hay.includes(f)) continue;
    any = true;
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'np-item';
    item.dataset.id = id;
    item.innerHTML = '<span class="np-type"></span><span class="np-label"></span><span class="np-id"></span>';
    item.querySelector('.np-type').textContent = kind;
    item.querySelector('.np-label').textContent = primary;
    item.querySelector('.np-id').textContent = id;
    item.addEventListener('mousedown', (e) => e.preventDefault());
    item.addEventListener('click', () => insertNodeLink(id));
    npList.appendChild(item);
  }
  // URL-shaped input offers a web link. A deep link that resolves on THIS
  // board is a node link (ARCHITECTURE.md → deep links), so no URL row then.
  // An explicit http(s):// is unambiguous and goes on top; a bare
  // "example.com" also matches things like "v1.2", so it yields to real
  // board hits and only wins Enter when nothing on the board matched.
  if (looksLikeUrl(raw) && !(deepId && getNode(deepId))) {
    const url = normalizeUrl(raw);
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'np-item np-url';
    item.innerHTML = '<span class="np-type">Web link</span><span class="np-label"></span>';
    item.querySelector('.np-label').textContent = url;
    item.addEventListener('mousedown', (e) => e.preventDefault());
    item.addEventListener('click', () => insertUrlLink(url));
    if (/^https?:\/\//i.test(raw)) npList.insertBefore(item, npList.querySelector('.np-item:not(.np-remove)'));
    else npList.appendChild(item);
    any = true;
  }
  if (!any) {
    const empty = document.createElement('div');
    empty.className = 'np-empty';
    empty.textContent = 'No matching nodes';
    npList.appendChild(empty);
  }
  // Auto-highlight the top search hit, same as the other two pickers — but
  // never the Remove row, so a bare Enter right after reopening the picker
  // still means "take the top hit," not "unlink." An explicit arrow press
  // can still reach Remove; see the keydown handler below.
  const built = [...npList.querySelectorAll('.np-item')];
  const initial = built.findIndex((el) => !el.classList.contains('np-remove'));
  npNav.setSel(initial === -1 ? null : initial);
}
// The picker's filter input holds focus while it's open, so ITS blur is the
// "user clicked away" signal — without this, clicking the canvas from the
// picker stranded the toolbar and picker on screen (the only other blur
// hook is on the card body, which blurred long before).
npFilter.addEventListener('blur', () => { setTimeout(hideTextToolbarIfIdle, 150); });
npFilter.addEventListener('input', () => renderPickerList(npFilter.value));
npFilter.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); closeNodePicker(); if (state.activeBody) state.activeBody.el.focus(); }
  else if (e.key === 'ArrowDown') { e.preventDefault(); npNav.move(1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); npNav.move(-1); }
  else if (e.key === 'Enter') {
    e.preventDefault();
    // an explicit arrow-key pick (including Remove) wins; otherwise Enter
    // means "take the top search hit" and must skip Remove
    const target = npNav.selected() || npList.querySelector('.np-item:not(.np-remove)');
    if (target) target.click();
  }
});

// Unwrap the link being edited, keeping its contents (a web link's text is
// ordinary editable text and may carry formatting; a chip's is plain).
function removeEditingLink() {
  if (state.activeBody && editingLink && state.activeBody.el.contains(editingLink)) {
    editingLink.replaceWith(...editingLink.childNodes);
    saveCardBody(state.activeBody.id, state.activeBody.el);
  }
  closeNodePicker();
  if (state.activeBody) state.activeBody.el.focus();
}

function makeNodeLink(targetId, text) {
  const a = document.createElement('a');
  a.className = 'node-link';
  a.setAttribute('href', '#node=' + encodeURIComponent(targetId));
  a.setAttribute('data-node', targetId);
  a.setAttribute('contenteditable', 'false');
  a.textContent = text;
  return a;
}
// Same attributes sanitizeHtml() gives a web link, so the live DOM matches
// what the next render of the saved body produces.
function makeWebLink(url, text) {
  const a = document.createElement('a');
  a.setAttribute('href', url);
  a.setAttribute('target', '_blank');
  a.setAttribute('rel', 'noopener noreferrer');
  a.textContent = text;
  return a;
}
// A link whose text is still what the picker filled in (a node's title, or
// the URL itself) follows a re-target; text the user typed is kept.
function hasAutoLabel(a) {
  return isWebLink(a)
    ? a.textContent === a.getAttribute('href')
    : a.textContent === nodeTitle(a.dataset.node);
}

// Replace the selection captured when the picker opened (or the caret) with
// the link `build(selectedText)` returns, leaving the caret after it.
function insertLinkAtSelection(build) {
  // Pin the card NOW: restoring a range can move focus, and the focus
  // handler would repoint activeBody — saving one card's DOM into another's record.
  const { id, el: bodyEl } = state.activeBody;
  bodyEl.focus();
  const sel = window.getSelection();
  sel.removeAllRanges();
  if (savedRange && bodyEl.contains(savedRange.startContainer)) sel.addRange(savedRange);
  else {
    const end = document.createRange();   // no usable range in this card: append at its end
    end.selectNodeContents(bodyEl);
    end.collapse(false);
    sel.addRange(end);
  }
  const range = sel.rangeCount ? sel.getRangeAt(0) : null;
  const a = build(range && !range.collapsed ? range.toString() : '');

  if (range) {
    range.deleteContents();
    range.insertNode(a);
    const space = document.createTextNode(' ');
    a.after(space);
    const after = document.createRange();
    after.setStartAfter(space);
    after.collapse(true);
    sel.removeAllRanges();
    sel.addRange(after);
  } else {
    bodyEl.appendChild(a);
  }
  closeNodePicker();
  saveCardBody(id, bodyEl);
}

function insertNodeLink(targetId) {
  if (!state.activeBody) return;
  const bodyEl = state.activeBody.el;

  // Editing an existing link: re-target it (and refresh an auto label).
  if (editingLink && bodyEl.contains(editingLink)) {
    const auto = hasAutoLabel(editingLink);
    if (isWebLink(editingLink)) {
      // a web link becomes a chip — a different element, not new attributes.
      // A hand-written label moves over node-for-node so its bold/italic
      // survives (sanitizeHtml keeps formatting inside a chip).
      const chip = makeNodeLink(targetId, auto ? nodeTitle(targetId) : '');
      if (!auto) chip.replaceChildren(...editingLink.childNodes);
      editingLink.replaceWith(chip);
    } else {
      editingLink.dataset.node = targetId;
      editingLink.setAttribute('href', '#node=' + encodeURIComponent(targetId));
      if (auto) editingLink.textContent = nodeTitle(targetId);
    }
    closeNodePicker();
    refreshBrokenLinks(bodyEl);   // a re-targeted broken link is whole again
    saveCardBody(state.activeBody.id, bodyEl);
    return;
  }
  insertLinkAtSelection((text) => makeNodeLink(targetId, text || nodeTitle(targetId)));
}

function insertUrlLink(url) {
  if (!state.activeBody) return;
  const bodyEl = state.activeBody.el;

  if (editingLink && bodyEl.contains(editingLink)) {
    const auto = hasAutoLabel(editingLink);
    if (isWebLink(editingLink)) {
      editingLink.setAttribute('href', url);
      if (auto) editingLink.textContent = url;
    } else {
      editingLink.replaceWith(makeWebLink(url, auto ? url : editingLink.textContent));
    }
    closeNodePicker();
    refreshBrokenLinks(bodyEl);
    saveCardBody(state.activeBody.id, bodyEl);
    return;
  }
  insertLinkAtSelection((text) => makeWebLink(url, text || url));
}
