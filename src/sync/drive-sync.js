// ════════════════════════════════════════════════════════
//  DRIVE SYNC — the POLICY half of Drive: which way content should
//  move and when. GOOGLE DRIVE (src/sync/google-drive.js) is the other
//  half — auth and raw HTTP — and knows nothing about boards. Here:
//  the status bar, the reconcile state machine and its watermarks,
//  folder layout, asset push/pull, the batched sync tick, and the
//  notices a background merge or a failed write puts on screen.
// ════════════════════════════════════════════════════════
import '../ui/help.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { scheduleSave } from '../core/commit.js';
import {
  libraryEntry, loadLibrary, saveBoardContent, saveLibrary, SCHEMA_BLOCK_TEXT,
  setDriveSyncMeta,
} from '../core/library.js';
import { saveBase, writeKey } from '../core/persistence.js';
import { contentSnapshot, redoStack, undoStack, updateHistoryButtons } from '../core/undo.js';
import {
  contentForStore, newBoardId, normalizeBoard, schemaBlocked, schemaTooNew,
} from '../model/board.js';
import { mergeBoards } from '../model/merge.js';
import { getNode } from '../nodes/registry.js';
import { state } from '../state.js';
import {
  leaveCurrentBoard, loadAndShow, renderBoardMenu, saveCurrent,
} from '../ui/board-library.js';
import { reconcileToBoard } from '../view/hydration.js';
import {
  assetSyncFailed, ensureDriveLayout, findBoardFolder, pushDriveAssets,
  reconcileDriveBoard,
} from './asset-sync.js';
import { currentBoardFullySynced } from './background-sync.js';
import { DRIVE } from './google-drive.js';
import { openMergeReview, reconciling } from './merge-review.js';

export const boardMenuBtn = document.getElementById('boardMenuBtn');
export const boardMenu = document.getElementById('board-menu');
export const boardList = document.getElementById('board-list');
export const boardNameLabel = document.getElementById('board-name');

// ── Drive bar UI ──
const driveStateEl = document.getElementById('drive-state');
export const driveConnectBtn = document.getElementById('driveConnectBtn');
export const driveSaveBtn = document.getElementById('driveSaveBtn');
export const driveSignoutBtn = document.getElementById('driveSignoutBtn');
export const openDriveBtn = document.getElementById('openDriveBtn');
export const driveReconnectBtn = document.getElementById('driveReconnectBtn');   // in #status, not the board menu

export function setDriveState(cls, text) {
  if (!driveStateEl) return;
  const className = 'drive-state' + (cls ? ' ' + cls : '');
  if (driveStateEl.className === className && driveStateEl.textContent === text) return;   // no-op if unchanged
  driveStateEl.className = className;
  driveStateEl.textContent = text;
}
// Light status-line refresh: reflect whether the open Drive board has local
// edits not yet pushed. Cheap enough to call on every commit (setDriveState
// no-ops when unchanged); skipped mid-reconcile so it doesn't stomp the
// transient 'syncing…/merging…' messages.
export function refreshDriveStatus() {
  if (!DRIVE.isConnected() || reconciling.has(state.currentBoardId)) return;
  const entry = libraryEntry(state.currentBoardId);
  if (!entry || entry.mode !== 'drive' || !entry.driveFileId) return;   // non-Drive board: leave as-is
  // This runs on every commit, so without it the next keystroke would replace
  // the "app out of date" message with a cheerful "changes pending…" — which
  // is a lie: those changes are never going to reach Drive from this build.
  if (schemaBlocked(entry)) { setDriveState('error', SCHEMA_BLOCK_TEXT); return; }
  if (currentBoardFullySynced()) setDriveState('connected', 'Drive: synced');
  else setDriveState('pending', 'Drive: changes pending…');
}
export function updateDriveUI() {
  if (!driveStateEl) return;
  const ok = DRIVE.configured();
  const connected = DRIVE.isConnected();
  const entry = libraryEntry(state.currentBoardId);
  const onDrive = entry && entry.mode === 'drive';

  if (!ok) {
    setDriveState('', 'Drive: not set up');
    driveConnectBtn.disabled = true;
    driveConnectBtn.title = 'Add your Google client ID + API key to config.js (see SETUP-google-drive.md).';
    driveConnectBtn.classList.remove('hidden');
    driveSaveBtn.classList.add('hidden');
    openDriveBtn.classList.add('hidden');
    driveSignoutBtn.classList.add('hidden');
    return;
  }
  driveConnectBtn.disabled = false;
  driveConnectBtn.title = '';
  driveConnectBtn.classList.toggle('hidden', connected);
  driveSaveBtn.classList.toggle('hidden', !connected);
  openDriveBtn.classList.toggle('hidden', !connected);
  driveSignoutBtn.classList.toggle('hidden', !connected);
  driveSaveBtn.textContent = onDrive ? 'Saved to Drive ✓' : 'Save to Drive';
  driveSaveBtn.disabled = onDrive;
  if (!connected) setDriveState('', 'Drive: not connected');
  else if (!onDrive) setDriveState('connected', 'Drive: connected');
  else if (currentBoardFullySynced()) setDriveState('connected', 'Drive: synced');
  else setDriveState('pending', 'Drive: changes pending…');
  updateDriveChip();
}

