// ════════════════════════════════════════════════════════
//  BOARD LIBRARY — picker dropdown, switch / new / rename / remove.
//  The chrome elements it drives are declared at the top of DRIVE
//  SYNC (src/sync/drive-sync.js), because the board menu and the Drive
//  bar share one dropdown.
// ════════════════════════════════════════════════════════
import '../sync/background-sync.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { migrateInlineImages } from '../core/assets.js';
import { exportBoard } from '../core/export.js';
import {
  clearViewport, corruptKey, deriveDockTabs, flushViewport, libraryEntry,
  loadBoardContent, loadDockChrome, loadLibrary, migrateLegacyDockMembers,
  saveBoardContent, saveLibrary, setDriveSyncMeta, touchLibrary,
  unreadableBoards,
} from '../core/library.js';
import { boardKey, clearBase, CURRENT_KEY, writeKey } from '../core/persistence.js';
import {
  contentSnapshot, flushCoalesce, redoStack, undoStack, updateHistoryButtons,
} from '../core/undo.js';
import { clearSelection } from '../interaction/selection.js';
import { blankBoard, contentForStore, newBoardId } from '../model/board.js';
import { safeDecode } from '../model/sanitize.js';
import { beginRename } from '../nodes/rename.js';
import { state } from '../state.js';
import { reconcileDriveBoard } from '../sync/asset-sync.js';
import { tryDriveSilentReconnect } from '../sync/background-sync.js';
import {
  boardList, boardMenu, boardMenuBtn, boardNameLabel, setDriveState,
  showStorageNotice, updateDriveUI,
} from '../sync/drive-sync.js';
import { DRIVE } from '../sync/google-drive.js';
import { reconcileToBoard } from '../view/hydration.js';
import { setSaveState } from '../view/view.js';
import { applyDockViewport } from './dock-window.js';
import { MODALS, openDeleteBoardModal } from './modals.js';

export function updateBoardMenuLabel() {
  const e = libraryEntry(state.currentBoardId);
  if (boardNameLabel) boardNameLabel.textContent = e ? e.name : 'Board';
}
function setHashBoard(id) {
  // replaceState avoids a hashchange event and any history spam
  history.replaceState(null, '', location.pathname + location.search + '#board=' + encodeURIComponent(id));
}

