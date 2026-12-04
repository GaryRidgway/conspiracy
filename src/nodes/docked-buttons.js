// ════════════════════════════════════════════════════════
//  DOCKED BUTTONS — a button dropped on a card's bottom edge becomes a
//  full-width tab in a tray (up to 3); dropped just right of a frame's
//  title tab (or of another button) it joins a horizontal row. Docked
//  buttons move with their root; right-click → Detach frees one.
//  attachedTo/attachOrder live on the BUTTON's record so they merge
//  per-field and survive deployed clients (a top-level map would be
//  dropped — see ARCHITECTURE.md). The button's stored x/y stays
//  authoritative for everyone else: layout rewrites it inside every content
//  commit, so old clients and exports place docked buttons correctly
//  without knowing the layout rule.
// ════════════════════════════════════════════════════════
import './button.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { commit } from '../core/commit.js';
import { selectedNodes } from '../interaction/selection.js';
import { state } from '../state.js';
import {
  ctxToWorld, ctxViewport, dockItemTray, dockMembers, inDock, isDockItem,
  isRegionTab,
} from '../ui/dock-window.js';
import { world } from '../view/view.js';
import { renderButton } from './button.js';
import { redrawConnectionsFor } from './connections.js';
import { getNode, nodeEls, nodeGeom } from './registry.js';

const DOCK_TRAY_MAX = 3;   // tabs across a card bottom

// Root of a dock: cards and frames are roots; a button is a root while it
// isn't docked itself. attachButton flattens chains so attachedTo normally
// points straight at a root, but a concurrent-edit merge can nest them —
// walk defensively, and treat a cycle as detached.
export function dockRoot(id) {
  const seen = new Set();
  let cur = id;
  for (;;) {
    if (seen.has(cur)) return null;
    seen.add(cur);
    const n = getNode(cur);
    if (!n) return null;
    if (n.data.kind !== 'button' || !n.data.attachedTo) return cur;
    cur = n.data.attachedTo;
  }
}

// The given ids plus every button docked to any of them — a tray under a
// card, a row beside a frame's tab, a chain off a free button. Read from the
// records rather than from dockRootButtons, which only holds what is
// currently rendered: an off-screen tab has to be treated like a visible one
// or a colour change would skip it until it happened to hydrate.
export function withDockedButtons(ids) {
  const out = new Set(ids);
  for (const [bid, c] of Object.entries(state.board.cards)) {
    if (c.kind !== 'button' || !c.attachedTo || out.has(bid)) continue;
    if (out.has(dockRoot(bid))) out.add(bid);
  }
  return [...out];
}

const DOCK_CLASSES = ['attached-bottom', 'attached-title', 'attached-chain',
  'attached-first', 'attached-last', 'co-selected'];
function setDockClasses(bel, kind, first, last) {
  bel.classList.toggle('attached-bottom', kind === 'bottom');
  bel.classList.toggle('attached-title', kind === 'title');
  bel.classList.toggle('attached-chain', kind === 'chain');
  bel.classList.toggle('attached-first', first);
  bel.classList.toggle('attached-last', last);
}

// Recompute every docked button's derived x/y, width, and corner classes.
// Never commits: geometry-changing callers commit right after, so the
// derived position rides the same undo step and save as the change itself.
export function layoutAttachments() {
  const byRoot = new Map();
  state.dockRootButtons = byRoot;   // published for markNode's co-select lookup
  for (const [bid, c] of Object.entries(state.board.cards)) {
    if (c.kind !== 'button') continue;
    const bel = nodeEls.get(bid);
    if (!bel) continue;
    const root = c.attachedTo ? dockRoot(bid) : null;
    if (root && root !== bid && nodeEls.get(root)) {
      if (!byRoot.has(root)) byRoot.set(root, []);
      byRoot.get(root).push(bid);
    } else {
      bel.classList.remove(...DOCK_CLASSES);
      bel.style.width = '';
    }
  }
  for (const el of world.querySelectorAll('.frame-node.has-tab-buttons, .card.has-dock, .btn-node.has-chain')) {
    if (!byRoot.has(el.dataset.id)) el.classList.remove('has-tab-buttons', 'has-dock', 'has-chain');
  }
  for (const [rid, bids] of byRoot) layoutRoot(rid, bids);
}