// The always-visible half of the Drive status. Shown ONLY for a user who has
// connected before and isn't connected now — that's the state where edits are
// quietly not reaching Drive. A user who never opted in gets nothing, so the
// strip stays free of Drive noise for the local-only case.
export function updateDriveChip() {
  if (!driveReconnectBtn) return;
  const stranded = DRIVE.configured() && !DRIVE.isConnected() &&
                   localStorage.getItem(DRIVE_OPTED_KEY) === '1';
  driveReconnectBtn.classList.toggle('hidden', !stranded);
}

// Remember that the user opted into Drive so we can silently reconnect on the
// next visit (no popup). Set only after a real connection; cleared on Sign out.
export const DRIVE_OPTED_KEY = 'whiteboard:drive:opted';
export const rememberDriveOptIn = () => { writeKey(DRIVE_OPTED_KEY, '1'); };
export const forgetDriveOptIn = () => { try { localStorage.removeItem(DRIVE_OPTED_KEY); } catch (e) { /* quota */ } };

const stripBoardExt = (n) => (n || 'Untitled board').replace(/\.whiteboard\.json$/i, '').replace(/\.json$/i, '');

// Link the current board to Drive: create its file (or reuse if already
// linked), flip the library entry to Drive mode, and let future edits sync.
export async function linkCurrentBoardToDrive() {
  // Pin the board NOW. Folder creation and image uploads take seconds, and
  // the user can switch boards meanwhile; re-reading currentBoardId after
  // them linked the board they switched TO to this board's file (with this
  // board's content as its merge base), so the next sync wrote it over ours.
  const id = state.currentBoardId;
  const entry = libraryEntry(id);
  if (!entry) return;
  saveCurrent();                       // flush any pending local edits first
  setDriveState('syncing', 'Drive: saving…');
  try {
    const snapshot = JSON.parse(JSON.stringify(state.board));
    const body = contentForStore(snapshot);   // viewport is local-only, never written to Drive
    // A Drive board is a folder: the JSON at its top level, image bytes in an
    // `assets` subfolder. Build the folder and upload the bytes BEFORE the
    // JSON, so Drive never holds a board whose image references dangle.
    let layout = entry.driveFileId ? await ensureDriveLayout(id) : null;
    if (!entry.driveFileId) {
      const folder = await DRIVE.createFolder(entry.name || 'Untitled board');
      layout = { folderId: folder.id, assetsId: (await DRIVE.createFolder('assets', folder.id)).id };
    }
    await pushDriveAssets(layout, body).catch(assetSyncFailed);
    const res = entry.driveFileId
      ? await DRIVE.updateFile(entry.driveFileId, body)
      : await DRIVE.createFile(entry.name || 'Untitled board', body, layout.folderId);
    const lib = loadLibrary();          // fresh: a rename may have landed meanwhile
    const e = lib.find((b) => b.id === id);
    if (e) {
      e.mode = 'drive'; e.driveFileId = res.id;
      if (layout) { e.driveFolderId = layout.folderId; e.driveAssetsFolderId = layout.assetsId; }
      saveLibrary(lib);
    }
    setDriveSyncMeta(id, snapshot.version, res.version);
    saveBase(id, snapshot);             // this pushed state is the merge base
    rememberDriveOptIn();
    renderBoardMenu();
    updateDriveUI();
  } catch (err) {
    console.error('Save to Drive failed', err);
    if (err && err.authRejected) updateDriveUI();   // → reconnect, not a dead end
    else setDriveState('error', 'Drive: save failed');
  }
}

