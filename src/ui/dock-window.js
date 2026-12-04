// ════════════════════════════════════════════════════════
//  DOCKED SIDE WINDOW — a frame's region, or a single card or
//  embed, can dock to the side as a SECOND WINDOW into the
//  same world (#dock-panel). Exclusive model: while docked, a
//  tab's nodes render in #dock-world instead of #world, so a
//  node still has exactly one element and `nodeEls` stays a
//  single map. TWO KINDS OF TAB share the panel:
//  a REGION tab (frame) makes it a second WINDOW — nodes
//  render in #dock-world, which shares ONE world coordinate
//  space with #world and differs only by its viewing transform,
//  so gesture math stays uniform through pointerWorld() /
//  ctxToWorld(); membership is STICKY, an explicit `dockMembers`
//  list on the frame's own record, seeded center-in-rect and
//  changed only by gestures. An ITEM tab (card/embed) makes the
//  panel THE NODE: it fills #dock-item with no world, no camera
//  and no members, so the width splitter resizes the item
//  itself. An item keeps its element and its untouched x/y —
//  only the render target changes, the same bargain a pinned
//  node makes with its chip — which is also why it has no world
//  presence for arrows, marquee, pans or drops to reach.
//  Which nodes are docked and what they contain is board
//  CONTENT (it syncs, it undoes); only the arrangement — active
//  tab, minimized, width, each region tab's pan/zoom — is
//  per-device chrome stored with the viewport.
//  See ARCHITECTURE.md → Docked side window for the full rules.
// ════════════════════════════════════════════════════════
import './pin-dock.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { commit } from '../core/commit.js';
import { MAX_ZOOM, MIN_ZOOM } from '../core/constants.js';
import { deriveDockTabs, flushViewport } from '../core/library.js';
import { deleteNode } from '../interaction/delete.js';
import { applyNodeColor, setNodesColor } from '../nodes/card.js';
import { drawConnection, redrawConnectionsFor } from '../nodes/connections.js';
import { dockRoot, layoutAttachments } from '../nodes/docked-buttons.js';
import { exitInteract, markIframeReloading, scheduleFrameEval } from '../nodes/iframe.js';
import { connEls, getNode, nodeEls, nodeGeom } from '../nodes/registry.js';
import { beginRename, makeRenamable } from '../nodes/rename.js';
import { state } from '../state.js';
import { copyNodeLink, setMainViewport, visibleRect } from '../view/fit.js';
import { hydrateAll, renderNodeNow } from '../view/hydration.js';
import { applyViewport, SVGNS, world } from '../view/view.js';
import { openContextMenu } from './context-menu.js';
import { isPinned } from './pin-dock.js';
import { nodeKind, nodeTitle } from './rich-text.js';

export const dockPanel = document.getElementById('dock-panel');
export const dockViewport = document.getElementById('dock-viewport');
const dockResizer = document.getElementById('dock-resizer');
export const dockWorld = document.getElementById('dock-world');
const dockItem = document.getElementById('dock-item');
export const dockItemTray = document.getElementById('dock-item-tray');
const dockRail = document.getElementById('dock-rail');
const dockActiveName = document.getElementById('dock-active-name');
const dockFitBtn = document.getElementById('dockFitBtn');
const dockLinkBtn = document.getElementById('dockLinkBtn');
export const dockSvg = document.createElementNS(SVGNS, 'svg');
dockSvg.id = 'dock-connections';
dockWorld.appendChild(dockSvg);   // url(#…) marker refs resolve document-wide

