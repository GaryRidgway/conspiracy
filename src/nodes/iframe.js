// ════════════════════════════════════════════════════════
//  IFRAME NODE — an embedded page as a node. `interact` mode is runtime
//  only and never stored: while it is on the iframe swallows pointer input,
//  so every canvas gesture calls exitInteract() and the user can never be
//  trapped with frames eating the mouse.
// ════════════════════════════════════════════════════════
import './image.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { commit } from '../core/commit.js';
import {
  FRAME_MIN_LOAD_PX, FRAME_PREFETCH_MARGIN, IFRAME_LOGICAL_WIDTH,
} from '../core/constants.js';
import { deleteNode } from '../interaction/delete.js';
import { startNodeDrag } from '../interaction/drag.js';
import { nodePointerSelect, selectNode } from '../interaction/selection.js';
import { labelFor } from '../model/labels.js';
import { safeNavUrl } from '../model/sanitize.js';
import { state } from '../state.js';
import { wireDockControls } from '../ui/color-filter.js';
import {
  addToDockTab, inActiveDock, inDock, isDockItem, pointerWorld, worldFor,
} from '../ui/dock-window.js';
import { openFrameModal } from '../ui/modals.js';
import { copyNodeLink, flyRAF, frameNode } from '../view/fit.js';
import { promotePendingInView } from '../view/hydration.js';
import { applyNodeColor, applyNodeZ } from './card.js';
import { redrawConnectionsFor } from './connections.js';
import { addPorts } from './ports.js';
import { newId, nodeEls } from './registry.js';
import { makeRenamable } from './rename.js';

export function setInteractive(id, on) {
  if (state.interactiveId && state.interactiveId !== id && nodeEls.has(state.interactiveId)) {
    nodeEls.get(state.interactiveId).classList.remove('interactive');
  }
  state.interactiveId = on ? id : null;
  const el = nodeEls.get(id);
  if (el) el.classList.toggle('interactive', on);
  // leaving interact mode needn't move focus out of the iframe, so no
  // focusout will resume the prefetch textFocused() was holding for it
  if (!on) drainIdlePrefetch();
}

// Drop out of interact mode — called on any canvas gesture (pan, wheel,
// zoom control) so the user is never trapped with frames swallowing input.
export function exitInteract() {
  if (state.interactiveId) setInteractive(state.interactiveId, false);
}

