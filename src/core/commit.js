// ════════════════════════════════════════════════════════
//  MUTATION PIPELINE — commit() is the single chokepoint for content
//  mutations: it bumps `version`, records undo and schedules the save.
//  See ARCHITECTURE.md → The mutation pipeline before changing it.
// ════════════════════════════════════════════════════════
import './library.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { layoutAttachments } from '../nodes/docked-buttons.js';
import { state } from '../state.js';
import { refreshDriveStatus } from '../sync/drive-sync.js';
import { refreshColorFilter } from '../ui/color-filter.js';
import { recomputeDockMembers } from '../ui/dock-window.js';
import { setSaveState } from '../view/view.js';
import { saveBoardContent, scheduleViewportSave, touchLibrary } from './library.js';
import { recordUndo } from './undo.js';

export function scheduleSave() {
  setSaveState('dirty');
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => {
    try {
      if (!saveBoardContent(state.currentBoardId, state.board)) { setSaveState('error'); return; }
      touchLibrary(state.currentBoardId);
      setSaveState('saved');
      // Drive is NOT pushed here — pushes are batched onto the sync tick
      // (syncTick, SYNC_POLL_MS) and flushed on tab-leave, so an active session
      // doesn't hit Drive on every editing pause. Local save above is the durable one.
    } catch (e) {
      console.error('Save failed', e);
      setSaveState('error');
    }
  }, 400);
}

// commit() is the single mutation chokepoint. opts.coalesce groups rapid
// text edits into one undo step. opts.affects lets a caller that KNOWS its
// edit can't move docked geometry or change a color skip those two full-
// board passes — {ids: [...]} names every node whose position/size may
// have changed (layoutAttachments only re-derives docked buttons, so it's
// skipped when none of those ids are a dock root in dockRootButtons —
// itself derived from board.cards, so a root with no docked dependents
// right now correctly clears it too); {color: false} skips refreshColorFilter.
export function commit(opts) {
  // Viewport-only changes (pan/zoom) are a local, per-device view preference:
  // they don't touch content, aren't undoable, and must NOT bump the version
  // or trigger a Drive push — just persist the viewport to its own local key.
  if (opts && opts.viewportOnly) { scheduleViewportSave(); return; }
  // Membership is STICKY, not geometric: this pass reassigns nobody, here or
  // anywhere else. It re-derives the id→tab index from the member lists and
  // reparents/stows whatever an edit moved between windows (a duplicate
  // following its source, a button following its root, a deleted member
  // leaving). No-op while nothing is docked.
  recomputeDockMembers();
  // Docked buttons re-derive their x/y at the chokepoint, so whatever
  // mutated content (a drag, typing that grew a card, a color change)
  // can't leave a stale stored position behind. Unguarded on purpose: the
  // pass is also what CLEARS docked styling when the last dock goes away —
  // unless the caller's opts.affects proves none of its ids are dock roots.
  const affects = opts && opts.affects;
  const skipLayout = affects && affects.ids && affects.ids.every((id) => !state.dockRootButtons.has(id));
  if (!skipLayout) layoutAttachments();
  state.board.version++;
  recordUndo(opts && opts.coalesce);
  scheduleSave();
  updateEmptyState();
  if (!(affects && affects.color === false)) refreshColorFilter();   // legend/dimming track content changes
  refreshDriveStatus();   // show "changes pending…" until the next sync tick pushes
}

// Show a centered prompt while the board has nothing on it, so a blank canvas
// tells the user where to start instead of looking broken.
let emptyHintEl = null;
export function updateEmptyState() {
  if (!emptyHintEl) emptyHintEl = document.getElementById('empty-hint');
  if (!emptyHintEl) return;
  const empty = !Object.keys(state.board.cards).length && !Object.keys(state.board.iframes).length;
  emptyHintEl.classList.toggle('hidden', !empty);
}