// Several nodes can be docked at once as TABS sharing the one panel window:
// every docked region is stowed off the canvas, the ACTIVE tab's members are
// visible in the panel, the rest keep their elements hidden-but-measurable
// (.dock-stowed uses visibility, not display, so geometry consumers keep
// working). Each tab remembers its own viewport.
export const dockMembers = new Map();    // node id → owner id of the tab holding it
export const inDock = (id) => dockMembers.has(id);
export const inActiveDock = (id) => !!state.dock && dockMembers.get(id) === state.dock.active;
export const isDockTab = (id) => !!state.dock && state.dock.tabs.some((t) => t.nodeId === id);
export const activeDockTab = () => state.dock && state.dock.tabs.find((t) => t.nodeId === state.dock.active);
// Where this node's element belongs right now. An item tab's occupants leave
// the world entirely: the owner fills #dock-item and its button tray sits in
// #dock-item-tray, both laid out by flexbox rather than by x/y.
export function worldFor(id) {
  if (!isDockItem(id)) return inDock(id) ? dockWorld : world;
  return dockMembers.get(id) === id ? dockItem : dockItemTray;
}

// Which kinds may OWN a tab. Widen deliberately, kind by kind — the same
// bargain PINNABLE_KINDS makes. An embed carries no `kind` field and a plain
// card's is absent, so both need a name of their own here; `button` is left
// out because a button already docks to a node (see DOCKED BUTTONS) and
// `image` because its crop gestures want their own pass.
const DOCKABLE_KINDS = new Set(['frame', 'card', 'embed']);
function dockKind(id) {
  const n = getNode(id);
  if (!n) return null;
  return n.type === 'iframe' ? 'embed' : (n.data.kind || 'card');
}
export const isDockable = (id) => DOCKABLE_KINDS.has(dockKind(id));
// A region owner brings a rect that anchors its tab's contents (and is
// therefore immovable, unresizable and hidden while docked); a node tab owns
// nothing but itself. Every place the two flavors differ tests one of these,
// never the kind directly. `dockOwnsRegion` is a pure question about the
// KIND, so it answers before the node is docked and after it isn't;
// `isRegionTab` adds "…and is docked right now", which is what the canvas
// asks when it wants to know whether a frame is stowed chrome.
const dockOwnsRegion = (id) => dockKind(id) === 'frame';
export const isRegionTab = (id) => isDockTab(id) && dockOwnsRegion(id);
// Is this node part of an ITEM tab — the owner filling the panel, or a button
// riding its tray? True for a stowed one too: it is still rendered as an item,
// just an inactive one. This is the single question every "no world here"
// guard asks, and `dockMembers` answers it for owner and tray alike.
export const isDockItem = (id) => inDock(id) && !dockOwnsRegion(dockMembers.get(id));
// Is the panel showing an item right now? (What the panel's own chrome and
// its pan/zoom/marquee handlers ask.)
export const dockItemShowing = () => !!state.dock && !state.dock.minimized && !dockOwnsRegion(state.dock.active);
// What a tab actually shows. An item tab's owner is its own first member —
// the single fact that makes the whole exclusive-render model (reparenting,
// stowing, hydration, delete, undo) treat it like any other occupant of the
// panel instead of needing a parallel path.
function tabMembers(ownerId) {
  const n = getNode(ownerId);
  const list = (n && n.data.dockMembers) || [];
  return dockOwnsRegion(ownerId) ? list : [ownerId, ...list];
}

