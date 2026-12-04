// ════════════════════════════════════════════════════════
//  COLOR FILTER — a legend of the colors in use; clicking a dot spotlights
//  those items and dims the rest. Pure view state: per-device, in-memory,
//  never synced, never in undo history.
// ════════════════════════════════════════════════════════
import '../nodes/card.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { commit } from '../core/commit.js';
import { deleteNode } from '../interaction/delete.js';
import { startNodeDrag } from '../interaction/drag.js';
import { nodePointerSelect, selectNode } from '../interaction/selection.js';
import { sanitizeHtml } from '../model/sanitize.js';
import { renderButton } from '../nodes/button.js';
import { applyNodeColor, applyNodeZ, NODE_COLORS } from '../nodes/card.js';
import { renderFrameNode } from '../nodes/frame.js';
import { renderImageNode } from '../nodes/image.js';
import { addPorts } from '../nodes/ports.js';
import { connEls, getNode, newId, nodeEls } from '../nodes/registry.js';
import { beginRename, makeRenamable } from '../nodes/rename.js';
import { state } from '../state.js';
import { copyNodeLink } from '../view/fit.js';
import { addToDockTab, setDockMinimized, undockNode, worldFor } from './dock-window.js';
import {
  closeNodePickerForOtherCard, followLink, hideTextToolbarIfIdle,
  hydrateAssets, refreshBrokenLinks, saveCardBody, showTextToolbar,
} from './rich-text.js';

const colorFilterEl = document.getElementById('color-filter');
const colorFilter = new Set();          // active palette keys; empty = show all

function colorsInUse() {
  const used = new Set();
  for (const n of Object.values(state.board.cards)) if (n.color) used.add(n.color);
  for (const n of Object.values(state.board.iframes)) if (n.color) used.add(n.color);
  return used;
}

// Dim what doesn't match. A connection stays lit if EITHER endpoint matches,
// so a spotlighted item still shows what it's linked to.
function applyColorFilter() {
  const active = colorFilter.size > 0;
  const keep = (id) => {
    const n = getNode(id);
    return !active || (n && colorFilter.has(n.data.color));
  };
  for (const [id, el] of nodeEls) el.classList.toggle('filtered-out', !keep(id));
  for (const [cid, c] of Object.entries(state.board.connections)) {
    const entry = connEls.get(cid);
    if (!entry) continue;
    const dim = active && !keep(c.from) && !keep(c.to);
    entry.g.classList.toggle('filtered-out', dim);
    entry.labelEl.classList.toggle('filtered-out', dim);
  }
}

// Rebuild the legend from the colors actually on the board; hide it (and any
// stale filter entries) when a color disappears.
export function refreshColorFilter() {
  const used = colorsInUse();
  for (const key of [...colorFilter]) if (!used.has(key)) colorFilter.delete(key);
  // The rebuild destroys the focused control; note it so a keyboard user
  // isn't dropped back to the page after every toggle.
  const ae = document.activeElement;
  const hadFocus = colorFilterEl.contains(ae);
  const focusKey = hadFocus ? ae.dataset.key : null;
  colorFilterEl.innerHTML = '';
  if (!used.size) {
    colorFilterEl.classList.add('hidden');
    applyColorFilter();
    return;
  }
  for (const c of NODE_COLORS) {
    if (!used.has(c.key)) continue;
    const dot = document.createElement('button');
    dot.type = 'button';
    dot.className = 'cf-dot' + (colorFilter.has(c.key) ? ' active' : '');
    dot.dataset.key = c.key;
    dot.title = colorFilter.has(c.key) ? `Stop filtering ${c.label}` : `Show only ${c.label}`;
    dot.setAttribute('aria-label', dot.title);
    // the legend is rebuilt on every toggle, so this stays in sync with .active
    dot.setAttribute('aria-pressed', colorFilter.has(c.key) ? 'true' : 'false');
    dot.style.setProperty('--sw', c.hex);
    dot.addEventListener('click', () => {
      if (colorFilter.has(c.key)) colorFilter.delete(c.key); else colorFilter.add(c.key);
      refreshColorFilter();
    });
    colorFilterEl.appendChild(dot);
  }
  if (colorFilter.size) {
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'cf-clear';
    clear.title = 'Clear color filter';
    clear.setAttribute('aria-label', 'Clear color filter');
    clear.textContent = '×';
    clear.addEventListener('click', () => { colorFilter.clear(); refreshColorFilter(); });
    colorFilterEl.appendChild(clear);
  }
  colorFilterEl.classList.remove('hidden');
  if (hadFocus) {
    // same color if it survived; × that left with the filter → first dot
    const sel = focusKey ? `.cf-dot[data-key="${focusKey}"]` : '.cf-clear';
    (colorFilterEl.querySelector(sel) || colorFilterEl.querySelector('.cf-dot')).focus();
  }
  applyColorFilter();
}

