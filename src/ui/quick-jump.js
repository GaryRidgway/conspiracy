// ════════════════════════════════════════════════════════
//  QUICK JUMP (⌘K) — search every card/frame by its visible text and fly
//  the viewport to the pick. Arrow keys move the highlight, Enter jumps.
// ════════════════════════════════════════════════════════
import './rich-text.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { selectNode } from '../interaction/selection.js';
import { dockRoot } from '../nodes/docked-buttons.js';
import { exitInteract } from '../nodes/iframe.js';
import { getNode, nodeEls } from '../nodes/registry.js';
import { state } from '../state.js';
import { frameNode } from '../view/fit.js';
import { hydrateAll } from '../view/hydration.js';
import { makeListNav } from './listbox-nav.js';
import { nodeKind, nodeTitle } from './rich-text.js';

const jumpEl = document.getElementById('jump');
const jumpInput = document.getElementById('jump-input');
const jumpList = document.getElementById('jump-list');
const jumpNav = makeListNav(jumpList, jumpInput);

// Everything findable about a node: its rendered text (title + card body),
// a frame's URL, and the id (so a pasted deep-link id matches too).
export function nodeSearchText(id) {
  const n = getNode(id);
  const el = nodeEls.get(id);
  const extra = n && n.type === 'iframe' ? (n.data.src || '') : '';
  return ((el ? el.textContent : '') + ' ' + extra + ' ' + id).toLowerCase();
}

function openJump() {
  exitInteract();
  renderJumpList('');
  jumpEl.classList.remove('hidden');
  jumpInput.value = '';
  jumpInput.focus();
}
function closeJump() { jumpEl.classList.add('hidden'); }

function jumpToNode(id) {
  closeJump();
  frameNode(id);
  selectNode(id);
  flashNode(id);
}
// A brief pulse so the eye lands on the found node after the viewport moves.
export function flashNode(id) {
  // the node plus its docked-button row flash as one assembly — landing on
  // a card whose buttons stay dark reads like the buttons aren't part of it
  const els = [nodeEls.get(id)].filter(Boolean);
  for (const [bid, c] of Object.entries(state.board.cards)) {
    if (c.kind === 'button' && c.attachedTo && dockRoot(bid) === id) {
      const bel = nodeEls.get(bid);
      if (bel) els.push(bel);
    }
  }
  for (const el of els) {
    el.classList.remove('flash');
    void el.offsetWidth;             // restart the animation if re-triggered
    el.classList.add('flash');
    const off = () => el.classList.remove('flash');
    el.addEventListener('animationend', off, { once: true });
    // Under prefers-reduced-motion the flash is a static ring (no animation,
    // so no animationend) — clear it on a timer instead.
    setTimeout(off, 1500);
  }
}

function renderJumpList(query) {
  hydrateAll();          // search text lives in the DOM
  const q = (query || '').trim().toLowerCase();
  jumpList.innerHTML = '';
  let any = false;
  for (const id of nodeEls.keys()) {
    if (q && !nodeSearchText(id).includes(q)) continue;
    any = true;
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'np-item';
    item.dataset.id = id;
    item.innerHTML = '<span class="np-type"></span><span class="np-label"></span><span class="np-id"></span>';
    item.querySelector('.np-type').textContent = nodeKind(id);
    item.querySelector('.np-label').textContent = nodeTitle(id);
    item.querySelector('.np-id').textContent = id;
    item.addEventListener('mousedown', (e) => e.preventDefault());
    item.addEventListener('click', () => jumpToNode(id));
    jumpList.appendChild(item);
  }
  if (!any) {
    const empty = document.createElement('div');
    empty.className = 'np-empty';
    empty.textContent = 'No matching items';
    jumpList.appendChild(empty);
  }
  jumpNav.setSel(0);
}

jumpInput.addEventListener('input', () => renderJumpList(jumpInput.value));
jumpInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeJump(); }
  else if (e.key === 'ArrowDown') { e.preventDefault(); jumpNav.move(1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); jumpNav.move(-1); }
  else if (e.key === 'Enter') {
    e.preventDefault();
    const sel = jumpNav.selected() || jumpList.querySelector('.np-item');
    if (sel) jumpToNode(sel.dataset.id);
  }
});
jumpEl.addEventListener('pointerdown', (e) => e.stopPropagation());
window.addEventListener('pointerdown', (e) => {
  if (!jumpEl.classList.contains('hidden') && !jumpEl.contains(e.target)) closeJump();
}, true);
document.getElementById('findBtn').addEventListener('click', openJump);
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (jumpEl.classList.contains('hidden')) openJump(); else closeJump();
  }
});