export function renderIframe(id) {
  const data = state.board.iframes[id];
  if (!data) return;

  let el = nodeEls.get(id);
  if (!el) {
    el = document.createElement('div');
    el.className = 'node iframe-node';
    el.dataset.id = id;
    el.innerHTML = `
        <div class="iframe-header">
          <span class="iframe-label" title="Double-click to rename" spellcheck="false"></span>
          <button class="dock-ctl dock-min icon-btn" title="Minimize the panel" aria-label="Minimize the panel"><span class="icon icon-remove"></span></button>
          <button class="dock-ctl dock-undock icon-btn" title="Return this to the canvas" aria-label="Return this to the canvas"><span class="icon icon-fit_screen"></span></button>
          <button class="iframe-edit icon-btn" title="Edit URL"><span class="icon icon-edit"></span></button>
          <button class="copy-link icon-btn" title="Copy link to this embed"><span class="icon icon-tag"></span></button>
          <span class="iframe-czoom">
            <button class="czoom-btn czoom-out" title="Zoom content out"><span class="icon icon-remove"></span></button>
            <button class="czoom-val" title="Click to edit, double-click to reset to 100%">100%</button>
            <input class="czoom-input hidden" inputmode="numeric" autocomplete="off" aria-label="Content zoom percent">
            <button class="czoom-btn czoom-in" title="Zoom content in"><span class="icon icon-add"></span></button>
          </span>
          <button class="iframe-zoom icon-btn" title="Zoom canvas to this frame"><span class="icon icon-center_focus_strong"></span></button>
          <button class="iframe-toggle" title="Toggle interact mode">interact</button>
          <button class="card-delete icon-btn" title="Delete embed"><span class="icon icon-delete"></span></button>
        </div>
        <div class="iframe-wrap">
          <div class="frame-placeholder" title="Click to load">
            <span class="ph-host"></span>
            <span class="ph-note">click to load</span>
          </div>
          <iframe class="iframe-frame"
                  sandbox="allow-scripts allow-same-origin allow-forms"
                  referrerpolicy="no-referrer"></iframe>
        </div>
        <div class="resize-handle" title="Resize"></div>`;
    worldFor(id).appendChild(el);
    nodeEls.set(id, el);
    wireIframe(id, el);
    addPorts(el, id);
    frameWrapResize.observe(el.querySelector('.iframe-wrap'));
  }
  el.style.left = data.x + 'px';
  el.style.top = data.y + 'px';
  // While this embed IS the panel, the panel sizes it: writing the stored box
  // back would fight the CSS every render. `position: static` makes left/top
  // above harmless on their own, but an inline width/height would win, so
  // these two are cleared instead — and restored the moment it undocks.
  if (isDockItem(id)) {
    el.style.width = '';
    el.style.height = '';
  } else {
    el.style.width = data.w + 'px';
    el.style.height = data.h + 'px';
  }
  applyNodeColor(el, data.color);
  applyNodeZ(el, data);

  // src is set lazily by evaluateFrameLoading(), not here
  const labelEl = el.querySelector('.iframe-label');
  if (document.activeElement !== labelEl) labelEl.textContent = data.title || labelFor(data.src);
  el.querySelector('.ph-host').textContent = labelFor(data.src);
  el.querySelector('.czoom-val').textContent = frameZoomPct(data) + '%';
  // if an already-loaded frame's src changed (e.g. undo of a URL edit), reload
  // it — but a move/resize leaves src untouched so the page is preserved
  const frame = el.querySelector('.iframe-frame');
  const safeSrc = safeNavUrl(data.src);
  if (el.classList.contains('loaded') && frame.getAttribute('src') !== safeSrc) {
    frame.setAttribute('src', safeSrc);
  }
  layoutFrame(el);
  return el;
}

// Default iframe titles: "Webpage 1", "Webpage 2", …
function nextWebpageNumber() {
  let max = 0;
  for (const f of Object.values(state.board.iframes)) {
    const m = /^Webpage (\d+)$/.exec(f.title || '');
    if (m) max = Math.max(max, +m[1]);
  }
  return max + 1;
}

// ── Lazy iframe loading ──
function loadFrame(id) {
  const el = nodeEls.get(id);
  const data = state.board.iframes[id];
  if (!el || !data) return;
  const frame = el.querySelector('.iframe-frame');
  const safeSrc = safeNavUrl(data.src);   // block javascript:/data: from untrusted board content
  if (frame.getAttribute('src') !== safeSrc) frame.setAttribute('src', safeSrc);
  el.classList.add('loaded');
}

// Moving an <iframe> element in the DOM reloads its page — inherent browser
// behavior, so docking or undocking a region refetches every embed in it.
// `.loaded` stays on through that, which left a blank box with no sign
// anything was coming; bring the placeholder back until it paints again.
// Call BEFORE the reparent, while the old document is still attached.
export function markIframeReloading(el) {
  const frame = el.querySelector('.iframe-frame');
  if (!frame || !frame.getAttribute('src')) return;   // never loaded → placeholder is already up
  if (el.classList.contains('reloading')) return;     // a second move: the pending listener covers it
  const note = el.querySelector('.ph-note');
  const idle = note && note.textContent;
  if (note) note.textContent = 'reloading…';
  el.classList.add('reloading');
  let timer = 0;
  const done = () => {
    clearTimeout(timer);
    frame.removeEventListener('load', done);
    el.classList.remove('reloading');
    if (note) note.textContent = idle;
  };
  frame.addEventListener('load', done);
  timer = setTimeout(done, 4000);   // same bail-out as the idle prefetch: some pages never fire load
}

