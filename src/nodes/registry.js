// ════════════════════════════════════════════════════════
//  NODE REGISTRY — cards and iframes share one element map
// ════════════════════════════════════════════════════════
import '../view/view.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { state } from '../state.js';
import { isDockItem } from '../ui/dock-window.js';

export const nodeEls = new Map();  // id → element
export const connEls = new Map();  // id → { g, line, hit }
// node id → Set of connection ids touching it. redrawConnectionsFor runs per
// mover per drag-frame (and per keystroke via saveCardBody), so it must cost
// O(that node's arrows), not a scan of every connection on the board.
// Runtime-only — maintained through renderConnection/removeConnEntry, which
// every path that adds, rewrites, or removes a connection goes through.
export const connsByNode = new Map();

// Own keys only: ids come from content (links, button targets), and on a
// plain object `constructor` or `toString` would "exist" — never marked
// broken, and a dead end when followed.
export function getNode(id) {
  if (Object.hasOwn(state.board.cards, id) && state.board.cards[id])     return { type: 'card',   data: state.board.cards[id] };
  if (Object.hasOwn(state.board.iframes, id) && state.board.iframes[id]) return { type: 'iframe', data: state.board.iframes[id] };
  return null;
}

// current geometry in world units (size from the DOM, or the drag cache mid-drag)
// While a node drag is live, sizes are frozen (only positions change), so
// startNodeDrag installs this memo: without it, every connection redraw's
// offsetWidth read lands between the drag's own style writes and forces a
// synchronous layout per mover per frame. Lazy — a miss falls through to a
// live read (nodes can hydrate mid-drag) and caches it for the gesture.
// (held in state.dragSizeCache — see src/state.js)
export function nodeGeom(id) {
  const el = nodeEls.get(id);
  const n = getNode(id);
  if (!el || !n) return null;
  // An ITEM tab's node is laid out by the panel, so its stored x/y are a
  // parked canvas position rather than where it is — "no geometry" is the
  // truth, and it is a truth every consumer here already handles, because
  // lazy hydration made null the normal answer for a node without a box.
  // That is the whole exemption: arrows collapse (pathBetween), the marquee
  // and spatial nav skip it, Tab drops it from the reading order, and a
  // moveContents frame can't sweep it up. Stating it once here is the same
  // bargain a pinned node makes by never entering nodeEls at all — see
  // ARCHITECTURE.md → Pinned nodes, and do NOT re-add per-system special
  // cases for docked items.
  if (isDockItem(id)) return null;
  if (state.dragSizeCache) {
    let s = state.dragSizeCache.get(id);
    if (!s) state.dragSizeCache.set(id, (s = { w: el.offsetWidth, h: el.offsetHeight }));
    return { x: n.data.x, y: n.data.y, w: s.w, h: s.h };
  }
  return { x: n.data.x, y: n.data.y, w: el.offsetWidth, h: el.offsetHeight };
}

let idCounter = 0;
export function newId(prefix) {
  // The random tail is load-bearing: the three-way merge treats same-id as
  // the same record, so ids must be unique ACROSS devices, not just within
  // this session — counter + performance.now alone collide when two devices
  // create a node at the same ms-since-page-load, and the merge would fuse
  // the two unrelated nodes into one.
  let id;
  do {
    id = prefix + (idCounter++).toString(36) + '_' + (performance.now() | 0).toString(36) +
         Math.random().toString(36).slice(2, 6);
  } while (state.board.cards[id] || state.board.iframes[id] || state.board.connections[id]);
  return id;
}