// Open a board from Drive via the Picker. Reuses an existing local entry if
// we already know this file; otherwise adds a new Drive-backed board.
export async function openFromDrive() {
  if (!DRIVE.isConnected()) return;
  setDriveState('syncing', 'Drive: opening…');
  try {
    const picked = await DRIVE.pickFile();
    if (!picked) { updateDriveUI(); return; }
    // Meta BEFORE content: if another device pushes between the two reads we
    // record an older version than the content we fetched, which just causes
    // a redundant pull next tick. The other order records a NEWER version
    // than our content — "in sync" with edits we never saw, so a later local
    // push would silently overwrite them.
    const meta = await DRIVE.getMeta(picked.id);
    const content = normalizeBoard(await DRIVE.getFile(picked.id));
    // Refuse the open outright rather than caching a board we'd misread: once
    // it's local the user edits it, and the first sync pushes our wrong
    // reading back over the original. Nothing has been written yet here.
    if (schemaTooNew(content)) { setDriveState('error', SCHEMA_BLOCK_TEXT); return; }
    const lib = loadLibrary();
    let entry = lib.find((b) => b.driveFileId === picked.id);
    const existing = !!entry;
    let id;
    if (entry) {
      id = entry.id;
      entry.name = stripBoardExt(picked.name);
      entry.updatedAt = Date.now();
    } else {
      id = newBoardId();
      entry = { id, name: stripBoardExt(picked.name), mode: 'drive', driveFileId: picked.id, updatedAt: Date.now() };
      lib.unshift(entry);
    }
    // Adopt the folder the board already lives in rather than making a second
    // one — that folder is where the other device put this board's images.
    const found = await findBoardFolder(await DRIVE.getParents(picked.id).catch(() => []));
    if (found.status === 'found') { entry.driveFolderId = found.folderId; entry.driveAssetsFolderId = found.assetsId; }
    saveLibrary(lib);
    if (existing) {
      // Already ours: its cache may hold edits Drive hasn't seen, and its
      // watermarks say how far each side has moved. Overwriting them here
      // lost those edits — and for the open board, saveCurrent() then wrote
      // the stale view back under "in sync" watermarks, so the next tick
      // pushed it over Drive. The normal reconcile already picks pull, push
      // or merge correctly, so just go there and let it run.
      if (id === state.currentBoardId) reconcileDriveBoard(id);
      else if (leaveCurrentBoard()) loadAndShow(id);   // loadAndShow reconciles
      updateDriveUI();
      return;
    }
    // Cache the just-fetched Drive content locally. If it won't fit, stop
    // here: marked in sync with no cache behind it, the board loaded empty at
    // version 0, and the next sync pushed that empty board over Drive's.
    if (!saveBoardContent(id, content)) {
      saveLibrary(loadLibrary().filter((b) => b.id !== id));
      updateDriveUI();
      showStorageNotice('There isn’t room on this device to open “' + entry.name + '”. ' +
        'It’s unchanged on Drive — export or delete a board here, then try again.');
      return;
    }
    setDriveSyncMeta(id, content.version, meta.version);   // we are now in sync with Drive
    saveBase(id, content);             // fetched state is the merge base
    if (leaveCurrentBoard()) loadAndShow(id);   // flush ours, then load the cache we just wrote
    updateDriveUI();
  } catch (err) {
    console.error('Open from Drive failed', err);
    if (err && err.authRejected) updateDriveUI();
    else setDriveState('error', 'Drive: open failed');
  }
}

