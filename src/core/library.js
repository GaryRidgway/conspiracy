// ════════════════════════════════════════════════════════
//  BOARD STORAGE — the library index, each board's content, its
//  per-device viewport and dock chrome, as they sit in localStorage,
//  plus the boot-time repairs (legacy migration, orphan adoption,
//  unreadable-board quarantine). See ARCHITECTURE.md → Persistence.
// ════════════════════════════════════════════════════════
import '../sync/google-drive.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import {
  blankBoard, contentForStore, newBoardId, normalizeBoard, safeParse,
  SCHEMA_VERSION,
} from '../model/board.js';
import { safeDecode } from '../model/sanitize.js';
import { getNode } from '../nodes/registry.js';
import { state } from '../state.js';
import { showStorageNotice } from '../sync/drive-sync.js';
import { isDockable } from '../ui/dock-window.js';
import { STORAGE_KEY } from './constants.js';
import { boardKey, CURRENT_KEY, LIB_KEY, writeKey } from './persistence.js';

export function loadLibrary() {
  try { const a = JSON.parse(localStorage.getItem(LIB_KEY)); return Array.isArray(a) ? a : []; }
  catch { return []; }
}
export function saveLibrary(lib) { return writeKey(LIB_KEY, JSON.stringify(lib)); }
export function libraryEntry(id) { return loadLibrary().find((b) => b.id === id) || null; }
export function touchLibrary(id) {
  const lib = loadLibrary();
  const e = lib.find((b) => b.id === id);
  if (e) { e.updatedAt = Date.now(); saveLibrary(lib); }
}
// Record the sync watermark for a Drive board: the local board.version and the
// Drive file version that were last known to be in agreement. Divergence from
// these on either side is how we detect remote/local changes (and conflicts).
export function setDriveSyncMeta(id, localVersion, driveVersion) {
  const lib = loadLibrary();
  const e = lib.find((b) => b.id === id);
  if (!e) return;
  if (localVersion != null) e.syncedLocalVersion = localVersion;
  if (driveVersion != null) e.driveVersion = String(driveVersion);
  saveLibrary(lib);
}
// Remember that Drive holds a board written to a schema this build can't read,
// so the next tick doesn't re-download it every SYNC_POLL_MS to learn the same
// thing. Self-clearing: the deploy that raises SCHEMA_VERSION past this value
// isn't blocked by it, and files the field away on its first successful pull.
export function setRemoteSchema(id, schema) {
  const lib = loadLibrary();
  const e = lib.find((b) => b.id === id);
  if (!e) return;
  const want = Number(schema) > SCHEMA_VERSION ? Number(schema) : undefined;
  if (e.remoteSchema === want) return;                 // unchanged → don't churn the library
  if (want === undefined) delete e.remoteSchema; else e.remoteSchema = want;
  saveLibrary(lib);
}
export const SCHEMA_BLOCK_TEXT = 'Drive: app out of date — reload';

