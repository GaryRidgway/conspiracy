// ════════════════════════════════════════════════════════
//  BOOT — the one strictly ordered sequence in the app, and the order is
//  load-bearing: dock chrome restores before first render, the undo
//  baseline is taken after it (so boot is never an undoable edit), the
//  asset GC runs before the pressure check so it measures what is still
//  referenced, and the Drive reconnect goes last — it has to ask for a
//  token inside a real gesture's activation window.
// ════════════════════════════════════════════════════════
import './ui/board-library.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { ASSETS, collectUnusedAssets, migrateInlineImages } from './core/assets.js';
import { updateEmptyState } from './core/commit.js';
import { exportBoard } from './core/export.js';
import {
  deriveDockTabs, ensureLibrary, loadBoardContent, loadDockChrome,
  migrateLegacyDockMembers, pickInitialBoardId, saveBoardContent,
} from './core/library.js';
import { CURRENT_KEY, writeKey } from './core/persistence.js';
import { contentSnapshot } from './core/undo.js';
import { requestIdle } from './nodes/iframe.js';
import { state } from './state.js';
import { maybeReconcileCurrent } from './sync/asset-sync.js';
import { armDriveGestureHook, startSyncPolling } from './sync/background-sync.js';
import {
  BOARD_LOAD_FAILED, DRIVE_OPTED_KEY, showStorageNotice, updateDriveChip,
} from './sync/drive-sync.js';
import { DRIVE } from './sync/google-drive.js';
import { onBoardHashChange, renderBoardMenu, updateBoardMenuLabel } from './ui/board-library.js';
import { checkStoragePressure } from './ui/settings.js';
import { focusFromHash } from './view/fit.js';
import { renderAll } from './view/hydration.js';
import { setSaveState } from './view/view.js';

// Called by main.js once its storage probe passes. Importing the modules
// wires up the page; the unguarded storage reads — the ones a blocked
// browser throws on — all start here.
export function boot() {
  const library = ensureLibrary();
  state.currentBoardId = pickInitialBoardId(library);
  writeKey(CURRENT_KEY, state.currentBoardId);
  state.board = loadBoardContent(state.currentBoardId);
  if (migrateLegacyDockMembers(state.currentBoardId)) { state.board.version++; saveBoardContent(state.currentBoardId, state.board); }
  // docked-frame window CHROME: restore before first render (see loadAndShow)
  // From here on every step runs even if an earlier one threw. A record nobody
  // foresaw used to stop boot partway — no undo baseline, no hash links, and no
  // Drive sync, the one thing that could repair the board — with no word why.
  // The library and the board above stay unguarded: nothing works without them.
  let bootFailed = false;
  const bootStep = (fn) => {
    try { fn(); } catch (err) { bootFailed = true; console.error('Startup step failed', err); }
  };
  bootStep(() => { state.dock = deriveDockTabs(loadDockChrome(state.currentBoardId)); });
  bootStep(renderAll);
  bootStep(updateEmptyState);
  bootStep(() => { state.lastContent = contentSnapshot(); });   // baseline for undo history
  bootStep(() => setSaveState('saved'));
  bootStep(updateBoardMenuLabel);
  bootStep(renderBoardMenu);
  bootStep(focusFromHash);
  window.addEventListener('hashchange', focusFromHash);
  window.addEventListener('hashchange', onBoardHashChange);
  bootStep(maybeReconcileCurrent);   // if connected (cached token) and the open board is Drive-backed, sync it
  bootStep(startSyncPolling);        // keep the open Drive board fresh in the background
  bootStep(updateDriveChip);
  bootStep(() => migrateInlineImages(state.currentBoardId, state.board));   // legacy inline images → asset store
  bootStep(() => ASSETS.persist());  // ask not to be evicted; a request, never a guarantee
  // Reap orphaned image bytes once, off the boot path. Boot is the only safe
  // moment (see collectUnusedAssets), and it's never urgent.
  // GC first, so the pressure check measures what's actually still referenced.
  bootStep(() => requestIdle(() => collectUnusedAssets().then(checkStoragePressure)));
  // A returning opted-in user whose session token has expired. Warm the Google
  // script NOW so the first-gesture reconnect calls for a token inside that
  // gesture's activation window rather than after a cold cross-network fetch,
  // which can outlast the window and fail for a reason that looks like consent.
  bootStep(() => {
    if (DRIVE.configured() && !DRIVE.isConnected() && localStorage.getItem(DRIVE_OPTED_KEY) === '1') {
      DRIVE.warmup();
      armDriveGestureHook();
    }
  });
  if (bootFailed) {
    showStorageNotice(BOARD_LOAD_FAILED, { label: 'Export', run: exportBoard });
  }
  // Offline shell (sw.js). Every byte of the user's work is already local — the
  // only thing that ever needed the network was the app itself. Registered last,
  // after `load`, and failure-tolerant on purpose: this is an enhancement, and
  // a board that wouldn't open because a service worker didn't register would be
  // a far worse trade than no offline at all. The path is relative so the scope
  // follows the app, whether that's a site root or /conspiracy/.
  if ('serviceWorker' in navigator) {
    addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js')
        .catch((e) => console.warn('Offline shell unavailable', e));
    });
  }
}
