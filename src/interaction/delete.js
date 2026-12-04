// ════════════════════════════════════════════════════════
//  DELETE (any node) — also removes attached connections
// ════════════════════════════════════════════════════════
import '../nodes/connections.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { commit } from '../core/commit.js';
import { deepLinkNodeId, sanitizeHtml } from '../model/sanitize.js';
import { removeConnEntry } from '../nodes/connections.js';
import { cropId, exitCrop } from '../nodes/image.js';
import { getNode, nodeEls } from '../nodes/registry.js';
import { state } from '../state.js';
import { renderCard } from '../ui/color-filter.js';
import { isDockTab, undockNode } from '../ui/dock-window.js';
import { openUnlinkModal } from '../ui/modals.js';
import { isPinned, renderPinDock } from '../ui/pin-dock.js';
import { linkTargetId, refreshBrokenLinks } from '../ui/rich-text.js';
import { pendingNodes } from '../view/hydration.js';
import { selectedNodes } from './selection.js';

// One node's removal WITHOUT a commit: deleteNodes batches a whole selection,
// plus any link clean-up, into one commit so a single ⌘Z brings it all back.
function removeNode(id) {
  if (cropId === id) exitCrop();            // a mode can't outlive its node
  if (isDockTab(id)) undockNode(id);   // a tab can't outlive its owner
  // deleting a dock orphans its buttons in place (buttons that were ALSO
  // selected get their own removeNode call in the same sweep)
  for (const c of Object.values(state.board.cards)) {
    if (c.kind === 'button' && c.attachedTo === id) {
      delete c.attachedTo;
      delete c.attachOrder;
    }
  }
  delete state.board.cards[id];
  delete state.board.iframes[id];
  const el = nodeEls.get(id);
  if (el) { el.remove(); nodeEls.delete(id); }
  if (state.interactiveId === id) state.interactiveId = null;
  for (const [cid, c] of Object.entries(state.board.connections)) {
    if (c.from === id || c.to === id) {
      delete state.board.connections[cid];
      removeConnEntry(cid);
    }
  }
  selectedNodes.delete(id);
  pendingNodes.delete(id);                  // queueHydration reads every pending record
}

// Delete `ids` as one undo step. When items outside the set link INTO it,
// ask first: unwrap those links (their text stays), keep them (they show as
// broken), or cancel. `ask:false` is for Cut, whose point is putting the
// items back. `after` runs once the delete lands — never on Cancel.
export function deleteNodes(ids, { ask = true, after } = {}) {
  const live = () => [...new Set(ids)].filter((id) => getNode(id));
  if (!live().length) return;
  const go = (unlink) => {
    // re-read: a merge can land while the prompt is up
    const now = live();
    if (!now.length) return;
    if (unlink) unlinkInto(now);
    for (const id of now) removeNode(id);
    commit();
    refreshBrokenLinks();
    if (after) after();
  };
  const refs = ask ? incomingLinks(live()) : [];
  if (refs.length) openUnlinkModal(live(), refs, go);
  else go(false);
}
export function deleteNode(id, opts) { deleteNodes([id], opts); }

// Every item outside `ids` that links INTO them: card-body links (chips, and
// Copy-ID deep links pasted as web links) and buttons that fly to one. Reads
// the records, not the DOM — a card that hasn't hydrated still has links.
function incomingLinks(ids) {
  const set = new Set(ids);
  const refs = [];
  for (const [cid, c] of Object.entries(state.board.cards)) {
    if (set.has(cid)) continue;
    if (c.kind === 'button') {
      const a = c.action;
      const t = a && (a.type === 'node' ? a.target : a.type === 'url' ? deepLinkNodeId(a.target) : null);
      if (t && set.has(t)) refs.push({ id: cid, kind: 'button', count: 1 });
    } else if (c.body && ids.some((t) => c.body.includes(t))) {   // cheap pre-filter before parsing
      const n = linksInto(parseBody(c.body), set).length;
      if (n) refs.push({ id: cid, kind: 'card', count: n });
    }
  }
  return refs;
}
function parseBody(html) {
  const d = document.createElement('div');
  d.innerHTML = sanitizeHtml(html);
  return d;
}
function linksInto(root, set) {
  return [...root.querySelectorAll('a[href]')].filter((a) => set.has(linkTargetId(a)));
}
// Unwrap every link into `ids` (keeping its contents, like the picker's
// Remove) and clear buttons that fly to one. No commit — deleteNodes owns it.
function unlinkInto(ids) {
  const set = new Set(ids);
  let pinned = false;
  for (const r of incomingLinks(ids)) {
    const c = state.board.cards[r.id];
    if (r.kind === 'button') {
      delete c.action;
      if (isPinned(r.id)) pinned = true;
      else if (nodeEls.has(r.id)) renderCard(r.id);
      continue;
    }
    // A body being edited is the source of truth — renderCard won't touch
    // it, and its next save would write the links straight back — so
    // unwrap in place there; anywhere else, in the record.
    const el = nodeEls.get(r.id);
    const bodyEl = el && el.querySelector('.card-body');
    const editingIt = bodyEl && document.activeElement === bodyEl;
    const root = editingIt ? bodyEl : parseBody(c.body);
    for (const a of linksInto(root, set)) a.replaceWith(...a.childNodes);
    c.body = sanitizeHtml(root.innerHTML);
    if (!editingIt && el) renderCard(r.id);   // unhydrated cards render from the record later
  }
  if (pinned) renderPinDock();
}