// Load a board's content into view (no save of the previous board).
export function loadAndShow(id) {
  state.currentBoardId = id;
  writeKey(CURRENT_KEY, id);
  state.board = loadBoardContent(id);
  // What we just read IS what the disk holds — the base another tab's write
  // will be merged against. Set before any migration below, which saves and
  // moves it on.
  state.diskState = JSON.stringify(contentForStore(state.board));
  if (migrateLegacyDockMembers(id)) { state.board.version++; saveBoardContent(id, state.board); }
  // this device's docked-frame CHROME (view preference, like the viewport)
  // BEFORE rendering, so members render straight into the panel; which
  // frames are docked comes from the content just loaded above
  state.dock = deriveDockTabs(loadDockChrome(id));
  undoStack.length = 0; redoStack.length = 0; state.coalesceBase = null;
  if (state.coalesceTimer) { clearTimeout(state.coalesceTimer); state.coalesceTimer = null; }
  clearSelection(); state.interactiveId = null;
  reconcileToBoard();
  applyDockViewport();
  state.lastContent = contentSnapshot();
  updateHistoryButtons();
  setHashBoard(id);
  setSaveState('saved');
  updateBoardMenuLabel();
  renderBoardMenu();
  closeBoardMenu();
  migrateInlineImages(id, state.board);   // legacy inline images → asset store (async, post-paint)
  reconcileDriveBoard(id);    // if it's a Drive board, pull/push/resolve against Drive
}
export function saveCurrent() {
  if (!state.currentBoardId) return;
  flushCoalesce();
  flushViewport();                    // persist this device's pan/zoom (local-only)
  // an unreadable or newer-schema board refuses writes ON PURPOSE (to keep
  // its bytes); that's not a failure, and leaving it must stay possible
  const ok = saveBoardContent(state.currentBoardId, state.board)
    || state.currentBoardId === state.staleSchemaBoard || unreadableBoards.has(state.currentBoardId);
  touchLibrary(state.currentBoardId);
  return ok;
}
// Every switch away from the open board goes through here. A failed save
// used to be ignored and loadAndShow then reported "saved" for the board it
// opened, so the edits were lost silently (writeKey only notices once per
// session). Refuse the switch instead: the content is still in memory.
export function leaveCurrentBoard() {
  if (saveCurrent() !== false) return true;
  closeBoardMenu();
  setSaveState('error');
  showStorageNotice('This board couldn’t be saved, so it stays open. ' +
    'Export it, or free up space, before switching boards.',
    { label: 'Export', run: exportBoard });
  return false;
}
function openBoard(id) {
  if (id === state.currentBoardId) { closeBoardMenu(); return; }
  // a row can outlive its board while a rebuild is deferred (renderBoardMenu)
  if (!loadLibrary().some((b) => b.id === id)) { renderBoardMenu(); return; }
  if (!leaveCurrentBoard()) return;
  loadAndShow(id);
}
function createBoard() {
  if (!leaveCurrentBoard()) return;
  const id = newBoardId();
  saveBoardContent(id, blankBoard());
  const lib = loadLibrary();
  lib.unshift({ id, name: 'Board ' + (lib.length + 1), mode: 'device', updatedAt: Date.now() });
  saveLibrary(lib);
  loadAndShow(id);
}
function renameBoard(id, name) {
  const lib = loadLibrary();
  const e = lib.find((b) => b.id === id);
  if (!e) return;
  e.name = (name || '').trim() || 'Untitled board';
  saveLibrary(lib);
  updateBoardMenuLabel();
  // keep the Drive file's name in sync for Drive-backed boards — the board's
  // name is on the folder as well as the JSON inside it
  if (e.mode === 'drive' && e.driveFileId && DRIVE.isConnected()) {
    setDriveState('syncing', 'Drive: renaming…');
    DRIVE.renameFile(e.driveFileId, e.name)
      // A rename bumps the FILE's Drive version. Record it, or the next tick
      // reads a phantom remote change and pulls — which clears the undo
      // stacks, so renaming a board would quietly cost you your history.
      .then((res) => {
        if (res && res.version) setDriveSyncMeta(id, null, res.version);
        return e.driveFolderId ? DRIVE.renameFolder(e.driveFolderId, e.name) : null;
      })
      .then(() => updateDriveUI())
      .catch((err) => { console.error('Drive rename failed', err); setDriveState('error', 'Drive: rename failed'); });
  }
}
export function removeBoard(id) {
  const lib = loadLibrary();
  const idx = lib.findIndex((b) => b.id === id);
  if (idx === -1) return;
  lib.splice(idx, 1);
  saveLibrary(lib);
  localStorage.removeItem(boardKey(id));   // device board: content is gone
  localStorage.removeItem(corruptKey(id)); // a deliberate delete drops its recovery copy too
  clearBase(id);                           // drop any merge base too
  clearViewport(id);                       // …and this device's view/dock arrangement
  if (id !== state.currentBoardId) { renderBoardMenu(); return; }
  state.currentBoardId = null;                    // so we don't re-save the removed board
  if (!lib.length) {
    const nid = newBoardId();
    saveBoardContent(nid, blankBoard());
    lib.unshift({ id: nid, name: 'Untitled board', mode: 'device', updatedAt: Date.now() });
    saveLibrary(lib);
    loadAndShow(nid);
  } else {
    loadAndShow(lib[0].id);
  }
}