// ── Sync reconcile (last-write-wins, with a prompt on true divergence) ──
// Fingerprint of every docked node's member list. Cheap (a handful of tabs)
// and enough to tell whether a reconcile edited synced content — it drops
// members that stopped being valid (the node is gone, or it pinned itself).
// Covers both collections: an embed can own a tab, so its record carries
// `dockMembers` too, and a fingerprint blind to it reports "nothing changed"
// for a reconcile that did change content (see applyPulledBoard).
export const dockListsSig = () => JSON.stringify([...Object.keys(state.board.cards), ...Object.keys(state.board.iframes)]
  .filter((k) => Array.isArray(getNode(k).data.dockMembers))
  .map((k) => [k, getNode(k).data.dockMembers]));
// Replace a board's content in place (cache + live view + history baseline).
// Bumped whenever a pull or another tab's merge REPLACES the live board. The
// merge-review panel keys its staleness check on this, not on board.version:
// any local edit bumps the version too, and the panel (non-modal, meant to
// stay open while you look at the nodes) vanished on the next click.
// (held in state.remoteReplacements — see src/state.js)
export function applyPulledBoard(id, content, driveVersion) {
  if (id === state.currentBoardId) state.remoteReplacements++;
  saveBoardContent(id, content);
  // The base and the watermark record WHAT DRIVE ACTUALLY HOLDS, so they are
  // filed here — before the swap below hands `content` to reconcileToBoard,
  // which can edit a frame's `dockMembers` in place (`board` IS `content`
  // from here on). Filed afterwards they'd describe a local repair as already
  // synced: it would never push, and the base would disagree with Drive
  // permanently instead of self-correcting. Same trap the push path calls out.
  if (driveVersion != null) {
    saveBase(id, content);
    setDriveSyncMeta(id, content.version, driveVersion);
  }
  if (id === state.currentBoardId) {
    content.viewport = state.board.viewport;   // viewport is local-only: don't let a pull move the view
    state.board = content;
    undoStack.length = 0; redoStack.length = 0; state.coalesceBase = null;
    if (state.coalesceTimer) { clearTimeout(state.coalesceTimer); state.coalesceTimer = null; }
    // The selection deliberately survives. A background pull/merge arrives on
    // the sync tick with no warning, and dropping the selection then made the
    // highlight vanish out from under someone in the middle of typing —
    // reconcileToBoard drops only whatever genuinely went away, which is the
    // only part a remote change can actually invalidate.
    state.interactiveId = null;
    const dockListsBefore = dockListsSig();
    reconcileToBoard();       // derives dock from the pulled cards' dockMembers
    // Reconcile may have dropped ids that stopped being members at all — the
    // node deleted on the other device, or pinned to the chrome. That's an edit
    // to synced content, so own it as one — version and save, and it pushes on
    // the next tick like any other edit. Unversioned it sat in memory
    // contradicting the base filed above, and the next merge read it as the
    // OTHER device re-adding the member: back it came, only to be dropped
    // again, once per sync forever.
    if (dockListsSig() !== dockListsBefore) { state.board.version++; scheduleSave(); }
    state.lastContent = contentSnapshot();
    updateHistoryButtons();
  }
}
window.__wb_applyPulledBoard = applyPulledBoard;
// Test hook (pure function; no side effects) so the merge logic can be
// exercised without the live Drive/OAuth flow.
window.__wb_mergeBoards = mergeBoards;

