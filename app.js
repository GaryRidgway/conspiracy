(() => {
  'use strict';

  // Some privacy modes and policies make merely touching localStorage throw.
  // Boot reads it in a dozen unguarded places, so probe once and explain,
  // rather than die on the first read and leave a blank page.
  try { window.localStorage.getItem('whiteboard:library'); }
  catch (e) {
    const msg = document.createElement('div');
    msg.id = 'storage-blocked';
    msg.setAttribute('role', 'alert');
    msg.textContent = 'This browser is blocking storage for this site, so the whiteboard ' +
      'can’t open. Allow site data (cookies) for this page, then reload.';
    document.body.replaceChildren(msg);
    return;
  }

  // ════════════════════════════════════════════════════════
  //  DATA MODEL
  //  One board document. Keyed MAPS for every collection;
  //  positions in world coordinates. Synced to Drive as JSON.
  // ════════════════════════════════════════════════════════
  const STORAGE_KEY = 'whiteboard';
  const SCHEMA_VERSION = 1;
  const MIN_ZOOM = 0.1;   // 10% overview
  const MAX_ZOOM = 4;     // 400% detail (past this, DOM text blurs)
  const ZOOM_SPEED = 0.0035; // wheel/pinch → zoom sensitivity (higher = faster)
  // Every iframe lays its page out at this logical width (a desktop layout),
  // then we CSS-scale that render down to fit the node's box. Zoomed out it's
  // a crisp thumbnail; zoomed in it sharpens to a normal desktop view instead
  // of a magnified narrow/mobile layout.
  const IFRAME_LOGICAL_WIDTH = 1440;
  // Lazy-load iframes in tiers: frames the user can SEE load immediately;
  // frames within a prefetch ring around the viewport load one at a time in
  // idle moments (nearest first); everything else stays a placeholder.
  // Heavy embeds (e.g. Google Docs) far off-screen or shrunk to a dot never
  // cost anything until approached or clicked.
  const FRAME_MIN_LOAD_PX = 120;      // skip loading if narrower than this on screen
  const FRAME_PREFETCH_MARGIN = 1;    // idle-prefetch ring: within one viewport of every edge

  function blankBoard() {
    return {
      schema: SCHEMA_VERSION,
      version: 0,                       // bumped on every commit — the sync watermark
      viewport: { x: 0, y: 0, zoom: 1 },// world-space offset + scale
      cards: {},                        // { id: { x, y, title, body } }
      iframes: {},                      // { id: { x, y, w, h, src } }
      connections: {}                   // { id: { from, to } } — from/to are any node id
    };
  }

  // The document's own top-level names. Anything else up there is a field this
  // build has never heard of — mergeBoards carries it through rather than
  // rebuilding the document without it, and `schema` is how a future build says
  // the fields we DO know have changed meaning. See "Forward compatibility".
  const BOARD_COLLECTIONS = ['cards', 'iframes', 'connections'];
  const BOARD_FIELDS = new Set(['schema', 'version', 'viewport', ...BOARD_COLLECTIONS]);
  // A board written by a NEWER deploy. Additive change is safe on its own (the
  // unknown fields ride through untouched), but a schema bump is the signal that
  // a field we already read now means something else — and no amount of
  // preservation survives being misread. Builds that see this stop touching the
  // board instead of syncing a wrong interpretation of it back over the original.
  const schemaTooNew = (content) => Number(content && content.schema) > SCHEMA_VERSION;

  let board = blankBoard();   // the open board's content (set at boot)
  let currentBoardId = null;

  // ════════════════════════════════════════════════════════
  //  THREE-WAY MERGE — reconcile a Drive board without clobbering
  //  changes the other side made. Given the common ancestor (the
  //  last-synced "base"), we know what each side actually edited, so
  //  non-overlapping edits both survive; only the SAME field of the
  //  SAME node edited on both sides is a true conflict (local wins).
  // ════════════════════════════════════════════════════════
  // Records are MOSTLY primitives, but some fields nest one object deep
  // (a button's action: { type, target }), and the three sides come from
  // different JSON parses — so equality must be by VALUE, recursively.
  // Strict === here would flag every button as "edited on both sides".
  function valueEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    const ka = Object.keys(a), kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => valueEqual(a[k], b[k]));
  }
  // Merge one record (node/connection) edited on both sides, field by field.
  // Returns [mergedRecord, hadFieldConflict].
  function mergeRecord(base, local, remote) {
    base = base || {};
    const merged = Object.create(null);   // a "__proto__" field must stay a field (see mergeCollection)
    let conflict = false;
    const keys = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]);
    for (const k of keys) {
      const bv = base[k], lv = local[k], rv = remote[k];
      const lChanged = !valueEqual(lv, bv), rChanged = !valueEqual(rv, bv);
      let v;
      if (lChanged && rChanged && !valueEqual(lv, rv)) { v = lv; conflict = true; }  // true tie → local wins
      else if (lChanged) v = lv;
      else if (rChanged) v = rv;
      else v = lv !== undefined ? lv : rv;
      // a side deleting a field yields undefined — leave the key out entirely
      // (a present-but-undefined key would break value equality on later merges)
      if (v !== undefined) merged[k] = v;
    }
    return [merged, conflict];
  }
  // Docked buttons store x/y DERIVED from their root (ARCHITECTURE.md → Docked
  // buttons). True when `kept` differs from `base` only in those fields.
  const DOCKED_DERIVED = ['x', 'y'];
  function onlyDerivedChanged(base, kept) {
    if (!base || !kept || !base.attachedTo || !kept.attachedTo) return false;
    const strip = (r) => { const o = { ...r }; for (const k of DOCKED_DERIVED) delete o[k]; return o; };
    return valueEqual(strip(base), strip(kept));
  }
  // Merge one keyed collection (cards | iframes | connections).
  // Each conflict carries `alt` — the record as it would read with the OTHER
  // side winning (undefined = the alternative is the delete) — so the merge
  // review panel can flip a record after the fact instead of the losing
  // version being discarded here. keptSide names whose edit survived.
  function mergeCollection(base, local, remote) {
    // Null prototype: JSON.parse gives a record keyed "__proto__" an own key,
    // but ASSIGNING that key on a plain {} sets the prototype instead — the
    // record vanished from the merge and `out` inherited its fields. Board
    // content is untrusted input (imports, shared boards).
    const out = Object.create(null);
    const conflicts = [];
    const ids = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]);
    for (const id of ids) {
      const b = base[id], l = local[id], r = remote[id];
      const lChanged = !valueEqual(b, l);   // includes add (b undefined) and delete (l undefined)
      const rChanged = !valueEqual(b, r);
      if (!lChanged && !rChanged) { if (l !== undefined) out[id] = l; continue; }   // untouched
      if (lChanged && !rChanged)  { if (l !== undefined) out[id] = l; continue; }   // only this side (edit/add/delete)
      if (!lChanged && rChanged)  { if (r !== undefined) out[id] = r; continue; }   // only the other side
      // both sides changed this id:
      if (l === undefined && r === undefined) continue;                 // both deleted → gone
      if (l === undefined || r === undefined) {                         // delete vs edit → keep the edit
        // …unless the "edit" is only a docked button's derived x/y, which
        // layoutAttachments rewrites whenever its root moves or grows. That's
        // nobody's edit, and keeping it resurrected the deleted button behind a
        // conflict notice the user never caused.
        if (onlyDerivedChanged(b, l || r)) continue;
        out[id] = l || r;
        conflicts.push({ id, alt: undefined, keptSide: l === undefined ? 'remote' : 'local' });
        continue;
      }
      const [merged, hadConflict] = mergeRecord(b, l, r);
      out[id] = merged;
      // swapping the sides makes mergeRecord resolve every tie the other way
      if (hadConflict) conflicts.push({ id, alt: mergeRecord(b, r, l)[0], keptSide: 'local' });
    }
    return { out, conflicts };
  }
  // Three-way merge of whole boards. Keeps THIS device's viewport, bumps
  // version. Returns { merged, conflicts }.
  function mergeBoards(base, local, remote) {
    base = base || blankBoard();
    const conflictItems = [];
    const merged = {
      // the NEWER side's: labelling newer content with the older schema hides
      // it from every schemaTooNew guard, and an old build then syncs its misreading
      schema: Math.max(Number(local.schema) || 0, Number(remote.schema) || 0) || SCHEMA_VERSION,
      version: Math.max(local.version || 0, remote.version || 0) + 1,
      viewport: local.viewport || remote.viewport || { x: 0, y: 0, zoom: 1 },
    };
    for (const coll of BOARD_COLLECTIONS) {
      const res = mergeCollection(base[coll] || {}, local[coll] || {}, remote[coll] || {});
      merged[coll] = res.out;
      for (const c of res.conflicts) conflictItems.push({ coll, id: c.id, alt: c.alt, keptSide: c.keptSide });
    }
    // Everything ELSE at the top level came from a build that knows something we
    // don't — Pages ships continuously, so "the other device is a version ahead"
    // is the normal case, not the exotic one. Rebuilding the document from the
    // fixed list above would silently delete that work, and the victim is always
    // whoever upgraded FIRST. Carry it through instead, at whole-value
    // granularity (local wins a true tie): we can't merge inside a shape we
    // can't read, and coarse is recoverable where a drop is not. The build that
    // understands the field merges it properly; this path only has to not
    // destroy it. mergeRecord is exactly the field-wise three-way we want, so
    // hand it the unknown keys and nothing else.
    const unknownOf = (b) => {
      const o = Object.create(null);
      for (const k of Object.keys(b || {})) if (!BOARD_FIELDS.has(k)) o[k] = b[k];
      return o;
    };
    Object.assign(merged, mergeRecord(unknownOf(base), unknownOf(local), unknownOf(remote))[0]);
    const normalized = normalizeBoard(merged);
    // label each conflicted item from the merged content, for the notice — the
    // same name the rest of the app uses (most cards have no title, and a notice
    // naming "Untitled card" twice says nothing about which cards they were)
    for (const it of conflictItems) {
      const n = normalized[it.coll][it.id];
      it.label = it.coll === 'connections' ? 'a connection'
        : !n ? (it.coll === 'iframes' ? 'Embed' : 'Untitled card')
        : recordTitle(it.coll === 'iframes' ? 'iframe' : 'card', n);
    }
    return { merged: normalized, conflicts: conflictItems.length, conflictItems };
  }
  // Test hook (pure function; no side effects) so the merge logic can be
  // exercised without the live Drive/OAuth flow.
  window.__wb_mergeBoards = mergeBoards;

  // ════════════════════════════════════════════════════════
  //  PERSISTENCE — a local library of boards (device-backed for
  //  now; Drive boards slot in later). Each board's content lives
  //  under its own key; the library lists them.
  // ════════════════════════════════════════════════════════
  const LIB_KEY = 'whiteboard:library';
  const CURRENT_KEY = 'whiteboard:current';
  const boardKey = (id) => 'whiteboard:board:' + id;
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
  function writeKey(key, value) {
    try { localStorage.setItem(key, value); return true; }
    catch (e) {
      console.error('Storage write failed', key, e);
      setSaveState('error');
      // A write that actually failed outranks the predictive pressure check —
      // it's evidence, not a forecast. Say it once, and latch the prediction
      // quiet afterwards rather than letting an earlier forecast mute this.
      if (!writeFailed) {
        writeFailed = true;
        storageWarned = true;
        showStorageNotice('This browser is out of storage, so that change could not be saved. ' +
          'Export a board you don’t need here, or delete one, then try again.');
      }
      return false;
    }
  }
  // Merge base: the board content as it stood at the last successful sync — the
  // common ancestor a three-way merge diffs against. Stored per Drive board.
  const baseKey = (id) => 'whiteboard:base:' + id;
  function saveBase(id, content) {
    writeKey(baseKey(id), JSON.stringify(contentForStore(content)));
  }
  function loadBase(id) {
    try { const raw = localStorage.getItem(baseKey(id)); return raw ? JSON.parse(raw) : null; }
    catch { return null; }
  }
  function clearBase(id) { try { localStorage.removeItem(baseKey(id)); } catch (e) { /* ignore */ } }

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
  const ASSETS = (() => {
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
  async function extractInlineImages(content) {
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
  function assetIdsIn(text) {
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
  async function migrateInlineImages(id, content) {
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
    if (id !== currentBoardId || content !== board) return;
    const ae = document.activeElement;
    let applied = 0;
    for (const [cid, next] of Object.entries(work.cards)) {
      const was = before[cid], live = board.cards[cid];
      if (!live || valueEqual(next, was) || !valueEqual(live, was)) continue;
      // focused but not yet edited: renderCard won't touch a focused field, so
      // the next keystroke would save the data URIs straight back — skip it
      const el = nodeEls.get(cid);
      if (el && ae && el.contains(ae)) continue;
      board.cards[cid] = next;
      applied++;
    }
    if (!applied) return;
    board.version++;
    saveBoardContent(id, board);
    lastContent = contentSnapshot();   // a migration is not an undoable edit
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
  async function collectUnusedAssets() {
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

  // ════════════════════════════════════════════════════════
  //  GOOGLE DRIVE — opt-in per board. Auth is the Google Identity
  //  Services token flow (drive.file scope). Nothing is stored on a
  //  server; the access token lives only in memory for the session.
  //  External Google scripts load lazily on first Connect, so the
  //  app (and tests) never touch the network unless the user opts in.
  // ════════════════════════════════════════════════════════
  const DRIVE = (() => {
    const cfg = window.WHITEBOARD_CONFIG || {};
    const SCOPE = 'https://www.googleapis.com/auth/drive.file';
    const BOUNDARY = '-=-=-whiteboard' + Math.random().toString(36).slice(2);
    const TOKEN_CACHE = 'whiteboard:drive:tok';
    let tokenClient = null, accessToken = null, tokenExpiry = 0;
    let pendingAuth = null;   // resolver for the in-flight connect(); see connect()
    let inFlight = null;      // …and the promise every concurrent caller shares

    const configured = () => !!cfg.googleClientId;
    const tokenValid = () => !!accessToken && Date.now() < tokenExpiry - 60000;

    // Cache the short-lived access token in sessionStorage so a page reload
    // within its ~1h life reconnects instantly — no popup, no network. (Session,
    // not local, so it's gone when the tab closes.)
    function persistToken() {
      try { sessionStorage.setItem(TOKEN_CACHE, JSON.stringify({ t: accessToken, e: tokenExpiry })); } catch (e) { /* ignore */ }
    }
    function clearToken() {
      accessToken = null; tokenExpiry = 0;
      try { sessionStorage.removeItem(TOKEN_CACHE); } catch (e) { /* ignore */ }
    }
    (function restoreToken() {
      try {
        const o = JSON.parse(sessionStorage.getItem(TOKEN_CACHE) || 'null');
        if (o && o.t) { accessToken = o.t; tokenExpiry = o.e || 0; }
      } catch (e) { /* ignore */ }
    })();

    function loadScript(src) {
      return new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = src; s.async = true; s.defer = true;
        s.onload = resolve;
        s.onerror = () => reject(new Error('Failed to load ' + src));
        document.head.appendChild(s);
      });
    }
    // Cache the load PROMISE, not a done-flag: two callers arriving during the
    // first load (the warmup and a Connect click) both appended the script, and
    // GIS doesn't promise to survive initializing twice. A failure clears it so
    // a later attempt (back online) can retry.
    let gisLoad = null;
    function ensureGis() {
      if (!gisLoad) gisLoad = loadScript('https://accounts.google.com/gsi/client').catch((e) => { gisLoad = null; throw e; });
      return gisLoad;
    }

    // Request (or silently refresh) an access token. `interactive` shows the
    // Google account chooser / consent popup; a refresh can be silent.
    //
    // Concurrent callers SHARE one request, they don't stack. GIS keeps a single
    // outstanding token request and we keep a single resolver for it, so a second
    // connect() landing on top of the first doesn't queue behind it — it evicts
    // it, and the answer settles whoever holds the slot at fire time while the
    // other promise hangs forever. Every caller wants the same one thing, an
    // access token, so there is nothing to gain by asking twice and a hang to
    // lose. (A rider inherits the outstanding request's answer, silent or not:
    // an interactive caller can therefore inherit a silent refusal. It offers
    // its own button again, which is a far better outcome than a hang, and the
    // app no longer starts two on purpose — see the Connect button.)
    async function connect(interactive = true) {
      if (!configured()) throw new Error('Google Drive is not configured (missing client ID in config.js).');
      await ensureGis();
      if (inFlight) return inFlight;
      const p = new Promise((resolve, reject) => {
        // The token client is created ONCE but every connect() needs its own
        // settlement, so the resolver lives in a slot the callbacks read at fire
        // time. Closing over the first call's resolve/reject instead left every
        // LATER connect() pending forever — which is the state a user hit
        // constantly: one failed silent reconnect, then the Connect button hangs
        // disabled for the rest of the page's life.
        pendingAuth = { resolve, reject };
        if (!tokenClient) {
          tokenClient = google.accounts.oauth2.initTokenClient({
            client_id: cfg.googleClientId,
            scope: SCOPE,
            callback: (resp) => {
              const p = pendingAuth; pendingAuth = null;
              if (resp && resp.error) { if (p) p.reject(new Error(resp.error)); return; }
              // Adopt the token BEFORE looking for someone to hand it to. One
              // that arrives with nobody waiting is still a valid token, and
              // dropping it — what the old `if (!p) return` did to any request
              // whose slot had been evicted — is how a sign-in the user actually
              // completed left the app reading as never connected. A late
              // straggler still mustn't downgrade the session, so only a
              // longer-lived token may replace one we already hold.
              const expiry = Date.now() + (resp.expires_in || 3600) * 1000;
              if (p || expiry > tokenExpiry) {
                accessToken = resp.access_token;
                tokenExpiry = expiry;
                persistToken();
              }
              if (p) p.resolve(accessToken);
            },
            error_callback: (err) => {
              const p = pendingAuth; pendingAuth = null;
              if (p) p.reject(new Error((err && err.type) || 'auth failed'));
            },
          });
        }
        tokenClient.requestAccessToken({ prompt: interactive ? '' : 'none' });
      });
      inFlight = p;
      // Free the slot however it settles. The caller holds `p`, so this branch
      // only clears state — it must swallow the rejection or it becomes an
      // unhandled one on top of the caller's own handling.
      const done = () => { if (inFlight === p) inFlight = null; };
      p.then(done, done);
      return p;
    }
    function signOut() {
      if (accessToken && window.google && google.accounts) {
        try { google.accounts.oauth2.revoke(accessToken); } catch (e) { /* ignore */ }
      }
      clearToken();
    }

    // Requests never ask for a token themselves. They run from timers (the sync
    // tick, a long image upload outliving the token's 60 s margin), where an
    // interactive request has no user gesture: the browser blocks the popup and
    // the user saw an auth failure instead of the reconnect state. Fail fast
    // with the same signal a rejected token gives, so callers show "reconnect";
    // only a click (Connect / the reconnect chip) calls connect() itself.
    async function authed() {
      if (tokenValid()) return accessToken;
      const err = new Error('Drive sign-in expired');
      err.authRejected = true;
      throw err;
    }

    // Every Drive request goes through here: it attaches the token, and a 401
    // means Google rejected it (access revoked, password changed, admin policy).
    // isConnected() is clock-based, so without dropping the token the app kept
    // "connected" and failed every sync for up to an hour — and the session
    // cache restored the dead token on reload. Dropped, it reads as an expired
    // session and the gesture-based reconnect takes over. Only 401: Drive also
    // sends 403 for rate limits and permissions, which a new token won't fix.
    async function driveFetch(url, opts = {}) {
      const token = await authed();
      const res = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + token } });
      if (res.status === 401) {
        clearToken();
        const err = new Error('Drive rejected the sign-in (401)');
        err.authRejected = true;
        throw err;
      }
      return res;
    }

    // Create a new Drive file holding the board JSON; returns { id, name }.
    async function createFile(name, contentObj, parentId) {
      const meta = { name: name + '.whiteboard.json', mimeType: 'application/json' };
      if (parentId) meta.parents = [parentId];
      const body =
        '--' + BOUNDARY + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
        JSON.stringify(meta) + '\r\n' +
        '--' + BOUNDARY + '\r\nContent-Type: application/json\r\n\r\n' +
        JSON.stringify(contentObj) + '\r\n' +
        '--' + BOUNDARY + '--';
      const res = await driveFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,version', {
        method: 'POST',
        headers: { 'Content-Type': 'multipart/related; boundary=' + BOUNDARY },
        body,
      });
      if (!res.ok) throw new Error('Drive create failed (' + res.status + ')');
      return res.json();
    }
    // Rename an existing Drive file (metadata only); returns { id, name, version }.
    async function renameFile(fileId, name) {
      const res = await driveFetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(fileId) + '?fields=id,name,version', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name + '.whiteboard.json' }),
      });
      if (!res.ok) throw new Error('Drive rename failed (' + res.status + ')');
      return res.json();
    }
    // Overwrite an existing Drive file's contents; returns { id, name, version }.
    async function updateFile(fileId, contentObj) {
      const res = await driveFetch('https://www.googleapis.com/upload/drive/v3/files/' + encodeURIComponent(fileId) + '?uploadType=media&fields=id,name,version', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(contentObj),
      });
      if (!res.ok) throw new Error('Drive save failed (' + res.status + ')');
      return res.json();
    }
    // Cheap metadata read (no content) to detect remote changes; { id, name, version, modifiedTime }.
    async function getMeta(fileId) {
      const res = await driveFetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(fileId) + '?fields=id,name,version,modifiedTime', {
      });
      if (!res.ok) throw new Error('Drive metadata failed (' + res.status + ')');
      return res.json();
    }
    // Download a Drive file's JSON contents (parsed).
    async function getFile(fileId) {
      const res = await driveFetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(fileId) + '?alt=media', {
      });
      if (!res.ok) throw new Error('Drive open failed (' + res.status + ')');
      return res.json();
    }

    // ── Folder layout ──────────────────────────────────────────────────────
    // A Drive board is a FOLDER: the board JSON at its top level, image bytes
    // in an `assets` subfolder. `driveFileId` still names the JSON file, which
    // is what keeps every watermark, guarded write and merge path below
    // untouched by any of this.
    const FOLDER_MIME = 'application/vnd.google-apps.folder';
    const API = 'https://www.googleapis.com/drive/v3/files';

    async function createFolder(name, parentId) {
      const meta = { name, mimeType: FOLDER_MIME };
      if (parentId) meta.parents = [parentId];
      const res = await driveFetch(API + '?fields=id,name', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(meta),
      });
      if (!res.ok) throw new Error('Drive folder create failed (' + res.status + ')');
      return res.json();
    }
    // Rename a folder — no extension, unlike renameFile. A board's name is on
    // both the folder and the JSON inside it, so a rename has to do both.
    async function renameFolder(folderId, name) {
      const res = await driveFetch(API + '/' + encodeURIComponent(folderId) + '?fields=id,name', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) throw new Error('Drive folder rename failed (' + res.status + ')');
      return res.json();
    }
    // A folder's children, id + name only — this is how the asset index is built.
    async function listChildren(folderId) {
      const q = encodeURIComponent("'" + folderId + "' in parents and trashed=false");
      // Follow every page: callers treat this as the COMPLETE listing, and an
      // assets folder past one page made sync re-upload (and never download)
      // whatever the first page missed — duplicates that grew it further.
      const files = [];
      let pageToken = '';
      do {
        const res = await driveFetch(API + '?q=' + q + '&pageSize=1000&fields=nextPageToken,files(id,name)' +
          (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''), {
          });
        if (!res.ok) throw new Error('Drive list failed (' + res.status + ')');
        const body = await res.json();
        files.push(...(body.files || []));
        pageToken = body.nextPageToken || '';
      } while (pageToken);
      return files;
    }
    async function getParents(fileId) {
      const res = await driveFetch(API + '/' + encodeURIComponent(fileId) + '?fields=parents', {
      });
      if (!res.ok) throw new Error('Drive parents failed (' + res.status + ')');
      return (await res.json()).parents || [];
    }
    // Re-parent a file. Runs ONCE per legacy board, to move a flat board file
    // into its new folder: the file ID survives, so every sync watermark does
    // too. Returns { id, version } — the move bumps the version, and a caller
    // that doesn't record it will see a phantom remote change next tick.
    async function moveFile(fileId, addParents, removeParents) {
      const url = API + '/' + encodeURIComponent(fileId) +
        '?addParents=' + encodeURIComponent(addParents) +
        (removeParents ? '&removeParents=' + encodeURIComponent(removeParents) : '') +
        '&fields=id,version';
      const res = await driveFetch(url, { method: 'PATCH' });
      if (!res.ok) throw new Error('Drive move failed (' + res.status + ')');
      return res.json();
    }
    // Upload raw bytes (an image asset). multipart/related, hand-assembled as a
    // Blob so the binary part isn't forced through a string.
    async function uploadBlob(name, blob, parentId) {
      const meta = { name };
      if (parentId) meta.parents = [parentId];
      const body = new Blob([
        '--' + BOUNDARY + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n',
        JSON.stringify(meta) + '\r\n',
        '--' + BOUNDARY + '\r\nContent-Type: ' + (blob.type || 'application/octet-stream') + '\r\n\r\n',
        blob,
        '\r\n--' + BOUNDARY + '--',
      ], { type: 'multipart/related; boundary=' + BOUNDARY });
      const res = await driveFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name', {
        method: 'POST',
        headers: { 'Content-Type': body.type },
        body,
      });
      if (!res.ok) throw new Error('Drive asset upload failed (' + res.status + ')');
      return res.json();
    }
    async function getBlob(fileId) {
      const res = await driveFetch(API + '/' + encodeURIComponent(fileId) + '?alt=media', {
      });
      if (!res.ok) throw new Error('Drive asset download failed (' + res.status + ')');
      return res.blob();
    }

    // Google Picker — lets the user choose a board file (including ones shared
    // with them; drive.file then grants this app access to just that file).
    // Same promise caching as ensureGis. gapi.load gets onerror/ontimeout too:
    // with only a callback, a failed load never settled and "Open from Drive"
    // waited forever with no message.
    let pickerLoad = null;
    function ensurePicker() {
      if (!pickerLoad) {
        pickerLoad = loadScript('https://apis.google.com/js/api.js')
          .then(() => new Promise((resolve, reject) => gapi.load('picker', {
            callback: resolve,
            onerror: () => reject(new Error('Google Picker failed to load')),
            timeout: 15000,
            ontimeout: () => reject(new Error('Google Picker timed out loading')),
          })))
          .catch((e) => { pickerLoad = null; throw e; });
      }
      return pickerLoad;
    }
    // Resolves to { id, name } of the picked file, or null if cancelled.
    // The Cloud project number, needed so the Picker actually grants this app
    // drive.file access to a file the user picks (esp. one shared TO them, which
    // the app didn't create). It's the numeric prefix of the OAuth client id.
    const APP_ID = (cfg.googleClientId || '').split('-')[0];
    async function pickFile() {
      const token = await authed();
      await ensurePicker();
      return new Promise((resolve) => {
        // Two views so both owned boards AND ones shared with this user appear;
        // picking either grants drive.file access to just that file.
        const mkView = (ownedByMe) => {
          const v = new google.picker.DocsView(google.picker.ViewId.DOCS)
            .setMimeTypes('application/json')
            .setMode(google.picker.DocsViewMode.LIST);
          if (ownedByMe != null) v.setOwnedByMe(ownedByMe);
          return v;
        };
        const builder = new google.picker.PickerBuilder()
          .setOAuthToken(token)
          .setAppId(APP_ID)                 // required for drive.file grants
          .addView(mkView(true))            // My Drive
          .addView(mkView(false))           // Shared with me
          .setTitle('Open a whiteboard from Drive')
          .setCallback((data) => {
            const a = data[google.picker.Response.ACTION];
            if (a === google.picker.Action.PICKED) {
              const doc = data[google.picker.Response.DOCUMENTS][0];
              resolve({ id: doc[google.picker.Document.ID], name: doc[google.picker.Document.NAME] });
            } else if (a === google.picker.Action.CANCEL) {
              resolve(null);
            }
          });
        if (cfg.googleApiKey) builder.setDeveloperKey(cfg.googleApiKey);
        builder.build().setVisible(true);
      });
    }

    // Load the Google script WITHOUT asking for a token. Callers use this to get
    // the network round-trip out of the way before a gesture arrives, so that
    // connect() runs inside the gesture's activation window instead of after a
    // cold script fetch. Never call it before the user has opted in — the app is
    // network-clean until then.
    const warmup = () => ensureGis().catch(() => { /* offline; connect() will report it */ });

    return { configured, isConnected: tokenValid, connect, signOut, warmup,
             createFile, updateFile, renameFile, getFile, getMeta, pickFile,
             createFolder, renameFolder, listChildren, getParents, moveFile,
             uploadBlob, getBlob };
  })();

  // Test seam, same spirit as __wb_mergeBoards: lets the suite replace Drive I/O
  // with an in-page fake and exercise the real reconcile, folder-layout and
  // asset-sync paths without OAuth or a network. Never read by the app itself.
  window.__wb_drive = DRIVE;

  function isPlainBoardObject(d) {
    return !!d && typeof d === 'object' && !Array.isArray(d);
  }

  // Shallow-merge arbitrary data onto a blank board so missing/future fields
  // stay valid. Shared by content load and JSON import.
  function normalizeBoard(data) {
    return Object.assign(blankBoard(), data, {
      viewport: Object.assign({ x: 0, y: 0, zoom: 1 }, data && data.viewport),
      cards: (data && data.cards) || {},
      iframes: (data && data.iframes) || {},
      connections: (data && data.connections) || {}
    });
  }

  function newBoardId() {
    return 'b_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  }
  function loadLibrary() {
    try { const a = JSON.parse(localStorage.getItem(LIB_KEY)); return Array.isArray(a) ? a : []; }
    catch { return []; }
  }
  function saveLibrary(lib) { return writeKey(LIB_KEY, JSON.stringify(lib)); }
  function libraryEntry(id) { return loadLibrary().find((b) => b.id === id) || null; }
  function touchLibrary(id) {
    const lib = loadLibrary();
    const e = lib.find((b) => b.id === id);
    if (e) { e.updatedAt = Date.now(); saveLibrary(lib); }
  }
  // Record the sync watermark for a Drive board: the local board.version and the
  // Drive file version that were last known to be in agreement. Divergence from
  // these on either side is how we detect remote/local changes (and conflicts).
  function setDriveSyncMeta(id, localVersion, driveVersion) {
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
  function setRemoteSchema(id, schema) {
    const lib = loadLibrary();
    const e = lib.find((b) => b.id === id);
    if (!e) return;
    const want = Number(schema) > SCHEMA_VERSION ? Number(schema) : undefined;
    if (e.remoteSchema === want) return;                 // unchanged → don't churn the library
    if (want === undefined) delete e.remoteSchema; else e.remoteSchema = want;
    saveLibrary(lib);
  }
  const schemaBlocked = (entry) => Number(entry && entry.remoteSchema) > SCHEMA_VERSION;
  const SCHEMA_BLOCK_TEXT = 'Drive: app out of date — reload';

  function loadBoardContent(id) {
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
  const corruptKey = (id) => 'whiteboard:corrupt:' + id;
  const unreadableBoards = new Set();       // ids whose original couldn't be kept: never write them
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
  // Viewport (pan/zoom) is a per-DEVICE view preference, NOT board content: it's
  // stored under its own local key, never written to Drive, and never bumps the
  // content version. This stops pans/zooms from churning the sync (and from
  // yanking one device's view to another's when a remote change is pulled).
  const contentForStore = (b) => { const { viewport, ...rest } = b; return rest; };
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
  function clearViewport(id) { try { localStorage.removeItem(viewportKey(id)); } catch (e) { /* ignore */ } }
  function saveViewport(id) {
    const v = board.viewport;
    const payload = { x: v.x, y: v.y, zoom: v.zoom };
    // dock CHROME (which tab is active, minimized, panel width, each tab's own
    // pan/zoom) is a per-device view preference — it rides the same local key
    // and never touches board content. Which nodes are docked, and what they
    // contain, is real content now (see each owner record's `dockMembers`).
    if (dock) {
      payload.dock = { width: dock.width, minimized: dock.minimized, active: dock.active,
        tabs: dock.tabs.map((t) => ({ nodeId: t.nodeId,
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
  function loadDockChrome(id) {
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
  function deriveDockTabs(prevDock) {
    const remaining = new Set([...Object.keys(board.cards), ...Object.keys(board.iframes)]
      .filter((id) => Array.isArray(getNode(id).data.dockMembers) && isDockable(id)));
    if (!remaining.size) return null;
    // Content says something IS docked but we hold no dock in memory: this is
    // the stale-snapshot race (a pull delivering frames this device hadn't seen)
    // or an undo/redo crossing a dock. The user's arrangement isn't gone, it's
    // just on disk — read it rather than defaulting, or a recovered dock comes
    // back at zoom 1 in the wrong tab. Cheap: only reachable when a dock exists
    // in content, and idempotent for the boot callers that pass it in already.
    if (!prevDock) prevDock = loadDockChrome(currentBoardId);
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
  function migrateLegacyDockMembers(id) {
    try {
      const v = readViewportKey(id);
      const d = v && v.dock;
      const rawTabs = d && (d.tabs || (d.frameId ? [d] : []));
      if (!rawTabs) return false;
      let migrated = false;
      for (const t of rawTabs) {
        const c = t && t.frameId && board.cards[t.frameId];
        if (c && c.kind === 'frame' && !Array.isArray(c.dockMembers) && Array.isArray(t.members)) {
          c.dockMembers = t.members.filter((m) => typeof m === 'string');
          migrated = true;
        }
      }
      return migrated;
    } catch (e) { return false; }
  }
  let vpTimer = null;
  function scheduleViewportSave() {
    clearTimeout(vpTimer);
    vpTimer = setTimeout(() => { vpTimer = null; saveViewport(currentBoardId); }, 400);
  }
  function flushViewport() {
    if (vpTimer) { clearTimeout(vpTimer); vpTimer = null; }
    saveViewport(currentBoardId);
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
  let diskState = null;
  // `pre` lets a caller that already serialized the content hand it in, so the
  // cross-tab path can record the exact bytes it wrote without stringifying the
  // whole board a second time.
  // A board another tab saved in a newer schema than this build reads. This
  // tab must stop writing it (its next save would overwrite the newer copy with
  // our misreading) and stop syncing it, until a reload loads the newer build.
  let staleSchemaBoard = null;
  function saveBoardContent(id, b, pre) {
    if (id === staleSchemaBoard || unreadableBoards.has(id)) return false;
    const raw = pre != null ? pre : JSON.stringify(contentForStore(b));
    const ok = writeKey(boardKey(id), raw);
    if (ok && id === currentBoardId) diskState = raw;
    return ok;
  }

  // Build/repair the library: migrate the legacy single-board key, then
  // guarantee at least one board exists. Returns the library.
  function ensureLibrary() {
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
  function safeParse(s) { try { return JSON.parse(s); } catch { return {}; } }
  // A malformed %-escape ("#node=%E0") makes decodeURIComponent throw; hashes
  // and pasted links are user input, so a bad one must read as "no id", not
  // abort boot or a half-rendered picker.
  function safeDecode(s) { try { return decodeURIComponent(s); } catch { return null; } }

  function pickInitialBoardId(lib) {
    const m = location.hash.match(/[#&]board=([^&]+)/);
    const fromHash = m ? safeDecode(m[1]) : null;
    if (fromHash && lib.some((b) => b.id === fromHash)) return fromHash;
    const cur = localStorage.getItem(CURRENT_KEY);
    if (cur && lib.some((b) => b.id === cur)) return cur;
    return lib[0].id;
  }

  let saveTimer = null;
  function scheduleSave() {
    setSaveState('dirty');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        if (!saveBoardContent(currentBoardId, board)) { setSaveState('error'); return; }
        touchLibrary(currentBoardId);
        setSaveState('saved');
        // Drive is NOT pushed here — pushes are batched onto the sync tick
        // (syncTick, SYNC_POLL_MS) and flushed on tab-leave, so an active session
        // doesn't hit Drive on every editing pause. Local save above is the durable one.
      } catch (e) {
        console.error('Save failed', e);
        setSaveState('error');
      }
    }, 400);
  }

  // commit() is the single mutation chokepoint. opts.coalesce groups rapid
  // text edits into one undo step. opts.affects lets a caller that KNOWS its
  // edit can't move docked geometry or change a color skip those two full-
  // board passes — {ids: [...]} names every node whose position/size may
  // have changed (layoutAttachments only re-derives docked buttons, so it's
  // skipped when none of those ids are a dock root in dockRootButtons —
  // itself derived from board.cards, so a root with no docked dependents
  // right now correctly clears it too); {color: false} skips refreshColorFilter.
  function commit(opts) {
    // Viewport-only changes (pan/zoom) are a local, per-device view preference:
    // they don't touch content, aren't undoable, and must NOT bump the version
    // or trigger a Drive push — just persist the viewport to its own local key.
    if (opts && opts.viewportOnly) { scheduleViewportSave(); return; }
    // Membership is STICKY, not geometric: this pass reassigns nobody, here or
    // anywhere else. It re-derives the id→tab index from the member lists and
    // reparents/stows whatever an edit moved between windows (a duplicate
    // following its source, a button following its root, a deleted member
    // leaving). No-op while nothing is docked.
    recomputeDockMembers();
    // Docked buttons re-derive their x/y at the chokepoint, so whatever
    // mutated content (a drag, typing that grew a card, a color change)
    // can't leave a stale stored position behind. Unguarded on purpose: the
    // pass is also what CLEARS docked styling when the last dock goes away —
    // unless the caller's opts.affects proves none of its ids are dock roots.
    const affects = opts && opts.affects;
    const skipLayout = affects && affects.ids && affects.ids.every((id) => !dockRootButtons.has(id));
    if (!skipLayout) layoutAttachments();
    board.version++;
    recordUndo(opts && opts.coalesce);
    scheduleSave();
    updateEmptyState();
    if (!(affects && affects.color === false)) refreshColorFilter();   // legend/dimming track content changes
    refreshDriveStatus();   // show "changes pending…" until the next sync tick pushes
  }

  // Show a centered prompt while the board has nothing on it, so a blank canvas
  // tells the user where to start instead of looking broken.
  let emptyHintEl = null;
  function updateEmptyState() {
    if (!emptyHintEl) emptyHintEl = document.getElementById('empty-hint');
    if (!emptyHintEl) return;
    const empty = !Object.keys(board.cards).length && !Object.keys(board.iframes).length;
    emptyHintEl.classList.toggle('hidden', !empty);
  }

  // ════════════════════════════════════════════════════════
  //  UNDO / REDO — content snapshots (cards/iframes/connections).
  //  Viewport changes aren't tracked; text edits coalesce.
  // ════════════════════════════════════════════════════════
  const MAX_HISTORY = 80;
  const undoStack = [];
  const redoStack = [];
  let lastContent = null;     // last recorded content snapshot (string)
  let coalesceBase = null;    // pre-burst snapshot while a text edit is in flight
  let coalesceTimer = null;
  const undoBtn = document.getElementById('undoBtn');
  const redoBtn = document.getElementById('redoBtn');

  function updateHistoryButtons() {
    if (undoBtn) undoBtn.disabled = undoStack.length === 0 && !coalesceTimer;
    if (redoBtn) redoBtn.disabled = redoStack.length === 0;
  }
  // Docked-frame MEMBERSHIP (which frames, which members) lives on the frame
  // cards themselves now, so it rides this snapshot for free — docking,
  // undocking, and membership changes undo like any other content edit.
  // Active tab, minimized state, widths and per-tab viewports are ephemeral
  // per-device arrangement (see deriveDockTabs) and never part of history.
  function contentSnapshot() {
    return JSON.stringify({ cards: board.cards, iframes: board.iframes, connections: board.connections });
  }
  function pushUndo(entry) {
    undoStack.push(entry);
    if (undoStack.length > MAX_HISTORY) undoStack.shift();
    redoStack.length = 0;
  }
  function flushCoalesce() {
    if (!coalesceTimer) return;
    clearTimeout(coalesceTimer); coalesceTimer = null;
    pushUndo(coalesceBase);
    coalesceBase = null;
  }
  function recordUndo(coalesce) {
    const snap = contentSnapshot();
    if (lastContent === null) { lastContent = snap; return; }  // first commit: seed baseline
    if (snap === lastContent) return;    // nothing history-worthy (e.g. pan/zoom)
    if (coalesce) {
      if (!coalesceTimer) coalesceBase = lastContent;  // remember pre-burst state
      // A new edit ends the redo branch NOW, not when the burst flushes: until
      // then Redo stayed live and replayed the old branch over the typing, and
      // the late flush filed the burst out of order.
      redoStack.length = 0;
      clearTimeout(coalesceTimer);
      coalesceTimer = setTimeout(flushCoalesce, 600);
    } else {
      flushCoalesce();                                          // finalize any pending text burst
      pushUndo(lastContent);
    }
    lastContent = snap;
    updateHistoryButtons();
  }
  function applyContentSnapshot(snapStr) {
    const data = JSON.parse(snapStr);
    board.cards = data.cards || {};
    board.iframes = data.iframes || {};
    board.connections = data.connections || {};
    reconcileToBoard();       // derives dock from the restored cards' dockMembers
    lastContent = snapStr;
    board.version++;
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
  function undoWouldRestore(id) {
    const snap = coalesceTimer ? coalesceBase : undoStack[undoStack.length - 1];
    if (!snap) return false;
    const d = JSON.parse(snap);
    return !!((d.cards && d.cards[id]) || (d.iframes && d.iframes[id]));
  }
  function undo() {
    flushCoalesce();
    if (!undoStack.length) { updateHistoryButtons(); return; }
    redoStack.push(contentSnapshot());
    applyHistoryEntry(undoStack.pop());
  }
  function redo() {
    flushCoalesce();                    // same as undo(): settle the burst first
    if (!redoStack.length) { updateHistoryButtons(); return; }
    undoStack.push(contentSnapshot());
    if (undoStack.length > MAX_HISTORY) undoStack.shift();
    applyHistoryEntry(redoStack.pop());
  }
  if (undoBtn) undoBtn.addEventListener('click', undo);
  if (redoBtn) redoBtn.addEventListener('click', redo);

  // ════════════════════════════════════════════════════════
  //  VIEW LAYER — one CSS transform on #world is the camera, and toWorld()
  //  is its only inverse. Nearly every choice here is repaint cost: the grid
  //  moves by transform rather than background-position, and #world is
  //  promoted to a GPU layer only while panning — never while scaling, or
  //  the text bitmap-blurs.
  // ════════════════════════════════════════════════════════
  const viewport = document.getElementById('viewport');
  const world = document.getElementById('world');
  const coordsEl = document.getElementById('coords');
  const saveStateEl = document.getElementById('saveState');
  const zoomValEl = document.getElementById('zoomReset');

  // Dotted grid layer. It's a viewport-sized element moved by transform (GPU)
  // rather than a background-position on #viewport — panning a full-screen
  // background-position repaints the whole screen every frame, which is the
  // dominant per-frame cost during a pan. Since the pattern repeats every tile,
  // we only translate it by the sub-tile remainder; a one-tile overhang keeps
  // it covering the edges. background-size changes only on zoom (not per pan).
  const grid = document.createElement('div');
  grid.id = 'grid';
  viewport.insertBefore(grid, world);
  const GRID_INSET = 160;   // must match #grid's `inset: -160px` in styles.css

  let lastTile = 0;
  function applyViewport() {
    const { x, y, zoom } = board.viewport;
    world.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
    // Grid: move by transform (GPU) using the sub-tile remainder; resize only
    // when zoom changes it. Avoids a full-screen background repaint per pan.
    // GRID_INSET compensates for #grid's negative inset so the pattern's screen
    // phase is exactly (x mod tile) — i.e. the same mapping the world transform
    // uses. Without it the phase carries a fixed -160px error that changes with
    // tile size, so the dots drift (and don't anchor to the cursor) on zoom.
    const tile = 28 * zoom;
    if (tile !== lastTile) { grid.style.backgroundSize = tile + 'px ' + tile + 'px'; lastTile = tile; }
    const phase = (v) => ((((v + GRID_INSET) % tile) + tile) % tile) + 'px';
    grid.style.transform = 'translate(' + phase(x) + ', ' + phase(y) + ')';
    // the WORLD point at the view's top-left — the pan offset alone is in
    // screen pixels and scales with zoom
    const tl = toWorld(0, 0);
    coordsEl.textContent = `x: ${Math.round(tl.x)}  y: ${Math.round(tl.y)}`;
    if (zoomValEl) zoomValEl.textContent = Math.round(zoom * 100) + '%';
    repositionTextToolbar();   // keep the edit toolbar anchored to its card as the view moves
    scheduleFrameEval();   // pan/zoom can bring frames into (or out of) loadable range
  }

  function setSaveState(state) {
    // only announce entering the error state — dirty/saved churn on every
    // commit would spam the live region
    if (state === 'error' && !saveStateEl.classList.contains('error')) announce('Save failed');
    saveStateEl.className = 'save ' + state;
    saveStateEl.textContent =
      state === 'dirty' ? 'saving…' :
      state === 'error' ? 'save failed' : 'saved';
  }

  // screen point → world coordinate (inverse of the viewport transform)
  function toWorld(screenX, screenY) {
    const { x, y, zoom } = board.viewport;
    return { x: (screenX - x) / zoom, y: (screenY - y) / zoom };
  }

  // Zoom to a new level while keeping the screen point (cx, cy) fixed.
  // While a pan is in flight we promote #world to a GPU layer (<body.panning>).
  // Without it, translating #world repaints the whole viewport every frame —
  // fine slowly, but a fast trackpad flick jumps a big distance per frame and
  // the repaints fall behind (stutter). A composited layer just moves, no
  // repaint, at any speed. Zoom demotes it (zoomAround → endPanLayer) so a
  // scaled layer never bitmap-blurs the text.
  const PAN_SETTLE_MS = 260;    // idle gap after which motion counts as stopped
  let panLayerTimer = null;
  function markPanActive() {
    if (world.style.willChange !== 'transform') world.style.willChange = 'transform';
    if (!document.body.classList.contains('panning')) document.body.classList.add('panning');
    clearTimeout(panLayerTimer);
    panLayerTimer = setTimeout(endPanLayer, PAN_SETTLE_MS);
  }
  function endPanLayer() {
    clearTimeout(panLayerTimer);
    world.style.willChange = 'auto';
    document.body.classList.remove('panning');
  }

  function zoomAround(nextZoom, cx, cy) {
    const zoom = board.viewport.zoom;
    const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, nextZoom));
    if (next === zoom) return;
    endPanLayer();                 // never composite while scaling — keep zoom crisp
    const w = toWorld(cx, cy);
    board.viewport.zoom = next;
    board.viewport.x = cx - w.x * next;
    board.viewport.y = cy - w.y * next;
    applyViewport();
    commit({ viewportOnly: true });
  }

  // ════════════════════════════════════════════════════════
  //  SVG CONNECTION LAYER — lives inside #world, so arrows
  //  pan/zoom with the transform; we only redraw on node move.
  // ════════════════════════════════════════════════════════
  const SVGNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(SVGNS, 'svg');
  svg.id = 'connections';
  svg.innerHTML = `
    <defs>
      <marker id="arrow" viewBox="0 0 10 10" refX="8.5" refY="5"
              markerWidth="7" markerHeight="7" orient="auto-start-reverse">
        <path d="M0,0 L10,5 L0,10 z" fill="context-stroke"></path>
      </marker>
    </defs>`;
  world.appendChild(svg);

  // ════════════════════════════════════════════════════════
  //  NODE REGISTRY — cards and iframes share one element map
  // ════════════════════════════════════════════════════════
  const nodeEls = new Map();  // id → element
  const connEls = new Map();  // id → { g, line, hit }
  // node id → Set of connection ids touching it. redrawConnectionsFor runs per
  // mover per drag-frame (and per keystroke via saveCardBody), so it must cost
  // O(that node's arrows), not a scan of every connection on the board.
  // Runtime-only — maintained through renderConnection/removeConnEntry, which
  // every path that adds, rewrites, or removes a connection goes through.
  const connsByNode = new Map();

  // Own keys only: ids come from content (links, button targets), and on a
  // plain object `constructor` or `toString` would "exist" — never marked
  // broken, and a dead end when followed.
  function getNode(id) {
    if (Object.hasOwn(board.cards, id) && board.cards[id])     return { type: 'card',   data: board.cards[id] };
    if (Object.hasOwn(board.iframes, id) && board.iframes[id]) return { type: 'iframe', data: board.iframes[id] };
    return null;
  }

  // current geometry in world units (size from the DOM, or the drag cache mid-drag)
  // While a node drag is live, sizes are frozen (only positions change), so
  // startNodeDrag installs this memo: without it, every connection redraw's
  // offsetWidth read lands between the drag's own style writes and forces a
  // synchronous layout per mover per frame. Lazy — a miss falls through to a
  // live read (nodes can hydrate mid-drag) and caches it for the gesture.
  let dragSizeCache = null;   // Map id → {w, h} for the drag's duration
  function nodeGeom(id) {
    const el = nodeEls.get(id);
    const n = getNode(id);
    if (!el || !n) return null;
    // An ITEM tab's node is laid out by the panel, so its stored x/y are a
    // parked canvas position rather than where it is — "no geometry" is the
    // truth, and it is a truth every consumer here already handles, because
    // lazy hydration made null the normal answer for a node without a box.
    // That is the whole exemption: arrows collapse (pathBetween), the marquee
    // and spatial nav skip it, Tab drops it from the reading order, and a
    // moveContents frame can't sweep it up. Stating it once here is the same
    // bargain a pinned node makes by never entering nodeEls at all — see
    // ARCHITECTURE.md → Pinned nodes, and do NOT re-add per-system special
    // cases for docked items.
    if (isDockItem(id)) return null;
    if (dragSizeCache) {
      let s = dragSizeCache.get(id);
      if (!s) dragSizeCache.set(id, (s = { w: el.offsetWidth, h: el.offsetHeight }));
      return { x: n.data.x, y: n.data.y, w: s.w, h: s.h };
    }
    return { x: n.data.x, y: n.data.y, w: el.offsetWidth, h: el.offsetHeight };
  }

  let idCounter = 0;
  function newId(prefix) {
    // The random tail is load-bearing: the three-way merge treats same-id as
    // the same record, so ids must be unique ACROSS devices, not just within
    // this session — counter + performance.now alone collide when two devices
    // create a node at the same ms-since-page-load, and the merge would fuse
    // the two unrelated nodes into one.
    let id;
    do {
      id = prefix + (idCounter++).toString(36) + '_' + (performance.now() | 0).toString(36) +
           Math.random().toString(36).slice(2, 6);
    } while (board.cards[id] || board.iframes[id] || board.connections[id]);
    return id;
  }

  // ════════════════════════════════════════════════════════
  //  SELECTION — a set of nodes, or a single connection
  // ════════════════════════════════════════════════════════
  const selectedNodes = new Set();   // node ids
  let selectedConn = null;           // connection id, or null
  // root id → its docked buttons' ids. layoutAttachments already computes this
  // exact map every commit/reconcile (the only points attachedTo can change),
  // so markNode reuses it instead of rescanning board.cards per call — a
  // marquee drag calls markNode once per newly (de)selected node per pointer
  // move, which was O(changed × cards) before this cache.
  let dockRootButtons = new Map();

  function markNode(id, on) {
    const el = nodeEls.get(id);
    if (el) el.classList.toggle('selected', on);
    // a selected root lights up its docked buttons too — they move as one,
    // so they should read as one (visual only: NOT in selectedNodes, or a
    // delete would cascade instead of orphaning)
    const kids = dockRootButtons.get(id);
    if (kids) for (const bid of kids) {
      const bel = nodeEls.get(bid);
      if (bel) bel.classList.toggle('co-selected', on);
    }
  }
  function markConn(id, on) {
    const entry = connEls.get(id);
    if (!entry) return;
    entry.g.classList.toggle('selected', on);
    entry.labelEl.classList.toggle('selected', on);
  }
  function deselectConn() {
    if (selectedConn) markConn(selectedConn, false);
    selectedConn = null;
  }
  function clearSelection() {
    for (const id of selectedNodes) markNode(id, false);
    selectedNodes.clear();
    deselectConn();
    cropFollowsSelection();
  }
  // Crop mode belongs to a SELECTED image: the arrows and Enter act on it, so
  // once any selection change (Tab, ⌘K, select-all, box-select) drops the image
  // they'd steer a crop nobody is looking at. Every selection path ends here.
  function cropFollowsSelection() {
    if (cropId && !selectedNodes.has(cropId)) exitCrop();
  }
  // select a single node (default), or add it to the current selection
  function selectNode(id, opts) {
    deselectConn();
    if (!(opts && opts.add)) { for (const sid of selectedNodes) if (sid !== id) markNode(sid, false); selectedNodes.clear(); }
    if (id && nodeEls.has(id)) { selectedNodes.add(id); markNode(id, true); }
    cropFollowsSelection();
  }
  function toggleNodeSelection(id) {
    deselectConn();
    if (selectedNodes.has(id)) { selectedNodes.delete(id); markNode(id, false); }
    else if (nodeEls.has(id)) { selectedNodes.add(id); markNode(id, true); }
    cropFollowsSelection();
  }
  // replace the node selection with exactly these ids (used by box-select)
  function setSelection(ids) {
    deselectConn();
    const next = new Set(ids);
    for (const id of selectedNodes) if (!next.has(id)) markNode(id, false);
    for (const id of next) if (!selectedNodes.has(id)) markNode(id, true);
    selectedNodes.clear();
    for (const id of next) if (nodeEls.has(id)) selectedNodes.add(id);
    cropFollowsSelection();
  }
  function selectConn(id) {
    clearSelection();
    if (!connEls.has(id)) return;
    selectedConn = id;
    markConn(id, true);
  }
  // A connection is a valid keyboard target only when its <g> exists and
  // isn't hidden: a spanning arrow (one end docked) is display:none, so
  // cycling to it or opening its menu would give no on-screen feedback.
  function connVisible(id) {
    const en = connEls.get(id);
    return !!en && en.g.style.display !== 'none';
  }
  // Keyboard reach for connections (ports/arrows are otherwise pointer-only):
  // with a node selected, E steps through just that node's connections (Shift+E
  // steps backward, mirroring Tab/Shift+Tab), Escape returns to the node, Enter
  // edits the highlighted arrow's label. The anchor node is remembered here
  // rather than kept in selectedNodes (selectConn clears those) — and it's
  // re-derived from the live connection if it ever goes stale, so no separate
  // invalidation is needed.
  let connCycleFrom = null;
  function cycleNodeConnections(dir) {
    if (!selectedConn) {
      if (selectedNodes.size !== 1) return;    // need exactly one node to start
      connCycleFrom = [...selectedNodes][0];
    } else if (!connCycleFrom || !getNode(connCycleFrom)) {
      const c = board.connections[selectedConn];   // mid-cycle but anchor lost
      connCycleFrom = c ? c.from : null;
    }
    if (!connCycleFrom) return;
    const set = connsByNode.get(connCycleFrom);
    const ids = (set ? [...set] : []).filter(connVisible).sort();
    if (!ids.length) { announce('No connections on this item'); return; }
    const cur = selectedConn ? ids.indexOf(selectedConn) : -1;
    // fresh start (nothing highlighted yet): forward lands on the first arrow,
    // backward on the last — so Shift+E from the node reaches the end directly
    const next = cur === -1
      ? ids[dir < 0 ? ids.length - 1 : 0]
      : ids[(cur + dir + ids.length) % ids.length];
    selectConn(next);
    const c = board.connections[next];
    const other = c.from === connCycleFrom ? c.to : c.from;
    announce(`Connection to ${nodeTitle(other)}${c.label ? ', ' + c.label : ''}. `
      + `${ids.indexOf(next) + 1} of ${ids.length}. Enter to label, Delete to remove.`);
  }
  // pointerdown on a node: shift toggles; otherwise select just it — but keep
  // an existing multi-selection intact when pressing on an already-selected
  // node, so it can be dragged as a group.
  function nodePointerSelect(id, e) {
    if (e.shiftKey) toggleNodeSelection(id);
    else if (!selectedNodes.has(id)) selectNode(id);
  }

  // ════════════════════════════════════════════════════════
  //  SHARED DRAG — move any node by a handle
  // ════════════════════════════════════════════════════════
  function startNodeDrag(id, el, e) {
    if (e.button !== 0) return;
    // An ITEM tab's node has no world position — the panel lays it out — so
    // there is nothing for a drag to move. Undock it to get it back on the
    // board (the header button, or its own menu).
    if (isDockItem(id)) return;
    e.preventDefault();
    // Return keyboard focus to the page so a follow-up ⌘/Ctrl+Z reaches us.
    // An embedded page (e.g. Google Docs) can hold focus inside its <iframe>,
    // which would otherwise swallow the shortcut; a focused text field would
    // send it to native text undo. The drag's preventDefault keeps that focus,
    // so blur it explicitly.
    const ae = document.activeElement;
    if (ae && ae.blur && (ae.tagName === 'IFRAME' || ae.isContentEditable ||
        ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) ae.blur();
    // selection was set by the node's capture-phase pointerdown; if this node
    // isn't in the selection (edge case), fall back to selecting just it —
    // unless Shift is held: then that handler just toggled it OUT, and
    // re-selecting it alone would collapse the rest of the selection.
    if (!selectedNodes.has(id)) {
      if (e.shiftKey) return;
      selectNode(id);
    }

    // move every selected node together — and a frame set to move its
    // contents also carries whatever sits fully inside it right now
    const carried = new Set(selectedNodes);
    // A docked frame can't carry anything, so drop those owners before expanding…
    if (dock) for (const t of dock.tabs) carried.delete(t.nodeId);
    for (const nid of [...carried]) {
      const n = getNode(nid);
      if (n && n.data.kind === 'frame' && n.data.moveContents) {
        for (const cid of frameContents(nid)) carried.add(cid);
      }
    }
    // …and apply the exclusions again AFTER, so nothing the expansion added
    // slips past: immovable while docked — a REGION's rect anchors its tab's
    // contents, and an ITEM has no world coordinates at all
    excludeImmovable(carried);
    const movers = [...carried].map((nid) => {
      const d = getNode(nid).data;
      return { nid, d, ox: d.x, oy: d.y, el: nodeEls.get(nid) };
    });
    // pointerWorld (not toWorld): the drag may start in — or cross into — the
    // docked panel; both windows share world units, so the delta math is
    // uniform and a drop over the other window lands where the cursor points
    const start = pointerWorld(e);
    const pid = e.pointerId;      // a second finger must never steer this drag
    let moved = false;
    let dragCtx = pointerCtx(e.clientX, e.clientY);
    movers.forEach((m) => m.el.classList.add('dragging'));
    dragSizeCache = new Map();    // sizes are frozen for the gesture — see nodeGeom
    const moverIds = movers.map((m) => m.nid);

    // a single dragged free button can dock: track the zone under it live.
    // Every other node's position is static for the gesture's duration, so
    // the candidate zones are computed once here rather than per move.
    const snapButton = movers.length === 1 && movers[0].d.kind === 'button' &&
      !movers[0].d.attachedTo ? movers[0].nid : null;
    const snapCandidates = snapButton ? buildSnapCandidates(snapButton) : null;
    let snapTarget = null;
    const setSnapTarget = (tid) => {
      if (snapTarget === tid) return;
      const prev = snapTarget && nodeEls.get(snapTarget);
      if (prev) prev.classList.remove('snap-target');
      snapTarget = tid;
      const next = snapTarget && nodeEls.get(snapTarget);
      if (next) next.classList.add('snap-target');
    };

    const onMove = (ev) => {
      if (ev.pointerId !== pid) return;
      const now = pointerWorld(ev);
      // the ghost follows the cursor across windows: without this, dragging
      // toward the panel leaves the element rendering in its OLD window (at
      // the region's canvas coordinates — visually "wrapped" away from the
      // cursor). Reparent on crossing so it stays under the pointer.
      const pctx = pointerCtx(ev.clientX, ev.clientY);
      if (pctx !== dragCtx) {
        dragCtx = pctx;
        const w = pctx === 'dock' ? dockWorld : world;
        for (const m of movers) if (m.el.parentElement !== w) w.appendChild(m.el);
      }
      const dx = Math.round(now.x - start.x), dy = Math.round(now.y - start.y);
      // Positions first, then redraws, then the one measuring pass below
      // (layoutAttachmentsFor). Redraws read only cached sizes (dragSizeCache)
      // and record x/y, so they force no layout — a frame measures once.
      for (const m of movers) {
        m.d.x = m.ox + dx; m.d.y = m.oy + dy;
        m.el.style.left = m.d.x + 'px';
        m.el.style.top = m.d.y + 'px';
      }
      for (const m of movers) redrawConnectionsFor(m.nid);
      if (dx || dy) moved = true;
      // docked buttons ride along live — but only assemblies whose ROOT is
      // being dragged can move (topology is frozen until the drop), so skip
      // the full-board pass and re-derive just those
      layoutAttachmentsFor(moverIds);
      // snap zones only make sense in the window the pointer is actually in
      if (snapButton) setSnapTarget(pctx === (inDock(snapButton) ? 'dock' : 'main') ? findSnapTarget(snapButton, snapCandidates) : null);
      scheduleFrameEval();
    };
    const onUp = (ev) => {
      if (ev.pointerId !== pid) return;
      dragSizeCache = null;   // before the drop acts: docking/committing can resize
      movers.forEach((m) => m.el.classList.remove('dragging'));
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (snapButton && snapTarget) { attachButton(snapButton, snapTarget); moved = true; }
      setSnapTarget(null);
      // membership follows the DROP gesture, and the drop position is LAW —
      // the panel is a free work surface (membership is sticky, so nothing
      // needs to sit inside the frame's rect): released over the panel →
      // join the active tab right where it landed; over the canvas → leave
      if (moved && dock) {
        if (pointerCtx(ev.clientX, ev.clientY) === 'dock') addToDockTab(movers.map((m) => m.nid));
        else removeFromDock(movers.map((m) => m.nid));
      }
      if (moved) commit();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  // ════════════════════════════════════════════════════════
  //  PORTS — hover a node to reveal handles; drag one to a
  //  target node to create a connection (Miro / FigJam model)
  // ════════════════════════════════════════════════════════
  // Reveal radius around each handle, in screen px (zoom-independent feel).
  const PORT_NEAR_PX = 48;
  function addPorts(el, id) {
    const ports = [];
    for (const side of ['top', 'right', 'bottom', 'left']) {
      const port = document.createElement('div');
      port.className = 'port ' + side;
      port.dataset.side = side;
      port.addEventListener('pointerdown', (e) => startConnectionDrag(id, e));
      el.appendChild(port);
      ports.push(port);
    }
    // A handle lights only while the cursor is near it (CSS keeps them all
    // grabbable on hover regardless) — all four lit on every hover reads as
    // permanent chrome on a busy board.
    el.addEventListener('pointermove', (e) => {
      // mid-drag, skip the getBoundingClientRect (it would force a layout on
      // the frame the drag's writes just dirtied). Clear any lit port first,
      // though: a handle lit while grabbing the card would otherwise stay
      // stuck on through the whole drag — and a visible port inflates the
      // node's nodeVisualGeom bounds, throwing off a later fly-to.
      if (el.classList.contains('dragging')) {
        for (const p of ports) p.classList.remove('near');
        return;
      }
      const r = el.getBoundingClientRect();
      const mx = r.left + r.width / 2, my = r.top + r.height / 2;
      const at = { top: [mx, r.top], right: [r.right, my], bottom: [mx, r.bottom], left: [r.left, my] };
      for (const p of ports) {
        const [px, py] = at[p.dataset.side];
        p.classList.toggle('near', Math.hypot(e.clientX - px, e.clientY - py) < PORT_NEAR_PX);
      }
    });
    el.addEventListener('pointerleave', () => { for (const p of ports) p.classList.remove('near'); });
  }

  function startConnectionDrag(fromId, e) {
    if (e.button !== 0) return;
    // No anchor, no connection: the rubber band has to start at the source's
    // border, and a node with no geometry (an item tab's, laid out by the
    // panel) has no border in world space to leave from. Its ports are hidden
    // for the same reason, so this is the belt to that braces.
    if (!nodeGeom(fromId)) return;
    e.preventDefault();
    e.stopPropagation();
    const pid = e.pointerId;

    const temp = document.createElementNS(SVGNS, 'path');
    temp.setAttribute('class', 'conn-temp');
    temp.setAttribute('marker-end', 'url(#arrow)');
    (inDock(fromId) ? dockSvg : svg).appendChild(temp);   // draw in the source's window

    // A target needs a border to land on, same as the source above: an item
    // tab's node has none in world space, and an arrow to it would be saved
    // but never drawn. Hover and drop share this so they can't disagree.
    const targetAt = (ev) => {
      const under = document.elementFromPoint(ev.clientX, ev.clientY);
      const t = under && under.closest('.node');
      return t && t.dataset.id !== fromId && nodeGeom(t.dataset.id) ? t : null;
    };
    let hoverEl = null;
    const setHover = (el) => {
      if (hoverEl === el) return;
      if (hoverEl) hoverEl.classList.remove('drop-target');
      hoverEl = el;
      if (hoverEl) hoverEl.classList.add('drop-target');
    };

    const onMove = (ev) => {
      if (ev.pointerId !== pid) return;
      const w = pointerWorld(ev);
      const g = nodeGeom(fromId);
      const a = borderPoint(g, w.x, w.y);
      temp.setAttribute('d', `M${a.x},${a.y} L${w.x},${w.y}`);

      setHover(targetAt(ev));
    };
    const onUp = (ev) => {
      if (ev.pointerId !== pid) return;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      temp.remove();
      setHover(null);
      const target = targetAt(ev);
      if (target) createConnection(fromId, target.dataset.id);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  // ════════════════════════════════════════════════════════
  //  INLINE RENAME — shared by card titles and iframe titles:
  //  double-click to edit, drag otherwise, commit on blur/Enter.
  // ════════════════════════════════════════════════════════
  function beginRename(labelEl) {
    labelEl.setAttribute('contenteditable', 'plaintext-only');
    labelEl.focus();
    document.execCommand('selectAll', false);
  }
  function makeRenamable(labelEl, { onInput, onCommit, onEnter, viaDblclick = true } = {}) {
    // pin-dock chips opt out: their single click already acts (navigates), so
    // renaming arms only from the context menu
    if (viaDblclick) labelEl.addEventListener('dblclick', (e) => { e.stopPropagation(); beginRename(labelEl); });
    labelEl.addEventListener('input', () => { if (onInput) onInput(labelEl.textContent); });
    labelEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); labelEl.blur(); if (onEnter) onEnter(); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); labelEl.blur(); }
    });
    labelEl.addEventListener('blur', () => {
      labelEl.removeAttribute('contenteditable');
      // Removed from the page mid-rename (a merge deleted or pinned the node,
      // and Chrome blurs on removal): don't commit. The record may be gone —
      // writing its title threw and cut the reconcile short — and if it isn't,
      // a commit in the middle of a reconcile is wrong anyway. onInput already
      // saved every keystroke up to here.
      if (!labelEl.isConnected) return;
      if (onCommit) onCommit(labelEl.textContent.trim());
    });
  }

  // ════════════════════════════════════════════════════════
  //  CARD NODE — the per-node presentation every kind shares: the colour
  //  accent and the explicit z stamp. Both are ordinary data fields, so they
  //  persist, three-way-merge and undo for free; a colour edit deliberately
  //  writes each docked button's own field too, because the assembly reads
  //  as one object.
  // ════════════════════════════════════════════════════════
  // ── Node color coding ──────────────────────────────────────────────────
  // A per-node accent used to tint the heading and border (see .colored CSS).
  // Stored as a palette key on the node's data (data.color); absent = default.
  // It's just another data field, so it persists and 3-way-merges for free.
  const NODE_COLORS = [
    { key: 'red',    label: 'Red',    hex: '#F87171' },
    { key: 'amber',  label: 'Amber',  hex: '#F8CF5F' },
    { key: 'green',  label: 'Green',  hex: '#5AD19A' },
    { key: 'blue',   label: 'Blue',   hex: '#6BA6FF' },
    { key: 'purple', label: 'Purple', hex: '#B08CFF' },
    { key: 'pink',   label: 'Pink',   hex: '#F17FB8' },
    { key: 'gray',   label: 'Gray',   hex: '#9AA3B7' },
  ];
  function applyNodeColor(el, color) {
    const c = color && NODE_COLORS.find((x) => x.key === color);
    if (c) {
      el.style.setProperty('--node-color', c.hex);
      el.style.setProperty('--node-color-hi', saturate(c.hex));   // selection highlight
      el.classList.add('colored');
    } else {
      el.style.removeProperty('--node-color');
      el.style.removeProperty('--node-color-hi');
      el.classList.remove('colored');
    }
  }
  // Stacking: nodes without a z stack by DOM (insertion) order; "Move to top"
  // stamps an explicit data.z above everything else. Values stay inside
  // #world's stacking context, so they can grow without ever covering the
  // fixed chrome. Frames are excluded — they sit at z -1 by design.
  // An image mid-crop keeps its lift (CROP_Z) through any re-render — its
  // ghost spills past the box and must stay over the neighbours it overlaps.
  function applyNodeZ(el, data) {
    if (cropId && el.dataset.id === cropId) { el.style.zIndex = CROP_Z; return; }
    el.style.zIndex = data.z != null ? String(data.z) : '';
  }
  // Set (or clear, color=null) the color of the given nodes in one undo step.
  // Docked buttons come along: the assembly reads as one object, so leaving the
  // tabs grey under a red card looks like a half-finished edit. Unlike the
  // selection cascade (co-selected is visual only, or a delete would take the
  // buttons with it) this really does write each button's own color field —
  // it's an ordinary per-field edit, so it merges and undoes like any other,
  // and a button detached later keeps the colour it was given.
  function setNodesColor(ids, color) {
    const targets = withDockedButtons(ids);
    let changed = false;
    for (const id of targets) {
      const node = getNode(id);
      if (!node) continue;
      if (color) node.data.color = color; else delete node.data.color;
      const el = nodeEls.get(id);
      if (el) applyNodeColor(el, color);
      redrawConnectionsFor(id);          // connections fade to the new color
      changed = true;
    }
    if (!changed) return;
    if (targets.some((id) => isPinned(id))) renderPinDock();   // chips tint too
    if (targets.some((id) => isDockTab(id))) syncDockPanel();   // tab/pill tints too
    commit();
  }

  // ════════════════════════════════════════════════════════
  //  COLOR FILTER — a legend of the colors in use; clicking a dot spotlights
  //  those items and dims the rest. Pure view state: per-device, in-memory,
  //  never synced, never in undo history.
  // ════════════════════════════════════════════════════════
  const colorFilterEl = document.getElementById('color-filter');
  const colorFilter = new Set();          // active palette keys; empty = show all

  function colorsInUse() {
    const used = new Set();
    for (const n of Object.values(board.cards)) if (n.color) used.add(n.color);
    for (const n of Object.values(board.iframes)) if (n.color) used.add(n.color);
    return used;
  }

  // Dim what doesn't match. A connection stays lit if EITHER endpoint matches,
  // so a spotlighted item still shows what it's linked to.
  function applyColorFilter() {
    const active = colorFilter.size > 0;
    const keep = (id) => {
      const n = getNode(id);
      return !active || (n && colorFilter.has(n.data.color));
    };
    for (const [id, el] of nodeEls) el.classList.toggle('filtered-out', !keep(id));
    for (const [cid, c] of Object.entries(board.connections)) {
      const entry = connEls.get(cid);
      if (!entry) continue;
      const dim = active && !keep(c.from) && !keep(c.to);
      entry.g.classList.toggle('filtered-out', dim);
      entry.labelEl.classList.toggle('filtered-out', dim);
    }
  }

  // Rebuild the legend from the colors actually on the board; hide it (and any
  // stale filter entries) when a color disappears.
  function refreshColorFilter() {
    const used = colorsInUse();
    for (const key of [...colorFilter]) if (!used.has(key)) colorFilter.delete(key);
    // The rebuild destroys the focused control; note it so a keyboard user
    // isn't dropped back to the page after every toggle.
    const ae = document.activeElement;
    const hadFocus = colorFilterEl.contains(ae);
    const focusKey = hadFocus ? ae.dataset.key : null;
    colorFilterEl.innerHTML = '';
    if (!used.size) {
      colorFilterEl.classList.add('hidden');
      applyColorFilter();
      return;
    }
    for (const c of NODE_COLORS) {
      if (!used.has(c.key)) continue;
      const dot = document.createElement('button');
      dot.type = 'button';
      dot.className = 'cf-dot' + (colorFilter.has(c.key) ? ' active' : '');
      dot.dataset.key = c.key;
      dot.title = colorFilter.has(c.key) ? `Stop filtering ${c.label}` : `Show only ${c.label}`;
      dot.setAttribute('aria-label', dot.title);
      // the legend is rebuilt on every toggle, so this stays in sync with .active
      dot.setAttribute('aria-pressed', colorFilter.has(c.key) ? 'true' : 'false');
      dot.style.setProperty('--sw', c.hex);
      dot.addEventListener('click', () => {
        if (colorFilter.has(c.key)) colorFilter.delete(c.key); else colorFilter.add(c.key);
        refreshColorFilter();
      });
      colorFilterEl.appendChild(dot);
    }
    if (colorFilter.size) {
      const clear = document.createElement('button');
      clear.type = 'button';
      clear.className = 'cf-clear';
      clear.title = 'Clear color filter';
      clear.setAttribute('aria-label', 'Clear color filter');
      clear.textContent = '×';
      clear.addEventListener('click', () => { colorFilter.clear(); refreshColorFilter(); });
      colorFilterEl.appendChild(clear);
    }
    colorFilterEl.classList.remove('hidden');
    if (hadFocus) {
      // same color if it survived; × that left with the filter → first dot
      const sel = focusKey ? `.cf-dot[data-key="${focusKey}"]` : '.cf-clear';
      (colorFilterEl.querySelector(sel) || colorFilterEl.querySelector('.cf-dot')).focus();
    }
    applyColorFilter();
  }

  function renderCard(id) {
    const data = board.cards[id];
    if (!data) return;
    // Buttons, frames and images live in the cards collection (so they
    // merge/undo/copy like any card) but render and behave as their own types.
    if (data.kind === 'button') return renderButton(id);
    if (data.kind === 'frame') return renderFrameNode(id);
    if (data.kind === 'image') return renderImageNode(id);

    let el = nodeEls.get(id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'node card';
      el.dataset.id = id;
      el.innerHTML = `
        <div class="card-header">
          <div class="card-title" title="Double-click to rename" spellcheck="false"></div>
          <button class="dock-ctl dock-min icon-btn" title="Minimize the panel" aria-label="Minimize the panel"><span class="icon icon-remove"></span></button>
          <button class="dock-ctl dock-undock icon-btn" title="Return this to the canvas" aria-label="Return this to the canvas"><span class="icon icon-fit_screen"></span></button>
          <button class="copy-link icon-btn" title="Copy link to this card" aria-label="Copy link to this card"><span class="icon icon-tag"></span></button>
          <button class="card-delete icon-btn" title="Delete card" aria-label="Delete card"><span class="icon icon-delete"></span></button>
        </div>
        <div class="card-body" contenteditable="true" spellcheck="false"></div>`;
      worldFor(id).appendChild(el);
      nodeEls.set(id, el);
      wireCard(id, el);
      addPorts(el, id);
    }
    el.style.left = data.x + 'px';
    el.style.top = data.y + 'px';
    applyNodeColor(el, data.color);
    applyNodeZ(el, data);

    const titleEl = el.querySelector('.card-title');
    const bodyEl = el.querySelector('.card-body');
    if (document.activeElement !== titleEl) titleEl.textContent = data.title || '';
    if (document.activeElement !== bodyEl) {
      bodyEl.innerHTML = sanitizeHtml(data.body || '');
      hydrateAssets(bodyEl);          // stored images carry a reference, not a src
    }
    refreshBrokenLinks(bodyEl);       // class + title only, so safe mid-edit
    return el;
  }

  // The panel's own controls, living in the NODE's title row. While this node
  // IS the panel (an item tab), #dock-header stands down and this row is the
  // single one — so the buttons that belong to the dock have to be reachable
  // here. CSS reveals them by ancestry (#dock-item), so there is no state to
  // keep in sync: undock and they hide themselves.
  function wireDockControls(id, el) {
    const min = el.querySelector('.dock-min');
    const undock = el.querySelector('.dock-undock');
    if (min) min.addEventListener('click', (e) => { e.stopPropagation(); setDockMinimized(true); });
    if (undock) undock.addEventListener('click', (e) => { e.stopPropagation(); undockNode(id); });
  }

  function wireCard(id, el) {
    const header = el.querySelector('.card-header');
    const titleEl = el.querySelector('.card-title');
    const bodyEl = el.querySelector('.card-body');
    const delBtn = el.querySelector('.card-delete');

    el.addEventListener('pointerdown', (e) => nodePointerSelect(id, e), true);
    wireDockControls(id, el);

    header.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      if (titleEl.isContentEditable) return;   // editing the title, don't drag
      startNodeDrag(id, el, e);
    });

    // Title: double-click to rename (shared with iframe titles); Enter → body.
    makeRenamable(titleEl, {
      onInput: (v) => { if (!board.cards[id]) return; board.cards[id].title = v; commit({ coalesce: true, affects: { ids: [id], color: false } }); },
      onCommit: (v) => { if (!board.cards[id]) return; board.cards[id].title = v; commit(); },
      onEnter: () => bodyEl.focus(),
    });
    bodyEl.addEventListener('input', () => saveCardBody(id, bodyEl));
    // Triple-click selects a line INCLUDING its trailing break, so pasting a
    // bulleted/plain line drags a stray newline (and list wrapper) along.
    // For single-line pastes, insert the bare trimmed text; anything truly
    // multi-line keeps the native rich paste.
    bodyEl.addEventListener('paste', (e) => {
      const dt = e.clipboardData;
      if (!dt || [...dt.items].some((i) => i.type.startsWith('image/'))) return;  // images: global handler
      const text = dt.getData('text/plain');
      if (!text || !/\n$/.test(text)) return;          // no trailing break — native paste is fine
      const line = text.replace(/\r?\n+$/, '');
      if (line.includes('\n')) return;                 // real multi-line content — keep structure
      e.preventDefault();
      document.execCommand('insertText', false, line);
    });

    // rich-text editing: floating toolbar on focus.
    bodyEl.addEventListener('focus', () => {
      closeNodePickerForOtherCard(id);   // a picker opened for one card must never act on another
      activeBody = { id, el: bodyEl };
      showTextToolbar(el);
    });
    bodyEl.addEventListener('blur', () => { setTimeout(hideTextToolbarIfIdle, 150); });
    // Follow a link on plain click when NOT editing this card; while editing,
    // require ⌘/Ctrl (plain click places the caret). Handled on pointerdown so
    // we can suppress focus/edit before it happens.
    bodyEl.addEventListener('pointerdown', (e) => {
      const a = e.target.closest('a.node-link, a[href]');
      if (!a) return;
      const editing = document.activeElement === bodyEl;
      if (!editing || e.metaKey || e.ctrlKey) {
        e.preventDefault();
        followLink(a);
      }
    });

    const copyBtn = el.querySelector('.copy-link');
    copyBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    copyBtn.addEventListener('click', (e) => { e.stopPropagation(); copyNodeLink(id, copyBtn); });

    delBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    delBtn.addEventListener('click', (e) => { e.stopPropagation(); deleteNode(id); });
  }

  // opts.intoDock: the new node joins the active panel tab in the SAME commit —
  // docking it with a second one made ⌘Z first move it out onto the canvas.
  function createCard(worldX, worldY, opts) {
    const id = newId('c_');
    board.cards[id] = { x: Math.round(worldX), y: Math.round(worldY), title: '', body: '' };
    if (opts && opts.intoDock) addToDockTab([id]);
    commit();
    const el = renderCard(id);
    selectNode(id);
    beginRename(el.querySelector('.card-title'));   // element is already in the DOM
    return id;
  }

  // ════════════════════════════════════════════════════════
  //  BUTTON NODE — a pill that navigates on click: fly to a board item, or
  //  open a URL in a new tab. The link is set via the right-click menu (or
  //  the modal that opens on creation). data: { kind:'button', title,
  //  action?: { type:'node'|'url', target } }.
  // ════════════════════════════════════════════════════════
  function renderButton(id) {
    const data = board.cards[id];
    let el = nodeEls.get(id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'node btn-node';
      el.dataset.id = id;
      el.innerHTML = `<span class="btn-disc"><span class="icon"></span></span><span class="btn-node-label" spellcheck="false"></span>`;
      worldFor(id).appendChild(el);
      nodeEls.set(id, el);
      wireButton(id, el);
      addPorts(el, id);
    }
    el.style.left = data.x + 'px';
    el.style.top = data.y + 'px';
    applyNodeColor(el, data.color);
    applyNodeZ(el, data);

    const labelEl = el.querySelector('.btn-node-label');
    if (document.activeElement !== labelEl) labelEl.textContent = data.title || 'Button';
    // the icon telegraphs what the click does
    const a = data.action;
    el.querySelector('.icon').className = 'icon ' +
      (!a || !a.target ? 'icon-add' : a.type === 'url' ? 'icon-link' : 'icon-center_focus_strong');
    el.title = !a || !a.target ? 'Click to set this button’s link'
      : a.type === 'url' ? a.target : 'Go to: ' + nodeTitle(a.target);
    return el;
  }

  function wireButton(id, el) {
    el.addEventListener('pointerdown', (e) => nodePointerSelect(id, e), true);

    const labelEl = el.querySelector('.btn-node-label');
    // Click (press without moving) fires the action; any real movement is a
    // drag. Renaming happens via the context menu, never a click.
    let down = null;
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.classList.contains('port')) return;
      down = { x: e.clientX, y: e.clientY, shift: e.shiftKey };
      if (labelEl.isContentEditable) return;
      // docked: the button is part of its assembly — drag the whole thing by
      // its root (Detach lives in the right-click menu)
      const d = board.cards[id];
      const rootId = d.attachedTo ? dockRoot(id) : null;
      const rootEl = rootId && rootId !== id && nodeEls.get(rootId);
      if (rootEl) startNodeDrag(rootId, rootEl, e);
      else startNodeDrag(id, el, e);
    });
    // Run on `click`, not pointerup: a touch gesture that claims the press
    // (long-press menu, pinch) cancels it with a window-level pointercancel and
    // a click squelch, neither of which a pointerup listener here would see.
    // A menu opened from this press (long-press, macOS Ctrl+click) ends it too.
    el.addEventListener('contextmenu', () => { down = null; });
    el.addEventListener('click', (e) => {
      if (!down) return;
      const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4;
      const shift = down.shift;
      down = null;
      if (!moved && !shift && !labelEl.isContentEditable) runButtonAction(id);
    });

    // inline rename (opened from the context menu): commit on blur/Enter
    labelEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); labelEl.blur(); }
    });
    labelEl.addEventListener('input', () => { board.cards[id].title = labelEl.textContent; commit({ coalesce: true, affects: { ids: [id], color: false } }); });
    labelEl.addEventListener('blur', () => {
      labelEl.removeAttribute('contenteditable');
      const d = board.cards[id];
      if (!d) return;
      d.title = labelEl.textContent.trim();
      renderButton(id);
      commit();
    });
  }

  function runButtonAction(id) {
    const data = board.cards[id];
    if (!data || data.kind !== 'button') return;
    const a = data.action;
    // no link yet (or the target item was deleted): configure instead
    if (!a || !a.target || (a.type === 'node' && !getNode(a.target))) { openButtonLinkModal(id); return; }
    if (a.type === 'url') {
      // a URL that is really a Copy-ID deep link to an item on this board
      // navigates in place — opening the whole app in a second tab helps no one
      const nid = deepLinkNodeId(a.target);
      if (nid && getNode(nid)) { frameNode(nid); selectNode(nid); flashNode(nid); return; }
      const url = safeNavUrl(a.target);   // untrusted board data — never window.open a javascript: URL
      if (url) window.open(url, '_blank', 'noopener');
    } else {
      frameNode(a.target);
      selectNode(a.target);
      flashNode(a.target);
    }
  }

  // The stock label a fresh button carries. Anything else is a name the user
  // chose, and linking must never overwrite that.
  const BUTTON_DEFAULT_TITLE = 'Button';

  // What a button linked to `action` should be called. A button's whole purpose
  // is its destination, so "Button" tells you nothing that the link doesn't
  // already know — and naming it by hand right after choosing the target is a
  // step nobody wants. A node target takes the item's own title; a URL takes its
  // host, the same shorthand an embed's label uses.
  function actionLabel(action) {
    if (!action) return null;
    if (action.type === 'node') return getNode(action.target) ? nodeTitle(action.target) : null;
    if (action.type === 'url') return labelFor(action.target);
    return null;
  }

  function setButtonAction(id, action) {
    const data = board.cards[id];
    if (!data || data.kind !== 'button') return;
    if (action) data.action = action; else delete data.action;
    // Adopt the target's name, but only over the stock one — never over a name
    // the user typed, and never when unlinking (a button that loses its link
    // keeps the label, which is the only thing left identifying it).
    if (action && (!data.title || data.title === BUTTON_DEFAULT_TITLE)) {
      const label = actionLabel(action);
      if (label) data.title = label;
    }
    if (isPinned(id)) renderPinDock();   // pinned buttons live in the dock, not the canvas
    else renderButton(id);
    commit();
  }

  function createButton(worldX, worldY, opts) {   // opts: see createCard
    const id = newId('c_');
    board.cards[id] = { kind: 'button', x: Math.round(worldX), y: Math.round(worldY), title: BUTTON_DEFAULT_TITLE };
    if (opts && opts.intoDock) addToDockTab([id]);
    commit();
    renderCard(id);
    selectNode(id);
    openButtonLinkModal(id);   // a button without a link does nothing — set it now
    return id;
  }

  // ════════════════════════════════════════════════════════
  //  DOCKED BUTTONS — a button dropped on a card's bottom edge becomes a
  //  full-width tab in a tray (up to 3); dropped just right of a frame's
  //  title tab (or of another button) it joins a horizontal row. Docked
  //  buttons move with their root; right-click → Detach frees one.
  //  attachedTo/attachOrder live on the BUTTON's record so they merge
  //  per-field and survive deployed clients (a top-level map would be
  //  dropped — see ARCHITECTURE.md). The button's stored x/y stays
  //  authoritative for everyone else: layout rewrites it inside every content
  //  commit, so old clients and exports place docked buttons correctly
  //  without knowing the layout rule.
  // ════════════════════════════════════════════════════════
  const DOCK_TRAY_MAX = 3;   // tabs across a card bottom

  // Root of a dock: cards and frames are roots; a button is a root while it
  // isn't docked itself. attachButton flattens chains so attachedTo normally
  // points straight at a root, but a concurrent-edit merge can nest them —
  // walk defensively, and treat a cycle as detached.
  function dockRoot(id) {
    const seen = new Set();
    let cur = id;
    for (;;) {
      if (seen.has(cur)) return null;
      seen.add(cur);
      const n = getNode(cur);
      if (!n) return null;
      if (n.data.kind !== 'button' || !n.data.attachedTo) return cur;
      cur = n.data.attachedTo;
    }
  }

  // The given ids plus every button docked to any of them — a tray under a
  // card, a row beside a frame's tab, a chain off a free button. Read from the
  // records rather than from dockRootButtons, which only holds what is
  // currently rendered: an off-screen tab has to be treated like a visible one
  // or a colour change would skip it until it happened to hydrate.
  function withDockedButtons(ids) {
    const out = new Set(ids);
    for (const [bid, c] of Object.entries(board.cards)) {
      if (c.kind !== 'button' || !c.attachedTo || out.has(bid)) continue;
      if (out.has(dockRoot(bid))) out.add(bid);
    }
    return [...out];
  }

  const DOCK_CLASSES = ['attached-bottom', 'attached-title', 'attached-chain',
    'attached-first', 'attached-last', 'co-selected'];
  function setDockClasses(bel, kind, first, last) {
    bel.classList.toggle('attached-bottom', kind === 'bottom');
    bel.classList.toggle('attached-title', kind === 'title');
    bel.classList.toggle('attached-chain', kind === 'chain');
    bel.classList.toggle('attached-first', first);
    bel.classList.toggle('attached-last', last);
  }

  // Recompute every docked button's derived x/y, width, and corner classes.
  // Never commits: geometry-changing callers commit right after, so the
  // derived position rides the same undo step and save as the change itself.
  function layoutAttachments() {
    const byRoot = new Map();
    dockRootButtons = byRoot;   // published for markNode's co-select lookup
    for (const [bid, c] of Object.entries(board.cards)) {
      if (c.kind !== 'button') continue;
      const bel = nodeEls.get(bid);
      if (!bel) continue;
      const root = c.attachedTo ? dockRoot(bid) : null;
      if (root && root !== bid && nodeEls.get(root)) {
        if (!byRoot.has(root)) byRoot.set(root, []);
        byRoot.get(root).push(bid);
      } else {
        bel.classList.remove(...DOCK_CLASSES);
        bel.style.width = '';
      }
    }
    for (const el of world.querySelectorAll('.frame-node.has-tab-buttons, .card.has-dock, .btn-node.has-chain')) {
      if (!byRoot.has(el.dataset.id)) el.classList.remove('has-tab-buttons', 'has-dock', 'has-chain');
    }
    for (const [rid, bids] of byRoot) layoutRoot(rid, bids);
  }

  // Re-derive one root's docked buttons. Split out of layoutAttachments so a
  // node drag can re-lay only the assemblies whose root actually moved
  // (layoutAttachmentsFor) instead of scanning every card on the board.
  function layoutRoot(rid, bids) {
    bids.sort((a, b) =>
      ((board.cards[a].attachOrder || 0) - (board.cards[b].attachOrder || 0)) ||
      (a < b ? -1 : 1));
    const t = getNode(rid);
    const tel = nodeEls.get(rid);
    // An ITEM tab lays its assembly out with flexbox in #dock-item, so there is
    // no derived x/y to compute — and computing one anyway would write a
    // position measured against a box the panel owns. Just keep the ordering
    // (the tray's DOM order is the layout) and drop the widths the canvas set.
    // Re-append every button unconditionally: skipping ones whose slot already
    // "matches" doesn't sort, because each append shifts the slots after it.
    if (isDockItem(rid)) {
      tel.classList.add('has-dock');
      bids.forEach((bid, i) => {
        const bel = nodeEls.get(bid);
        bel.style.width = '';
        dockItemTray.appendChild(bel);
        setDockClasses(bel, 'bottom', i === 0, i === bids.length - 1);
      });
      return;
    }
    const kind = t.data.kind === 'frame' ? 'title'
      : t.data.kind === 'button' ? 'chain' : 'bottom';
    // keep the visual group-highlight fresh if a dock changed mid-selection
    const rootSel = selectedNodes.has(rid);
    for (const bid of bids) nodeEls.get(bid).classList.toggle('co-selected', rootSel);
    // No box, no verdict: everything inside #dock-panel measures 0 while it is
    // minimized (display:none), and #dock-world is hidden outright whenever an
    // ITEM tab is the active one. Deriving a tray from a 0-wide root doesn't
    // just paint wrong, it WRITES the bogus x/y into the button's record.
    if (!tel.offsetWidth && !tel.offsetHeight) return;
    if (kind === 'bottom') {
      // full-width tray: equal tab segments sharing 1px borders
      tel.classList.add('has-dock');
      const width = (tel.offsetWidth + (bids.length - 1)) / bids.length;
      bids.forEach((bid, i) => {
        const d = board.cards[bid];
        const bel = nodeEls.get(bid);
        bel.style.width = width + 'px';
        d.x = Math.round(t.data.x + i * (width - 1));
        d.y = Math.round(t.data.y + tel.offsetHeight - 1);
        bel.style.left = d.x + 'px';
        bel.style.top = d.y + 'px';
        setDockClasses(bel, kind, i === 0, i === bids.length - 1);
        redrawConnectionsFor(bid);
      });
    } else {
      // horizontal row flush right of the frame tab / root button. Rect
      // math, not offsetTop/offsetLeft: those are integers measured from
      // the padding edge, so the frame's 1.5px border misaligns the row.
      let x, y;
      if (kind === 'title') {
        tel.classList.add('has-tab-buttons');
        // client rect → world through the frame's own window transform
        // (the frame may live in the docked panel)
        const r = tel.querySelector('.frame-tab').getBoundingClientRect();
        const p = ctxToWorld(inDock(rid) ? 'dock' : 'main', r.right, r.top);
        x = p.x - 1;   // share the 1px border
        y = p.y;
      } else {
        tel.classList.add('has-chain');
        x = t.data.x + tel.offsetWidth - 1;
        y = t.data.y;
      }
      bids.forEach((bid, i) => {
        const d = board.cards[bid];
        const bel = nodeEls.get(bid);
        bel.style.width = '';
        // quarter-pixel, not whole-pixel: the tab's edges sit at fractional
        // positions (1.5px frame border, rem paddings), and a rounded chip
        // renders its border on a different half-pixel than the tab's
        d.x = Math.round(x * 4) / 4;
        d.y = Math.round(y * 4) / 4;
        bel.style.left = d.x + 'px';
        bel.style.top = d.y + 'px';
        setDockClasses(bel, kind, i === 0, i === bids.length - 1);
        redrawConnectionsFor(bid);
        x += bel.offsetWidth - 1;
      });
    }
  }

  // Re-lay only the dragged assemblies. Topology is frozen for a drag's
  // duration (membership follows the DROP), so the dockRootButtons map the
  // last full layoutAttachments published is still authoritative — we just
  // reposition each moved id that happens to be a live dock root. A dragged
  // docked button always routes its drag through its root (see the button's
  // pointerdown), so every moving assembly's root is in `ids`.
  function layoutAttachmentsFor(ids) {
    for (const id of ids) {
      const bids = dockRootButtons.get(id);
      if (bids) layoutRoot(id, bids.slice());   // slice: layoutRoot sorts in place
    }
  }

  // Dock zone under the dragged button, if any: a card's bottom band (tray,
  // capped), the end of a frame's title row, or another button's right edge.
  // Cards/frames are checked first so their zones win where a docked chip
  // overlaps them. Only the dragged button moves during the gesture, so
  // every candidate's geometry, docked-count, and window membership are
  // computed once at drag start (buildSnapCandidates) instead of per move —
  // findSnapTarget just re-measures the dragged button and does arithmetic.
  function buildSnapCandidates(buttonId) {
    const group = dockMembers.get(buttonId);
    const countDocked = (tid) => {
      let n = 0;
      for (const c of Object.values(board.cards)) {
        if (c.kind === 'button' && c.attachedTo === tid) n++;
      }
      return n;
    };
    // A chain's root drags its whole row along (chains are flat: every member
    // points at the root), so a card's tray must fit all of it, not just one.
    // The snap button is never itself docked, so it isn't in any target's count.
    const chainSize = 1 + countDocked(buttonId);
    const trayFull = (tid) => countDocked(tid) + chainSize > DOCK_TRAY_MAX;
    const primary = [];   // frames + card trays, in original scan order
    for (const [tid, c] of Object.entries(board.cards)) {
      if (tid === buttonId || c.kind === 'button') continue;
      if (dockMembers.get(tid) !== group) continue;   // snap within one window/tab
      // a docked frame is stowed chrome: hidden, but its element keeps its box
      if (isRegionTab(tid)) continue;
      const tg = nodeGeom(tid);
      if (!tg) continue;
      if (c.kind === 'frame') {
        // the row's growing end: the last docked button, or the tab itself.
        // Client rect → world through the TARGET's window transform.
        const tctx = inDock(tid) ? 'dock' : 'main';
        const r = nodeEls.get(tid).querySelector('.frame-tab').getBoundingClientRect();
        const p = ctxToWorld(tctx, r.right, r.top);
        let end = { x: p.x, y: p.y, h: r.height / ctxViewport(tctx).zoom };
        for (const [bid, bc] of Object.entries(board.cards)) {
          if (bc.kind !== 'button' || bc.attachedTo !== tid || bid === buttonId) continue;
          const bg = nodeGeom(bid);
          if (bg && bg.x + bg.w > end.x) end = { x: bg.x + bg.w, y: bg.y, h: bg.h };
        }
        primary.push({ frame: true, tid, end });
      } else {
        if (!trayFull(tid)) primary.push({ frame: false, tid, tg });
      }
    }
    const chains = [];
    for (const [tid, c] of Object.entries(board.cards)) {
      if (tid === buttonId || c.kind !== 'button') continue;
      if (dockMembers.get(tid) !== group) continue;
      const root = dockRoot(tid);
      if (!root || root === buttonId) continue;   // never dock onto your own chain
      const rn = getNode(root);
      // pinNode frees a root's followers, but an older client or a merge can
      // still leave a chain hanging off a pinned (off-canvas) root
      if (rn && rn.data.pinned) continue;
      if (rn && rn.data.kind !== 'frame' && rn.data.kind !== 'button' && trayFull(root)) continue;
      const tg = nodeGeom(tid);
      if (tg) chains.push({ tid, tg });
    }
    return { primary, chains };
  }

  function findSnapTarget(buttonId, candidates) {
    const g = nodeGeom(buttonId);
    if (!g) return null;
    for (const cand of candidates.primary) {
      if (cand.frame) {
        if (Math.abs(g.x - cand.end.x) < 40 &&
            g.y + g.h > cand.end.y - 10 && g.y < cand.end.y + cand.end.h + 10) return cand.tid;
      } else if (Math.abs(g.y - (cand.tg.y + cand.tg.h)) < 24 &&
                 g.x + g.w > cand.tg.x && g.x < cand.tg.x + cand.tg.w) {
        return cand.tid;
      }
    }
    for (const { tid, tg } of candidates.chains) {
      if (Math.abs(g.x - (tg.x + tg.w)) < 30 &&
          g.y + g.h > tg.y && g.y < tg.y + tg.h) return tid;
    }
    return null;
  }

  function attachButton(buttonId, targetId) {
    const d = board.cards[buttonId];
    if (!d || d.kind !== 'button') return;
    // dropping on a docked button appends to its row: chains stay flat
    // (attachedTo always points at a root) so merges can't weave a cycle
    const t = getNode(targetId);
    if (t && t.data.kind === 'button' && t.data.attachedTo) targetId = dockRoot(targetId);
    if (!targetId || targetId === buttonId || !getNode(targetId)) return;
    let order = 0;
    for (const c of Object.values(board.cards)) {
      if (c.kind === 'button' && c.attachedTo === targetId) {
        order = Math.max(order, c.attachOrder || 0);
      }
    }
    d.attachedTo = targetId;
    d.attachOrder = ++order;
    // if the dropped button headed its own chain, its row joins the new root
    const kids = Object.entries(board.cards)
      .filter(([kid, c]) => kid !== buttonId && c.kind === 'button' && c.attachedTo === buttonId)
      .sort((a, b) => ((a[1].attachOrder || 0) - (b[1].attachOrder || 0)) || (a[0] < b[0] ? -1 : 1));
    for (const [, c] of kids) {
      c.attachedTo = targetId;
      c.attachOrder = ++order;
    }
    layoutAttachments();
  }

  function detachButton(buttonId) {
    const d = board.cards[buttonId];
    if (!d || !d.attachedTo) return;
    delete d.attachedTo;
    delete d.attachOrder;
    d.x += 16; d.y += 16;      // step out of the dock so the release is visible
    renderButton(buttonId);
    layoutAttachments();
    redrawConnectionsFor(buttonId);
    commit();
  }

  // Docked buttons only stay docked if their dock came along in the same
  // duplicate/paste; otherwise the copy would snap back to the original.
  function remapAttachments(idMap) {
    for (const nid of Object.values(idMap)) {
      const d = board.cards[nid];
      if (!d || !d.attachedTo) continue;
      if (idMap[d.attachedTo]) d.attachedTo = idMap[d.attachedTo];
      else { delete d.attachedTo; delete d.attachOrder; }
    }
  }

  // ════════════════════════════════════════════════════════
  //  PIN DOCK — nodes pinned to the chrome beside the tool
  //  palette, so they ride the viewport (quick-nav buttons).
  //  A pinned node has NO canvas presence: it never enters
  //  nodeEls/pendingNodes, which automatically exempts it
  //  from marquee, Tab, fit, search, arrows and frame-carry.
  //  Its record keeps x/y untouched, so dropping the `pinned`
  //  field puts it back exactly where it was — that is also
  //  the self-heal when a kind leaves PINNABLE_KINDS.
  //  `pinned` is shared content (epoch ms = dock order), so
  //  pins travel to every device through sync/merge.
  // ════════════════════════════════════════════════════════
  const PINNABLE_KINDS = new Set(['button']);   // widen deliberately, kind by kind
  const pinDock = document.getElementById('pin-dock');

  function isPinned(id) {
    const c = board.cards[id];
    return !!(c && c.pinned && PINNABLE_KINDS.has(c.kind));
  }
  function pinnedIds() {
    return Object.keys(board.cards).filter(isPinned)
      .sort((a, b) => board.cards[a].pinned - board.cards[b].pinned);
  }
  // Strip stale flags from kinds that have left the allowlist. isPinned()
  // already ignores them (the node renders at its stored x/y like any other),
  // so this is pure data hygiene — run when a board's content is (re)loaded.
  function healPins() {
    let changed = false;
    for (const c of Object.values(board.cards)) {
      if (c.pinned && !PINNABLE_KINDS.has(c.kind)) { delete c.pinned; changed = true; }
    }
    if (changed) commit();
  }
  function pinNode(id) {
    const d = board.cards[id];
    if (!d || !PINNABLE_KINDS.has(d.kind) || d.pinned) return;
    if (d.attachedTo) { delete d.attachedTo; delete d.attachOrder; }  // pin beats dock
    // A chain's root leaving the canvas frees its followers where they stand;
    // left attached, they'd look free yet follow the chip wherever it unpins.
    for (const c of Object.values(board.cards)) {
      if (c.attachedTo === id) { delete c.attachedTo; delete c.attachOrder; }
    }
    d.pinned = Date.now();                     // doubles as the dock sort order
    selectedNodes.delete(id);
    pendingNodes.delete(id);
    const el = nodeEls.get(id);
    if (el) { el.remove(); nodeEls.delete(id); }
    redrawConnectionsFor(id);                  // arrows hide while an end is pinned
    layoutAttachments();
    commit();
    renderPinDock();
  }
  function unpinNode(id) {
    const d = board.cards[id];
    if (!d || !d.pinned) return;
    delete d.pinned;
    // drop it mid-view so the release is visible (its old spot may be far off)
    const r = visibleRect();
    const z = board.viewport.zoom;
    d.x = Math.round((r.x + r.w / 2 - board.viewport.x) / z - 60);
    d.y = Math.round((r.y + r.h / 2 - board.viewport.y) / z - 16);
    renderCard(id);
    redrawConnectionsFor(id);
    selectNode(id);
    commit();
    renderPinDock();
  }
  function renderPinDock() {
    if (!pinDock) return;
    const ids = pinnedIds();
    pinDock.classList.toggle('hidden', !ids.length);
    pinDock.innerHTML = '';
    for (const id of ids) {
      const d = board.cards[id];
      // same skin as the canvas button — identical markup and classes, so
      // color coding, the icon disc, hover/press all come from .btn-node CSS.
      // Only the behaviors differ: no ports, no drag, chrome-local events.
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'btn-node pin-chip';
      chip.dataset.id = id;
      const a = d.action;
      chip.innerHTML = '<span class="btn-disc"><span class="icon"></span></span><span class="btn-node-label" spellcheck="false"></span>';
      chip.querySelector('.icon').className = 'icon ' +
        (!a || !a.target ? 'icon-add' : a.type === 'url' ? 'icon-link' : 'icon-center_focus_strong');
      chip.querySelector('.btn-node-label').textContent = d.title || 'Button';
      chip.title = !a || !a.target ? 'Click to set this button’s link'
        : a.type === 'url' ? a.target : 'Go to: ' + nodeTitle(a.target);
      applyNodeColor(chip, d.color);
      const labelEl = chip.querySelector('.btn-node-label');
      makeRenamable(labelEl, {
        viaDblclick: false,
        onCommit: (text) => {
          const c = board.cards[id];
          if (!c) return;
          c.title = text;
          commit();
          renderPinDock();          // re-derive label/tooltip (empty → 'Button')
        },
      });
      chip.addEventListener('click', () => { if (!labelEl.isContentEditable) runButtonAction(id); });
      chip.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openContextMenu(e.clientX, e.clientY, [
          ...buttonMenuItems(id, labelEl),
          { label: 'Unpin', action: () => unpinNode(id) },
          'sep',
          { label: 'Duplicate', action: () => duplicateNodes([id]) },
          { label: 'Copy', action: () => copyNodes([id]) },
          { label: 'Cut', action: () => { cutNodes([id]); renderPinDock(); } },
          'sep',
          { swatches: true, current: d.color || null, onPick: (key) => setNodesColor([id], key) },
          'sep',
          { label: 'Delete button', danger: true, action: () => deleteNode(id, { after: renderPinDock }) },
        ]);
      });
      pinDock.appendChild(chip);
    }
  }
  // Everything a button offers wherever it lives — one builder shared by the
  // canvas context menu and the chip menu, so the two can't drift.
  // labelEl: where Rename edits in place.
  function buttonMenuItems(id, labelEl) {
    const d = board.cards[id];
    const configured = d.action && d.action.target;
    const items = [];
    items.push({ label: 'Rename', action: () => beginRename(labelEl) });
    items.push({ label: configured ? 'Change link…' : 'Set link…', action: () => openButtonLinkModal(id) });
    if (configured) items.push({ label: 'Remove link', action: () => setButtonAction(id, null) });
    if (d.attachedTo) items.push({ label: 'Detach', action: () => detachButton(id) });
    return items;
  }
  // The canvas touch layer stops at the viewport's edge, so the dock wires its
  // own long-press → contextmenu (with the same click squelch on fire).
  let chipPress = null;
  pinDock.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch') return;
    const chip = e.target.closest('.pin-chip');
    if (!chip) return;
    const x = e.clientX, y = e.clientY;
    chipPress = {
      x, y,
      t: setTimeout(() => {
        chipPress = null;
        squelchClickUntil = performance.now() + 400;
        chip.dispatchEvent(new MouseEvent('contextmenu', { clientX: x, clientY: y, bubbles: true, cancelable: true }));
      }, 500),
    };
  });
  const cancelChipPress = () => { if (chipPress) { clearTimeout(chipPress.t); chipPress = null; } };
  pinDock.addEventListener('pointerup', cancelChipPress);
  pinDock.addEventListener('pointercancel', cancelChipPress);
  pinDock.addEventListener('pointermove', (e) => {
    if (chipPress && Math.hypot(e.clientX - chipPress.x, e.clientY - chipPress.y) > 8) cancelChipPress();
  });

  // ════════════════════════════════════════════════════════
  //  DOCKED SIDE WINDOW — a frame's region, or a single card or
  //  embed, can dock to the side as a SECOND WINDOW into the
  //  same world (#dock-panel). Exclusive model: while docked, a
  //  tab's nodes render in #dock-world instead of #world, so a
  //  node still has exactly one element and `nodeEls` stays a
  //  single map. TWO KINDS OF TAB share the panel:
  //  a REGION tab (frame) makes it a second WINDOW — nodes
  //  render in #dock-world, which shares ONE world coordinate
  //  space with #world and differs only by its viewing transform,
  //  so gesture math stays uniform through pointerWorld() /
  //  ctxToWorld(); membership is STICKY, an explicit `dockMembers`
  //  list on the frame's own record, seeded center-in-rect and
  //  changed only by gestures. An ITEM tab (card/embed) makes the
  //  panel THE NODE: it fills #dock-item with no world, no camera
  //  and no members, so the width splitter resizes the item
  //  itself. An item keeps its element and its untouched x/y —
  //  only the render target changes, the same bargain a pinned
  //  node makes with its chip — which is also why it has no world
  //  presence for arrows, marquee, pans or drops to reach.
  //  Which nodes are docked and what they contain is board
  //  CONTENT (it syncs, it undoes); only the arrangement — active
  //  tab, minimized, width, each region tab's pan/zoom — is
  //  per-device chrome stored with the viewport.
  //  See ARCHITECTURE.md → Docked side window for the full rules.
  // ════════════════════════════════════════════════════════
  const dockPanel = document.getElementById('dock-panel');
  const dockViewport = document.getElementById('dock-viewport');
  const dockResizer = document.getElementById('dock-resizer');
  const dockWorld = document.getElementById('dock-world');
  const dockItem = document.getElementById('dock-item');
  const dockItemTray = document.getElementById('dock-item-tray');
  const dockRail = document.getElementById('dock-rail');
  const dockActiveName = document.getElementById('dock-active-name');
  const dockFitBtn = document.getElementById('dockFitBtn');
  const dockLinkBtn = document.getElementById('dockLinkBtn');
  const dockSvg = document.createElementNS(SVGNS, 'svg');
  dockSvg.id = 'dock-connections';
  dockWorld.appendChild(dockSvg);   // url(#…) marker refs resolve document-wide

  // Several nodes can be docked at once as TABS sharing the one panel window:
  // every docked region is stowed off the canvas, the ACTIVE tab's members are
  // visible in the panel, the rest keep their elements hidden-but-measurable
  // (.dock-stowed uses visibility, not display, so geometry consumers keep
  // working). Each tab remembers its own viewport.
  let dock = null;                  // { width, minimized, active, tabs: [{nodeId, viewport}] } | null
  const dockMembers = new Map();    // node id → owner id of the tab holding it
  const inDock = (id) => dockMembers.has(id);
  const inActiveDock = (id) => !!dock && dockMembers.get(id) === dock.active;
  const isDockTab = (id) => !!dock && dock.tabs.some((t) => t.nodeId === id);
  const activeDockTab = () => dock && dock.tabs.find((t) => t.nodeId === dock.active);
  // Where this node's element belongs right now. An item tab's occupants leave
  // the world entirely: the owner fills #dock-item and its button tray sits in
  // #dock-item-tray, both laid out by flexbox rather than by x/y.
  function worldFor(id) {
    if (!isDockItem(id)) return inDock(id) ? dockWorld : world;
    return dockMembers.get(id) === id ? dockItem : dockItemTray;
  }

  // Which kinds may OWN a tab. Widen deliberately, kind by kind — the same
  // bargain PINNABLE_KINDS makes. An embed carries no `kind` field and a plain
  // card's is absent, so both need a name of their own here; `button` is left
  // out because a button already docks to a node (see DOCKED BUTTONS) and
  // `image` because its crop gestures want their own pass.
  const DOCKABLE_KINDS = new Set(['frame', 'card', 'embed']);
  function dockKind(id) {
    const n = getNode(id);
    if (!n) return null;
    return n.type === 'iframe' ? 'embed' : (n.data.kind || 'card');
  }
  const isDockable = (id) => DOCKABLE_KINDS.has(dockKind(id));
  // A region owner brings a rect that anchors its tab's contents (and is
  // therefore immovable, unresizable and hidden while docked); a node tab owns
  // nothing but itself. Every place the two flavors differ tests one of these,
  // never the kind directly. `dockOwnsRegion` is a pure question about the
  // KIND, so it answers before the node is docked and after it isn't;
  // `isRegionTab` adds "…and is docked right now", which is what the canvas
  // asks when it wants to know whether a frame is stowed chrome.
  const dockOwnsRegion = (id) => dockKind(id) === 'frame';
  const isRegionTab = (id) => isDockTab(id) && dockOwnsRegion(id);
  // Is this node part of an ITEM tab — the owner filling the panel, or a button
  // riding its tray? True for a stowed one too: it is still rendered as an item,
  // just an inactive one. This is the single question every "no world here"
  // guard asks, and `dockMembers` answers it for owner and tray alike.
  const isDockItem = (id) => inDock(id) && !dockOwnsRegion(dockMembers.get(id));
  // Is the panel showing an item right now? (What the panel's own chrome and
  // its pan/zoom/marquee handlers ask.)
  const dockItemShowing = () => !!dock && !dock.minimized && !dockOwnsRegion(dock.active);
  // What a tab actually shows. An item tab's owner is its own first member —
  // the single fact that makes the whole exclusive-render model (reparenting,
  // stowing, hydration, delete, undo) treat it like any other occupant of the
  // panel instead of needing a parallel path.
  function tabMembers(ownerId) {
    const n = getNode(ownerId);
    const list = (n && n.data.dockMembers) || [];
    return dockOwnsRegion(ownerId) ? list : [ownerId, ...list];
  }

  // ── Shared-world coordinate plumbing ──
  // ctx is 'main' or 'dock'. Both map to the SAME world units; only the
  // origin (panel offset) and viewport transform differ.
  function ctxViewport(ctx) { return ctx === 'dock' ? activeDockTab().viewport : board.viewport; }
  function ctxOrigin(ctx) {
    if (ctx !== 'dock') return { x: 0, y: 0 };
    const r = dockViewport.getBoundingClientRect();
    return { x: r.left, y: r.top };
  }
  function ctxToWorld(ctx, cx, cy) {
    const o = ctxOrigin(ctx), v = ctxViewport(ctx);
    return { x: (cx - o.x - v.x) / v.zoom, y: (cy - o.y - v.y) / v.zoom };
  }
  function applyCtxViewport(ctx) { if (ctx === 'dock') applyDockViewport(); else applyViewport(); }
  // Which window is under this client point right now? The whole PANEL, not
  // just its scroll area: the title bar and the resize gutter are the same
  // window's chrome, and this answer decides MEMBERSHIP on a drop, not only
  // which transform to measure through. Testing #dock-viewport alone left the
  // header a dead band across the panel's full width — dragging a member up
  // toward the top of the panel read as "released over the canvas", so it was
  // stripped from `dockMembers` and handed back to a canvas that is usually
  // looking somewhere else entirely: the node read as ejected, and geometry
  // silently reassigning membership is exactly what sticky membership exists
  // to prevent. (#dock-resizer straddles the panel's left border, so it needs
  // its own rect to cover the few px that overhang onto the canvas.)
  function pointerCtx(cx, cy) {
    // An ITEM tab holds no world, so the panel can't be a coordinate context or
    // a drop target while one is showing — same answer as a minimized panel.
    // Without this a card dragged over the panel would join a tab that renders
    // nothing but its own owner, and vanish.
    if (!dock || dock.minimized || dockItemShowing()) return 'main';
    const inRect = (r) => cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom;
    return inRect(dockPanel.getBoundingClientRect()) ||
           inRect(dockResizer.getBoundingClientRect()) ? 'dock' : 'main';
  }
  // The world point under the pointer, respecting whichever window it is
  // over. THE cross-window drag primitive: a drag's delta math works in
  // world units, so dropping over the other window "just lands" there.
  function pointerWorld(e) { return ctxToWorld(pointerCtx(e.clientX, e.clientY), e.clientX, e.clientY); }

  function applyDockViewport() {
    const t = activeDockTab();
    if (!t) return;
    const v = t.viewport;
    dockWorld.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.zoom})`;
  }

  // ── Membership ──
  // The ACTIVE region's world rect — its "home view" for a fit. Only a region
  // has one: an item tab's node is laid out by the panel, so its x/y are a
  // parked canvas position and its measured box is the panel's width.
  function dockRegionRect(ownerId) {
    const oid = ownerId || (dock && dock.active);
    const d = oid && dockOwnsRegion(oid) && getNode(oid);
    return d ? { x: d.data.x, y: d.data.y, w: d.data.w, h: d.data.h } : null;
  }
  // Membership is STICKY, not geometric: each docked node carries an explicit
  // member list on its OWN record (`dockMembers` — real, synced content;
  // seeded from the region's contents at dock time for a frame, empty for an
  // item tab; joined by dropping over the panel or creating inside it; left by
  // dragging out). Geometry must not silently reassign nodes — the docked
  // region's canvas ghost is invisible, so a card created on the canvas over
  // those world coordinates would otherwise vanish into the panel.
  //
  // WHERE a member sits therefore never decides whether it is one, and there
  // used to be one exception: a reconcile pruned members whose centre had ended
  // up a full region-size beyond the rect, meaning to clean up after a reverted
  // cross-window drag. It ejected real work instead, and no tolerance can fix
  // it, because the panel is a free surface WITH ITS OWN CAMERA — pan it down
  // to reach empty space, drop a card there, and that card is legitimately
  // hundreds of world px outside a rect it was never required to sit in. Two
  // things made it look harmless for a long time: it needs a real box, and the
  // panel is display:none while renderAll prunes, so a RELOAD always kept the
  // member — only mid-session reconciles (undo/redo, a Drive pull) ejected it,
  // which reads as random. And the eject is destructive past undo: it rewrites
  // the list the snapshot would have restored.
  // Reverted drags need no help anyway: membership and position are both
  // content, so one undo restores both. What is left unrepaired is a merge
  // artifact (one device adds the member, the other moves the card on the
  // canvas) — the node then sits in the panel at odd coordinates, which Fit or
  // a pan finds and a drag undoes. Cheap to recover from, unlike deleted work.
  //
  // recomputeDockMembers rebuilds the id→tab index from the lists and
  // reparents/stows whatever changed. It still drops members that stopped being
  // valid at all — the node is gone, or it pinned itself to the chrome — and
  // that is an edit to SYNCED content made outside commit(), so the pull path
  // still has to version it (see applyPulledBoard).
  function recomputeDockMembers() {
    if (!dock && !dockMembers.size) return false;
    const before = new Map(dockMembers);
    dockMembers.clear();
    if (dock) {
      for (const t of dock.tabs) {
        const on = getNode(t.nodeId);
        const fd = on && on.data;
        // An item tab's owner is its own member and can't be filtered out of
        // itself — tabMembers prepends it, and the stored array (which is what
        // gets written back below) never contains it.
        const list = tabMembers(t.nodeId);
        const stored = (fd && fd.dockMembers) || [];
        const kept = list.filter((id) =>
          id === t.nodeId || !(!getNode(id) || isPinned(id) || isDockTab(id)));
        // write back the STORED shape (owner excluded) so a dropped id stays
        // dropped past this reconcile
        const keptStored = kept.filter((id) => id !== t.nodeId);
        if (fd && keptStored.length !== stored.length) fd.dockMembers = keptStored;
        for (const id of kept) if (!dockMembers.has(id)) dockMembers.set(id, t.nodeId);
      }
      // a docked-button assembly is one unit: buttons live where their root
      // lives — including buttons attached to a region tab's own frame, which
      // stow with it, and the tray under a docked CARD, which is the whole
      // reason a node tab's owner is an ordinary member: its buttons find it
      // in this map and follow it into the panel with no special case.
      for (const [bid, c] of Object.entries(board.cards)) {
        if (c.kind !== 'button' || !c.attachedTo) continue;
        const root = dockRoot(bid);
        if (dockMembers.has(root)) dockMembers.set(bid, dockMembers.get(root));
        else if (isDockTab(root)) dockMembers.set(bid, root);
        else dockMembers.delete(bid);
      }
    }
    // whether an id's home is an ITEM container — the render target changes with
    // it, so crossing this line needs a re-render, not just a reparent
    const itemHome = (owner) => owner !== undefined && !dockOwnsRegion(owner);
    let changed = false;
    for (const id of new Set([...before.keys(), ...dockMembers.keys()])) {
      if (before.get(id) === dockMembers.get(id)) continue;
      const el = nodeEls.get(id);
      if (el) {
        if (el.parentElement !== worldFor(id)) {
          if (board.iframes[id]) markIframeReloading(el);   // the move refetches the page
          worldFor(id).appendChild(el);
        }
        if (!dockMembers.has(id)) el.classList.remove('dock-stowed');   // back to the canvas
        // An item is sized by the panel and a canvas node by its own record, so
        // the renderer has to run again to drop (or restore) the inline box.
        // Reparenting alone would leave an embed at its stored width inside a
        // panel that is supposed to be deciding it.
        if (itemHome(before.get(id)) !== itemHome(dockMembers.get(id))) renderNodeNow(id);
      }
      redrawConnectionsFor(id);        // arrows re-route (or hide) across windows
      changed = true;
    }
    refreshDockStow();
    if (changed) scheduleFrameEval();  // embeds crossing in become panel-visible
    return changed;
  }
  // Explicit membership transitions (the ONLY ways in and out besides undock).
  // Membership is real content now — pure mutators; every call site commits
  // (some as their own gesture, some folded into a bigger one like paste/dup).
  function addToDockTab(ids, fid) {
    if (!dock) return;
    const target = fid || dock.active;
    const n = getNode(target);
    const c = n && n.data;
    if (!c || !Array.isArray(c.dockMembers)) return;
    // An ITEM tab is exactly one node — it has no free surface to join, and a
    // member added to one would be reparented into #dock-item and stack under
    // the owner. Its list stays empty for its whole docked life.
    if (!dockOwnsRegion(target)) return;
    // isDockTab covers a tab owner joining someone else's list: it is already
    // rendered as its own tab, and two homes is a fight the recompute can only
    // resolve arbitrarily.
    for (const id of ids) if (!c.dockMembers.includes(id) && !isDockTab(id) && !isPinned(id)) c.dockMembers.push(id);
  }
  function removeFromDock(ids) {
    if (!dock) return;
    const drop = new Set(ids);
    for (const t of dock.tabs) {
      const n = getNode(t.nodeId);
      const c = n && n.data;
      if (c && Array.isArray(c.dockMembers)) c.dockMembers = c.dockMembers.filter((id) => !drop.has(id));
    }
  }
  // Inactive tabs' members stay parented in the panel but invisible —
  // visibility (not display) so their geometry stays measurable.
  function refreshDockStow() {
    for (const [id, fid] of dockMembers) {
      const el = nodeEls.get(id);
      if (el) el.classList.toggle('dock-stowed', !dock || fid !== dock.active);
    }
  }

  // ── Open / close / switch / minimize ──
  // The owner's menu for a docked tab — rename, colors (tabs inherit the
  // owner's color everywhere), default view, undock, delete. Opened by
  // right-clicking the header pill or an edge-rail tab.
  function openDockTabMenu(e, fid) {
    e.preventDefault();
    e.stopPropagation();
    const n = getNode(fid);
    if (!n) return;
    const d = n.data;
    const isHome = !!d.homeView;
    const items = [];
    // Rename edits the header pill, and only a REGION has one — an item tab
    // hides that header, and its node's own title row is right there in the
    // panel to rename in place.
    if (dockOwnsRegion(fid)) {
      items.push({ label: 'Rename', action: () => { setActiveDockTab(fid); setDockMinimized(false); beginRename(dockActiveName); } });
    }
    items.push({ label: 'Fit to panel', action: () => { setActiveDockTab(fid); setDockMinimized(false); dockFitRegion(); } });
    // "home view" is a frame concept (see homeFrameId) — a node tab has no
    // region for the canvas to open onto
    if (isRegionTab(fid)) {
      items.push({
        label: (isHome ? '✓ ' : '') + 'Use as default view',
        action: () => {
          for (const c of Object.values(board.cards)) if (c.kind === 'frame') delete c.homeView;
          if (!isHome) d.homeView = true;
          commit();
        },
      });
    }
    items.push('sep');
    items.push({ swatches: true, current: d.color || null, onPick: (key) => setNodesColor([fid], key) });
    items.push('sep');
    items.push({ label: 'Undock', action: () => undockNode(fid) });
    items.push({ label: 'Delete ' + nodeKind(fid).toLowerCase(), danger: true, action: () => deleteNode(fid) });
    openContextMenu(e.clientX, e.clientY, items);
  }
  function syncDockPanel() {
    const open = !!dock;
    dockPanel.classList.toggle('hidden', !open || dock.minimized);
    dockRail.classList.toggle('hidden', !open);
    document.body.classList.toggle('docked', open && !dock.minimized);
    // canvas ghosts: a docked REGION is stowed entirely off the board view.
    // A node tab's owner is never given this class — it has no region to
    // anchor, so it renders in the panel as its own member instead.
    for (const el of world.querySelectorAll('.frame-node.frame-docked')) {
      if (!isDockTab(el.dataset.id)) el.classList.remove('frame-docked');
    }
    if (!open) { dockRail.innerHTML = ''; return; }
    for (const t of dock.tabs) {
      const el = isRegionTab(t.nodeId) && nodeEls.get(t.nodeId);
      if (el) el.classList.add('frame-docked');
    }
    const color = (id) => { const n = getNode(id); return n && n.data.color; };
    // which of the two containers is live — a world to look into, or the item
    // itself. This whole header stands down for an item (its node's own title
    // row is the one row), so its buttons only ever serve a region: Fit needs a
    // camera, and the link button stands in for a title tab stowed off canvas.
    const region = dockOwnsRegion(dock.active);
    dockPanel.classList.toggle('item-mode', !region);
    dockFitBtn.classList.toggle('hidden', !region);
    dockLinkBtn.classList.toggle('hidden', !region);
    document.documentElement.style.setProperty('--dock-w', dock.width + 'px');
    // the panel wears the active owner's color the way canvas nodes do:
    // tinted border + header wash, plain white text
    if (document.activeElement !== dockActiveName) dockActiveName.textContent = nodeTitle(dock.active);
    applyNodeColor(dockPanel, color(dock.active));
    // edge rail: one vertical tab per docked node, in that node's color
    dockRail.innerHTML = '';
    for (const t of dock.tabs) {
      const b = document.createElement('button');
      b.type = 'button';
      const active = t.nodeId === dock.active && !dock.minimized;
      b.className = 'dock-rail-tab' + (active ? ' active' : '');
      b.textContent = nodeTitle(t.nodeId);
      b.title = nodeTitle(t.nodeId);
      // the rail is rebuilt on every dock change, so setting these at creation
      // keeps them in sync with .active for free
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', active ? 'true' : 'false');
      applyNodeColor(b, color(t.nodeId));
      b.addEventListener('click', () => {
        if (dock.minimized) { setDockMinimized(false); setActiveDockTab(t.nodeId); }
        else if (dock.active === t.nodeId) setDockMinimized(true);   // toggle away
        else setActiveDockTab(t.nodeId);
      });
      b.addEventListener('contextmenu', (e) => openDockTabMenu(e, t.nodeId));
      dockRail.appendChild(b);
    }
  }
  function setActiveDockTab(fid) {
    if (!dock || dock.active === fid || !dock.tabs.some((t) => t.nodeId === fid)) return;
    dock.active = fid;
    refreshDockStow();
    for (const cid of connEls.keys()) drawConnection(cid);   // stowed arrows follow
    applyDockViewport();
    syncDockPanel();
    // Trays skip layout against a root with no box (an item tab hides
    // #dock-world), so buttons drawn meanwhile need it now that there is one.
    layoutAttachments();
    scheduleFrameEval();               // the incoming tab's embeds become visible
    commit({ viewportOnly: true });
    flushViewport();                   // this device's arrangement saves immediately
  }
  // Fit the active tab's contents into the panel (its "home view").
  function dockFitRegion() {
    const fr = dockRegionRect();   // null for an item tab — it always fills the panel
    const t = activeDockTab();
    if (!fr || !t || dock.minimized) return;
    const r = dockViewport.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const pad = 16;
    const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM,
      Math.min((r.width - pad * 2) / fr.w, (r.height - pad * 2) / fr.h)));
    t.viewport = {
      x: (r.width - fr.w * zoom) / 2 - fr.x * zoom,
      y: (r.height - fr.h * zoom) / 2 - fr.y * zoom,
      zoom,
    };
    applyDockViewport();
    commit({ viewportOnly: true });
  }
  function dockNode(nodeId) {
    const n = getNode(nodeId);
    if (!n || !isDockable(nodeId) || isPinned(nodeId)) return;
    if (isDockTab(nodeId)) { setDockMinimized(false); setActiveDockTab(nodeId); return; }
    const d = n.data;
    exitInteract();
    hydrateAll();                      // seeding needs every node's geometry
    // A region seeds its tab with what sits inside it NOW (center-in-rect);
    // from here on, membership changes only through explicit gestures. An item
    // tab starts empty and STAYS empty — the tab is the node (tabMembers), and
    // there is no free surface beside it for anything to join.
    const members = [];
    if (dockOwnsRegion(nodeId)) {
      for (const id of nodeEls.keys()) {
        if (id === nodeId || isDockTab(id) || isPinned(id) || inDock(id)) continue;
        const c = board.cards[id];
        if (c && c.kind === 'button' && c.attachedTo) continue;   // rides with its root
        const g = nodeGeom(id);
        if (!g) continue;
        const cx = g.x + g.w / 2, cy = g.y + g.h / 2;
        if (cx >= d.x && cx <= d.x + d.w && cy >= d.y && cy <= d.y + d.h) members.push(id);
      }
    } else {
      // it can't be a member of another tab AND a tab of its own
      removeFromDock([nodeId]);
    }
    d.dockMembers = members;            // real content: this node is now docked
    dock = deriveDockTabs(dock);
    dock.active = nodeId;
    dock.minimized = false;
    syncDockPanel();
    recomputeDockMembers();
    dockFitRegion();                   // regions only; an item needs no camera
    layoutAttachments();               // a tray leaves world layout for the panel's
    for (const cid of connEls.keys()) drawConnection(cid);   // stow states changed
    scheduleFrameEval();
    commit();                          // membership is content; docking undoes/syncs like any edit
    flushViewport();                   // …chrome (active tab) too, immediately: survive an abrupt reload
  }
  function undockNode(fid) {
    if (!dock) return;
    fid = fid || dock.active;
    const n = getNode(fid);
    const d = n && n.data;
    const region = dockOwnsRegion(fid);
    // The complete live occupant set. NOT the stored `dockMembers` array: that
    // omits buttons attached to a member (they ride with their root, so they
    // were never listed), and they have to be enclosed and moved like anything
    // else. Captured before recomputeDockMembers clears the index.
    const occupants = [...dockMembers.keys()].filter((id) => dockMembers.get(id) === fid);
    const members = occupants.filter((id) => id !== fid);
    // members may live anywhere around the region (free surface) — grow the
    // frame to CONTAIN them all before they land back on the canvas, so an
    // undocked frame always fully encloses its contents
    if (d && region) {
      const pad = 24;
      let minX = d.x, minY = d.y, maxX = d.x + d.w, maxY = d.y + d.h;
      for (const id of members) {
        const g = nodeGeom(id);
        if (!g) continue;
        minX = Math.min(minX, g.x - pad); minY = Math.min(minY, g.y - pad);
        maxX = Math.max(maxX, g.x + g.w + pad); maxY = Math.max(maxY, g.y + g.h + pad);
      }
      if (minX < d.x || minY < d.y || maxX > d.x + d.w || maxY > d.y + d.h) {
        d.x = Math.round(minX); d.y = Math.round(minY);
        d.w = Math.round(maxX - minX); d.h = Math.round(maxY - minY);
      }
    }
    if (d) delete d.dockMembers;        // real content: this node is no longer docked
    dock = deriveDockTabs(dock);
    recomputeDockMembers();            // that tab's nodes go back to the canvas
    syncDockPanel();                   // …and the panel closes, if that was the last tab
    // Re-render BEFORE measuring: an item was sized by the panel, so its box is
    // only its own again once the renderer has put its stored w/h back (and the
    // element is out of #dock-item, where CSS was overriding them).
    renderNodeNow(fid);
    layoutAttachments();               // a tray goes back to derived world x/y
    const f = nodeEls.get(fid);
    if (f) f.classList.remove('frame-docked');
    // Bring the contents to the user, not the camera to them. Called AFTER
    // syncDockPanel so visibleRect() knows whether the panel is still there.
    const rect = region ? { x: d.x, y: d.y, w: d.w, h: d.h } : nodeGeom(fid);
    if (rect) landInView(rect, region ? [fid, ...members] : occupants);
    for (const cid of connEls.keys()) drawConnection(cid);
    applyDockViewport();
    scheduleFrameEval();
    commit();                          // undocking is content now too
    flushViewport();
  }

  // An undocking tab's contents have to arrive somewhere the user can see. The
  // panel carries its own pan/zoom, so their world position is usually nowhere
  // near where the canvas happens to be looking — an undock that dropped them
  // off screen read as the contents having vanished. Moving the contents rather
  // than the camera keeps the user's place on the board, and matches what
  // unpinning a button already does (see unpinNode: "its old spot may be far
  // off"). The move is content — it syncs and rides the caller's commit as one
  // undo step with the rest of the undock. Any zoom change is view-only and
  // commits separately through setMainViewport.
  // `rect` is the box being landed (a frame's region, or a node tab's occupied
  // box) and `ids` is everything that travels with it.
  function landInView(rect, ids) {
    const r = visibleRect();
    const v = board.viewport;
    // Already sitting fully in view? Leave both the board and the camera be —
    // no sense dirtying content to nudge what the user is looking at.
    const sx = rect.x * v.zoom + v.x, sy = rect.y * v.zoom + v.y;
    if (sx >= r.x && sy >= r.y &&
        sx + rect.w * v.zoom <= r.x + r.w && sy + rect.h * v.zoom <= r.y + r.h) return;

    // Rigid translation: everything shifts by one delta, so relative layout
    // (and every arrow between them) is preserved exactly.
    const dx = Math.round((r.x + r.w / 2 - v.x) / v.zoom - (rect.x + rect.w / 2));
    const dy = Math.round((r.y + r.h / 2 - v.y) / v.zoom - (rect.y + rect.h / 2));
    if (dx || dy) {
      rect.x += dx; rect.y += dy;
      for (const id of ids) {
        const n = getNode(id);
        if (n) { n.data.x += dx; n.data.y += dy; }
      }
      for (const id of ids) renderNodeNow(id);
      layoutAttachments();      // attached buttons re-derive from their moved host
    }

    // Too big for the view at this zoom? Pull back just far enough. Never
    // zooms IN: a small region shouldn't commandeer the zoom the user chose.
    const pad = 24;
    const fit = Math.min(r.w / (rect.w + pad * 2), r.h / (rect.h + pad * 2));
    if (fit >= v.zoom) return;
    const zoom = Math.max(MIN_ZOOM, fit);
    setMainViewport(
      r.x + r.w / 2 - (rect.x + rect.w / 2) * zoom,
      r.y + r.h / 2 - (rect.y + rect.h / 2) * zoom,
      zoom);
  }

  function setDockMinimized(min) {
    if (!dock || dock.minimized === !!min) return;
    dock.minimized = !!min;
    syncDockPanel();
    if (!min) layoutAttachments();     // trays skipped while it measured 0 — see setActiveDockTab
    scheduleFrameEval();               // embeds pause/resume with visibility
    commit({ viewportOnly: true });
    flushViewport();
  }

  // ── Panel chrome wiring ──
  dockFitBtn.addEventListener('click', () => dockFitRegion());
  dockLinkBtn.addEventListener('click', (e) => { if (dock) copyNodeLink(dock.active, e.currentTarget); });
  document.getElementById('dockMinBtn').addEventListener('click', () => setDockMinimized(true));
  document.getElementById('dockUndockBtn').addEventListener('click', () => undockNode());
  // header title: rename inline, right-click = the owner's menu
  dockActiveName.addEventListener('contextmenu', (e) => { if (dock) openDockTabMenu(e, dock.active); });
  makeRenamable(dockActiveName, {
    viaDblclick: true,               // double-click the pill name to rename too
    // Only a REGION shows this pill (an item tab hides the whole header — its
    // node's own title row is the one row), and a frame always has a title
    // field, so there is no snippet-named owner to write a title onto here.
    onCommit: (text) => {
      const id = dock && dock.active;
      const n = id && getNode(id);
      if (!n || !dockOwnsRegion(id)) { syncDockPanel(); return; }
      n.data.title = text.trim();
      if (nodeEls.has(id)) renderNodeNow(id);   // hidden el keeps its label in sync
      commit();
      syncDockPanel();
    },
  });
  // width resizer on the panel's left edge
  dockResizer.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !dock) return;
    e.preventDefault();
    const pid = e.pointerId;
    const startX = e.clientX, startW = dock.width;
    // Capture, or an embed in interact mode under the pointer swallows the
    // moves and — worse — the release, leaving the width tracking a mouse with
    // no button held. Captured events still bubble to the window listeners.
    try { dockResizer.setPointerCapture(pid); } catch { /* synthetic pointer */ }
    const onMove = (ev) => {
      if (ev.pointerId !== pid) return;
      dock.width = Math.max(260, Math.min(innerWidth * 0.7, startW + (startX - ev.clientX)));
      document.documentElement.style.setProperty('--dock-w', dock.width + 'px');
    };
    const onUp = (ev) => {
      if (ev.pointerId !== pid) return;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      dockResizer.removeEventListener('lostpointercapture', onUp);
      commit({ viewportOnly: true });
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    // losing capture any other way is a release too, so the drag can't stick
    dockResizer.addEventListener('lostpointercapture', onUp);
  });

  // ════════════════════════════════════════════════════════
  //  FRAME NODE — a named region of the board (Miro-style frame): sits behind
  //  everything, its interior is click-through, and only the title tab and
  //  resize handle are interactive. Linkable like any node (deep links,
  //  buttons, ⌘K). data: { kind:'frame', x, y, w, h, title, moveContents? }.
  // ════════════════════════════════════════════════════════
  function renderFrameNode(id) {
    const data = board.cards[id];
    let el = nodeEls.get(id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'node frame-node';
      el.dataset.id = id;
      // Edge/corner handles come before the tab so the tab paints over the
      // north strip where they meet. SE keeps its own class (the visible
      // bracket other corners mirror via .edge-*).
      el.innerHTML = `
        ${['n', 's', 'e', 'w', 'nw', 'ne', 'sw'].map((d) =>
          `<div class="frame-edge edge-${d}" data-dir="${d}"></div>`).join('')}
        <div class="frame-tab">
          <span class="frame-name" title="Double-click to rename" spellcheck="false"></span>
          <button class="copy-link icon-btn" title="Copy link to this frame"><span class="icon icon-tag"></span></button>
        </div>
        <div class="frame-resize" data-dir="se" title="Resize"></div>`;
      worldFor(id).appendChild(el);
      nodeEls.set(id, el);
      wireFrameNode(id, el);
      // no ports: arrows connect ideas, not regions
    }
    el.style.left = data.x + 'px';
    el.style.top = data.y + 'px';
    el.style.width = data.w + 'px';
    el.style.height = data.h + 'px';
    applyNodeColor(el, data.color);
    el.classList.toggle('frame-docked', isDockTab(id));
    const nameEl = el.querySelector('.frame-name');
    if (document.activeElement !== nameEl) nameEl.textContent = data.title || 'Frame';
    return el;
  }

  function wireFrameNode(id, el) {
    el.addEventListener('pointerdown', (e) => nodePointerSelect(id, e), true);

    const tab = el.querySelector('.frame-tab');
    const nameEl = el.querySelector('.frame-name');
    tab.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      if (nameEl.isContentEditable) return;
      // while docked, the region's coordinates anchor the panel's contents —
      // moving or resizing it would eject everything; undock first
      if (isDockTab(id)) return;
      startNodeDrag(id, el, e);
    });
    makeRenamable(nameEl, {
      onInput: (v) => { if (!board.cards[id]) return; board.cards[id].title = v; commit({ coalesce: true, affects: { ids: [id], color: false } }); },
      onCommit: (v) => { if (!board.cards[id]) return; board.cards[id].title = v; renderFrameNode(id); commit(); },
    });
    el.querySelector('.copy-link').addEventListener('click', (e) => {
      e.stopPropagation();
      copyNodeLink(id, e.currentTarget);
    });

    makeBoxResizable(id, el, {
      selector: '.frame-edge, .frame-resize',
      minW: 200, minH: 140,
      blocked: () => isDockTab(id),   // docked: rect is the panel's anchor
      onResize: () => redrawConnectionsFor(id),
    });
  }

  // ── 8-way box resize, shared by frames and image nodes. (The embed node's
  // single-corner makeResizable stays separate: it re-lays out a live page on
  // every move, and it resizes a board.iframes record, not a card.) ──
  function makeBoxResizable(id, el, opts) {
    for (const handle of el.querySelectorAll(opts.selector)) {
      handle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        if (opts.blocked && opts.blocked()) return;
        e.preventDefault();
        e.stopPropagation();
        selectNode(id);
        const dir = handle.dataset.dir;
        const data = board.cards[id];
        if (!data) return;
        const start = pointerWorld(e);
        const pid = e.pointerId;
        const o = { x: data.x, y: data.y, w: data.w, h: data.h };
        const aspect = o.w / Math.max(1, o.h);
        let moved = false;
        if (opts.onStart) opts.onStart();
        const onMove = (ev) => {
          if (ev.pointerId !== pid) return;
          const now = pointerWorld(ev);
          const dx = now.x - start.x, dy = now.y - start.y;
          // One aspect ratio to hold for this frame of the drag, or null for a
          // free rect — the caller decides from the direction and the live
          // modifier state, so "which key means what" lives with the node type
          // rather than in here. The dominant delta drives the other dimension,
          // so the pointer stays on the edge it grabbed.
          const lock = opts.lockAspect ? opts.lockAspect(ev, dir, aspect) : null;
          // Measure the drag from a rect that ALREADY holds the ratio. A locked
          // drag can only ever land on its own ratio, so deltas taken from a free
          // starting rect spend their opening stretch walking to it and buy
          // nothing: hold the square lock on a 240×120 crop window and the box has
          // to become 120×120, so the first 120px of horizontal drag lands on
          // 120×120 whichever way it goes — both directions identical, the handle
          // dead — while the other axis, already on ratio, tracks the pointer from
          // the first pixel. One axis live and one numb is the report this came
          // from. `base` is the largest ratio-holding rect INSIDE the start, so the
          // snap to ratio happens once, up front, and every pixel after it moves
          // something. (Unlocked, and on an ordinary resize where the lock IS the
          // box's own ratio, base is the start — nothing changes.)
          const base = !lock || Math.abs(o.w - o.h * lock) < 0.5 ? o
            : o.w > o.h * lock ? { w: o.h * lock, h: o.h } : { w: o.w, h: o.w / lock };
          let w = dir.includes('e') ? base.w + dx : dir.includes('w') ? base.w - dx : base.w;
          let h = dir.includes('s') ? base.h + dy : dir.includes('n') ? base.h - dy : base.h;
          // What the pointer asked for on each axis independently, kept aside
          // before the ratio lock overwrites one of them: a clamp that finds the
          // dominant axis blocked needs to know what the OTHER axis wanted, or
          // that half of the movement is simply lost (see clampCropBox).
          const want = { w, h };
          if (lock) {
            if (Math.abs(w - base.w) >= Math.abs(h - base.h)) h = w / lock; else w = h * lock;
            // Floor the PAIR, not each axis: clamping one side up to the minimum on
            // its own breaks the very ratio the user is holding a key to keep, so a
            // locked crop dragged down to the limit would go square on them. The
            // floor is the smallest rect ON this ratio that clears both minimums —
            // a rect rather than a scale factor because a drag that runs the size
            // straight through zero has no factor to give.
            const fw = Math.max(opts.minW, opts.minH * lock);
            if (!(w >= fw)) { w = fw; h = fw / lock; }   // !( ) so NaN floors too
          }
          data.w = Math.max(opts.minW, Math.round(w));
          data.h = Math.max(opts.minH, Math.round(h));
          // West/north sides move x/y with the size so the opposite edge stays
          // pinned (a frame's contents keep their world positions).
          if (dir.includes('w')) data.x = o.x + o.w - data.w;
          if (dir.includes('n')) data.y = o.y + o.h - data.h;
          // One bag rather than a positional tail: this list has grown twice, and
          // both times a wrapper that named its parameters silently dropped the new
          // one — a fix that then looked like it did nothing at all.
          if (opts.clamp) opts.clamp(data, o, { dir, lock, want, base });
          el.style.left = data.x + 'px';
          el.style.top = data.y + 'px';
          el.style.width = data.w + 'px';
          el.style.height = data.h + 'px';
          if (opts.onResize) opts.onResize(data);
          moved = true;
        };
        const onUp = (ev) => {
          if (ev.pointerId !== pid) return;
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onUp);
          if (opts.onEnd) opts.onEnd();
          if (moved) commit();
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
      });
    }
  }

  function createFrameNode(worldX, worldY, opts) {   // opts: see createCard
    const id = newId('c_');
    board.cards[id] = { kind: 'frame', x: Math.round(worldX), y: Math.round(worldY), w: 640, h: 400, title: 'Frame' };
    if (opts && opts.intoDock) addToDockTab([id]);
    commit();
    const el = renderCard(id);
    selectNode(id);
    beginRename(el.querySelector('.frame-name'));
    return id;
  }

  // The frame marked (via right-click) as the board's default view — what the
  // Reset button frames instead of snapping to the origin. Stored as a field
  // ON the frame's record, never a top-level board field: top-level fields are
  // dropped by deployed clients' mergeBoards (see ARCHITECTURE.md). Lowest id
  // wins if a merge ever leaves two frames flagged, so every device agrees.
  function homeFrameId() {
    let best = null;
    for (const [id, c] of Object.entries(board.cards)) {
      if (c.kind === 'frame' && c.homeView && (!best || id < best)) best = id;
    }
    return best;
  }

  // Ids of nodes sitting fully inside the frame's rectangle — what a
  // "moves its contents" frame carries along when dragged.
  function frameContents(frameId) {
    hydrateAll();          // carries DATA along on drag — must see every node
    const fg = nodeGeom(frameId);
    if (!fg) return [];
    const out = [];
    // Only the frame's own window — the canvas, or the one panel tab it sits in.
    // A docked tab's members keep world coordinates (stowed, not moved), so a
    // canvas frame overlapping that spot used to sweep them out of the panel;
    // and a docked frame's own hidden canvas element is chrome, not content.
    const home = dockMembers.get(frameId);
    for (const nid of nodeEls.keys()) {
      if (nid === frameId || dockMembers.get(nid) !== home || isDockTab(nid)) continue;
      const g = nodeGeom(nid);
      if (g && g.x >= fg.x && g.y >= fg.y && g.x + g.w <= fg.x + fg.w && g.y + g.h <= fg.y + fg.h) out.push(nid);
    }
    return out;
  }

  // ════════════════════════════════════════════════════════
  //  IMAGE NODE — a picture as a node in its own right, rather than a card that
  //  happens to contain one. A `kind` on the cards collection like buttons and
  //  frames (never a new collection — see ARCHITECTURE.md → Node kinds).
  //  data: { kind:'image', x, y, w, h, asset, title? }.
  //
  //  w/h are the DISPLAY box in world px, independent of the asset's own pixels.
  //  That independence is not laziness: an asset id's bytes are immutable —
  //  every device that has them keeps them, and Drive copies are never reaped —
  //  so re-encoding on resize would mint a new id and strand the old bytes.
  //  Nothing the user does to an image node ever touches the stored bytes.
  //
  //  A card body can still hold an inline `<img>` (paste while editing text);
  //  the two paths share the asset store and nothing else.
  // ════════════════════════════════════════════════════════
  const IMAGE_MAX_DISPLAY = 360;      // world px, longest edge of a fresh image
  const IMAGE_MIN_SIZE = 24;
  const ASSET_ID_RE = /^a_[a-z0-9]{4,64}$/;

  // Shape masks. A mask, emphatically — nothing is removed from the picture, so
  // switching back to Rectangle restores all of it. The geometry lives in CSS
  // (one `--clip` per shape, keyed on data-shape), which is what lets the
  // context menu's preview chips and the node itself share one definition
  // instead of drifting apart. This list is the closed set of valid keys:
  // board content is untrusted, and only a key from here reaches the DOM.
  // `ratio` is the box w/h at which the shape comes out REGULAR — a true circle,
  // an equilateral triangle — which is what a modifier held during a crop locks
  // to. It isn't 1 for every shape: the polygons are percentages of the box, and
  // an equilateral triangle (or a regular hexagon, by the same construction) is
  // √3/2 as tall as it is wide.
  //
  // Removing a key here is safe and needs no migration: imageShape() falls back
  // to 'rect' for anything not in this list, so a board that still stores a
  // retired shape shows the whole picture rather than a broken mask.
  const EQUILATERAL = 2 / Math.sqrt(3);
  const IMAGE_SHAPES = [
    { key: 'rect', label: 'Rectangle', ratio: 1 },
    { key: 'round', label: 'Rounded', ratio: 1 },
    { key: 'circle', label: 'Circle', ratio: 1 },
    { key: 'triangle', label: 'Triangle', ratio: EQUILATERAL },
    { key: 'diamond', label: 'Diamond', ratio: 1 },
    { key: 'hexagon', label: 'Hexagon', ratio: EQUILATERAL },
  ];
  const imageShape = (data) =>
    (IMAGE_SHAPES.some((s) => s.key === data.shape) ? data.shape : 'rect');
  const shapeRatio = (data) =>
    (IMAGE_SHAPES.find((s) => s.key === imageShape(data)) || { ratio: 1 }).ratio;

  function setImagesShape(ids, key) {
    let changed = false;
    for (const id of ids) {
      const d = board.cards[id];
      if (!d || d.kind !== 'image' || imageShape(d) === key) continue;
      if (key === 'rect') delete d.shape; else d.shape = key;
      renderImageNode(id);
      changed = true;
    }
    if (changed) commit();
  }

  // Starting box for an asset, never upscaling: a 16×16 favicon should arrive
  // at 16×16, not blown up to 360 wide.
  function imageBox(rec) {
    const w = rec.w || IMAGE_MAX_DISPLAY, h = rec.h || IMAGE_MAX_DISPLAY;
    const scale = Math.min(1, IMAGE_MAX_DISPLAY / Math.max(w, h));
    return { w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) };
  }

  function renderImageNode(id) {
    const data = board.cards[id];
    let el = nodeEls.get(id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'node image-node';
      el.dataset.id = id;
      // The bar sits outside the box (above it), so it stays legible on a
      // 24px-tall image and never covers the picture it describes.
      // .image-shade exists only to cast the shadow: a filter and a clip-path on
      // the SAME element would have the clip cut the shadow away (filters paint
      // before clipping), so the shadow has to sit one level out from .image-clip.
      el.innerHTML = `
        <div class="image-shade"><div class="image-clip"><img class="image-src" alt="" draggable="false"></div></div>
        <div class="image-bar">
          <span class="image-label" title="Double-click to rename" spellcheck="false"></span>
          <button class="copy-link icon-btn" title="Copy link to this image" aria-label="Copy link to this image"><span class="icon icon-tag"></span></button>
          <button class="card-delete icon-btn" title="Delete image" aria-label="Delete image"><span class="icon icon-delete"></span></button>
        </div>
        ${['n', 's', 'e', 'w'].map((d) =>
          `<div class="image-handle handle-${d}" data-dir="${d}"></div>`).join('')}
        ${['nw', 'ne', 'sw', 'se'].map((d) =>
          `<div class="image-handle image-corner corner-${d}" data-dir="${d}"></div>`).join('')}`;
      worldFor(id).appendChild(el);
      nodeEls.set(id, el);
      wireImageNode(id, el);
      addPorts(el, id);
    }
    el.style.left = data.x + 'px';
    el.style.top = data.y + 'px';
    el.style.width = (data.w || IMAGE_MAX_DISPLAY) + 'px';
    el.style.height = (data.h || IMAGE_MAX_DISPLAY) + 'px';
    el.dataset.shape = imageShape(data);
    applyNodeColor(el, data.color);
    applyNodeZ(el, data);
    const labelEl = el.querySelector('.image-label');
    if (document.activeElement !== labelEl) labelEl.textContent = data.title || '';
    applyCropStyle(el, data);
    hydrateImageNode(el, data);
    if (cropId === id) layoutCrop(id);
    return el;
  }

  // The image node's half of the asset contract — hydrateAssets() does this job
  // for images inside card bodies. Idempotent: a node re-renders on every pull,
  // merge and undo, and the record only ever holds the id.
  function hydrateImageNode(el, data) {
    const img = el.querySelector('.image-src');
    img.alt = data.title || '';
    const aid = ASSET_ID_RE.test(data.asset || '') ? data.asset : '';
    if (img.dataset.assetLoaded && img.dataset.assetLoaded !== aid) {
      img.removeAttribute('src');                 // a merge repointed the node
      delete img.dataset.assetLoaded;
    }
    if (!aid) { el.classList.add('asset-missing'); return; }
    if (img.dataset.assetLoaded === aid) return;
    ASSETS.url(aid).then((u) => {
      if (!img.isConnected || (board.cards[el.dataset.id] || {}).asset !== aid) return;
      if (u) { img.src = u; img.dataset.assetLoaded = aid; el.classList.remove('asset-missing'); }
      // No bytes on this device: a board synced ahead of its images, or an
      // evicted store. The box is stored, so the placeholder holds the layout —
      // and assetLoaded stays unset so a later render tries again.
      else el.classList.add('asset-missing');
    });
  }

  function wireImageNode(id, el) {
    el.addEventListener('pointerdown', (e) => {
      // Mid-crop, Shift/Ctrl/Cmd mean "keep the shape regular" — they must not
      // ALSO toggle this node out of the selection on the way past.
      if (cropId === id) { if (!selectedNodes.has(id)) selectNode(id); return; }
      nodePointerSelect(id, e);
    }, true);
    // No header: there's no text to place a caret in, so the picture itself is
    // the drag surface. Handles and bar buttons opt out.
    el.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button, .image-handle')) return;
      if (el.querySelector('.image-label').isContentEditable) return;
      if (cropId === id) startCropPan(id, el, e);   // the window pans; the node stays put
      else startNodeDrag(id, el, e);
    });
    // Double-click to crop, matching "double-click an embed to use it": the
    // gesture for "work inside this node" rather than with it.
    el.addEventListener('dblclick', (e) => {
      if (e.target.closest('button, .image-handle')) return;
      e.stopPropagation();
      if (cropId !== id) enterCrop(id);
    });

    const labelEl = el.querySelector('.image-label');
    makeRenamable(labelEl, {
      onInput: (v) => { if (!board.cards[id]) return; board.cards[id].title = v; commit({ coalesce: true, affects: { ids: [id], color: false } }); },
      onCommit: (v) => {
        if (!board.cards[id]) return;
        // Absent, not empty: the label doubles as the image's alt text, and an
        // empty string is the correct alt for a decorative image.
        if (v) board.cards[id].title = v; else delete board.cards[id].title;
        renderImageNode(id);
        commit();
      },
    });

    const copyBtn = el.querySelector('.copy-link');
    copyBtn.addEventListener('click', (e) => { e.stopPropagation(); copyNodeLink(id, copyBtn); });
    el.querySelector('.card-delete').addEventListener('click', (e) => { e.stopPropagation(); deleteNode(id); });

    makeBoxResizable(id, el, {
      selector: '.image-handle',
      minW: IMAGE_MIN_SIZE, minH: IMAGE_MIN_SIZE,
      // Two different jobs for the modifier, because the default differs:
      //
      // Resizing, the proportions are already held (that's what you want 99% of
      // the time), so the modifier RELEASES them for a deliberate stretch.
      // Cropping, the rect has to be free — most crops anyone wants are a
      // different shape from the original — so the modifier CONSTRAINS instead,
      // to whatever makes the current mask regular: a circle actually round, a
      // triangle equilateral. Any of Shift/Ctrl/Cmd, since which one it is isn't
      // worth remembering (and Ctrl-drag is a right-click on a Mac trackpad).
      lockAspect: (ev, dir, boxAspect) => {
        const mod = ev.shiftKey || ev.ctrlKey || ev.metaKey;
        if (cropId === id) return mod ? shapeRatio(board.cards[id]) : null;
        return dir.length === 2 && !mod ? boxAspect : null;
      },
      clamp: (...args) => { if (cropId === id) clampCropBox(...args); },
      onResize: () => {
        if (cropId === id) updateCrop(id);
        redrawConnectionsFor(id);
      },
      // Hold the mode for the length of the gesture — see exitCrop().
      onStart: () => { cropBusy = cropId === id; },
      onEnd: () => { cropBusy = false; },
    });
  }

  // ── Crop. Non-destructive, like the shape masks: `crop` is a source rect in
  // 0..1 of the asset and the bytes are never touched.
  //
  // The whole model is two rects. The node box is a WINDOW; the GHOST is where
  // the whole picture would sit if the window showed all of it. `crop` is
  // re-derived from the pair on every frame, and each gesture moves exactly one
  // of them: a handle drag moves the box (the edge you pull is the edge you meant
  // to move), a drag inside moves the ghost (the picture slides, the node stays
  // put on the board). Nothing else to keep in step, no accept step to get wrong,
  // and every crop drag is an ordinary undoable edit like any other. ──
  const FULL_CROP = { x: 0, y: 0, w: 1, h: 1 };
  const CROP_Z = '60';
  let cropId = null;      // which image node is in crop mode (runtime only)
  let cropGhost = null;   // its whole-picture rect in world px, fixed while cropping
  let cropBusy = false;   // a crop gesture is in flight and owns the mode
  const round4 = (n) => Math.round(n * 1e4) / 1e4;

  // Board content is untrusted, and a `w` of 0 (or of "0") divides into an
  // infinitely wide image — so read the rect defensively rather than trust it.
  function cropRect(data) {
    const c = data && data.crop;
    if (!c || typeof c !== 'object') return FULL_CROP;
    const num = (v, dflt) => (typeof v === 'number' && isFinite(v) ? v : dflt);
    const w = Math.min(1, Math.max(0.01, num(c.w, 1)));
    const h = Math.min(1, Math.max(0.01, num(c.h, 1)));
    return {
      w, h,
      x: Math.min(1 - w, Math.max(0, num(c.x, 0))),
      y: Math.min(1 - h, Math.max(0, num(c.y, 0))),
    };
  }

  // The crop rect maps onto the node box, so the <img> is sized as a multiple of
  // that box and offset by the rect's origin. Percentages throughout, which is
  // what lets a later resize rescale the framing with no JS at all.
  function applyCropStyle(el, data) {
    const img = el.querySelector('.image-src');
    const c = cropRect(data);
    img.style.width = round4(100 / c.w) + '%';
    img.style.height = round4(100 / c.h) + '%';
    img.style.left = round4(-100 * c.x / c.w) + '%';
    img.style.top = round4(-100 * c.y / c.h) + '%';
  }

  function enterCrop(id) {
    const data = board.cards[id];
    if (!data || data.kind !== 'image') return;
    exitCrop();
    const el = nodeEls.get(id);
    if (!el) return;
    const c = cropRect(data);
    // Derived ONCE and then held: re-deriving per frame would chase the very box
    // the user is dragging, and the picture would slide out from under them.
    const gw = data.w / c.w, gh = data.h / c.h;
    cropGhost = { x: data.x - c.x * gw, y: data.y - c.y * gh, w: gw, h: gh };
    cropId = id;
    selectNode(id);
    el.classList.add('cropping');
    applyNodeZ(el, data);          // the ghost spills outside the box; keep it above
    layoutCrop(id);
  }

  function exitCrop() {
    // A gesture owns the mode until it ends. Every hook in a crop drag reads
    // `cropId` per frame, so anything that dropped the mode mid-drag turned that
    // same drag into a plain resize under the user's hand — the box scaling the
    // picture instead of cropping it, halfway through.
    if (cropBusy || !cropId) return;
    const el = nodeEls.get(cropId);
    const data = board.cards[cropId];
    cropId = null;
    cropGhost = null;
    if (!el) return;
    el.classList.remove('cropping');
    const layer = el.querySelector('.crop-layer');
    if (layer) layer.remove();
    if (data) applyNodeZ(el, data); else el.style.zIndex = '';   // stacking back to the record
  }

  // Place the ghost layer behind the box. Re-run on every frame of a crop
  // gesture: the layer is positioned relative to a box that is itself moving.
  function layoutCrop(id) {
    const el = nodeEls.get(id);
    const data = board.cards[id];
    if (!el || !data || !cropGhost) return;
    let layer = el.querySelector('.crop-layer');
    if (!layer) {
      layer = document.createElement('div');
      layer.className = 'crop-layer';
      layer.innerHTML = '<img class="crop-ghost" alt="" draggable="false">' +
        '<span class="crop-hint">drag to crop · ⇧ keeps the shape regular · Esc when done</span>';
      el.insertBefore(layer, el.firstChild);      // painted UNDER the bright window
    }
    const ghostImg = layer.querySelector('.crop-ghost');
    const src = el.querySelector('.image-src').getAttribute('src');
    if (src && ghostImg.getAttribute('src') !== src) ghostImg.src = src;
    layer.style.left = (cropGhost.x - data.x) + 'px';
    layer.style.top = (cropGhost.y - data.y) + 'px';
    layer.style.width = cropGhost.w + 'px';
    layer.style.height = cropGhost.h + 'px';
  }

  // Box vs. the pinned ghost IS the crop rect, by definition — so a gesture only
  // has to move the box and call this.
  function updateCrop(id) {
    const data = board.cards[id];
    if (!data || !cropGhost) return;
    // Through the same reader the render path uses, so pixel rounding can't leave
    // a hair of negative x in a record — one normalizer, not two.
    const c = cropRect({ crop: {
      x: (data.x - cropGhost.x) / cropGhost.w,
      y: (data.y - cropGhost.y) / cropGhost.h,
      w: data.w / cropGhost.w,
      h: data.h / cropGhost.h,
    } });
    // "The whole picture" is the ABSENCE of the field, not {0,0,1,1}: one less
    // thing in the JSON, and one less field for a merge to conflict over.
    if (c.x <= 0 && c.y <= 0 && c.w >= 1 && c.h >= 1) delete data.crop;
    else data.crop = { x: round4(c.x), y: round4(c.y), w: round4(c.w), h: round4(c.h) };
    applyCropStyle(nodeEls.get(id), data);
    layoutCrop(id);
  }

  // Keep a crop gesture inside the ghost.
  //
  // The whole job is to bound the SIZE by the room left between the ANCHORED
  // edge and the picture, then place the box from that anchor. The anchor is the
  // edge the user isn't dragging, and it must never travel: bounding against the
  // ghost's full width instead lets the box grow past the anchor and get shoved
  // back inside, so overshooting the picture dragged the opposite edge along with
  // it — and pulling back walked it home again, which reads exactly like the crop
  // snapping to where it started.
  //
  // (It can't undershoot the minimum size: the box began inside the ghost, so the
  // room from an anchored edge is at least the box's own size.)
  function clampCropBox(data, o, { dir, lock, want, base }) {
    const g = cropGhost;
    if (!g) return;
    const maxW = dir.includes('w') ? o.x + o.w - g.x : g.x + g.w - o.x;
    const maxH = dir.includes('n') ? o.y + o.h - g.y : g.y + g.h - o.y;
    if (lock) {
      // Scale both by one factor — capping the overshooting side alone would
      // break the very ratio the user is holding a key to keep, in either
      // direction (see the paired floor in makeBoxResizable).
      // Same paired floor as the drag itself, and it has to come first: the
      // re-drive below can hand this a size the pointer ran past zero, and a
      // negative one would come back out of `s` scaled UP.
      const fw = Math.max(IMAGE_MIN_SIZE, IMAGE_MIN_SIZE * lock);
      const floor = () => ({ w: fw, h: fw / lock });
      const fit = (w, h) => {
        if (!(w > 0) || !(h > 0)) return floor();
        const s = Math.min(1, maxW / w, maxH / h);
        w *= s; h *= s;
        return w >= fw ? { w, h } : floor();
      };
      let r = fit(data.w, data.h);
      // That single factor has a failure mode of its own. The ratio is driven by
      // whichever axis the pointer moved MOST; if that axis is already flush
      // against the picture, scaling back to fit lands on exactly the size we
      // started at — so the drag does nothing at all, and the movement on the
      // other axis (which may have had plenty of room) is thrown away with it.
      // That is what made the four mixed diagonals — pushing one edge out while
      // pulling the other in — dead handles, but only with the modifier held.
      // So when the dominant axis has nowhere to go, re-drive from the other one.
      //
      // "Where we started" is the ratio-holding BASE, not the raw starting rect:
      // measured against a free rect the test never fires on a non-square window,
      // because the ratio snap alone already changed the size.
      const stuck = (v) => Math.round(v.w) === Math.round(base.w) && Math.round(v.h) === Math.round(base.h);
      if (want && stuck(r)) {
        const alt = Math.abs(want.w - base.w) >= Math.abs(want.h - base.h)
          ? fit(want.h * lock, want.h)      // width was driving, and it's pinned
          : fit(want.w, want.w / lock);
        if (!stuck(alt)) r = alt;           // still nothing to give: leave it pinned
      }
      data.w = r.w;
      data.h = r.h;
    } else {
      data.w = Math.min(data.w, maxW);
      data.h = Math.min(data.h, maxH);
    }
    data.w = Math.round(data.w);
    data.h = Math.round(data.h);
    data.x = Math.round(dir.includes('w') ? o.x + o.w - data.w : o.x);
    data.y = Math.round(dir.includes('n') ? o.y + o.h - data.h : o.y);
  }

  // Slide the picture under the window — what dragging means while cropping.
  //
  // This moves the GHOST, not the box: the node stays exactly where the user put
  // it on the board while they reframe what's inside it. (A handle drag is the
  // other way round — there the box moves and the picture holds still, because
  // the edge you pull is the edge you meant to move.)
  function startCropPan(id, el, e) {
    if (e.button !== 0) return;
    e.preventDefault();
    const data = board.cards[id];
    const g = cropGhost;
    if (!data || !g) return;
    const start = pointerWorld(e);
    const pid = e.pointerId;
    const o = { x: g.x, y: g.y };
    let moved = false;
    cropBusy = true;
    const onMove = (ev) => {
      if (ev.pointerId !== pid) return;
      const now = pointerWorld(ev);
      // The window has to stay over the picture: the ghost can't slide past the
      // box's near edge, nor pull its far edge inside it.
      g.x = Math.min(data.x, Math.max(data.x + data.w - g.w, o.x + now.x - start.x));
      g.y = Math.min(data.y, Math.max(data.y + data.h - g.h, o.y + now.y - start.y));
      updateCrop(id);
      moved = true;
    };
    const onUp = (ev) => {
      if (ev.pointerId !== pid) return;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      cropBusy = false;
      if (moved) commit();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  // Keyboard pan: the arrows' step, applied to the ghost. The sign is inverted
  // because the arrow names what you want to SEE more of — press Right and the
  // window looks further right, so the picture under it slides left.
  function nudgeCrop(dx, dy) {
    const data = board.cards[cropId];
    const g = cropGhost;
    if (!data || !g) return;
    g.x = Math.min(data.x, Math.max(data.x + data.w - g.w, g.x - dx));
    g.y = Math.min(data.y, Math.max(data.y + data.h - g.h, g.y - dy));
    updateCrop(cropId);
    commit({ coalesce: true, affects: { ids: [cropId], color: false } });   // a burst is one step
  }

  // Clicking away is "done", the same as every other in-place editor here. The
  // ghost layer takes no pointer events, so a click on the dimmed surround
  // counts as away — which is what it looks like.
  document.addEventListener('pointerdown', (e) => {
    if (!cropId) return;
    const el = nodeEls.get(cropId);
    const inMenu = e.target.closest && e.target.closest('#context-menu');
    if (inMenu || (el && el.contains(e.target))) return;
    // A press this far away means nothing of ours is mid-drag, so the mode can
    // always be left this way even if a gesture never saw its pointerup.
    cropBusy = false;
    exitCrop();
  }, true);

  function createImageNode(worldX, worldY, rec, opts) {   // opts: see createCard
    const id = newId('c_');
    const box = imageBox(rec);
    board.cards[id] = {
      kind: 'image', x: Math.round(worldX), y: Math.round(worldY),
      w: box.w, h: box.h, asset: rec.id,
    };
    if (opts && opts.intoDock) addToDockTab([id]);
    commit();
    renderCard(id);
    selectNode(id);
    return id;
  }

  // ════════════════════════════════════════════════════════
  //  IFRAME NODE — an embedded page as a node. `interact` mode is runtime
  //  only and never stored: while it is on the iframe swallows pointer input,
  //  so every canvas gesture calls exitInteract() and the user can never be
  //  trapped with frames eating the mouse.
  // ════════════════════════════════════════════════════════
  let interactiveId = null; // which iframe is in interact mode (runtime only)

  function setInteractive(id, on) {
    if (interactiveId && interactiveId !== id && nodeEls.has(interactiveId)) {
      nodeEls.get(interactiveId).classList.remove('interactive');
    }
    interactiveId = on ? id : null;
    const el = nodeEls.get(id);
    if (el) el.classList.toggle('interactive', on);
    // leaving interact mode needn't move focus out of the iframe, so no
    // focusout will resume the prefetch textFocused() was holding for it
    if (!on) drainIdlePrefetch();
  }

  // Drop out of interact mode — called on any canvas gesture (pan, wheel,
  // zoom control) so the user is never trapped with frames swallowing input.
  function exitInteract() {
    if (interactiveId) setInteractive(interactiveId, false);
  }

  function renderIframe(id) {
    const data = board.iframes[id];
    if (!data) return;

    let el = nodeEls.get(id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'node iframe-node';
      el.dataset.id = id;
      el.innerHTML = `
        <div class="iframe-header">
          <span class="iframe-label" title="Double-click to rename" spellcheck="false"></span>
          <button class="dock-ctl dock-min icon-btn" title="Minimize the panel" aria-label="Minimize the panel"><span class="icon icon-remove"></span></button>
          <button class="dock-ctl dock-undock icon-btn" title="Return this to the canvas" aria-label="Return this to the canvas"><span class="icon icon-fit_screen"></span></button>
          <button class="iframe-edit icon-btn" title="Edit URL"><span class="icon icon-edit"></span></button>
          <button class="copy-link icon-btn" title="Copy link to this embed"><span class="icon icon-tag"></span></button>
          <span class="iframe-czoom">
            <button class="czoom-btn czoom-out" title="Zoom content out"><span class="icon icon-remove"></span></button>
            <button class="czoom-val" title="Click to edit, double-click to reset to 100%">100%</button>
            <input class="czoom-input hidden" inputmode="numeric" autocomplete="off" aria-label="Content zoom percent">
            <button class="czoom-btn czoom-in" title="Zoom content in"><span class="icon icon-add"></span></button>
          </span>
          <button class="iframe-zoom icon-btn" title="Zoom canvas to this frame"><span class="icon icon-center_focus_strong"></span></button>
          <button class="iframe-toggle" title="Toggle interact mode">interact</button>
          <button class="card-delete icon-btn" title="Delete embed"><span class="icon icon-delete"></span></button>
        </div>
        <div class="iframe-wrap">
          <div class="frame-placeholder" title="Click to load">
            <span class="ph-host"></span>
            <span class="ph-note">click to load</span>
          </div>
          <iframe class="iframe-frame"
                  sandbox="allow-scripts allow-same-origin allow-forms"
                  referrerpolicy="no-referrer"></iframe>
        </div>
        <div class="resize-handle" title="Resize"></div>`;
      worldFor(id).appendChild(el);
      nodeEls.set(id, el);
      wireIframe(id, el);
      addPorts(el, id);
      frameWrapResize.observe(el.querySelector('.iframe-wrap'));
    }
    el.style.left = data.x + 'px';
    el.style.top = data.y + 'px';
    // While this embed IS the panel, the panel sizes it: writing the stored box
    // back would fight the CSS every render. `position: static` makes left/top
    // above harmless on their own, but an inline width/height would win, so
    // these two are cleared instead — and restored the moment it undocks.
    if (isDockItem(id)) {
      el.style.width = '';
      el.style.height = '';
    } else {
      el.style.width = data.w + 'px';
      el.style.height = data.h + 'px';
    }
    applyNodeColor(el, data.color);
    applyNodeZ(el, data);

    // src is set lazily by evaluateFrameLoading(), not here
    const labelEl = el.querySelector('.iframe-label');
    if (document.activeElement !== labelEl) labelEl.textContent = data.title || labelFor(data.src);
    el.querySelector('.ph-host').textContent = labelFor(data.src);
    el.querySelector('.czoom-val').textContent = frameZoomPct(data) + '%';
    // if an already-loaded frame's src changed (e.g. undo of a URL edit), reload
    // it — but a move/resize leaves src untouched so the page is preserved
    const frame = el.querySelector('.iframe-frame');
    const safeSrc = safeNavUrl(data.src);
    if (el.classList.contains('loaded') && frame.getAttribute('src') !== safeSrc) {
      frame.setAttribute('src', safeSrc);
    }
    layoutFrame(el);
    return el;
  }

  // Default iframe titles: "Webpage 1", "Webpage 2", …
  function nextWebpageNumber() {
    let max = 0;
    for (const f of Object.values(board.iframes)) {
      const m = /^Webpage (\d+)$/.exec(f.title || '');
      if (m) max = Math.max(max, +m[1]);
    }
    return max + 1;
  }

  // ── Lazy iframe loading ──
  function loadFrame(id) {
    const el = nodeEls.get(id);
    const data = board.iframes[id];
    if (!el || !data) return;
    const frame = el.querySelector('.iframe-frame');
    const safeSrc = safeNavUrl(data.src);   // block javascript:/data: from untrusted board content
    if (frame.getAttribute('src') !== safeSrc) frame.setAttribute('src', safeSrc);
    el.classList.add('loaded');
  }

  // Moving an <iframe> element in the DOM reloads its page — inherent browser
  // behavior, so docking or undocking a region refetches every embed in it.
  // `.loaded` stays on through that, which left a blank box with no sign
  // anything was coming; bring the placeholder back until it paints again.
  // Call BEFORE the reparent, while the old document is still attached.
  function markIframeReloading(el) {
    const frame = el.querySelector('.iframe-frame');
    if (!frame || !frame.getAttribute('src')) return;   // never loaded → placeholder is already up
    if (el.classList.contains('reloading')) return;     // a second move: the pending listener covers it
    const note = el.querySelector('.ph-note');
    const idle = note && note.textContent;
    if (note) note.textContent = 'reloading…';
    el.classList.add('reloading');
    let timer = 0;
    const done = () => {
      clearTimeout(timer);
      frame.removeEventListener('load', done);
      el.classList.remove('reloading');
      if (note) note.textContent = idle;
    };
    frame.addEventListener('load', done);
    timer = setTimeout(done, 4000);   // same bail-out as the idle prefetch: some pages never fire load
  }

  // 'visible' = intersects the real viewport, 'near' = within the prefetch
  // ring, 'far' = neither (or too small on screen to be worth a page load).
  function frameViewState(id, data) {
    // panel contents are a curated work area: everything loads while the
    // panel is open, nothing new starts while it's minimized
    if (inDock(id)) return dock && !dock.minimized && inActiveDock(id) ? 'visible' : 'far';
    const z = board.viewport.zoom;
    const w = data.w * z, h = data.h * z;
    if (w < FRAME_MIN_LOAD_PX) return 'far';          // a dot — even on screen
    const left = data.x * z + board.viewport.x;
    const top = data.y * z + board.viewport.y;
    if (left < innerWidth && left + w > 0 && top < innerHeight && top + h > 0) return 'visible';
    const mx = innerWidth * FRAME_PREFETCH_MARGIN, my = innerHeight * FRAME_PREFETCH_MARGIN;
    return (left < innerWidth + mx && left + w > -mx &&
            top < innerHeight + my && top + h > -my) ? 'near' : 'far';
  }

  // Idle prefetch: the near-ring queue drains ONE frame at a time — the next
  // starts only when the current one fires `load` (or a timeout, for embeds
  // that never do), and only in an idle slice, so a pan/zoom in progress and
  // the embeds the user is actually looking at always win the main thread.
  let idleQueue = [];        // rebuilt wholesale by evaluateFrameLoading
  let idlePrefetching = false;
  const requestIdle = window.requestIdleCallback
    ? (fn) => requestIdleCallback(fn, { timeout: 2000 })
    : (fn) => setTimeout(fn, 300);      // Safari has no requestIdleCallback

  // A page that autofocuses a field — search boxes, docs, most editors — pulls
  // focus into its own document the instant it loads. requestIdleCallback fires
  // precisely when the user stops typing to think, so an embed still off screen
  // would reach in and take the caret out of the card they were mid-sentence in.
  // Prefetching is a nicety; the caret is not. Hold the queue while any text
  // field has focus — nothing is dropped, and the focusout below drains it.
  // An embed in interact mode counts too: its <iframe> is all the page sees
  // (we can't look inside a cross-origin document for a text field), and
  // typing in one embed is exactly when another's autofocus would steal the
  // caret. Interact mode, not mere iframe focus: an embed that autofocused
  // ITSELF on load holds focus without the user typing, and must not stall
  // the queue. setInteractive drains it when the mode ends.
  const textFocused = () => {
    const ae = document.activeElement;
    return !!ae && (ae.isContentEditable || ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' ||
                    (ae.tagName === 'IFRAME' && !!ae.closest('.iframe-node.interactive')));
  };
  // Deferred a tick: focusout fires BEFORE focus lands, so activeElement is
  // still the field we're waiting on until the current task finishes.
  document.addEventListener('focusout', () => {
    if (idleQueue.length) setTimeout(drainIdlePrefetch, 0);
  });

  function drainIdlePrefetch() {
    if (idlePrefetching || !idleQueue.length || document.hidden || textFocused()) return;
    idlePrefetching = true;
    requestIdle(() => {
      // Editing may have started between scheduling and firing — an idle slice
      // is exactly the pause between two keystrokes.
      if (textFocused()) { idlePrefetching = false; return; }
      // the world may have moved since this was scheduled — re-check
      let id;
      while ((id = idleQueue.shift())) {
        const el = nodeEls.get(id);
        if (el && !el.classList.contains('loaded') &&
            board.iframes[id] && frameViewState(id, board.iframes[id]) !== 'far') break;
      }
      if (!id) { idlePrefetching = false; return; }
      const frame = nodeEls.get(id).querySelector('.iframe-frame');
      let timer = 0;
      const done = () => {
        clearTimeout(timer);
        frame.removeEventListener('load', done);
        idlePrefetching = false;
        drainIdlePrefetch();
      };
      frame.addEventListener('load', done);
      timer = setTimeout(done, 4000);
      loadFrame(id);
    });
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) drainIdlePrefetch(); });

  function evaluateFrameLoading() {
    const near = [];
    const cx = innerWidth / 2, cy = innerHeight / 2;
    const z = board.viewport.zoom;
    for (const id of Object.keys(board.iframes)) {
      const el = nodeEls.get(id);
      if (!el || el.classList.contains('loaded')) continue;
      const d = board.iframes[id];
      const state = frameViewState(id, d);
      // mid-flight, "visible" may only be transient — a frame the flight is
      // sweeping past, not one the user will actually land on — so treat it
      // like "near" until the camera settles
      if (state === 'visible' && !flyRAF) loadFrame(id);         // what the user sees loads first
      else if (state === 'near' || (state === 'visible' && flyRAF)) {
        const fx = (d.x + d.w / 2) * z + board.viewport.x;
        const fy = (d.y + d.h / 2) * z + board.viewport.y;
        near.push({ id, dist: Math.hypot(fx - cx, fy - cy) });
      }
    }
    idleQueue = near.sort((a, b) => a.dist - b.dist).map((n) => n.id);
    drainIdlePrefetch();
  }

  let frameEvalQueued = false;
  function scheduleFrameEval() {
    if (frameEvalQueued) return;
    frameEvalQueued = true;
    requestAnimationFrame(() => {
      frameEvalQueued = false;
      promotePendingInView();   // nodes first: an iframe can't load before its DOM exists
      evaluateFrameLoading();
    });
  }

  // Per-iframe content-zoom bounds, expressed as logical render widths.
  const FRAME_LW_MIN = 360;    // narrowest layout → most zoomed-in (~400%)
  const FRAME_LW_MAX = 5760;   // widest layout → most zoomed-out (~25%)

  function frameLogicalWidth(data) {
    return (data && data.logicalWidth) || IFRAME_LOGICAL_WIDTH;
  }
  function frameZoomPct(data) {
    return Math.round((IFRAME_LOGICAL_WIDTH / frameLogicalWidth(data)) * 100);
  }

  // Size the inner iframe to its logical width and scale it to fit the box.
  function layoutFrame(el) {
    const data = board.iframes[el.dataset.id];
    const lw = frameLogicalWidth(data);
    const wrap = el.querySelector('.iframe-wrap');
    const frame = el.querySelector('.iframe-frame');
    const s = wrap.clientWidth / lw;
    // No layout box: the node is inside a display:none subtree, so every
    // measurement is 0 and the scale below would collapse the page to nothing —
    // permanently, because nothing re-measured it afterwards. Leave the previous
    // layout alone; frameWrapResize re-runs this the moment a box exists.
    if (!s) return;
    frame.style.width = lw + 'px';
    frame.style.height = wrap.clientHeight / s + 'px';
    frame.style.transform = `scale(${s})`;
  }

  // The dock panel is display:none until syncDockPanel() un-hides it, and
  // renderAll renders nodes BEFORE that call — so every embed in a docked frame
  // measured 0 at boot and rendered as a blank box with `loaded` already set (so
  // not even the placeholder showed). Minimizing the panel re-created the same
  // state for any later re-render. Observing the wrap covers both without
  // depending on render order.
  const frameWrapResize = new ResizeObserver((entries) => {
    for (const e of entries) {
      // removal reports a 0 box once — take that as the cue to stop observing,
      // so detached embeds aren't retained by the observer
      if (!e.target.isConnected) { frameWrapResize.unobserve(e.target); continue; }
      if (!e.target.clientWidth) continue;                 // still boxless
      const el = e.target.closest('.iframe-node');
      if (el) layoutFrame(el);
    }
  });

  function setFrameZoom(id, lw) {
    const data = board.iframes[id];
    if (!data) return;
    data.logicalWidth = Math.max(FRAME_LW_MIN, Math.min(FRAME_LW_MAX, Math.round(lw)));
    const el = nodeEls.get(id);
    layoutFrame(el);
    el.querySelector('.czoom-val').textContent = frameZoomPct(data) + '%';
    commit();
  }
  // dir > 0 zooms the content in (bigger), dir < 0 out; ×1.25 per step.
  const nudgeFrameZoom = (id, dir) =>
    setFrameZoom(id, frameLogicalWidth(board.iframes[id]) * (dir > 0 ? 1 / 1.25 : 1.25));
  // set by target percentage rather than logical width — for the editable field
  const setFrameZoomPct = (id, pct) => setFrameZoom(id, IFRAME_LOGICAL_WIDTH * 100 / Math.max(1, Math.round(pct)));

  function labelFor(src) {
    try { return new URL(src).hostname.replace(/^www\./, ''); }
    catch { return src || 'frame'; }
  }

  function wireIframe(id, el) {
    const header = el.querySelector('.iframe-header');
    const toggle = el.querySelector('.iframe-toggle');
    const zoomBtn = el.querySelector('.iframe-zoom');
    const delBtn = el.querySelector('.card-delete');
    const handle = el.querySelector('.resize-handle');

    el.addEventListener('pointerdown', (e) => nodePointerSelect(id, e), true);
    wireDockControls(id, el);

    header.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      const lbl = e.target.closest('.iframe-label');
      if (lbl && lbl.isContentEditable) return;   // editing the title, don't drag
      startNodeDrag(id, el, e);
    });

    // Enter interact mode by double-clicking the frame; exit via the button / Esc.
    el.addEventListener('dblclick', (e) => {
      if (e.target.closest('.iframe-header') || e.target.closest('.resize-handle')) return;
      setInteractive(id, !el.classList.contains('interactive'));
    });

    // Title: double-click to rename (shared with card titles).
    const labelEl = el.querySelector('.iframe-label');
    makeRenamable(labelEl, {
      onInput: (v) => { if (!board.iframes[id]) return; board.iframes[id].title = v; commit({ coalesce: true, affects: { ids: [id], color: false } }); },
      onCommit: (v) => {
        if (!board.iframes[id]) return;
        board.iframes[id].title = v;
        labelEl.textContent = v || labelFor(board.iframes[id].src);
        commit();
      },
    });
    toggle.addEventListener('pointerdown', (e) => e.stopPropagation());
    toggle.addEventListener('click', (e) => {
      e.stopPropagation();
      setInteractive(id, !el.classList.contains('interactive'));
    });

    zoomBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    zoomBtn.addEventListener('click', (e) => { e.stopPropagation(); frameNode(id); });

    const editBtn = el.querySelector('.iframe-edit');
    editBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openFrameModal({ type: 'edit', id, src: board.iframes[id].src });
    });

    const copyBtn = el.querySelector('.copy-link');
    copyBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    copyBtn.addEventListener('click', (e) => { e.stopPropagation(); copyNodeLink(id, copyBtn); });

    // content-zoom stepper
    const czoom = el.querySelector('.iframe-czoom');
    czoom.addEventListener('pointerdown', (e) => e.stopPropagation());
    el.querySelector('.czoom-in').addEventListener('click', (e) => { e.stopPropagation(); nudgeFrameZoom(id, 1); });
    el.querySelector('.czoom-out').addEventListener('click', (e) => { e.stopPropagation(); nudgeFrameZoom(id, -1); });

    // the value is editable: type a percentage directly, arrow keys nudge it
    // by 1% live while editing, double-click resets to 100%. Click and
    // dblclick both fire on a double-click, so the single-click action waits
    // out the window in case a second click turns it into a dblclick instead.
    // A real <input> swaps in for editing — a <button> can't take typed text
    // even with contenteditable set.
    const czoomVal = el.querySelector('.czoom-val');
    const czoomInput = el.querySelector('.czoom-input');
    let czoomClickTimer = null;
    let czoomCancelled = false;
    const beginZoomEdit = () => {
      czoomInput.value = frameZoomPct(board.iframes[id]) + '%';
      czoomVal.classList.add('hidden');
      czoomInput.classList.remove('hidden');
      czoomInput.focus();
      czoomInput.select();
    };
    const endZoomEdit = () => {
      czoomInput.classList.add('hidden');
      czoomVal.classList.remove('hidden');
    };
    czoomVal.addEventListener('click', (e) => {
      e.stopPropagation();
      clearTimeout(czoomClickTimer);
      czoomClickTimer = setTimeout(() => { czoomClickTimer = null; beginZoomEdit(); }, 180);
    });
    czoomVal.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      clearTimeout(czoomClickTimer);
      czoomClickTimer = null;
      setFrameZoom(id, IFRAME_LOGICAL_WIDTH);
    });
    czoomInput.addEventListener('pointerdown', (e) => e.stopPropagation());
    czoomInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); czoomInput.blur(); return; }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); czoomCancelled = true; czoomInput.blur(); return; }
      const dir = (e.key === 'ArrowUp' || e.key === 'ArrowRight') ? 1
        : (e.key === 'ArrowDown' || e.key === 'ArrowLeft') ? -1 : 0;
      if (!dir) return;
      e.preventDefault(); e.stopPropagation();
      const cur = parseInt(czoomInput.value, 10);
      setFrameZoomPct(id, (Number.isFinite(cur) ? cur : frameZoomPct(board.iframes[id])) + dir);
      czoomInput.value = frameZoomPct(board.iframes[id]) + '%';
      czoomInput.select();
    });
    czoomInput.addEventListener('blur', () => {
      if (czoomCancelled) { czoomCancelled = false; endZoomEdit(); return; }
      const n = parseInt(czoomInput.value, 10);
      if (Number.isFinite(n) && n > 0) setFrameZoomPct(id, n);
      endZoomEdit();
    });

    delBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    delBtn.addEventListener('click', (e) => { e.stopPropagation(); deleteNode(id); });

    // click the placeholder to force-load even when small/off-screen
    el.querySelector('.frame-placeholder').addEventListener('click', (e) => {
      e.stopPropagation();
      loadFrame(id);
    });

    makeResizable(id, el, handle);
  }

  function makeResizable(id, el, handle) {
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      // docked as an item, the panel sizes the embed and its w/h is the
      // canvas size it returns to — synced content the panel never rewrites.
      // (The panel's width is #dock-resizer's; the grip is hidden by CSS.)
      if (isDockItem(id)) return;
      e.preventDefault();
      e.stopPropagation();
      selectNode(id);
      const data = board.iframes[id];
      const start = pointerWorld(e);
      const pid = e.pointerId;
      const ow = data.w, oh = data.h;
      let moved = false;

      const onMove = (ev) => {
        if (ev.pointerId !== pid) return;
        const now = pointerWorld(ev);
        data.w = Math.max(220, Math.round(ow + (now.x - start.x)));
        data.h = Math.max(160, Math.round(oh + (now.y - start.y)));
        el.style.width = data.w + 'px';
        el.style.height = data.h + 'px';
        layoutFrame(el);
        redrawConnectionsFor(id);
        scheduleFrameEval();
        moved = true;
      };
      const onUp = (ev) => {
        if (ev.pointerId !== pid) return;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        if (moved) commit();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
  }

  function normalizeUrl(input) {
    const s = (input || '').trim();
    if (!s) return null;
    return /^https?:\/\//i.test(s) ? s : 'https://' + s;
  }
  // Only http(s) may reach an <iframe src> or window.open(). Board content is
  // untrusted input — a shared Drive board or imported JSON can carry any
  // string — and an iframe with a `javascript:` src executes IN THIS PAGE's
  // origin (no sandbox), which would be stored XSS with access to every board
  // in localStorage and the Drive token in sessionStorage. `data:` embeds get
  // an opaque origin (can't touch us) but can host phishing, so block them too.
  // Returns the URL if safe, else '' — callers treat '' as "don't navigate".
  function safeNavUrl(u) {
    // Records come from imports and shared boards unvalidated; a non-string
    // src threw here mid-render and aborted the rest of boot.
    if (typeof u !== 'string') return '';
    return /^https?:\/\//i.test(u.trim()) ? u : '';
  }

  function createIframe(worldX, worldY, src, opts) {   // opts: see createCard
    const id = newId('f_');
    board.iframes[id] = {
      x: Math.round(worldX), y: Math.round(worldY),
      w: 480, h: 320, src, logicalWidth: IFRAME_LOGICAL_WIDTH,
      title: 'Webpage ' + nextWebpageNumber()
    };
    if (opts && opts.intoDock) addToDockTab([id]);
    commit();
    renderIframe(id);
    selectNode(id);
    scheduleFrameEval();
    return id;
  }

  // ════════════════════════════════════════════════════════
  //  CONNECTIONS — bezier arrows, dynamically anchored
  // ════════════════════════════════════════════════════════
  // Point on a rect's border along the line from its center toward (tx, ty).
  function borderPoint(g, tx, ty) {
    const cx = g.x + g.w / 2, cy = g.y + g.h / 2;
    const dx = tx - cx, dy = ty - cy;
    if (dx === 0 && dy === 0) return { x: cx, y: cy };
    const sx = dx !== 0 ? (g.w / 2) / Math.abs(dx) : Infinity;
    const sy = dy !== 0 ? (g.h / 2) / Math.abs(dy) : Infinity;
    const s = Math.min(sx, sy);
    return { x: cx + dx * s, y: cy + dy * s };
  }

  function pathBetween(fromId, toId) {
    const g1 = nodeGeom(fromId), g2 = nodeGeom(toId);
    if (!g1 || !g2) return null;
    const c1 = { x: g1.x + g1.w / 2, y: g1.y + g1.h / 2 };
    const c2 = { x: g2.x + g2.w / 2, y: g2.y + g2.h / 2 };
    const a = borderPoint(g1, c2.x, c2.y);
    const b = borderPoint(g2, c1.x, c1.y);

    // push control points out along each node's outward normal for a clean curve
    const dist = Math.hypot(b.x - a.x, b.y - a.y);
    const k = Math.max(30, Math.min(160, dist * 0.4));
    const n1 = unit(a.x - c1.x, a.y - c1.y);
    const n2 = unit(b.x - c2.x, b.y - c2.y);
    const cp1 = { x: a.x + n1.x * k, y: a.y + n1.y * k };
    const cp2 = { x: b.x + n2.x * k, y: b.y + n2.y * k };
    return { d: `M${a.x},${a.y} C${cp1.x},${cp1.y} ${cp2.x},${cp2.y} ${b.x},${b.y}`, a, b, cp1, cp2 };
  }

  // The stroke color for an endpoint: its node's color, else the default line
  // color. Connections fade between their two endpoints' colors (see below).
  const DEFAULT_CONN_HEX =
    getComputedStyle(document.documentElement).getPropertyValue('--text-3').trim() || '#ABB3C5';
  function nodeColorHex(id) {
    const n = getNode(id);
    const c = n && n.data.color && NODE_COLORS.find((x) => x.key === n.data.color);
    return c ? c.hex : DEFAULT_CONN_HEX;
  }

  function hexToHsl(hex) {
    const r = parseInt(hex.slice(1, 3), 16) / 255,
          g = parseInt(hex.slice(3, 5), 16) / 255,
          b = parseInt(hex.slice(5, 7), 16) / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    let h = 0; const l = (max + min) / 2;
    const s = d === 0 ? 0 : (l > 0.5 ? d / (2 - max - min) : d / (max + min));
    if (d) {
      if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60;
    }
    return { h, s, l };
  }
  function hslToHex(h, s, l) {
    h /= 360;
    const f = (n) => {
      const k = (n + h * 12) % 12;
      const a = s * Math.min(l, 1 - l);
      const c = l - a * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1)));
      return Math.round(c * 255).toString(16).padStart(2, '0');
    };
    return '#' + f(0) + f(8) + f(4);
  }
  // A punchier version of a color, for selection highlights.
  function saturate(hex) {
    const { h, s, l } = hexToHsl(hex);
    return hslToHex(h, Math.min(1, s * 1.5 + 0.12), Math.max(0, Math.min(1, l * 0.9)));
  }

  // Stops that rotate through the color wheel from one hex to another, so the
  // fade stays saturated (a straight RGB blend grays out through the middle).
  // Endpoints are exact; the middle sweeps hue along the shorter arc. If one end
  // is (near-)gray its hue is undefined, so we borrow the other's hue and just
  // fade saturation — no phantom rainbow toward red.
  const CONN_STOPS = 7;
  function spectrumStops(fromHex, toHex, n) {
    const A = hexToHsl(fromHex), B = hexToHsl(toHex);
    if (A.s < 0.06 && B.s >= 0.06) A.h = B.h;
    if (B.s < 0.06 && A.s >= 0.06) B.h = A.h;
    let dh = B.h - A.h;
    if (dh > 180) dh -= 360; else if (dh < -180) dh += 360;
    const out = [];
    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      const h = (((A.h + dh * t) % 360) + 360) % 360;
      const s = A.s + (B.s - A.s) * t;
      const l = A.l + (B.l - A.l) * t;
      out.push(`hsl(${h.toFixed(1)} ${Math.round(s * 100)}% ${Math.round(l * 100)}%)`);
    }
    out[0] = fromHex; out[n - 1] = toHex;   // keep endpoints exactly on the node colors
    return out;
  }

  function unit(x, y) {
    const m = Math.hypot(x, y) || 1;
    return { x: x / m, y: y / m };
  }

  function indexConn(id, from, to) {
    for (const nid of [from, to]) {
      let s = connsByNode.get(nid);
      if (!s) connsByNode.set(nid, (s = new Set()));
      s.add(id);
    }
  }
  function unindexConn(id, from, to) {
    for (const nid of [from, to]) {
      const s = connsByNode.get(nid);
      if (s) { s.delete(id); if (!s.size) connsByNode.delete(nid); }
    }
  }
  // Single teardown for a connection's DOM entry + its index rows — every
  // removal path must come through here or the index goes stale.
  function removeConnEntry(id) {
    const entry = connEls.get(id);
    if (!entry) return;
    entry.g.remove(); entry.labelEl.remove();
    connEls.delete(id);
    unindexConn(id, entry.from, entry.to);
  }

  function renderConnection(id) {
    const data = board.connections[id];
    if (!data) return;
    // drop dangling connections whose endpoints no longer exist
    if (!getNode(data.from) || !getNode(data.to)) {
      delete board.connections[id];
      removeConnEntry(id);
      return;
    }

    let entry = connEls.get(id);
    if (!entry) {
      const g = document.createElementNS(SVGNS, 'g');
      g.setAttribute('class', 'conn');
      g.dataset.id = id;

      // Per-connection gradient + arrowhead, kept inside this <g> so g.remove()
      // cleans them up. The line fades from the source color to the target
      // color; the arrowhead takes the target color. Both are referenced by id.
      const grad = document.createElementNS(SVGNS, 'linearGradient');
      grad.setAttribute('id', 'cg-' + id);
      grad.setAttribute('gradientUnits', 'userSpaceOnUse');   // stops track world coords
      const stops = [];
      for (let i = 0; i < CONN_STOPS; i++) {
        const s = document.createElementNS(SVGNS, 'stop');
        s.setAttribute('offset', (i / (CONN_STOPS - 1)).toFixed(4));
        grad.appendChild(s);
        stops.push(s);
      }

      const marker = document.createElementNS(SVGNS, 'marker');
      marker.setAttribute('id', 'ca-' + id);
      marker.setAttribute('viewBox', '0 0 10 10');
      marker.setAttribute('refX', '8.5'); marker.setAttribute('refY', '5');
      marker.setAttribute('markerWidth', '7'); marker.setAttribute('markerHeight', '7');
      marker.setAttribute('orient', 'auto-start-reverse');
      const mpath = document.createElementNS(SVGNS, 'path');
      mpath.setAttribute('d', 'M0,0 L10,5 L0,10 z');
      marker.appendChild(mpath);

      const hit = document.createElementNS(SVGNS, 'path');
      hit.setAttribute('class', 'hit');
      const line = document.createElementNS(SVGNS, 'path');
      line.setAttribute('class', 'line');
      line.setAttribute('marker-end', 'url(#ca-' + id + ')');
      // Fed to CSS `stroke: var(--conn-stroke, …)`, so hover/selected rules
      // (which set `stroke` directly) still override the gradient.
      line.style.setProperty('--conn-stroke', 'url(#cg-' + id + ')');

      g.appendChild(grad); g.appendChild(marker); g.appendChild(hit); g.appendChild(line);
      svg.appendChild(g);
      g.addEventListener('pointerdown', (e) => { e.stopPropagation(); selectConn(id); });

      // Label: an HTML pill in #world (not the SVG) so it pans/zooms with the
      // board and takes contenteditable. Hidden until the connection has text.
      const labelEl = document.createElement('div');
      labelEl.className = 'conn-label hidden';
      labelEl.dataset.connId = id;
      world.appendChild(labelEl);
      labelEl.addEventListener('pointerdown', (e) => { e.stopPropagation(); selectConn(id); });
      makeRenamable(labelEl, {
        onCommit: (v) => {
          const c = board.connections[id];
          if (!c) return;
          const prev = c.label || '';
          if (v) c.label = v; else delete c.label;
          drawConnection(id);
          if (v !== prev) commit();
        },
      });
      // Double-click anywhere on the line to add (or edit) its label.
      g.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        selectConn(id);
        beginConnLabelEdit(id);
      });

      entry = { g, line, hit, grad, stops, mpath, labelEl };
      connEls.set(id, entry);
    }
    // (Re)index by CURRENT endpoints — a merge-review flip can rewrite an
    // existing record's from/to in place, and reconcileToBoard re-renders
    // every id, so checking here keeps the index true through that path too.
    if (entry.from !== data.from || entry.to !== data.to) {
      if (entry.from) unindexConn(id, entry.from, entry.to);
      indexConn(id, data.from, data.to);
      entry.from = data.from; entry.to = data.to;
    }
    drawConnection(id);
  }

  function beginConnLabelEdit(id) {
    const entry = connEls.get(id);
    if (!entry) return;
    entry.labelEl.classList.remove('hidden');
    beginRename(entry.labelEl);
    drawConnection(id);   // now that it's focused, this places the empty pill at the curve's midpoint
  }

  function drawConnection(id) {
    const entry = connEls.get(id);
    const data = board.connections[id];
    if (!entry || !data) return;
    // which window does this arrow live in? Both ends in the docked panel →
    // the panel's SVG; both on the canvas → the main SVG; one on each side →
    // hidden (records survive; the arrow returns when the ends reunite)
    // A docked frame is in neither window: hidden on the canvas (it keeps its
    // box, so a path would still compute — to an empty spot) and not a panel
    // node either. Same treatment as spanning: hidden, record kept, back on undock.
    const spanning = inDock(data.from) !== inDock(data.to) ||
      isRegionTab(data.from) || isRegionTab(data.to);
    // An item-tab endpoint needs no clause of its own: it has no geometry, so
    // pathBetween returns null and the arrow collapses the way it does for a
    // pinned or not-yet-hydrated end. The record survives either way.
    const p = spanning ? null : pathBetween(data.from, data.to);
    // an endpoint without DOM (pending hydration, or pinned to the chrome
    // dock) has no geometry — hide the arrow until both ends exist again
    entry.g.style.display = p ? '' : 'none';
    if (!p) { entry.labelEl.classList.add('hidden'); return; }
    const tSvg = inDock(data.from) ? dockSvg : svg;
    if (entry.g.parentNode !== tSvg) {
      tSvg.appendChild(entry.g);
      (inDock(data.from) ? dockWorld : world).appendChild(entry.labelEl);
    }
    entry.line.setAttribute('d', p.d);
    entry.hit.setAttribute('d', p.d);
    // Gradient runs along the curve's endpoints and rotates through the color
    // wheel so the fade stays vivid; stops = each node's color at the ends.
    const from = nodeColorHex(data.from), to = nodeColorHex(data.to);
    entry.grad.setAttribute('x1', p.a.x); entry.grad.setAttribute('y1', p.a.y);
    entry.grad.setAttribute('x2', p.b.x); entry.grad.setAttribute('y2', p.b.y);
    // The stop colors depend only on the endpoint hexes — during a drag those
    // can't change, so skip the 7 stop writes + hue math on every frame. The
    // key derives from the LIVE colors, so a recolor invalidates it by itself.
    if (entry.gradKey !== from + '|' + to) {
      entry.gradKey = from + '|' + to;
      entry.gradColors = spectrumStops(from, to, CONN_STOPS);
      entry.stops.forEach((s, i) => s.setAttribute('stop-color', entry.gradColors[i]));
      entry.mpath.setAttribute('fill', to);
    }
    const colors = entry.gradColors;

    // Label pill sits at the curve's midpoint (cubic bezier at t=0.5) and is
    // tinted with the gradient's middle color so it reads as part of the line.
    const lbl = entry.labelEl;
    const editing = document.activeElement === lbl;
    if (!editing) lbl.textContent = data.label || '';
    lbl.classList.toggle('hidden', !data.label && !editing);
    if (data.label || editing) {
      const mx = (p.a.x + 3 * p.cp1.x + 3 * p.cp2.x + p.b.x) / 8;
      const my = (p.a.y + 3 * p.cp1.y + 3 * p.cp2.y + p.b.y) / 8;
      lbl.style.left = mx + 'px';
      lbl.style.top = my + 'px';
      lbl.style.setProperty('--conn-label-color', colors[(CONN_STOPS - 1) / 2]);
    }
  }

  function redrawConnectionsFor(nodeId) {
    const set = connsByNode.get(nodeId);
    if (set) for (const cid of set) drawConnection(cid);
  }

  function createConnection(from, to) {
    // skip exact duplicates (same direction)
    for (const c of Object.values(board.connections)) {
      if (c.from === from && c.to === to) return;
    }
    const id = newId('cn_');
    board.connections[id] = { from, to };
    renderConnection(id);
    commit();
  }

  function deleteConnection(id) {
    delete board.connections[id];
    removeConnEntry(id);
    if (selectedConn === id) selectedConn = null;
    commit();
  }

  // ── Keyboard connect mode — ports are drag-only, so this is the keyboard
  //    path to the same createConnection: C aims at the nearest node, Tab or
  //    arrows retarget, Enter connects, Escape cancels. A preview arrow and
  //    the shared .drop-target outline show where it will land. ──
  let kbConnect = null;   // { fromId, targetId, temp } while aiming
  // Same window only: Tab order spans the canvas AND the open panel tab, but an
  // arrow between the two is hidden the moment it exists (drawConnection), and
  // the preview would mix two windows' coordinates. The port drag's rule (6.5).
  function kbConnectTargets(fromId) {
    const side = inDock(fromId);
    return orderedNodeIds().filter((id) => id !== fromId && inDock(id) === side);
  }
  function startKbConnect(fromId) {
    // A second C while aiming lands here too; overwriting the state would
    // orphan the first preview arrow and its target outline on the canvas.
    endKbConnect(false);
    const g0 = nodeGeom(fromId);
    if (!g0) { announce('This can’t start a connection while it’s docked'); return; }
    const targets = kbConnectTargets(fromId);
    if (!targets.length) { announce('Nothing to connect to'); return; }
    const temp = document.createElementNS(SVGNS, 'path');
    temp.setAttribute('class', 'conn-temp');
    temp.setAttribute('marker-end', 'url(#arrow)');
    (inDock(fromId) ? dockSvg : svg).appendChild(temp);
    kbConnect = { fromId, targetId: null, temp };
    // start aimed at the nearest node — most connections are local
    let best = targets[0], bd = Infinity;
    for (const t of targets) {
      const g = nodeGeom(t);
      if (!g) continue;
      const d = (g.x + g.w / 2 - g0.x - g0.w / 2) ** 2 + (g.y + g.h / 2 - g0.y - g0.h / 2) ** 2;
      if (d < bd) { bd = d; best = t; }
    }
    setKbConnectTarget(best);
  }
  function setKbConnectTarget(id) {
    const prev = kbConnect.targetId && nodeEls.get(kbConnect.targetId);
    if (prev) prev.classList.remove('drop-target');
    kbConnect.targetId = id;
    const el = nodeEls.get(id);
    if (el) el.classList.add('drop-target');
    kbConnect.temp.setAttribute('d', pathBetween(kbConnect.fromId, id).d);
    ensureNodeVisible(id);
    announce(`Connect to ${nodeKind(id)} “${nodeTitle(id)}” — Enter confirms, Escape cancels`);
  }
  function stepKbConnect(dir) {
    const targets = kbConnectTargets(kbConnect.fromId);
    if (!targets.length) { endKbConnect(false); return; }
    const i = targets.indexOf(kbConnect.targetId);
    setKbConnectTarget(targets[(i + dir + targets.length) % targets.length]);
  }
  function endKbConnect(create) {
    if (!kbConnect) return;
    const { fromId, targetId, temp } = kbConnect;
    kbConnect = null;
    temp.remove();
    const el = targetId && nodeEls.get(targetId);
    if (el) el.classList.remove('drop-target');
    if (create && el && nodeEls.has(fromId)) {
      createConnection(fromId, targetId);
      announce('Connected');
    }
  }
  // any pointer interaction means the user has moved on — drop the aim state
  document.addEventListener('pointerdown', () => endKbConnect(false), true);

  // ════════════════════════════════════════════════════════
  //  DELETE (any node) — also removes attached connections
  // ════════════════════════════════════════════════════════
  // One node's removal WITHOUT a commit: deleteNodes batches a whole selection,
  // plus any link clean-up, into one commit so a single ⌘Z brings it all back.
  function removeNode(id) {
    if (cropId === id) exitCrop();            // a mode can't outlive its node
    if (isDockTab(id)) undockNode(id);   // a tab can't outlive its owner
    // deleting a dock orphans its buttons in place (buttons that were ALSO
    // selected get their own removeNode call in the same sweep)
    for (const c of Object.values(board.cards)) {
      if (c.kind === 'button' && c.attachedTo === id) {
        delete c.attachedTo;
        delete c.attachOrder;
      }
    }
    delete board.cards[id];
    delete board.iframes[id];
    const el = nodeEls.get(id);
    if (el) { el.remove(); nodeEls.delete(id); }
    if (interactiveId === id) interactiveId = null;
    for (const [cid, c] of Object.entries(board.connections)) {
      if (c.from === id || c.to === id) {
        delete board.connections[cid];
        removeConnEntry(cid);
      }
    }
    selectedNodes.delete(id);
    pendingNodes.delete(id);                  // queueHydration reads every pending record
  }

  // Delete `ids` as one undo step. When items outside the set link INTO it,
  // ask first: unwrap those links (their text stays), keep them (they show as
  // broken), or cancel. `ask:false` is for Cut, whose point is putting the
  // items back. `after` runs once the delete lands — never on Cancel.
  function deleteNodes(ids, { ask = true, after } = {}) {
    const live = () => [...new Set(ids)].filter((id) => getNode(id));
    if (!live().length) return;
    const go = (unlink) => {
      // re-read: a merge can land while the prompt is up
      const now = live();
      if (!now.length) return;
      if (unlink) unlinkInto(now);
      for (const id of now) removeNode(id);
      commit();
      refreshBrokenLinks();
      if (after) after();
    };
    const refs = ask ? incomingLinks(live()) : [];
    if (refs.length) openUnlinkModal(live(), refs, go);
    else go(false);
  }
  function deleteNode(id, opts) { deleteNodes([id], opts); }

  // Every item outside `ids` that links INTO them: card-body links (chips, and
  // Copy-ID deep links pasted as web links) and buttons that fly to one. Reads
  // the records, not the DOM — a card that hasn't hydrated still has links.
  function incomingLinks(ids) {
    const set = new Set(ids);
    const refs = [];
    for (const [cid, c] of Object.entries(board.cards)) {
      if (set.has(cid)) continue;
      if (c.kind === 'button') {
        const a = c.action;
        const t = a && (a.type === 'node' ? a.target : a.type === 'url' ? deepLinkNodeId(a.target) : null);
        if (t && set.has(t)) refs.push({ id: cid, kind: 'button', count: 1 });
      } else if (c.body && ids.some((t) => c.body.includes(t))) {   // cheap pre-filter before parsing
        const n = linksInto(parseBody(c.body), set).length;
        if (n) refs.push({ id: cid, kind: 'card', count: n });
      }
    }
    return refs;
  }
  function parseBody(html) {
    const d = document.createElement('div');
    d.innerHTML = sanitizeHtml(html);
    return d;
  }
  function linksInto(root, set) {
    return [...root.querySelectorAll('a[href]')].filter((a) => set.has(linkTargetId(a)));
  }
  // Unwrap every link into `ids` (keeping its contents, like the picker's
  // Remove) and clear buttons that fly to one. No commit — deleteNodes owns it.
  function unlinkInto(ids) {
    const set = new Set(ids);
    let pinned = false;
    for (const r of incomingLinks(ids)) {
      const c = board.cards[r.id];
      if (r.kind === 'button') {
        delete c.action;
        if (isPinned(r.id)) pinned = true;
        else if (nodeEls.has(r.id)) renderCard(r.id);
        continue;
      }
      // A body being edited is the source of truth — renderCard won't touch
      // it, and its next save would write the links straight back — so
      // unwrap in place there; anywhere else, in the record.
      const el = nodeEls.get(r.id);
      const bodyEl = el && el.querySelector('.card-body');
      const editingIt = bodyEl && document.activeElement === bodyEl;
      const root = editingIt ? bodyEl : parseBody(c.body);
      for (const a of linksInto(root, set)) a.replaceWith(...a.childNodes);
      c.body = sanitizeHtml(root.innerHTML);
      if (!editingIt && el) renderCard(r.id);   // unhydrated cards render from the record later
    }
    if (pinned) renderPinDock();
  }

  // Create a node from a plain data object (a deep copy of another node's data);
  // returns the new id. Shared by duplicate and paste.
  function addNodeFromData(type, data, id) {
    // `dockMembers` is what MAKES a node a dock tab, so an inherited one would
    // mint a second tab claiming the source's members (two homes per node),
    // or, pasted on another board, ids that don't exist there. A copy lands
    // undocked, on the canvas. Dropped before render, which reads the field.
    delete data.dockMembers;
    if (type === 'card') {
      const nid = id || newId('c_');
      board.cards[nid] = data;
      // a copy of a pinned button is born pinned: dock chip, not canvas node
      if (isPinned(nid)) renderPinDock(); else renderCard(nid);
      return nid;
    }
    const nid = id || newId('f_'); board.iframes[nid] = data; renderIframe(nid); return nid;
  }
  // Re-create connections from {from,to} pairs, remapping endpoints through
  // idMap; only pairs whose BOTH endpoints were cloned carry over.
  function remapConnections(pairs, idMap) {
    for (const c of pairs) {
      if (idMap[c.from] && idMap[c.to]) {
        const cid = newId('cn_');
        board.connections[cid] = { from: idMap[c.from], to: idMap[c.to] };
        if (c.label) board.connections[cid].label = c.label;
        renderConnection(cid);
      }
    }
  }

  // Duplicate the current selection (nodes + connections between them),
  // offset slightly, and select the copies. One undo step.
  function duplicateNodes(ids) {
    if (!ids.length) return;
    const OFF = 24;
    const idMap = {};
    for (const oldId of ids) {
      const n = getNode(oldId);
      if (!n) continue;
      const data = JSON.parse(JSON.stringify(n.data));
      data.x += OFF; data.y += OFF;
      if (data.pinned) data.pinned = Date.now();   // the copy pins after its source
      idMap[oldId] = addNodeFromData(n.type, data);
    }
    remapConnections(Object.values(board.connections), idMap);
    remapAttachments(idMap);
    // copies of dock members belong to the same tab as their source
    if (dock) {
      for (const [oldId, nid] of Object.entries(idMap)) {
        if (dockMembers.has(oldId)) addToDockTab([nid], dockMembers.get(oldId));
      }
    }
    setSelection(Object.values(idMap));            // pinned copies drop out (no el)
    scheduleFrameEval();
    commit();
  }
  const duplicateSelection = () => duplicateNodes([...selectedNodes]);

  function selectAllNodes() { hydrateAll(); setSelection([...nodeEls.keys()]); }

  // "Move to top": stamp the selection with z values above every other node,
  // preserving the selection's own relative stacking. One undo step.
  function maxNodeZ() {
    let max = 0;
    for (const n of Object.values(board.cards)) if (n.kind !== 'frame' && n.z > max) max = n.z;
    for (const n of Object.values(board.iframes)) if (n.z > max) max = n.z;
    return max;
  }
  function bringToFront(ids) {
    // an assembly raises as one unit — a card coming to the front while its
    // docked buttons stay behind looks torn in half
    const expanded = new Set();
    for (const id of ids) for (const cid of dockCohort(id)) expanded.add(cid);
    const domIndex = (id) => {
      const el = nodeEls.get(id);
      return el ? [...world.children].indexOf(el) : -1;
    };
    const movers = [...expanded]
      .map((id) => ({ id, n: getNode(id) }))
      .filter((m) => m.n && m.n.data.kind !== 'frame')   // frames stay behind by design
      .sort((a, b) => ((a.n.data.z || 0) - (b.n.data.z || 0)) || (domIndex(a.id) - domIndex(b.id)));
    if (!movers.length) return;
    let z = maxNodeZ();
    for (const m of movers) {
      m.n.data.z = ++z;
      const el = nodeEls.get(m.id);
      if (el) applyNodeZ(el, m.n.data);
    }
    commit();
  }

  // Internal clipboard (in-session, works across boards). Copy snapshots the
  // selection + its internal connections; paste clones them with a cascading
  // offset so repeated pastes don't stack exactly.
  let clipboard = null;
  let pasteCount = 0;
  // Set by a Cut, spent by the next paste. Cut skips the unlink prompt because
  // the items are coming back — so the paste that brings them back reuses
  // their ids, and every link and button aimed at them keeps working.
  let clipboardIsCut = false;
  // When ⌘V pastes internal-clipboard nodes it preventDefaults, and every
  // browser we've checked then skips the `paste` event entirely — but the image
  // paste handler still double-checks, because a browser that fired both would
  // drop a stale screenshot on top of the pasted nodes. That check has to be
  // about THIS gesture: keying it off `clipboard` being non-empty (as it once
  // was) killed image paste for the rest of the session the moment you copied
  // any node at all.
  let nodesPastedAt = -Infinity;
  let lastPasteAnchor = null;   // world point the previous paste landed on

  // Last known cursor position, and the board point under it. Every paste lands
  // there — a screenshot, a copied node — so the two share one reader. Only a
  // cursor genuinely over a board surface counts: over the chrome, or before the
  // mouse has moved at all, there is no drop point and the caller falls back.
  let lastClient = null;
  document.addEventListener('pointermove', (e) => { lastClient = { x: e.clientX, y: e.clientY }; }, { passive: true });

  function pointerDropWorld() {
    if (!lastClient) return null;
    const under = document.elementFromPoint(lastClient.x, lastClient.y);
    if (!under || !under.closest('#viewport, #dock-viewport')) return null;
    const ctx = pointerCtx(lastClient.x, lastClient.y);
    return { ...ctxToWorld(ctx, lastClient.x, lastClient.y), intoDock: ctx === 'dock' };
  }

  function copyNodes(ids) {
    if (!ids.length) return;
    const nodes = [];
    for (const id of ids) {
      const n = getNode(id);
      if (n) nodes.push({ oldId: id, type: n.type, data: JSON.parse(JSON.stringify(n.data)) });
    }
    const idset = new Set(ids);
    const conns = Object.values(board.connections)
      .filter((c) => idset.has(c.from) && idset.has(c.to))
      .map((c) => ({ from: c.from, to: c.to }));
    clipboard = { nodes, conns };
    clipboardIsCut = false;
    pasteCount = 0;
    lastPasteAnchor = null;
  }
  const copySelection = () => copyNodes([...selectedNodes]);
  function cutNodes(ids) {
    copyNodes(ids);
    deleteNodes(ids, { ask: false });
    clipboardIsCut = true;
  }

  // opts.intoDock: the pasted nodes join the active dock tab (membership is
  // gesture-based) — set when the paste happened over the panel.
  //
  // `anchor` (world units) is where the group's top-left goes, and every paste
  // gesture supplies one: the cursor for ⌘V, the click point for a context-menu
  // "Paste here". Offsetting from the ORIGINAL instead — which ⌘V used to do —
  // meant a copy taken from one corner of the board and pasted from the far side
  // of it landed back where it came from, off screen, looking like nothing had
  // happened at all. Only a paste with no usable cursor (over the chrome, or the
  // mouse never moved) still falls back to that.
  function pasteClipboard(anchor, opts) {
    if (!clipboard || !clipboard.nodes.length) return;
    nodesPastedAt = performance.now();
    let dx, dy;
    if (anchor) {
      // Repeat pastes from the SAME spot still cascade, so a second ⌘V doesn't
      // hide exactly behind the first; moving the cursor resets that.
      const near = lastPasteAnchor &&
        Math.abs(lastPasteAnchor.x - anchor.x) < 1 && Math.abs(lastPasteAnchor.y - anchor.y) < 1;
      pasteCount = near ? pasteCount + 1 : 0;
      lastPasteAnchor = { x: anchor.x, y: anchor.y };
      let minX = Infinity, minY = Infinity;
      for (const item of clipboard.nodes) { minX = Math.min(minX, item.data.x); minY = Math.min(minY, item.data.y); }
      const step = 24 * pasteCount;
      dx = anchor.x - minX + step; dy = anchor.y - minY + step;
    } else {
      lastPasteAnchor = null;
      dx = dy = 24 * (++pasteCount);
    }
    // Only when EVERY id is free: a partial reuse would split one group into
    // moved and copied halves. Another board takes them too — links inside
    // the moved group then survive the move.
    const keepIds = clipboardIsCut && clipboard.nodes.every((it) =>
      !Object.hasOwn(board.cards, it.oldId) && !Object.hasOwn(board.iframes, it.oldId));
    clipboardIsCut = false;
    const idMap = {};
    for (const item of clipboard.nodes) {
      const data = JSON.parse(JSON.stringify(item.data));
      data.x += dx; data.y += dy;
      if (data.pinned) data.pinned = Date.now();   // pasted pins join the dock's tail
      idMap[item.oldId] = addNodeFromData(item.type, data, keepIds ? item.oldId : undefined);
    }
    remapConnections(clipboard.conns, idMap);
    remapAttachments(idMap);
    if (opts && opts.intoDock) addToDockTab(Object.values(idMap));
    setSelection(Object.values(idMap));
    scheduleFrameEval();
    commit();
    if (keepIds) refreshBrokenLinks();   // links to the moved items work again
  }

  // ════════════════════════════════════════════════════════
  //  IMAGE PASTE — a screenshot pasted on the canvas becomes a card holding
  //  the image; pasted while editing a card it lands inline at the caret.
  //  Images are downscaled, stored in the asset store (see IMAGE ASSETS), and
  //  referenced from the card body — so they merge/undo/copy like any other
  //  card content without putting megabytes of base64 in the board JSON.
  // ════════════════════════════════════════════════════════
  const MAX_IMG_DIM = 1600;                 // px, longest edge after downscale
  const MAX_IMG_BYTES = 1.5 * 1024 * 1024;  // per-image budget after re-encode

  const canvasToBlob = (canvas, type, q) => new Promise((res) => canvas.toBlob(res, type, q));

  // Build the `<img>` a record stores for an asset: a reference plus its
  // intrinsic size, and never a src (hydrateAssets supplies that).
  function assetImgEl(rec) {
    const img = document.createElement('img');
    img.setAttribute('data-asset', rec.id);
    if (rec.w) img.setAttribute('width', String(rec.w));
    if (rec.h) img.setAttribute('height', String(rec.h));
    return img;
  }

  // Downscale, re-encode, hand the bytes to the asset store. Resolves to the
  // asset record; rejects if the image is unreadable or the store is full.
  async function imageFileToAsset(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = () => reject(new Error('unreadable image'));
        i.src = url;
      });
      let blob = null, w = 0, h = 0;
      // Re-encode small (WebP where the browser can, else PNG); if the result
      // is still huge, halve the dimensions and try again.
      for (let attempt = 0; attempt < 3; attempt++) {
        const scale = Math.min(1, MAX_IMG_DIM / Math.max(img.naturalWidth, img.naturalHeight)) / 2 ** attempt;
        const canvas = document.createElement('canvas');
        canvas.width = w = Math.max(1, Math.round(img.naturalWidth * scale));
        canvas.height = h = Math.max(1, Math.round(img.naturalHeight * scale));
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        blob = await canvasToBlob(canvas, 'image/webp', 0.85);
        if (!blob || blob.type !== 'image/webp') blob = await canvasToBlob(canvas, 'image/png');
        if (blob && blob.size <= MAX_IMG_BYTES) break;
      }
      if (!blob) throw new Error('could not encode image');
      return await ASSETS.put(blob, w, h);
    } finally { URL.revokeObjectURL(url); }
  }

  document.addEventListener('paste', (e) => {
    const item = e.clipboardData && [...e.clipboardData.items].find((i) => i.type.startsWith('image/'));
    if (!item) return;
    const file = item.getAsFile();          // must be grabbed during the event
    if (!file) return;

    const ae = document.activeElement;
    const inCardBody = ae && ae.classList && ae.classList.contains('card-body');
    const editingElsewhere = !inCardBody && ae &&
      (ae.isContentEditable || ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA');
    if (editingElsewhere) return;           // don't hijack titles/modals

    // If this same ⌘V already pasted board nodes, a stale screenshot left on the
    // OS clipboard shouldn't land on top of them (see nodesPastedAt).
    if (!inCardBody && performance.now() - nodesPastedAt < 300) return;

    e.preventDefault();
    // Caret range must be captured before the async re-encode.
    const sel = window.getSelection();
    const range = inCardBody && sel && sel.rangeCount && ae.contains(sel.anchorNode)
      ? sel.getRangeAt(0) : null;
    // Drop point too — read now, because the mouse may move during the encode.
    // Falls back to the viewport centre when the cursor isn't over the board.
    const drop = inCardBody ? null : pointerDropWorld();

    imageFileToAsset(file).then((rec) => {
      if (inCardBody) {
        const cardId = ae.closest('.node').dataset.id;
        if (!board.cards[cardId]) return;
        const imgEl = assetImgEl(rec);
        if (range) {
          range.deleteContents();
          range.insertNode(imgEl);
          // Collapse the caret after the image. insertNode leaves the range
          // SPANNING what it inserted, so the next keystroke would replace the
          // picture with a letter — but only touch the selection if the body
          // still has it (the encode is async; the user may have clicked away).
          if (document.activeElement === ae) {
            const after = document.createRange();
            after.setStartAfter(imgEl);
            after.collapse(true);
            const s = window.getSelection();
            s.removeAllRanges();
            s.addRange(after);
          }
        } else ae.appendChild(imgEl);
        hydrateAssets(ae);            // the live element still needs its src
        saveCardBody(cardId, ae);
      } else {
        const box = imageBox(rec);
        const r = visibleRect();
        createImageNode(
          drop ? drop.x : r.x + r.w / 2 - box.w / 2,
          drop ? drop.y : r.y + r.h / 2 - box.h / 2, rec, { intoDock: drop && drop.intoDock });
      }
      // The moment the number moved, and the moment the advice is most useful.
      checkStoragePressure();
    }, imageStoreFailed);
  });

  // A full asset store must not fail silently: the image is simply gone, and the
  // board itself saved fine, so nothing else would ever say so.
  function imageStoreFailed(err) {
    console.error('Image could not be stored', err);
    if (String(err && err.message) === 'unreadable image') return;   // not the user's problem
    showStorageNotice('That image could not be stored — this device’s browser storage is full.');
  }

  // Add images from disk — the palette's Image tool and the canvas menu's "Add
  // image here". The drop point is captured before the dialog opens: it's modal,
  // and the view may well have moved by the time it resolves.
  function pickImageFile(at, opts) {
    const input = document.getElementById('imageFile');
    input.value = '';                     // re-picking the same file must still fire
    input.onchange = async () => {
      let n = 0;
      for (const file of [...input.files]) {
        const rec = await imageFileToAsset(file).catch((err) => { imageStoreFailed(err); return null; });
        if (!rec) continue;
        const box = imageBox(rec);
        // Centred on the chosen point, like every other "add here"; a multi-file
        // pick cascades instead of stacking every image on one spot.
        createImageNode(at.x - box.w / 2 + n * 28, at.y - box.h / 2 + n * 28, rec, opts);
        n++;
      }
      if (n) checkStoragePressure();
    };
    input.click();
  }

  // ════════════════════════════════════════════════════════
  //  DEFERRED NODE HYDRATION — first paint renders only what
  //  the user can(ish) see; the rest of the board materializes
  //  in idle chunks, nearest first. Connections tolerate a
  //  pending endpoint (pathBetween → null → no path yet), so
  //  arrows to late nodes simply pop in when their end does.
  //  RULE: code that needs EVERY node's DOM/geometry calls
  //  hydrateAll() first; code that needs one node calls
  //  ensureNode(id). Missing a site shows up as a node the
  //  user can't Tab to / search / fit — not as data loss
  //  (hydration never mutates records).
  // ════════════════════════════════════════════════════════
  const pendingNodes = new Set();   // ids with data but no DOM yet
  let hydrateOrder = [];            // pending ids, nearest-to-viewport first
  let hydrateScheduled = false;
  const HYDRATE_CHUNK = 24;         // nodes per idle slice

  // Cards auto-size, so records without w/h get a generous guess — erring
  // big renders a node a beat early, never late.
  function estGeom(d) { return { x: d.x, y: d.y, w: d.w || 360, h: d.h || 640 }; }

  function nodeNearView(d, marginFrac) {
    const z = board.viewport.zoom;
    const g = estGeom(d);
    const left = g.x * z + board.viewport.x, top = g.y * z + board.viewport.y;
    const mx = innerWidth * marginFrac, my = innerHeight * marginFrac;
    return left < innerWidth + mx && left + g.w * z > -mx &&
           top < innerHeight + my && top + g.h * z > -my;
  }

  function renderNodeNow(id) {
    pendingNodes.delete(id);
    if (isPinned(id)) return;         // dock chrome — never materializes on canvas
    if (board.cards[id]) { if (!drawNodeSafely(renderCard, id)) return; }
    else if (board.iframes[id]) { if (!drawNodeSafely(renderIframe, id)) return; }
    redrawConnectionsFor(id);       // arrows waiting on this endpoint draw now
  }

  // One node per try. Every full draw (boot, undo, pull, merge, board switch)
  // and every lazy hydration loops over records nobody vetted; a throw on one
  // used to abort the loop, hiding every node after it — and, mid-hydration,
  // breaking Fit, search and Tab, which hydrate first. A failed node is skipped
  // (and, already out of pendingNodes, not retried until the next full draw);
  // its record is untouched, so nothing is lost.
  // A node this call CREATED goes again on failure: it joins the page before its
  // body is filled, and a blank but editable copy saved its emptiness over the
  // record on the first keystroke. A redraw that fails keeps the last good one.
  function drawNodeSafely(render, id) {
    const existed = nodeEls.has(id);
    try { render(id); return true; } catch (err) {
      if (!existed && nodeEls.has(id)) { nodeEls.get(id).remove(); nodeEls.delete(id); }
      console.error('Could not draw ' + id, err);
      showStorageNotice(BOARD_LOAD_FAILED, { label: 'Export', run: exportBoard });
      return false;
    }
  }

  // A docked group lays out as one unit — hydrating a chip without its card
  // (or vice versa) would flash it undocked at its stored position.
  function dockCohort(id) {
    const c = board.cards[id];
    const root = (c && c.kind === 'button' && c.attachedTo && dockRoot(id)) || id;
    const ids = [id, root];
    for (const [bid, b] of Object.entries(board.cards)) {
      if (b.kind === 'button' && b.attachedTo && dockRoot(bid) === root) ids.push(bid);
    }
    return ids;
  }

  function ensureNode(id) {
    if (!pendingNodes.has(id)) return;
    for (const nid of dockCohort(id)) if (pendingNodes.has(nid)) renderNodeNow(nid);
    layoutAttachments();
  }

  function hydrateAll() {
    if (!pendingNodes.size) return;
    for (const id of [...pendingNodes]) renderNodeNow(id);
    hydrateOrder = [];
    afterHydration();
  }

  function afterHydration() {
    layoutAttachments();
    refreshColorFilter();
    scheduleFrameEval();            // fresh iframe nodes join the loading tiers
  }

  function drainHydration() {
    if (hydrateScheduled || !pendingNodes.size) return;
    hydrateScheduled = true;
    requestIdle(() => {
      hydrateScheduled = false;
      let n = 0;
      while (hydrateOrder.length && n < HYDRATE_CHUNK) {
        const id = hydrateOrder.shift();
        if (!pendingNodes.has(id)) continue;    // ensured/deleted meanwhile
        renderNodeNow(id);
        n++;
      }
      afterHydration();
      if (!hydrateOrder.length && pendingNodes.size) queueHydration();  // stragglers
      else drainHydration();
    });
  }

  function queueHydration() {
    const cx = innerWidth / 2, cy = innerHeight / 2;
    const z = board.viewport.zoom;
    for (const id of [...pendingNodes]) if (!getNode(id)) pendingNodes.delete(id);
    hydrateOrder = [...pendingNodes].map((id) => {
      const g = estGeom(getNode(id).data);
      const fx = (g.x + g.w / 2) * z + board.viewport.x;
      const fy = (g.y + g.h / 2) * z + board.viewport.y;
      return { id, dist: Math.hypot(fx - cx, fy - cy) };
    }).sort((a, b) => a.dist - b.dist).map((o) => o.id);
    drainHydration();
  }

  // pan/zoom can expose pending nodes before their idle turn — promote them
  // on the same rAF the frame-loading evaluation rides
  function promotePendingInView() {
    if (!pendingNodes.size) return;
    let touched = false;
    let promoted = 0;
    for (const id of [...pendingNodes]) {
      if (flyRAF && promoted >= HYDRATE_CHUNK) break;   // spread a flight's hydration across frames
      const n = getNode(id);
      if (!n) { pendingNodes.delete(id); continue; }
      if (nodeNearView(n.data, 0.25)) { renderNodeNow(id); touched = true; promoted++; }
    }
    if (touched) { layoutAttachments(); refreshColorFilter(); }
  }

  function renderAll() {
    healPins();                                  // stale pins from a shrunk allowlist
    pendingNodes.clear();
    recomputeDockMembers();                      // sticky sets → parents, pre-render
    for (const id of Object.keys(board.cards)) {
      if (isPinned(id)) continue;                // lives in the pin dock, not the canvas
      if (inDock(id) || nodeNearView(board.cards[id], 0.5)) drawNodeSafely(renderCard, id);
      else pendingNodes.add(id);
    }
    for (const id of Object.keys(board.iframes)) {
      if (inDock(id) || nodeNearView(board.iframes[id], 0.5)) drawNodeSafely(renderIframe, id);
      else pendingNodes.add(id);
    }
    // connections after nodes exist so geometry is available; entries are
    // cheap and pathBetween skips pending endpoints until they hydrate
    for (const id of Object.keys(board.connections)) renderConnection(id);
    // transform FIRST: layoutAttachments positions frame-docked buttons from
    // the tab's client rect via toWorld (model viewport) — measuring under a
    // stale DOM transform writes them to garbage coordinates until the next
    // layout pass (the "docked button missing until the frame moves" bug)
    applyViewport();
    applyDockViewport();
    recomputeDockMembers();                      // classes/parents after the render pass
    syncDockPanel();
    layoutAttachments();                         // classes + any layout drift
    refreshColorFilter();
    renderPinDock();
    queueHydration();
  }

  // Sync the DOM to the current board WITHOUT tearing everything down:
  // existing nodes are updated in place (so a moved iframe keeps its loaded
  // page — no reload), only added/removed nodes are created/destroyed.
  // Used by undo/redo and import. Viewport is left as-is.
  function reconcileToBoard() {
    // Every caller here replaces content wholesale — undo, import, a Drive pull,
    // a merge, a board switch. A crop session's ghost was derived from a box that
    // may no longer exist, so the mode can't survive any of them.
    exitCrop();
    for (const id of [...nodeEls.keys()]) {
      // gone from the data, or pinned (undo/remote can flip the flag): either
      // way the node no longer belongs on the canvas
      if ((!board.cards[id] && !board.iframes[id]) || isPinned(id)) {
        nodeEls.get(id).remove(); nodeEls.delete(id);
        if (interactiveId === id) interactiveId = null;
      }
    }
    for (const id of [...connEls.keys()]) {
      if (!board.connections[id]) removeConnEntry(id);
    }
    // Ids still waiting to draw from the OLD content (a board switch mid-
    // hydration, a merge deleting an undrawn node) have no record any more;
    // queueHydration below would read them and throw, aborting the caller.
    for (const id of [...pendingNodes]) {
      if ((!board.cards[id] && !board.iframes[id]) || isPinned(id)) pendingNodes.delete(id);
    }
    // existing nodes update in place (undo/redo touches few); only NEW
    // off-screen nodes defer — e.g. switching to a big board hydrates lazily
    // docked frames are real content now (dockMembers) — re-derive tabs from
    // whatever the cards say, so undo/redo/remote merge can add or drop a
    // dock exactly like any other content change
    dock = deriveDockTabs(dock);
    recomputeDockMembers();          // sets first (parents drive rendering)…
    for (const id of Object.keys(board.cards)) {
      if (isPinned(id)) continue;
      if (inDock(id) || nodeEls.has(id) || nodeNearView(board.cards[id], 0.5)) drawNodeSafely(renderCard, id);
      else pendingNodes.add(id);
    }
    for (const id of Object.keys(board.iframes)) {
      if (inDock(id) || nodeEls.has(id) || nodeNearView(board.iframes[id], 0.5)) drawNodeSafely(renderIframe, id);
      else pendingNodes.add(id);
    }
    for (const id of Object.keys(board.connections)) renderConnection(id);
    applyViewport();                 // before layoutAttachments — see renderAll
    // …and the PANEL's transform too, for the same reason renderAll applies
    // both: a reconcile can bring a dock into existence (a pull delivering the
    // frames, a redo re-docking one) or switch which tab is active, and the
    // panel would otherwise keep whatever transform was last applied — identity,
    // if there was no dock at boot. The tab's stored pan/zoom is restored in the
    // model by deriveDockTabs above; this is what paints it.
    applyDockViewport();
    recomputeDockMembers();          // …and again now every element exists
    syncDockPanel();                 // docked frame's title may have changed
    layoutAttachments();
    refreshBrokenLinks();            // an undo/merge can delete or restore a link's target
    for (const id of [...selectedNodes]) if (!nodeEls.has(id)) selectedNodes.delete(id);
    if (selectedConn && !connEls.has(selectedConn)) selectedConn = null;
    // Re-stamp what survived: a wholesale replacement can destroy and recreate an
    // element, and the new one comes back without the class even though its id
    // never left the selection.
    for (const id of selectedNodes) markNode(id, true);
    if (selectedConn) markConn(selectedConn, true);
    updateEmptyState();
    refreshColorFilter();
    renderPinDock();
    queueHydration();
  }

  // ════════════════════════════════════════════════════════
  //  CANVAS PAN / BOX-SELECT / WHEEL / DOUBLE-CLICK — pan by Space+drag,
  //  middle-drag or wheel; left-drag on empty canvas box-selects. A pan
  //  commits with {viewportOnly:true} so the view never bumps `version`, and
  //  every helper takes a `ctx` because the docked frame window reuses all of
  //  them against its own viewport.
  // ════════════════════════════════════════════════════════
  // Pan: hold Space + drag (anywhere), middle-mouse drag, or scroll/two-finger.
  // Box-select: left-drag on empty canvas.
  let spaceHeld = false;
  const selectionBox = document.createElement('div');
  selectionBox.id = 'selection-box';
  selectionBox.className = 'hidden';
  document.body.appendChild(selectionBox);

  // opts.clearOnTap: touch pans where the mouse box-selects, so the touch
  // caller re-creates "tap empty space to deselect" here. Only a genuine
  // pointerup counts — a pointercancel is the view reclaiming the finger
  // (pinch/long-press), and deselecting then would be a surprise.
  function startPan(e, opts = {}) {
    exitInteract();
    const ctx = opts.ctx || 'main';
    const vpEl = ctx === 'dock' ? dockViewport : viewport;
    const vp = ctxViewport(ctx);
    vpEl.classList.add('panning');
    const startX = e.clientX, startY = e.clientY;
    const pid = e.pointerId;
    const ox = vp.x, oy = vp.y;
    let moved = false;
    const onMove = (ev) => {
      if (ev.pointerId !== pid) return;
      vp.x = ox + (ev.clientX - startX);
      vp.y = oy + (ev.clientY - startY);
      applyCtxViewport(ctx);
      if (ctx === 'main') markPanActive();
      moved = true;
    };
    const onUp = (ev) => {
      if (ev.pointerId !== pid) return;
      vpEl.classList.remove('panning');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (moved) commit({ viewportOnly: true });
      else if (opts.clearOnTap && ev.type === 'pointerup') clearSelection();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  function rectsOverlap(ax, ay, aw, ah, bx, by, bw, bh) {
    return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;
  }
  // opts.onTap: replaces the plain-click default (clear selection) — the touch
  // long-press marquee uses it to open the canvas menu on press-without-drag.
  function startBoxSelect(e, opts = {}) {
    exitInteract();
    const ctx = opts.ctx || 'main';
    const vpEl = ctx === 'dock' ? dockViewport : viewport;
    if (!e.shiftKey) clearSelection();
    const baseSel = new Set(selectedNodes);
    const sx = e.clientX, sy = e.clientY;
    const pid = e.pointerId;
    let moved = false;
    // collapse to a zero-size rect at the start point BEFORE showing, so the
    // previous selection's rectangle never flashes
    selectionBox.style.left = sx + 'px'; selectionBox.style.top = sy + 'px';
    selectionBox.style.width = '0px'; selectionBox.style.height = '0px';
    selectionBox.classList.remove('hidden');
    vpEl.classList.add('selecting');
    const onMove = (ev) => {
      if (ev.pointerId !== pid) return;
      const x = Math.min(sx, ev.clientX), y = Math.min(sy, ev.clientY);
      const w = Math.abs(ev.clientX - sx), h = Math.abs(ev.clientY - sy);
      selectionBox.style.left = x + 'px'; selectionBox.style.top = y + 'px';
      selectionBox.style.width = w + 'px'; selectionBox.style.height = h + 'px';
      if (w > 3 || h > 3) moved = true;
      const a = ctxToWorld(ctx, x, y), b = ctxToWorld(ctx, x + w, y + h);   // box in world coords
      const sel = new Set(baseSel);
      for (const id of nodeEls.keys()) {
        if ((ctx === 'dock' ? !inActiveDock(id) : inDock(id))) continue;   // marquee stays in its window
        if (isRegionTab(id)) continue;                    // docked outlines are stowed chrome

        const g = nodeGeom(id);
        if (!g) continue;
        // frames span whole regions — mere overlap would grab them (and drag
        // their contents) on almost any marquee, so a frame joins only when
        // the box swallows it whole
        const n = getNode(id);
        if (n && n.data.kind === 'frame') {
          if (g.x >= a.x && g.y >= a.y && g.x + g.w <= b.x && g.y + g.h <= b.y) sel.add(id);
        } else if (rectsOverlap(g.x, g.y, g.w, g.h, a.x, a.y, b.x - a.x, b.y - a.y)) {
          sel.add(id);
        }
      }
      setSelection([...sel]);
    };
    const onUp = (ev) => {
      if (ev.pointerId !== pid) return;
      selectionBox.classList.add('hidden');
      vpEl.classList.remove('selecting');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      // A cancel is the gesture being taken away (a second finger starting a
      // pinch, the OS claiming the touch), never a tap — as in startPan.
      if (!moved && ev.type === 'pointerup') {
        if (opts.onTap) opts.onTap();
        else if (!e.shiftKey) clearSelection();   // a plain click on empty space
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  // Space-drag pans anywhere — capture phase so it beats node drag/select.
  viewport.addEventListener('pointerdown', (e) => {
    if (spaceHeld && e.button === 0) { e.preventDefault(); e.stopPropagation(); startPan(e); }
  }, true);

  // Empty-canvas gestures: middle-drag pans, left-drag box-selects.
  // A finger pans — the marquee lives behind long-press (see TOUCH GESTURES).
  viewport.addEventListener('pointerdown', (e) => {
    if (e.target !== viewport && e.target !== world && e.target !== svg) return;
    if (e.button === 1) { e.preventDefault(); startPan(e); return; }
    if (e.pointerType === 'touch') { startPan(e, { clearOnTap: true }); return; }
    if (e.button !== 0 || spaceHeld) return;
    startBoxSelect(e);
  });

  // ── The docked panel is a second window: same gesture grammar, its own
  //    viewport. Handlers mirror the canvas ones with ctx:'dock'. ──
  const dockEmpty = (t) => t === dockViewport || t === dockWorld || t === dockSvg;
  dockViewport.addEventListener('pointerdown', (e) => {
    if (dockItemShowing()) return;     // an item tab has no camera to move
    if (spaceHeld && e.button === 0) { e.preventDefault(); e.stopPropagation(); startPan(e, { ctx: 'dock' }); }
  }, true);
  dockViewport.addEventListener('pointerdown', (e) => {
    if (!dockEmpty(e.target)) return;
    if (e.button === 1) { e.preventDefault(); startPan(e, { ctx: 'dock' }); return; }
    if (e.pointerType === 'touch') { startPan(e, { ctx: 'dock', clearOnTap: true }); return; }
    if (e.button !== 0 || spaceHeld) return;
    startBoxSelect(e, { ctx: 'dock' });
  });
  let dockWheelRAF = 0;
  dockViewport.addEventListener('wheel', (e) => {
    if (!dock || dockItemShowing()) return;   // no camera; let the item scroll itself
    e.preventDefault();
    exitInteract();
    const v = activeDockTab().viewport;
    if (e.ctrlKey) {   // ctrl+scroll / trackpad pinch zooms about the cursor
      const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, v.zoom * Math.exp(-e.deltaY * ZOOM_SPEED)));
      if (next === v.zoom) return;
      const w = ctxToWorld('dock', e.clientX, e.clientY);
      const o = ctxOrigin('dock');
      v.zoom = next;
      v.x = (e.clientX - o.x) - w.x * next;
      v.y = (e.clientY - o.y) - w.y * next;
      applyDockViewport();
      commit({ viewportOnly: true });
      return;
    }
    v.x -= e.deltaX;
    v.y -= e.deltaY;
    if (!dockWheelRAF) {
      dockWheelRAF = requestAnimationFrame(() => {
        dockWheelRAF = 0;
        applyDockViewport();
        commit({ viewportOnly: true });
      });
    }
  }, { passive: false });

  // ════════════════════════════════════════════════════════
  //  TOUCH GESTURES — one finger pans the canvas or drags a
  //  node (through the pointer handlers above); two fingers
  //  pinch-zoom/pan anywhere; long-press stands in for
  //  right-click, and on empty canvas it arms the marquee.
  // ════════════════════════════════════════════════════════
  const touchPts = new Map();       // pointerId → live {x, y} of each finger on the board
  const claimedTouches = new Set(); // fingers whose lift must NOT click (pinch members, fired long-presses)
  let pinch = null;                 // { a, b, d0, z0, w0 } while two fingers own the view
  let abortingTouch = 0;            // synthetic pointercancel below must not untrack fingers
  let squelchClickUntil = 0;
  let longPress = null;             // { id, x, y, target, onCanvas, timer }
  const LONG_PRESS_MS = 500, LONG_PRESS_SLOP = 8;

  // Every drag in the app tears down on pointercancel, so a synthetic cancel
  // is a universal "the view is taking this finger back" signal — no
  // per-gesture abort plumbing. pointerId filtering makes it precise.
  function abortTouchGesture(pid) {
    abortingTouch++;
    window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: pid, pointerType: 'touch', bubbles: true }));
    abortingTouch--;
  }

  function cancelLongPress() {
    if (!longPress) return;
    clearTimeout(longPress.timer);
    longPress = null;
  }
  function scheduleLongPress(e, ctx) {
    cancelLongPress();
    longPress = {
      id: e.pointerId, x: e.clientX, y: e.clientY, target: e.target, ctx,
      onCanvas: e.target === viewport || e.target === world || e.target === svg ||
                e.target === dockViewport || e.target === dockWorld || e.target === dockSvg,
      timer: setTimeout(fireLongPress, LONG_PRESS_MS),
    };
  }
  function fireLongPress() {
    const lp = longPress;
    longPress = null;
    if (!lp || pinch || !touchPts.has(lp.id)) return;
    abortTouchGesture(lp.id);       // the pan/drag this press started must not resume
    claimedTouches.add(lp.id);      // …and its lift must not count as a tap/click
    const openMenu = () => lp.target.dispatchEvent(new MouseEvent('contextmenu',
      { bubbles: true, cancelable: true, clientX: lp.x, clientY: lp.y }));
    // Empty canvas: hold-then-drag draws the marquee (the zero-size box that
    // appears under the finger is the cue), hold-then-release opens the menu.
    if (lp.onCanvas) startBoxSelect({ clientX: lp.x, clientY: lp.y, pointerId: lp.id, shiftKey: false }, { onTap: openMenu, ctx: lp.ctx });
    else openMenu();
  }

  function startPinch(ctx) {
    cancelLongPress();
    exitInteract();
    const [a, b] = [...touchPts.keys()];
    const pa = touchPts.get(a), pb = touchPts.get(b);
    const m0 = { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 };
    pinch = {
      a, b, ctx,
      d0: Math.max(30, Math.hypot(pa.x - pb.x, pa.y - pb.y)),   // floor: adjacent fingers would explode the ratio
      z0: ctxViewport(ctx).zoom,
      w0: ctxToWorld(ctx, m0.x, m0.y),
    };
    claimedTouches.add(a).add(b);
  }
  function pinchMove() {
    const pa = touchPts.get(pinch.a), pb = touchPts.get(pinch.b);
    const m = { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 };
    const d = Math.max(30, Math.hypot(pa.x - pb.x, pa.y - pb.y));
    const vp = ctxViewport(pinch.ctx);
    const o = ctxOrigin(pinch.ctx);
    const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, pinch.z0 * (d / pinch.d0)));
    // Anchor from the START of the pinch: the world point that was under the
    // fingers' midpoint stays under the live midpoint, so pan and zoom fall
    // out of one equation and never drift apart across events.
    if (pinch.ctx === 'main') {
      if (next === vp.zoom) markPanActive();
      else endPanLayer();           // never composite while scaling — keep text crisp
    }
    vp.zoom = next;
    vp.x = (m.x - o.x) - pinch.w0.x * next;
    vp.y = (m.y - o.y) - pinch.w0.y * next;
    applyCtxViewport(pinch.ctx);
    commit({ viewportOnly: true });
  }
  function endPinch(liftedId) {
    const rem = liftedId === pinch.a ? pinch.b : pinch.a;
    const ctx = pinch.ctx;
    pinch = null;
    const p = touchPts.get(rem);
    // the surviving finger keeps panning from where it stands
    if (p) startPan({ clientX: p.x, clientY: p.y, pointerId: rem, button: 0 }, { ctx });
  }

  const onTouchViewportDown = (ctx) => (e) => {
    if (e.pointerType !== 'touch') return;
    touchPts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touchPts.size === 1) { scheduleLongPress(e, ctx); return; }
    // fingers past the first belong to the view, never to nodes
    cancelLongPress();
    e.preventDefault();
    e.stopPropagation();
    if (touchPts.size === 2) {
      const other = [...touchPts.keys()].find((id) => id !== e.pointerId);
      abortTouchGesture(other);     // whatever finger 1 was doing, the view takes over
      startPinch(ctx);              // the window under the LAST finger owns the pinch
    } else {
      claimedTouches.add(e.pointerId);   // 3rd+ finger: swallowed
    }
  };
  viewport.addEventListener('pointerdown', onTouchViewportDown('main'), true);
  dockViewport.addEventListener('pointerdown', onTouchViewportDown('dock'), true);

  window.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'touch') return;
    const p = touchPts.get(e.pointerId);
    if (!p) return;
    p.x = e.clientX; p.y = e.clientY;
    if (longPress && e.pointerId === longPress.id &&
        Math.hypot(e.clientX - longPress.x, e.clientY - longPress.y) > LONG_PRESS_SLOP) cancelLongPress();
    if (pinch && (e.pointerId === pinch.a || e.pointerId === pinch.b)) pinchMove();
  }, true);

  const onTouchEnd = (e) => {
    if (e.pointerType !== 'touch' || abortingTouch) return;
    if (!touchPts.delete(e.pointerId)) return;
    if (longPress && e.pointerId === longPress.id) cancelLongPress();
    if (pinch && (e.pointerId === pinch.a || e.pointerId === pinch.b)) endPinch(e.pointerId);
    // the click that follows this lift belongs to the gesture, not to a node
    if (claimedTouches.delete(e.pointerId)) squelchClickUntil = performance.now() + 400;
  };
  window.addEventListener('pointerup', onTouchEnd, true);
  window.addEventListener('pointercancel', onTouchEnd, true);

  window.addEventListener('click', (e) => {
    if (performance.now() < squelchClickUntil) { e.stopPropagation(); e.preventDefault(); }
  }, true);

  // ════════════════════════════════════════════════════════
  //  RIGHT-CLICK CONTEXT MENU — one menu built from an items array, so every
  //  node kind gets the same keyboard and screen-reader behaviour for free:
  //  role=menu, arrow-key navigation, and focus moved to the first item only
  //  when the menu was opened from the keyboard.
  // ════════════════════════════════════════════════════════
  const contextMenu = document.createElement('div');
  contextMenu.id = 'context-menu';
  contextMenu.className = 'hidden';
  contextMenu.setAttribute('role', 'menu');
  document.body.appendChild(contextMenu);
  let ctxDispose = null;
  // Arrow-key navigation between items when the menu holds focus (opened by
  // keyboard). Enter/Space already activate a focused button natively, and
  // Escape closes via the window handler in openContextMenu.
  const ctxFocusables = () => [...contextMenu.querySelectorAll('.ctx-item, .ctx-swatch, .ctx-shape')];
  contextMenu.addEventListener('keydown', (e) => {
    const foci = ctxFocusables();
    if (!foci.length) return;
    const i = foci.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); foci[(i + 1 + foci.length) % foci.length].focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); foci[(i - 1 + foci.length) % foci.length].focus(); }
    else if (e.key === 'Home') { e.preventDefault(); foci[0].focus(); }
    else if (e.key === 'End') { e.preventDefault(); foci[foci.length - 1].focus(); }
    // Tab leaves a menu (the WAI-ARIA menu pattern) rather than walking focus
    // out past it and stranding it open; closing drops focus to the canvas.
    else if (e.key === 'Tab') { e.preventDefault(); closeContextMenu(); }
  });

  function closeContextMenu() {
    if (contextMenu.classList.contains('hidden')) return;
    contextMenu.classList.add('hidden');
    contextMenu.innerHTML = '';
    if (ctxDispose) { ctxDispose(); ctxDispose = null; }
  }

  // items: array of 'sep' or { label, hint?, danger?, action }
  // opts.focus (keyboard-opened menus) moves focus to the first item so the
  // arrow-key nav above has somewhere to start.
  function openContextMenu(x, y, items, opts) {
    // A menu can open over one already showing (right-click, then Shift+F10).
    // Its window listeners must go first: overwriting ctxDispose leaked a
    // capture-phase Escape handler that swallowed every Escape until reload.
    if (ctxDispose) { ctxDispose(); ctxDispose = null; }
    contextMenu.innerHTML = '';
    for (const it of items) {
      if (it === 'sep') {
        const s = document.createElement('div');
        s.className = 'ctx-sep';
        contextMenu.appendChild(s);
        continue;
      }
      if (it.swatches) {
        const row = document.createElement('div');
        row.className = 'ctx-swatches';
        const none = document.createElement('button');
        none.type = 'button';
        none.className = 'ctx-swatch ctx-swatch-none' + (it.current ? '' : ' active');
        none.title = 'No color';
        none.setAttribute('aria-label', 'No color');
        none.setAttribute('role', 'menuitemradio');
        none.setAttribute('aria-checked', String(!it.current));
        none.addEventListener('click', () => { closeContextMenu(); it.onPick(null); });
        row.appendChild(none);
        for (const c of NODE_COLORS) {
          const sw = document.createElement('button');
          sw.type = 'button';
          sw.className = 'ctx-swatch' + (it.current === c.key ? ' active' : '');
          sw.title = c.label;
          sw.setAttribute('aria-label', c.label);
          sw.setAttribute('role', 'menuitemradio');
          sw.setAttribute('aria-checked', String(it.current === c.key));
          sw.style.setProperty('--sw', c.hex);
          sw.addEventListener('click', () => { closeContextMenu(); it.onPick(c.key); });
          row.appendChild(sw);
        }
        contextMenu.appendChild(row);
        continue;
      }
      // Shape row: same grammar as the swatches, previewing each mask with a
      // chip clipped by the very rule the node uses.
      if (it.shapes) {
        const row = document.createElement('div');
        row.className = 'ctx-swatches';
        for (const s of IMAGE_SHAPES) {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'ctx-shape' + (it.current === s.key ? ' active' : '');
          chip.dataset.shape = s.key;
          chip.innerHTML = '<span class="shape-fill"></span>';
          chip.title = s.label;
          chip.setAttribute('aria-label', s.label);
          chip.setAttribute('role', 'menuitemradio');
          chip.setAttribute('aria-checked', String(it.current === s.key));
          chip.addEventListener('click', () => { closeContextMenu(); it.onPick(s.key); });
          row.appendChild(chip);
        }
        contextMenu.appendChild(row);
        continue;
      }
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ctx-item' + (it.danger ? ' danger' : '');
      b.setAttribute('role', 'menuitem');
      b.innerHTML = `<span class="ctx-label"></span>` + (it.hint ? `<span class="ctx-hint"></span>` : '');
      b.querySelector('.ctx-label').textContent = it.label;
      if (it.hint) b.querySelector('.ctx-hint').textContent = it.hint;
      b.addEventListener('click', () => { closeContextMenu(); it.action(); });
      contextMenu.appendChild(b);
    }
    contextMenu.classList.remove('hidden');
    // position, clamped so the whole menu stays on-screen
    const r = contextMenu.getBoundingClientRect();
    contextMenu.style.left = Math.max(6, Math.min(x, innerWidth - r.width - 6)) + 'px';
    contextMenu.style.top = Math.max(6, Math.min(y, innerHeight - r.height - 6)) + 'px';
    // keyboard-opened: land focus on the first item so arrows/Enter work and a
    // screen reader enters the menu. (Closing clears innerHTML, which drops
    // focus back to the body — i.e. back to the canvas.)
    if (opts && opts.focus) { const f = ctxFocusables()[0]; if (f) f.focus(); }

    const onDown = (e) => { if (!contextMenu.contains(e.target)) closeContextMenu(); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeContextMenu(); } };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('wheel', closeContextMenu, { passive: true });
    window.addEventListener('keydown', onKey, true);
    ctxDispose = () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('wheel', closeContextMenu);
      window.removeEventListener('keydown', onKey, true);
    };
  }

  // A right-click can itself focus an always-editable card body, so we can't
  // judge "was the user editing?" from activeElement after the fact — record it
  // at pointerdown, before focus moves.
  let ctxPreActive = null;
  const recordCtxPreActive = (e) => {
    // touch too: a long-press may become a contextmenu, and the same
    // "was the user editing?" question applies to it
    if (e.button === 2 || e.pointerType === 'touch') ctxPreActive = document.activeElement;
  };
  viewport.addEventListener('pointerdown', recordCtxPreActive, true);
  dockPanel.addEventListener('pointerdown', recordCtxPreActive, true);

  const onCanvasContextMenu = (e, menuOpts) => {
    // if the user was already editing text (or is inside an interactive frame),
    // leave the native menu alone for paste/spellcheck
    const pa = ctxPreActive;
    if (pa && (pa.tagName === 'IFRAME' ||
        ((pa.isContentEditable || pa.tagName === 'INPUT' || pa.tagName === 'TEXTAREA') && pa.contains(e.target)))) return;
    e.preventDefault();
    const world = pointerWorld(e);   // "here" respects whichever window was clicked
    // membership is sticky, so panel creations join the active tab and land
    // exactly where clicked — no clamping to the frame's rect
    const inDockMenu = pointerCtx(e.clientX, e.clientY) === 'dock';
    const nodeEl = e.target.closest && e.target.closest('.node');
    const connG = e.target.closest && e.target.closest('.conn');
    const items = [];

    if (nodeEl) {
      const id = nodeEl.dataset.id;
      if (!selectedNodes.has(id)) selectNode(id);     // right-click grabs the node it's on
      const many = selectedNodes.size > 1;
      const gn0 = getNode(id);
      const isButton = gn0 && gn0.type === 'card' && gn0.data.kind === 'button';
      const isFrameRegion = gn0 && gn0.type === 'card' && gn0.data.kind === 'frame';
      const isImage = gn0 && gn0.type === 'card' && gn0.data.kind === 'image';
      if (isFrameRegion) {
        const on = !!gn0.data.moveContents;
        items.push({
          label: (on ? '✓ ' : '') + 'Move items with frame',
          action: () => {
            if (on) delete gn0.data.moveContents; else gn0.data.moveContents = true;
            commit();
          },
        });
        const isHome = !!gn0.data.homeView;
        items.push({
          label: (isHome ? '✓ ' : '') + 'Use as default view',
          action: () => {
            // at most one home frame: clear the flag everywhere before setting
            for (const c of Object.values(board.cards)) if (c.kind === 'frame') delete c.homeView;
            if (!isHome) gn0.data.homeView = true;
            commit();
          },
        });
        items.push({ label: 'Rename', action: () => beginRename(nodeEl.querySelector('.frame-name')) });
        items.push('sep');
      }
      if (isButton) {
        items.push(...buttonMenuItems(id, nodeEl.querySelector('.btn-node-label')));
        items.push('sep');
      }
      if (isImage) {
        // The label is the image's alt text as well as its search name, so it
        // needs a route that doesn't depend on finding a hover-only target.
        items.push({ label: 'Rename', action: () => beginRename(nodeEl.querySelector('.image-label')) });
        items.push({ label: 'Crop', hint: '2×click', action: () => enterCrop(id) });
        if (gn0.data.crop) {
          items.push({
            label: 'Reset crop',
            action: () => { delete gn0.data.crop; renderImageNode(id); commit(); },
          });
        }
        items.push({ shapes: true, current: imageShape(gn0.data), onPick: (key) => setImagesShape([...selectedNodes], key) });
        items.push('sep');
      }
      // Both docks are kind-agnostic here on purpose: widening PINNABLE_KINDS
      // or DOCKABLE_KINDS lights these up for more node types with no further
      // menu work. Docking is a single-node action — a tab has one owner — so
      // it stands down on a multi-selection rather than silently picking one.
      if (isDockable(id) && !isPinned(id) && !many) {
        items.push(isDockTab(id)
          ? { label: 'Undock from side panel', action: () => undockNode(id) }
          : { label: 'Dock to side panel', action: () => dockNode(id) });
        items.push('sep');
      }
      if (gn0 && gn0.type === 'card' && PINNABLE_KINDS.has(gn0.data.kind) && !gn0.data.pinned) {
        items.push({ label: 'Pin to toolbar', action: () => pinNode(id) });
        items.push('sep');
      }
      items.push({ label: many ? 'Duplicate selection' : 'Duplicate', hint: '⌘D', action: duplicateSelection });
      items.push({ label: 'Copy', hint: '⌘C', action: copySelection });
      items.push({ label: 'Cut', hint: '⌘X', action: () => cutNodes([...selectedNodes]) });
      if (clipboard) items.push({ label: 'Paste here', hint: '⌘V', action: () => pasteClipboard(world, { intoDock: inDockMenu }) });
      // frames can't come forward (always behind by design), so only offer the
      // item when the selection holds something stackable
      if ([...selectedNodes].some((nid) => { const n = getNode(nid); return n && n.data.kind !== 'frame'; })) {
        items.push({ label: many ? 'Move selection to top' : 'Move to top', action: () => bringToFront([...selectedNodes]) });
      }
      items.push('sep');
      const gn = getNode(id);
      const curColor = (gn && gn.data.color) || null;   // reflects the right-clicked node
      items.push({ swatches: true, current: curColor, onPick: (key) => setNodesColor([...selectedNodes], key) });
      items.push('sep');
      items.push({ label: many ? 'Delete selection' : 'Delete ' + nodeKind(id).toLowerCase(), hint: 'Del', danger: true, action: () => deleteNodes([...selectedNodes]) });
    } else if (connG) {
      const id = connG.dataset.id;
      selectConn(id);
      const hasLabel = !!(board.connections[id] && board.connections[id].label);
      items.push({ label: hasLabel ? 'Edit label' : 'Add label', hint: '2×click', action: () => beginConnLabelEdit(id) });
      items.push('sep');
      items.push({ label: 'Delete connection', hint: 'Del', danger: true, action: () => deleteConnection(id) });
    } else {
      // creations from the panel menu join the active tab (membership is
      // gesture-based; the embed modal carries the flag through its submit)
      for (const t of ADD_TOOLS) {
        items.push({ label: t.menu, action: () => t.at(world, { intoDock: inDockMenu }) });
      }
      if (clipboard) items.push({ label: 'Paste here', hint: '⌘V', action: () => pasteClipboard(world, { intoDock: inDockMenu }) });
      items.push('sep');
      items.push({ label: 'Select all', hint: '⌘A', action: selectAllNodes });
    }
    openContextMenu(e.clientX, e.clientY, items, menuOpts);
  };
  viewport.addEventListener('contextmenu', onCanvasContextMenu);
  dockPanel.addEventListener('contextmenu', onCanvasContextMenu);

  // Keyboard equivalent of a right-click. Selection is virtual — no node holds
  // DOM focus — so there's nothing for the browser's own ContextMenu key to
  // aim at; this drives the SAME onCanvasContextMenu with a synthetic event
  // pointed at the selected node (or connection) and its on-screen anchor.
  function openMenuForSelection() {
    let target, cx, cy;
    if (selectedConn) {
      if (!connVisible(selectedConn)) return;
      const entry = connEls.get(selectedConn);
      const r = entry.g.getBoundingClientRect();
      target = entry.g; cx = r.left + r.width / 2; cy = r.top + r.height / 2;
    } else if (selectedNodes.size === 1) {
      const el = nodeEls.get([...selectedNodes][0]);
      if (!el) return;
      const r = el.getBoundingClientRect();
      target = el; cx = r.left + Math.min(28, r.width / 2); cy = r.top + Math.min(28, r.height / 2);
    } else return;
    ctxPreActive = null;   // synthetic, not a pointerdown — no "was editing" state applies
    onCanvasContextMenu({ target, clientX: cx, clientY: cy, button: 0, preventDefault() {} }, { focus: true });
  }

  // How did the focused element get focus? Recorded AT focus time, from the
  // last input: :focus-visible can't answer this for Space, because any key
  // press — Space itself included — promotes a mouse-focused button to
  // focus-visible. Focus that a dialog restores after a mouse click counts as
  // pointer focus too, which is what the user would expect.
  let lastInputPointer = false;
  const pointerFocused = new WeakSet();
  window.addEventListener('pointerdown', () => { lastInputPointer = true; }, true);
  window.addEventListener('keydown', (e) => { if (e.code !== 'Space') lastInputPointer = false; }, true);
  document.addEventListener('focusin', (e) => {
    if (lastInputPointer) pointerFocused.add(e.target); else pointerFocused.delete(e.target);
  });

  window.addEventListener('keydown', (e) => {
    if (e.code !== 'Space') return;
    const ae = document.activeElement;
    if (ae && (ae.isContentEditable || ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) return;
    // Space is the native "press" for a focused control. Keep it where the
    // user means a press: inside a dialog (nothing to pan behind one), or on a
    // control reached by keyboard. A MOUSE click leaves Chrome's focus on the
    // button, and there Space must stay pan — not press that button again.
    if (document.querySelector('.modal-overlay:not(.hidden)')) return;
    if (ae && ae !== document.body && !pointerFocused.has(ae)) return;
    e.preventDefault();                  // don't scroll / click a mouse-focused button
    if (!spaceHeld) { spaceHeld = true; document.body.classList.add('space-pan'); }
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space') { spaceHeld = false; document.body.classList.remove('space-pan'); }
  });
  window.addEventListener('blur', () => { spaceHeld = false; document.body.classList.remove('space-pan'); });

  // Insurance against focus-scroll: if anything ever manages to scroll the
  // container (e.g. a loading iframe grabbing focus), snap it back — we drive
  // the view with transform, never native scroll. (overflow:clip should already
  // prevent this; this catches the document-level case too.)
  const pinScroll = (el) => { if (el && (el.scrollLeft || el.scrollTop)) { el.scrollLeft = 0; el.scrollTop = 0; } };
  viewport.addEventListener('scroll', () => pinScroll(viewport), { passive: true });
  window.addEventListener('scroll', () => { pinScroll(document.scrollingElement); pinScroll(document.body); }, { passive: true });

  let wheelRAF = 0;
  viewport.addEventListener('wheel', (e) => {
    e.preventDefault();
    exitInteract();
    // Ctrl+scroll, and trackpad pinch (which the browser reports as a
    // wheel event with ctrlKey set), zoom about the cursor. Plain
    // scroll / two-finger swipe pans.
    if (e.ctrlKey) {
      zoomAround(board.viewport.zoom * Math.exp(-e.deltaY * ZOOM_SPEED), e.clientX, e.clientY);
      return;
    }
    // Pan: accumulate deltas now, apply once per animation frame. Wheel events
    // can arrive several per frame; coalescing avoids redundant transform/grid
    // repaints and keeps the motion locked to the paint cycle.
    board.viewport.x -= e.deltaX;
    board.viewport.y -= e.deltaY;
    markPanActive();
    if (!wheelRAF) {
      wheelRAF = requestAnimationFrame(() => {
        wheelRAF = 0;
        applyViewport();
        commit({ viewportOnly: true });
      });
    }
  }, { passive: false });

  // (Cards are added from the left tool palette, not by double-clicking the
  // canvas — double-click-create fired accidentally right after a box-select.)

  // ════════════════════════════════════════════════════════
  //  FIT TO CONTENT — zoom-out-only framing of all nodes
  //  (interactive zoom-in is a 90% feature)
  // ════════════════════════════════════════════════════════
  // The on-screen area not covered by the fixed UI chrome (toolbar on top,
  // status/zoom along the bottom). Framing centers within this, not the whole
  // window, so nodes don't land behind the toolbar.
  function visibleRect() {
    const tb = document.getElementById('toolbar').getBoundingClientRect();
    const top = tb.bottom + 12;
    const bottomChrome = 52;          // status strip / zoom widget
    // the docked panel covers the right side — frame within what's left
    const dockW = dock && !dock.minimized ? dockPanel.getBoundingClientRect().width : 0;
    return { x: 0, y: top, w: Math.max(200, innerWidth - dockW), h: Math.max(50, innerHeight - top - bottomChrome) };
  }

  // A node's full on-screen footprint in world units, INCLUDING children that
  // overflow its border box — a frame's title tab rides above the frame, and
  // plain nodeGeom would let framing math tuck it under the top toolbar.
  // Measured from live client rects (then mapped through toWorld), so it holds
  // at any zoom. Invisible hover affordances (ports at opacity 0) are skipped
  // so they don't pad every card.
  function nodeVisualGeom(id) {
    const el = nodeEls.get(id);
    const g = nodeGeom(id);
    if (!el || !g) return g;
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) return g;
    let left = r.left, top = r.top, right = r.right, bottom = r.bottom;
    for (const child of el.children) {
      // A crop ghost spans the whole picture, well outside the node — counting it
      // would make Fit and fly-to frame a region that vanishes on Escape.
      if (child.classList.contains('crop-layer')) continue;
      const cr = child.getBoundingClientRect();
      if (!cr.width || !cr.height) continue;
      if (getComputedStyle(child).opacity === '0') continue;
      left = Math.min(left, cr.left); top = Math.min(top, cr.top);
      right = Math.max(right, cr.right); bottom = Math.max(bottom, cr.bottom);
    }
    const a = toWorld(left, top), b = toWorld(right, bottom);
    return { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y };
  }

  // ── Fly-to ──
  // Navigation jumps (frameNode, fit-to-content) cut instantly unless the
  // settings toggle turns them into one eased camera move. The world point
  // under the view centre and log-zoom are interpolated together so the
  // flight reads as a single motion, not a pan fighting a zoom.
  let flyRAF = 0;
  function cancelFly() {
    if (!flyRAF) return;
    cancelAnimationFrame(flyRAF);
    flyRAF = 0;
    commit({ viewportOnly: true });   // persist wherever the flight was cut short
  }
  // any manual input takes the camera back immediately
  window.addEventListener('wheel', cancelFly, { capture: true, passive: true });
  window.addEventListener('pointerdown', cancelFly, { capture: true });
  function setMainViewport(x, y, zoom) {
    cancelFly();
    const v = board.viewport;
    const land = () => { v.x = x; v.y = y; v.zoom = zoom; applyViewport(); commit({ viewportOnly: true }); };
    if (!settings.flyTo || document.hidden ||
        (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches)) { land(); return; }
    const r = visibleRect();
    const px = r.x + r.w / 2, py = r.y + r.h / 2;            // screen anchor
    const z0 = v.zoom, z1 = zoom;
    const c0 = { x: (px - v.x) / z0, y: (py - v.y) / z0 };   // world pt at the anchor now
    const c1 = { x: (px - x) / z1, y: (py - y) / z1 };       // …and once landed
    const dist = Math.hypot(c1.x - c0.x, c1.y - c0.y) * Math.max(z0, z1);
    if (dist < 1 && Math.abs(z1 - z0) < 0.001) { land(); return; }
    const ms = Math.min(650, 350 + dist / 12);               // longer hops get more air time
    let t0 = 0;
    const step = (now) => {
      if (!t0) t0 = now;
      const t = Math.min(1, (now - t0) / ms);
      if (t >= 1) { flyRAF = 0; land(); return; }
      const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;   // easeInOutCubic
      const z = z0 * Math.pow(z1 / z0, e);
      v.x = px - (c0.x + (c1.x - c0.x) * e) * z;
      v.y = py - (c0.y + (c1.y - c0.y) * e) * z;
      v.zoom = z;
      applyViewport();
      flyRAF = requestAnimationFrame(step);
    };
    flyRAF = requestAnimationFrame(step);
  }

  // Frame a single node: zoom the canvas so it (nearly) fills the visible area,
  // centered. With the 1440px logical-width iframes, this reads as a crisp
  // full-window view of the embed.
  function frameNode(id) {
    // navigation into the docked window pans the PANEL, not the canvas
    // (activating the owning tab first if it isn't the visible one). A REGION
    // has no element to centre on — it IS the tab's extent, so fit it; a node
    // tab's owner is ordinary panel content and falls through to the centring
    // path below, which is what makes "go to that docked card" land on it.
    if (isRegionTab(id)) { setDockMinimized(false); setActiveDockTab(id); dockFitRegion(); return; }
    // an ITEM (or a button on its tray) fills the panel already: raising its tab
    // is the whole navigation
    if (isDockItem(id)) { setDockMinimized(false); setActiveDockTab(dockMembers.get(id)); return; }
    if (inDock(id)) {
      setDockMinimized(false);
      setActiveDockTab(dockMembers.get(id));
      const g = nodeGeom(id);
      const r = dockViewport.getBoundingClientRect();
      if (!g || !r.width) return;
      const pad = 24;
      // cap at 100%: the panel is a notes/jumplink surface — blowing a small
      // card up to fill it would hide everything around the target
      const zoom = Math.max(MIN_ZOOM, Math.min(1,
        Math.min(r.width / (g.w + pad * 2), r.height / (g.h + pad * 2))));
      activeDockTab().viewport = {
        x: (r.width - g.w * zoom) / 2 - g.x * zoom,
        y: (r.height - g.h * zoom) / 2 - g.y * zoom,
        zoom,
      };
      applyDockViewport();
      commit({ viewportOnly: true });
      return;
    }
    ensureNode(id);        // deep links / jumps can target a pending node
    const g = nodeVisualGeom(id);
    if (!g) return;
    const r = visibleRect();
    const pad = 24;
    const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM,
      Math.min(r.w / (g.w + pad * 2), r.h / (g.h + pad * 2))));
    setMainViewport(
      r.x + r.w / 2 - (g.x + g.w / 2) * zoom,
      r.y + r.h / 2 - (g.y + g.h / 2) * zoom,
      zoom);
  }

  // ── Linking to nodes ──
  // Copy a #node=<id> deep link to the clipboard; opening that link frames
  // the node (see focusFromHash). Inline links inside cards are a future,
  // WYSIWYG-dependent enhancement; this is the navigation primitive.
  // `/app/` and `/app/index.html` serve the same page: one spelling for links
  // we write, and either accepted in links we read.
  const pagePath = (p) => p.replace(/\/index\.html$/i, '/');
  function nodeLink(id) {
    return location.origin + pagePath(location.pathname) + '#node=' + encodeURIComponent(id);
  }
  // A Copy-ID link names a board item, not a web page. Everywhere a URL is
  // accepted (card links, button links), "#node=<id>" — bare or inside the
  // full deep link — should navigate on THIS board, not open a new tab.
  // A bare `#node=` fragment, or a full URL to THIS app (what Copy-ID writes).
  // Any other site's URL is a web link even if its fragment happens to say
  // node= — read as a deep link, it showed as a deleted item and never opened.
  function deepLinkNodeId(str) {
    const s = String(str || '').trim();
    const m = s.match(/#node=([^\s&]+)/);
    if (!m) return null;
    const base = s.slice(0, m.index);
    if (base) {
      let u;
      try { u = new URL(base, location.href); } catch { return null; }
      if (u.origin !== location.origin || pagePath(u.pathname) !== pagePath(location.pathname)) return null;
    }
    return safeDecode(m[1]);
  }
  function copyNodeLink(id, btn) {
    const flash = () => {
      announce('ID copied');
      const icon = btn && btn.querySelector('.icon');
      if (!icon) return;
      icon.classList.replace('icon-tag', 'icon-check');
      setTimeout(() => { icon.classList.replace('icon-check', 'icon-tag'); }, 900);
    };
    const url = nodeLink(id);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(flash, () => fallbackCopy(url, flash));
    } else {
      fallbackCopy(url, flash);
    }
  }
  function fallbackCopy(text, done) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); if (done) done(); } catch (e) { /* ignore */ }
    ta.remove();
  }
  // Frame (and select) the node named in the URL hash, e.g. #node=c_a1
  function focusFromHash() {
    const m = location.hash.match(/^#node=(.+)$/);
    if (!m) return;
    const id = safeDecode(m[1]);
    if (id && getNode(id)) { frameNode(id); selectNode(id); }
  }

  // Step zoom / reset, centered on the visible area. Used by the zoom widget.
  function zoomStep(dir) {
    exitInteract();
    const r = visibleRect();
    zoomAround(board.viewport.zoom * (dir > 0 ? 1.25 : 1 / 1.25), r.x + r.w / 2, r.y + r.h / 2);
  }
  function zoomTo100() {
    exitInteract();
    const r = visibleRect();
    zoomAround(1, r.x + r.w / 2, r.y + r.h / 2);
  }

  // Frame a set of nodes in the main view. Shared by Fit (everything) and
  // fit-selected, so both land their subject with the same padding and the
  // same centring — only the zoom ceiling differs.
  function fitToNodes(ids, maxZoom) {
    if (!ids.length) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const id of ids) {
      const g = nodeGeom(id);
      if (!g) continue;
      minX = Math.min(minX, g.x); minY = Math.min(minY, g.y);
      maxX = Math.max(maxX, g.x + g.w); maxY = Math.max(maxY, g.y + g.h);
    }
    if (minX === Infinity) return;
    const r = visibleRect();
    const pad = 80;
    const bw = (maxX - minX) + pad * 2;
    const bh = (maxY - minY) + pad * 2;
    // Floored like every other zoom path: below MIN_ZOOM the next zoom-out
    // would clamp UP to it, i.e. "zoom out" would jump in. A board too spread
    // to fit at the floor shows its middle instead of everything.
    const zoom = Math.max(MIN_ZOOM, Math.min(maxZoom, r.w / bw, r.h / bh));
    setMainViewport(
      r.x + (r.w - bw * zoom) / 2 - (minX - pad) * zoom,
      r.y + (r.h - bh * zoom) / 2 - (minY - pad) * zoom,
      zoom);
  }

  function fitToContent() {
    exitInteract();
    hydrateAll();          // framing "everything" needs every node's geometry
    // docked-window contents are framed by their panel, not the canvas
    // Never zooms past 100%: "show me everything" is a pull-back, and a board
    // holding one card shouldn't magnify it.
    fitToNodes([...nodeEls.keys()].filter((id) => !inDock(id)), 1);
  }

  // Fit-selected DOES zoom in — "show me this" is the opposite request, and it's
  // the only way to close in on one item without hunting the zoom control.
  // Selection is already element-backed (setSelection filters by nodeEls), so
  // unlike Fit it needs no hydration pass.
  function fitToSelection() {
    exitInteract();
    const ids = [...selectedNodes].filter((id) => !inDock(id));
    if (!ids.length) { announce('Nothing selected to fit'); return; }
    fitToNodes(ids, MAX_ZOOM);
  }

  // ════════════════════════════════════════════════════════
  //  ADD TOOLS — one registry behind every "add a node" entry point: the
  //  palette buttons AND the canvas context menu are both generated from it,
  //  so a new node kind cannot appear in one and silently miss the other.
  // ════════════════════════════════════════════════════════
  const ADD_TOOLS = [
    { btn: 'addCard', menu: 'Add card here', at: (w, o) => createCard(w.x - 120, w.y - 24, o) },
    { btn: 'addFrameNode', menu: 'Add frame here', at: (w, o) => createFrameNode(w.x - 320, w.y - 200, o) },
    { btn: 'addFrame', menu: 'Add embed here', at: (w, o) => openFrameModal({ type: 'create', at: w, intoDock: o && o.intoDock }), center: () => openFrameModal({ type: 'create' }) },
    { btn: 'addImage', menu: 'Add image here', at: (w, o) => pickImageFile(w, { intoDock: o && o.intoDock }) },
    { btn: 'addButton', menu: 'Add button here', at: (w, o) => createButton(w.x - 60, w.y - 18, o) },
  ];
  for (const t of ADD_TOOLS) {
    document.getElementById(t.btn).addEventListener('click', () =>
      t.center ? t.center() : t.at(toWorld(innerWidth / 2, innerHeight / 2)));
  }

  // ════════════════════════════════════════════════════════
  //  LISTBOX NAV — shared by the three type-ahead popups below (button-link
  //  modal, node-picker, ⌘K jump): arrow keys move a `.sel` highlight
  //  between item buttons, but a class alone is silent to a screen reader —
  //  role=listbox/option + aria-activedescendant announce the same thing.
  // ════════════════════════════════════════════════════════
  function makeListNav(listEl, inputEl) {
    listEl.setAttribute('role', 'listbox');
    let seq = 0;
    const items = () => [...listEl.querySelectorAll('.np-item')];
    // i === null means "no highlight" (used only for node-picker's Remove
    // row, which must NOT be auto-selected — see its call site).
    function setSel(i) {
      const els = items();
      els.forEach((el) => { if (!el.id) el.id = listEl.id + '-opt-' + (seq++); el.setAttribute('role', 'option'); });
      if (i == null || !els.length) {
        els.forEach((el) => { el.classList.remove('sel'); el.setAttribute('aria-selected', 'false'); });
        inputEl.removeAttribute('aria-activedescendant');
        return;
      }
      const idx = ((i % els.length) + els.length) % els.length;
      els.forEach((el, n) => {
        const on = n === idx;
        el.classList.toggle('sel', on);
        el.setAttribute('aria-selected', String(on));
      });
      els[idx].scrollIntoView({ block: 'nearest' });
      inputEl.setAttribute('aria-activedescendant', els[idx].id);
    }
    function selIndex() {
      const idx = items().findIndex((el) => el.classList.contains('sel'));
      return idx === -1 ? null : idx;
    }
    // ArrowDown/ArrowUp from "no highlight" land on the first/last item
    // rather than stepping off one that was never there.
    function move(delta) {
      const i = selIndex();
      setSel(i == null ? (delta > 0 ? 0 : -1) : i + delta);
    }
    function selected() {
      const idx = selIndex();
      return idx == null ? null : items()[idx];
    }
    return { setSel, move, selected };
  }

  // ── Button-link modal: paste a URL, or pick a board item to fly to ──
  const blModal = document.getElementById('button-link-modal');
  const blInput = document.getElementById('bl-input');
  const blList = document.getElementById('bl-list');
  const blUseUrl = document.getElementById('bl-use-url');
  const blNav = makeListNav(blList, blInput);
  let blButtonId = null;

  // Focus trap: while a modal is open, Tab cycles inside it instead of
  // wandering into the page behind the overlay. Capture-phase so it wins over
  // the canvas Tab handler even when focus has landed on the body.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const overlay = document.querySelector('.modal-overlay:not(.hidden)');
    if (!overlay) return;
    const focusables = [...overlay.querySelectorAll('button:not([disabled]), input')]
      .filter((el) => el.offsetParent !== null);
    if (!focusables.length) return;
    e.preventDefault();
    e.stopPropagation();
    const i = focusables.indexOf(document.activeElement);
    const next = i === -1 ? 0
      : (i + (e.shiftKey ? -1 : 1) + focusables.length) % focusables.length;
    focusables[next].focus();
  }, true);

  // Modals steal keyboard focus on open; put it back where it was on close so
  // a keyboard user isn't dumped at the top of the page (WCAG focus order).
  let modalReturnFocus = null;
  function rememberModalFocus() { modalReturnFocus = document.activeElement; }
  function restoreModalFocus() {
    const el = modalReturnFocus;
    modalReturnFocus = null;
    if (el && el.isConnected && el.focus && el !== document.body) el.focus();
  }

  // Registry for the global Escape chain (below) and backdrop-click dismiss.
  // open()/close() still own their own focus save/restore — this only
  // centralizes the two bits every overlay repeated identically.
  const MODALS = [];
  function wireModal(el, close) {
    // 'click', not 'pointerdown': the backdrop isn't focusable, so mousedown's
    // default focus-shift (to <body>) fires between the two — closing on
    // pointerdown would have restoreModalFocus() win the race and then get
    // silently clobbered by that default action right after.
    el.addEventListener('click', (e) => { if (e.target === el) close(); });
    MODALS.push({ el, close });
  }

  function openButtonLinkModal(id) {
    blButtonId = id;
    rememberModalFocus();
    blModal.classList.remove('hidden');
    const a = board.cards[id] && board.cards[id].action;
    blInput.value = a && a.type === 'url' ? a.target : '';
    renderBlList(blInput.value);
    blInput.focus();
    blInput.select();
  }
  function closeButtonLinkModal() {
    blModal.classList.add('hidden');
    blButtonId = null;
    restoreModalFocus();
  }

  // A plain search term filters board items; anything URL-shaped enables the
  // "Link to URL" action instead.
  function looksLikeUrl(v) {
    const s = (v || '').trim();
    return /^https?:\/\/\S+$/i.test(s) || /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(s);
  }
  function renderBlList(query) {
    hydrateAll();          // search text lives in the DOM
    const raw = (query || '').trim();
    // a pasted Copy-ID deep link names a board item: search by the id in it
    const hashId = deepLinkNodeId(raw);
    const q = (hashId && getNode(hashId) ? hashId : raw).toLowerCase();
    blUseUrl.disabled = !looksLikeUrl(raw);
    blList.innerHTML = '';
    let any = false;
    for (const id of nodeEls.keys()) {
      if (id === blButtonId) continue;                    // a button linking to itself is a no-op
      if (q && !nodeSearchText(id).includes(q)) continue;
      any = true;
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'np-item';
      item.innerHTML = '<span class="np-type"></span><span class="np-label"></span>';
      item.querySelector('.np-type').textContent = nodeKind(id);
      item.querySelector('.np-label').textContent = nodeTitle(id);
      item.addEventListener('click', () => {
        const btn = blButtonId;
        closeButtonLinkModal();
        setButtonAction(btn, { type: 'node', target: id });
      });
      blList.appendChild(item);
    }
    if (!any) {
      const empty = document.createElement('div');
      empty.className = 'np-empty';
      empty.textContent = looksLikeUrl(q) ? 'Press Enter to link this URL' : 'No matching items';
      blList.appendChild(empty);
    }
    blNav.setSel(0);
  }
  function submitBlUrl() {
    const url = normalizeUrl(blInput.value);
    if (!url || !looksLikeUrl(blInput.value)) { blInput.focus(); return; }
    const btn = blButtonId;
    closeButtonLinkModal();
    setButtonAction(btn, { type: 'url', target: url });
  }
  blInput.addEventListener('input', () => renderBlList(blInput.value));
  blInput.addEventListener('keydown', (e) => {
    // Escape is handled by the global MODALS chain below.
    if (e.key === 'ArrowDown') { e.preventDefault(); blNav.move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); blNav.move(-1); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      // a deep link that resolves on this board beats the "Link to URL" path
      const nid = deepLinkNodeId(blInput.value);
      const sel = blNav.selected() || blList.querySelector('.np-item');
      if (nid && getNode(nid) && sel) { sel.click(); return; }
      if (looksLikeUrl(blInput.value)) { submitBlUrl(); return; }
      if (sel) sel.click();
    }
  });
  blUseUrl.addEventListener('click', submitBlUrl);
  document.getElementById('bl-cancel').addEventListener('click', closeButtonLinkModal);
  wireModal(blModal, closeButtonLinkModal);

  // ── Themed modal — creates a new frame, or edits an existing frame's URL ──
  const frameModal = document.getElementById('frame-modal');
  const frameUrl = document.getElementById('frame-url');
  const frameModalTitle = document.getElementById('frame-modal-title');
  const frameAddBtn = document.getElementById('frame-add');
  let frameModalMode = { type: 'create' };

  function openFrameModal(mode) {
    frameModalMode = mode;
    const isEdit = mode.type === 'edit';
    frameModalTitle.textContent = isEdit ? 'Edit embed URL' : 'Embed a web page';
    frameAddBtn.textContent = isEdit ? 'Save' : 'Add embed';
    rememberModalFocus();
    frameModal.classList.remove('hidden');
    frameUrl.value = isEdit ? (mode.src || '') : '';
    frameUrl.focus();
    frameUrl.select();
  }
  function closeFrameModal() {
    frameModal.classList.add('hidden');
    restoreModalFocus();
  }
  function submitFrameModal() {
    const src = normalizeUrl(frameUrl.value);
    if (!src) { frameUrl.focus(); return; }
    const mode = frameModalMode;
    closeFrameModal();
    if (mode.type === 'edit') {
      const data = board.iframes[mode.id];
      if (data) {
        data.src = src;
        const el = nodeEls.get(mode.id);
        el.classList.remove('loaded');                 // reset so the new URL lazy-loads
        el.querySelector('.iframe-frame').removeAttribute('src');
        renderIframe(mode.id);                          // refresh label + placeholder host
        scheduleFrameEval();                            // reload if currently in view
        commit();
      }
    } else {
      const c = mode.at || toWorld(innerWidth / 2, innerHeight / 2);
      createIframe(c.x - 240, c.y - 160, src, { intoDock: mode.intoDock });   // panel menu
    }
  }

  document.getElementById('frame-add').addEventListener('click', submitFrameModal);
  document.getElementById('frame-cancel').addEventListener('click', closeFrameModal);
  frameUrl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); submitFrameModal(); }
  });
  wireModal(frameModal, closeFrameModal);

  document.getElementById('fitContent').addEventListener('click', fitToContent);

  // On-screen zoom widget — always zooms the canvas, regardless of where the
  // cursor is, so it never conflicts with an interactive iframe.
  document.getElementById('zoomIn').addEventListener('click', () => zoomStep(1));
  document.getElementById('zoomOut').addEventListener('click', () => zoomStep(-1));
  document.getElementById('zoomReset').addEventListener('click', zoomTo100);
  document.getElementById('zoomFit').addEventListener('click', fitToContent);

  document.getElementById('resetView').addEventListener('click', () => {
    exitInteract();
    // a frame marked "Use as default view" is home; otherwise the origin is
    const home = homeFrameId();
    if (home) { frameNode(home); return; }
    setMainViewport(0, 0, 1);
  });

  // ── Clear board (typed-CLEAR confirmation modal) ──
  const clearModal = document.getElementById('clear-modal');
  const clearInput = document.getElementById('clear-confirm');
  const clearConfirmBtn = document.getElementById('clear-confirm-btn');

  function doClearBoard() {
    board.cards = {}; board.iframes = {}; board.connections = {};
    // The same teardown undo and merges use, not a hand-rolled subset: it also
    // closes the dock, drops pinned chips, exits crop and prunes pendingNodes.
    clearSelection();
    reconcileToBoard();
    commit();
  }
  function openClearModal() {
    if (boardIsEmpty()) return;            // nothing to clear
    rememberModalFocus();
    clearModal.classList.remove('hidden');
    clearInput.value = '';
    clearConfirmBtn.disabled = true;
    clearInput.focus();
  }
  function closeClearModal() { clearModal.classList.add('hidden'); restoreModalFocus(); }
  function confirmClear() {
    if (clearInput.value !== 'CLEAR') return;
    closeClearModal();
    doClearBoard();
  }

  document.getElementById('clearBoard').addEventListener('click', openClearModal);
  clearInput.addEventListener('input', () => { clearConfirmBtn.disabled = clearInput.value !== 'CLEAR'; });
  clearInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); confirmClear(); }
  });
  clearConfirmBtn.addEventListener('click', confirmClear);
  document.getElementById('clear-cancel').addEventListener('click', closeClearModal);
  wireModal(clearModal, closeClearModal);

  // ── Delete linked items (unlink / keep / cancel) — see deleteNodes ──
  const unlinkModal = document.getElementById('unlink-modal');
  const unlinkTitle = document.getElementById('unlink-title');
  const unlinkNote = document.getElementById('unlink-note');
  let unlinkGo = null;
  const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
  function openUnlinkModal(ids, refs, go) {
    if (!unlinkModal.classList.contains('hidden')) return;   // a repeat Delete keypress
    unlinkGo = go;
    const cards = refs.filter((r) => r.kind === 'card');
    const buttons = refs.length - cards.length;
    const links = cards.reduce((n, r) => n + r.count, 0);
    unlinkTitle.textContent = ids.length === 1
      ? 'Delete “' + nodeTitle(ids[0]) + '”?'
      : 'Delete ' + ids.length + ' items?';
    const from = [];
    // "2 cards" when each holds one link; "3 links in 2 cards" otherwise
    if (links) from.push(links === cards.length ? plural(links, 'card')
      : plural(links, 'link') + ' in ' + plural(cards.length, 'card'));
    if (buttons) from.push(plural(buttons, 'button'));
    const what = [];
    if (links) what.push('keeps the linked text');
    if (buttons) what.push((buttons === 1 ? 'clears the button’s' : 'clears those buttons’') + ' target');
    unlinkNote.textContent = (ids.length === 1 ? 'It is' : 'They are') + ' linked from ' +
      from.join(' and ') + '. Unlinking ' + what.join(' and ') + '.';
    rememberModalFocus();
    unlinkModal.classList.remove('hidden');
    document.getElementById('unlink-confirm').focus();
  }
  function closeUnlinkModal() { unlinkModal.classList.add('hidden'); unlinkGo = null; restoreModalFocus(); }
  function finishUnlink(unlink) {
    const go = unlinkGo;
    closeUnlinkModal();
    if (go) go(unlink);
  }
  document.getElementById('unlink-confirm').addEventListener('click', () => finishUnlink(true));
  document.getElementById('unlink-keep').addEventListener('click', () => finishUnlink(false));
  document.getElementById('unlink-cancel').addEventListener('click', closeUnlinkModal);
  wireModal(unlinkModal, closeUnlinkModal);

  // ── Delete board (typed-DELETE confirmation modal) ──
  // Clearing a board demands typed confirmation; deleting a whole board is
  // strictly bigger, so it can't hide behind a double-click on a trash icon.
  const deleteBoardModal = document.getElementById('delete-board-modal');
  const deleteBoardInput = document.getElementById('delete-board-confirm');
  const deleteBoardBtn = document.getElementById('delete-board-btn');
  let deleteBoardTarget = null;
  function openDeleteBoardModal(id) {
    const entry = libraryEntry(id);
    if (!entry) return;
    deleteBoardTarget = id;
    document.getElementById('delete-board-name').textContent = entry.name;
    // a Drive-backed board only leaves this device — its file survives
    document.getElementById('delete-board-note').textContent = entry.mode === 'drive'
      ? 'This removes the board from this device. Its file stays in your Google Drive.'
      : 'This permanently deletes the board and everything on it. There is no undo.';
    rememberModalFocus();
    deleteBoardModal.classList.remove('hidden');
    deleteBoardInput.value = '';
    deleteBoardBtn.disabled = true;
    deleteBoardInput.focus();
  }
  function closeDeleteBoardModal() {
    deleteBoardTarget = null;
    deleteBoardModal.classList.add('hidden');
    restoreModalFocus();
  }
  function confirmDeleteBoard() {
    if (deleteBoardInput.value !== 'DELETE' || !deleteBoardTarget) return;
    const id = deleteBoardTarget;
    closeDeleteBoardModal();
    removeBoard(id);
  }
  deleteBoardInput.addEventListener('input', () => { deleteBoardBtn.disabled = deleteBoardInput.value !== 'DELETE'; });
  deleteBoardInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); confirmDeleteBoard(); }
  });
  deleteBoardBtn.addEventListener('click', confirmDeleteBoard);
  document.getElementById('delete-board-cancel').addEventListener('click', closeDeleteBoardModal);
  wireModal(deleteBoardModal, closeDeleteBoardModal);

  // ── JSON export / import — a portable backup, same shape as the cloud doc ──
  function boardIsEmpty() {
    return !Object.keys(board.cards).length &&
           !Object.keys(board.iframes).length &&
           !Object.keys(board.connections).length;
  }

  const blobToDataUri = (blob) => new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(String(fr.result));
    fr.onerror = () => rej(fr.error || new Error('unreadable blob'));
    fr.readAsDataURL(blob);
  });

  // Inline every asset reference back into a data URI. An export is a PORTABLE
  // backup — the file is the whole board, opened on a machine that has no
  // IndexedDB store of ours — so it can't ship bare references. This is the one
  // place data URIs are still generated, and importBoardFromFile reverses it.
  async function inlineAssetsForExport(content) {
    const cache = new Map();
    const inline = async (id) => {
      if (!cache.has(id)) {
        const rec = await ASSETS.get(id);
        cache.set(id, rec && rec.blob ? await blobToDataUri(rec.blob).catch(() => null) : null);
      }
      return cache.get(id);
    };
    for (const card of Object.values(content.cards || {})) {
      if (card.kind === 'image') {
        // The reference stays even when the bytes don't: dropping the node
        // instead would take its position and its connections with it, silently,
        // whereas a dangling reference arrives as a placeholder that says so.
        const uri = card.asset ? await inline(card.asset) : null;
        if (uri) card.assetData = uri;
        continue;
      }
      if (!card.body || !/data-asset=/.test(card.body)) continue;
      const tmp = inertHtml(card.body);   // unsanitized here — must not load or run
      for (const img of tmp.querySelectorAll('img[data-asset]')) {
        const id = img.dataset.asset;
        const uri = await inline(id);
        // No bytes for it here: drop the reference rather than exporting a
        // pointer into a store the importing device doesn't have.
        if (!uri) { img.remove(); continue; }
        img.removeAttribute('data-asset');
        img.removeAttribute('data-asset-loaded');
        img.setAttribute('src', uri);
      }
      card.body = tmp.innerHTML;
    }
    return content;
  }

  async function exportBoard() {
    const content = await inlineAssetsForExport(JSON.parse(JSON.stringify(board)));
    const blob = new Blob([JSON.stringify(content, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'whiteboard.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  // Replace the whole board (matches the 90% milestone: import restores
  // every node, connection, and the viewport exactly as saved).
  function replaceBoard(data) {
    board = normalizeBoard(data);
    reconcileToBoard();
    commit();   // recorded as one undo step, so an import can be undone
  }

  function importBoardFromFile(file) {
    const reader = new FileReader();
    reader.onload = async () => {
      let data;
      try { data = JSON.parse(reader.result); }
      catch { alert('Import failed: that file is not valid JSON.'); return; }
      if (!isPlainBoardObject(data)) { alert('Import failed: not a whiteboard file.'); return; }
      if (!boardIsEmpty() && !confirm('Replace the current board with the imported file?')) return;
      // An export file carries its images inline; unpack them before the board
      // lands, so the imported board is in the same shape as any other.
      await extractInlineImages(data);
      replaceBoard(data);
    };
    reader.onerror = () => alert('Import failed: could not read the file.');
    reader.readAsText(file);
  }

  document.getElementById('exportBtn').addEventListener('click', exportBoard);
  const importInput = document.getElementById('importFile');
  document.getElementById('importBtn').addEventListener('click', () => importInput.click());
  importInput.addEventListener('change', () => {
    const file = importInput.files && importInput.files[0];
    if (file) importBoardFromFile(file);
    importInput.value = '';     // let the same file be re-imported later
  });

  // Nodes in reading order (top-to-bottom, then left-to-right) for Tab nav.
  function orderedNodeIds() {
    hydrateAll();          // Tab order must cover the whole board
    return [...nodeEls.keys()]
      // stowed nodes (inactive dock tabs) are invisible — don't cycle into them;
      // nor into a docked frame, hidden on the canvas but still holding a box
      // (Tab and keyboard connect both read this list)
      .filter((id) => (!inDock(id) || inActiveDock(id)) && !isRegionTab(id))
      .map((id) => ({ id, g: nodeGeom(id) }))
      .filter((o) => o.g)
      .sort((a, b) => (a.g.y - b.g.y) || (a.g.x - b.g.x))
      .map((o) => o.id);
  }

  // Pan (keeping zoom) just enough to bring a node fully into the visible area.
  // Pan (in the node's own window) just enough to bring it into view.
  // opts.maxPan caps the pan per call: keyboard nudges pass their own step so
  // the viewport FOLLOWS the node at nudge speed instead of jumping the whole
  // rescue distance at once when the node starts partly off screen.
  function ensureNodeVisible(id, opts = {}) {
    const g = nodeGeom(id);
    if (!g) return;
    const ctx = inDock(id) ? 'dock' : 'main';
    if (ctx === 'dock' && (!dock || dock.minimized || !inActiveDock(id))) return;
    const vp = ctxViewport(ctx);
    const z = vp.zoom;
    let r;
    if (ctx === 'dock') {
      const b = dockViewport.getBoundingClientRect();
      r = { x: 0, y: 0, w: b.width, h: b.height };   // panel-relative, like its transform
    } else {
      r = visibleRect();
    }
    const left = g.x * z + vp.x, top = g.y * z + vp.y;
    const right = left + g.w * z, bottom = top + g.h * z;
    let dx = 0, dy = 0;
    if (left < r.x) dx = r.x - left + 20;
    else if (right > r.x + r.w) dx = (r.x + r.w) - right - 20;
    if (top < r.y) dy = r.y - top + 20;
    else if (bottom > r.y + r.h) dy = (r.y + r.h) - bottom - 20;
    if (opts.maxPan != null) {
      dx = Math.max(-opts.maxPan, Math.min(opts.maxPan, dx));
      dy = Math.max(-opts.maxPan, Math.min(opts.maxPan, dy));
    }
    if (dx || dy) { vp.x += dx; vp.y += dy; applyCtxViewport(ctx); commit({ viewportOnly: true }); }
  }

  function tabToNode(dir) {
    const order = orderedNodeIds();
    if (!order.length) return;
    const cur = selectedNodes.size === 1 ? [...selectedNodes][0] : null;
    let i;
    if (cur && order.includes(cur)) {
      i = (order.indexOf(cur) + dir + order.length) % order.length;
    } else {
      i = dir > 0 ? 0 : order.length - 1;
    }
    selectNode(order[i]);
    ensureNodeVisible(order[i]);
    announce(`${nodeKind(order[i])} “${nodeTitle(order[i])}”, ${i + 1} of ${order.length}`);
  }

  // Alt+Arrow: jump selection to the nearest node in that direction. Scored by
  // progress along the arrow plus doubled off-axis drift, so a well-aligned
  // node beats a slightly-closer diagonal one (the usual spatial-nav weighting).
  function spatialNav(ax, ay) {
    hydrateAll();          // the nearest neighbor may not be rendered yet
    const cur = selectedNodes.size === 1 ? [...selectedNodes][0] : null;
    const cg = cur && nodeGeom(cur);
    if (!cg) { tabToNode(1); return; }   // no anchor: land like Tab does
    const cx = cg.x + cg.w / 2, cy = cg.y + cg.h / 2;
    let best = null, bestScore = Infinity;
    for (const id of nodeEls.keys()) {
      if (id === cur || isRegionTab(id)) continue;   // a docked frame isn't on the canvas
      const g = nodeGeom(id);
      if (!g) continue;
      const dx = (g.x + g.w / 2) - cx, dy = (g.y + g.h / 2) - cy;
      const fwd = dx * ax + dy * ay;
      if (fwd <= 0) continue;             // behind or exactly beside
      const off = Math.abs(dx * ay) + Math.abs(dy * ax);
      const score = fwd + off * 2;
      if (score < bestScore) { bestScore = score; best = id; }
    }
    if (!best) return;                    // edge of the board: stay put
    selectNode(best);
    ensureNodeVisible(best);
    announce(`${nodeKind(best)} “${nodeTitle(best)}”`);
  }

  // Visually-hidden polite live region: screen readers hear selection changes
  // and merge notices; nothing on screen. Debounced so holding Tab reads only
  // where you landed, not every stop along the way.
  const announcer = document.createElement('div');
  announcer.className = 'visually-hidden';
  announcer.setAttribute('aria-live', 'polite');
  document.body.appendChild(announcer);
  let announceTimer = null;
  function announce(msg) {
    clearTimeout(announceTimer);
    announceTimer = setTimeout(() => { announcer.textContent = msg; }, 150);
  }

  // ════════════════════════════════════════════════════════
  //  KEYBOARD — one document-level keydown handler, and its ORDER is the
  //  design: Escape closes an open modal before anything else sees the key,
  //  an in-flight keyboard connection owns Tab/arrows/Enter next, and only
  //  then do canvas shortcuts run. `onCanvas` (focus on the bare page) and
  //  `editing` (a field or contenteditable has focus) are the gates every
  //  new binding must check — focus in the chrome keeps its native meaning,
  //  so Tab still traverses the toolbar and Enter still presses a button.
  // ════════════════════════════════════════════════════════
  document.addEventListener('keydown', (e) => {
    // close any open modal first, whatever else is going on
    if (e.key === 'Escape') {
      const open = MODALS.find((m) => !m.el.classList.contains('hidden'));
      if (open) { e.preventDefault(); open.close(); return; }
    }
    // A blocking dialog owns the keyboard: with focus on one of its buttons,
    // Backspace/⌘Z/⌘X… used to act on the board behind it — even delete the
    // very button the button-link dialog was editing. (The help/settings
    // panels and board menu are in MODALS too, but don't block the board.)
    if (document.querySelector('.modal-overlay:not(.hidden)')) return;
    const ae = document.activeElement;
    const editing = ae && (ae.isContentEditable ||
      ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA');
    // Focus inside the context menu: its own handler owns the keys, so board
    // shortcuts mustn't also fire (Delete on a focused item deleted the node).
    const boardKeys = !editing && !(ae && ae.closest && ae.closest('#context-menu'));
    // Focus on the bare page = "the canvas". Focus anywhere else (toolbar,
    // palette, a modal…) means keys should keep their native meaning there —
    // Tab must traverse the chrome, Enter must press the focused button.
    const onCanvas = !ae || ae === document.body;

    // While aiming a keyboard connection, Tab/arrows/Enter/Escape belong to it.
    if (kbConnect) {
      if (e.key === 'Escape') { e.preventDefault(); endKbConnect(false); return; }
      if (e.key === 'Enter') { e.preventDefault(); endKbConnect(true); return; }
      if (e.key === 'Tab' || ARROW_DELTA[e.key]) {
        e.preventDefault();
        const back = e.shiftKey || e.key === 'ArrowLeft' || e.key === 'ArrowUp';
        stepKbConnect(back ? -1 : 1);
        return;
      }
    }

    // A visible edit toolbar/picker whose focus has already left it (the user
    // clicked away mid-edit): Escape dismisses it. When focus is still inside
    // the editing UI, the picker's and body's own Escape handlers take over.
    if (e.key === 'Escape' && !textToolbar.classList.contains('hidden')) {
      const inEditUi = ae && ((ae.closest && (ae.closest('#text-toolbar') || ae.closest('#node-picker'))) ||
        (ae.classList && ae.classList.contains('card-body')));
      if (!inEditUi) {
        e.preventDefault();
        hideTextToolbar();
        return;
      }
    }

    // F6 / Shift+F6 — hop keyboard focus between the app's regions
    // (toolbar → palette → zoom bar → canvas), the standard pane-cycling key.
    // Without it a keyboard user could never reach the chrome at all, since
    // Tab on the canvas cycles board items instead of UI controls.
    if (e.key === 'F6') {
      e.preventDefault();
      cycleFocusRegion(e.shiftKey ? -1 : 1);
      return;
    }

    // Undo / redo — only at the board level when NOT editing text (otherwise
    // let the browser handle native text undo inside the field).
    if (boardKeys && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
      return;
    }
    if (boardKeys && e.ctrlKey && e.key.toLowerCase() === 'y') {  // Windows redo
      e.preventDefault();
      redo();
      return;
    }
    if (boardKeys && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'd' && selectedNodes.size) {
      e.preventDefault();        // (also stops the browser's bookmark dialog)
      duplicateSelection();
      return;
    }
    if (boardKeys && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      selectAllNodes();
      return;
    }
    if (boardKeys && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c' && selectedNodes.size) {
      e.preventDefault();
      copySelection();
      return;
    }
    if (boardKeys && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'x' && selectedNodes.size) {
      e.preventDefault();
      cutNodes([...selectedNodes]);
      return;
    }
    if (boardKeys && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'v' && clipboard) {
      e.preventDefault();
      const drop = pointerDropWorld();          // land it under the cursor
      pasteClipboard(drop, drop && { intoDock: drop.intoDock });
      return;
    }

    // ? toggles the shortcuts panel (Shift+/ on most layouts) — anywhere but
    // inside a text field, where it must stay a typable character.
    if (boardKeys && e.key === '?') {
      e.preventDefault();
      setHelpOpen(!helpOpen());
      return;
    }
    // Shift+1 — zoom to fit all content (mirrors the Fit button). "1" reports
    // as "!" with Shift on most layouts, so accept either.
    if (boardKeys && e.shiftKey && (e.key === '1' || e.key === '!')) {
      e.preventDefault();
      fitToContent();
      return;
    }
    // Shift+2 — fit the selection, the same pairing Figma uses next to its
    // fit-everything. "2" reports as "@" with Shift on most layouts.
    if (boardKeys && e.shiftKey && (e.key === '2' || e.key === '@')) {
      e.preventDefault();
      fitToSelection();
      return;
    }

    // Tab cycles board items — but ONLY while focus is on the canvas. Once
    // focus is in the chrome, Tab must stay the browser's and move between
    // controls, or the whole UI is unreachable by keyboard.
    if (e.key === 'Tab' && onCanvas && frameModal.classList.contains('hidden')) {
      e.preventDefault();
      tabToNode(e.shiftKey ? -1 : 1);
      return;
    }
    // Alt+Arrow hops to the nearest node in that direction — spatial nav that
    // leaves bare arrows free to nudge (the whiteboard convention). Checked
    // first or the nudge branch below would eat the combo.
    if (onCanvas && e.altKey && !e.metaKey && !e.ctrlKey && ARROW_DELTA[e.key]) {
      e.preventDefault();
      const [ax, ay] = ARROW_DELTA[e.key];
      spatialNav(ax, ay);
      return;
    }
    // Arrow keys move the selection (Shift for fine steps) — the keyboard
    // counterpart of dragging. Rapid presses coalesce into one undo step.
    if (onCanvas && selectedNodes.size && ARROW_DELTA[e.key]) {
      e.preventDefault();
      const step = e.shiftKey ? 1 : 10;
      const [ax, ay] = ARROW_DELTA[e.key];
      // Mid-crop the arrows pan the crop instead of moving the node — moving it
      // would slide the box out from under the ghost the crop is measured
      // against, and it's also the only way to crop without a pointer at all.
      if (cropId) nudgeCrop(ax * step, ay * step);
      else nudgeSelection(ax * step, ay * step);
      return;
    }
    // Enter opens the selected item: edit a card, press a button, zoom to a
    // frame, activate an embed. (Escape backs out of each.)
    if (e.key === 'Enter' && onCanvas && selectedNodes.size === 1) {
      e.preventDefault();
      if (cropId) exitCrop();        // reads as "apply" — the edits are already in
      else openSelectedNode([...selectedNodes][0]);
      return;
    }
    // Enter on a keyboard-selected connection edits its label (the pointer
    // path is a double-click on the line)
    if (e.key === 'Enter' && onCanvas && selectedConn) {
      e.preventDefault();
      beginConnLabelEdit(selectedConn);
      return;
    }
    // C starts a keyboard connection from the selected node (ports are drag-only)
    if (e.key.toLowerCase() === 'c' && !e.metaKey && !e.ctrlKey && !e.altKey &&
        onCanvas && selectedNodes.size === 1) {
      e.preventDefault();
      startKbConnect([...selectedNodes][0]);
      return;
    }
    // E steps through the selected node's connections (or the next one once a
    // connection is already highlighted); Shift+E steps backward — the keyboard
    // path to selecting an arrow
    if (e.key.toLowerCase() === 'e' && !e.metaKey && !e.ctrlKey && !e.altKey &&
        onCanvas && (selectedConn || selectedNodes.size === 1)) {
      e.preventDefault();
      cycleNodeConnections(e.shiftKey ? -1 : 1);
      return;
    }
    // Shift+F10 / the Menu key / bare M open the context menu for the current
    // selection, anchored on it — the keyboard equivalent of a right-click
    if (onCanvas && (selectedNodes.size === 1 || selectedConn) &&
        ((e.key === 'F10' && e.shiftKey) || e.key === 'ContextMenu' ||
         (e.key.toLowerCase() === 'm' && !e.metaKey && !e.ctrlKey && !e.altKey))) {
      e.preventDefault();
      openMenuForSelection();
      return;
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && boardKeys && (selectedNodes.size || selectedConn)) {
      e.preventDefault();
      if (selectedConn) deleteConnection(selectedConn);
      if (selectedNodes.size) deleteNodes([...selectedNodes]);
    }
    if (e.key === 'Escape') {
      if (editing) ae.blur();
      else if (!onCanvas && ae.blur) ae.blur();   // step out of the chrome, back to the canvas
      else if (cropId) exitCrop();
      else if (interactiveId) setInteractive(interactiveId, false);
      // stepping out of a connection cycle lands back on the node it began
      // from, not all the way to an empty selection
      else if (selectedConn && connCycleFrom && getNode(connCycleFrom)) selectNode(connCycleFrom);
      else clearSelection();
    }
  });

  // Immovable while docked (shared by drag and nudge): a docked REGION's rect
  // anchors its tab's contents, and an ITEM has no world coordinates at all.
  function excludeImmovable(ids) {
    if (dock) for (const t of dock.tabs) ids.delete(t.nodeId);
    for (const nid of [...ids]) if (isDockItem(nid)) ids.delete(nid);
  }
  const ARROW_DELTA = {
    ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
  };
  // Keyboard move: same semantics as the pointer drag — every selected node
  // moves, and a frame set to move its contents carries them along.
  function nudgeSelection(dx, dy) {
    const carried = new Set(selectedNodes);
    for (const nid of selectedNodes) {
      const n = getNode(nid);
      if (n && n.data.kind === 'frame' && n.data.moveContents && !isDockTab(nid)) {
        for (const cid of frameContents(nid)) carried.add(cid);
      }
      // a docked button moves as its assembly's root, same as dragging it
      if (n && n.data.kind === 'button' && n.data.attachedTo) {
        const root = dockRoot(nid);
        if (root && root !== nid && nodeEls.get(root)) {
          carried.delete(nid);
          carried.add(root);
        }
      }
    }
    // last, after expansion AND root substitution: a button docked to a frame
    // in the side panel used to swap in that frame and move it
    excludeImmovable(carried);
    for (const nid of carried) {
      const n = getNode(nid);
      if (!n) continue;
      n.data.x += dx; n.data.y += dy;
      const el = nodeEls.get(nid);
      if (el) { el.style.left = n.data.x + 'px'; el.style.top = n.data.y + 'px'; }
      redrawConnectionsFor(nid);
    }
    if (selectedNodes.size === 1) {
      const id = [...selectedNodes][0];
      // follow at nudge speed — a partly off-screen node must not yank the
      // whole viewport into a full rescue on every keypress
      const z = ctxViewport(inDock(id) ? 'dock' : 'main').zoom;
      ensureNodeVisible(id, { maxPan: Math.max(Math.abs(dx), Math.abs(dy)) * z });
    }
    scheduleFrameEval();
    // affects.ids covers every node that actually moved, so a nudge that
    // carries a dock root still re-derives its docked buttons' position
    commit({ coalesce: true, affects: { ids: [...carried], color: false } });   // a burst of nudges undoes as one step
  }

  function openSelectedNode(id) {
    const data = board.cards[id];
    if (data && data.kind === 'button') { runButtonAction(id); return; }
    if (data && data.kind === 'frame') { frameNode(id); return; }
    if (data && data.kind === 'image') { enterCrop(id); return; }
    if (data) {                                    // plain card → edit its body
      const el = nodeEls.get(id);
      const bodyEl = el && el.querySelector('.card-body');
      if (!bodyEl) return;
      bodyEl.focus();
      const r = document.createRange();            // caret at the end, not a full select
      r.selectNodeContents(bodyEl); r.collapse(false);
      const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
      return;
    }
    if (board.iframes[id]) setInteractive(id, true);   // embed → interact mode
  }

  // F6 pane cycling: canvas → toolbar → palette → zoom bar → settings → help → canvas.
  const FOCUS_REGIONS = ['#toolbar', '#tools', '#zoombar', '#settings-wrap', '#help-wrap'];
  function cycleFocusRegion(dir) {
    const ae = document.activeElement;
    const cur = FOCUS_REGIONS.findIndex((sel) => ae && ae.closest && ae.closest(sel));
    let next = cur === -1 ? (dir > 0 ? 0 : FOCUS_REGIONS.length - 1) : cur + dir;
    if (next < 0 || next >= FOCUS_REGIONS.length) {          // wrapped → back to the canvas
      if (ae && ae.blur) ae.blur();
      return;
    }
    const target = document.querySelector(FOCUS_REGIONS[next] + ' button:not([disabled]):not(.hidden)');
    if (target) target.focus();
  }

  // While Ctrl/⌘ is held, let the canvas capture the wheel even over an
  // interactive frame (CSS drops the frame's pointer-events), so zoom works
  // there instead of triggering the browser's own page zoom. Best-effort: it
  // can't help once keyboard focus is inside a cross-origin frame, nor for
  // trackpad pinch (which has no real key press) — exit interact mode for those.
  const onModifier = (e) => {
    document.body.classList.toggle('zoom-modifier', e.ctrlKey || e.metaKey);
  };
  window.addEventListener('keydown', onModifier);
  window.addEventListener('keyup', onModifier);
  window.addEventListener('blur', () => document.body.classList.remove('zoom-modifier'));

  // ════════════════════════════════════════════════════════
  //  RICH TEXT — card bodies are sanitized HTML, edited with a
  //  mini toolbar (bold / italic / list) and inline node links.
  // ════════════════════════════════════════════════════════
  // Tables aren't offered by the toolbar, but pasted ones (GitHub, docs)
  // keep their structure rather than collapsing to a run of text.
  const ALLOWED_TAGS = new Set(['B', 'I', 'EM', 'STRONG', 'U', 'UL', 'OL', 'LI', 'BR', 'DIV', 'P', 'SPAN', 'A', 'IMG',
    'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TH', 'TD', 'CAPTION']);

  // Parse UNTRUSTED markup where nothing in it can act. An element made with
  // document.createElement belongs to the live page even while detached: give
  // it `<img src=x onerror=…>` via innerHTML and the image starts loading and
  // the handler RUNS in our origin — before any sanitizer reads a node. A
  // DOMParser document has no browsing context, so nothing loads, fetches or
  // executes there. Every parse of stored/imported/merged HTML that hasn't been
  // through sanitizeHtml() yet must come through here (sanitizeHtml included).
  function inertHtml(html) {
    return new DOMParser().parseFromString(String(html || ''), 'text/html').body;
  }

  function sanitizeHtml(html) {
    const src = inertHtml(html);
    const out = document.createElement('div');
    const copy = (from, to) => {
      from.childNodes.forEach((n) => {
        if (n.nodeType === 3) {
          to.appendChild(document.createTextNode(n.nodeValue));
        } else if (n.nodeType === 1 && ALLOWED_TAGS.has(n.tagName)) {
          // Images: an asset reference, or an embedded data URI. A remote src
          // would leak views (and break offline), so anything else is dropped.
          //
          // The blob: URL that hydrateAssets() puts on a live image is dropped
          // right here on its way back into a record — which is what lets the
          // src whitelist stay data:-only even though rendered images now carry
          // a blob src. Nothing but data: ever earns its way into stored HTML.
          if (n.tagName === 'IMG') {
            const asset = n.getAttribute('data-asset') || '';
            const src = n.getAttribute('src') || '';
            const img = document.createElement('img');
            if (/^a_[a-z0-9]{4,64}$/.test(asset)) img.setAttribute('data-asset', asset);
            else if (/^data:image\//.test(src)) img.setAttribute('src', src);   // legacy inline, or pasted HTML
            else return;
            // Intrinsic size, so an image that hasn't resolved yet (or whose
            // bytes are on another device) holds its box instead of collapsing.
            for (const attr of ['width', 'height']) {
              const v = n.getAttribute(attr);
              if (v && /^\d{1,5}$/.test(v)) img.setAttribute(attr, v);
            }
            to.appendChild(img);
            return;
          }
          const el = document.createElement(n.tagName.toLowerCase());
          // Cell spans are structure, not styling — without them a spanned
          // table re-flows into the wrong columns.
          if (n.tagName === 'TD' || n.tagName === 'TH') {
            for (const attr of ['colspan', 'rowspan']) {
              const v = n.getAttribute(attr);
              if (v && /^\d+$/.test(v)) el.setAttribute(attr, v);
            }
          }
          if (n.tagName === 'A') {
            const href = n.getAttribute('href') || '';
            // A chip is a `#node=` href, full stop — the form insertLink writes.
            // Trusting the class let shared content dress an outside URL as a
            // board chip, and copying data-node let the chip and its href name
            // different items; both now derive from the href.
            const chipId = /^#node=/.test(href) && n.classList.contains('node-link')
              ? deepLinkNodeId(href) : null;
            if (/^#node=/.test(href) || /^https?:\/\//i.test(href)) el.setAttribute('href', href);
            if (chipId) {
              el.className = 'node-link';
              el.setAttribute('data-node', chipId);
              el.setAttribute('contenteditable', 'false');
            } else if (/^https?:\/\//i.test(href)) {
              el.setAttribute('target', '_blank');
              el.setAttribute('rel', 'noopener noreferrer');
            }
          }
          copy(n, el);
          to.appendChild(el);
        } else if (n.nodeType === 1 && !/^(SCRIPT|STYLE)$/.test(n.tagName)) {
          copy(n, to);     // drop the tag, keep its sanitized children
        }
      });
    };
    copy(src, out);
    return out.innerHTML;
  }

  // The other half of the sanitizer's image contract: a stored `<img
  // data-asset>` has no src, so give it one from the asset store. Idempotent —
  // renderCard calls it on every render, and a card re-renders constantly.
  //
  // Async by nature (IndexedDB), so it re-checks the element before writing:
  // a pull can replace the whole body between the query and its answer.
  function hydrateAssets(root) {
    for (const img of root.querySelectorAll('img[data-asset]')) {
      const id = img.dataset.asset;
      if (img.dataset.assetLoaded === id) continue;
      ASSETS.url(id).then((u) => {
        if (!img.isConnected || img.dataset.asset !== id) return;
        if (u) { img.src = u; img.dataset.assetLoaded = id; img.classList.remove('asset-missing'); }
        // No bytes on this device: a board synced before its images arrived, or
        // an evicted store. Show a sized placeholder rather than nothing, and
        // leave assetLoaded unset so a later render tries again.
        else img.classList.add('asset-missing');
      });
    }
  }

  // Follow a link inside a card body: node links frame their target;
  // external (http) links open in a new tab.
  function followLink(a) {
    const href = a.getAttribute('href');
    const nid = linkTargetId(a);
    if (nid && getNode(nid)) { frameNode(nid); selectNode(nid); return; }
    // a deleted target: say so rather than doing nothing (or, for a deep
    // link, opening the whole app in a new tab only to land on nothing)
    if (nid) { explainBrokenLink(nid); return; }
    if (href && /^https?:/i.test(href)) window.open(href, '_blank', 'noopener');
  }
  // The board item a card-body link names: a chip's data-node, or a pasted
  // Copy-ID deep link — still a node link, just spelled as a URL.
  function linkTargetId(a) {
    return a.dataset.node || deepLinkNodeId(a.getAttribute('href'));
  }

  // A link whose item is gone shows as broken (dimmed, ⚠). Derived view state,
  // never stored: sanitizeHtml drops the class and title on the way into a
  // record, so an undo or merge that restores the item heals the link on the
  // next refresh, and nothing about it syncs. Refreshed by renderCard (its own
  // body), reconcileToBoard (undo/pull/merge), deleteNodes and a paste that
  // brings cut items back under their old ids.
  function refreshBrokenLinks(root) {
    for (const a of (root || document).querySelectorAll('.card-body a[href]')) {
      const id = linkTargetId(a);
      const broken = !!id && !getNode(id);
      if (a.classList.contains('link-broken') === broken) continue;
      a.classList.toggle('link-broken', broken);
      if (broken) a.title = 'Linked item was deleted';
      else a.removeAttribute('title');
    }
  }

  // Same non-blocking shape as the merge/storage notices, in its own slot.
  const linkNotice = document.createElement('div');
  linkNotice.id = 'link-notice';
  linkNotice.className = 'app-notice hidden';
  linkNotice.setAttribute('role', 'status');
  linkNotice.innerHTML =
    '<span class="notice-text"></span>' +
    '<button class="notice-show hidden" type="button">Undo</button>' +
    '<button class="notice-dismiss" type="button" title="Dismiss" aria-label="Dismiss">×</button>';
  document.body.appendChild(linkNotice);
  let linkNoticeTimer = null;
  let linkNoticeId = null;
  const hideLinkNotice = () => { linkNotice.classList.add('hidden'); clearTimeout(linkNoticeTimer); };
  linkNotice.querySelector('.notice-dismiss').addEventListener('click', hideLinkNotice);
  // Re-check at click time: the button lives 6 s, and an edit made meanwhile
  // would otherwise be what this Undo reverts, with the item still gone.
  linkNotice.querySelector('.notice-show').addEventListener('click', () => {
    hideLinkNotice();
    if (undoWouldRestore(linkNoticeId)) undo();
  });
  // Offer Undo only when the very next undo step is the one that restores it.
  function explainBrokenLink(id) {
    linkNoticeId = id;
    const canUndo = undoWouldRestore(id);
    linkNotice.querySelector('.notice-text').textContent = canUndo
      ? 'The item this links to was just deleted.'
      : 'The item this links to was deleted.';
    linkNotice.querySelector('.notice-show').classList.toggle('hidden', !canUndo);
    linkNotice.classList.remove('hidden');
    clearTimeout(linkNoticeTimer);
    linkNoticeTimer = setTimeout(hideLinkNotice, 6000);
  }
  // Track ⌘/Ctrl so the CSS can show a hand over links in the card being
  // edited only while a click would follow them. Observes, never intercepts:
  // no preventDefault, so it needs no onCanvas/editing guard. pointermove
  // catches a modifier pressed while another window had focus.
  const syncLinkMod = (e) => document.body.classList.toggle('link-mod', e.metaKey || e.ctrlKey);
  window.addEventListener('keydown', syncLinkMod);
  window.addEventListener('keyup', syncLinkMod);
  window.addEventListener('pointermove', syncLinkMod, { passive: true });
  window.addEventListener('blur', () => document.body.classList.remove('link-mod'));

  function saveCardBody(id, bodyEl) {
    const data = board.cards[id];
    if (!data) return;
    data.body = sanitizeHtml(bodyEl.innerHTML);
    redrawConnectionsFor(id);   // body height may have changed
    commit({ coalesce: true, affects: { ids: [id], color: false } });
  }

  // A card's label: its title, else a short snippet of its body text.
  function cardSnippet(data) {
    if (data.title && data.title.trim()) return data.title.trim();
    const tmp = document.createElement('div');
    tmp.innerHTML = sanitizeHtml(data.body || '');
    const t = (tmp.textContent || '').trim().replace(/\s+/g, ' ');
    if (t) return t.slice(0, 40);
    return tmp.querySelector('img') ? '(image)' : '(untitled)';
  }
  function nodeTitle(id) {
    const n = getNode(id);
    return n ? recordTitle(n.type, n.data) : 'node';
  }
  // The same name from a bare record — the merge labels records that may not
  // be on the live board.
  function recordTitle(type, d) {
    if (type === 'card') {
      if (d.kind === 'button') return d.title || 'Button';
      if (d.kind === 'frame') return d.title || 'Frame';
      if (d.kind === 'image') return d.title || '(image)';
      return cardSnippet(d);
    }
    return d.title || labelFor(d.src);
  }
  // One label per kind, shared by the node picker, ⌘K, and the context menu's
  // Delete item — a new kind that forgets one of those reads as a bug.
  const CARD_KIND_LABEL = { button: 'Button', frame: 'Frame', image: 'Image' };
  function nodeKind(id) {
    const n = getNode(id);
    if (!n) return '';
    if (n.type === 'card') return CARD_KIND_LABEL[n.data.kind] || 'Card';
    return 'Embed';
  }

  // ── floating toolbar ──
  let activeBody = null;        // { id, el } of the card body being edited
  let savedRange = null;        // selection captured when opening the picker
  let editingLink = null;       // an existing link (node chip or web link) the picker will re-target

  // The link the caret/selection is currently on (so the link button edits
  // it instead of inserting a new one), or null.
  function linkAtSelection(bodyEl) {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return null;
    const r = sel.getRangeAt(0);
    if (!bodyEl.contains(r.startContainer)) return null;
    const LINK = 'a.node-link, a[href]';
    const isLink = (n) => (n && n.nodeType === 1 && n.matches && n.matches(LINK)) ? n : null;
    // 1) caret inside a link: the usual case for a web link (its text is
    //    editable), rare for a chip (contenteditable=false). Both ends must sit
    //    in the SAME link — a drag that starts on a link's text and runs on
    //    past it is a request to link that wider text, not to edit the link.
    const linkAround = (cont) => {
      const el = cont.nodeType === 3 ? cont.parentElement : cont;
      const a = el && el.closest && el.closest(LINK);
      return a && bodyEl.contains(a) ? a : null;
    };
    const anc = linkAround(r.startContainer);
    if (anc) return linkAround(r.endContainer) === anc ? anc : null;
    if (!r.collapsed && linkAround(r.endContainer)) return null;
    // 2) element container: chip selected, or sitting at / just before the offset
    const fromEl = (cont, off) => cont && cont.nodeType === 1
      ? (isLink(cont.childNodes[off]) || isLink(cont.childNodes[off - 1])) : null;
    // 3) text container: chip is the adjacent sibling of the caret
    const fromText = (cont, off) => {
      if (!cont || cont.nodeType !== 3) return null;
      if (off === 0) return isLink(cont.previousSibling);
      if (off === cont.length) return isLink(cont.nextSibling);
      return null;
    };
    return fromEl(r.startContainer, r.startOffset) || fromEl(r.endContainer, r.endOffset)
        || fromText(r.startContainer, r.startOffset) || fromText(r.endContainer, r.endOffset);
  }
  const textToolbar = document.getElementById('text-toolbar');
  const nodePicker = document.getElementById('node-picker');
  const npFilter = document.getElementById('np-filter');
  const npList = document.getElementById('np-list');
  const npNav = makeListNav(npList, npFilter);

  // The node the toolbar is anchored to, so it can re-track the card as the
  // board pans/zooms (the toolbar is fixed-positioned in screen space).
  let textToolbarEl = null;
  // Clamping keeps the controls fully readable while their card is partly on
  // screen (e.g. hugging a screen edge). Once the card is completely out of
  // view the clamp must release so they scroll off WITH the card — otherwise
  // they hug the edge, detached from anything visible.
  const anchorOnScreen = (r) =>
    r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight;

  // Off/return glide, shared by the toolbar and its picker.
  //
  // On screen the controls track the card every frame with NO transition
  // (instant, no lag). The 0.3s ease runs only around the two crossings, and the
  // two directions are NOT symmetric:
  //
  //  • Leaving: the card is fleeing, so re-pointing the target every frame would
  //    restart the ease and the control could never keep up — it'd hang at the
  //    edge. So we ease ONCE to a fully-off target, then FREEZE (a released flag)
  //    until the card comes back.
  //  • Returning: the card comes to REST, so we CHASE it — each frame eases
  //    toward its CURRENT spot (never a stale one it can overshoot past) and lock
  //    on the moment the control lands within LOCK_DIST. That kills both the
  //    overshoot and the freeze-then-snap.
  //
  // A `.gliding` class carries the transition; a settle timer re-runs the
  // positioner after an ease so a card at rest still locks with no further pans.
  const GLIDE_MS = 300;
  const LOCK_DIST = 40;   // px: how near the card the returning control locks on
  // Push a control fully off screen toward whichever edge(s) its card exited,
  // keeping its natural coordinate on the perpendicular axis so it slides
  // straight off rather than diagonally to a corner.
  function offScreenTarget(r, natLeft, natTop, w, h) {
    let left = natLeft, top = natTop;
    if (r.right <= 0) left = -w - 24;
    else if (r.left >= innerWidth) left = innerWidth + 24;
    if (r.bottom <= 0) top = -h - 24;
    else if (r.top >= innerHeight) top = innerHeight + 24;
    return { left, top };
  }
  function glideTo(el, left, top, onSettle) {
    clearTimeout(el._glideTimer);
    if (!el.classList.contains('gliding')) { el.classList.add('gliding'); void el.offsetWidth; }
    el.style.left = left + 'px';
    el.style.top = top + 'px';
    el._glideTimer = setTimeout(onSettle, GLIDE_MS + 40);   // re-evaluate once the ease lands
  }
  function lockTo(el, left, top) {
    clearTimeout(el._glideTimer);
    el.classList.remove('gliding');
    el.style.left = left + 'px';
    el.style.top = top + 'px';
  }
  const near = (el, left, top) => {
    const c = el.getBoundingClientRect();
    return Math.abs(c.left - left) <= LOCK_DIST && Math.abs(c.top - top) <= LOCK_DIST;
  };

  let toolbarReleased = false;
  // Returns true if it (re)positioned, false if it left a frozen off-screen
  // toolbar untouched — so the picker only re-tracks when the toolbar moved.
  // The floating editing chrome scales with the card's own window zoom
  // (main canvas or docked panel), clamped so it never becomes unusably
  // small or comically large — otherwise a zoomed panel card gets a toolbar
  // wildly out of proportion with the text being edited.
  function editUiScale(cardEl) {
    const id = cardEl && cardEl.dataset && cardEl.dataset.id;
    const z = id && inDock(id) && dock ? ctxViewport('dock').zoom : board.viewport.zoom;
    return Math.max(0.7, Math.min(1.6, z));
  }
  function positionTextToolbar(cardEl) {
    const r = cardEl.getBoundingClientRect();
    textToolbar.style.transformOrigin = '0 0';
    textToolbar.style.transform = `scale(${editUiScale(cardEl)})`;
    const tb = textToolbar.getBoundingClientRect();     // post-scale footprint
    const th = tb.height, tw = tb.width;
    let left = Math.max(8, Math.min(r.left, innerWidth - tw - 8));
    let top = r.top - th - 8;
    if (top < 8) top = r.bottom + 8;                          // flip below when clipped above
    top = Math.max(8, Math.min(top, innerHeight - th - 8));   // …and never off the bottom
    if (!anchorOnScreen(r)) {
      if (toolbarReleased) return false;                      // fleeing card → freeze, don't chase
      toolbarReleased = true;                                 // just crossed off → one ease out
      const t = offScreenTarget(r, left, top, tw, th);
      glideTo(textToolbar, t.left, t.top, repositionTextToolbar);
      return true;
    }
    if (toolbarReleased) {                                    // returning → chase the card, lock when near
      if (near(textToolbar, left, top)) { toolbarReleased = false; lockTo(textToolbar, left, top); }
      else glideTo(textToolbar, left, top, repositionTextToolbar);
      return true;
    }
    lockTo(textToolbar, left, top);                           // steady on-screen tracking → instant
    return true;
  }
  // Cards auto-size to their text, so typing moves the anchor the toolbar is
  // pinned to. That only matters below the card — a card grows DOWNWARD from a
  // fixed top edge, so the flipped-below toolbar is the one that ends up
  // sitting on the text it belongs to. Observed rather than driven from the
  // body's `input` handler: growth is rarer than keystrokes, and the
  // positioner reads layout, so per-keystroke would thrash it.
  const editedCardResize = new ResizeObserver(() => repositionTextToolbar());

  function showTextToolbar(cardEl) {
    textToolbarEl = cardEl;
    toolbarReleased = false;
    textToolbar.classList.remove('gliding');
    clearTimeout(textToolbar._glideTimer);
    textToolbar.classList.remove('hidden');
    positionTextToolbar(cardEl);
    refreshTextToolbarState();         // opens showing where the caret already is
    editedCardResize.disconnect();     // one card at a time — the focused one
    editedCardResize.observe(cardEl);
  }
  function repositionTextToolbar() {
    if (textToolbarEl && !textToolbar.classList.contains('hidden')) {
      const moved = positionTextToolbar(textToolbarEl);
      // the node picker hangs off the toolbar's link button — move it with the
      // toolbar, but only when the toolbar actually moved (so a frozen
      // off-screen toolbar doesn't drag the picker along frame after frame)
      if (moved && !nodePicker.classList.contains('hidden')) positionNodePicker();
    }
  }
  function hideTextToolbar() {
    editedCardResize.disconnect();
    textToolbar.classList.add('hidden');
    textToolbarEl = null;
    closeNodePicker();
    activeBody = null;
  }
  function hideTextToolbarIfIdle() {
    const ae = document.activeElement;
    if (ae && (ae.closest('#text-toolbar') || ae.closest('#node-picker'))) return;
    if (ae && ae.classList && ae.classList.contains('card-body')) return;
    hideTextToolbar();
  }

  document.execCommand('styleWithCSS', false, false);  // prefer <b>/<i> over inline styles
  textToolbar.querySelectorAll('[data-cmd]').forEach((btn) => {
    btn.addEventListener('mousedown', (e) => e.preventDefault());  // keep the selection
    btn.addEventListener('click', () => {
      document.execCommand(btn.dataset.cmd, false);
      if (activeBody) saveCardBody(activeBody.id, activeBody.el);
      refreshTextToolbarState();     // the command just changed what it reports
    });
  });

  // Light up whichever commands are already in force at the caret. Without this
  // the buttons are pure actions with no state, so mid-sentence there's no way
  // to tell whether the next character comes out bold — and no way to see that
  // a click turned bold OFF rather than on.
  function refreshTextToolbarState() {
    if (!activeBody || textToolbar.classList.contains('hidden')) return;
    for (const btn of textToolbar.querySelectorAll('[data-cmd]')) {
      // queryCommandState throws on some commands in some engines, and reports
      // against the document selection — which is still inside the body here,
      // because the buttons preventDefault their mousedown.
      let on = false;
      try { on = document.queryCommandState(btn.dataset.cmd); } catch { on = false; }
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', String(on));
    }
  }
  // selectionchange is the only event that fires for every way the caret can
  // move — typing, arrows, clicking, and the browser's own ⌘B.
  document.addEventListener('selectionchange', refreshTextToolbarState);

  // ── inline node links ──
  const ttLink = document.getElementById('tt-link');
  // Capture where the link goes BEFORE focus leaves the card. mousedown is the
  // last moment a pointer press still has it; a keyboard or screen-reader
  // activation fires click alone, so click captures too unless mousedown just
  // did — otherwise it would reuse a range left over from an earlier pick.
  let linkCaptured = false;
  function captureLinkTarget() {
    const sel = window.getSelection();
    const r = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
    savedRange = r && activeBody && activeBody.el.contains(r.startContainer) ? r.cloneRange() : null;
    // if the caret/selection is on an existing link, the picker re-targets it
    editingLink = activeBody ? linkAtSelection(activeBody.el) : null;
  }
  ttLink.addEventListener('mousedown', (e) => {
    e.preventDefault();
    captureLinkTarget();
    linkCaptured = true;
    // A press released elsewhere never clicks; left set, the flag made a later
    // keyboard press reuse this spot. A release ON the button clicks, and the
    // click clears it. Capture phase: the canvas stops some releases bubbling.
    window.addEventListener('mouseup', (ev) => { if (!ttLink.contains(ev.target)) linkCaptured = false; },
      { once: true, capture: true });
  });
  ttLink.addEventListener('click', () => {
    if (!linkCaptured) captureLinkTarget();
    linkCaptured = false;
    openNodePicker();
  });

  let pickerReleased = false;
  function positionNodePicker() {
    if (!textToolbarEl) return;
    const cardR = textToolbarEl.getBoundingClientRect();
    // Anchor to the toolbar's TARGET position (its inline left/top) plus the
    // link button's fixed offset within it — NOT the button's live rect. While
    // the toolbar glides its rect is mid-transition; reading it would make the
    // picker chase a moving anchor. The target keeps the picker glued to it.
    const barLeft = parseFloat(textToolbar.style.left) || 0;
    const barTop = parseFloat(textToolbar.style.top) || 0;
    // the picker matches the toolbar's zoom-scale; anchor math multiplies the
    // link button's UNSCALED offsets by the same factor
    const s = editUiScale(textToolbarEl);
    nodePicker.style.transformOrigin = '0 0';
    nodePicker.style.transform = `scale(${s})`;
    const pr = nodePicker.getBoundingClientRect();
    const pw = pr.width, ph = pr.height;
    let left = Math.max(8, Math.min(barLeft + ttLink.offsetLeft * s, innerWidth - pw - 8));
    const top = barTop + (ttLink.offsetTop + ttLink.offsetHeight) * s + 6;
    if (!anchorOnScreen(cardR)) {                             // fleeing card → ease off once, freeze
      if (pickerReleased) return;
      pickerReleased = true;
      const t = offScreenTarget(cardR, left, top, pw, ph);
      glideTo(nodePicker, t.left, t.top, positionNodePicker);
      return;
    }
    if (pickerReleased) {                                     // returning → chase, lock when near
      if (near(nodePicker, left, top)) { pickerReleased = false; lockTo(nodePicker, left, top); }
      else glideTo(nodePicker, left, top, positionNodePicker);
      return;
    }
    lockTo(nodePicker, left, top);                            // steady tracking → instant
  }
  function isWebLink(a) { return !!a && !a.classList.contains('node-link'); }
  let pickerFor = null;          // id of the card the open picker belongs to
  function openNodePicker() {
    if (!activeBody) return;
    pickerFor = activeBody.id;
    // editing a web link: start from its current URL so a typo fix is one
    // keystroke away (it's selected, so typing a search replaces it)
    const prefill = isWebLink(editingLink) ? (editingLink.getAttribute('href') || '') : '';
    renderPickerList(prefill);
    pickerReleased = false;
    nodePicker.classList.remove('gliding');
    clearTimeout(nodePicker._glideTimer);
    nodePicker.classList.remove('hidden');
    positionNodePicker();
    npFilter.value = prefill;
    npFilter.placeholder = editingLink ? 'Change link target…' : 'Search this board, or paste an ID or URL…';
    npFilter.focus();
    npFilter.select();
  }
  function closeNodePicker() {
    nodePicker.classList.add('hidden');
    editingLink = null;
    savedRange = null;           // never carried into a later pick
    pickerFor = null;
  }
  // Focus moved into a different card while the picker was open: its saved
  // range and link belong to the card it was opened from, so close it rather
  // than let a pick land in one card while another card's record is saved.
  function closeNodePickerForOtherCard(id) {
    if (pickerFor && pickerFor !== id && !nodePicker.classList.contains('hidden')) closeNodePicker();
  }

  function renderPickerList(filter) {
    hydrateAll();          // search text lives in the DOM
    // accept a pasted "#node=ID" / full deep link, else plain text/id
    const raw = (filter || '').trim();
    const deepId = deepLinkNodeId(raw);
    const f = (deepId || raw).toLowerCase();

    npList.innerHTML = '';
    // re-targeting an existing chip: offer the way OUT of having a link at
    // all — unwrap it to plain text (there's no other affordance for this)
    if (editingLink) {
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'np-item np-remove';
      rm.innerHTML = '<span class="np-type">unlink</span><span class="np-label">Remove link</span>';
      rm.addEventListener('mousedown', (e) => e.preventDefault());
      rm.addEventListener('click', removeEditingLink);
      npList.appendChild(rm);
    }
    const ids = [...nodeEls.keys()].filter((id) => !activeBody || id !== activeBody.id);
    let any = false;
    for (const id of ids) {
      const kind = nodeKind(id);
      const primary = nodeTitle(id);
      const hay = (kind + ' ' + primary + ' ' + id).toLowerCase();  // match label OR id
      if (f && !hay.includes(f)) continue;
      any = true;
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'np-item';
      item.dataset.id = id;
      item.innerHTML = '<span class="np-type"></span><span class="np-label"></span><span class="np-id"></span>';
      item.querySelector('.np-type').textContent = kind;
      item.querySelector('.np-label').textContent = primary;
      item.querySelector('.np-id').textContent = id;
      item.addEventListener('mousedown', (e) => e.preventDefault());
      item.addEventListener('click', () => insertNodeLink(id));
      npList.appendChild(item);
    }
    // URL-shaped input offers a web link. A deep link that resolves on THIS
    // board is a node link (ARCHITECTURE.md → deep links), so no URL row then.
    // An explicit http(s):// is unambiguous and goes on top; a bare
    // "example.com" also matches things like "v1.2", so it yields to real
    // board hits and only wins Enter when nothing on the board matched.
    if (looksLikeUrl(raw) && !(deepId && getNode(deepId))) {
      const url = normalizeUrl(raw);
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'np-item np-url';
      item.innerHTML = '<span class="np-type">Web link</span><span class="np-label"></span>';
      item.querySelector('.np-label').textContent = url;
      item.addEventListener('mousedown', (e) => e.preventDefault());
      item.addEventListener('click', () => insertUrlLink(url));
      if (/^https?:\/\//i.test(raw)) npList.insertBefore(item, npList.querySelector('.np-item:not(.np-remove)'));
      else npList.appendChild(item);
      any = true;
    }
    if (!any) {
      const empty = document.createElement('div');
      empty.className = 'np-empty';
      empty.textContent = 'No matching nodes';
      npList.appendChild(empty);
    }
    // Auto-highlight the top search hit, same as the other two pickers — but
    // never the Remove row, so a bare Enter right after reopening the picker
    // still means "take the top hit," not "unlink." An explicit arrow press
    // can still reach Remove; see the keydown handler below.
    const built = [...npList.querySelectorAll('.np-item')];
    const initial = built.findIndex((el) => !el.classList.contains('np-remove'));
    npNav.setSel(initial === -1 ? null : initial);
  }
  // The picker's filter input holds focus while it's open, so ITS blur is the
  // "user clicked away" signal — without this, clicking the canvas from the
  // picker stranded the toolbar and picker on screen (the only other blur
  // hook is on the card body, which blurred long before).
  npFilter.addEventListener('blur', () => { setTimeout(hideTextToolbarIfIdle, 150); });
  npFilter.addEventListener('input', () => renderPickerList(npFilter.value));
  npFilter.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeNodePicker(); if (activeBody) activeBody.el.focus(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); npNav.move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); npNav.move(-1); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      // an explicit arrow-key pick (including Remove) wins; otherwise Enter
      // means "take the top search hit" and must skip Remove
      const target = npNav.selected() || npList.querySelector('.np-item:not(.np-remove)');
      if (target) target.click();
    }
  });

  // Unwrap the link being edited, keeping its contents (a web link's text is
  // ordinary editable text and may carry formatting; a chip's is plain).
  function removeEditingLink() {
    if (activeBody && editingLink && activeBody.el.contains(editingLink)) {
      editingLink.replaceWith(...editingLink.childNodes);
      saveCardBody(activeBody.id, activeBody.el);
    }
    closeNodePicker();
    if (activeBody) activeBody.el.focus();
  }

  function makeNodeLink(targetId, text) {
    const a = document.createElement('a');
    a.className = 'node-link';
    a.setAttribute('href', '#node=' + encodeURIComponent(targetId));
    a.setAttribute('data-node', targetId);
    a.setAttribute('contenteditable', 'false');
    a.textContent = text;
    return a;
  }
  // Same attributes sanitizeHtml() gives a web link, so the live DOM matches
  // what the next render of the saved body produces.
  function makeWebLink(url, text) {
    const a = document.createElement('a');
    a.setAttribute('href', url);
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
    a.textContent = text;
    return a;
  }
  // A link whose text is still what the picker filled in (a node's title, or
  // the URL itself) follows a re-target; text the user typed is kept.
  function hasAutoLabel(a) {
    return isWebLink(a)
      ? a.textContent === a.getAttribute('href')
      : a.textContent === nodeTitle(a.dataset.node);
  }

  // Replace the selection captured when the picker opened (or the caret) with
  // the link `build(selectedText)` returns, leaving the caret after it.
  function insertLinkAtSelection(build) {
    // Pin the card NOW: restoring a range can move focus, and the focus
    // handler would repoint activeBody — saving one card's DOM into another's record.
    const { id, el: bodyEl } = activeBody;
    bodyEl.focus();
    const sel = window.getSelection();
    sel.removeAllRanges();
    if (savedRange && bodyEl.contains(savedRange.startContainer)) sel.addRange(savedRange);
    else {
      const end = document.createRange();   // no usable range in this card: append at its end
      end.selectNodeContents(bodyEl);
      end.collapse(false);
      sel.addRange(end);
    }
    const range = sel.rangeCount ? sel.getRangeAt(0) : null;
    const a = build(range && !range.collapsed ? range.toString() : '');

    if (range) {
      range.deleteContents();
      range.insertNode(a);
      const space = document.createTextNode(' ');
      a.after(space);
      const after = document.createRange();
      after.setStartAfter(space);
      after.collapse(true);
      sel.removeAllRanges();
      sel.addRange(after);
    } else {
      bodyEl.appendChild(a);
    }
    closeNodePicker();
    saveCardBody(id, bodyEl);
  }

  function insertNodeLink(targetId) {
    if (!activeBody) return;
    const bodyEl = activeBody.el;

    // Editing an existing link: re-target it (and refresh an auto label).
    if (editingLink && bodyEl.contains(editingLink)) {
      const auto = hasAutoLabel(editingLink);
      if (isWebLink(editingLink)) {
        // a web link becomes a chip — a different element, not new attributes.
        // A hand-written label moves over node-for-node so its bold/italic
        // survives (sanitizeHtml keeps formatting inside a chip).
        const chip = makeNodeLink(targetId, auto ? nodeTitle(targetId) : '');
        if (!auto) chip.replaceChildren(...editingLink.childNodes);
        editingLink.replaceWith(chip);
      } else {
        editingLink.dataset.node = targetId;
        editingLink.setAttribute('href', '#node=' + encodeURIComponent(targetId));
        if (auto) editingLink.textContent = nodeTitle(targetId);
      }
      closeNodePicker();
      refreshBrokenLinks(bodyEl);   // a re-targeted broken link is whole again
      saveCardBody(activeBody.id, bodyEl);
      return;
    }
    insertLinkAtSelection((text) => makeNodeLink(targetId, text || nodeTitle(targetId)));
  }

  function insertUrlLink(url) {
    if (!activeBody) return;
    const bodyEl = activeBody.el;

    if (editingLink && bodyEl.contains(editingLink)) {
      const auto = hasAutoLabel(editingLink);
      if (isWebLink(editingLink)) {
        editingLink.setAttribute('href', url);
        if (auto) editingLink.textContent = url;
      } else {
        editingLink.replaceWith(makeWebLink(url, auto ? url : editingLink.textContent));
      }
      closeNodePicker();
      refreshBrokenLinks(bodyEl);
      saveCardBody(activeBody.id, bodyEl);
      return;
    }
    insertLinkAtSelection((text) => makeWebLink(url, text || url));
  }

  // ════════════════════════════════════════════════════════
  //  QUICK JUMP (⌘K) — search every card/frame by its visible text and fly
  //  the viewport to the pick. Arrow keys move the highlight, Enter jumps.
  // ════════════════════════════════════════════════════════
  const jumpEl = document.getElementById('jump');
  const jumpInput = document.getElementById('jump-input');
  const jumpList = document.getElementById('jump-list');
  const jumpNav = makeListNav(jumpList, jumpInput);

  // Everything findable about a node: its rendered text (title + card body),
  // a frame's URL, and the id (so a pasted deep-link id matches too).
  function nodeSearchText(id) {
    const n = getNode(id);
    const el = nodeEls.get(id);
    const extra = n && n.type === 'iframe' ? (n.data.src || '') : '';
    return ((el ? el.textContent : '') + ' ' + extra + ' ' + id).toLowerCase();
  }

  function openJump() {
    exitInteract();
    renderJumpList('');
    jumpEl.classList.remove('hidden');
    jumpInput.value = '';
    jumpInput.focus();
  }
  function closeJump() { jumpEl.classList.add('hidden'); }

  function jumpToNode(id) {
    closeJump();
    frameNode(id);
    selectNode(id);
    flashNode(id);
  }
  // A brief pulse so the eye lands on the found node after the viewport moves.
  function flashNode(id) {
    // the node plus its docked-button row flash as one assembly — landing on
    // a card whose buttons stay dark reads like the buttons aren't part of it
    const els = [nodeEls.get(id)].filter(Boolean);
    for (const [bid, c] of Object.entries(board.cards)) {
      if (c.kind === 'button' && c.attachedTo && dockRoot(bid) === id) {
        const bel = nodeEls.get(bid);
        if (bel) els.push(bel);
      }
    }
    for (const el of els) {
      el.classList.remove('flash');
      void el.offsetWidth;             // restart the animation if re-triggered
      el.classList.add('flash');
      const off = () => el.classList.remove('flash');
      el.addEventListener('animationend', off, { once: true });
      // Under prefers-reduced-motion the flash is a static ring (no animation,
      // so no animationend) — clear it on a timer instead.
      setTimeout(off, 1500);
    }
  }

  function renderJumpList(query) {
    hydrateAll();          // search text lives in the DOM
    const q = (query || '').trim().toLowerCase();
    jumpList.innerHTML = '';
    let any = false;
    for (const id of nodeEls.keys()) {
      if (q && !nodeSearchText(id).includes(q)) continue;
      any = true;
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'np-item';
      item.dataset.id = id;
      item.innerHTML = '<span class="np-type"></span><span class="np-label"></span><span class="np-id"></span>';
      item.querySelector('.np-type').textContent = nodeKind(id);
      item.querySelector('.np-label').textContent = nodeTitle(id);
      item.querySelector('.np-id').textContent = id;
      item.addEventListener('mousedown', (e) => e.preventDefault());
      item.addEventListener('click', () => jumpToNode(id));
      jumpList.appendChild(item);
    }
    if (!any) {
      const empty = document.createElement('div');
      empty.className = 'np-empty';
      empty.textContent = 'No matching items';
      jumpList.appendChild(empty);
    }
    jumpNav.setSel(0);
  }

  jumpInput.addEventListener('input', () => renderJumpList(jumpInput.value));
  jumpInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeJump(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); jumpNav.move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); jumpNav.move(-1); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      const sel = jumpNav.selected() || jumpList.querySelector('.np-item');
      if (sel) jumpToNode(sel.dataset.id);
    }
  });
  jumpEl.addEventListener('pointerdown', (e) => e.stopPropagation());
  window.addEventListener('pointerdown', (e) => {
    if (!jumpEl.classList.contains('hidden') && !jumpEl.contains(e.target)) closeJump();
  }, true);
  document.getElementById('findBtn').addEventListener('click', openJump);
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (jumpEl.classList.contains('hidden')) openJump(); else closeJump();
    }
  });

  // ════════════════════════════════════════════════════════
  //  SETTINGS — the cog (top right). Per-device preferences:
  //  stored under their own local key, never synced or merged.
  // ════════════════════════════════════════════════════════
  const SETTINGS_KEY = 'whiteboard:settings';
  const settings = { flyTo: true };
  try { Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {}); } catch (e) { /* absent/corrupt → defaults */ }
  function saveSettings() {
    writeKey(SETTINGS_KEY, JSON.stringify(settings));
  }
  const settingsBtn = document.getElementById('settingsBtn');
  const settingsPanel = document.getElementById('settings-panel');
  function settingsOpen() { return !!settingsPanel && !settingsPanel.classList.contains('hidden'); }
  function setSettingsOpen(open) {
    if (!settingsPanel) return;
    if (open) { setHelpOpen(false); rememberModalFocus(); }   // the two dropdowns share the corner
    // only restore if focus is still inside (e.g. Escape from #setFlyTo) — an
    // outside click is a deliberate navigation, and shouldn't be undone here
    else if (settingsPanel.contains(document.activeElement)) restoreModalFocus();
    settingsPanel.classList.toggle('hidden', !open);
    if (settingsBtn) settingsBtn.setAttribute('aria-expanded', String(open));
    if (open) refreshStorageMeter();
  }
  if (settingsBtn) {
    settingsBtn.addEventListener('click', (e) => { e.stopPropagation(); setSettingsOpen(!settingsOpen()); });
    document.addEventListener('click', (e) => {
      if (settingsOpen() && !e.target.closest('#settings-wrap')) setSettingsOpen(false);
    });
    MODALS.push({ el: settingsPanel, close: () => setSettingsOpen(false) });
  }
  const flyToCheck = document.getElementById('setFlyTo');
  if (flyToCheck) {
    flyToCheck.checked = settings.flyTo;
    flyToCheck.addEventListener('change', () => { settings.flyTo = flyToCheck.checked; saveSettings(); });
  }

  // ── Storage pressure ───────────────────────────────────────────────────
  // Two stores, two very different ceilings, and — this is the part worth
  // getting right — two different pieces of advice:
  //
  //  • localStorage holds the board TEXT against a fixed ~5 MB ceiling.
  //    Connecting to Drive does not relieve it; it makes it worse, because a
  //    Drive board caches its content AND a merge base here. So that message
  //    must never suggest Drive.
  //  • the asset store holds image bytes against the origin quota, which is
  //    vast by comparison — but EVICTABLE, and for a device-only board that
  //    means the only copy of those pictures. That is the case where Drive is
  //    the actual answer, and it's about durability rather than a limit.
  const LS_BUDGET = 5 * 1024 * 1024;             // every engine lands near 5 MB
  const LS_WARN_FRACTION = 0.8;
  const QUOTA_WARN_FRACTION = 0.85;
  const ASSETS_AT_RISK_BYTES = 20 * 1024 * 1024; // a library worth not losing
  const mb = (n) => (n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 0) + ' MB';

  // The quota counts UTF-16 code units, so a character costs two bytes.
  function localStorageBytes() {
    let n = 0;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith('whiteboard')) continue;
      n += k.length + (localStorage.getItem(k) || '').length;
    }
    return n * 2;
  }
  async function storageReport() {
    const nav = navigator.storage || {};
    const est = nav.estimate ? await nav.estimate().catch(() => null) : null;
    return {
      local: localStorageBytes(),
      assets: await ASSETS.usage(),
      used: est && est.usage,
      quota: est && est.quota,
      persisted: nav.persisted ? await nav.persisted().catch(() => false) : false,
    };
  }

  const storeTextEl = document.getElementById('storeText');
  const storeImagesEl = document.getElementById('storeImages');
  const storePersistedEl = document.getElementById('storePersisted');
  async function refreshStorageMeter() {
    if (!storeTextEl) return;
    const r = await storageReport().catch(() => null);
    if (!r) return;
    storeTextEl.textContent = mb(r.local) + ' of ~' + mb(LS_BUDGET);
    storeImagesEl.textContent = r.quota ? mb(r.assets) + ' of ~' + mb(r.quota) : mb(r.assets);
    // Not a yes/no about safety in general — only about this browser reclaiming
    // space. "Export" and "Drive" are the answers when it says no.
    storePersistedEl.textContent = r.persisted ? 'yes' : 'no — export or use Drive';
  }

  // Run at boot and after every image paste — the paste is when the number
  // actually moved and when the advice is most useful. At most ONE warning per
  // session: the latch is set when something is said, not when the check runs,
  // so a boot that found nothing wrong doesn't silence a later paste.
  let storageWarned = false;
  async function checkStoragePressure() {
    if (storageWarned) return;
    const r = await storageReport().catch(() => null);
    if (!r) return;
    const entry = libraryEntry(currentBoardId);
    const onDrive = entry && entry.mode === 'drive';
    const toDrive = { label: 'Show Drive', run: () => { if (boardMenuBtn) boardMenuBtn.click(); } };
    const warn = (text, action) => { storageWarned = true; showStorageNotice(text, action); };

    // Most severe first: the whole origin is nearly full, so the next write of
    // anything can fail outright.
    if (r.quota && r.used > r.quota * QUOTA_WARN_FRACTION) {
      warn('This browser is nearly out of storage (' + mb(r.used) + ' of ' + mb(r.quota) +
        '). Export a board, or delete some images, before adding more.');
      return;
    }
    if (r.local > LS_BUDGET * LS_WARN_FRACTION) {
      warn('The text and layout of your boards is close to this browser’s limit (' +
        mb(r.local) + ' of about ' + mb(LS_BUDGET) + '). Export a board you don’t need here, or delete one. ' +
        'Pictures are stored separately and aren’t the cause.');
      return;
    }
    // Durability, not capacity: these images exist in one place, and the browser
    // is allowed to clear it.
    if (!onDrive && !r.persisted && r.assets > ASSETS_AT_RISK_BYTES) {
      warn('This board’s images (' + mb(r.assets) + ') exist only in this browser, ' +
        'which can clear them to reclaim space. Saving the board to Drive keeps them in your own Drive.', toDrive);
    }
  }
  // Test seam: re-arm the once-per-session latch and check again.
  window.__wb_checkStoragePressure = () => { storageWarned = false; return checkStoragePressure(); };

  // ════════════════════════════════════════════════════════
  //  HELP — the ? button (top right) and its shortcuts panel.
  //  Replaces the old always-on hint strip: complete reference on
  //  demand instead of a partial one permanently on screen.
  // ════════════════════════════════════════════════════════
  const helpBtn = document.getElementById('helpBtn');
  const helpPanel = document.getElementById('help-panel');
  function helpOpen() { return !!helpPanel && !helpPanel.classList.contains('hidden'); }
  // No rememberModalFocus/restoreModalFocus here: the panel is reference text
  // with no focusable content, so focus can never end up inside it.
  function setHelpOpen(open) {
    if (!helpPanel) return;
    if (open) setSettingsOpen(false);   // the two dropdowns share the corner
    helpPanel.classList.toggle('hidden', !open);
    if (helpBtn) helpBtn.setAttribute('aria-expanded', String(open));
  }
  if (helpBtn) {
    helpBtn.addEventListener('click', (e) => { e.stopPropagation(); setHelpOpen(!helpOpen()); });
    document.addEventListener('click', (e) => {
      if (helpOpen() && !e.target.closest('#help-wrap')) setHelpOpen(false);
    });
    MODALS.push({ el: helpPanel, close: () => setHelpOpen(false) });
  }

  // ════════════════════════════════════════════════════════
  //  DRIVE SYNC — the POLICY half of Drive: which way content should
  //  move and when. The GOOGLE DRIVE section far above is the other
  //  half — auth and raw HTTP — and knows nothing about boards. Here:
  //  the status bar, the reconcile state machine and its watermarks,
  //  folder layout, asset push/pull, the batched sync tick, and the
  //  notices a background merge or a failed write puts on screen.
  // ════════════════════════════════════════════════════════
  const boardMenuBtn = document.getElementById('boardMenuBtn');
  const boardMenu = document.getElementById('board-menu');
  const boardList = document.getElementById('board-list');
  const boardNameLabel = document.getElementById('board-name');

  // ── Drive bar UI ──
  const driveStateEl = document.getElementById('drive-state');
  const driveConnectBtn = document.getElementById('driveConnectBtn');
  const driveSaveBtn = document.getElementById('driveSaveBtn');
  const driveSignoutBtn = document.getElementById('driveSignoutBtn');
  const openDriveBtn = document.getElementById('openDriveBtn');
  const driveReconnectBtn = document.getElementById('driveReconnectBtn');   // in #status, not the board menu

  function setDriveState(cls, text) {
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
  function refreshDriveStatus() {
    if (!DRIVE.isConnected() || reconciling.has(currentBoardId)) return;
    const entry = libraryEntry(currentBoardId);
    if (!entry || entry.mode !== 'drive' || !entry.driveFileId) return;   // non-Drive board: leave as-is
    // This runs on every commit, so without it the next keystroke would replace
    // the "app out of date" message with a cheerful "changes pending…" — which
    // is a lie: those changes are never going to reach Drive from this build.
    if (schemaBlocked(entry)) { setDriveState('error', SCHEMA_BLOCK_TEXT); return; }
    if (currentBoardFullySynced()) setDriveState('connected', 'Drive: synced');
    else setDriveState('pending', 'Drive: changes pending…');
  }
  function updateDriveUI() {
    if (!driveStateEl) return;
    const ok = DRIVE.configured();
    const connected = DRIVE.isConnected();
    const entry = libraryEntry(currentBoardId);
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
  function updateDriveChip() {
    if (!driveReconnectBtn) return;
    const stranded = DRIVE.configured() && !DRIVE.isConnected() &&
                     localStorage.getItem(DRIVE_OPTED_KEY) === '1';
    driveReconnectBtn.classList.toggle('hidden', !stranded);
  }

  // Remember that the user opted into Drive so we can silently reconnect on the
  // next visit (no popup). Set only after a real connection; cleared on Sign out.
  const DRIVE_OPTED_KEY = 'whiteboard:drive:opted';
  const rememberDriveOptIn = () => { writeKey(DRIVE_OPTED_KEY, '1'); };
  const forgetDriveOptIn = () => { try { localStorage.removeItem(DRIVE_OPTED_KEY); } catch (e) { /* quota */ } };

  const stripBoardExt = (n) => (n || 'Untitled board').replace(/\.whiteboard\.json$/i, '').replace(/\.json$/i, '');

  // Link the current board to Drive: create its file (or reuse if already
  // linked), flip the library entry to Drive mode, and let future edits sync.
  async function linkCurrentBoardToDrive() {
    // Pin the board NOW. Folder creation and image uploads take seconds, and
    // the user can switch boards meanwhile; re-reading currentBoardId after
    // them linked the board they switched TO to this board's file (with this
    // board's content as its merge base), so the next sync wrote it over ours.
    const id = currentBoardId;
    const entry = libraryEntry(id);
    if (!entry) return;
    saveCurrent();                       // flush any pending local edits first
    setDriveState('syncing', 'Drive: saving…');
    try {
      const snapshot = JSON.parse(JSON.stringify(board));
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
  async function openFromDrive() {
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
        if (id === currentBoardId) reconcileDriveBoard(id);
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
  const dockListsSig = () => JSON.stringify([...Object.keys(board.cards), ...Object.keys(board.iframes)]
    .filter((k) => Array.isArray(getNode(k).data.dockMembers))
    .map((k) => [k, getNode(k).data.dockMembers]));
  // Replace a board's content in place (cache + live view + history baseline).
  // Bumped whenever a pull or another tab's merge REPLACES the live board. The
  // merge-review panel keys its staleness check on this, not on board.version:
  // any local edit bumps the version too, and the panel (non-modal, meant to
  // stay open while you look at the nodes) vanished on the next click.
  let remoteReplacements = 0;
  function applyPulledBoard(id, content, driveVersion) {
    if (id === currentBoardId) remoteReplacements++;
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
    if (id === currentBoardId) {
      content.viewport = board.viewport;   // viewport is local-only: don't let a pull move the view
      board = content;
      undoStack.length = 0; redoStack.length = 0; coalesceBase = null;
      if (coalesceTimer) { clearTimeout(coalesceTimer); coalesceTimer = null; }
      // The selection deliberately survives. A background pull/merge arrives on
      // the sync tick with no warning, and dropping the selection then made the
      // highlight vanish out from under someone in the middle of typing —
      // reconcileToBoard drops only whatever genuinely went away, which is the
      // only part a remote change can actually invalidate.
      interactiveId = null;
      const dockListsBefore = dockListsSig();
      reconcileToBoard();       // derives dock from the pulled cards' dockMembers
      // Reconcile may have dropped ids that stopped being members at all — the
      // node deleted on the other device, or pinned to the chrome. That's an edit
      // to synced content, so own it as one — version and save, and it pushes on
      // the next tick like any other edit. Unversioned it sat in memory
      // contradicting the base filed above, and the next merge read it as the
      // OTHER device re-adding the member: back it came, only to be dropped
      // again, once per sync forever.
      if (dockListsSig() !== dockListsBefore) { board.version++; scheduleSave(); }
      lastContent = contentSnapshot();
      updateHistoryButtons();
    }
  }
  window.__wb_applyPulledBoard = applyPulledBoard;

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
  function showConflictNotice(items, source = 'drive') {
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
  const BOARD_LOAD_FAILED = 'Part of this board couldn’t load, so some of it may be missing. Try reloading; if it keeps happening, export the board.';
  function showStorageNotice(text, action) {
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

  // ── Another tab, same device ───────────────────────────────────────────
  // Two tabs share localStorage and neither knows the other exists. Both hold
  // their own in-memory copy of the open board and write it WHOLE, so plain
  // last-write-wins loses the other's edits with no error anywhere.
  //
  // The other tab is just a remote device that syncs instantly, so it gets the
  // machinery Drive already has. The piece that was missing is the BASE:
  // `diskState` — the content this tab last knew the disk to hold — is exactly
  // "what the two of us last agreed on", which is all a three-way merge needs.
  // Live board is local, the event's newValue is remote, and `mergeBoards`
  // resolves it with the same per-field rules, the same local-wins tie-break
  // and the same review panel.
  //
  // `warnSecondTab` stays as the fallback for what a merge can't cover — no
  // base yet, or content that won't parse — where saying so beats guessing.
  const tabNotice = document.createElement('div');
  tabNotice.id = 'tab-notice';
  tabNotice.className = 'app-notice hidden';
  tabNotice.setAttribute('role', 'status');
  tabNotice.innerHTML =
    '<span class="notice-text"></span>' +
    '<button class="notice-dismiss" type="button" title="Dismiss" aria-label="Dismiss">×</button>';
  document.body.appendChild(tabNotice);
  tabNotice.querySelector('.notice-dismiss').addEventListener('click', () => tabNotice.classList.add('hidden'));
  let tabWarned = false;
  function blockStaleSchemaTab() {
    staleSchemaBoard = currentBoardId;
    clearTimeout(saveTimer); saveTimer = null;
    setSaveState('error');
    if (libraryEntry(currentBoardId)?.mode === 'drive') setDriveState('error', SCHEMA_BLOCK_TEXT);
    tabWarned = true;                       // this outranks the generic two-tabs notice
    tabNotice.querySelector('.notice-text').textContent =
      'This board was saved by a newer version of the app in another tab. ' +
      'Reload this tab — changes made here won’t be saved.';
    tabNotice.classList.remove('hidden');
  }
  function warnSecondTab() {
    if (tabWarned) return;                  // once per session; it can't get worse
    tabWarned = true;
    tabNotice.querySelector('.notice-text').textContent =
      'This board is open in another tab and the two could not be merged. ' +
      'Close one of them — otherwise the last to save wins, and the other tab’s edits are lost.';
    tabNotice.classList.remove('hidden');
  }

  // Adopt merged content as the live board. Deliberately mirrors
  // applyPulledBoard rather than reusing it: there is no Drive file here, so no
  // base and no watermark to file, and the write has to be immediate (below).
  function applyTabMerge(content, remoteRaw) {
    remoteReplacements++;
    content.viewport = board.viewport;      // per-device; never travels between tabs
    board = content;
    // Same bargain a Drive pull makes, for the same reason: undo snapshots
    // can't be rebased across a merge, and an undo holding a PRE-merge snapshot
    // would write the other tab's work straight back out. Selection and caret
    // survive — this lands while someone is mid-sentence, and `renderCard`
    // refuses to overwrite a focused field.
    undoStack.length = 0; redoStack.length = 0; coalesceBase = null;
    if (coalesceTimer) { clearTimeout(coalesceTimer); coalesceTimer = null; }
    interactiveId = null;
    const sigBefore = dockListsSig();
    reconcileToBoard();
    // Reconcile can drop dock members that stopped being members at all, which
    // is an edit to real content — so it has to be owned, exactly as the pull
    // path owns it, and it means our copy no longer matches what's on disk.
    const repaired = dockListsSig() !== sigBefore;
    if (repaired) board.version++;
    // Anything this tab had pending is superseded — the merge folded those very
    // edits in. Leaving the timer armed fires a redundant write, which wakes the
    // other tab for another round of exactly nothing.
    clearTimeout(saveTimer); saveTimer = null;
    if (remoteRaw != null && !repaired) {
      diskState = remoteRaw;                // disk already holds this; nothing to write
      setSaveState('saved');
    } else if (saveBoardContent(currentBoardId, board)) {
      // Written NOW rather than through the 400ms debounce: `diskState` has to
      // describe what is actually on disk, and any window where it doesn't is a
      // window in which the next storage event merges against the wrong base.
      // (saveBoardContent updates diskState itself; writeKey reports a failure,
      // so don't claim "saved" over it.)
      touchLibrary(currentBoardId);
      setSaveState('saved');
    }
    lastContent = contentSnapshot();
    updateHistoryButtons();
  }

  function mergeFromOtherTab(raw) {
    let remote, base;
    try {
      remote = normalizeBoard(JSON.parse(raw));
      base = normalizeBoard(JSON.parse(diskState));
    } catch (e) { warnSecondTab(); return; }
    // Same gate the Drive paths apply before merging: a newer build wrote this,
    // and merging would fold our misreading of it back in under our schema.
    if (schemaTooNew(remote)) { blockStaleSchemaTab(); return; }
    const { merged, conflicts, conflictItems } = mergeBoards(base, board, remote);
    // Version is decided here rather than taken from mergeBoards' max+1. When
    // the merge only catches us up to what the other tab already wrote, nothing
    // new exists — and `version` is the Drive sync watermark, so bumping it
    // would push a no-op to Drive once per round. It also matters for
    // TERMINATION: both tabs merge symmetrically, so A's write wakes B whose
    // write wakes A. Recognising "caught up" is what makes the second tab stop
    // instead of writing back a version-bumped copy of what it just received.
    const caughtUp = BOARD_COLLECTIONS.every((c) => valueEqual(merged[c], remote[c]));
    merged.version = caughtUp ? remote.version : Math.max(board.version, remote.version) + 1;
    applyTabMerge(merged, caughtUp ? raw : null);
    // True conflicts get the same notice and the same reversible review panel a
    // Drive merge gets — there is nothing tab-specific about "you both edited
    // the same field, this one won".
    if (conflicts) showConflictNotice(conflictItems, 'tab');
  }

  // Fires only in the OTHER tabs, never in the one that wrote — so reaching
  // this at all means a second tab exists.
  window.addEventListener('storage', (e) => {
    if (!e.key) return;                     // a whole-store clear; nothing to target
    if (e.key === LIB_KEY) { renderBoardMenu(); updateBoardMenuLabel(); updateDriveUI(); return; }
    if (!currentBoardId || e.key !== boardKey(currentBoardId)) return;
    if (e.newValue == null) return;          // the board was deleted elsewhere, not edited
    // No base means this tab never established what the disk held, so there is
    // nothing to diff against and a guessed base would invent a merge.
    if (!diskState) { warnSecondTab(); return; }
    mergeFromOtherTab(e.newValue);
  });

  // ── Merge review: the notice's "Review" opens this panel. The merge keeps
  // this device's version on a true conflict, but it also computed the other
  // side's version (conflictItems[].alt) — holding both here is what makes
  // the local-wins default REVERSIBLE. Non-modal on purpose: rows fly to the
  // node so the two versions can be judged in place.
  const mergeReview = document.createElement('div');
  mergeReview.id = 'merge-review';
  mergeReview.className = 'hidden';
  mergeReview.setAttribute('role', 'dialog');
  mergeReview.setAttribute('aria-label', 'Review merged changes');
  document.body.appendChild(mergeReview);
  let mergeReviewItems = [];
  let mergeReviewBoard = null;
  // Watermark against a pull/merge landing while the panel sits open: kept/alt
  // are snapshots taken at open time, so if a remote replacement landed since
  // (another sync tick pulled a genuinely newer edit), applying a stale choice
  // would silently clobber that newer content. A snapshot of
  // `remoteReplacements`, so local edits and our own flips don't trip it.
  let mergeReviewVersion = null;

  function closeMergeReview() { mergeReview.classList.add('hidden'); }
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || mergeReview.classList.contains('hidden')) return;
    e.stopPropagation();                 // one layer per Escape
    closeMergeReview();
  }, true);

  function openMergeReview(items) {
    mergeReviewBoard = currentBoardId;
    mergeReviewVersion = remoteReplacements;
    mergeReviewItems = items.map((it) => ({
      ...it,
      // snapshot what the merge kept NOW (the live record), so a flip to the
      // other side can be flipped back
      kept: board[it.coll][it.id] !== undefined
        ? JSON.parse(JSON.stringify(board[it.coll][it.id])) : undefined,
      alt: it.alt !== undefined ? JSON.parse(JSON.stringify(it.alt)) : undefined,
      choice: 'kept',
    }));
    renderMergeReview();
    mergeReview.classList.remove('hidden');
  }
  // Test hook: the panel's logic is exercised without a live Drive round-trip
  // (mergeBoards being pure covers the data; this covers the apply path).
  window.__wb_openMergeReview = openMergeReview;

  function setMergeChoice(item, choice) {
    item.choice = choice;
    const v = choice === 'other' ? item.alt : item.kept;
    if (v === undefined) delete board[item.coll][item.id];
    else board[item.coll][item.id] = JSON.parse(JSON.stringify(v));
  }
  function applyMergeChoices(changes) {   // [{item, choice}] → one undo step
    // board switched, OR a pull/merge landed since the panel opened (or since
    // our last flip) — kept/alt are stale, applying them would clobber
    // whatever arrived meanwhile, so bail instead of trusting them
    if (mergeReviewBoard !== currentBoardId || remoteReplacements !== mergeReviewVersion) {
      closeMergeReview();
      return;
    }
    for (const { item, choice } of changes) setMergeChoice(item, choice);
    reconcileToBoard();
    commit();
    renderMergeReview();
  }

  function renderMergeReview() {
    mergeReview.innerHTML =
      '<div class="mr-head"><span class="mr-title">Merged changes</span>' +
      '<button class="mr-all btn" type="button">Use other device for all</button>' +
      '<button class="notice-dismiss" type="button" title="Close" aria-label="Close">×</button></div>' +
      '<div class="mr-note">Both devices edited these. Flip any of them — either way stays undoable.</div>' +
      '<div class="mr-list"></div>';
    mergeReview.querySelector('.notice-dismiss').addEventListener('click', closeMergeReview);
    mergeReview.querySelector('.mr-all').addEventListener('click', () =>
      applyMergeChoices(mergeReviewItems.map((item) => ({ item, choice: 'other' }))));
    const list = mergeReview.querySelector('.mr-list');
    for (const item of mergeReviewItems) {
      const row = document.createElement('div');
      row.className = 'mr-row';
      const name = document.createElement('button');
      name.type = 'button';
      name.className = 'mr-name';
      name.textContent = item.label;
      if (item.coll === 'connections') name.disabled = true;
      else {
        name.title = 'Show on the board';
        name.addEventListener('click', () => {
          if (getNode(item.id)) { frameNode(item.id); selectNode(item.id); flashNode(item.id); }
        });
      }
      const mk = (label, choice, title) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'mr-choice' + (item.choice === choice ? ' active' : '');
        b.textContent = label;
        b.title = title;
        b.addEventListener('click', () => {
          if (item.choice !== choice) applyMergeChoices([{ item, choice }]);
        });
        return b;
      };
      row.appendChild(name);
      // delete-vs-edit: the kept side is the EDIT (possibly the other
      // device's); the alternative is honoring the delete
      row.appendChild(mk(
        item.keptSide === 'remote' ? 'Other device’s edit' : 'This device',
        'kept', 'The version the merge kept'));
      row.appendChild(mk(
        item.alt === undefined ? 'Delete' : 'Other device',
        'other',
        item.alt === undefined ? 'Apply the delete instead' : 'Switch to the other device’s version'));
      list.appendChild(row);
    }
  }

  const conflictModal = document.getElementById('conflict-modal');
  // openConflictModal resolves a fresh Promise per call, so it has no fixed
  // close function to hand wireModal — this mutable indirection lets the
  // shared backdrop/Escape chain reach whichever invocation is current.
  let conflictClose = null;
  if (conflictModal) wireModal(conflictModal, () => conflictClose && conflictClose());
  function openConflictModal(name) {
    return new Promise((resolve) => {
      if (!conflictModal) { resolve('cancel'); return; }
      const nameEl = document.getElementById('conflict-name');
      const keepLocal = document.getElementById('conflict-keep-local');
      const keepDrive = document.getElementById('conflict-keep-drive');
      const cancelBtn = document.getElementById('conflict-cancel');
      if (nameEl) nameEl.textContent = name || 'this board';
      rememberModalFocus();
      conflictModal.classList.remove('hidden');
      const done = (choice) => {
        conflictModal.classList.add('hidden');
        keepLocal.removeEventListener('click', onLocal);
        keepDrive.removeEventListener('click', onDrive);
        cancelBtn.removeEventListener('click', onCancel);
        conflictClose = null;
        restoreModalFocus();
        resolve(choice);
      };
      conflictClose = () => done('cancel');   // same as "Decide later"
      const onLocal = () => done('local');
      const onDrive = () => done('drive');
      const onCancel = () => done('cancel');
      keepLocal.addEventListener('click', onLocal);
      keepDrive.addEventListener('click', onDrive);
      cancelBtn.addEventListener('click', onCancel);
    });
  }
  // Test hook: only reachable live via the Drive reconciliation round-trip,
  // which the suite keeps network-clean of — this exercises the same open().
  window.__wb_openConflictModal = openConflictModal;

  // Bring one Drive board into agreement with its Drive file. Pulls when only
  // Drive changed, pushes when only this device changed, and prompts when both
  // diverged since the last sync. No-op for device boards / when disconnected.
  const reconciling = new Set();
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
  async function findBoardFolder(parents) {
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
  async function ensureDriveLayout(id) {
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
  async function pushDriveAssets(layout, content) {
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
        const d = board.cards[el.dataset.id];
        if (d) hydrateImageNode(el, d);
      }
    }
  }

  const assetSyncFailed = (err) => console.error('Drive asset sync failed', err);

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
    const isCurrent = id === currentBoardId;
    const localBoard = isCurrent ? board : loadBoardContent(id);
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
    const editedMeanwhile = () => isCurrent && board.version !== localVersion;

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
      if (isCurrent && board.version !== localSnap.version) {
        // Typed during the write. Drive now holds `merged`, so that is the base
        // and the watermark from here — and the new keystrokes are replayed onto
        // it as edits relative to the snapshot. Retrying instead merged against
        // the OLD base, where Drive's copy (holding the user's earlier value of
        // the very field they're typing in) read as a rival edit: a "conflict"
        // with themselves.
        const replay = mergeBoards(localSnap, contentForStore(board), merged).merged;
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
      if (conflicts && id === currentBoardId) showConflictNotice(conflictItems);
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
      const live = isCurrent ? board : loadBoardContent(id);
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
  async function reconcileDriveBoard(id) {
    const entry = libraryEntry(id);
    if (!entry || entry.mode !== 'drive' || !entry.driveFileId) return;
    if (id === staleSchemaBoard) { setDriveState('error', SCHEMA_BLOCK_TEXT); return; }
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
  function maybeReconcileCurrent() { reconcileDriveBoard(currentBoardId); }

  // ── Background sync (batched, laggy by design) ─────────────────────────
  // Local saves are immediate (localStorage). Drive I/O is BATCHED onto this
  // tick: every SYNC_POLL_MS the open board reconciles with Drive — pushing pending
  // local edits, pulling remote changes, or merging if both moved. This keeps
  // an active editing session from hitting Drive on every pause; edits reach
  // Drive within the tick interval (or immediately on tab-leave, see
  // flushPendingSync). A no-change tick is one cheap getMeta.
  const SYNC_POLL_MS = 10000;
  let syncPollTimer = null;
  function currentBoardFullySynced() {
    const e = libraryEntry(currentBoardId);
    return !!e && e.mode === 'drive' && e.syncedLocalVersion != null && board.version === e.syncedLocalVersion;
  }
  function syncTick() {
    if (document.hidden || !DRIVE.isConnected()) return;
    reconcileDriveBoard(currentBoardId);   // push pending local edits and/or pull remote
  }
  // Flush immediately on tab hide/close so edits from the current sync window
  // aren't stranded. The local save is synchronous (always lands); the Drive
  // push is reliable on a tab switch and best-effort on actual close (the fetch
  // may be cut off), but the next boot reconcile pushes anything missed.
  function flushPendingSync() {
    flushViewport();                    // persist pan/zoom before leaving (local-only)
    if (saveTimer) {
      clearTimeout(saveTimer); saveTimer = null;
      try {
        if (saveBoardContent(currentBoardId, board)) { touchLibrary(currentBoardId); setSaveState('saved'); }
        else setSaveState('error');   // the tab may be closing, but a switch-back must not read "saved"
      } catch (e) { console.error('Save failed', e); setSaveState('error'); }
    }
    if (DRIVE.isConnected()) reconcileDriveBoard(currentBoardId);   // push this window's edits now
  }

  function startSyncPolling() {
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
  async function tryDriveSilentReconnect() {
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
  function armDriveGestureHook() {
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

  // ════════════════════════════════════════════════════════
  //  BOARD LIBRARY — picker dropdown, switch / new / rename / remove.
  //  The chrome elements it drives are declared at the top of DRIVE
  //  SYNC above, because the board menu and the Drive bar share one
  //  dropdown.
  // ════════════════════════════════════════════════════════
  function updateBoardMenuLabel() {
    const e = libraryEntry(currentBoardId);
    if (boardNameLabel) boardNameLabel.textContent = e ? e.name : 'Board';
  }
  function setHashBoard(id) {
    // replaceState avoids a hashchange event and any history spam
    history.replaceState(null, '', location.pathname + location.search + '#board=' + encodeURIComponent(id));
  }

  // Load a board's content into view (no save of the previous board).
  function loadAndShow(id) {
    currentBoardId = id;
    writeKey(CURRENT_KEY, id);
    board = loadBoardContent(id);
    // What we just read IS what the disk holds — the base another tab's write
    // will be merged against. Set before any migration below, which saves and
    // moves it on.
    diskState = JSON.stringify(contentForStore(board));
    if (migrateLegacyDockMembers(id)) { board.version++; saveBoardContent(id, board); }
    // this device's docked-frame CHROME (view preference, like the viewport)
    // BEFORE rendering, so members render straight into the panel; which
    // frames are docked comes from the content just loaded above
    dock = deriveDockTabs(loadDockChrome(id));
    undoStack.length = 0; redoStack.length = 0; coalesceBase = null;
    if (coalesceTimer) { clearTimeout(coalesceTimer); coalesceTimer = null; }
    clearSelection(); interactiveId = null;
    reconcileToBoard();
    applyDockViewport();
    lastContent = contentSnapshot();
    updateHistoryButtons();
    setHashBoard(id);
    setSaveState('saved');
    updateBoardMenuLabel();
    renderBoardMenu();
    closeBoardMenu();
    migrateInlineImages(id, board);   // legacy inline images → asset store (async, post-paint)
    reconcileDriveBoard(id);    // if it's a Drive board, pull/push/resolve against Drive
  }
  function saveCurrent() {
    if (!currentBoardId) return;
    flushCoalesce();
    flushViewport();                    // persist this device's pan/zoom (local-only)
    // an unreadable or newer-schema board refuses writes ON PURPOSE (to keep
    // its bytes); that's not a failure, and leaving it must stay possible
    const ok = saveBoardContent(currentBoardId, board)
      || currentBoardId === staleSchemaBoard || unreadableBoards.has(currentBoardId);
    touchLibrary(currentBoardId);
    return ok;
  }
  // Every switch away from the open board goes through here. A failed save
  // used to be ignored and loadAndShow then reported "saved" for the board it
  // opened, so the edits were lost silently (writeKey only notices once per
  // session). Refuse the switch instead: the content is still in memory.
  function leaveCurrentBoard() {
    if (saveCurrent() !== false) return true;
    closeBoardMenu();
    setSaveState('error');
    showStorageNotice('This board couldn’t be saved, so it stays open. ' +
      'Export it, or free up space, before switching boards.',
      { label: 'Export', run: exportBoard });
    return false;
  }
  function openBoard(id) {
    if (id === currentBoardId) { closeBoardMenu(); return; }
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
  function removeBoard(id) {
    const lib = loadLibrary();
    const idx = lib.findIndex((b) => b.id === id);
    if (idx === -1) return;
    lib.splice(idx, 1);
    saveLibrary(lib);
    localStorage.removeItem(boardKey(id));   // device board: content is gone
    localStorage.removeItem(corruptKey(id)); // a deliberate delete drops its recovery copy too
    clearBase(id);                           // drop any merge base too
    clearViewport(id);                       // …and this device's view/dock arrangement
    if (id !== currentBoardId) { renderBoardMenu(); return; }
    currentBoardId = null;                    // so we don't re-save the removed board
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
  function renderBoardMenu() {
    if (!boardList) return;
    if (boardList.contains(document.activeElement)) { boardMenuStale = true; return; }
    boardMenuStale = false;
    boardList.innerHTML = '';
    for (const entry of loadLibrary()) {
      const row = document.createElement('div');
      row.className = 'board-row' + (entry.id === currentBoardId ? ' current' : '');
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
  function onBoardHashChange() {
    const m = location.hash.match(/[#&]board=([^&]+)/);
    const id = m ? safeDecode(m[1]) : null;
    if (id && id !== currentBoardId && loadLibrary().some((b) => b.id === id)) openBoard(id);
  }

  // ════════════════════════════════════════════════════════
  //  BOOT — the one strictly ordered sequence in the file, and the order is
  //  load-bearing: dock chrome restores before first render, the undo
  //  baseline is taken after it (so boot is never an undoable edit), the
  //  asset GC runs before the pressure check so it measures what is still
  //  referenced, and the Drive reconnect goes last — it has to ask for a
  //  token inside a real gesture's activation window.
  // ════════════════════════════════════════════════════════
  const library = ensureLibrary();
  currentBoardId = pickInitialBoardId(library);
  writeKey(CURRENT_KEY, currentBoardId);
  board = loadBoardContent(currentBoardId);
  if (migrateLegacyDockMembers(currentBoardId)) { board.version++; saveBoardContent(currentBoardId, board); }
  // docked-frame window CHROME: restore before first render (see loadAndShow)
  // From here on every step runs even if an earlier one threw. A record nobody
  // foresaw used to stop boot partway — no undo baseline, no hash links, and no
  // Drive sync, the one thing that could repair the board — with no word why.
  // The library and the board above stay unguarded: nothing works without them.
  let bootFailed = false;
  const bootStep = (fn) => {
    try { fn(); } catch (err) { bootFailed = true; console.error('Startup step failed', err); }
  };
  bootStep(() => { dock = deriveDockTabs(loadDockChrome(currentBoardId)); });
  bootStep(renderAll);
  bootStep(updateEmptyState);
  bootStep(() => { lastContent = contentSnapshot(); });   // baseline for undo history
  bootStep(() => setSaveState('saved'));
  bootStep(updateBoardMenuLabel);
  bootStep(renderBoardMenu);
  bootStep(focusFromHash);
  window.addEventListener('hashchange', focusFromHash);
  window.addEventListener('hashchange', onBoardHashChange);
  bootStep(maybeReconcileCurrent);   // if connected (cached token) and the open board is Drive-backed, sync it
  bootStep(startSyncPolling);        // keep the open Drive board fresh in the background
  bootStep(updateDriveChip);
  bootStep(() => migrateInlineImages(currentBoardId, board));   // legacy inline images → asset store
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
})();
