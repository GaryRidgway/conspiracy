// ════════════════════════════════════════════════════════
//  IMAGE ASSETS — a pasted image's bytes live in IndexedDB as a Blob, NOT
//  as a data URI inside the board JSON. A card body holds
//  `<img data-asset="ID">` with no src at all; hydrateAssets() fills in an
//  object URL at render time and sanitizeHtml() strips it again on the way
//  back to storage.
//
//  Why the bytes moved out: base64 costs ~1.33 bytes per image byte against
//  a ~5 MB localStorage quota, and a Drive board paid that twice — once for
//  the local content cache, once for the merge base. Three big screenshots
//  could exhaust a board's entire storage, and the failure surfaced as a
//  bare "Save failed" at paste time.
//
//  Asset ids are RANDOM, not content hashes. Hashing would dedup identical
//  pastes, but it needs crypto.subtle — absent on a plain-http LAN origin —
//  and the only property the three-way merge depends on is that an id's
//  bytes never change, which random ids give for free. (The one place dedup
//  actually paid was one image repeated across many cards in a legacy
//  board; extractInlineImages handles that with a per-pass map.)
//
//  Every failure here degrades to "no asset". IndexedDB is unavailable in
//  private-mode Firefox and can be blocked outright in Chrome, and an image
//  that won't load must never take the board down with it.
// ════════════════════════════════════════════════════════
import './persistence.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { valueEqual } from '../model/merge.js';
import { inertHtml } from '../model/sanitize.js';
import { nodeEls } from '../nodes/registry.js';
import { state } from '../state.js';
import { renderAll } from '../view/hydration.js';
import { saveBoardContent, touchLibrary } from './library.js';
import { contentSnapshot } from './undo.js';

export const ASSETS = (() => {
  const DB_NAME = 'whiteboard';
  const DB_VERSION = 1;
  const STORE = 'assets';
  const newAssetId = () => 'a_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

  let dbPromise = null;
  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!window.indexedDB) { reject(new Error('no indexedDB')); return; }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('indexedDB open failed'));
    });
    // Don't cache a rejection: a blocked-then-allowed store (or a first call
    // that raced a version change) should get another chance.
    dbPromise.catch(() => { dbPromise = null; });
    return dbPromise;
  }

  // Every op here is a single request, but the promise settles on the
  // TRANSACTION, not the request: a quota failure aborts the transaction
  // after the request has already reported success, and a swallowed quota
  // error is exactly how you end up reporting "saved" for an image that
  // isn't there.
  function run(mode, fn) {
    return open().then((db) => new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const req = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(req.result);
      t.onerror = () => reject(t.error || new Error('asset write failed'));
      t.onabort = () => reject(t.error || new Error('asset write aborted'));
    }));
  }

  // Object URLs are per-document, so they're cached here rather than stored.
  // They are never revoked: a card body re-renders on every pull, merge and
  // undo, and a revoked URL renders as a broken image. The ceiling is one URL
  // per distinct image per page life — the same bytes the images cost anyway.
  const urls = new Map();          // id → object URL, or null for "not here"
  const inflight = new Map();

  function cache(id, blob) {
    const u = blob ? URL.createObjectURL(blob) : null;
    urls.set(id, u);
    return u;
  }
  // Resolves to an object URL, or null when this device doesn't have the
  // bytes. The null is cached too, so a missing asset doesn't re-query
  // IndexedDB on every render — store() clears it when the bytes arrive.
  function url(id) {
    if (urls.has(id)) return Promise.resolve(urls.get(id));
    if (inflight.has(id)) return inflight.get(id);
    const p = run('readonly', (s) => s.get(id))
      .then((rec) => cache(id, rec && rec.blob))
      // An ERROR isn't "not here" (IndexedDB can be briefly blocked by a
      // version change in another tab): answer null now, cache nothing, so
      // the next render asks again — the same reason open() never caches a
      // failed open.
      .catch(() => null)
      .finally(() => inflight.delete(id));
    inflight.set(id, p);
    return p;
  }

  // Store bytes under a KNOWN id — the Drive download path, where the id came
  // from the folder listing and must be preserved.
  async function store(id, blob, w, h) {
    const rec = { id, blob, type: blob.type || 'image/png', w: w || 0, h: h || 0, added: Date.now() };
    await run('readwrite', (s) => s.put(rec));
    cache(id, blob);
    return rec;
  }
  // Store new bytes; returns the record, whose id is the reference a card
  // body will hold. w/h ride along so a body can reserve the right box before
  // the blob resolves — and so a MISSING asset still renders at its real size
  // instead of collapsing the layout around it.
  const put = (blob, w, h) => store(newAssetId(), blob, w, h);

  const get = (id) => run('readonly', (s) => s.get(id)).catch(() => null);
  const remove = (id) => run('readwrite', (s) => s.delete(id)).then(() => { urls.delete(id); });
  const ids = () => run('readonly', (s) => s.getAllKeys()).catch(() => []);
  // Total stored bytes — the honest denominator for the storage meter.
  const usage = () => run('readonly', (s) => s.getAll())
    .then((recs) => recs.reduce((n, r) => n + ((r.blob && r.blob.size) || 0), 0))
    .catch(() => 0);

  // Ask the browser not to evict us. Chrome auto-grants on engagement,
  // Firefox prompts. It's a REQUEST, not a guarantee — which is precisely
  // why a large image library still wants the Drive copy.
  const persist = () => (navigator.storage && navigator.storage.persist
    ? navigator.storage.persist().catch(() => false)
    : Promise.resolve(false));

  return { put, store, get, remove, ids, url, usage, persist };
})();