// Re-derive one root's docked buttons. Split out of layoutAttachments so a
// node drag can re-lay only the assemblies whose root actually moved
// (layoutAttachmentsFor) instead of scanning every card on the board.
function layoutRoot(rid, bids) {
  bids.sort((a, b) =>
    ((state.board.cards[a].attachOrder || 0) - (state.board.cards[b].attachOrder || 0)) ||
    (a < b ? -1 : 1));
  const t = getNode(rid);
  const tel = nodeEls.get(rid);
  // An ITEM tab lays its assembly out with flexbox in #dock-item, so there is
  // no derived x/y to compute — and computing one anyway would write a
  // position measured against a box the panel owns. Just keep the ordering
  // (the tray's DOM order is the layout) and drop the widths the canvas set.
  // Re-append every button unconditionally: skipping ones whose slot already
  // "matches" doesn't sort, because each append shifts the slots after it.
  if (isDockItem(rid)) {
    tel.classList.add('has-dock');
    bids.forEach((bid, i) => {
      const bel = nodeEls.get(bid);
      bel.style.width = '';
      dockItemTray.appendChild(bel);
      setDockClasses(bel, 'bottom', i === 0, i === bids.length - 1);
    });
    return;
  }
  const kind = t.data.kind === 'frame' ? 'title'
    : t.data.kind === 'button' ? 'chain' : 'bottom';
  // keep the visual group-highlight fresh if a dock changed mid-selection
  const rootSel = selectedNodes.has(rid);
  for (const bid of bids) nodeEls.get(bid).classList.toggle('co-selected', rootSel);
  // No box, no verdict: everything inside #dock-panel measures 0 while it is
  // minimized (display:none), and #dock-world is hidden outright whenever an
  // ITEM tab is the active one. Deriving a tray from a 0-wide root doesn't
  // just paint wrong, it WRITES the bogus x/y into the button's record.
  if (!tel.offsetWidth && !tel.offsetHeight) return;
  if (kind === 'bottom') {
    // full-width tray: equal tab segments sharing 1px borders
    tel.classList.add('has-dock');
    const width = (tel.offsetWidth + (bids.length - 1)) / bids.length;
    bids.forEach((bid, i) => {
      const d = state.board.cards[bid];
      const bel = nodeEls.get(bid);
      bel.style.width = width + 'px';
      d.x = Math.round(t.data.x + i * (width - 1));
      d.y = Math.round(t.data.y + tel.offsetHeight - 1);
      bel.style.left = d.x + 'px';
      bel.style.top = d.y + 'px';
      setDockClasses(bel, kind, i === 0, i === bids.length - 1);
      redrawConnectionsFor(bid);
    });
  } else {
    // horizontal row flush right of the frame tab / root button. Rect
    // math, not offsetTop/offsetLeft: those are integers measured from
    // the padding edge, so the frame's 1.5px border misaligns the row.
    let x, y;
    if (kind === 'title') {
      tel.classList.add('has-tab-buttons');
      // client rect → world through the frame's own window transform
      // (the frame may live in the docked panel)
      const r = tel.querySelector('.frame-tab').getBoundingClientRect();
      const p = ctxToWorld(inDock(rid) ? 'dock' : 'main', r.right, r.top);
      x = p.x - 1;   // share the 1px border
      y = p.y;
    } else {
      tel.classList.add('has-chain');
      x = t.data.x + tel.offsetWidth - 1;
      y = t.data.y;
    }
    bids.forEach((bid, i) => {
      const d = state.board.cards[bid];
      const bel = nodeEls.get(bid);
      bel.style.width = '';
      // quarter-pixel, not whole-pixel: the tab's edges sit at fractional
      // positions (1.5px frame border, rem paddings), and a rounded chip
      // renders its border on a different half-pixel than the tab's
      d.x = Math.round(x * 4) / 4;
      d.y = Math.round(y * 4) / 4;
      bel.style.left = d.x + 'px';
      bel.style.top = d.y + 'px';
      setDockClasses(bel, kind, i === 0, i === bids.length - 1);
      redrawConnectionsFor(bid);
      x += bel.offsetWidth - 1;
    });
  }
}

// Re-lay only the dragged assemblies. Topology is frozen for a drag's
// duration (membership follows the DROP), so the dockRootButtons map the
// last full layoutAttachments published is still authoritative — we just
// reposition each moved id that happens to be a live dock root. A dragged
// docked button always routes its drag through its root (see the button's
// pointerdown), so every moving assembly's root is in `ids`.
export function layoutAttachmentsFor(ids) {
  for (const id of ids) {
    const bids = state.dockRootButtons.get(id);
    if (bids) layoutRoot(id, bids.slice());   // slice: layoutRoot sorts in place
  }
}

