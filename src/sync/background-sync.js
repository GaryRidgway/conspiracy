// ════════════════════════════════════════════════════════
//  BACKGROUND SYNC — the batched tick that keeps the open Drive board
//  in step: push pending edits, pull remote changes, merge when both
//  moved, and flush when the tab is hidden.
// ════════════════════════════════════════════════════════
import './asset-sync.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { flushViewport, libraryEntry, saveBoardContent, touchLibrary } from '../core/library.js';
import { state } from '../state.js';
import { setSaveState } from '../view/view.js';
import { maybeReconcileCurrent, reconcileDriveBoard } from './asset-sync.js';
import {
  DRIVE_OPTED_KEY, driveConnectBtn, driveReconnectBtn, driveSaveBtn,
  driveSignoutBtn, forgetDriveOptIn, linkCurrentBoardToDrive, openDriveBtn,
  openFromDrive, rememberDriveOptIn, setDriveState, updateDriveUI,
} from './drive-sync.js';
import { DRIVE } from './google-drive.js';

// Local saves are immediate (localStorage). Drive I/O is BATCHED onto this
// tick: every SYNC_POLL_MS the open board reconciles with Drive — pushing pending
// local edits, pulling remote changes, or merging if both moved. This keeps
// an active editing session from hitting Drive on every pause; edits reach
// Drive within the tick interval (or immediately on tab-leave, see
// flushPendingSync). A no-change tick is one cheap getMeta.
const SYNC_POLL_MS = 10000;
let syncPollTimer = null;
export function currentBoardFullySynced() {
  const e = libraryEntry(state.currentBoardId);
  return !!e && e.mode === 'drive' && e.syncedLocalVersion != null && state.board.version === e.syncedLocalVersion;
}
function syncTick() {
  if (document.hidden || !DRIVE.isConnected()) return;
  reconcileDriveBoard(state.currentBoardId);   // push pending local edits and/or pull remote
}
// Flush immediately on tab hide/close so edits from the current sync window
// aren't stranded. The local save is synchronous (always lands); the Drive
// push is reliable on a tab switch and best-effort on actual close (the fetch
// may be cut off), but the next boot reconcile pushes anything missed.
function flushPendingSync() {
  flushViewport();                    // persist pan/zoom before leaving (local-only)
  if (state.saveTimer) {
    clearTimeout(state.saveTimer); state.saveTimer = null;
    try {
      if (saveBoardContent(state.currentBoardId, state.board)) { touchLibrary(state.currentBoardId); setSaveState('saved'); }
      else setSaveState('error');   // the tab may be closing, but a switch-back must not read "saved"
    } catch (e) { console.error('Save failed', e); setSaveState('error'); }
  }
  if (DRIVE.isConnected()) reconcileDriveBoard(state.currentBoardId);   // push this window's edits now
}

export function startSyncPolling() {
  if (syncPollTimer) return;
  syncPollTimer = setInterval(syncTick, SYNC_POLL_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) flushPendingSync();                                // leaving → flush pending edits
    else if (DRIVE.isConnected()) maybeReconcileCurrent();                  // returning → catch up (can prompt)
  });
  window.addEventListener('pagehide', flushPendingSync);                    // tab close / navigation away
}

// Attempt a silent (popup-free) reconnect for a returning opted-in user.
// MUST run inside a user gesture: Google's token flow can only suppress its
// popup when invoked from a gesture, and a token restored from sessionStorage
// means most reloads skip this entirely. We never call it on bare page load —
// that's what was triggering the blocked popup.
//
// These failures mean the request never reached Google, so they teach us
// nothing about the user's session — re-arm and retry on the next gesture.
// Every other error (login_required, consent_required, access_denied) IS an
// answer: only the Connect button can fix it, so stop asking.
const RETRYABLE_AUTH_ERRORS = new Set(['popup_failed_to_open', 'popup_closed', 'auth failed']);
const MAX_SILENT_ATTEMPTS = 3;           // a permanently popup-blocked page must not retry forever
let autoConnectTried = false;
let autoConnectAttempts = 0;
export async function tryDriveSilentReconnect() {
  if (autoConnectTried) return;          // a definitive answer, or attempts exhausted
  if (!DRIVE.configured() || DRIVE.isConnected()) return;
  if (localStorage.getItem(DRIVE_OPTED_KEY) !== '1') return;
  autoConnectTried = true;
  autoConnectAttempts++;
  try { await DRIVE.connect(false); }    // prompt:'none' → resolves via hidden iframe or fails quietly
  catch (e) {
    if (RETRYABLE_AUTH_ERRORS.has(String(e && e.message)) && autoConnectAttempts < MAX_SILENT_ATTEMPTS) {
      autoConnectTried = false;
      armDriveGestureHook();             // the gesture that got us here is spent; wait for the next
    }
  }
  updateDriveUI();
  if (DRIVE.isConnected()) maybeReconcileCurrent();   // catch up the open board
}