function closeBoardMenu() {
  if (!boardMenu) return;
  boardMenu.classList.add('hidden');
  if (boardMenuBtn) boardMenuBtn.setAttribute('aria-expanded', 'false');
}
// Escape-dedup only: the board menu is an anchored popover, not an overlay,
// so its outside-click dismiss (below) stays separate from wireModal's
// e.target === el backdrop check.
if (boardMenu) MODALS.push({ el: boardMenu, close: closeBoardMenu });
// Another tab's every save rewrites the library and lands here via `storage`.
// Rebuilding under focus destroys the rename field or the focused row, so the
// rest of the typing falls through to the canvas — defer until focus leaves.
let boardMenuStale = false;
export function renderBoardMenu() {
  if (!boardList) return;
  if (boardList.contains(document.activeElement)) { boardMenuStale = true; return; }
  boardMenuStale = false;
  boardList.innerHTML = '';
  for (const entry of loadLibrary()) {
    const row = document.createElement('div');
    row.className = 'board-row' + (entry.id === state.currentBoardId ? ' current' : '');
    row.dataset.id = entry.id;
    row.innerHTML =
      '<span class="board-row-name" spellcheck="false"></span>' +
      '<span class="board-badge"></span>' +
      '<button class="board-rename icon-btn" title="Rename" aria-label="Rename board"><span class="icon icon-edit"></span></button>' +
      '<button class="board-remove icon-btn" title="Delete board" aria-label="Delete board"><span class="icon icon-delete"></span></button>';
    const nameEl = row.querySelector('.board-row-name');
    nameEl.textContent = entry.name;
    row.querySelector('.board-badge').textContent = entry.mode === 'drive' ? 'Drive' : 'Device';
    row.addEventListener('click', (e) => {
      if (e.target.closest('button') || nameEl.isContentEditable) return;
      openBoard(entry.id);
    });
    // keyboard: rows are focusable; arrows move between them, Enter/Space opens
    row.tabIndex = 0;
    row.addEventListener('keydown', (e) => {
      if (nameEl.isContentEditable || e.target.closest('button')) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault(); e.stopPropagation();
        openBoard(entry.id);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault(); e.stopPropagation();
        const sib = e.key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling;
        if (sib && sib.classList.contains('board-row')) sib.focus();
      }
    });
    // rename via the ✎ button (avoids click-to-switch vs dblclick conflict)
    nameEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); nameEl.blur(); }
    });
    nameEl.addEventListener('blur', () => {
      nameEl.removeAttribute('contenteditable');
      renameBoard(entry.id, nameEl.textContent);
    });
    row.querySelector('.board-rename').addEventListener('click', (e) => { e.stopPropagation(); beginRename(nameEl); });
    row.querySelector('.board-remove').addEventListener('click', (e) => {
      e.stopPropagation();
      openDeleteBoardModal(entry.id);
    });
    boardList.appendChild(row);
  }
  updateDriveUI();
}

if (boardList) boardList.addEventListener('focusout', (e) => {
  // after the rename's own blur handler has saved, so the rebuild reads it
  if (boardMenuStale && !boardList.contains(e.relatedTarget)) queueMicrotask(renderBoardMenu);
});
if (boardMenuBtn) {
  boardMenuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const willOpen = boardMenu.classList.contains('hidden');
    boardMenu.classList.toggle('hidden');
    boardMenuBtn.setAttribute('aria-expanded', String(willOpen));
    if (willOpen) { renderBoardMenu(); tryDriveSilentReconnect(); }
  });
  // ArrowDown from the trigger moves into the open list (combobox convention)
  boardMenuBtn.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' || boardMenu.classList.contains('hidden')) return;
    e.preventDefault();
    const first = boardMenu.querySelector('.board-row');
    if (first) first.focus();
  });
  document.addEventListener('click', (e) => {
    if (!boardMenu.classList.contains('hidden') && !e.target.closest('#board-menu-wrap')) closeBoardMenu();
  });
  document.getElementById('newBoardBtn').addEventListener('click', createBoard);
}
export function onBoardHashChange() {
  const m = location.hash.match(/[#&]board=([^&]+)/);
  const id = m ? safeDecode(m[1]) : null;
  if (id && id !== state.currentBoardId && loadLibrary().some((b) => b.id === id)) openBoard(id);
}