// Dock zone under the dragged button, if any: a card's bottom band (tray,
// capped), the end of a frame's title row, or another button's right edge.
// Cards/frames are checked first so their zones win where a docked chip
// overlaps them. Only the dragged button moves during the gesture, so
// every candidate's geometry, docked-count, and window membership are
// computed once at drag start (buildSnapCandidates) instead of per move —
// findSnapTarget just re-measures the dragged button and does arithmetic.
export function buildSnapCandidates(buttonId) {
  const group = dockMembers.get(buttonId);
  const countDocked = (tid) => {
    let n = 0;
    for (const c of Object.values(state.board.cards)) {
      if (c.kind === 'button' && c.attachedTo === tid) n++;
    }
    return n;
  };
  // A chain's root drags its whole row along (chains are flat: every member
  // points at the root), so a card's tray must fit all of it, not just one.
  // The snap button is never itself docked, so it isn't in any target's count.
  const chainSize = 1 + countDocked(buttonId);
  const trayFull = (tid) => countDocked(tid) + chainSize > DOCK_TRAY_MAX;
  const primary = [];   // frames + card trays, in original scan order
  for (const [tid, c] of Object.entries(state.board.cards)) {
    if (tid === buttonId || c.kind === 'button') continue;
    if (dockMembers.get(tid) !== group) continue;   // snap within one window/tab
    // a docked frame is stowed chrome: hidden, but its element keeps its box
    if (isRegionTab(tid)) continue;
    const tg = nodeGeom(tid);
    if (!tg) continue;
    if (c.kind === 'frame') {
      // the row's growing end: the last docked button, or the tab itself.
      // Client rect → world through the TARGET's window transform.
      const tctx = inDock(tid) ? 'dock' : 'main';
      const r = nodeEls.get(tid).querySelector('.frame-tab').getBoundingClientRect();
      const p = ctxToWorld(tctx, r.right, r.top);
      let end = { x: p.x, y: p.y, h: r.height / ctxViewport(tctx).zoom };
      for (const [bid, bc] of Object.entries(state.board.cards)) {
        if (bc.kind !== 'button' || bc.attachedTo !== tid || bid === buttonId) continue;
        const bg = nodeGeom(bid);
        if (bg && bg.x + bg.w > end.x) end = { x: bg.x + bg.w, y: bg.y, h: bg.h };
      }
      primary.push({ frame: true, tid, end });
    } else {
      if (!trayFull(tid)) primary.push({ frame: false, tid, tg });
    }
  }
  const chains = [];
  for (const [tid, c] of Object.entries(state.board.cards)) {
    if (tid === buttonId || c.kind !== 'button') continue;
    if (dockMembers.get(tid) !== group) continue;
    const root = dockRoot(tid);
    if (!root || root === buttonId) continue;   // never dock onto your own chain
    const rn = getNode(root);
    // pinNode frees a root's followers, but an older client or a merge can
    // still leave a chain hanging off a pinned (off-canvas) root
    if (rn && rn.data.pinned) continue;
    if (rn && rn.data.kind !== 'frame' && rn.data.kind !== 'button' && trayFull(root)) continue;
    const tg = nodeGeom(tid);
    if (tg) chains.push({ tid, tg });
  }
  return { primary, chains };
}

export function findSnapTarget(buttonId, candidates) {
  const g = nodeGeom(buttonId);
  if (!g) return null;
  for (const cand of candidates.primary) {
    if (cand.frame) {
      if (Math.abs(g.x - cand.end.x) < 40 &&
          g.y + g.h > cand.end.y - 10 && g.y < cand.end.y + cand.end.h + 10) return cand.tid;
    } else if (Math.abs(g.y - (cand.tg.y + cand.tg.h)) < 24 &&
               g.x + g.w > cand.tg.x && g.x < cand.tg.x + cand.tg.w) {
      return cand.tid;
    }
  }
  for (const { tid, tg } of candidates.chains) {
    if (Math.abs(g.x - (tg.x + tg.w)) < 30 &&
        g.y + g.h > tg.y && g.y < tg.y + tg.h) return tid;
  }
  return null;
}

export function attachButton(buttonId, targetId) {
  const d = state.board.cards[buttonId];
  if (!d || d.kind !== 'button') return;
  // dropping on a docked button appends to its row: chains stay flat
  // (attachedTo always points at a root) so merges can't weave a cycle
  const t = getNode(targetId);
  if (t && t.data.kind === 'button' && t.data.attachedTo) targetId = dockRoot(targetId);
  if (!targetId || targetId === buttonId || !getNode(targetId)) return;
  let order = 0;
  for (const c of Object.values(state.board.cards)) {
    if (c.kind === 'button' && c.attachedTo === targetId) {
      order = Math.max(order, c.attachOrder || 0);
    }
  }
  d.attachedTo = targetId;
  d.attachOrder = ++order;
  // if the dropped button headed its own chain, its row joins the new root
  const kids = Object.entries(state.board.cards)
    .filter(([kid, c]) => kid !== buttonId && c.kind === 'button' && c.attachedTo === buttonId)
    .sort((a, b) => ((a[1].attachOrder || 0) - (b[1].attachOrder || 0)) || (a[0] < b[0] ? -1 : 1));
  for (const [, c] of kids) {
    c.attachedTo = targetId;
    c.attachOrder = ++order;
  }
  layoutAttachments();
}

export function detachButton(buttonId) {
  const d = state.board.cards[buttonId];
  if (!d || !d.attachedTo) return;
  delete d.attachedTo;
  delete d.attachOrder;
  d.x += 16; d.y += 16;      // step out of the dock so the release is visible
  renderButton(buttonId);
  layoutAttachments();
  redrawConnectionsFor(buttonId);
  commit();
}

// Docked buttons only stay docked if their dock came along in the same
// duplicate/paste; otherwise the copy would snap back to the original.
export function remapAttachments(idMap) {
  for (const nid of Object.values(idMap)) {
    const d = state.board.cards[nid];
    if (!d || !d.attachedTo) continue;
    if (idMap[d.attachedTo]) d.attachedTo = idMap[d.attachedTo];
    else { delete d.attachedTo; delete d.attachOrder; }
  }
}