// Ride the FIRST user gesture of any kind. This used to hang off the board
// menu opening alone, which left a returning user's board silently unsynced
// (syncTick bails on !isConnected) until they thought to open a dropdown they
// had no reason to open.
//
// Only DISCRETE input grants transient activation. mousemove, wheel, scroll and
// focus are continuous and grant none, so hooking them would reproduce exactly
// the blocked popup that keeping this off page load was meant to avoid.
//
// These two, and — load-bearing — they are read AFTER the app has had the
// gesture, not before. A browser allows one popup per gesture and one file
// chooser per gesture, so whoever asks first wins: on capture-phase
// `pointerdown` this hook always got there before the thing the user actually
// clicked, and Google's token flow quietly ate the allowance. The palette's
// Image button opened no file picker, a URL-linked button opened no tab, and
// nothing anywhere said why. Enumerating which controls need it is a list that
// rots (file pickers, downloads, popups, clipboard writes, Drive's own Connect);
// going last is one rule that covers all of them, including ones not written
// yet. `click` rather than `pointerdown`, and BUBBLE phase rather than capture,
// so the target's own handlers run first.
//
// Losing the race is now the expected case, not a failure: a blocked token
// request comes back `popup_failed_to_open`, which RETRYABLE_AUTH_ERRORS
// already re-arms for, so the reconnect simply rides the next gesture.
//
// `contextmenu` is in the set because a right-click fires no `click`, and it
// can't double-fire the way it would have alongside `pointerdown` — one user
// action produces one or the other, never both. (A double-click does fire two
// clicks, but the first disarms the hook, so it still spends one attempt.)
const DRIVE_GESTURE_EVENTS = ['click', 'contextmenu', 'keydown'];
// Chrome grants no activation for a modifier-only keydown, and Shift+Tab is a
// keyboard user's opening keystroke about as often as bare Tab — so the Shift
// half would spend an attempt on a press that cannot possibly succeed.
const BARE_MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);

function onDriveGesture(e) {
  if (e.type === 'keydown' && BARE_MODIFIER_KEYS.has(e.key)) return;
  disarmDriveGestureHook();
  tryDriveSilentReconnect();
}
export function armDriveGestureHook() {
  // Passive, and bubble phase on window — the last stop, so every handler the
  // app has for this gesture has already run (see DRIVE_GESTURE_EVENTS). This
  // observes, it never intercepts: CLAUDE.md's onCanvas/editing rule guards
  // handlers that CONSUME keys, and this one doesn't preventDefault, so it's
  // safe from a text field or chrome focus.
  for (const ev of DRIVE_GESTURE_EVENTS)
    window.addEventListener(ev, onDriveGesture, { passive: true });
}
function disarmDriveGestureHook() {
  for (const ev of DRIVE_GESTURE_EVENTS)
    window.removeEventListener(ev, onDriveGesture);
}

if (driveConnectBtn) {
  driveConnectBtn.addEventListener('click', async () => {
    // This button and the reconnect chip below are ONE action reachable two
    // ways, so they carry the same three guards. They didn't, and the chip was
    // the one that worked: Connect appeared dead for a while and only the chip
    // brought Drive back.
    //
    // Opening the board menu already spends a silent reconnect, so we can
    // arrive here connected — asking again would be a popup for nothing.
    if (DRIVE.isConnected()) { updateDriveUI(); return; }
    driveConnectBtn.disabled = true;
    // And this very click fires ANOTHER silent reconnect on its way out of the
    // window unless the hook is spent here (a blocked popup re-arms it, which
    // is exactly the state that makes a user reach for this button). The two
    // then raced for GIS's single outstanding token request and the loser's
    // answer was eaten: the popup completed, the menu still said "not
    // connected". connect() now shares that request rather than evicting it, so
    // this no longer decides whether connecting works — but it still spends one
    // of the three silent retries on a request that never goes out, and it's
    // what the chip has always done.
    disarmDriveGestureHook();
    setDriveState('syncing', 'Drive: connecting…');
    try { await DRIVE.connect(true); rememberDriveOptIn(); }
    catch (e) { console.error(e); setDriveState('error', 'Drive: connection failed'); }
    finally {
      driveConnectBtn.disabled = false;
      updateDriveUI();
      // Catch the open board up now rather than at the next poll tick — the
      // chip's whole point, and connecting from the menu earns it too.
      if (DRIVE.isConnected()) maybeReconcileCurrent();
    }
  });
  driveSaveBtn.addEventListener('click', linkCurrentBoardToDrive);
  openDriveBtn.addEventListener('click', openFromDrive);
  driveSignoutBtn.addEventListener('click', () => { DRIVE.signOut(); forgetDriveOptIn(); updateDriveUI(); });
}

if (driveReconnectBtn) {
  driveReconnectBtn.addEventListener('click', async () => {
    // The pointerdown that opened this click already fired the first-gesture
    // hook, which may have reconnected silently on the way here. Asking again
    // would be a popup the user didn't need.
    if (DRIVE.isConnected()) { updateDriveUI(); return; }
    driveReconnectBtn.disabled = true;
    disarmDriveGestureHook();
    // Interactive: the chip is only reachable once the silent path has had its
    // turn and failed, so suppressing the popup here would fail the same way.
    try { await DRIVE.connect(true); rememberDriveOptIn(); }
    catch (e) { console.error(e); }
    finally {
      driveReconnectBtn.disabled = false;
      updateDriveUI();
      if (DRIVE.isConnected()) maybeReconcileCurrent();
    }
  });
}