// ── Shared-world coordinate plumbing ──
// ctx is 'main' or 'dock'. Both map to the SAME world units; only the
// origin (panel offset) and viewport transform differ.
export function ctxViewport(ctx) { return ctx === 'dock' ? activeDockTab().viewport : state.board.viewport; }
export function ctxOrigin(ctx) {
  if (ctx !== 'dock') return { x: 0, y: 0 };
  const r = dockViewport.getBoundingClientRect();
  return { x: r.left, y: r.top };
}
export function ctxToWorld(ctx, cx, cy) {
  const o = ctxOrigin(ctx), v = ctxViewport(ctx);
  return { x: (cx - o.x - v.x) / v.zoom, y: (cy - o.y - v.y) / v.zoom };
}
export function applyCtxViewport(ctx) { if (ctx === 'dock') applyDockViewport(); else applyViewport(); }
// Which window is under this client point right now? The whole PANEL, not
// just its scroll area: the title bar and the resize gutter are the same
// window's chrome, and this answer decides MEMBERSHIP on a drop, not only
// which transform to measure through. Testing #dock-viewport alone left the
// header a dead band across the panel's full width — dragging a member up
// toward the top of the panel read as "released over the canvas", so it was
// stripped from `dockMembers` and handed back to a canvas that is usually
// looking somewhere else entirely: the node read as ejected, and geometry
// silently reassigning membership is exactly what sticky membership exists
// to prevent. (#dock-resizer straddles the panel's left border, so it needs
// its own rect to cover the few px that overhang onto the canvas.)
export function pointerCtx(cx, cy) {
  // An ITEM tab holds no world, so the panel can't be a coordinate context or
  // a drop target while one is showing — same answer as a minimized panel.
  // Without this a card dragged over the panel would join a tab that renders
  // nothing but its own owner, and vanish.
  if (!state.dock || state.dock.minimized || dockItemShowing()) return 'main';
  const inRect = (r) => cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom;
  return inRect(dockPanel.getBoundingClientRect()) ||
         inRect(dockResizer.getBoundingClientRect()) ? 'dock' : 'main';
}
// The world point under the pointer, respecting whichever window it is
// over. THE cross-window drag primitive: a drag's delta math works in
// world units, so dropping over the other window "just lands" there.
export function pointerWorld(e) { return ctxToWorld(pointerCtx(e.clientX, e.clientY), e.clientX, e.clientY); }

