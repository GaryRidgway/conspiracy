# Code review — section by section

A read-only audit of `app.js`, one section (or a few related sections) at a
time. Fixed findings are marked ✅ FIXED. Severity: **High** can
lose or corrupt data, **Medium** is a real bug with a narrower trigger, **Low**
is minor or cosmetic.

## Summary

All 40 sections of `app.js` reviewed: **67 findings**, 7 High, 1
Medium-High, 24 Medium and 35 Low. 66 are fixed, and the other (3.5)
needed no fix; that includes all 11 "fix first" items below and every
Drive sync finding.

**Fix first** (data loss, security, or the app wedging):

| # | Problem |
|---|---|
| 3.1 | ✅ Fixed: a card body could run script when loaded |
| 11.1 | ✅ Fixed: picking a link after clicking into another card overwrote the first card's text |
| 5.1 | ✅ Fixed: switching boards during "Save to Drive" linked the wrong board to the Drive file |
| 5.2 | ✅ Fixed: "Open from Drive" on a board you already have discarded local changes, or pushed stale content over Drive |
| 2.1 | ✅ Fixed: upgrading a pre-library board deleted it when storage was full |
| 9.1 | ✅ Fixed: switching boards while a big board was still loading threw and half-finished the switch |
| 10.1 | ✅ Fixed: Escape stopped working for the session after reopening the context menu from the keyboard |
| 4.1 | ✅ Fixed: boards with more than 1,000 images re-uploaded images on every sync |
| 8.1 | ✅ Fixed: an embed whose URL isn't text stopped startup partway (and blocked sync repair) |
| 10.2 | ✅ Fixed: shortcuts acted on the board behind an open dialog (e.g. Backspace deleted a node) |
| 1.1 | ✅ Fixed: an old tab could relabel a newer board as old, defeating the schema guard |

Two findings, 11.2 and 11.5, are in code added earlier in this session.

---

## 1. THREE-WAY MERGE (`app.js:55–167`)

Reviewed against ARCHITECTURE.md → *Forward compatibility*, *Record shape
rules*, *Merge semantics*. The core per-field logic (`valueEqual`,
`mergeRecord`, `mergeCollection`) is sound for what it claims to do. The issues
are at its edges.

### 1.1 — Medium: a merge can stamp newer-schema content with an older schema · ✅ FIXED

`mergeBoards` (`app.js:129`) sets `schema: local.schema || remote.schema || SCHEMA_VERSION`, so
whenever the local side has a schema, the merged document carries the
**local** one, even if the remote is newer.

The Drive paths don't hit this: they check `schemaTooNew` before merging
(`app.js:8891`). **The cross-tab path doesn't.** `mergeFromOtherTab`
(`app.js:8481`) merges whatever another tab wrote to localStorage without that
check.

**Scenario:** an old tab is left open overnight, and the user opens a new tab
after a deploy that bumps `SCHEMA_VERSION`. The new tab writes schema 2. The
old tab's storage event merges it, labels the result schema 1, and writes it
back. Every guard that relies on `schema` now sees an old board and trusts it,
so the old build's misreading syncs to Drive. This is exactly the
"stop the sync" case that *Forward compatibility* says must stop the sync.

**Fix:** use `Math.max(local.schema || 0, remote.schema || 0) || SCHEMA_VERSION`
in `mergeBoards`. Also gate `mergeFromOtherTab` on `schemaTooNew(remote)`, with
the same "app out of date" handling the Drive path uses.

### 1.2 — Medium: deleting a docked button can be undone by a move on another device · ✅ FIXED

`mergeCollection` resolves delete-vs-edit as "keep the edit" (`app.js:105–108`).
That's the right rule for real edits. But docked buttons store a **derived**
x/y that `layoutAttachments()` rewrites on every commit that moves or resizes
their root (ARCHITECTURE.md → *Docked buttons: derived x/y, still stored*).

**Scenario:** device A deletes a button docked to card C. At the same time,
device B drags card C, or types enough to make it grow. B's commit rewrites the
button's stored x/y, which counts as an edit. The merge then brings the deleted
button back and reports it as a conflict the user never made.

The same can happen with any other field written as a side effect rather than
by the user (for example z-stamps or dock-membership repairs), if a commit
touches it on a record the other side deleted.

**Fix:** in the delete-vs-edit branch, ignore changes to derived fields when
deciding whether the surviving side really edited the record. For example,
compare with `x`/`y` stripped for records with `attachedTo`. Or keep a
per-kind list of derived fields that don't count as edits. Worth a
`__wb_mergeBoards` test either way.

### 1.3 — Low: merge notices call untitled cards "Untitled card" · ✅ FIXED

The conflict labels (`app.js:157`) use `n.title || 'Untitled card'`. Most
cards have no title; their name elsewhere in the app comes from `nodeTitle()`,
which falls back to a snippet of the body. A notice reading "kept this device's
edits to “Untitled card”, “Untitled card”" doesn't tell the user which cards
they were. Buttons, frames and images get the same generic fallback.

**Fix:** label with `cardSnippet(n)` (or the kind-aware logic in `nodeTitle`)
applied to the merged record.

### 1.4 — Low: a record keyed `__proto__` is silently dropped · ✅ FIXED

`mergeCollection` builds `out` as a plain `{}` and assigns `out[id] = …`
(`app.js:96–113`). Same pattern in `unknownOf` (`app.js:148`). JSON.parse
creates an own `"__proto__"` key, but assigning it to a plain object sets the
prototype instead. The record vanishes from the merge result, and `out`
inherits its fields.

This only happens with a hand-edited or imported board, since app-made ids
never look like that. But board content is untrusted input
(ARCHITECTURE.md → *Security boundaries*).

**Fix:** build `out`/`o` with `Object.create(null)`, or skip the key
`__proto__` explicitly.

---

## 2. PERSISTENCE + UNDO / REDO (`app.js:169–219`, `840–1160`, `1202–1292`)

Also covers the save helpers that live outside the PERSISTENCE banner
(`loadBoardContent`, `saveBoardContent`, `ensureLibrary`, `adoptOrphanBoards`,
`scheduleSave`, `saveCurrent`, `flushPendingSync`). Reviewed against
ARCHITECTURE.md → *Persistence*, *Every localStorage write goes through
`writeKey`*, *The mutation pipeline*. Checked and fine: a pending save is
flushed on tab close (`pagehide` is registered for every board, not just Drive
boards); the undo history is reset on every board switch and pull.

### 2.1 — High: upgrading an old board can delete it when storage is full · ✅ FIXED

`ensureLibrary` (`app.js:1071`) moves a pre-library board from the old
`whiteboard` key to a new per-board key. It ignores whether that write worked:

```js
saveBoardContent(id, migrated);          // result ignored
…
localStorage.removeItem(STORAGE_KEY);    // runs regardless
```

The copy briefly needs **twice** the board's size in localStorage. Boards from
that era also kept pasted images inline as base64, so they're the ones most
likely to be near the ~5 MB limit. If the copy fails on quota, the original is
removed anyway, and the library gets an entry pointing at a key that was never
written. The board is gone, and the user sees an empty "My board".

**Fix:** only `removeItem(STORAGE_KEY)` (and add the library entry) when
`saveBoardContent` returns true. If it fails, leave the old key in place and
open it read-only, or show the storage notice. Don't start fresh over it.