// ── Asset ↔ data-URI bridges. Data URIs still exist at two boundaries: a
// board written before the asset store, and a JSON export (which has to be
// self-contained). Both directions live here; the sanitizer keeps accepting
// the inline form so a board that fails to migrate still renders. ──

// Decoded by hand rather than through fetch(), so nothing on the image path
// ever issues a request — however local that request would have been.
function dataUriToBlob(uri) {
  const m = /^data:([^;,]+)(;base64)?,([\s\S]*)$/.exec(uri || '');
  if (!m) return null;
  try {
    const raw = m[2] ? atob(m[3]) : decodeURIComponent(m[3]);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return new Blob([bytes], { type: m[1] });
  } catch (e) { return null; }
}
const imageSize = (src) => new Promise((res) => {
  const i = new Image();
  i.onload = () => res({ w: i.naturalWidth, h: i.naturalHeight });
  i.onerror = () => res({ w: 0, h: 0 });
  i.src = src;
});
async function dataUriToAsset(uri) {
  const blob = dataUriToBlob(uri);
  if (!blob) throw new Error('bad data URI');
  const { w, h } = await imageSize(uri);
  return ASSETS.put(blob, w, h);
}

// Hoist inline data URIs out of a board's card bodies and image nodes into the
// asset store, rewriting each to a reference. Mutates `content`; returns how
// many moved. Callers: the boot migration, and JSON import.
//
// The per-URI map is what makes a legacy board cheap to migrate: duplicating
// a card duplicated its whole base64 payload, so those copies collapse to one
// asset here instead of one per occurrence.
export async function extractInlineImages(content) {
  let moved = 0;
  const byUri = new Map();
  for (const card of Object.values((content && content.cards) || {})) {
    // An exported image node carries its bytes inline as `assetData`.
    if (card.kind === 'image' && card.assetData) {
      // Re-importing on the device that exported it: the bytes are already
      // here under the id the record still names, so don't store a copy.
      const have = card.asset ? await ASSETS.get(card.asset) : null;
      if (have) { delete card.assetData; moved++; continue; }
      if (!byUri.has(card.assetData)) {
        byUri.set(card.assetData, await dataUriToAsset(card.assetData).catch(() => null));
      }
      const rec = byUri.get(card.assetData);
      // Couldn't store it: leave the data URI alone, same as a card body's.
      // A node whose `asset` still dangles renders as a sized placeholder.
      if (!rec) continue;
      card.asset = rec.id;
      delete card.assetData;
      moved++;
      continue;
    }
    if (!card.body || !/<img/i.test(card.body)) continue;
    const tmp = inertHtml(card.body);   // unsanitized here — must not load or run
    const imgs = [...tmp.querySelectorAll('img[src^="data:image/"]')];
    if (!imgs.length) continue;
    for (const img of imgs) {
      const uri = img.getAttribute('src');
      if (!byUri.has(uri)) byUri.set(uri, await dataUriToAsset(uri).catch(() => null));
      const rec = byUri.get(uri);
      // Couldn't store it — no IndexedDB, or already full. Leave the data URI
      // exactly where it is: a board that renders beats a board that's tidy,
      // and the sanitizer still accepts the inline form.
      if (!rec) continue;
      img.setAttribute('data-asset', rec.id);
      img.removeAttribute('src');
      if (rec.w) img.setAttribute('width', String(rec.w));
      if (rec.h) img.setAttribute('height', String(rec.h));
      moved++;
    }
    card.body = tmp.innerHTML;
  }
  return moved;
}