export function loadBoardContent(id) {
  let b, raw = null;
  try {
    raw = localStorage.getItem(boardKey(id));
    b = raw ? normalizeBoard(JSON.parse(raw)) : blankBoard();
  } catch (e) {
    console.warn('Could not parse saved board, starting fresh.', e);
    b = blankBoard();
    if (raw != null) quarantineUnreadable(id, raw);
  }
  // Viewport comes from the local per-device key; fall back to any value
  // embedded in legacy content (migrated out on the next save).
  b.viewport = loadViewport(id, b.viewport);
  return b;
}
// An unreadable board used to open blank and be overwritten by the first
// edit, silently destroying bytes a person could still have recovered. Keep
// them under a recovery key first; if even that won't fit, refuse to write
// the board at all until reload. Either way, say so on screen.
export const corruptKey = (id) => 'whiteboard:corrupt:' + id;
export const unreadableBoards = new Set();       // ids whose original couldn't be kept: never write them
const unreadableNoticed = new Set();
function quarantineUnreadable(id, raw) {
  let kept = false;
  try { kept = localStorage.getItem(corruptKey(id)) === raw || writeKey(corruptKey(id), raw); } catch (e) { /* kept stays false */ }
  if (!kept) unreadableBoards.add(id);
  // A Drive board's real content is still on Drive. With its watermarks in
  // place the blank board reads as a LOCAL edit and the next sync pushes it
  // over Drive; cleared, the next sync sees "Drive is newer" and pulls.
  const lib = loadLibrary();
  const e = lib.find((x) => x.id === id);
  if (e && e.mode === 'drive' && (e.syncedLocalVersion != null || e.driveVersion != null)) {
    delete e.syncedLocalVersion; delete e.driveVersion;
    saveLibrary(lib);
  }
  if (unreadableNoticed.has(id)) return;
  unreadableNoticed.add(id);
  const onDrive = e && e.mode === 'drive';
  showStorageNotice('This board’s saved data couldn’t be read, so it opened empty. ' +
    (kept ? 'The original was kept. ' : 'Storage is too full to keep a copy, so changes here won’t be saved. ' +
      'Download it, free up space (export or delete a board), then reload. ') +
    (onDrive ? 'It will be restored from Drive. ' : ''),
    { label: 'Download it', run: () => downloadText(raw, 'unreadable-board-' + id + '.txt') });
}
function downloadText(text, name) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
}
const viewportKey = (id) => 'whiteboard:viewport:' + id;
// The whole per-device view record for a board — pan/zoom AND the dock chrome
// hanging off it. One reader, because everything that writes this key writes
// it whole: a partial write is how the dock arrangement gets lost.
function readViewportKey(id) {
  try {
    const raw = localStorage.getItem(viewportKey(id));
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
}
function loadViewport(id, fallback) {
  const v = readViewportKey(id);
  if (v) return { x: +v.x || 0, y: +v.y || 0, zoom: +v.zoom || 1 };
  return fallback || { x: 0, y: 0, zoom: 1 };
}
// Deleting a board takes its per-device view record with it: pan/zoom and the
// dock arrangement are keyed by board id, and nothing ever reads them again
// (ids are random, never reused), so leaving them behind is dead weight
// against the same localStorage ceiling checkStoragePressure warns about.
export function clearViewport(id) { try { localStorage.removeItem(viewportKey(id)); } catch (e) { /* ignore */ } }
function saveViewport(id) {
  const v = state.board.viewport;
  const payload = { x: v.x, y: v.y, zoom: v.zoom };
  // dock CHROME (which tab is active, minimized, panel width, each tab's own
  // pan/zoom) is a per-device view preference — it rides the same local key
  // and never touches board content. Which nodes are docked, and what they
  // contain, is real content now (see each owner record's `dockMembers`).
  if (state.dock) {
    payload.dock = { width: state.dock.width, minimized: state.dock.minimized, active: state.dock.active,
      tabs: state.dock.tabs.map((t) => ({ nodeId: t.nodeId,
        x: t.viewport.x, y: t.viewport.y, zoom: t.viewport.zoom })) };
  } else {
    // No live dock is not the same as no arrangement. `dock` is null whenever
    // the CONTENT currently says nothing is docked — including while a stale
    // local snapshot lags a Drive pull that is about to hand the frames back,
    // and between an undo and its redo. This key is the only copy of the
    // arrangement `deriveDockTabs` prefers on the way back, and a pan rewrites
    // the whole key, so dropping the chrome here means an ordinary pan during
    // that window destroys the panel's width, active tab and per-tab pan/zoom
    // before the recovery can use them. Carry it forward verbatim (same shape
    // loadDockChrome reads) and let deriveDockTabs decide what still qualifies
    // — it keeps only tabs whose owner still carries `dockMembers`, so a
    // genuinely undocked node's entry is inert.
    const prev = readViewportKey(id);
    if (prev && prev.dock) payload.dock = prev.dock;
  }
  writeKey(viewportKey(id), JSON.stringify(payload));
}
// Per-device dock CHROME only — width/minimized/active tab, and each tab's
// own pan/zoom. Does NOT decide which nodes are docked; that comes from
// content (deriveDockTabs). Shaped as { width, minimized, active, tabs:
// [{nodeId, viewport}] } so deriveDockTabs can treat it like a previous dock.
// `frameId` is the same field under the name it had while only frames could
// own a tab: it is READ here forever, because this key is the only copy of an
// arrangement and dropping it would silently reset every existing user's
// panel width, active tab and per-tab pan/zoom on the upgrade that renamed it.
export function loadDockChrome(id) {
  try {
    const v = readViewportKey(id);
    const d = v && v.dock;
    if (!d) return null;
    const owner = (t) => t && (t.nodeId || t.frameId);
    // accept the single-frame shape from before tabs existed
    const rawTabs = d.tabs || (owner(d) ? [{ nodeId: owner(d), x: d.x, y: d.y, zoom: d.zoom }] : []);
    const tabs = rawTabs.filter(owner)
      .map((t) => ({ nodeId: owner(t), viewport: { x: +t.x || 0, y: +t.y || 0, zoom: +t.zoom || 1 } }));
    if (!tabs.length) return null;
    return { width: +d.width || 420, minimized: !!d.minimized, active: d.active, tabs };
  } catch (e) { /* ignore */ }
  return null;
}
// Build/refresh dock from whichever nodes currently carry `dockMembers`
// (real, synced content) — a node with no docked ancestry in the data just
// doesn't get a tab, regardless of any stale per-device chrome.
// prevDock supplies chrome continuity (existing tab order/viewport/width/
// minimized/active); brand-new tabs get a fresh default viewport.
// The `isDockable` gate is the allowlist, applied HERE rather than at the
// entry points: a kind that leaves the set stops owning a tab and renders
// back on the canvas at its untouched x/y, which is also what an older
// deployed client does with an owner kind it has never heard of. Unlike
// `healPins`, the stale field is left in the data on purpose — `dockMembers`
// is the whole record of "this is docked", so stripping it here would undock
// the node on every other device that does understand the kind.
export function deriveDockTabs(prevDock) {
  const remaining = new Set([...Object.keys(state.board.cards), ...Object.keys(state.board.iframes)]
    .filter((id) => Array.isArray(getNode(id).data.dockMembers) && isDockable(id)));
  if (!remaining.size) return null;
  // Content says something IS docked but we hold no dock in memory: this is
  // the stale-snapshot race (a pull delivering frames this device hadn't seen)
  // or an undo/redo crossing a dock. The user's arrangement isn't gone, it's
  // just on disk — read it rather than defaulting, or a recovered dock comes
  // back at zoom 1 in the wrong tab. Cheap: only reachable when a dock exists
  // in content, and idempotent for the boot callers that pass it in already.
  if (!prevDock) prevDock = loadDockChrome(state.currentBoardId);
  const tabs = [];
  if (prevDock) for (const t of prevDock.tabs) {
    if (remaining.has(t.nodeId)) { tabs.push(t); remaining.delete(t.nodeId); }
  }
  for (const nodeId of remaining) tabs.push({ nodeId, viewport: { x: 0, y: 0, zoom: 1 } });
  const width = prevDock ? prevDock.width : Math.min(innerWidth * 0.6, 420);
  const minimized = prevDock ? prevDock.minimized : false;
  const active = tabs.some((t) => t.nodeId === (prevDock && prevDock.active)) ? prevDock.active : tabs[0].nodeId;
  return { width, minimized, active, tabs };
}
// One-time migration: docked-frame membership used to live only in the
// per-device chrome key; it's now real, synced content. Adopt this device's
// local copy for any frame that no other device has migrated yet (once any
// device's copy lands in `dockMembers`, this is a no-op for that frame).
// Reads `frameId`/`members` and nothing else: that chrome predates both the
// rename to `nodeId` and non-frame tab owners, so a frame is all it can hold.
export function migrateLegacyDockMembers(id) {
  try {
    const v = readViewportKey(id);
    const d = v && v.dock;
    const rawTabs = d && (d.tabs || (d.frameId ? [d] : []));
    if (!rawTabs) return false;
    let migrated = false;
    for (const t of rawTabs) {
      const c = t && t.frameId && state.board.cards[t.frameId];
      if (c && c.kind === 'frame' && !Array.isArray(c.dockMembers) && Array.isArray(t.members)) {
        c.dockMembers = t.members.filter((m) => typeof m === 'string');
        migrated = true;
      }
    }
    return migrated;
  } catch (e) { return false; }
}
let vpTimer = null;
export function scheduleViewportSave() {
  clearTimeout(vpTimer);
  vpTimer = setTimeout(() => { vpTimer = null; saveViewport(state.currentBoardId); }, 400);
}
export function flushViewport() {
  if (vpTimer) { clearTimeout(vpTimer); vpTimer = null; }
  saveViewport(state.currentBoardId);
}

// Returns false when the write failed — a full localStorage quota is the
// realistic cause (pasted images are the only content big enough to fill it).
// Callers on the editing path MUST surface that: swallowing it here reported
// "saved" for a board that no longer existed on disk, so a reload silently
// rolled back to the last write that fit. Incidental callers (migration,
// Drive's local cache) ignore the result — for them a lost write is
// re-derivable, not the user's only copy.
// The content of the OPEN board as this tab last knew the disk to hold —
// refreshed wherever we write it and wherever we load it. It is the merge base
// against another tab: "the last state the two of us agreed on" is exactly
// what a three-way merge needs, and its absence is the only reason a purely
// local divergence ever looked unmergeable. See `mergeFromOtherTab`.
// (held in state.diskState — see src/state.js)
// `pre` lets a caller that already serialized the content hand it in, so the
// cross-tab path can record the exact bytes it wrote without stringifying the
// whole board a second time.
// A board another tab saved in a newer schema than this build reads. This
// tab must stop writing it (its next save would overwrite the newer copy with
// our misreading) and stop syncing it, until a reload loads the newer build.
// (held in state.staleSchemaBoard — see src/state.js)
export function saveBoardContent(id, b, pre) {
  if (id === state.staleSchemaBoard || unreadableBoards.has(id)) return false;
  const raw = pre != null ? pre : JSON.stringify(contentForStore(b));
  const ok = writeKey(boardKey(id), raw);
  if (ok && id === state.currentBoardId) state.diskState = raw;
  return ok;
}

// Build/repair the library: migrate the legacy single-board key, then
// guarantee at least one board exists. Returns the library.
export function ensureLibrary() {
  let lib = loadLibrary();
  const legacy = localStorage.getItem(STORAGE_KEY);   // pre-library single board
  if (legacy !== null) {
    const id = newBoardId();
    const migrated = normalizeBoard(safeParse(legacy));
    // Move, don't copy: free the old key first so the new one reuses its
    // space. These boards kept images inline, so they're the ones near the
    // quota, and a copy needing room for two failed — after which the old
    // code deleted the original anyway. If the write still fails, put the
    // original back (it fits: we just freed exactly that much) and retry
    // the upgrade next boot.
    localStorage.removeItem(STORAGE_KEY);
    if (saveBoardContent(id, migrated)) {
      // viewport is now a separate local key; preserve the legacy board's view
      writeKey(viewportKey(id), JSON.stringify(migrated.viewport));
      lib.unshift({ id, name: 'My board', mode: 'device', updatedAt: Date.now() });
      writeKey(CURRENT_KEY, id);   // open the just-migrated board
      saveLibrary(lib);
    } else {
      try { localStorage.setItem(STORAGE_KEY, legacy); }
      catch (e) { console.error('Could not restore the pre-library board', e); }
      // Say so: the board on screen is a blank one, and the generic
      // out-of-storage notice reads as if the old board were gone.
      showStorageNotice('Your earlier board is still saved on this device, but there wasn’t room to ' +
        'upgrade it. Free up space (export or delete a board), then reload.',
        { label: 'Download it', run: () => downloadText(legacy, 'earlier-board.json') });
    }
  }
  if (adoptOrphanBoards(lib)) saveLibrary(lib);
  if (!lib.length) {
    const id = newBoardId();
    saveBoardContent(id, blankBoard());
    lib = [{ id, name: 'Untitled board', mode: 'device', updatedAt: Date.now() }];
    saveLibrary(lib);
  }
  return lib;
}
// Board content on disk that the library doesn't list. The library is an
// index, so losing an entry (a quota-failed saveLibrary, a tab killed between
// the content write and the index write) doesn't lose the BOARD — it makes it
// unreachable, which looks identical to the user and is worse, because the
// bytes still occupy the space that caused the failure. Re-adopt them.
//
// This can't resurrect a deliberate delete: `removeBoard` removes the content
// key too, so a deleted board leaves nothing here to find. A delete
// interrupted between those two writes IS re-adopted, which is the right
// answer — that delete didn't happen.
function adoptOrphanBoards(lib) {
  const known = new Set(lib.map((b) => b.id));
  const prefix = boardKey('');
  const found = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      // exact prefix only — `whiteboard:base:`/`whiteboard:viewport:` are
      // per-board keys too, and adopting one of those as a board is nonsense
      if (k && k.startsWith(prefix) && !known.has(k.slice(prefix.length))) found.push(k.slice(prefix.length));
    }
  } catch (e) { return false; }   // storage unreadable: nothing to recover from
  for (const id of found) {
    lib.push({ id, name: 'Recovered board', mode: 'device', updatedAt: Date.now() });
    console.warn('Adopted a board missing from the library', id);
  }
  return found.length > 0;
}

export function pickInitialBoardId(lib) {
  const m = location.hash.match(/[#&]board=([^&]+)/);
  const fromHash = m ? safeDecode(m[1]) : null;
  if (fromHash && lib.some((b) => b.id === fromHash)) return fromHash;
  const cur = localStorage.getItem(CURRENT_KEY);
  if (cur && lib.some((b) => b.id === cur)) return cur;
  return lib[0].id;
}
