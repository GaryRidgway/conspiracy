// ════════════════════════════════════════════════════════
//  MERGE REVIEW — the panel behind a merge notice's "Review": every
//  record the merge decided, with the side that lost one click away.
// ════════════════════════════════════════════════════════
import './other-tabs.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { commit } from '../core/commit.js';
import { selectNode } from '../interaction/selection.js';
import { getNode } from '../nodes/registry.js';
import { state } from '../state.js';
import { rememberModalFocus, restoreModalFocus, wireModal } from '../ui/modals.js';
import { flashNode } from '../ui/quick-jump.js';
import { frameNode } from '../view/fit.js';
import { reconcileToBoard } from '../view/hydration.js';

// ── Merge review: the notice's "Review" opens this panel. The merge keeps
// this device's version on a true conflict, but it also computed the other
// side's version (conflictItems[].alt) — holding both here is what makes
// the local-wins default REVERSIBLE. Non-modal on purpose: rows fly to the
// node so the two versions can be judged in place.
const mergeReview = document.createElement('div');
mergeReview.id = 'merge-review';
mergeReview.className = 'hidden';
mergeReview.setAttribute('role', 'dialog');
mergeReview.setAttribute('aria-label', 'Review merged changes');
document.body.appendChild(mergeReview);
let mergeReviewItems = [];
let mergeReviewBoard = null;
// Watermark against a pull/merge landing while the panel sits open: kept/alt
// are snapshots taken at open time, so if a remote replacement landed since
// (another sync tick pulled a genuinely newer edit), applying a stale choice
// would silently clobber that newer content. A snapshot of
// `remoteReplacements`, so local edits and our own flips don't trip it.
let mergeReviewVersion = null;

function closeMergeReview() { mergeReview.classList.add('hidden'); }
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || mergeReview.classList.contains('hidden')) return;
  e.stopPropagation();                 // one layer per Escape
  closeMergeReview();
}, true);

export function openMergeReview(items) {
  mergeReviewBoard = state.currentBoardId;
  mergeReviewVersion = state.remoteReplacements;
  mergeReviewItems = items.map((it) => ({
    ...it,
    // snapshot what the merge kept NOW (the live record), so a flip to the
    // other side can be flipped back
    kept: state.board[it.coll][it.id] !== undefined
      ? JSON.parse(JSON.stringify(state.board[it.coll][it.id])) : undefined,
    alt: it.alt !== undefined ? JSON.parse(JSON.stringify(it.alt)) : undefined,
    choice: 'kept',
  }));
  renderMergeReview();
  mergeReview.classList.remove('hidden');
}
// Test hook: the panel's logic is exercised without a live Drive round-trip
// (mergeBoards being pure covers the data; this covers the apply path).
window.__wb_openMergeReview = openMergeReview;

function setMergeChoice(item, choice) {
  item.choice = choice;
  const v = choice === 'other' ? item.alt : item.kept;
  if (v === undefined) delete state.board[item.coll][item.id];
  else state.board[item.coll][item.id] = JSON.parse(JSON.stringify(v));
}
function applyMergeChoices(changes) {   // [{item, choice}] → one undo step
  // board switched, OR a pull/merge landed since the panel opened (or since
  // our last flip) — kept/alt are stale, applying them would clobber
  // whatever arrived meanwhile, so bail instead of trusting them
  if (mergeReviewBoard !== state.currentBoardId || state.remoteReplacements !== mergeReviewVersion) {
    closeMergeReview();
    return;
  }
  for (const { item, choice } of changes) setMergeChoice(item, choice);
  reconcileToBoard();
  commit();
  renderMergeReview();
}

function renderMergeReview() {
  mergeReview.innerHTML =
    '<div class="mr-head"><span class="mr-title">Merged changes</span>' +
    '<button class="mr-all btn" type="button">Use other device for all</button>' +
    '<button class="notice-dismiss" type="button" title="Close" aria-label="Close">×</button></div>' +
    '<div class="mr-note">Both devices edited these. Flip any of them — either way stays undoable.</div>' +
    '<div class="mr-list"></div>';
  mergeReview.querySelector('.notice-dismiss').addEventListener('click', closeMergeReview);
  mergeReview.querySelector('.mr-all').addEventListener('click', () =>
    applyMergeChoices(mergeReviewItems.map((item) => ({ item, choice: 'other' }))));
  const list = mergeReview.querySelector('.mr-list');
  for (const item of mergeReviewItems) {
    const row = document.createElement('div');
    row.className = 'mr-row';
    const name = document.createElement('button');
    name.type = 'button';
    name.className = 'mr-name';
    name.textContent = item.label;
    if (item.coll === 'connections') name.disabled = true;
    else {
      name.title = 'Show on the board';
      name.addEventListener('click', () => {
        if (getNode(item.id)) { frameNode(item.id); selectNode(item.id); flashNode(item.id); }
      });
    }
    const mk = (label, choice, title) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'mr-choice' + (item.choice === choice ? ' active' : '');
      b.textContent = label;
      b.title = title;
      b.addEventListener('click', () => {
        if (item.choice !== choice) applyMergeChoices([{ item, choice }]);
      });
      return b;
    };
    row.appendChild(name);
    // delete-vs-edit: the kept side is the EDIT (possibly the other
    // device's); the alternative is honoring the delete
    row.appendChild(mk(
      item.keptSide === 'remote' ? 'Other device’s edit' : 'This device',
      'kept', 'The version the merge kept'));
    row.appendChild(mk(
      item.alt === undefined ? 'Delete' : 'Other device',
      'other',
      item.alt === undefined ? 'Apply the delete instead' : 'Switch to the other device’s version'));
    list.appendChild(row);
  }
}

const conflictModal = document.getElementById('conflict-modal');
// openConflictModal resolves a fresh Promise per call, so it has no fixed
// close function to hand wireModal — this mutable indirection lets the
// shared backdrop/Escape chain reach whichever invocation is current.
let conflictClose = null;
if (conflictModal) wireModal(conflictModal, () => conflictClose && conflictClose());
export function openConflictModal(name) {
  return new Promise((resolve) => {
    if (!conflictModal) { resolve('cancel'); return; }
    const nameEl = document.getElementById('conflict-name');
    const keepLocal = document.getElementById('conflict-keep-local');
    const keepDrive = document.getElementById('conflict-keep-drive');
    const cancelBtn = document.getElementById('conflict-cancel');
    if (nameEl) nameEl.textContent = name || 'this board';
    rememberModalFocus();
    conflictModal.classList.remove('hidden');
    const done = (choice) => {
      conflictModal.classList.add('hidden');
      keepLocal.removeEventListener('click', onLocal);
      keepDrive.removeEventListener('click', onDrive);
      cancelBtn.removeEventListener('click', onCancel);
      conflictClose = null;
      restoreModalFocus();
      resolve(choice);
    };
    conflictClose = () => done('cancel');   // same as "Decide later"
    const onLocal = () => done('local');
    const onDrive = () => done('drive');
    const onCancel = () => done('cancel');
    keepLocal.addEventListener('click', onLocal);
    keepDrive.addEventListener('click', onDrive);
    cancelBtn.addEventListener('click', onCancel);
  });
}
// Test hook: only reachable live via the Drive reconciliation round-trip,
// which the suite keeps network-clean of — this exercises the same open().
window.__wb_openConflictModal = openConflictModal;

// Bring one Drive board into agreement with its Drive file. Pulls when only
// Drive changed, pushes when only this device changed, and prompts when both
// diverged since the last sync. No-op for device boards / when disconnected.
export const reconciling = new Set();
