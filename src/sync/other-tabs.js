// ════════════════════════════════════════════════════════
//  OTHER TABS — two tabs of this app on one device share localStorage;
//  this merges what the other tab saved instead of letting either
//  overwrite the other. See ARCHITECTURE.md → Multiple tabs.
// ════════════════════════════════════════════════════════
import './drive-sync.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import {
  libraryEntry, saveBoardContent, SCHEMA_BLOCK_TEXT, touchLibrary,
} from '../core/library.js';
import { boardKey, LIB_KEY } from '../core/persistence.js';
import { contentSnapshot, redoStack, undoStack, updateHistoryButtons } from '../core/undo.js';
import { BOARD_COLLECTIONS, normalizeBoard, schemaTooNew } from '../model/board.js';
import { mergeBoards, valueEqual } from '../model/merge.js';
import { state } from '../state.js';
import { renderBoardMenu, updateBoardMenuLabel } from '../ui/board-library.js';
import { reconcileToBoard } from '../view/hydration.js';
import { setSaveState } from '../view/view.js';
import { dockListsSig, setDriveState, showConflictNotice, updateDriveUI } from './drive-sync.js';

// Two tabs share localStorage and neither knows the other exists. Both hold
// their own in-memory copy of the open board and write it WHOLE, so plain
// last-write-wins loses the other's edits with no error anywhere.
//
// The other tab is just a remote device that syncs instantly, so it gets the
// machinery Drive already has. The piece that was missing is the BASE:
// `diskState` — the content this tab last knew the disk to hold — is exactly
// "what the two of us last agreed on", which is all a three-way merge needs.
// Live board is local, the event's newValue is remote, and `mergeBoards`
// resolves it with the same per-field rules, the same local-wins tie-break
// and the same review panel.
//
// `warnSecondTab` stays as the fallback for what a merge can't cover — no
// base yet, or content that won't parse — where saying so beats guessing.
const tabNotice = document.createElement('div');
tabNotice.id = 'tab-notice';
tabNotice.className = 'app-notice hidden';
tabNotice.setAttribute('role', 'status');
tabNotice.innerHTML =
  '<span class="notice-text"></span>' +
  '<button class="notice-dismiss" type="button" title="Dismiss" aria-label="Dismiss">×</button>';
document.body.appendChild(tabNotice);
tabNotice.querySelector('.notice-dismiss').addEventListener('click', () => tabNotice.classList.add('hidden'));
let tabWarned = false;
function blockStaleSchemaTab() {
  state.staleSchemaBoard = state.currentBoardId;
  clearTimeout(state.saveTimer); state.saveTimer = null;
  setSaveState('error');
  if (libraryEntry(state.currentBoardId)?.mode === 'drive') setDriveState('error', SCHEMA_BLOCK_TEXT);
  tabWarned = true;                       // this outranks the generic two-tabs notice
  tabNotice.querySelector('.notice-text').textContent =
    'This board was saved by a newer version of the app in another tab. ' +
    'Reload this tab — changes made here won’t be saved.';
  tabNotice.classList.remove('hidden');
}
function warnSecondTab() {
  if (tabWarned) return;                  // once per session; it can't get worse
  tabWarned = true;
  tabNotice.querySelector('.notice-text').textContent =
    'This board is open in another tab and the two could not be merged. ' +
    'Close one of them — otherwise the last to save wins, and the other tab’s edits are lost.';
  tabNotice.classList.remove('hidden');
}