export function renderCard(id) {
  const data = state.board.cards[id];
  if (!data) return;
  // Buttons, frames and images live in the cards collection (so they
  // merge/undo/copy like any card) but render and behave as their own types.
  if (data.kind === 'button') return renderButton(id);
  if (data.kind === 'frame') return renderFrameNode(id);
  if (data.kind === 'image') return renderImageNode(id);

  let el = nodeEls.get(id);
  if (!el) {
    el = document.createElement('div');
    el.className = 'node card';
    el.dataset.id = id;
    el.innerHTML = `
        <div class="card-header">
          <div class="card-title" title="Double-click to rename" spellcheck="false"></div>
          <button class="dock-ctl dock-min icon-btn" title="Minimize the panel" aria-label="Minimize the panel"><span class="icon icon-remove"></span></button>
          <button class="dock-ctl dock-undock icon-btn" title="Return this to the canvas" aria-label="Return this to the canvas"><span class="icon icon-fit_screen"></span></button>
          <button class="copy-link icon-btn" title="Copy link to this card" aria-label="Copy link to this card"><span class="icon icon-tag"></span></button>
          <button class="card-delete icon-btn" title="Delete card" aria-label="Delete card"><span class="icon icon-delete"></span></button>
        </div>
        <div class="card-body" contenteditable="true" spellcheck="false"></div>`;
    worldFor(id).appendChild(el);
    nodeEls.set(id, el);
    wireCard(id, el);
    addPorts(el, id);
  }
  el.style.left = data.x + 'px';
  el.style.top = data.y + 'px';
  applyNodeColor(el, data.color);
  applyNodeZ(el, data);

  const titleEl = el.querySelector('.card-title');
  const bodyEl = el.querySelector('.card-body');
  if (document.activeElement !== titleEl) titleEl.textContent = data.title || '';
  if (document.activeElement !== bodyEl) {
    bodyEl.innerHTML = sanitizeHtml(data.body || '');
    hydrateAssets(bodyEl);          // stored images carry a reference, not a src
  }
  refreshBrokenLinks(bodyEl);       // class + title only, so safe mid-edit
  return el;
}

// The panel's own controls, living in the NODE's title row. While this node
// IS the panel (an item tab), #dock-header stands down and this row is the
// single one — so the buttons that belong to the dock have to be reachable
// here. CSS reveals them by ancestry (#dock-item), so there is no state to
// keep in sync: undock and they hide themselves.
export function wireDockControls(id, el) {
  const min = el.querySelector('.dock-min');
  const undock = el.querySelector('.dock-undock');
  if (min) min.addEventListener('click', (e) => { e.stopPropagation(); setDockMinimized(true); });
  if (undock) undock.addEventListener('click', (e) => { e.stopPropagation(); undockNode(id); });
}

function wireCard(id, el) {
  const header = el.querySelector('.card-header');
  const titleEl = el.querySelector('.card-title');
  const bodyEl = el.querySelector('.card-body');
  const delBtn = el.querySelector('.card-delete');

  el.addEventListener('pointerdown', (e) => nodePointerSelect(id, e), true);
  wireDockControls(id, el);

  header.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    if (titleEl.isContentEditable) return;   // editing the title, don't drag
    startNodeDrag(id, el, e);
  });

  // Title: double-click to rename (shared with iframe titles); Enter → body.
  makeRenamable(titleEl, {
    onInput: (v) => { if (!state.board.cards[id]) return; state.board.cards[id].title = v; commit({ coalesce: true, affects: { ids: [id], color: false } }); },
    onCommit: (v) => { if (!state.board.cards[id]) return; state.board.cards[id].title = v; commit(); },
    onEnter: () => bodyEl.focus(),
  });
  bodyEl.addEventListener('input', () => saveCardBody(id, bodyEl));
  // Triple-click selects a line INCLUDING its trailing break, so pasting a
  // bulleted/plain line drags a stray newline (and list wrapper) along.
  // For single-line pastes, insert the bare trimmed text; anything truly
  // multi-line keeps the native rich paste.
  bodyEl.addEventListener('paste', (e) => {
    const dt = e.clipboardData;
    if (!dt || [...dt.items].some((i) => i.type.startsWith('image/'))) return;  // images: global handler
    const text = dt.getData('text/plain');
    if (!text || !/\n$/.test(text)) return;          // no trailing break — native paste is fine
    const line = text.replace(/\r?\n+$/, '');
    if (line.includes('\n')) return;                 // real multi-line content — keep structure
    e.preventDefault();
    document.execCommand('insertText', false, line);
  });

  // rich-text editing: floating toolbar on focus.
  bodyEl.addEventListener('focus', () => {
    closeNodePickerForOtherCard(id);   // a picker opened for one card must never act on another
    state.activeBody = { id, el: bodyEl };
    showTextToolbar(el);
  });
  bodyEl.addEventListener('blur', () => { setTimeout(hideTextToolbarIfIdle, 150); });
  // Follow a link on plain click when NOT editing this card; while editing,
  // require ⌘/Ctrl (plain click places the caret). Handled on pointerdown so
  // we can suppress focus/edit before it happens.
  bodyEl.addEventListener('pointerdown', (e) => {
    const a = e.target.closest('a.node-link, a[href]');
    if (!a) return;
    const editing = document.activeElement === bodyEl;
    if (!editing || e.metaKey || e.ctrlKey) {
      e.preventDefault();
      followLink(a);
    }
  });

  const copyBtn = el.querySelector('.copy-link');
  copyBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
  copyBtn.addEventListener('click', (e) => { e.stopPropagation(); copyNodeLink(id, copyBtn); });

  delBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
  delBtn.addEventListener('click', (e) => { e.stopPropagation(); deleteNode(id); });
}

// opts.intoDock: the new node joins the active panel tab in the SAME commit —
// docking it with a second one made ⌘Z first move it out onto the canvas.
export function createCard(worldX, worldY, opts) {
  const id = newId('c_');
  state.board.cards[id] = { x: Math.round(worldX), y: Math.round(worldY), title: '', body: '' };
  if (opts && opts.intoDock) addToDockTab([id]);
  commit();
  const el = renderCard(id);
  selectNode(id);
  beginRename(el.querySelector('.card-title'));   // element is already in the DOM
  return id;
}