// 'visible' = intersects the real viewport, 'near' = within the prefetch
// ring, 'far' = neither (or too small on screen to be worth a page load).
function frameViewState(id, data) {
  // panel contents are a curated work area: everything loads while the
  // panel is open, nothing new starts while it's minimized
  if (inDock(id)) return state.dock && !state.dock.minimized && inActiveDock(id) ? 'visible' : 'far';
  const z = state.board.viewport.zoom;
  const w = data.w * z, h = data.h * z;
  if (w < FRAME_MIN_LOAD_PX) return 'far';          // a dot — even on screen
  const left = data.x * z + state.board.viewport.x;
  const top = data.y * z + state.board.viewport.y;
  if (left < innerWidth && left + w > 0 && top < innerHeight && top + h > 0) return 'visible';
  const mx = innerWidth * FRAME_PREFETCH_MARGIN, my = innerHeight * FRAME_PREFETCH_MARGIN;
  return (left < innerWidth + mx && left + w > -mx &&
          top < innerHeight + my && top + h > -my) ? 'near' : 'far';
}

// Idle prefetch: the near-ring queue drains ONE frame at a time — the next
// starts only when the current one fires `load` (or a timeout, for embeds
// that never do), and only in an idle slice, so a pan/zoom in progress and
// the embeds the user is actually looking at always win the main thread.
let idleQueue = [];        // rebuilt wholesale by evaluateFrameLoading
let idlePrefetching = false;
export const requestIdle = window.requestIdleCallback
  ? (fn) => requestIdleCallback(fn, { timeout: 2000 })
  : (fn) => setTimeout(fn, 300);      // Safari has no requestIdleCallback

// A page that autofocuses a field — search boxes, docs, most editors — pulls
// focus into its own document the instant it loads. requestIdleCallback fires
// precisely when the user stops typing to think, so an embed still off screen
// would reach in and take the caret out of the card they were mid-sentence in.
// Prefetching is a nicety; the caret is not. Hold the queue while any text
// field has focus — nothing is dropped, and the focusout below drains it.
// An embed in interact mode counts too: its <iframe> is all the page sees
// (we can't look inside a cross-origin document for a text field), and
// typing in one embed is exactly when another's autofocus would steal the
// caret. Interact mode, not mere iframe focus: an embed that autofocused
// ITSELF on load holds focus without the user typing, and must not stall
// the queue. setInteractive drains it when the mode ends.
const textFocused = () => {
  const ae = document.activeElement;
  return !!ae && (ae.isContentEditable || ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' ||
                  (ae.tagName === 'IFRAME' && !!ae.closest('.iframe-node.interactive')));
};
// Deferred a tick: focusout fires BEFORE focus lands, so activeElement is
// still the field we're waiting on until the current task finishes.
document.addEventListener('focusout', () => {
  if (idleQueue.length) setTimeout(drainIdlePrefetch, 0);
});

function drainIdlePrefetch() {
  if (idlePrefetching || !idleQueue.length || document.hidden || textFocused()) return;
  idlePrefetching = true;
  requestIdle(() => {
    // Editing may have started between scheduling and firing — an idle slice
    // is exactly the pause between two keystrokes.
    if (textFocused()) { idlePrefetching = false; return; }
    // the world may have moved since this was scheduled — re-check
    let id;
    while ((id = idleQueue.shift())) {
      const el = nodeEls.get(id);
      if (el && !el.classList.contains('loaded') &&
          state.board.iframes[id] && frameViewState(id, state.board.iframes[id]) !== 'far') break;
    }
    if (!id) { idlePrefetching = false; return; }
    const frame = nodeEls.get(id).querySelector('.iframe-frame');
    let timer = 0;
    const done = () => {
      clearTimeout(timer);
      frame.removeEventListener('load', done);
      idlePrefetching = false;
      drainIdlePrefetch();
    };
    frame.addEventListener('load', done);
    timer = setTimeout(done, 4000);
    loadFrame(id);
  });
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) drainIdlePrefetch(); });