// Adopt merged content as the live board. Deliberately mirrors
// applyPulledBoard rather than reusing it: there is no Drive file here, so no
// base and no watermark to file, and the write has to be immediate (below).
function applyTabMerge(content, remoteRaw) {
  state.remoteReplacements++;
  content.viewport = state.board.viewport;      // per-device; never travels between tabs
  state.board = content;
  // Same bargain a Drive pull makes, for the same reason: undo snapshots
  // can't be rebased across a merge, and an undo holding a PRE-merge snapshot
  // would write the other tab's work straight back out. Selection and caret
  // survive — this lands while someone is mid-sentence, and `renderCard`
  // refuses to overwrite a focused field.
  undoStack.length = 0; redoStack.length = 0; state.coalesceBase = null;
  if (state.coalesceTimer) { clearTimeout(state.coalesceTimer); state.coalesceTimer = null; }
  state.interactiveId = null;
  const sigBefore = dockListsSig();
  reconcileToBoard();
  // Reconcile can drop dock members that stopped being members at all, which
  // is an edit to real content — so it has to be owned, exactly as the pull
  // path owns it, and it means our copy no longer matches what's on disk.
  const repaired = dockListsSig() !== sigBefore;
  if (repaired) state.board.version++;
  // Anything this tab had pending is superseded — the merge folded those very
  // edits in. Leaving the timer armed fires a redundant write, which wakes the
  // other tab for another round of exactly nothing.
  clearTimeout(state.saveTimer); state.saveTimer = null;
  if (remoteRaw != null && !repaired) {
    state.diskState = remoteRaw;                // disk already holds this; nothing to write
    setSaveState('saved');
  } else if (saveBoardContent(state.currentBoardId, state.board)) {
    // Written NOW rather than through the 400ms debounce: `diskState` has to
    // describe what is actually on disk, and any window where it doesn't is a
    // window in which the next storage event merges against the wrong base.
    // (saveBoardContent updates diskState itself; writeKey reports a failure,
    // so don't claim "saved" over it.)
    touchLibrary(state.currentBoardId);
    setSaveState('saved');
  }
  state.lastContent = contentSnapshot();
  updateHistoryButtons();
}

function mergeFromOtherTab(raw) {
  let remote, base;
  try {
    remote = normalizeBoard(JSON.parse(raw));
    base = normalizeBoard(JSON.parse(state.diskState));
  } catch (e) { warnSecondTab(); return; }
  // Same gate the Drive paths apply before merging: a newer build wrote this,
  // and merging would fold our misreading of it back in under our schema.
  if (schemaTooNew(remote)) { blockStaleSchemaTab(); return; }
  const { merged, conflicts, conflictItems } = mergeBoards(base, state.board, remote);
  // Version is decided here rather than taken from mergeBoards' max+1. When
  // the merge only catches us up to what the other tab already wrote, nothing
  // new exists — and `version` is the Drive sync watermark, so bumping it
  // would push a no-op to Drive once per round. It also matters for
  // TERMINATION: both tabs merge symmetrically, so A's write wakes B whose
  // write wakes A. Recognising "caught up" is what makes the second tab stop
  // instead of writing back a version-bumped copy of what it just received.
  const caughtUp = BOARD_COLLECTIONS.every((c) => valueEqual(merged[c], remote[c]));
  merged.version = caughtUp ? remote.version : Math.max(state.board.version, remote.version) + 1;
  applyTabMerge(merged, caughtUp ? raw : null);
  // True conflicts get the same notice and the same reversible review panel a
  // Drive merge gets — there is nothing tab-specific about "you both edited
  // the same field, this one won".
  if (conflicts) showConflictNotice(conflictItems, 'tab');
}

// Fires only in the OTHER tabs, never in the one that wrote — so reaching
// this at all means a second tab exists.
window.addEventListener('storage', (e) => {
  if (!e.key) return;                     // a whole-store clear; nothing to target
  if (e.key === LIB_KEY) { renderBoardMenu(); updateBoardMenuLabel(); updateDriveUI(); return; }
  if (!state.currentBoardId || e.key !== boardKey(state.currentBoardId)) return;
  if (e.newValue == null) return;          // the board was deleted elsewhere, not edited
  // No base means this tab never established what the disk held, so there is
  // nothing to diff against and a guessed base would invent a merge.
  if (!state.diskState) { warnSecondTab(); return; }
  mergeFromOtherTab(e.newValue);
});