### 2.2 — Medium: an unreadable saved board is replaced by a blank one, then overwritten · ✅ FIXED

`loadBoardContent` (`app.js:890`) catches a JSON parse failure and returns
`blankBoard()`. Nothing keeps the raw text. The first edit on that empty board
saves over `whiteboard:board:<id>`, destroying the original bytes that a person
(or a later fix) could still have recovered.

**Triggers:** a hand-edited or partly written key, an extension, or a future
format this build can't parse. It's rare, but when it happens the loss is the
whole board, and it's silent apart from a `console.warn`.

**Fix:** on parse failure, copy the raw string to a recovery key (e.g.
`whiteboard:corrupt:<id>`) before returning blank, and say so on screen. Or
refuse to save over the key until the user confirms.

### 2.3 — Medium: Redo still works right after you type, and replays a stale state · ✅ FIXED

New edits should clear the redo history. Here they only do once the 600 ms
typing burst is flushed: `recordUndo(coalesce=true)` (`app.js:1237`) starts a
burst without touching `redoStack`, and the Redo button stays enabled.

**Scenario:** press Undo, type a few characters into a card, and press Redo
within 600 ms. The redo applies the old branch on top of the text you just
typed. The typed text disappears from the board, though it is still in history.
When the burst timer fires a moment later, it pushes the pre-typing snapshot
*on top of* the post-typing one, so the next Undo jumps to a state that skips
your typing. History is out of order from then on.

**Fix:** clear `redoStack` (and refresh the buttons) when a coalesced burst
starts, the same way `pushUndo` does for a normal commit. Or call
`flushCoalesce()` at the top of `redo()` as `undo()` does, so the burst
finalizes and empties the redo stack before redo is even considered.

### 2.4 — Low: switching boards reports "saved" after the outgoing save failed · ✅ FIXED

`saveCurrent` (`app.js:9196`) ignores `saveBoardContent`'s result, and
`loadAndShow` then sets the status to `saved`. On a full device, the last edits
of the board you're leaving are lost. Because `writeKey` reports only the first
failure per session, a second occurrence shows no notice at all; the status
just says "saved".

**Fix:** have `saveCurrent` return the result, and on failure keep the user on
the current board (or confirm the switch) instead of moving on.

### 2.5 — Low: boot crashes if localStorage can't be read · ✅ FIXED

`ensureLibrary` reads `localStorage.getItem(STORAGE_KEY)` outside any
try/catch (`app.js:1073`), while every other read in this area is guarded. In
browsers that block storage for the site (some privacy modes or enterprise
policies), the getter throws and the whole IIFE stops: a blank page with no
message.

**Fix:** guard the read like `loadLibrary` does, and show a "storage is
unavailable" notice instead of a dead page.

---

## 3. IMAGE ASSETS (`app.js:220–487`)