function evaluateFrameLoading() {
  const near = [];
  const cx = innerWidth / 2, cy = innerHeight / 2;
  const z = state.board.viewport.zoom;
  for (const id of Object.keys(state.board.iframes)) {
    const el = nodeEls.get(id);
    if (!el || el.classList.contains('loaded')) continue;
    const d = state.board.iframes[id];
    const viewState = frameViewState(id, d);
    // mid-flight, "visible" may only be transient — a frame the flight is
    // sweeping past, not one the user will actually land on — so treat it
    // like "near" until the camera settles
    if (viewState === 'visible' && !flyRAF) loadFrame(id);         // what the user sees loads first
    else if (viewState === 'near' || (viewState === 'visible' && flyRAF)) {
      const fx = (d.x + d.w / 2) * z + state.board.viewport.x;
      const fy = (d.y + d.h / 2) * z + state.board.viewport.y;
      near.push({ id, dist: Math.hypot(fx - cx, fy - cy) });
    }
  }
  idleQueue = near.sort((a, b) => a.dist - b.dist).map((n) => n.id);
  drainIdlePrefetch();
}

let frameEvalQueued = false;
export function scheduleFrameEval() {
  if (frameEvalQueued) return;
  frameEvalQueued = true;
  requestAnimationFrame(() => {
    frameEvalQueued = false;
    promotePendingInView();   // nodes first: an iframe can't load before its DOM exists
    evaluateFrameLoading();
  });
}

// Per-iframe content-zoom bounds, expressed as logical render widths.
const FRAME_LW_MIN = 360;    // narrowest layout → most zoomed-in (~400%)
const FRAME_LW_MAX = 5760;   // widest layout → most zoomed-out (~25%)

function frameLogicalWidth(data) {
  return (data && data.logicalWidth) || IFRAME_LOGICAL_WIDTH;
}
function frameZoomPct(data) {
  return Math.round((IFRAME_LOGICAL_WIDTH / frameLogicalWidth(data)) * 100);
}

// Size the inner iframe to its logical width and scale it to fit the box.
function layoutFrame(el) {
  const data = state.board.iframes[el.dataset.id];
  const lw = frameLogicalWidth(data);
  const wrap = el.querySelector('.iframe-wrap');
  const frame = el.querySelector('.iframe-frame');
  const s = wrap.clientWidth / lw;
  // No layout box: the node is inside a display:none subtree, so every
  // measurement is 0 and the scale below would collapse the page to nothing —
  // permanently, because nothing re-measured it afterwards. Leave the previous
  // layout alone; frameWrapResize re-runs this the moment a box exists.
  if (!s) return;
  frame.style.width = lw + 'px';
  frame.style.height = wrap.clientHeight / s + 'px';
  frame.style.transform = `scale(${s})`;
}

// The dock panel is display:none until syncDockPanel() un-hides it, and
// renderAll renders nodes BEFORE that call — so every embed in a docked frame
// measured 0 at boot and rendered as a blank box with `loaded` already set (so
// not even the placeholder showed). Minimizing the panel re-created the same
// state for any later re-render. Observing the wrap covers both without
// depending on render order.
const frameWrapResize = new ResizeObserver((entries) => {
  for (const e of entries) {
    // removal reports a 0 box once — take that as the cue to stop observing,
    // so detached embeds aren't retained by the observer
    if (!e.target.isConnected) { frameWrapResize.unobserve(e.target); continue; }
    if (!e.target.clientWidth) continue;                 // still boxless
    const el = e.target.closest('.iframe-node');
    if (el) layoutFrame(el);
  }
});

