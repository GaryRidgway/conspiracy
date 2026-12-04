// ════════════════════════════════════════════════════════
//  SHARED STATE — the module-level variables that more than one part of
//  the app REASSIGNS. An importer can read another module's `let` but
//  never assign it (`no-import-assign`, and a TypeError at runtime), so
//  anything reassigned from more than one place lives here, on one object.
//  State that only one module reassigns stays in that module; Sets and
//  Maps that are mutated but never replaced are exported from their owner.
//  The comment on each field names the section that explains it.
// ════════════════════════════════════════════════════════
import { blankBoard } from './model/board.js';

export const state = {
  // ── DATA MODEL ──
  board: blankBoard(),      // the open board's content (replaced at boot)
  currentBoardId: null,

  // ── PERSISTENCE ──
  diskState: null,          // last content this tab wrote or read for the open board (merge base vs other tabs)
  staleSchemaBoard: null,   // a board another tab saved in a newer schema; this tab stops writing it
  saveTimer: null,          // the pending scheduleSave() debounce

  // ── UNDO / REDO ──
  lastContent: null,        // last recorded content snapshot (string)
  coalesceBase: null,       // pre-burst snapshot while a text edit is in flight
  coalesceTimer: null,

  // ── NODE REGISTRY / SHARED DRAG ──
  dragSizeCache: null,      // Map id → {w, h} for the drag's duration

  // ── SELECTION ──
  selectedConn: null,       // connection id, or null
  dockRootButtons: new Map(),

  // ── DOCKED SIDE WINDOW ──
  dock: null,               // { width, minimized, active, tabs: [{nodeId, viewport}] } | null

  // ── IFRAME NODE ──
  interactiveId: null,      // which iframe is in interact mode (runtime only)

  // ── CANVAS / TOUCH ──
  spaceHeld: false,
  squelchClickUntil: 0,

  // ── RICH TEXT ──
  activeBody: null,         // { id, el } of the card body being edited

  // ── SETTINGS (storage pressure) ──
  storageWarned: false,

  // ── DRIVE SYNC / OTHER TABS ──
  remoteReplacements: 0,    // bumped whenever a pull or another tab's merge replaces the live board
};