Reviewed against ARCHITECTURE.md → *Image assets*, *Security boundaries*. The
IndexedDB wrapper is careful (it settles on the transaction, so quota aborts
aren't reported as success; it never caches a rejected open), and
`ASSET_REF_RE` matches both reference spellings as required. The serious
problem is how untrusted HTML gets parsed, which reaches beyond this section.

### 3.1 — High (security): a card body can run script when the board loads — **confirmed** · ✅ FIXED in `00072d1`

> All three parse sites now go through `inertHtml()` (a `DOMParser` document).
> Regression test: "a hostile card body never runs script or fetches
> anything". It fails on the old code (the handler ran 8 times) and passes now.

Three places parse **unsanitized** card-body HTML by assigning it to
`innerHTML` of an element made with `document.createElement`:

| Where | Code |
|---|---|
| `extractInlineImages` (this section) | `app.js:402` `tmp.innerHTML = card.body` |
| JSON export inliner | `app.js:6718` `tmp.innerHTML = card.body` |
| `sanitizeHtml` itself (RICH TEXT) | `app.js:7187` `src.innerHTML = html` |

An element created that way belongs to the live document even before it's
attached. Its `<img>` tags start loading at once, and inline event handlers
like `onerror` **run in this page**. The sanitizer runs too late: the attack
fires while the sanitizer is *parsing its input*.

**Verified:** I put
`<img src="nope" onerror="window.__pwned=…">` into a card body in
localStorage and reloaded. The handler ran twice, before anything was
rendered.

**Who can do this:** anyone whose content you load. Examples: an imported JSON
file, a shared or collaborated Drive board, or the other side of a merge. The
script runs with access to every board in localStorage and the Drive token in
sessionStorage. That is exactly what *Security boundaries* says must never
happen (it guards `javascript:` iframe srcs for this reason).

**Side effect, same cause:** a remote `<img src="https://…">` in a card body
is *fetched* during sanitizing, even though the sanitizer then strips it.
That's the tracking pixel the docs say is blocked, and it breaks "network-clean
until Drive".

**Fix:** parse untrusted HTML in an **inert** document, where nothing loads or
runs. Use `new DOMParser().parseFromString(html, 'text/html').body`, or a
`<template>` element's `.content`, in `sanitizeHtml`. In the other two places,
call `sanitizeHtml` first or use the same inert parse. Add a test that seeds
an `onerror` body and asserts it never fires and no request is made.

### 3.2 — Medium: upgrading a board's old inline images can overwrite edits you make meanwhile · ✅ FIXED

`migrateInlineImages` runs **after** the board is on screen and `await`s once
per image (decode, size, IndexedDB write). For each card,
`extractInlineImages` reads `card.body` up front, works through that card's
images, and then writes `card.body = tmp.innerHTML` (`app.js:419`) using the
text it read **before** those awaits.

**Scenario:** you open an older board with many inline screenshots and
immediately start typing in one of those cards. Your edit saves to
`card.body`. Then the migration finishes that card and writes the old text
back over it. It's only a few seconds, but it's right after opening, which is
when people start typing.

The guard at `app.js:469` (`content !== board`) only catches a board switch,
not edits to the same board. Two smaller effects:
- `renderAll()` at the end won't update a card you're focused on, so your next
  keystroke saves the base64 back into that card (no data loss, it just stays
  unmigrated).
- `lastContent = contentSnapshot()` makes undo treat everything up to that
  point as the starting state, including edits made during the migration.

**Fix:** work on a copy and apply it per card only if that card's `body` still
equals what was read; otherwise skip the card and let the next load retry. Or
do the whole hoist before first render for boards that need it.

### 3.3 — Medium: another tab's startup can delete images this tab can still undo back to · ✅ FIXED (a frozen tab is still exposed)

`collectUnusedAssets` runs at boot and reaps any asset that no **saved** board
or merge base mentions. The comment's reasoning ("undo stacks are empty before
the first edit") is true only for *this* tab. Another open tab may still have
the image in its undo history or its copy clipboard.

**Scenario:**
1. In tab A, delete a card containing a screenshot pasted over an hour ago.
2. Open the app in tab B (or reload B). B's boot GC reaps the image.
3. Back in tab A, press Undo, or paste a copy of that card. The card returns
   with a missing-image placeholder, and the bytes are gone for good unless the
   board is on Drive.

The 1-hour grace window only protects images that were pasted recently, not
ones deleted recently.

**Fix:** skip the GC while another tab is alive (e.g. a `BroadcastChannel`
ping or a short-lived heartbeat key), or track a "last referenced" time per
asset and give deleted references the same grace window.

### 3.4 — Low: one failed read hides an image for the rest of the session · ✅ FIXED

`ASSETS.url` caches `null` when the read fails (`.catch(() => cache(id, null))`,
`app.js:303`), not only when the bytes are truly missing. A transient failure,
such as IndexedDB briefly blocked during a version change in another tab,
leaves every copy of that image as a placeholder until reload. `open()`
already avoids caching a failed open for this exact reason.

**Fix:** cache `null` only when the read succeeded and returned nothing;
on an error, don't cache.

### 3.5 — Low: the storage meter reads every image into memory to add up sizes · ➖ NO FIX NEEDED

`ASSETS.usage` (`app.js:327`) does `getAll()` and sums `blob.size`. That loads
every stored image at once just to read a number, which is slow and heavy on
a large library, on a phone especially.

**Fix:** store `size` on the record at `put` time (`blob.size`) and sum it
with a cursor. Fall back to the blob for old records.

**Resolution (no code change):** the premise doesn't hold. A Blob read back
from IndexedDB (Chrome, Firefox, Safari) is a handle to bytes on disk, and
`.size` is metadata, so `getAll()` deserializes one small record per image
without loading the image data. The cost is O(images) small reads, not
O(bytes). Recording `size` at save time is still a cheap improvement and is
listed in ROADMAP.md → *Scaling a very large board*. Not counted as fixed.

---

## 4. GOOGLE DRIVE (`app.js:488–835`)

The auth and raw-HTTP half of Drive (`DRIVE` module). Reviewed against
ARCHITECTURE.md → *Drive sync*, *Folder layout*. The token-request
bookkeeping (`inFlight`/`pendingAuth`, adopting a late token, not
downgrading to a shorter one) is careful and well-commented. The problems are
in what happens *after* a request goes out.

### 4.1 — Medium-High: boards with more than 1,000 images re-upload images on every sync · ✅ FIXED

`listChildren` (`app.js:707`) asks for `pageSize=1000` and never follows
`nextPageToken` (it doesn't even request it in `fields`). `driveAssetIndex`
(`app.js:765`) treats that one page as the complete list of what Drive has.

**Effect once a board's `assets` folder passes 1,000 files:**
- `pushDriveAssets` doesn't see the images past the first page, so it uploads
  them **again**, on every push that changes the board. Each duplicate makes
  the folder bigger, so the problem grows with every sync. ARCHITECTURE.md says
  remote assets are never reaped, so nothing ever cleans them up.
- `pullDriveAssets` never downloads images past the first page, so a second
  device shows placeholders for them for good.

Drive's listing order isn't by name or date unless asked, so which images are
"past the first page" can change between calls.

**Fix:** loop on `nextPageToken` (add it to `fields`) until the listing is
complete. Optionally use `orderBy` for stable pages.

### 4.2 — Medium: a revoked or rejected token isn't dropped — every sync fails until it expires · ✅ FIXED

Every request treats a non-OK response as a generic error (`throw new
Error('Drive … failed (' + res.status + ')')`). Nothing clears the token on
**401**. `isConnected()` is purely clock-based (`tokenValid`), so after a 401
the app still thinks it's connected, retries on every 10 s tick, and fails each
time for up to an hour.

**Ways to get a 401:**
- revoking the app's access in the Google account
- a password change
- an admin policy

The token is also cached in sessionStorage, so a reload restores the dead
token and repeats the cycle.

**Fix:** on a 401, `clearToken()` and report "Drive: reconnect needed" (the
same state as an expired session), so the existing gesture-based reconnect
takes over. A small shared `driveFetch()` wrapper would also remove the
repeated header and error boilerplate across the 12 functions.

### 4.3 — Low: a token that expires mid-sync opens a sign-in popup with no click to allow it · ✅ FIXED

`authed()` (`app.js:609`) falls back to `connect(true)`, which is the
*interactive* request. The sync tick only checks `isConnected()` when it
**starts**, with a 60 s margin. A reconcile that uploads many images can take
longer than that. The next request then calls `authed()` with an expired token
and asks for an interactive popup from a timer, with no user gesture. The
browser blocks it, and the user sees an auth failure instead of the normal
"reconnect" state.

**Fix:** give background callers a non-interactive path. For example,
`authed({ interactive: false })` would fail fast with a "needs reconnect"
error that the sync code already knows how to display. Only button handlers
should ask interactively.

### 4.4 — Low: the Google sign-in script can be loaded twice · ✅ FIXED

`ensureGis` (`app.js:533`) checks `gisLoaded`, which is set only *after* the
script loads. Two callers arriving during the first load (e.g. the warmup and
a Connect click) both append the `<script>`, and GIS initializes twice. It's
harmless today, but GIS doesn't promise to be safe to load twice.

**Fix:** cache the load *promise* (as `open()` does for IndexedDB) instead of
a boolean.

### 4.5 — Low: the Drive file picker can hang if its library fails to load · ✅ FIXED

`ensurePicker` (`app.js:771`) waits on `gapi.load('picker', { callback })`
with no `onerror`/`timeout`, so a failed load never settles. The "Open from
Drive" flow then waits forever with no message.

**Fix:** pass `onerror` and `timeout`/`ontimeout` to `gapi.load`, and reject
so the caller can show an error.

---

## 5. DRIVE SYNC (`app.js:8123–9160`)

The sync policy: link and open, the reconcile state machine, cross-tab merge,
the merge-review panel, asset push/pull and the sync tick. Reviewed against
every numbered invariant in ARCHITECTURE.md → *Reconcile state machine*. The
main reconcile branches honor them: meta is read before content,
`guardedUpdate` runs before writes, `editedMeanwhile` re-checks, the push
branch snapshots first, and the lock is single-flight. The bugs are in the
paths *around* that machine, which don't follow the same rules.

### 5.1 — High: switching boards while "Save to Drive" runs links the wrong board · ✅ FIXED

`linkCurrentBoardToDrive` (`app.js:8218`) reads `currentBoardId` **again**
after its awaits, which create two folders, upload every image and create the
file. That takes seconds on an image-heavy board. If the user switches boards
in the meantime, the end of the function:

- marks the **other** board as `mode:'drive'` with this board's `driveFileId`,
- calls `setDriveSyncMeta(currentBoardId, snapshot.version, …)`,
- calls `saveBase(currentBoardId, snapshot)` (the first board's content as the
  second board's merge base).

The board that was actually saved stays a device board. On the next tick, the
second board reconciles against the first board's Drive file. Its local content
differs from the "base", so it either pushes over the file or merges itself
into it. **The second board's content ends up in the first board's Drive file.**

**Fix:** capture `const id = currentBoardId` at the top and use `id`
everywhere after the first `await`. This is the same rule the docs give for
`loadAndShow` / `saveCurrent`. Also consider disabling the board menu while
linking.

### 5.2 — High: "Open from Drive" on a board you already have discards changes, or pushes over Drive · ✅ FIXED

When the picked file is already in the library (`entry` found,
`app.js:8274`), `openFromDrive` writes Drive's content into that board's local
cache and sets the watermarks to "in sync with Drive". Two bad outcomes:

1. **It's the board that's open now.** The next line, `saveCurrent()`, writes
   the **live local** board right back over the cache it just filled, and
   `loadAndShow` loads that. The watermarks still say "local = Drive's
   `content.version`", so:
   - If the local version differs, the next tick sees "only local changed" and
     **pushes the stale local board over Drive**, erasing whatever the other
     device did. Re-picking the board from Drive to "refresh" it is a natural
     thing to do.
   - The merge base is now Drive's content while local is something else, so
     later merges are computed against the wrong ancestor.
2. **It's another board in the library.** Its local edits that never reached
   Drive (made offline, or within 10 s of closing) are silently overwritten by
   the Drive copy.

**Fix:** if the entry already exists, don't rewrite its cache or watermarks.
Just `openBoard(entry.id)` (or `loadAndShow` if it isn't current) and let
`reconcileDriveBoard` resolve it through the normal pull/push/merge branches.
That path already handles both sides changing.

### 5.3 — Medium: "Keep this device" in the first-sync conflict prompt overwrites Drive blindly · ✅ FIXED

The no-base branch (`app.js:8920`) waits for the user's choice in a modal,
which can stay open for minutes, then writes with a plain `DRIVE.updateFile`.
That skips `guardedUpdate` (invariant 1), so anything another device pushed
while the modal was open is overwritten without a check. It also pushes the
live `localBoard` object rather than a snapshot (invariant 3) and records the
pre-modal `localVersion` and `meta.version`.

**Fix:** after the choice, re-run the reconcile. Or at least snapshot and use
`guardedUpdate(entry, snapshot, meta.version)`, returning `'retry'` when
stale (the retry finds a base this time and merges instead of prompting).

### 5.4 — Medium: one image that won't download blocks every image after it · ✅ FIXED

`pullDriveAssets` (`app.js:8796`) awaits `getBlob` in a loop. One failure
throws out of the loop, and the caller logs it (`assetSyncFailed`). Every image
*after* the failing one in `missing` is skipped. The same set comes up in the
same order on the next tick, so if one file always fails, the images after it
never arrive on that device. Examples: a file another app damaged, a file
whose permissions changed, or a 403 on one file. `pushDriveAssets` has the same
structure for uploads.

**Fix:** catch per asset inside the loop, log it, and continue. Optionally
skip an asset after N consecutive failures.

### 5.5 — Low: a referenced image that never reached Drive lists the folder every 10 seconds · ✅ FIXED

If a board references an image that no device ever uploaded (it lives only on
a device that's gone, or its upload failed), the in-sync branch calls
`pullDriveAssets` every tick. It finds the image missing locally and lists the
whole Drive `assets` folder (`driveAssetIndex`) each time. That's one extra
Drive API call every 10 s, forever, for that board, against the per-user rate
limit.

**Fix:** remember asset ids that weren't found remotely (per page life, or
with a timestamp) and only list again when the board's version changes.

### 5.6 — Low: your own typing during a merge write shows up as a "conflict" · ✅ FIXED

In the merge branch, `editedMeanwhile()` is checked **after**
`guardedUpdate` has already written the merged board to Drive
(`app.js:8907`). The retry then merges with the **old** base (no `saveBase`
ran), and Drive's copy now holds your earlier value of the field you're still
typing in. Both sides "changed" it relative to the base, with different
values, so it counts as a conflict. You get a "kept this device's edits to
“<the card you're typing in>”" notice for a conflict that is only with
yourself.

**Fix:** after a successful guarded write, `saveBase(id, merged)` and record
the watermark *before* checking `editedMeanwhile()`. The retry then merges
your new keystrokes against the merged base, with no conflict.

### 5.7 — Low: a merge with another tab is announced as "Merged with Drive" · ✅ FIXED

`showConflictNotice` (`app.js:8369`) always says "Merged with Drive — kept
this device's edits…". `mergeFromOtherTab` uses it too, so a local board that
was never on Drive reports a Drive merge. The text also says "the other
device" when it's another tab on the same device.

**Fix:** pass the source (`'drive'` | `'tab'`) and word it per source.

### 5.8 — Low: the merge-review panel closes when you click a choice if you've edited anything · ✅ FIXED

`applyMergeChoices` (`app.js:8577`) closes the panel, without explanation,
whenever `board.version` moved since it opened. That's right for a remote pull
landing. But the panel is non-modal and meant to stay open while you look at
the nodes, and **any local edit** (even nudging a card) also bumps the
version. Your next click on a choice then makes the panel disappear without
applying anything.

**Fix:** track only remote replacements, e.g. a counter bumped in
`applyPulledBoard` / `applyTabMerge`, instead of every commit. Or say why the
panel closed.

---

## 6. VIEW LAYER + SVG CONNECTION LAYER + NODE REGISTRY + SELECTION + SHARED DRAG + PORTS + INLINE RENAME + CARD NODE + COLOR FILTER (`app.js:1293–2081`)

Checked and fine: the grid math (including at 400%), zoom-around-cursor and
its view-only commit, id uniqueness, the drag size cache, E-key connection
cycling, selection marking, `renderCard` leaving a focused field alone, color
changes going through `commit()`, and card-creation order. The reviewer
confirmed 6.1–6.4 with Playwright; 6.5–6.6 are from reading the code.

### 6.1 — Medium: dragging a frame with "Move items with frame" pulls items out of the side panel — **confirmed** · ✅ FIXED

- A frame docked in the side panel leaves an empty-looking spot on the
  canvas. If a canvas frame with "Move items with frame" overlaps those
  coordinates, dragging it also picks up the **panel's** members. Because the
  drop lands on the canvas, they're removed from the dock. They disappear from
  the panel and reappear under the frame. The docked frame, which shouldn't
  move while docked, moves too.
- `app.js:1604–1611` excludes docked owners **before** expanding the frame's
  contents. `frameContents()` (`app.js:3452`) then walks every node regardless
  of which window it's in. The reverse also happens: a frame dragged inside the
  panel can sweep canvas nodes into it. `nudgeSelection` (`app.js:7090–7099`)
  has the same ordering bug. Undo restores it.

**Fix:** in `frameContents` and the expansion, only carry nodes in the same
window as the frame (`inDock(cid) === inDock(frameId)`) and skip region-tab
owners. Apply the dock exclusions **after** expanding. Same in
`nudgeSelection`.

### 6.2 — Medium: renaming a card while another tab or Drive deletes it throws and cuts the merge short — **confirmed** · ✅ FIXED

- If you're editing a card's title when a merge removes that card,
  `reconcileToBoard` removes the focused element (`app.js:5343`). Chrome fires
  `blur` right away. The rename's blur handler (`app.js:1810–1813`) calls
  `onCommit` (`app.js:2028`), which writes `board.cards[id].title` on a record
  that's gone, and throws.
- Everything after it in that reconcile is skipped: remaining removals and
  renders, plus `applyTabMerge`'s `diskState`/save-state updates. The Drive
  pull path (`app.js:8339`) is the same. The frame title rename
  (`app.js:3319`) has the same unguarded write. If the record still exists,
  `onCommit` runs a full `commit()` in the middle of the reconcile.

**Fix:** in the rename blur handler, return before `onCommit` when
`!labelEl.isConnected`, and guard each kind's `onCommit`/`onInput` with
`if (!board.cards[id]) return;`.

### 6.3 — Medium: Shift-clicking a selected card's header to remove it from the selection selects only that card — **confirmed** · ✅ FIXED

- With several nodes selected, Shift-clicking one on its drag handle (card
  header, frame tab) should drop it from the selection. Instead the selection
  collapses to just that node. The capture handler removes it correctly
  (`app.js:1573`). Then `startNodeDrag` sees it isn't selected and calls
  `selectNode(id)` (`app.js:1597`), which clears the rest. Shift-clicking in
  the body works.

**Fix:** in `startNodeDrag`, when Shift is held and the node isn't selected,
return without dragging. Only fall back to `selectNode` without Shift.

### 6.4 — Low: using the color-filter legend from the keyboard loses focus on every press — **confirmed** · ✅ FIXED

- Enter/Space on a color dot (or ×) rebuilds the legend with `innerHTML = ''`
  (`app.js:1918`; handlers at `1934–1937`, `1947`). The focused button is
  destroyed, and focus drops to the page, so a keyboard or screen-reader user
  has to Tab back after every toggle.

**Fix:** re-focus the matching dot after rebuilding, or update the
classes/`aria-pressed` in place.

### 6.5 — Low: dropping a connection onto a docked item creates an arrow you can never see · ✅ FIXED

- The port drag accepts any `.node` under the pointer except the source
  (`app.js:1770–1772`, `1781–1785`). Dropping on a docked item tab writes a
  connection that can't be drawn (the item has no geometry): a hidden record
  and a commit, with nothing on screen. The keyboard connect path already skips
  these.

**Fix:** accept a target only when `nodeGeom(id)` is non-null, in both the
hover and the drop, matching the source-side check at `app.js:1745`.

### 6.6 — Low: the bottom-left x/y readout is wrong at any zoom except 100% · ✅ FIXED

- `applyViewport` shows `Math.round(-x)` (`app.js:1330`), the screen-pixel
  pan offset, ignoring zoom. At 200% it shows double the world coordinate, at
  10% a tenth of it.

**Fix:** show `Math.round(-x / zoom)` / `Math.round(-y / zoom)`
(`toWorld(0, 0)`).

---

## 7. BUTTON NODE + DOCKED BUTTONS + PIN DOCK + DOCKED SIDE WINDOW (`app.js:2082–3264`)

Checked and fine: `safeNavUrl` on button URLs, the `dockRoot` cycle guard,
flattening of chains when a button is attached, `remapAttachments`, pin
repair/commit order, chip rename, the click-squelch after a touch long-press on
chips, the dock-membership write-back, undock placement, framing docked
targets, and the link picker skipping pinned nodes. The reviewer confirmed
7.1–7.5 with Playwright.

### 7.1 — Medium: a long-press on a canvas button opens its menu **and** runs its link — **confirmed** · ✅ FIXED

- On touch, holding a canvas button opens its context menu. Lifting the
  finger then also runs the button: it opens the URL in a new tab or flies to
  the target.
- The button acts on its own `pointerup` (`app.js:2135–2141`), not on
  `click`. The touch layer cancels a gesture with a synthetic
  `pointercancel` on `window` and by blocking the next `click`. Neither reaches
  this handler, so the real lift still fires the action.
- Same root cause: a pinch whose first finger rests on a button, or a
  Ctrl+click on macOS (button-0 down, plus `contextmenu`).

**Fix:** fire the action from a `click` listener (the existing global block
already swallows post-gesture clicks), keeping the moved/shift/editing
checks. Or skip at `pointerup` when a `contextmenu` fired since pointerdown,
or the click block is active.

### 7.2 — Medium: a canvas button dropped where a docked frame's hidden title tab sits disappears into the side panel — **confirmed** · ✅ FIXED

- When a frame is docked as a side-panel tab, its canvas element is hidden
  (`visibility:hidden`) but still takes up space. Dragging a free button over
  where that invisible title tab sits snaps to it, with the snap outline drawn
  on the invisible frame. On drop, the button attaches to the docked frame and
  moves into the panel. If the panel is minimized or on another tab, it's
  visible nowhere.
- The filter in `buildSnapCandidates` (`app.js:2414–2431`, filter at `2416`)
  lets the hidden frame through.

**Fix:** in `buildSnapCandidates`, skip region tabs (`isRegionTab(tid)`).

### 7.3 — Low: a docked button chain can push a card's tray past its 3-tab limit — **confirmed** · ✅ FIXED

- Dragging the first button of a chain onto a card's tray moves its whole
  chain there. The capacity check counts only the card's existing buttons
  (`app.js:2433`, `2443–2444`, `2458`), not the incoming chain. Example: a
  card with 2 tabs plus a chain of 3 gives a 5-tab tray of ~49 px slivers.

**Fix:** count the dragged chain (`1 + children`). Treat a card as full when
`docked + chainSize > DOCK_TRAY_MAX`, and apply the same check to chain
candidates rooted on a card.

### 7.4 — Low: a docked card's tray buttons come back unstyled after minimizing the panel or switching tabs — **confirmed** · ✅ FIXED

- While the panel is minimized, or another tab is active, a docked frame's
  buttons lose their tray layout, as they should (`layoutRoot` bails with no
  box, `app.js:2332`). They stay as loose pills after you restore the panel or
  switch back, until the next edit. Neither `setDockMinimized(false)`
  (`app.js:3210`) nor `setActiveDockTab` (`app.js:3045`) re-runs
  `layoutAttachments()`.

**Fix:** call `layoutAttachments()` after `syncDockPanel()` in both.

### 7.5 — Low: a docked card's tray shows its buttons in the wrong order after reload — **confirmed** · ✅ FIXED

- `app.js:2318` re-appends a button only when `children[i] !== bel`. Appending
  shifts the earlier indices, so the loop doesn't produce the sorted order
  ([C,A,B] becomes [B,A,C]), and the rounded end-caps land on the wrong tabs.
  The tray is also shared by every item tab, so `children[i]` can point at
  another tab's buttons. It corrects itself on the next edit.

**Fix:** append every button in sorted order unconditionally (cheap), or
compare only against this root's own children.

### 7.6 — Low: pinning the first button of a chain leaves the rest of the chain stuck · ✅ FIXED

- `pinNode` clears only the pinned button's own `attachedTo`
  (`app.js:2557`). The rest of the chain stays attached to a root that's no
  longer on the canvas:
  - they look free, but their menu offers Detach;
  - they can't snap anywhere;
  - on unpin they jump to wherever the pinned button lands;
  - dropping another button on them attaches it to the invisible pinned
    button.
- From reading the code.

**Fix:** when pinning, detach buttons whose `attachedTo === id`, keeping their
x/y. Skip chain candidates whose root is pinned.

### 7.7 — Low: dragging the side-panel width handle over an embed you're interacting with gets stuck · ✅ FIXED

- The splitter listens on `window` and never captures the pointer
  (`app.js:3242–3262`). Crossing an embed in interact mode, the iframe eats
  the events. If you release over it, `pointerup` is lost, and the panel width
  keeps following the mouse with no button held. From reading the code.

**Fix:** `dockResizer.setPointerCapture(e.pointerId)` on pointerdown (or
`exitInteract()` first), and treat `lostpointercapture` as release.

---

## 8. FRAME NODE + IMAGE NODE + IFRAME NODE + CONNECTIONS (`app.js:3265–4793`)

Checked and fine: every embed `src` passes `safeNavUrl` before reaching the
iframe; crop handles hostile crop values and survives undo, merge and delete;
every canvas gesture exits interact mode; arrow self-healing and its index are
correct; the embed zoom field's rounding. The reviewer confirmed 8.1–8.6 with
Playwright; 8.7–8.8 are from reading the code.

### 8.1 — Medium: an embed whose saved URL isn't text stops the app partway through startup — **confirmed** · ✅ FIXED

- `safeNavUrl` (`app.js:4418`) does `(u || '').trim()`, which throws if an
  embed's `src` is a number or object. `renderIframe` calls it on every
  render, so at boot the throw escapes `renderAll` and skips the rest of
  startup from `app.js:9370` on:
  - arrows aren't drawn,
  - there's no undo baseline,
  - `#node=` deep links don't work,
  - Drive sync never starts, so a pull can't repair the board either.
- Board content is untrusted (imports, shared Drive boards), and
  `normalizeBoard` doesn't validate records. Confirmed with `src: 5`. I
  checked the code myself.

**Fix:** in `safeNavUrl`, return `''` unless `typeof u === 'string'`.

### 8.2 — Medium: an off-screen embed loading in the background steals the caret from an embed you're typing in — **confirmed** · ✅ FIXED

- The background-loading guard `textFocused()` (`app.js:4107`) checks only
  the page's own focused element. While you're typing in a field *inside* an
  embed (interact mode), that element is the `<iframe>`, so the guard doesn't
  hold. The next queued embed loads during your pause, and if its page
  autofocuses a field (most do), it pulls the caret away. This is exactly
  what the guard is there to prevent.

**Fix:** also treat a focused `IFRAME` as "text focused" in `textFocused()`
(the existing `focusout` resume already covers leaving it).

### 8.3 — Medium: a docked embed's resize grip still works and rewrites its saved canvas size — **confirmed** · ✅ FIXED

- An embed docked in the side panel keeps a working resize grip.
  `makeResizable` (`app.js:4369`) has no docked check, unlike frames
  (`app.js:3329`). Dragging it shrinks the embed inside the panel (inline size
  overrides the panel layout) and commits new `w`/`h` to the record. That's
  synced content the panel must never rewrite (there's a dock test asserting
  exactly this).

**Fix:** return early in `makeResizable` when `isDockItem(id)`, and hide
`#dock-item > .node .resize-handle` in CSS next to the existing port/zoom
rules.

### 8.4 — Low: in crop mode, Tab selects another node but the arrow keys keep cropping the first image — **confirmed** · ✅ FIXED

- Crop mode ends only on Escape, Enter, clicking away, undo/merge or delete.
  Tab (and other keyboard selection changes) leave it on. The arrows then pan
  the crop of an image that's no longer selected (`app.js:3895`, routed at
  `7025`), and Enter exits crop instead of opening the newly selected node.

**Fix:** exit crop whenever the selection no longer contains the cropped image
(in `selectNode`/`setSelection`), or require `selectedNodes.has(cropId)` in the
arrow and Enter branches.

### 8.5 — Low: arrows attached to a frame don't follow it when the frame is resized — **confirmed** · ✅ FIXED

- The frame's resize call (`app.js:3326`) passes no `onResize`, so its arrows
  keep pointing at the old border until something else redraws them. Image
  nodes do this right (`app.js:3658`).

**Fix:** add `onResize: () => redrawConnectionsFor(id)` to the frame's
`makeBoxResizable` options.

### 8.6 — Low: pressing C twice leaves a stray preview arrow on the canvas — **confirmed** · ✅ FIXED

- While aiming a keyboard connection, a second `c` isn't handled by the
  aiming branch (`app.js:6903`). It falls through to `startKbConnect`
  (`app.js:4742`), which overwrites the state without removing the first
  dashed preview arrow or its target outline. The stray arrow stays until
  reload.

**Fix:** call `endKbConnect(false)` at the top of `startKbConnect`, or ignore
`c` while aiming.

### 8.7 — Low: keyboard connect can aim at a node in the other window, creating an invisible arrow · ✅ FIXED

- Keyboard targets come from `orderedNodeIds()`, which includes the active
  side-panel tab's members. A canvas node can aim at a panel node (or the
  reverse). The preview mixes the two windows' coordinates, and Enter creates
  a canvas↔panel arrow that's hidden immediately, while screen readers still
  hear "Connected". This is the keyboard counterpart to 6.5. From reading.

**Fix:** filter targets to `inDock(t) === inDock(fromId)` in
`startKbConnect`/`stepKbConnect`.

### 8.8 — Low: changing an image's shape or color mid-crop drops the crop overlay behind neighbours · ✅ FIXED

- `enterCrop` lifts the image to `z-index: 60` (`app.js:3723`). The context
  menu doesn't exit crop (`app.js:3911`), and its shape/color actions
  re-render the image, which resets z-index to the record's
  (`app.js:3567`). The dimmed crop overlay can then sit under nearby nodes.
  From reading.

**Fix:** skip `applyNodeZ` in `renderImageNode` while `cropId === id`, or
re-apply the lift in `layoutCrop`.

---

## 9. DELETE + IMAGE PASTE + DEFERRED NODE HYDRATION + CANVAS PAN + TOUCH GESTURES (`app.js:4794–5737`)

Checked and fine: the new `deleteNodes` re-reads live ids after the prompt and
runs `after` only on confirm. `unlinkInto` handles pinned and unhydrated
sources. The image-paste caret, drop point and double-paste guard are fine.
Pans commit `viewportOnly`. The marquee takes a frame only when it fully
encloses it. The pinch hand-off is fine. (The main-canvas wheel and
double-click handlers sit near `app.js:6033`, so they're covered in
section 10.)

### 9.1 — High: switching boards while a big board is still loading throws and leaves the switch half-done — **confirmed** · ✅ FIXED

- **What happens:** `reconcileToBoard()` never removes ids from `pendingNodes`
  (nodes waiting to be drawn) that are no longer on the board. At the end it
  calls `queueHydration()`, which reads `getNode(id).data` for every pending id
  with no null check (`app.js:5311`). An id that no longer exists throws
  `TypeError`.
- **Trigger:** open a board with off-screen nodes that are still being drawn,
  then switch boards. Drawing goes 24 nodes per idle slice. In Safari (no
  `requestIdleCallback`) each slice waits on a 300 ms timer, so 1,000
  off-screen nodes take about 12 s. A merge or Drive pull that deletes a node
  this tab hasn't drawn yet causes the same throw.
- **Effect:** the exception stops `loadAndShow` partway through. It skips
  setting the undo baseline (`lastContent`), the undo buttons, the URL hash, the
  board-name label and the Drive reconcile. The stale id stays pending, so every
  later reconcile (undo, merges) fails the same way.
- Confirmed by the reviewer with Playwright: a page error, a label reading
  "Untitled board" instead of "Board 2", and no hash. I checked the code
  myself: `estGeom(getNode(id).data)` is unguarded.

**Fix:** in `reconcileToBoard`, drop pending ids with no record. Make
`queueHydration` skip ids where `getNode` returns null, as
`promotePendingInView` already does (`app.js:5328`). Also delete the id from
`pendingNodes` in `removeNode`.

### 9.2 — Medium: duplicating or pasting a docked frame makes a second dock tab that claims the original's contents — **confirmed** · ✅ FIXED

- `duplicateNodes` (`app.js:4934`) and `pasteClipboard` (`app.js:5064`)
  deep-copy each record as-is. That includes a docked frame's `dockMembers`,
  which `remapAttachments` never remaps.
- **Effect:** the copy becomes a second dock tab whose members are the
  **original** nodes. Each original card then has two homes, which the code's
  own comment calls a fight that can only resolve arbitrarily. Pasting the
  frame onto another board gives a docked tab whose member ids don't exist
  there.
- **Trigger:** dock a frame that has a card in it, then ⌘A, ⌘D. The stored
  board ends up with the original frame listing `[card, copy]` and the copy
  listing `[original card]`.

**Fix:** when cloning a record with `dockMembers`, either drop the field (the
copy lands undocked), or remap it through `idMap` and keep only members that
were cloned too. Do it in one shared place (`addNodeFromData` or
`remapAttachments`).

### 9.3 — Medium: a long-press followed by a second finger (to pinch) pops up the context menu — **confirmed** · ✅ FIXED

- A long-press on empty canvas starts a marquee with `onTap: openMenu`
  (`app.js:5646`). When a second finger lands, `abortTouchGesture` sends a
  synthetic `pointercancel` (`app.js:5703`). The marquee's `onUp` handles
  cancel and `pointerup` the same way, sees "didn't move", and calls `onTap()`
  (`app.js:5532`). The canvas menu opens just as the pinch starts.
- Any native `pointercancel` (an OS gesture taking over) does the same. A
  cancelled mouse marquee clears the selection. `startPan` already guards
  against this with `ev.type === 'pointerup'`.

**Fix:** in `startBoxSelect`'s `onUp`, only run the tap action
(`onTap` / `clearSelection`) when `ev.type === 'pointerup'`.

### 9.4 — Low: Cut then paste breaks every link into the moved items, without asking · ✅ FIXED

- Cut skips the unlink prompt (`deleteNodes(…, { ask: false })`,
  `app.js:5953`, `6967`) on the grounds that the items are coming back. But
  paste always gives new ids, so links and buttons that pointed at the cut
  items now point at nothing and show as broken. Cut-and-paste is the normal
  way to move items to another board.
- From reading the code, not run.

**Fix:** either keep the prompt for Cut, or remember the cut ids and, on the
first paste after a Cut on the same board, retarget incoming links and button
actions (old id → new id).

---

## 10. CONTEXT MENU + FIT TO CONTENT + ADD TOOLS + LISTBOX NAV / modals + KEYBOARD (`app.js:5738–7174`)

Includes the modals (button-link, frame, clear-board, unlink, delete-board,
focus trap/restore, export/import), Tab/spatial navigation and the main
keyboard handler. Checked and fine: listbox ARIA wiring, the focus-trap
selector, `hydrateAll()` before fit/Tab order/search, spatial nav skipping
docked nodes, the unlink prompt re-reading after a merge, and delete-board's
typed confirmation. The reviewer confirmed every finding below with
Playwright.

### 10.1 — High: Escape stops working everywhere after reopening the context menu from the keyboard — **confirmed** · ✅ FIXED

- `openContextMenu` (`app.js:5773`) adds three window listeners
  (`app.js:5852–5854`) and overwrites `ctxDispose` **without first disposing
  the previous menu's listeners**.
- **Trigger:** right-click a node (focus stays on the page), then press M,
  Shift+F10 or the Menu key while that menu is still open. The first menu's
  capture-phase Escape listener is never removed. It calls
  `stopPropagation()` on every Escape for the rest of the session.
- **What you see:** Escape no longer closes modals, leaves card editing, exits
  crop/interact mode or clears the selection, until reload. I checked the code
  myself: the leak is there.

**Fix:** at the top of `openContextMenu`, dispose any previous menu
(`if (ctxDispose) { ctxDispose(); ctxDispose = null; }`, or call
`closeContextMenu()` first).

### 10.2 — Medium: board shortcuts act on the board behind an open modal, and from any toolbar button — **confirmed** · ✅ FIXED (dialogs and the context menu; toolbar focus deliberately still allows them)

- The board shortcuts check only `!editing`, never `onCanvas` or "is a modal
  open":
  - ⌘Z / Ctrl+Y (`app.js:6939–6948`)
  - ⌘D, ⌘A, ⌘C, ⌘X, ⌘V (`6949–6975`)
  - `?` (`6979`)
  - Shift+1/2 (`6986–6997`)
  - Delete/Backspace (`7069`)
- **Trigger:** focus on a *button* (not a text field), such as Cancel in any
  modal, an item in the button-link list, or a context-menu item.
- **Confirmed:** with a node selected, open Clear board, Tab to Cancel, press
  Backspace. The node is deleted behind the still-open modal, and ⌘Z there
  undoes the board behind it. In the button-link modal the selected node *is*
  the button being edited, so Backspace deletes it, and picking a target then
  writes to a node that no longer exists.
- Breaks the ARCHITECTURE rule "Never intercept a key without checking
  `onCanvas`/`editing` first."

**Fix:** after the Escape/modal block, return early whenever a
`.modal-overlay:not(.hidden)` is open. Then gate the board shortcuts on
`onCanvas` rather than `!editing`, or at least skip them while focus is inside
a modal or `#context-menu`.

### 10.3 — Medium: Space can't press a focused button — **confirmed** · ✅ FIXED

- The window Space handler (`app.js:6012–6018`) calls `preventDefault()`
  whenever focus isn't in a text field. That cancels the browser's built-in
  Space press for focused buttons: toolbar, modal buttons, menu items.
- Confirmed: Space on the Clear modal's Cancel does nothing, while Enter
  works.
- This breaks keyboard accessibility and the rule that chrome keeps native
  key behavior.

**Fix:** arm space-to-pan only when focus is on the page itself
(`if (ae && ae !== document.body) return;` before `preventDefault()`).

### 10.4 — Medium: Clear board leaves pinned buttons and the docked panel showing deleted items — **confirmed** · ✅ FIXED

- `doClearBoard` (`app.js:6566–6573`) empties the collections and the DOM
  directly. It skips everything `removeNode` does: no undock/dock reset, no
  `renderPinDock()`, no `exitCrop()`, and `pendingNodes` isn't cleared. That
  last one also sets up the crash in 9.1.
- Confirmed: after Clear, a pinned button's chip stays in the toolbar and the
  dock panel stays open with working controls, all pointing at deleted
  records, until reload.

**Fix:** go through the normal teardown: `removeNode` each id, then
`pendingNodes.clear(); renderPinDock(); commit();`. Or call
`reconcileToBoard()` after emptying the collections.

### 10.5 — Low: Fit can zoom below the 10% minimum, so the next zoom-out jumps *in* — **confirmed** · ✅ FIXED

- `fitToNodes` (`app.js:6271`) has no `MIN_ZOOM` floor (`frameNode` does).
  On a widely spread board, Fit lands around 2%. The next zoom-out (− button
  or Ctrl+wheel) is clamped to 10%, so it zooms in about 5×. Fit-selection
  (Shift+2) on a huge node does the same.

**Fix:** `Math.max(MIN_ZOOM, Math.min(maxZoom, r.w / bw, r.h / bh))`.

### 10.6 — Low: arrow-nudging a button attached to a frame docked in the side panel moves that frame — **confirmed** · ✅ FIXED (with 6.1)

- `nudgeSelection` (`app.js:7091`) filters out dock-tab owners
  (`app.js:7093`), then swaps a docked button for its root
  (`app.js:7101–7106`) **after** that filter. When the root is a frame docked
  in the side panel, the "can't move while docked" frame moves. Dragging
  with the pointer doesn't do this.

**Fix:** apply the dock-tab/`isDockItem` exclusion after the root
substitution.

### 10.7 — Low: adding a node from the side panel's menu takes two undos, and the first moves it onto the main canvas — **confirmed** · ✅ FIXED

- The panel menu's Add actions commit on create, then `addToDockTab` and
  commit again (`app.js:5977–5980`). The embed modal does the same
  (`app.js:6533`). One ⌘Z moves the new card out of the panel onto the
  canvas, and a second removes it.

**Fix:** make create + dock a single commit (pass `{ intoDock }` into the
create helpers, and dock before their own `commit()`).

### 10.8 — Low: a keyboard-opened context menu stays open when Tab moves focus out of it · ✅ FIXED

- The menu's key handler (`app.js:5753–5761`) handles arrows, Home and End,
  but not Tab. Tab moves focus past `#context-menu` (last in the page), and
  the menu stays open with stale items. From reading the code.

**Fix:** on Tab, `preventDefault()` and close the menu (the WAI-ARIA menu
pattern).

---

## 11. RICH TEXT + QUICK JUMP + SETTINGS + HELP + BOARD LIBRARY + BOOT (`app.js:7175–8122`, `9161–9408`)

Checked and fine: the sanitizer's allowlist (SVG/MathML unwrapped; `img`
only as an `a_…` asset reference or `data:image/`; hrefs limited to
`#node=` or http(s), set via `setAttribute`), every use of `inertHtml`,
Escape and outside-click for settings and help, and every board switch in
range calling `saveCurrent()` first. ⌘K takes ~60–90 ms per keystroke at
1,500 cards: slow, but not a cliff. 11.1–11.4 were confirmed with
Playwright; 11.5–11.7 are from reading. **11.2 and 11.5 are in code added
earlier in this session** (the broken-link notice and marking).

### 11.1 — High: picking a link after clicking into another card overwrites the first card's text — **confirmed** · ✅ FIXED

- Open the link picker from card A, then click into card B's body. The
  picker stays open, now anchored to B. Pick any item. The link lands in A's
  page content, but **A's saved record is overwritten with B's body**, so A's
  original text is gone after reload. (Confirmed: A "alpha" and B "beta words"
  → A saved and reloaded as "beta words".)
- `savedRange` is captured only on the link button's mousedown
  (`app.js:7603`) and never cleared or checked against the card.
  `insertLinkAtSelection` (`app.js:7791`) focuses B, then restores the range
  inside A. Chrome moves focus to A, so `activeBody` becomes A, and
  `saveCardBody(activeBody.id, bodyEl)` writes B's HTML into A's record.
  I checked the code myself: the save uses the live `activeBody.id` with the
  captured `bodyEl`.
- Pressing the link button without a mousedown (screen reader, keyboard)
  reuses a stale `savedRange` from an earlier use, with the same result.

**Fix:** in `insertLinkAtSelection`, capture `id` before focusing. Use
`savedRange` only when `bodyEl.contains(savedRange.startContainer)` (else put
the caret at the end of `bodyEl`). Clear it in `closeNodePicker`. Close the
picker when the focused card changes. Capture the range on click too, not
only on mousedown.

### 11.2 — Medium: the deleted-link notice's Undo undoes the wrong thing if you edit first — **confirmed** · ✅ FIXED

- Whether to offer Undo is decided once, when the notice opens
  (`app.js:7329`), but the button stays up for 6 s and calls plain `undo()`
  (`app.js:7326`). Edit anything in that window, then click Undo: it reverts
  your edit, and the deleted item stays deleted. (Confirmed: typing into
  another card, then Undo, emptied that card and didn't restore the deleted
  one.)

**Fix:** remember the id. In the handler, re-check `undoWouldRestore(id)` and
only undo if it still holds; otherwise hide the notice. Or hide the notice on
the next `commit()`.

### 11.3 — Medium: another tab's autosave cuts off a board rename and sends your remaining keystrokes to the canvas — **confirmed** · ✅ FIXED

- With two tabs open, start renaming a board in one while the other is being
  edited. Each save in the other tab rewrites the library, and this tab's
  `storage` handler rebuilds the board menu (`app.js:8516` →
  `boardList.innerHTML = ''`, `app.js:9281`). That destroys the field you're
  typing in: blur saves a half-typed name, and the rest of your typing (and
  Enter) goes to the page, where canvas shortcuts can act on it. Keyboard
  focus on a menu row is lost the same way.

**Fix:** while a board name is being edited (or a row has focus), skip the
rebuild or update names in place, and re-render when the rename ends.

### 11.4 — Low: links to ids like `constructor` or `toString` never show as broken and do nothing when clicked — **confirmed** · ✅ FIXED

- `getNode` reads `board.cards[id]` from a plain object, and
  `board.cards['constructor']` is `Object`, so it counts as present. An
  imported or shared board can carry such a link (the sanitizer keeps any
  `data-node`). It's never marked ⚠, and clicking it does nothing, with no
  notice. Same root as 1.4.

**Fix:** use `Object.hasOwn(board.cards, id)` (and for `iframes`) in
`getNode`.

### 11.5 — Low: any web link containing `#node=` is treated as a deleted board item · ✅ FIXED

- `linkTargetId` (`app.js:7293`) falls back to `deepLinkNodeId(href)`, which
  matches `#node=` in **any** URL (`app.js:6205`). A pasted link like
  `https://example.com/docs#node=intro` shows ⚠ "Linked item was deleted",
  and clicking it shows the notice instead of opening the site. A Copy-ID
  link from a *different* board also says "deleted", which is misleading.

**Fix:** treat an http(s) href as a deep link only when its origin and path
match this app's (`location`); otherwise follow it as a web link.

### 11.6 — Low: the sanitizer lets an external URL look like an internal board link · ✅ FIXED

- `sanitizeHtml` keeps `class="node-link"` and `data-node` whatever the href
  (`app.js:7234–7246`). A shared board can carry
  `<a class="node-link" href="https://evil.example">Project plan</a>`. It
  renders as a board chip, and clicking opens the external site (and it's
  stored without `target`/`rel`). `data-node` and `href` can also disagree:
  the chip jumps to one item while middle-click opens the URL.

**Fix:** keep `node-link` only when the href is `#node=<id>`, and rebuild
`data-node` from that href instead of copying it.

### 11.7 — Low: one bad record stops startup, with no message · ✅ FIXED

- BOOT (`app.js:9363–9404`) is a straight run of calls with no guard. Any
  throw in an early step (e.g. 8.1's non-text embed URL in `renderAll`, or
  2.5's blocked storage) skips everything after it, including the undo
  baseline, the hash listeners, Drive sync and the service worker. The page
  half-works with no indication why. The specific triggers are fixed
  separately, but a single unexpected record shouldn't be able to disable
  sync, which is the one thing that could repair it.

**Fix:** wrap the non-critical tail (sync start, Drive reconnect, GC, service
worker) so each runs even if rendering threw, and show the storage-style
notice when boot hits an error.
