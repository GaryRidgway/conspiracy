// ════════════════════════════════════════════════════════
//  DRIVE ASSET SYNC — image bytes for a Drive board travel as files
//  in the board's assets folder, beside the JSON that references them.
// ════════════════════════════════════════════════════════
import './merge-review.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { assetIdsIn, ASSETS } from '../core/assets.js';
import {
  libraryEntry, loadBoardContent, loadLibrary, saveLibrary, SCHEMA_BLOCK_TEXT,
  setDriveSyncMeta, setRemoteSchema,
} from '../core/library.js';
import { loadBase, saveBase } from '../core/persistence.js';
import { contentForStore, normalizeBoard, schemaBlocked, schemaTooNew } from '../model/board.js';
import { mergeBoards } from '../model/merge.js';
import { hydrateImageNode } from '../nodes/image.js';
import { state } from '../state.js';
import { hydrateAssets } from '../ui/rich-text.js';
import {
  applyPulledBoard, setDriveState, showConflictNotice, updateDriveUI,
} from './drive-sync.js';
import { DRIVE } from './google-drive.js';
import { openConflictModal, reconciling } from './merge-review.js';

// Optimistic-concurrency write: re-read Drive's version right before writing
// and bail if it no longer matches what our push/merge decision was based on.
// A mismatch means another device pushed in the read→write window, so writing
// would clobber it; instead we signal a retry and re-reconcile against the new
// remote. This shrinks the clobber window to a single getMeta→PATCH gap (Drive
// has no content-version precondition to close it fully) and never loses the
// other device's edit — the retry merges it in.
// ── Drive asset sync ───────────────────────────────────────────────────
// The JSON carries references; the board's `assets` folder carries the bytes.
// Assets are immutable (a random id's bytes never change), so this needs no
// merge, no conflict handling and no watermark — only "is it there yet".
//
// Nothing here is allowed to break content sync. Every call site logs and
// carries on: a board whose images haven't arrived renders placeholders,
// which is a supported state, whereas a board that won't sync is not.

