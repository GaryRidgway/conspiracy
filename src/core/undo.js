// ════════════════════════════════════════════════════════
//  UNDO / REDO — content snapshots (cards/iframes/connections).
//  Viewport changes aren't tracked; text edits coalesce.
// ════════════════════════════════════════════════════════
import './commit.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { drawConnection } from '../nodes/connections.js';
import { scheduleFrameEval } from '../nodes/iframe.js';
import { connEls } from '../nodes/registry.js';
import { state } from '../state.js';
import { applyDockViewport, syncDockPanel } from '../ui/dock-window.js';
import { reconcileToBoard } from '../view/hydration.js';
import { scheduleSave } from './commit.js';

const MAX_HISTORY = 80;
export const undoStack = [];
export const redoStack = [];
const undoBtn = document.getElementById('undoBtn');
const redoBtn = document.getElementById('redoBtn');

export function updateHistoryButtons() {
  if (undoBtn) undoBtn.disabled = undoStack.length === 0 && !state.coalesceTimer;
  if (redoBtn) redoBtn.disabled = redoStack.length === 0;
}
// Docked-frame MEMBERSHIP (which frames, which members) lives on the frame
// cards themselves now, so it rides this snapshot for free — docking,
// undocking, and membership changes undo like any other content edit.
// Active tab, minimized state, widths and per-tab viewports are ephemeral
// per-device arrangement (see deriveDockTabs) and never part of history.
export function contentSnapshot() {
  return JSON.stringify({ cards: state.board.cards, iframes: state.board.iframes, connections: state.board.connections });
}
function pushUndo(entry) {
  undoStack.push(entry);
  if (undoStack.length > MAX_HISTORY) undoStack.shift();
  redoStack.length = 0;
}
export function flushCoalesce() {
  if (!state.coalesceTimer) return;
  clearTimeout(state.coalesceTimer); state.coalesceTimer = null;
  pushUndo(state.coalesceBase);
  state.coalesceBase = null;
}
export function recordUndo(coalesce) {
  const snap = contentSnapshot();
  if (state.lastContent === null) { state.lastContent = snap; return; }  // first commit: seed baseline
  if (snap === state.lastContent) return;    // nothing history-worthy (e.g. pan/zoom)
  if (coalesce) {
    if (!state.coalesceTimer) state.coalesceBase = state.lastContent;  // remember pre-burst state
    // A new edit ends the redo branch NOW, not when the burst flushes: until
    // then Redo stayed live and replayed the old branch over the typing, and
    // the late flush filed the burst out of order.
    redoStack.length = 0;
    clearTimeout(state.coalesceTimer);
    state.coalesceTimer = setTimeout(flushCoalesce, 600);
  } else {
    flushCoalesce();                                          // finalize any pending text burst
    pushUndo(state.lastContent);
  }
  state.lastContent = snap;
  updateHistoryButtons();
}
function applyContentSnapshot(snapStr) {
  const data = JSON.parse(snapStr);
  state.board.cards = data.cards || {};
  state.board.iframes = data.iframes || {};
  state.board.connections = data.connections || {};
  reconcileToBoard();       // derives dock from the restored cards' dockMembers
  state.lastContent = snapStr;
  state.board.version++;
  scheduleSave();
  updateHistoryButtons();
}
function applyHistoryEntry(entry) {
  applyContentSnapshot(entry);
  syncDockPanel();
  applyDockViewport();
  for (const cid of connEls.keys()) drawConnection(cid);
  scheduleFrameEval();
}
// Would the very next ⌘Z bring `id` back? Only then may a "deleted" notice
// offer Undo — an Undo that first reverts some later edit would be a lie.
export function undoWouldRestore(id) {
  const snap = state.coalesceTimer ? state.coalesceBase : undoStack[undoStack.length - 1];
  if (!snap) return false;
  const d = JSON.parse(snap);
  return !!((d.cards && d.cards[id]) || (d.iframes && d.iframes[id]));
}
export function undo() {
  flushCoalesce();
  if (!undoStack.length) { updateHistoryButtons(); return; }
  redoStack.push(contentSnapshot());
  applyHistoryEntry(undoStack.pop());
}
export function redo() {
  flushCoalesce();                    // same as undo(): settle the burst first
  if (!redoStack.length) { updateHistoryButtons(); return; }
  undoStack.push(contentSnapshot());
  if (undoStack.length > MAX_HISTORY) undoStack.shift();
  applyHistoryEntry(redoStack.pop());
}
if (undoBtn) undoBtn.addEventListener('click', undo);
if (redoBtn) redoBtn.addEventListener('click', redo);