function setFrameZoom(id, lw) {
  const data = state.board.iframes[id];
  if (!data) return;
  data.logicalWidth = Math.max(FRAME_LW_MIN, Math.min(FRAME_LW_MAX, Math.round(lw)));
  const el = nodeEls.get(id);
  layoutFrame(el);
  el.querySelector('.czoom-val').textContent = frameZoomPct(data) + '%';
  commit();
}
// dir > 0 zooms the content in (bigger), dir < 0 out; ×1.25 per step.
const nudgeFrameZoom = (id, dir) =>
  setFrameZoom(id, frameLogicalWidth(state.board.iframes[id]) * (dir > 0 ? 1 / 1.25 : 1.25));
// set by target percentage rather than logical width — for the editable field
const setFrameZoomPct = (id, pct) => setFrameZoom(id, IFRAME_LOGICAL_WIDTH * 100 / Math.max(1, Math.round(pct)));

function wireIframe(id, el) {
  const header = el.querySelector('.iframe-header');
  const toggle = el.querySelector('.iframe-toggle');
  const zoomBtn = el.querySelector('.iframe-zoom');
  const delBtn = el.querySelector('.card-delete');
  const handle = el.querySelector('.resize-handle');

  el.addEventListener('pointerdown', (e) => nodePointerSelect(id, e), true);
  wireDockControls(id, el);

  header.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    const lbl = e.target.closest('.iframe-label');
    if (lbl && lbl.isContentEditable) return;   // editing the title, don't drag
    startNodeDrag(id, el, e);
  });

  // Enter interact mode by double-clicking the frame; exit via the button / Esc.
  el.addEventListener('dblclick', (e) => {
    if (e.target.closest('.iframe-header') || e.target.closest('.resize-handle')) return;
    setInteractive(id, !el.classList.contains('interactive'));
  });

  // Title: double-click to rename (shared with card titles).
  const labelEl = el.querySelector('.iframe-label');
  makeRenamable(labelEl, {
    onInput: (v) => { if (!state.board.iframes[id]) return; state.board.iframes[id].title = v; commit({ coalesce: true, affects: { ids: [id], color: false } }); },
    onCommit: (v) => {
      if (!state.board.iframes[id]) return;
      state.board.iframes[id].title = v;
      labelEl.textContent = v || labelFor(state.board.iframes[id].src);
      commit();
    },
  });
  toggle.addEventListener('pointerdown', (e) => e.stopPropagation());
  toggle.addEventListener('click', (e) => {
    e.stopPropagation();
    setInteractive(id, !el.classList.contains('interactive'));
  });

  zoomBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
  zoomBtn.addEventListener('click', (e) => { e.stopPropagation(); frameNode(id); });

  const editBtn = el.querySelector('.iframe-edit');
  editBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
  editBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openFrameModal({ type: 'edit', id, src: state.board.iframes[id].src });
  });

  const copyBtn = el.querySelector('.copy-link');
  copyBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
  copyBtn.addEventListener('click', (e) => { e.stopPropagation(); copyNodeLink(id, copyBtn); });

  // content-zoom stepper
  const czoom = el.querySelector('.iframe-czoom');
  czoom.addEventListener('pointerdown', (e) => e.stopPropagation());
  el.querySelector('.czoom-in').addEventListener('click', (e) => { e.stopPropagation(); nudgeFrameZoom(id, 1); });
  el.querySelector('.czoom-out').addEventListener('click', (e) => { e.stopPropagation(); nudgeFrameZoom(id, -1); });

  // the value is editable: type a percentage directly, arrow keys nudge it
  // by 1% live while editing, double-click resets to 100%. Click and
  // dblclick both fire on a double-click, so the single-click action waits
  // out the window in case a second click turns it into a dblclick instead.
  // A real <input> swaps in for editing — a <button> can't take typed text
  // even with contenteditable set.
  const czoomVal = el.querySelector('.czoom-val');
  const czoomInput = el.querySelector('.czoom-input');
  let czoomClickTimer = null;
  let czoomCancelled = false;
  const beginZoomEdit = () => {
    czoomInput.value = frameZoomPct(state.board.iframes[id]) + '%';
    czoomVal.classList.add('hidden');
    czoomInput.classList.remove('hidden');
    czoomInput.focus();
    czoomInput.select();
  };
  const endZoomEdit = () => {
    czoomInput.classList.add('hidden');
    czoomVal.classList.remove('hidden');
  };
  czoomVal.addEventListener('click', (e) => {
    e.stopPropagation();
    clearTimeout(czoomClickTimer);
    czoomClickTimer = setTimeout(() => { czoomClickTimer = null; beginZoomEdit(); }, 180);
  });
  czoomVal.addEventListener('dblclick', (e) => {
    e.stopPropagation();
    clearTimeout(czoomClickTimer);
    czoomClickTimer = null;
    setFrameZoom(id, IFRAME_LOGICAL_WIDTH);
  });
  czoomInput.addEventListener('pointerdown', (e) => e.stopPropagation());
  czoomInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); czoomInput.blur(); return; }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); czoomCancelled = true; czoomInput.blur(); return; }
    const dir = (e.key === 'ArrowUp' || e.key === 'ArrowRight') ? 1
      : (e.key === 'ArrowDown' || e.key === 'ArrowLeft') ? -1 : 0;
    if (!dir) return;
    e.preventDefault(); e.stopPropagation();
    const cur = parseInt(czoomInput.value, 10);
    setFrameZoomPct(id, (Number.isFinite(cur) ? cur : frameZoomPct(state.board.iframes[id])) + dir);
    czoomInput.value = frameZoomPct(state.board.iframes[id]) + '%';
    czoomInput.select();
  });
  czoomInput.addEventListener('blur', () => {
    if (czoomCancelled) { czoomCancelled = false; endZoomEdit(); return; }
    const n = parseInt(czoomInput.value, 10);
    if (Number.isFinite(n) && n > 0) setFrameZoomPct(id, n);
    endZoomEdit();
  });

  delBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
  delBtn.addEventListener('click', (e) => { e.stopPropagation(); deleteNode(id); });

  // click the placeholder to force-load even when small/off-screen
  el.querySelector('.frame-placeholder').addEventListener('click', (e) => {
    e.stopPropagation();
    loadFrame(id);
  });

  makeResizable(id, el, handle);
}