const ASSET_EXT = { 'image/webp': '.webp', 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif' };
const assetFileName = (rec) => rec.id + (ASSET_EXT[rec.type] || '.bin');
const assetIdFromName = (name) => (/^(a_[a-z0-9]{4,64})\./.exec(name || '') || [])[1];

// Is this file already inside a folder this app laid out? An `assets` sibling
// is the marker. Adopting an existing folder matters more than it looks:
// creating our own instead would strand every asset another device uploaded.
// 'blocked' means we couldn't see the parent (a shared file granted to us
// alone) — distinct from 'none', because 'none' authorizes a move and
// 'blocked' must not.
export async function findBoardFolder(parents) {
  for (const p of parents) {
    const kids = await DRIVE.listChildren(p).catch(() => null);
    if (!kids) return { status: 'blocked' };
    const assets = kids.find((f) => f.name === 'assets');
    if (assets) return { status: 'found', folderId: p, assetsId: assets.id };
  }
  return { status: 'none' };
}

// Resolve (creating or migrating as needed) the board's folder layout.
// Returns { folderId, assetsId }, or null when Drive wouldn't cooperate — the
// caller then syncs content exactly as before and skips assets this pass.
export async function ensureDriveLayout(id) {
  const entry = libraryEntry(id);
  if (!entry || entry.mode !== 'drive' || !entry.driveFileId) return null;
  if (entry.driveFolderId && entry.driveAssetsFolderId)
    return { folderId: entry.driveFolderId, assetsId: entry.driveAssetsFolderId };
  try {
    let folderId = entry.driveFolderId;
    let assetsId = entry.driveAssetsFolderId;
    if (!folderId) {
      const parents = await DRIVE.getParents(entry.driveFileId);
      const found = await findBoardFolder(parents);
      if (found.status === 'blocked') return null;      // can't see enough to act safely
      if (found.status === 'found') { folderId = found.folderId; assetsId = found.assetsId; }
      else {
        // A board from before the folder layout. Create the folder beside the
        // file, then MOVE the file into it: the file id survives, so every
        // watermark does. The move bumps the file's Drive version though —
        // record it, or the next tick reads a phantom remote change and pulls
        // (which would clear the undo stacks for nothing).
        const folder = await DRIVE.createFolder(entry.name || 'Untitled board', parents[0]);
        const moved = await DRIVE.moveFile(entry.driveFileId, folder.id, parents.join(','));
        folderId = folder.id;
        if (moved && moved.version) setDriveSyncMeta(id, null, moved.version);
      }
    }
    if (!assetsId) {
      // Look before creating: a half-finished setup (folder recorded, assets
      // folder not) must not leave two `assets` folders behind.
      const kids = await DRIVE.listChildren(folderId);
      const found = kids.find((f) => f.name === 'assets');
      assetsId = found ? found.id : (await DRIVE.createFolder('assets', folderId)).id;
    }
    const lib = loadLibrary();
    const e = lib.find((b) => b.id === id);
    if (e) { e.driveFolderId = folderId; e.driveAssetsFolderId = assetsId; saveLibrary(lib); }
    return { folderId, assetsId };
  } catch (err) {
    console.error('Drive folder setup failed', err);
    return null;
  }
}

// Asset id → Drive file id for everything in the board's assets folder.
const absentRemote = new Map();   // assets folder id → { version, ids } a listing showed missing
async function driveAssetIndex(layout) {
  const out = new Map();
  for (const f of await DRIVE.listChildren(layout.assetsId)) {
    const aid = assetIdFromName(f.name);
    if (aid && !out.has(aid)) out.set(aid, f.id);
  }
  return out;
}

// Upload every asset this content references that Drive doesn't have yet.
// Runs BEFORE the JSON goes up, deliberately: that way Drive never holds a
// board whose references dangle, and the worst case is an orphan nobody
// points at. (It's also why remote assets are never reaped — see
// ARCHITECTURE → Drive sync.)
export async function pushDriveAssets(layout, content) {
  if (!layout) return;
  const want = assetIdsIn(JSON.stringify(content));
  if (!want.size) return;                    // no images: no listing, no cost
  const remote = await driveAssetIndex(layout);
  for (const aid of want) {
    if (remote.has(aid)) continue;
    const rec = await ASSETS.get(aid);
    if (!rec || !rec.blob) continue;          // referenced, but not on this device
    try { await DRIVE.uploadBlob(assetFileName(rec), rec.blob, layout.assetsId); }
    catch (err) { assetFailed(err, aid); }    // one bad image mustn't strand the rest
  }
}
// Per-image failures are logged and skipped (the next sync retries them): the
// same set comes up in the same order every tick, so one file that always
// fails used to block every image after it, for good. A rejected sign-in is
// the exception — every remaining call would fail too, each re-asking auth.
function assetFailed(err, aid) {
  if (err && err.authRejected) throw err;
  console.error('Drive asset sync failed for', aid, err);
}

// Fetch every referenced asset this device lacks. Runs AFTER the content is
// applied, also deliberately: a placeholder that fills in beats holding the
// whole board back on one slow image.
async function pullDriveAssets(layout, content) {
  if (!layout) return;
  const want = assetIdsIn(JSON.stringify(content));
  if (!want.size) return;
  const here = new Set(await ASSETS.ids());
  const missing = [...want].filter((a) => !here.has(a));
  if (!missing.length) return;               // nothing to fetch: still no listing
  // An image no device ever uploaded (its only copy is on a device that's
  // gone) used to re-list the whole assets folder every tick, forever. Once a
  // listing has shown these exact ids absent, don't ask again until the board
  // changes: a device that uploads them pushes the board with them, which
  // changes the version this is keyed on.
  const known = absentRemote.get(layout.assetsId);
  if (known && known.version === content.version && missing.every((a) => known.ids.has(a))) return;
  const remote = await driveAssetIndex(layout);
  const absent = missing.filter((a) => !remote.has(a));
  if (absent.length) absentRemote.set(layout.assetsId, { version: content.version, ids: new Set(absent) });
  else absentRemote.delete(layout.assetsId);
  let got = 0;
  for (const aid of missing) {
    const fileId = remote.get(aid);
    if (!fileId) continue;                   // not uploaded yet; a later tick retries
    // Intrinsic size isn't stored remotely — the card body's width/height
    // attributes already carry it, which is all the layout needs.
    try { await ASSETS.store(aid, await DRIVE.getBlob(fileId), 0, 0); got++; }
    catch (err) { assetFailed(err, aid); }
  }
  // The URL cache held a null for each of these and store() replaced it, so a
  // re-hydrate turns the placeholders into images — no re-render needed.
  if (got) {
    for (const el of document.querySelectorAll('.card-body')) hydrateAssets(el);
    for (const el of document.querySelectorAll('.image-node')) {
      const d = state.board.cards[el.dataset.id];
      if (d) hydrateImageNode(el, d);
    }
  }
}

export const assetSyncFailed = (err) => console.error('Drive asset sync failed', err);

async function guardedUpdate(entry, content, basedOnVersion) {
  const fresh = await DRIVE.getMeta(entry.driveFileId);
  if (String(fresh.version) !== String(basedOnVersion)) return { stale: true };
  return { stale: false, res: await DRIVE.updateFile(entry.driveFileId, contentForStore(content)) };
}

// One reconcile pass. Returns 'retry' when a guarded write found Drive had
// moved under us (re-run against the newer remote), otherwise 'done'.
async function reconcileAttempt(id) {
  const entry = libraryEntry(id);
  if (!entry || entry.mode !== 'drive' || !entry.driveFileId) return 'done';
  // Drive is holding a board from a newer build. Nothing this pass could do is
  // safe: a push overwrites it with our misreading, a pull adopts fields we'd
  // then re-serialize wrongly. Stand down until the app itself is updated.
  if (schemaBlocked(entry)) { setDriveState('error', SCHEMA_BLOCK_TEXT); return 'done'; }
  const isCurrent = id === state.currentBoardId;
  const localBoard = isCurrent ? state.board : loadBoardContent(id);
  const localVersion = localBoard.version;
  // Folder layout BEFORE the version read: migrating a legacy flat board moves
  // its file, and the move bumps the file's Drive version. Reading meta first
  // would leave the guarded write comparing against a version the move voided.
  const layout = await ensureDriveLayout(id);
  const meta = await DRIVE.getMeta(entry.driveFileId);
  // ensureDriveLayout may have rewritten the watermark, so read it back.
  const synced = libraryEntry(id) || entry;
  const localChanged = synced.syncedLocalVersion != null && localVersion !== synced.syncedLocalVersion;
  const remoteChanged = synced.driveVersion == null || String(meta.version) !== String(synced.driveVersion);

  if (!remoteChanged && !localChanged) {           // already in sync
    if (synced.driveVersion == null || synced.syncedLocalVersion == null) setDriveSyncMeta(id, localVersion, meta.version);
    if (!loadBase(id)) saveBase(id, localBoard);   // establish a base for future merges
    // In sync by version, but this device may still be missing image bytes —
    // a board just opened from Drive lands here, not in the pull branch.
    await pullDriveAssets(layout, localBoard).catch(assetSyncFailed);
    return 'done';
  }
  // The user can keep editing while our Drive calls are in flight. Any branch
  // that REPLACES the live board must re-check for that before applying, or
  // those mid-flight edits are silently thrown away. 'retry' re-reconciles,
  // now seeing them as local changes to merge.
  const editedMeanwhile = () => isCurrent && state.board.version !== localVersion;

  if (remoteChanged && !localChanged) {            // Drive is newer → pull
    setDriveState('syncing', 'Drive: updating…');
    const content = normalizeBoard(await DRIVE.getFile(entry.driveFileId));
    setRemoteSchema(id, content.schema);
    if (schemaTooNew(content)) { setDriveState('error', SCHEMA_BLOCK_TEXT); return 'done'; }
    if (editedMeanwhile()) return 'retry';         // edited during the fetch → merge instead
    applyPulledBoard(id, content, meta.version);   // files the base + watermark itself
    updateDriveUI();
    await pullDriveAssets(layout, content).catch(assetSyncFailed);
    return 'done';
  }
  if (localChanged && !remoteChanged) {            // this device is ahead → push
    setDriveState('syncing', 'Drive: syncing…');
    // Deep-snapshot BEFORE pushing: updateFile serializes at fetch time, so
    // pushing the live board can send content newer than localVersion — and
    // then the saved base wouldn't match what Drive actually holds, which
    // makes a later merge resurrect stale remote values over our edit.
    const snapshot = JSON.parse(JSON.stringify(contentForStore(localBoard)));
    await pushDriveAssets(layout, snapshot).catch(assetSyncFailed);
    const g = await guardedUpdate(entry, snapshot, meta.version);
    if (g.stale) return 'retry';                   // Drive moved under us → re-reconcile & merge
    saveBase(id, snapshot);
    setDriveSyncMeta(id, snapshot.version, g.res.version);
    updateDriveUI();
    return 'done';
  }
  // both sides changed since the last sync
  const remoteContent = normalizeBoard(await DRIVE.getFile(entry.driveFileId));
  setRemoteSchema(id, remoteContent.schema);
  // Covers the merge AND the no-base prompt below: "keep Drive" would adopt a
  // document we can't read, "keep this device" would overwrite it.
  if (schemaTooNew(remoteContent)) { setDriveState('error', SCHEMA_BLOCK_TEXT); return 'done'; }
  const base = loadBase(id);
  if (base) {                                      // three-way merge: keep both sides' edits
    setDriveState('syncing', 'Drive: merging…');
    // Snapshot what this merge sees: `localBoard` IS the live board, and the
    // user keeps typing through the awaits below.
    const localSnap = JSON.parse(JSON.stringify(contentForStore(localBoard)));
    const { merged, conflicts, conflictItems } = mergeBoards(base, localSnap, remoteContent);
    await pushDriveAssets(layout, merged).catch(assetSyncFailed);
    const g = await guardedUpdate(entry, merged, meta.version);
    if (g.stale) return 'retry';                   // don't apply locally either — retry re-merges
    if (isCurrent && state.board.version !== localSnap.version) {
      // Typed during the write. Drive now holds `merged`, so that is the base
      // and the watermark from here — and the new keystrokes are replayed onto
      // it as edits relative to the snapshot. Retrying instead merged against
      // the OLD base, where Drive's copy (holding the user's earlier value of
      // the very field they're typing in) read as a rival edit: a "conflict"
      // with themselves.
      const replay = mergeBoards(localSnap, contentForStore(state.board), merged).merged;
      applyPulledBoard(id, replay, null);          // live board + cache, no base/watermark
      saveBase(id, merged);
      setDriveSyncMeta(id, merged.version, g.res.version);   // replay.version differs → next tick pushes it
    } else {
      applyPulledBoard(id, merged, g.res.version);
    }
    updateDriveUI();
    setDriveState('connected', conflicts
      ? 'Drive: merged (' + conflicts + ' kept this device)'
      : 'Drive: merged');
    if (conflicts && id === state.currentBoardId) showConflictNotice(conflictItems);
    // the merge can adopt cards from the remote side, whose images are still
    // only on the other device
    await pullDriveAssets(layout, merged).catch(assetSyncFailed);
    return 'done';
  }
  // no base to merge against (first divergence / legacy board) → ask
  const choice = await openConflictModal(entry.name);
  if (choice === 'drive') {
    applyPulledBoard(id, remoteContent, meta.version);
    await pullDriveAssets(layout, remoteContent).catch(assetSyncFailed);
  } else if (choice === 'local') {
    // The prompt can sit open for minutes. Push a snapshot taken NOW, through
    // the version check every other write uses: a plain update here erased
    // whatever another device pushed meanwhile.
    const live = isCurrent ? state.board : loadBoardContent(id);
    const snap = JSON.parse(JSON.stringify(contentForStore(live)));
    await pushDriveAssets(layout, snap).catch(assetSyncFailed);
    const g = await guardedUpdate(entry, snap, meta.version);
    if (g.stale) {
      // Drive moved while the user chose. What they were shown becomes the
      // base, so the retry MERGES: this device still wins everything they
      // were asked about, and the newer remote edits survive instead of
      // being overwritten unseen (or the same prompt opening twice).
      saveBase(id, remoteContent);
      return 'retry';
    }
    saveBase(id, snap);
    // the snapshot's version: typing during the write reads as a pending edit
    setDriveSyncMeta(id, snap.version, g.res.version);
  }                                                // 'cancel' → leave both as-is
  updateDriveUI();
  return 'done';
}

// `reconciling` makes the flight single per TAB. Two tabs on one device share
// every watermark in localStorage, so both can read "Drive is newer" off the
// same entry and both pull — and a pull clears the undo stacks, so the second
// one throws away history for work the first already applied. Web Locks makes
// the flight single across tabs too, keyed on the board.
//
// `ifAvailable`, deliberately NOT queued: a blocked tick should be SKIPPED
// exactly as the per-tab guard skips it. Banking it to run when the other tab
// finishes means running it against watermarks that tab just settled — the
// redundant pass this is here to prevent, delayed rather than avoided.
//
// Absent (older browsers), fall back to the per-tab guard alone: guardedUpdate
// still re-reads Drive's version immediately before every write, so the file
// itself was never at risk. This is about wasted round trips and a cleared
// undo stack, not about the correctness of what lands on Drive.
function withBoardLock(id, run) {
  if (!navigator.locks || !navigator.locks.request) return run();
  return navigator.locks.request('wb-sync:' + id, { ifAvailable: true }, (lock) => (lock ? run() : undefined));
}
export async function reconcileDriveBoard(id) {
  const entry = libraryEntry(id);
  if (!entry || entry.mode !== 'drive' || !entry.driveFileId) return;
  if (id === state.staleSchemaBoard) { setDriveState('error', SCHEMA_BLOCK_TEXT); return; }
  if (!DRIVE.isConnected() || reconciling.has(id)) return;
  reconciling.add(id);
  try {
    await withBoardLock(id, async () => {
      // Retry a bounded number of times if a write loses the concurrency check;
      // each retry re-reads the remote and merges, so it converges quickly.
      for (let attempt = 0; attempt < 3; attempt++) {
        if (await reconcileAttempt(id) !== 'retry') break;
      }
    });
  } catch (e) {
    console.error('Drive reconcile failed', e);
    if (e && e.authRejected) updateDriveUI();
    else setDriveState('error', 'Drive: sync failed');
  } finally {
    reconciling.delete(id);
  }
}
export function maybeReconcileCurrent() { reconcileDriveBoard(state.currentBoardId); }