export function applyDockViewport() {
  const t = activeDockTab();
  if (!t) return;
  const v = t.viewport;
  dockWorld.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.zoom})`;
}

// ── Membership ──
// The ACTIVE region's world rect — its "home view" for a fit. Only a region
// has one: an item tab's node is laid out by the panel, so its x/y are a
// parked canvas position and its measured box is the panel's width.
function dockRegionRect(ownerId) {
  const oid = ownerId || (state.dock && state.dock.active);
  const d = oid && dockOwnsRegion(oid) && getNode(oid);
  return d ? { x: d.data.x, y: d.data.y, w: d.data.w, h: d.data.h } : null;
}
// Membership is STICKY, not geometric: each docked node carries an explicit
// member list on its OWN record (`dockMembers` — real, synced content;
// seeded from the region's contents at dock time for a frame, empty for an
// item tab; joined by dropping over the panel or creating inside it; left by
// dragging out). Geometry must not silently reassign nodes — the docked
// region's canvas ghost is invisible, so a card created on the canvas over
// those world coordinates would otherwise vanish into the panel.
//
// WHERE a member sits therefore never decides whether it is one, and there
// used to be one exception: a reconcile pruned members whose centre had ended
// up a full region-size beyond the rect, meaning to clean up after a reverted
// cross-window drag. It ejected real work instead, and no tolerance can fix
// it, because the panel is a free surface WITH ITS OWN CAMERA — pan it down
// to reach empty space, drop a card there, and that card is legitimately
// hundreds of world px outside a rect it was never required to sit in. Two
// things made it look harmless for a long time: it needs a real box, and the
// panel is display:none while renderAll prunes, so a RELOAD always kept the
// member — only mid-session reconciles (undo/redo, a Drive pull) ejected it,
// which reads as random. And the eject is destructive past undo: it rewrites
// the list the snapshot would have restored.
// Reverted drags need no help anyway: membership and position are both
// content, so one undo restores both. What is left unrepaired is a merge
// artifact (one device adds the member, the other moves the card on the
// canvas) — the node then sits in the panel at odd coordinates, which Fit or
// a pan finds and a drag undoes. Cheap to recover from, unlike deleted work.
//
// recomputeDockMembers rebuilds the id→tab index from the lists and
// reparents/stows whatever changed. It still drops members that stopped being
// valid at all — the node is gone, or it pinned itself to the chrome — and
// that is an edit to SYNCED content made outside commit(), so the pull path
// still has to version it (see applyPulledBoard).
export function recomputeDockMembers() {
  if (!state.dock && !dockMembers.size) return false;
  const before = new Map(dockMembers);
  dockMembers.clear();
  if (state.dock) {
    for (const t of state.dock.tabs) {
      const on = getNode(t.nodeId);
      const fd = on && on.data;
      // An item tab's owner is its own member and can't be filtered out of
      // itself — tabMembers prepends it, and the stored array (which is what
      // gets written back below) never contains it.
      const list = tabMembers(t.nodeId);
      const stored = (fd && fd.dockMembers) || [];
      const kept = list.filter((id) =>
        id === t.nodeId || !(!getNode(id) || isPinned(id) || isDockTab(id)));
      // write back the STORED shape (owner excluded) so a dropped id stays
      // dropped past this reconcile
      const keptStored = kept.filter((id) => id !== t.nodeId);
      if (fd && keptStored.length !== stored.length) fd.dockMembers = keptStored;
      for (const id of kept) if (!dockMembers.has(id)) dockMembers.set(id, t.nodeId);
    }
    // a docked-button assembly is one unit: buttons live where their root
    // lives — including buttons attached to a region tab's own frame, which
    // stow with it, and the tray under a docked CARD, which is the whole
    // reason a node tab's owner is an ordinary member: its buttons find it
    // in this map and follow it into the panel with no special case.
    for (const [bid, c] of Object.entries(state.board.cards)) {
      if (c.kind !== 'button' || !c.attachedTo) continue;
      const root = dockRoot(bid);
      if (dockMembers.has(root)) dockMembers.set(bid, dockMembers.get(root));
      else if (isDockTab(root)) dockMembers.set(bid, root);
      else dockMembers.delete(bid);
    }
  }
  // whether an id's home is an ITEM container — the render target changes with
  // it, so crossing this line needs a re-render, not just a reparent
  const itemHome = (owner) => owner !== undefined && !dockOwnsRegion(owner);
  let changed = false;
  for (const id of new Set([...before.keys(), ...dockMembers.keys()])) {
    if (before.get(id) === dockMembers.get(id)) continue;
    const el = nodeEls.get(id);
    if (el) {
      if (el.parentElement !== worldFor(id)) {
        if (state.board.iframes[id]) markIframeReloading(el);   // the move refetches the page
        worldFor(id).appendChild(el);
      }
      if (!dockMembers.has(id)) el.classList.remove('dock-stowed');   // back to the canvas
      // An item is sized by the panel and a canvas node by its own record, so
      // the renderer has to run again to drop (or restore) the inline box.
      // Reparenting alone would leave an embed at its stored width inside a
      // panel that is supposed to be deciding it.
      if (itemHome(before.get(id)) !== itemHome(dockMembers.get(id))) renderNodeNow(id);
    }
    redrawConnectionsFor(id);        // arrows re-route (or hide) across windows
    changed = true;
  }
  refreshDockStow();
  if (changed) scheduleFrameEval();  // embeds crossing in become panel-visible
  return changed;
}
// Explicit membership transitions (the ONLY ways in and out besides undock).
// Membership is real content now — pure mutators; every call site commits
// (some as their own gesture, some folded into a bigger one like paste/dup).
export function addToDockTab(ids, fid) {
  if (!state.dock) return;
  const target = fid || state.dock.active;
  const n = getNode(target);
  const c = n && n.data;
  if (!c || !Array.isArray(c.dockMembers)) return;
  // An ITEM tab is exactly one node — it has no free surface to join, and a
  // member added to one would be reparented into #dock-item and stack under
  // the owner. Its list stays empty for its whole docked life.
  if (!dockOwnsRegion(target)) return;
  // isDockTab covers a tab owner joining someone else's list: it is already
  // rendered as its own tab, and two homes is a fight the recompute can only
  // resolve arbitrarily.
  for (const id of ids) if (!c.dockMembers.includes(id) && !isDockTab(id) && !isPinned(id)) c.dockMembers.push(id);
}
export function removeFromDock(ids) {
  if (!state.dock) return;
  const drop = new Set(ids);
  for (const t of state.dock.tabs) {
    const n = getNode(t.nodeId);
    const c = n && n.data;
    if (c && Array.isArray(c.dockMembers)) c.dockMembers = c.dockMembers.filter((id) => !drop.has(id));
  }
}
// Inactive tabs' members stay parented in the panel but invisible —
// visibility (not display) so their geometry stays measurable.
function refreshDockStow() {
  for (const [id, fid] of dockMembers) {
    const el = nodeEls.get(id);
    if (el) el.classList.toggle('dock-stowed', !state.dock || fid !== state.dock.active);
  }
}

// ── Open / close / switch / minimize ──
// The owner's menu for a docked tab — rename, colors (tabs inherit the
// owner's color everywhere), default view, undock, delete. Opened by
// right-clicking the header pill or an edge-rail tab.
function openDockTabMenu(e, fid) {
  e.preventDefault();
  e.stopPropagation();
  const n = getNode(fid);
  if (!n) return;
  const d = n.data;
  const isHome = !!d.homeView;
  const items = [];
  // Rename edits the header pill, and only a REGION has one — an item tab
  // hides that header, and its node's own title row is right there in the
  // panel to rename in place.
  if (dockOwnsRegion(fid)) {
    items.push({ label: 'Rename', action: () => { setActiveDockTab(fid); setDockMinimized(false); beginRename(dockActiveName); } });
  }
  items.push({ label: 'Fit to panel', action: () => { setActiveDockTab(fid); setDockMinimized(false); dockFitRegion(); } });
  // "home view" is a frame concept (see homeFrameId) — a node tab has no
  // region for the canvas to open onto
  if (isRegionTab(fid)) {
    items.push({
      label: (isHome ? '✓ ' : '') + 'Use as default view',
      action: () => {
        for (const c of Object.values(state.board.cards)) if (c.kind === 'frame') delete c.homeView;
        if (!isHome) d.homeView = true;
        commit();
      },
    });
  }
  items.push('sep');
  items.push({ swatches: true, current: d.color || null, onPick: (key) => setNodesColor([fid], key) });
  items.push('sep');
  items.push({ label: 'Undock', action: () => undockNode(fid) });
  items.push({ label: 'Delete ' + nodeKind(fid).toLowerCase(), danger: true, action: () => deleteNode(fid) });
  openContextMenu(e.clientX, e.clientY, items);
}
export function syncDockPanel() {
  const open = !!state.dock;
  dockPanel.classList.toggle('hidden', !open || state.dock.minimized);
  dockRail.classList.toggle('hidden', !open);
  document.body.classList.toggle('docked', open && !state.dock.minimized);
  // canvas ghosts: a docked REGION is stowed entirely off the board view.
  // A node tab's owner is never given this class — it has no region to
  // anchor, so it renders in the panel as its own member instead.
  for (const el of world.querySelectorAll('.frame-node.frame-docked')) {
    if (!isDockTab(el.dataset.id)) el.classList.remove('frame-docked');
  }
  if (!open) { dockRail.innerHTML = ''; return; }
  for (const t of state.dock.tabs) {
    const el = isRegionTab(t.nodeId) && nodeEls.get(t.nodeId);
    if (el) el.classList.add('frame-docked');
  }
  const color = (id) => { const n = getNode(id); return n && n.data.color; };
  // which of the two containers is live — a world to look into, or the item
  // itself. This whole header stands down for an item (its node's own title
  // row is the one row), so its buttons only ever serve a region: Fit needs a
  // camera, and the link button stands in for a title tab stowed off canvas.
  const region = dockOwnsRegion(state.dock.active);
  dockPanel.classList.toggle('item-mode', !region);
  dockFitBtn.classList.toggle('hidden', !region);
  dockLinkBtn.classList.toggle('hidden', !region);
  document.documentElement.style.setProperty('--dock-w', state.dock.width + 'px');
  // the panel wears the active owner's color the way canvas nodes do:
  // tinted border + header wash, plain white text
  if (document.activeElement !== dockActiveName) dockActiveName.textContent = nodeTitle(state.dock.active);
  applyNodeColor(dockPanel, color(state.dock.active));
  // edge rail: one vertical tab per docked node, in that node's color
  dockRail.innerHTML = '';
  for (const t of state.dock.tabs) {
    const b = document.createElement('button');
    b.type = 'button';
    const active = t.nodeId === state.dock.active && !state.dock.minimized;
    b.className = 'dock-rail-tab' + (active ? ' active' : '');
    b.textContent = nodeTitle(t.nodeId);
    b.title = nodeTitle(t.nodeId);
    // the rail is rebuilt on every dock change, so setting these at creation
    // keeps them in sync with .active for free
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', active ? 'true' : 'false');
    applyNodeColor(b, color(t.nodeId));
    b.addEventListener('click', () => {
      if (state.dock.minimized) { setDockMinimized(false); setActiveDockTab(t.nodeId); }
      else if (state.dock.active === t.nodeId) setDockMinimized(true);   // toggle away
      else setActiveDockTab(t.nodeId);
    });
    b.addEventListener('contextmenu', (e) => openDockTabMenu(e, t.nodeId));
    dockRail.appendChild(b);
  }
}
export function setActiveDockTab(fid) {
  if (!state.dock || state.dock.active === fid || !state.dock.tabs.some((t) => t.nodeId === fid)) return;
  state.dock.active = fid;
  refreshDockStow();
  for (const cid of connEls.keys()) drawConnection(cid);   // stowed arrows follow
  applyDockViewport();
  syncDockPanel();
  // Trays skip layout against a root with no box (an item tab hides
  // #dock-world), so buttons drawn meanwhile need it now that there is one.
  layoutAttachments();
  scheduleFrameEval();               // the incoming tab's embeds become visible
  commit({ viewportOnly: true });
  flushViewport();                   // this device's arrangement saves immediately
}
// Fit the active tab's contents into the panel (its "home view").
export function dockFitRegion() {
  const fr = dockRegionRect();   // null for an item tab — it always fills the panel
  const t = activeDockTab();
  if (!fr || !t || state.dock.minimized) return;
  const r = dockViewport.getBoundingClientRect();
  if (!r.width || !r.height) return;
  const pad = 16;
  const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM,
    Math.min((r.width - pad * 2) / fr.w, (r.height - pad * 2) / fr.h)));
  t.viewport = {
    x: (r.width - fr.w * zoom) / 2 - fr.x * zoom,
    y: (r.height - fr.h * zoom) / 2 - fr.y * zoom,
    zoom,
  };
  applyDockViewport();
  commit({ viewportOnly: true });
}
export function dockNode(nodeId) {
  const n = getNode(nodeId);
  if (!n || !isDockable(nodeId) || isPinned(nodeId)) return;
  if (isDockTab(nodeId)) { setDockMinimized(false); setActiveDockTab(nodeId); return; }
  const d = n.data;
  exitInteract();
  hydrateAll();                      // seeding needs every node's geometry
  // A region seeds its tab with what sits inside it NOW (center-in-rect);
  // from here on, membership changes only through explicit gestures. An item
  // tab starts empty and STAYS empty — the tab is the node (tabMembers), and
  // there is no free surface beside it for anything to join.
  const members = [];
  if (dockOwnsRegion(nodeId)) {
    for (const id of nodeEls.keys()) {
      if (id === nodeId || isDockTab(id) || isPinned(id) || inDock(id)) continue;
      const c = state.board.cards[id];
      if (c && c.kind === 'button' && c.attachedTo) continue;   // rides with its root
      const g = nodeGeom(id);
      if (!g) continue;
      const cx = g.x + g.w / 2, cy = g.y + g.h / 2;
      if (cx >= d.x && cx <= d.x + d.w && cy >= d.y && cy <= d.y + d.h) members.push(id);
    }
  } else {
    // it can't be a member of another tab AND a tab of its own
    removeFromDock([nodeId]);
  }
  d.dockMembers = members;            // real content: this node is now docked
  state.dock = deriveDockTabs(state.dock);
  state.dock.active = nodeId;
  state.dock.minimized = false;
  syncDockPanel();
  recomputeDockMembers();
  dockFitRegion();                   // regions only; an item needs no camera
  layoutAttachments();               // a tray leaves world layout for the panel's
  for (const cid of connEls.keys()) drawConnection(cid);   // stow states changed
  scheduleFrameEval();
  commit();                          // membership is content; docking undoes/syncs like any edit
  flushViewport();                   // …chrome (active tab) too, immediately: survive an abrupt reload
}
export function undockNode(fid) {
  if (!state.dock) return;
  fid = fid || state.dock.active;
  const n = getNode(fid);
  const d = n && n.data;
  const region = dockOwnsRegion(fid);
  // The complete live occupant set. NOT the stored `dockMembers` array: that
  // omits buttons attached to a member (they ride with their root, so they
  // were never listed), and they have to be enclosed and moved like anything
  // else. Captured before recomputeDockMembers clears the index.
  const occupants = [...dockMembers.keys()].filter((id) => dockMembers.get(id) === fid);
  const members = occupants.filter((id) => id !== fid);
  // members may live anywhere around the region (free surface) — grow the
  // frame to CONTAIN them all before they land back on the canvas, so an
  // undocked frame always fully encloses its contents
  if (d && region) {
    const pad = 24;
    let minX = d.x, minY = d.y, maxX = d.x + d.w, maxY = d.y + d.h;
    for (const id of members) {
      const g = nodeGeom(id);
      if (!g) continue;
      minX = Math.min(minX, g.x - pad); minY = Math.min(minY, g.y - pad);
      maxX = Math.max(maxX, g.x + g.w + pad); maxY = Math.max(maxY, g.y + g.h + pad);
    }
    if (minX < d.x || minY < d.y || maxX > d.x + d.w || maxY > d.y + d.h) {
      d.x = Math.round(minX); d.y = Math.round(minY);
      d.w = Math.round(maxX - minX); d.h = Math.round(maxY - minY);
    }
  }
  if (d) delete d.dockMembers;        // real content: this node is no longer docked
  state.dock = deriveDockTabs(state.dock);
  recomputeDockMembers();            // that tab's nodes go back to the canvas
  syncDockPanel();                   // …and the panel closes, if that was the last tab
  // Re-render BEFORE measuring: an item was sized by the panel, so its box is
  // only its own again once the renderer has put its stored w/h back (and the
  // element is out of #dock-item, where CSS was overriding them).
  renderNodeNow(fid);
  layoutAttachments();               // a tray goes back to derived world x/y
  const f = nodeEls.get(fid);
  if (f) f.classList.remove('frame-docked');
  // Bring the contents to the user, not the camera to them. Called AFTER
  // syncDockPanel so visibleRect() knows whether the panel is still there.
  const rect = region ? { x: d.x, y: d.y, w: d.w, h: d.h } : nodeGeom(fid);
  if (rect) landInView(rect, region ? [fid, ...members] : occupants);
  for (const cid of connEls.keys()) drawConnection(cid);
  applyDockViewport();
  scheduleFrameEval();
  commit();                          // undocking is content now too
  flushViewport();
}

// An undocking tab's contents have to arrive somewhere the user can see. The
// panel carries its own pan/zoom, so their world position is usually nowhere
// near where the canvas happens to be looking — an undock that dropped them
// off screen read as the contents having vanished. Moving the contents rather
// than the camera keeps the user's place on the board, and matches what
// unpinning a button already does (see unpinNode: "its old spot may be far
// off"). The move is content — it syncs and rides the caller's commit as one
// undo step with the rest of the undock. Any zoom change is view-only and
// commits separately through setMainViewport.
// `rect` is the box being landed (a frame's region, or a node tab's occupied
// box) and `ids` is everything that travels with it.
function landInView(rect, ids) {
  const r = visibleRect();
  const v = state.board.viewport;
  // Already sitting fully in view? Leave both the board and the camera be —
  // no sense dirtying content to nudge what the user is looking at.
  const sx = rect.x * v.zoom + v.x, sy = rect.y * v.zoom + v.y;
  if (sx >= r.x && sy >= r.y &&
      sx + rect.w * v.zoom <= r.x + r.w && sy + rect.h * v.zoom <= r.y + r.h) return;

  // Rigid translation: everything shifts by one delta, so relative layout
  // (and every arrow between them) is preserved exactly.
  const dx = Math.round((r.x + r.w / 2 - v.x) / v.zoom - (rect.x + rect.w / 2));
  const dy = Math.round((r.y + r.h / 2 - v.y) / v.zoom - (rect.y + rect.h / 2));
  if (dx || dy) {
    rect.x += dx; rect.y += dy;
    for (const id of ids) {
      const n = getNode(id);
      if (n) { n.data.x += dx; n.data.y += dy; }
    }
    for (const id of ids) renderNodeNow(id);
    layoutAttachments();      // attached buttons re-derive from their moved host
  }

  // Too big for the view at this zoom? Pull back just far enough. Never
  // zooms IN: a small region shouldn't commandeer the zoom the user chose.
  const pad = 24;
  const fit = Math.min(r.w / (rect.w + pad * 2), r.h / (rect.h + pad * 2));
  if (fit >= v.zoom) return;
  const zoom = Math.max(MIN_ZOOM, fit);
  setMainViewport(
    r.x + r.w / 2 - (rect.x + rect.w / 2) * zoom,
    r.y + r.h / 2 - (rect.y + rect.h / 2) * zoom,
    zoom);
}

export function setDockMinimized(min) {
  if (!state.dock || state.dock.minimized === !!min) return;
  state.dock.minimized = !!min;
  syncDockPanel();
  if (!min) layoutAttachments();     // trays skipped while it measured 0 — see setActiveDockTab
  scheduleFrameEval();               // embeds pause/resume with visibility
  commit({ viewportOnly: true });
  flushViewport();
}

// ── Panel chrome wiring ──
dockFitBtn.addEventListener('click', () => dockFitRegion());
dockLinkBtn.addEventListener('click', (e) => { if (state.dock) copyNodeLink(state.dock.active, e.currentTarget); });
document.getElementById('dockMinBtn').addEventListener('click', () => setDockMinimized(true));
document.getElementById('dockUndockBtn').addEventListener('click', () => undockNode());
// header title: rename inline, right-click = the owner's menu
dockActiveName.addEventListener('contextmenu', (e) => { if (state.dock) openDockTabMenu(e, state.dock.active); });
makeRenamable(dockActiveName, {
  viaDblclick: true,               // double-click the pill name to rename too
  // Only a REGION shows this pill (an item tab hides the whole header — its
  // node's own title row is the one row), and a frame always has a title
  // field, so there is no snippet-named owner to write a title onto here.
  onCommit: (text) => {
    const id = state.dock && state.dock.active;
    const n = id && getNode(id);
    if (!n || !dockOwnsRegion(id)) { syncDockPanel(); return; }
    n.data.title = text.trim();
    if (nodeEls.has(id)) renderNodeNow(id);   // hidden el keeps its label in sync
    commit();
    syncDockPanel();
  },
});
// width resizer on the panel's left edge
dockResizer.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !state.dock) return;
  e.preventDefault();
  const pid = e.pointerId;
  const startX = e.clientX, startW = state.dock.width;
  // Capture, or an embed in interact mode under the pointer swallows the
  // moves and — worse — the release, leaving the width tracking a mouse with
  // no button held. Captured events still bubble to the window listeners.
  try { dockResizer.setPointerCapture(pid); } catch { /* synthetic pointer */ }
  const onMove = (ev) => {
    if (ev.pointerId !== pid) return;
    state.dock.width = Math.max(260, Math.min(innerWidth * 0.7, startW + (startX - ev.clientX)));
    document.documentElement.style.setProperty('--dock-w', state.dock.width + 'px');
  };
  const onUp = (ev) => {
    if (ev.pointerId !== pid) return;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    dockResizer.removeEventListener('lostpointercapture', onUp);
    commit({ viewportOnly: true });
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
  // losing capture any other way is a release too, so the drag can't stick
  dockResizer.addEventListener('lostpointercapture', onUp);
});