// Non-blocking notice shown after a background merge that had true conflicts
// (same field edited on both devices → this device's version was kept). Names
// the affected nodes and offers to select/center them for review.
const conflictNotice = document.createElement('div');
conflictNotice.id = 'conflict-notice';
conflictNotice.className = 'app-notice hidden';
conflictNotice.setAttribute('role', 'status');   // screen readers announce the merge notice
conflictNotice.innerHTML =
  '<span class="notice-text"></span>' +
  '<button class="notice-show" type="button">Review</button>' +
  '<button class="notice-dismiss" type="button" title="Dismiss" aria-label="Dismiss">×</button>';
document.body.appendChild(conflictNotice);
const hideConflictNotice = () => conflictNotice.classList.add('hidden');
conflictNotice.querySelector('.notice-dismiss').addEventListener('click', hideConflictNotice);
let conflictNoticeTimer = null;
// `source` words it for where the other side came from: another tab on this
// device isn't "Drive" or "the other device" (and the board may not be on
// Drive at all).
export function showConflictNotice(items, source = 'drive') {
  const named = items.filter((i) => i.coll !== 'connections').map((i) => '“' + i.label + '”');
  const shown = named.slice(0, 3).join(', ') + (named.length > 3 ? ' +' + (named.length - 3) + ' more' : '');
  const what = named.length ? shown : items.length + ' item(s)';
  conflictNotice.querySelector('.notice-text').textContent =
    (source === 'tab'
      ? 'Merged with another tab — kept this tab’s edits to ' + what + ' (the other tab changed the same thing).'
      : 'Merged with Drive — kept this device’s edits to ' + what + ' (the other device changed the same thing).');
  conflictNotice.querySelector('.notice-show').onclick = () => {
    hideConflictNotice();
    openMergeReview(items);
  };
  conflictNotice.classList.remove('hidden');
  clearTimeout(conflictNoticeTimer);
  conflictNoticeTimer = setTimeout(hideConflictNotice, 15000);
}

// Storage pressure, same non-blocking shape as the merge notice. Separate
// element so the two can be up at once — a merge report shouldn't be evicted
// by "your images didn't fit", nor the reverse. No auto-dismiss: unlike a
// merge report, nothing about this resolves itself by being ignored.
const storageNotice = document.createElement('div');
storageNotice.id = 'storage-notice';
storageNotice.className = 'app-notice hidden';
storageNotice.setAttribute('role', 'status');
storageNotice.innerHTML =
  '<span class="notice-text"></span>' +
  '<button class="notice-show hidden" type="button"></button>' +
  '<button class="notice-dismiss" type="button" title="Dismiss" aria-label="Dismiss">×</button>';
document.body.appendChild(storageNotice);
const hideStorageNotice = () => storageNotice.classList.add('hidden');
storageNotice.querySelector('.notice-dismiss').addEventListener('click', hideStorageNotice);
// `action` = { label, run } adds a button; omit it for a bare statement.
export const BOARD_LOAD_FAILED = 'Part of this board couldn’t load, so some of it may be missing. Try reloading; if it keeps happening, export the board.';
export function showStorageNotice(text, action) {
  storageNotice.querySelector('.notice-text').textContent = text;
  const btn = storageNotice.querySelector('.notice-show');
  btn.classList.toggle('hidden', !action);
  if (action) {
    btn.textContent = action.label;
    // stopPropagation because an action may OPEN a menu: the dropdowns close
    // themselves on any document click landing outside their wrapper, and
    // without this the very click that opened one would immediately shut it.
    btn.onclick = (e) => { e.stopPropagation(); hideStorageNotice(); action.run(); };
  }
  storageNotice.classList.remove('hidden');
}