// Asset ids referenced by a chunk of serialized board content. Matched against
// the raw text rather than parsed records: a substring scan costs nothing next
// to parsing every board on disk. Both spellings of a reference have to match
// or the boot GC reaps live images — an image node's own `asset` field, and
// `data-asset` on an `<img>` inside a card body, where the quotes arrive
// escaped because the body is itself a JSON string value.
// (`matchAll` clones the regex, so the shared global is safe.)
const ASSET_REF_RE = /(?:data-asset=|"asset":\s*)\\?"(a_[a-z0-9]{4,64})/g;
export function assetIdsIn(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(ASSET_REF_RE)) out.add(m[1]);
  return out;
}

// Every asset id any stored board still refers to. Merge bases count: a base
// is what lets a three-way merge resurrect a deleted card, so reaping its
// image would turn "merged" into "merged, but the picture is gone".
function referencedAssetIds() {
  const out = new Set();
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    // recovery copies count: reaping their images would make recovery pointless
    if (!k || !(k.startsWith('whiteboard:board:') || k.startsWith('whiteboard:base:') ||
                k.startsWith('whiteboard:corrupt:'))) continue;
    for (const id of assetIdsIn(localStorage.getItem(k))) out.add(id);
  }
  return out;
}

// Reap asset bytes nothing references. Runs ONLY at boot: undo history also
// references assets the live board has dropped, and the undo stacks are empty
// by definition before the first edit.
const ASSET_GC_GRACE_MS = 60 * 60 * 1000;   // never reap an asset a paste hasn't committed yet
// Move a board's inline images into the asset store. Runs AFTER the board is
// on screen — the data URIs render perfectly well meanwhile — so a board
// carrying fifty screenshots doesn't hold up first paint.
//
// Deliberately NOT a commit(): this is a storage-format change, not an edit,
// and an undo step for it would put the base64 straight back. Same shape as
// migrateLegacyDockMembers instead — bump the version so Drive picks up the
// new form, write it, re-baseline undo.
export async function migrateInlineImages(id, content) {
  // Work on a copy. This runs after first paint and awaits per image, so the
  // user can edit a card meanwhile; writing back text read before the awaits
  // overwrote that edit. Each card is applied only if it's still exactly what
  // we started from — an edited one keeps its data URIs and retries next open.
  const before = JSON.parse(JSON.stringify((content && content.cards) || {}));
  const work = { cards: JSON.parse(JSON.stringify(before)) };
  const moved = await extractInlineImages(work).catch(() => 0);
  if (!moved) return;
  // Board switched while we were decoding: that content object is orphaned
  // (a switch back re-reads localStorage), so drop it. The next open retries,
  // and the assets already written get reaped as unreferenced.
  if (id !== state.currentBoardId || content !== state.board) return;
  const ae = document.activeElement;
  let applied = 0;
  for (const [cid, next] of Object.entries(work.cards)) {
    const was = before[cid], live = state.board.cards[cid];
    if (!live || valueEqual(next, was) || !valueEqual(live, was)) continue;
    // focused but not yet edited: renderCard won't touch a focused field, so
    // the next keystroke would save the data URIs straight back — skip it
    const el = nodeEls.get(cid);
    if (el && ae && el.contains(ae)) continue;
    state.board.cards[cid] = next;
    applied++;
  }
  if (!applied) return;
  state.board.version++;
  saveBoardContent(id, state.board);
  state.lastContent = contentSnapshot();   // a migration is not an undoable edit
  touchLibrary(id);
  renderAll();
}

// "Nothing references it" is judged from SAVED boards, but another open tab
// can still hold an image in its undo history or copy clipboard — delete a
// card there, boot here, and its Undo came back with the bytes gone. So the
// GC stands down whenever another tab answers; a later lone boot reaps.
// A tab the browser has frozen can't answer: that rare case stays exposed.
const tabChannel = 'BroadcastChannel' in window ? new BroadcastChannel('whiteboard:tabs') : null;
if (tabChannel) tabChannel.addEventListener('message', (e) => { if (e.data === 'ping') tabChannel.postMessage('pong'); });
function anotherTabAlive(ms = 500) {
  if (!tabChannel) return Promise.resolve(false);
  return new Promise((res) => {
    const done = (v) => { clearTimeout(t); tabChannel.removeEventListener('message', on); res(v); };
    const on = (e) => { if (e.data === 'pong') done(true); };
    const t = setTimeout(done, ms, false);
    tabChannel.addEventListener('message', on);
    tabChannel.postMessage('ping');   // a channel never hears its own posts
  });
}
export async function collectUnusedAssets() {
  if (await anotherTabAlive()) return;
  const referenced = referencedAssetIds();
  const now = Date.now();
  for (const id of await ASSETS.ids()) {
    if (referenced.has(id)) continue;
    const rec = await ASSETS.get(id);
    if (rec && rec.added && now - rec.added < ASSET_GC_GRACE_MS) continue;
    await ASSETS.remove(id).catch(() => { /* it stays; next boot tries again */ });
  }
}