function makeResizable(id, el, handle) {
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    // docked as an item, the panel sizes the embed and its w/h is the
    // canvas size it returns to — synced content the panel never rewrites.
    // (The panel's width is #dock-resizer's; the grip is hidden by CSS.)
    if (isDockItem(id)) return;
    e.preventDefault();
    e.stopPropagation();
    selectNode(id);
    const data = state.board.iframes[id];
    const start = pointerWorld(e);
    const pid = e.pointerId;
    const ow = data.w, oh = data.h;
    let moved = false;

    const onMove = (ev) => {
      if (ev.pointerId !== pid) return;
      const now = pointerWorld(ev);
      data.w = Math.max(220, Math.round(ow + (now.x - start.x)));
      data.h = Math.max(160, Math.round(oh + (now.y - start.y)));
      el.style.width = data.w + 'px';
      el.style.height = data.h + 'px';
      layoutFrame(el);
      redrawConnectionsFor(id);
      scheduleFrameEval();
      moved = true;
    };
    const onUp = (ev) => {
      if (ev.pointerId !== pid) return;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (moved) commit();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });
}

export function createIframe(worldX, worldY, src, opts) {   // opts: see createCard
  const id = newId('f_');
  state.board.iframes[id] = {
    x: Math.round(worldX), y: Math.round(worldY),
    w: 480, h: 320, src, logicalWidth: IFRAME_LOGICAL_WIDTH,
    title: 'Webpage ' + nextWebpageNumber()
  };
  if (opts && opts.intoDock) addToDockTab([id]);
  commit();
  renderIframe(id);
  selectNode(id);
  scheduleFrameEval();
  return id;
}
