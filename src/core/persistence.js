// ════════════════════════════════════════════════════════
//  PERSISTENCE — a local library of boards (device-backed for
//  now; Drive boards slot in later). Each board's content lives
//  under its own key; the library lists them.
// ════════════════════════════════════════════════════════
import './constants.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { contentForStore } from '../model/board.js';
import { state } from '../state.js';
import { showStorageNotice } from '../sync/drive-sync.js';
import { setSaveState } from '../view/view.js';

export const LIB_KEY = 'whiteboard:library';
export const CURRENT_KEY = 'whiteboard:current';
export const boardKey = (id) => 'whiteboard:board:' + id;
// EVERY localStorage write goes through here. Quota exhaustion is the one
// storage error that actually happens against a fixed ~5MB ceiling, and it was
// swallowed everywhere except the board-content write — so the library, the
// merge base, the viewport and the settings each failed in silence.
//
// The library is the sharp one, because it is an INDEX: the content write
// succeeds, its index entry doesn't, and the board vanishes from the picker
// while its bytes sit on disk occupying the very space that caused the
// failure. The user sees a board disappear and has no way to reach it, or the
// space it's holding. `adoptOrphanBoards` at boot is the other half of this.
//
// Returns false rather than throwing: callers that can degrade (a viewport, a
// merge base) carry on, and only the ones that can't say so.
let writeFailed = false;
export function writeKey(key, value) {
  try { localStorage.setItem(key, value); return true; }
  catch (e) {
    console.error('Storage write failed', key, e);
    setSaveState('error');
    // A write that actually failed outranks the predictive pressure check —
    // it's evidence, not a forecast. Say it once, and latch the prediction
    // quiet afterwards rather than letting an earlier forecast mute this.
    if (!writeFailed) {
      writeFailed = true;
      state.storageWarned = true;
      showStorageNotice('This browser is out of storage, so that change could not be saved. ' +
        'Export a board you don’t need here, or delete one, then try again.');
    }
    return false;
  }
}
// Merge base: the board content as it stood at the last successful sync — the
// common ancestor a three-way merge diffs against. Stored per Drive board.
const baseKey = (id) => 'whiteboard:base:' + id;
export function saveBase(id, content) {
  writeKey(baseKey(id), JSON.stringify(contentForStore(content)));
}
export function loadBase(id) {
  try { const raw = localStorage.getItem(baseKey(id)); return raw ? JSON.parse(raw) : null; }
  catch { return null; }
}
export function clearBase(id) { try { localStorage.removeItem(baseKey(id)); } catch (e) { /* ignore */ } }
